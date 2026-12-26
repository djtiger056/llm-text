/**
 * 伴侣选型 v1：公开报告、历史摘要、运行 DTO 与导出（summary / full）。
 *
 * 安全边界：
 *  - 未揭榜（running / reviewing）只由白名单构造进度、状态、版本；绝不输出 label/model/safeHost/
 *    candidateId/胜负方向/分数/成本金额/单模型耗时。异常终态只给固定 code/message 的 diagnostic。
 *  - buildReport 只读取已揭榜 run 的公开字段；导出前仍做防御性清洗（递归删除敏感 key 名），
 *    但字符串内容不替换（正常对话可能包含这些词）。
 *  - full 导出中的 samples 只保留脱敏转录字段；ledger.calls 只保留公开字段（去掉 detail 等）。
 */
import {
  computeDecision, verdictLabel, effectiveStatusForPair, humanVoteForPair,
  getReferenceCandidateId, trackCaseIds
} from './decision.js';
import { getCase, getShortCase } from './suite.js';

export const EXPORT_VERSION = 'companion-export/v1';

const SENSITIVE_KEY_RE = /api[-_]?key|authorization|secret|password/i;
const TRACKS = Object.freeze(['im', 'rp']);
const STAGES = Object.freeze(['screen', 'deep']);
const ROLE_KINDS = Object.freeze(['generation', 'judgment', 'control']);

/* ------------------------------- 通用辅助 ------------------------------- */

function asObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function decisionOf(run) {
  return run && run.decision ? run.decision : computeDecision(run || {});
}

function labelOfCandidate(c) {
  if (!c) return '未命名';
  return String(c.label || c.model || c.alias || '未命名');
}

/**
 * displayLabel：label 唯一时就是 label；同一批里重复 label 时按出现顺序追加（1）（2）…
 * 不把 candidateId 当语义名。
 */
function buildDisplayLabels(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  const counts = new Map();
  for (const c of list) {
    const lab = labelOfCandidate(c);
    counts.set(lab, (counts.get(lab) || 0) + 1);
  }
  const seen = new Map();
  const map = new Map();
  for (const c of list) {
    const lab = labelOfCandidate(c);
    let out = lab;
    if (counts.get(lab) > 1) {
      const n = (seen.get(lab) || 0) + 1;
      seen.set(lab, n);
      out = `${lab}（${n}）`;
    }
    if (c && c.candidateId) map.set(c.candidateId, out);
  }
  return map;
}

function caseTitleOf(run, caseId) {
  const suite = run && run.suite;
  const c = suite && caseId ? getCase(suite, caseId) : null;
  return c && c.title ? c.title : caseId;
}

function elapsedOf(run) {
  if (!run) return null;
  if (typeof run.elapsedMs === 'number' && Number.isFinite(run.elapsedMs)) return run.elapsedMs;
  if (typeof run.finishedAt === 'number' && Number.isFinite(run.finishedAt)
    && typeof run.startedAt === 'number' && Number.isFinite(run.startedAt)) {
    return Math.max(0, run.finishedAt - run.startedAt);
  }
  return null;
}

/* ------------------------------- 盲化 DTO 辅助 ------------------------------- */

function callsOf(run) {
  const ledger = asObject(run && run.ledger);
  return Array.isArray(ledger.calls) ? ledger.calls.filter(c => c && typeof c === 'object') : [];
}

function maxCallsOf(run) {
  const plan = asObject(run && run.plan);
  if (Number.isFinite(plan.maxCalls)) return plan.maxCalls;
  const est = asObject(plan.estimatedCalls);
  if (Number.isFinite(est.max)) return est.max;
  if (Number.isFinite(run && run.maxCalls)) return run.maxCalls;
  return null;
}

function progressOf(run) {
  const calls = callsOf(run);
  return {
    attempted: calls.length,
    completed: calls.filter(c => c.status === 'completed').length,
    failed: calls.filter(c => c.status === 'failed').length,
    maxCalls: maxCallsOf(run),
    stage: run && run.stage != null ? run.stage : null
  };
}

function reviewCounts(run) {
  const r = run && run.review;
  const queue = Array.isArray(r && r.queue) ? r.queue : [];
  const total = r && Number.isInteger(r.total) ? r.total : queue.length;
  let answered = 0;
  if (r) {
    if (Array.isArray(r.order)) answered = r.order.length;
    else if (r.votesByCardId && typeof r.votesByCardId === 'object') {
      answered = Object.keys(r.votesByCardId).filter(id => r.votesByCardId[id]).length;
    }
  }
  const plan = asObject(run && run.plan);
  const limit = r && Number.isInteger(r.reviewLimit) ? r.reviewLimit
    : (Number.isInteger(plan.reviewLimit) ? plan.reviewLimit : 0);
  return { answered, total, limit };
}

function reviewIsLocked(run) {
  const r = run && run.review;
  return !!(run && run.status === 'revealed') || !!(r && (r.lockedAt || r.revealedAt));
}

