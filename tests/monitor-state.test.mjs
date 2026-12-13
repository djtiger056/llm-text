/**
 * 状态机：恢复必须攒够 recoverSuccess 次连续成功。
 *
 * 现场问题是「设置了 recoverSuccess=5，实际 2 次就回 up」——
 * nextState() 只在 p.state === 'down' 时判断 ok < okNeed，
 * 一旦进入 recovering 就走默认分支直接回 up，把恢复门槛绕掉了。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextState, severityOf } from '../monitor/score.js';

const settings = { consecutiveFail: 3, recoverSuccess: 5 };

/** 把状态推到 down（默认连续失败 3 次） */
function pushDown() {
  let state = { state: 'up', consecutive_fail: 0, consecutive_ok: 0 };
  for (let i = 0; i < settings.consecutiveFail; i += 1) {
    state = nextState(state, { ok: false }, settings);
  }
  assert.equal(state.state, 'down', '前置条件：连续失败后应判定故障');
  return state;
}

test('恢复要攒够 recoverSuccess 次成功：第 1-4 次都停在 recovering，第 5 次才 up', () => {
  let state = pushDown();
  for (let i = 1; i < settings.recoverSuccess; i += 1) {
    state = nextState(state, { ok: true }, settings);
    assert.equal(state.state, 'recovering', `第 ${i} 次成功还不算恢复（需要 ${settings.recoverSuccess} 次）`);
    assert.equal(state.consecutive_ok, i);
  }
  state = nextState(state, { ok: true }, settings);
  assert.equal(state.state, 'up');
  assert.equal(state.consecutive_ok, settings.recoverSuccess);
  assert.equal(severityOf(state.state), null, '恢复完成后不应再有告警级别');
});

test('恢复过程中再失败：直接退回故障，而不是降到 degraded 继续攒次数', () => {
  let state = pushDown();
  state = nextState(state, { ok: true }, settings);
  assert.equal(state.state, 'recovering');
  const failed = nextState(state, { ok: false }, settings);
  assert.equal(failed.state, 'down', '恢复被打断说明刚才只是侥幸，不能把级别降到 warning');
  assert.equal(failed.consecutive_ok, 0, '失败要清掉已攒的成功次数');
});

test('成功次数够了但探测结果本身是降级时，停在降级而不是正常', () => {
  let state = pushDown();
  for (let i = 0; i < settings.recoverSuccess; i += 1) {
    state = nextState(state, { ok: true, state: 'degraded' }, settings);
  }
  assert.equal(state.state, 'degraded');
});

test('降级是软状态：一次失败进降级、一次成功即回正常，不消耗恢复计数', () => {
  // 设计意图：recoverSuccess 只管「从 down 爬起来」；
  // up/degraded 之间只是一次探测结果的摆动，立刻反映才能在把降级当告警的场景下及时清掉。
  let state = nextState({ state: 'up', consecutive_fail: 0, consecutive_ok: 0 }, { ok: false }, settings);
  assert.equal(state.state, 'degraded');
  state = nextState(state, { ok: true }, settings);
  assert.equal(state.state, 'up');
});

test('recoverSuccess 默认 2 次：第 1 次 recovering，第 2 次 up', () => {
  let state = pushDown();
  const defaults = {};
  state = nextState(state, { ok: true }, defaults);
  assert.equal(state.state, 'recovering');
  state = nextState(state, { ok: true }, defaults);
  assert.equal(state.state, 'up');
});

test('已知状态：一直失败会停在 down，且成功次数始终清零', () => {
  let state = pushDown();
  state = nextState(state, { ok: false }, settings);
  assert.equal(state.state, 'down');
  assert.equal(state.consecutive_ok, 0);
  assert.equal(state.consecutive_fail, settings.consecutiveFail + 1);
});
