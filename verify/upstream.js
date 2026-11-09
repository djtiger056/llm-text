/**
 * 验真专用请求层
 *
 * 为什么不直接用 lmfpd-sdk 的 detect()：
 * 1. 项目有自己的地址补全规则（阿里云 /compatible-mode/v1），SDK 自己拼 URL 会打架；
 * 2. 指纹请求必须精确控制 max_tokens（思考模型额度不够会把 300 个数字截断，直接误判）；
 * 3. 需要把 TTFT / usage / finish_reason 一起收回来做降智判定。
 *
 * 只面向 OpenAI 兼容的 /chat/completions —— 中转站几乎都提供这一层。
 */
import { normalizeEndpoint, buildThinkingParams } from '../llm-endpoint.js';

const DEFAULT_TIMEOUT_MS = 60000;

export function endpointOf(url) {
  return normalizeEndpoint(url);
}

/** 上游非 2xx 的错误文案（截断到 400 字，避免整页 HTML 灌进报告） */
function errorText(status, text) {
  const detail = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return detail
    ? `HTTP ${status}: ${detail}`
    : `HTTP ${status}（上游未返回错误详情）`;
}

function buildBody({ model, messages, maxTokens, temperature, thinking, stream, extraBody }) {
  const body = {
    model,
    messages,
    max_tokens: maxTokens
  };
  if (typeof temperature === 'number') body.temperature = temperature;
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  Object.assign(body, buildThinkingParams(thinking, extraBody && extraBody.url, model));
  if (extraBody && typeof extraBody === 'object') {
    for (const [k, v] of Object.entries(extraBody)) {
      if (k !== 'url') body[k] = v;
    }
  }
  return body;
}

function makeController(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    clear: () => clearTimeout(timer)
  };
}

function headersToObject(headers) {
  const out = {};
  try {
    for (const [k, v] of headers.entries()) out[k.toLowerCase()] = v;
  } catch { /* 某些实现不支持 entries */ }
  return out;
}

/**
 * 非流式请求。
 * @returns {Promise<{ok:boolean,status:number,endpoint:string,headers:object,json:any,text:string,elapsed:number,error:string|null}>}
 */
export async function callJson(opts) {
  const {
    url, apiKey, model, messages,
    maxTokens = 64, temperature, thinking,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    extraBody
  } = opts || {};

  const endpoint = endpointOf(url);
  const t0 = performance.now();
  const ctrl = makeController(timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(buildBody({
        model, messages, maxTokens, temperature, thinking, stream: false,
        extraBody: { ...(extraBody || {}), url }
      })),
      signal: ctrl.signal
    });
    const text = await res.text().catch(() => '');
    const elapsed = Math.round(performance.now() - t0);
    const headers = headersToObject(res.headers);
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }

    // finish_reason 必须带出来：能力题也能被 max_tokens 截断，
    // 不记录的话页面上只会看到「内容不全」，查不出是配额问题。
    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;

    return {
      ok: res.ok,
      status: res.status,
      endpoint,
      headers,
      json,
      text,
      finishReason: choice && choice.finish_reason ? String(choice.finish_reason) : null,
      usage: (json && json.usage) || null,
      elapsed,
      error: res.ok ? null : errorText(res.status, text)
    };
  } catch (err) {
    const elapsed = Math.round(performance.now() - t0);
    const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message)));
    return {
      ok: false,
      status: 0,
      endpoint,
      headers: {},
      json: null,
      text: '',
      elapsed,
      error: aborted ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : `连接失败：${err && err.message ? err.message : err}`
    };
  } finally {
    ctrl.clear();
  }
}

/**
 * 流式请求，累积正文与思考内容。
 * 兼容三种思考字段：reasoning_content / reasoning / thinking。
 */
