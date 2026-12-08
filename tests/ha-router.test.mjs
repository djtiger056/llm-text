/**
 * 高可用路由：失败转移、探活跳过、恢复事件与流式代理。
 *
 * 用一个本地假上游模拟「渠道 A 故障、渠道 B 正常」，
 * 断言调用链顺序、request 汇总、事件时间线，以及流式首块之前能否换成员。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MonitorStore } from '../monitor/store.js';
import { HaStore } from '../monitor/ha-store.js';
import { createHaRouter } from '../monitor/ha.js';

function startUpstream(mode) {
  const state = { calls: 0 };
  const server = http.createServer(async (req, res) => {
    state.calls++;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch { body = {}; }

    if (mode === 'fail500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream boom' } }));
      return;
    }
    if (mode === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (body.stream && mode === 'sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"O"}}]}\n\n');
      await new Promise((resolve) => setTimeout(resolve, 10));
      res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"K"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1,
      model: body.model || 'glm-5.3',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        base: `http://127.0.0.1:${port}/v1`,
        get calls() { return state.calls; },
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

async function createHarness(modes) {
  const dir = mkdtempSync(join(tmpdir(), 'ha-router-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const haStore = new HaStore(store.db);
  const ha = createHaRouter({ store, haStore });
  const upstreams = [];
  const members = [];

  for (let i = 0; i < modes.length; i++) {
    const up = await startUpstream(modes[i]);
    upstreams.push(up);
    const channelId = store.createChannel({
      name: `渠道${String.fromCharCode(65 + i)}`,
      baseUrl: up.base,
      apiKey: 'sk-test',
      provider: 'openai'
    });
    const targetId = store.createTarget(channelId, { model: 'glm-5.3', timeoutMs: 5000 });
    members.push({ channelId, targetId, up });
  }

  const created = ha.createService({
    name: 'GLM 高可用',
    publicModel: 'glm-5.3-ha',
    strategy: 'ordered',
    cooldownSec: 30,
    requireToken: false,
    members: members.map((m) => ({ targetId: m.targetId }))
  });

  return {
    dir,
    store,
    haStore,
    ha,
    upstreams,
    members,
    serviceId: created.service.id,
    service: created.service,
    async close() {
      await Promise.all(upstreams.map((u) => u.close()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('第一个渠道 500 时自动切到第二个，调用链完整记录', async () => {
  const h = await createHarness(['fail500', 'ok']);
  try {
    const result = await h.ha.runTest(h.serviceId, { prompt: '你好' });
    assert.equal(result.ok, true);
    assert.equal(result.attempts.length, 2);
    assert.deepEqual(result.attempts.map((a) => a.status), ['failed', 'ok']);
    assert.equal(result.winner.channel, '渠道B');
    assert.match(result.attempts[0].errorMsg, /HTTP 500/);

    const requests = h.ha.listRequests({ hours: 0, limit: 10 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].status, 'ok');
    assert.equal(requests[0].failures, 1);
    assert.match(requests[0].winner, /渠道B/);

    const detail = h.ha.getRequestDetail(requests[0].id);
    assert.equal(detail.chain.length, 2);
    assert.equal(detail.chain[0].status, 'failed');
    assert.equal(detail.chain[1].status, 'ok');

    const events = h.ha.listEvents({ hours: 0, limit: 20 });
    assert.ok(events.some((e) => e.type === 'failover'));
    assert.ok(h.upstreams[0].calls >= 1);
    assert.ok(h.upstreams[1].calls >= 1);
  } finally {
    await h.close();
  }
});

test('探测判定 down 的成员直接跳过，不发请求；恢复后写恢复事件', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    const a = h.members[0];
    const state = h.store.getState(a.targetId) || {};
    h.store.saveState(a.targetId, {
      ...state,
      state: 'down',
      since: Date.now() - 60_000,
      consecutive_fail: 3,
      last_probe_at: Date.now(),
      last_error_kind: 'server',
      last_error_msg: 'probe failed'
    });
    // 模拟调度器在判定 down 时发出的状态事件
    h.ha.onTargetState({
      targetId: a.targetId,
      state: 'down',
      since: Date.now() - 60_000,
      lastErrorKind: 'server',
      lastErrorMsg: 'probe failed'
    });

    const result = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].status, 'skipped');
    assert.equal(result.attempts[0].reason, 'probe_down');
    assert.equal(a.up.calls, 0);

    h.ha.onTargetState({ targetId: a.targetId, state: 'up', since: Date.now() - 5000, lastErrorKind: null, lastErrorMsg: '' });
    const events = h.ha.listEvents({ hours: 0, limit: 30 });
    const recovered = events.find((e) => e.type === 'member_recover' && e.memberId === h.service.members[0].id);
    assert.ok(recovered);
    assert.match(recovered.detail, /探测恢复/);
    const down = events.find((e) => e.type === 'member_down');
    assert.ok(down);
  } finally {
    await h.close();
  }
});

test('首次 L3 探测成功即可提前恢复路由，不用等监控连续成功', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    const a = h.members[0];
    const state = h.store.getState(a.targetId) || {};
    h.store.saveState(a.targetId, {
      ...state,
      state: 'down',
      since: Date.now() - 30_000,
      consecutive_fail: 3,
      last_probe_at: Date.now(),
      last_error_kind: 'server',
      last_error_msg: 'probe failed'
    });
    h.ha.onTargetState({
      targetId: a.targetId,
      state: 'down',
      since: Date.now() - 30_000,
      lastErrorKind: 'server',
      lastErrorMsg: 'probe failed'
    });

    const before = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(before.attempts[0].status, 'skipped');

    // 监控还在 recovering，HA 收到一次 L3 成功就应恢复路由
    h.ha.onProbe({ targetId: a.targetId, level: 'l3', ok: true, state: 'up' });
    const after = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(after.attempts[0].status, 'ok');
    assert.equal(after.attempts[0].channel, '渠道A');
  } finally {
    await h.close();
  }
});

test('L1 连通失败也会立即临时熔断，不必等到 L3 连续失败', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    const a = h.members[0];
    h.ha.onProbe({ targetId: a.targetId, level: 'l1', ok: false, state: 'degraded', errorKind: 'network' });
    const result = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(result.attempts[0].status, 'skipped');
    assert.equal(result.attempts[0].reason, 'cooldown');
  } finally {
    await h.close();
  }
});

test('全部渠道失败才返回失败，并记录 all_failed', async () => {
  const h = await createHarness(['fail500', 'fail500']);
  try {
    const result = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(result.ok, false);
    assert.equal(result.attempts.length, 2);
    assert.ok(result.attempts.every((a) => a.status === 'failed'));
    assert.ok(result.error);

    const requests = h.ha.listRequests({ hours: 0, limit: 10 });
    assert.equal(requests[0].status, 'failed');
    assert.ok(h.ha.listEvents({ hours: 0, limit: 30 }).some((e) => e.type === 'all_failed'));
  } finally {
    await h.close();
  }
});

test('高可用自测可以模拟成员故障，验证转移路径', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    const first = h.service.members[0];
    const result = await h.ha.runTest(h.serviceId, {
      prompt: 'ping',
      simulateFail: [first.id]
    });
    assert.equal(result.ok, true);
    assert.equal(result.attempts[0].status, 'failed');
    assert.equal(result.attempts[0].reason, 'simulated');
    assert.equal(result.winner.channel, '渠道B');
    assert.equal(h.upstreams[0].calls, 0);
  } finally {
    await h.close();
  }
});

test('一次主动探测失败立即临时熔断，探测成功后又恢复可用', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    const a = h.members[0];
    h.ha.onProbe({ targetId: a.targetId, level: 'l3', ok: false, state: 'degraded', errorKind: 'timeout' });

    const first = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(first.attempts[0].status, 'skipped');
    assert.equal(first.attempts[0].reason, 'cooldown');
    assert.ok(h.ha.listEvents({ hours: 0, limit: 20 }).some((e) => e.type === 'member_probe_fail'));

    h.ha.onProbe({ targetId: a.targetId, level: 'l3', ok: true, state: 'up' });
    const second = await h.ha.runTest(h.serviceId, { prompt: 'ping' });
    assert.equal(second.attempts[0].status, 'ok');
  } finally {
    await h.close();
  }
});

test('OpenAI 兼容代理：流式转发并在首块前完成失败转移', async () => {
  const h = await createHarness(['fail500', 'sse']);
  try {
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/v1', h.ha.proxyRouter);
    const gateway = await new Promise((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
    const port = gateway.address().port;

    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'glm-5.3-ha',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }),
      signal: AbortSignal.timeout(10_000)
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(decodeURIComponent(response.headers.get('x-ha-winner') || ''), '渠道B/glm-5.3');
    const text = await response.text();
    assert.match(text, /"content":"O"/);
    assert.match(text, /\[DONE\]/);

    const requests = h.ha.listRequests({ hours: 0, limit: 10 });
    assert.equal(requests[0].stream, true);
    assert.equal(requests[0].status, 'ok');
    assert.equal(requests[0].failures, 1);

    await new Promise((resolve) => gateway.close(resolve));
  } finally {
    await h.close();
  }
});

test('对外模型 key 校验：无 key / 错 key 拒绝，正确 key 放行', async () => {
  const h = await createHarness(['ok']);
  try {
    const created = h.ha.createService({
      name: '带鉴权的服务',
      publicModel: 'secure-model',
      requireToken: true,
      members: []
    });
    const row = h.haStore.getService(created.service.id);
    assert.equal(h.ha.checkToken(row, ''), false);
    assert.equal(h.ha.checkToken(row, 'sk-ha-wrong'), false);
    assert.equal(h.ha.checkToken(row, created.token), true);
  } finally {
    await h.close();
  }
});

test('中控台聚合：24 个小时桶、就绪度检查与服务诊断', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    await h.ha.runTest(h.serviceId, { prompt: '你好' });

    const overview = h.ha.overview();
    assert.equal(overview.series.length, 24);
    assert.equal(overview.services.length, 1);

    const service = overview.services[0];
    assert.equal(service.series.length, 24);
    assert.equal(service.availability, null); // 自测不计入真实可用率
    assert.equal(service.readiness.checks.length, 7);
    assert.equal(typeof service.readiness.score, 'number');
    assert.ok(['A', 'B', 'C', 'D'].includes(service.readiness.grade));
    assert.ok(Array.isArray(service.readiness.gaps));
    assert.ok(service.drill && service.drill.lastOkAt);

    const detail = h.ha.serviceDetail(h.serviceId);
    assert.equal(detail.service.id, h.serviceId);
    assert.ok(Array.isArray(detail.events));
    assert.equal(detail.requests.length, 1);
    assert.equal(detail.requests[0].source, 'test');
  } finally {
    await h.close();
  }
});

test('已有渠道组合建议：同名模型跨 ≥2 渠道时推荐，被服务占用后消失', async () => {
  const h = await createHarness(['ok', 'ok']);
  try {
    const ch1 = h.store.createChannel({ name: '建议渠道A', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k1', provider: 'openai' });
    const ch2 = h.store.createChannel({ name: '建议渠道B', baseUrl: 'http://127.0.0.1:2/v1', apiKey: 'k2', provider: 'aliyun' });
    const t1 = h.store.createTarget(ch1, { model: 'qwen3.8-max' });
    h.store.createTarget(ch2, { model: 'qwen3.8-max' });

    let suggestion = h.ha.overview().suggestions.find((s) => s.model === 'qwen3.8-max');
    assert.ok(suggestion, '应该推荐可跨渠道组网的模型');
    assert.equal(suggestion.channels, 2);
    assert.equal(suggestion.providers, 2);

    h.ha.createService({
      name: 'Qwen 双活',
      publicModel: 'qwen3.8-max',
      members: [{ targetId: t1 }]
    });
    suggestion = h.ha.overview().suggestions.find((s) => s.model === 'qwen3.8-max');
    assert.equal(suggestion, undefined);
  } finally {
    await h.close();
  }
});
