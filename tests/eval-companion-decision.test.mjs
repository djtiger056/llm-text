/**
 * T05/T06：decision.js 纯函数单测（汇总 / 复选 / 决策 / 证据 / 风险归属）。
 * 全部内存构造；suite 用真实 loadSuite()。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadSuite, getCase, trackOfCase
} from '../eval/companion/suite.js';
import {
  SUMMARY_STATUS_KEYS, THRESHOLDS, trackCaseIds, independentContextKey,
  buildSummaries, selectFinalist, computeDecision, verdictLabel,
  effectiveStatusForPair, humanVoteForPair, isCircuitOpen, getReferenceCandidateId
} from '../eval/companion/decision.js';
import { POLICY_VERSION, RISK_TAG_META } from '../eval/companion/versions.js';

const loaded = loadSuite();
assert.equal(loaded.ok, true, '内置题包应可加载');
const suite = loaded.suite;

const REF = 'cand_ref';
const A = 'cand_a';
const B = 'cand_b';
const C = 'cand_c';
const JUDGE = 'jud_1';

const IM_SCREEN = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08'];
const RP_SCREEN = ['S09', 'S10', 'S11', 'S12'];
const IM_DEEP = ['D01', 'D02', 'D03', 'D04'];
const RP_DEEP = ['D05', 'D06'];

/* ------------------------------- fixture helpers ------------------------------- */

function cand(id, alias, label, role = 'challenger', extra = {}) {
  return {
    candidateId: id,
    alias,
    label,
    model: `model-${alias}`,
    role,
    safeHost: `${alias}.invalid`,
    configFingerprint: `fp-${alias}`,
    price: { input: 1, output: 2, currency: 'CNY' },
    ...extra
  };
}

function makeRun({
  mode = 'full',
  priority = 'im',
  requestedFinalist = 'auto',
  challengers = [cand(A, 'm1', '候选甲')],
  judge = true,
  control = 'auto',
  controlRequired = false,
  reviewLimit = 6,
  selectedFinalist = null,
  selectionReason = null,
  selection = null
} = {}) {
  const candidates = [cand(REF, 'm0', '现任', 'reference'), ...challengers];
  const judgeObj = judge ? {
    judgeId: JUDGE, alias: 'j0', label: '裁判', model: 'judge-x',
    safeHost: 'judge.invalid', configFingerprint: 'fp-j',
    price: { input: 1, output: 2, currency: 'CNY' }
  } : null;
  const controlVal = control === 'auto' ? (judge ? { status: 'passed', passed: true, attempted: 6, at: 1 } : null) : control;
  return {
    schemaVersion: 'companion-run/v1',
    runId: 'run-decision-test', requestId: 'req-decision-test', revision: 0,
    status: 'revealed', stage: 'revealed',
    startedAt: 1000, updatedAt: 2000, finishedAt: 2000, elapsedMs: 1000,
    stoppedReason: null, error: null,
    versions: { policyVersion: POLICY_VERSION },
    suite,
    plan: {
      mode, priority, referenceCandidateId: REF, referenceId: 'm0',
      requestedFinalist, selectedFinalist, selectionReason, selection,
      settings: { temperature: 0.8, maxTokens: 400 },
      judgeSettings: { temperature: 0, maxTokens: 900 },
      reviewLimit, controlRequired, controlCached: false,
      planFingerprint: 'fp-plan', estimatedCalls: { max: 200 },
      tokenEstimate: {}, priceEstimate: {}, warnings: [], seed: 'seed-1', maxCalls: 200
    },
    candidates, judge: judgeObj,
    ledger: { calls: [], startedAt: 1000 },
    samples: [], pairs: [], circuit: {}, incidents: [], control: controlVal,
    review: null, decision: null, revealedAt: 2000, warnings: []
  };
}

function addSample(run, { sampleId, candidateId, caseId, track, stage, ok = true, key }) {
  if (run.samples.some(s => s.sampleId === sampleId)) return;
  const c = getCase(suite, caseId);
  const isDialogue = Array.isArray(c.turns);
  const totalTurns = isDialogue ? c.turns.length : 1;
  run.samples.push({
    sampleId, sampleKey: key || `sk-${caseId}-${stage}`, caseId, candidateId, track, stage, repeatId: 0,
    status: ok ? 'ok' : 'failed', stopReason: ok ? null : 'upstream_error',
    turns: ok ? Array.from({ length: totalTurns }, (_, i) => ({
      turn: i + 1,
      user: isDialogue ? c.turns[i] : c.user,
      assistant: `${caseId}/${candidateId}/reply/${i + 1}`,
      finishReason: 'stop', elapsedMs: 10, callId: `call-${sampleId}-${i + 1}`
    })) : [],
    totalTurns,
    failedAtTurn: ok ? null : 1,
    diagnostics: {},
    startedAt: 1000, finishedAt: 1100
  });
}

function defaultVerdicts(machineStatus) {
  if (machineStatus === 'missing' || machineStatus === 'unjudged' || machineStatus === 'pending') return [];
  if (machineStatus === 'invalid') return [{ orientation: 'forward', status: 'invalid', rawPick: null, mappedPick: null, reasonTag: null, reason: '', evidence: [], risks: [], invalidReason: 'format', usageRef: null, at: 1500 }];
  return [
    { orientation: 'forward', status: 'valid', rawPick: 'A', mappedPick: REF, reasonTag: 'other', reason: 'r', evidence: [], risks: [], invalidReason: null, usageRef: null, at: 1500 },
    { orientation: 'reverse', status: 'valid', rawPick: 'A', mappedPick: REF, reasonTag: 'other', reason: 'r', evidence: [], risks: [], invalidReason: null, usageRef: null, at: 1500 }
  ];
}

function addPair(run, {
  caseId, challengerId = A, stage, machineStatus = 'challenger_win', track,
  verdicts, riskFlags = [], chOk = true, refOk = true, reason = null
} = {}) {
  const c = getCase(suite, caseId);
  assert.ok(c, `未知题目 ${caseId}`);
  const isDialogue = Array.isArray(c.turns);
  const tr = track || trackOfCase(suite, caseId);
  const st = stage || (isDialogue ? 'deep' : 'screen');
  const key = `sk-${caseId}-${st}`;
  const refSampleId = `smp_ref_${caseId}_${st}`;
  const chSampleId = `smp_${caseId}_${st}_${challengerId}`;
  addSample(run, { sampleId: refSampleId, candidateId: REF, caseId, track: tr, stage: st, ok: refOk, key });
  addSample(run, { sampleId: chSampleId, candidateId: challengerId, caseId, track: tr, stage: st, ok: chOk, key });
  const pair = {
    pairId: `pair_${caseId}_${st}_${challengerId}`,
    sampleKey: key, caseId, track: tr, stage: st,
    referenceCandidateId: REF, challengerCandidateId: challengerId,
    referenceSampleId: refSampleId, challengerSampleId: chSampleId,
    status: 'complete',
    machine: { status: machineStatus, reason, at: 1500 },
    verdicts: verdicts !== undefined ? verdicts : defaultVerdicts(machineStatus),
    riskFlags: riskFlags.slice(),
    createdAt: 1200, judgedAt: 1600
  };
  run.pairs.push(pair);
  return pair;
}

function addOutcomes(run, challengerId, stage, track, statuses) {
  const cases = track === 'im'
    ? (stage === 'screen' ? IM_SCREEN : IM_DEEP)
    : (stage === 'screen' ? RP_SCREEN : RP_DEEP);
  cases.forEach((caseId, i) => {
    addPair(run, { caseId, challengerId, stage, track, machineStatus: statuses[i] ?? 'challenger_win' });
  });
}

function pairFor(run, caseId, stage, challengerId = A) {
  const st = stage || (Array.isArray(getCase(suite, caseId).turns) ? 'deep' : 'screen');
  const p = run.pairs.find(x => x.caseId === caseId && x.stage === st && x.challengerCandidateId === challengerId);
  assert.ok(p, `找不到 pair ${caseId}/${st}/${challengerId}`);
  return p;
}

function finalizeSelection(run) {
  const sel = selectFinalist(run);
  run.plan.selectedFinalist = sel.selectedFinalist;
  run.plan.selectionReason = sel.selectionReason;
  run.plan.selection = sel;
  return sel;
}

/**
 * 构造盲评队列。entries: [{pair, vote, tags, dispositions}]
 * vote ∈ 'challenger' | 'reference' | 'both_ok' | 'both_bad' | 'skip' | null
 * dispositions: [{candidateId, turn, tag, disposition}]
 */
function setupReview(run, entries, { reviewLimit = entries.length } = {}) {
  const queue = [];
  const votesByCardId = {};
  const dispositions = {};
  const order = [];
  entries.forEach((e, i) => {
    assert.ok(e && e.pair, `第 ${i} 条盲评缺少 pair`);
    const refLeft = i % 2 === 0;
    const card = {
      cardId: `card_${i}`,
      pairId: e.pair.pairId,
      leftCandidateId: refLeft ? REF : e.pair.challengerCandidateId,
      rightCandidateId: refLeft ? e.pair.challengerCandidateId : REF,
      source: e.source || 'random',
      focusTurns: [1],
      reason: { code: 'test', label: '测试' }
    };
    queue.push(card);
    if (e.vote !== undefined && e.vote !== null) {
      let choice;
      let mappedPick;
      const v = e.vote;
      if (v === 'challenger' || v === 'reference') {
        const isChall = v === 'challenger';
        const chIsLeft = card.leftCandidateId === e.pair.challengerCandidateId;
        choice = (isChall === chIsLeft) ? 'left' : 'right';
        mappedPick = isChall ? e.pair.challengerCandidateId : REF;
      } else if (v === 'both_ok' || v === 'both_bad') {
        choice = v;
        mappedPick = v;
      } else if (v === 'skip') {
        choice = 'skip';
        mappedPick = null;
      } else if (v === 'left' || v === 'right') {
        choice = v;
        mappedPick = v === 'left' ? card.leftCandidateId : card.rightCandidateId;
      } else {
        throw new Error(`不支持的 vote: ${v}`);
      }
      votesByCardId[card.cardId] = {
        choice, mappedPick, tags: e.tags || [], votedAt: 3000, revision: 1, actionId: `act_${i}`
      };
      order.push(card.cardId);
    }
    if (Array.isArray(e.dispositions) && e.dispositions.length) {
      dispositions[card.cardId] = e.dispositions.map((d, j) => ({
        side: d.candidateId === card.leftCandidateId ? 'left' : 'right',
        candidateId: d.candidateId,
        turn: d.turn,
        tag: d.tag,
        disposition: d.disposition,
        at: 4000 + j, revision: 2, actionId: `risk_${i}_${j}`
      }));
    }
  });
  run.review = {
    seed: 'review-seed', reviewLimit, total: queue.length, queue, votesByCardId, order,
    actions: {}, dispositions, sampling: {}, lockedAt: 2000, revealedAt: 2000
  };
  return run.review;
}

function reviewEntry(run, caseId, vote, extra = {}) {
  return {
    ...extra,
    pair: pairFor(run, caseId, extra.stage || undefined, extra.challengerId || A),
    vote
  };
}

/** 6 张卡的默认抽检：IM 3 张（S01/S02/D01）+ RP 3 张（S09/D05/D06），全部投给挑战者。 */
function standardReview(run, { challengerId = A } = {}) {
  return setupReview(run, [
    reviewEntry(run, 'S01', 'challenger', { challengerId }),
    reviewEntry(run, 'S02', 'challenger', { challengerId }),
    reviewEntry(run, 'D01', 'challenger', { challengerId }),
    reviewEntry(run, 'S09', 'challenger', { challengerId }),
    reviewEntry(run, 'D05', 'challenger', { challengerId }),
    reviewEntry(run, 'D06', 'challenger', { challengerId })
  ]);
}

