/**
 * 真人基线画像
 *
 * 为什么必须让用户自己导入：没有任何公开语料能代表「你这个产品里的真人聊天」。
 * 用别人的语料当基线，分数看似有了绝对值，实际是把别人的说话习惯当成真理。
 * 所以这里只负责把一段文本算成画像，未导入时所有分布型指标返回 null（报告标「未校准」）。
 */
import {
  lengthProfile,
  turnShape,
  particleStats,
  questionRatio,
  diversityStats,
  writingStats,
  disfluencyStats,
  turnLength,
  normalizeText,
  segmenterAvailable
} from './metrics.js';

export const MIN_BASELINE_TURNS = 20;

/** 去掉常见的对话导出前缀：「A:」「我：」「用户：」 */
function stripSpeaker(line) {
  return line.replace(/^\s*(?:[A-Za-z]{1,2}|我|他|她|用户|对方|assistant|user|human)\s*[:：]\s*/i, '');
}

export function splitTurns(text) {
  return String(text || '')
    .split(/\r?\n+/)
    .map(s => stripSpeaker(normalizeText(s)))
    .filter(s => s && !/^[-=*#]{3,}$/.test(s));
}

export function computeBaseline(text, { kind = 'imported', label = '' } = {}) {
  const turns = splitTurns(text);
  if (turns.length < MIN_BASELINE_TURNS) {
    const err = new Error(`基线至少需要 ${MIN_BASELINE_TURNS} 条发言，当前只有 ${turns.length} 条`);
    err.code = 'BASELINE_TOO_SMALL';
    throw err;
  }
  const lengths = turns.map(turnLength);
  const shape = turnShape(lengths);
  const diversity = diversityStats(turns);
  const particles = particleStats(turns);

  return {
    kind,
    label: label || '导入的真人聊天样本',
    createdAt: Date.now(),
    turnCount: turns.length,
    chars: shape,
    lengthProfile: lengthProfile(lengths),
    particles,
    questions: questionRatio(turns),
    diversity: {
      distinct1: diversity.distinct1,
      distinct2: diversity.distinct2,
      templateTop1: diversity.templateTop1,
      sentenceEntropy: diversity.sentenceEntropy,
      mtld: diversity.mtld
    },
    disfluency: disfluencyStats(turns),
    writing: writingStats(turns),
    method: {
      segmenter: segmenterAvailable() ? 'Intl.Segmenter(zh)' : 'char-fallback',
      source: kind
    }
  };
}

/** 给页面用的摘要，不下发全量画像 */
export function baselineSummary(baseline) {
  if (!baseline) return null;
  return {
    label: baseline.label,
    kind: baseline.kind,
    createdAt: baseline.createdAt,
    turnCount: baseline.turnCount,
    meanChars: baseline.chars ? baseline.chars.mean : null,
    cv: baseline.chars ? baseline.chars.cv : null,
    shortShare: baseline.chars ? baseline.chars.shortShare : null,
    questions: baseline.questions,
    particlesPer100: baseline.particles ? baseline.particles.per100 : null,
    distinct2: baseline.diversity ? baseline.diversity.distinct2 : null
  };
}
