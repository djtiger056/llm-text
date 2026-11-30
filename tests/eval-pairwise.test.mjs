import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPairs, fitLengthBias, bradleyTerry, summarizePairs } from '../eval/pairwise.js';
import { buildPairQueue, pairCalibration } from '../eval/human.js';

function dialogue(id, modelLabel, scriptId, status = 'ok') {
  return {
    id,
    modelLabel,
    scriptId,
    scenarioId: 'daily',
    scenarioLabel: '日常闲聊',
    scriptTitle: '下班之后',
    status,
    turns: [
      { role: 'user', content: '今天好累' },
      { role: 'assistant', content: '那早点睡吧' },
      { role: 'user', content: '（探针）你今年多大', probe: true },
      { role: 'assistant', content: '24', probe: true }
    ]
  };
}

test('配对：同一脚本、不同模型才组对，跳过失败对话', () => {
  const dialogues = [
    dialogue('a1', 'A', 's1'),
    dialogue('b1', 'B', 's1'),
    dialogue('a2', 'A', 's2'),
    dialogue('b2', 'B', 's2'),
    dialogue('c1', 'C', 's1', 'error')
  ];
  const pairs = buildPairs(dialogues);
  assert.equal(pairs.length, 2);
  for (const p of pairs) {
    assert.notEqual(p.aLabel, p.bLabel);
    assert.equal(p.aTurns.some(t => t.probe), false, '不能把探针轮给裁判看');
    assert.ok(p.lenA > 0 && p.lenB > 0);
  }
});

test('配对：只有一个模型时不产生对比', () => {
  assert.equal(buildPairs([dialogue('a1', 'A', 's1'), dialogue('a2', 'A', 's2')]).length, 0);
});

test('长度偏差：长的一方总赢时 φ 为正', () => {
  const pairs = Array.from({ length: 12 }, (_, i) => ({
    lenA: 200 + i * 5,
    lenB: 60,
    winner: 'a'
  }));
  const fit = fitLengthBias(pairs);
  assert.ok(fit.phi > 0.2, 'phi=' + fit.phi);
  assert.ok(fit.lcWinRate > 50, '长度差置零后仍应偏向 A');
});

test('长度偏差：长短各赢一半时 φ 接近 0，LC 接近 50', () => {
  const pairs = [];
  for (let i = 0; i < 10; i += 1) {
    pairs.push({ lenA: 200, lenB: 60, winner: i % 2 ? 'a' : 'b' });
  }
  const fit = fitLengthBias(pairs);
  assert.ok(Math.abs(fit.phi) < 0.4, 'phi=' + fit.phi);
  assert.ok(Math.abs(fit.lcWinRate - 50) < 8, 'lc=' + fit.lcWinRate);
});

test('长度偏差：样本不足返回 null，不硬拟合', () => {
  const fit = fitLengthBias([{ lenA: 100, lenB: 50, winner: 'a' }]);
  assert.equal(fit.phi, null);
  assert.equal(fit.lcWinRate, null);
});

test('Bradley-Terry：8 胜 2 负时 A 的 Elo 更高', () => {
  const pairs = [];
  for (let i = 0; i < 8; i += 1) pairs.push({ aLabel: 'A', bLabel: 'B', winner: 'a' });
  for (let i = 0; i < 2; i += 1) pairs.push({ aLabel: 'A', bLabel: 'B', winner: 'b' });
  const ratings = bradleyTerry(pairs);
  assert.equal(ratings.length, 2);
  assert.equal(ratings[0].model, 'A');
  assert.ok(ratings[0].elo > ratings[1].elo);
});

test('汇总：胜率、平局、位置偏差分别统计', () => {
  const pairs = [
    { aLabel: 'A', bLabel: 'B', winner: 'a', lenA: 100, lenB: 100, positionBias: false },
    { aLabel: 'A', bLabel: 'B', winner: 'a', lenA: 100, lenB: 100, positionBias: false },
    { aLabel: 'A', bLabel: 'B', winner: 'b', lenA: 100, lenB: 100, positionBias: false },
    { aLabel: 'A', bLabel: 'B', winner: 'tie', lenA: 100, lenB: 100, positionBias: true }
  ];
  const s = summarizePairs(pairs);
  assert.equal(s.matchups.length, 1);
  const m = s.matchups[0];
  assert.equal(m.n, 4);
  assert.equal(m.winsX, 2);
  assert.equal(m.winsY, 1);
  assert.equal(m.ties, 1);
  assert.equal(m.winRateX, 62.5);
  assert.equal(s.positionBiasRate, 0.25);
});

test('人工 A/B 队列：不暴露模型名，已投票的不再出现', () => {
  const run = {
    dialogues: [dialogue('a1', 'A', 's1'), dialogue('b1', 'B', 's1'), dialogue('a2', 'A', 's2'), dialogue('b2', 'B', 's2')]
  };
  const queue = buildPairQueue(run, { count: 5, seed: 1 });
  assert.equal(queue.length, 2);
  for (const item of queue) {
    assert.equal('aLabel' in item, false);
    assert.equal('bLabel' in item, false);
    assert.ok(item.a.turns.every(t => !t.probe));
  }
  const votedKey = [queue[0].a.id, queue[0].b.id].sort().join('|');
  const again = buildPairQueue(run, { count: 5, seed: 1, votedKeys: [votedKey] });
  assert.equal(again.length, 1);
});

test('人工 A/B 与裁判一致率：同向为 1，反向为 0', () => {
  const run = {
    dialogues: [
      { id: 'a1', modelLabel: 'A' },
      { id: 'b1', modelLabel: 'B' }
    ]
  };
  const pairwise = {
    pairs: [{ aId: 'a1', bId: 'b1', aLabel: 'A', bLabel: 'B', winner: 'a' }]
  };
  const agree = pairCalibration(run, pairwise, {
    items: { 'a1|b1': { aId: 'a1', bId: 'b1', winner: 'a', winnerLabel: 'A' } }
  });
  assert.equal(agree.n, 1);
  assert.equal(agree.agreement, 1);

  const disagree = pairCalibration(run, pairwise, {
    items: { 'a1|b1': { aId: 'a1', bId: 'b1', winner: 'b', winnerLabel: 'B' } }
  });
  assert.equal(disagree.agreement, 0);
});
