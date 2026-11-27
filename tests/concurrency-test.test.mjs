import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'http';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';

import {
  buildPlan,
  buildChatBody,
  runConcurrency,
  summarize,
  judge,
  percentile,
  ConcurrencyInputError,
  MAX_TOTAL
} from '../concurrency-test.js';

/* ==========================================================================
 * 单元测试：计划 / 统计 / 结论
 * ========================================================================== */

test('buildPlan：定压模式夹取参数并估算 token', () => {
  const plan = buildPlan({ mode: 'steady', concurrency: 12, total: 30 }, { maxTokens: 100 });
  assert.equal(plan.mode, 'steady');
  assert.deepEqual(plan.stages, [{ concurrency: 12, count: 30 }]);
  assert.equal(plan.totalRequests, 30);
  assert.equal(plan.maxConcurrency, 12);
  assert.equal(plan.estimatedTokens, 3000);

  // 低于下限夹到 1；高于上限则拒绝（静默截断会让结果不可信，另有用例覆盖）
  const clamped = buildPlan({ mode: 'steady', concurrency: 0, total: 0 });
  assert.equal(clamped.stages[0].concurrency, 1);
  assert.equal(clamped.stages[0].count, 1);
});

test('buildPlan：阶梯模式生成递增档位并覆盖最大并发', () => {
  const plan = buildPlan({ mode: 'ramp', startConcurrency: 1, maxConcurrency: 16, perStage: 8 });
  assert.deepEqual(plan.stages.map((s) => s.concurrency), [1, 2, 4, 8, 16]);
  assert.equal(plan.totalRequests, 40);
  assert.equal(plan.maxConcurrency, 16);

  // 起始并发等于最大并发时也要有一档
  const single = buildPlan({ mode: 'ramp', startConcurrency: 4, maxConcurrency: 4, perStage: 5 });
  assert.deepEqual(single.stages, [{ concurrency: 4, count: 5 }]);
});

test('buildPlan：总请求数超过上限时抛业务错误', () => {
  assert.throws(
    () => buildPlan({ mode: 'steady', concurrency: 8, total: MAX_TOTAL + 1 }),
    (err) => err instanceof ConcurrencyInputError && /上限/.test(err.message)
  );
  // 并发数高于上限同样拒绝，避免本机先成为瓶颈却记在上游头上
  assert.throws(
    () => buildPlan({ mode: 'steady', concurrency: 999, total: 10 }),
    (err) => err instanceof ConcurrencyInputError && /并发数最多/.test(err.message)
  );
});

test('percentile：线性插值', () => {
  const sorted = [10, 20, 30, 40];
  assert.equal(percentile(sorted, 0), 10);
  assert.equal(percentile(sorted, 50), 25);
  assert.equal(percentile(sorted, 100), 40);
  assert.equal(percentile([], 95), 0);
});

test('summarize：只对成功请求算延迟，失败按类型聚合', () => {
  const results = [
    { ok: true, status: 200, latencyMs: 100 },
    { ok: true, status: 200, latencyMs: 300 },
    { ok: false, status: 429, latencyMs: 80, errorKind: 'http_429', error: 'HTTP 429：rate limited' },
    { ok: false, status: 0, latencyMs: 60000, errorKind: 'timeout', error: '超过 60s 未完成' }
  ];
  const s = summarize(results, 2000);

  assert.equal(s.requests, 4);
  assert.equal(s.ok, 2);
  assert.equal(s.failed, 2);
  assert.equal(s.successRate, 0.5);
  assert.equal(s.qps, 2);
  // 超时的 60s 不能污染延迟百分位
  assert.equal(s.latency.count, 2);
  assert.equal(s.latency.max, 300);
  assert.equal(s.latency.p50, 200);
  assert.deepEqual(s.statusCounts, { '200': 2, '429': 1, '0': 1 });
  assert.equal(s.errorKinds[0].kind, 'http_429');
  assert.equal(s.errorKinds[0].count, 1);
  assert.match(s.errorKinds[0].label, /429/);
});

test('judge：稳定 / 限流 / 配置错误 / 中止 四类结论', () => {
  const good = judge({ requests: 20, ok: 20, failed: 0, successRate: 1, latency: { count: 20, p95: 800, p99: 900 }, errorKinds: [] });
  assert.equal(good.level, 'good');

  const limited = judge({
    requests: 20, ok: 17, failed: 3, successRate: 0.85,
    latency: { count: 17, p95: 1200, p99: 1500 },
    errorKinds: [{ kind: 'http_429', label: 'HTTP 429 限流', count: 3 }]
  });
  assert.equal(limited.level, 'warn');
  assert.match(limited.detail, /限流/);

  // 全部是配置类错误时，不能得出「并发接不住」的结论
  const misconfig = judge({
    requests: 5, ok: 0, failed: 5, successRate: 0,
    errorKinds: [{ kind: 'http_4xx', label: 'HTTP 4xx 请求错误', count: 5 }]
  });
  assert.equal(misconfig.level, 'bad');
  assert.match(misconfig.title, /配置/);

  const stopped = judge({ requests: 3, ok: 2, failed: 1, successRate: 0.67, errorKinds: [] }, { stopped: true });
  assert.equal(stopped.level, 'muted');
  assert.match(stopped.title, /已停止/);
});

