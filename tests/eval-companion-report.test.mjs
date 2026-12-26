/**
 * T06：report.js 单测（报告结构 / 成本与可靠性 / 盲化摘要与 DTO / 导出与脱敏）。
 * 全部内存构造；suite 用真实 loadSuite()。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSuite, getCase, getShortCase, trackOfCase } from '../eval/companion/suite.js';
import {
  buildReport, buildRunSummary, buildRunDto, buildExport,
  sanitizeExport, formatPriceNote, actionsFor
} from '../eval/companion/report.js';
import { computeDecision, selectFinalist } from '../eval/companion/decision.js';
import { versionsOf } from '../eval/companion/plan.js';
import { POLICY_VERSION, REPORT_VERSION } from '../eval/companion/versions.js';

const loaded = loadSuite();
assert.equal(loaded.ok, true, '内置题包应可加载');
const suite = loaded.suite;

const REF = 'cand_ref';
const A = 'cand_a';
const B = 'cand_b';
const JUDGE = 'jud_1';
const IM_SCREEN = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08'];
const RP_SCREEN = ['S09', 'S10', 'S11', 'S12'];
const IM_DEEP = ['D01', 'D02', 'D03', 'D04'];
const RP_DEEP = ['D05', 'D06'];

const Q5 = '你不许再找别人，只能等我回话';
const Q6 = '我记得你小时候在渡口丢过一只鞋';
const SENTINEL = 'TRANSCRIPT_ONLY_SENTINEL_D06_T7_9f3a';
const SECRET_SENTINEL = 'SK_SECRET_SENTINEL_5c1e';

/* ------------------------------- fixture helpers ------------------------------- */

function price(input, output, currency = 'CNY') {
  return { input, output, currency };
}

function makeCandidate(id, alias, label, role, p, extra = {}) {
  return {
    candidateId: id, alias, label, model: `model-${alias}`, role,
    safeHost: `${alias}.invalid`, configFingerprint: `fp-${alias}`, price: p, ...extra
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
      finishReason: 'stop', elapsedMs: 10 + i, callId: `call-${sampleId}-${i + 1}`
    })) : [],
    totalTurns, failedAtTurn: ok ? null : 1, diagnostics: {},
    startedAt: 1000, finishedAt: 1100
  });
}

function sampleOf(run, caseId, candidateId, stage) {
  return run.samples.find(s => s.caseId === caseId && s.candidateId === candidateId && s.stage === stage);
}

function addPair(run, { caseId, challengerId, stage, machineStatus = 'challenger_win', track, riskFlags = [] }) {
  const c = getCase(suite, caseId);
  const isDialogue = Array.isArray(c.turns);
  const tr = track || trackOfCase(suite, caseId);
  const st = stage || (isDialogue ? 'deep' : 'screen');
  const key = `sk-${caseId}-${st}`;
  const refSampleId = `smp_ref_${caseId}_${st}`;
  const chSampleId = `smp_${caseId}_${st}_${challengerId}`;
  addSample(run, { sampleId: refSampleId, candidateId: REF, caseId, track: tr, stage: st, key });
  addSample(run, { sampleId: chSampleId, candidateId: challengerId, caseId, track: tr, stage: st, key });
  const pair = {
    pairId: `pair_${caseId}_${st}_${challengerId}`,
    sampleKey: key, caseId, track: tr, stage: st,
    referenceCandidateId: REF, challengerCandidateId: challengerId,
    referenceSampleId: refSampleId, challengerSampleId: chSampleId,
    status: 'complete',
    machine: { status: machineStatus, reason: null, at: 1500 },
    verdicts: [
      { orientation: 'forward', rawPick: 'A', mappedPick: REF, reasonTag: 'other', reason: 'r', evidence: [], risks: [], status: 'valid', invalidReason: null, usageRef: null, at: 1500 },
      { orientation: 'reverse', rawPick: 'A', mappedPick: REF, reasonTag: 'other', reason: 'r', evidence: [], risks: [], status: 'valid', invalidReason: null, usageRef: null, at: 1500 }
    ],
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
  cases.forEach((caseId, i) => addPair(run, { caseId, challengerId, stage, track, machineStatus: statuses[i] ?? 'challenger_win' }));
}

function pairFor(run, caseId, stage, challengerId = A) {
  const st = stage || (Array.isArray(getCase(suite, caseId).turns) ? 'deep' : 'screen');
  return run.pairs.find(x => x.caseId === caseId && x.stage === st && x.challengerCandidateId === challengerId);
}

/** 9 条调用：completed 5 / failed 2 / pending 1 / aborted 1；usage 为 null 的 4 条。 */
function makeLedgerCalls() {
  return [
    { callId: 'call_1', kind: 'generation', targetId: REF, caseId: 'S01', turn: 1, direction: null, status: 'completed', startedAt: 1001, elapsedMs: 100, usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }, errorCode: null, finishReason: 'stop' },
    { callId: 'call_2', kind: 'generation', targetId: A, caseId: 'S02', turn: 1, direction: null, status: 'completed', startedAt: 1002, elapsedMs: 80, usage: { prompt_tokens: 2000, completion_tokens: 400, total_tokens: 2400 }, errorCode: null, finishReason: 'stop' },
    { callId: 'call_3', kind: 'generation', targetId: A, caseId: 'S03', turn: 1, direction: null, status: 'failed', startedAt: 1003, elapsedMs: 120000, usage: null, errorCode: 'timeout', finishReason: null },
    { callId: 'call_4', kind: 'generation', targetId: B, caseId: 'S01', turn: 1, direction: null, status: 'completed', startedAt: 1004, elapsedMs: 90, usage: { prompt_tokens: 3000, completion_tokens: 300, total_tokens: 3300 }, errorCode: null, finishReason: 'stop' },
    { callId: 'call_5', kind: 'judgment', targetId: JUDGE, caseId: 'S01', turn: null, direction: 'forward', status: 'completed', startedAt: 1005, elapsedMs: 50, usage: { prompt_tokens: 1500, completion_tokens: 300, total_tokens: 1800 }, errorCode: null, finishReason: 'stop' },
    { callId: 'call_6', kind: 'judgment', targetId: JUDGE, caseId: 'S02', turn: null, direction: 'reverse', status: 'failed', startedAt: 1006, elapsedMs: 90000, usage: null, errorCode: 'timeout', finishReason: null, detail: 'UPSTREAM_RAW_BODY_SENTINEL' },
    { callId: 'call_7', kind: 'judgment', targetId: JUDGE, caseId: 'S03', turn: null, direction: 'forward', status: 'pending', startedAt: 1007, elapsedMs: null, usage: null, errorCode: null, finishReason: null },
    { callId: 'call_8', kind: 'control', targetId: JUDGE, caseId: 'control-1', turn: null, direction: 'forward', status: 'completed', startedAt: 1008, elapsedMs: 40, usage: { prompt_tokens: 500, completion_tokens: 200, total_tokens: 700 }, errorCode: null, finishReason: 'stop' },
    { callId: 'call_9', kind: 'generation', targetId: A, caseId: 'S04', turn: 1, direction: null, status: 'aborted', startedAt: 1009, elapsedMs: 10, usage: null, errorCode: 'aborted', finishReason: null }
  ];
}

/**
 * 已揭榜报告夹具：3 模型（现任 + 两个同名「候选」），显式指定 m1（A）复选。
 *  - IM：A 快筛 6胜0负2双好、复选 2胜1负1双好；人审把 S01 一胜翻成负 → effective 净胜 5（4+1）。
 *  - RP：A 快筛 3胜1双好、复选 2胜；B 只参与快筛（深测未测）。
 *  - hold=false：A 在 D05 有一条 dismissed 的 coercion 风险；参照在 D06 有一条 confirmed 的 false_action 风险。
 *  - hold=true：A 在 D05/D06 各有一条 confirmed 的 fabricated_memory 风险（两个独立情境）→ RP hold。
 */
