/**
 * L1 指纹归因
 *
 * 用 lmfpd 的随机挑战（292-332 个 1-355 的整数）取分布，再交给参考库归因。
 * 关键：请求里不发任何思考参数 —— 参考库是在各模型默认行为下采集的，
 * 强行开/关思考会让分布偏移，把「真实模型」也判成别人。
 */
import { getDetector, makeChallenges, parseNumbers } from '../lmfpd.js';
import { callStream } from '../upstream.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 单次指纹请求最多尝试几次（初次 + 加配额重试一次） */
const MAX_ATTEMPTS = 2;
/** 重试时 max_tokens 的上限，避免超过模型自身限制直接 400 */
const MAX_RETRY_TOKENS = 16384;

function rawNumberCount(text) {
  return (String(text || '').match(/-?\d+/g) || []).length;
}

/**
 * 跑一次指纹请求。
 *
 * ⚠️ 思考模型是这里最大的坑：挑战要求输出约 300 个数字（≈600-900 tokens），
 * 但 Gemini / o 系列这类模型会先思考，思考内容同样计入 max_tokens。
 * 实测 gemini-3.8-flash 在 2048 配额下只写出 17 个数字就 finish_reason=length，
 * 三个样本全废，表现为「Received 0/3 valid samples」。
 *
 * 所以这里按「有效数字不足」自动翻倍配额重试一次 —— 比固定调大默认值更稳，
 * 因为不同模型的思考开销差异很大，固定值总有一边不合适。
 */
/** 导出供测试：验证截断重试与状态判定（正常路径由 runFingerprintRound 调用） */
export async function runOne(ctx, challenge, attempt = 1) {  const base = ctx.fingerprintMaxTokens || 4096;
  const maxTokens = attempt === 1 ? base : Math.min(base * 2, MAX_RETRY_TOKENS);

  const r = await callStream({
    url: ctx.url,
    apiKey: ctx.apiKey,
    model: ctx.model,
    messages: [{ role: 'user', content: challenge.prompt }],
    maxTokens,
    // 不传 temperature、不传 thinking：与参考库采集条件保持一致
    thinking: { style: 'none' },
    timeoutMs: ctx.fingerprintTimeoutMs || 120000
  });

  const text = r.content || '';
  const rawNumbers = rawNumberCount(text);
  // SDK 只认 1-355 范围内连续的一段，用它的解析结果判断「够不够」，避免自欺
  let validNumbers = 0;
  try { validNumbers = (await parseNumbers(text)).length; } catch { validNumbers = 0; }

  const need = challenge.expected_count || 300;
  const short = validNumbers < need * 0.8;

  // 请求本身成功、但产出明显不够 → 加配额再来一次
  if (attempt < MAX_ATTEMPTS && r.ok && text && short) {
    const retry = await runOne(ctx, challenge, attempt + 1);
    return { ...retry, attempts: attempt + 1, firstMaxTokens: maxTokens, upgraded: true };
  }

  const state = !r.ok || !text
    ? 'failed'
    : (r.finishReason === 'length' || short ? 'truncated' : 'complete');

  return {
    state,
    text,
    numbers: rawNumbers,
    valid_numbers: validNumbers,
    expected_count: need,
    attempts: attempt,
    max_tokens: maxTokens,
    finish_reason: r.finishReason || null,
    reasoning_chars: (r.reasoning || '').length,
    // 截断时留一小段原文，能直接看出是「在思考」「在解释」还是「压根没按要求输出」
    preview: text.slice(0, 200),
    first_byte_ms: r.firstByteMs,
    response_model: r.responseModel,
    response_id: r.responseId,
    error: r.error
  };
}

/**
 * 把「没有有效样本」翻译成能指导下一步的原因。
 * SDK 的原始报错是 `Received 0/3 valid samples...`，对使用者没有信息量。
 */
export function explainNoValidSamples(samples) {  const failed = samples.filter(s => s.state === 'failed');
  if (failed.length === samples.length) {
    const err = failed[0] && failed[0].error;
    return `三个样本请求全部失败：${err || '未知原因'}`;
  }

  const truncated = samples.filter(s => s.state === 'truncated');
  if (truncated.length) {
    const s = truncated[0];
    const thinking = s.reasoning_chars > 0
      ? `，其中思考内容约 ${s.reasoning_chars} 字`
      : '';
    return `输出被截断：要求 ${s.expected_count} 个数字，实际有效 ${s.valid_numbers} 个${thinking}。`
      + `已自动把 max_tokens 提到 ${s.max_tokens} 仍不够，多半是模型思考占用过大 ——`
      + `可改用非思考模型、或用深度档（模型更可能在长任务上收敛），也可以调低档位后重试。`;
  }

  const s = samples[0] || {};
  if (s.numbers > 0 && s.valid_numbers === 0) {
    return `模型输出了数字，但不在要求的 1-355 范围内（共 ${s.numbers} 个，无一有效），可能没按要求生成。`;
  }
  return '模型没有按要求输出数字序列（可能拒答、改写成解释或返回了别的内容），可看报告的样本预览。';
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

  // 先自己判断「有没有资格交给归因」。都明显不够时不必再调 analyze ——
  // SDK 只会抛一句英文的 "Received 0/3 valid samples"，对使用者没有信息量。
  const usable = samples.filter(s => s.valid_numbers > 0);
  const enough = samples.filter(s => s.valid_numbers >= (s.expected_count || 300) * 0.5);

  if (!outputs.length || !usable.length) {
    error = explainNoValidSamples(samples);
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
      // 走到这里说明部分样本能解析但不到三个，翻译成可操作的话
      const msg = err && err.message ? err.message : String(err);
      error = /valid samples/i.test(msg)
        ? `有效样本不足（${enough.length}/${samples.length} 个达标）：${explainNoValidSamples(samples)}`
        : `归因失败：${msg}`;
    }
  }

  return {
    index,
    analysis,
    samples: samples.map(s => ({
      state: s.state,
      numbers: s.numbers,
      valid_numbers: s.valid_numbers,
      expected_count: s.expected_count,
      attempts: s.attempts,
      max_tokens: s.max_tokens,
      finish_reason: s.finish_reason,
      reasoning_chars: s.reasoning_chars,
      preview: s.preview,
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
