import test from 'node:test';
import assert from 'node:assert/strict';
import { generateQuestionSet } from '../verify/datasets/index.js';
import { checkNumeric } from '../verify/datasets/rng.js';

test('题库：同一 seed 生成同一套题', () => {
  const a = generateQuestionSet(12, { seed: 42 });
  const b = generateQuestionSet(12, { seed: 42 });
  assert.equal(a.length, 12);
  assert.deepEqual(a.map(q => q.id), b.map(q => q.id));
  assert.deepEqual(a.map(q => q.prompt), b.map(q => q.prompt));
});

test('题库：不同 seed 至少题目内容不同', () => {
  const a = generateQuestionSet(12, { seed: 1 });
  const b = generateQuestionSet(12, { seed: 2 });
  assert.notDeepEqual(a.map(q => q.prompt), b.map(q => q.prompt));
});

test('题库：数量被限制在 1-60', () => {
  assert.equal(generateQuestionSet(0, { seed: 1 }).length, 1);
  assert.equal(generateQuestionSet(200, { seed: 1 }).length, 60);
});

test('数学题：正确答案通过，错误答案失败', () => {
  const qs = generateQuestionSet(12, { seed: 7 }).filter(q => q.type === 'math');
  assert.ok(qs.length > 0);
  for (const q of qs) {
    const good = q.check(`答案是 ${q.expected}`);
    assert.equal(good.pass, true, `${q.id} 正解未通过：${q.prompt}`);
    const bad = q.check(`答案是 ${q.expected + 1}`);
    assert.equal(bad.pass, false, `${q.id} 错解误判通过`);
  }
});

test('数学题：容忍数字后面带单位', () => {
  const q = generateQuestionSet(12, { seed: 9 }).filter(x => x.type === 'math')[0];
  assert.equal(q.check(`${q.expected} 元`).pass, true);
});

test('数值判分：没有数字时失败', () => {
  assert.equal(checkNumeric('我不知道', 5).pass, false);
  assert.equal(checkNumeric('', 5).pass, false);
});

test('指令题：正确 JSON 通过，多余字段失败', () => {
  const q = generateQuestionSet(12, { seed: 11 }).find(x => x.label === '严格 JSON');
  assert.ok(q);

  // 从题面解析出期望值，拼一个正确回答
  const m = q.prompt.match(/name 为字符串 "([^"]+)"，score 为数字 (\d+)，tags 为数组 (\[[^\]]+\])/);
  assert.ok(m, '题面格式应可解析');
  const payload = { name: m[1], score: Number(m[2]), tags: JSON.parse(m[3]) };

  assert.equal(q.check(JSON.stringify(payload)).pass, true);
  assert.equal(q.check('```json\n' + JSON.stringify(payload) + '\n```').pass, true);
  assert.equal(q.check(JSON.stringify({ ...payload, extra: 1 })).pass, false);
  assert.equal(q.check('这不是 JSON').pass, false);
});

test('代码题：正确的两数求和通过，错误实现失败', () => {
  const q = generateQuestionSet(20, { seed: 21 }).find(x => x.label === '两数求和');
  assert.ok(q);
  assert.equal(q.check(`function ${q.name}(a, b) { return a + b; }`).pass, true);
  assert.equal(q.check(`function ${q.name}(a, b) { return a - b; }`).pass, false);
  assert.equal(q.check('function other(a, b) { return a + b; }').pass, false);
});

test('代码题：语法错误不会抛出，只返回失败', () => {
  const q = generateQuestionSet(20, { seed: 22 }).find(x => x.label === '三数最大值');
  assert.ok(q);
  const r = q.check('function {{{');
  assert.equal(r.pass, false);
  assert.ok(r.error);
});
