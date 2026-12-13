import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQueue, spearman, quadraticWeightedKappa, verdictOf, calibration, humanProgress } from '../eval/human.js';

const DIMS = ['naturalness', 'coherence', 'persona', 'emotion', 'diversity', 'writing'];

function judgeScores(v) {
  return Object.fromEntries(DIMS.map(d => [d, v]));
}

function mkDialogue(id, model, total, judgeValue, status = 'ok') {
  return {
    id,
    modelLabel: model,
    scenarioId: 'daily',
    scenarioLabel: '日常闲聊',
    scriptId: 's-' + id,
    scriptTitle: '脚本' + id,
    status,
    score: { total, dims: judgeScores(Math.round(total / 20) || 1) },
    judge: { scores: judgeScores(judgeValue), notes: '', evidence: {} },
    turns: [
      { role: 'user', content: '今天好累' },
      { role: 'assistant', content: '那早点睡吧' },
      { role: 'user', content: '（探针）你今年多大', probe: true },
      { role: 'assistant', content: '24', probe: true }
    ]
  };
}

function mkRun() {
  return {
    id: 'run-1',
    config: { personaName: '小满', profile: 'chat' },
    dialogues: [
      mkDialogue('d1', 'A', 0, 1),
      mkDialogue('d2', 'A', 50, 3),
      mkDialogue('d3', 'A', 100, 5),
      mkDialogue('d4', 'B', 40, 2),
      mkDialogue('d5', 'B', 60, 4),
      mkDialogue('bad', 'B', 0, 1, 'error')
    ]
  };
}

test('Spearman：完全同序为 1，完全反序为 -1', () => {
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
  assert.equal(spearman([1, 2, 3, 4], [40, 30, 20, 10]), -1);
  assert.equal(spearman([1, 2], [1, 2]), null);
});

test('二次加权 kappa：完全一致为 1', () => {
  assert.equal(quadraticWeightedKappa([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]), 1);
  assert.ok(quadraticWeightedKappa([1, 2, 3, 4], [2, 3, 4, 5]) < 1);
});

test('verdict 阈值：样本不足优先于相关性', () => {
  assert.equal(verdictOf(2, 0.95).code, 'insufficient');
  assert.equal(verdictOf(6, 0.75).code, 'good');
  assert.equal(verdictOf(6, 0.55).code, 'fair');
  assert.equal(verdictOf(6, 0.3).code, 'poor');
});

test('盲评队列：不带模型名、不含探针轮、跳过失败与已标注', () => {
  const run = mkRun();
  const queue = buildQueue(run, { count: 10, seed: 3, labeledIds: ['d2'] });
  assert.equal(queue.length, 4);
  for (const item of queue) {
    assert.equal('modelLabel' in item, false, '队列项不能暴露模型名');
    assert.ok(item.turns.every(t => !t.probe), '不能带探针轮');
    assert.equal(item.turns.length, 2);
    assert.ok(!['d2', 'bad'].includes(item.dialogueId));
  }
});

test('盲评队列：分层抽样覆盖低中高分', () => {
  const queue = buildQueue(mkRun(), { count: 4, seed: 5 });
  const ids = queue.map(q => q.dialogueId);
  assert.ok(ids.includes('d1'), '应包含低分样本');
  assert.ok(ids.includes('d3'), '应包含高分样本');
});

test('人工评分队列只收完整对话：中止片段和失败一样不进队', () => {
  const run = mkRun();
  // stopped 没有 score，若只排除 error，它会被当成 0 分排进最低档，
  // 反而比正常对话更容易被抽中 —— 必须显式挡掉。
  run.dialogues.push({ ...mkDialogue('halted', 'A', 0, 1), status: 'stopped', stoppedByUser: true, score: null });
  run.dialogues.push({ ...mkDialogue('halted2', 'B', 0, 1), status: 'stopped', stoppedByUser: true, score: null });
  for (const seed of [3, 5, 11, 23]) {
    const ids = buildQueue(run, { count: 10, seed }).map(q => q.dialogueId);
    assert.ok(!ids.includes('halted') && !ids.includes('halted2'), `seed=${seed} 时不该抽到中止片段`);
  }
});

test('校准：人工与裁判同序时 rho 为 1，样本数正确', () => {
  const run = mkRun();
  const labels = {
    items: {
      d1: { dims: judgeScores(1), overall: 1 },
      d2: { dims: judgeScores(3), overall: 3 },
      d3: { dims: judgeScores(5), overall: 5 }
    }
  };
  const out = calibration(run, labels);
  assert.equal(out.usable, 3);
  assert.equal(out.byDim.naturalness.n, 3);
  assert.equal(out.byDim.naturalness.spearman, 1);
  assert.equal(out.byDim.naturalness.mae, 0);
  assert.equal(out.overall.spearman, 1);
  assert.equal(out.overall.code, 'good');
  assert.equal(out.flagAgreement.n, 0);
});

test('校准：人工全给 5 分时暴露裁判更严格（负偏差）', () => {
  const run = mkRun();
  const labels = {
    items: {
      d1: { dims: judgeScores(5), overall: 5 },
      d2: { dims: judgeScores(5), overall: 5 },
      d3: { dims: judgeScores(5), overall: 5 }
    }
  };
  const out = calibration(run, labels);
  assert.ok(out.overall.bias < 0, '裁判分低于人工分，偏差应为负');
  assert.equal(out.overall.spearman, null, '人工分无变化时秩相关无定义');
});

test('进度：按模型统计已标注数量', () => {
  const run = mkRun();
  const labels = { items: { d1: { dims: judgeScores(3), overall: 3 } } };
  const p = humanProgress(run, labels);
  assert.equal(p.total, 6);
  assert.equal(p.labeled, 1);
  assert.equal(p.byModel.A.total, 3);
  assert.equal(p.byModel.A.labeled, 1);
});
