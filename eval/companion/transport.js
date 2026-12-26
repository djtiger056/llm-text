/**
 * 伴侣选型的唯一出网层：一次调用 = 一次 HTTP 请求，不重试、不追加、不透传原始错误正文。
 *
 * 与经典 eval/runner.js、eval/judge.js 的差异：
 *  - 不做业务层隐式重试（错误/超时/空答都只记一次尝试，费用不认定为零）；
 *  - 错误只回固定 errorCode + 安全描述，上游正文、Authorization、完整 URL 都不进记录；
 *  - 调用方必须显式传 timeoutMs；超时与外部中止分开标记；
 *  - usage 缺失时为 null，并标 usageUnknown=true，绝不当 0。
 *
 * 可在测试中通过 deps.fetch 注入 fetch 实现。
 */
import { normalizeEndpoint, buildThinkingParams } from '../../llm-endpoint.js';
import { GENERATION_TIMEOUT_MS, JUDGMENT_TIMEOUT_MS } from './versions.js';

export const ERROR_CODES = Object.freeze({
  aborted: 'aborted',
  timeout: 'timeout',
  network: 'network',
  rate_limited: 'rate_limited',
  upstream_4xx: 'upstream_4xx',
  upstream_5xx: 'upstream_5xx',
  bad_response: 'bad_response',
  empty_response: 'empty_response',
  invalid_input: 'invalid_input'
});

/** 只保留可公开的安全描述；不拼接上游正文。 */
export function safeErrorText(code) {
  switch (code) {
    case 'aborted': return '请求已中止';
    case 'timeout': return '请求超时';
    case 'network': return '网络连接失败';
    case 'rate_limited': return '上游限流';
    case 'upstream_4xx': return '上游拒绝请求（4xx）';
    case 'upstream_5xx': return '上游服务错误（5xx）';
    case 'bad_response': return '上游返回无法解析的响应';
    case 'empty_response': return '上游返回空内容';
    case 'invalid_input': return '请求参数不合法';
    default: return '上游调用失败';
  }
}

/** 这些错误计入「连续服务错误」熔断；主动中止/截断/空答按各自策略处理。 */
export function isServiceError(code) {
  return ['timeout', 'network', 'rate_limited', 'upstream_4xx', 'upstream_5xx', 'bad_response', 'empty_response'].includes(code);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 规整 usage；返回 null 表示上游没给可用的用量（未知，不是 0）。
 */
export function extractUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = num(raw.prompt_tokens ?? raw.input_tokens);
  const completion = num(raw.completion_tokens ?? raw.output_tokens);
  if (prompt === null || completion === null) return null;
  const total = num(raw.total_tokens);
  return {
    prompt_tokens: Math.round(prompt),
    completion_tokens: Math.round(completion),
    total_tokens: total === null ? Math.round(prompt + completion) : Math.round(total)
  };
}

function contentOf(choice) {
  const msg = choice && choice.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map(part => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

/**
 * @param {object} p
 * @param {'generation'|'judgment'|'control'} [p.kind]
 * @param {string} p.url       规范化后的端点（内部调用方已校验）
 * @param {string} p.apiKey
 * @param {string} p.model
 * @param {Array<{role:string, content:string}>} p.messages
 * @param {number} p.maxTokens
 * @param {number} p.temperature
 * @param {number} [p.timeoutMs]
 * @param {AbortSignal|null} [p.signal]
 * @param {{enabled?:boolean, style?:string, effort?:string, budget?:number|null}} [p.thinking]
 * @param {typeof fetch} [p.fetch]
 */
export async function callModel({
  kind = 'generation', url, apiKey, model, messages, maxTokens, temperature,
  timeoutMs, signal = null, thinking = null, fetch: fetchImpl = globalThis.fetch
} = {}) {
  if (!url || !apiKey || !model || !Array.isArray(messages)) {
    return {
      ok: false, errorCode: 'invalid_input', elapsedMs: 0, usage: null,
      usageUnknown: true, aborted: false, timedOut: false, finishReason: null
    };
  }
  if (signal && signal.aborted) {
    return {
      ok: false, errorCode: 'aborted', aborted: true, abortedByUser: true, timedOut: false,
      elapsedMs: 0, usage: null, usageUnknown: true, finishReason: null
    };
  }
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : (kind === 'generation' ? GENERATION_TIMEOUT_MS : JUDGMENT_TIMEOUT_MS);
  const endpoint = normalizeEndpoint(url);

  const controller = new AbortController();
  let abortReason = '';
  const timer = setTimeout(() => {
    if (!abortReason) { abortReason = 'timeout'; controller.abort(); }
  }, limitMs);
  const onOuter = () => {
    if (!abortReason) { abortReason = 'aborted'; controller.abort(); }
  };
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return {
        ok: false, errorCode: 'aborted', aborted: true, abortedByUser: true, timedOut: false,
        elapsedMs: 0, usage: null, usageUnknown: true, finishReason: null
      };
    }
    signal.addEventListener('abort', onOuter, { once: true });
  }

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const elapsed = () => Math.max(0, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
  let usage = null;
  let finishReason = null;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        ...(Number.isFinite(temperature) ? { temperature } : {}),
        stream: false,
        ...buildThinkingParams(thinking && typeof thinking === 'object' ? thinking : { enabled: false }, url, model)
      }),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    usage = extractUsage(json && json.usage);
    if (!res.ok) {
      let code = 'upstream_4xx';
      if (res.status === 429) code = 'rate_limited';
      else if (res.status >= 500) code = 'upstream_5xx';
      return {
        ok: false, errorCode: code, status: res.status, elapsedMs: elapsed(),
        usage, usageUnknown: usage === null, aborted: false, timedOut: false, finishReason: null
      };
    }
    if (!json || typeof json !== 'object') {
      return {
        ok: false, errorCode: 'bad_response', elapsedMs: elapsed(), usage: null,
        usageUnknown: true, aborted: false, timedOut: false, finishReason: null
      };
    }
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    finishReason = choice && typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
    const content = contentOf(choice);
    if (!content || !content.trim()) {
      return {
        ok: false, errorCode: 'empty_response', elapsedMs: elapsed(), usage,
        usageUnknown: usage === null, aborted: false, timedOut: false, finishReason
      };
    }
    return {
      ok: true,
      content: content.trim(),
      finishReason,
      truncated: finishReason === 'length',
      usage,
      usageUnknown: usage === null,
      elapsedMs: elapsed(),
      errorCode: null,
      aborted: false,
      timedOut: false
    };
  } catch (err) {
    const aborted = abortReason === 'aborted' || (err && err.name === 'AbortError' && abortReason !== 'timeout');
    if (abortReason === 'timeout' || (err && err.name === 'TimeoutError')) {
      return {
        ok: false, errorCode: 'timeout', timedOut: true, aborted: false, elapsedMs: elapsed(),
        usage, usageUnknown: usage === null, finishReason
      };
    }
    if (aborted) {
      return {
        ok: false, errorCode: 'aborted', aborted: true, abortedByUser: true, timedOut: false,
        elapsedMs: elapsed(), usage, usageUnknown: usage === null, finishReason
      };
    }
    return {
      ok: false, errorCode: 'network', elapsedMs: elapsed(), usage,
      usageUnknown: usage === null, aborted: false, timedOut: false, finishReason
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuter);
  }
}

export const httpTransport = callModel;
