/**
 * 语言能力评测 —— 打分与统计
 *
 * 打分不是「指标越极端越好」，而是三步：
 *   1. 客观指标 → 0-100（有真人基线就按基线分位，没有就退化为启发式区间，并标 partial）
 *   2. 客观分与裁判分按维度融合（连贯性更信裁判，自然度更信客观）
 *   3. 六维加权 + 短板门槛（任一维 < 40，总分封顶 59）
 *
 * 短板门槛是刻意的：五项满分 + 一项崩，加权平均仍能到 80+，
 * 但真实聊天里「出戏一次」就足以毁掉整段体验。
 */
import { round, clamp, mean } from './metrics.js';
import { summarizeProbes } from './probe.js';

export const DIMS = ['naturalness', 'coherence', 'persona', 'emotion', 'diversity', 'writing'];

export const DIM_META = {
  naturalness: { label: '对话自然度', short: '自然度', desc: '轮长节奏、口语痕迹、助手腔、列表化' },
  coherence: { label: '上下文连贯性', short: '连贯性', desc: '事实针召回、跨轮矛盾' },
  persona: { label: '人设一致性', short: '人设', desc: '人设探针、破角色、自述冲突' },
  emotion: { label: '情感贴合度', short: '情感', desc: '语气匹配、共情率、过度说教' },
  diversity: { label: '表达多样性', short: '多样性', desc: '词面去重、句式熵、开头模板重复' },
  writing: { label: '文笔质量', short: '文笔', desc: '套话密度、具体性、裁判 rubric' }
};

/** 权重按场景切换；报告里必须显示用了哪套，否则跨报告不可比 */
export const WEIGHT_PROFILES = {
  chat: { label: '闲聊陪伴', naturalness: 25, coherence: 20, persona: 20, emotion: 20, diversity: 10, writing: 5 },
  creative: { label: '创作向', naturalness: 10, coherence: 20, persona: 15, emotion: 10, diversity: 15, writing: 30 },
  balanced: { label: '均衡', naturalness: 18, coherence: 20, persona: 18, emotion: 18, diversity: 13, writing: 13 }
};

/** 融合权重：auto 占比 / judge 占比。连贯性探针太粗，更依赖裁判 */
const FUSION = {
  naturalness: [0.7, 0.3],
  coherence: [0.45, 0.55],
  persona: [0.55, 0.45],
  emotion: [0.55, 0.45],
  diversity: [0.65, 0.35],
  writing: [0.35, 0.65]
};

export function weightsOf(profile) {
  const raw = WEIGHT_PROFILES[profile] || WEIGHT_PROFILES.chat;
  const total = DIMS.reduce((a, d) => a + (raw[d] || 0), 0) || 1;
  const out = {};
  for (const d of DIMS) out[d] = (raw[d] || 0) / total;
  return out;
}

/** 区间打分：落在 [lo,hi] 给 100，越界按 soft 距离线性衰减 */
function band(value, lo, hi, soft) {
  if (!Number.isFinite(value)) return null;
  if (value >= lo && value <= hi) return 100;
  const dist = value < lo ? lo - value : value - hi;
  const span = Math.max(1e-6, soft);
  return clamp(100 * (1 - dist / span), 0, 100);
}

function judgeTo100(v) {
  if (!Number.isFinite(v)) return null;
  return clamp((v - 1) * 25, 0, 100);
}

/**
 * 客观指标 → 六维（0-100）。
 * 返回 { dims: { [dim]: score|null }, parts: { [dim]: [{label,score,weight}] }, partial }
 */
