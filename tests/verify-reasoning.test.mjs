/**
 * 降智检测专属题：糖果题 + 鹈鹕 SVG
 *
 * 这组用例的核心是锁住一个事实：**同一个糖果题，题面不同答案不同**。
 * 允许按手感挑形状 → 21；禁止挑、纯盲摸 → 29。
 * 社区文章普遍把 21 当唯一标准答案、把 29 判成「降智」，
 * 如果照抄就会把答对的模型判错，所以这里用穷举对拍把它钉死。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { solveCandy, extractFinalCount, generateCandyQuestions } from '../verify/datasets/reasoning.js';
import { extractSvg, generateVisualQuestions } from '../verify/datasets/visual.js';
import { generateQuestionSet } from '../verify/datasets/index.js';

/** 独立实现的穷举版，用来给解析解对拍 */
function bruteForce(c) {
  const hit = (a, p, a2, p2) => (a >= 1 && p2 >= 1) || (p >= 1 && a2 >= 1);

  let maxAvoid = 0;
  for (let a = 0; a <= c.ar; a++)
  for (let p = 0; p <= c.pr; p++)
  for (let w = 0; w <= c.mr; w++)
  for (let a2 = 0; a2 <= c.as; a2++)
  for (let p2 = 0; p2 <= c.ps; p2++)
  for (let w2 = 0; w2 <= c.ms; w2++) {
    if (hit(a, p, a2, p2)) continue;
    const t = a + p + w + a2 + p2 + w2;
    if (t > maxAvoid) maxAvoid = t;
  }
  return maxAvoid + 1;
}

const ORIGINAL = { ar: 7, pr: 9, mr: 8, as: 7, ps: 6, ms: 4 };

test('糖果题：社区原题两种问法分别是 29 与 21', () => {
  const r = solveCandy(ORIGINAL);
  assert.equal(r.blind, 29, '禁止挑形状 → 29');
  assert.equal(r.pickable, 21, '允许挑形状 → 21');
});

test('糖果题：解析解与穷举逐组对拍（盲摸版）', () => {
  // 固定几组，覆盖「某口味极少」「某形状极少」等边界
  const cases = [
    ORIGINAL,
    { ar: 5, pr: 7, mr: 6, as: 5, ps: 4, ms: 2 },
    { ar: 9, pr: 11, mr: 10, as: 9, ps: 8, ms: 6 },
    { ar: 5, pr: 11, mr: 6, as: 9, ps: 4, ms: 2 },
    { ar: 9, pr: 7, mr: 10, as: 5, ps: 8, ms: 6 }
  ];
  for (const c of cases) {
    assert.equal(
      solveCandy(c).blind,
      bruteForce(c),
      `参数 ${JSON.stringify(c)} 的解析解与穷举应一致`
    );
  }
});

test('糖果题：按形状挑的答案恒不大于盲摸答案', () => {
  // 多一条信息只会更容易，不可能更难
  for (let i = 0; i < 8; i++) {
    const c = {
      ar: 5 + (i % 5), pr: 7 + (i % 5), mr: 6 + (i % 5),
      as: 5 + (i % 5), ps: 4 + (i % 4), ms: 2 + (i % 5)
    };
    const r = solveCandy(c);
    assert.ok(r.pickable != null, '应有解');
    assert.ok(r.pickable <= r.blind, `${JSON.stringify(c)}: ${r.pickable} 不应大于 ${r.blind}`);
  }
});

test('糖果题：最终取数提取，优先认「最终答案」', () => {
  assert.equal(extractFinalCount('最终答案：29'), 29);
  assert.equal(extractFinalCount('推理如下……所以答案是 21 颗。'), 21);
  assert.equal(extractFinalCount('最少需要取出 29 个糖果'), 29);
  // 兜底取最后一个数字
  assert.equal(extractFinalCount('综上，需要 29'), 29);
  // 没有任何数字
  assert.equal(extractFinalCount('我不确定'), null);
});

test('糖果题：两种变体共用一组数量，答案互不相同', () => {
  let seed = 7;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const qs = generateCandyQuestions(2, rng);

  assert.equal(qs.length, 2);
  assert.equal(qs[0].type, 'reasoning');
  assert.notEqual(qs[0].expected, qs[1].expected, '两种问法答案必须不同，否则测不出「有没有读题」');
  // 题面要说清约束，否则模型只能靠猜
  assert.match(qs[0].prompt, /可以靠手感分辨形状，因此可以自行决定/);
  assert.match(qs[1].prompt, /不能按形状挑选/);
});

test('糖果题判分：答对变体一不等于答对变体二', () => {
  const qs = generateCandyQuestions(2, () => 0.42);
  const pickable = qs.find(q => q.label.includes('可按形状'));
  const blind = qs.find(q => q.label.includes('禁止'));

  assert.equal(pickable.check(`最终答案：${pickable.expected}`).pass, true);
  assert.equal(blind.check(`最终答案：${blind.expected}`).pass, true);
  // 交叉作答必须判错 —— 这正是「背了社区答案」的典型表现
  assert.equal(pickable.check(`最终答案：${blind.expected}`).pass, false);
  assert.equal(blind.check(`最终答案：${pickable.expected}`).pass, false);
});

