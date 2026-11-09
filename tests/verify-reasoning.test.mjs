/**
 * 降智检测专属题：糖果题（程序判分）+ 鹈鹕动画（人工审核）
 *
 * 糖果题锁两件事：
 *   1. 固定题面的答案是 21（穷举对拍，防止改数量后答案漂了）；
 *   2. 只有一道，不再出「29 版」变体。
 *
 * 鹈鹕题不判分，只验证题面文本与 manual 标记。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { solveCandy, extractFinalCount, generateCandyQuestions, CANDY_COUNTS, CANDY_ANSWER } from '../verify/datasets/reasoning.js';
import { extractSvg, extractHtmlDocument, looksTruncated, generateVisualQuestions, VISUAL_PROMPT } from '../verify/datasets/visual.js';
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

test('糖果题：固定数量下答案为 21（盲摸版为 29，仅作对照）', () => {
  const r = solveCandy(CANDY_COUNTS);
  assert.equal(r.pickable, 21, '题面允许凭手感挑形状 → 21');
  assert.equal(r.blind, 29, '纯盲摸是另一个版本，本题不出');
  assert.equal(CANDY_ANSWER, 21);
});

test('糖果题：解析解与穷举逐组对拍（盲摸版）', () => {
  const cases = [
    CANDY_COUNTS,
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

test('糖果题：只出一道，题面写死数量，答案 21', () => {
  const qs = generateCandyQuestions(1);
  assert.equal(qs.length, 1);
  assert.equal(qs[0].type, 'reasoning');
  assert.equal(qs[0].expected, 21);

  // 题面必须是用户指定的那道题（数量 7/9/8 与 7/6/4）
  assert.match(qs[0].prompt, /圆形 \| 7 \| 9 \| 8/);
  assert.match(qs[0].prompt, /五角星 \| 7 \| 6 \| 4/);
  assert.match(qs[0].prompt, /形状靠手感就能分辨/);
  assert.match(qs[0].prompt, /圆形苹果 \+ 五角星桃子/);
});

test('糖果题判分：21 通过，29 / 20 都不通过', () => {
  const [q] = generateCandyQuestions(1);
  assert.equal(q.check('答案：21').pass, true);
  assert.equal(q.check('推理如下……最终答案：21').pass, true);
  assert.equal(q.check('答案：29').pass, false, '29 是盲摸版答案，本题判错');
  assert.equal(q.check('答案：20').pass, false);
});

test('糖果题：最终取数提取，优先认「答案」', () => {
  assert.equal(extractFinalCount('答案：21'), 21);
  assert.equal(extractFinalCount('因此答案是 21 颗。'), 21);
  assert.equal(extractFinalCount('最少需要取出 29 个糖果'), 29);
  assert.equal(extractFinalCount('综上，需要 29'), 29);
  assert.equal(extractFinalCount('我不确定'), null);
});

/* ---------- 鹈鹕：只渲染，不判分 ---------- */

test('鹈鹕题：题面与指定文本一致', () => {
  const [q] = generateVisualQuestions(1);
  assert.equal(q.prompt, VISUAL_PROMPT);
  assert.equal(q.prompt, [
    '请用 HTML 和 SVG 制作一只鹈鹕骑自行车的循环动画。',
    '车轮持续旋转，脚踏绕中轴转动，双脚跟随脚踏运动，身体轻微起伏。',
    '不要调用图片生成工具，不使用现成图片或外部素材。',
    '输出完整、可直接在浏览器打开的 HTML 代码。'
  ].join('\n'));
});

test('鹈鹕题：标记为人工审核，不产生通过/不通过', () => {
  const [q] = generateVisualQuestions(1);
  assert.equal(q.manual, true);
  const r = q.check('<html><body>anything</body></html>');
  assert.equal(r.pass, null, '人工审核题不能给出布尔结论');
  assert.equal(r.manual, true);
});

