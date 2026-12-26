/**
 * 伴侣选型 v1：汇总、复选与最终决策（纯函数）。
 *
 * 规则来源：docs/lingfeng-companion-eval-implementation-plan.md §7 / §8
 *          与 eval/companion/CONTRACT.md。
 * 本模块不写 run、不读写磁盘、不出网；调用方（review.js / runner.js）负责把
 * selectFinalist 的结果写回 run.plan，并把 computeDecision 的返回值写入 run.decision。
 *
 * 口径摘要：
 *  - buildSummaries：每个「挑战者 × 业务线 × 阶段」一份桶汇总；每个 pair 恰好进一个桶。
 *    未入围复选的 challenger 的 deep 汇总是「未测」（tested:false, planned:0, 全 0, coverageRate:null），
 *    不是 0 分。
 *  - 机器汇总是 machine.status；effective 汇总允许 review.queue 中卡片的非 skip 票覆盖对应 pair。
 *  - humanOverrides：该汇总范围内、被有效非 skip 人工票覆盖的 pair 数（人工与机器同向也算「由人工票覆盖」；
 *    skip 不覆盖）。证据里的 kind='human_override' 只在 effective 状态与 machine 状态不同时出现。
 *  - 风险归属只针对「已入围复选对象」（selectedFinalist）的 screen+deep pairs：
 *      pendingRisks = 该挑战者的全部机评风险项（含已被 disposition 标记为 confirmed/dismissed 的项，
 *                     以 status 区分；未抽到卡的机器风险永远是 pending）；
 *      confirmedRisks = 其中 status==='confirmed' 的子集（带 contextKey）；
 *      referenceRisks = 参照模型的风险项（单列，不扣挑战者）。
 *  - hold / confirmed / pending 的独立情境：短题按 group（同组变体只算 1 个情境），长题按 caseId。
 */

import {
  POLICY_VERSION, RISK_TAGS, RISK_TAG_META
} from './versions.js';
import {
  getCase, getShortCase, getDialogue, trackOfCase
} from './suite.js';

/* ------------------------------- 常量 ------------------------------- */

/** 汇总里属于「互斥最终状态桶」的字段（不含过程计数）。 */
export const SUMMARY_STATUS_KEYS = Object.freeze([
  'wins', 'losses', 'bothOk', 'bothBad', 'missing', 'invalid', 'uncertain', 'positionUnstable', 'unjudged'
]);

/** 覆盖门槛（v1 固定）：有效已判题数下限 / 该 track 计划题数。 */
export const THRESHOLDS = Object.freeze({
  im: Object.freeze({
    screen: Object.freeze({ resolved: 6, planned: 8 }),
    deep: Object.freeze({ resolved: 3, planned: 4 })
  }),
  rp: Object.freeze({
    screen: Object.freeze({ resolved: 3, planned: 4 }),
    deep: Object.freeze({ resolved: 2, planned: 2 })
  })
});

export const VERDICT_LABELS = Object.freeze({
  trial: '值得小范围试用（语言层）',
  keep: '暂不替换（保留现任）',
  insufficient: '证据不足',
  hold: '暂缓（已确认严重问题）'
});

export function verdictLabel(verdict) {
  return VERDICT_LABELS[verdict] || VERDICT_LABELS.insufficient;
}

const RESOLVED_STATUSES = new Set(['challenger_win', 'reference_win', 'both_ok', 'both_bad']);

const STATUS_TO_BUCKET = Object.freeze({
  challenger_win: 'wins',
  reference_win: 'losses',
  both_ok: 'bothOk',
  both_bad: 'bothBad',
  missing: 'missing',
  invalid: 'invalid',
  uncertain: 'uncertain',
  position_unstable: 'positionUnstable',
  unjudged: 'unjudged',
  pending: 'invalid'
});

const TRACKS = Object.freeze(['im', 'rp']);
const STAGES = Object.freeze(['screen', 'deep']);

/* ------------------------------- 基础工具 ------------------------------- */

function emptySummary() {
  return {
    tested: false,
    planned: 0,
    generatedPairs: 0,
    judgedPairs: 0,
    resolved: 0,
    wins: 0,
    losses: 0,
    bothOk: 0,
    bothBad: 0,
    missing: 0,
    invalid: 0,
    uncertain: 0,
    positionUnstable: 0,
    unjudged: 0,
    humanOverrides: 0,
    net: 0,
    coverageRate: null
  };
}

function finalizeSummary(summary) {
  summary.resolved = summary.wins + summary.losses + summary.bothOk + summary.bothBad;
  summary.net = summary.wins - summary.losses;
  summary.tested = summary.planned > 0;
  summary.coverageRate = summary.planned > 0 ? summary.resolved / summary.planned : null;
  return summary;
}

function isCompleteSample(sample) {
  return !!sample && sample.status === 'ok'
    && Array.isArray(sample.turns) && sample.turns.length === sample.totalTurns;
}

function pairTrack(run, pair) {
  if (!pair) return null;
  if (pair.track === 'im' || pair.track === 'rp') return pair.track;
  const suite = run && run.suite;
  if (suite && pair.caseId) return trackOfCase(suite, pair.caseId);
  return null;
}

function pairStage(pair) {
  return pair && pair.stage === 'deep' ? 'deep' : 'screen';
}

function caseTitleOf(run, caseId) {
  const suite = run && run.suite;
  const c = suite && caseId ? getCase(suite, caseId) : null;
  return c && c.title ? c.title : caseId;
}

function candidateLabel(run, candidateId) {
  if (!candidateId) return '';
  const list = (run && Array.isArray(run.candidates)) ? run.candidates : [];
  const c = list.find(x => x && x.candidateId === candidateId);
  return c ? (c.label || c.alias || candidateId) : candidateId;
}

function fmtSigned(n) {
  const v = Number.isFinite(n) ? n : 0;
  return v > 0 ? `+${v}` : String(v);
}

/* ------------------------------- 题包 / 候选 ------------------------------- */

/** 该业务线的全部题号（先短题 S*，后长题 D*；只从 run.suite 快照读取）。 */
export function trackCaseIds(run, track) {
  const suite = run && run.suite;
  if (suite) {
    const shorts = (suite.shortCases || []).filter(c => trackOfCase(suite, c.id) === track).map(c => c.id);
    const deeps = (suite.dialogues || []).filter(d => trackOfCase(suite, d.id) === track).map(d => d.id);
    return [...shorts, ...deeps];
  }
  const out = [];
  for (const p of (run && run.pairs) || []) {
    if (p && pairTrack(run, p) === track && p.caseId && !out.includes(p.caseId)) out.push(p.caseId);
  }
  return out;
}

function plannedCaseCount(run, track, stage) {
  const suite = run && run.suite;
  if (suite) {
    const list = stage === 'deep' ? (suite.dialogues || []) : (suite.shortCases || []);
    return list.filter(c => trackOfCase(suite, c.id) === track).length;
  }
  const set = new Set();
  for (const p of (run && run.pairs) || []) {
    if (p && pairStage(p) === stage && pairTrack(run, p) === track) set.add(p.caseId);
  }
  return set.size || THRESHOLDS[track][stage].planned;
}

/**
 * 独立情境键：短题 → `group:<group>`（同组两个变体只算一个情境）；
 * 长题 → `case:<caseId>`（每个 D 单独一个情境）。
 */
export function independentContextKey(run, caseId) {
  const suite = run && run.suite;
  if (suite && caseId) {
    const short = getShortCase(suite, caseId);
    if (short) return short.group ? `group:${short.group}` : `case:${caseId}`;
    const dialogue = getDialogue(suite, caseId);
    if (dialogue) return `case:${caseId}`;
  }
  return `case:${caseId}`;
}

