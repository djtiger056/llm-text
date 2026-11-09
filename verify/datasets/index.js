/**
 * 题库装配
 *
 * 常规题：数学 / 指令 / 代码，比例约 50% / 25% / 25%。
 * 降智检测专属题（题量够时才加）：
 *   - 糖果题 ×2（可挑形状 / 禁止挑形状，同一组数量，答案不同）
 *   - 鹈鹕骑自行车 SVG ×1
 *
 * 数量与 seed 固定即可复现同一套题（基线对照依赖这一点）。
 */
import { makeRng, shuffle } from './rng.js';
import { generateMathQuestions } from './math.js';
import { generateInstructionQuestions } from './instruction.js';
import { generateCodeQuestions } from './code.js';
import { generateCandyQuestions } from './reasoning.js';
import { generateVisualQuestions } from './visual.js';

export function generateQuestionSet(count = 12, opts = {}) {
  const n = Number(count);
  const total = Math.max(1, Math.min(60, Number.isFinite(n) ? Math.round(n) : 12));
  const rng = makeRng(opts.seed);

  // 降智专项题很贵（糖果题要长推理、鹈鹕题要几千 token），题量少时不放
  const candyCount = total >= 10 ? 2 : (total >= 5 ? 1 : 0);
  const visualCount = total >= 8 ? 1 : 0;

  const remain = Math.max(1, total - candyCount - visualCount);
  const codeCount = Math.max(1, Math.round(remain * 0.25));
  const instructionCount = Math.max(1, Math.round(remain * 0.25));
  const mathCount = Math.max(1, remain - codeCount - instructionCount);

  const list = [
    ...generateMathQuestions(mathCount, rng),
    ...generateInstructionQuestions(instructionCount, rng),
    ...generateCodeQuestions(codeCount, rng),
    ...generateCandyQuestions(candyCount, rng),
    ...generateVisualQuestions(visualCount)
  ];

  return shuffle(rng, list).slice(0, total);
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