const DIAGNOSTICS = Object.freeze({
  stopped: Object.freeze({ code: 'RUN_STOPPED', message: '运行已被停止，未完成全部评测；不构成完整选型结论。' }),
  failed: Object.freeze({ code: 'RUN_FAILED', message: '运行失败，未完成全部评测；不构成完整选型结论。' }),
  interrupted: Object.freeze({ code: 'RUN_INTERRUPTED', message: '服务中断，未完成全部评测；不构成完整选型结论。' })
});

/**
 * 异常终态的安全诊断（固定 code/message，绝不回显 run.error 的上游正文）。
 * running / reviewing / revealed 返回 null。
 */
export function safeDiagnostic(run) {
  const status = run && run.status;
  if (DIAGNOSTICS[status]) return { ...DIAGNOSTICS[status] };
  if (status && status !== 'running' && status !== 'reviewing' && status !== 'revealed') {
    return { code: 'RUN_INCOMPLETE', message: '运行未正常完成；不构成完整选型结论。' };
  }
  return null;
}

/**
 * 可用操作（历史列表与 GET /runs/:id 共用）。
 *  - running：可停止、可查看进度；
 *  - reviewing：可继续盲评、可查看、可删除；全部卡已答完时 canReveal；
 *  - revealed：可查看、可导出、可删除；
 *  - stopped / failed / interrupted：仅 canDelete（历史可读，但不冒充完成）。
 */
export function actionsFor(run) {
  const status = run && run.status;
  const locked = reviewIsLocked(run);
  const q = reviewCounts(run);
  if (status === 'running') {
    return { canStop: true, canReview: false, canReveal: false, canExport: false, canDelete: false, canView: true };
  }
  if (status === 'reviewing') {
    const canReview = !locked;
    return {
      canStop: false,
      canReview,
      canReveal: canReview && q.total > 0 && q.answered === q.total,
      canExport: false,
      canDelete: true,
      canView: true
    };
  }
  if (status === 'revealed') {
    return { canStop: false, canReview: false, canReveal: false, canExport: true, canDelete: true, canView: true };
  }
  if (status === 'stopped' || status === 'failed' || status === 'interrupted') {
    return { canStop: false, canReview: false, canReveal: false, canExport: false, canDelete: true, canView: false };
  }
  // 未知状态：保守处理，仅允许删除（非运行中）。
  return { canStop: false, canReview: false, canReveal: false, canExport: false, canDelete: !!status, canView: false };
}

/* ------------------------------- 成本 / 可靠性 ------------------------------- */

function emptyRoleStats() {
  return {
    attempts: 0,
    completed: 0,
    failed: 0,
    aborted: 0,
    unknownUsage: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0
  };
}

function normalizeUsage(usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return null;
  const prompt = num(usage.prompt_tokens) ?? 0;
  const completion = num(usage.completion_tokens) ?? 0;
  const total = num(usage.total_tokens) ?? (prompt + completion);
  return { prompt, completion, total };
}

function addToStats(stats, call) {
  stats.attempts += 1;
  // pending 按 failed/unknown 计（未落定结果不能当作成功）。
  if (call.status === 'completed') stats.completed += 1;
  else if (call.status === 'aborted') stats.aborted += 1;
  else stats.failed += 1;
  const usage = normalizeUsage(call.usage);
  if (usage === null) {
    stats.unknownUsage += 1;
  } else {
    stats.promptTokens += usage.prompt;
    stats.completionTokens += usage.completion;
    stats.totalTokens += usage.total;
  }
}

function finalizeRoleStats(stats) {
  return {
    ...stats,
    failureRate: stats.attempts > 0 ? stats.failed / stats.attempts : null
  };
}

function normalizePrice(price) {
  if (!price || typeof price !== 'object') return null;
  const input = num(price.input);
  const output = num(price.output);
  if (input === null || output === null) return null;
  return {
    input,
    output,
    currency: String(price.currency || '').trim().toUpperCase() || 'UNKNOWN'
  };
}

function roundMoney(amount) {
  return Math.round((amount + Number.EPSILON) * 1e6) / 1e6;
}

function formatMoney(amount, currency) {
  const n = Number(amount);
  const s = Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : '?';
  return `${currency ? `${currency} ` : ''}${s}`;
}

/** 把 costs.price 转成一句给人看的说明（已知总额 / 已知部分 / 未知原因）。 */
export function formatPriceNote(price) {
  if (!price || typeof price !== 'object') return '金额未知（无价格信息）';
  if (typeof price.note === 'string' && price.note) return price.note;
  if (price.known && price.amount != null) return `已知费用 ${formatMoney(price.amount, price.currency)}`;
  if (price.amount != null) return `已知部分成本 ${formatMoney(price.amount, price.currency)}（不是总额）`;
  return '金额未知（不能按 0 计）';
}

/**
 * 从 run.ledger.calls 计算成本与可靠性。
 *  - attempts = 全部调用（含 pending，pending 在 failed 里计）；
 *  - unknownUsage = usage == null 的调用数（绝不当 0 参与金额）；
 *  - tokens 只累加非空 usage；
 *  - price 按候选 / 裁判的单价（每百万 token）与已知 usage 求和；
 *    缺价、币种混合、usage 未知分别标注，amount 为 null 表示不能给金额。
 */