export async function callStream(opts) {
  const {
    url, apiKey, model, messages,
    maxTokens = 1024, temperature, thinking,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    extraBody
  } = opts || {};

  const endpoint = endpointOf(url);
  const t0 = performance.now();
  const ctrl = makeController(timeoutMs);

  const state = {
    content: '',
    reasoning: '',
    usage: null,
    responseId: null,
    responseModel: null,
    finishReason: null,
    roleSeen: false,
    eventCount: 0,
    parseErrors: 0,
    hasDone: false,
    hasUsage: false,
    firstByteMs: null
  };

  const handleEvent = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    state.eventCount++;
    if (obj.id && !state.responseId) state.responseId = String(obj.id);
    if (obj.model && !state.responseModel) state.responseModel = String(obj.model);
    if (obj.usage) {
      state.usage = obj.usage;
      state.hasUsage = true;
    }
    const ch = Array.isArray(obj.choices) ? obj.choices[0] : null;
    if (!ch) return;
    if (ch.finish_reason) state.finishReason = ch.finish_reason;
    const d = ch.delta || ch.message || {};
    if (d.role && !state.roleSeen) state.roleSeen = true;
    if (typeof d.content === 'string') state.content += d.content;
    if (typeof d.reasoning_content === 'string') state.reasoning += d.reasoning_content;
    else if (typeof d.reasoning === 'string') state.reasoning += d.reasoning;
    else if (typeof d.thinking === 'string') state.reasoning += d.thinking;
  };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(buildBody({
        model, messages, maxTokens, temperature, thinking, stream: true,
        extraBody: { ...(extraBody || {}), url }
      })),
      signal: ctrl.signal
    });

    const headers = headersToObject(res.headers);
    const contentType = headers['content-type'] || '';

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        endpoint,
        headers,
        ...state,
        elapsed: Math.round(performance.now() - t0),
        error: errorText(res.status, text)
      };
    }

    // 200 但不是事件流：多半是中转站忽略了 stream，整段 JSON 返回
    if (!res.body || /application\/json/i.test(contentType)) {
      const text = await res.text().catch(() => '');
      let json = null;
      try { json = JSON.parse(text); } catch { /* 忽略 */ }
      if (json) handleEvent(json);
      if (json && !state.content && json.choices && json.choices[0] && json.choices[0].message) {
        const m = json.choices[0].message;
        if (typeof m.content === 'string') state.content = m.content;
        if (typeof m.reasoning_content === 'string') state.reasoning = m.reasoning_content;
        if (json.choices[0].finish_reason) state.finishReason = json.choices[0].finish_reason;
      }
      return {
        ok: true,
        status: res.status,
        endpoint,
        headers,
        ...state,
        elapsed: Math.round(performance.now() - t0),
        error: state.content ? null : '上游返回 200，但没有解析到任何内容（可能是非 OpenAI 兼容响应）'
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (state.firstByteMs == null) state.firstByteMs = Math.round(performance.now() - t0);
      buffer += decoder.decode(value, { stream: true });

      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') { state.hasDone = true; continue; }
        try { handleEvent(JSON.parse(payload)); } catch { state.parseErrors++; }
      }
    }

    // 兜底处理最后一行没有换行符的情况
    if (buffer.startsWith('data:')) {
      const payload = buffer.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        try { handleEvent(JSON.parse(payload)); } catch { state.parseErrors++; }
      } else if (payload === '[DONE]') {
        state.hasDone = true;
      }
    }

    return {
      ok: true,
      status: res.status,
      endpoint,
      headers,
      ...state,
      elapsed: Math.round(performance.now() - t0),
      error: state.content || state.reasoning ? null : '上游流式响应没有正文'
    };
  } catch (err) {
    const elapsed = Math.round(performance.now() - t0);
    const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message)));
    return {
      ok: false,
      status: 0,
      endpoint,
      headers: {},
      ...state,
      elapsed,
      error: aborted ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : `连接失败：${err && err.message ? err.message : err}`
    };
  } finally {
    ctrl.clear();
  }
}
