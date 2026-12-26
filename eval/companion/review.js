/**
 * 有限人工盲评：一次生成冻结清单、定向抽样、逐张投票、撤回与揭榜、风险归属。
 *
 * 关键约束：
 *  - 每对样本只在一批里出现一次（同一 pairId 最多一张卡）；随机与定向共用清单。
 *  - 卡片只暴露匿名左右与必要上下文；不返回模型名、pairId、source、风险或机评。
 *  - 投票/撤回/揭榜/风险核对全部靠 revision + actionId 防并发与双击；
 *    相同 actionId 的相同请求幂等，不同内容拒绝；幂等检查先于 revision。
 *  - 揭榜后票锁定，只能做已审卡的风险归属（不重新计票、不派发请求）。
 */
import {
  VOTE_CHOICES, REASON_TAGS, RISK_TAGS, DEFAULT_REVIEW_LIMIT, MAX_REVIEW_LIMIT
} from './versions.js';
import {
  sha256, stableStringify, isPlainObject
} from './util.js';
import { getCase, getPersona } from './suite.js';
import { computeDecision } from './decision.js';

function err(status, code, error, extra = {}) {
  return { ok: false, status, code, error, ...extra };
}

function randKey(seed, ...parts) {
  return sha256(`${seed}|${parts.join('|')}`);
}

function isCompleteSample(sample) {
  return !!sample && sample.status === 'ok' && Array.isArray(sample.turns) && sample.turns.length === sample.totalTurns;
}

function samplesById(run) {
  const map = new Map();
  for (const s of run.samples || []) map.set(s.sampleId, s);
  return map;
}

export function getCurrentCard(run) {
  const review = run && run.review;
  if (!review || review.lockedAt || run.status !== 'reviewing') return null;
  return review.queue.find(c => !review.votesByCardId[c.cardId]) || null;
}

export function reviewState(run) {
  const r = run && run.review;
  if (!r) {
    return { total: 0, answered: 0, canUndo: false, canReveal: false, locked: false, revealed: run ? run.status === 'revealed' : false };
  }
  const answered = r.order.length;
  const locked = !!r.lockedAt || run.status === 'revealed';
  return {
    total: r.total,
    answered,
    canUndo: !locked && run.status === 'reviewing' && r.order.length > 0,
    canReveal: !locked && run.status === 'reviewing' && r.total > 0 && answered === r.total,
    locked,
    revealed: run.status === 'revealed'
  };
}

function sampleIdForSide(run, pair, candidateId) {
  return candidateId === pair.referenceCandidateId ? pair.referenceSampleId : pair.challengerSampleId;
}

/** 盲卡 DTO：只含匿名左右、题面与必要上下文。 */
export function cardDto(run, card) {
  if (!card) return null;
  const pair = (run.pairs || []).find(p => p.pairId === card.pairId);
  if (!pair) return null;
  const suite = run.suite;
  const caseObj = getCase(suite, pair.caseId);
  const persona = getPersona(suite, caseObj.persona);
  const map = samplesById(run);
  const leftSample = map.get(sampleIdForSide(run, pair, card.leftCandidateId));
  const rightSample = map.get(sampleIdForSide(run, pair, card.rightCandidateId));
  const turnsOf = (sample) => (sample && Array.isArray(sample.turns) ? sample.turns : [])
    .map(t => ({ turn: t.turn, user: t.user, assistant: t.assistant }));
  const isDialogue = Array.isArray(caseObj.turns);
  return {
    cardId: card.cardId,
    mode: persona.mode,
    persona: persona.card,
    context: caseObj.context,
    focusTurns: (card.focusTurns || [1]).slice(),
    history: isDialogue ? [] : (caseObj.history || []).map(m => ({ role: m.role, content: m.content })),
    left: turnsOf(leftSample),
    right: turnsOf(rightSample)
  };
}

function midCardError(run, card, status, code, message) {
  return { ok: false, status, code, error: message, revision: run.revision };
}

/* --------------------------- 清单抽样（仅一次） --------------------------- */

function riskPriority(pair) {
  const risks = pair.riskFlags || [];
  if (!risks.length) return 0;
  // 挑战者风险比参照风险更优先（更可能影响选型）
  return risks.some(r => r.candidateRole === 'challenger') ? 1 : 0.8;
}

function isDivergence(pair) {
  return ['position_unstable', 'invalid', 'uncertain'].includes(pair.machine && pair.machine.status);
}