test('buildChatBody：流式带 stream_options，思考参数原样并入', () => {
  const body = buildChatBody({
    model: 'qwen3-max',
    prompt: 'hi',
    maxTokens: 32,
    temperature: 0.2,
    thinkingParams: { enable_thinking: false },
    stream: true
  });
  assert.equal(body.model, 'qwen3-max');
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.enable_thinking, false);
  assert.equal(body.messages[0].content, 'hi');

  const nonStream = buildChatBody({ model: 'x' });
  assert.equal(nonStream.stream, undefined);
  assert.equal(nonStream.max_tokens, 64);
});

/* ==========================================================================
 * 运行器测试：用本地 mock 上游观察真实并发
 * ========================================================================== */

/**
 * @param {{delayMs?:number, mode?:'json'|'stream'|'hang'}} opts
 */
async function startMockUpstream(opts = {}) {
  const delayMs = opts.delayMs == null ? 120 : opts.delayMs;
  const mode = opts.mode || 'json';
  let active = 0;
  let maxActive = 0;
  let served = 0;

  const server = createServer(async (req, res) => {
    active += 1;
    if (active > maxActive) maxActive = active;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    await new Promise((r) => setTimeout(r, delayMs));
    served += 1;
    active -= 1;

    if (mode === 'hang') return; // 故意不响应，用于验证超时

    if (mode === 'stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 1 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'OK' } }],
      usage: { prompt_tokens: 12, completion_tokens: 1 }
    }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    get maxActive() { return maxActive; },
    get served() { return served; },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}

test('runConcurrency：worker pool 真的把并发压到指定值', async (t) => {
  const upstream = await startMockUpstream({ delayMs: 120 });
  t.after(() => upstream.close());

  const plan = buildPlan({ mode: 'steady', concurrency: 6, total: 12 });
  const events = [];
  const stages = [];

  const out = await runConcurrency({
    endpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock',
    plan,
    prompt: 'hi',
    maxTokens: 16,
    timeoutSec: 10,
    onEvent: (r) => events.push(r),
    onStage: (s) => stages.push(s)
  });

  assert.equal(out.results.length, 12);
  assert.equal(out.stopped, false);
  assert.equal(events.length, 12, '每个请求都要实时回调');
  assert.equal(stages.length, 1);
  assert.equal(stages[0].ok, 12);
  assert.equal(upstream.maxActive, 6, '同时在飞应达到 6');
  assert.equal(upstream.served, 12);

  // 12 个请求每个约 120ms，6 并发 → 两批 ≈ 240ms
  assert.ok(out.elapsedMs >= 200 && out.elapsedMs < 1500, `耗时异常：${out.elapsedMs}`);
  for (const r of out.results) {
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.equal(r.errorKind, '');
    assert.ok(r.latencyMs >= 100);
  }
});

test('runConcurrency：流式请求能采到 TTFT 并解析 usage', async (t) => {
  const upstream = await startMockUpstream({ delayMs: 20, mode: 'stream' });
  t.after(() => upstream.close());

  const plan = buildPlan({ mode: 'steady', concurrency: 2, total: 2 });
  const out = await runConcurrency({
    endpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock',
    plan,
    stream: true,
    timeoutSec: 10
  });

  assert.equal(out.results.length, 2);
  for (const r of out.results) {
    assert.equal(r.ok, true);
    assert.ok(Number.isFinite(r.ttftMs), '流式应记录首包延迟');
    assert.equal(r.completionTokens, 1);
  }
});

test('runConcurrency：上游忽略 stream 直接回 JSON 也算接住', async (t) => {
  // 默认 mock 只回完整 JSON，不实现 SSE —— 正好覆盖「中转站不吃 stream 参数」的兜底
  const upstream = await startMockUpstream({ delayMs: 30 });
  t.after(() => upstream.close());

  const plan = buildPlan({ mode: 'steady', concurrency: 2, total: 2 });
  const out = await runConcurrency({
    endpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock',
    plan,
    stream: true,
    timeoutSec: 10
  });

  for (const r of out.results) {
    assert.equal(r.ok, true, `不该把完整 JSON 判成失败：${r.error}`);
    assert.equal(r.errorKind, '');
    assert.equal(r.streamFallback, true, '应标记为「上游没走流式」');
    // 没有真正的首包，TTFT 不能拿整段耗时冒充
    assert.equal(r.ttftMs, null);
    assert.equal(r.completionTokens, 1);
  }
});

test('runConcurrency：超时归类为 timeout 且不污染成功统计', async (t) => {
  const upstream = await startMockUpstream({ delayMs: 2000, mode: 'hang' });
  t.after(() => upstream.close());

  const plan = buildPlan({ mode: 'steady', concurrency: 2, total: 2 });
  const out = await runConcurrency({
    endpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock',
    plan,
    timeoutSec: 0.3
  });

  assert.equal(out.results.length, 2);
  for (const r of out.results) {
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, 'timeout');
    assert.equal(r.status, 0);
  }
  const s = summarize(out.results, out.elapsedMs);
  assert.equal(s.ok, 0);
  assert.equal(s.latency.count, 0);
});

test('runConcurrency：中止后不再继续派发', async (t) => {
  const upstream = await startMockUpstream({ delayMs: 300 });
  t.after(() => upstream.close());

  const controller = new AbortController();
  const plan = buildPlan({ mode: 'steady', concurrency: 2, total: 10 });
  setTimeout(() => controller.abort(), 100);

  const out = await runConcurrency({
    endpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock',
    plan,
    timeoutSec: 10,
    signal: controller.signal
  });

  assert.equal(out.stopped, true);
  assert.ok(out.results.length < 10, `中止后不应跑完全部：${out.results.length}`);
  assert.ok(out.results.every((r) => r.ok || r.errorKind === 'aborted'));
});

/* ==========================================================================
 * 接口级测试：真实 server.js + mock 上游
 * ========================================================================== */

async function startAppServer() {
  const dir = await mkdtemp(join(tmpdir(), 'llm-concurrency-'));
  const port = 4100 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    env: { ...process.env, PORT: String(port), LOG_DIR: dir },
    stdio: 'ignore'
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) break;
    } catch { /* 还没起来 */ }
    if (Date.now() > deadline) throw new Error('服务端启动超时');
    await new Promise((r) => setTimeout(r, 200));
  }

  return {
    base,
    dir,
    stop: () => new Promise((resolve) => {
      child.kill();
      rm(dir, { recursive: true, force: true }).then(resolve, resolve);
    })
  };
}