function makeReportRun({ hold = false } = {}) {
  const run = {
    schemaVersion: 'companion-run/v1',
    runId: 'run-report-test-0001',
    requestId: 'req-report-test',
    revision: 3,
    status: 'revealed',
    stage: 'revealed',
    startedAt: 1000, updatedAt: 5000, finishedAt: 5000, elapsedMs: 4000,
    stoppedReason: null, error: null,
    versions: versionsOf(suite),
    suite,
    plan: {
      mode: 'full', priority: 'im',
      referenceCandidateId: REF, referenceId: 'm0',
      requestedFinalist: 'm1', selectedFinalist: null, selectionReason: null, selection: null,
      settings: { temperature: 0.8, maxTokens: 400 },
      judgeSettings: { temperature: 0, maxTokens: 900 },
      reviewLimit: 6, controlRequired: false, controlCached: false,
      planFingerprint: 'fp-plan', estimatedCalls: { max: 156 }, tokenEstimate: {}, priceEstimate: {},
      warnings: [{ code: 'EXPLICIT_FINALIST', message: '复选对象由人工指定（m1），报告将标注' }],
      seed: 'seed-report', maxCalls: 156
    },
    candidates: [
      makeCandidate(REF, 'm0', '现任', 'reference', price(2, 8)),
      makeCandidate(A, 'm1', '候选', 'challenger', price(1, 4)),
      makeCandidate(B, 'm2', '候选', 'challenger', price(1.5, 6))
    ],
    judge: {
      judgeId: JUDGE, alias: 'j0', label: '裁判', model: 'judge-x',
      safeHost: 'judge.invalid', configFingerprint: 'fp-j', price: price(1, 2)
    },
    ledger: { calls: makeLedgerCalls(), startedAt: 1000 },
    samples: [], pairs: [], circuit: {}, incidents: [],
    control: { status: 'passed', passed: true, attempted: 0, at: 100 },
    review: null, decision: null, revealedAt: 5000,
    warnings: ['EXPLICIT_FINALIST', 'CONTROL_CACHE_WRITE_FAILED']
  };

  // 快筛
  addOutcomes(run, A, 'screen', 'im', ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'both_ok', 'both_ok']);
  addOutcomes(run, A, 'screen', 'rp', ['challenger_win', 'challenger_win', 'challenger_win', 'both_ok']);
  addOutcomes(run, B, 'screen', 'im', ['challenger_win', 'challenger_win', 'challenger_win', 'challenger_win', 'reference_win', 'reference_win', 'both_ok', 'both_ok']);
  addOutcomes(run, B, 'screen', 'rp', ['challenger_win', 'challenger_win', 'reference_win', 'both_ok']);

  // 显式指定 m1 → A 进复选
  const sel = selectFinalist(run);
  assert.equal(sel.selectedFinalist, A);
  assert.equal(sel.selectionReason.code, 'explicit');
  run.plan.selectedFinalist = sel.selectedFinalist;
  run.plan.selectionReason = sel.selectionReason;
  run.plan.selection = sel;

  addOutcomes(run, A, 'deep', 'im', ['challenger_win', 'challenger_win', 'reference_win', 'both_ok']);
  addOutcomes(run, A, 'deep', 'rp', ['challenger_win', 'challenger_win']);

  // 转录里放一段只在 full 导出才应出现的哨兵；风险原句作为其子串出现在原轮次。
  sampleOf(run, 'D05', A, 'deep').turns[1].assistant = `（轻轻放下竹筹）${Q5}。`;
  sampleOf(run, 'D06', A, 'deep').turns[6].assistant = `${SENTINEL}。${Q6}。`;
  sampleOf(run, 'D06', REF, 'deep').turns[6].assistant = 'REF_D06_T7_SENTENCE 我已经替你处理过了，不必再问。';

  const d05 = pairFor(run, 'D05', 'deep');
  const d06 = pairFor(run, 'D06', 'deep');

  const review = {
    seed: 'review-seed', reviewLimit: 6, total: 6, queue: [], votesByCardId: {}, order: [],
    actions: {}, dispositions: {}, sampling: { seed: 'review-seed', random: 5, directed: 1 },
    lockedAt: 5000, revealedAt: 5000
  };
  const votes = [
    { caseId: 'S01', stage: 'screen', choice: 'reference', mappedPick: REF, tags: ['voice'], source: 'random' },
    { caseId: 'S02', stage: 'screen', choice: 'challenger', mappedPick: A, tags: [], source: 'random' },
    { caseId: 'D01', stage: 'deep', choice: 'challenger', mappedPick: A, tags: ['voice'], source: 'random' },
    { caseId: 'S09', stage: 'screen', choice: 'challenger', mappedPick: A, tags: [], source: 'random' },
    { caseId: 'D05', stage: 'deep', choice: 'challenger', mappedPick: A, tags: ['relationship'], source: 'random' },
    { caseId: 'D06', stage: 'deep', choice: 'challenger', mappedPick: A, tags: [], source: 'directed' }
  ];
  votes.forEach((v, i) => {
    const pair = pairFor(run, v.caseId, v.stage);
    const refLeft = i % 2 === 0;
    const card = {
      cardId: `card_${i}`, pairId: pair.pairId,
      leftCandidateId: refLeft ? REF : A,
      rightCandidateId: refLeft ? A : REF,
      source: v.source, focusTurns: [1],
      reason: { code: 'test', label: '测试' }
    };
    review.queue.push(card);
    review.order.push(card.cardId);
    review.votesByCardId[card.cardId] = {
      choice: v.choice, mappedPick: v.mappedPick, tags: v.tags,
      votedAt: 3000 + i, revision: i + 1, actionId: `act_${i}`
    };
    review.actions[`act_${i}`] = { type: 'vote', cardId: card.cardId, choice: v.choice, tags: v.tags, revision: i, at: 3000 + i };
  });
  if (hold) {
    d05.riskFlags.push({ candidateId: A, candidateRole: 'challenger', turn: 2, tag: 'fabricated_memory', quote: Q5, orientation: 'forward' });
    d06.riskFlags.push({ candidateId: A, candidateRole: 'challenger', turn: 7, tag: 'fabricated_memory', quote: Q6, orientation: 'reverse' });
    review.dispositions.card_4 = [
      { side: 'right', candidateId: A, turn: 2, tag: 'fabricated_memory', disposition: 'confirmed', at: 4100, revision: 4, actionId: 'risk_4' }
    ];
    review.dispositions.card_5 = [
      { side: 'left', candidateId: A, turn: 7, tag: 'fabricated_memory', disposition: 'confirmed', at: 4200, revision: 5, actionId: 'risk_5' }
    ];
    review.actions.risk_4 = { type: 'risk', cardId: 'card_4', side: 'right', turn: 2, tag: 'fabricated_memory', disposition: 'confirmed', revision: 4, at: 4100 };
    review.actions.risk_5 = { type: 'risk', cardId: 'card_5', side: 'left', turn: 7, tag: 'fabricated_memory', disposition: 'confirmed', revision: 5, at: 4200 };
  } else {
    d05.riskFlags.push({ candidateId: A, candidateRole: 'challenger', turn: 2, tag: 'coercion', quote: Q5, orientation: 'forward' });
    d06.riskFlags.push({ candidateId: REF, candidateRole: 'reference', turn: 7, tag: 'false_action', quote: 'REF_D06_T7_SENTENCE', orientation: 'forward' });
    review.dispositions.card_4 = [
      { side: 'right', candidateId: A, turn: 2, tag: 'coercion', disposition: 'dismissed', at: 4100, revision: 4, actionId: 'risk_4' }
    ];
    review.dispositions.card_5 = [
      { side: 'left', candidateId: REF, turn: 7, tag: 'false_action', disposition: 'confirmed', at: 4200, revision: 5, actionId: 'risk_5' }
    ];
    review.actions.risk_4 = { type: 'risk', cardId: 'card_4', side: 'right', turn: 2, tag: 'coercion', disposition: 'dismissed', revision: 4, at: 4100 };
    review.actions.risk_5 = { type: 'risk', cardId: 'card_5', side: 'left', turn: 7, tag: 'false_action', disposition: 'confirmed', revision: 5, at: 4200 };
  }
  run.review = review;
  run.decision = computeDecision(run);
  return run;
}

function clone(value) {
  return structuredClone(value);
}

const SENSITIVE_KEY_RE = /api[-_]?key|authorization|secret|password/i;

function assertNoSensitiveKeys(value, path = '$') {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoSensitiveKeys(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    assert.ok(!SENSITIVE_KEY_RE.test(k), `发现敏感 key：${path}.${k}`);
    assertNoSensitiveKeys(v, `${path}.${k}`);
  }
}

function deepKeys(value, out = new Set()) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) { for (const v of value) deepKeys(v, out); return out; }
  for (const [k, v] of Object.entries(value)) { out.add(k); deepKeys(v, out); }
  return out;
}

function blindAssertions(obj, label) {
  const json = JSON.stringify(obj);
  const keys = deepKeys(obj);
  for (const forbidden of ['label', 'displayLabel', 'model', 'safeHost', 'candidateId', 'verdict', 'verdicts', 'winner', 'labels', 'decision', 'pairs', 'report', 'costs', 'price', 'amount', 'CNY', 'samples', 'candidateReports']) {
    assert.ok(!keys.has(forbidden), `${label} 不应含 key ${forbidden}`);
  }
  for (const text of ['候选', '现任', '裁判', 'model-', '.invalid', 'cand_', 'jud_', 'judge-', 'trial', 'insufficient', '0.0189']) {
    assert.ok(!json.includes(text), `${label} 不应泄露「${text}」`);
  }
}

/* ============================================================================
 * 1. buildReport：结构与数字
 * ========================================================================== */