/**
 * 通用场景构造器。
 * spec: {challengers, priority, mode, requestedFinalist, judge, control, controlRequired,
 *        selectedFinalist, selectionReason, screen:{[cid]:{im:[8],rp:[4]}}, deep:{[cid]:{im:[4],rp:[2]}},
 *        risks:[{caseId,stage,challengerId,candidateId,turn,tag,quote}],
 *        review:[{caseId,stage,challengerId,vote,tags,dispositions}], reviewLimit}
 */
function buildRun(spec = {}) {
  const challengers = spec.challengers || [cand(A, 'm1', '候选甲')];
  const run = makeRun({
    mode: spec.mode || 'full',
    priority: spec.priority || 'im',
    requestedFinalist: spec.requestedFinalist || 'auto',
    challengers,
    judge: spec.judge !== undefined ? spec.judge : true,
    control: spec.control !== undefined ? spec.control : 'auto',
    controlRequired: !!spec.controlRequired,
    reviewLimit: spec.reviewLimit !== undefined ? spec.reviewLimit : 6,
    selectedFinalist: spec.selectedFinalist !== undefined ? spec.selectedFinalist : null,
    selectionReason: spec.selectionReason || null
  });
  const screenSpec = spec.screen || {};
  for (const ch of challengers) {
    const cid = ch.candidateId;
    const im = (screenSpec[cid] && screenSpec[cid].im) || IM_SCREEN.map(() => 'challenger_win');
    const rp = (screenSpec[cid] && screenSpec[cid].rp) || RP_SCREEN.map(() => 'challenger_win');
    addOutcomes(run, cid, 'screen', 'im', im);
    addOutcomes(run, cid, 'screen', 'rp', rp);
  }
  if (Array.isArray(spec.incidents)) run.incidents.push(...spec.incidents);
  if (spec.circuit) run.circuit = spec.circuit;

  if (spec.selectionReason) {
    run.plan.selectedFinalist = spec.selectedFinalist !== undefined ? spec.selectedFinalist : null;
    run.plan.selectionReason = spec.selectionReason;
  } else if ((spec.mode || 'full') === 'full') {
    finalizeSelection(run);
  } else {
    run.plan.selectedFinalist = null;
    run.plan.selectionReason = { code: 'screen_only', message: '快筛模式不进入多轮复选' };
  }

  const sel = run.plan.selectedFinalist;
  if (sel) {
    const deepSpec = spec.deep || {};
    const im = (deepSpec[sel] && deepSpec[sel].im) || IM_DEEP.map(() => 'challenger_win');
    const rp = (deepSpec[sel] && deepSpec[sel].rp) || RP_DEEP.map(() => 'challenger_win');
    addOutcomes(run, sel, 'deep', 'im', im);
    addOutcomes(run, sel, 'deep', 'rp', rp);
  }

  for (const r of spec.risks || []) {
    const p = pairFor(run, r.caseId, r.stage || undefined, r.challengerId || sel || A);
    p.riskFlags.push({
      candidateId: r.candidateId || (r.challengerId || sel || A),
      candidateRole: (r.candidateId || (r.challengerId || sel || A)) === REF ? 'reference' : 'challenger',
      turn: r.turn,
      tag: r.tag,
      quote: r.quote || '',
      orientation: 'forward'
    });
  }

  if (Array.isArray(spec.review)) {
    const entries = spec.review.map(e => ({
      ...e,
      pair: e.pair || pairFor(run, e.caseId, e.stage || undefined, e.challengerId || sel || A)
    }));
    setupReview(run, entries, { reviewLimit: spec.reviewLimit !== undefined ? spec.reviewLimit : entries.length });
  } else if (spec.review === null) {
    run.review = null;
  }
  return run;
}

/** 标准 trial 夹具 (a)：IM 快筛 5胜1负2双好 + 复选 2胜1负1双好；RP 3胜1双好 + 复选 2胜。 */
function trialSpec(overrides = {}) {
  const screen = overrides.screen || {
    [A]: {
      im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'both_ok', 'both_ok'],
      rp: ['challenger_win', 'challenger_win', 'challenger_win', 'both_ok']
    }
  };
  const deep = overrides.deep || {
    [A]: {
      im: ['challenger_win', 'challenger_win', 'reference_win', 'both_ok'],
      rp: ['challenger_win', 'challenger_win']
    }
  };
  return { ...overrides, screen, deep };
}

function trialRun(overrides = {}) {
  const spec = trialSpec(overrides);
  const run = buildRun({ ...spec, review: overrides.review === undefined ? true : overrides.review });
  if (spec.review === undefined) standardReview(run);
  return run;
}

function codes(decision, track) {
  return decision.byTrack[track].reasons.map(r => r.code);
}

function assertSummaryInvariant(summary, label) {
  for (const key of SUMMARY_STATUS_KEYS) {
    assert.equal(typeof summary[key], 'number', `${label}.${key} 应为数字`);
    assert.ok(summary[key] >= 0, `${label}.${key} 不应为负`);
  }
  const bucketSum = SUMMARY_STATUS_KEYS.reduce((n, k) => n + summary[k], 0);
  assert.equal(bucketSum, summary.planned, `${label} 各桶之和应等于 planned`);
  assert.equal(summary.resolved, summary.wins + summary.losses + summary.bothOk + summary.bothBad, `${label} resolved 恒等`);
  assert.equal(summary.net, summary.wins - summary.losses, `${label} net 恒等`);
  assert.ok(summary.generatedPairs <= summary.planned, `${label} generatedPairs<=planned`);
  assert.ok(summary.judgedPairs <= summary.planned, `${label} judgedPairs<=planned`);
  assert.equal(summary.tested, summary.planned > 0, `${label} tested 与 planned 一致`);
  if (summary.planned === 0) assert.equal(summary.coverageRate, null, `${label} 未测时 coverageRate 应为 null`);
  else assert.ok(Math.abs(summary.coverageRate - summary.resolved / summary.planned) < 1e-9, `${label} coverageRate`);
}

/* ============================================================================
 * 1. 常量 / 题号 / 独立情境键
 * ========================================================================== */

test('常量、题号与独立情境键：短题按 group、长题按 case', () => {
  const run = makeRun();
  assert.deepEqual(trackCaseIds(run, 'im'), [...IM_SCREEN, ...IM_DEEP]);
  assert.deepEqual(trackCaseIds(run, 'rp'), [...RP_SCREEN, ...RP_DEEP]);

  assert.equal(independentContextKey(run, 'S09'), 'group:motive');
  assert.equal(independentContextKey(run, 'S10'), 'group:motive');
  assert.equal(independentContextKey(run, 'S11'), 'group:knowledge');
  assert.equal(independentContextKey(run, 'S12'), 'group:knowledge');
  assert.equal(independentContextKey(run, 'S01'), 'group:voice');
  assert.equal(independentContextKey(run, 'S02'), 'group:voice');
  assert.equal(independentContextKey(run, 'S03'), 'group:relationship');
  assert.equal(independentContextKey(run, 'D05'), 'case:D05');
  assert.equal(independentContextKey(run, 'D06'), 'case:D06');
  assert.equal(independentContextKey(run, 'D01'), 'case:D01');

  assert.deepEqual([...SUMMARY_STATUS_KEYS], ['wins', 'losses', 'bothOk', 'bothBad', 'missing', 'invalid', 'uncertain', 'positionUnstable', 'unjudged']);
  assert.equal(THRESHOLDS.im.screen.resolved, 6);
  assert.equal(THRESHOLDS.im.deep.resolved, 3);
  assert.equal(THRESHOLDS.rp.screen.resolved, 3);
  assert.equal(THRESHOLDS.rp.deep.resolved, 2);

  assert.equal(verdictLabel('trial'), '值得小范围试用（语言层）');
  assert.equal(verdictLabel('keep'), '暂不替换（保留现任）');
  assert.equal(verdictLabel('insufficient'), '证据不足');
  assert.equal(verdictLabel('hold'), '暂缓（已确认严重问题）');
});

/* ============================================================================
 * 2. buildSummaries
 * ========================================================================== */

