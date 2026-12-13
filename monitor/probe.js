/**
 * 分级探测：L1 连通性 / L2 鉴权与模型 / L3 最小真实生成 / L4 工具调用。
 *
 * 判定口径和项目里其它模块保持一致：
 * - HTTP 200 不算成功，必须真的收到 content 或 reasoning token；
 * - 429 是「限流」不是「故障」，只降级不判死；
 * - 上游忽略 stream 直接回整包 JSON 时，ttft 记为 null（不能拿整段耗时冒充首包）。
 */
import dns from 'dns/promises';
import net from 'net';
import tls from 'tls';
import { performance } from 'perf_hooks';
import { normalizeEndpoint, buildThinkingParams, isAlwaysThinkingModel, looksLikeThinkingModel, isClaudeRelayRequest, applyClaudeRelaySystem, claudeRelaySystemPrompt } from '../llm-endpoint.js';
import { StreamMetrics } from '../speed-metrics.js';

const MAX_BODY = 64 * 1024;
/** 原始返回的硬上限；设置里的 rawLimit 通常更小，这里只防止把整包 HTML 带进内存 */
const RAW_CAP = 20000;

/**
 * L3 的两段超时：
 *
 * - 响应头之前（DNS/TCP/TLS + 首包）沿用配置的 timeout，真连不上要尽快暴露；
 * - 一旦上游开始回响应，就按「流式总预算」放行到 120s，和测速页 /api/test 的
 *   120s 口径对齐。否则中转站偶发的 30~60s 思考/排队会被监控判成「超时故障」，
 *   而用户手动测速明明能成功 —— 这是两个页面结论不一致的主要来源。
 */
const L3_TOTAL_MIN_MS = 120000;
const L3_TOTAL_MAX_MS = 180000;

/**
 * 中转站会有两种完全不同的「回得很慢」，必须分开对待：
 *
 *   A. 真在思考/排队：一直有 SSE 注释行（`: keepalive`）或空 delta 心跳，
 *      内容最后会在 40~70s 一次性到齐（gguu 的 gemini 就是每 10s 一个心跳，
 *      62s 才发正文）。这种只能等，补发请求纯属多花钱。
 *
 *   B. 流被挂死：响应头秒回 200，之后发一两个心跳就彻底静默，等多久都没有 token
 *      （gguu 的 grok 实测 120s 一个字节都没有）。这种靠「等首包」测不出来。
 *
 * 所以看门狗盯的是「静默」而不是「没有 token」：收到响应头后连续这么久
 * 一个字节都没收到（心跳也算字节），就并行补一条非流式请求，谁先给内容用谁。
 */
export const L3_STALL_FALLBACK_MS = 20000;
/** hedge 请求自己的预算：足够覆盖排队 + 思考，又不会把探测拖到几分钟 */
const L3_HEDGE_MAX_MS = 60000;

function timeoutError(ms) {
  const err = new Error(`请求超时（${ms}ms）`);
  err.code = 'ETIMEDOUT';
  return err;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError(ms)), ms); })
  ]);
}

export function isPrivateHost(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (net.isIP(h) === 4) {
    const p = h.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  }
  if (net.isIP(h) === 6) {
    if (h === '::1' || h === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return true;
  }
  return false;
}

export function validateChannelUrl(rawUrl, allowPrivate) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: '地址格式无效，应以 http:// 或 https:// 开头' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: '只支持 http / https 地址' };
  }
  if (!allowPrivate && isPrivateHost(u.hostname)) {
    return { ok: false, error: '默认禁止探测私网/本机地址；监控本机服务请把「允许私网」打开或设置 MONITOR_ALLOW_PRIVATE=1' };
  }
  return { ok: true, url: u };
}

export function detectProvider(baseUrl, configured) {
  if (configured && configured !== 'auto') return configured;
  try {
    const u = new URL(baseUrl);
    if (/(^|\.)anthropic\.com$/i.test(u.hostname)) return 'anthropic';
    if (/\/messages$/i.test(u.pathname)) return 'anthropic';
  } catch { /* 地址无效时按 openai 处理 */ }
  return 'openai';
}

export function buildChatEndpoint(baseUrl, provider) {
  if (provider === 'anthropic') {
    const u = new URL(baseUrl);
    let path = u.pathname.replace(/\/+$/, '');
    if (/\/messages$/i.test(path)) return `${u.origin}${path}${u.search}`;
    if (!/\/v\d+$/i.test(path)) path = `${path}/v1`;
    return `${u.origin}${path}/messages${u.search}`;
  }
  return normalizeEndpoint(baseUrl);
}

