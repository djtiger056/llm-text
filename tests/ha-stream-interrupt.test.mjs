/**
 * HA 流式中断的真实终态（P1-1 回归）。
 *
 * 现场是一个中转站回了首包就断流：客户端只收到半截回答，但 ha_requests 记成
 * status='ok'、http_status=200，成员连续失败被清零、熔断被解除 —— 用户吃亏、
 * 路由也失去了「这条渠道其实不可靠」的证据。这里把口径钉死：
 *   - attempt 的终态是 'interrupted'（区别于 'ok' / 'failed'）；
 *   - ha_requests.status 为 'interrupted' 并带 error_kind='stream_interrupted'；
 *   - 成员连续失败不清零，2 次以上照常熔断；
 *   - 客户端主动断开（client_aborted）单独记 'aborted'，不计入成员失败、不熔断。
 * 另一面：'interrupted'/'aborted' 不属于任何终态时，running 记录必须能被收口，
 * 否则进程重启前的中断请求会永远挂在「进行中」。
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

/** 首包正常、随后直接掐断（模拟中转站拿到钱就跑）的假上游 */
function startInterruptedUpstream() {
  const state = { calls: 0 };
  const server = http.createServer(async (req, res) => {
    state.calls++;
    for await (const _ of req) { /* 只读不判 */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"半"}}]}\n\n');
    // 短暂等待后直接 destroy：既不发 [DONE]，也不给 finish_reason
    await new Promise((resolve) => setTimeout(resolve, 50));
    res.destroy();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}/v1`,
      get calls() { return state.calls; },
      close: () => new Promise((done) => server.close(done))
    }));
  });
}

/** 首包正常、正文很长、客户端注定会先跑的假上游 */
function startLongStreamUpstream() {
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* 读空请求体 */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"A"}}]}\n\n');
    const timer = setInterval(() => {
      try {
        res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"B"}}]}\n\n');
      } catch { /* 已断开 */ }
    }, 20);
    timer.unref?.();
    res.on('close', () => clearInterval(timer));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}/v1`,
      close: () => new Promise((done) => server.close(done))
    }));
  });
}