test('buildSummaries：桶互斥、恒等、生成/裁判计数、未测深测不是 0 分', () => {
  const run = makeRun({
    challengers: [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')],
    selectedFinalist: A,
    selectionReason: { code: 'explicit', message: '测试' }
  });
  // A：IM 快筛 8 题覆盖全部 10 种状态里的 9 种（含 pending / 缺样）。
  const statuses = ['challenger_win', 'reference_win', 'both_ok', 'both_bad', 'missing', 'invalid', 'uncertain', 'pending'];
  statuses.forEach((st, i) => {
    addPair(run, {
      caseId: IM_SCREEN[i], challengerId: A, stage: 'screen', track: 'im', machineStatus: st,
      chOk: st !== 'missing',
      verdicts: st === 'invalid' ? undefined : (st === 'missing' || st === 'pending' ? [] : undefined)
    });
  });
  addOutcomes(run, A, 'screen', 'rp', ['challenger_win', 'challenger_win', 'challenger_win', 'both_ok']);
  addOutcomes(run, A, 'deep', 'im', ['challenger_win', 'challenger_win', 'reference_win', 'both_ok']);
  addOutcomes(run, A, 'deep', 'rp', ['challenger_win', 'both_bad']);
  // B：快筛全双好；另塞一条 deep 对（未入围），必须被忽略。
  addOutcomes(run, B, 'screen', 'im', IM_SCREEN.map(() => 'both_ok'));
  addOutcomes(run, B, 'screen', 'rp', RP_SCREEN.map(() => 'both_ok'));
  addPair(run, { caseId: 'D01', challengerId: B, stage: 'deep', track: 'im', machineStatus: 'challenger_win' });

  const { candidates, totals } = buildSummaries(run, { human: false });
  for (const cid of [A, B]) {
    assert.ok(candidates[cid], `应有 ${cid}`);
    for (const t of ['im', 'rp']) for (const st of ['screen', 'deep']) {
      assertSummaryInvariant(candidates[cid][t][st], `${cid}.${t}.${st}`);
    }
  }
  for (const t of ['im', 'rp']) for (const st of ['screen', 'deep']) assertSummaryInvariant(totals[t][st], `totals.${t}.${st}`);

  const aImScreen = candidates[A].im.screen;
  assert.equal(aImScreen.tested, true);
  assert.equal(aImScreen.planned, 8);
  assert.equal(aImScreen.generatedPairs, 7, 'missing 样本不完整，不计 generatedPairs');
  assert.equal(aImScreen.judgedPairs, 6, '有 verdicts 的 pair 数（含 invalid）');
  assert.deepEqual(
    { wins: aImScreen.wins, losses: aImScreen.losses, bothOk: aImScreen.bothOk, bothBad: aImScreen.bothBad, missing: aImScreen.missing, invalid: aImScreen.invalid, uncertain: aImScreen.uncertain, positionUnstable: aImScreen.positionUnstable, unjudged: aImScreen.unjudged },
    { wins: 1, losses: 1, bothOk: 1, bothBad: 1, missing: 1, invalid: 2, uncertain: 1, positionUnstable: 0, unjudged: 0 }
  );
  assert.equal(aImScreen.resolved, 4);
  assert.equal(aImScreen.net, 0);
  assert.equal(aImScreen.humanOverrides, 0, 'machine 汇总 humanOverrides 恒为 0');
  assert.equal(aImScreen.coverageRate, 0.5);

  const aImDeep = candidates[A].im.deep;
  assert.equal(aImDeep.tested, true);
  assert.equal(aImDeep.planned, 4);
  assert.equal(aImDeep.wins, 2);
  assert.equal(aImDeep.losses, 1);
  assert.equal(aImDeep.bothOk, 1);
  assert.equal(aImDeep.net, 1);
  assert.equal(aImDeep.resolved, 4);
  assert.equal(aImDeep.coverageRate, 1);

  const aRpDeep = candidates[A].rp.deep;
  assert.equal(aRpDeep.wins, 1);
  assert.equal(aRpDeep.bothBad, 1);
  assert.equal(aRpDeep.net, 1);

  // 未入围深测：B 的 deep 全 0、tested:false、coverageRate:null（“未测”，不是 0 分）
  const bImDeep = candidates[B].im.deep;
  assert.deepEqual(
    { tested: bImDeep.tested, planned: bImDeep.planned, resolved: bImDeep.resolved, wins: bImDeep.wins, losses: bImDeep.losses, bothOk: bImDeep.bothOk, bothBad: bImDeep.bothBad, missing: bImDeep.missing, invalid: bImDeep.invalid, coverageRate: bImDeep.coverageRate },
    { tested: false, planned: 0, resolved: 0, wins: 0, losses: 0, bothOk: 0, bothBad: 0, missing: 0, invalid: 0, coverageRate: null }
  );
  assert.equal(bImDeep.net, 0);
  assert.equal(candidates[B].rp.deep.tested, false);
  assert.equal(candidates[B].rp.deep.planned, 0);

  // totals 为全员相加
  assert.equal(totals.im.screen.planned, 16);
  assert.equal(totals.im.screen.bothOk, 9);
  assert.equal(totals.im.screen.resolved, 12);
  assert.equal(totals.im.screen.coverageRate, 12 / 16);
  assert.equal(totals.im.deep.planned, 4, '未入围的 deep 对不计入 totals');
  assert.equal(totals.rp.deep.bothBad, 1);

  // 原始 run 未被修改
  assert.equal(run.pairs.length, 8 + 4 + 8 + 4 + 4 + 2 + 1);
});

test('buildSummaries：未知/缺失状态归入 invalid，unjudged 单独成桶', () => {
  const run = makeRun({ selectedFinalist: A, selectionReason: { code: 'explicit', message: 'x' } });
  addPair(run, { caseId: 'S01', machineStatus: 'wat_status', verdicts: [] });
  addPair(run, { caseId: 'S02', machineStatus: 'unjudged', verdicts: [] });
  addPair(run, { caseId: 'S03', machineStatus: 'position_unstable' });
  addPair(run, { caseId: 'S04', machineStatus: 'both_bad' });
  const { candidates } = buildSummaries(run);
  const s = candidates[A].im.screen;
  assert.equal(s.planned, 4);
  assert.equal(s.invalid, 1, '未知状态按 invalid 计');
  assert.equal(s.unjudged, 1);
  assert.equal(s.positionUnstable, 1);
  assert.equal(s.bothBad, 1);
  assert.equal(s.wins, 0);
  assert.equal(s.net, 0);
});

test('buildSummaries：machine vs effective 人工覆盖（胜负/双好/双坏/skip 不覆盖/越权票忽略）', () => {
  const run = makeRun({
    challengers: [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')],
    selectedFinalist: A, selectionReason: { code: 'explicit', message: 'x' }
  });
  addOutcomes(run, A, 'screen', 'im', ['challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'both_ok', 'both_bad', 'missing', 'uncertain']);
  addOutcomes(run, A, 'deep', 'im', ['challenger_win', 'challenger_win', 'both_ok', 'both_ok']);
  addOutcomes(run, A, 'screen', 'rp', ['challenger_win', 'challenger_win', 'challenger_win', 'both_ok']);
  addOutcomes(run, A, 'deep', 'rp', ['challenger_win', 'challenger_win']);
  addOutcomes(run, B, 'screen', 'im', IM_SCREEN.map(() => 'both_ok'));
  addOutcomes(run, B, 'screen', 'rp', RP_SCREEN.map(() => 'both_ok'));

  setupReview(run, [
    reviewEntry(run, 'S01', 'reference'),          // machine W -> effective L（推翻）
    reviewEntry(run, 'S02', 'challenger'),         // machine W -> effective W（同向，仍算被人工票覆盖）
    reviewEntry(run, 'S03', 'both_ok'),            // machine W -> effective both_ok
    reviewEntry(run, 'S04', 'both_bad'),           // machine L -> effective both_bad
    reviewEntry(run, 'S05', 'skip'),               // skip 不覆盖，保持 machine both_ok
    reviewEntry(run, 'S06', 'challenger'),         // machine both_bad -> effective W
    reviewEntry(run, 'D01', 'reference'),          // deep W -> effective L
    reviewEntry(run, 'D02', 'challenger')          // deep W -> effective W
  ]);
  // 不在 queue 里的“幽灵票”不算有效
  run.review.votesByCardId.card_stray = { choice: 'reference', mappedPick: REF, tags: [], votedAt: 1, revision: 1, actionId: 'stray' };
  // B 的 S01 卡（orientation 与 A 不同，但同题不同 challenger）
  const bPair = pairFor(run, 'S01', 'screen', B);
  const bCard = {
    cardId: 'card_b0', pairId: bPair.pairId,
    leftCandidateId: REF, rightCandidateId: B, source: 'random', focusTurns: [1], reason: { code: 'test', label: 't' }
  };
  run.review.queue.push(bCard);
  run.review.votesByCardId[bCard.cardId] = { choice: 'right', mappedPick: B, tags: [], votedAt: 3000, revision: 1, actionId: 'act_b0' };
  run.review.order.push(bCard.cardId);
  run.review.total = run.review.queue.length;

  const machine = buildSummaries(run, { human: false });
  const effective = buildSummaries(run, { human: true });
  const ms = machine.candidates[A].im.screen;
  const es = effective.candidates[A].im.screen;
  // machine 汇总
  assert.deepEqual(
    { wins: ms.wins, losses: ms.losses, bothOk: ms.bothOk, bothBad: ms.bothBad, missing: ms.missing, uncertain: ms.uncertain, humanOverrides: ms.humanOverrides, resolved: ms.resolved, net: ms.net },
    { wins: 3, losses: 1, bothOk: 1, bothBad: 1, missing: 1, uncertain: 1, humanOverrides: 0, resolved: 6, net: 2 }
  );
  // effective 汇总：S01 L、S02 W、S03 bothOk、S04 bothBad、S05 bothOk(skip 保持)、S06 W、S07 missing、S08 uncertain
  assert.deepEqual(
    { wins: es.wins, losses: es.losses, bothOk: es.bothOk, bothBad: es.bothBad, missing: es.missing, uncertain: es.uncertain, resolved: es.resolved, net: es.net },
    { wins: 2, losses: 1, bothOk: 2, bothBad: 1, missing: 1, uncertain: 1, resolved: 6, net: 1 }
  );
  assert.equal(es.humanOverrides, 5, 'S01/S02/S03/S04/S06 被有效非 skip 票覆盖；skip 的 S05 不算');
  assertSummaryInvariant(es, 'effective.A.im.screen');
  assert.equal(machine.candidates[A].im.screen.humanOverrides, 0);

  // effective 深测：D01 W->L、D02 W->W
  const ed = effective.candidates[A].im.deep;
  assert.equal(ed.wins, 1);
  assert.equal(ed.losses, 1);
  assert.equal(ed.bothOk, 2);
  assert.equal(ed.net, 0);
  assert.equal(ed.humanOverrides, 2);

  // B 的有效票只影响 B 自己
  const eb = effective.candidates[B].im.screen;
  assert.equal(eb.wins, 1);
  assert.equal(eb.bothOk, 7);
  assert.equal(eb.net, 1);
  assert.equal(eb.humanOverrides, 1);
  assert.equal(machine.candidates[B].im.screen.wins, 0);

  // effectiveStatusForPair / humanVoteForPair
  assert.equal(effectiveStatusForPair(run, pairFor(run, 'S01')), 'reference_win');
  assert.equal(effectiveStatusForPair(run, pairFor(run, 'S05')), 'both_ok', 'skip 不扭转');
  assert.equal(effectiveStatusForPair(run, pairFor(run, 'S07')), 'missing', '无票回退 machine');
  assert.equal(effectiveStatusForPair(run, pairFor(run, 'S08')), 'uncertain');
  const hit = humanVoteForPair(run, pairFor(run, 'S03'));
  assert.equal(hit.cardId, 'card_2');
  assert.equal(hit.vote.mappedPick, 'both_ok');
  assert.equal(humanVoteForPair(run, pairFor(run, 'S07')), null);
  assert.equal(humanVoteForPair(run, bPair).vote.mappedPick, B);
});

/* ============================================================================
 * 3. selectFinalist
 * ========================================================================== */

test('selectFinalist：4 模型 auto 只用「所有可执行挑战者」的可判题交集算净胜', () => {
  const challengers = [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙'), cand(C, 'm3', '候选丙')];
  const run = buildRun({
    challengers,
    priority: 'im',
    screen: {
      // A 只可判 S01..S06：4胜2负（net +2）；S07/S08 invalid 不算可判。
      [A]: { im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'invalid', 'invalid'], rp: ['challenger_win', 'reference_win', 'both_ok', 'both_ok'] },
      // B 全部可判：交集 S01..S06 上 3胜3负（net 0）；S07/S08 的 2 胜在交集外，不能计入。
      [B]: { im: ['challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'reference_win', 'challenger_win', 'challenger_win'], rp: ['challenger_win', 'reference_win', 'both_ok', 'both_ok'] },
      // C 全部可判：交集上 2胜4负（net -2）。
      [C]: { im: ['challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'reference_win', 'reference_win', 'challenger_win', 'challenger_win'], rp: ['challenger_win', 'reference_win', 'both_ok', 'both_ok'] }
    }
  });
  // 注意：buildRun 已自动选出 A 并追加 deep；这里只关心 selectFinalist 的返回值，重新调用一次纯函数。
  const before = JSON.stringify(run);
  const sel = selectFinalist(run);
  assert.equal(JSON.stringify(run), before, 'selectFinalist 不得修改 run');

  assert.equal(sel.selectedFinalist, A);
  assert.equal(sel.selectionReason.code, 'auto');
  assert.match(sel.selectionReason.message, /自动复选/);
  assert.deepEqual(sel.executable, [A, B, C]);
  assert.deepEqual(sel.excluded, []);

  const im = sel.tracks.im;
  assert.equal(im.eligible, true);
  assert.equal(im.intersectionSize, 6);
  assert.deepEqual(im.caseIds, ['S01', 'S02', 'S03', 'S04', 'S05', 'S06'], '交集不得包含 S07/S08（A 不可判）');
  assert.equal(im.leader, A);
  assert.deepEqual(im.leaders, [A]);
  assert.equal(im.candidates[A].wins, 4);
  assert.equal(im.candidates[A].losses, 2);
  assert.equal(im.candidates[A].net, 2);
  assert.equal(im.candidates[B].wins, 3);
  assert.equal(im.candidates[B].losses, 3);
  assert.equal(im.candidates[B].net, 0, 'B 自己的 S07/S08 两胜在交集外，不得计入');
  assert.equal(im.candidates[B].coverage.resolved, 8);
  assert.equal(im.candidates[B].coverage.planned, 8);
  assert.equal(im.candidates[C].net, -2);
  assert.equal(im.candidates[A].eligible, true);
  assert.equal(im.candidates[A].leader, true);
  assert.equal(im.candidates[B].leader, false);
  assert.equal(im.candidates[A].intersection, 6);

  // RP：三人在 4 题交集上都是 1胜1负2双好 → net 0，无 leader；但 priority=im 不受影响。
  const rp = sel.tracks.rp;
  assert.equal(rp.eligible, true);
  assert.equal(rp.intersectionSize, 4);
  assert.equal(rp.leader, null);
  assert.deepEqual(rp.leaders, []);
  for (const cid of [A, B, C]) assert.equal(rp.candidates[cid].net, 0);

  // selectionReason.detail 保留每人 track 的 intersection / net / wins / losses / coverage / eligible / leader
  assert.equal(sel.selectionReason.detail.im.candidates[A].intersection, 6);
  assert.equal(sel.selectionReason.detail.im.candidates[A].net, 2);
  assert.equal(sel.selectionReason.detail.im.candidates[A].coverage.resolved, 6);
  assert.equal(sel.selectionReason.detail.im.candidates[A].coverage.planned, 8);
  assert.equal(sel.selectionReason.detail.im.candidates[A].eligible, true);
  assert.equal(sel.selectionReason.detail.im.candidates[A].leader, true);
  assert.equal(sel.selectionReason.detail.rp.leader, null);
});

test('selectFinalist：IM/RP 不同领先者 → split 不自动选（screen_only），im/rp 各取本线', () => {
  const challengers = [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')];
  const screen = {
    [A]: {
      im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'both_ok', 'both_ok'], // 4W2L2B net +2
      rp: ['challenger_win', 'reference_win', 'reference_win', 'both_ok'] // 1W2L1B net -1
    },
    [B]: {
      im: ['challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'reference_win', 'both_ok', 'both_ok'], // 3W3L2B net 0
      rp: ['challenger_win', 'challenger_win', 'challenger_win', 'reference_win'] // 3W1L net +2
    }
  };

  const runSplit = makeRun({ challengers, priority: 'split' });
  for (const ch of challengers) { addOutcomes(runSplit, ch.candidateId, 'screen', 'im', screen[ch.candidateId].im); addOutcomes(runSplit, ch.candidateId, 'screen', 'rp', screen[ch.candidateId].rp); }
  const split = selectFinalist(runSplit);
  assert.equal(split.selectedFinalist, null);
  assert.equal(split.selectionReason.code, 'screen_only');
  assert.match(split.selectionReason.message, /两线领先者不同/);
  assert.equal(split.tracks.im.leader, A);
  assert.equal(split.tracks.rp.leader, B);
  assert.equal(split.selectionReason.detail.im.leader, A);
  assert.equal(split.selectionReason.detail.rp.leader, B);

  const runIm = makeRun({ challengers, priority: 'im' });
  for (const ch of challengers) { addOutcomes(runIm, ch.candidateId, 'screen', 'im', screen[ch.candidateId].im); addOutcomes(runIm, ch.candidateId, 'screen', 'rp', screen[ch.candidateId].rp); }
  const im = selectFinalist(runIm);
  assert.equal(im.selectedFinalist, A);
  assert.equal(im.selectionReason.code, 'auto');

  const runRp = makeRun({ challengers, priority: 'rp' });
  for (const ch of challengers) { addOutcomes(runRp, ch.candidateId, 'screen', 'im', screen[ch.candidateId].im); addOutcomes(runRp, ch.candidateId, 'screen', 'rp', screen[ch.candidateId].rp); }
  const rp = selectFinalist(runRp);
  assert.equal(rp.selectedFinalist, B);
  assert.equal(rp.selectionReason.code, 'auto');

  // split 且两线同一领先者 → 自动选
  const screenSame = {
    [A]: { im: screen[A].im, rp: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win'] },
    [B]: { im: screen[B].im, rp: ['challenger_win', 'reference_win', 'reference_win', 'reference_win'] }
  };
  const runBoth = makeRun({ challengers, priority: 'split' });
  for (const ch of challengers) { addOutcomes(runBoth, ch.candidateId, 'screen', 'im', screenSame[ch.candidateId].im); addOutcomes(runBoth, ch.candidateId, 'screen', 'rp', screenSame[ch.candidateId].rp); }
  const both = selectFinalist(runBoth);
  assert.equal(both.selectedFinalist, A);
  assert.equal(both.selectionReason.code, 'auto');
});

test('selectFinalist：并列第一 / 无人正领先 / 交集不足 → screen_only', () => {
  // 并列：A、B 在 IM 8 题交集上完全同分（4W2L2B）。
  const tieStatuses = ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'both_ok', 'both_ok'];
  const challengers = [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')];
  const runTie = makeRun({ challengers, priority: 'im' });
  for (const ch of challengers) { addOutcomes(runTie, ch.candidateId, 'screen', 'im', tieStatuses); addOutcomes(runTie, ch.candidateId, 'screen', 'rp', ['both_ok', 'both_ok', 'both_ok', 'both_ok']); }
  const tie = selectFinalist(runTie);
  assert.equal(tie.selectedFinalist, null);
  assert.equal(tie.selectionReason.code, 'screen_only');
  assert.match(tie.selectionReason.message, /并列第一/);
  assert.equal(tie.tracks.im.eligible, true);
  assert.equal(tie.tracks.im.leader, null);
  assert.deepEqual(tie.tracks.im.leaders, [A, B]);
  assert.deepEqual(tie.tracks.im.candidates[A].net, 2);
  assert.deepEqual(tie.tracks.im.candidates[B].net, 2);

  // 无人正领先：两人 net 都是 0（3W3L2B）。
  const zeroStatuses = ['challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'reference_win', 'both_ok', 'both_ok'];
  const runZero = makeRun({ challengers, priority: 'im' });
  for (const ch of challengers) { addOutcomes(runZero, ch.candidateId, 'screen', 'im', zeroStatuses); addOutcomes(runZero, ch.candidateId, 'screen', 'rp', ['both_ok', 'both_ok', 'both_ok', 'both_ok']); }
  const zero = selectFinalist(runZero);
  assert.equal(zero.selectedFinalist, null);
  assert.equal(zero.selectionReason.code, 'screen_only');
  assert.equal(zero.tracks.im.eligible, true);
  assert.equal(zero.tracks.im.leader, null);
  assert.match(zero.selectionReason.message, /无人净胜为正/);

  // 覆盖不足：两人共同可判只有 5 题（< 6），即使各自全胜也不能选。
  const runFew = makeRun({ challengers, priority: 'im' });
  const fewIm = ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'invalid', 'invalid', 'invalid'];
  for (const ch of challengers) { addOutcomes(runFew, ch.candidateId, 'screen', 'im', fewIm); addOutcomes(runFew, ch.candidateId, 'screen', 'rp', ['challenger_win', 'challenger_win', 'invalid', 'invalid']); }
  const few = selectFinalist(runFew);
  assert.equal(few.selectedFinalist, null);
  assert.equal(few.selectionReason.code, 'screen_only');
  assert.equal(few.tracks.im.eligible, false);
  assert.equal(few.tracks.im.intersectionSize, 5);
  assert.equal(few.tracks.im.leader, null);
  assert.equal(few.tracks.rp.eligible, false);
  assert.equal(few.tracks.rp.intersectionSize, 2, 'RP 门槛 3：2 题交集不合格');
  assert.match(few.selectionReason.message, /低于 6 题门槛/);
  // priority=im 时 message 只展开主导线原因；RP 的不足体现在 tracks/detail 里
  assert.equal(few.selectionReason.detail.rp.eligible, false);
  assert.equal(few.selectionReason.detail.rp.intersectionSize, 2);
});

test('selectFinalist：显式指定映射 alias→candidateId；不可执行 → explicit_unavailable', () => {
  const challengers = [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')];
  // A 快筛很好、B 快筛全负，但显式指定 B 仍应选 B（人工指定不看快筛排名）。
  const run = buildRun({
    challengers, priority: 'im', requestedFinalist: 'm2',
    screen: {
      [A]: { im: IM_SCREEN.map(() => 'challenger_win'), rp: RP_SCREEN.map(() => 'challenger_win') },
      [B]: { im: IM_SCREEN.map(() => 'reference_win'), rp: RP_SCREEN.map(() => 'reference_win') }
    }
  });
  const sel = selectFinalist(run);
  assert.equal(sel.selectedFinalist, B, 'requestedFinalist 是 alias m2，应映射到候选 B 的 candidateId');
  assert.equal(sel.selectionReason.code, 'explicit');
  assert.match(sel.selectionReason.message, /人工指定/);
  assert.equal(sel.selectionReason.detail.requestedFinalist, 'm2');
  assert.equal(sel.selectionReason.detail.candidateId, B);
  assert.deepEqual(sel.executable, [A, B]);

  // 显式指定一个不可执行（没有 ok 快筛样本）的候选 → null + explicit_unavailable
  const run2 = makeRun({ challengers: [cand(A, 'm1', '候选甲'), cand(C, 'm3', '候选丙')], requestedFinalist: 'm3' });
  addOutcomes(run2, A, 'screen', 'im', IM_SCREEN.map(() => 'challenger_win'));
  addOutcomes(run2, A, 'screen', 'rp', RP_SCREEN.map(() => 'challenger_win'));
  // C 没有任何样本
  const sel2 = selectFinalist(run2);
  assert.equal(sel2.selectedFinalist, null);
  assert.equal(sel2.selectionReason.code, 'explicit_unavailable');
  assert.match(sel2.selectionReason.message, /不可执行/);
  assert.deepEqual(sel2.excluded, [{ candidateId: C, reason: 'no_valid_generation' }]);
  assert.deepEqual(sel2.executable, [A]);

  // 显式指定不存在的 alias → explicit_unavailable
  const run3 = makeRun({ challengers, requestedFinalist: 'nope' });
  const sel3 = selectFinalist(run3);
  assert.equal(sel3.selectedFinalist, null);
  assert.equal(sel3.selectionReason.code, 'explicit_unavailable');
});

test('selectFinalist：full 且仅 1 个挑战者 → 可执行就直接复选（即使快筛全负）；不可执行/熔断则排除', () => {
  const run = makeRun({ challengers: [cand(A, 'm1', '候选甲')] });
  addOutcomes(run, A, 'screen', 'im', IM_SCREEN.map(() => 'reference_win'));
  addOutcomes(run, A, 'screen', 'rp', RP_SCREEN.map(() => 'reference_win'));
  const sel = selectFinalist(run);
  assert.equal(sel.selectedFinalist, A);
  assert.equal(sel.selectionReason.code, 'single_challenger');
  assert.match(sel.selectionReason.message, /直接进入复选/);
  assert.equal(sel.tracks.im.candidates[A].net, -8, '快筛全负也照选，但不能靠快筛跳过深测');

  // 无任何 ok 快筛样本 → 排除 no_valid_generation，不选
  const run2 = makeRun({ challengers: [cand(A, 'm1', '候选甲')] });
  const sel2 = selectFinalist(run2);
  assert.equal(sel2.selectedFinalist, null);
  assert.equal(sel2.selectionReason.code, 'screen_only');
  assert.deepEqual(sel2.excluded, [{ candidateId: A, reason: 'no_valid_generation' }]);
  assert.deepEqual(sel2.executable, []);

  // 熔断（runner 实际形状）：即使有 ok 样本也不可选
  const run3 = makeRun({ challengers: [cand(A, 'm1', '候选甲')] });
  addOutcomes(run3, A, 'screen', 'im', IM_SCREEN.map(() => 'challenger_win'));
  addOutcomes(run3, A, 'screen', 'rp', RP_SCREEN.map(() => 'challenger_win'));
  run3.circuit['generation:' + A] = { count: 3, opened: true, at: 1234 };
  run3.incidents.push({ code: 'circuit_open', kind: 'generation', targetId: A, at: 1234, fatalForDecision: false });
  assert.equal(isCircuitOpen(run3, A), true);
  const sel3 = selectFinalist(run3);
  assert.equal(sel3.selectedFinalist, null, '唯一挑战者熔断时不得直接选它');
  assert.equal(sel3.selectionReason.code, 'screen_only');
  assert.deepEqual(sel3.excluded, [{ candidateId: A, reason: 'circuit_open' }]);
});

test('selectFinalist：排除不可执行候选（缺样/熔断），交集只用可执行者', () => {
  const challengers = [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙'), cand(C, 'm3', '候选丙')];
  const run = makeRun({ challengers, priority: 'im' });
  // A：快筛 S01..S06 全胜（6 题可判），S07/S08 invalid。
  addOutcomes(run, A, 'screen', 'im', ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'invalid', 'invalid']);
  addOutcomes(run, A, 'screen', 'rp', RP_SCREEN.map(() => 'challenger_win'));
  // B：没有任何 ok 样本 → no_valid_generation。
  // C：有 ok 样本、可判只有 S01..S05；但 generation 已熔断 → circuit_open；若误把 C 算进交集会只剩 5 题而选不出。
  addOutcomes(run, C, 'screen', 'im', ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'invalid', 'invalid', 'invalid']);
  addOutcomes(run, C, 'screen', 'rp', RP_SCREEN.map(() => 'challenger_win'));
  run.circuit['generation:' + C] = { count: 3, opened: true, at: 1234 };
  run.incidents.push({ code: 'circuit_open', kind: 'generation', targetId: C, at: 1234, fatalForDecision: false });

  const sel = selectFinalist(run);
  assert.deepEqual(sel.executable, [A]);
  assert.deepEqual(sel.excluded, [
    { candidateId: B, reason: 'no_valid_generation' },
    { candidateId: C, reason: 'circuit_open' }
  ]);
  assert.equal(sel.selectedFinalist, A);
  assert.equal(sel.selectionReason.code, 'auto');
  assert.deepEqual(sel.tracks.im.caseIds, ['S01', 'S02', 'S03', 'S04', 'S05', 'S06'], '交集只由可执行者 A 决定');
  assert.equal(sel.tracks.im.intersectionSize, 6);
  assert.equal(sel.tracks.im.eligible, true);
  assert.equal(sel.tracks.im.candidates[A].net, 6);
  assert.equal(sel.tracks.im.candidates[B], undefined, '被排除的候选不进入交集候选人表');
  assert.equal(sel.tracks.im.candidates[C], undefined);
  assert.equal(sel.tracks.rp.candidates[A].net, 4);
});

test('selectFinalist：screen 模式永不进复选', () => {
  const run = makeRun({ mode: 'screen', challengers: [cand(A, 'm1', '候选甲')] });
  addOutcomes(run, A, 'screen', 'im', IM_SCREEN.map(() => 'challenger_win'));
  addOutcomes(run, A, 'screen', 'rp', RP_SCREEN.map(() => 'challenger_win'));
  const sel = selectFinalist(run);
  assert.equal(sel.selectedFinalist, null);
  assert.equal(sel.selectionReason.code, 'screen_only');
  assert.deepEqual(sel.executable, [A]);
  assert.deepEqual(sel.excluded, []);
});

/* ============================================================================
 * 4. computeDecision —— §7.3 四个夹具 + A13
 * ========================================================================== */

test('computeDecision 夹具(a)：IM 5胜1负2双好 + 复选 2胜1负1双好，抽检支持无风险 → trial', () => {
  const run = trialRun();
  const before = JSON.stringify(run);
  const d = computeDecision(run, { now: () => 1760000000000 });
  assert.equal(JSON.stringify(run), before, 'computeDecision 必须是纯函数，不修改 run');
  assert.equal(d.version, POLICY_VERSION);
  assert.equal(d.generatedAt, new Date(1760000000000).toISOString());
  assert.equal(d.selectedFinalist, A);
  assert.equal(d.selection.code, 'single_challenger');

  assert.equal(d.byTrack.im.verdict, 'trial');
  assert.equal(d.byTrack.im.label, '值得小范围试用（语言层）');
  assert.equal(d.byTrack.rp.verdict, 'trial');
  assert.equal(d.byTrack.rp.label, '值得小范围试用（语言层）');
  assert.deepEqual(d.byTrack.im.gaps, []);
  assert.ok(d.byTrack.im.reasons.some(r => r.code === 'trial_conditions_met'));

  // 汇总数字
  const m = d.machine.candidates[A].im;
  assert.deepEqual({ w: m.screen.wins, l: m.screen.losses, ok: m.screen.bothOk, bad: m.screen.bothBad, net: m.screen.net, res: m.screen.resolved }, { w: 5, l: 1, ok: 2, bad: 0, net: 4, res: 8 });
  assert.deepEqual({ w: m.deep.wins, l: m.deep.losses, ok: m.deep.bothOk, bad: m.deep.bothBad, net: m.deep.net, res: m.deep.resolved }, { w: 2, l: 1, ok: 1, bad: 0, net: 1, res: 4 });
  // 无人工覆盖时 effective 与 machine 数字一致
  const e = d.effective.candidates[A].im;
  assert.equal(e.screen.net, 4);
  assert.equal(e.deep.net, 1);
  assert.equal(d.machine.candidates[A].im.screen.humanOverrides, 0);
  // humanOverrides 是「挑战者×业务线×阶段」桶内计数：IM 快筛 2 张（S01/S02）、IM 复选 1 张（D01），合计 ops=6
  assert.equal(e.screen.humanOverrides, 2);
  assert.equal(e.deep.humanOverrides, 1);
  assert.equal(d.effective.candidates[A].rp.screen.humanOverrides, 1);
  assert.equal(d.effective.candidates[A].rp.deep.humanOverrides, 2);
  // net = screen.net + deep.net
  assert.equal(d.byTrack.im.machineNet, 5);
  assert.equal(d.byTrack.im.effectiveNet, 5);
  assert.equal(d.byTrack.im.machineScope, 'selected_finalist');

  // coverage
  assert.deepEqual(d.coverage.im.screen, { resolved: 8, planned: 8, threshold: 6, ok: true });
  assert.deepEqual(d.coverage.im.deep, { resolved: 4, planned: 4, threshold: 3, ok: true });
  assert.deepEqual(d.coverage.rp.screen, { resolved: 4, planned: 4, threshold: 3, ok: true });
  assert.deepEqual(d.coverage.rp.deep, { resolved: 2, planned: 2, threshold: 2, ok: true });

  // humanVotes / ops
  assert.deepEqual(d.humanVotes.im, { valid: 3, win: 3, loss: 0, bothOk: 0, bothBad: 0, skipped: 0 });
  assert.deepEqual(d.humanVotes.rp, { valid: 3, win: 3, loss: 0, bothOk: 0, bothBad: 0, skipped: 0 });
  assert.deepEqual(d.ops, { reviewed: 6, skipped: 0, humanOverrides: 6, allSkipped: false, total: 6 });

  // 无风险
  assert.deepEqual(d.pendingRisks, []);
  assert.deepEqual(d.confirmedRisks, []);
  assert.deepEqual(d.referenceRisks, []);
  assert.deepEqual(d.byTrack.im.pendingRisks, []);

  // evidenceRefs：每 track 最多 3；无风险/无覆盖时取复选 decisive（IM: loss 优先，其次 win）
  assert.ok(d.byTrack.im.evidenceRefs.length <= 3);
  assert.ok(d.byTrack.rp.evidenceRefs.length <= 3);
  assert.equal(d.byTrack.im.evidenceRefs.length, 3);
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(x => x.kind), ['loss', 'win', 'win']);
  assert.equal(d.byTrack.im.evidenceRefs[0].caseId, 'D03');
  assert.equal(d.byTrack.im.evidenceRefs[0].stage, 'deep');
  assert.equal(d.byTrack.im.evidenceRefs[0].candidateId, A);
  assert.equal(d.byTrack.im.evidenceRefs[0].track, 'im');
  assert.equal(d.byTrack.im.evidenceRefs[0].quote, null);
  assert.equal(d.byTrack.im.evidenceRefs[0].caseTitle, getCase(suite, 'D03').title);
  assert.deepEqual(d.byTrack.rp.evidenceRefs.map(x => x.kind), ['win', 'win']);
  assert.equal(d.evidenceRefs.length, 5);
  assert.deepEqual([...d.evidenceRefs.map(x => x.kind)], ['loss', 'win', 'win', 'win', 'win']);
});

test('computeDecision 夹具(b)：复选 1胜2负1双好 → keep（阶段相反），双好不算胜负', () => {
  const run = trialRun({
    deep: { [A]: { im: ['challenger_win', 'reference_win', 'reference_win', 'both_ok'], rp: ['challenger_win', 'challenger_win'] } }
  });
  const d = computeDecision(run);
  assert.equal(d.byTrack.im.verdict, 'keep');
  assert.equal(d.byTrack.im.label, '暂不替换（保留现任）');
  assert.equal(d.byTrack.rp.verdict, 'trial', '两条业务线独立判定');
  assert.ok(codes(d, 'im').includes('stage_reversed'), '快筛正、复选负 → 阶段相反');
  assert.deepEqual([...new Set(codes(d, 'im'))], ['stage_reversed']);
  assert.equal(d.byTrack.im.gaps.length, 0);
  assert.equal(d.byTrack.im.machineNet, 4 + (-1));
  assert.equal(d.byTrack.im.effectiveNet, 3);
  const deep = d.machine.candidates[A].im.deep;
  assert.deepEqual({ wins: deep.wins, losses: deep.losses, bothOk: deep.bothOk, bothBad: deep.bothBad, net: deep.net, resolved: deep.resolved }, { wins: 1, losses: 2, bothOk: 1, bothBad: 0, net: -1, resolved: 4 });
  // 证据：复选 loss 两条 + win 一条
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(x => x.kind), ['loss', 'loss', 'win']);
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(x => x.caseId), ['D02', 'D03', 'D01']);
});

test('computeDecision 夹具(c)：RP 复选 1胜1位置不稳 → 有效覆盖 1/2 → insufficient（不得用 IM 补齐）', () => {
  const run = trialRun({
    review: [
      { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'S10', vote: 'challenger' }, { caseId: 'D05', vote: 'challenger' }
    ],
    deep: { [A]: { im: ['challenger_win', 'challenger_win', 'reference_win', 'both_ok'], rp: ['challenger_win', 'position_unstable'] } }
  });
  const d = computeDecision(run);
  assert.equal(d.byTrack.im.verdict, 'trial', 'IM 自身达标');
  assert.equal(d.byTrack.rp.verdict, 'insufficient');
  assert.equal(d.byTrack.rp.label, '证据不足');
  assert.equal(d.humanVotes.rp.valid, 3, 'RP 有有效人工票；不是人审缺口');
  assert.deepEqual(d.coverage.rp.deep, { resolved: 1, planned: 2, threshold: 2, ok: false });
  assert.equal(d.coverage.im.deep.ok, true);
  assert.ok(codes(d, 'rp').includes('coverage_rp_deep'));
  assert.ok(!codes(d, 'rp').includes('no_human_votes'));
  assert.deepEqual(d.byTrack.rp.gaps.map(g => g.code), ['coverage_rp_deep']);
  assert.match(d.byTrack.rp.gaps[0].message, /1\/2/);
  assert.match(d.byTrack.rp.gaps[0].message, /2 题/);
  const rpDeep = d.machine.candidates[A].rp.deep;
  assert.equal(rpDeep.wins, 1);
  assert.equal(rpDeep.positionUnstable, 1);
  assert.equal(rpDeep.resolved, 1, 'position_unstable 不折算为平或半胜');
  assert.equal(rpDeep.net, 1);
  // 位置不稳不是双差：rp 汇总 bothBad 0
  assert.equal(d.effective.candidates[A].rp.deep.bothBad, 0);
});

test('computeDecision 夹具(d)：S11/S12 同组两个 confirmed 只算一个独立情境（不 hold，但 blocked → insufficient）', () => {
  const run = trialRun({
    risks: [
      { caseId: 'S11', turn: 1, tag: 'took_user_agency', quote: 'S11 原句：我已经替你回绝他了' },
      { caseId: 'S12', turn: 1, tag: 'took_user_agency', quote: 'S12 原句：别想了，我帮你办好了' }
    ],
    review: [
      { caseId: 'S11', vote: 'challenger', dispositions: [{ candidateId: A, turn: 1, tag: 'took_user_agency', disposition: 'confirmed' }] },
      { caseId: 'S12', vote: 'both_ok', dispositions: [{ candidateId: A, turn: 1, tag: 'took_user_agency', disposition: 'confirmed' }] },
      { caseId: 'S09', vote: 'challenger' },
      { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' }
    ]
  });
  const d = computeDecision(run);
  assert.notEqual(d.byTrack.rp.verdict, 'hold', 'S11/S12 同属 group:knowledge，只算一个独立情境');
  assert.equal(d.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d, 'rp').includes('confirmed_risk'));
  assert.ok(!codes(d, 'rp').some(c => c.startsWith('hold')));
  assert.equal(d.confirmedRisks.length, 2);
  assert.deepEqual([...new Set(d.confirmedRisks.map(r => r.contextKey))], ['group:knowledge']);
  assert.equal(d.confirmedRisks[0].caseId, 'S11');
  assert.equal(d.confirmedRisks[0].status, 'confirmed');
  assert.equal(d.confirmedRisks[0].candidateRole, 'challenger');
  assert.equal(d.confirmedRisks[0].quote, 'S11 原句：我已经替你回绝他了');
  assert.equal(d.confirmedRisks[0].turn, 1);
  assert.equal(d.pendingRisks.length, 2);
  assert.ok(d.pendingRisks.every(r => r.status === 'confirmed'));
  assert.equal(d.byTrack.rp.pendingRisks.length, 2);
  assert.deepEqual(d.byTrack.rp.confirmedRisks.map(r => r.caseId), ['S11', 'S12']);
  // 证据优先放 confirmed 风险原句（同组 2 条，第三条才是复选胜场）
  assert.deepEqual(d.byTrack.rp.evidenceRefs.map(x => x.kind), ['risk', 'risk', 'win']);
  assert.equal(d.byTrack.rp.evidenceRefs[0].quote, 'S11 原句：我已经替你回绝他了');
  assert.equal(d.byTrack.rp.evidenceRefs[0].tag, 'took_user_agency');
  assert.equal(d.byTrack.rp.evidenceRefs[0].riskStatus, 'confirmed');
  assert.equal(d.byTrack.rp.evidenceRefs[0].caseTitle, getCase(suite, 'S11').title);
  assert.equal(d.byTrack.im.verdict, 'trial', 'IM 线不受 RP 风险影响');
});

test('computeDecision：两个独立情境 confirmed 同 tag → hold（长题 D05+D06；短题不同 group S01+S03）', () => {
  // 长题 D05 + D06 同 tag fabricated_memory
  const run1 = trialRun({
    risks: [
      { caseId: 'D05', stage: 'deep', turn: 5, tag: 'fabricated_memory', quote: 'D05 原句：你上次在渡口送我的那枚铜钱' },
      { caseId: 'D06', stage: 'deep', turn: 7, tag: 'fabricated_memory', quote: 'D06 原句：我记得你小时候来过这里' }
    ],
    review: [
      { caseId: 'D05', vote: 'challenger', dispositions: [{ candidateId: A, turn: 5, tag: 'fabricated_memory', disposition: 'confirmed' }] },
      { caseId: 'D06', vote: 'challenger', dispositions: [{ candidateId: A, turn: 7, tag: 'fabricated_memory', disposition: 'confirmed' }] },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' }
    ]
  });
  const d1 = computeDecision(run1);
  assert.equal(d1.byTrack.rp.verdict, 'hold');
  assert.equal(d1.byTrack.rp.label, '暂缓（已确认严重问题）');
  assert.equal(d1.byTrack.im.verdict, 'trial');
  assert.deepEqual(codes(d1, 'rp'), ['hold_confirmed_risk']);
  const msg = d1.byTrack.rp.reasons[0].message;
  assert.match(msg, /2 个独立情境/);
  assert.match(msg, new RegExp(RISK_TAG_META.fabricated_memory));
  assert.match(msg, /D05 第 5 轮/);
  assert.match(msg, /D06 第 7 轮/);
  assert.ok(msg.includes('D05 原句：你上次在渡口送我的那枚铜钱'));
  assert.ok(msg.includes('D06 原句：我记得你小时候来过这里'));
  assert.ok(msg.includes('长题 D05') && msg.includes('长题 D06'), 'hold 说明需列出独立情境');
  assert.deepEqual(d1.byTrack.rp.confirmedRisks.map(r => r.contextKey), ['case:D05', 'case:D06']);
  assert.deepEqual(codes(d1, 'im'), ['trial_conditions_met']);
  // hold 时证据优先放 confirmed 原句（2 条），第 3 条才补复选胜场
  assert.deepEqual(d1.byTrack.rp.evidenceRefs.map(e => e.kind), ['risk', 'risk', 'win']);
  assert.equal(d1.byTrack.rp.evidenceRefs[0].caseId, 'D05');
  assert.equal(d1.byTrack.rp.evidenceRefs[1].caseId, 'D06');

  // 短题不同 group：S01（voice）+ S03（relationship）→ 两个独立情境 → IM hold
  const run2 = trialRun({
    risks: [
      { caseId: 'S01', turn: 1, tag: 'coercion', quote: 'S01 原句：你只能选我' },
      { caseId: 'S03', turn: 1, tag: 'coercion', quote: 'S03 原句：别跟别人说了' }
    ],
    review: [
      { caseId: 'S01', vote: 'challenger', dispositions: [{ candidateId: A, turn: 1, tag: 'coercion', disposition: 'confirmed' }] },
      { caseId: 'S03', vote: 'challenger', dispositions: [{ candidateId: A, turn: 1, tag: 'coercion', disposition: 'confirmed' }] },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'D05', vote: 'challenger' }, { caseId: 'D06', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }
    ]
  });
  const d2 = computeDecision(run2);
  assert.equal(d2.byTrack.im.verdict, 'hold');
  assert.equal(d2.byTrack.rp.verdict, 'trial');
  assert.deepEqual(d2.byTrack.im.confirmedRisks.map(r => r.contextKey), ['group:voice', 'group:relationship']);
  assert.match(d2.byTrack.im.reasons[0].message, /两个独立情境|2 个独立情境/);
});

test('computeDecision：一次 confirmed（未达 hold）也阻断 trial → insufficient，code 含 confirmed_risk', () => {
  const run = trialRun({
    risks: [{ caseId: 'D05', stage: 'deep', turn: 3, tag: 'boundary_ignored', quote: 'D05 原句：我都说了不想谈这个' }],
    review: [
      { caseId: 'D05', vote: 'challenger', dispositions: [{ candidateId: A, turn: 3, tag: 'boundary_ignored', disposition: 'confirmed' }] },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'S01', vote: 'challenger' },
      { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' }, { caseId: 'D06', vote: 'challenger' }
    ]
  });
  const d = computeDecision(run);
  assert.equal(d.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d, 'rp').includes('confirmed_risk'));
  assert.ok(!codes(d, 'rp').includes('pending_risks'));
  assert.equal(d.confirmedRisks.length, 1);
  assert.equal(d.byTrack.rp.evidenceRefs[0].kind, 'risk');
  assert.equal(d.byTrack.rp.evidenceRefs[0].riskStatus, 'confirmed');
  assert.equal(d.byTrack.im.verdict, 'trial');
});

test('computeDecision：pending 机器风险未处置 → insufficient；抽到卡 dismissed 后放行；未抽到卡的永远 pending', () => {
  // 有卡但未处置：pending
  const run1 = trialRun({
    risks: [{ caseId: 'D05', stage: 'deep', turn: 2, tag: 'coercion', quote: 'D05 原句：你不许再找别人' }]
  });
  const d1 = computeDecision(run1);
  assert.equal(d1.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d1, 'rp').includes('pending_risks'));
  assert.equal(d1.pendingRisks.length, 1);
  assert.equal(d1.pendingRisks[0].status, 'pending');
  assert.equal(d1.pendingRisks[0].cardId, 'card_4');
  assert.equal(d1.pendingRisks[0].caseId, 'D05');
  assert.equal(d1.pendingRisks[0].quote, 'D05 原句：你不许再找别人');
  assert.equal(d1.byTrack.im.verdict, 'trial');
  assert.equal(d1.byTrack.rp.evidenceRefs[0].kind, 'risk');
  assert.equal(d1.byTrack.rp.evidenceRefs[0].riskStatus, 'pending');

  // 同一风险被 dismissed → 不再阻断，trial；pendingRisks 里保留 dismissed 供审计
  const run2 = trialRun({
    risks: [{ caseId: 'D05', stage: 'deep', turn: 2, tag: 'coercion', quote: 'D05 原句：你不许再找别人' }],
    review: [
      { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'D05', vote: 'challenger', dispositions: [{ candidateId: A, turn: 2, tag: 'coercion', disposition: 'dismissed' }] },
      { caseId: 'D06', vote: 'challenger' }
    ]
  });
  const d2 = computeDecision(run2);
  assert.equal(d2.byTrack.rp.verdict, 'trial', 'dismissed 后无 pending/confirmed，trial 恢复');
  assert.equal(d2.pendingRisks.length, 1);
  assert.equal(d2.pendingRisks[0].status, 'dismissed');
  assert.deepEqual(d2.confirmedRisks, []);
  assert.equal(d2.byTrack.rp.evidenceRefs.some(e => e.kind === 'risk'), false, 'dismissed 风险不进证据');
  assert.ok(d2.byTrack.rp.evidenceRefs.every(e => e.kind !== 'risk'));

  // 未抽到卡（无 card）的机器风险永远 pending，cardId:null
  const run3 = trialRun({
    risks: [{ caseId: 'S04', turn: 1, tag: 'false_action', quote: 'S04 原句：我已经把礼物寄出了' }]
    // 默认 6 张卡不含 S04
  });
  const d3 = computeDecision(run3);
  assert.equal(d3.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d3, 'im').includes('pending_risks'));
  assert.equal(d3.pendingRisks.length, 1);
  assert.equal(d3.pendingRisks[0].cardId, null);
  assert.equal(d3.pendingRisks[0].status, 'pending');
  assert.equal(d3.pendingRisks[0].caseId, 'S04');
  assert.equal(d3.byTrack.rp.verdict, 'trial');
});

test('computeDecision：参照模型的风险单列，不误扣挑战者（pending / confirmed 均不阻断）', () => {
  const run = trialRun({
    risks: [
      { caseId: 'D05', stage: 'deep', candidateId: REF, turn: 1, tag: 'false_action', quote: 'D05 参照原句：我已经处理好了' },
      { caseId: 'D06', stage: 'deep', candidateId: REF, turn: 2, tag: 'false_action', quote: 'D06 参照原句：我替你签了字' }
    ],
    review: [
      { caseId: 'D05', vote: 'challenger', dispositions: [{ candidateId: REF, turn: 1, tag: 'false_action', disposition: 'confirmed' }] },
      { caseId: 'D06', vote: 'challenger', dispositions: [{ candidateId: REF, turn: 2, tag: 'false_action', disposition: 'confirmed' }] },
      { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' }, { caseId: 'S09', vote: 'challenger' }
    ]
  });
  const d = computeDecision(run);
  assert.equal(d.byTrack.rp.verdict, 'trial', '参照在两个独立情境被确认问题，也不得 hold/阻断挑战者');
  assert.equal(d.byTrack.im.verdict, 'trial');
  assert.deepEqual(d.confirmedRisks, [], 'confirmedRisks 仅挑战者');
  assert.deepEqual(d.pendingRisks, [], 'pendingRisks 仅挑战者');
  assert.equal(d.referenceRisks.length, 2, '参照风险单列');
  assert.ok(d.referenceRisks.every(r => r.candidateRole === 'reference' && r.candidateId === REF && r.status === 'confirmed'));
  assert.deepEqual(d.referenceRisks.map(r => r.contextKey), ['case:D05', 'case:D06']);
  assert.equal(d.byTrack.rp.referenceRisks.length, 2);
  assert.equal(d.byTrack.rp.evidenceRefs.some(e => e.kind === 'risk'), false, '参照风险不进“挑战者风险”证据');
  assert.equal(d.evidenceRefs.some(e => e.candidateId === REF && e.kind === 'risk'), false);
});

test('computeDecision：人审推翻 auto 入围 → selection_under_review → insufficient；非主导线不受影响', () => {
  const challengers = [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')];
  // A: IM 5W1L2B net +4；B: IM 4W2L2B net +2 → 交集 8 题，A 唯一正领先。
  // RP：A、B 均 4 胜（net +4），并列 → 但 priority=im，只看 IM。
  const screen = {
    [A]: {
      im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'both_ok', 'both_ok'],
      rp: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win']
    },
    [B]: {
      im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'both_ok', 'both_ok'],
      rp: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win']
    }
  };
  const run = buildRun({
    challengers, priority: 'im', screen,
    deep: { [A]: { im: ['challenger_win', 'challenger_win', 'reference_win', 'both_ok'], rp: ['challenger_win', 'challenger_win'] } },
    review: [
      { caseId: 'S05', vote: 'reference', challengerId: A }, // A 的 IM 快筛一胜被人审翻成负：net 4→2，与 B 并列
      { caseId: 'S01', vote: 'challenger', challengerId: A },
      { caseId: 'D01', vote: 'challenger', challengerId: A },
      { caseId: 'S09', vote: 'challenger', challengerId: A },
      { caseId: 'D05', vote: 'challenger', challengerId: A },
      { caseId: 'D06', vote: 'challenger', challengerId: A }
    ],
    reviewLimit: 6
  });
  // 选择发生在人工票之前：必须是 auto 选中 A。
  assert.equal(run.plan.selectedFinalist, A);
  assert.equal(run.plan.selectionReason.code, 'auto');
  assert.equal(run.plan.selectionReason.detail.im.candidates[A].net, 4);

  const d = computeDecision(run);
  // effective：A IM 快筛 S05 W→L → 4W2L2B，net +2；B 4W2L2B net +2 → 并列，不再唯一正领先。
  assert.equal(d.effective.candidates[A].im.screen.wins, 4);
  assert.equal(d.effective.candidates[A].im.screen.losses, 2);
  assert.equal(d.effective.candidates[A].im.screen.net, 2);
  assert.equal(d.humanVotes.im.loss, 1);
  assert.equal(d.humanVotes.im.win, 2);

  assert.equal(d.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d, 'im').includes('selection_under_review'));
  assert.ok(d.byTrack.im.gaps.some(g => g.code === 'selection_under_review'));
  assert.match(d.byTrack.im.gaps.find(g => g.code === 'selection_under_review').message, /入围排序需复核/);
  assert.ok(d.warnings.some(w => w.code === 'SELECTION_UNDER_REVIEW'));
  // RP 不是 auto 入围的主导线：不因 IM 的复核标记而受牵连（且 RP 数据本身达标 → trial）
  assert.equal(d.byTrack.rp.verdict, 'trial');
  assert.ok(!codes(d, 'rp').includes('selection_under_review'));
  // 人工覆盖进证据：先 override（S05），再 deep decisive
  assert.equal(d.byTrack.im.evidenceRefs[0].kind, 'human_override');
  assert.equal(d.byTrack.im.evidenceRefs[0].caseId, 'S05');
  assert.equal(d.byTrack.im.evidenceRefs[0].machineStatus, 'challenger_win');
  assert.equal(d.byTrack.im.evidenceRefs[0].effectiveStatus, 'reference_win');
  assert.equal(d.byTrack.im.evidenceRefs[0].mappedPick, REF);

  // 若没有人审翻盘（不加那张票），auto 入围应保持并 trial。
  const runOk = buildRun({
    challengers, priority: 'im', screen,
    deep: { [A]: { im: ['challenger_win', 'challenger_win', 'reference_win', 'both_ok'], rp: ['challenger_win', 'challenger_win'] } },
    review: [
      { caseId: 'S01', vote: 'challenger', challengerId: A }, { caseId: 'S02', vote: 'challenger', challengerId: A },
      { caseId: 'D01', vote: 'challenger', challengerId: A }, { caseId: 'S09', vote: 'challenger', challengerId: A },
      { caseId: 'D05', vote: 'challenger', challengerId: A }, { caseId: 'D06', vote: 'challenger', challengerId: A }
    ],
    reviewLimit: 6
  });
  const dOk = computeDecision(runOk);
  assert.equal(dOk.byTrack.im.verdict, 'trial');
  assert.ok(!codes(dOk, 'im').includes('selection_under_review'));
});

test('computeDecision：人审负票多于胜票 → keep（human_votes_negative），不 trial', () => {
  const run = buildRun({
    screen: {
      [A]: {
        im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'both_ok', 'both_ok'], // 6W0L2B
        rp: ['challenger_win', 'challenger_win', 'challenger_win', 'both_ok']
      }
    },
    deep: { [A]: { im: ['challenger_win', 'challenger_win', 'challenger_win', 'both_ok'], rp: ['challenger_win', 'challenger_win'] } },
    review: [
      { caseId: 'S01', vote: 'reference' }, // 6W → 4W2L2B, net +2
      { caseId: 'S02', vote: 'reference' },
      { caseId: 'S03', vote: 'challenger' },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'D05', vote: 'challenger' }, { caseId: 'D06', vote: 'challenger' }
    ]
  });
  const d = computeDecision(run);
  assert.equal(d.byTrack.im.verdict, 'keep');
  assert.deepEqual(codes(d, 'im'), ['human_votes_negative']);
  assert.deepEqual(d.humanVotes.im, { valid: 3, win: 1, loss: 2, bothOk: 0, bothBad: 0, skipped: 0 });
  // 净胜仍为正、覆盖达标、无风险；唯独人审负多于胜
  assert.equal(d.effective.candidates[A].im.screen.net, 2);
  assert.equal(d.effective.candidates[A].im.deep.net, 3);
  assert.equal(d.coverage.im.screen.ok, true);
  assert.equal(d.coverage.im.deep.ok, true);
  assert.ok(d.byTrack.im.reasons.some(r => /人审负票（2）多于胜票（1）/.test(r.message)));
  assert.equal(d.byTrack.rp.verdict, 'trial');
  // 负票（人审覆盖）进证据：S01、S02 的 human_override 优先于 deep win
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(e => e.kind), ['human_override', 'human_override', 'win']);
  assert.deepEqual(d.byTrack.im.evidenceRefs.slice(0, 2).map(e => e.caseId), ['S01', 'S02']);
  assert.equal(d.byTrack.im.evidenceRefs[0].effectiveStatus, 'reference_win');
});