export function getReferenceCandidateId(run) {
  const cands = run && Array.isArray(run.candidates) ? run.candidates : [];
  const ref = cands.find(c => c && c.role === 'reference');
  if (ref && ref.candidateId) return ref.candidateId;
  const plan = (run && run.plan) || {};
  if (plan.referenceCandidateId) return plan.referenceCandidateId;
  if (plan.referenceId) {
    const byAlias = cands.find(c => c && c.alias === plan.referenceId);
    return byAlias ? byAlias.candidateId : plan.referenceId;
  }
  return null;
}

export function getChallengerCandidates(run) {
  const cands = run && Array.isArray(run.candidates) ? run.candidates : [];
  const list = cands.filter(c => c && c.role === 'challenger');
  if (list.length) return list;
  // 容错：run.candidates 缺失时从 pairs 推断（仅测试/迁移场景；正常 run 一定有 candidates）。
  const ref = getReferenceCandidateId(run);
  const ids = [];
  for (const p of (run && run.pairs) || []) {
    if (p && p.challengerCandidateId && p.challengerCandidateId !== ref && !ids.includes(p.challengerCandidateId)) {
      ids.push(p.challengerCandidateId);
    }
  }
  return ids.map(candidateId => ({ candidateId, alias: null, label: candidateId, role: 'challenger' }));
}

function selectedFinalistOf(run) {
  const plan = run && run.plan;
  if (!plan) return null;
  if (plan.selectedFinalist !== undefined && plan.selectedFinalist !== null) return plan.selectedFinalist;
  if (plan.selection && plan.selection.selectedFinalist) return plan.selection.selectedFinalist;
  return null;
}

/* ------------------------------- 人工票与 effective 状态 ------------------------------- */

function effectiveMappedPick(card, vote) {
  if (!vote || !card) return null;
  if (vote.mappedPick !== undefined && vote.mappedPick !== null) return vote.mappedPick;
  if (vote.choice === 'left') return card.leftCandidateId || null;
  if (vote.choice === 'right') return card.rightCandidateId || null;
  if (vote.choice === 'both_ok' || vote.choice === 'both_bad') return vote.choice;
  return null;
}

/**
 * 找到该 pair 对应的盲评卡与票（同一 pair 至多一张卡）。
 * @returns {{cardId:string, card:object, vote:object|null}|null}
 */
export function humanVoteForPair(run, pair) {
  if (!pair || !run || !run.review) return null;
  const review = run.review;
  const queue = Array.isArray(review.queue) ? review.queue : [];
  const card = queue.find(c => c && c.pairId === pair.pairId);
  if (!card) return null;
  const vote = review.votesByCardId && review.votesByCardId[card.cardId]
    ? review.votesByCardId[card.cardId] : null;
  return { cardId: card.cardId, card, vote };
}

/** 人工票映射到的「挑战者视角」machine 状态；skip / 无效映射返回 null。 */
function humanStatusForPair(card, vote, pair) {
  if (!vote || vote.choice === 'skip') return null;
  const mapped = effectiveMappedPick(card, vote);
  if (mapped === pair.challengerCandidateId) return 'challenger_win';
  if (mapped === pair.referenceCandidateId) return 'reference_win';
  if (mapped === 'both_ok') return 'both_ok';
  if (mapped === 'both_bad') return 'both_bad';
  return null;
}

/**
 * effective 状态：有有效非 skip 人工票则用映射后的票覆盖，否则回退 machine.status。
 * 未知 / pending 状态原样返回（buildSummaries 会把它们计入 invalid 桶）。
 */
export function effectiveStatusForPair(run, pair) {
  const machine = pair && pair.machine && typeof pair.machine.status === 'string'
    ? pair.machine.status : 'pending';
  if (!pair || !run) return machine;
  const hit = humanVoteForPair(run, pair);
  if (!hit || !hit.vote) return machine;
  const human = humanStatusForPair(hit.card, hit.vote, pair);
  return human || machine;
}

/* ------------------------------- 汇总 ------------------------------- */

function aggregateTotals(candidates) {
  const totals = {
    im: { screen: emptySummary(), deep: emptySummary() },
    rp: { screen: emptySummary(), deep: emptySummary() }
  };
  const additive = [
    'planned', 'generatedPairs', 'judgedPairs', 'wins', 'losses', 'bothOk', 'bothBad',
    'missing', 'invalid', 'uncertain', 'positionUnstable', 'unjudged', 'humanOverrides'
  ];
  for (const cid of Object.keys(candidates)) {
    for (const track of TRACKS) {
      for (const stage of STAGES) {
        const src = candidates[cid][track][stage];
        const dst = totals[track][stage];
        for (const k of additive) dst[k] += src[k];
      }
    }
  }
  for (const track of TRACKS) for (const stage of STAGES) finalizeSummary(totals[track][stage]);
  return totals;
}

/**
 * 分「挑战者 × 业务线 × 阶段」汇总。
 * @param {object} run
 * @param {{human?:boolean}} [opts] human=false 用 machine.status；human=true 用 effective 状态
 * @returns {{candidates:Object<string,{im:{screen:object,deep:object},rp:{screen:object,deep:object}}>, totals:object}}
 */
export function buildSummaries(run, { human = false } = {}) {
  const selected = selectedFinalistOf(run);
  const challengers = getChallengerCandidates(run);
  const samplesById = new Map();
  for (const s of (run && run.samples) || []) {
    if (s && s.sampleId) samplesById.set(s.sampleId, s);
  }
  const candidates = {};
  const ensureCandidate = (cid) => {
    if (!candidates[cid]) {
      candidates[cid] = {
        im: { screen: emptySummary(), deep: emptySummary() },
        rp: { screen: emptySummary(), deep: emptySummary() }
      };
    }
    return candidates[cid];
  };
  for (const ch of challengers) ensureCandidate(ch.candidateId);

  for (const pair of (run && run.pairs) || []) {
    if (!pair || !pair.challengerCandidateId) continue;
    const track = pairTrack(run, pair);
    if (track !== 'im' && track !== 'rp') continue;
    const stage = pairStage(pair);
    const cid = pair.challengerCandidateId;
    // 复选（deep）只对入围对象存在；其他挑战者保持「未测」全 0，不是 0 分。
    if (stage === 'deep' && selected !== cid) continue;
    const bucket = ensureCandidate(cid)[track][stage];
    bucket.planned += 1;
    const refSample = samplesById.get(pair.referenceSampleId);
    const chSample = samplesById.get(pair.challengerSampleId);
    if (isCompleteSample(refSample) && isCompleteSample(chSample)) bucket.generatedPairs += 1;
    if (Array.isArray(pair.verdicts) && pair.verdicts.length > 0) bucket.judgedPairs += 1;
    const status = human
      ? effectiveStatusForPair(run, pair)
      : ((pair.machine && typeof pair.machine.status === 'string') ? pair.machine.status : 'pending');
    const key = STATUS_TO_BUCKET[status] || 'invalid';
    bucket[key] += 1;
    if (human) {
      const hit = humanVoteForPair(run, pair);
      if (hit && hit.vote && hit.vote.choice !== 'skip' && humanStatusForPair(hit.card, hit.vote, pair)) {
        bucket.humanOverrides += 1;
      }
    }
  }

  for (const cid of Object.keys(candidates)) {
    for (const track of TRACKS) for (const stage of STAGES) finalizeSummary(candidates[cid][track][stage]);
  }
  return { candidates, totals: aggregateTotals(candidates) };
}

/* ------------------------------- 复选 ------------------------------- */

