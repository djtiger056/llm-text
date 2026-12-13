/**
 * 人工盲评：队列、标签、与裁判的一致性校准
 *
 * 盲评的三条规则：
 *  1. 队列里绝不带模型名、不带任何自动分 —— 看到分数再打分，人只会给分数做注脚；
 *  2. 抽样按「每个模型的高/中/低分」分层，而不是随机抽 —— 校准需要覆盖分数段，
 *     全抽高分段会高估一致性；
 *  3. 顺序用固定种子打乱，避免「前几个都是同一模型」带来的顺序效应。
 */
import { DIMS, DIM_META, weightsOf, mulberry32 } from './score.js';
import { round } from './metrics.js';
import { judgeTo100 } from './judge.js';

/** 分层抽：每模型按总分排序后等距取点，再跨模型打乱 */
export function buildQueue(run, { count = 8, seed = 11, labeledIds = [] } = {}) {
  if (!run || !Array.isArray(run.dialogues)) return [];
  const labeled = new Set(labeledIds);
  const byModel = new Map();
  for (const d of run.dialogues) {
    // 只收完整对话：error 是模型失败，stopped 是被主动中止的半段对话，
    // 两者都不该进人工评分队列 —— 拿残缺样本给人打分，评出来的分数会被当成结论。
    // 盲评队列（buildPairQueue）本来就只收 ok，这里对齐同一口径。
    if (d.status !== 'ok') continue;
    if (labeled.has(d.id)) continue;
    if (!byModel.has(d.modelLabel)) byModel.set(d.modelLabel, []);
    byModel.get(d.modelLabel).push(d);
  }

  const picked = [];
  for (const list of byModel.values()) {
    const sorted = list.slice().sort((a, b) => ((a.score && a.score.total) || 0) - ((b.score && b.score.total) || 0));
    const want = Math.min(sorted.length, Math.max(1, Math.ceil(count / Math.max(1, byModel.size))));
    if (want === 1) {
      picked.push(sorted[Math.floor(sorted.length / 2)]);
      continue;
    }
    for (let i = 0; i < want; i += 1) {
      const idx = Math.round((i * (sorted.length - 1)) / (want - 1));
      picked.push(sorted[idx]);
    }
  }

  const rand = mulberry32(seed);
  const shuffled = picked
    .map(d => ({ d, r: rand() }))
    .sort((a, b) => a.r - b.r)
    .map(x => x.d)
    .slice(0, count);

  return shuffled.map(d => ({
    dialogueId: d.id,
    personaName: (run.config && run.config.personaName) || '',
    scenarioLabel: d.scenarioLabel,
    scriptTitle: d.scriptTitle,
    // 探针轮不给人看：那段问答会暴露「这是评测」，影响盲评判断
    turns: (d.turns || []).filter(t => !t.probe).map(t => ({ role: t.role, content: t.content })),
    judgeAvailable: !!(d.judge && d.judge.scores)
  }));
}

function averageRanks(values) {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array(values.length).fill(0);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].v === order[i].v) j += 1;
    const avg = (i + j + 2) / 2;
    for (let k = i; k <= j; k += 1) ranks[order[k].i] = avg;
    i = j + 1;
  }
  return ranks;
}

/** Spearman 秩相关（并列取平均秩） */
export function spearman(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 3) return null;
  const xs = x.slice(0, n);
  const ys = y.slice(0, n);
  const rx = averageRanks(xs);
  const ry = averageRanks(ys);
  const mx = rx.reduce((a, b) => a + b, 0) / n;
  const my = ry.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  if (!dx || !dy) return null;
  return round(num / Math.sqrt(dx * dy), 3);
}

/** 二次加权 kappa：距离越远的错分惩罚越重 */
export function quadraticWeightedKappa(a, b, min = 1, max = 5) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  const k = max - min + 1;
  const obs = Array.from({ length: k }, () => new Array(k).fill(0));
  const rowSum = new Array(k).fill(0);
  const colSum = new Array(k).fill(0);
  for (let i = 0; i < n; i += 1) {
    const ai = Math.max(min, Math.min(max, Math.round(a[i]))) - min;
    const bi = Math.max(min, Math.min(max, Math.round(b[i]))) - min;
    obs[ai][bi] += 1;
    rowSum[ai] += 1;
    colSum[bi] += 1;
  }
  let num = 0;
  let den = 0;
  for (let i = 0; i < k; i += 1) {
    for (let j = 0; j < k; j += 1) {
      const w = ((i - j) ** 2) / ((k - 1) ** 2);
      const exp = (rowSum[i] * colSum[j]) / n;
      num += w * obs[i][j];
      den += w * exp;
    }
  }
  if (!den) return 1;
  return round(1 - num / den, 3);
}