function computeCosts(run, displayLabels) {
  const calls = callsOf(run);
  const totals = emptyRoleStats();
  const byRole = {
    generation: emptyRoleStats(),
    judgment: emptyRoleStats(),
    control: emptyRoleStats()
  };
  const targets = new Map();
  for (const c of (Array.isArray(run.candidates) ? run.candidates : [])) {
    if (!c || !c.candidateId) continue;
    targets.set(c.candidateId, {
      label: displayLabels.get(c.candidateId) || labelOfCandidate(c),
      price: normalizePrice(c.price)
    });
  }
  if (run.judge && run.judge.judgeId) {
    targets.set(run.judge.judgeId, {
      label: run.judge.label || run.judge.model || '裁判',
      price: normalizePrice(run.judge.price)
    });
  }

  // 币种 / 缺价 / 已知用量成本
  const currencies = new Set();
  const missingLabels = [];
  let pricedCalls = 0;
  let amount = 0;
  for (const call of calls) {
    addToStats(totals, call);
    if (ROLE_KINDS.includes(call.kind)) addToStats(byRole[call.kind], call);
    const target = targets.get(call.targetId) || null;
    const usage = normalizeUsage(call.usage);
    if (target && target.price) {
      currencies.add(target.price.currency);
      if (usage !== null) {
        amount += (usage.prompt / 1e6) * target.price.input + (usage.completion / 1e6) * target.price.output;
        pricedCalls += 1;
      }
    } else {
      const label = target ? target.label : `未知目标(${call.targetId == null ? '?' : String(call.targetId)})`;
      if (!missingLabels.includes(label)) missingLabels.push(label);
    }
  }

  const totalCalls = calls.length;
  const mixed = currencies.size > 1;
  const currencyList = [...currencies];
  const price = {
    known: false,
    currency: currencies.size === 1 ? currencyList[0] : null,
    amount: null,
    reason: null,
    usageUnknownCalls: totals.unknownUsage,
    knownUsageCalls: totalCalls - totals.unknownUsage,
    calls: totalCalls
  };
  if (mixed) price.currencies = currencyList;
  if (missingLabels.length) price.missing = missingLabels;
  const amt = pricedCalls > 0 ? roundMoney(amount) : null;

  if (totalCalls === 0) {
    price.reason = 'no_usage';
    price.note = '暂无调用记录，金额未知（不能按 0 计）。';
  } else if (mixed) {
    price.reason = 'mixed_currency';
    price.note = `币种混合（${currencyList.join('、')}），无法合并为单一金额，amount 为 null。`;
    if (missingLabels.length) price.note += `另有缺少单价的目标未计入（${missingLabels.join('、')}）。`;
    if (totals.unknownUsage > 0) price.note += `另有 ${totals.unknownUsage} 次调用 usage 未知。`;
  } else if (missingLabels.length > 0) {
    price.reason = 'missing_price';
    price.amount = amt;
    if (amt === null) {
      price.note = `缺少单价（${missingLabels.join('、')}），金额未知（不能按 0 计）。`;
    } else {
      price.note = `仅统计已定价目标的已知用量成本（${formatMoney(amt, price.currency)}）；缺少单价的目标（${missingLabels.join('、')}）未计入，不能视为总额。`;
    }
    if (totals.unknownUsage > 0) price.note += `另有 ${totals.unknownUsage} 次调用 usage 未知、未计入。`;
  } else if (totals.unknownUsage > 0) {
    price.reason = 'usage_unknown';
    price.amount = amt;
    if (amt === null) {
      price.note = `全部调用的 usage 未知（${totals.unknownUsage} 次），金额未知（不能按 0 计）。`;
    } else {
      price.note = `仅统计已知 usage 的部分成本（${formatMoney(amt, price.currency)}）；另有 ${totals.unknownUsage} 次调用 usage 未知、未计入，不能视为总额。`;
    }
  } else {
    price.known = true;
    price.reason = null;
    price.amount = roundMoney(amount);
    price.note = `按已记录用量与配置单价计算：${formatMoney(price.amount, price.currency)}（不是账单，未含缓存折扣或平台差异）。`;
  }
  return {
    totals: finalizeRoleStats(totals),
    byRole: {
      generation: finalizeRoleStats(byRole.generation),
      judgment: finalizeRoleStats(byRole.judgment),
      control: finalizeRoleStats(byRole.control)
    },
    elapsedMs: elapsedOf(run),
    price
  };
}

function reliabilityFromCosts(costs) {
  const pick = (s) => ({
    attempts: s.attempts,
    completed: s.completed,
    failed: s.failed,
    aborted: s.aborted,
    unknownUsage: s.unknownUsage,
    failureRate: s.failureRate
  });
  return {
    generation: pick(costs.byRole.generation),
    judgment: pick(costs.byRole.judgment),
    control: pick(costs.byRole.control)
  };
}