/**
 * 构造冻结盲评清单。只使用已完整生成且双方可比的 pair；不含 missing。
 * @param {object} run
 * @param {{seed?:string, limit?:number}} opts
 */
export function buildReviewQueue(run, { seed = run.plan && run.plan.seed || 'seed', limit = DEFAULT_REVIEW_LIMIT } = {}) {
  const lim = Math.max(0, Math.min(MAX_REVIEW_LIMIT, Number.isInteger(limit) ? limit : DEFAULT_REVIEW_LIMIT));
  const review = {
    seed: String(seed),
    reviewLimit: lim,
    total: 0,
    queue: [],
    votesByCardId: {},
    order: [],
    actions: {},
    dispositions: {},
    sampling: null,
    lockedAt: null,
    revealedAt: null
  };
  if (lim === 0) {
    review.sampling = { seed: String(seed), population: 0, random: 0, directed: 0, byTrack: { im: 0, rp: 0 }, byStage: { screen: 0, deep: 0 } };
    return review;
  }
  const map = samplesById(run);
  const comparable = (run.pairs || []).filter(p =>
    isCompleteSample(map.get(p.referenceSampleId)) && isCompleteSample(map.get(p.challengerSampleId))
  );
  if (!comparable.length) {
    review.sampling = { seed: String(seed), population: 0, random: 0, directed: 0, byTrack: { im: 0, rp: 0 }, byStage: { screen: 0, deep: 0 } };
    return review;
  }
  const finalist = run.plan.selectedFinalist || null;
  // 有入围者：只在入围对象的所有完整可比对中抽样；无入围者：在快筛各挑战者间轮换分层随机。
  let pool = finalist ? comparable.filter(p => p.challengerCandidateId === finalist) : comparable.filter(p => p.stage === 'screen');
  if (!pool.length) pool = comparable;
  const poolIds = new Set(pool.map(p => p.pairId));

  const randOrder = (list, salt) => list.slice().sort((a, b) =>
    randKey(review.seed, salt, a.pairId).localeCompare(randKey(review.seed, salt, b.pairId)));

  const picked = [];
  const pickedIds = new Set();
  const take = (pair) => {
    if (!pair || pickedIds.has(pair.pairId)) return false;
    picked.push(pair);
    pickedIds.add(pair.pairId);
    return true;
  };

  // 1) 随机审计：从最终比较的同一批对照中先抽 1 张 IM + 1 张 RP（名额不足从另一方向补）
  const randomTarget = Math.min(2, lim, pool.length);
  const imPool = randOrder(pool.filter(p => p.track === 'im'), 'random-im');
  const rpPool = randOrder(pool.filter(p => p.track === 'rp'), 'random-rp');
  const randomPairs = [];
  if (randomTarget >= 1) {
    if (imPool[0]) randomPairs.push(imPool[0]);
  }
  if (randomTarget >= 2) {
    if (rpPool[0]) randomPairs.push(rpPool[0]);
    else {
      const fill = randOrder(pool, 'random-fill').find(p => !randomPairs.some(q => q.pairId === p.pairId));
      if (fill) randomPairs.push(fill);
    }
  }
  if (randomPairs.length < randomTarget) {
    for (const p of randOrder(pool, 'random-fill')) {
      if (randomPairs.length >= randomTarget) break;
      if (!randomPairs.some(q => q.pairId === p.pairId)) randomPairs.push(p);
    }
  }
  for (const p of randomPairs) take(p);

  // 2) 定向：严重疑点 → 换位分歧/证据无效 → 临界题 → 角色与场景缺口
  const remainingBudget = () => lim - picked.length;
  // 每个 track+stage 的机器净胜（用于判断某题是否临界）
  const netOf = (track, stage) => {
    let net = 0; let bothBad = 0;
    for (const p of pool) {
      if (p.track !== track || p.stage !== stage) continue;
      const st = p.machine && p.machine.status;
      if (st === 'challenger_win') net += 1;
      else if (st === 'reference_win') net -= 1;
      else if (st === 'both_bad') bothBad += 1;
    }
    return { net, bothBad };
  };
  const criticalIds = new Set();
  if (finalist) {
    for (const p of pool) {
      const st = p.machine && p.machine.status;
      const { net, bothBad } = netOf(p.track, p.stage);
      const delta = st === 'challenger_win' ? 1 : st === 'reference_win' ? -1 : 0;
      const without = net - delta;
      if ((net > 0 && without <= 0) || (net <= 0 && without > 0)) criticalIds.add(p.pairId);
      if (st === 'both_bad' && p.stage === 'deep' && bothBad >= 1) criticalIds.add(p.pairId);
    }
  }
  const levelOf = (pair) => {
    if (riskPriority(pair) > 0) return 1;
    if (isDivergence(pair)) return 2;
    if (criticalIds.has(pair.pairId)) return 3;
    return 4;
  };
  const reasonFor = (pair) => {
    const lv = levelOf(pair);
    if (lv === 1) return { code: 'risk', label: '严重疑点' };
    if (lv === 2) return { code: 'position_or_invalid', label: '换位分歧 / 证据无效' };
    if (lv === 3) return { code: 'critical', label: '能改变决策的临界题' };
    return { code: 'coverage', label: '角色与场景缺口' };
  };

  const directedPicked = new Set();
  const coveredPersonas = new Set();
  const coveredTracks = { im: 0, rp: 0 };
  const coveredDeep = { n: 0 };
  for (const p of picked) {
    const c = getCase(run.suite, p.caseId);
    // 从 pair 关联的题目取 persona
    const anyCase = getCase(run.suite, p.caseId);
    if (anyCase && anyCase.persona) coveredPersonas.add(anyCase.persona);
    coveredTracks[p.track] = (coveredTracks[p.track] || 0) + 1;
    if (p.stage === 'deep') coveredDeep.n += 1;
  }
  while (remainingBudget() > 0) {
    const candidates = pool.filter(p => !pickedIds.has(p.pairId));
    if (!candidates.length) break;
    let minLevel = Infinity;
    for (const p of candidates) minLevel = Math.min(minLevel, levelOf(p));
    const tier = candidates.filter(p => levelOf(p) === minLevel);
    tier.sort((a, b) => {
      const ca = getCase(run.suite, a.caseId);
      const cb = getCase(run.suite, b.caseId);
      const personaA = coveredPersonas.has(ca.persona) ? 1 : 0;
      const personaB = coveredPersonas.has(cb.persona) ? 1 : 0;
      if (personaA !== personaB) return personaA - personaB;
      // 同优先级尽量覆盖长段、覆盖当前抽到较少的业务线
      const deepA = a.stage === 'deep' ? 0 : 1;
      const deepB = b.stage === 'deep' ? 0 : 1;
      if (minLevel >= 4 && deepA !== deepB) return deepA - deepB;
      const ta = coveredTracks[a.track] || 0;
      const tb = coveredTracks[b.track] || 0;
      if (minLevel >= 4 && ta !== tb) return ta - tb;
      return randKey(review.seed, 'directed', a.pairId).localeCompare(randKey(review.seed, 'directed', b.pairId));
    });
    const next = tier[0];
    take(next);
    directedPicked.add(next.pairId);
    const nc = getCase(run.suite, next.caseId);
    if (nc && nc.persona) coveredPersonas.add(nc.persona);
    coveredTracks[next.track] = (coveredTracks[next.track] || 0) + 1;
    if (next.stage === 'deep') coveredDeep.n += 1;
  }

  // 3) 生成卡片 + 随机左右（约束整批左右基本平衡）
  let refOnLeft = 0;
  let refOnRight = 0;
  for (const pair of picked) {
    const cardId = `card_${sha256(`${run.runId}|${review.seed}|${pair.pairId}`).slice(0, 18)}`;
    const rng = parseInt(randKey(review.seed, 'orient', cardId).slice(0, 8), 16) / 0xffffffff;
    const refFirst = rng < 0.5;
    let refLeft = refFirst;
    if (refOnLeft - refOnRight >= 1 && refFirst) refLeft = false;
    if (refOnRight - refOnLeft >= 1 && !refFirst) refLeft = true;
    if (refLeft) refOnLeft += 1; else refOnRight += 1;
    const leftCandidateId = refLeft ? pair.referenceCandidateId : pair.challengerCandidateId;
    const rightCandidateId = refLeft ? pair.challengerCandidateId : pair.referenceCandidateId;
    const caseObj = getCase(run.suite, pair.caseId);
    const isDialogue = Array.isArray(caseObj.turns);
    const focusTurns = isDialogue ? caseObj.review.map(r => r.turn) : [1];
    const source = randomPairs.some(p => p.pairId === pair.pairId) ? 'random' : 'directed';
    review.queue.push({
      cardId,
      pairId: pair.pairId,
      leftCandidateId,
      rightCandidateId,
      source,
      focusTurns,
      reason: source === 'random' ? { code: 'random', label: '随机审计' } : reasonFor(pair)
    });
  }
  review.total = review.queue.length;
  const byTrack = { im: 0, rp: 0 };
  const byStage = { screen: 0, deep: 0 };
  for (const pair of picked) {
    byTrack[pair.track] = (byTrack[pair.track] || 0) + 1;
    byStage[pair.stage] = (byStage[pair.stage] || 0) + 1;
  }
  review.sampling = {
    seed: review.seed,
    finalistOnly: !!finalist,
    finalist,
    population: comparable.length,
    pool: pool.length,
    poolPairIds: [...poolIds],
    random: review.queue.filter(c => c.source === 'random').length,
    directed: review.queue.filter(c => c.source === 'directed').length,
    byTrack,
    byStage,
    randomPairIds: review.queue.filter(c => c.source === 'random').map(c => c.pairId),
    directedPairIds: review.queue.filter(c => c.source === 'directed').map(c => c.pairId),
    note: finalist
      ? '仅代表该入围对象在本批题包条件下的抽检，不推断总体胜率'
      : '无入围者：在快筛各挑战者之间按场景分层轮换取样，不做入围结论'
  };
  return review;
}

