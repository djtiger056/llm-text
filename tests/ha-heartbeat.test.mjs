/**
 * HA 首包识别：心跳/注释行/空 delta 不是「首包成功」（P1-2 回归）。
 *
 * 现场是渠道先回 `: ping` 心跳、再回 error 或干脆一直只发心跳，HA 只看第一块字节的
 * looksLikeStreamError()，于是：心跳被当成成功首包 → 开始向客户端转发 → 线上再出错
 * 已经来不及换成员，用户拿到半截或一段 error JSON，而路由把这条渠道记成「成功」。
 *
 * 这里要求：正式发送前必须扫到「第一条有效内容事件」才算首包成功；
 *   - 注释行 / 空行 / 空 delta 是 keepalive，继续等，但要原样透传给客户端；
 *   - 跨 TCP 分片的不完整 SSE 事件必须先拼帧再判断，不能把半截 payload 当结论；
 *   - 首块里出现 error 载荷 → upstream_error，仍可换下一个成员；
 *   - 只发心跳不出字 → first_packet_timeout（复用服务的超时预算），也能换成员。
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 可编排的假上游：script 按顺序写出字节片段，用来复现分片、心跳、半截帧。
 * 每个片段是 [延迟毫秒, 文本]。
 */
function startScriptedUpstream(script) {
  const state = { calls: 0 };
  const server = http.createServer(async (req, res) => {
    state.calls++;
    for await (const _ of req) { /* 读空请求体 */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let closed = false;
    res.on('close', () => { closed = true; });
    for (const [delay, text] of script) {
      if (delay) await sleep(delay);
      if (closed) return;
      try { res.write(text); } catch { return; }
    }
    await sleep(20);
    if (!closed) res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}/v1`,
      get calls() { return state.calls; },
      close: () => new Promise((done) => server.close(done))
    }));
  });
}

const chunk = (content, extra = '') => `data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":${JSON.stringify(content)}}${extra}}]}\n\n`;
const DONE = 'data: [DONE]\n\n';

/** 正常渠道：一个词 + [DONE] */
const NORMAL = [[0, chunk('OK', ',"finish_reason":"stop"')], [10, DONE]];

async function createHarness(scripts, { timeoutMs = 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ha-heartbeat-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const haStore = new HaStore(store.db);
  const ha = createHaRouter({ store, haStore });
  const upstreams = [];
  const members = [];

  for (let i = 0; i < scripts.length; i++) {
    const up = await startScriptedUpstream(scripts[i]);
    upstreams.push(up);
    const channelId = store.createChannel({
      name: `心跳渠道${String.fromCharCode(65 + i)}`,
      baseUrl: up.base,
      apiKey: 'sk-test',
      provider: 'openai'
    });
    const targetId = store.createTarget(channelId, { model: 'glm-5.3', timeoutMs });
    members.push({ channelId, targetId, up });
  }

  const created = ha.createService({
    name: '首包识别验证',
    publicModel: 'glm-5.3-heartbeat',
    strategy: 'ordered',
    cooldownSec: 30,
    requireToken: false,
    members: members.map((m) => ({ targetId: m.targetId }))
  });
  // 首包预算复用服务超时；测试里改小以免等 2 分钟
  haStore.updateService(created.service.id, { timeoutMs });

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
    async call() {
      const res = await fetch(`http://127.0.0.1:${gateway.address().port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.3-heartbeat',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }]
        }),
        signal: AbortSignal.timeout(20_000)
      });
      const text = await res.text();
      return { status: res.status, text, headers: res.headers };
    },
    requestRow() {
      return haStore.listRequests({ hours: 0, limit: 5 }).find((r) => r.public_model === 'glm-5.3-heartbeat');
    },
    async close() {
      gateway.closeAllConnections?.();
      await new Promise((done) => gateway.close(done));
      await Promise.all(upstreams.map((u) => u.close()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('首个数据块是 ": ping" 心跳时继续等真内容，心跳原样透传且只算 1 次尝试', async () => {
  const h = await createHarness([
    [[0, ': ping\n\n'], [40, chunk('你好')], [40, chunk('。', ',"finish_reason":"stop"')], [10, DONE]],
    NORMAL
  ]);
  try {
    const res = await h.call();
    assert.equal(res.status, 200);
    assert.match(res.text, /: ping/, '心跳要透传，客户端可能依赖 keepalive');
    assert.match(res.text, /"content":"你好"/, '必须等到真正的内容');
    assert.match(res.text, /"content":"。"/);
    assert.match(res.text, /\[DONE\]/, '尾部要完整转发');
    assert.equal(decodeURIComponent(res.headers.get('x-ha-winner') || ''), '心跳渠道A/glm-5.3');
    assert.equal(res.headers.get('x-ha-failovers'), '0', '心跳不是失败，不该换成员');

    const row = h.requestRow();
    assert.equal(row.status, 'ok');
    const chain = h.haStore.listAttempts(row.id);
    assert.equal(chain.length, 1);
    assert.equal(chain[0].status, 'ok');
  } finally {
    await h.close();
  }
});

test('心跳之后才出现的 error 载荷仍然算失败，可以换到下一个成员', async () => {
  const h = await createHarness([
    [[0, ': ping\n\n'], [40, 'data: {"error":{"message":"quota exceeded"}}\n\n']],
    NORMAL
  ]);
  try {
    const res = await h.call();
    assert.equal(res.status, 200);
    assert.equal(decodeURIComponent(res.headers.get('x-ha-winner') || ''), '心跳渠道B/glm-5.3');
    assert.equal(res.headers.get('x-ha-failovers'), '1');
    assert.doesNotMatch(res.text, /quota exceeded/, '上游错误不能泄露给客户端');
    assert.match(res.text, /OK/);

    const row = h.requestRow();
    assert.equal(row.status, 'ok');
    const chain = h.haStore.listAttempts(row.id);
    assert.deepEqual(chain.map((a) => a.status), ['failed', 'ok']);
    assert.equal(chain[0].reason, 'upstream_error');
    assert.match(chain[0].error_msg, /quota exceeded/);
  } finally {
    await h.close();
  }
});

test('被 TCP 分片切开的不完整 SSE 帧先拼帧再判断：半截 error 不能当首包成功', async () => {
  const h = await createHarness([
    // 第一块只有半个事件（没有换行结尾），第二块补完；只看第一块会把半截 JSON 当垃圾放过去
    [[0, 'data: {"error":{"message":"upstream exploded"}'], [30, '}\n\n']],
    NORMAL
  ]);
  try {
    const res = await h.call();
    assert.equal(res.status, 200);
    assert.equal(decodeURIComponent(res.headers.get('x-ha-winner') || ''), '心跳渠道B/glm-5.3');
    assert.equal(res.headers.get('x-ha-failovers'), '1');
    assert.doesNotMatch(res.text, /exploded/);

    const chain = h.haStore.listAttempts(h.requestRow().id);
    assert.equal(chain[0].status, 'failed');
    assert.equal(chain[0].reason, 'upstream_error');
  } finally {
    await h.close();
  }
});

test('只发心跳不出字：超预算记 first_packet_timeout 并换成员，不让客户端干等', async () => {
  const heartbeats = Array.from({ length: 40 }, () => [100, ': ping\n\n']);
  const h = await createHarness([[[0, ': ping\n\n'], ...heartbeats], NORMAL], { timeoutMs: 3000 });
  try {
    const res = await h.call();
    assert.equal(res.status, 200);
    assert.equal(decodeURIComponent(res.headers.get('x-ha-winner') || ''), '心跳渠道B/glm-5.3');
    assert.match(res.text, /OK/);

    const chain = h.haStore.listAttempts(h.requestRow().id);
    assert.deepEqual(chain.map((a) => a.status), ['failed', 'ok']);
    assert.equal(chain[0].reason, 'first_packet_timeout');
    // 只发心跳的成员要被记成失败，后续可以被熔断
    const state = h.haStore.getMemberState(h.service.members[0].id) || {};
    assert.equal(Number(state.consecutive_fail), 1);
  } finally {
    await h.close();
  }
});

test('空 delta 心跳事件先透传，等到有效内容才判定首包成功', async () => {
  const h = await createHarness([
    [[0, 'data: {"choices":[{"index":0,"delta":{}}]}\n\n'],
      [30, chunk('真正的内容', ',"finish_reason":"stop"')],
      [10, DONE]],
    NORMAL
  ]);
  try {
    const res = await h.call();
    assert.equal(res.status, 200);
    assert.match(res.text, /"delta":\{\}/, '空 delta 心跳要透传');
    assert.match(res.text, /真正的内容/);
    assert.equal(res.headers.get('x-ha-failovers'), '0');
    const chain = h.haStore.listAttempts(h.requestRow().id);
    assert.equal(chain.length, 1);
    assert.equal(chain[0].status, 'ok');
  } finally {
    await h.close();
  }
});

test('首块就是有效内容时不做额外等待（不引入延迟）', async () => {
  const h = await createHarness([NORMAL, NORMAL]);
  try {
    const started = Date.now();
    const res = await h.call();
    assert.equal(res.status, 200);
    assert.match(res.text, /OK/);
    assert.ok(Date.now() - started < 2000, '正常渠道不该因为扫描首包而变慢');
    assert.equal(h.members[1].up.calls, 0, '第一个成员成功就不该打第二个');
  } finally {
    await h.close();
  }
});
