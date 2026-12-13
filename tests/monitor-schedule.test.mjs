/**
 * 调度节拍：抖动只能打散 tick，不能改变平均间隔；
 * 没有到期层级时也要把下次探测时间写回库里，否则 tick 每秒都把它捞出来空转。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MonitorStore } from '../monitor/store.js';
import { MonitorScheduler } from '../monitor/scheduler.js';

const TICK_MS = 1000;
const quiet = { error() {}, log() {}, warn() {} };

function scheduler() {
  return new MonitorScheduler({ store: {}, logger: quiet });
}

/** 确定性伪随机：避免用 Math.random 时测试偶发飘红 */
function lcg(seed = 7) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 用可控时钟模拟调度循环：每轮先按 dueLevels 决定探哪几层，
 * 再按 scheduleNext 排下一轮，然后跳到下一个 tick 触发点。
 */
function simulate({ target, settings = {}, rounds = 240, seed = 7 }) {
  const sched = scheduler();
  const state = {
    state: 'up',
    next_probe_at: 0,
    last_l1_at: 0,
    last_l2_at: 0,
    last_l3_at: 0,
    last_l4_at: 0
  };
  const l3At = [];
  let now = 1_000_000;
  const original = Math.random;
  Math.random = lcg(seed);
  try {
    for (let i = 0; i < rounds; i += 1) {
      const row = { ...target, ...state };
      const levels = sched.dueLevels(row, now, settings);
      if (levels.includes('l3')) {
        state.last_l3_at = now;
        l3At.push(now);
      }
      sched.scheduleNext(target, state, settings, now);
      now = Math.ceil(state.next_probe_at / TICK_MS) * TICK_MS;
    }
  } finally {
    Math.random = original;
  }
  return { l3At, state };
}

function mean(list) {
  return list.reduce((a, b) => a + b, 0) / list.length;
}

test('L3 平均探测间隔等于配置值，抖动只在单次 ±10% 内波动', () => {
  const intervalSec = 300;
  const { l3At } = simulate({ target: { interval_sec: intervalSec, levels: 'l1,l2,l3' } });
  assert.ok(l3At.length > 100, `应产生足够多的 L3 探测，实际 ${l3At.length}`);
  const gaps = l3At.slice(1).map((ts, i) => ts - l3At[i]);
  const avg = mean(gaps);
  const base = intervalSec * 1000;
  assert.ok(Math.abs(avg - base) / base < 0.03,
    `平均间隔应≈${base}ms，实际 ${Math.round(avg)}ms（${(avg / base).toFixed(3)} 倍）`);
  assert.ok(Math.min(...gaps) >= base * 0.85, `单次最短间隔 ${Math.min(...gaps)}ms 偏差过大`);
  assert.ok(Math.max(...gaps) <= base * 1.15 + TICK_MS, `单次最长间隔 ${Math.max(...gaps)}ms 偏差过大`);
});

test('间隔 60s 的目标不会被调度放大成两倍', () => {
  const { l3At } = simulate({ target: { interval_sec: 60, levels: 'l1,l2,l3' }, rounds: 300, seed: 21 });
  const gaps = l3At.slice(1).map((ts, i) => ts - l3At[i]);
  const avg = mean(gaps);
  assert.ok(Math.abs(avg - 60_000) / 60_000 < 0.05, `平均间隔应≈60000ms，实际 ${Math.round(avg)}ms`);
});

test('故障状态下 L3 复探按 downIntervalSec 放行，不受 300s 地板限制', () => {
  const sched = scheduler();
  const t0 = 1_000_000;
  const row = { interval_sec: 300, levels: 'l1,l2,l3', state: 'down', last_l3_at: t0, last_l2_at: t0, last_l1_at: t0 };
  const settings = { downIntervalSec: 60 };
  // 默认 300s 间隔的目标故障后应 60s 就复探一次
  assert.ok(sched.dueLevels(row, t0 + 60_000, settings).includes('l3'), '故障后 60s 应重新探 L3');
  assert.ok(!sched.dueLevels({ ...row, state: 'up' }, t0 + 60_000, settings).includes('l3'), '正常时不提前探 L3');
  assert.ok(sched.dueLevels({ ...row, state: 'up' }, t0 + 300_000, settings).includes('l3'), '正常时按 interval 探 L3');
  // 目标自己的间隔比全局复探间隔还短时，不能因为故障被拉长
  const fast = { ...row, interval_sec: 30 };
  assert.ok(sched.dueLevels(fast, t0 + 30_000, settings).includes('l3'), '故障复探不能比模型自身间隔更慢');
});

