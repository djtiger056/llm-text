import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'http';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';

async function startMockUpstream() {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
    requests.push(parsed);

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id: 'x', choices: [{ delta: { content: 'ok' }, index: 0 }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      id: 'x',
      choices: [{ delta: {}, index: 0, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 1,
        total_tokens: 1001,
        prompt_cache_hit_tokens: 900,
        prompt_cache_miss_tokens: 100
      }
    })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((r) => server.close(r))
  };
}

async function startAppServer() {
  const dir = await mkdtemp(join(tmpdir(), 'llm-cache-app-'));
  const port = 4200 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    env: {
      ...process.env,
      PORT: String(port),
      LOG_DIR: dir
    },
    stdio: 'ignore'
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) break;
    } catch { /* not ready */ }
    if (Date.now() > deadline) throw new Error('server start timeout');
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    base,
    stop: () => new Promise((r) => {
      child.kill();
      rm(dir, { recursive: true, force: true }).then(r, r);
    })
  };
}

function metricsFromSse(text) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const payload = JSON.parse(data);
      if (payload && payload.__metrics__) return payload.__metrics__;
    } catch { /* ignore */ }
  }
  return null;
}

test('chat requests carry cache routing and surface cache usage', async (t) => {
  const upstream = await startMockUpstream();
  const app = await startAppServer();

  t.after(async () => {
    await app.stop();
    await upstream.close();
  });

  const prompt = 'x'.repeat(8000);
  const chatRes = await fetch(app.base + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: upstream.url,
      apiKey: 'sk-test',
      model: 'deepseek-v4.1-flash-1017',
      messages: [{ role: 'user', content: prompt }],
      conversationId: 'chat-cache-test'
    })
  });
  assert.equal(chatRes.status, 200);

  const metrics = metricsFromSse(await chatRes.text());
  assert.ok(metrics, 'expected __metrics__ event');
  assert.equal(metrics.cacheReported, true);
  assert.equal(metrics.cachedTokens, 900);
  assert.equal(metrics.cacheMissTokens, 100);
  assert.equal(metrics.cacheHitRate, 0.9);
  assert.ok(metrics.prefixTokens >= 1024, `prefixTokens=${metrics.prefixTokens}`);
  assert.equal(metrics.cacheRouting.applied, true);
  assert.equal(metrics.cacheRouting.provider, 'deepseek');

  const chatUpstream = upstream.requests[0];
  assert.equal(chatUpstream.user, 'chat-cache-test');
  assert.equal(chatUpstream.user_id, 'chat-cache-test');
  assert.equal(chatUpstream.stream_options.include_usage, true);

  const multiRes = await fetch(app.base + '/api/test-multi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      count: 2,
      url: upstream.url,
      apiKey: 'sk-test',
      model: 'deepseek-v4.1-flash-1017',
      prompt
    })
  });
  const multi = await multiRes.json();
  assert.ok(multi.sessionId, 'batch should expose its generated session id');
  assert.equal(multi.results.length, 2);
  assert.equal(multi.results[0].cacheRouting.key, multi.sessionId);
  assert.equal(multi.results[1].cacheRouting.key, multi.sessionId);

  const batchRequests = upstream.requests.slice(1);
  assert.equal(batchRequests.length, 2);
  assert.equal(batchRequests[0].user_id, multi.sessionId);
  assert.equal(batchRequests[1].user_id, multi.sessionId);
});