test('POST /api/concurrency：NDJSON 事件齐全，报告落盘且不含 Key', async (t) => {
  const upstream = await startMockUpstream({ delayMs: 60 });
  const app = await startAppServer();
  t.after(async () => {
    await app.stop();
    await upstream.close();
  });

  const resp = await fetch(app.base + '/api/concurrency', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: upstream.url,
      apiKey: 'sk-secret-concurrency-test',
      model: 'mock-model',
      runId: 'run-test-1',
      mode: 'steady',
      concurrency: 3,
      total: 6,
      maxTokens: 16,
      stream: false
    })
  });

  assert.equal(resp.status, 200);
  assert.match(resp.headers.get('content-type') || '', /ndjson/);

  const text = await resp.text();
  const events = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const types = events.map((e) => e.type);

  assert.equal(types[0], 'start');
  assert.equal(types[types.length - 1], 'summary');
  assert.equal(events.filter((e) => e.type === 'request').length, 6);
  assert.equal(events.filter((e) => e.type === 'stage').length, 1);

  const start = events[0];
  assert.equal(start.plan.totalRequests, 6);
  assert.match(start.endpoint, /\/v1\/chat\/completions$/);

  const summary = events[events.length - 1];
  assert.equal(summary.summary.ok, 6);
  assert.equal(summary.summary.failed, 0);
  assert.equal(summary.verdict.level, 'good');
  assert.ok(summary.reportPath, '应返回报告路径');
  assert.equal(summary.stopped, false);

  // 报告落盘：不含 API Key，且统计口径一致
  const report = JSON.parse(await readFile(summary.reportPath, 'utf8'));
  assert.equal(report.summary.ok, 6);
  assert.equal(report.results.length, 6);
  assert.ok(!JSON.stringify(report).includes('sk-secret-concurrency-test'), '报告不能包含 API Key');
});

test('POST /api/concurrency：参数非法时返回 400 而不是 500', async (t) => {
  const app = await startAppServer();
  t.after(() => app.stop());

  const missing = await fetch(app.base + '/api/concurrency', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:1/v1' })
  });
  assert.equal(missing.status, 400);

  const overLimit = await fetch(app.base + '/api/concurrency', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-x',
      model: 'm',
      mode: 'steady',
      concurrency: 8,
      total: 501
    })
  });
  assert.equal(overLimit.status, 400);
  const body = await overLimit.json();
  assert.match(body.error, /上限/);
});
