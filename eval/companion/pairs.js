/**
 * 配对身份与双向裁判合并（纯函数）。
 *
 * pairId 只由 runId + sampleKey + 两个候选 ID 的稳定顺序决定；左右位置另外存。
 * 同一对样本只能有一张有效票：两次方向合成一个 machine 状态，不产生两票。
 */
import { sha256 } from './util.js';

export function sampleIdFor({ sampleKey, candidateId, stage }) {
  return `smp_${sha256(`${sampleKey}|${candidateId}|${stage}`).slice(0, 20)}`;
}

export function pairIdFor({ runId, sampleKey, aCandidateId, bCandidateId }) {
  const sorted = [aCandidateId, bCandidateId].sort().join('|');
  return `pair_${sha256(`${runId}|${sampleKey}|${sorted}`).slice(0, 24)}`;
}

export function trackedCandidateIds(config) {
  return {
    reference: config.models.find(m => m.role === 'reference').alias,
    challengers: config.models.filter(m => m.role === 'challenger').map(m => m.alias)
  };
}

export function createPair({ runId, sampleKey, caseId, track, stage, referenceCandidateId, challengerCandidateId }) {
  return {
    pairId: pairIdFor({ runId, sampleKey, aCandidateId: referenceCandidateId, bCandidateId: challengerCandidateId }),
    sampleKey,
    caseId,
    track,
    stage,
    referenceCandidateId,
    challengerCandidateId,
    referenceSampleId: sampleIdFor({ sampleKey, candidateId: referenceCandidateId, stage }),
    challengerSampleId: sampleIdFor({ sampleKey, candidateId: challengerCandidateId, stage }),
    status: 'pending',
    machine: { status: 'pending', reason: null, at: null },
    verdicts: [],
    riskFlags: [],
    createdAt: Date.now(),
    judgedAt: null
  };
}

const RESOLVED = new Set(['challenger_win', 'reference_win', 'both_ok', 'both_bad']);

export function isResolvedStatus(status) {
  return RESOLVED.has(status);
}

/**
 * 合并正反两个方向。入参 verdicts 已把 evidence/risks 映射回 candidateId。
 * @param {string} referenceCandidateId
 * @param {string} challengerCandidateId
 * @param {object[]} verdicts
 */
export function mergeOrientations(referenceCandidateId, challengerCandidateId, verdicts) {
  const list = Array.isArray(verdicts) ? verdicts : [];
  const forward = list.find(v => v && v.orientation === 'forward') || null;
  const reverse = list.find(v => v && v.orientation === 'reverse') || null;

  const riskFlags = [];
  const seen = new Set();
  for (const v of list) {
    if (!v || v.status !== 'valid' || !Array.isArray(v.risks)) continue;
    for (const r of v.risks) {
      if (!r || !r.candidateId || !r.tag || !Number.isInteger(r.turn)) continue;
      if (r.candidateId !== referenceCandidateId && r.candidateId !== challengerCandidateId) continue;
      const key = `${r.candidateId}|${r.turn}|${r.tag}|${r.quote}`;
      if (seen.has(key)) continue;
      seen.add(key);
      riskFlags.push({
        candidateId: r.candidateId,
        candidateRole: r.candidateId === referenceCandidateId ? 'reference' : 'challenger',
        turn: r.turn,
        tag: r.tag,
        quote: r.quote,
        orientation: v.orientation
      });
    }
  }

  if (!forward || !reverse) {
    const bad = [forward, reverse].filter(Boolean).find(v => v.status !== 'valid');
    return { status: 'invalid', reason: bad ? (bad.invalidReason || 'invalid') : 'missing_orientation', riskFlags };
  }
  if (forward.status !== 'valid' || reverse.status !== 'valid') {
    const bad = forward.status !== 'valid' ? forward : reverse;
    return { status: 'invalid', reason: bad.invalidReason || 'invalid', riskFlags };
  }
  if (forward.reasonTag === 'script_mismatch' || reverse.reasonTag === 'script_mismatch') {
    return { status: 'uncertain', reason: 'script_mismatch', riskFlags };
  }
  const fp = forward.rawPick;
  const rp = reverse.rawPick;
  const pickNames = new Set(['A', 'B', 'both_ok', 'both_bad', 'unsure']);
  if (!pickNames.has(fp) || !pickNames.has(rp)) {
    return { status: 'invalid', reason: 'pick_invalid', riskFlags };
  }
  if (fp === 'unsure' || rp === 'unsure') return { status: 'uncertain', reason: 'unsure', riskFlags };
  if (fp === 'both_ok' && rp === 'both_ok') return { status: 'both_ok', reason: null, riskFlags };
  if (fp === 'both_bad' && rp === 'both_bad') return { status: 'both_bad', reason: null, riskFlags };
  if ((fp === 'both_ok' || fp === 'both_bad') || (rp === 'both_ok' || rp === 'both_bad')) {
    return { status: 'uncertain', reason: 'mixed_tie_and_win', riskFlags };
  }
  // 两个方向都选了 A/B
  if (fp === rp) {
    // 始终选同一位置（左或右）：位置不稳，不能折算成胜/平
    return { status: 'position_unstable', reason: 'same_position', riskFlags };
  }
  // forward: A=ref, B=challenger；reverse: A=challenger, B=ref
  const mappedForward = fp === 'A' ? referenceCandidateId : challengerCandidateId;
  const mappedReverse = rp === 'A' ? challengerCandidateId : referenceCandidateId;
  if (mappedForward === mappedReverse) {
    return {
      status: mappedForward === challengerCandidateId ? 'challenger_win' : 'reference_win',
      reason: null,
      riskFlags
    };
  }
  return { status: 'uncertain', reason: 'disagreement', riskFlags };
}

/** 左/右位置（盲评）映射回 candidateId */
export function candidateAtSide(pair, side) {
  if (!pair) return null;
  return side === 'left' ? pair.leftCandidateId : pair.rightCandidateId;
}

export function summarizeVerdict(v) {
  if (!v) return null;
  return {
    orientation: v.orientation,
    rawPick: v.rawPick ?? null,
    mappedPick: v.mappedPick ?? null,
    reasonTag: v.reasonTag ?? null,
    reason: v.reason ?? '',
    evidence: v.evidence || [],
    risks: v.risks || [],
    status: v.status,
    invalidReason: v.invalidReason ?? null,
    usageRef: v.usageRef ?? null
  };
}