function mae(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return null;
  let s = 0;
  for (let i = 0; i < n; i += 1) s += Math.abs(a[i] - b[i]);
  return round(s / n, 1);
}

export function verdictOf(n, rho) {
  if (n < 3) return { code: 'insufficient', label: '样本不足', hint: '至少标注 3 段才能算一致性' };
  if (rho == null) return { code: 'insufficient', label: '无法计算', hint: '分数没有变化，秩相关无定义' };
  if (rho >= 0.7) return { code: 'good', label: '高度一致', hint: '裁判可用于发布判定' };
  if (rho >= 0.5) return { code: 'fair', label: '中等一致', hint: '裁判可用于诊断，不宜单独判定发布' };
  return { code: 'poor', label: '一致性偏低', hint: '先修 rubric 或增加人工样本，别急着信裁判分' };
}

/** 单维一致性 */
export function agreement(pairs) {
  const human = pairs.map(p => p.human);
  const judge = pairs.map(p => p.judge);
  const human5 = pairs.map(p => p.human5);
  const judge5 = pairs.map(p => p.judge5);
  return {
    n: pairs.length,
    spearman: spearman(human, judge),
    mae: mae(human, judge),
    qwk: quadraticWeightedKappa(human5, judge5),
    humanMean: human.length ? round(human.reduce((a, b) => a + b, 0) / human.length, 1) : null,
    judgeMean: judge.length ? round(judge.reduce((a, b) => a + b, 0) / judge.length, 1) : null,
    bias: human.length && judge.length
      ? round(judge.reduce((a, b) => a + b, 0) / judge.length - human.reduce((a, b) => a + b, 0) / human.length, 1)
      : null
  };
}

/**
 * 人工 vs 裁判：逐维 + 总分。
 * 只统计「人工和裁判都存在」的样本，缺裁判的段落直接跳过，不拿 0 补。
 */
export function calibration(run, labelDoc) {
  const items = (labelDoc && labelDoc.items) || {};
  const dialogues = new Map((run.dialogues || []).map(d => [d.id, d]));
  const rows = [];

  for (const [id, label] of Object.entries(items)) {
    const d = dialogues.get(id);
    if (!d || !d.judge || !d.judge.scores || !label || !label.dims) continue;
    const human = {};
    const judge = {};
    for (const dim of DIMS) {
      const h = Number(label.dims[dim]);
      const j = Number(d.judge.scores[dim]);
      if (!Number.isFinite(h) || !Number.isFinite(j)) continue;
      human[dim] = h;
      judge[dim] = j;
    }
    rows.push({ dialogue: d, label, human, judge });
  }

  const byDim = {};
  for (const dim of DIMS) {
    const pairs = rows
      .filter(r => Number.isFinite(r.human[dim]) && Number.isFinite(r.judge[dim]))
      .map(r => ({
        human: judgeTo100(r.human[dim]),
        judge: judgeTo100(r.judge[dim]),
        human5: r.human[dim],
        judge5: r.judge[dim]
      }));
    const stat = agreement(pairs);
    byDim[dim] = { ...stat, ...verdictOf(stat.n, stat.spearman) };
  }

  const totalPairs = rows
    .filter(r => Number.isFinite(Number(r.label.overall)) && r.dialogue.score && Number.isFinite(r.dialogue.score.total))
    .map(r => ({
      human: judgeTo100(Number(r.label.overall)),
      judge: r.dialogue.score.total,
      human5: Number(r.label.overall),
      // 总分是 0-100，转回 1-5 才能算 kappa
      judge5: Math.max(1, Math.min(5, Math.round(r.dialogue.score.total / 25) + 1))
    }));
  const totalStat = agreement(totalPairs);

  const flagPairs = rows.filter(r => r.label.flags && typeof r.label.flags.roleBreak === 'boolean' && r.dialogue.judge);
  const roleBreakAgree = flagPairs.length
    ? round(flagPairs.filter(r => r.label.flags.roleBreak === !!r.dialogue.judge.roleBreak).length / flagPairs.length, 3)
    : null;

  return {
    labeled: Object.keys(items).length,
    usable: rows.length,
    byDim,
    overall: { ...totalStat, ...verdictOf(totalStat.n, totalStat.spearman) },
    flagAgreement: { roleBreak: roleBreakAgree, n: flagPairs.length },
    weights: weightsOf(run.config && run.config.profile)
  };
}

