/*
 * 独立验收脚本（lead 编写）：批次2 + 批次3 的行为验证。
 * 直接调用被测模块的公开 API，不复用执行者写的测试，避免「测试和实现一起错」。
 *
 * 运行：node scripts/verify-batch23-acceptance.mjs
 */
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { MonitorStore } from '../monitor/store.js';
import { MonitorScheduler } from '../monitor/scheduler.js';
import { nextState } from '../monitor/score.js';
import { createMonitorRouter } from '../monitor/api.js';
import { AUTH_TOKEN } from '../monitor/config.js';
import { SpeedHistoryStore } from '../speed-history.js';

const results = [];
function check(name, pass, detail = '') {
  results.push({ name, pass, detail });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

/* ---------------- P2-4：连续成功 5 次才恢复 ---------------- */
{
  let state = { state: 'down', consecutive_fail: 3, consecutive_ok: 0 };
  const settings = { consecutiveFail: 3, recoverSuccess: 5 };
  const seen = [];
  for (let i = 0; i < 5; i++) {
    state = nextState(state, { ok: true, state: 'up' }, settings);
    seen.push(state.state);
  }
  check('P2-4 recoverSuccess=5 时前 4 次仍是 recovering',
    seen.slice(0, 4).every((s) => s === 'recovering'), '实际序列：' + seen.join(' -> '));
  check('P2-4 第 5 次才变 up', seen[4] === 'up', '第5次=' + seen[4]);
}

/* ---------------- P2-5：探测间隔平均值不失真 ---------------- */
{
  const dir = mkdtempSync(join(tmpdir(), 'lead-b23-'));
  const realRandom = Math.random;
  try {
    const store = new MonitorStore(join(dir, 'monitor.db'));
    const scheduler = new MonitorScheduler({ store, logger: { log() {}, error() {} } });
    const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1', apiKey: 'k' });
    const tid = store.createTarget(cid, { model: 'm', intervalSec: 300, levels: 'l1,l2,l3' });
    const target = store.getTarget(tid);

    Math.random = () => 0.5; // 0.9 + 0.5*0.2 = 1.0，无抖动
    const state = { state: 'up' };
    scheduler.scheduleNext(target, state, {}, 1000000);
    check('P2-5 无抖动时间隔等于配置值 300s', state.next_probe_at - 1000000 === 300000,
      'wait=' + (state.next_probe_at - 1000000));

    // 报告的真实病灶不是「单次抖动」，而是「抖动被累积放大」：
    // 每次以 now 为基准排期，多等的 tick 取整 + 探测耗时都会叠进去，300s 变 570s。
    // 用真随机跑 200 轮（模拟 200 次探测），平均间隔必须收敛在配置值附近。
    Math.random = realRandom;
    let now = 1000000;
    const s2 = { state: 'up' };
    scheduler.scheduleNext(target, s2, {}, now);
    const gaps = [];
    for (let i = 0; i < 200; i += 1) {
      gaps.push(s2.next_probe_at - now);
      now = s2.next_probe_at;
      scheduler.scheduleNext(target, s2, {}, now);
    }
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const drift = Math.abs(avg - 300000) / 300000;
    const total = gaps.reduce((a, b) => a + b, 0);
    check('P2-5 连续 200 轮后平均间隔收敛在配置值（偏差 <2%）', drift < 0.02,
      '平均 ' + Math.round(avg) + 'ms，偏差 ' + (drift * 100).toFixed(2) + '%');

    // 报告里 300s 配置变成 570s 的直接原因是「抖动后到点，但层级判定认为没到」。
    // 复现：上次实际探测在 T，按 -5% 抖动排到 T+285s；到点时必须判 L3 到期。
    Math.random = () => 0.25; // 抖动系数 0.95
    const traceTarget = { ...store.getTarget(tid), levels: 'l3', state: 'up', last_l3_at: 4000000 };
    const plannedState = { state: 'up', next_probe_at: 4285000 }; // = T + 285s
    const willRun = scheduler.dueLevels(traceTarget, plannedState.next_probe_at);
    check('P2-5 抖动提前到点时必须跑 L3（否则会等到下一轮 = 2 倍间隔）',
      willRun.indexOf('l3') !== -1,
      '距上次 L3 ' + (plannedState.next_probe_at - traceTarget.last_l3_at) + 'ms，dueLevels=' + JSON.stringify(willRun));

    Math.random = () => 0.5;
    const downState = { state: 'down' };
    scheduler.scheduleNext(target, downState, { downIntervalSec: 60 }, 2000000);
    const downWait = downState.next_probe_at - 2000000;
    check('P2-5 故障复探按 downIntervalSec=60s 放行', Math.abs(downWait - 60000) <= 6000,
      'wait=' + downWait);

    store.close();
  } finally {
    Math.random = realRandom;
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- P2-6：无到期层级时不能每秒重复调度 ---------------- */
{
  const dir = mkdtempSync(join(tmpdir(), 'lead-b23b-'));
  try {
    const store = new MonitorStore(join(dir, 'monitor.db'));
    const scheduler = new MonitorScheduler({ store, logger: { log() {}, error() {} } });
    const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1', apiKey: 'k' });
    // 只开 L4：间隔 6h，必然「没有到期层级」
    const tid = store.createTarget(cid, { model: 'm', intervalSec: 300, levels: 'l4' });
    store.saveState(tid, { ...(store.getState(tid) || {}), state: 'up', next_probe_at: Date.now() - 1000, last_l4_at: Date.now() });
    const row = store.listRunnable().find((t) => t.id === tid);
    await scheduler.runTargetRow(row, { manual: false });
    const after = store.getState(tid);
    const due = store.listRunnable().filter((t) => (Number(t.next_probe_at) || 0) <= Date.now());
    check('P2-6 无到期层级时 next_probe_at 被写回数据库',
      Number(after.next_probe_at) > Date.now() && !due.some((t) => t.id === tid),
      'next_probe_at=' + after.next_probe_at + ' now=' + Date.now() + ' 仍到期目标=' + due.length);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- P3-9 / P3-10 ---------------- */
{
  const store = new MonitorStore(':memory:');
  const cid = store.createChannel({ name: 'on', baseUrl: 'https://example.invalid' });
  const off = store.createChannel({ name: 'off', baseUrl: 'https://example.invalid', enabled: false });
  const live = store.createTarget(cid, { model: 'live' });
  const dead = store.createTarget(off, { model: 'dead' });

  const now = Date.now();
  store.openIncident(dead, 'critical', 'server', '停用渠道不该出现在异常列表');
  store.openIncident(live, 'warning', 'slow', '真实异常');
  for (let i = 0; i < 40; i += 1) {
    store.insertProbe({ target_id: live, ts: now - 1000 - i * 10, level: 'l1', ok: true, state: 'up' });
  }
  store.insertProbe({ target_id: live, ts: now - 4000, level: 'l4', ok: true, state: 'up', ttft_ms: 999 });

  const app = express();
  app.use(createMonitorRouter({ store, scheduler: { status: () => ({}) } }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const res = await fetch('http://127.0.0.1:' + server.address().port + '/overview', {
    headers: { Authorization: 'Bearer ' + AUTH_TOKEN }
  });
  const body = await res.json();
  server.close();
  store.close();

  const incidentModels = (body.incidents || []).map((i) => i.model);
  check('P3-9 停用渠道不出现在大屏异常事件中', incidentModels.indexOf('dead') === -1,
    '事件里的模型：' + JSON.stringify(incidentModels));

  const card = (body.cards || []).find((c) => c.model === 'live');
  check('P3-10 低频 L4 记录不会被高频 L1 挤掉', !!(card && card.lastByLevel && card.lastByLevel.l4),
    'lastByLevel.l4 = ' + JSON.stringify(card && card.lastByLevel && card.lastByLevel.l4));
}

/* ---------------- P2-8：没有数据的指标不能变成 0 ---------------- */
{
  const dir = mkdtempSync(join(tmpdir(), 'lead-b3-'));
  try {
    const file = join(dir, 'speed-history.json');
    const store = new SpeedHistoryStore({ file });
    const rec = await store.record({
      model: 'm1', url: 'https://x.test',
      metrics: { ttft: null, totalTime: null, tokensPerSecond: null, tokensPerSecondRaw: null, streamWindow: null, tokens: 0 }
    });
    check('P2-8 ttft 为 null 时不能存成 0', rec.ttft === null, 'ttft=' + JSON.stringify(rec.ttft));
    check('P2-8 生成速度为 null 时不能存成 0', rec.tps === null, 'tps=' + JSON.stringify(rec.tps));
    check('P2-8 原始速度为 null 时不能存成 0', rec.tpsRaw === null, 'tpsRaw=' + JSON.stringify(rec.tpsRaw));
    check('P2-8 未提供的流式窗口不能存成 0', rec.streamWindow === null, 'streamWindow=' + JSON.stringify(rec.streamWindow));

    const reread = new SpeedHistoryStore({ file });
    const list = await reread.list();
    check('P2-8 重新读取后仍然是 null', !!(list[0] && list[0].ttft === null && list[0].streamWindow === null),
      JSON.stringify(list[0] && { ttft: list[0].ttft, streamWindow: list[0].streamWindow }));

    const zero = await store.record({ model: 'm2', url: 'https://x.test', metrics: { ttft: 0, streamWindow: 0, tokens: 0 } });
    check('P2-8 显式传入 0 仍然保留为 0', zero.ttft === 0 && zero.streamWindow === 0,
      'ttft=' + zero.ttft + ' streamWindow=' + zero.streamWindow);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- P3-11：LOG_ROOT 不能绕过 LOG_DIR ---------------- */
{
  const src = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const hardcoded = src.indexOf("const LOG_ROOT = join(__dirname, 'logs')") !== -1;
  check('P3-11 server.js 的 LOG_ROOT 不再硬编码 __dirname/logs', !hardcoded,
    hardcoded ? '仍存在硬编码' : '已跟随 LOG_DIR');
  const vadHardcoded = src.indexOf("const VAD_SERVICE_LOG = join(__dirname") !== -1;
  check('P3-11 VAD 日志也跟随日志根目录', !vadHardcoded);
}

const failed = results.filter((r) => !r.pass);
console.log('');
console.log('共 ' + results.length + ' 项，通过 ' + (results.length - failed.length) + '，失败 ' + failed.length);
process.exit(failed.length ? 1 : 0);