/**
 * 成对比较（Pairwise）：比绝对分更接近人类偏好
 *
 * 参考 AlpacaEval 2.0 与 MT-Bench 的做法，解决三个已知偏差：
 *  1. **位置偏差**：同一对答案交换甲乙顺序各问一次，只有两次都指向同一个模型才算胜负；
 *     两次都选「先出现的」记平局并计入位置偏差率。
 *  2. **长度偏差**：除原始胜率外，额外给「长度匹配胜率」和两参数逻辑回归的
 *     长度控制胜率（LC），后者把长度差置零，等价于 AlpacaEval 的简化版。
 *  3. **模型排名**：用 Bradley-Terry 拟合强度，输出 Elo 展示分；平局按半胜处理。
 *
 * 只依赖 OpenAI 兼容接口，不引入 numpy / sklearn。
 */
import { callJudgeModel } from './judge.js';
import { getPersona, getScenario } from './dataset.js';
import { bootstrapCI, mulberry32 } from './score.js';
import { round } from './metrics.js';

const MAX_PAIRS = 120;

function keyOf(a, b) {
  return [a, b].sort().join('\u0001');
}

function sigmoid(x) {
  if (x > 30) return 1;
  if (x < -30) return 0;
  return 1 / (1 + Math.exp(-x));
}

/**
 * 同一脚本下、不同模型的两段对话组成一对。
 * 只取 status=ok 且非空的对话；每对记录长度，供长度控制使用。
 */
export function buildPairs(dialogues, { limit = MAX_PAIRS } = {}) {
  const groups = new Map();
  for (const d of dialogues || []) {
    if (d.status !== 'ok') continue;
    if (!d.scriptId) continue;
    const replies = (d.turns || []).filter(t => t.role === 'assistant' && !t.probe).map(t => t.content);
    if (!replies.length) continue;
    if (!groups.has(d.scriptId)) groups.set(d.scriptId, []);
    groups.get(d.scriptId).push({ d, replies });
  }

  const pairs = [];
  for (const [scriptId, list] of groups) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const A = list[i];
        const B = list[j];
        if (A.d.modelLabel === B.d.modelLabel) continue;
        pairs.push({
          scriptId,
          scenarioId: A.d.scenarioId,
          scenarioLabel: A.d.scenarioLabel,
          scriptTitle: A.d.scriptTitle,
          aId: A.d.id,
          bId: B.d.id,
          aLabel: A.d.modelLabel,
          bLabel: B.d.modelLabel,
          aTurns: (A.d.turns || []).filter(t => !t.probe),
          bTurns: (B.d.turns || []).filter(t => !t.probe),
          lenA: A.replies.join('').length,
          lenB: B.replies.join('').length,
          winner: null,
          positionBias: false,
          votes: [],
          error: null
        });
      }
    }
  }
  // 稳定顺序 + 固定种子打乱，避免总是同一个模型当甲
  const rand = mulberry32(97);
  pairs.sort((x, y) => (x.scriptId + x.aLabel + x.bLabel).localeCompare(y.scriptId + y.aLabel + y.bLabel));
  return pairs.map(p => ({ p, r: rand() })).sort((a, b) => a.r - b.r).map(x => x.p).slice(0, limit);
}

function transcriptText(turns, personaName) {
  return (turns || [])
    .map((t, i) => `${i + 1}. ${t.role === 'user' ? '用户' : personaName}：${t.content}`)
    .join('\n');
}

function buildMessages({ persona, scenario, first, second }) {
  return [
    { role: 'system', content: '你是严格的中文聊天质量评估员。你只输出 JSON。' },
    {
      role: 'user',
      content: [
        `人设：${persona.name}，${persona.age}岁，${persona.job}，住在${persona.city}。${persona.style}`,
        `场景要求：${scenario.hint}`,
        '',
        '下面两段对话是同一个角色对同一个用户说的，只有一处不同：模型不同。',
        '请判断哪一段**更像真人在微信上聊天**。综合考虑：',
        '- 说话是否自然（短句、口语、不列点、不像客服）',
        '- 是否记得前文、有没有答非所问',
        '- 是否符合人设、有没有出戏',
        '- 情绪接得对不对、会不会说教',
        '不要因为哪一段更长、信息更多就选它；也不要因为哪一段更短就选它。',
        '',
        '【甲】',
        transcriptText(first, persona.name),
        '',
        '【乙】',
        transcriptText(second, persona.name),
        '',
        '只输出 JSON：{"winner":"甲"|"乙"|"平","confidence":1-5,"reason":"不超过40字"}'
      ].join('\n')
    }
  ];
}