/* ------------------------------- 报告 ------------------------------- */

function emptySummary() {
  return {
    tested: false, planned: 0, generatedPairs: 0, judgedPairs: 0, resolved: 0,
    wins: 0, losses: 0, bothOk: 0, bothBad: 0, missing: 0, invalid: 0,
    uncertain: 0, positionUnstable: 0, unjudged: 0, humanOverrides: 0,
    net: 0, coverageRate: null
  };
}

function zeroTracks() {
  return {
    im: { screen: emptySummary(), deep: emptySummary() },
    rp: { screen: emptySummary(), deep: emptySummary() }
  };
}

/** 参照视角（镜像）汇总：把全部挑战者的 totals 中 wins/losses 对调。 */
function mirrorTotals(totals) {
  const out = {};
  for (const track of TRACKS) {
    out[track] = {};
    for (const stage of STAGES) {
      const s = (totals && totals[track] && totals[track][stage]) || emptySummary();
      const wins = s.losses || 0;
      const losses = s.wins || 0;
      out[track][stage] = {
        ...s,
        wins,
        losses,
        net: wins - losses
      };
    }
  }
  return out;
}

function mappedPickOf(card, vote) {
  if (!vote || !card) return null;
  if (vote.mappedPick !== undefined && vote.mappedPick !== null) return vote.mappedPick;
  if (vote.choice === 'left') return card.leftCandidateId || null;
  if (vote.choice === 'right') return card.rightCandidateId || null;
  if (vote.choice === 'both_ok' || vote.choice === 'both_bad') return vote.choice;
  return null;
}

function humanVoteApplied(card, vote, pair) {
  if (!vote || vote.choice === 'skip') return null;
  const mapped = mappedPickOf(card, vote);
  if (mapped === pair.challengerCandidateId) return mapped;
  if (mapped === pair.referenceCandidateId) return mapped;
  if (mapped === 'both_ok' || mapped === 'both_bad') return mapped;
  return null;
}

function sortedPairs(run) {
  const trackRank = { im: 0, rp: 1 };
  const stageRank = { screen: 0, deep: 1 };
  const caseOrder = new Map([...trackCaseIds(run, 'im'), ...trackCaseIds(run, 'rp')].map((id, i) => [id, i]));
  const chOrder = new Map((Array.isArray(run.candidates) ? run.candidates : []).map((c, i) => [c && c.candidateId, i]));
  return (Array.isArray(run.pairs) ? run.pairs : []).filter(p => p && p.pairId).slice().sort((a, b) => {
    const ta = trackRank[a.track] ?? 9;
    const tb = trackRank[b.track] ?? 9;
    if (ta !== tb) return ta - tb;
    const sa = stageRank[a.stage] ?? 9;
    const sb = stageRank[b.stage] ?? 9;
    if (sa !== sb) return sa - sb;
    const ca = caseOrder.has(a.caseId) ? caseOrder.get(a.caseId) : 999;
    const cb = caseOrder.has(b.caseId) ? caseOrder.get(b.caseId) : 999;
    if (ca !== cb) return ca - cb;
    const ha = chOrder.get(a.challengerCandidateId);
    const hb = chOrder.get(b.challengerCandidateId);
    return (ha === undefined ? 999 : ha) - (hb === undefined ? 999 : hb);
  });
}

function buildPairsReport(run, refId) {
  const review = run.review || null;
  const queue = Array.isArray(review && review.queue) ? review.queue : [];
  const cardByPair = new Map();
  for (const card of queue) if (card && card.pairId && !cardByPair.has(card.pairId)) cardByPair.set(card.pairId, card);
  const suite = run.suite;

  return sortedPairs(run).map(p => {
    const track = p.track === 'rp' ? 'rp' : 'im';
    const stage = p.stage === 'deep' ? 'deep' : 'screen';
    const card = cardByPair.get(p.pairId) || null;
    const hit = humanVoteForPair(run, p);
    const vote = hit && hit.vote ? hit.vote : null;
    const applied = vote ? humanVoteApplied(hit.card, vote, p) : null;
    const mapped = vote ? mappedPickOf(hit.card, vote) : null;
    const effectiveStatus = effectiveStatusForPair(run, p);
    const machineStatus = (p.machine && typeof p.machine.status === 'string') ? p.machine.status : 'pending';
    const showCard = hit ? hit.card : card;
    const shortCase = suite ? getShortCase(suite, p.caseId) : null;
    const item = {
      pairId: p.pairId,
      sampleKey: p.sampleKey ?? null,
      caseId: p.caseId,
      caseTitle: caseTitleOf(run, p.caseId),
      track,
      stage,
      referenceCandidateId: p.referenceCandidateId || refId,
      challengerCandidateId: p.challengerCandidateId,
      machine: { status: machineStatus, reason: (p.machine && p.machine.reason) ?? null },
      effective: { status: effectiveStatus, source: applied ? 'human' : 'machine' },
      human: vote && showCard ? {
        cardId: showCard.cardId,
        choice: vote.choice,
        mappedPick: mapped,
        tags: Array.isArray(vote.tags) ? vote.tags.slice() : []
      } : null,
      verdicts: Array.isArray(p.verdicts) ? p.verdicts : [],
      riskFlags: Array.isArray(p.riskFlags) ? p.riskFlags : []
    };
    if (shortCase && shortCase.group) item.group = shortCase.group;
    return item;
  });
}