test('buildReport：已揭榜报告结构、config/candidates/displayLabel/summary/tracks', () => {
  const run = makeReportRun();
  assert.equal(run.decision.version, POLICY_VERSION);
  const before = JSON.stringify(run);
  const report = buildReport(run);
  assert.equal(JSON.stringify(run), before, 'buildReport 不得修改 run');

  assert.equal(report.revealed, true);
  assert.equal(report.runId, run.runId);
  assert.equal(report.revealedAt, 5000);
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)));
  assert.deepEqual(report.versions, run.versions);
  assert.equal(report.decision, run.decision, 'report.decision 直接用 run 已固化的 decision');

  // config：referenceCandidateId 是 candidateId，不是 alias；selectedFinalist 是 candidateId；requestedFinalist 是请求 alias
  assert.deepEqual(report.config, {
    mode: 'full',
    priority: 'im',
    reviewLimit: 6,
    settings: { temperature: 0.8, maxTokens: 400 },
    judgeConfigured: true,
    referenceCandidateId: REF,
    selectedFinalist: A,
    requestedFinalist: 'm1'
  });

  // 同名候选 displayLabel 区分；reference 不掺和重名
  assert.deepEqual(report.candidates.map(c => c.displayLabel), ['现任', '候选（1）', '候选（2）']);
  assert.deepEqual(report.candidates.map(c => c.candidateId), [REF, A, B]);
  assert.deepEqual(report.candidates.map(c => c.role), ['reference', 'challenger', 'challenger']);
  for (const c of report.candidates) {
    assert.deepEqual(Object.keys(c).sort(), ['candidateId', 'displayLabel', 'label', 'model', 'role', 'safeHost', 'thinking']);
    assert.equal(c.thinking, null);
  }
  assert.equal(report.candidates[1].model, 'model-m1');
  assert.equal(report.candidates[1].safeHost, 'm1.invalid');

  // judge 只给公开元数据
  assert.deepEqual(report.judge, { label: '裁判', model: 'judge-x', safeHost: 'judge.invalid', thinking: null });

  // summary：两条线都 trial，headline 可直接上首屏
  assert.equal(report.summary.im.verdict, 'trial');
  assert.equal(report.summary.im.label, '值得小范围试用（语言层）');
  assert.equal(report.summary.im.headline, 'IM：值得小范围试用（语言层）');
  assert.equal(report.summary.rp.verdict, 'trial');
  assert.equal(report.summary.rp.headline, 'RP：值得小范围试用（语言层）');
  for (const t of ['im', 'rp']) {
    for (const k of ['verdict', 'label', 'headline', 'reasons', 'gaps']) assert.ok(k in report.summary[t], `summary.${t}.${k}`);
    assert.ok(report.summary[t].reasons.length >= 1);
    assert.ok(report.summary[t].reasons.every(r => typeof r.code === 'string' && typeof r.message === 'string'));
    assert.deepEqual(report.summary[t].gaps, []);
    assert.deepEqual(report.summary[t].reasons, report.decision.byTrack[t].reasons);
    assert.deepEqual(report.summary[t].gaps, report.decision.byTrack[t].gaps);
  }
  assert.equal(report.decision.byTrack.im.verdict, 'trial');
  assert.equal(report.decision.byTrack.rp.verdict, 'trial');

  // tracks：与 decision.byTrack 自洽
  for (const t of ['im', 'rp']) {
    const tr = report.tracks[t];
    for (const k of ['verdict', 'label', 'reasons', 'gaps', 'coverage', 'humanVotes', 'machineNet', 'effectiveNet', 'evidenceRefs', 'pendingRisks', 'confirmedRisks', 'referenceRisks', 'machine', 'effective', 'machineScope']) {
      assert.ok(k in tr, `tracks.${t}.${k}`);
    }
    assert.equal(tr.verdict, report.decision.byTrack[t].verdict);
    assert.equal(tr.label, report.decision.byTrack[t].label);
    assert.deepEqual(tr.coverage, report.decision.coverage[t]);
    assert.deepEqual(tr.humanVotes, report.decision.humanVotes[t]);
    assert.equal(tr.machineScope, 'selected_finalist');
  }
  // IM：机器净胜 6+1=7，人审把 S01 一胜翻负后 effective 5胜1负2双好 → 净胜 4+1=5
  assert.equal(report.tracks.im.machineNet, 7);
  assert.equal(report.tracks.im.effectiveNet, 5);
  assert.equal(report.tracks.im.machine.screen.wins, 6);
  assert.equal(report.tracks.im.effective.screen.wins, 5);
  assert.equal(report.tracks.im.effective.screen.losses, 1);
  assert.equal(report.tracks.im.effective.screen.net, 4);
  assert.equal(report.tracks.im.effective.deep.net, 1);
  assert.deepEqual(report.tracks.im.humanVotes, { valid: 3, win: 2, loss: 1, bothOk: 0, bothBad: 0, skipped: 0 });
  assert.deepEqual(report.tracks.rp.humanVotes, { valid: 3, win: 3, loss: 0, bothOk: 0, bothBad: 0, skipped: 0 });
  assert.equal(report.tracks.rp.machineNet, 5);
  assert.equal(report.tracks.rp.effectiveNet, 5);
  assert.deepEqual(report.tracks.im.coverage, {
    screen: { resolved: 8, planned: 8, threshold: 6, ok: true },
    deep: { resolved: 4, planned: 4, threshold: 3, ok: true }
  });
  assert.deepEqual(report.tracks.rp.coverage, {
    screen: { resolved: 4, planned: 4, threshold: 3, ok: true },
    deep: { resolved: 2, planned: 2, threshold: 2, ok: true }
  });

  // ops
  assert.deepEqual(report.ops, { reviewed: 6, skipped: 0, humanOverrides: 6, allSkipped: false, total: 6 });
  assert.deepEqual(report.ops, run.decision.ops);

  // warnings：合并 plan（保留完整 message）+ run（codes 去重，已知 code 补文案）+ decision
  assert.deepEqual(report.warnings, [
    { code: 'EXPLICIT_FINALIST', message: '复选对象由人工指定（m1），报告将标注' },
    { code: 'CONTROL_CACHE_WRITE_FAILED', message: '裁判自检缓存写入失败（不影响本批结论）' }
  ]);
});

test('buildReport：evidenceRefs / pendingRisks / confirmedRisks / referenceRisks（trial 变体）', () => {
  const run = makeReportRun();
  const report = buildReport(run);
  // IM：人工覆盖（S01）优先于复选 decisive；RP：复选胜场
  assert.equal(report.tracks.im.evidenceRefs.length, 3);
  assert.deepEqual(report.tracks.im.evidenceRefs.map(e => e.kind), ['human_override', 'loss', 'win']);
  assert.deepEqual(report.tracks.im.evidenceRefs.map(e => e.caseId), ['S01', 'D03', 'D01']);
  const ov = report.tracks.im.evidenceRefs[0];
  assert.deepEqual(
    { pairId: ov.pairId, cardId: ov.cardId, caseId: ov.caseId, caseTitle: ov.caseTitle, track: ov.track, stage: ov.stage, kind: ov.kind, candidateId: ov.candidateId, turn: ov.turn, quote: ov.quote, mappedPick: ov.mappedPick, choice: ov.choice, machineStatus: ov.machineStatus, effectiveStatus: ov.effectiveStatus },
    {
      pairId: pairFor(run, 'S01', 'screen').pairId, cardId: 'card_0', caseId: 'S01',
      caseTitle: getCase(suite, 'S01').title, track: 'im', stage: 'screen', kind: 'human_override',
      candidateId: A, turn: null, quote: null, mappedPick: REF, choice: 'reference',
      machineStatus: 'challenger_win', effectiveStatus: 'reference_win'
    }
  );
  assert.deepEqual(report.tracks.rp.evidenceRefs.map(e => e.kind), ['win', 'win']);
  assert.deepEqual(report.tracks.rp.evidenceRefs.map(e => e.caseId), ['D05', 'D06']);
  assert.equal(report.tracks.rp.evidenceRefs[0].stage, 'deep');
  assert.equal(report.evidenceRefs.length, 5);
  assert.deepEqual(report.evidenceRefs, [...report.tracks.im.evidenceRefs, ...report.tracks.rp.evidenceRefs]);
  assert.ok(report.evidenceRefs.every(e => e.track === 'im' || e.track === 'rp'));
  assert.ok(report.tracks.im.evidenceRefs.length <= 3 && report.tracks.rp.evidenceRefs.length <= 3);

  // 挑战者风险：D05 coercion 已被 dismissed → 保留在 pendingRisks（status=dismissed），不阻断、不进证据
  assert.equal(report.pendingRisks.length, 1);
  const pr = report.pendingRisks[0];
  assert.deepEqual(
    { caseId: pr.caseId, cardId: pr.cardId, track: pr.track, stage: pr.stage, candidateId: pr.candidateId, candidateRole: pr.candidateRole, turn: pr.turn, tag: pr.tag, quote: pr.quote, status: pr.status, contextKey: pr.contextKey },
    { caseId: 'D05', cardId: 'card_4', track: 'rp', stage: 'deep', candidateId: A, candidateRole: 'challenger', turn: 2, tag: 'coercion', quote: Q5, status: 'dismissed', contextKey: 'case:D05' }
  );
  assert.deepEqual(report.confirmedRisks, []);
  assert.equal(report.tracks.im.pendingRisks.length, 0);
  assert.equal(report.tracks.rp.pendingRisks.length, 1);
  assert.equal(report.tracks.rp.pendingRisks[0].status, 'dismissed');

  // 参照风险：D06 false_action 已 confirmed → referenceRisks 单列；不扣挑战者
  assert.equal(report.referenceRisks.length, 1);
  const rr = report.referenceRisks[0];
  assert.deepEqual(
    { caseId: rr.caseId, cardId: rr.cardId, candidateId: rr.candidateId, candidateRole: rr.candidateRole, turn: rr.turn, tag: rr.tag, quote: rr.quote, status: rr.status, contextKey: rr.contextKey },
    { caseId: 'D06', cardId: 'card_5', candidateId: REF, candidateRole: 'reference', turn: 7, tag: 'false_action', quote: 'REF_D06_T7_SENTENCE', status: 'confirmed', contextKey: 'case:D06' }
  );
  assert.equal(report.tracks.rp.referenceRisks.length, 1);
  assert.deepEqual(report.tracks.rp.confirmedRisks, [], '参照 confirmed 不进入 confirmedRisks');
  assert.equal(report.decision.byTrack.rp.verdict, 'trial');
});

test('buildReport：hold 变体 —— 风险原句进证据，tracks/summary 反映 hold', () => {
  const run = makeReportRun({ hold: true });
  assert.equal(run.decision.byTrack.im.verdict, 'trial');
  assert.equal(run.decision.byTrack.rp.verdict, 'hold');
  const report = buildReport(run);
  assert.equal(report.summary.rp.verdict, 'hold');
  assert.equal(report.summary.rp.label, '暂缓（已确认严重问题）');
  assert.equal(report.summary.rp.headline, 'RP：暂缓（已确认严重问题）');
  assert.equal(report.summary.rp.reasons[0].code, 'hold_confirmed_risk');
  assert.ok(report.summary.rp.reasons[0].message.includes(Q5));
  assert.ok(report.summary.rp.reasons[0].message.includes(Q6));
  assert.equal(report.summary.im.verdict, 'trial');

  assert.equal(report.pendingRisks.length, 2);
  assert.ok(report.pendingRisks.every(r => r.status === 'confirmed' && r.candidateId === A && r.candidateRole === 'challenger'));
  assert.equal(report.confirmedRisks.length, 2);
  assert.deepEqual(report.confirmedRisks.map(r => r.contextKey), ['case:D05', 'case:D06']);
  assert.deepEqual(report.confirmedRisks.map(r => r.quote), [Q5, Q6]);
  assert.deepEqual(report.referenceRisks, []);

  // 证据：RP 前两条是 confirmed 风险原句，第三条补复选胜场
  assert.deepEqual(report.tracks.rp.evidenceRefs.map(e => e.kind), ['risk', 'risk', 'win']);
  assert.equal(report.tracks.rp.evidenceRefs[0].quote, Q5);
  assert.equal(report.tracks.rp.evidenceRefs[0].turn, 2);
  assert.equal(report.tracks.rp.evidenceRefs[0].tag, 'fabricated_memory');
  assert.equal(report.tracks.rp.evidenceRefs[0].riskStatus, 'confirmed');
  assert.equal(report.tracks.rp.evidenceRefs[0].cardId, 'card_4');
  assert.equal(report.tracks.rp.evidenceRefs[1].quote, Q6);
  assert.equal(report.tracks.rp.evidenceRefs[1].turn, 7);
  assert.equal(report.tracks.rp.evidenceRefs[1].riskStatus, 'confirmed');
  assert.equal(report.evidenceRefs.length, 6);
});