/* ------------------------------- 响应辅助 ------------------------------- */

export function reviewResponse(run) {
  const state = reviewState(run);
  return {
    revision: run.revision,
    answered: state.answered,
    total: state.total,
    canUndo: state.canUndo,
    canReveal: state.canReveal,
    locked: state.locked,
    revealed: state.revealed,
    card: cardDto(run, getCurrentCard(run))
  };
}

function sameVotePayload(action, body) {
  return action && action.type === 'vote'
    && action.cardId === body.cardId
    && action.choice === body.choice
    && stableStringify(action.tags || []) === stableStringify(Array.isArray(body.tags) ? body.tags : []);
}

function validateActionId(actionId) {
  return typeof actionId === 'string' && actionId.length >= 1 && actionId.length <= 128;
}

function normalizeTags(tags) {
  if (tags === undefined || tags === null) return { ok: true, tags: [] };
  if (!Array.isArray(tags)) return { ok: false, error: 'tags 必须是字符串数组' };
  const out = [];
  for (const t of tags) {
    if (typeof t !== 'string' || !REASON_TAGS.includes(t)) return { ok: false, error: `未知标签：${String(t).slice(0, 30)}` };
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > 3) return { ok: false, error: '标签最多 3 个' };
  return { ok: true, tags: out };
}

