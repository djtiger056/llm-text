/**
 * 证据融合 → 结论档位
 *
 * 原则：
 * - 指纹是主证据，但它是闭集归因，不能单凭它定罪；
 * - 能力抽检负责「降智」，有基线时按同一套题对比，没有基线才用绝对阈值；
 * - 协议取证只作辅证；
 * - 混流优先于替换（多轮出现两个候选时，先怀疑路由而不是整体换掉）。
 */
import { compareRates } from './stats.js';

export const VERDICTS = {
  consistent: { label: '与申报一致', tone: 'ok', desc: '指纹、能力、协议三层证据一致。' },
  suspect_swap: { label: '疑似模型替换', tone: 'bad', desc: '指纹更指向另一个模型，且能力水位也偏离。' },
  suspect_downgrade: { label: '疑似降级 / 降智', tone: 'warn', desc: '身份可能对得上，但能力、思考或输出完整性明显异常。' },
  suspect_mixed: { label: '疑似混流路由', tone: 'bad', desc: '多轮指纹指向不同模型，疑似部分流量走了便宜模型。' },
  unknown_model: { label: '参考库未覆盖', tone: 'info', desc: '只能给出「最像」的候选，不能据此判断真假。' },
  insufficient: { label: '证据不足', tone: 'muted', desc: '有效样本太少或关键探针失败，无法下结论。' }
};

export function normalizeModelName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 申报名与归因名的宽松匹配：允许日期/版本后缀 */
export function modelMatches(declared, actual) {
  const a = normalizeModelName(declared);
  const b = normalizeModelName(actual);
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  return long.startsWith(short) && long.length - short.length <= 12;
}

function dim(id, label, verdict, detail, score) {
  return { id, label, verdict, detail, score };
}

/**
 * @param {object} input
 * @param {string} input.declaredModel
 * @param {object} input.fingerprint  summarizeFingerprint() 的结果
 * @param {object} input.capability   { summary, results, thinking }
 * @param {object} input.protocol     { checks }
 */