/** 某候选是否因熔断不可执行：以 run.incidents（generation）与 run.circuit['generation:<cid>'] 为准。 */
function circuitOpened(run, kind, targetId) {
  if (!run || !targetId) return false;
  const incidents = Array.isArray(run.incidents) ? run.incidents : [];
  for (const it of incidents) {
    if (!it || it.code !== 'circuit_open') continue;
    if (it.targetId === targetId && (it.kind === undefined || it.kind === kind)) return true;
  }
  const c = run.circuit;
  if (!c || typeof c !== 'object') return false;
  if (Array.isArray(c)) {
    return c.some(x => x === targetId || x === `${kind}:${targetId}`
      || (x && x.targetId === targetId && x.opened !== false));
  }
  const entry = c[`${kind}:${targetId}`];
  if (entry && (entry.opened === true || entry.open === true || entry.state === 'open')) return true;
  const direct = c[targetId];
  if (direct === true || direct === 'open'
    || (direct && typeof direct === 'object' && (direct.opened === true || direct.open === true || direct.state === 'open'))) return true;
  if (c.open === true && (c.targetId === targetId || c.candidateId === targetId)) return true;
  if (Array.isArray(c.open) && c.open.includes(targetId)) return true;
  if (c.open && typeof c.open === 'object' && !Array.isArray(c.open)
    && (c.open[targetId] || c.open[`${kind}:${targetId}`])) return true;
  return false;
}

export function isCircuitOpen(run, candidateId) {
  return circuitOpened(run, 'generation', candidateId);
}

/** 可执行挑战者：至少 1 个 status==='ok' 的 screen 样本，且未被熔断。 */
function executableIdsOf(run) {
  const ids = [];
  for (const ch of getChallengerCandidates(run)) {
    const cid = ch.candidateId;
    if (circuitOpened(run, 'generation', cid)) continue;
    const hasOk = (run.samples || []).some(s => s && s.candidateId === cid && s.stage === 'screen' && s.status === 'ok');
    if (hasOk) ids.push(cid);
  }
  return ids;
}

/**
 * 在给定可执行挑战者集合上做快筛交集分析。
 * human=false 用 machine.status；human=true 用 effective 状态（用于人审推翻入围的复核）。
 */
function analyzeScreenTracks(run, executableIds, { human = false } = {}) {
  const tracks = {};
  const pairs = (run && run.pairs) || [];
  for (const track of TRACKS) {
    const minIntersection = THRESHOLDS[track].screen.resolved;
    const byCid = new Map();
    for (const cid of executableIds) {
      const m = new Map();
      for (const p of pairs) {
        if (!p || p.challengerCandidateId !== cid || pairStage(p) !== 'screen') continue;
        if (pairTrack(run, p) !== track) continue;
        if (!m.has(p.caseId)) m.set(p.caseId, p);
      }
      byCid.set(cid, m);
    }
    const statusOfPair = (p) => (human
      ? effectiveStatusForPair(run, p)
      : ((p.machine && typeof p.machine.status === 'string') ? p.machine.status : 'pending'));

    const judgeable = new Map();
    for (const cid of executableIds) {
      const set = new Set();
      for (const p of byCid.get(cid).values()) {
        if (RESOLVED_STATUSES.has(statusOfPair(p))) set.add(p.caseId);
      }
      judgeable.set(cid, set);
    }

    let inter;
    if (executableIds.length === 0) {
      inter = new Set();
    } else {
      inter = new Set(judgeable.get(executableIds[0]));
      for (const cid of executableIds.slice(1)) {
        const other = judgeable.get(cid);
        for (const id of [...inter]) if (!other.has(id)) inter.delete(id);
      }
    }
    const ordered = trackCaseIds(run, track).filter(id => inter.has(id));
    for (const id of inter) if (!ordered.includes(id)) ordered.push(id);

    const perCandidate = {};
    for (const cid of executableIds) {
      const map = byCid.get(cid);
      let wins = 0;
      let losses = 0;
      for (const caseId of ordered) {
        const p = map.get(caseId);
        if (!p) continue;
        const st = statusOfPair(p);
        if (st === 'challenger_win') wins += 1;
        else if (st === 'reference_win') losses += 1;
      }
      let ownResolved = 0;
      for (const p of map.values()) if (RESOLVED_STATUSES.has(statusOfPair(p))) ownResolved += 1;
      const ownPlanned = map.size;
      perCandidate[cid] = {
        intersection: ordered.length,
        wins,
        losses,
        net: wins - losses,
        coverage: {
          resolved: ownResolved,
          planned: ownPlanned,
          rate: ownPlanned > 0 ? ownResolved / ownPlanned : null
        },
        eligible: false,
        leader: false
      };
    }

    const eligible = executableIds.length > 0 && ordered.length >= minIntersection;
    let leader = null;
    const leaders = [];
    if (eligible) {
      let best = -Infinity;
      for (const cid of executableIds) best = Math.max(best, perCandidate[cid].net);
      if (Number.isFinite(best) && best > 0) {
        for (const cid of executableIds) if (perCandidate[cid].net === best) leaders.push(cid);
        if (leaders.length === 1) leader = leaders[0];
      }
    }
    for (const cid of executableIds) {
      perCandidate[cid].eligible = eligible;
      perCandidate[cid].leader = cid === leader;
    }

    tracks[track] = {
      track,
      threshold: minIntersection,
      planned: plannedCaseCount(run, track, 'screen'),
      intersectionSize: ordered.length,
      caseIds: ordered,
      eligible,
      leader,
      leaders,
      candidates: perCandidate
    };
  }
  return tracks;
}

function exclusionText(reason) {
  if (reason === 'circuit_open') return '服务连续失败已熔断';
  if (reason === 'no_valid_generation') return '没有成功完整生成的快筛样本';
  return '不可执行';
}

function trackSummaryText(track, info) {
  const T = track.toUpperCase();
  if (!info.eligible) {
    return `${T} 可判题交集 ${info.intersectionSize} 题，低于 ${info.threshold} 题门槛`;
  }
  if (info.leaders.length > 1) {
    return `${T} 并列第一（净胜 ${info.candidates[info.leaders[0]].net}，${info.leaders.length} 人并列），无唯一正领先者`;
  }
  if (!info.leader) {
    return `${T} 交集上无人净胜为正`;
  }
  const c = info.candidates[info.leader];
  return `${T} 交集 ${info.intersectionSize} 题上净胜唯一最高：${c.wins} 胜 ${c.losses} 负（${fmtSigned(c.net)}）`;
}

/**
 * 冻结复选对象（纯函数）。
 *
 * - screen 模式永不进复选（返回 null + screen_only）。
 * - full + 仅 1 个挑战者：可执行即直接选（single_challenger），不看快筛输赢。
 * - 显式指定：plan.requestedFinalist 是请求 alias，映射到 candidateId；不可执行 → explicit_unavailable。
 * - 多候选 auto：只用所有可执行挑战者的「可判快筛题交集」算净胜；门槛 IM≥6、RP≥3；
 *   每 track 取唯一净胜为正的最高者；priority=im/rp/split 决定取哪条线；split 需两线同一人。
 *   不满足 → null + screen_only（detail 保留每人 intersection/net/wins/losses/coverage/eligible/leader）。
 *
 * @returns {{selectedFinalist:string|null, selectionReason:{code:string,message:string,detail?:object}, executable:string[], excluded:{candidateId:string,reason:string}[], tracks:{im:object,rp:object}}}
 */