test('故障复探的平均节拍同样贴近 downIntervalSec', () => {
  const sched = scheduler();
  const settings = { downIntervalSec: 60 };
  const target = { interval_sec: 21600, levels: 'l1,l2,l3' };
  const state = { state: 'down', next_probe_at: 0, last_l1_at: 0, last_l2_at: 0, last_l3_at: 0, last_l4_at: 0 };
  const l3At = [];
  let now = 1_000_000;
  const original = Math.random;
  Math.random = lcg(99);
  try {
    for (let i = 0; i < 200; i += 1) {
      if (sched.dueLevels({ ...target, ...state }, now, settings).includes('l3')) {
        state.last_l3_at = now;
        l3At.push(now);
      }
      sched.scheduleNext(target, state, settings, now);
      now = Math.ceil(state.next_probe_at / TICK_MS) * TICK_MS;
    }
  } finally {
    Math.random = original;
  }
  const gaps = l3At.slice(1).map((ts, i) => ts - l3At[i]);
  const avg = mean(gaps);
  assert.ok(Math.abs(avg - 60_000) / 60_000 < 0.05, `故障复探平均应≈60000ms，实际 ${Math.round(avg)}ms`);
});

test('目标没有到期层级时，下次探测时间要写回数据库并推进', async (t) => {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  const sched = new MonitorScheduler({ store, logger: quiet });
  const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1' });
  // 只开 L2：它有自己的 300s 地板，计划时间到了但 300s 没到，就会出现「没有到期层级」。
  // 这是修复后仍然真实存在的那条路径（L1 每次扫描都探，L3 由 next_probe_at 决定）。
  const id = store.createTarget(cid, { model: 'only-l2', intervalSec: 300, levels: 'l2' });
  const now = Date.now();
  store.saveState(id, {
    ...store.getState(id),
    state: 'up',
    next_probe_at: now - 5000,
    last_l2_at: now - 1000,
    last_l1_at: 111000,
    last_l3_at: 222000,
    last_l4_at: 333000
  });

  const runnableNow = () => store.listRunnable().filter((row) => (Number(row.next_probe_at) || 0) <= Date.now());
  assert.equal(runnableNow().length, 1, '前置条件：目标当前是到期的');
  const stale = store.listRunnable().find((x) => x.id === id);

  // 用同一份「过期快照」连跑三次：模拟 tick 每轮拿着同一批到期行进来。
  // 关键是第一次就必须把新时间写回库，并且之后不能被往回挪。
  for (let i = 0; i < 3; i += 1) {
    const out = await sched.runTargetRow(stale, { settings: store.getSettings() });
    assert.equal(out, null, '没有到期层级时不应产生探测');
    const after = store.getState(id).next_probe_at;
    assert.ok(after >= Date.now() + 200_000,
      `第 ${i + 1} 次调用后应排到约一个间隔之后，实际 ${after - Date.now()}ms`);
    assert.equal(runnableNow().length, 0, `第 ${i + 1} 次调用后 tick 不应再把它当成到期任务`);
  }

  const state = store.getState(id);
  assert.equal(state.state, 'up', '只推进时间，不该动状态');
  // 只改 next_probe_at：其它层的最近探测时间必须原样保留，
  // 否则每 tick 都会把 L2/L4 的节奏重置，等于永远探不到它们。
  assert.equal(Number(state.last_l1_at), 111000, '不应覆盖其它层级时间戳');
  assert.equal(Number(state.last_l3_at), 222000);
  assert.equal(Number(state.last_l4_at), 333000);
  assert.equal(Number(state.last_l2_at), now - 1000, 'L2 自己的时间戳应保持调用方传入的值');
});

test('多个目标同时没有到期层级时，各自独立推进而不是互相覆盖', async (t) => {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  const sched = new MonitorScheduler({ store, logger: quiet });
  const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1' });
  const ids = ['a', 'b'].map((m) => store.createTarget(cid, { model: m, intervalSec: 300, levels: 'l2' }));
  const now = Date.now();
  for (const id of ids) {
    store.saveState(id, { ...store.getState(id), state: 'up', next_probe_at: now - 1000, last_l2_at: now - 1000 });
  }
  for (const row of store.listRunnable()) await sched.runTargetRow(row, { settings: store.getSettings() });
  for (const id of ids) {
    assert.ok(store.getState(id).next_probe_at > Date.now() + 200_000, `目标 ${id} 的时间也该被推进`);
  }
  assert.equal(store.listRunnable().filter((row) => (Number(row.next_probe_at) || 0) <= Date.now()).length, 0);
});