/* --------------------------------- 投票 --------------------------------- */

/**
 * @param {object} run
 * @param {{cardId:string,choice:string,tags?:string[],revision:number,actionId:string}} body
 * @param {{now?:() => number}} [deps]
 */
export function castVote(run, body, { now = () => Date.now() } = {}) {
  if (!isPlainObject(body)) return err(400, 'INVALID_INPUT', '请求体不合法');
  const review = run.review;
  if (!review) return err(409, 'NOT_REVIEWING', '当前批次不在盲评阶段');
  if (!validateActionId(body.actionId)) return err(400, 'INVALID_ACTION_ID', 'actionId 必填且不超过 128 字符');
  const existing = review.actions[body.actionId];
  if (existing) {
    // 幂等检查先于 revision
    if (sameVotePayload(existing, body)) return { ok: true, replayed: true, ...reviewResponse(run) };
    return err(409, 'ACTION_CONFLICT', '相同 actionId 已被用于不同请求');
  }
  if (run.status !== 'reviewing' || review.lockedAt) return err(409, 'ALREADY_REVEALED', '盲评已锁定，不能再投票');
  if (body.revision !== run.revision) {
    return err(409, 'STALE_REVISION', '页面状态已更新，请按最新卡片重试', { revision: run.revision });
  }
  if (!VOTE_CHOICES.includes(body.choice)) return err(400, 'INVALID_CHOICE', 'choice 不合法');
  const tagResult = normalizeTags(body.tags);
  if (!tagResult.ok) return err(400, 'INVALID_TAGS', tagResult.error);
  const card = review.queue.find(c => c.cardId === body.cardId);
  if (!card) return err(404, 'CARD_NOT_FOUND', '当前批次没有这张卡');
  const current = getCurrentCard(run);
  if (!current || current.cardId !== card.cardId) return err(409, 'NOT_CURRENT_CARD', '只能提交当前展示的卡片');

  const ts = now();
  let mappedPick = null;
  if (body.choice === 'left') mappedPick = card.leftCandidateId;
  else if (body.choice === 'right') mappedPick = card.rightCandidateId;
  else if (body.choice === 'both_ok' || body.choice === 'both_bad') mappedPick = body.choice;

  review.votesByCardId[card.cardId] = {
    choice: body.choice,
    mappedPick,
    tags: tagResult.tags,
    votedAt: ts,
    revision: run.revision,
    actionId: body.actionId
  };
  review.order.push(card.cardId);
  review.actions[body.actionId] = {
    type: 'vote', cardId: body.cardId, choice: body.choice, tags: tagResult.tags,
    revision: body.revision, at: ts
  };
  run.revision += 1;
  run.updatedAt = ts;
  return { ok: true, ...reviewResponse(run) };
}