function buildReviewReport(run) {
  const review = run.review || null;
  const queue = Array.isArray(review && review.queue) ? review.queue : [];
  const votesBy = asObject(review && review.votesByCardId);
  const pairsById = new Map((Array.isArray(run.pairs) ? run.pairs : []).filter(Boolean).map(p => [p.pairId, p]));
  const votes = [];
  let skipped = 0;
  for (const card of queue) {
    if (!card) continue;
    const vote = votesBy[card.cardId];
    if (!vote) continue;
    if (vote.choice === 'skip') skipped += 1;
    const pair = pairsById.get(card.pairId) || null;
    const mapped = mappedPickOf(card, vote);
    votes.push({
      cardId: card.cardId,
      pairId: card.pairId,
      choice: vote.choice,
      mappedPick: mapped,
      tags: Array.isArray(vote.tags) ? vote.tags.slice() : [],
      source: card.source === 'directed' ? 'directed' : 'random',
      leftCandidateId: card.leftCandidateId || null,
      rightCandidateId: card.rightCandidateId || null,
      ...(pair ? {} : {})
    });
  }
  const total = review && Number.isInteger(review.total) ? review.total : queue.length;
  const answered = review && Array.isArray(review.order)
    ? review.order.length
    : Object.keys(votesBy).filter(id => votesBy[id]).length;
  return {
    total,
    answered,
    skipped,
    random: queue.filter(c => c && c.source === 'random').length,
    directed: queue.filter(c => c && c.source === 'directed').length,
    votes
  };
}

const WARNING_TEXT = Object.freeze({
  CONTROL_CACHE_WRITE_FAILED: '裁判自检缓存写入失败（不影响本批结论）'
});

function mergeWarnings(run, decision) {
  const out = [];
  const seen = new Set();
  const add = (w) => {
    if (!w) return;
    let code = '';
    let message = '';
    if (typeof w === 'string') {
      code = w;
      message = WARNING_TEXT[w] || w;
    } else if (typeof w === 'object') {
      code = w.code ? String(w.code) : '';
      message = w.message ? String(w.message) : (WARNING_TEXT[code] || code);
    }
    if (!code && !message) return;
    const key = code || message;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ code, message });
  };
  const plan = asObject(run && run.plan);
  for (const w of (Array.isArray(plan.warnings) ? plan.warnings : [])) add(w);
  for (const w of (Array.isArray(run && run.warnings) ? run.warnings : [])) add(w);
  for (const w of (decision && Array.isArray(decision.warnings) ? decision.warnings : [])) add(w);
  return out;
}

/**
 * 已揭榜公开报告（供 router 直接 res.json，或作为 POST reveal / risks 的 `report` 字段）。
 * 不修改 run；不读取任何运行期凭据；pairs 只含汇总与判词/风险证据，不含转录。
 */
const SCORE_STAGES = ['screen', 'deep'];

function scoreStats(effectiveTrack) {
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let planned = 0;
  for (const stage of SCORE_STAGES) {
    const s = (effectiveTrack && effectiveTrack[stage]) || {};
    wins += Number(s.wins) || 0;
    losses += Number(s.losses) || 0;
    ties += (Number(s.bothOk) || 0) + (Number(s.bothBad) || 0);
    planned += Number(s.planned) || 0;
  }
  const resolved = wins + losses + ties;
  return {
    score: resolved > 0 ? Math.round(50 + (50 * (wins - losses)) / resolved) : null,
    wins,
    losses,
    ties,
    resolved,
    planned,
    coverageRate: planned > 0 ? Math.round((resolved / planned) * 1000) / 1000 : null,
    provisional: resolved === 0 || planned === 0 || resolved < planned
  };
}

/**
 * 语言分（0–100，50 = 与参照持平）：对已生效的成对结果（机器判定 + 人工改判）
 * 按「胜 + 0.5×平 / 已判对数」折算；invalid / uncertain / position_unstable / 未判不入分母。
 * 这是本批固定题包上的相对偏好分，不是绝对拟人度；覆盖不全时标 provisional。
 */
function buildLanguageScores(candidateReports) {
  const list = Array.isArray(candidateReports) ? candidateReports : [];
  const rows = list.map(cr => {
    const eff = cr && cr.effective ? cr.effective : {};
    const im = scoreStats(eff.im);
    const rp = scoreStats(eff.rp);
    const total = { wins: im.wins + rp.wins, losses: im.losses + rp.losses, ties: im.ties + rp.ties, resolved: im.resolved + rp.resolved, planned: im.planned + rp.planned };
    const overall = {
      ...scoreStats({ screen: { wins: total.wins, losses: total.losses, bothOk: total.ties, bothBad: 0, planned: total.planned } }),
    };
    return { candidateId: cr.candidateId, role: cr.role, im, rp, overall };
  });
  return {
    basis: 'effective_pairwise',
    scale: { min: 0, max: 100, neutral: 50 },
    formula: 'round((wins + 0.5 * ties) / resolved * 100)',
    note: '相对参照的成对胜率分；只统计已生效且可判的配对，人工改判计入，风险与结论以报告为准。',
    candidates: rows
  };
}