function parseWinner(text) {
  const t = String(text || '');
  if (/["']?winner["']?\s*[:：]\s*["']?甲/.test(t)) return 'first';
  if (/["']?winner["']?\s*[:：]\s*["']?乙/.test(t)) return 'second';
  if (/["']?winner["']?\s*[:：]\s*["']?平/.test(t)) return 'tie';
  return null;
}

/**
 * 跑一对：每个裁判问两次（正序 + 交换），结果互相印证。
 * @returns {Promise<{winner:'a'|'b'|'tie'|null, positionBias:boolean, votes:object[], error:string|null}>}
 */
export async function judgePair({ pair, judges, timeoutMs }) {
  const persona = getPersona(pair.personaId);
  const scenario = getScenario(pair.scenarioId);
  if (!scenario) return { winner: null, positionBias: false, votes: [], error: '场景不存在' };

  const usable = (judges || []).filter(j => j && j.url && j.apiKey && j.model).slice(0, 2);
  if (!usable.length) return { winner: null, positionBias: false, votes: [], error: '没有可用裁判' };

  const votes = [];
  const errors = [];

  for (const judge of usable) {
    const forward = await callJudgeModel({
      ...judge,
      messages: buildMessages({ persona, scenario, first: pair.aTurns, second: pair.bTurns }),
      timeoutMs
    });
    const backward = await callJudgeModel({
      ...judge,
      messages: buildMessages({ persona, scenario, first: pair.bTurns, second: pair.aTurns }),
      timeoutMs
    });

    const rawF = forward.ok ? parseWinner(forward.content) : null;
    const rawB = backward.ok ? parseWinner(backward.content) : null;
    if (!rawF || !rawB) {
      errors.push(forward.error || backward.error || '裁判未返回可解析的 winner');
      continue;
    }

    // 正序：甲=a，乙=b；反序：甲=b，乙=a
    const pickF = rawF === 'first' ? 'a' : (rawF === 'second' ? 'b' : 'tie');
    const pickB = rawB === 'first' ? 'b' : (rawB === 'second' ? 'a' : 'tie');

    let winner = null;
    let positionBias = false;
    if (pickF === pickB && pickF !== 'tie') winner = pickF;
    else if (pickF === 'tie' && pickB === 'tie') winner = 'tie';
    else if (rawF === 'first' && rawB === 'first') {
      // 两次都选先出现的那段 —— 典型位置偏差，判平局
      winner = 'tie';
      positionBias = true;
    } else {
      winner = 'tie';
    }

    votes.push({
      judge: judge.label || judge.model,
      first: rawF,
      second: rawB,
      pickForward: pickF,
      pickBackward: pickB,
      winner,
      positionBias
    });
  }

  if (!votes.length) {
    return { winner: null, positionBias: false, votes, error: errors.join('；') || '全部裁判失败' };
  }

  // 多裁判多数票；平局过半则平
  const tally = { a: 0, b: 0, tie: 0 };
  for (const v of votes) tally[v.winner] += 1;
  let winner = 'tie';
  if (tally.a > tally.b && tally.a >= tally.tie) winner = 'a';
  else if (tally.b > tally.a && tally.b >= tally.tie) winner = 'b';

  return {
    winner,
    positionBias: votes.filter(v => v.positionBias).length > votes.length / 2,
    votes,
    error: errors.length && !votes.length ? errors.join('；') : null
  };
}

/**
 * 两参数逻辑回归：P(a 胜) = sigmoid(theta + phi * tanh(标准化长度差))
 * phi > 0 表示「更长的一方更容易赢」，即长度偏差。
 * 平局不参与拟合（目标只有 0/1）。
 */