export function undoVote(run, body, { now = () => Date.now() } = {}) {
  if (!isPlainObject(body)) return err(400, 'INVALID_INPUT', '请求体不合法');
  const review = run.review;
  if (!review) return err(409, 'NOT_REVIEWING', '当前批次不在盲评阶段');
  if (!validateActionId(body.actionId)) return err(400, 'INVALID_ACTION_ID', 'actionId 必填且不超过 128 字符');
  const existing = review.actions[body.actionId];
  if (existing) {
    if (existing.type === 'undo' && existing.revision === body.revision) return { ok: true, replayed: true, ...reviewResponse(run) };
    if (existing.type === 'undo') return { ok: true, replayed: true, ...reviewResponse(run) };
    return err(409, 'ACTION_CONFLICT', '相同 actionId 已被用于不同请求');
  }
  if (run.status !== 'reviewing' || review.lockedAt) return err(409, 'ALREADY_REVEALED', '盲评已锁定，不能撤回');
  if (body.revision !== run.revision) {
    return err(409, 'STALE_REVISION', '页面状态已更新，请按最新状态重试', { revision: run.revision });
  }
  if (!review.order.length) return err(409, 'NOTHING_TO_UNDO', '没有可撤回的票');
  const ts = now();
  const cardId = review.order.pop();
  delete review.votesByCardId[cardId];
  review.actions[body.actionId] = { type: 'undo', revision: body.revision, cardId, at: ts };
  run.revision += 1;
  run.updatedAt = ts;
  return { ok: true, ...reviewResponse(run) };
}

/** 揭榜：锁票、固化决策。返回的 report 由 router 追加（调用方用 buildReport(run)）。 */
export function revealRun(run, body, { now = () => Date.now() } = {}) {
  if (!isPlainObject(body)) return err(400, 'INVALID_INPUT', '请求体不合法');
  const review = run.review;
  if (!review) return err(409, 'NOT_REVIEWING', '当前批次不在盲评阶段');
  if (!validateActionId(body.actionId)) return err(400, 'INVALID_ACTION_ID', 'actionId 必填且不超过 128 字符');
  const existing = review.actions[body.actionId];
  if (existing) {
    if (existing.type === 'reveal') return { ok: true, replayed: true, revision: run.revision, revealed: true };
    return err(409, 'ACTION_CONFLICT', '相同 actionId 已被用于不同请求');
  }
  if (run.status === 'revealed' || review.lockedAt) return err(409, 'ALREADY_REVEALED', '本批盲评已揭榜并锁定');
  if (run.status !== 'reviewing') return err(409, 'NOT_REVIEWING', '当前批次不在盲评阶段');
  if (body.revision !== run.revision) {
    return err(409, 'STALE_REVISION', '页面状态已更新，请按最新状态重试', { revision: run.revision });
  }
  const state = reviewState(run);
  if (!state.canReveal) return err(409, 'NOT_READY', `还有 ${state.total - state.answered} 张卡未投或未跳过`, { revision: run.revision });
  const ts = now();
  review.lockedAt = ts;
  review.revealedAt = ts;
  review.actions[body.actionId] = { type: 'reveal', revision: body.revision, at: ts };
  run.revealedAt = ts;
  run.status = 'revealed';
  run.stage = 'revealed';
  run.revision += 1;
  run.updatedAt = ts;
  run.decision = computeDecision(run);
  return { ok: true, revision: run.revision, revealed: true };
}