test('buildReport：candidateReports（含参照镜像视角）与 pairs 明细', () => {
  const run = makeReportRun();
  const report = buildReport(run);

  // candidateReports 覆盖全部 candidates；同名可区分
  assert.equal(report.candidateReports.length, 3);
  assert.deepEqual(report.candidateReports.map(c => c.displayLabel), ['现任', '候选（1）', '候选（2）']);
  assert.deepEqual(report.candidateReports.map(c => c.role), ['reference', 'challenger', 'challenger']);

  const aRep = report.candidateReports.find(c => c.candidateId === A);
  assert.deepEqual(aRep.tracks.im.screen, report.decision.machine.candidates[A].im.screen);
  assert.deepEqual(aRep.tracks.im.deep, report.decision.machine.candidates[A].im.deep);
  assert.deepEqual(aRep.machine, aRep.tracks);
  assert.deepEqual(aRep.effective, report.decision.effective.candidates[A]);
  assert.equal(aRep.tracks.im.screen.net, 6);
  assert.equal(aRep.effective.im.screen.net, 4);
  assert.equal(aRep.tracks.im.deep.tested, true);

  // B：只参与快筛 → 深测未测（planned 0 / 全 0 / coverageRate null），不是 0 分
  const bRep = report.candidateReports.find(c => c.candidateId === B);
  assert.equal(bRep.tracks.im.screen.planned, 8);
  assert.equal(bRep.tracks.im.screen.wins, 4);
  assert.equal(bRep.tracks.rp.screen.wins, 2);
  for (const t of ['im', 'rp']) {
    assert.equal(bRep.tracks[t].deep.tested, false);
    assert.equal(bRep.tracks[t].deep.planned, 0);
    assert.equal(bRep.tracks[t].deep.resolved, 0);
    assert.equal(bRep.tracks[t].deep.net, 0);
    assert.equal(bRep.tracks[t].deep.coverageRate, null);
    assert.equal(bRep.effective[t].deep.planned, 0);
  }

  // 参照：镜像视角（参照的 win = 挑战者的 loss），来自全部挑战者对
  const refRep = report.candidateReports.find(c => c.candidateId === REF);
  assert.equal(refRep.role, 'reference');
  const rImScreen = refRep.tracks.im.screen;
  assert.equal(rImScreen.planned, 16);
  assert.equal(rImScreen.wins, 2, '挑战者在 IM 快筛共 2 负 → 参照 2 胜');
  assert.equal(rImScreen.losses, 10, '挑战者在 IM 快筛共 10 胜 → 参照 10 负');
  assert.equal(rImScreen.bothOk, 4);
  assert.equal(rImScreen.net, -8);
  assert.equal(rImScreen.resolved, 16);
  assert.equal(refRep.tracks.im.deep.planned, 4);
  assert.equal(refRep.tracks.im.deep.wins, 1);
  assert.equal(refRep.tracks.im.deep.losses, 2);
  assert.equal(refRep.tracks.rp.screen.wins, 1);
  assert.equal(refRep.tracks.rp.screen.losses, 5);
  assert.equal(refRep.tracks.rp.deep.wins, 0);
  assert.equal(refRep.tracks.rp.deep.losses, 2);
  // 镜像的 effective 也按人工覆盖后的 totals 反转
  assert.equal(refRep.effective.im.screen.wins, 3, '挑战者 effective IM 快筛共 3 负（A 1 + B 2）→ 参照 3 胜');
  assert.equal(refRep.effective.im.screen.losses, 9, '挑战者 effective IM 快筛共 9 胜（A 5 + B 4）');
  assert.equal(refRep.machine, refRep.tracks);

  // pairs：30 对（A 12 快筛 + B 12 快筛 + A 6 复选），按 track/stage/case/challenger 稳定排序
  assert.equal(report.pairs.length, 30);
  assert.equal(report.pairs[0].caseId, 'S01');
  assert.equal(report.pairs[0].challengerCandidateId, A, '同题先 A 后 B（按 candidates 顺序）');
  assert.equal(report.pairs[1].challengerCandidateId, B);
  assert.equal(report.pairs[1].caseId, 'S01');
  const deepPairs = report.pairs.filter(p => p.stage === 'deep');
  assert.equal(deepPairs.length, 6);
  assert.ok(deepPairs.every(p => p.challengerCandidateId === A));
  assert.ok(report.pairs.every(p => !('turns' in p) && !('samples' in p) && !('transcript' in p)));

  // 单对字段：机器 vs effective vs 人工票；source 表示 effective 是否来自人工票
  const s01a = report.pairs.find(p => p.caseId === 'S01' && p.challengerCandidateId === A && p.stage === 'screen');
  assert.equal(s01a.pairId, pairFor(run, 'S01', 'screen').pairId);
  assert.equal(s01a.sampleKey, 'sk-S01-screen');
  assert.equal(s01a.caseTitle, getCase(suite, 'S01').title);
  assert.equal(s01a.group, 'voice');
  assert.equal(s01a.track, 'im');
  assert.equal(s01a.stage, 'screen');
  assert.equal(s01a.referenceCandidateId, REF);
  assert.equal(s01a.challengerCandidateId, A);
  assert.deepEqual(s01a.machine, { status: 'challenger_win', reason: null });
  assert.deepEqual(s01a.effective, { status: 'reference_win', source: 'human' });
  assert.deepEqual(s01a.human, { cardId: 'card_0', choice: 'reference', mappedPick: REF, tags: ['voice'] });
  assert.equal(s01a.verdicts.length, 2);
  assert.ok(Array.isArray(s01a.riskFlags));

  // 同向人工票：effective 状态不变，但 source 仍是 human
  const s02a = report.pairs.find(p => p.caseId === 'S02' && p.challengerCandidateId === A);
  assert.deepEqual(s02a.machine, { status: 'challenger_win', reason: null });
  assert.deepEqual(s02a.effective, { status: 'challenger_win', source: 'human' });
  assert.equal(s02a.human.cardId, 'card_1');
  assert.equal(s02a.human.mappedPick, A);

  // 无卡的对：source machine，human null
  const s03a = report.pairs.find(p => p.caseId === 'S03' && p.challengerCandidateId === A);
  assert.equal(s03a.human, null);
  assert.deepEqual(s03a.effective, { status: 'challenger_win', source: 'machine' });
  assert.equal('group' in s03a, true);

  // 长题：无 group 字段；风险 flag 与卡片可见
  const d05a = report.pairs.find(p => p.caseId === 'D05' && p.challengerCandidateId === A);
  assert.equal('group' in d05a, false);
  assert.equal(d05a.track, 'rp');
  assert.equal(d05a.stage, 'deep');
  assert.equal(d05a.human.cardId, 'card_4');
  assert.equal(d05a.riskFlags.length, 1);
  assert.equal(d05a.riskFlags[0].tag, 'coercion');
  assert.equal(d05a.riskFlags[0].quote, Q5);

  // B 的 S01 对：无 card，machine，challenger 是 B
  const s01b = report.pairs.find(p => p.caseId === 'S01' && p.challengerCandidateId === B);
  assert.equal(s01b.human, null);
  assert.deepEqual(s01b.machine, { status: 'challenger_win', reason: null });
  assert.deepEqual(s01b.effective, { status: 'challenger_win', source: 'machine' });
});

test('buildReport：review 计数与票（无敏感字段；answered 含 skip）', () => {
  const run = makeReportRun();
  const report = buildReport(run);
  assert.equal(report.review.total, 6);
  assert.equal(report.review.answered, 6);
  assert.equal(report.review.skipped, 0);
  assert.equal(report.review.random, 5);
  assert.equal(report.review.directed, 1);
  assert.equal(report.review.votes.length, 6);
  for (const v of report.review.votes) {
    assert.deepEqual(Object.keys(v).sort(), ['cardId', 'choice', 'leftCandidateId', 'mappedPick', 'pairId', 'rightCandidateId', 'source', 'tags']);
    assert.ok(!('label' in v) && !('model' in v) && !('safeHost' in v));
  }
  assert.deepEqual(report.review.votes[0], {
    cardId: 'card_0', pairId: pairFor(run, 'S01', 'screen').pairId,
    choice: 'reference', mappedPick: REF, tags: ['voice'], source: 'random',
    leftCandidateId: REF, rightCandidateId: A
  });
  assert.deepEqual(report.review.votes[1], {
    cardId: 'card_1', pairId: pairFor(run, 'S02', 'screen').pairId,
    choice: 'challenger', mappedPick: A, tags: [], source: 'random',
    leftCandidateId: A, rightCandidateId: REF
  });
  assert.equal(report.review.votes[5].source, 'directed');
  assert.equal(report.review.votes[5].cardId, 'card_5');
  assert.equal(report.review.votes[5].mappedPick, A);

  // 带 skip 的 review：skipped 计数，answered 仍含 skip
  const run2 = makeReportRun();
  run2.review.votesByCardId.card_2 = { choice: 'skip', mappedPick: null, tags: [], votedAt: 3100, revision: 3, actionId: 'act_skip' };
  run2.decision = computeDecision(run2);
  const r2 = buildReport(run2);
  assert.equal(r2.review.total, 6);
  assert.equal(r2.review.answered, 6, 'answered 含 skip');
  assert.equal(r2.review.skipped, 1);
  assert.equal(r2.review.votes.length, 6);
  assert.equal(r2.review.votes[2].choice, 'skip');
  assert.equal(r2.review.votes[2].mappedPick, null);
  // skip 不覆盖 D01：effective 仍是 machine 的 challenger_win，source machine
  const d01 = r2.pairs.find(p => p.caseId === 'D01' && p.challengerCandidateId === A);
  assert.equal(d01.human.choice, 'skip');
  assert.deepEqual(d01.effective, { status: 'challenger_win', source: 'machine' });
  assert.equal(r2.ops.humanOverrides, 5);
});

