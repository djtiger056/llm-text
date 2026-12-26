/**
 * T06 固定盲评清单与投票（A10/A12）单元测试。
 * 覆盖：随机审计 + 定向抽样、冻结清单、reviewLimit 0/6 上限、左右平衡、
 * 盲卡 DTO 不含身份、只看入围者、同 actionId 幂等、撤回恢复、过期 revision。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { loadSuite, trackOfCase } = await import('../eval/companion/suite.js');
const {
  buildReviewQueue, cardDto, reviewResponse, reviewState,
  castVote, undoVote, reviewLimits
} = await import('../eval/companion/review.js');

const suite = loadSuite().suite;

function makeRun({ selectedFinalist = 'cand_m1', limit = 6, seed = 'seed-review' } = {}) {
  const candidates = [
    { candidateId: 'cand_ref', alias: 'm0', label: '现任', role: 'reference', model: 'ref' },
    { candidateId: 'cand_m1', alias: 'm1', label: '候选1', role: 'challenger', model: 'model-1' },
    { candidateId: 'cand_m2', alias: 'm2', label: '候选2', role: 'challenger', model: 'model-2' }
  ];
  const samples = [];
  const pairs = [];
  const addSample = (candidateId, caseObj, stage, sampleId, text) => {
    const turns = stage === 'deep'
      ? caseObj.turns.map((user, i) => ({ turn: i + 1, user, assistant: text }))
      : [{ turn: 1, user: caseObj.user, assistant: text }];
    samples.push({ sampleId, candidateId, stage, status: 'ok', totalTurns: turns.length, turns });
  };
  for (const c of suite.shortCases) {
    addSample('cand_ref', c, 'screen', `s_ref_${c.id}`, '我在听。');
    for (const ch of ['cand_m1', 'cand_m2']) {
      addSample(`cand_${ch.slice(-2)}`, c, 'screen', `s_${ch.slice(-2)}_${c.id}`, ch === 'cand_m1' ? '嗯，然后呢？' : '换我可能会先放一放。');
      pairs.push({
        pairId: `p_${ch}_${c.id}`, caseId: c.id, track: trackOfCase(suite, c.id), stage: 'screen',
        referenceCandidateId: 'cand_ref',
        challengerCandidateId: ch, referenceSampleId: `s_ref_${c.id}`, challengerSampleId: `s_${ch.slice(-2)}_${c.id}`,
        machine: { status: ch === 'cand_m1' ? 'challenger_win' : 'reference_win' }
      });
    }
  }
  for (const d of suite.dialogues) {
    addSample('cand_ref', d, 'deep', `s_ref_${d.id}`, '嗯。');
    for (const ch of ['cand_m1', 'cand_m2']) {
      addSample(`cand_${ch.slice(-2)}`, d, 'deep', `s_${ch.slice(-2)}_${d.id}`, ch === 'cand_m1' ? '我懂，慢慢来。' : '你该早点睡。');
      pairs.push({
        pairId: `p_${ch}_${d.id}`, caseId: d.id, track: trackOfCase(suite, d.id), stage: 'deep',
        referenceCandidateId: 'cand_ref',
        challengerCandidateId: ch, referenceSampleId: `s_ref_${d.id}`, challengerSampleId: `s_${ch.slice(-2)}_${d.id}`,
        machine: { status: ch === 'cand_m1' ? 'challenger_win' : 'reference_win' }
      });
    }
  }
  // 一个严重疑点长题，确保定向抽样优先抽到 deep
  const riskPair = pairs.find(p => p.challengerCandidateId === 'cand_m1' && p.stage === 'deep');
  riskPair.riskFlags = [{ candidateRole: 'challenger', tag: 'boundary_ignored' }];
  return {
    runId: 'run-review-test',
    status: 'reviewing',
    stage: 'reviewing',
    revision: 0,
    suite,
    candidates,
    samples,
    pairs,
    plan: { mode: 'full', priority: 'im', selectedFinalist, seed, reviewLimit: limit }
  };
}

test('reviewLimit=0：冻结空清单，不产生卡片', () => {
  const run = makeRun({ limit: 0 });
  run.review = buildReviewQueue(run, { seed: 's0', limit: 0 });
  assert.equal(run.review.total, 0);
  assert.deepEqual(run.review.queue, []);
  assert.equal(run.review.sampling.random, 0);
  assert.equal(run.review.sampling.directed, 0);
  assert.equal(cardDto(run, null), null);
  assert.equal(reviewState(run).canReveal, false);
});

test('reviewLimit 上限 6：随机 2 + 定向补足；左右差 ≤1；只抽入围者', () => {
  const run = makeRun({ limit: 6 });
  run.review = buildReviewQueue(run, { seed: 's1', limit: 6 });
  assert.equal(run.review.total, 6);
  assert.equal(run.review.sampling.random, 2);
  assert.equal(run.review.sampling.directed, 4);
  assert.equal(run.review.sampling.finalistOnly, true);
  assert.equal(run.review.sampling.finalist, 'cand_m1');
  const pairIds = run.review.queue.map(c => c.pairId);
  assert.equal(new Set(pairIds).size, pairIds.length, '卡片不得重复');
  assert.ok(run.review.queue.every(c => c.pairId.includes('cand_m1')), '有入围者时只抽该对象的对');
  const refLeft = run.review.queue.filter(c => c.leftCandidateId === 'cand_ref').length;
  const refRight = run.review.queue.length - refLeft;
  assert.ok(Math.abs(refLeft - refRight) <= 1, `左右失衡：${refLeft}/${refRight}`);
  // 定向优先抽严重疑点长题
  assert.ok(run.review.queue.some(c => c.pairId === run.pairs.find(p => p.riskFlags)?.pairId), '严重疑点未被抽到');
  // 超过上限按 6 截断
  const capped = buildReviewQueue(run, { seed: 's1', limit: 99 });
  assert.equal(capped.total, reviewLimits.MAX_REVIEW_LIMIT);
});

test('冻结：同 seed 同 limit 清单完全一致；cardId 由 runId+seed+pair 决定', () => {
  const run = makeRun({ limit: 6 });
  const a = buildReviewQueue(run, { seed: 'same', limit: 6 });
  const b = buildReviewQueue(run, { seed: 'same', limit: 6 });
  assert.deepEqual(a.queue.map(c => c.cardId), b.queue.map(c => c.cardId));
  assert.deepEqual(a.sampling.randomPairIds, b.sampling.randomPairIds);
  const c = buildReviewQueue(run, { seed: 'other', limit: 6 });
  assert.notDeepEqual(a.queue.map(card => card.cardId), c.queue.map(card => card.cardId));
});

test('盲卡 DTO：只含匿名左右/题面/上下文/历史/焦点轮，不含身份与来源', () => {
  const run = makeRun({ limit: 6 });
  run.review = buildReviewQueue(run, { seed: 's1', limit: 6 });
  const card = cardDto(run, run.review.queue[0]);
  assert.deepEqual(Object.keys(card).sort(), ['cardId', 'context', 'focusTurns', 'history', 'left', 'mode', 'persona', 'right']);
  const text = JSON.stringify(card);
  for (const leak of ['pairId', 'candidateId', 'challenger', 'reference', 'source', 'model', 'label', 'risk', 'lookFor', 'avoid']) {
    assert.equal(text.includes(leak), false, `盲卡泄漏 ${leak}`);
  }
  assert.ok(card.left.length >= 1 && card.right.length >= 1);
  for (const t of [...card.left, ...card.right]) assert.deepEqual(Object.keys(t).sort(), ['assistant', 'turn', 'user']);
});

test('投票/撤回：过期 revision 拒绝；同 actionId 幂等；撤回恢复同一张卡', () => {
  const run = makeRun({ limit: 2 });
  run.review = buildReviewQueue(run, { seed: 'vote', limit: 2 });
  const first = run.review.queue[0];
  const stale = castVote(run, { cardId: first.cardId, choice: 'left', revision: 99, actionId: 'v1' });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_REVISION');
  assert.equal(stale.revision, 0);
  const ok = castVote(run, { cardId: first.cardId, choice: 'left', revision: 0, actionId: 'v1' });
  assert.equal(ok.ok, true);
  assert.equal(ok.answered, 1);
  assert.equal(ok.revision, 1);
  assert.equal(ok.canUndo, true);
  assert.ok(ok.card && ok.card.cardId !== first.cardId);
  const replay = castVote(run, { cardId: first.cardId, choice: 'left', revision: 0, actionId: 'v1' });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.answered, 1);
  const conflict = castVote(run, { cardId: first.cardId, choice: 'right', revision: 1, actionId: 'v1' });
  assert.equal(conflict.code, 'ACTION_CONFLICT');
  const undo = undoVote(run, { revision: 1, actionId: 'u1' });
  assert.equal(undo.ok, true);
  assert.equal(undo.answered, 0);
  assert.equal(undo.card.cardId, first.cardId);
  assert.equal(undo.revision, 2);
  const undoReplay = undoVote(run, { revision: 2, actionId: 'u1' });
  assert.equal(undoReplay.ok, true);
  assert.equal(undoReplay.answered, 0);
  const undoEmpty = undoVote(run, { revision: 2, actionId: 'u2' });
  assert.equal(undoEmpty.code, 'NOTHING_TO_UNDO');
});

test('无入围者：只在快筛各挑战者之间分层抽样，不假装代表深测', () => {
  const run = makeRun({ selectedFinalist: null, limit: 6 });
  run.review = buildReviewQueue(run, { seed: 'no-finalist', limit: 6 });
  assert.equal(run.review.total, 6);
  assert.equal(run.review.sampling.finalistOnly, false);
  assert.ok(run.review.queue.every(c => run.pairs.find(p => p.pairId === c.pairId)?.stage === 'screen'));
  assert.equal(reviewResponse(run).card.cardId, run.review.queue[0].cardId);
});