export function scoreVerification(input) {
  const { declaredModel, fingerprint, capability, protocol } = input || {};
  const fp = fingerprint || { validRounds: 0, distribution: [] };
  const cap = capability || { summary: { total: 0, passRate: 0 }, results: [], thinking: null };
  const checks = (protocol && protocol.checks) || [];

  const dimensions = [];

  /* ---------- 身份 ---------- */
  const top = (fp.distribution && fp.distribution[0]) || null;
  const topProb = top ? top.avgProbability : null;
  const matched = top ? modelMatches(declaredModel, top.model) : false;

  let identityVerdict = 'skipped';
  let identityDetail = '指纹探针未产生有效样本';
  if (!top && fp.failures && fp.failures[0] && fp.failures[0].error) {
    identityDetail += `：${String(fp.failures[0].error).slice(0, 160)}`;
  }
  if (top) {
    if (matched) {
      identityVerdict = 'pass';
      identityDetail = `归因指向 ${top.name || top.model}，与申报一致` +
        (typeof topProb === 'number' ? `（闭集概率 ${(topProb * 100).toFixed(0)}%）` : '（无校准概率）');
    } else if (typeof topProb === 'number' && topProb >= 0.55) {
      identityVerdict = 'fail';
      identityDetail = `归因指向 ${top.name || top.model}，而不是申报的 ${declaredModel}` +
        `（闭集概率 ${(topProb * 100).toFixed(0)}%）`;
    } else {
      identityVerdict = 'warn';
      identityDetail = `最像 ${top.name || top.model}，但证据强度不足，不能判定替换`;
    }
  }
  dimensions.push(dim('identity', '身份指纹', identityVerdict, identityDetail, topProb));

  /* ---------- 能力 ---------- */
  const total = cap.summary ? cap.summary.total : 0;
  const passed = cap.summary ? cap.summary.passed : 0;
  const base = input && input.baseline && input.baseline.total > 0 ? input.baseline : null;

  /*
   * 专项题（糖果 / 鹈鹕）是可选加项：按题型从 byType 里单独取，
   * 不掺进基线对比的通过率 —— 两次勾选不同、或基线采集时没勾，都会让对比失真。
   */
  const byType = cap.summary && cap.summary.byType ? cap.summary.byType : null;
  const sumTypes = (types) => {
    let p = 0;
    let t = 0;
    for (const k of types) {
      const s = byType && byType[k];
      if (!s) continue;
      p += s.passed || 0;
      t += s.total || 0;
    }
    return { passed: p, total: t };
  };
  const BASE_TYPES = ['math', 'instruction', 'code'];
  // 只有程序判分的专项题参与统计；visual 是人工审核题，不进分母
  const EXTRA_TYPES = ['reasoning'];
  const manualCount = (cap.summary && cap.summary.manual) || 0;

  // 老报告 / 手工构造的输入没有 byType，退回整体口径
  const baseStats = byType ? sumTypes(BASE_TYPES) : { passed, total };
  const extrasStats = byType && sumTypes(EXTRA_TYPES).total > 0 ? sumTypes(EXTRA_TYPES) : null;
  const baseRate = baseStats.total ? baseStats.passed / baseStats.total : 0;

  let capVerdict = 'skipped';
  let capDetail = '未运行能力题';
  let capCompare = null;

  if (total > 0 && baseStats.total === 0) {
    // 只勾了专项题、没跑基础题：能力维度留空，专项题单独成行
    capDetail = '未运行基础题';
  } else if (total > 0) {
    const cmpBase = baseStats;
    if (base) {
      const cmp = compareRates(cmpBase.passed, cmpBase.total, base.passed, base.total);
      capCompare = {
        baselinePassed: base.passed,
        baselineTotal: base.total,
        baselinePassRate: cmp.baseline.p,
        currentPassed: cmpBase.passed,
        currentTotal: cmpBase.total,
        currentPassRate: cmp.current.p,
        extrasOnly: extrasStats,
        delta: cmp.delta,
        significant: cmp.significant,
        baselineName: base.name || base.id,
        baselineModel: base.declaredModel || base.model
      };
      const deltaPct = Math.round((cmp.delta || 0) * 100);
      if (cmp.delta <= -0.3) { capVerdict = 'fail'; }
      else if (cmp.delta <= -0.15) { capVerdict = 'warn'; }
      else { capVerdict = 'pass'; }

      capDetail = `基础题 ${cmpBase.passed}/${cmpBase.total}（${(cmp.current.p * 100).toFixed(0)}%）` +
        ` vs 基线 ${base.passed}/${base.total}（${(cmp.baseline.p * 100).toFixed(0)}%）` +
        `，${deltaPct >= 0 ? '+' : ''}${deltaPct} 个百分点` +
        (cmp.significant ? '，统计显著' : '') +
        (extrasStats ? `；另有专项题 ${extrasStats.passed}/${extrasStats.total}（不计入对比）` : '');
    } else {
      if (baseRate >= 0.75) { capVerdict = 'pass'; }
      else if (baseRate >= 0.5) { capVerdict = 'warn'; }
      else { capVerdict = 'fail'; }
      capDetail = `基础题 ${cmpBase.passed}/${cmpBase.total}（${(baseRate * 100).toFixed(0)}%）` +
        (extrasStats ? ` + 专项题 ${extrasStats.passed}/${extrasStats.total}` : '') +
        '，无基线对照';
    }
  }
  dimensions.push(dim('capability', '能力抽检', capVerdict, capDetail, baseRate));

  // 专项题单独一行：只作证据，不参与结论推导（题量少、且可视化题是人工审核）
  if ((extrasStats && extrasStats.total > 0) || manualCount > 0) {
    const parts = [];
    let ev = 'info';
    let er = null;
    if (extrasStats && extrasStats.total > 0) {
      er = extrasStats.passed / extrasStats.total;
      ev = er >= 0.66 ? 'pass' : (er > 0 ? 'warn' : 'fail');
      parts.push(`糖果题 ${extrasStats.passed}/${extrasStats.total}`);
    }
    if (manualCount > 0) {
      parts.push(`${manualCount} 张图待人工审核`);
    }
    dimensions.push(dim(
      'extras',
      '降智专项题',
      ev,
      `${parts.join('，')}（可选加项，不改结论）`,
      er
    ));
  }

  /* ---------- 思考 ---------- */
  const th = cap.thinking || null;
  let thinkVerdict = 'skipped';
  let thinkDetail = th ? '未开启思考，跳过' : '没有可用的思考数据';
  if (th && th.requested) {
    if (th.reported && th.ratio != null && th.ratio < 0.02) {
      thinkVerdict = 'warn';
      thinkDetail = `已开启思考，但 reasoning_tokens 占比仅 ${(th.ratio * 100).toFixed(1)}%`;
    } else if (!th.reported && th.looksLikeThinkingModel) {
      thinkVerdict = 'warn';
      thinkDetail = '模型应支持思考，但响应里完全没有思考内容或 reasoning_tokens';
    } else if (th.reported) {
      thinkVerdict = 'pass';
      thinkDetail = `思考 token 占比 ${(th.ratio * 100).toFixed(1)}%`;
    } else {
      thinkVerdict = 'info';
      thinkDetail = '响应未上报 reasoning_tokens，无法判断是否被关思考';
    }
  }
  dimensions.push(dim('thinking', '思考行为', thinkVerdict, thinkDetail, th ? th.ratio : null));

  /* ---------- 截断 ---------- */
  const trunc = cap.truncation || null;
  let truncVerdict = 'skipped';
  let truncDetail = '没有生成数据';
  if (trunc && trunc.samples > 0) {
    if (trunc.ratio > 0.2) { truncVerdict = 'warn'; }
    else { truncVerdict = 'pass'; }
    truncDetail = `finish_reason=length 占 ${(trunc.ratio * 100).toFixed(0)}%（${trunc.lengthCount}/${trunc.samples}）`;
  }
  dimensions.push(dim('truncation', '输出完整性', truncVerdict, truncDetail, trunc ? trunc.ratio : null));

  /* ---------- 协议 ---------- */
  const failed = checks.filter(c => c.verdict === 'fail').length;
  const warned = checks.filter(c => c.verdict === 'warn').length;
  let protoVerdict = 'skipped';
  let protoDetail = '未运行协议探针';
  if (checks.length) {
    if (failed >= 2) { protoVerdict = 'fail'; }
    else if (failed >= 1 || warned >= 2) { protoVerdict = 'warn'; }
    else { protoVerdict = 'pass'; }
    protoDetail = `${checks.length} 项检查：${failed} 项失败，${warned} 项可疑`;
  }
  dimensions.push(dim('protocol', '协议取证', protoVerdict, protoDetail, null));

  /* ---------- 上下文窗口 ---------- */
  const ctxProbe = input && input.context;
  let contextVerdict = 'skipped';
  let contextDetail = '未运行上下文探针';
  if (ctxProbe && Array.isArray(ctxProbe.results) && ctxProbe.results.length) {
    contextVerdict = ctxProbe.verdict || 'info';
    contextDetail = ctxProbe.results
      .map(r => `${r.chars} 字${r.found ? ' ✓' : ' ✗'}`)
      .join(' / ');
  }
  dimensions.push(dim('context', '上下文窗口', contextVerdict, contextDetail, null));

  /* ---------- 综合 ---------- */
  const hasFp = fp.validRounds > 0;
  const hasCap = total > 0;
  // 指纹没跑出有效样本时，能力题全挂不能单独定罪：可能是格式不兼容或额度被截断
  const identityKnown = identityVerdict === 'pass' || identityVerdict === 'warn';

  let verdict = 'insufficient';
  if (hasFp || hasCap) {
    if (fp.mixed && fp.secondShare >= 0.2) {
      verdict = 'suspect_mixed';
    } else if (identityVerdict === 'fail') {
      verdict = 'suspect_swap';
    } else if (identityKnown && capVerdict === 'fail') {
      verdict = 'suspect_downgrade';
    } else if (identityKnown && capVerdict === 'warn'
      && (thinkVerdict === 'warn' || truncVerdict === 'warn')) {
      verdict = 'suspect_downgrade';
    } else if (thinkVerdict === 'warn' && truncVerdict === 'warn') {
      verdict = 'suspect_downgrade';
    } else if (identityVerdict === 'pass' && contextVerdict === 'fail') {
      // 上游明确报 context length 超限，是硬证据：窗口比申报的小
      verdict = 'suspect_downgrade';
    } else if (identityVerdict === 'warn') {
      verdict = 'unknown_model';
    } else if (identityVerdict === 'pass' && (capVerdict === 'pass' || capVerdict === 'skipped')) {
      verdict = 'consistent';
    } else if (identityVerdict === 'pass' && capVerdict === 'warn') {
      verdict = 'suspect_downgrade';
    } else if (protoVerdict === 'fail' && hasCap) {
      verdict = 'suspect_downgrade';
    }
  }

  // 置信度：轮次越多、能力题越多、概率越明确越高
  let confidence = 'low';
  if (fp.validRounds >= 3 && hasCap) confidence = 'medium';
  if (fp.validRounds >= 3 && hasCap && typeof topProb === 'number' && topProb >= 0.6) confidence = 'medium';
  if (fp.validRounds >= 5 && total >= 16) confidence = 'high';

  if (verdict === 'insufficient' && (fp.failedRounds > 0 || checks.some(c => c.id === 'connect' && c.verdict === 'fail'))) {
    confidence = 'low';
  }

  const evidence = [];
  if (top) {
    evidence.push({
      id: 'identity-top',
      verdict: identityVerdict,
      text: `指纹主导候选：${top.name || top.model}（${top.count}/${fp.validRounds} 轮）`
    });
  }
  for (const d of dimensions) {
    if (d.verdict !== 'skipped') evidence.push({ id: d.id, verdict: d.verdict, text: `${d.label}：${d.detail}` });
  }

  return {
    verdict,
    ...VERDICTS[verdict],
    confidence,
    declaredModel,
    dimensions,
    evidence,
    capabilityCompare: capCompare,
    suggestions: suggestionsFor(verdict, { fp, cap, protocol, declaredModel, capCompare })
  };
}

