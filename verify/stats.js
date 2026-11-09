/**
 * 统计工具：指纹多轮汇总 + Wilson 区间 + 二项检验。
 *
 * 混流判断不能只看「第二候选出现了几次」：6 轮里出现 2 次可能是误归因。
 * 这里用二项尾概率检验它是否显著高于「偶发误归因」的基线（默认 5%）。
 */

export function wilsonInterval(success, total, z = 1.96) {
  if (!total) return { low: 0, high: 1, p: 0 };
  const p = success / total;
  const denom = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denom;
  return {
    p,
    low: Math.max(0, centre - margin),
    high: Math.min(1, centre + margin)
  };
}

function combination(n, k) {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/**
 * P(X >= k)，X ~ Binomial(n, p)。n 很小（<= 10），直接精确求和。
 * @param {number} k 观察到的最少次数
 * @param {number} n 总轮次
 * @param {number} p 零假设下的单轮概率
 */
export function binomialTail(k, n, p = 0.05) {
  if (!Number.isFinite(n) || n <= 0) return 1;
  const kk = Math.max(0, Math.min(n, Math.round(k)));
  let sum = 0;
  for (let i = kk; i <= n; i++) {
    sum += combination(n, i) * Math.pow(p, i) * Math.pow(1 - p, n - i);
  }
  return Math.min(1, Math.max(0, sum));
}

/**
 * 两组通过率对比：返回 Wilson 区间、差值、是否统计显著（区间不重叠）。
 * 12 题对 12 题的样本下，差 30 个百分点通常不显著 —— 所以不能只看 significant。
 */
export function compareRates(currentPassed, currentTotal, baselinePassed, baselineTotal) {
  const current = wilsonInterval(currentPassed, currentTotal);
  const baseline = wilsonInterval(baselinePassed, baselineTotal);
  return {
    current,
    baseline,
    delta: (currentTotal && baselineTotal) ? current.p - baseline.p : null,
    significant: !!(currentTotal && baselineTotal && current.high < baseline.low)
  };
}

/**
 * @param {Array<{analysis:object|null, error?:string}>} rounds
 */
export function summarizeFingerprint(rounds) {
  const valid = [];
  const failed = [];
  for (const r of rounds || []) {
    const a = r && r.analysis;
    if (a && (a.decision === 'scored' || a.decision === 'partial') && a.prediction) {
      valid.push(a);
    } else {
      failed.push({ error: (r && r.error) || (a && a.evidence && a.evidence.reason) || '无有效归因' });
    }
  }

  const buckets = new Map();
  for (const a of valid) {
    const key = a.prediction;
    const b = buckets.get(key) || { model: key, name: a.prediction_name || key, count: 0, probabilities: [] };
    b.count++;
    b.probabilities.push(typeof a.probability === 'number' ? a.probability : 0);
    buckets.set(key, b);
  }

  const distribution = [...buckets.values()]
    .map(b => ({
      model: b.model,
      name: b.name,
      count: b.count,
      share: valid.length ? b.count / valid.length : 0,
      avgProbability: b.probabilities.length
        ? b.probabilities.reduce((x, y) => x + y, 0) / b.probabilities.length
        : 0,
      interval: wilsonInterval(b.count, valid.length)
    }))
    .sort((a, b) => b.count - a.count || b.avgProbability - a.avgProbability);

  const dominant = distribution[0] || null;
  const second = distribution[1] || null;

  // 偶发误归因按 5% 估计；第二候选既要有量（>=2 次、>=20%），也要显著高于噪声
  const pValue = second ? binomialTail(second.count, valid.length, 0.05) : 1;
  const mixed = valid.length >= 4
    && !!second
    && second.count >= 2
    && second.share >= 0.2
    && pValue < 0.05;

  return {
    rounds: rounds ? rounds.length : 0,
    validRounds: valid.length,
    failedRounds: failed.length,
    failures: failed.slice(0, 4),
    distribution,
    dominant: dominant ? dominant.model : null,
    dominantShare: dominant ? dominant.share : 0,
    second: second ? second.model : null,
    secondShare: second ? second.share : 0,
    secondCount: second ? second.count : 0,
    pValue: second ? Number(pValue.toFixed(4)) : null,
    mixed,
    note: valid.length === 0
      ? '没有有效归因'
      : (valid.length < 4
        ? '有效轮次少于 4 轮，只能看主导候选，不能判定混流'
        : (mixed
          ? `第二候选 ${second.count}/${valid.length} 轮（p=${pValue.toFixed(3)}），显著高于偶发误归因`
          : '各轮指向同一候选，或第二候选未达到显著水平'))
  };
}

export function summarizeCapability(results) {
  const list = Array.isArray(results) ? results : [];
  const byType = {};
  let passed = 0;
  let score = 0;
  let counted = 0;
  let manual = 0;
  for (const r of list) {
    // 人工审核题（鹈鹕图）不判分：不进通过率、不进分母，单独计数
    if (r.manual) { manual++; continue; }
    const t = byType[r.type] || { total: 0, passed: 0, score: 0 };
    t.total++;
    if (r.pass) { t.passed++; passed++; }
    t.score += Number(r.score) || 0;
    score += Number(r.score) || 0;
    byType[r.type] = t;
    counted++;
  }
  return {
    total: counted,
    passed,
    passRate: counted ? passed / counted : 0,
    score: counted ? score / counted : 0,
    manual,
    byType
  };
}