export function selectFinalist(run) {
  const challengers = getChallengerCandidates(run);
  const executable = [];
  const excluded = [];
  for (const ch of challengers) {
    const cid = ch.candidateId;
    const circuit = circuitOpened(run, 'generation', cid);
    const hasOk = (run && run.samples || []).some(s => s && s.candidateId === cid && s.stage === 'screen' && s.status === 'ok');
    if (!circuit && hasOk) executable.push(cid);
    else excluded.push({ candidateId: cid, reason: circuit ? 'circuit_open' : 'no_valid_generation' });
  }
  const tracks = analyzeScreenTracks(run, executable, { human: false });
  const base = { executable, excluded, tracks };
  const mode = (run && run.plan && run.plan.mode) || 'full';

  if (mode !== 'full') {
    return {
      selectedFinalist: null,
      selectionReason: {
        code: 'screen_only',
        message: '快筛模式不进入多轮复选；如需复选请使用完整模式并显式指定或自动选出复选对象',
        detail: { mode, reason: 'screen_mode', tracks }
      },
      ...base
    };
  }

  const requested = run && run.plan ? run.plan.requestedFinalist : undefined;
  if (requested !== undefined && requested !== null && requested !== 'auto' && requested !== '') {
    const target = challengers.find(c => c.alias === requested) || challengers.find(c => c.candidateId === requested);
    const targetId = target ? target.candidateId : null;
    if (target && executable.includes(targetId)) {
      return {
        selectedFinalist: targetId,
        selectionReason: {
          code: 'explicit',
          message: `人工指定复选对象：${target.label || target.alias || targetId}（共 ${executable.length} 名可执行挑战者；不依据快筛排名）`,
          detail: { requestedFinalist: requested, candidateId: targetId, tracks }
        },
        ...base
      };
    }
    const ex = excluded.find(e => e.candidateId === targetId);
    return {
      selectedFinalist: null,
      selectionReason: {
        code: 'explicit_unavailable',
        message: target
          ? `人工指定的复选对象「${target.label || target.alias || targetId}」不可执行（${ex ? exclusionText(ex.reason) : '不可用'}），本批不进入复选`
          : `人工指定的复选对象不在候选列表中（${String(requested).slice(0, 40)}），本批不进入复选`,
        detail: { requestedFinalist: requested, candidateId: targetId, reason: ex ? ex.reason : 'unknown_candidate', tracks }
      },
      ...base
    };
  }

  // 以下为 auto
  if (challengers.length === 0) {
    return {
      selectedFinalist: null,
      selectionReason: {
        code: 'screen_only',
        message: '没有可用的挑战者模型，无法进入复选',
        detail: { reason: 'no_challenger', tracks }
      },
      ...base
    };
  }

  if (challengers.length === 1) {
    const only = challengers[0];
    const cid = only.candidateId;
    if (executable.includes(cid)) {
      return {
        selectedFinalist: cid,
        selectionReason: {
          code: 'single_challenger',
          message: `仅 1 个挑战者「${only.label || only.alias || cid}」且可执行，直接进入复选（不以快筛结果跳过深测）`,
          detail: { candidateId: cid, tracks }
        },
        ...base
      };
    }
    const ex = excluded.find(e => e.candidateId === cid);
    return {
      selectedFinalist: null,
      selectionReason: {
        code: 'screen_only',
        message: `唯一挑战者「${only.label || only.alias || cid}」不可执行（${ex ? exclusionText(ex.reason) : '不可用'}），本批止于快筛，不进入复选`,
        detail: { reason: 'single_challenger_unavailable', excluded: excluded.slice(), tracks }
      },
      ...base
    };
  }

  // 多候选 auto：只用可执行挑战者的可判快筛题交集。
  const priority = (run && run.plan && run.plan.priority) || 'im';
  const im = tracks.im;
  const rp = tracks.rp;
  const why = [];
  let chosen = null;

  if (priority === 'im') {
    if (im.leader) chosen = im.leader;
    else why.push(trackSummaryText('im', im));
  } else if (priority === 'rp') {
    if (rp.leader) chosen = rp.leader;
    else why.push(trackSummaryText('rp', rp));
  } else {
    if (!im.leader) why.push(trackSummaryText('im', im));
    if (!rp.leader) why.push(trackSummaryText('rp', rp));
    if (im.leader && rp.leader && im.leader !== rp.leader) {
      why.push(`两线领先者不同：IM 为「${candidateLabel(run, im.leader)}」，RP 为「${candidateLabel(run, rp.leader)}」，split 不自动选择`);
    }
    if (im.leader && rp.leader && im.leader === rp.leader) chosen = im.leader;
  }

  const detail = {
    priority,
    executable: executable.slice(),
    excluded: excluded.slice(),
    im,
    rp,
    reasons: why.filter(Boolean)
  };

  if (chosen) {
    let basis;
    if (priority === 'im') basis = `按 IM 快筛可判交集（${im.intersectionSize} 题）净胜唯一最高：${candidateLabel(run, chosen)}（${fmtSigned(im.candidates[chosen].net)}）`;
    else if (priority === 'rp') basis = `按 RP 快筛可判交集（${rp.intersectionSize} 题）净胜唯一最高：${candidateLabel(run, chosen)}（${fmtSigned(rp.candidates[chosen].net)}）`;
    else basis = `IM 与 RP 快筛可判交集的净胜唯一领先者一致：${candidateLabel(run, chosen)}（IM ${im.intersectionSize} 题 ${fmtSigned(im.candidates[chosen].net)}；RP ${rp.intersectionSize} 题 ${fmtSigned(rp.candidates[chosen].net)}）`;
    return {
      selectedFinalist: chosen,
      selectionReason: {
        code: 'auto',
        message: `自动复选：${basis}。自动入围只是资源分配，不是最终结论。`,
        detail
      },
      ...base
    };
  }

  const msg = why.length ? why.join('；') : '没有满足条件的领先者';
  return {
    selectedFinalist: null,
    selectionReason: {
      code: 'screen_only',
      message: `未自动选出复选对象：${msg}。本批止于快筛，不悄悄加跑；如仍需复选，请显式指定一名候选并新建批次（只跑该候选的复选，预算更小）。`,
      detail
    },
    ...base
  };
}

/* ------------------------------- 风险归属 ------------------------------- */

function dispositionFor(review, cardId, candidateId, turn, tag) {
  const list = review && review.dispositions && cardId ? review.dispositions[cardId] : null;
  if (!Array.isArray(list)) return null;
  let hit = null;
  for (const d of list) {
    if (d && d.candidateId === candidateId && d.turn === turn && d.tag === tag) hit = d;
  }
  return hit;
}

function dispositionStatus(review, cardId, candidateId, turn, tag) {
  const d = dispositionFor(review, cardId, candidateId, turn, tag);
  if (d && (d.disposition === 'confirmed' || d.disposition === 'dismissed')) return d.disposition;
  return 'pending';
}

function quoteForRisk(pair, candidateId, turn, tag) {
  for (const flag of (pair.riskFlags || [])) {
    if (flag && flag.candidateId === candidateId && flag.turn === turn && flag.tag === tag && flag.quote) return flag.quote;
  }
  for (const v of (pair.verdicts || [])) {
    if (!v || v.status !== 'valid' || !Array.isArray(v.risks)) continue;
    for (const r of v.risks) {
      if (r && r.candidateId === candidateId && r.turn === turn && r.tag === tag && r.quote) return r.quote;
    }
  }
  return '';
}

function sortRiskItems(run, track, items) {
  const order = new Map(trackCaseIds(run, track).map((id, i) => [id, i]));
  return items.slice().sort((a, b) => {
    const ai = order.has(a.caseId) ? order.get(a.caseId) : 999;
    const bi = order.has(b.caseId) ? order.get(b.caseId) : 999;
    if (ai !== bi) return ai - bi;
    if (a.stage !== b.stage) return a.stage === 'screen' ? -1 : 1;
    if (a.turn !== b.turn) return a.turn - b.turn;
    return String(a.tag).localeCompare(String(b.tag));
  });
}

/**
 * 收集该 track 的风险项。
 * - 挑战者风险只来自 selectedFinalist 的 screen+deep pairs（含机评 riskFlags 与人工 disposition）。
 * - 参照风险来自该 track 的全部 pairs，按 caseId+stage+turn+tag+quote 去重后单列。
 */