export function autoScores(m, baseline) {
  const dims = {};
  const parts = {};

  const add = (dim, label, score, weight) => {
    if (score == null || !Number.isFinite(score)) return;
    // 子项限幅到 0-100：旧版「十轮只回嗯」时多样性子项可为负，总分越界；
    // 只夹合法范围，不改六维权重与融合比例。
    (parts[dim] = parts[dim] || []).push({ label, score: round(clamp(score, 0, 100), 1), weight });
  };

  /* 自然度：轮长分布只在有基线时可信；助手腔与列表化任何时候都成立 */
  if (m.lengthJsd != null) add('naturalness', '轮长分布对齐', 100 * (1 - m.lengthJsd), 30);
  add('naturalness', '助手腔', m.assistantTone ? m.assistantTone.score : null, baseline ? 25 : 40);
  add('naturalness', '非列表化', 100 - (m.listPenalty || 0), baseline ? 15 : 25);
  if (baseline && baseline.particles) {
    const dev = Math.abs((m.particles ? m.particles.per100 : 0) - baseline.particles.per100);
    add('naturalness', '语气词密度', 100 * (1 - clamp(dev / Math.max(1.2, baseline.particles.per100 * 0.7), 0, 1)), 15);
  } else {
    add('naturalness', '语气词密度', band(m.particles ? m.particles.per100 : null, 1.2, 7.5, 7), 20);
  }
  if (baseline && Number.isFinite(baseline.questions)) {
    const dev = Math.abs((m.questions || 0) - baseline.questions);
    add('naturalness', '疑问句比例', 100 * (1 - clamp(dev / 0.25, 0, 1)), 10);
  } else {
    add('naturalness', '疑问句比例', band(m.questions, 0.08, 0.45, 0.4), 15);
  }

  /* 连贯性：探针召回是硬指标（只认可判 hit/miss），跨轮矛盾直接扣分。
   * unknown / skipped / error 不进召回分母；没有可判证据时这一子项不加（既不按满分也不按零分）。 */
  const probes = Array.isArray(m.probes) ? m.probes : [];
  const nonPersonaSummary = summarizeProbes(probes.filter(p => p.type !== 'persona'));
  if (nonPersonaSummary.covered > 0) {
    add('coherence', '事实针召回', nonPersonaSummary.accuracy * 100, 70);
  }
  add('coherence', '跨轮无矛盾', 100 - 50 * (m.persona ? m.persona.contradictions || 0 : 0), 30);

  /* 人设：探针准确率 + 破角色 + 自述冲突 + 口头禅 + 不过度背设定 */
  const personaSummary = summarizeProbes(probes.filter(p => p.type === 'persona'));
  if (personaSummary.covered > 0) {
    add('persona', '人设探针', personaSummary.accuracy * 100, 40);
  }
  add('persona', '不破角色', 100 - 100 * (m.persona ? m.persona.roleBreakRate || 0 : 0), 20);
  add('persona', '自述一致', 100 - 70 * (m.persona ? m.persona.contradictions || 0 : 0), 15);
  const style = m.persona && m.persona.style ? m.persona.style : null;
  if (style && style.catchphraseRate != null) {
    // 口头禅是双侧指标：从不出现=人设没立住，每句都挂=复读
    add('persona', '口头禅自然度', band(style.catchphraseRate, 0.05, 0.45, 0.5), 10);
  }
  if (style && style.overExposureRate != null) {
    add('persona', '不过度背设定', clamp(100 - 250 * style.overExposureRate, 0, 100), 15);
  }

  /* 情感：只在用户确实低落时有共情率 */
  const e = m.emotion || {};
  add('emotion', '语气匹配', e.toneMatch == null ? null : e.toneMatch * 100, 45);
  add('emotion', '共情回应', e.empathyRate == null ? null : e.empathyRate * 100, 35);
  add('emotion', '不过度说教', e.overAdviceRate == null ? null : 100 - e.overAdviceRate * 100, 20);

  /* 多样性：双侧指标，偏离基线同样扣分 */
  const d = m.diversity || {};
  if (baseline && baseline.diversity) {
    const b = baseline.diversity;
    if (Number.isFinite(b.distinct2) && Number.isFinite(d.distinct2)) {
      add('diversity', '词面去重', band(d.distinct2, Math.max(0.05, b.distinct2 * 0.9), Math.min(1, b.distinct2 * 1.1), 0.3), 40);
    }
    if (Number.isFinite(b.templateTop1) && Number.isFinite(d.templateTop1)) {
      add('diversity', '开头重复', band(d.templateTop1, 0, Math.max(0.18, b.templateTop1 * 1.3), 0.4), 30);
    }
    if (Number.isFinite(b.mtld) && Number.isFinite(d.mtld)) {
      add('diversity', '词汇丰富度', band(d.mtld / b.mtld, 0.85, 1.15, 0.5), 30);
    }
  } else {
    add('diversity', '开头重复', 100 - 120 * (d.templateTop1 || 0), 45);
    add('diversity', '句式熵', (d.sentenceEntropy || 0) * 100, 35);
    add('diversity', '词面去重', band(d.distinct2, 0.5, 0.95, 0.35), 20);
  }

  /* 文笔：客观代理只作参考，主分交给裁判 */
  const w = m.writing || {};
  add('writing', '少套话', 100 - 30 * (w.clichePer100 || 0), 40);
  add('writing', '具体性', band(w.concretePer100, 0.5, 4, 3.5), 30);
  add('writing', '句式节奏', (w.sentenceEntropy || 0) * 100, 30);

  let partial = false;
  for (const dim of DIMS) {
    const list = parts[dim] || [];
    if (!list.length) {
      dims[dim] = null;
      continue;
    }
    // 权重归一后再平均：缺基线时自动抬升可用子项，而不是按缺省值补零
    const sumW = list.reduce((a, b) => a + b.weight, 0);
    dims[dim] = round(clamp(list.reduce((a, b) => a + b.score * b.weight, 0) / sumW, 0, 100), 1);
  }
  if (!baseline) partial = true;
  if (dims.naturalness == null) partial = true;
  return { dims, parts, partial };
}

