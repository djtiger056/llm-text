/**
 * L3 超时语义回归：
 *
 * 1) 上游偶发慢流/慢思考时，测速页 120s 能成功，监控也必须给同样的机会，
 *    不能拿 30s 一刀切判成 timeout/down；
 * 2) 只有「响应头之前」连不上才叫超时；
 * 3) 响应头已到、流被预算截断时，归类为 slow_stream / no_first_token，状态是降级而不是故障；
 * 4) 探测默认 max_tokens 不能是 8（思考模型会把预算烧光，只剩空正文）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { probeL3, classifyNetworkError } from '../monitor/probe.js';

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

function sseChunk(content) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;
}

test('L3 正常流式：成功且默认预算 120s、max_tokens 512', async () => {
  let seenBody = null;
  const { server, baseUrl } = await listen((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seenBody = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk('OK'));
      res.end('data: [DONE]\n\n');
    });
  });
  try {
    const r = await probeL3({ baseUrl, provider: 'openai', apiKey: 'test', model: 'gemini-3.8-flash', timeoutMs: 30000 });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'up');
    assert.equal(seenBody.max_tokens, 512);
    assert.equal(r.flags.budgetMs, 120000, '响应头后的总预算应至少 120s，与测速页一致');
    assert.ok(r.flags.headersMs != null);
  } finally {
    server.close();
  }
});

test('L3 响应头后迟迟无 token：降级为“响应后无首包”，而不是连接超时/故障', async () => {
  const { server, baseUrl } = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      // 故意什么都不发，模拟中转站排队 / 思考中
    });
  });
  try {
    const r = await probeL3({ baseUrl, provider: 'openai', apiKey: 'test', model: 'gemini-3.8-flash', timeoutMs: 1000, streamTimeoutMs: 300 });
    assert.equal(r.ok, false);
    assert.equal(r.state, 'degraded', '已收到响应头不算连不上，不能标成 down');
    assert.equal(r.error_kind, 'no_first_token');
    assert.equal(r.http_status, 200);
    assert.ok(r.flags.headersMs != null);
    assert.equal(r.flags.budgetMs, 300);
  } finally {
    server.close();
  }
});

test('L3 慢思考后正常完成：按首包慢阈值降级，但保留成功内容', async () => {
  const { server, baseUrl } = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      setTimeout(() => {
        res.write(sseChunk('OK'));
        res.end('data: [DONE]\n\n');
      }, 400);
    });
  });
  try {
    const r = await probeL3({ baseUrl, provider: 'openai', apiKey: 'test', model: 'gemini-3.8-flash', timeoutMs: 2000, streamTimeoutMs: 5000, slowTtftMs: 100 });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'degraded');
    assert.equal(r.error_kind, 'slow');
    assert.equal(r.sample, 'OK');
    assert.ok(r.ttft_ms >= 350);
  } finally {
    server.close();
  }
});

test('L3 流被总预算截断但已有内容：slow_stream + degraded，不能算故障', async () => {
  const { server, baseUrl } = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      res.write(sseChunk('OK'));
      // 之后挂住不结束
    });
  });
  try {
    const r = await probeL3({ baseUrl, provider: 'openai', apiKey: 'test', model: 'gemini-3.8-flash', timeoutMs: 1000, streamTimeoutMs: 300 });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'degraded');
    assert.equal(r.error_kind, 'slow_stream');
    assert.equal(r.sample, 'OK');
  } finally {
    server.close();
  }
});

test('L3 响应头前完全没响应：才判超时/故障', async () => {
  const { server, baseUrl } = await listen((req, res) => {
    req.resume();
    // 不写响应头，占住连接
  });
  try {
    const r = await probeL3({ baseUrl, provider: 'openai', apiKey: 'test', model: 'gemini-3.8-flash', timeoutMs: 200 });
    assert.equal(r.ok, false);
    assert.equal(r.state, 'down');
    assert.equal(r.error_kind, 'timeout');
    assert.equal(r.http_status, null);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
test('多地址连接失败不再伪造成“请求超时（30000ms）”', () => {
  const e = new AggregateError([
    Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('no route'), { code: 'ENETUNREACH' })
  ]);
  const r = classifyNetworkError(e, 30000);
  assert.equal(r.kind, 'timeout');
  assert.match(r.msg, /ETIMEDOUT\/ENETUNREACH|ENETUNREACH\/ETIMEDOUT/);
  assert.equal(r.msg.includes('30000ms'), false, '真实失败发生在几百毫秒，不能显示配置的 30s');
});

/* ------------------------------------------------------------------------- *
 * 卡流兜底（hedge）：上游秒回 200 + text/event-stream，之后只发 `: keepalive`
 * 注释行不再给 token —— 这是 gguu(grok/gemini) 这类中转站的真实表现。
 * 修复前只能等满 120s 记 no_first_token；修复后应补一条非流式请求并判成功。
 * ------------------------------------------------------------------------- */

/**
 * 模拟中转站的流行为：
 * - beats：先发 n 个 `: keepalive` 注释行，之后彻底静默（gguu-grok 的挂死形态）
 * - beatMs：心跳间隔；Infinity 表示一个都不发
 * - dataAfterMs：多久后发正文（null 表示永远不发）
 */
