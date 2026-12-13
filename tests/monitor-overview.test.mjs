import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { MonitorStore } from '../monitor/store.js';
import { createMonitorRouter } from '../monitor/api.js';
import { AUTH_TOKEN } from '../monitor/config.js';

test('overview includes the current hour and lists disabled targets without counting them', async t => {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  const baseUrl = 'https://example.invalid';
  const cid = store.createChannel({ name: 'one', baseUrl });
  const other = store.createChannel({ name: 'two', baseUrl, enabled: false });
  const active = store.createTarget(cid, { model: 'active' });
  const off = store.createTarget(cid, { model: 'off', enabled: false });
  const paused = store.createTarget(other, { model: 'paused' });
  const ts = Date.now();
  store.bumpRollup({ target_id: active, ts, ok: true, ttft_ms: 123 });
  store.bumpRollup({ target_id: off, ts, ok: false });
  const app = express();
  app.use(createMonitorRouter({ store }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/overview`, {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
  });
  assert.equal(response.status, 200);
  const { cards, disabled, summary, generatedAt } = await response.json();
  assert.deepEqual(cards.map(c => c.id), [active]);
  assert.deepEqual(new Set(disabled.map(c => c.id)), new Set([off, paused]));
  assert.ok(disabled.every(c => c.state === 'disabled' && !('baseUrl' in c)));
  assert.equal(summary.total, 1);
  assert.equal(summary.probes24h, 1);
  assert.equal(summary.availability, 1);
  const series = cards[0].series;
  assert.equal(series.length, 24);
  assert.equal(series.at(-1).t, Math.floor(generatedAt / 3600000) * 3600000);
  assert.equal(series.find(h => h.total)?.ttft, 123);
});

/** 起一个内存库 + 一次性 HTTP 服务，返回取数函数 */
async function withRouter(t, fn) {
  const store = new MonitorStore(':memory:');
  const app = express();
  app.use(createMonitorRouter({ store, scheduler: { status: () => ({}) } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); store.close(); });
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (pathname) => {
    const res = await fetch(base + pathname, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    assert.equal(res.status, 200);
    return res.json();
  };
  return fn({ store, get });
}

/**
 * 回归（P3-9）：停用目标的异常事件不该出现在「当前异常」视图里。
 *
 * 运行概览已经把停用目标单独列进 disabled、不计入在线状态；异常事件却按全量取，
 * 于是点了停用的渠道仍在告警横幅上——两个视图对同一份数据给了两种结论。
 * 事件本身不删（被停用的那一刻确实出过故障，事后仍要能查到），只是不再复现。
 */
test('disabled targets stay out of the current incident list', async t => {
  await withRouter(t, async ({ store, get }) => {
    const baseUrl = 'https://example.invalid';
    const liveChannel = store.createChannel({ name: 'live', baseUrl });
    const offChannel = store.createChannel({ name: 'off', baseUrl, enabled: false });
    const live = store.createTarget(liveChannel, { model: 'live-model' });
    const dead = store.createTarget(offChannel, { model: 'dead-channel-model' });
    const switchedOff = store.createTarget(liveChannel, { model: 'switched-off-model', enabled: false });

    store.openIncident(dead, 'critical', 'server', '渠道已停用');
    store.openIncident(switchedOff, 'warning', 'slow', '目标已停用');
    store.openIncident(live, 'warning', 'slow', '真实异常');

    const overview = await get('/overview');
    const models = overview.incidents.map(i => i.model);
    assert.deepEqual(models, ['live-model'], '只有启用的目标能出现在当前异常事件里');

    // 停用目标不计入在线状态、也不再出现在异常事件里，两个视图口径一致
    assert.equal(overview.summary.total, 1);
    assert.deepEqual(overview.cards.map(c => c.model), ['live-model']);
    assert.deepEqual(new Set(overview.disabled.map(c => c.id)), new Set([dead, switchedOff]));

    // /incidents 是同一个视图的另一个入口，口径必须一致
    const incidentsApi = await get('/incidents?open=1&limit=50');
    assert.deepEqual(incidentsApi.incidents.map(i => i.model), ['live-model']);

    // 老事件没有被删除：查全部（不限 open）时仍能看到，供事后追查
    const history = await get('/incidents?limit=50');
    assert.deepEqual(
      new Set(history.incidents.map(i => i.model)),
      new Set(['live-model', 'dead-channel-model', 'switched-off-model'])
    );
  });
});

/**
 * 回归（P3-10）：抽屉里的 L1→L4 链路不能因为 L1 频次高就丢掉 L4。
 *
 * 原来按「最近 32 条不分层」取样再找各层，L1 每轮都跑、L4 几小时才跑一次，
 * 32 条常常只覆盖到 L1/L2/L3，抽屉就显示「暂无记录」，而库里明明有 L4 历史。
 * 加大 limit 只是把窗口推远一点，取「各层最近一条」才是对的。
 */
test('each level keeps its own latest probe in the drawer chain', async t => {
  await withRouter(t, async ({ store, get }) => {
    const cid = store.createChannel({ name: 'mixed', baseUrl: 'https://example.invalid' });
    const tid = store.createTarget(cid, { model: 'mixed-model', levels: 'l1,l2,l3,l4' });
    const now = Date.now();

    // 高频 L1 把窗口塞满，L4 只有一条且在最底层
    for (let i = 0; i < 60; i += 1) {
      store.insertProbe({ target_id: tid, ts: now - i * 1000, level: 'l1', ok: true, state: 'up', ttft_ms: 10 + i });
    }
    store.insertProbe({ target_id: tid, ts: now - 10 * 60_000, level: 'l4', ok: true, state: 'up', ttft_ms: 999 });

    const overview = await get('/overview');
    const card = overview.cards.find(c => c.id === tid);
    assert.ok(card, '卡片应存在');
    assert.ok(card.lastByLevel.l1, 'L1 应取到最近一条');
    assert.equal(card.lastByLevel.l1.ttftMs, 10, 'L1 必须是最新的那条，而不是窗口里任意一条');
    assert.ok(card.lastByLevel.l4, 'L4 有历史，不能显示「暂无记录」');
    assert.equal(card.lastByLevel.l4.ttftMs, 999);
    assert.equal(card.lastByLevel.l4.ok, true);
    // 没有任何记录的层仍是 null，前端据此显示「暂无记录」
    assert.equal(card.lastByLevel.l2, null);
    assert.equal(card.lastByLevel.l3, null);
  });
});