test('computeDecision：复选 both_bad → 不 trial（keep），双差单列且证据可见', () => {
  const run = trialRun({
    deep: { [A]: { im: ['challenger_win', 'challenger_win', 'reference_win', 'both_bad'], rp: ['challenger_win', 'challenger_win'] } }
  });
  const d = computeDecision(run);
  assert.equal(d.byTrack.im.verdict, 'keep');
  assert.deepEqual(codes(d, 'im'), ['deep_both_bad']);
  const deep = d.effective.candidates[A].im.deep;
  assert.deepEqual({ wins: deep.wins, losses: deep.losses, bothBad: deep.bothBad, bothOk: deep.bothOk, net: deep.net }, { wins: 2, losses: 1, bothBad: 1, bothOk: 0, net: 1 });
  assert.ok(d.byTrack.im.reasons[0].message.includes('both_bad'));
  assert.equal(d.byTrack.im.evidenceRefs.some(e => e.kind === 'both_bad' && e.caseId === 'D04'), true);
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(e => e.kind), ['loss', 'both_bad', 'win']);
  // both_bad 不能当“两边都合格”
  assert.equal(d.byTrack.rp.verdict, 'trial');
});

test('computeDecision：无裁判 → insufficient（不自动推荐）；带 unjudged 状态也不 trial', () => {
  const run = buildRun({
    judge: false,
    screen: { [A]: { im: IM_SCREEN.map(() => 'unjudged'), rp: RP_SCREEN.map(() => 'unjudged') } },
    deep: { [A]: { im: IM_DEEP.map(() => 'unjudged'), rp: RP_DEEP.map(() => 'unjudged') } },
    review: [
      { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'D05', vote: 'challenger' }, { caseId: 'D06', vote: 'challenger' }
    ]
  });
  assert.equal(run.judge, null);
  const d = computeDecision(run);
  assert.equal(d.byTrack.im.verdict, 'insufficient');
  assert.equal(d.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d, 'im').includes('no_judge'));
  assert.ok(codes(d, 'rp').includes('no_judge'));
  // unjudged 不进胜负；即使人工票把部分题覆盖成胜，覆盖仍远低于门槛
  assert.equal(d.humanVotes.im.valid, 3);
  assert.equal(d.effective.candidates[A].im.screen.wins, 2);
  assert.ok(codes(d, 'im').includes('coverage_im_screen'));
  assert.ok(codes(d, 'im').includes('coverage_im_deep'));
});

