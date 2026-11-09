/**
 * 模型验真编排器
 *
 * 事件流（NDJSON）：
 *   start    开始，带预估、参考库状态、基线
 *   result   单项检查结果（协议 / 上下文 / 诱饵）
 *   round    指纹单轮归因
 *   question 能力单题结果
 *   summary  综合结论（含基线对比、混流统计、漂移）
 *   error    致命错误
 *   done     结束（无论成功失败都会发）
 */
import { randomUUID } from 'crypto';
import { normalizeEndpoint, buildThinkingParams } from '../llm-endpoint.js';
import { getDetector, bankStatus, reloadDetector, startBankAutoRefresh } from './lmfpd.js';
import { runProtocol } from './probes/protocol.js';
import { runFingerprint } from './probes/fingerprint.js';
import { runCapability } from './probes/capability.js';
import { runContextProbe } from './probes/context.js';
import { callJson } from './upstream.js';
import { generateQuestionSet } from './datasets/index.js';
import { summarizeFingerprint } from './stats.js';
import { scoreVerification, VERDICTS } from './score.js';
import { saveRun, listRuns } from './store.js';
import { saveBaseline, listBaselines, getBaseline, pickBaseline } from './baseline.js';

export class VerifyInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VerifyInputError';
    this.status = 400;
  }
}

/** 报告存取（server.js 直接用 verifyStore.listRuns / getRun / deleteRun） */
export * as verifyStore from './store.js';
/** 基线存取（server.js 直接用 baselineStore.*） */
export * as baselineStore from './baseline.js';

/**
 * 参考库热更新：上游加了新模型时不必改代码，重载数据即可。
 * startBankAutoRefresh 由 server.js 在启动时调用（定时器 unref，不阻塞退出）。
 */
export { reloadDetector, startBankAutoRefresh, bankStatus };

export const TIERS = {
  quick: {
    id: 'quick',
    label: '快检',
    desc: '指纹 1 轮 + 协议取证，适合日常抽查',
    fingerprintRounds: 1,
    capabilityCount: 0,
    contextProbe: false,
    decoys: 0,
    estimateRequests: 7,
    estimateTokens: 6000,
    estimateMs: 90000
  },
  standard: {
    id: 'standard',
    label: '标准',
    desc: '指纹 3 轮 + 12 道能力题 + 协议取证，适合采购验货',
    fingerprintRounds: 3,
    capabilityCount: 12,
    contextProbe: false,
    decoys: 1,
    estimateRequests: 27,
    estimateTokens: 23000,
    estimateMs: 360000
  },
  deep: {
    id: 'deep',
    label: '深度',
    desc: '指纹 6 轮 + 24 道能力题 + 上下文探针，适合疑似混流取证',
    fingerprintRounds: 6,
    capabilityCount: 24,
    contextProbe: true,
    contextSizes: [8000, 24000],
    decoys: 2,
    estimateRequests: 50,
    estimateTokens: 58000,
    estimateMs: 840000
  }
};

export function verifyOptions() {
  // 预加载参考库（不阻塞页面）：用户填地址/Key 的这段时间刚好下载完
  getDetector().catch(() => {});

  return {
    tiers: Object.values(TIERS).map(t => ({
      id: t.id,
      label: t.label,
      desc: t.desc,
      fingerprintRounds: t.fingerprintRounds,
      capabilityCount: t.capabilityCount,
      contextProbe: !!t.contextProbe,
      decoys: t.decoys || 0,
      estimateRequests: t.estimateRequests,
      estimateTokens: t.estimateTokens,
      estimateMs: t.estimateMs
    })),
    verdicts: VERDICTS,
    bank: bankStatus(),
    disclaimer: '结果是指纹与行为证据，不是身份认证；单次不一致不等于服务商故意替换，请结合官方直连基线与多轮复测。'
  };
}

function safeHost(endpoint) {
  try { return new URL(endpoint).host; } catch { return ''; }
}

function tailOf(key) {
  const s = String(key || '');
  return s.length <= 4 ? '****' : s.slice(-4);
}

function analysisBrief(analysis) {
  if (!analysis) return null;
  return {
    decision: analysis.decision,
    prediction: analysis.prediction,
    predictionName: analysis.prediction_name,
    family: analysis.family_prediction,
    probability: analysis.probability,
    evidence: analysis.evidence || null,
    results: (analysis.results || []).slice(0, 5).map(r => ({
      model: r.model,
      name: r.display_name,
      family: r.family,
      score: r.score,
      probability: r.probability
    }))
  };
}

