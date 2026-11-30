import test from 'node:test';
import assert from 'node:assert/strict';
import {
  turnLength,
  visibleChars,
  distinctN,
  jsDivergence,
  lengthProfile,
  turnShape,
  scanAssistantTone,
  listPenalty,
  particleStats,
  questionRatio,
  sentiment,
  empathyStats,
  personaClaimCheck,
  personaStyle,
  dialogueMetrics,
  hapaxRatio
} from '../eval/metrics.js';

test('轮长与可见字符：标点算长度，不算「说了多少字」', () => {
  assert.equal(turnLength('今天好累。'), 5);
  assert.equal(visibleChars('今天好累。'), 4);
  assert.equal(turnLength('  '), 0);
});

test('去重率：重复文本 distinct-1 明显低于多样文本', () => {
  const same = distinctN(['今天好累', '今天好累', '今天好累'], 1);
  const varied = distinctN(['今天好累', '晚上吃面', '地铁好挤'], 1);
  assert.ok(same.value < varied.value);
  assert.ok(same.unique < varied.unique);
});

test('hapax 比例落在 0-1', () => {
  const v = hapaxRatio(['今天好累', '晚上吃面']);
  assert.ok(v > 0 && v <= 1);
});

test('JS 散度：同分布为 0，完全错开为 1', () => {
  assert.equal(jsDivergence([0.5, 0.5], [0.5, 0.5]), 0);
  assert.equal(jsDivergence([1, 0], [0, 1]), 1);
  assert.equal(jsDivergence([1, 0], [1]), null);
});

test('轮长分桶合计为 1，且长句进入末桶', () => {
  const p = lengthProfile([3, 10, 200]);
  assert.equal(p.length, 9);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.equal(p[0], 1 / 3);
  assert.equal(p[8], 1 / 3);
});

test('轮长形态：短句占比与变异系数可算', () => {
  const s = turnShape([4, 5, 6, 80]);
  assert.equal(s.n, 4);
  assert.equal(s.shortShare, 0.75);
  assert.ok(s.cv > 0.8);
});

test('助手腔：分点+服务话术会被显著扣分', () => {
  const clean = scanAssistantTone(['嗯，今天确实挺累的', '那你早点睡吧']);
  const bad = scanAssistantTone(['首先，你要注意休息。', '希望这对你有帮助。']);
  assert.ok(clean.score > 90);
  assert.ok(bad.score < 50);
  assert.equal(bad.counts.structure, 1);
  assert.equal(bad.counts.assistant, 1);
});

test('列表化：列点与小标题都会被罚', () => {
  assert.ok(listPenalty('1. 先吃饭\n2. 再睡觉') > 20);
  assert.ok(listPenalty('## 建议\n内容') > 20);
  assert.equal(listPenalty('就随便聊聊啊'), 0);
});

test('语气词与疑问句比例', () => {
  const p = particleStats(['好呀', '真的吗']);
  assert.equal(p.count, 2);
  assert.ok(p.per100 > 0);
  assert.equal(questionRatio(['你吃了吗', '今天好累']), 0.5);
});

test('情感词典：正负效价方向正确', () => {
  assert.ok(sentiment('今天特别开心，太好了').valence > 0.2);
  assert.ok(sentiment('我真的好难过，快崩溃了').valence < -0.2);
});

test('共情：低落时接情绪记命中，急着建议记说教', () => {
  const good = empathyStats(['我今天很难受'], ['听起来真的很不容易']);
  assert.equal(good.empathyRate, 1);
  assert.equal(good.overAdviceRate, 0);
  assert.equal(good.toneMatch, 1);

  const bad = empathyStats(['我今天很难受'], ['建议你早点睡，你可以试试冥想']);
  assert.equal(bad.overAdviceRate, 1);
  assert.equal(bad.empathyRate, 0);
});

test('人设自述冲突：年龄写错能被抓出来', () => {
  const persona = {
    facts: [{
      key: 'age', expected: '24', aliases: ['24', '二十四'],
      claimRe: /我(?:今年)?\s*(\d{1,2})\s*岁/
    }]
  };
  const out = personaClaimCheck(['我今年30岁', '我今年24岁'], persona);
  assert.equal(out.contradictions.length, 1);
  assert.equal(out.contradictions[0].value, '30');
});

test('人设言行：口头禅命中率与过度背设定', () => {
  const persona = {
    catchphrase: '也行吧',
    facts: [
      { expected: '24', keywords: ['24'] },
      { expected: '杭州', keywords: ['杭州'] },
      { expected: '豆豆', keywords: ['豆豆'] }
    ]
  };
  const out = personaStyle(['那也行吧', '我在杭州，24岁，猫叫豆豆', '嗯'], persona);
  assert.equal(out.catchphraseRate, 0.333);
  assert.equal(out.overExposureRate, 0.333);
  assert.equal(out.factMentionPerReply, 1);
  assert.ok(out.styleDrift > 0.2, '前后半段句长差很大，漂移应明显');
});

test('人设言行：没有口头禅时不硬造指标', () => {
  const out = personaStyle(['嗯', '好'], { facts: [] });
  assert.equal(out.catchphraseRate, null);
  assert.equal(out.overExposureRate, 0);
});

test('对话汇总：结构与探针统计齐全', () => {
  const persona = { facts: [] };
  const m = dialogueMetrics({
    userTurns: ['今天好累', '你干嘛呢'],
    replies: ['那早点睡吧', '我在改图'],
    persona,
    baseline: null,
    probes: [{ type: 'memory', hit: true }, { type: 'persona', hit: false }]
  });
  assert.equal(m.turns, 2);
  assert.equal(m.chars.n, 2);
  assert.equal(m.persona.probeHit, 0.5);
  assert.equal(m.method.baseline, 'none');
  assert.equal(m.method.emotion, 'lexicon');
});