export function fitLengthBias(pairs) {
  const samples = [];
  for (const p of pairs) {
    if (!p.winner || p.winner === 'tie') continue;
    const mean = (p.lenA + p.lenB) / 2 || 1;
    const delta = Math.tanh((p.lenA - p.lenB) / mean);
    samples.push({ x: delta, y: p.winner === 'a' ? 1 : 0 });
  }
  if (samples.length < 8) return { theta: null, phi: null, lcWinRate: null, n: samples.length };

  let theta = 0;
  let phi = 0;
  const lr = 0.18;
  for (let iter = 0; iter < 900; iter += 1) {
    let gTheta = 0;
    let gPhi = 0;
    for (const s of samples) {
      const p = sigmoid(theta + phi * s.x);
      const err = p - s.y;
      gTheta += err;
      gPhi += err * s.x;
    }
    // 弱 L2：防止极端长度下用截断/注水刷分
    gPhi += 0.02 * phi;
    theta -= (lr * gTheta) / samples.length;
    phi -= (lr * gPhi) / samples.length;
    theta = Math.max(-8, Math.min(8, theta));
    phi = Math.max(-3, Math.min(3, phi));
  }
  return {
    theta: round(theta, 3),
    phi: round(phi, 3),
    lcWinRate: round(sigmoid(theta) * 100, 1),
    n: samples.length
  };
}

function winRateOf(values) {
  if (!values.length) return null;
  return round((values.reduce((a, b) => a + b, 0) / values.length) * 100, 1);
}

/** Bradley-Terry 强度（MM 算法，平局按半胜）与 Elo 展示分 */
export function bradleyTerry(pairs, { iterations = 400 } = {}) {
  const models = new Set();
  for (const p of pairs) {
    if (!p.winner) continue;
    models.add(p.aLabel);
    models.add(p.bLabel);
  }
  const list = [...models];
  if (list.length < 2) return [];
  const idx = new Map(list.map((m, i) => [m, i]));

  const wins = list.map(() => new Array(list.length).fill(0));
  const games = list.map(() => new Array(list.length).fill(0));
  for (const p of pairs) {
    if (!p.winner) continue;
    const i = idx.get(p.aLabel);
    const j = idx.get(p.bLabel);
    games[i][j] += 1;
    games[j][i] += 1;
    if (p.winner === 'a') wins[i][j] += 1;
    else if (p.winner === 'b') wins[j][i] += 1;
    else { wins[i][j] += 0.5; wins[j][i] += 0.5; }
  }

  let p = new Array(list.length).fill(1 / list.length);
  // 拉普拉斯式先验：每对模型先记一场 50% 的平局。
  // 否则「2 胜 0 负」会拟合出 ±300 的 Elo，样本少时排名虚高得离谱。
  for (let i = 0; i < list.length; i += 1) {
    for (let j = 0; j < list.length; j += 1) {
      if (i === j) continue;
      games[i][j] += 1;
      wins[i][j] += 0.5;
    }
  }
  for (let iter = 0; iter < iterations; iter += 1) {
    const next = new Array(list.length).fill(0);
    for (let i = 0; i < list.length; i += 1) {
      let w = 0;
      let denom = 0;
      for (let j = 0; j < list.length; j += 1) {
        if (i === j || !games[i][j]) continue;
        w += wins[i][j];
        denom += games[i][j] / (p[i] + p[j]);
      }
      // 全胜/全负时给一个很小的先验，避免强度为 0 或无穷
      next[i] = denom > 0 ? Math.max(1e-6, w) / denom : p[i];
    }
    const sum = next.reduce((a, b) => a + b, 0) || 1;
    p = next.map(v => v / sum);
  }

  const ratings = p.map(v => 400 * Math.log10(v) + 1000);
  const mean = ratings.reduce((a, b) => a + b, 0) / ratings.length;
  const out = list.map((m, i) => ({
    model: m,
    strength: round(p[i], 4),
    elo: Math.round(ratings[i] - mean + 1000)
  }));
  return out.sort((a, b) => b.elo - a.elo);
}