async function createHarness(mode = 'interrupted') {
  const dir = mkdtempSync(join(tmpdir(), 'ha-interrupt-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const haStore = new HaStore(store.db);
  const ha = createHaRouter({ store, haStore });
  const upstreams = [];
  const members = [];
  const modes = mode === 'client' ? ['long', 'long'] : ['interrupted', 'interrupted'];

  for (let i = 0; i < modes.length; i++) {
    const up = modes[i] === 'long' ? await startLongStreamUpstream() : await startInterruptedUpstream();
    upstreams.push(up);
    const channelId = store.createChannel({
      name: `中断渠道${String.fromCharCode(65 + i)}`,
      baseUrl: up.base,
      apiKey: 'sk-test',
      provider: 'openai'
    });
    const targetId = store.createTarget(channelId, { model: 'glm-5.3', timeoutMs: 5000 });
    members.push({ channelId, targetId, up });
  }

  const created = ha.createService({
    name: '流式中断验证',
    publicModel: 'glm-5.3-interrupt',
    strategy: 'ordered',
    cooldownSec: 30,
    requireToken: false,
    members: members.map((m) => ({ targetId: m.targetId }))
  });

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/v1', ha.proxyRouter);
  const gateway = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });

  return {
    dir,
    store,
    haStore,
    ha,
    members,
    serviceId: created.service.id,
    service: created.service,
    port: gateway.address().port,
    async close() {
      await new Promise((done) => gateway.close(done));
      await Promise.all(upstreams.map((u) => u.close()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function memberStateOf(h, index) {
  return h.haStore.getMemberState(h.service.members[index].id) || {};
}

test('上游首包后断流：请求与 attempt 都记 interrupted，不计成功、不清零失败、不解除熔断', async () => {
  const h = await createHarness('interrupted');
  try {
    const first = h.members[0];
    // 成员 A 先有一次失败在案（未达熔断）：中断应该把它推过阈值并真正熔断，
    // 而不是像以前那样被 markAttemptSuccess() 清零。
    h.haStore.saveMemberState(h.service.members[0].id, {
      consecutiveFail: 1,
      lastFailAt: Date.now() - 10_000,
      lastErrorKind: 'server',
      lastErrorMsg: '上次的失败'
    });

    const response = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'glm-5.3-interrupt',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }),
      signal: AbortSignal.timeout(10_000)
    });

    // 首包已经写出去，HTTP 层仍然是 200 —— 这一层语义不变
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /"content":"半"/, '首包内容必须照常转发给客户端');

    const row = h.haStore.listRequests({ hours: 0, limit: 5 })
      .find((r) => r.public_model === 'glm-5.3-interrupt');
    assert.ok(row, '应该写入 ha_requests');
    assert.equal(row.status, 'interrupted', '中断不能记成 ok');
    assert.notEqual(row.status, 'ok');
    assert.equal(row.error_kind, 'stream_interrupted');

    const attempt = h.haStore.listAttempts(row.id)[0];
    assert.equal(attempt.status, 'interrupted', 'attempt 终态应为 interrupted');
    assert.equal(attempt.reason, 'stream_interrupted');

    // 1 次旧失败 + 1 次中断 = 达到熔断阈值（cooldownSec>0 时连续 2 次即熔断），
    // 以前中断会被 markAttemptSuccess() 清零 → 永远熔不断、可用率还显示 100%
    const state = memberStateOf(h, 0);
    assert.ok(Number(state.ejected_until) > Date.now(), '中断必须计入失败并触发熔断，不得被清零');
    assert.equal(state.last_error_kind, 'stream_interrupted');
    assert.equal(state.last_error_msg.includes('流式传输中断') || state.last_error_msg.includes('中断'), true);
    assert.ok(Number(state.last_fail_at) > 0, '必须刷新 last_fail_at');
    assert.equal(first.up.calls, 1, '只发生一次上游调用，不需要重试');
    // 首包后就不该切成员了（否则客户端会收到两个半截回答），但仍要按失败记账
    assert.equal(h.members[1].up.calls, 0, '出过首包之后不能再切换成员');
  } finally {
    await h.close();
  }
});

test('两次上游断流后成员被打上熔断：下一次请求直接跳过该成员', async () => {
  const h = await createHarness('interrupted');
  try {
    const payload = JSON.stringify({
      model: 'glm-5.3-interrupt',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }]
    });
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(10_000)
      });
      await res.text();
    }

    const state = memberStateOf(h, 0);
    assert.ok(Number(state.ejected_until) > Date.now(), '连续两次中断应该触发熔断');

    // 熔断后第二条请求会跳过 A 直接打 B；让 B 也断流两次把两个成员都熔断，
    // 第三条请求才只能返回 503（否则仍有可用成员，返回 200 才是对的）。
    h.haStore.saveMemberState(h.service.members[1].id, { consecutiveFail: 1, lastFailAt: Date.now() - 1000 });
    const res = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(10_000)
    });
    assert.equal(res.status, 200);
    assert.equal(decodeURIComponent(res.headers.get('x-ha-winner') || ''), '中断渠道B/glm-5.3');
    await res.text();

    const third = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(20_000)
    });
    assert.equal(third.status, 503, '两个成员都在熔断中，只能 503');
    const json = await third.json();
    assert.ok(Array.isArray(json.ha.chain));
    assert.ok(json.ha.chain.every((a) => a.status === 'skipped'));
    assert.ok(json.ha.chain.every((a) => a.status !== 'ok'));
  } finally {
    await h.close();
  }
});