test('鹈鹕题：SVG 提取容错（大小写、缺 xmlns、多段代码）', () => {
  assert.equal(extractSvg('没有任何标签'), null);
  const svg = extractSvg('<SVG width="10" height="10"><circle r="3"/></SVG>');
  assert.match(svg, /^<svg/i);
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  const withNs = extractSvg('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
  assert.equal((withNs.match(/xmlns=/g) || []).length, 1);
});

test('鹈鹕题：去掉前置说明与 Markdown 围栏，只留 HTML 本体', () => {
  const raw = '这是用 SVG 做的动画，保存为 .html 即可运行。\n```html\n'
    + '<!DOCTYPE html><html><body><svg viewBox="0 0 10 10"></svg></body></html>\n```\n希望你喜欢。';
  const doc = extractHtmlDocument(raw);
  assert.match(doc, /^<!DOCTYPE html>/);
  assert.match(doc, /<\/html>$/);
  assert.doesNotMatch(doc, /这是用 SVG/);
  assert.doesNotMatch(doc, /希望你喜欢/);

  // 没有围栏、只有说明文字时，也从 <html> 开始截
  const plain = extractHtmlDocument('说明一段\n<html><body>hi</body></html>');
  assert.match(plain, /^<html>/);
});

test('鹈鹕题：识别输出被截断（缺闭合标签）', () => {
  const cut = '```html\n<!DOCTYPE html><html><body><svg viewBox="0 0 10 10"><path id="tail" d="M 1 2';
  const doc = extractHtmlDocument(cut);

  assert.match(doc, /<path id="tail"/, '截断的正文要保留，不能因为没闭合就丢掉');
  assert.equal(looksTruncated(cut, null), true);
  assert.equal(looksTruncated('<!DOCTYPE html><html><body>x</body></html>', null), false);
  assert.equal(looksTruncated('答案：21', null), false);
  assert.equal(looksTruncated('半截内容', 'length'), true, 'finish_reason=length 一律算截断');
});

/* ---------- 题库装配 ---------- */

test('题库装配：专项题默认不跑，勾选后才追加', () => {
  const plain = generateQuestionSet(12, { seed: 2026 });
  assert.equal(plain.length, 12);
  assert.equal(plain.filter(q => q.type === 'reasoning' || q.type === 'visual').length, 0);

  const withCandy = generateQuestionSet(12, { seed: 2026, extras: { candy: true } });
  assert.equal(withCandy.length, 13);
  assert.equal(withCandy.filter(q => q.type === 'reasoning').length, 1);
  assert.equal(withCandy.filter(q => q.type === 'visual').length, 0);

  const withVisual = generateQuestionSet(12, { seed: 2026, extras: { visual: true } });
  assert.equal(withVisual.length, 13);
  assert.equal(withVisual.filter(q => q.type === 'visual').length, 1);
});

test('题库装配：勾选专项题不改变基础题的顺序（基线才能对齐）', () => {
  const base = generateQuestionSet(12, { seed: 20260701 });
  const all = generateQuestionSet(12, { seed: 20260701, extras: { candy: true, visual: true } });
  assert.equal(all.length, 14);
  for (let i = 0; i < base.length; i++) {
    assert.equal(all[i].id, base[i].id);
    assert.equal(all[i].prompt, base[i].prompt);
  }
  assert.deepEqual(all.slice(12).map(q => q.type), ['reasoning', 'visual']);
  const byType = {};
  for (const q of base) byType[q.type] = (byType[q.type] || 0) + 1;
  assert.ok(byType.math >= 1 && byType.code >= 1 && byType.instruction >= 1);
});

test('题库装配：题目少时默认仍不放专项题', () => {
  const small = generateQuestionSet(3, { seed: 1 });
  assert.equal(small.length, 3);
  assert.equal(small.filter(q => q.type === 'reasoning' || q.type === 'visual').length, 0);
});
