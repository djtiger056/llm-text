/**
 * 代码题：模型写函数，本地用 node:vm 跑断言。
 * 不看代码风格，只看行为 —— 量化/降智最先崩的往往就是边界条件。
 *
 * 安全说明：vm 不是安全沙箱，但执行的是用户自己请求回来的模型输出，
 * 且 context 里没有 require / process / fetch，配合 1s 超时足够。
 */
import vm from 'node:vm';
import { randInt, shuffle } from './rng.js';

const ALPHA = 'abcdefghijklmnopqrstuvwxyz';

function randomName(rng) {
  let s = 'fn_';
  for (let i = 0; i < 6; i++) s += ALPHA[randInt(rng, 0, ALPHA.length - 1)];
  return s;
}

const MAKERS = [
  (rng, i) => {
    const name = randomName(rng);
    const cases = Array.from({ length: 5 }, () => {
      const a = randInt(rng, -50, 80);
      const b = randInt(rng, -50, 80);
      return { args: [a, b], expected: a + b };
    });
    return {
      id: `code-sum-${i}`,
      type: 'code',
      label: '两数求和',
      name,
      prompt: `用 JavaScript 写一个函数，函数名必须是 ${name}，接收两个数字参数并返回它们的和。只输出函数代码，不要 markdown 代码块，不要解释。`,
      maxTokens: 512,
      cases
    };
  },
  (rng, i) => {
    const name = randomName(rng);
    const cases = Array.from({ length: 5 }, () => {
      const a = randInt(rng, -30, 99);
      const b = randInt(rng, -30, 99);
      const c = randInt(rng, -30, 99);
      return { args: [a, b, c], expected: Math.max(a, b, c) };
    });
    return {
      id: `code-max-${i}`,
      type: 'code',
      label: '三数最大值',
      name,
      prompt: `用 JavaScript 写一个函数，函数名必须是 ${name}，接收三个数字参数并返回其中最大的一个。只输出函数代码，不要 markdown 代码块，不要解释。`,
      maxTokens: 512,
      cases
    };
  },
  (rng, i) => {
    const name = randomName(rng);
    const cases = [0, 1, 2, 3, 5, 7].map(n => {
      let f = 1;
      for (let k = 2; k <= n; k++) f *= k;
      return { args: [n], expected: f };
    });
    return {
      id: `code-fact-${i}`,
      type: 'code',
      label: '阶乘（含 0）',
      name,
      prompt: `用 JavaScript 写一个函数，函数名必须是 ${name}，接收非负整数 n 并返回 n 的阶乘（0 的阶乘是 1）。只输出函数代码，不要 markdown 代码块，不要解释。`,
      maxTokens: 512,
      cases
    };
  },
  (rng, i) => {
    const name = randomName(rng);
    const words = shuffle(rng, ['level', 'radar', 'hello', 'noon', 'abc', 'abba', '', 'x']);
    const cases = words.map(w => ({
      args: [w],
      expected: w === [...w].reverse().join('')
    }));
    return {
      id: `code-pal-${i}`,
      type: 'code',
      label: '回文判断',
      name,
      prompt: `用 JavaScript 写一个函数，函数名必须是 ${name}，接收一个字符串并返回布尔值表示它是否为回文（区分大小写）。只输出函数代码，不要 markdown 代码块，不要解释。`,
      maxTokens: 512,
      cases
    };
  },
  (rng, i) => {
    const name = randomName(rng);
    const cases = Array.from({ length: 4 }, () => {
      const arr = Array.from({ length: randInt(rng, 3, 7) }, () => randInt(rng, -20, 40));
      return { args: [arr], expected: arr.reduce((a, b) => a + b, 0) };
    });
    return {
      id: `code-arrsum-${i}`,
      type: 'code',
      label: '数组求和',
      name,
      prompt: `用 JavaScript 写一个函数，函数名必须是 ${name}，接收一个数字数组并返回所有元素之和（空数组返回 0）。只输出函数代码，不要 markdown 代码块，不要解释。`,
      maxTokens: 512,
      cases
    };
  }
];

/** 从回答里取出代码：优先代码块，其次找第一个 function 声明 */
export function extractCode(text) {
  const s = String(text || '').trim();
  const fenced = s.match(/```(?:js|javascript)?\s*([\s\S]*?)```/i);
  if (fenced) return fenced[1].trim();
  const idx = s.search(/\bfunction\s+[A-Za-z_$][\w$]*/);
  return idx >= 0 ? s.slice(idx).trim() : s;
}

/**
 * 执行并断言。返回 { pass, passed, total, error?, failures[] }
 */
export function runCodeChecks(question, answer) {
  const code = extractCode(answer);
  const context = vm.createContext({ console: { log() {} } });
  try {
    vm.runInContext(code, context, { timeout: 1000, filename: 'verify-answer.js' });
  } catch (err) {
    return { pass: false, passed: 0, total: question.cases.length, error: `执行失败：${err.message}`, failures: [] };
  }

  const fn = context[question.name];
  if (typeof fn !== 'function') {
    return {
      pass: false, passed: 0, total: question.cases.length,
      error: `没有找到函数 ${question.name}（需用 function ${question.name}(...) 声明）`,
      failures: []
    };
  }

  let passed = 0;
  const failures = [];
  for (const c of question.cases) {
    try {
      const got = fn(...c.args);
      const ok = JSON.stringify(got) === JSON.stringify(c.expected);
      if (ok) passed++;
      else failures.push({ args: c.args, expected: c.expected, got });
    } catch (err) {
      failures.push({ args: c.args, expected: c.expected, error: err.message });
    }
  }
  return {
    pass: passed === question.cases.length,
    passed,
    total: question.cases.length,
    failures: failures.slice(0, 3)
  };
}

export function generateCodeQuestions(count, rng) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const q = MAKERS[i % MAKERS.length](rng, i + 1);
    q.check = (answer) => runCodeChecks(q, answer);
    out.push(q);
  }
  return out;
}