export function buildReport(run) {
  const r = run || {};
  const decision = decisionOf(r);
  const plan = asObject(r.plan);
  const candidatesRaw = Array.isArray(r.candidates) ? r.candidates : [];
  const judge = r.judge || null;
  const refId = getReferenceCandidateId(r);
  const display = buildDisplayLabels(candidatesRaw);
  const revealedAt = r.revealedAt ?? null;
  const generatedAt = new Date().toISOString();
  const versions = r.versions || plan.versions || {};

  const summary = {};
  const tracks = {};
  for (const track of TRACKS) {
    const bt = (decision.byTrack && decision.byTrack[track]) || null;
    const verdict = bt ? bt.verdict : 'insufficient';
    const label = bt ? bt.label : verdictLabel(verdict);
    const headline = `${track.toUpperCase()}：${label}`;
    const reasons = bt && Array.isArray(bt.reasons) ? bt.reasons : [];
    const gaps = bt && Array.isArray(bt.gaps) ? bt.gaps : [];
    summary[track] = { verdict, label, headline, reasons, gaps };
    tracks[track] = {
      verdict,
      label,
      headline,
      reasons,
      gaps,
      coverage: bt ? bt.coverage : null,
      humanVotes: bt ? bt.humanVotes : null,
      machineNet: bt ? bt.machineNet : 0,
      effectiveNet: bt ? bt.effectiveNet : 0,
      evidenceRefs: bt && Array.isArray(bt.evidenceRefs) ? bt.evidenceRefs : [],
      pendingRisks: bt && Array.isArray(bt.pendingRisks) ? bt.pendingRisks : [],
      confirmedRisks: bt && Array.isArray(bt.confirmedRisks) ? bt.confirmedRisks : [],
      referenceRisks: bt && Array.isArray(bt.referenceRisks) ? bt.referenceRisks : [],
      machine: bt ? bt.machine : null,
      effective: bt ? bt.effective : null,
      machineScope: bt ? bt.machineScope : 'all_challengers'
    };
  }

  const candidates = candidatesRaw.map(c => ({
    candidateId: c.candidateId,
    label: c.label,
    model: c.model,
    role: c.role,
    safeHost: c.safeHost,
    thinking: c.thinking || null,
    displayLabel: display.get(c.candidateId) || labelOfCandidate(c)
  }));

  const candidateReports = candidatesRaw.map(c => {
    const cid = c.candidateId;
    const isRef = c.role === 'reference';
    let mTracks;
    let eTracks;
    if (isRef) {
      // 参照视角：全部挑战者对的镜像（参照的 win = 挑战者的 loss）。
      mTracks = mirrorTotals(decision.machine && decision.machine.totals);
      eTracks = mirrorTotals(decision.effective && decision.effective.totals);
    } else {
      mTracks = (decision.machine && decision.machine.candidates && decision.machine.candidates[cid]) || zeroTracks();
      eTracks = (decision.effective && decision.effective.candidates && decision.effective.candidates[cid]) || zeroTracks();
    }
    return {
      candidateId: cid,
      label: c.label,
      displayLabel: display.get(cid) || labelOfCandidate(c),
      role: c.role,
      tracks: mTracks,
      machine: mTracks,
      effective: eTracks
    };
  });

  const scores = buildLanguageScores(candidateReports);
  const costs = computeCosts(r, display);
  const reliability = reliabilityFromCosts(costs);
  const pairs = buildPairsReport(r, refId);
  const review = buildReviewReport(r);
  const warnings = mergeWarnings(r, decision);

  return {
    revealed: r.status === 'revealed' || !!r.revealedAt,
    runId: r.runId ?? null,
    revealedAt,
    generatedAt,
    versions,
    config: {
      mode: plan.mode ?? null,
      priority: plan.priority ?? null,
      reviewLimit: Number.isInteger(plan.reviewLimit) ? plan.reviewLimit
        : (r.review && Number.isInteger(r.review.reviewLimit) ? r.review.reviewLimit : null),
      settings: plan.settings || null,
      judgeConfigured: !!judge,
      referenceCandidateId: refId,
      selectedFinalist: decision.selectedFinalist ?? plan.selectedFinalist ?? null,
      requestedFinalist: plan.requestedFinalist ?? 'auto'
    },
    candidates,
    judge: judge ? { label: judge.label, model: judge.model, safeHost: judge.safeHost, thinking: judge.thinking || null } : null,
    summary,
    scores,
    decision,
    tracks,
    candidateReports,
    pairs,
    evidenceRefs: Array.isArray(decision.evidenceRefs) ? decision.evidenceRefs : [],
    pendingRisks: Array.isArray(decision.pendingRisks) ? decision.pendingRisks : [],
    confirmedRisks: Array.isArray(decision.confirmedRisks) ? decision.confirmedRisks : [],
    referenceRisks: Array.isArray(decision.referenceRisks) ? decision.referenceRisks : [],
    review,
    costs,
    reliability,
    ops: decision.ops || { reviewed: 0, skipped: 0, humanOverrides: 0, allSkipped: false, total: 0 },
    warnings
  };
}