/** 首次加载参考库最多等 20s，超时就先跑协议与能力探针 */
function withBankTimeout(promise, ms = 20000) {
  return Promise.race([
    promise,
    new Promise((resolve) => {
      const t = setTimeout(() => resolve({
        status: 'loading',
        error: '参考库加载超时，指纹探针将跳过（可稍后重试）'
      }), ms);
      if (typeof t.unref === 'function') t.unref();
    })
  ]);
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function baseCtx(p, endpoint, signal) {
  return {
    url: p.url,
    endpoint,
    apiKey: p.apiKey,
    model: p.model,
    declaredModel: String(p.declaredModel || p.model).trim(),
    thinking: p.thinking || { enabled: false },
    timeoutMs: Math.max(15000, Math.min(300000, Number(p.timeoutMs) || 90000)),
    fingerprintTimeoutMs: Math.max(30000, Math.min(300000, Number(p.fingerprintTimeoutMs) || 120000)),
    // 指纹要求输出约 300 个数字（≈600-900 tokens），思考模型还会额外吃掉配额，
    // 2048 实测不够（gemini-3.8-flash 只写出 17 个数字就截断）。默认抬到 4096，
    // 探针内部仍会在有效数字不足时自动翻倍重试一次。
    fingerprintMaxTokens: Math.max(1024, Math.min(16384, Number(p.fingerprintMaxTokens) || 4096)),
    signal
  };
}

/** 诱饵请求：让探测流量看起来像正常使用，降低被特判的概率。不计分。 */
async function runDecoys(ctx, count, emit) {
  const prompts = [
    '用一句话介绍杭州。',
    '把「今天天气不错」翻译成英文。'
  ];
  for (let i = 0; i < count; i++) {
    const r = await callJson({
      url: ctx.url,
      apiKey: ctx.apiKey,
      model: ctx.model,
      messages: [{ role: 'user', content: prompts[i % prompts.length] }],
      maxTokens: 64,
      temperature: 0.7,
      thinking: { style: 'none' },
      timeoutMs: Math.min(ctx.timeoutMs, 60000)
    });
    emit({
      type: 'result',
      probeId: 'decoy',
      id: `decoy-${i + 1}`,
      label: `诱饵请求 ${i + 1}`,
      verdict: r.ok ? 'info' : 'warn',
      detail: r.ok ? `正常返回（${r.elapsed}ms），用于稀释探测特征` : `失败：${String(r.error || '').slice(0, 80)}`
    });
  }
}

/**
 * @param {object} params { url, apiKey, model, declaredModel, tier, thinking, timeoutMs, seed, maxRequests, baselineId, contextProbe, contextSizes }
 * @param {{onEvent?:Function, signal?:AbortSignal}} opts
 */
export async function runVerification(params, { onEvent, signal } = {}) {
  const p = params || {};
  if (!p.url || !p.apiKey || !p.model) {
    throw new VerifyInputError('缺少必填参数: url, apiKey, model');
  }

  let endpoint;
  try {
    endpoint = normalizeEndpoint(p.url);
    new URL(endpoint);
  } catch {
    throw new VerifyInputError('URL 格式无效，应以 http:// 或 https:// 开头');
  }

  const baseTier = TIERS[p.tier] || TIERS.standard;
  const tier = {
    ...baseTier,
    fingerprintRounds: clampInt(p.fingerprintRounds, 1, 10, baseTier.fingerprintRounds),
    capabilityCount: clampInt(p.capabilityCount, 0, 60, baseTier.capabilityCount),
    contextProbe: p.contextProbe === true || (p.contextProbe !== false && baseTier.contextProbe === true),
    contextSizes: Array.isArray(p.contextSizes) && p.contextSizes.length
      ? p.contextSizes.map(n => clampInt(n, 4000, 100000, 8000)).slice(0, 3)
      : (baseTier.contextSizes || [8000, 24000]),
    decoys: clampInt(p.decoys, 0, 3, baseTier.decoys || 0)
  };

  const declaredModel = String(p.declaredModel || p.model).trim();
  const host = safeHost(endpoint);

  /* ---------- 基线 ---------- */
  let baseline = null;
  try {
    if (p.baselineId) {
      const full = await getBaseline(p.baselineId);
      if (full) {
        baseline = {
          id: full.id,
          name: full.name,
          seed: full.seed,
          capabilityCount: full.capabilityCount,
          passed: full.capability && full.capability.summary ? full.capability.summary.passed : null,
          total: full.capability && full.capability.summary ? full.capability.summary.total : null,
          declaredModel: full.declaredModel || full.model
        };
      }
    } else if (p.useBaseline !== false) {
      const list = await listBaselines();
      const picked = pickBaseline(list, { model: declaredModel, host });
      if (picked && picked.total > 0) baseline = picked;
    }
  } catch { /* 基线读取失败不阻断检测 */ }

  // 用基线时，题量不能超过基线题数，否则前 N 题对不齐
  if (baseline && baseline.capabilityCount && tier.capabilityCount > 0) {
    tier.capabilityCount = Math.min(tier.capabilityCount, baseline.capabilityCount);
  }

  /* ---------- 请求预算 ---------- */
  const extraRequests = (tier.contextProbe ? tier.contextSizes.length : 0) + tier.decoys;
  const wantedRequests = 4 + tier.fingerprintRounds * 3 + tier.capabilityCount + extraRequests;
  const maxRequests = Math.max(4, Math.min(90, Number(p.maxRequests) || wantedRequests));
  const roomForCapability = Math.max(0, maxRequests - 4 - tier.fingerprintRounds * 3 - extraRequests);
  if (tier.capabilityCount > roomForCapability) tier.capabilityCount = roomForCapability;

  tier.estimateRequests = 4 + tier.fingerprintRounds * 3 + tier.capabilityCount + extraRequests;
  tier.estimateTokens = 400 + tier.fingerprintRounds * 3200 + tier.capabilityCount * 900
    + (tier.contextProbe ? tier.contextSizes.reduce((n, c) => n + Math.round(c * 1.4), 0) : 0);
  tier.estimateMs = 20000 + tier.fingerprintRounds * 45000 + tier.capabilityCount * 8000
    + (tier.contextProbe ? 60000 : 0);

  const runId = randomUUID();
  const startedAt = Date.now();
  const emit = (obj) => {
    if (typeof onEvent === 'function') onEvent(obj);
  };

  const ctx = baseCtx(p, endpoint, signal);

  // 首次进入时参考库可能还没加载完：最多等 20s，让 start 事件带回真实状态
  await withBankTimeout(getDetector());

  emit({
    type: 'start',
    runId,
    tier: tier.id,
    endpoint,
    host,
    model: p.model,
    declaredModel,
    thinkingParams: buildThinkingParams(ctx.thinking, p.url, p.model),
    estimate: {
      requests: tier.estimateRequests,
      tokens: tier.estimateTokens,
      ms: tier.estimateMs
    },
    baseline: baseline ? {
      id: baseline.id,
      name: baseline.name,
      model: baseline.declaredModel,
      capabilityCount: baseline.capabilityCount,
      passed: baseline.passed,
      total: baseline.total
    } : null,
    contextProbe: tier.contextProbe ? tier.contextSizes : [],
    bank: bankStatus(),
    maxRequests,
    startedAt
  });

  let requests = 0;
  let tokens = 0;
  let protocol = { checks: [] };
  let fingerprint = { rounds: [], summary: summarizeFingerprint([]) };
  let capability = { results: [], summary: { total: 0, passed: 0, passRate: 0 }, thinking: null, truncation: null };
  let contextProbe = { results: [], verdict: 'skipped' };
  let questionSeed = p.seed || runId.replace(/[^0-9]/g, '').slice(0, 8);

  try {
    /* L0 协议 */
    protocol = await runProtocol(ctx, (c) => {
      emit({ type: 'result', probeId: 'protocol', ...c });
    });
    requests += 4;
    tokens += 400;

    /* 诱饵：放在指纹前，稀释探测特征 */
    if (tier.decoys > 0 && (!signal || !signal.aborted)) {
      await runDecoys(ctx, tier.decoys, emit);
      requests += tier.decoys;
      tokens += tier.decoys * 60;
    }

    /* L1 指纹 */
    if (!signal || !signal.aborted) {
      const fp = await runFingerprint(ctx, {
        rounds: tier.fingerprintRounds,
        minDelayMs: tier.id === 'deep' ? 3000 : 800,
        maxDelayMs: tier.id === 'deep' ? 8000 : 2000,
        onRound: (r) => {
          emit({
            type: 'round',
            probeId: 'fingerprint',
            round: r.index,
            total: tier.fingerprintRounds,
            analysis: analysisBrief(r.analysis),
            error: r.error,
            samples: r.samples
          });
        }
      });
      fingerprint = {
        rounds: fp.rounds.map(r => ({
          index: r.index,
          analysis: analysisBrief(r.analysis),
          error: r.error,
          samples: r.samples
        })),
        summary: summarizeFingerprint(fp.rounds)
      };
      requests += tier.fingerprintRounds * 3;
      tokens += tier.fingerprintRounds * 3200;
    }

    /* L2 能力 */
    if (tier.capabilityCount > 0 && (!signal || !signal.aborted)) {
      let questions;
      if (baseline && baseline.seed && baseline.capabilityCount) {
        questionSeed = baseline.seed;
        // 用基线题数生成整套，再取前 N 题，保证与基线逐题对齐
        questions = generateQuestionSet(baseline.capabilityCount, { seed: questionSeed })
          .slice(0, tier.capabilityCount);
      } else {
        questions = generateQuestionSet(tier.capabilityCount, { seed: questionSeed });
      }

      let index = 0;
      capability = await runCapability(ctx, questions, (item) => {
        index++;
        emit({
          type: 'question',
          probeId: 'capability',
          index,
          total: questions.length,
          item: {
            id: item.id,
            type: item.type,
            label: item.label,
            pass: item.pass,
            partial: item.partial,
            score: item.score,
            elapsed: item.elapsed,
            finishReason: item.finishReason,
            error: item.error
          }
        });
      });
      requests += questions.length;
      tokens += Math.round(capability.results.reduce(
        (n, r) => n + (r.prompt.length + (r.answer || '').length) / 3, 0
      ));
    }

    /* L3 上下文窗口 */
    if (tier.contextProbe && (!signal || !signal.aborted)) {
      contextProbe = await runContextProbe(ctx, {
        sizes: tier.contextSizes,
        onResult: (r) => emit({
          type: 'result',
          probeId: 'context',
          id: `ctx-${r.chars}`,
          label: `上下文 ${r.chars} 字`,
          verdict: r.verdict,
          detail: r.detail
        })
      });
      requests += contextProbe.results.length;
      tokens += contextProbe.results.reduce((n, r) => n + Math.round(r.chars * 1.2), 0);
    }

    /* ---------- 漂移：同一渠道上一次的主导候选 ---------- */
    let drift = null;
    try {
      const recent = await listRuns(50);
      const previous = recent.find(r => r.host === host && r.model === p.model && r.startedAt < startedAt);
      if (previous) {
        drift = {
          previousTop1: previous.topCandidate || null,
          previousAt: previous.startedAt,
          previousVerdict: previous.verdict || null,
          currentTop1: fingerprint.summary.dominant || null,
          changed: !!(previous.topCandidate && fingerprint.summary.dominant
            && previous.topCandidate !== fingerprint.summary.dominant)
        };
      }
    } catch { /* 历史读取失败不影响结论 */ }

    const result = scoreVerification({
      declaredModel,
      fingerprint: fingerprint.summary,
      capability,
      protocol,
      context: contextProbe,
      baseline
    });

    const elapsedMs = Date.now() - startedAt;
    const report = {
      version: 2,
      id: runId,
      startedAt,
      elapsedMs,
      host,
      endpoint,
      model: p.model,
      declaredModel,
      tier: tier.id,
      apiKeyTail: tailOf(p.apiKey),
      config: {
        thinking: ctx.thinking,
        timeoutMs: ctx.timeoutMs,
        fingerprintRounds: tier.fingerprintRounds,
        capabilityCount: tier.capabilityCount,
        contextProbe: tier.contextProbe,
        contextSizes: tier.contextProbe ? tier.contextSizes : [],
        decoys: tier.decoys,
        seed: questionSeed
      },
      baseline: baseline ? {
        id: baseline.id,
        name: baseline.name,
        model: baseline.declaredModel,
        passed: baseline.passed,
        total: baseline.total
      } : null,
      requests,
      tokens,
      protocol,
      fingerprint,
      capability,
      context: contextProbe,
      drift,
      result
    };

    try {
      await saveRun(report);
    } catch (err) {
      emit({ type: 'error', message: `报告保存失败（不影响本次结果）：${err.message}` });
    }

    emit({
      type: 'summary',
      id: runId,
      result,
      fingerprint: {
        validRounds: fingerprint.summary.validRounds,
        totalRounds: fingerprint.summary.rounds,
        dominant: fingerprint.summary.dominant,
        dominantShare: fingerprint.summary.dominantShare,
        second: fingerprint.summary.second,
        secondShare: fingerprint.summary.secondShare,
        secondCount: fingerprint.summary.secondCount,
        pValue: fingerprint.summary.pValue,
        mixed: fingerprint.summary.mixed,
        note: fingerprint.summary.note,
        failureReason: (fingerprint.summary.failures && fingerprint.summary.failures[0])
          ? fingerprint.summary.failures[0].error
          : null,
        distribution: fingerprint.summary.distribution
      },
      capability: {
        total: capability.summary.total,
        passed: capability.summary.passed,
        passRate: capability.summary.passRate,
        byType: capability.summary.byType,
        thinking: capability.thinking,
        truncation: capability.truncation,
        // 逐题明细给页面用（answer 已截断到 1200，svg 单独存），报告另有一份
        results: capability.results
      },
      context: {
        verdict: contextProbe.verdict,
        results: contextProbe.results.map(r => ({
          chars: r.chars,
          found: r.found,
          verdict: r.verdict,
          detail: r.detail,
          promptTokens: r.promptTokens
        }))
      },
      baseline: baseline ? {
        id: baseline.id,
        name: baseline.name,
        model: baseline.declaredModel,
        passed: baseline.passed,
        total: baseline.total
      } : null,
      drift,
      protocol: { checks: protocol.checks },
      cost: { requests, tokens, elapsedMs }
    });

    emit({ type: 'done', runId, elapsedMs });
    return report;
  } catch (err) {
    emit({ type: 'error', message: err && err.message ? err.message : String(err) });
    emit({ type: 'done', runId, elapsedMs: Date.now() - startedAt, failed: true });
    throw err;
  }
}

/**
 * 采集基线：用官方直连跑同一套能力题，存下来供之后对比。
 * 事件与检测一致（start / question / summary / error / done），前端复用一套渲染。
 */
export async function runBaseline(params, { onEvent, signal } = {}) {
  const p = params || {};
  if (!p.url || !p.apiKey || !p.model) {
    throw new VerifyInputError('缺少必填参数: url, apiKey, model');
  }

  let endpoint;
  try {
    endpoint = normalizeEndpoint(p.url);
    new URL(endpoint);
  } catch {
    throw new VerifyInputError('URL 格式无效，应以 http:// 或 https:// 开头');
  }

  const count = clampInt(p.capabilityCount, 6, 24, 12);
  const seed = String(p.seed || Date.now()).replace(/[^0-9]/g, '').slice(0, 10) || String(Date.now());
  const declaredModel = String(p.declaredModel || p.model).trim();
  const ctx = baseCtx(p, endpoint, signal);
  const questions = generateQuestionSet(count, { seed });
  const runId = randomUUID();
  const startedAt = Date.now();
  const emit = (obj) => {
    if (typeof onEvent === 'function') onEvent(obj);
  };

  emit({
    type: 'start',
    runId,
    mode: 'baseline',
    endpoint,
    host: safeHost(endpoint),
    model: p.model,
    declaredModel,
    seed,
    estimate: { requests: count, tokens: count * 900, ms: count * 8000 }
  });

  try {
    let index = 0;
    const capability = await runCapability(ctx, questions, (item) => {
      index++;
      emit({
        type: 'question',
        probeId: 'capability',
        index,
        total: questions.length,
        item: {
          id: item.id,
          type: item.type,
          label: item.label,
          pass: item.pass,
          partial: item.partial,
          score: item.score,
          elapsed: item.elapsed,
          finishReason: item.finishReason,
          error: item.error
        }
      });
    });

    const baseline = {
      id: `bl-${runId.slice(0, 8)}`,
      name: p.name || `${declaredModel} 基线`,
      createdAt: startedAt,
      host: safeHost(endpoint),
      endpoint,
      model: p.model,
      declaredModel,
      apiKeyTail: tailOf(p.apiKey),
      seed,
      capabilityCount: count,
      thinking: ctx.thinking,
      capability,
      fingerprint: null
    };

    const summary = await saveBaseline(baseline);

    emit({
      type: 'summary',
      baseline: summary,
      capability: {
        total: capability.summary.total,
        passed: capability.summary.passed,
        passRate: capability.summary.passRate,
        byType: capability.summary.byType,
        thinking: capability.thinking,
        truncation: capability.truncation
      },
      cost: { requests: count, tokens: Math.round(questions.reduce((n, q) => n + q.prompt.length / 3, 0)), elapsedMs: Date.now() - startedAt }
    });
    emit({ type: 'done', runId, elapsedMs: Date.now() - startedAt });
    return summary;
  } catch (err) {
    emit({ type: 'error', message: err && err.message ? err.message : String(err) });
    emit({ type: 'done', runId, elapsedMs: Date.now() - startedAt, failed: true });
    throw err;
  }
}