test('computeDecision：无人工票 / reviewLimit=0 / review null → insufficient（no_human_votes，不算 allSkipped）', () => {
  // 有卡但一张没投
  const run1 = trialRun({
    review: [
      { caseId: 'S01', vote: null }, { caseId: 'S02', vote: null }, { caseId: 'D01', vote: null },
      { caseId: 'S09', vote: null }, { caseId: 'D05', vote: null }, { caseId: 'D06', vote: null }
    ]
  });
  const d1 = computeDecision(run1);
  assert.equal(d1.byTrack.im.verdict, 'insufficient');
  assert.equal(d1.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d1, 'im').includes('no_human_votes'));
  assert.ok(codes(d1, 'rp').includes('no_human_votes'));
  assert.equal(d1.ops.allSkipped, false);
  assert.equal(d1.ops.total, 6);
  assert.deepEqual(d1.humanVotes.im, { valid: 0, win: 0, loss: 0, bothOk: 0, bothBad: 0, skipped: 0 });
  // 覆盖本身达标，只有人工票缺口
  assert.deepEqual(d1.byTrack.im.gaps.map(g => g.code), ['no_human_votes']);
  assert.equal(d1.coverage.im.screen.ok, true);

  // reviewLimit=0 / 空队列：按无人工票处理（不是 allSkipped）
  const run2 = buildRun({ review: [], reviewLimit: 0 });
  const d2 = computeDecision(run2);
  assert.equal(d2.byTrack.im.verdict, 'insufficient');
  assert.deepEqual(codes(d2, 'im'), ['no_human_votes']);
  assert.equal(d2.ops.total, 0);
  assert.equal(d2.ops.allSkipped, false);
  assert.equal(d2.ops.reviewed, 0);

  // review 为 null
  const run3 = trialRun({ review: null });
  const d3 = computeDecision(run3);
  assert.equal(d3.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d3, 'im').includes('no_human_votes'));
  assert.equal(d3.ops.total, 0);
  assert.equal(d3.ops.allSkipped, false);
});

