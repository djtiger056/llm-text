/**
 * 费用账本：落库聚合 + /costs 接口。
 *
 * 重点盯三类会算错账的地方：
 *   1. 哪些层要记账（L1/L2 不发计费请求，不能算成 0 元但占一次「探测」）；
 *   2. 按天切分的日界（本地日 / 固定偏移，不是 UTC）；
 *   3. 单价的三级回落（模型 > 渠道 > 全局）与「未填价格时不能假装免费又显示有花销」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { MonitorStore } from '../monitor/store.js';
import { createMonitorRouter } from '../monitor/api.js';
import { AUTH_TOKEN } from '../monitor/config.js';
import { DAY_MS } from '../monitor/pricing.js';

const quiet = { error() {}, log() {}, warn() {} };

function fixture(t, opts = {}) {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  if (opts.settings) store.saveSettings(opts.settings);
  const cid = store.createChannel({ name: 'demo', baseUrl: 'https://example.invalid', costIn: opts.costIn, costOut: opts.costOut });
  const tid = store.createTarget(cid, { model: 'demo-model', costIn: opts.targetCostIn, costOut: opts.targetCostOut });
  return { store, cid, tid };
}

const l3 = (targetId, extra = {}) => ({
  target_id: targetId, ts: Date.now(), level: 'l3', ok: true, state: 'up',
  tokens_in: 351, tokens_out: 3, flags: {}, ...extra
});

test('只有 L3 / L4 记账：L1、L2 与零 token 请求都不产生费用行', (t) => {
  const { store, tid } = fixture(t, { settings: { costPerMTokIn: 1, costPerMTokOut: 1 } });
  assert.equal(store.bumpCost({ target_id: tid, level: 'l1', ok: true }, null), null);
  assert.equal(store.bumpCost({ target_id: tid, level: 'l2', ok: true }, null), null);
  // 网络层失败时两个 token 都是 0：请求根本没到上游，不能记
  assert.equal(store.bumpCost({ target_id: tid, level: 'l3', ok: false, tokens_in: null, tokens_out: null }, null), null);
  const hit = store.bumpCost(l3(tid), null);
  assert.ok(hit, 'L3 有 usage 时应记账');
  assert.equal(hit.level, 'l3');
  assert.deepEqual(store.listCostDays(tid, { days: 7 }).map((d) => d.probes), [1]);
});

test('单价三级回落：模型 > 渠道 > 全局', (t) => {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  store.saveSettings({ costPerMTokIn: 1, costPerMTokOut: 2 });
  const cid = store.createChannel({ name: 'ch', baseUrl: 'https://example.invalid', costIn: 5, costOut: 6 });
  const tid = store.createTarget(cid, { model: 'm' });
  const row = () => ({ ...store.getTarget(tid), channel_id: cid });
  assert.equal(store.priceFor(row()).in, 5, '渠道价覆盖全局');
  assert.equal(store.priceFor(row()).source, 'channel');

  store.updateTarget(tid, { costIn: 9, costOut: 10 });
  assert.equal(store.priceFor(row()).in, 9, '模型价覆盖渠道');
  assert.equal(store.priceFor(row()).source, 'target');

  store.updateTarget(tid, { costIn: 0, costOut: 0 });
  store.updateChannel(cid, { costIn: 0, costOut: 0 });
  assert.equal(store.priceFor(row()).in, 1, '都没填时回落全局');
  assert.equal(store.priceFor(row()).source, 'global');

  // 关掉全局兜底：都没填就是 none，费用记 0
  store.saveSettings({ costGlobalEnabled: false });
  assert.equal(store.priceFor(row()).source, 'none');
  assert.equal(store.priceFor(row()).in, 0);
});

test('填价格前记下的 token 不丢：补上单价后历史一起重算', (t) => {
  const { store, tid } = fixture(t);
  const hit = store.bumpCost(l3(tid), null);
  assert.equal(hit.costCents, 0, '没有单价时费用为 0');
  assert.equal(hit.tokensIn, 351, '但 token 必须照记，否则补价后历史就没了');
  assert.equal(hit.priceSource, 'none');
  assert.equal(store.costReport({ days: 7 }).today.costCents, 0, '补价前历史是 0');

  store.saveSettings({ costPerMTokIn: 100, costPerMTokOut: 100 });
  const report = store.costReport({ days: 7 });
  // 351×100/1e6 + 3×100/1e6 = 0.0354 元 = 3.54 分
  assert.ok(Math.abs(report.today.costCents - 3.54) < 1e-6, `补价后历史应一起重算，实际 ${report.today.costCents}`);
  assert.ok(Math.abs(report.last7.costYuan - 0.0354) < 1e-9);
  assert.ok(Math.abs(store.targetCostSummary(tid).costCents - 3.54) < 1e-6, '模型行的今日费用同样要重算');
});

test('费用总览用当前单价：模型级单价要生效，改价后历史跟着重算', (t) => {
  const { store, tid } = fixture(t, { targetCostIn: 100, targetCostOut: 100, settings: { costTz: '+08:00' } });
  store.bumpCost(l3(tid), null);
  let report = store.costReport({ days: 7 });
  assert.equal(report.targets[0].effectivePriceIn, 100, '模型级价格要覆盖全局（listCards 得带 cost_in）');
  assert.equal(report.pricing.configured, true, '只填了模型价也算配置了单价');
  assert.ok(Math.abs(report.today.costCents - 3.54) < 1e-6, `实际 ${report.today.costCents}`);

  store.updateTarget(tid, { costIn: 200, costOut: 200 });
  report = store.costReport({ days: 7 });
  assert.equal(report.targets[0].effectivePriceIn, 200);
  assert.ok(Math.abs(report.today.costCents - 7.08) < 1e-6, `改价后历史金额要一起变，实际 ${report.today.costCents}`);
});

test('按天汇总：同一天多次探测累加，探针数、token、估算数分别统计', (t) => {
  const { store, tid } = fixture(t, { settings: { costPerMTokIn: 100, costPerMTokOut: 100, costTz: '+08:00' } });
  const now = Date.now();
  for (let i = 0; i < 3; i += 1) store.bumpCost(l3(tid, { ts: now - i * 60_000 }), null);
  store.bumpCost(l3(tid, { ts: now - 90_000, flags: { tokensEstimated: true } }), null);
  const report = store.costReport({ days: 7 });
  const today = report.today;
  assert.equal(today.probes, 4);
  assert.equal(today.estimatedProbes, 1);
  assert.equal(today.tokensIn, 351 * 4);
  assert.equal(today.tokensOut, 3 * 4);
  // 每次 351×100/1e6 + 3×100/1e6 = 0.0354 元 = 3.54 分，四次 14.16 分
  assert.ok(Math.abs(today.costCents - 14.16) < 1e-6, `实际 ${today.costCents}`);
  assert.ok(Math.abs(report.last7.costYuan - 0.1416) < 1e-9);
});

test('按天汇总：跨日期的探测落到各自的日子，空日子补 0 而不是跳过', (t) => {
  const { store, tid } = fixture(t, { settings: { costPerMTokIn: 100, costPerMTokOut: 0, costTz: '+08:00' } });
  const now = Date.now();
  store.bumpCost(l3(tid, { ts: now }), null);
  store.bumpCost(l3(tid, { ts: now - 2 * DAY_MS }), null);
  const report = store.costReport({ days: 7 });
  assert.equal(report.series.length, 7, '7 天必须铺满 7 个桶，前端才能直接按位置画柱状图');
  const withData = report.series.filter((d) => d.probes > 0);
  assert.equal(withData.length, 2);
  assert.equal(report.total.probes, 2);
  assert.equal(report.total.activeDays, 2);
  // 每天只摊在「有探测的日子」上，不会被空日子稀释
  assert.ok(Math.abs(report.total.avgPerDayYuan - report.total.costYuan / 2) < 1e-12);
});

test('每日明细带 items：能看出当天是哪个模型花的钱', (t) => {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  store.saveSettings({ costPerMTokIn: 100, costPerMTokOut: 0 });
  const cid = store.createChannel({ name: 'ch', baseUrl: 'https://example.invalid' });
  const a = store.createTarget(cid, { model: 'model-a' });
  const b = store.createTarget(cid, { model: 'model-b' });
  const now = Date.now();
  store.bumpCost(l3(a, { ts: now }), null);
  store.bumpCost(l3(b, { ts: now, tokens_in: 702 }), null);
  const today = store.costReport({ days: 3 }).series.at(-1);
  assert.equal(today.items.length, 2);
  assert.equal(today.items[0].model, 'model-b', 'items 按花费倒序');
  assert.equal(today.items[1].model, 'model-a');
  assert.equal(today.items.reduce((s, i) => s + i.costCents, 0), today.costCents);
});

test('卡流兜底的两条请求都记账', (t) => {
  const { store, tid } = fixture(t, { settings: { costPerMTokIn: 100, costPerMTokOut: 0 } });
  const hit = store.bumpCost(l3(tid, { flags: { hedgeSalvaged: true, streamTokensIn: 300, streamTokensOut: 0 } }), null);
  assert.equal(hit.tokensIn, 351 + 300);
  assert.equal(hit.billedRequests, 2);
});

test('预测：按最近的 token 用量 × 探测间隔外推，没配置单价时明说', (t) => {
  const { store, tid } = fixture(t);
  const now = Date.now();
  store.insertProbe({ target_id: tid, ts: now, level: 'l3', ok: true, state: 'up', tokens_in: 300, tokens_out: 4 });
  let report = store.costReport({ days: 7 });
  assert.equal(report.forecast.pricedTargets, 0);
  assert.match(report.forecast.note, /单价/);

  store.saveSettings({ costPerMTokIn: 1000, costPerMTokOut: 0 });
  report = store.costReport({ days: 7 });
  // 默认间隔 300s → 288 次/天；每次输入 300 token × ¥1000/M = 0.3 元 → 86.4 元/天
  assert.equal(Math.round(report.forecast.probesPerDay), 288);
  assert.ok(Math.abs(report.forecast.costYuanPerDay - 86.4) < 1e-6, `实际 ${report.forecast.costYuanPerDay}`);
  assert.equal(report.forecast.pricedTargets, 1);
});

test('清理按独立保留期删费用行，不会跟明细一起被删光', (t) => {
  const { store, tid } = fixture(t, { settings: { costPerMTokIn: 1, costPerMTokOut: 1 } });
  const now = Date.now();
  store.bumpCost(l3(tid, { ts: now }), null);
  store.bumpCost(l3(tid, { ts: now - 400 * DAY_MS }), null);
  const cleaned = store.cleanup({ retentionDays: 7, costRetentionDays: 365 });
  assert.equal(cleaned.costs, 1, '超过 365 天的那行被删');
  assert.equal(store.listCostDays(tid, { days: 3650 }).length, 1);
});

/** 起一个内存库 + 一次性 HTTP 服务 */
async function withApi(t, settings = {}) {
  const store = new MonitorStore(':memory:');
  if (Object.keys(settings).length) store.saveSettings(settings);
  const app = express();
  app.use(express.json());
  app.use(createMonitorRouter({ store, scheduler: { status: () => ({}), settingsCache: null } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); store.close(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (pathname, opts = {}) => {
    const res = await fetch(base + pathname, {
      ...opts,
      headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/json', ...(opts.headers || {}) }
    });
    return { status: res.status, body: await res.json() };
  };
  return { store, call };
}

test('GET /costs 返回今天 / 近 7 天 / 序列 / 排行，并带上是否已配置单价', async (t) => {
  const { store, call } = await withApi(t, { costPerMTokIn: 100, costPerMTokOut: 100 });
  const cid = store.createChannel({ name: 'ch', baseUrl: 'https://example.invalid' });
  const tid = store.createTarget(cid, { model: 'm1' });
  store.bumpCost(l3(tid), null);

  const { status, body } = await call('/costs?days=7');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.series.length, 7);
  assert.equal(body.today.probes, 1);
  assert.ok(body.today.costYuan > 0);
  assert.equal(body.pricing.configured, true);
  assert.equal(body.targets.length, 1);
  assert.equal(body.targets[0].model, 'm1');
  assert.ok(body.forecast);

  const empty = await call('/costs?days=7&targetId=' + encodeURIComponent(tid));
  assert.equal(empty.body.total.probes, 1);
  assert.equal(empty.body.model, 'm1');
  assert.equal(empty.body.series.length, 7);
});

test('GET /costs?targetId= 的历史金额也按当前单价重算', async (t) => {
  const { store, call } = await withApi(t);
  const cid = store.createChannel({ name: 'ch', baseUrl: 'https://example.invalid' });
  const tid = store.createTarget(cid, { model: 'm' });
  store.bumpCost(l3(tid), null);
  const before = await call('/costs?days=7&targetId=' + encodeURIComponent(tid));
  assert.equal(before.body.total.costCents, 0, '没填价时是 0');

  await call('/settings', { method: 'PUT', body: JSON.stringify({ costPerMTokIn: 100, costPerMTokOut: 100 }) });
  const after = await call('/costs?days=7&targetId=' + encodeURIComponent(tid));
  assert.ok(after.body.total.costCents > 0, '补价后单目标视图也要重算');
  assert.equal(after.body.series.at(-1).costCents, after.body.total.costCents);
  assert.equal(after.body.pricing.effectiveIn, 100);
});

test('GET /costs 的 days 参数被夹紧，未知目标返回 404', async (t) => {
  const { call } = await withApi(t);
  assert.equal((await call('/costs?days=9999')).body.series.length, 365);
  assert.equal((await call('/costs?days=0')).body.series.length, 30, '非法值回落 30');
  assert.equal((await call('/costs?targetId=nope')).status, 404);
});

test('渠道单价会下沉到还没单独定价的模型，已定价的模型保持不变', async (t) => {
  const { store, call } = await withApi(t);
  const cid = store.createChannel({ name: 'ch', baseUrl: 'https://example.invalid' });
  const plain = store.createTarget(cid, { model: 'plain' });
  const priced = store.createTarget(cid, { model: 'priced', costIn: 7, costOut: 8 });

  const res = await call('/channels/' + cid, { method: 'PATCH', body: JSON.stringify({ costIn: 2, costOut: 3 }) });
  assert.equal(res.status, 200);
  assert.equal(res.body.channel.costIn, 2);
  const targets = res.body.channel.targets;
  assert.equal(targets.find((x) => x.id === plain).costIn, 2, '没定价的模型继承渠道价');
  assert.equal(targets.find((x) => x.id === priced).costIn, 7, '已单独定价的模型不能被覆盖');

  // 单价清空也要能生效（填 0 = 跟随上一级）
  await call('/channels/' + cid, { method: 'PATCH', body: JSON.stringify({ costIn: 0 }) });
  assert.equal(store.getChannel(cid).cost_in, 0);
});

test('模型行的今日费用在渠道列表里直接可见', async (t) => {
  const { store, call } = await withApi(t, { costPerMTokIn: 100, costPerMTokOut: 0, costTz: '+08:00' });
  const cid = store.createChannel({ name: 'ch', baseUrl: 'https://example.invalid' });
  const tid = store.createTarget(cid, { model: 'm' });
  store.bumpCost(l3(tid), null);
  const { body } = await call('/channels');
  const target = body.channels[0].targets[0];
  assert.equal(target.todayCostProbes, 1);
  assert.ok(target.todayCostYuan > 0);
  assert.equal(target.effectiveCostIn, 100);
  assert.equal(target.costSource, 'global');
});

test('PUT /settings 能保存费用相关设置，非法时区回落 local', async (t) => {
  const { store, call } = await withApi(t);
  const res = await call('/settings', {
    method: 'PUT',
    body: JSON.stringify({ costPerMTokIn: 3, costPerMTokOut: 4, costTz: 'UTC+8', costRetentionDays: 200 })
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.settings.costPerMTokIn, 3);
  assert.equal(res.body.settings.costTz, 8 * 3600_000);
  assert.equal(res.body.settings.costRetentionDays, 200);

  const bad = await call('/settings', { method: 'PUT', body: JSON.stringify({ costTz: '亚洲/上海' }) });
  assert.equal(bad.body.settings.costTz, 'local');
  assert.equal(store.getSettings().costPerMTokOut, 4, '其它字段不能被这次保存冲掉');
});