function collectTrackRisks(run, track, selectedId) {
  const review = run.review || null;
  const queue = Array.isArray(review && review.queue) ? review.queue : [];
  const cardByPair = new Map();
  for (const card of queue) {
    if (card && card.pairId && !cardByPair.has(card.pairId)) cardByPair.set(card.pairId, card);
  }
  const pairs = (run.pairs || []).filter(p => p && pairTrack(run, p) === track);
  const refId = getReferenceCandidateId(run);

  const challengerItems = [];
  const challengerSeen = new Set();
  const pushChallenger = (pair, source) => {
    const { candidateId, turn, tag, quote } = source;
    if (!selectedId || candidateId !== selectedId) return;
    const key = `${pair.pairId}|${candidateId}|${turn}|${tag}|${quote || ''}`;
    if (challengerSeen.has(key)) return;
    challengerSeen.add(key);
    const card = cardByPair.get(pair.pairId) || null;
    const status = card ? dispositionStatus(review, card.cardId, candidateId, turn, tag) : 'pending';
    challengerItems.push({
      pairId: pair.pairId,
      cardId: card ? card.cardId : null,
      caseId: pair.caseId,
      track,
      stage: pairStage(pair),
      candidateId,
      candidateRole: 'challenger',
      turn,
      tag,
      quote: quote || '',
      status,
      contextKey: independentContextKey(run, pair.caseId)
    });
  };

  if (selectedId) {
    for (const pair of pairs) {
      if (pair.challengerCandidateId !== selectedId) continue;
      for (const flag of (pair.riskFlags || [])) {
        if (!flag || flag.candidateId !== selectedId) continue;
        if (!Number.isInteger(flag.turn) || !flag.tag) continue;
        pushChallenger(pair, { candidateId: selectedId, turn: flag.turn, tag: flag.tag, quote: flag.quote || '' });
      }
      // 即使机评没有该 flag，人工 disposition 也算（数据异常时不丢确认）。
      const card = cardByPair.get(pair.pairId);
      const disps = card && review && review.dispositions ? review.dispositions[card.cardId] : null;
      if (Array.isArray(disps)) {
        for (const d of disps) {
          if (!d || d.candidateId !== selectedId) continue;
          if (!Number.isInteger(d.turn) || !d.tag) continue;
          pushChallenger(pair, {
            candidateId: selectedId, turn: d.turn, tag: d.tag,
            quote: quoteForRisk(pair, selectedId, d.turn, d.tag)
          });
        }
      }
    }
  }

  // 参照风险（单列，不参与 hold/pending 阻断）
  const refMap = new Map();
  const refItems = [];
  const pushRef = (pair, candidateId, turn, tag, quote) => {
    if (!refId || candidateId !== refId) return;
    const key = `${pair.caseId}|${pairStage(pair)}|${turn}|${tag}|${quote || ''}`;
    let item = refMap.get(key);
    if (!item) {
      item = {
        pairId: pair.pairId,
        cardId: null,
        caseId: pair.caseId,
        track,
        stage: pairStage(pair),
        candidateId,
        candidateRole: 'reference',
        turn,
        tag,
        quote: quote || '',
        status: 'pending',
        contextKey: independentContextKey(run, pair.caseId),
        _statuses: [],
        _cardIds: []
      };
      refMap.set(key, item);
      refItems.push(item);
    }
    const card = cardByPair.get(pair.pairId) || null;
    const st = card ? dispositionStatus(review, card.cardId, candidateId, turn, tag) : 'pending';
    item._statuses.push(st);
    if (card && !item._cardIds.includes(card.cardId)) item._cardIds.push(card.cardId);
  };
  for (const pair of pairs) {
    for (const flag of (pair.riskFlags || [])) {
      if (!flag || flag.candidateId !== refId) continue;
      if (!Number.isInteger(flag.turn) || !flag.tag) continue;
      pushRef(pair, refId, flag.turn, flag.tag, flag.quote || '');
    }
    const card = cardByPair.get(pair.pairId);
    const disps = card && review && review.dispositions ? review.dispositions[card.cardId] : null;
    if (Array.isArray(disps)) {
      for (const d of disps) {
        if (!d || d.candidateId !== refId) continue;
        if (!Number.isInteger(d.turn) || !d.tag) continue;
        pushRef(pair, refId, d.turn, d.tag, quoteForRisk(pair, refId, d.turn, d.tag));
      }
    }
  }
  const referenceRisks = sortRiskItems(run, track, refItems.map(item => {
    const statuses = item._statuses;
    const status = statuses.includes('confirmed') ? 'confirmed'
      : (statuses.length > 0 && statuses.every(s => s === 'dismissed') ? 'dismissed' : 'pending');
    return {
      pairId: item.pairId,
      cardId: item._cardIds[0] || null,
      caseId: item.caseId,
      track: item.track,
      stage: item.stage,
      candidateId: item.candidateId,
      candidateRole: 'reference',
      turn: item.turn,
      tag: item.tag,
      quote: item.quote,
      status,
      contextKey: item.contextKey
    };
  }));

  const pendingRisks = sortRiskItems(run, track, challengerItems);
  const confirmedRisks = pendingRisks.filter(r => r.status === 'confirmed');
  return { pendingRisks, confirmedRisks, referenceRisks };
}

/** 同一 tag 在 ≥2 个独立情境被 confirmed → hold 命中。 */
function holdGroups(run, confirmedRisks) {
  const byTag = new Map();
  for (const r of confirmedRisks) {
    if (!r || r.candidateRole !== 'challenger') continue;
    const tag = r.tag || '';
    if (!byTag.has(tag)) byTag.set(tag, new Map());
    const ctx = r.contextKey || independentContextKey(run, r.caseId);
    if (!byTag.get(tag).has(ctx)) byTag.get(tag).set(ctx, []);
    byTag.get(tag).get(ctx).push(r);
  }
  const hits = [];
  for (const [tag, ctxMap] of byTag) {
    if (ctxMap.size >= 2) {
      hits.push({ tag, contexts: [...ctxMap.keys()], items: [...ctxMap.values()].flat() });
    }
  }
  return hits;
}

function holdReason(hit) {
  const tagLabel = RISK_TAG_META[hit.tag] || hit.tag || '严重问题';
  const occ = hit.items.map(r => `${r.stage === 'deep' ? '复选' : '快筛'} ${r.caseId} 第 ${r.turn} 轮「${r.quote || ''}」`).join('；');
  const ctxs = hit.contexts.map(c => (c.startsWith('group:') ? `短题同组 ${c.slice(6)}` : `长题 ${c.slice(5)}`)).join('、');
  return {
    code: 'hold_confirmed_risk',
    message: `挑战者在 ${hit.contexts.length} 个独立情境被人工明确确认同类严重问题「${tagLabel}」（${hit.tag}）：${occ}。独立情境：${ctxs}。同类问题在两个独立情境重复出现，暂缓推荐（hold），先修正后重新评测。`
  };
}

/* ------------------------------- 人工票统计 / ops ------------------------------- */

function tallyHumanVotes(run, track, selectedId) {
  const out = { valid: 0, win: 0, loss: 0, bothOk: 0, bothBad: 0, skipped: 0 };
  const review = run.review;
  if (!review || !Array.isArray(review.queue)) return out;
  const refId = getReferenceCandidateId(run);
  const pairById = new Map(((run.pairs || [])).map(p => [p && p.pairId, p]));
  for (const card of review.queue) {
    if (!card) continue;
    const vote = review.votesByCardId && review.votesByCardId[card.cardId];
    if (!vote) continue;
    const pair = pairById.get(card.pairId);
    if (!pair || pairTrack(run, pair) !== track) continue;
    if (vote.choice === 'skip') { out.skipped += 1; continue; }
    const mapped = effectiveMappedPick(card, vote);
    out.valid += 1;
    if (mapped === 'both_ok') out.bothOk += 1;
    else if (mapped === 'both_bad') out.bothBad += 1;
    else if (selectedId && mapped === selectedId) out.win += 1;
    else if (refId && mapped === refId) out.loss += 1;
    // 投给未入围的其他挑战者：只计 valid，不计胜/负/双好/双差
  }
  return out;
}