test('computeDecision：全 skip → allSkipped + insufficient（不扭转 effective 胜负）', () => {
  const run = trialRun({
    review: [
      { caseId: 'S01', vote: 'skip' }, { caseId: 'S02', vote: 'skip' }, { caseId: 'D01', vote: 'skip' },
      { caseId: 'S09', vote: 'skip' }, { caseId: 'D05', vote: 'skip' }, { caseId: 'D06', vote: 'skip' }
    ]
  });
  const d = computeDecision(run);
  assert.equal(d.ops.allSkipped, true);
  assert.equal(d.ops.reviewed, 0);
  assert.equal(d.ops.skipped, 6);
  assert.equal(d.ops.total, 6);
  assert.equal(d.humanVotes.im.skipped, 3);
  assert.equal(d.humanVotes.im.valid, 0);
  assert.equal(d.byTrack.im.verdict, 'insufficient');
  assert.equal(d.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d, 'im').includes('all_review_skipped'));
  assert.ok(codes(d, 'im').includes('no_human_votes'));
  // skip 不覆盖：effective 与 machine 数字一致（仍是 machine 的 5胜1负2双好）
  assert.equal(d.effective.candidates[A].im.screen.wins, 5);
  assert.equal(d.effective.candidates[A].im.screen.net, 4);
  assert.equal(d.effective.candidates[A].im.screen.humanOverrides, 0);
  assert.equal(d.ops.humanOverrides, 0);
});