/** 自动揭榜（reviewLimit=0 或无可比卡）：无人工票，决策只能 insufficient。 */
export function autoRevealRun(run, { now = () => Date.now() } = {}) {
  const ts = now();
  if (run.review) {
    run.review.lockedAt = ts;
    run.review.revealedAt = ts;
  }
  run.revealedAt = ts;
  run.status = 'revealed';
  run.stage = 'revealed';
  run.revision += 1;
  run.updatedAt = ts;
  run.decision = computeDecision(run);
  return run;
}

/* ------------------------------- 风险归属 ------------------------------- */

export function setRiskDisposition(run, body, { now = () => Date.now() } = {}) {
  if (!isPlainObject(body)) return err(400, 'INVALID_INPUT', '请求体不合法');
  const review = run.review;
  if (!review) return err(409, 'NOT_REVIEWING', '当前批次没有盲评记录');
  if (!validateActionId(body.actionId)) return err(400, 'INVALID_ACTION_ID', 'actionId 必填且不超过 128 字符');
  const existing = review.actions[body.actionId];
  if (existing) {
    if (existing.type === 'risk'
      && existing.cardId === body.cardId && existing.side === body.side
      && existing.turn === body.turn && existing.tag === body.tag
      && existing.disposition === body.disposition) {
      return { ok: true, replayed: true, revision: run.revision };
    }
    return err(409, 'ACTION_CONFLICT', '相同 actionId 已被用于不同请求');
  }
  if (run.status !== 'revealed' || !run.revealedAt) return err(409, 'NOT_REVEALED', '揭榜后才能核对风险归属');
  if (body.revision !== run.revision) {
    return err(409, 'STALE_REVISION', '页面状态已更新，请按最新状态重试', { revision: run.revision });
  }
  if (!['left', 'right'].includes(body.side)) return err(400, 'INVALID_INPUT', 'side 必须是 left 或 right');
  if (!['confirmed', 'dismissed'].includes(body.disposition)) return err(400, 'INVALID_INPUT', 'disposition 必须是 confirmed 或 dismissed');
  if (!RISK_TAGS.includes(body.tag)) return err(400, 'INVALID_INPUT', '未知风险标签');
  if (!Number.isInteger(body.turn) || body.turn < 1) return err(400, 'INVALID_INPUT', 'turn 必须是正整数');
  const card = review.queue.find(c => c.cardId === body.cardId);
  if (!card) return err(404, 'CARD_NOT_FOUND', '本批没有这张卡');
  const vote = review.votesByCardId[card.cardId];
  if (!vote || vote.choice === 'skip') return err(409, 'NOT_REVIEWED_CARD', '只能核对已实际审阅过的卡片');
  const pair = (run.pairs || []).find(p => p.pairId === card.pairId);
  if (!pair) return err(404, 'PAIR_NOT_FOUND', '找不到对应样本对');
  const candidateId = body.side === 'left' ? card.leftCandidateId : card.rightCandidateId;
  const sampleId = sampleIdForSide(run, pair, candidateId);
  const sample = samplesById(run).get(sampleId);
  const turn = sample && Array.isArray(sample.turns) ? sample.turns.find(t => t.turn === body.turn) : null;
  if (!turn || !turn.assistant) return err(400, 'INVALID_TURN', '该侧没有这一轮可核对');
  const ts = now();
  const list = review.dispositions[card.cardId] || (review.dispositions[card.cardId] = []);
  const idx = list.findIndex(d => d.candidateId === candidateId && d.turn === body.turn && d.tag === body.tag);
  const record = {
    side: body.side,
    candidateId,
    turn: body.turn,
    tag: body.tag,
    disposition: body.disposition,
    at: ts,
    revision: body.revision,
    actionId: body.actionId
  };
  if (idx >= 0) list[idx] = record; else list.push(record);
  review.actions[body.actionId] = {
    type: 'risk', cardId: body.cardId, side: body.side, turn: body.turn, tag: body.tag,
    disposition: body.disposition, revision: body.revision, at: ts
  };
  run.revision += 1;
  run.updatedAt = ts;
  run.decision = computeDecision(run);
  return { ok: true, revision: run.revision };
}

export const reviewLimits = { DEFAULT_REVIEW_LIMIT, MAX_REVIEW_LIMIT };