function suggestionsFor(verdict, ctx) {
  switch (verdict) {
    case 'suspect_swap':
      return [
        '换官方直连（或另一家渠道）用同一套题复测，确认是否为渠道映射问题',
        '核对渠道文档里的模型别名，有些中转站会把旧版本映射到新名字',
        '如果官方直连也指向同一候选，可能是模型版本本身更新，不是替换'
      ];
    case 'suspect_downgrade': {
      const tips = [];
      if (ctx.capCompare && typeof ctx.capCompare.delta === 'number' && ctx.capCompare.delta < 0) {
        tips.push(
          `与基线「${ctx.capCompare.baselineName || '未命名'}」相比通过率下降 ` +
          `${Math.abs(Math.round(ctx.capCompare.delta * 100))} 个百分点 —— 先确认两次的思考设置、题数、温度一致`
        );
      }
      tips.push(
        '确认思考开关与 effort 档位是否与平时一致（思考被关会显著掉分）',
        '用官方直连跑同一套题做对照，排除题库难度波动',
        '检查响应里的 finish_reason，确认不是 max_tokens 被中转站改小'
      );
      return tips;
    }
    case 'suspect_mixed':
      return [
        '把指纹轮次加到 6-10 轮，并间隔几分钟分批跑，排除单次路由抖动',
        '在不同时段各跑一次，混流通常与并发/负载相关',
        '核对计费倍率与官方价差，明显低于成本价的渠道优先怀疑'
      ];
    case 'unknown_model':
      return [
        '该模型不在参考库，指纹只能给「最像」候选，不能判定真假',
        '用官方直连采集同题基线，再做通过率对照',
        '如果模型名带日期后缀，尝试用基础名再测一次'
      ];
    case 'insufficient':
      return [
        '检查地址、Key、余额与模型权限；协议探针失败通常先看这里',
        '把超时调到 120s，思考模型生成 300 个数字可能需要更久',
        '降低思考预算，避免额度被思考吃光导致输出截断'
      ];
    default:
      return [
        '保留本次报告，隔一段时间复测一次，看主导候选是否漂移',
        '需要更强证据时，用官方直连跑同一套题做基线对照'
      ];
  }
}
