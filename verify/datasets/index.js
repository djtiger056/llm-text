/**
 * 题库装配：默认 50% 数学 / 25% 指令 / 25% 代码。
 * 数量按档位传入，seed 固定即可复现同一套题（便于基线对照）。
 */
import { makeRng, shuffle } from './rng.js';
import { generateMathQuestions } from './math.js';
import { generateInstructionQuestions } from './instruction.js';
import { generateCodeQuestions } from './code.js';

export function generateQuestionSet(count = 12, opts = {}) {
  const n = Number(count);
  const total = Math.max(1, Math.min(60, Number.isFinite(n) ? Math.round(n) : 12));
  const rng = makeRng(opts.seed);

  const codeCount = Math.max(1, Math.round(total * 0.25));
  const instructionCount = Math.max(1, Math.round(total * 0.25));
  const mathCount = Math.max(1, total - codeCount - instructionCount);

  const list = [
    ...generateMathQuestions(mathCount, rng),
    ...generateInstructionQuestions(instructionCount, rng),
    ...generateCodeQuestions(codeCount, rng)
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