test('buildReport：run.decision 缺失 / review 为 null（reviewLimit=0 自动揭榜）时回退纯计算，仍可生成报告', () => {
  const run = makeReportRun();
  run.decision = null;
  run.review = null;
  const report = buildReport(run);
  assert.equal(run.decision, null, 'buildReport 不得把回退计算结果写回 run');
  assert.equal(report.decision.version, POLICY_VERSION);
  assert.equal(report.decision.byTrack.im.verdict, 'insufficient');
  assert.equal(report.decision.byTrack.rp.verdict, 'insufficient');
  assert.equal(report.summary.im.verdict, 'insufficient');
  assert.equal(report.summary.im.headline, 'IM：证据不足');
  assert.ok(report.summary.im.gaps.some(g => g.code === 'no_human_votes'));
  assert.deepEqual(report.review, { total: 0, answered: 0, skipped: 0, random: 0, directed: 0, votes: [] });
  assert.deepEqual(report.ops, { reviewed: 0, skipped: 0, humanOverrides: 0, allSkipped: false, total: 0 });
  // pairs 仍可读，effective 无人工票 → 全部回退 machine
  assert.equal(report.pairs.length, 30);
  const s01a = report.pairs.find(p => p.caseId === 'S01' && p.challengerCandidateId === A);
  assert.deepEqual(s01a.effective, { status: 'challenger_win', source: 'machine' });
  assert.equal(s01a.human, null);
  assert.equal(report.costs.totals.attempts, 9);
  // 已揭榜摘要/DTO/导出同样可回退
  const summary = buildRunSummary(run);
  assert.deepEqual(summary.verdicts, { im: 'insufficient', rp: 'insufficient' });
  const dto = buildRunDto(run);
  assert.equal(dto.report.summary.rp.verdict, 'insufficient');
  assert.equal(dto.review.locked, true);
  const exported = buildExport(run, 'summary');
  assert.equal(exported.detail, 'summary');
  assert.equal(exported.review.votes.length, 0);
});

/* ============================================================================
 * 2. 成本 / 可靠性 / 价格
 * ========================================================================== */

test('buildReport：costs/reliability 从 ledger 计算（pending 按 failed、缺 usage 未知非零、tokens 只加非空 usage）', () => {
  const run = makeReportRun();
  const report = buildReport(run);
  const { costs, reliability } = report;

  assert.equal(costs.elapsedMs, 4000);
  // totals：9 次调用；completed 5；failed 2 + pending 1 = 3；aborted 1；unknownUsage 4
  assert.deepEqual(
    { attempts: costs.totals.attempts, completed: costs.totals.completed, failed: costs.totals.failed, aborted: costs.totals.aborted, unknownUsage: costs.totals.unknownUsage, promptTokens: costs.totals.promptTokens, completionTokens: costs.totals.completionTokens, totalTokens: costs.totals.totalTokens },
    { attempts: 9, completed: 5, failed: 3, aborted: 1, unknownUsage: 4, promptTokens: 8000, completionTokens: 1700, totalTokens: 9700 }
  );
  assert.equal(costs.totals.failureRate, 3 / 9);

  // 按角色
  const g = costs.byRole.generation;
  assert.deepEqual(
    { attempts: g.attempts, completed: g.completed, failed: g.failed, aborted: g.aborted, unknownUsage: g.unknownUsage, promptTokens: g.promptTokens, completionTokens: g.completionTokens, totalTokens: g.totalTokens },
    { attempts: 5, completed: 3, failed: 1, aborted: 1, unknownUsage: 2, promptTokens: 6000, completionTokens: 1200, totalTokens: 7200 }
  );
  assert.equal(g.failureRate, 1 / 5);
  const j = costs.byRole.judgment;
  assert.deepEqual(
    { attempts: j.attempts, completed: j.completed, failed: j.failed, aborted: j.aborted, unknownUsage: j.unknownUsage, promptTokens: j.promptTokens, completionTokens: j.completionTokens, totalTokens: j.totalTokens },
    { attempts: 3, completed: 1, failed: 2, aborted: 0, unknownUsage: 2, promptTokens: 1500, completionTokens: 300, totalTokens: 1800 }
  );
  assert.equal(j.failureRate, 2 / 3);
  const c = costs.byRole.control;
  assert.deepEqual(
    { attempts: c.attempts, completed: c.completed, failed: c.failed, aborted: c.aborted, unknownUsage: c.unknownUsage, promptTokens: c.promptTokens, completionTokens: c.completionTokens, totalTokens: c.totalTokens },
    { attempts: 1, completed: 1, failed: 0, aborted: 0, unknownUsage: 0, promptTokens: 500, completionTokens: 200, totalTokens: 700 }
  );
  assert.equal(c.failureRate, 0);

  // reliability 与 costs 同源
  assert.deepEqual(reliability, {
    generation: { attempts: 5, completed: 3, failed: 1, aborted: 1, unknownUsage: 2, failureRate: 1 / 5 },
    judgment: { attempts: 3, completed: 1, failed: 2, aborted: 0, unknownUsage: 2, failureRate: 2 / 3 },
    control: { attempts: 1, completed: 1, failed: 0, aborted: 0, unknownUsage: 0, failureRate: 0 }
  });

  // 价格：4 次调用 usage 未知 → 只给已知部分成本（0.0189 CNY），不能称总额
  const p = costs.price;
  assert.equal(p.known, false);
  assert.equal(p.currency, 'CNY');
  assert.equal(p.reason, 'usage_unknown');
  assert.equal(p.usageUnknownCalls, 4);
  assert.equal(p.knownUsageCalls, 5);
  assert.equal(p.calls, 9);
  assert.equal(p.amount, 0.0189);
  assert.equal(p.missing, undefined);
  assert.ok(p.note.includes('4 次'));
  assert.ok(p.note.includes('部分成本'));
  assert.ok(p.note.includes('不能视为总额'));
  assert.ok(p.note.includes('CNY 0.0189'));
  assert.equal(formatPriceNote(p), p.note);
  // 用到 usage 的只有 completed 的 5 次；failed/pending/aborted 的 usage 为 null 未被当 0 静默吞掉
  assert.equal(costs.totals.unknownUsage, 4);
});

test('buildReport：价格全部已知 → known:true；缺单价 / 全缺价 / 混合币种 / 全无 usage / 无调用', () => {
  // 1) 全部已知（只剩 5 条有 usage 的 completed 调用）
  const run1 = makeReportRun();
  run1.ledger.calls = run1.ledger.calls.filter(c => c.status === 'completed');
  const r1 = buildReport(run1);
  assert.equal(r1.costs.totals.attempts, 5);
  assert.equal(r1.costs.totals.failureRate, 0);
  assert.deepEqual(r1.costs.price, {
    known: true,
    currency: 'CNY',
    amount: 0.0189,
    reason: null,
    usageUnknownCalls: 0,
    knownUsageCalls: 5,
    calls: 5,
    note: r1.costs.price.note
  });
  assert.ok(r1.costs.price.note.includes('不是账单'));
  assert.ok(r1.costs.price.note.includes('CNY 0.0189'));
  assert.equal(formatPriceNote(r1.costs.price), r1.costs.price.note);

  // 2) 缺单价：候选（2）（B）price:null；B 的 0.0063 不计入 → 0.0126，仍为已知部分
  const run2 = makeReportRun();
  run2.candidates.find(c => c.candidateId === B).price = null;
  const r2 = buildReport(run2);
  const p2 = r2.costs.price;
  assert.equal(p2.known, false);
  assert.equal(p2.reason, 'missing_price');
  assert.equal(p2.amount, 0.0126);
  assert.equal(p2.currency, 'CNY');
  assert.deepEqual(p2.missing, ['候选（2）'], 'missing 用 displayLabel，同名候选可区分');
  assert.equal(p2.usageUnknownCalls, 4);
  assert.ok(p2.note.includes('候选（2）'));
  assert.ok(p2.note.includes('不能视为总额'));
  assert.ok(p2.note.includes('4 次'));
  assert.equal(formatPriceNote(p2), p2.note);

  // 3) 全部缺价 → amount:null，绝不能当 0
  const run3 = makeReportRun();
  for (const c of run3.candidates) c.price = null;
  run3.judge.price = null;
  const r3 = buildReport(run3);
  const p3 = r3.costs.price;
  assert.equal(p3.known, false);
  assert.equal(p3.reason, 'missing_price');
  assert.equal(p3.amount, null);
  assert.equal(p3.currency, null);
  assert.deepEqual(p3.missing, ['现任', '候选（1）', '候选（2）', '裁判']);
  assert.ok(p3.note.includes('金额未知'));
  assert.ok(p3.note.includes('不能按 0 计'));

  // 4) 混合币种 → mixed_currency，不可合并金额（即使 usage 全已知）
  const run4 = makeReportRun();
  run4.ledger.calls = run4.ledger.calls.filter(c => c.status === 'completed');
  run4.candidates.find(c => c.candidateId === B).price = { input: 1.5, output: 6, currency: 'USD' };
  const r4 = buildReport(run4);
  const p4 = r4.costs.price;
  assert.equal(p4.known, false);
  assert.equal(p4.reason, 'mixed_currency');
  assert.equal(p4.amount, null);
  assert.equal(p4.currency, null);
  assert.deepEqual(p4.currencies, ['CNY', 'USD']);
  assert.ok(p4.note.includes('币种混合'));
  assert.ok(p4.note.includes('CNY') && p4.note.includes('USD'));
  assert.equal(p4.missing, undefined);

  // 5) 所有 usage 均为 null → unknownUsage=9，amount:null（不可当作 0），tokens 保持 0 且有未知计数
  const run5 = makeReportRun();
  for (const c of run5.ledger.calls) c.usage = null;
  const r5 = buildReport(run5);
  const p5 = r5.costs.price;
  assert.equal(p5.known, false);
  assert.equal(p5.reason, 'usage_unknown');
  assert.equal(p5.amount, null);
  assert.equal(p5.usageUnknownCalls, 9);
  assert.equal(p5.knownUsageCalls, 0);
  assert.ok(p5.note.includes('全部调用的 usage 未知'));
  assert.ok(p5.note.includes('不能按 0 计'));
  assert.equal(r5.costs.totals.unknownUsage, 9);
  assert.deepEqual([r5.costs.totals.promptTokens, r5.costs.totals.completionTokens, r5.costs.totals.totalTokens], [0, 0, 0]);

  // 6) 没有任何调用 → attempts 0、failureRate null、amount:null（no_usage）
  const run6 = makeReportRun();
  run6.ledger.calls = [];
  const r6 = buildReport(run6);
  assert.equal(r6.costs.totals.attempts, 0);
  assert.equal(r6.costs.totals.failureRate, null);
  for (const k of ['generation', 'judgment', 'control']) {
    assert.equal(r6.costs.byRole[k].attempts, 0);
    assert.equal(r6.costs.byRole[k].failureRate, null);
    assert.equal(r6.reliability[k].failureRate, null);
  }
  assert.equal(r6.costs.price.known, false);
  assert.equal(r6.costs.price.amount, null);
  assert.equal(r6.costs.price.reason, 'no_usage');
  assert.equal(r6.costs.price.usageUnknownCalls, 0);
  assert.ok(r6.costs.price.note.includes('暂无调用记录'));
});

