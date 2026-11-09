/**
 * 数学 / 逻辑题：全部参数化生成，避免固定题被训练数据背下来。
 * 判分只看数值，不依赖 LLM 裁判，便宜且可复现。
 */
import { randInt, checkNumeric } from './rng.js';

const MAKERS = [
  // 一元一次方程
  (rng, i) => {
    const a = randInt(rng, 2, 9);
    const x = randInt(rng, -9, 12);
    const b = randInt(rng, -20, 30);
    const c = a * x + b;
    return {
      id: `math-eq-${i}`,
      type: 'math',
      label: '一元一次方程',
      prompt: `解方程：${a}x ${b >= 0 ? '+' : '-'} ${Math.abs(b)} = ${c}。只输出 x 的数值，不要解释。`,
      expected: x,
      maxTokens: 256
    };
  },
  // 百分比反推
  (rng, i) => {
    const p = randInt(rng, 12, 88);
    const n = randInt(rng, 4, 40) * 20;         // 保证 p% * n 是整数
    const m = (p * n) / 100;
    return {
      id: `math-pct-${i}`,
      type: 'math',
      label: '百分比反推',
      prompt: `一个数的 ${p}% 是 ${m}，这个数是多少？只输出数值，不要解释。`,
      expected: n,
      maxTokens: 256
    };
  },
  // 鸡兔同笼
  (rng, i) => {
    const chickens = randInt(rng, 3, 20);
    const rabbits = randInt(rng, 3, 20);
    const heads = chickens + rabbits;
    const legs = chickens * 2 + rabbits * 4;
    return {
      id: `math-cage-${i}`,
      type: 'math',
      label: '鸡兔同笼',
      prompt: `笼子里有鸡和兔共 ${heads} 只，脚共 ${legs} 只。鸡有多少只？只输出数值，不要解释。`,
      expected: chickens,
      maxTokens: 512
    };
  },
  // 等差数列
  (rng, i) => {
    const a1 = randInt(rng, 1, 20);
    const d = randInt(rng, 2, 9);
    const n = randInt(rng, 8, 25);
    const an = a1 + (n - 1) * d;
    return {
      id: `math-seq-${i}`,
      type: 'math',
      label: '等差数列',
      prompt: `等差数列首项是 ${a1}，公差是 ${d}。第 ${n} 项是多少？只输出数值，不要解释。`,
      expected: an,
      maxTokens: 256
    };
  },
  // 混合运算
  (rng, i) => {
    const a = randInt(rng, 12, 40);
    const b = randInt(rng, 3, 12);
    const c = randInt(rng, 2, 9);
    const expected = a * b - c;
    return {
      id: `math-arith-${i}`,
      type: 'math',
      label: '混合运算',
      prompt: `计算 ${a} × ${b} - ${c} 的值。只输出数值，不要解释。`,
      expected,
      maxTokens: 256
    };
  }
];

export function generateMathQuestions(count, rng) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const maker = MAKERS[i % MAKERS.length];
    const q = maker(rng, i + 1);
    q.check = (answer) => checkNumeric(answer, q.expected);
    out.push(q);
  }
  return out;
}