/* ------------------------------- 历史摘要与运行 DTO ------------------------------- */

/**
 * 历史列表项（盲化）。
 * 未揭榜：只含 runId/status/stage/时间/模式/进度/盲评计数/可用操作（异常终态附安全 diagnostic）。
 * 已揭榜：附 verdict 摘要与 displayLabel 列表；不返回整份报告。
 */
export function buildRunSummary(run) {
  const r = run || {};
  const status = r.status || 'unknown';
  const plan = asObject(r.plan);
  const q = reviewCounts(r);
  const actions = actionsFor(r);
  const base = {
    runId: r.runId ?? null,
    status,
    stage: r.stage ?? null,
    startedAt: r.startedAt ?? null,
    updatedAt: r.updatedAt ?? null,
    revealed: status === 'revealed',
    mode: plan.mode ?? null,
    priority: plan.priority ?? null,
    progress: progressOf(r),
    review: { answered: q.answered, total: q.total, limit: q.limit },
    actions
  };

  if (status === 'revealed') {
    const decision = decisionOf(r);
    const cands = Array.isArray(r.candidates) ? r.candidates : [];
    const display = buildDisplayLabels(cands);
    return {
      ...base,
      revealedAt: r.revealedAt ?? null,
      verdicts: {
        im: decision.byTrack && decision.byTrack.im ? decision.byTrack.im.verdict : 'insufficient',
        rp: decision.byTrack && decision.byTrack.rp ? decision.byTrack.rp.verdict : 'insufficient'
      },
      verdictLabels: {
        im: verdictLabel(decision.byTrack && decision.byTrack.im ? decision.byTrack.im.verdict : 'insufficient'),
        rp: verdictLabel(decision.byTrack && decision.byTrack.rp ? decision.byTrack.rp.verdict : 'insufficient')
      },
      labels: cands.map(c => display.get(c.candidateId) || labelOfCandidate(c))
    };
  }

  const diagnostic = safeDiagnostic(r);
  if (diagnostic) base.diagnostic = diagnostic;
  return base;
}

/**
 * GET /runs/:id 的公开对象。
 *  - running / reviewing（未揭榜）：仅进度、状态、版本、盲评计数与 actions；
 *  - revealed：附完整 report；
 *  - 异常终态：只给脱敏 error（固定 code/message），不给 report、不冒充完成。
 */
export function buildRunDto(run) {
  const r = run || {};
  const status = r.status || 'unknown';
  const plan = asObject(r.plan);
  const q = reviewCounts(r);
  const locked = reviewIsLocked(r);
  const actions = actionsFor(r);
  const dto = {
    runId: r.runId ?? null,
    status,
    stage: r.stage ?? null,
    startedAt: r.startedAt ?? null,
    updatedAt: r.updatedAt ?? null,
    versions: r.versions || plan.versions || null,
    mode: plan.mode ?? null,
    priority: plan.priority ?? null,
    revealed: status === 'revealed',
    progress: progressOf(r),
    review: {
      answered: q.answered,
      total: q.total,
      canUndo: status === 'reviewing' && !locked && q.answered > 0,
      canReveal: status === 'reviewing' && !locked && q.total > 0 && q.answered === q.total,
      locked
    },
    actions
  };
  if (typeof r.finishedAt === 'number' && Number.isFinite(r.finishedAt)) dto.finishedAt = r.finishedAt;
  const elapsed = elapsedOf(r);
  if (elapsed != null) dto.elapsedMs = elapsed;

  if (status === 'revealed') {
    dto.report = buildReport(r);
    return dto;
  }
  const diagnostic = safeDiagnostic(r);
  if (diagnostic) dto.error = diagnostic;
  return dto;
}

/* ------------------------------- 导出与防御性清洗 ------------------------------- */

/**
 * 递归删除 key 名匹配 /api[-_]?key|authorization|secret|password/i 的字段；数组逐项处理。
 * 字符串内容不替换（正常对话/文本可能含这些词）；不修改入参，返回新对象。
 */
export function sanitizeExport(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (const item of value) arr.push(sanitizeExport(item, seen));
    return arr;
  }
  const out = {};
  seen.set(value, out);
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    if (val === undefined) continue;
    if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint') continue;
    out[key] = sanitizeExport(val, seen);
  }
  return out;
}

