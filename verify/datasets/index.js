/**
 * 题库装配
 *
 * 分两层：
 *   1. 基础题（math / instruction / code，比例约 50% / 25% / 25%）—— 数量由 capabilityCount 决定，
 *      顺序只由 (数量, seed) 决定，基线对照依赖这一点做逐题对齐。
 *   2. 专项题（糖果题 / 鹈鹕 SVG）—— **默认不跑，页面勾选后才追加**，追加在基础题之后，
 *      不影响基础题的对齐。专项题贵且主观，日常检测不需要。
 *
 * 数量与 seed 固定即可复现同一套题（基线对照依赖这一点）。
 */
import { makeRng, shuffle } from './rng.js';
import { generateMathQuestions } from './math.js';
import { generateInstructionQuestions } from './instruction.js';
import { generateCodeQuestions } from './code.js';
import { generateCandyQuestions } from './reasoning.js';
import { generateVisualQuestions } from './visual.js';

/** 可勾选的专项题：id / 展示名 / 题数 / 预估消耗 / 说明 */
export const EXTRA_SUITES = {
  candy: {
    id: 'candy',
    label: '糖果题',
    count: 2,
    tokens: 3000,
    ms: 40000,
    hint: '同组数量出两道变体（可挑形状 / 禁止挑选），两道都对才算真读题'
  },
  visual: {
    id: 'visual',
    label: '鹈鹕骑自行车',
    count: 1,
    tokens: 6000,
    ms: 30000,
    hint: '生成 SVG 动画，程序查结构分，画得好不好要人看'
  }
};

function truthy(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

/** 把前端传来的勾选状态归一化成 { candy:boolean, visual:boolean } */
export function normalizeExtras(input) {
  const e = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const id of Object.keys(EXTRA_SUITES)) out[id] = truthy(e[id]);
  return out;
}

/** 勾选的专项题一共多少道（用于预算与预估） */
export function extraQuestionCount(input) {
  const e = normalizeExtras(input);
  return Object.keys(EXTRA_SUITES).reduce(
    (n, id) => n + (e[id] ? EXTRA_SUITES[id].count : 0),
    0
  );
}

/** 基础题：只用 math / instruction / code，顺序可复现 */
export function generateBaseQuestions(total, rng) {
  const n = Math.max(1, Math.min(60, Math.round(Number(total) || 12)));
  const codeCount = Math.max(1, Math.round(n * 0.25));
  const instructionCount = Math.max(1, Math.round(n * 0.25));
  const mathCount = Math.max(1, n - codeCount - instructionCount);

  const list = [
    ...generateMathQuestions(mathCount, rng),
    ...generateInstructionQuestions(instructionCount, rng),
    ...generateCodeQuestions(codeCount, rng)
  ];
  return shuffle(rng, list).slice(0, n);
}

/**
 * 只生成勾选的专项题（不含基础题）。
 * 独立用 seed 起一条随机流，这样「基础题 + 专项题」分两步生成和一次性生成结果一致。
 */
export function generateExtraQuestions(input, seed) {
  const e = normalizeExtras(input);
  const rng = makeRng(seed);
  const list = [];
  if (e.candy) list.push(...generateCandyQuestions(EXTRA_SUITES.candy.count, rng));
  if (e.visual) list.push(...generateVisualQuestions(EXTRA_SUITES.visual.count, rng));
  return list;
}

/**
 * @param {number} count 基础题数量
 * @param {{seed?:string|number, extras?:object}} opts extras = { candy:boolean, visual:boolean }
 */
export function generateQuestionSet(count = 12, opts = {}) {
  const n = Number(count);
  const total = Math.max(1, Math.min(60, Number.isFinite(n) ? Math.round(n) : 12));
  const rng = makeRng(opts.seed);

  const list = generateBaseQuestions(total, rng);

  // 专项题追加在基础题之后：基础题的顺序不受勾选影响，基线才能逐题对齐。
  list.push(...generateExtraQuestions(opts.extras, opts.seed));

  return list;
}

/** 报告里不能存函数，序列化前剥掉 check */
export function serializeQuestion(q) {
  return {
    id: q.id,
    type: q.type,
    label: q.label,
    prompt: q.prompt,
    expected: q.expected == null ? undefined : q.expected,
    cases: q.cases || undefined
  };
}