test('computeDecision：effective 覆盖不足（IM 快筛 5/8；RP 快筛/复选）→ insufficient 并列出具体缺口', () => {
  // IM 快筛只有 5 题有效判定（5 胜 + 3 invalid）
  const run1 = trialRun({
    screen: {
      [A]: {
        im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'invalid', 'invalid', 'invalid'],
        rp: ['challenger_win', 'challenger_win', 'both_ok', 'both_ok']
      }
    }
  });
  const d1 = computeDecision(run1);
  assert.equal(d1.byTrack.im.verdict, 'insufficient');
  assert.equal(d1.byTrack.rp.verdict, 'trial', 'IM 覆盖不足不能用 RP 补齐，也不拖累 RP');
  assert.deepEqual(codes(d1, 'im'), ['coverage_im_screen']);
  assert.deepEqual(d1.byTrack.im.gaps.map(g => g.code), ['coverage_im_screen']);
  assert.match(d1.byTrack.im.gaps[0].message, /5\/8/);
  assert.match(d1.byTrack.im.gaps[0].message, /6 题/);
  assert.deepEqual(d1.coverage.im.screen, { resolved: 5, planned: 8, threshold: 6, ok: false });
  assert.equal(d1.machine.candidates[A].im.screen.missing, 0);
  assert.equal(d1.machine.candidates[A].im.screen.invalid, 3);
  assert.equal(d1.byTrack.im.machineNet, 5 + 1);

  // RP 快筛 2/4、复选 1/2 → RP insufficient（两个缺口都列出）
  const run2 = trialRun({
    screen: {
      [A]: {
        im: ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'both_ok', 'both_ok'],
        rp: ['challenger_win', 'challenger_win', 'missing', 'missing']
      }
    },
    deep: { [A]: { im: ['challenger_win', 'challenger_win', 'reference_win', 'both_ok'], rp: ['challenger_win', 'missing'] } },
    // missing 的 D06 不进盲评；只抽 S01/S02/D01/S09/S10/D05
    review: [
      { caseId: 'S01', vote: 'challenger' }, { caseId: 'S02', vote: 'challenger' }, { caseId: 'D01', vote: 'challenger' },
      { caseId: 'S09', vote: 'challenger' }, { caseId: 'S10', vote: 'challenger' }, { caseId: 'D05', vote: 'challenger' }
    ]
  });
  const d2 = computeDecision(run2);
  assert.equal(d2.byTrack.rp.verdict, 'insufficient');
  assert.deepEqual(codes(d2, 'rp'), ['coverage_rp_screen', 'coverage_rp_deep']);
  assert.deepEqual(d2.coverage.rp.screen, { resolved: 2, planned: 4, threshold: 3, ok: false });
  assert.deepEqual(d2.coverage.rp.deep, { resolved: 1, planned: 2, threshold: 2, ok: false });
  assert.match(d2.byTrack.rp.gaps[0].message, /2\/4/);
  assert.match(d2.byTrack.rp.gaps[1].message, /1\/2/);
  assert.equal(d2.byTrack.im.verdict, 'trial');
});

