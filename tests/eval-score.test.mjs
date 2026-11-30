import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIMS,
  weightsOf,
  autoScores,
  fuseScores,
  totalOf,
  scoreDialogue,
  bootstrapCI,
  wilcoxonSignedRank,
  cliffsDelta,
  compareModels,
  grade,
  aggregateModel
} from '../eval/score.js';

function metrics(overrides = {}) {
  return {
    lengthJsd: 0.1,
    listPenalty: 0,
    particles: { per100: 3 },
    questions: 0.2,
    assistantTone: { score: 90 },
    persona: { contradictions: 0, roleBreakRate: 0 },
    emotion: { toneMatch: 0.8, empathyRate: 0.8, overAdviceRate: 0 },
    diversity: { distinct2: 0.8, templateTop1: 0.1, sentenceEntropy: 0.7 },
    writing: { clichePer100: 0.1, concretePer100: 1.2, sentenceEntropy: 0.7 },
    probes: [{ type: 'memory', hit: true }],
    ...overrides
  };
}

test('权重方案归一化后相加为 1', () => {
  for (const profile of ['chat', 'creative', 'balanced']) {
    const w = weightsOf(profile);
    const sum = DIMS.reduce((a, d) => a + w[d], 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, profile + ' 权重和应为 1');
  }
  // 闲聊更看自然度，创作更看文笔
  assert.ok(weightsOf('chat').naturalness > weightsOf('creative').naturalness);
  assert.ok(weightsOf('creative').writing > weightsOf('chat').writing);
});

test('客观分：六维都有值，且干净文本得分高', () => {
  const out = autoScores(metrics(), null);
  assert.equal(Object.keys(out.dims).length, 6);
  for (const dim of DIMS) {
    assert.ok(out.dims[dim] != null, dim + ' 应该有分');
    assert.ok(out.dims[dim] >= 0 && out.dims[dim] <= 100);
  }
  assert.ok(out.dims.naturalness > 80);
  assert.equal(out.partial, true, '无基线应标记 partial');
});

test('客观分：基线存在时 partial 为 false', () => {
  const baseline = {
    lengthProfile: [0.2, 0.3, 0.2, 0.15, 0.1, 0.05, 0, 0, 0],
    particles: { per100: 3 },
    questions: 0.2,
    diversity: { distinct2: 0.8, templateTop1: 0.1, mtld: 60 }
  };
  const out = autoScores(metrics(), baseline);
  assert.equal(out.partial, false);
  assert.ok(out.dims.diversity > 70);
});

test('融合：自然度 0.7 客观 + 0.3 裁判', () => {
  const auto = {};
  for (const dim of DIMS) auto[dim] = 80;
  const judge = { naturalness: 4, coherence: 4, persona: 4, emotion: 4, diversity: 4, writing: 4 };
  const out = fuseScores(auto, judge);
  assert.equal(out.dims.naturalness, 78.5);
  assert.equal(out.detail.naturalness.mode, 'fused');
});

test('融合：缺裁判时退回客观分，缺客观时退回裁判分', () => {
  const auto = { naturalness: 70, coherence: null, persona: null, emotion: null, diversity: null, writing: null };
  const out = fuseScores(auto, { coherence: 5 });
  assert.equal(out.dims.naturalness, 70);
  assert.equal(out.dims.coherence, 100);
  assert.equal(out.detail.coherence.mode, 'judge-only');
  assert.equal(out.dims.persona, null);
});

test('短板门槛：任一维低于 40，总分封顶 59', () => {
  const dims = { naturalness: 95, coherence: 95, persona: 95, emotion: 95, diversity: 95, writing: 30 };
  const out = totalOf(dims, 'chat');
  assert.equal(out.capped, true);
  assert.equal(out.total, 59);
  assert.deepEqual(out.weak, ['writing']);
});

test('总分：全为 80 时就是 80，覆盖率为 1', () => {
  const dims = {};
  for (const dim of DIMS) dims[dim] = 80;
  const out = totalOf(dims, 'balanced');
  assert.equal(out.total, 80);
  assert.equal(out.coverage, 1);
  assert.equal(out.capped, false);
});

test('单段打分：无裁判时标记 no-judge，但仍有完整六维', () => {
  const d = { metrics: metrics(), probes: [{ type: 'memory', hit: true }] };
  const s = scoreDialogue(d, { baseline: null, profile: 'chat' });
  assert.equal(s.dims.naturalness > 0, true);
  assert.ok(s.flags.includes('no-judge'));
  assert.ok(s.flags.includes('no-baseline'));
  assert.ok(s.total > 0);
});

test('bootstrap：同种子结果可复现，均值落在区间内', () => {
  const values = [70, 72, 68, 75, 80, 65, 78, 74];
  const a = bootstrapCI(values, { iterations: 400, seed: 9 });
  const b = bootstrapCI(values, { iterations: 400, seed: 9 });
  assert.deepEqual(a, b);
  assert.ok(a.lo <= a.mean && a.mean <= a.hi);
  assert.ok(a.hi - a.lo < 20);
});

test('Wilcoxon：8 对同向差异，p 小于 0.05', () => {
  const a = [90, 88, 92, 85, 87, 91, 89, 93];
  const b = [70, 72, 68, 75, 71, 69, 73, 70];
  const out = wilcoxonSignedRank(a, b);
  assert.equal(out.n, 8);
  assert.ok(out.p < 0.05, 'p=' + out.p);
});

test('Cliff delta：完全分离为 ±1，可忽略区间判断正确', () => {
  assert.equal(cliffsDelta([3, 4, 5], [1, 2]), 1);
  assert.equal(cliffsDelta([1, 2], [3, 4, 5]), -1);
  assert.equal(cliffsDelta([1, 2, 3], [1, 2, 3]), 0);
});

test('配对比较：同一脚本下 A 稳定高于 B 时判显著', () => {
  const dialogues = [];
  for (let i = 0; i < 8; i += 1) {
    dialogues.push({ id: 'a' + i, modelLabel: 'A', scriptId: 's' + i, score: { total: 90 } });
    dialogues.push({ id: 'b' + i, modelLabel: 'B', scriptId: 's' + i, score: { total: 70 } });
  }
  const cmp = compareModels(dialogues, 'A', 'B', 'chat');
  assert.equal(cmp.n, 8);
  assert.equal(cmp.diff, 20);
  assert.equal(cmp.significant, true);
  assert.equal(cmp.cliffsDelta, 1);
});

test('聚合：均值与置信区间只统计成功段', () => {
  const dialogues = [80, 82, 78].map((total, i) => ({
    id: 'd' + i,
    modelLabel: 'A',
    status: 'ok',
    scriptId: 's' + i,
    score: { total, dims: Object.fromEntries(DIMS.map(d => [d, total])), flags: [] },
    metrics: metrics(),
    probes: [{ type: 'memory', hit: true }]
  }));
  dialogues.push({ id: 'bad', modelLabel: 'A', status: 'error', score: { total: null, dims: {} } });
  const out = aggregateModel(dialogues, 'chat');
  assert.equal(out.dialogues, 3);
  assert.equal(out.errors, 1);
  assert.equal(out.total, 80);
  assert.ok(out.totalCi.lo <= 80 && out.totalCi.hi >= 80);
});

test('等级阈值', () => {
  assert.equal(grade(90).label, '很像真人');
  assert.equal(grade(72).label, '接近真人');
  assert.equal(grade(60).label, '有 AI 味');
  assert.equal(grade(40).label, '明显机器感');
  assert.equal(grade(null).label, '无法评分');
});