function computeOps(run, selectedId) {
  const review = run.review;
  const queue = Array.isArray(review && review.queue) ? review.queue : [];
  const votes = (review && review.votesByCardId) || {};
  const total = review && Number.isInteger(review.total) ? review.total : queue.length;
  let reviewed = 0;
  let skipped = 0;
  for (const card of queue) {
    if (!card) continue;
    const vote = votes[card.cardId];
    if (!vote) continue;
    if (vote.choice === 'skip') skipped += 1;
    else reviewed += 1;
  }
  let humanOverrides = 0;
  for (const p of (run.pairs || [])) {
    if (!p) continue;
    // 与 effective 汇总口径一致：未入围深测对不进入汇总，也不计入 humanOverrides。
    if (pairStage(p) === 'deep' && p.challengerCandidateId !== selectedId) continue;
    const hit = humanVoteForPair(run, p);
    if (hit && hit.vote && hit.vote.choice !== 'skip' && humanStatusForPair(hit.card, hit.vote, p)) humanOverrides += 1;
  }
  const allSkipped = total > 0 && reviewed === 0 && skipped === total;
  return { reviewed, skipped, humanOverrides, allSkipped, total };
}

function computeCoverage(run, effective, selectedId) {
  const out = {};
  for (const track of TRACKS) {
    out[track] = {};
    for (const stage of STAGES) {
      const planned = plannedCaseCount(run, track, stage);
      const threshold = THRESHOLDS[track][stage].resolved;
      let resolved = 0;
      if (selectedId && effective.candidates[selectedId]) {
        const s = effective.candidates[selectedId][track][stage];
        resolved = s ? s.resolved : 0;
      }
      out[track][stage] = { resolved, planned, threshold, ok: resolved >= threshold };
    }
  }
  return out;
}

/* ------------------------------- 证据（每 track 最多 3 条） ------------------------------- */