/** 人工评审进度（按模型分组只用于统计，不显示在盲评卡片上） */
export function humanProgress(run, labelDoc) {
  const items = (labelDoc && labelDoc.items) || {};
  const byModel = {};
  for (const d of run.dialogues || []) {
    byModel[d.modelLabel] = byModel[d.modelLabel] || { total: 0, labeled: 0 };
    byModel[d.modelLabel].total += 1;
    if (items[d.id]) byModel[d.modelLabel].labeled += 1;
  }
  return {
    total: (run.dialogues || []).length,
    labeled: Object.keys(items).length,
    byModel
  };
}

/** 盲评 A/B 队列：同一脚本下两个不同模型，随机决定谁当甲 */
export function buildPairQueue(run, { count = 6, seed = 23, votedKeys = [] } = {}) {
  const voted = new Set(votedKeys);
  const groups = new Map();
  for (const d of run.dialogues || []) {
    if (d.status !== 'ok' || !d.scriptId) continue;
    const turns = (d.turns || []).filter(t => !t.probe);
    if (!turns.length) continue;
    if (!groups.has(d.scriptId)) groups.set(d.scriptId, []);
    groups.get(d.scriptId).push({ d, turns });
  }

  const candidates = [];
  for (const [scriptId, list] of groups) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        if (list[i].d.modelLabel === list[j].d.modelLabel) continue;
        const key = [list[i].d.id, list[j].d.id].sort().join('|');
        if (voted.has(key)) continue;
        candidates.push({ scriptId, a: list[i], b: list[j], key });
      }
    }
  }

  const rand = mulberry32(seed);
  const shuffled = candidates.map(c => ({ c, r: rand() })).sort((x, y) => x.r - y.r).map(x => x.c).slice(0, count);

  return shuffled.map(c => {
    // 随机决定甲乙，避免「左边总是第一个模型」
    const flip = rand() < 0.5;
    const first = flip ? c.b : c.a;
    const second = flip ? c.a : c.b;
    return {
      pairKey: c.key,
      scenarioLabel: first.d.scenarioLabel,
      scriptTitle: first.d.scriptTitle,
      a: { id: first.d.id, turns: first.turns },
      b: { id: second.d.id, turns: second.turns }
    };
  });
}

/**
 * 人工 A/B 与裁判 A/B 的一致率。
 * 只在「同一对对话」都被两边评过时计入；任一裁判缺席则跳过，不补 0。
 */
export function pairCalibration(run, pairwiseDoc, voteDoc) {
  const votes = (voteDoc && voteDoc.items) || {};
  const pairs = (pairwiseDoc && pairwiseDoc.pairs) || [];
  const byIds = new Map();
  for (const p of pairs) {
    if (!p.winner) continue;
    const key = [p.aId, p.bId].sort().join('|');
    byIds.set(key, p);
  }

  const dialogues = new Map((run.dialogues || []).map(d => [d.id, d]));
  const rows = [];
  for (const [key, vote] of Object.entries(votes)) {
    const judge = byIds.get(key);
    if (!judge) continue;
    const humanLabel = vote.winnerLabel;
    const judgeLabel = judge.winner === 'a' ? judge.aLabel : (judge.winner === 'b' ? judge.bLabel : '平');
    rows.push({
      key,
      human: humanLabel,
      judge: judgeLabel,
      agree: humanLabel === judgeLabel,
      humanModel: dialogues.get(vote.aId) ? dialogues.get(vote.aId).modelLabel : null
    });
  }

  const n = rows.length;
  return {
    n,
    agree: rows.filter(r => r.agree).length,
    agreement: n ? round(rows.filter(r => r.agree).length / n, 3) : null,
    ties: rows.filter(r => r.human === '平').length,
    rows: rows.slice(0, 50)
  };
}

export { DIM_META };
