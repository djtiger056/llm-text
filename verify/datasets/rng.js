/**
 * 可种子化的随机数：题库必须能复现，测试里传固定 seed 才能断言。
 */
export function makeRng(seed) {
  let s = (Number(seed) || Date.now()) >>> 0;
  return function rng() {
    // LCG（Numerical Recipes 参数），够用且不引入依赖
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export function randInt(rng, min, max) {
  return Math.floor(rng() * (max - min + 1)) + min;
}

export function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

export function shuffle(rng, list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 从回答里提取所有数字（含负数、小数） */
export function extractNumbers(text) {
  const nums = [];
  const re = /-?\d+(?:\.\d+)?/g;
  const s = String(text || '');
  let m;
  while ((m = re.exec(s))) {
    const n = Number(m[0]);
    if (Number.isFinite(n)) nums.push(n);
  }
  return nums;
}

/**
 * 数值题判分：优先看最后一个数字（模型通常把答案放最后），
 * 同时容忍「答案是 5 元」这类尾随单位，所以最后两个数字里出现期望值也算过。
 */
export function checkNumeric(answer, expected) {
  const nums = extractNumbers(answer);
  if (!nums.length) return { pass: false, got: null };
  const tail = nums.slice(-2);
  const pass = tail.some(n => Math.abs(n - expected) < 1e-6);
  return { pass, got: tail[tail.length - 1] };
}