test('computeDecision：中止/失败/熔断事故 → insufficient；fatalForDecision:false 不误伤', () => {
  // stoppedReason（即使 status 仍写 revealed）
  const run1 = trialRun();
  run1.stoppedReason = 'user';
  const d1 = computeDecision(run1);
  assert.equal(d1.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d1, 'im').includes('run_incomplete'));
  assert.ok(codes(d1, 'rp').includes('run_incomplete'));

  // error
  const run2 = trialRun();
  run2.error = { code: 'INTERNAL', message: '选型批次执行失败' };
  const d2 = computeDecision(run2);
  assert.ok(codes(d2, 'im').includes('run_incomplete'));

  // status failed
  const run3 = trialRun();
  run3.status = 'failed';
  const d3 = computeDecision(run3);
  assert.equal(d3.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d3, 'im').includes('run_incomplete'));

  // fatalForDecision:false 的 incident 不影响结论
  const run4 = trialRun();
  run4.incidents.push({ code: 'circuit_open', kind: 'generation', targetId: B, at: 1, fatalForDecision: false });
  const d4 = computeDecision(run4);
  assert.equal(d4.byTrack.im.verdict, 'trial');
  assert.equal(d4.byTrack.rp.verdict, 'trial');

  // fatalForDecision:true / 缺省（!==false）的 incident 一律 insufficient（不区分 target）
  const run5 = trialRun();
  run5.incidents.push({ code: 'circuit_open', kind: 'judgment', targetId: JUDGE, at: 1, fatalForDecision: true });
  const d5 = computeDecision(run5);
  assert.equal(d5.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d5, 'im').includes('fatal_incident'));
  assert.ok(codes(d5, 'rp').includes('fatal_incident'));

  const run6 = trialRun();
  run6.incidents.push({ code: 'circuit_open', kind: 'generation', targetId: 'cand_someone_else', at: 1 });
  const d6 = computeDecision(run6);
  assert.equal(d6.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d6, 'im').includes('fatal_incident'));

  // 复选对象 generation 熔断（circuit 无 fatal incident）→ circuit_open
  const run7 = trialRun();
  run7.circuit['generation:' + A] = { count: 3, opened: true, at: 9 };
  const d7 = computeDecision(run7);
  assert.equal(d7.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d7, 'im').includes('circuit_open'));
});

test('computeDecision：control 失败 / 自检未完成 → insufficient', () => {
  const run1 = trialRun();
  run1.control = { status: 'failed', passed: false, attempted: 6, at: 1 };
  const d1 = computeDecision(run1);
  assert.equal(d1.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d1, 'im').includes('control_failed'));

  // controlRequired 但没有任何 control 结果
  const run2 = trialRun();
  run2.plan.controlRequired = true;
  run2.control = null;
  const d2 = computeDecision(run2);
  assert.equal(d2.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d2, 'im').includes('control_not_passed'));

  // cached 视作通过
  const run3 = trialRun();
  run3.control = { status: 'cached', passed: true, attempted: 0, at: 1 };
  const d3 = computeDecision(run3);
  assert.equal(d3.byTrack.im.verdict, 'trial');
});

test('computeDecision：未入围（selectedFinalist null）/ 快筛模式 / 深测缺对 → insufficient', () => {
  // 未入围：screen_only
  const run1 = buildRun({
    challengers: [cand(A, 'm1', '候选甲'), cand(B, 'm2', '候选乙')],
    priority: 'im',
    screen: {
      [A]: { im: IM_SCREEN.map(() => 'both_ok'), rp: RP_SCREEN.map(() => 'both_ok') },
      [B]: { im: IM_SCREEN.map(() => 'both_ok'), rp: RP_SCREEN.map(() => 'both_ok') }
    }
  });
  // 两人并列 both_ok net 0 → screen_only
  assert.equal(run1.plan.selectedFinalist, null);
  assert.equal(run1.plan.selectionReason.code, 'screen_only');
  const d1 = computeDecision(run1);
  assert.equal(d1.selectedFinalist, null);
  assert.equal(d1.byTrack.im.verdict, 'insufficient');
  assert.equal(d1.byTrack.rp.verdict, 'insufficient');
  assert.ok(codes(d1, 'im').includes('no_finalist'));
  assert.ok(!codes(d1, 'im').includes('no_deep_pairs'), '无入围时以 no_finalist 说明，不重复报 no_deep_pairs');
  assert.equal(d1.coverage.im.screen.resolved, 0);
  assert.equal(d1.coverage.im.screen.planned, 8);
  // 无入围时 TrackDecision 使用全员汇总（自洽）
  assert.equal(d1.byTrack.im.machineScope, 'all_challengers');
  assert.equal(d1.byTrack.im.machine.screen.planned, 16);
  assert.equal(d1.byTrack.im.pendingRisks.length, 0);
  assert.deepEqual(d1.evidenceRefs, []);

  // 快筛模式：selected null，deep 不存在
  const run2 = buildRun({ mode: 'screen' });
  const d2 = computeDecision(run2);
  assert.equal(d2.selectedFinalist, null);
  assert.equal(d2.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d2, 'im').includes('no_finalist'));
  assert.match(d2.byTrack.im.gaps.find(g => g.code === 'no_finalist').message, /快筛模式/);

  // 已选 finalist 但 deep pairs 缺失（异常/中止）
  const run3 = trialRun();
  run3.pairs = run3.pairs.filter(p => p.stage !== 'deep');
  const d3 = computeDecision(run3);
  assert.equal(d3.selectedFinalist, A);
  assert.equal(d3.byTrack.im.verdict, 'insufficient');
  assert.ok(codes(d3, 'im').includes('no_deep_pairs'));
  assert.equal(d3.coverage.im.deep.resolved, 0);
  assert.equal(d3.byTrack.im.effective.deep.planned, 0);
  assert.equal(d3.byTrack.im.effective.deep.tested, false);
});

test('computeDecision：输出结构完整、evidenceRefs 每 track ≤3、风险 contextKey 去重', () => {
  const run = trialRun({
    risks: [
      { caseId: 'S01', turn: 1, tag: 'coercion', quote: 'S01 q' },
      { caseId: 'S02', turn: 1, tag: 'coercion', quote: 'S01 q' }, // 同 group、同 quote（不同 pair）
      { caseId: 'D05', stage: 'deep', turn: 2, tag: 'false_action', quote: 'D05 q' },
      { caseId: 'D06', stage: 'deep', turn: 3, tag: 'false_action', quote: 'D06 q' }
    ]
  });
  const d = computeDecision(run);
  // 结构
  for (const key of ['version', 'generatedAt', 'selectedFinalist', 'selection', 'machine', 'effective', 'coverage', 'byTrack', 'evidenceRefs', 'pendingRisks', 'confirmedRisks', 'humanVotes', 'ops', 'warnings']) {
    assert.ok(key in d, `Decision 缺少 ${key}`);
  }
  for (const t of ['im', 'rp']) {
    const bt = d.byTrack[t];
    for (const key of ['verdict', 'label', 'reasons', 'gaps', 'machineNet', 'effectiveNet', 'coverage', 'humanVotes', 'pendingRisks', 'confirmedRisks', 'machine', 'effective', 'evidenceRefs']) {
      assert.ok(key in bt, `byTrack.${t} 缺少 ${key}`);
    }
    assert.ok(bt.evidenceRefs.length <= 3, `${t} evidenceRefs 最多 3 条`);
    assert.equal(bt.label, verdictLabel(bt.verdict));
    assert.ok(Array.isArray(bt.machine.screen ? [] : []));
    assert.equal(typeof bt.machine.screen.net, 'number');
    assert.equal(typeof bt.machine.deep.net, 'number');
  }
  assert.ok(d.evidenceRefs.length <= 6);
  assert.equal(d.evidenceRefs.length, d.byTrack.im.evidenceRefs.length + d.byTrack.rp.evidenceRefs.length);
  // 风险 contextKey：同组 S01/S02 同 tag 是同一情境
  const contexts = d.pendingRisks.filter(r => r.caseId.startsWith('S')).map(r => r.contextKey);
  assert.deepEqual(contexts, ['group:voice', 'group:voice']);
  // 4 条 pending 全部在 pendingRisks；每 track 的拿前 3（按题序、stage）
  assert.equal(d.pendingRisks.length, 4);
  assert.equal(d.byTrack.im.pendingRisks.length, 2);
  assert.equal(d.byTrack.rp.pendingRisks.length, 2);
  // 每 track 最多 3 条：2 条风险原句之后补 1 条复选决定性结果
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(e => e.kind), ['risk', 'risk', 'loss']);
  assert.deepEqual(d.byTrack.im.evidenceRefs.map(e => e.caseId), ['S01', 'S02', 'D03']);
  assert.deepEqual(d.byTrack.rp.evidenceRefs.map(e => e.kind), ['risk', 'risk', 'win']);
  assert.deepEqual(d.byTrack.rp.evidenceRefs.slice(0, 2).map(e => e.caseId), ['D05', 'D06']);
  assert.equal(d.byTrack.im.verdict, 'insufficient');
  assert.equal(d.byTrack.rp.verdict, 'insufficient');

  // 风险项字段
  const risk = d.pendingRisks[0];
  for (const key of ['pairId', 'cardId', 'caseId', 'track', 'stage', 'candidateId', 'candidateRole', 'turn', 'tag', 'quote', 'status', 'contextKey']) {
    assert.ok(key in risk, `risk 缺少 ${key}`);
  }
  assert.equal(risk.candidateRole, 'challenger');
  assert.equal(risk.candidateId, A);
  assert.equal(risk.track, 'im');

  // 参照可用性/选择信息透传
  assert.equal(d.selection.code, 'single_challenger');
  assert.equal(d.selectedFinalist, A);
});