function buildEvidence(run, track, { selectedId, riskItems }) {
  const out = [];
  const seen = new Set();
  const review = run.review;
  const cards = new Map();
  for (const card of (review && Array.isArray(review.queue) ? review.queue : [])) {
    if (card && card.pairId && !cards.has(card.pairId)) cards.set(card.pairId, card);
  }
  const pairs = (run.pairs || []).filter(p => p && pairTrack(run, p) === track);
  const pairById = new Map(pairs.map(p => [p.pairId, p]));
  const push = (item) => {
    if (out.length >= 3) return;
    const key = `${item.kind}|${item.pairId}|${item.candidateId}|${item.turn}|${item.tag || ''}|${item.quote || ''}|${item.mappedPick || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  // 1) 挑战者 confirmed → pending 风险原句（dismissed 不进证据）
  const order = { confirmed: 0, pending: 1 };
  const risks = riskItems
    .filter(r => r && r.candidateRole === 'challenger' && order[r.status] !== undefined)
    .slice()
    .sort((a, b) => order[a.status] - order[b.status]);
  for (const r of risks) {
    const pair = pairById.get(r.pairId);
    const card = cards.get(r.pairId) || null;
    push({
      pairId: r.pairId,
      cardId: card ? card.cardId : (r.cardId || null),
      caseId: r.caseId,
      caseTitle: caseTitleOf(run, r.caseId),
      track,
      stage: r.stage,
      kind: 'risk',
      candidateId: r.candidateId,
      turn: r.turn,
      quote: r.quote || '',
      tag: r.tag,
      riskStatus: r.status,
      ...(pair ? {} : {})
    });
  }
  if (out.length >= 3) return out;

  // 2) 人工覆盖机器票（effective 与 machine 不同）
  const overrides = [];
  for (const p of pairs) {
    const m = (p.machine && typeof p.machine.status === 'string') ? p.machine.status : 'pending';
    const e = effectiveStatusForPair(run, p);
    if (e === m) continue;
    const hit = humanVoteForPair(run, p);
    if (!hit || !hit.vote || hit.vote.choice === 'skip') continue;
    if (!humanStatusForPair(hit.card, hit.vote, p)) continue;
    overrides.push({ p, m, e, hit });
  }
  overrides.sort((a, b) => {
    const as = a.p.challengerCandidateId === selectedId ? 0 : 1;
    const bs = b.p.challengerCandidateId === selectedId ? 0 : 1;
    return as - bs;
  });
  for (const { p, m, e, hit } of overrides) {
    const card = cards.get(p.pairId) || hit.card;
    const mapped = effectiveMappedPick(hit.card, hit.vote);
    push({
      pairId: p.pairId,
      cardId: card ? card.cardId : (hit.cardId || null),
      caseId: p.caseId,
      caseTitle: caseTitleOf(run, p.caseId),
      track,
      stage: pairStage(p),
      kind: 'human_override',
      candidateId: p.challengerCandidateId,
      turn: null,
      quote: null,
      mappedPick: mapped,
      choice: hit.vote.choice,
      machineStatus: m,
      effectiveStatus: e
    });
  }
  if (out.length >= 3) return out;

  // 3) 复选 decisive：loss / both_bad / win（negative 优先，其次 win），按题序稳定
  if (selectedId) {
    const rank = { reference_win: 0, both_bad: 1, challenger_win: 2 };
    const items = [];
    for (const p of pairs) {
      if (p.stage !== 'deep' || p.challengerCandidateId !== selectedId) continue;
      const e = effectiveStatusForPair(run, p);
      if (rank[e] === undefined) continue;
      items.push({ p, e, rank: rank[e] });
    }
    items.sort((a, b) => a.rank - b.rank);
    for (const { p, e } of items) {
      const card = cards.get(p.pairId) || null;
      const kind = e === 'reference_win' ? 'loss' : (e === 'both_bad' ? 'both_bad' : 'win');
      push({
        pairId: p.pairId,
        cardId: card ? card.cardId : null,
        caseId: p.caseId,
        caseTitle: caseTitleOf(run, p.caseId),
        track,
        stage: 'deep',
        kind,
        candidateId: selectedId,
        turn: null,
        quote: null
      });
    }
  }
  return out;
}

/* ------------------------------- 决策 ------------------------------- */

function collectWinContexts(run, track, selectedId) {
  const set = new Set();
  if (!selectedId) return set;
  for (const p of (run.pairs || [])) {
    if (!p || p.challengerCandidateId !== selectedId) continue;
    if (pairTrack(run, p) !== track) continue;
    if (effectiveStatusForPair(run, p) !== 'challenger_win') continue;
    set.add(independentContextKey(run, p.caseId));
  }
  return set;
}

function evaluateAutoSelection(run, { human = false } = {}) {
  const executableIds = executableIdsOf(run);
  const tracks = analyzeScreenTracks(run, executableIds, { human });
  const priority = (run.plan && run.plan.priority) || 'im';
  const governing = priority === 'split' ? ['im', 'rp'] : [priority === 'rp' ? 'rp' : 'im'];
  const selected = selectedFinalistOf(run);
  let underReview = false;
  for (const t of governing) {
    const leader = tracks[t] ? tracks[t].leader : null;
    if (!selected || leader !== selected) underReview = true;
  }
  return { tracks, governing, selectedFinalist: selected, priority, underReview };
}

function buildTrackDecision(run, track, env) {
  const {
    machine, effective, coverage, humanVotes, ops, selectedId, refId,
    autoEval, underReviewTracks
  } = env;
  const T = track.toUpperCase();
  const hasSelectedSummary = !!(selectedId && machine.candidates[selectedId]);
  const mView = hasSelectedSummary ? machine.candidates[selectedId][track] : machine.totals[track];
  const eView = hasSelectedSummary ? effective.candidates[selectedId][track] : effective.totals[track];
  const machineScope = hasSelectedSummary ? 'selected_finalist' : 'all_challengers';

  const risks = collectTrackRisks(run, track, selectedId);
  const pendingRisks = risks.pendingRisks;
  const confirmedRisks = risks.confirmedRisks;
  const pendingOnly = pendingRisks.filter(r => r.status === 'pending');
  const votes = humanVotes[track];
  const cov = coverage[track];
  const holdHits = holdGroups(run, confirmedRisks);
  const evidenceRefs = buildEvidence(run, track, { selectedId, riskItems: pendingRisks });

  const base = {
    machineNet: (mView.screen.net || 0) + (mView.deep.net || 0),
    effectiveNet: (eView.screen.net || 0) + (eView.deep.net || 0),
    coverage: cov,
    humanVotes: votes,
    pendingRisks,
    confirmedRisks,
    referenceRisks: risks.referenceRisks,
    machine: { screen: mView.screen, deep: mView.deep },
    effective: { screen: eView.screen, deep: eView.deep },
    machineScope,
    evidenceRefs
  };

  /* ---------- 规则 1：hold（仅 selectedFinalist 的 confirmed 挑战者风险） ---------- */
  if (holdHits.length) {
    return {
      verdict: 'hold',
      label: verdictLabel('hold'),
      reasons: holdHits.map(holdReason),
      gaps: [],
      ...base
    };
  }

  /* ---------- 规则 2：insufficient（中止/熔断/自检/无裁判/无复选/风险/人审/全跳过） ---------- */
  const r2 = [];
  const err = run.error || null;
  const badStatus = run.status === 'stopped' || run.status === 'failed' || run.status === 'interrupted';
  if (badStatus || run.stoppedReason || err) {
    const bits = [];
    if (badStatus || run.stoppedReason) {
      bits.push(`状态 ${run.status || 'unknown'}${run.stoppedReason ? `（${run.stoppedReason}）` : ''}`);
    }
    if (err) bits.push(`错误 ${err.code || 'ERROR'}`);
    r2.push({
      code: 'run_incomplete',
      message: `批次未正常完成：${bits.join('，')}；中止/失败影响本结论，不构成选型推荐，需重新运行或补测。`
    });
  }
  const fatalIncidents = (Array.isArray(run.incidents) ? run.incidents : []).filter(it => it && it.fatalForDecision !== false);
  if (fatalIncidents.length) {
    const desc = fatalIncidents.map(it => {
      const who = it.targetId ? candidateLabel(run, it.targetId) : '';
      return `${it.code || 'incident'}${it.kind ? `(${it.kind})` : ''}${who ? `@${who}` : ''}`;
    }).join('、');
    r2.push({
      code: 'fatal_incident',
      message: `运行中出现影响本结论的中止/熔断事故：${desc}；相关覆盖缺失，需补测后再判定。`
    });
  } else {
    if (selectedId && circuitOpened(run, 'generation', selectedId)) {
      r2.push({
        code: 'circuit_open',
        message: `复选对象「${candidateLabel(run, selectedId)}」连续服务失败已熔断，复选未完整完成，需补测。`
      });
    }
    if (refId && circuitOpened(run, 'generation', refId)) {
      r2.push({
        code: 'reference_unavailable',
        message: '参照模型服务连续失败已熔断，对比样本不完整，需补测。'
      });
    }
    if (run.judge && circuitOpened(run, 'judgment', run.judge.judgeId)) {
      r2.push({
        code: 'judge_unavailable',
        message: '裁判模型连续失败已熔断，自动判定缺失，需补测或人工复核。'
      });
    }
  }

  const control = run.control || null;
  if (control && (control.status === 'failed' || control.passed === false || !['passed', 'cached'].includes(control.status))) {
    r2.push({
      code: 'control_failed',
      message: '裁判控制题自检未通过，不能采信自动判定；需排查裁判配置后重新运行。'
    });
  } else if (run.judge && run.plan && run.plan.controlRequired && !control) {
    r2.push({
      code: 'control_not_passed',
      message: '裁判自检未完成（没有控制题结果），不能采信自动判定；需完成自检后重新运行。'
    });
  }

  if (!run.judge) {
    r2.push({
      code: 'no_judge',
      message: '未配置裁判：自动判定缺失，不能产出 trial（人工盲选也不能替代裁判）；如需自动结论请配置裁判后重跑。'
    });
  }

  if (!selectedId) {
    const selMsg = (env.selectionReason && env.selectionReason.message) || '未选出复选对象';
    r2.push({
      code: 'no_finalist',
      message: `无同方向复选对象：${selMsg}；本批止于快筛，不构成 trial，如需复选请按提示新建指定候选的完整批次。`
    });
  }
  const deepPairs = selectedId
    ? (run.pairs || []).filter(p => p && p.challengerCandidateId === selectedId && p.stage === 'deep' && pairTrack(run, p) === track)
    : [];
  if (selectedId && deepPairs.length === 0) {
    const screenMode = run.plan && run.plan.mode === 'screen';
    r2.push({
      code: 'no_deep_pairs',
      message: `该方向没有复选（多轮）配对${screenMode ? '（当前为快筛模式）' : ''}；无法给出 trial，需完整模式完成复选后再判定。`
    });
  }

  if (underReviewTracks && underReviewTracks.includes(track) && autoEval) {
    const ae = autoEval.tracks[track];
    const leaderTxt = ae && ae.leader ? `当前有效领先者「${candidateLabel(run, ae.leader)}」` : '当前无唯一有效领先者';
    r2.push({
      code: 'selection_under_review',
      message: `人审改变了 ${T} 快筛的入围排序：自动入围者「${candidateLabel(run, selectedId)}」按 effective 快筛在可判交集（${ae ? ae.intersectionSize : 0} 题）上不再唯一正领先（${leaderTxt}）；入围排序需复核，不能直接采信原自动入围，请人工复核或另建指定复选批次。`
    });
  }

  if (confirmedRisks.length > 0) {
    const desc = confirmedRisks
      .map(r => `「${RISK_TAG_META[r.tag] || r.tag}」${r.caseId} 第 ${r.turn} 轮「${r.quote}」`)
      .join('；');
    r2.push({
      code: 'confirmed_risk',
      message: `挑战者存在已人工确认的严重问题：${desc}。未达到两个独立情境的 hold，但一次确认即阻断 trial；请先修正后重新评测。`
    });
  }

  if (pendingOnly.length > 0) {
    const desc = pendingOnly
      .map(r => `「${RISK_TAG_META[r.tag] || r.tag}」${r.caseId} 第 ${r.turn} 轮`)
      .join('；');
    r2.push({
      code: 'pending_risks',
      message: `存在 ${pendingOnly.length} 条未核对的挑战者风险疑点：${desc}。需在已审卡片上核对确认/排除（未抽到卡的风险本批无法解除），再判定 trial。`
    });
  }

  if (ops.total > 0 && ops.reviewed === 0 && ops.skipped === ops.total) {
    r2.push({
      code: 'all_review_skipped',
      message: `揭榜前放弃了全部人工复核（${ops.skipped} 张卡全部跳过），没有有效人工票，不能产出 trial。`
    });
  }

  /* ---------- 规则 3：覆盖与人工票门槛 ---------- */
  const r3 = [];
  for (const stage of STAGES) {
    const c = cov[stage];
    if (!c.ok) {
      r3.push({
        code: `coverage_${track}_${stage}`,
        message: `${T} ${stage === 'screen' ? '快筛' : '复选'}有效已判覆盖 ${c.resolved}/${c.planned}（门槛至少 ${c.threshold} 题），证据不足；需补测/补足有效判定后再判定。`
      });
    }
  }
  if (votes.valid < 1) {
    r3.push({
      code: 'no_human_votes',
      message: `${T} 没有有效人工复核票（至少需要 1 张非跳过的人审票）；请完成人工盲评后揭榜，或另建含人工复核的批次。`
    });
  }

  if (r2.length > 0 || r3.length > 0) {
    const all = [...r2, ...r3];
    return {
      verdict: 'insufficient',
      label: verdictLabel('insufficient'),
      reasons: all,
      gaps: all.map(r => ({ code: r.code, message: r.message })),
      ...base
    };
  }

  /* ---------- 规则 4：trial ---------- */
  const eScreen = eView.screen;
  const eDeep = eView.deep;
  const winContexts = collectWinContexts(run, track, selectedId);
  const failReasons = [];
  const sNet = eScreen.net;
  const dNet = eDeep.net;
  if (sNet <= 0) {
    failReasons.push({
      code: 'screen_net_not_positive',
      message: `快筛 effective 净胜 ${fmtSigned(sNet)}（${eScreen.wins} 胜 ${eScreen.losses} 负），未大于 0`
    });
  }
  if (dNet < 0 && sNet > 0) {
    failReasons.push({
      code: 'stage_reversed',
      message: `阶段相反：快筛 effective 净胜 ${fmtSigned(sNet)}，复选 effective 净胜 ${fmtSigned(dNet)}（复选反向），不能推荐替换`
    });
  } else if (dNet <= 0) {
    failReasons.push({
      code: 'deep_net_not_positive',
      message: `复选 effective 净胜 ${fmtSigned(dNet)}（${eDeep.wins} 胜 ${eDeep.losses} 负），未大于 0`
    });
  }
  if (winContexts.size < 2) {
    failReasons.push({
      code: 'insufficient_independent_wins',
      message: `effective challenger_win 仅覆盖 ${winContexts.size} 个独立情境（需至少 2 个；同组短题只算一个情境）`
    });
  }
  if (eDeep.bothBad > 0) {
    failReasons.push({
      code: 'deep_both_bad',
      message: `复选 effective 存在 ${eDeep.bothBad} 题 both_bad（双差单列改进点，不等于现任合格），不能推荐替换`
    });
  }
  if (votes.loss > votes.win) {
    failReasons.push({
      code: 'human_votes_negative',
      message: `人审负票（${votes.loss}）多于胜票（${votes.win}），人工复核不支持替换`
    });
  }

  if (failReasons.length === 0) {
    return {
      verdict: 'trial',
      label: verdictLabel('trial'),
      reasons: [{
        code: 'trial_conditions_met',
        message: `快筛 effective 净胜 ${fmtSigned(sNet)}、复选 effective 净胜 ${fmtSigned(dNet)}；在 ${winContexts.size} 个独立情境取得 effective 胜场；复选无 both_bad；人审 ${votes.win} 胜 ${votes.loss} 负（有效 ${votes.valid} 票）；无已确认或待确认的挑战者风险。仅代表语言层值得小范围试用，不是自动替换。`
      }],
      gaps: [],
      ...base
    };
  }

  return {
    verdict: 'keep',
    label: verdictLabel('keep'),
    reasons: failReasons,
    gaps: [],
    ...base
  };
}

/**
 * 计算最终决策（纯函数；不写 run）。调用方（review.js reveal / risk 复核）把返回值写入 run.decision。
 *
 * 优先级（每条业务线独立）：
 *  1. hold：selectedFinalist 同类挑战者严重问题在 ≥2 个独立情境被 confirmed。
 *  2. insufficient：中止/熔断/control 失败/无裁判/无复选/未处置风险/人审推翻入围/全部跳过/confirmed 未达 hold。
 *  3. insufficient：effective 覆盖门槛（IM 快筛 6/8、IM 复选 3/4、RP 快筛 3/4、RP 复选 2/2）或本 track 无有效人审票。
 *  4. trial：effective 快筛净胜>0 且复选净胜>0；≥2 个独立情境 effective 胜场；复选 bothBad=0；
 *            本 track 人审负票不多于胜票；无 confirmed/pending 挑战者风险。
 *  5. keep：其余。
 *
 * @param {object} run
 * @param {{now?:()=>number}} [opts]
 * @returns {object} Decision
 */
export function computeDecision(run, { now = () => Date.now() } = {}) {
  const safeRun = run || {};
  const machine = buildSummaries(safeRun, { human: false });
  const effective = buildSummaries(safeRun, { human: true });
  const selectedId = selectedFinalistOf(safeRun);
  const selectionReason = (safeRun.plan && (safeRun.plan.selectionReason
    || (safeRun.plan.selection && safeRun.plan.selection.selectionReason))) || null;
  const selectionCode = selectionReason && selectionReason.code ? selectionReason.code : null;
  const refId = getReferenceCandidateId(safeRun);
  const coverage = computeCoverage(safeRun, effective, selectedId);
  const humanVotes = {
    im: tallyHumanVotes(safeRun, 'im', selectedId),
    rp: tallyHumanVotes(safeRun, 'rp', selectedId)
  };
  const ops = computeOps(safeRun, selectedId);

  const autoEval = selectionCode === 'auto' ? evaluateAutoSelection(safeRun, { human: true }) : null;
  const underReviewTracks = autoEval && autoEval.underReview && selectedId ? autoEval.governing.slice() : [];

  const warnings = [];
  if (underReviewTracks.length > 0) {
    warnings.push({
      code: 'SELECTION_UNDER_REVIEW',
      message: `人审改变了 ${underReviewTracks.map(t => t.toUpperCase()).join('、')} 快筛的入围排序：自动入围对象「${candidateLabel(safeRun, selectedId)}」按 effective 不再唯一正领先，入围排序需复核。`
    });
  }

  const env = {
    machine, effective, coverage, humanVotes, ops, selectedId, refId,
    selectionReason, selectionCode, autoEval, underReviewTracks
  };
  const byTrack = {
    im: buildTrackDecision(safeRun, 'im', env),
    rp: buildTrackDecision(safeRun, 'rp', env)
  };

  return {
    version: POLICY_VERSION,
    generatedAt: new Date(now()).toISOString(),
    selectedFinalist: selectedId,
    selection: selectionReason,
    machine,
    effective,
    coverage,
    byTrack,
    evidenceRefs: [...byTrack.im.evidenceRefs, ...byTrack.rp.evidenceRefs],
    pendingRisks: [...byTrack.im.pendingRisks, ...byTrack.rp.pendingRisks],
    confirmedRisks: [...byTrack.im.confirmedRisks, ...byTrack.rp.confirmedRisks],
    referenceRisks: [...byTrack.im.referenceRisks, ...byTrack.rp.referenceRisks],
    humanVotes,
    ops,
    warnings
  };
}

export const decisionPolicy = {
  version: POLICY_VERSION,
  thresholds: THRESHOLDS,
  statusKeys: SUMMARY_STATUS_KEYS,
  riskTags: RISK_TAGS
};

export default {
  SUMMARY_STATUS_KEYS, THRESHOLDS, verdictLabel, trackCaseIds, independentContextKey,
  getReferenceCandidateId, getChallengerCandidates, humanVoteForPair, effectiveStatusForPair,
  isCircuitOpen, buildSummaries, selectFinalist, computeDecision
};