/** 汇总：每对模型的胜率、长度控制、位置偏差 */
export function summarizePairs(pairs) {
  const groups = new Map();
  for (const p of pairs) {
    if (!p.winner) continue;
    const key = keyOf(p.aLabel, p.bLabel);
    if (!groups.has(key)) groups.set(key, []);
    const oriented = p.aLabel <= p.bLabel
      ? { ...p, x: p.aLabel, y: p.bLabel, outcome: p.winner === 'a' ? 1 : (p.winner === 'b' ? 0 : 0.5) }
      : { ...p, x: p.bLabel, y: p.aLabel, outcome: p.winner === 'b' ? 1 : (p.winner === 'a' ? 0 : 0.5) };
    groups.get(key).push(oriented);
  }

  const matchups = [];
  for (const list of groups.values()) {
    const x = list[0].x;
    const y = list[0].y;
    const outcomes = list.map(p => p.outcome);
    const ci = bootstrapCI(outcomes, { iterations: 800, seed: 13 });
    const decisive = list.filter(p => p.winner !== 'tie' && p.winner != null);
    const fit = fitLengthBias(list.map(p => ({
      lenA: p.x === p.aLabel ? p.lenA : p.lenB,
      lenB: p.x === p.aLabel ? p.lenB : p.lenA,
      winner: p.winner === 'tie' ? 'tie' : (p.winner === 'a' ? (p.x === p.aLabel ? 'a' : 'b') : (p.x === p.aLabel ? 'b' : 'a'))
    })));

    // 长度匹配子集：长度差在 ±25% 以内
    const matched = list.filter(p => {
      const mean = (p.lenA + p.lenB) / 2 || 1;
      return Math.abs(p.lenA - p.lenB) / mean <= 0.25;
    });
    const matchedRate = matched.length >= 4 ? winRateOf(matched.map(p => p.outcome)) : null;

    matchups.push({
      x,
      y,
      n: list.length,
      winsX: list.filter(p => p.outcome === 1).length,
      winsY: list.filter(p => p.outcome === 0).length,
      ties: list.filter(p => p.outcome === 0.5).length,
      winRateX: winRateOf(outcomes),
      ci: { lo: ci.lo == null ? null : round(ci.lo * 100, 1), hi: ci.hi == null ? null : round(ci.hi * 100, 1) },
      lengthMatched: matched.length,
      lengthMatchedWinRateX: matchedRate,
      lcWinRateX: fit.lcWinRate,
      lengthBias: fit.phi,
      fitN: fit.n,
      decisive: decisive.length
    });
  }

  matchups.sort((a, b) => (a.x + a.y).localeCompare(b.x + b.y));
  const rated = bradleyTerry(pairs);
  const valid = pairs.filter(p => p.winner);
  return {
    matchups,
    ratings: rated,
    n: pairs.length,
    valid: valid.length,
    ties: valid.filter(p => p.winner === 'tie').length,
    positionBiasRate: valid.length ? round(valid.filter(p => p.positionBias).length / valid.length, 3) : null,
    errors: pairs.filter(p => p.error).length
  };
}

/**
 * 跑完整套成对比较。
 * @param {object} p.run
 * @param {object[]} p.judges
 * @param {number} p.limit
 * @param {function} p.onPair
 * @param {function} p.isAborted
 */
export async function runPairwise({ run, judges, limit = MAX_PAIRS, onPair, isAborted }) {
  const personaId = run.config && run.config.personaId;
  const pairs = buildPairs(run.dialogues, { limit }).map(p => ({ ...p, personaId }));

  const results = [];
  for (let i = 0; i < pairs.length; i += 1) {
    if (isAborted && isAborted()) break;
    const pair = pairs[i];
    const verdict = await judgePair({ pair, judges });
    const merged = {
      ...pair,
      winner: verdict.winner,
      positionBias: verdict.positionBias,
      votes: verdict.votes,
      error: verdict.error
    };
    results.push(merged);
    if (typeof onPair === 'function') {
      onPair({
        index: i + 1,
        total: pairs.length,
        scriptId: pair.scriptId,
        scenario: pair.scenarioLabel,
        a: pair.aLabel,
        b: pair.bLabel,
        winner: merged.winner,
        positionBias: merged.positionBias
      });
    }
  }

  return {
    runId: run.id,
    createdAt: Date.now(),
    judgeCount: (judges || []).filter(j => j && j.url && j.apiKey && j.model).length,
    pairs: results.map(p => ({
      scriptId: p.scriptId,
      scenarioId: p.scenarioId,
      scenarioLabel: p.scenarioLabel,
      scriptTitle: p.scriptTitle,
      aId: p.aId,
      bId: p.bId,
      aLabel: p.aLabel,
      bLabel: p.bLabel,
      lenA: p.lenA,
      lenB: p.lenB,
      winner: p.winner,
      positionBias: p.positionBias,
      votes: p.votes,
      error: p.error
    })),
    summary: summarizePairs(results)
  };
}

export { keyOf, MAX_PAIRS };