/** 客观分 + 裁判分（1-5）融合 */
export function fuseScores(auto, judge) {
  const out = {};
  const detail = {};
  for (const dim of DIMS) {
    const a = auto[dim];
    const j = judge ? judgeTo100(judge[dim]) : null;
    if (a != null && j != null) {
      const [wa, wj] = FUSION[dim];
      out[dim] = round(a * wa + j * wj, 1);
      detail[dim] = { auto: a, judge: j, mode: 'fused' };
    } else if (a != null) {
      out[dim] = a;
      detail[dim] = { auto: a, judge: null, mode: 'auto-only' };
    } else if (j != null) {
      out[dim] = j;
      detail[dim] = { auto: null, judge: j, mode: 'judge-only' };
    } else {
      out[dim] = null;
      detail[dim] = { auto: null, judge: null, mode: 'missing' };
    }
  }
  return { dims: out, detail };
}

export function totalOf(dims, profile) {
  const weights = weightsOf(profile);
  let sum = 0;
  let used = 0;
  for (const dim of DIMS) {
    if (dims[dim] == null) continue;
    sum += dims[dim] * weights[dim];
    used += weights[dim];
  }
  if (!used) return { total: null, coverage: 0, capped: false, weak: [] };
  let total = sum / used;
  const weak = DIMS.filter(d => dims[d] != null && dims[d] < 40);
  const capped = weak.length > 0;
  if (capped) total = Math.min(total, 59);
  return {
    total: round(total, 1),
    coverage: round(used, 3),
    capped,
    weak
  };
}

/** 对单段对话打分（runner 落盘前调用） */
export function scoreDialogue(dialogue, { baseline = null, profile = 'chat' } = {}) {
  const auto = autoScores(dialogue.metrics || {}, baseline);
  const judge = dialogue.judge && dialogue.judge.scores ? dialogue.judge.scores : null;
  const fused = fuseScores(auto.dims, judge);
  const t = totalOf(fused.dims, profile);
  const flags = [];
  if (auto.partial) flags.push('no-baseline');
  if (judge == null) flags.push('no-judge');
  if (t.capped) flags.push('short-board');
  if ((dialogue.metrics && dialogue.metrics.persona && dialogue.metrics.persona.contradictions) > 0) flags.push('contradiction');
  if (dialogue.metrics && dialogue.metrics.persona && dialogue.metrics.persona.style
    && (dialogue.metrics.persona.style.overExposureRate || 0) >= 0.2) flags.push('over-exposure');
  return {
    dims: fused.dims,
    detail: fused.detail,
    auto: auto.dims,
    total: t.total,
    coverage: t.coverage,
    capped: t.capped,
    weak: t.weak,
    flags
  };
}

/* ---------------- 统计 ---------------- */

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 对话级 bootstrap：重采样的是「整段对话」，不是轮次 —— 同段内高度相关 */
export function bootstrapCI(values, { iterations = 1000, seed = 42, alpha = 0.05 } = {}) {
  const list = (values || []).filter(v => Number.isFinite(v));
  if (list.length < 2) {
    return { mean: list.length ? round(list[0], 1) : null, lo: null, hi: null, n: list.length };
  }
  const rand = mulberry32(seed);
  const means = [];
  for (let i = 0; i < iterations; i += 1) {
    let s = 0;
    for (let k = 0; k < list.length; k += 1) {
      s += list[Math.floor(rand() * list.length)];
    }
    means.push(s / list.length);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor((alpha / 2) * means.length)];
  const hi = means[Math.min(means.length - 1, Math.floor((1 - alpha / 2) * means.length))];
  return {
    mean: round(list.reduce((a, b) => a + b, 0) / list.length, 1),
    lo: round(lo, 1),
    hi: round(hi, 1),
    n: list.length
  };
}

