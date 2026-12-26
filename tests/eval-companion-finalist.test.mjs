/**
 * T05 复选对象选择（A07）单元测试。
 * 重点：多候选只用「所有可执行挑战者的可判快筛题交集」算净胜；显式指定优先；
 * 唯一挑战者直接复选；快筛模式永不复选；不可执行（缺样/熔断）不进复选。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { selectFinalist } = await import('../eval/companion/decision.js');

const IM_CASES = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06'];
const RP_CASES = ['S09', 'S10', 'S11'];

function makeRun(opts = {}) {
  const n = opts.challengers ?? 3;
  const candidates = [{
    candidateId: 'cand_ref', alias: 'm0', label: '现任', role: 'reference', model: 'ref'
  }];
  for (let i = 1; i <= n; i += 1) {
    candidates.push({ candidateId: `cand_m${i}`, alias: `m${i}`, label: `候选${i}`, role: 'challenger', model: `model-${i}` });
  }
  const samples = [{ sampleId: 's_ref', candidateId: 'cand_ref', stage: 'screen', status: 'ok', totalTurns: 1, turns: [{ turn: 1, user: 'u', assistant: 'a' }] }];
  const pairs = [];
  const statusOf = opts.status || {};
  for (let i = 1; i <= n; i += 1) {
    const cid = `cand_m${i}`;
    const alias = `m${i}`;
    if (opts.noSample !== alias) {
      samples.push({ sampleId: `s_${alias}`, candidateId: cid, stage: 'screen', status: 'ok', totalTurns: 1, turns: [{ turn: 1, user: 'u', assistant: 'a' }] });
    }
    for (const [track, ids] of [['im', IM_CASES], ['rp', RP_CASES]]) {
      for (const caseId of ids) {
        const status = (statusOf[alias] && statusOf[alias][caseId]) || (track === 'im' ? 'reference_win' : 'reference_win');
        pairs.push({
          pairId: `p_${alias}_${caseId}`,
          caseId,
          track,
          stage: 'screen',
          challengerCandidateId: cid,
          referenceSampleId: 's_ref',
          challengerSampleId: `s_${alias}`,
          machine: { status }
        });
      }
    }
  }
  return {
    runId: 'run-finalist-test',
    status: 'reviewing',
    suite: null,
    plan: {
      mode: opts.mode || 'full',
      priority: opts.priority || 'im',
      requestedFinalist: opts.requestedFinalist ?? 'auto',
      referenceCandidateId: 'cand_ref',
      selectedFinalist: null,
      seed: 'seed'
    },
    candidates,
    samples,
    pairs,
    circuit: opts.circuit || {},
    incidents: opts.incidents || []
  };
}

test('多候选 auto：IM 唯一正领先挑战者进入复选，其余只作快筛证据', () => {
  const status = {
    m1: Object.fromEntries(IM_CASES.map(id => [id, 'reference_win'])),
    m2: Object.fromEntries(IM_CASES.map(id => [id, 'challenger_win'])),
    m3: Object.fromEntries(IM_CASES.map(id => [id, 'reference_win']))
  };
  const run = makeRun({ status });
  const out = selectFinalist(run);
  assert.equal(out.selectedFinalist, 'cand_m2');
  assert.equal(out.selectionReason.code, 'auto');
  assert.equal(out.tracks.im.leader, 'cand_m2');
  assert.equal(out.tracks.im.intersectionSize, 6);
  assert.equal(out.tracks.im.candidates.cand_m2.net, 6);
  assert.deepEqual(out.executable.sort(), ['cand_m1', 'cand_m2', 'cand_m3']);
});

test('并列第一 / 无人正领先 → 不复选（screen_only），不猜赢家', () => {
  const allWin = Object.fromEntries(IM_CASES.map(id => [id, 'challenger_win']));
  const tie = makeRun({ status: { m2: allWin, m3: allWin } });
  const outTie = selectFinalist(tie);
  assert.equal(outTie.selectedFinalist, null);
  assert.equal(outTie.selectionReason.code, 'screen_only');
  assert.equal(outTie.tracks.im.leaders.length, 2);

  const allLose = Object.fromEntries(IM_CASES.map(id => [id, 'reference_win']));
  const lose = makeRun({ status: { m1: allLose, m2: allLose, m3: allLose } });
  const outLose = selectFinalist(lose);
  assert.equal(outLose.selectedFinalist, null);
  assert.equal(outLose.selectionReason.code, 'screen_only');
});

test('显式指定优先于快筛排名；指定 alias 或 candidateId 均可', () => {
  const run = makeRun({ requestedFinalist: 'm3' });
  const out = selectFinalist(run);
  assert.equal(out.selectedFinalist, 'cand_m3');
  assert.equal(out.selectionReason.code, 'explicit');
  const byId = selectFinalist(makeRun({ requestedFinalist: 'cand_m3' }));
  assert.equal(byId.selectedFinalist, 'cand_m3');
});

test('显式指定不可执行（缺样 / 熔断）→ explicit_unavailable，不降级成 auto', () => {
  const missing = selectFinalist(makeRun({ requestedFinalist: 'm3', noSample: 'm3' }));
  assert.equal(missing.selectedFinalist, null);
  assert.equal(missing.selectionReason.code, 'explicit_unavailable');
  assert.equal(missing.selectionReason.detail.reason, 'no_valid_generation');

  const open = selectFinalist(makeRun({
    requestedFinalist: 'm2',
    circuit: { 'generation:cand_m2': { opened: true, count: 3 } }
  }));
  assert.equal(open.selectedFinalist, null);
  assert.equal(open.selectionReason.code, 'explicit_unavailable');
  assert.equal(open.selectionReason.detail.reason, 'circuit_open');
});

test('熔断候选被排除，auto 只用其余可执行挑战者的交集', () => {
  const status = {
    m1: Object.fromEntries(IM_CASES.map(id => [id, 'challenger_win'])),
    m2: Object.fromEntries(IM_CASES.map(id => [id, 'challenger_win'])),
    m3: Object.fromEntries(IM_CASES.map(id => [id, 'reference_win']))
  };
  const out = selectFinalist(makeRun({
    status,
    circuit: { 'generation:cand_m2': { opened: true, count: 3 } }
  }));
  assert.equal(out.selectedFinalist, 'cand_m1');
  assert.deepEqual(out.excluded.map(e => [e.candidateId, e.reason]), [['cand_m2', 'circuit_open']]);
  assert.deepEqual(out.executable.sort(), ['cand_m1', 'cand_m3']);
});

test('仅 1 个挑战者：full 下可直接复选（不以快筛全负跳过深测）；screen 永不复选', () => {
  const lose = Object.fromEntries(IM_CASES.map(id => [id, 'reference_win']));
  const out = selectFinalist(makeRun({ challengers: 1, status: { m1: lose } }));
  assert.equal(out.selectedFinalist, 'cand_m1');
  assert.equal(out.selectionReason.code, 'single_challenger');

  const screen = selectFinalist(makeRun({ mode: 'screen' }));
  assert.equal(screen.selectedFinalist, null);
  assert.equal(screen.selectionReason.code, 'screen_only');
});