test('客户端主动断开：请求记 aborted，不算成员失败也不熔断', async () => {
  const h = await createHarness('client');
  try {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${h.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'glm-5.3-interrupt',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }),
      signal: controller.signal
    });
    const reader = res.body.getReader();
    await reader.read();
    controller.abort();
    try { await reader.cancel(); } catch { /* 已取消 */ }

    // 等后端把关闭事件处理完
    await new Promise((resolve) => setTimeout(resolve, 400));

    const row = h.haStore.listRequests({ hours: 0, limit: 5 })
      .find((r) => r.public_model === 'glm-5.3-interrupt');
    assert.ok(row, '应该写入 ha_requests');
    assert.equal(row.status, 'aborted', '客户端断开不能记成功，也不该记上游故障');
    assert.equal(row.error_kind, 'client_aborted');

    const attempt = h.haStore.listAttempts(row.id)[0];
    assert.equal(attempt.status, 'interrupted');
    assert.equal(attempt.reason, 'client_aborted');

    const state = memberStateOf(h, 0);
    assert.equal(Number(state.consecutive_fail ?? 0), 0, '客户端断开不能计成员失败');
    assert.equal(Number(state.ejected_until ?? 0), 0, '客户端断开不能熔断成员');
  } finally {
    await h.close();
  }
});

test('进程重启收口：interrupted / aborted 的 running 记录也会被标记为未完成', async () => {
  const h = await createHarness('interrupted');
  try {
    const now = Date.now();
    for (const id of ['req-running', 'req-interrupted', 'req-aborted']) {
      h.haStore.insertRequest({ id, serviceId: null, serviceName: 's', publicModel: 'm', source: 'proxy', stream: true, status: 'running', ts: now });
    }
    h.haStore.finishRequest('req-interrupted', { status: 'interrupted', errorKind: 'stream_interrupted', errorMsg: '流式传输中断' });
    h.haStore.finishRequest('req-aborted', { status: 'aborted', errorKind: 'client_aborted', errorMsg: '客户端提前断开' });

    const n = h.haStore.markRunningAborted();
    assert.equal(n, 1, '只有真正还在 running 的那条应该被收口');
    assert.equal(h.haStore.getRequest('req-running').status, 'failed');
    assert.equal(h.haStore.getRequest('req-interrupted').status, 'interrupted');
    assert.equal(h.haStore.getRequest('req-aborted').status, 'aborted');
  } finally {
    await h.close();
  }
});