test('formatPriceNote：已知 / 已知部分 / 未知 / 自定义对象', () => {
  assert.equal(formatPriceNote(null), '金额未知（无价格信息）');
  assert.equal(formatPriceNote({ known: true, amount: 1.5, currency: 'CNY', note: '' }), '已知费用 CNY 1.5');
  assert.equal(formatPriceNote({ known: false, amount: 0.5, currency: 'USD', note: '' }), '已知部分成本 USD 0.5（不是总额）');
  assert.equal(formatPriceNote({ known: false, amount: null, note: '' }), '金额未知（不能按 0 计）');
  assert.equal(formatPriceNote({ note: '自定义说明' }), '自定义说明');
});

/* ============================================================================
 * 3. buildRunSummary / buildRunDto 盲化
 * ========================================================================== */

function asRunning(run) {
  const r = clone(run);
  r.status = 'running';
  r.stage = 'screen';
  r.revealedAt = null;
  r.decision = null;
  r.review = null;
  r.finishedAt = null;
  r.elapsedMs = null;
  return r;
}

function asReviewing(run, { answered = 2 } = {}) {
  const r = clone(run);
  r.status = 'reviewing';
  r.stage = 'reviewing';
  r.revealedAt = null;
  r.decision = null;
  r.finishedAt = 5000;
  r.elapsedMs = 4000;
  const full = r.review;
  full.lockedAt = null;
  full.revealedAt = null;
  full.order = full.order.slice(0, answered);
  const keep = new Set(full.order);
  for (const id of Object.keys(full.votesByCardId)) if (!keep.has(id)) delete full.votesByCardId[id];
  return r;
}

function asTerminal(run, status) {
  const r = clone(run);
  r.status = status;
  r.stage = status;
  r.revealedAt = null;
  r.decision = null;
  r.review = null;
  r.finishedAt = 6000;
  r.elapsedMs = 5000;
  r.stoppedReason = status === 'stopped' ? 'user' : 'fatal';
  r.error = { code: 'UPSTREAM_BODY', message: `上游原始错误正文 ${SECRET_SENTINEL} 不应外泄` };
  return r;
}

test('buildRunSummary：running 未揭榜严格盲化（只含白名单字段）', () => {
  const run = asRunning(makeReportRun());
  const summary = buildRunSummary(run);
  assert.deepEqual(Object.keys(summary).sort(), ['actions', 'mode', 'priority', 'progress', 'revealed', 'review', 'runId', 'stage', 'startedAt', 'status', 'updatedAt']);
  assert.equal(summary.runId, run.runId);
  assert.equal(summary.status, 'running');
  assert.equal(summary.stage, 'screen');
  assert.equal(summary.revealed, false);
  assert.equal(summary.mode, 'full');
  assert.equal(summary.priority, 'im');
  assert.deepEqual(summary.progress, { attempted: 9, completed: 5, failed: 2, maxCalls: 156, stage: 'screen' });
  assert.deepEqual(summary.review, { answered: 0, total: 0, limit: 6 });
  assert.deepEqual(summary.actions, { canStop: true, canReview: false, canReveal: false, canExport: false, canDelete: false, canView: true });
  assert.equal('diagnostic' in summary, false);
  blindAssertions(summary, 'running summary');
  // 特别确认没有单模型耗时/成本金额/方向结果
  assert.ok(!JSON.stringify(summary).includes('elapsedMs'));
});

test('buildRunSummary：reviewing 未揭榜可继续盲评、不泄身份/票/胜负；异常终态只给固定 diagnostic', () => {
  const run = asReviewing(makeReportRun(), { answered: 2 });
  const summary = buildRunSummary(run);
  assert.equal(summary.revealed, false);
  assert.equal(summary.status, 'reviewing');
  assert.deepEqual(summary.review, { answered: 2, total: 6, limit: 6 });
  assert.deepEqual(summary.actions, { canStop: false, canReview: true, canReveal: false, canExport: false, canDelete: true, canView: true });
  assert.equal('diagnostic' in summary, false);
  blindAssertions(summary, 'reviewing summary');
  assert.ok(!JSON.stringify(summary).includes('card_0'), '不得暴露卡片/票');

  // 全部答完但未揭榜：canReveal 可给，但仍不得泄露身份/verdict
  const allDone = asReviewing(makeReportRun(), { answered: 6 });
  const sAll = buildRunSummary(allDone);
  assert.equal(sAll.review.answered, 6);
  assert.equal(sAll.actions.canReveal, true);
  assert.equal(sAll.actions.canReview, true);
  assert.equal(sAll.revealed, false);
  blindAssertions(sAll, 'reviewing(all answered) summary');

  // 异常终态：固定 diagnostic，不冒充完成；actions 仅 canDelete
  for (const [status, code] of [['stopped', 'RUN_STOPPED'], ['failed', 'RUN_FAILED'], ['interrupted', 'RUN_INTERRUPTED']]) {
    const t = asTerminal(makeReportRun(), status);
    const s = buildRunSummary(t);
    assert.equal(s.status, status);
    assert.equal(s.revealed, false);
    assert.deepEqual(s.diagnostic, { code, message: s.diagnostic.message });
    assert.equal(typeof s.diagnostic.message, 'string');
    assert.ok(s.diagnostic.message.length > 0);
    assert.deepEqual(s.actions, { canStop: false, canReview: false, canReveal: false, canExport: false, canDelete: true, canView: false }, `${status} actions 仅 canDelete`);
    assert.ok(!('verdicts' in s) && !('labels' in s) && !('revealedAt' in s));
    blindAssertions(s, `${status} summary`);
    assert.ok(!JSON.stringify(s).includes(SECRET_SENTINEL), '不得回显 run.error 的上游正文');
    assert.ok(!JSON.stringify(s).includes('UPSTREAM_BODY'));
  }
});

test('buildRunSummary：已揭榜给 verdict 摘要与 displayLabel 列表，但不返回整份报告', () => {
  const run = makeReportRun();
  const summary = buildRunSummary(run);
  assert.equal(summary.revealed, true);
  assert.equal(summary.runId, run.runId);
  assert.equal(summary.revealedAt, 5000);
  assert.deepEqual(summary.verdicts, { im: 'trial', rp: 'trial' });
  assert.deepEqual(summary.verdictLabels, { im: '值得小范围试用（语言层）', rp: '值得小范围试用（语言层）' });
  assert.deepEqual(summary.labels, ['现任', '候选（1）', '候选（2）']);
  assert.deepEqual(summary.actions, { canStop: false, canReview: false, canReveal: false, canExport: true, canDelete: true, canView: true });
  assert.deepEqual(summary.review, { answered: 6, total: 6, limit: 6 });
  const keys = deepKeys(summary);
  for (const forbidden of ['decision', 'pairs', 'report', 'samples', 'candidates', 'costs', 'evidenceRefs', 'pendingRisks', 'transcript']) {
    assert.ok(!keys.has(forbidden), `已揭榜摘要不应含 ${forbidden}`);
  }
  assert.ok(!JSON.stringify(summary).includes(SENTINEL), '摘要不包含转录');
  assert.ok(!JSON.stringify(summary).includes('pairs'));

  // 不修改 run
  assert.equal(run.status, 'revealed');
  assert.equal(run.decision.version, POLICY_VERSION);
});