function sanitizeSamples(samples) {
  return (Array.isArray(samples) ? samples : []).filter(s => s && typeof s === 'object').map(s => {
    const diag = asObject(s.diagnostics);
    const diagnostics = {};
    if (diag.errorCode !== undefined && diag.errorCode !== null) diagnostics.errorCode = diag.errorCode;
    if (diag.failedTurn !== undefined && diag.failedTurn !== null) diagnostics.failedTurn = diag.failedTurn;
    if (diag.attempts !== undefined && diag.attempts !== null) diagnostics.attempts = diag.attempts;
    return {
      sampleId: s.sampleId ?? null,
      sampleKey: s.sampleKey ?? null,
      caseId: s.caseId ?? null,
      candidateId: s.candidateId ?? null,
      track: s.track ?? null,
      stage: s.stage ?? null,
      repeatId: s.repeatId ?? 0,
      status: s.status ?? null,
      stopReason: s.stopReason ?? null,
      turns: (Array.isArray(s.turns) ? s.turns : []).map(t => ({
        turn: t && t.turn !== undefined ? t.turn : null,
        user: t && typeof t.user === 'string' ? t.user : '',
        assistant: t && typeof t.assistant === 'string' ? t.assistant : '',
        finishReason: t && t.finishReason !== undefined ? t.finishReason : null,
        elapsedMs: t && typeof t.elapsedMs === 'number' && Number.isFinite(t.elapsedMs) ? t.elapsedMs : null
      })),
      totalTurns: s.totalTurns ?? null,
      failedAtTurn: s.failedAtTurn ?? null,
      diagnostics,
      startedAt: s.startedAt ?? null,
      finishedAt: s.finishedAt ?? null
    };
  });
}

function sanitizeLedgerCalls(run) {
  const ledger = asObject(run && run.ledger);
  const calls = (Array.isArray(ledger.calls) ? ledger.calls : []).filter(c => c && typeof c === 'object').map(c => {
    let usage = null;
    if (c.usage !== null && c.usage !== undefined && typeof c.usage === 'object') {
      usage = {
        prompt_tokens: c.usage.prompt_tokens ?? null,
        completion_tokens: c.usage.completion_tokens ?? null,
        total_tokens: c.usage.total_tokens ?? null
      };
    }
    return {
      callId: c.callId ?? null,
      kind: c.kind ?? null,
      targetId: c.targetId ?? null,
      caseId: c.caseId ?? null,
      turn: c.turn ?? null,
      direction: c.direction ?? null,
      status: c.status ?? null,
      startedAt: c.startedAt ?? null,
      elapsedMs: c.elapsedMs ?? null,
      usage,
      errorCode: c.errorCode ?? null,
      finishReason: c.finishReason ?? null
    };
  });
  const out = { calls };
  if (typeof ledger.startedAt === 'number' && Number.isFinite(ledger.startedAt)) out.startedAt = ledger.startedAt;
  return out;
}

/**
 * 导出：仅已揭榜可导出。
 *  - detail='summary'（默认）：完整结论/证据/风险/成本/盲评票，但不含任何转录全文、samples、suite、ledger。
 *  - detail='full'：在 summary 基础上加脱敏转录 samples、完整 review（票/撤回记录/处置）、suite 快照、
 *    公开字段 ledger。仍不含 apiKey / Authorization / 原始请求体 / 上游原始错误正文。
 * @returns {object|{ok:false,code:string,message?:string}}
 */
export function buildExport(run, detail = 'summary') {
  if (!run || run.status !== 'revealed' || !run.revealedAt) {
    return { ok: false, code: 'NOT_REVEALED', message: '揭榜后才能导出；未揭榜记录保持受限' };
  }
  const d = detail === undefined || detail === null || detail === '' ? 'summary' : String(detail);
  if (d !== 'summary' && d !== 'full') {
    return { ok: false, code: 'INVALID_DETAIL', message: "detail 只能是 'summary' 或 'full'" };
  }
  const report = buildReport(run);
  const base = {
    exportVersion: EXPORT_VERSION,
    detail: d,
    exportedAt: new Date().toISOString(),
    runId: report.runId,
    versions: report.versions,
    config: report.config,
    candidates: report.candidates,
    judge: report.judge,
    decision: report.decision,
    scores: report.scores,
    tracks: report.tracks,
    pairs: report.pairs,
    evidenceRefs: report.evidenceRefs,
    pendingRisks: report.pendingRisks,
    confirmedRisks: report.confirmedRisks,
    referenceRisks: report.referenceRisks,
    review: report.review,
    costs: report.costs,
    reliability: report.reliability,
    ops: report.ops,
    warnings: report.warnings
  };
  if (d === 'summary') return sanitizeExport(base);

  const full = {
    ...base,
    samples: sanitizeSamples(run.samples),
    review: sanitizeExport(run.review ?? null),
    suite: sanitizeExport(run.suite ?? null),
    ledger: sanitizeExport(sanitizeLedgerCalls(run))
  };
  return sanitizeExport(full);
}

export default {
  EXPORT_VERSION, buildReport, buildRunSummary, buildRunDto, buildExport,
  sanitizeExport, formatPriceNote, actionsFor, safeDiagnostic
};
