import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wilsonInterval,
  binomialTail,
  compareRates,
  summarizeFingerprint,
  summarizeCapability
} from '../verify/stats.js';

function round(prediction, probability, decision = 'scored') {
  return {
    analysis: {
      decision,
      prediction,
      prediction_name: prediction,
      probability
    }
  };
}

test('Wilson 区间：0/10 的上界远低于 0.5', () => {
  const r = wilsonInterval(0, 10);
  assert.equal(r.low, 0);
  assert.ok(r.high < 0.35, `high=${r.high}`);
});

test('Wilson 区间：5/10 覆盖 0.5', () => {
  const r = wilsonInterval(5, 10);
  assert.ok(r.low < 0.5 && r.high > 0.5);
});

test('指纹汇总：3 轮同模型不算混流', () => {
  const s = summarizeFingerprint([
    round('claude-opus-4.8', 0.8),
    round('claude-opus-4.8', 0.7),
    round('claude-opus-4.8', 0.9)
  ]);
  assert.equal(s.validRounds, 3);
  assert.equal(s.dominant, 'claude-opus-4.8');
  assert.equal(s.mixed, false);
  assert.match(s.note, /少于 4 轮/);
});

test('指纹汇总：6 轮里 4/2 判为混流', () => {
  const s = summarizeFingerprint([
    round('claude-opus-4.8', 0.8),
    round('claude-opus-4.8', 0.8),
    round('claude-opus-4.8', 0.8),
    round('claude-opus-4.8', 0.8),
    round('deepseek-v4-flash', 0.6),
    round('deepseek-v4-flash', 0.6)
  ]);
  assert.equal(s.validRounds, 6);
  assert.equal(s.mixed, true);
  assert.equal(s.second, 'deepseek-v4-flash');
  assert.ok(Math.abs(s.secondShare - 2 / 6) < 1e-9);
});

test('指纹汇总：5 轮里只出现 1 次第二候选，不判混流', () => {
  const s = summarizeFingerprint([
    round('a', 0.8), round('a', 0.8), round('a', 0.8), round('a', 0.8), round('b', 0.6)
  ]);
  assert.equal(s.mixed, false);
});

test('指纹汇总：失败轮次被单独统计', () => {
  const s = summarizeFingerprint([
    round('a', 0.8),
    { analysis: null, error: '超时' },
    { analysis: { decision: 'unscorable', prediction: null }, error: '样本不足' }
  ]);
  assert.equal(s.validRounds, 1);
  assert.equal(s.failedRounds, 2);
  assert.equal(s.failures.length, 2);
});

test('二项尾概率：6 轮里 2 次第二候选显著', () => {
  const p = binomialTail(2, 6, 0.05);
  assert.ok(p < 0.05, `p=${p}`);
  assert.ok(p > 0.01, `p=${p}`);
});

test('二项尾概率：6 轮里 1 次不显著', () => {
  assert.ok(binomialTail(1, 6, 0.05) > 0.2);
});

test('混流：10 轮里 3 次第二候选 → 显著', () => {
  const s = summarizeFingerprint([
    ...Array(7).fill(0).map(() => round('a', 0.8)),
    ...Array(3).fill(0).map(() => round('b', 0.6))
  ]);
  assert.equal(s.mixed, true);
  assert.ok(s.pValue < 0.05);
  assert.equal(s.secondCount, 3);
});

test('混流：10 轮里 2 次第二候选 → 占比够但不显著，不判混流', () => {
  const s = summarizeFingerprint([
    ...Array(8).fill(0).map(() => round('a', 0.8)),
    ...Array(2).fill(0).map(() => round('b', 0.6))
  ]);
  assert.equal(s.mixed, false);
  assert.ok(s.pValue >= 0.05);
});

test('比例对比：12 题对 12 题，差 5 题', () => {
  const c = compareRates(5, 12, 10, 12);
  assert.ok(c.delta < -0.4, `delta=${c.delta}`);
  assert.equal(c.baseline.p, 10 / 12);
  assert.equal(c.current.p, 5 / 12);
  assert.equal(typeof c.significant, 'boolean');
});

test('比例对比：题数不同也能比', () => {
  const c = compareRates(3, 6, 20, 24);
  assert.ok(Math.abs(c.delta - (0.5 - 20 / 24)) < 1e-9);
});

test('能力汇总：按类型统计通过率与平均分', () => {
  const s = summarizeCapability([
    { type: 'math', pass: true, score: 1 },
    { type: 'math', pass: false, score: 0 },
    { type: 'code', pass: false, score: 0.5 }
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.passed, 1);
  assert.ok(Math.abs(s.passRate - 1 / 3) < 1e-9);
  assert.equal(s.byType.math.total, 2);
  assert.equal(s.byType.math.passed, 1);
  assert.ok(Math.abs(s.score - 0.5) < 1e-9);
  assert.equal(s.manual, 0);
});

test('能力汇总：人工审核题不进分母，单独计数', () => {
  const s = summarizeCapability([
    { type: 'math', pass: true, score: 1 },
    { type: 'reasoning', pass: false, score: 0 },
    { type: 'visual', pass: null, manual: true, score: 0 }
  ]);
  assert.equal(s.total, 2, '人工审核题不计入通过率分母');
  assert.equal(s.passed, 1);
  assert.ok(Math.abs(s.passRate - 0.5) < 1e-9);
  assert.equal(s.manual, 1);
  assert.equal(s.byType.visual, undefined, '人工审核题不进 byType');
});