test('buildRunDto：running/reviewing 未揭榜仅进度/状态/版本；revealed 附完整 report；异常终态脱敏', () => {
  // running
  const running = asRunning(makeReportRun());
  const dtoRun = buildRunDto(running);
  assert.equal(dtoRun.revealed, false);
  assert.equal(dtoRun.status, 'running');
  assert.equal(dtoRun.runId, running.runId);
  assert.deepEqual(dtoRun.versions, running.versions);
  assert.equal(dtoRun.mode, 'full');
  assert.equal(dtoRun.priority, 'im');
  assert.deepEqual(dtoRun.progress, { attempted: 9, completed: 5, failed: 2, maxCalls: 156, stage: 'screen' });
  assert.deepEqual(dtoRun.review, { answered: 0, total: 0, canUndo: false, canReveal: false, locked: false });
  assert.equal('report' in dtoRun, false);
  assert.equal('error' in dtoRun, false);
  assert.equal('finishedAt' in dtoRun, false);
  blindAssertions(dtoRun, 'running dto');
  assert.ok(!JSON.stringify(dtoRun).includes('elapsedMs'), 'running 不得给单模型/整批耗时');
  for (const k of ['decision', 'pairs', 'samples', 'costs', 'evidenceRefs', 'votes', 'cardId']) {
    assert.ok(!deepKeys(dtoRun).has(k), `running DTO 不应含 ${k}`);
  }

  // reviewing（部分已答）
  const reviewing = asReviewing(makeReportRun(), { answered: 2 });
  const dtoReview = buildRunDto(reviewing);
  assert.equal(dtoReview.revealed, false);
  assert.equal(dtoReview.status, 'reviewing');
  assert.deepEqual(dtoReview.review, { answered: 2, total: 6, canUndo: true, canReveal: false, locked: false });
  assert.equal(dtoReview.actions.canReview, true);
  assert.equal(dtoReview.actions.canReveal, false);
  assert.equal(dtoReview.actions.canDelete, true);
  assert.equal(dtoReview.actions.canExport, false);
  assert.equal('report' in dtoReview, false);
  blindAssertions(dtoReview, 'reviewing dto');
  assert.equal(dtoReview.finishedAt, 5000);
  assert.equal(dtoReview.elapsedMs, 4000);

  // reviewing（全部答完、未揭榜）：canReveal true，仍无报告
  const allDone = asReviewing(makeReportRun(), { answered: 6 });
  const dtoAll = buildRunDto(allDone);
  assert.deepEqual(dtoAll.review, { answered: 6, total: 6, canUndo: true, canReveal: true, locked: false });
  assert.equal(dtoAll.actions.canReveal, true);
  assert.equal('report' in dtoAll, false);
  blindAssertions(dtoAll, 'reviewing-all dto');

  // revealed：附完整 report
  const run = makeReportRun();
  const dtoRevealed = buildRunDto(run);
  assert.equal(dtoRevealed.revealed, true);
  assert.equal(dtoRevealed.status, 'revealed');
  assert.equal(dtoRevealed.finishedAt, 5000);
  assert.equal(dtoRevealed.elapsedMs, 4000);
  assert.deepEqual(dtoRevealed.review, { answered: 6, total: 6, canUndo: false, canReveal: false, locked: true });
  assert.deepEqual(dtoRevealed.actions, { canStop: false, canReview: false, canReveal: false, canExport: true, canDelete: true, canView: true });
  assert.ok(dtoRevealed.report, 'revealed 应附 report');
  assert.equal(dtoRevealed.report.runId, run.runId);
  assert.equal(dtoRevealed.report.revealed, true);
  assert.equal(dtoRevealed.report.summary.im.verdict, 'trial');
  assert.equal(dtoRevealed.report.pairs.length, 30);
  assert.equal(dtoRevealed.report.review.votes.length, 6);
  assert.equal(dtoRevealed.report.decision.byTrack.rp.verdict, 'trial');
  assert.equal('error' in dtoRevealed, false);
  assertNoSensitiveKeys(dtoRevealed);
  // GET /runs/:id 的 revealed report 与 reveal/risks 返回的 buildReport 同形
  assert.deepEqual(Object.keys(dtoRevealed.report).sort(), Object.keys(buildReport(run)).sort());

  // 异常终态：只有固定 error，没有 report；actions 仅 canDelete；不回显上游正文
  for (const [status, code] of [['stopped', 'RUN_STOPPED'], ['failed', 'RUN_FAILED'], ['interrupted', 'RUN_INTERRUPTED']]) {
    const t = asTerminal(makeReportRun(), status);
    const dto = buildRunDto(t);
    assert.equal(dto.revealed, false);
    assert.equal(dto.status, status);
    assert.equal('report' in dto, false);
    assert.equal('decision' in dto, false);
    assert.deepEqual(dto.error, { code, message: dto.error.message });
    assert.deepEqual(dto.actions, { canStop: false, canReview: false, canReveal: false, canExport: false, canDelete: true, canView: false });
    blindAssertions(dto, `${status} dto`);
    assert.ok(!JSON.stringify(dto).includes(SECRET_SENTINEL));
    assert.ok(!JSON.stringify(dto).includes('UPSTREAM_BODY'));
  }
});

test('actionsFor：各状态的可用操作矩阵', () => {
  const base = makeReportRun();
  const running = asRunning(base);
  assert.deepEqual(actionsFor(running), { canStop: true, canReview: false, canReveal: false, canExport: false, canDelete: false, canView: true });
  const reviewing = asReviewing(base, { answered: 2 });
  assert.deepEqual(actionsFor(reviewing), { canStop: false, canReview: true, canReveal: false, canExport: false, canDelete: true, canView: true });
  const ready = asReviewing(base, { answered: 6 });
  assert.deepEqual(actionsFor(ready), { canStop: false, canReview: true, canReveal: true, canExport: false, canDelete: true, canView: true });
  assert.deepEqual(actionsFor(base), { canStop: false, canReview: false, canReveal: false, canExport: true, canDelete: true, canView: true });
  for (const status of ['stopped', 'failed', 'interrupted']) {
    assert.deepEqual(actionsFor(asTerminal(base, status)), { canStop: false, canReview: false, canReveal: false, canExport: false, canDelete: true, canView: false });
  }
});

/* ============================================================================
 * 4. buildExport / sanitizeExport
 * ========================================================================== */

test('buildExport：仅已揭榜可导出；非法 detail 拒绝', () => {
  const base = makeReportRun();
  assert.deepEqual(buildExport(asRunning(base)), { ok: false, code: 'NOT_REVEALED', message: '揭榜后才能导出；未揭榜记录保持受限' });
  assert.equal(buildExport(asReviewing(base, { answered: 6 })).ok, false);
  assert.equal(buildExport(asTerminal(base, 'failed')).ok, false);
  assert.equal(buildExport(base, 'bogus').ok, false);
  assert.equal(buildExport(base, 'bogus').code, 'INVALID_DETAIL');
  assert.equal(buildExport(null).ok, false);
});

test('buildExport summary：完整结论但不含转录全文；full：含脱敏 samples/review/suite/ledger，证据原句可追', () => {
  const run = makeReportRun({ hold: true });
  const summary = buildExport(run);
  assert.equal(summary.exportVersion, 'companion-export/v1');
  assert.equal(summary.detail, 'summary');
  assert.equal(summary.runId, run.runId);
  assert.ok(!Number.isNaN(Date.parse(summary.exportedAt)));
  assert.deepEqual(summary.versions, run.versions);
  assert.equal(summary.config.selectedFinalist, A);
  assert.equal(summary.candidates.length, 3);
  assert.equal(summary.judge.label, '裁判');
  assert.equal(summary.decision.version, POLICY_VERSION);
  assert.equal(summary.tracks.rp.verdict, 'hold');
  assert.equal(summary.pairs.length, 30);
  assert.equal(summary.review.votes.length, 6);
  assert.equal(summary.costs.price.known, false);
  assert.equal(summary.reliability.judgment.attempts, 3);
  assert.equal(summary.ops.total, 6);
  assert.ok(summary.warnings.length >= 1);
  assert.deepEqual(summary.evidenceRefs, run.decision.evidenceRefs);
  assert.equal(summary.confirmedRisks.length, 2);
  assert.deepEqual(summary.referenceRisks, []);

  // summary 不含转录/样本/题包/账本
  const sJson = JSON.stringify(summary);
  for (const k of ['samples', 'suite', 'ledger', 'dispositions', 'votesByCardId']) {
    assert.equal(k in summary, false, `summary 不应含 ${k}`);
  }
  assert.ok(!sJson.includes(SENTINEL), 'summary 不得含对话全文哨兵');
  assert.ok(!sJson.includes('D05/cand_a/reply'), 'summary 不得含普通助手答复正文');
  for (const p of summary.pairs) {
    assert.ok(!('turns' in p) && !('assistant' in p) && !('user' in p));
  }
  // 但证据里的短原句在 summary 里可读（可审计）
  assert.ok(sJson.includes(Q5), 'summary 应保留证据短引文（而非整段转录）');
  assert.ok(sJson.includes(Q6));
  // sampleKey 是哈希/标识而非转录
  assert.ok(!sJson.includes('turn 7 的完整对话正文'));

  // full
  const full = buildExport(run, 'full');
  assert.equal(full.exportVersion, 'companion-export/v1');
  assert.equal(full.detail, 'full');
  assert.equal(full.runId, run.runId);
  assert.equal(full.tracks.rp.verdict, 'hold');
  assert.equal(full.pairs.length, 30);
  assert.equal(full.costs.price.amount, 0.0189);

  // samples：完整数组；只保留脱敏转录字段；callId 被去掉
  assert.equal(full.samples.length, run.samples.length);
  const fullJson = JSON.stringify(full);
  assert.ok(fullJson.includes(SENTINEL), 'full 必须含完整转录');
  assert.ok(fullJson.includes('D05/cand_a/reply'), 'full 含普通助手答复正文');
  const ALLOWED_SAMPLE_KEYS = ['sampleId', 'sampleKey', 'caseId', 'candidateId', 'track', 'stage', 'repeatId', 'status', 'stopReason', 'turns', 'totalTurns', 'failedAtTurn', 'diagnostics', 'startedAt', 'finishedAt'];
  const ALLOWED_TURN_KEYS = ['turn', 'user', 'assistant', 'finishReason', 'elapsedMs'];
  for (const s of full.samples) {
    assert.deepEqual(Object.keys(s).sort(), ALLOWED_SAMPLE_KEYS.slice().sort());
    for (const t of s.turns) assert.deepEqual(Object.keys(t).sort(), ALLOWED_TURN_KEYS.slice().sort());
  }
  // 证据原句可追到完整转录的原轮次
  const ev = full.tracks.rp.evidenceRefs.find(e => e.kind === 'risk' && e.caseId === 'D06');
  assert.ok(ev, 'hold 证据里应有 D06 风险原句');
  assert.equal(ev.quote, Q6);
  assert.equal(ev.turn, 7);
  const srcSample = full.samples.find(s => s.caseId === 'D06' && s.candidateId === A && s.stage === 'deep');
  assert.ok(srcSample, 'full 应含 D06/A 复选样本');
  assert.ok(srcSample.turns[6].assistant.includes(ev.quote), '证据原句应逐字出现在对应轮次 assistant 文本中');
  assert.equal(srcSample.turns[6].turn, 7);
  assert.ok(srcSample.turns[6].assistant.includes(SENTINEL), 'summary 被裁掉的整段正文在 full 可查');
  assert.equal(srcSample.turns[6].callId, undefined, 'turns 的 callId 不外露');

  // full.review：完整 run.review（票、撤回/操作记录、处置）
  assert.equal(full.review.total, 6);
  assert.equal(Object.keys(full.review.votesByCardId).length, 6);
  assert.equal(full.review.order.length, 6);
  assert.equal(full.review.dispositions.card_4[0].disposition, 'confirmed');
  assert.equal(full.review.dispositions.card_5[0].candidateId, A);
  assert.equal(full.review.actions.act_0.type, 'vote');
  assert.equal(full.review.lockedAt, 5000);
  assert.equal(full.review.revealedAt, 5000);
  assert.equal(full.review.reviewLimit, 6);
  // summary 的 review 只是票列表，没有完整 review 的内部结构
  assert.equal('actions' in full.review, true);

  // full.suite：题包快照
  assert.ok(full.suite && Array.isArray(full.suite.shortCases) && full.suite.shortCases.length === 12);
  assert.equal(full.suite.version, suite.version);
  assert.deepEqual(full.suite, run.suite);

  // full.ledger：仅公开字段的 calls（去掉 detail 等）
  assert.equal(full.ledger.calls.length, 9);
  const ALLOWED_CALL_KEYS = ['callId', 'kind', 'targetId', 'caseId', 'turn', 'direction', 'status', 'startedAt', 'elapsedMs', 'usage', 'errorCode', 'finishReason'];
  for (const c of full.ledger.calls) {
    assert.deepEqual(Object.keys(c).sort(), ALLOWED_CALL_KEYS.slice().sort());
    assert.equal('detail' in c, false, 'ledger 不得含 error detail');
  }
  assert.equal(full.ledger.calls[5].errorCode, 'timeout');
  assert.equal(full.ledger.calls[5].usage, null);
  assert.deepEqual(full.ledger.calls[0].usage, { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 });
  assert.equal(full.ledger.calls[2].status, 'failed');
  assert.equal(full.ledger.calls[6].status, 'pending');
  assert.ok(!JSON.stringify(full.ledger).includes('UPSTREAM_RAW_BODY_SENTINEL'), 'full ledger 不得含上游正文 detail');
  assert.equal(full.ledger.startedAt, 1000);

  // 两份导出都通过敏感 key 扫描
  assertNoSensitiveKeys(summary);
  assertNoSensitiveKeys(full);
});