function relayStream(handler, { beats = 0, beatMs = 60, dataAfterMs = null } = {}) {
  return async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (body.stream === false) return handler(req, res, body, 'nonstream');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    // 注释行：curl 看得到 keepalive，SSE 解析拿不到任何 data 行
    let sent = 0;
    const keepalive = setInterval(() => {
      if (res.writableEnded || sent >= beats) { clearInterval(keepalive); return; }
      sent++;
      res.write(':\n\n');
    }, beatMs);
    res.on('close', () => clearInterval(keepalive));
    if (dataAfterMs != null) {
      setTimeout(() => {
        clearInterval(keepalive);
        if (res.writableEnded) return;
        res.write(sseChunk('OK'));
        res.end('data: [DONE]\n\n');
      }, dataAfterMs);
    }
  };
}

test('卡流兜底：心跳后彻底静默时改用非流式请求并判成功', async () => {
  let nonStreamCalls = 0;
  const { server, baseUrl } = await listen(relayStream((req, res, body, mode) => {
    if (mode === 'nonstream') {
      nonStreamCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'grok-4.7',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK', reasoning_content: '思考完成' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 3 }
      }));
    }
  }, { beats: 2, beatMs: 80, dataAfterMs: null }));
  try {
    const r = await probeL3({
      baseUrl, provider: 'openai', apiKey: 'test', model: 'grok-4.7',
      timeoutMs: 5000, streamTimeoutMs: 6000, stallFallbackMs: 300
    });
    assert.equal(r.ok, true, '非流式兜底拿到内容就必须判成功，不能记 no_first_token');
    assert.equal(r.state, 'up');
    assert.equal(r.error_kind, null);
    assert.equal(r.sample, 'OK');
    assert.equal(r.tokens_out, 3);
    assert.equal(r.flags.hedge, true);
    assert.equal(r.flags.stallFallbackMs, 300);
    assert.equal(nonStreamCalls, 1, '卡住时只补一次非流式请求');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('卡流兜底：持续心跳的慢思考渠道不补发请求，等到正文即成功', async () => {
  let nonStreamCalls = 0;
  const { server, baseUrl } = await listen(relayStream((req, res, body, mode) => {
    if (mode === 'nonstream') {
      nonStreamCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'FALLBACK' } }] }));
    }
  }, { beats: 100, beatMs: 60, dataAfterMs: 700 }));
  try {
    const r = await probeL3({
      baseUrl, provider: 'openai', apiKey: 'test', model: 'grok-4.7',
      timeoutMs: 5000, streamTimeoutMs: 8000, stallFallbackMs: 300, slowTtftMs: 100000
    });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'up');
    assert.equal(r.flags.hedge, undefined, '原流自己出字时不该记成 hedge');
    assert.ok(r.flags.chunkCount >= 1);
    assert.equal(nonStreamCalls, 0, '心跳说明上游还在干活，不应该多打一次付费请求');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('卡流兜底：关闭（0）时仍按原来的 no_first_token 降级', async () => {
  const { server, baseUrl } = await listen(relayStream(() => {}, { beats: 100, beatMs: 60, dataAfterMs: null }));
  try {
    const r = await probeL3({
      baseUrl, provider: 'openai', apiKey: 'test', model: 'grok-4.7',
      timeoutMs: 5000, streamTimeoutMs: 500, stallFallbackMs: 0
    });
    assert.equal(r.ok, false);
    assert.equal(r.state, 'degraded');
    assert.equal(r.error_kind, 'no_first_token');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('心跳型挂死：一直有心跳但永远不出字，也要兜底判成功', async () => {
  let nonStreamCalls = 0;
  const { server, baseUrl } = await listen(relayStream((req, res, body, mode) => {
    if (mode === 'nonstream') {
      nonStreamCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'gemini-3.8-flash', choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }] }));
    }
  }, { beats: 1000, beatMs: 40, dataAfterMs: null }));
  try {
    const r = await probeL3({
      baseUrl, provider: 'openai', apiKey: 'test', model: 'gemini-3.8-flash',
      timeoutMs: 5000, streamTimeoutMs: 8000, stallFallbackMs: 300, noTokenFallbackMs: 500
    });
    // 心跳让「静默」计时不断重置，但一直没有 token，第二道计时必须接手
    assert.equal(r.ok, true, '心跳型挂死不能等满预算记 no_first_token');
    assert.equal(r.state, 'up');
    assert.equal(r.flags.hedge, true);
    assert.equal(r.sample, 'OK');
    assert.equal(nonStreamCalls, 1);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('探测 prompt 原样下发（不改写、不加随机后缀）', async () => {
  const prompts = [];
  const { server, baseUrl } = await listen(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    prompts.push(JSON.parse(raw).messages[0].content);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseChunk('OK'));
    res.end('data: [DONE]\n\n');
  });
  try {
    for (let i = 0; i < 3; i++) {
      await probeL3({ baseUrl, provider: 'openai', apiKey: 'test', model: 'grok-4.7', prompt: '直接回复 OK', timeoutMs: 2000, streamTimeoutMs: 3000 });
    }
    // 随机后缀会被模型复述或触发拒答，不同时间的探测也无法比较
    assert.deepEqual(prompts, ['直接回复 OK', '直接回复 OK', '直接回复 OK']);
  } finally {
    server.close();
  }
});