export function buildHeaders(provider, apiKey) {
  if (provider === 'anthropic') {
    return {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    };
  }
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`
  };
}

export function classifyHttp(status, body) {
  const text = String(body || '');
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota';
  if (status === 429) return 'rate_limit';
  if (status === 404) return /model/i.test(text) ? 'model_not_found' : 'not_found';
  if (status >= 500) return 'server';
  if (status === 400) {
    if (/model/i.test(text) && /(not|unsupported|exist|available)/i.test(text)) return 'model_not_found';
    if (/tool/i.test(text) && /(not|unsupported|support)/i.test(text)) return 'tools_unsupported';
    if (/thinking|reasoning/i.test(text)) return 'bad_thinking_param';
    return 'bad_request';
  }
  return 'http';
}

export function classifyNetworkError(err, ms) {
  if (!err) return { kind: 'network', msg: '未知网络错误' };
  // Node happy-eyeballs（autoSelectFamily）在多地址都失败时抛 AggregateError，
  // 里面是每个地址自己的错误。此时配置的 timeout 不是真实耗时，不能拿来当文案。
  if (Array.isArray(err.errors) && err.errors.length) {
    const codes = [...new Set(err.errors.map((e) => e && (e.code || e.errno)).filter(Boolean))];
    return {
      kind: codes.includes('ETIMEDOUT') ? 'timeout' : 'network',
      msg: `连接失败（多地址尝试：${codes.join('/') || '未知错误'}）`
    };
  }
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ETIMEDOUT') {
    return { kind: 'timeout', msg: `请求超时（${ms}ms）` };
  }
  const cause = err.cause || err;
  const code = cause.code || cause.errno || '';
  const map = {
    ENOTFOUND: '域名解析失败',
    EAI_AGAIN: 'DNS 解析超时',
    ECONNREFUSED: '连接被拒绝',
    ECONNRESET: '连接被重置',
    EHOSTUNREACH: '主机不可达',
    ENETUNREACH: '网络不可达',
    CERT_HAS_EXPIRED: 'TLS 证书已过期',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS 自签名证书',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS 证书校验失败',
    ERR_TLS_CERT_ALTNAME_INVALID: 'TLS 域名与证书不匹配'
  };
  const base = map[code] || cause.message || err.message || '网络错误';
  return { kind: /CERT|TLS|SSL/i.test(String(code)) ? 'tls' : 'network', msg: `${base}${code ? `（${code}）` : ''}` };
}

function connectTcp(host, port, ms) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(timeoutError(ms));
    }, ms);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function connectTls(host, port, ms) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: false
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(timeoutError(ms));
    }, ms);
    socket.once('secureConnect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function emptyResult(level, ms) {
  return {
    level,
    ok: false,
    state: 'down',
    http_status: null,
    ttft_ms: null,
    total_ms: ms,
    tokens_in: null,
    tokens_out: null,
    error_kind: 'unknown',
    error_msg: '',
    sample: '',
    raw: '',
    flags: {}
  };
}

/* ---------------- L1：DNS / TCP / TLS / HTTP ---------------- */

export async function probeL1({ baseUrl, timeoutMs = 8000, allowPrivate = false }) {
  const t0 = performance.now();
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    return { ...emptyResult('l1', 0), error_kind: 'bad_url', error_msg: '渠道地址不是合法 URL' };
  }

  const host = u.hostname;
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const flags = { dnsMs: null, tcpMs: null, tlsMs: null, certDays: null, authorized: null, httpStatus: null };

  try {
    const dnsStart = performance.now();
    const addrs = await withTimeout(dns.lookup(host, { all: true }), timeoutMs);
    flags.dnsMs = Math.round(performance.now() - dnsStart);
    if (!allowPrivate) {
      const priv = addrs.find((a) => isPrivateHost(a.address));
      if (priv) {
        return {
          ...emptyResult('l1', Math.round(performance.now() - t0)),
          error_kind: 'private_address',
          error_msg: `域名解析到私网地址 ${priv.address}，已拒绝探测`,
          flags
        };
      }
    }

    const tcpStart = performance.now();
    const tcp = await connectTcp(host, port, timeoutMs);
    flags.tcpMs = Math.round(performance.now() - tcpStart);
    tcp.destroy();

    let degradedKind = '';
    let degradedMsg = '';
    if (u.protocol === 'https:') {
      const tlsStart = performance.now();
      const secure = await connectTls(host, port, timeoutMs);
      flags.tlsMs = Math.round(performance.now() - tlsStart);
      flags.authorized = !!secure.authorized;
      try {
        const cert = secure.getPeerCertificate();
        if (cert && cert.valid_to) {
          flags.certDays = Math.floor((Date.parse(cert.valid_to) - Date.now()) / 86400000);
          if (flags.certDays < 0) {
            degradedKind = 'cert_expired';
            degradedMsg = `TLS 证书已过期 ${Math.abs(flags.certDays)} 天`;
          } else if (flags.certDays <= 7) {
            degradedKind = 'cert_expiring';
            degradedMsg = `TLS 证书 ${flags.certDays} 天后到期`;
          }
        }
      } catch { /* 部分服务不返回证书详情 */ }
      secure.destroy();
    }

    const httpStart = performance.now();
    let httpStatus = null;
    try {
      const res = await fetch(`${u.origin}/`, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.min(timeoutMs, 10000))
      });
      httpStatus = res.status;
      flags.httpStatus = res.status;
      if (res.status >= 500 && !degradedKind) {
        degradedKind = 'server';
        degradedMsg = `入口返回 HTTP ${res.status}`;
      }
    } catch (err) {
      // TCP/TLS 已经通了；HEAD 失败可能只是 CDN 拒绝该方法，不据此判死
      flags.httpError = classifyNetworkError(err, timeoutMs).msg;
    }
    flags.httpMs = Math.round(performance.now() - httpStart);

    return {
      level: 'l1',
      ok: true,
      state: degradedKind ? 'degraded' : 'up',
      http_status: httpStatus,
      ttft_ms: null,
      total_ms: Math.round(performance.now() - t0),
      tokens_in: null,
      tokens_out: null,
      error_kind: degradedKind || null,
      error_msg: degradedMsg,
      sample: '',
      flags
    };
  } catch (err) {
    const netErr = classifyNetworkError(err, timeoutMs);
    return {
      ...emptyResult('l1', Math.round(performance.now() - t0)),
      error_kind: netErr.kind,
      error_msg: netErr.msg,
      flags
    };
  }
}

/* ---------------- L2：/models ---------------- */

export async function probeL2({ baseUrl, provider, apiKey, model, timeoutMs = 10000 }) {
  const t0 = performance.now();
  let url;
  try {
    const chat = buildChatEndpoint(baseUrl, provider);
    url = chat.replace(/\/(chat\/completions|messages)$/i, '/models');
  } catch {
    return { ...emptyResult('l2', 0), error_kind: 'bad_url', error_msg: '渠道地址不是合法 URL' };
  }

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(provider, apiKey),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    const contentType = res.headers.get('content-type') || '';
    const elapsed = Math.round(performance.now() - t0);

    if (res.status === 404 || res.status === 405) {
      return {
        level: 'l2', ok: true, state: 'unknown', http_status: res.status,
        ttft_ms: null, total_ms: elapsed, tokens_in: null, tokens_out: null,
        error_kind: 'models_unsupported', error_msg: '上游未实现 /models，跳过模型列表校验',
        sample: '', raw: text.slice(0, RAW_CAP), flags: { skipped: true }
      };
    }
    if (!res.ok) {
      const kind = classifyHttp(res.status, text);
      return {
        level: 'l2', ok: false, state: 'down', http_status: res.status,
        ttft_ms: null, total_ms: elapsed, tokens_in: null, tokens_out: null,
        error_kind: kind, error_msg: `HTTP ${res.status}: ${text.slice(0, 200)}`,
        sample: '', raw: text.slice(0, RAW_CAP), flags: {}
      };
    }
    if (/text\/html/i.test(contentType)) {
      return {
        level: 'l2', ok: false, state: 'down', http_status: res.status,
        ttft_ms: null, total_ms: elapsed, tokens_in: null, tokens_out: null,
        error_kind: 'bad_response', error_msg: '返回的是网页而不是 JSON（接口路径可能不对）',
        sample: text.slice(0, 120), raw: text.slice(0, RAW_CAP), flags: {}
      };
    }

    let ids = [];
    try {
      const data = JSON.parse(text);
      const list = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
      ids = list.map((m) => String(m.id || m.name || '')).filter(Boolean)
        .map((id) => id.replace(/^models\//, ''));
    } catch {
      return {
        level: 'l2', ok: true, state: 'unknown', http_status: res.status,
        ttft_ms: null, total_ms: elapsed, tokens_in: null, tokens_out: null,
        error_kind: 'models_unparsable', error_msg: '模型列表无法解析，跳过',
        sample: text.slice(0, 120), raw: text.slice(0, RAW_CAP), flags: { skipped: true }
      };
    }

    if (!ids.length) {
      return {
        level: 'l2', ok: true, state: 'unknown', http_status: res.status,
        ttft_ms: null, total_ms: elapsed, tokens_in: null, tokens_out: null,
        error_kind: 'models_empty', error_msg: '模型列表为空，跳过',
        sample: '', raw: text.slice(0, RAW_CAP), flags: { skipped: true }
      };
    }

    const want = String(model || '').toLowerCase();
    const found = ids.some((id) => {
      const v = id.toLowerCase();
      return v === want || v.endsWith(`/${want}`) || want.endsWith(`/${v}`);
    });
    return {
      level: 'l2', ok: true, state: found ? 'up' : 'degraded', http_status: res.status,
      ttft_ms: null, total_ms: elapsed, tokens_in: null, tokens_out: null,
      error_kind: found ? null : 'model_not_found',
      error_msg: found ? '' : `模型不在上游列表里（共 ${ids.length} 个）`,
      sample: found ? '' : ids.slice(0, 6).join(', '),
      // 模型列表可能几百 KB，只留前 20KB 足以定位问题
      raw: text.slice(0, RAW_CAP),
      flags: { modelCount: ids.length }
    };
  } catch (err) {
    const netErr = classifyNetworkError(err, timeoutMs);
    return {
      ...emptyResult('l2', Math.round(performance.now() - t0)),
      error_kind: netErr.kind,
      error_msg: netErr.msg
    };
  }
}

/* ---------------- L3：最小真实生成 ---------------- */

function buildL3Body({ provider, model, maxTokens, prompt, endpoint }) {
  // 探测 prompt 保持稳定：加随机后缀会让部分模型复述编号或直接拒答
  // （grok 实测会回「No. I won't output that exact phrase.」），
  // 既污染 sample，也让不同时间的探测没法直接比较。
  const text = String(prompt || '只回复 OK').slice(0, 200);
  // 思考模型会先烧思考 token：给太少会只剩 reasoning、没有正文，
  // 被判成「只返回思考」而不是「渠道坏了」。这里按模型类型抬到安全值。
  let tokens = maxTokens;
  if (isAlwaysThinkingModel(model)) tokens = Math.max(128, tokens);
  else if (looksLikeThinkingModel(model)) tokens = Math.max(64, tokens);
  if (provider === 'anthropic') {
    return {
      model,
      max_tokens: Math.max(16, tokens),
      messages: [{ role: 'user', content: text }],
      stream: true
    };
  }
  const body = {
    model,
    messages: [{ role: 'user', content: text }],
    max_tokens: tokens,
    stream: true
  };
  // 不传 stream_options：部分严格实现会因未知字段直接 400，
  // 而 token 用量对健康判定不是必需的（StreamMetrics 会按字符估算）。
  Object.assign(body, buildThinkingParams({ enabled: false }, endpoint, model));
  return body;
}

/** 非流式兜底响应：取出正文/思考/用量，供 hedge 判定是否「真的回了内容」 */
function parseNonStreamBody(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { ok: false, error: '响应不是 JSON' }; }
  if (data && data.error) {
    return { ok: false, error: data.error.message || JSON.stringify(data.error).slice(0, 200) };
  }
  const choice = data?.choices?.[0];
  let content = '';
  let reasoning = '';
  if (choice?.message) {
    content = typeof choice.message.content === 'string' ? choice.message.content : '';
    reasoning = choice.message.reasoning_content || choice.message.reasoning || choice.message.thinking || '';
  }
  // Anthropic 原生：{ content: [{type:'text',text}] }
  if (!content && Array.isArray(data?.content)) {
    content = data.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('');
  }
  const usage = data?.usage || {};
  const details = usage.completion_tokens_details || usage.output_tokens_details || {};
  return {
    ok: true,
    content,
    reasoning,
    finishReason: choice?.finish_reason || data?.stop_reason || null,
    tokensIn: usage.prompt_tokens || usage.input_tokens || null,
    tokensOut: usage.completion_tokens || usage.output_tokens || null,
    reasoningTokens: details.reasoning_tokens || null,
    model: data?.model || ''
  };
}

function normalizeAnthropicEvent(obj) {
  if (!obj || obj.type !== 'content_block_delta' || !obj.delta) return null;
  if (obj.delta.type === 'thinking_delta') {
    return { choices: [{ delta: { reasoning_content: obj.delta.thinking || '' } }] };
  }
  if (obj.delta.type === 'text_delta') {
    return { choices: [{ delta: { content: obj.delta.text || '' } }] };
  }
  return null;
}

export async function probeL3({ baseUrl, provider, apiKey, model, maxTokens = 512, prompt, timeoutMs = 30000, streamTimeoutMs, slowTtftMs = 8000, stallFallbackMs = L3_STALL_FALLBACK_MS, noTokenFallbackMs }) {
  const t0 = performance.now();
  let endpoint;
  try {
    endpoint = buildChatEndpoint(baseUrl, provider);
  } catch {
    return { ...emptyResult('l3', 0), error_kind: 'bad_url', error_msg: '渠道地址不是合法 URL' };
  }
  const body = buildL3Body({ provider, model, maxTokens, prompt, endpoint });
  const metrics = new StreamMetrics(t0);
  let errorMsg = '';
  let finishReason = null;

  const headersBudgetMs = Math.max(100, Number(timeoutMs) || 30000);
  // 显式传入 streamTimeoutMs 时以它为准（测试/特殊场景）；否则按 120s 下限放行慢流
  const totalBudgetMs = streamTimeoutMs != null
    ? Math.min(L3_TOTAL_MAX_MS, Math.max(100, Number(streamTimeoutMs) || 100))
    : Math.min(L3_TOTAL_MAX_MS, Math.max(L3_TOTAL_MIN_MS, Number(timeoutMs) || 0));

  const controller = new AbortController();
  let phase = 'headers';
  let abortPhase = '';
  let headersMs = null;
  const abortWith = (why) => {
    if (controller.signal.aborted) return;
    abortPhase = why;
    controller.abort();
  };
  let headersTimer = setTimeout(() => abortWith('headers'), headersBudgetMs);
  let totalTimer = null;
  let stallTimer = null;
  let noTokenTimer = null;
  let hedgeController = null;
  let hedgeResult = null;
  let hedgePromise = null;
  headersTimer.unref?.();
  let res = null;

  /**
   * 非流式兜底拿到内容后的统一出口。测速页的首包口径是「请求发出 → 第一个字节」，
   * 这里用 hedge 请求自己的 headersMs 更接近真实体感，也不要伪装成流式 ttft。
   * 定义在 try 之前：正常读完流和异常截断两条路径都要用。
   */
  const hedgeVerdict = (rescued, extraFlags = {}) => {
    const contentChars = (rescued.content || '').length;
    const reasoningChars = (rescued.reasoning || '').length;
    const ttft = rescued.headersMs;
    const slow = contentChars > 0 && ttft > slowTtftMs;
    return {
      level: 'l3',
      ok: true,
      state: slow ? 'degraded' : (contentChars ? 'up' : 'degraded'),
      http_status: rescued.status,
      ttft_ms: contentChars ? ttft : null,
      total_ms: ttft,
      tokens_in: rescued.tokensIn || null,
      tokens_out: rescued.tokensOut || null,
      error_kind: contentChars ? (slow ? 'slow' : null) : 'reasoning_only',
      error_msg: contentChars
        ? (slow ? `首包 ${ttft}ms（流式挂起，改用非流式兜底），超过阈值 ${slowTtftMs}ms` : '')
        : '只返回 reasoning 内容，没有正文',
      sample: (rescued.content || rescued.reasoning || '').slice(0, 80),
      raw: rescued.raw || '',
      flags: {
        hedge: true,
        hedgeAtMs: rescued.at,
        finishReason: rescued.finishReason,
        contentChars,
        reasoningChars,
        reasoningOnly: !contentChars && reasoningChars > 0,
        headersMs,
        answerTtftMs: contentChars ? ttft : null,
        thinkingTtftMs: reasoningChars ? ttft : null,
        budgetMs: totalBudgetMs,
        stallFallbackMs,
        /**
         * 计费标记（monitor/pricing.js 依赖这几个字段，改名要同步改那边）：
         * - hedgeSalvaged：这条结果的内容与 usage 来自兜底请求。如果主流也已经出过字，
         *   主流那次生成同样被上游计费了 —— 由 extraFlags 补上 streamTokens*，两笔都会记账。
         * - tokensEstimated：上游没给 usage，token 数是我们按字符估的，费用只是量级参考。
         */
        hedgeSalvaged: true,
        tokensEstimated: !rescued.tokensIn && !rescued.tokensOut,
        ...extraFlags
      }
    };
  };

  /**
   * Claude 中转空回复兜底：流/非流式都正常结束，却一个正文或思考 token 都没有时，
   * 补一条非空 system 再发非流式请求。该中转按 system+问题分池，一部分池没有权限，
   * 所以最多换 3 条文案重试。只对 Claude + 非官方主机生效；
   * 官方 Anthropic 与本来就能出字的中转不受影响（见 llm-endpoint.js）。
   */
  const rescueEmptyWithSystem = async () => {
    if (!isClaudeRelayRequest(endpoint, model)) return null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const rescueBody = { ...body, stream: false };
      if (!applyClaudeRelaySystem(rescueBody, endpoint, model, attempt)) return null;
      const rescueT0 = performance.now();
      try {
        const r = await fetch(endpoint, {
          method: 'POST',
          headers: buildHeaders(provider, apiKey),
          body: JSON.stringify(rescueBody),
          signal: AbortSignal.timeout(Math.min(30000, Math.max(5000, totalBudgetMs)))
        });
        const text = await r.text();
        const parsed = parseNonStreamBody(text);
        if (!parsed.ok || (!parsed.content && !parsed.reasoning)) continue;
        return {
          ...parsed,
          status: r.status,
          at: Math.round(performance.now() - rescueT0),
          headersMs: Math.round(performance.now() - rescueT0),
          retryCount: attempt,
          appliedSystem: claudeRelaySystemPrompt(attempt),
          raw: text.slice(0, RAW_CAP)
        };
      } catch {
        return null;
      }
    }
    return null;
  };

  /**
   * 主流被兜底取代 / 恰好截断时的「另一笔花费」。
   *
   * 上游是按请求计费的：兜底请求已经算了一次，被放弃的那条流只要已经出了 token
   * （或上游已经把 usage 发过来）就同样会被计费。didMainStream 用来区分
   * 「主流根本没连上」—— 那种情况多算一笔是凭空涨价。
   */
  const hedgeFallbackTokens = (didMainStream) => {
    const f = didMainStream ? metrics.finalize() : null;
    return {
      streamTokensIn: f ? (f.inputTokens || 0) : 0,
      streamTokensOut: f ? (f.outputTokens || 0) : 0,
      streamTokensEstimated: f ? !f.hasUsage : false
    };
  };

  /**
   * 费用口径：主流已经出过字、兜底也被上游算过一次时，两条请求都要记账。
   * finalize 在没拿到 usage 时会按字符估一个 outputTokens，所以「估算」要看 hasUsage，
   * 不能看 outputTokens 是否为 0。
   * 只有兜底真的拿到结果（hedgeResult）才可能双花；纯流式截断只有一笔。
   */
  const streamTokens = (f) => (hedgeController && hedgeResult
    ? { streamTokensIn: f.inputTokens || 0, streamTokensOut: f.outputTokens || 0, streamTokensEstimated: !f.hasUsage }
    : {});

  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: buildHeaders(provider, apiKey),
      body: JSON.stringify(body),
      signal: controller.signal
    });
    headersMs = Math.round(performance.now() - t0);
    clearTimeout(headersTimer);
    headersTimer = null;
    if (abortPhase === 'headers') abortPhase = '';
    phase = 'stream';
    totalTimer = setTimeout(() => abortWith('total'), Math.max(1000, totalBudgetMs - headersMs));
    totalTimer.unref?.();

    /**
     * 卡流看门狗盯「静默」而不是「没有 token」：
     *
     * - 上游每 10s 发一个 `: keepalive` 心跳、62s 才吐正文（gguu-gemini）→ 一直有字节，
     *   看门狗不触发，老老实实等，不会多打一条付费请求；
     * - 上游回完响应头和一两拍心跳就彻底静默（gguu-grok）→ 静默超过阈值，
     *   并行补一条非流式请求，谁先给出内容用谁。
     *
     * 只有「还没有任何 token」时才补发：已经出字再挂住属于慢流，补发等于整段重跑。
     */
    const startHedge = () => {
      stallTimer = null;
      noTokenTimer = null;
      if (hedgeController || metrics.chunkCount > 0) return;
      hedgeController = new AbortController();
      const hedgeT0 = performance.now();
      const hedgeTimer = setTimeout(() => hedgeController.abort(), L3_HEDGE_MAX_MS);
      hedgeTimer.unref?.();
      const hedgeBody = { ...body, stream: false };
      hedgePromise = fetch(endpoint, {
        method: 'POST',
        headers: buildHeaders(provider, apiKey),
        body: JSON.stringify(hedgeBody),
        signal: hedgeController.signal
      }).then(async (r) => {
        const text = await r.text();
        const parsed = parseNonStreamBody(text);
        if (!parsed.ok || (!parsed.content && !parsed.reasoning)) return null;
        hedgeResult = {
          ...parsed,
          status: r.status,
          at: Math.round(performance.now() - hedgeT0),
          headersMs: Math.round(performance.now() - t0),
          raw: text.slice(0, RAW_CAP)
        };
        // 兜底已经拿到内容：这条挂住的流没有继续等的价值
        if (!controller.signal.aborted) abortWith('hedge');
        return hedgeResult;
      }).catch(() => null)
        .finally(() => clearTimeout(hedgeTimer));
    };
    const armStallTimer = () => {
      if (stallFallbackMs <= 0 || hedgeController) return;
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(startHedge, Math.max(1000, stallFallbackMs));
      stallTimer.unref?.();
    };
    armStallTimer();

    /**
     * 第二道保险：只发心跳、永远不出字的流（实测 gguu-gemini 会出现：
     * 15s 回响应头、每 10s 一个心跳，但正文一直不来，120s 整条流一个 token 都没有）。
     * 心跳会不断重置上面的静默计时，所以这里按「从响应头起一直没有 token」单独计时。
     * 阈值取得比真实慢思考更宽（默认 90s，gemini 正常是 62s 出字），
     * 既不会打断正常慢渠道，也避免又把心跳型挂死记成 no_first_token。
     */
    const noTokenHedgeMs = stallFallbackMs <= 0
      ? 0
      : (noTokenFallbackMs != null
        ? Math.max(0, Number(noTokenFallbackMs) || 0)
        : Math.min(Math.max(1000, totalBudgetMs - 15000), Math.max(90000, stallFallbackMs * 3)));
    if (noTokenHedgeMs > 0) {
      noTokenTimer = setTimeout(() => {
        noTokenTimer = null;
        if (metrics.chunkCount === 0) startHedge();
      }, noTokenHedgeMs);
      noTokenTimer.unref?.();
    }

    const clearStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = null;
      if (noTokenTimer) clearTimeout(noTokenTimer);
      noTokenTimer = null;
    };

    /**
     * 已启动兜底时，给它一小段收尾时间：有些中转站在流被截断/结束时才把
     * 非流式结果算完，早判一秒就会把「其实能出字」的渠道记成空响应。
     */
    const awaitHedge = async (waitMs = 5000) => {
      if (hedgeResult || !hedgePromise) return hedgeResult;
      await Promise.race([hedgePromise, new Promise((r) => setTimeout(r, waitMs))]);
      return hedgeResult;
    };

    const contentType = res.headers.get('content-type') || '';
    if (!res.ok) {
      const text = (await res.text()).slice(0, 1000);
      const kind = classifyHttp(res.status, text);
      return {
        ...emptyResult('l3', Math.round(performance.now() - t0)),
        http_status: res.status,
        error_kind: kind,
        error_msg: `HTTP ${res.status}: ${text.slice(0, 300)}`,
        sample: text.slice(0, 160),
        raw: text.slice(0, RAW_CAP)
      };
    }
    if (/text\/html/i.test(contentType)) {
      const text = (await res.text()).slice(0, 500);
      return {
        ...emptyResult('l3', Math.round(performance.now() - t0)),
        http_status: res.status,
        error_kind: 'bad_response',
        error_msg: '返回的是网页而不是接口（通常是地址少写了 /v1 或路径不对）',
        sample: text.slice(0, 160),
        raw: text.slice(0, RAW_CAP)
      };
    }

    const isSse = /text\/event-stream/i.test(contentType);
    if (!isSse) {
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        return {
          ...emptyResult('l3', Math.round(performance.now() - t0)),
          http_status: res.status,
          error_kind: 'bad_response',
          error_msg: '响应既不是 SSE 也不是 JSON',
          sample: text.slice(0, 160),
          raw: text.slice(0, RAW_CAP)
        };
      }
      if (data && data.error) {
        errorMsg = data.error.message || JSON.stringify(data.error).slice(0, 200);
      }
      // Anthropic 原生非流式：{ content: [{type:'text', text:'...'}], stop_reason }
      if (data && Array.isArray(data.content)) {
        const textParts = data.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('');
        metrics.ingest({ choices: [{ message: { content: textParts } }], usage: data.usage });
      } else {
        metrics.ingest(data);
      }
      finishReason = data?.choices?.[0]?.finish_reason || data?.stop_reason || null;
      const final = metrics.finalize();
      const alive = final.contentChars > 0 || final.reasoningChars > 0;
      clearStallTimer();
      // 正常结束但零内容：Claude 中转补 system 兜底（最多 3 条文案）
      if (!alive && !errorMsg && finishReason !== 'length' && finishReason !== 'content_filter') {
        const rescued = await rescueEmptyWithSystem();
        if (rescued) return hedgeVerdict(rescued, { emptyRetry: true, retryCount: rescued.retryCount, appliedSystem: rescued.appliedSystem });
      }
      return {
        level: 'l3',
        ok: alive,
        state: !alive ? 'down' : (final.contentChars ? (final.ttft && final.ttft > slowTtftMs ? 'degraded' : 'up') : 'degraded'),
        http_status: res.status,
        ttft_ms: final.contentChars ? final.ttft : null,
        total_ms: final.totalTime,
        tokens_in: final.inputTokens || null,
        tokens_out: final.outputTokens || null,
        error_kind: !alive ? (errorMsg ? 'upstream_error' : 'empty') : (final.contentChars ? (final.ttft && final.ttft > slowTtftMs ? 'slow' : null) : 'reasoning_only'),
        error_msg: !alive ? (errorMsg || (finishReason === 'length' ? 'max_tokens 太小或思考占用配额，没有生成正文' : '上游返回空内容')) : (final.contentChars ? '' : '只返回 reasoning 内容，没有正文'),
        sample: (metrics.contentText || metrics.reasoningText || '').slice(0, 80),
        raw: text.slice(0, RAW_CAP),
        flags: {
          streamFallback: true, reasoningOnly: !final.contentChars && final.reasoningChars > 0, finishReason,
          contentChars: final.contentChars, reasoningChars: final.reasoningChars, model: data?.model || '', headersMs,
          // 非流式回整包时上游一定给了 usage 才能计价；没给就标记为估算
          tokensEstimated: !final.inputTokens && !final.outputTokens
        }
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines = 0;
    // 保留上游 SSE 原文（data: 行），出问题时能和渠道方对账，而不是只看我们解析后的结论
    const rawLines = [];
    let rawSize = 0;
    const keepRaw = (line) => {
      if (!line || rawSize >= RAW_CAP) return;
      const piece = line.slice(0, RAW_CAP - rawSize);
      rawLines.push(piece);
      rawSize += piece.length + 1;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // 收到任何字节（含 `: keepalive` 心跳）就重置静默计时：
      // 有心跳说明上游还在干活，只是慢，不能补发请求。
      if (stallTimer && metrics.chunkCount === 0) armStallTimer();
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        keepRaw(line);
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        dataLines++;
        let obj;
        try { obj = JSON.parse(raw); } catch { continue; }
        metrics.noteLine(dataLines === 1);
        if (obj.error) {
          errorMsg = obj.error.message || JSON.stringify(obj.error).slice(0, 200);
          continue;
        }
        if (provider === 'anthropic' || obj.type) {
          const normalized = normalizeAnthropicEvent(obj);
          if (normalized) metrics.ingest(normalized);
          else if (obj.usage) metrics.ingest({ usage: obj.usage });
          else if (obj.type === 'message_start' && obj.message && obj.message.usage) {
            metrics.ingest({ usage: obj.message.usage });
          }
          if (obj.type === 'message_delta' && obj.delta && obj.delta.stop_reason) finishReason = obj.delta.stop_reason;
          continue;
        }
        const choice = obj.choices && obj.choices[0];
        if (choice && choice.finish_reason) finishReason = choice.finish_reason;
        metrics.ingest(obj);
        // 原流已经出字了，兜底请求立刻取消：Gemini 这类「60s 后才给正文」的渠道
        // 会先触发看门狗，如果不撤销就会白白多算一次完整生成。
        if (metrics.chunkCount > 0 && hedgeController && !hedgeController.signal.aborted) {
          hedgeController.abort();
        }
      }
    }

    const final = metrics.finalize();
    clearStallTimer();
    let alive = final.contentChars > 0 || final.reasoningChars > 0;
    // 流正常结束却一个 token 都没有：如果看门狗已经启动了非流式兜底，
    // 等它几秒再下结论，否则会把「流被上游吞了、非流式能出字」误记成 empty。
    if (!alive && hedgePromise) {
      const rescued = await awaitHedge();
      if (rescued) return hedgeVerdict(rescued, { streamChunks: final.chunkCount, ...streamTokens(final) });
    }
    // 流正常结束但零内容：Claude 中转补 system 兜底一次（hl-claude 实测就是这种）
    if (!alive && !errorMsg && finishReason !== 'length' && finishReason !== 'content_filter') {
      const rescued = await rescueEmptyWithSystem();
      if (rescued) {
        return hedgeVerdict(rescued, {
          emptyRetry: true,
          retryCount: rescued.retryCount,
          appliedSystem: rescued.appliedSystem,
          streamChunks: final.chunkCount
        });
      }
    }
    const reasoningOnly = !final.contentChars && final.reasoningChars > 0;
    const slow = final.contentChars > 0 && final.ttft != null && final.ttft > slowTtftMs;

    let errorKind = null;
    let errorText = '';
    let state = 'up';
    if (!alive) {
      state = 'down';
      if (errorMsg) { errorKind = 'upstream_error'; errorText = errorMsg; }
      else if (finishReason === 'length') { errorKind = 'empty_truncated'; errorText = 'max_tokens 太小或思考占用配额，没有生成正文'; }
      else if (finishReason === 'content_filter') { errorKind = 'blocked'; errorText = '内容被上游安全策略拦截'; }
      else { errorKind = 'empty'; errorText = '上游返回 200，但没有生成任何 token'; }
    } else if (reasoningOnly) {
      state = 'degraded';
      errorKind = 'reasoning_only';
      errorText = '只返回 reasoning 内容，没有正文';
    } else if (slow) {
      state = 'degraded';
      errorKind = 'slow';
      errorText = `首包 ${final.ttft}ms，超过阈值 ${slowTtftMs}ms`;
    }

    return {
      level: 'l3',
      ok: alive,
      state,
      http_status: res.status,
      ttft_ms: final.contentChars ? final.ttft : null,
      total_ms: final.totalTime,
      tokens_in: final.inputTokens || null,
      tokens_out: final.outputTokens || null,
      error_kind: errorKind,
      error_msg: errorText,
      sample: (metrics.contentText || metrics.reasoningText || '').slice(0, 80),
      raw: rawLines.join('\n'),
      flags: {
        reasoningOnly,
        finishReason,
        contentChars: final.contentChars,
        reasoningChars: final.reasoningChars,
        firstChunk: final.firstChunk,
        chunkCount: final.chunkCount,
        headersMs,
        answerTtftMs: final.answerTtft,
        thinkingTtftMs: final.thinkingTtft,
        budgetMs: totalBudgetMs,
        stallFallbackMs,
        // 上游没回 usage 时 finalize 会按字符估算 outputTokens，费用只能按估算记
        tokensEstimated: !final.hasUsage,
        ...streamTokens(final)
      }
    };
  } catch (err) {
    clearTimeout(headersTimer);
    clearTimeout(totalTimer);
    if (stallTimer) clearTimeout(stallTimer);
    if (noTokenTimer) clearTimeout(noTokenTimer);
    // 非流式兜底已经拿到真实内容：这条流只是被上游挂住了，按成功上报，
    // 并显式标注是 hedge 救回来的，避免下次又以为渠道没输出。
    if (hedgeResult) return hedgeVerdict(hedgeResult, { streamChunks: metrics.chunkCount, ...hedgeFallbackTokens(true) });
    // 兜底是在接近预算时（心跳型挂死）才启动的，可能还没算完就撞上主预算；
    // 这里给它最后一点时间，否则刚救回来的内容会白等一场。
    if (hedgePromise) {
      const rescued = await Promise.race([
        hedgePromise,
        new Promise((r) => setTimeout(() => r(null), 8000))
      ]);
      if (rescued) return hedgeVerdict(rescued, { streamChunks: metrics.chunkCount, ...hedgeFallbackTokens(true) });
    }
    // 上游已经回了响应头、只是流太慢被总预算截断：这是「慢」，不是「连不上」。
    // 之前统一按 timeout/down 处理，监控页会把偶发 30~60s 的慢渠道直接标成故障。
    if (controller.signal.aborted && phase === 'stream') {
      const final = metrics.finalize();
      const alive = final.contentChars > 0 || final.reasoningChars > 0;
      const errorKind = alive ? 'slow_stream' : 'no_first_token';
      const hedgeTried = hedgeController ? '；非流式兜底也没有返回内容' : '';
      const errorText = alive
        ? `上游已开始输出，但 ${totalBudgetMs}ms 内流未结束（已截断；响应头 ${headersMs}ms 到达）`
        : `上游 HTTP ${res?.status ?? '?'} 已响应，但 ${totalBudgetMs}ms 内没有输出任何 token${hedgeTried}`;
      return {
        level: 'l3',
        ok: alive,
        state: 'degraded',
        http_status: res?.status ?? null,
        ttft_ms: final.contentChars ? final.ttft : null,
        total_ms: final.totalTime,
        tokens_in: final.inputTokens || null,
        tokens_out: final.outputTokens || null,
        error_kind: errorKind,
        error_msg: errorText,
        sample: (metrics.contentText || metrics.reasoningText || '').slice(0, 80),
        raw: '',
        flags: {
          aborted: abortPhase || 'total',
          headersMs,
          budgetMs: totalBudgetMs,
          stallFallbackMs,
          hedgeTried: !!hedgeController,
          contentChars: final.contentChars,
          reasoningChars: final.reasoningChars,
          answerTtftMs: final.answerTtft,
          thinkingTtftMs: final.thinkingTtft,
          chunkCount: final.chunkCount,
          // 被总预算截断的流上游照样按已生成的 token 计费
          tokensEstimated: !final.hasUsage,
          ...streamTokens(final)
        }
      };
    }
    const netErr = classifyNetworkError(err, controller.signal.aborted ? headersBudgetMs : timeoutMs);
    return {
      ...emptyResult('l3', Math.round(performance.now() - t0)),
      error_kind: netErr.kind,
      error_msg: netErr.msg,
      flags: { aborted: abortPhase || null, headersMs, budgetMs: totalBudgetMs }
    };
  } finally {
    clearTimeout(headersTimer);
    clearTimeout(totalTimer);
    // 提前返回的路径（4xx/HTML/JSON）也必须关掉看门狗，否则探测已经结束
    // 还会在 20s 后凭空补一条付费请求。
    if (stallTimer) clearTimeout(stallTimer);
    if (noTokenTimer) clearTimeout(noTokenTimer);
    // 主流程已经有结论时，未完成的兜底请求没有价值，直接放弃
    if (hedgeController && !hedgeController.signal.aborted) hedgeController.abort();
  }
}

/* ---------------- L4：工具调用（可选，低频） ---------------- */

export async function probeL4({ baseUrl, provider, apiKey, model, timeoutMs = 45000 }) {
  const t0 = performance.now();
  let endpoint;
  try {
    endpoint = buildChatEndpoint(baseUrl, provider);
  } catch {
    return { ...emptyResult('l4', 0), error_kind: 'bad_url', error_msg: '渠道地址不是合法 URL' };
  }
  if (provider === 'anthropic') {
    return {
      level: 'l4', ok: true, state: 'unknown', http_status: null,
      ttft_ms: null, total_ms: 0, tokens_in: null, tokens_out: null,
      error_kind: 'not_supported', error_msg: 'Anthropic 原生接口暂不做 L4 工具探测',
      sample: '', flags: { skipped: true }
    };
  }
  const body = {
    model,
    messages: [{ role: 'user', content: '请调用 ping 工具，参数 x 设为 1。只调用工具，不要解释。' }],
    max_tokens: 128,
    tools: [{
      type: 'function',
      function: {
        name: 'ping',
        description: '测试工具调用是否可用',
        parameters: {
          type: 'object',
          properties: { x: { type: 'integer', description: '任意整数' } },
          required: ['x']
        }
      }
    }],
    tool_choice: 'auto',
    stream: false
  };
  Object.assign(body, buildThinkingParams({ enabled: false }, endpoint, model));

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: buildHeaders(provider, apiKey),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const text = await res.text();
    const elapsed = Math.round(performance.now() - t0);
    if (!res.ok) {
      const kind = classifyHttp(res.status, text);
      return {
        ...emptyResult('l4', elapsed),
        http_status: res.status,
        error_kind: kind === 'bad_request' ? 'tools_unsupported' : kind,
        error_msg: `HTTP ${res.status}: ${text.slice(0, 300)}`,
        sample: text.slice(0, 160),
        raw: text.slice(0, RAW_CAP)
      };
    }
    let data;
    try { data = JSON.parse(text); } catch {
      return { ...emptyResult('l4', elapsed), http_status: res.status, error_kind: 'bad_response', error_msg: '响应不是 JSON', sample: text.slice(0, 160), raw: text.slice(0, RAW_CAP) };
    }
    const choice = data?.choices?.[0];
    const calls = choice?.message?.tool_calls || [];
    const hasCall = Array.isArray(calls) && calls.length > 0;
    return {
      level: 'l4',
      ok: true,
      state: hasCall ? 'up' : 'degraded',
      http_status: res.status,
      ttft_ms: null,
      total_ms: elapsed,
      tokens_in: data?.usage?.prompt_tokens || null,
      tokens_out: data?.usage?.completion_tokens || null,
      error_kind: hasCall ? null : 'tools_stripped',
      error_msg: hasCall ? '' : '上游没有返回 tool_calls，可能被静默剥离',
      sample: (choice?.message?.content || '').slice(0, 80),
      raw: text.slice(0, RAW_CAP),
      flags: { toolCalls: calls.length, tokensEstimated: !(data?.usage?.prompt_tokens || data?.usage?.completion_tokens) }
    };
  } catch (err) {
    const netErr = classifyNetworkError(err, timeoutMs);
    return { ...emptyResult('l4', Math.round(performance.now() - t0)), error_kind: netErr.kind, error_msg: netErr.msg };
  }
}

export async function runProbe(level, ctx) {
  // provider=auto 时必须先解析：Anthropic 原生接口的路径/请求体与 OpenAI 完全不同
  const provider = detectProvider(ctx.baseUrl, ctx.provider);
  const opts = {
    baseUrl: ctx.baseUrl,
    provider,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    allowPrivate: ctx.allowPrivate,
    maxTokens: ctx.maxTokens,
    prompt: ctx.prompt,
    slowTtftMs: ctx.slowTtftMs,
    streamTimeoutMs: ctx.streamTimeoutMs,
    stallFallbackMs: ctx.stallFallbackMs,
    noTokenFallbackMs: ctx.noTokenFallbackMs
  };
  if (level === 'l1') return probeL1(opts);
  if (level === 'l2') return probeL2(opts);
  if (level === 'l3') return probeL3(opts);
  if (level === 'l4') return probeL4(opts);
  return { ...emptyResult(level, 0), error_kind: 'bad_level', error_msg: `未知探测层级：${level}` };
}