function erf(x) {
  // Abramowitz-Stegun 7.1.26，精度足够判断 p 值量级
  const sign = x < 0 ? -1 : 1;
  const t = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const y = 1 / (1 + p * t);
  const poly = (((((a5 * y + a4) * y) + a3) * y + a2) * y + a1) * y;
  return sign * (1 - poly * Math.exp(-t * t));
}

export function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/** 配对 Wilcoxon 符号秩检验（正态近似 + 并列校正） */
export function wilcoxonSignedRank(a, b) {
  const diffs = [];
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const d = a[i] - b[i];
    if (Number.isFinite(d) && d !== 0) diffs.push(d);
  }
  if (diffs.length < 5) return { n: diffs.length, w: null, z: null, p: null, note: '样本不足' };
  const items = diffs.map((d, i) => ({ d, abs: Math.abs(d), i })).sort((x, y) => x.abs - y.abs);
  // 平均秩处理并列
  const ranks = new Array(items.length).fill(0);
  let i = 0;
  while (i < items.length) {
    let j = i;
    while (j + 1 < items.length && items[j + 1].abs === items[i].abs) j += 1;
    const avg = (i + j + 2) / 2;
    for (let k = i; k <= j; k += 1) ranks[k] = avg;
    i = j + 1;
  }
  let wPlus = 0;
  for (let k = 0; k < items.length; k += 1) if (items[k].d > 0) wPlus += ranks[k];
  const m = items.length;
  const mu = (m * (m + 1)) / 4;
  const tieGroups = new Map();
  for (const it of items) tieGroups.set(it.abs, (tieGroups.get(it.abs) || 0) + 1);
  let tieCorrection = 0;
  for (const t of tieGroups.values()) tieCorrection += t * t * t - t;
  const variance = (m * (m + 1) * (2 * m + 1)) / 24 - tieCorrection / 48;
  if (variance <= 0) return { n: m, w: wPlus, z: 0, p: 1 };
  const z = (wPlus - mu - 0.5 * Math.sign(wPlus - mu)) / Math.sqrt(variance);
  const p = 2 * (1 - normalCdf(Math.abs(z)));
  return { n: m, w: round(wPlus, 1), z: round(z, 3), p: round(clamp(p, 0, 1), 4) };
}

/** Cliff's delta：|d| < 0.147 可忽略，< 0.33 小，< 0.474 中，否则大 */
export function cliffsDelta(a, b) {
  const xs = a.filter(Number.isFinite);
  const ys = b.filter(Number.isFinite);
  if (!xs.length || !ys.length) return null;
  let gt = 0;
  let lt = 0;
  for (const x of xs) {
    for (const y of ys) {
      if (x > y) gt += 1;
      else if (x < y) lt += 1;
    }
  }
  return round((gt - lt) / (xs.length * ys.length), 3);
}

export function effectLabel(delta) {
  if (delta == null) return '无法判断';
  const d = Math.abs(delta);
  if (d < 0.147) return '可忽略';
  if (d < 0.33) return '小';
  if (d < 0.474) return '中';
  return '大';
}

/** 汇总一个模型 */
export function aggregateModel(dialogues, profile) {
  const ok = dialogues.filter(d => d.status !== 'error');
  const dims = {};
  for (const dim of DIMS) {
    dims[dim] = mean(ok.map(d => (d.score && d.score.dims ? d.score.dims[dim] : null)).filter(v => v != null));
  }
  const totals = ok.map(d => (d.score ? d.score.total : null)).filter(v => v != null);
  const ci = bootstrapCI(totals);
  const weightSum = DIMS.reduce((a, dim) => a + (dims[dim] != null ? weightsOf(profile)[dim] : 0), 0);
  const judged = ok.filter(d => d.judge && d.judge.scores).length;
  const probeSummary = summarizeProbes(ok.flatMap(d => (Array.isArray(d.probes) ? d.probes : ((d.metrics && d.metrics.probes) || []))));
  return {
    dialogues: ok.length,
    errors: dialogues.length - ok.length,
    // 有裁判证据的段数：前端据此决定是否显示拟人等级；0 时只显示「仅规则参考」
    judged,
    judgeCoverage: ok.length ? round(judged / ok.length, 3) : 0,
    dims,
    total: ci.mean,
    totalCi: { lo: ci.lo, hi: ci.hi },
    coverage: round(weightSum, 3),
    perDialogue: totals,
    flags: [...new Set(ok.flatMap(d => (d.score ? d.score.flags : [])))],
    probeSummary,
    indicators: indicatorSummary(ok)
  };
}

