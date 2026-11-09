/**
 * L1 指纹归因
 *
 * 用 lmfpd 的随机挑战（292-332 个 1-355 的整数）取分布，再交给参考库归因。
 * 关键：请求里不发任何思考参数 —— 参考库是在各模型默认行为下采集的，
 * 强行开/关思考会让分布偏移，把「真实模型」也判成别人。
 */
import { getDetector, makeChallenges } from '../lmfpd.js';
import { callStream } from '../upstream.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function runOne(ctx, challenge) {
  const r = await callStream({
    url: ctx.url,
    apiKey: ctx.apiKey,
    model: ctx.model,
    messages: [{ role: 'user', content: challenge.prompt }],
    maxTokens: ctx.fingerprintMaxTokens || 2048,
    // 不传 temperature、不传 thinking：与参考库采集条件保持一致
    thinking: { style: 'none' },
    timeoutMs: ctx.fingerprintTimeoutMs || 120000
  });

  const state = !r.ok || !r.content
    ? 'failed'
    : (r.finishReason === 'length' ? 'truncated' : 'complete');

  return {
    state,
    text: r.content || '',
    numbers: (String(r.content || '').match(/-?\d+/g) || []).length,
    expected_count: challenge.expected_count,
    first_byte_ms: r.firstByteMs,
    response_model: r.responseModel,
    response_id: r.responseId,
    error: r.error,
    prompt: challenge.prompt.slice(0, 160)
  };
}

/**
 * 跑一轮（默认 3 个挑战，并行）。
 * @returns {Promise<{index:number, analysis:object|null, samples:Array, error:string|null}>}
 */
export async function runFingerprintRound(ctx, index, onSample) {
  const bank = await getDetector();
  if (bank.status !== 'ready' || !bank.detector) {
    return {
      index,
      analysis: null,
      samples: [],
      error: `参考库不可用：${bank.error || '未加载'}。可检查网络，或用 VERIFY_BANK_DIR 指定离线库。`
    };
  }

  let challenges;
  try {
    challenges = await makeChallenges(3);
  } catch (err) {
    return { index, analysis: null, samples: [], error: `生成挑战失败：${err.message}` };
  }

  const samples = await Promise.all(challenges.map(async (c, i) => {
    const s = await runOne(ctx, c);
    if (typeof onSample === 'function') onSample(i, s);
    return s;
  }));

  const outputs = samples
    .filter(s => s.text && s.state !== 'failed')
    .map(s => ({ text: s.text, expected_count: s.expected_count }));

  let analysis = null;
  let error = null;
  if (!outputs.length) {
    error = '本轮没有任何有效输出';
  } else {
    try {
      analysis = bank.detector.analyze(outputs, { strict: false });
      if (analysis && analysis.decision === 'unscorable') {
        error = (analysis.evidence && analysis.evidence.reason) || '样本不足以归因';
      } else if (analysis && analysis.decision === 'not_model') {
        // 原始英文 reason 留在 analysis.evidence 里，报告可查；这里给人能读的结论
        error = '输出不像语言模型的自然数字选择（程序生成、排序或打乱的数字会这样），无法归因';
      }
    } catch (err) {
      error = `归因失败：${err.message}`;
    }
  }

  return {
    index,
    analysis,
    samples: samples.map(s => ({
      state: s.state,
      numbers: s.numbers,
      expected_count: s.expected_count,
      first_byte_ms: s.first_byte_ms,
      response_model: s.response_model,
      error: s.error
    })),
    error
  };
}

/**
 * 多轮指纹。轮间留随机间隔，降低「批量探针」特征。
 * @param {{rounds:number}} opts
 */
export async function runFingerprint(ctx, {
  rounds = 1,
  minDelayMs = 800,
  maxDelayMs = 2000,
  onRound,
  onSample
} = {}) {
  const list = [];
  const count = Math.max(1, Math.min(10, Number(rounds) || 1));
  const low = Math.max(0, Number(minDelayMs) || 0);
  const high = Math.max(low, Number(maxDelayMs) || low);

  for (let i = 0; i < count; i++) {
    if (ctx.signal && ctx.signal.aborted) break;
    const round = await runFingerprintRound(ctx, i + 1, onSample);
    list.push(round);
    if (typeof onRound === 'function') onRound(round);

    if (i < count - 1) {
      const wait = low + Math.round(Math.random() * (high - low));
      await sleep(wait);
    }
  }

  return { rounds: list };
}