test('鹈鹕题：完整输出判通过，缺动画只算部分', () => {
  const [q] = generateVisualQuestions(1);

  const full = `<html><body><svg viewBox="0 0 400 300">
    <circle cx="100" cy="220" r="40"/><circle cx="300" cy="220" r="40"/>
    <path d="M100 220 L200 140 L300 220"/><line x1="200" y1="140" x2="220" y2="90"/>
    <ellipse cx="215" cy="110" rx="26" ry="15"/>
    <circle cx="210" cy="80" r="14"/>
    <animateTransform attributeName="transform" type="rotate" from="0 100 220" to="360 100 220" dur="2s" repeatCount="indefinite"/>
  </svg></body></html>`;

  const r = q.check(full);
  assert.equal(r.pass, true);
  assert.equal(r.passed, 5, 'svg + viewBox + 车轮 + 图元 + 动画');

  // 没有动画：4 分，仍是 pass（≥4）
  const noAnim = full.replace(/<animateTransform[\s\S]*?\/>/, '');
  assert.equal(q.check(noAnim).passed, 4);
  assert.equal(q.check(noAnim).pass, true);

  // 只剩一个圆 + 没有 viewBox：结构分掉到 3，不通过
  const weak = full
    .replace(/<circle cx="300"[^/]*\/>/, '')
    .replace(/<circle cx="210"[^/]*\/>/, '')
    .replace(/\sviewBox="[^"]*"/, '');
  const partial = q.check(weak);
  assert.equal(partial.pass, false);
  assert.equal(partial.passed, 3);
  assert.ok(partial.got.includes('两个车轮') && partial.got.includes('viewBox'));

  // 完全没有 SVG
  const none = q.check('抱歉，我不能画图。');
  assert.equal(none.pass, false);
  assert.equal(none.passed, 0);
  assert.match(none.got, /没有输出 <svg>/);
});

test('鹈鹕题：SVG 提取容错（大小写、缺 xmlns、多段代码）', () => {
  assert.equal(extractSvg('没有任何标签'), null);
  // 缺 xmlns 时补上，否则单独渲染可能不显示
  const svg = extractSvg('<SVG width="10" height="10"><circle r="3"/></SVG>');
  assert.match(svg, /^<svg/i);
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  // 已有的不重复加
  const withNs = extractSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
  assert.equal((withNs.match(/xmlns=/g) || []).length, 1);
});

test('鹈鹕题面：把判分项写成硬约束，避免白扣分', () => {
  const [q] = generateVisualQuestions(1);
  assert.match(q.prompt, /viewBox="0 0 800 600"/, 'viewBox 是判分项，必须写进题面');
  assert.match(q.prompt, /不要 <html> 包裹/, '省 token，也避免半截 HTML 提取失败');
  assert.match(q.prompt, /SMIL/, '必须限定动画方式，否则 JS 动画会被判成“没有动画”');
  assert.match(q.prompt, /不要用 JavaScript/);
  assert.match(q.prompt, /禁止把鹈鹕和自行车左右并排/, '这是降智的核心信号');
  assert.match(q.prompt, /fill="#[0-9A-Fa-f]{6}"/, '指定背景色，深色页面里才看得见图');
  assert.match(q.prompt, /车头朝[左右]/);
});

test('鹈鹕题面：配色与朝向随轮次变化，避免被背题', () => {
  const [a] = generateVisualQuestions(1, () => 0.01);
  const [b] = generateVisualQuestions(1, () => 0.99);
  assert.notEqual(a.prompt, b.prompt);
  assert.notDeepEqual(a.scene, b.scene);
});

test('题库装配：专项题默认不跑，勾选后才追加', () => {
  const plain = generateQuestionSet(12, { seed: 2026 });
  assert.equal(plain.length, 12);
  assert.equal(plain.filter(q => q.type === 'reasoning' || q.type === 'visual').length, 0);

  const withCandy = generateQuestionSet(12, { seed: 2026, extras: { candy: true } });
  assert.equal(withCandy.length, 14);
  assert.equal(withCandy.filter(q => q.type === 'reasoning').length, 2);
  assert.equal(withCandy.filter(q => q.type === 'visual').length, 0);

  const withVisual = generateQuestionSet(12, { seed: 2026, extras: { visual: true } });
  assert.equal(withVisual.length, 13);
  assert.equal(withVisual.filter(q => q.type === 'visual').length, 1);
});

test('题库装配：勾选专项题不改变基础题的顺序（基线才能对齐）', () => {
  const base = generateQuestionSet(12, { seed: 20260701 });
  const all = generateQuestionSet(12, { seed: 20260701, extras: { candy: true, visual: true } });
  assert.equal(all.length, 15);
  // 前 12 题必须逐题同 id、同题面，专项题只能追加在末尾
  for (let i = 0; i < base.length; i++) {
    assert.equal(all[i].id, base[i].id);
    assert.equal(all[i].prompt, base[i].prompt);
  }
  assert.deepEqual(all.slice(12).map(q => q.type), ['reasoning', 'reasoning', 'visual']);
  // 常规题不能被挤没
  const byType = {};
  for (const q of base) byType[q.type] = (byType[q.type] || 0) + 1;
  assert.ok(byType.math >= 1 && byType.code >= 1 && byType.instruction >= 1);
});

test('题库装配：题目少时默认仍不放专项题', () => {
  const small = generateQuestionSet(3, { seed: 1 });
  assert.equal(small.length, 3);
  assert.equal(small.filter(q => q.type === 'reasoning' || q.type === 'visual').length, 0);
});