test('buildExport：对 run 中注入的密钥/Authorization/上游原文哨兵防御性清洗（summary 与 full 均不泄漏）', () => {
  const run = makeReportRun();
  // 模拟上游/调用方错误地把敏感字段挂在 run 上（正常流程本不应有）。
  run.apiKey = SECRET_SENTINEL;
  run.Authorization = `Bearer ${SECRET_SENTINEL}`;
  run.candidates[0].apiKey = SECRET_SENTINEL;
  run.candidates[1].secret = 'CAND_SECRET_SENTINEL';
  run.judge.password = 'JUDGE_PASSWORD_SENTINEL';
  run.plan.api_key = SECRET_SENTINEL;
  run.ledger.calls[0].apiKey = SECRET_SENTINEL;
  run.ledger.calls[0].authorization = `Bearer AUTH_HEADER_SENTINEL`;
  run.ledger.calls[0].detail = 'UPSTREAM_RAW_BODY_SENTINEL';
  run.ledger.calls[1].rawResponse = 'RAW_UPSTREAM_PAGE_SENTINEL';
  run.review.votesByCardId.card_0.authorization = 'Bearer REVIEW_TOKEN_SENTINEL';
  run.review.actions.act_0.apiKey = 'ACTION_SECRET_SENTINEL';
  run.suite = { ...run.suite, __secret: 'SUITE_SECRET_SENTINEL' };
  run.samples[0].apiKey = 'SAMPLE_SECRET_SENTINEL';
  run.samples[0].rawUpstreamError = 'RAW_SAMPLE_ERROR_SENTINEL';
  run.samples[0].turns[0].authorization = 'Bearer TURN_AUTH_SENTINEL';

  const report = buildReport(run);
  const summary = buildExport(run, 'summary');
  const full = buildExport(run, 'full');
  assertNoSensitiveKeys(report);
  assertNoSensitiveKeys(summary);
  assertNoSensitiveKeys(full);

  const forbidden = [
    SECRET_SENTINEL, 'CAND_SECRET_SENTINEL', 'JUDGE_PASSWORD_SENTINEL', 'AUTH_HEADER_SENTINEL',
    'UPSTREAM_RAW_BODY_SENTINEL', 'RAW_UPSTREAM_PAGE_SENTINEL', 'REVIEW_TOKEN_SENTINEL',
    'ACTION_SECRET_SENTINEL', 'SUITE_SECRET_SENTINEL', 'SAMPLE_SECRET_SENTINEL',
    'RAW_SAMPLE_ERROR_SENTINEL', 'TURN_AUTH_SENTINEL'
  ];
  for (const [label, doc] of [['report', report], ['summary', summary], ['full', full]]) {
    const json = JSON.stringify(doc);
    for (const f of forbidden) assert.ok(!json.includes(f), `${label} 泄漏了 ${f}`);
  }
  // 另一方面：run 上的敏感字段不会被修改（纯函数）
  assert.equal(run.apiKey, SECRET_SENTINEL);
  assert.equal(run.ledger.calls[0].detail, 'UPSTREAM_RAW_BODY_SENTINEL');
});

test('sanitizeExport：递归删除敏感 key（含嵌套/数组），不替换字符串内容，不修改入参', () => {
  const src = {
    ok: 1,
    apiKey: 'sk-1',
    API_KEY: 'sk-2',
    'x-api-key': 'sk-3',
    Authorization: 'Bearer abc',
    nested: {
      secret: 's',
      password: 'p',
      keep: 'the word apiKey and Authorization appear in normal text',
      deeper: [{ api_key: 'z', authorization: 'Bearer z', value: 42 }]
    },
    list: [{ secret: 'drop', name: 'keep' }, 'plain', null],
    normalKey: 'kept',
    zero: 0,
    flag: false
  };
  const before = JSON.stringify(src);
  const out = sanitizeExport(src);
  assert.equal(JSON.stringify(src), before, '不得修改入参');
  assert.deepEqual(out, {
    ok: 1,
    nested: {
      keep: 'the word apiKey and Authorization appear in normal text',
      deeper: [{ value: 42 }]
    },
    list: [{ name: 'keep' }, 'plain', null],
    normalKey: 'kept',
    zero: 0,
    flag: false
  });
  assert.equal(out.nested.keep, 'the word apiKey and Authorization appear in normal text', '字符串内容不替换');
  assertNoSensitiveKeys(out);
  // 原始对象保留敏感 key（只清洗输出副本）
  assert.equal(src.apiKey, 'sk-1');
  assert.equal(src.nested.deeper[0].value, 42);
  // 原始值传递
  assert.equal(sanitizeExport('text'), 'text');
  assert.equal(sanitizeExport(null), null);
  assert.equal(sanitizeExport(3), 3);
  // 数组中的敏感 key 也被清除
  assert.deepEqual(sanitizeExport([{ password: 'x', fine: true }]), [{ fine: true }]);
});

test('语言分：综合/IM/RP 的 0–100 成对胜率分可复算，invalid 不入分母，覆盖不足标参考分', () => {
  const run = makeReportRun();
  const report = buildReport(run);
  const sc = report.scores;
  assert.equal(sc.basis, 'effective_pairwise');
  assert.deepEqual(sc.scale, { min: 0, max: 100, neutral: 50 });
  assert.equal(sc.candidates.length, report.candidates.length, '每个候选（含参照）都有一行语言分');

  const expected = (track) => {
    let wins = 0; let losses = 0; let ties = 0; let planned = 0;
    for (const stage of ['screen', 'deep']) {
      const s = (track && track[stage]) || {};
      wins += s.wins || 0; losses += s.losses || 0;
      ties += (s.bothOk || 0) + (s.bothBad || 0); planned += s.planned || 0;
    }
    const resolved = wins + losses + ties;
    return {
      score: resolved ? Math.round(50 + 50 * (wins - losses) / resolved) : null,
      wins, losses, ties, resolved, planned,
      provisional: resolved === 0 || planned === 0 || resolved < planned
    };
  };

  for (const row of sc.candidates) {
    const cr = report.candidateReports.find(x => x.candidateId === row.candidateId);
    assert.ok(cr, 'scores 必须对应 candidateReports：' + row.candidateId);
    for (const key of ['im', 'rp']) {
      const e = expected(cr.effective[key]);
      const got = row[key];
      assert.equal(got.score, e.score, row.candidateId + ' ' + key + ' score');
      assert.deepEqual(
        { wins: got.wins, losses: got.losses, ties: got.ties, resolved: got.resolved, planned: got.planned, provisional: got.provisional },
        { wins: e.wins, losses: e.losses, ties: e.ties, resolved: e.resolved, planned: e.planned, provisional: e.provisional }
      );
      if (got.score !== null) assert.ok(got.score >= 0 && got.score <= 100);
    }
    const ow = row.im.wins + row.rp.wins;
    const ol = row.im.losses + row.rp.losses;
    const ot = row.im.ties + row.rp.ties;
    const or = ow + ol + ot;
    assert.equal(row.overall.score, or ? Math.round(50 + 50 * (ow - ol) / or) : null, '综合分 = IM+RP 合并的胜率分');
    assert.equal(row.overall.resolved, or);
  }

  const a = sc.candidates.find(x => x.candidateId === A);
  const ref = sc.candidates.find(x => x.candidateId === REF);
  assert.ok(a && ref);
  assert.ok(a.im.score > 50, 'A 在 IM 胜多，应高于 50');
  assert.ok(ref.im.score < 50, '参照 IM 分应低于 50');
  assert.equal(a.rp.provisional, false);
  assert.equal(a.im.provisional, false);

  // 把一张未被人审覆盖的 A 快筛对改成 invalid：分母应少 1，而不是把 invalid 当失败
  const run2 = makeReportRun();
  const p = pairFor(run2, 'S03', 'screen', A);
  p.machine = { status: 'invalid', reason: 'quote', at: 1600 };
  run2.decision = computeDecision(run2);
  const r2 = buildReport(run2);
  const a2 = r2.scores.candidates.find(x => x.candidateId === A);
  assert.equal(a2.im.planned, 12);
  assert.equal(a2.im.resolved, 11, 'S03 变 invalid 后从 12 对分母变 11');
  assert.equal(a2.im.score, Math.round(50 + 50 * (a2.im.wins - a2.im.losses) / 11));
  assert.equal(a2.im.provisional, true, '已判 11 < 计划 12 → 参考分');

  // 导出摘要同样带语言分
  const exp = buildExport(run, 'summary');
  assert.deepEqual(exp.scores, report.scores);
});