test('统计口径一致：failed 与 interrupted 分列，恒等式成立（页面两处「失败」不得打架）', async () => {
  const h = await createHarness('interrupted');
  try {
    const now = Date.now();
    const insert = (id, status, kind) => h.haStore.insertRequest({
      id, serviceId: h.serviceId, serviceName: '流式中断验证', publicModel: 'glm-5.3-interrupt',
      source: 'proxy', stream: true, status: 'running', ts: now
    });
    insert('r-ok');
    h.haStore.finishRequest('r-ok', { status: 'ok', attempts: 1 });
    insert('r-broken');
    h.haStore.finishRequest('r-broken', { status: 'interrupted', errorKind: 'stream_interrupted' });
    insert('r-abort');
    h.haStore.finishRequest('r-abort', { status: 'aborted', errorKind: 'client_aborted' });

    const stats = h.haStore.stats(h.serviceId, now - 60_000);
    assert.equal(stats.total, 3, 'total 仍是真实请求数，便于「多少人在用」这类展示');
    assert.equal(stats.rated, 2, '可用率分母要扣掉客户端主动取消');
    assert.equal(stats.ok, 1, '只有真正跑完的请求才算成功');
    assert.equal(stats.failed, 0);
    assert.equal(stats.interrupted, 1, '中断单独计数，便于和「上游炸了」区分');
    assert.equal(stats.aborted, 1, '客户端取消也单独计数');
    assert.equal(stats.successRate, 50, '有中断在，可用率不能是 100%，也不能把用户取消算进去');

    // 恒等式 1：ok + failed + interrupted + aborted = total
    assert.equal(stats.ok + stats.failed + stats.interrupted + stats.aborted, stats.total,
      '四个终态必须把 total 铺满，否则页面上会有请求凭空消失');
    // 恒等式 2：rated = total - aborted
    assert.equal(stats.rated, stats.total - stats.aborted);

    // 小时桶（页面热力图/可用率）必须与顶部统计块完全同口径：
    // failed 严格等于 failed，interrupted 单列。合并会让两个「失败 N」对不上。
    const buckets = h.haStore.hourlyAll(now - 60_000);
    const bucket = buckets.find((b) => b.service_id === h.serviceId);
    assert.equal(Number(bucket.total), 3);
    assert.equal(Number(bucket.rated), 2);
    assert.equal(Number(bucket.ok), 1);
    assert.equal(Number(bucket.failed), 0, 'hourlyAll 的 failed 不能再把中断并进去');
    assert.equal(Number(bucket.interrupted), 1);
    assert.equal(Number(bucket.aborted), 1);
    assert.equal(Number(bucket.ok) + Number(bucket.failed) + Number(bucket.interrupted) + Number(bucket.aborted),
      Number(bucket.total));
    assert.equal(Number(bucket.rated), Number(bucket.total) - Number(bucket.aborted));
    // 两处数字逐项相等（这就是用户看到的「失败 N」）
    assert.equal(Number(bucket.failed), stats.failed);
    assert.equal(Number(bucket.interrupted), stats.interrupted);
    assert.equal(Number(bucket.aborted), stats.aborted);
    assert.equal(Number(bucket.ok), stats.ok);
    // 前端用的就是这个口径：可用率 = ok / rated
    assert.equal(Math.round((Number(bucket.ok) / Number(bucket.rated)) * 1000) / 10, 50);
    const service = h.ha.overview().services.find((s) => s.id === h.serviceId);
    assert.equal(service.availability, 50, '页面可用率必须把中断算成不可用');
    // 折到 24h 全局序列后同样要保持恒等式
    const globalBucket = h.ha.overview().series.find((b) => b.ts === bucket.bucket);
    assert.equal(globalBucket.interrupted, 1);
    assert.equal(globalBucket.aborted, 1);
    assert.equal(globalBucket.failed, 0);

    // 成员承接统计：同口径分列，skipped 与客户端取消都不进分母
    const memberId = h.service.members[0].id;
    h.haStore.insertAttempt({ requestId: 'r-ok', seq: 1, memberId, status: 'ok' });
    h.haStore.insertAttempt({ requestId: 'r-broken', seq: 1, memberId, status: 'interrupted', reason: 'stream_interrupted' });
    h.haStore.insertAttempt({ requestId: 'r-abort', seq: 1, memberId, status: 'interrupted', reason: 'client_aborted' });
    // skipped 的 attempt 属于「压根没调这个成员」，不该拉低成员成功率
    const skipId = 'r-skip';
    h.haStore.insertRequest({ id: skipId, serviceId: h.serviceId, serviceName: '流式中断验证', publicModel: 'glm-5.3-interrupt', source: 'proxy', stream: true, status: 'running', ts: now });
    h.haStore.finishRequest(skipId, { status: 'failed', skipped: 1, failures: 0 });
    h.haStore.insertAttempt({ requestId: skipId, seq: 1, memberId, status: 'skipped', reason: 'cooldown' });
    const memberStat = h.haStore.memberStatsAll(now - 60_000).find((m) => m.member_id === memberId);
    assert.equal(Number(memberStat.total), 2, '客户端取消与 skipped 都不该算成成员承接');
    assert.equal(Number(memberStat.ok), 1);
    assert.equal(Number(memberStat.failed), 0, 'memberStats 的 failed 也不再并进中断');
    assert.equal(Number(memberStat.interrupted), 1, '中断在成员维度单列');
    assert.equal(Number(memberStat.ok) + Number(memberStat.failed) + Number(memberStat.interrupted),
      Number(memberStat.total), '成员视图同样要能铺满');
    // 页面拿到的成员成功率与上面这些数字自洽
    const memberView = h.ha.overview().services.find((s) => s.id === h.serviceId)
      .members.find((m) => m.id === memberId);
    assert.equal(memberView.stats24h.ok, 1);
    assert.equal(memberView.stats24h.failed, 0);
    assert.equal(memberView.stats24h.interrupted, 1);
    assert.equal(memberView.stats24h.total, 2);
  } finally {
    await h.close();
  }
});