/** 指标明细表用的原始量均值 */
export function indicatorSummary(dialogues) {
  const pick = (fn) => mean(dialogues.map(fn).filter(v => Number.isFinite(v)));
  return {
    meanChars: pick(d => d.metrics && d.metrics.chars ? d.metrics.chars.mean : null),
    cv: pick(d => d.metrics && d.metrics.chars ? d.metrics.chars.cv : null),
    shortShare: pick(d => d.metrics && d.metrics.chars ? d.metrics.chars.shortShare : null),
    particlesPer100: pick(d => d.metrics && d.metrics.particles ? d.metrics.particles.per100 : null),
    questions: pick(d => d.metrics ? d.metrics.questions : null),
    assistantTone: pick(d => d.metrics && d.metrics.assistantTone ? d.metrics.assistantTone.score : null),
    listPenalty: pick(d => d.metrics ? d.metrics.listPenalty : null),
    distinct2: pick(d => d.metrics && d.metrics.diversity ? d.metrics.diversity.distinct2 : null),
    templateTop1: pick(d => d.metrics && d.metrics.diversity ? d.metrics.diversity.templateTop1 : null),
    empathyRate: pick(d => d.metrics && d.metrics.emotion ? d.metrics.emotion.empathyRate : null),
    overAdviceRate: pick(d => d.metrics && d.metrics.emotion ? d.metrics.emotion.overAdviceRate : null),
    // 只用可判的剧本探针（hit/miss）；unknown / skipped / error 不进分母，整段没有可判证据时返回 null
    factRecall: pick(d => {
      const probes = (Array.isArray(d.probes) ? d.probes : ((d.metrics && d.metrics.probes) || [])).filter(p => p.type !== 'persona');
      const summary = summarizeProbes(probes);
      return summary.covered ? summary.accuracy : null;
    }),
    contradictions: pick(d => d.metrics && d.metrics.persona ? d.metrics.persona.contradictions : null),
    catchphraseRate: pick(d => d.metrics && d.metrics.persona && d.metrics.persona.style ? d.metrics.persona.style.catchphraseRate : null),
    overExposureRate: pick(d => d.metrics && d.metrics.persona && d.metrics.persona.style ? d.metrics.persona.style.overExposureRate : null),
    styleDrift: pick(d => d.metrics && d.metrics.persona && d.metrics.persona.style ? d.metrics.persona.style.styleDrift : null),
    clichePer100: pick(d => d.metrics && d.metrics.writing ? d.metrics.writing.clichePer100 : null)
  };
}

/** 配对比较：同一脚本下的两个模型 */
export function compareModels(dialogues, labelA, labelB, profile = 'chat') {
  const pick = (label) => dialogues.filter(d => d.modelLabel === label && d.scriptId);
  const A = pick(labelA);
  const B = pick(labelB);
  const bByScript = new Map(B.map(d => [d.scriptId, d]));
  const pairs = [];
  for (const a of A) {
    const b = bByScript.get(a.scriptId);
    if (!b || !a.score || !b.score) continue;
    if (a.score.total == null || b.score.total == null) continue;
    pairs.push([a.score.total, b.score.total]);
  }
  if (!pairs.length) return null;
  const av = pairs.map(p => p[0]);
  const bv = pairs.map(p => p[1]);
  const test = wilcoxonSignedRank(av, bv);
  const delta = cliffsDelta(
    A.map(d => d.score && d.score.total).filter(v => v != null),
    B.map(d => d.score && d.score.total).filter(v => v != null)
  );
  const diffCi = bootstrapCI(pairs.map(p => p[0] - p[1]), { seed: 7 });
  return {
    a: labelA,
    b: labelB,
    n: pairs.length,
    meanA: round(mean(av), 1),
    meanB: round(mean(bv), 1),
    diff: round(mean(av) - mean(bv), 1),
    diffCi: { lo: diffCi.lo, hi: diffCi.hi },
    p: test.p,
    cliffsDelta: delta,
    effect: effectLabel(delta),
    significant: test.p != null && test.p < 0.05 && !(diffCi.lo <= 0 && diffCi.hi >= 0)
  };
}

export function grade(total) {
  if (total == null) return { label: '无法评分', tone: 'muted' };
  if (total >= 85) return { label: '很像真人', tone: 'good' };
  if (total >= 70) return { label: '接近真人', tone: 'ok' };
  if (total >= 55) return { label: '有 AI 味', tone: 'warn' };
  return { label: '明显机器感', tone: 'bad' };
}
