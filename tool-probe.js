/**
 * tool-probe.js —— 上游渠道「工具调用（Function Calling）」能力探测
 *
 * 要回答的问题只有两个，但都很容易踩坑：
 *   1) 这个渠道到底支不支持工具调用？（很多中转会把 tools 字段静默丢掉，HTTP 依然 200）
 *   2) 支持的话，认哪一种格式？tool_choice 能不能用 required / 对象形态？
 *      并行调用、流式增量、旧版 functions、工具结果回填、Responses / Anthropic 原生格式呢？
 *
 * 判定不是「HTTP 200 就算过」，而是要求真的拿回符合预期的 tool_calls：
 *   pass    HTTP 2xx，且返回了工具调用，函数名对得上，arguments 是合法 JSON（含必填字段 city）
 *   partial HTTP 2xx 但没调用 / 调用了但参数坏 / 并行数量不足 —— 需要人工判断
 *           （静默丢弃 tools 的中转就落在这里，这是本工具最有价值的信号）
 *   reject  HTTP 4xx（或 200 但 body 里带 error）—— 格式被明确拒绝
 *   error   网络错误、超时、5xx
 *   skipped 端点推导不出来，或依赖的前置条件不满足（如没开思考却要测思考+工具）
 *
 * 本模块不依赖 express，可直接被测试导入。
 */

/** 探测用工具：参数极简，但 city 必填，便于校验 arguments 是否完整 */
export const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查询指定城市当前的实时天气。只要请求里涉及天气，就必须调用本工具。',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string', description: '城市名称，例如：北京' }
      },
      required: ['city']
    }
  }
};

/** Anthropic Messages 的工具定义：用 input_schema 而不是 parameters */
export const WEATHER_TOOL_ANTHROPIC = {
  name: WEATHER_TOOL.function.name,
  description: WEATHER_TOOL.function.description,
  input_schema: WEATHER_TOOL.function.parameters
};

/** Responses API 的工具定义：function 那一层被拍平到顶层 */
export const WEATHER_TOOL_RESPONSES = {
  type: 'function',
  name: WEATHER_TOOL.function.name,
  description: WEATHER_TOOL.function.description,
  parameters: WEATHER_TOOL.function.parameters
};

const SYSTEM_HINT = '你是工具调用测试助手。收到请求后必须调用给定工具，禁止用自然语言直接回答。';
const PROMPT_SINGLE = '请调用 get_weather 工具查询「北京」的天气。';
const PROMPT_PARALLEL = '请同时查询「北京」和「上海」两个城市的天气，对每个城市各调用一次 get_weather 工具。';

const DEFAULT_MAX_TOKENS = 1024;
const THINKING_MIN_MAX_TOKENS = 2048;
const BODY_LIMIT = 256 * 1024;   // 响应体截断上限，防止异常上游把内存打满

/* =========================================================
 * 探测项定义
 *
 * kind 决定走哪条端点：
 *   chat      → /chat/completions
 *   stream    → /chat/completions + stream:true
 *   responses → /responses
 *   anthropic → /messages
 * ========================================================= */

/** 组装标准的 chat/completions 请求体（思考参数放最后，允许覆盖同名字段） */
function chatPayload(ctx, opts = {}) {
  const { prompt, ...rest } = opts;
  const body = {
    model: ctx.model,
    messages: [
      { role: 'system', content: SYSTEM_HINT },
      { role: 'user', content: prompt || PROMPT_SINGLE }
    ],
    max_tokens: ctx.maxTokens
  };
  Object.assign(body, rest);          // tools / tool_choice / parallel_tool_calls / stream ...
  // 思考参数只对 chat 类端点有意义，且各家字段不通用，由调用方按厂商构造好后传入
  if (ctx.thinkingParams && Object.keys(ctx.thinkingParams).length) {
    Object.assign(body, ctx.thinkingParams);
  }
  return body;
}

/**
 * PROBES 顺序 = 执行顺序。
 * 从最宽松的写法开始，逐层收紧，这样某一步失败时能快速定位是「tools 本身不被接受」
 * 还是「某个具体字段不被接受」。
 */
export const PROBES = [
  {
    id: 'tools_basic',
    label: 'tools 基础',
    format: 'OpenAI tools',
    desc: '只下发 tools 数组、不带 tool_choice（等价于缺省 auto）—— 最宽松的写法',
    kind: 'chat',
    build: (ctx) => chatPayload(ctx, { tools: [WEATHER_TOOL] })
  },
  {
    id: 'tool_choice_auto',
    label: 'tool_choice: auto',
    format: 'tools + tool_choice',
    desc: '显式下发 tool_choice="auto"，验证该字段本身是否被接受',
    kind: 'chat',
    build: (ctx) => chatPayload(ctx, { tools: [WEATHER_TOOL], tool_choice: 'auto' })
  },
  {
    id: 'tool_choice_required',
    label: 'tool_choice: required',
    format: 'tools + tool_choice=required',
    desc: '强制必须调用工具。中转若静默丢弃 tools，这里只会回自然语言 —— 最能暴露伪装支持',
    kind: 'chat',
    build: (ctx) => chatPayload(ctx, { tools: [WEATHER_TOOL], tool_choice: 'required' })
  },
  {
    id: 'tool_choice_named',
    label: 'tool_choice: 指定函数',
    format: 'tool_choice 对象形态',
    desc: 'tool_choice={type:"function",function:{name}}，部分网关只认字符串、不认对象',
    kind: 'chat',
    build: (ctx) => chatPayload(ctx, {
      tools: [WEATHER_TOOL],
      tool_choice: { type: 'function', function: { name: 'get_weather' } }
    })
  },
  {
    id: 'parallel',
    label: '并行调用',
    format: 'parallel_tool_calls',
    desc: 'parallel_tool_calls=true + 双城市提示词，期望一次返回 2 个 tool_call',
    kind: 'chat',
    expectCalls: 2,
    build: (ctx) => chatPayload(ctx, {
      tools: [WEATHER_TOOL],
      tool_choice: 'auto',
      parallel_tool_calls: true,
      prompt: PROMPT_PARALLEL
    })
  },
  {
    id: 'stream_delta',
    label: '流式增量',
    format: 'stream + delta.tool_calls',
    desc: 'stream=true，验证 tool_calls 分片能否按 index 拼成完整 JSON',
    kind: 'stream',
    build: (ctx) => chatPayload(ctx, { tools: [WEATHER_TOOL], tool_choice: 'auto', stream: true })
  },
  {
    id: 'legacy_functions',
    label: '旧版 functions',
    format: 'functions + function_call',
    desc: '2023 版格式，新模型多已废弃，但老中转 / 老网关可能仍只认它',
    kind: 'chat',
    build: (ctx) => chatPayload(ctx, {
      functions: [WEATHER_TOOL.function],
      function_call: 'auto'
    })
  },
  {
    id: 'roundtrip',
    label: '工具结果回填',
    format: 'role:tool 回填',
    desc: '两轮：先拿到 tool_call，再把结果以 role="tool" 回填，看模型能否消费',
    kind: 'chat',
    twoStep: true,
    build: (ctx) => chatPayload(ctx, { tools: [WEATHER_TOOL], tool_choice: 'auto' })
  },
  {
    id: 'thinking_tools',
    label: '思考 + 工具',
    format: 'thinking + tools',
    desc: '带思考参数下发 tools。有些渠道在思考模式下会丢掉工具，需单独确认',
    kind: 'chat',
    advanced: true,
    build: (ctx) => {
      if (!ctx.thinkingParams || !Object.keys(ctx.thinkingParams).length) return null;
      return chatPayload(ctx, { tools: [WEATHER_TOOL], tool_choice: 'auto' });
    }
  },
  {
    id: 'responses_api',
    label: 'Responses API',
    format: '/responses',
    desc: 'OpenAI 新版 /responses 端点：tools 里的 function 字段拍平到顶层',
    kind: 'responses',
    advanced: true,
    build: (ctx) => ({
      model: ctx.model,
      input: PROMPT_SINGLE,
      tools: [WEATHER_TOOL_RESPONSES],
      tool_choice: 'auto',
      max_output_tokens: ctx.maxTokens
    })
  },
  {
    id: 'anthropic_native',
    label: 'Anthropic Messages',
    format: '/messages + input_schema',
    desc: 'Claude 原生格式：tools 用 input_schema，工具调用出现在 content[].type=tool_use',
    kind: 'anthropic',
    advanced: true,
    build: (ctx) => ({
      model: ctx.model,
      max_tokens: ctx.maxTokens,
      system: SYSTEM_HINT,
      messages: [{ role: 'user', content: PROMPT_SINGLE }],
      tools: [WEATHER_TOOL_ANTHROPIC],
      tool_choice: { type: 'auto' }
    })
  }
];

export const DEFAULT_PROBE_IDS = [
  'tools_basic',
  'tool_choice_auto',
  'tool_choice_required',
  'tool_choice_named',
  'parallel',
  'stream_delta',
  'legacy_functions',
  'roundtrip'
];

/** 按 id 列表挑探测项；'all' 取全部，非法/空落到默认集合 */
export function selectProbes(ids) {
  if (ids === 'all') return PROBES.slice();
  const want = Array.isArray(ids) && ids.length ? ids : DEFAULT_PROBE_IDS;
  const set = new Set(want);
  const picked = PROBES.filter((p) => set.has(p.id));
  return picked.length
    ? picked
    : PROBES.filter((p) => DEFAULT_PROBE_IDS.includes(p.id));
}

/* =========================================================
 * 端点推导
 * ========================================================= */

/**
 * 从 chat/completions 端点推导其它格式的端点。
 * 推导不出来就返回空串，由调用方记为 skipped —— 不猜路径，避免把 404 误判成「不支持」。
 */
export function deriveEndpoint(chatEndpoint, kind) {
  const base = String(chatEndpoint || '').trim();
  if (!base) return '';
  if (kind === 'chat' || kind === 'stream') return base;
  if (kind === 'responses') {
    if (/\/chat\/completions$/i.test(base)) return base.replace(/\/chat\/completions$/i, '/responses');
    return '';
  }
  if (kind === 'anthropic') {
    if (/\/messages$/i.test(base)) return base;
    if (/\/chat\/completions$/i.test(base)) return base.replace(/\/chat\/completions$/i, '/messages');
    return '';
  }
  return base;
}

/* =========================================================
 * 网络层
 * ========================================================= */

function describeError(err, timeoutSec) {
  if (!err) return '未知错误';
  if (err.name === 'AbortError') return `请求超时（${timeoutSec}s 内未返回）`;
  const cause = err.cause || {};
  const code = cause.code || cause.errno;
  const map = {
    ENOTFOUND: '域名解析失败（域名不存在或 DNS 异常）',
    EAI_AGAIN: 'DNS 解析超时',
    ECONNREFUSED: '连接被拒绝（目标未启动或端口不对）',
    ETIMEDOUT: '连接超时',
    ECONNRESET: '连接被重置',
    CERT_HAS_EXPIRED: 'TLS 证书已过期',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS 证书不受信任',
    ERR_TLS_CERT_ALTNAME_INVALID: 'TLS 域名与证书不匹配'
  };
  if (map[code]) return `${map[code]}（${err.message}）`;
  if (/fetch failed/i.test(err.message || '')) {
    return `无法连接到目标服务器${cause.message ? `：${cause.message}` : ''}`;
  }
  return err.message || String(err);
}

/** Anthropic 官方域名用 x-api-key，走中转时用 Bearer（中转基本都只认这个） */
function authHeaders(endpoint, apiKey, kind) {
  const headers = { 'Content-Type': 'application/json' };
  let officialAnthropic = false;
  try {
    officialAnthropic = /(^|\.)anthropic\.com$/i.test(new URL(endpoint).hostname);
  } catch { /* 地址无效时按中转处理 */ }

  if (kind === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  if (kind === 'anthropic' && officialAnthropic) headers['x-api-key'] = apiKey;
  else headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** 单次 POST，返回 { ok, status, contentType, text, elapsed, error } */
async function postOnce({ endpoint, apiKey, kind, body, timeoutSec }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5, timeoutSec) * 1000);
  const t0 = performance.now();
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: authHeaders(endpoint, apiKey, kind),
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const contentType = resp.headers.get('content-type') || '';
    const raw = await resp.text();
    return {
      ok: resp.ok,
      status: resp.status,
      contentType,
      text: raw.length > BODY_LIMIT ? raw.slice(0, BODY_LIMIT) : raw,
      truncated: raw.length > BODY_LIMIT,
      elapsed: Math.round(performance.now() - t0)
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      contentType: '',
      text: '',
      error: describeError(err, timeoutSec),
      elapsed: Math.round(performance.now() - t0)
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 带一次自适应重试的请求：
 * o 系 / gpt-5 等新模型不认 max_tokens，只认 max_completion_tokens。
 * 硬发 max_tokens 会 400，把「模型拒收参数」误判成「渠道不支持工具」—— 这里自动换字段重试一次。
 */
async function postJson(args) {
  let resp = await postOnce(args);
  if (!resp.ok && resp.status === 400 && /max_tokens/i.test(resp.text || '')) {
    const alt = { ...args.body };
    delete alt.max_tokens;
    alt.max_completion_tokens = args.body.max_tokens;
    const retry = await postOnce({ ...args, body: alt });
    if (retry.ok) {
      retry.retryNote = 'max_tokens 被上游拒绝，已自动改用 max_completion_tokens 重试成功';
      return retry;
    }
  }
  return resp;
}

/* =========================================================
 * 响应解析
 * ========================================================= */

const safeParse = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

/** 从 SSE 文本里按 index 聚合 delta.tool_calls（arguments 是逐片下发的 JSON 字符串） */
export function parseToolCallsFromStream(text) {
  const byIndex = new Map();

  const ensure = (idx) => {
    if (!byIndex.has(idx)) byIndex.set(idx, { id: '', name: '', arguments: '' });
    return byIndex.get(idx);
  };

  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    const payload = safeParse(data);
    if (!payload) continue;

    const delta = payload.choices && payload.choices[0] && payload.choices[0].delta;
    if (!delta) continue;

    if (Array.isArray(delta.tool_calls)) {
      for (let i = 0; i < delta.tool_calls.length; i++) {
        const tc = delta.tool_calls[i] || {};
        const idx = Number.isInteger(tc.index) ? tc.index : i;
        const cur = ensure(idx);
        if (tc.id) cur.id = tc.id;
        // 名字一般一次给全，但个别网关会分片，累加更稳
        if (tc.function && tc.function.name) cur.name += tc.function.name;
        if (tc.function && tc.function.arguments) cur.arguments += tc.function.arguments;
      }
    } else if (delta.function_call) {
      // 旧版流式：只有一个 function_call，没有 index
      const cur = ensure(0);
      if (delta.function_call.name) cur.name += delta.function_call.name;
      if (delta.function_call.arguments) cur.arguments += delta.function_call.arguments;
    }
  }

  return [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((c) => c.name || c.arguments);
}

/** 非流式：按端点类型从响应体里抠出工具调用 */
export function extractToolCalls(payload, kind) {
  if (!payload || typeof payload !== 'object') return [];

  if (kind === 'anthropic') {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    return blocks
      .filter((b) => b && b.type === 'tool_use')
      .map((b) => ({ id: b.id || '', name: b.name || '', input: b.input }));
  }

  if (kind === 'responses') {
    const out = Array.isArray(payload.output) ? payload.output : [];
    return out
      .filter((o) => o && o.type === 'function_call')
      .map((o) => ({ id: o.call_id || o.id || '', name: o.name || '', arguments: o.arguments }));
  }

  const message = (payload.choices && payload.choices[0] && payload.choices[0].message) || {};
  if (Array.isArray(message.tool_calls)) {
    return message.tool_calls.map((tc) => ({
      id: tc.id || '',
      name: (tc.function && tc.function.name) || '',
      arguments: tc.function && tc.function.arguments
    }));
  }
  if (message.function_call) {
    return [{ id: '', name: message.function_call.name || '', arguments: message.function_call.arguments }];
  }
  return [];
}

/** 从 2xx 但带 error 字段的响应里挖出错误文案（部分中转这么干） */
function bodyError(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (!payload.error) return '';
  const e = payload.error;
  if (typeof e === 'string') return e;
  if (typeof e === 'object') return e.message || e.msg || JSON.stringify(e);
  return String(e);
}

/** 上游报错文案：优先取 JSON 里的 message，其次截断原文 */
export function errorTextOf(resp) {
  const payload = safeParse(resp.text || '');
  if (payload) {
    const e = payload.error;
    if (typeof e === 'string' && e) return e;
    if (e && typeof e === 'object' && (e.message || e.msg)) return String(e.message || e.msg);
    if (payload.message) return String(payload.message);
    if (payload.detail) return String(payload.detail);
  }
  return String(resp.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
}

/** 从错误文案里认出它在抱怨哪个字段，给出可执行的提示 */
function fieldHints(text) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const hits = [];
  if (/parallel_tool_calls/.test(lower)) hits.push('parallel_tool_calls');
  if (/tool_choice/.test(lower)) hits.push('tool_choice');
  if (/\btools\b/.test(lower)) hits.push('tools');
  if (/\bfunctions\b/.test(lower)) hits.push('functions');
  if (/\bsystem\b.*\b(role|message)\b|\b(role|message)\b.*\bsystem\b/.test(lower)) hits.push('system 消息');
  if (/unsupported|not support|unknown parameter|unrecognized|extra field|additional propert|invalid parameter/.test(lower)) {
    hits.push('未知 / 不支持的字段');
  }
  return hits;
}

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max)}…（共 ${s.length} 字）` : s;
}

/** 请求预览：把 messages 的长文本压一压，只留结构 */
export function previewOf(body) {
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(body));
  } catch {
    return '';
  }
  if (Array.isArray(clone.messages)) {
    clone.messages = clone.messages.map((m) => {
      if (!m || typeof m !== 'object') return m;
      if (typeof m.content === 'string' && m.content.length > 160) {
        return { ...m, content: m.content.slice(0, 160) + '…' };
      }
      return m;
    });
  }
  return truncate(JSON.stringify(clone, null, 2), 1600);
}

/* =========================================================
 * 判定
 * ========================================================= */

/**
 * 校验并判定一批工具调用。
 * @param {Array} calls  解析出的调用（arguments 可能是字符串或对象）
 * @param {number} [expectCalls] 期望的调用数量（并行探测用）
 */
export function judgeCalls(calls, expectCalls) {
  const list = Array.isArray(calls) ? calls : [];
  if (!list.length) {
    return {
      status: 'partial',
      verdict: '接口接受了请求，但没有返回工具调用 —— 可能是模型没按指令调用，也可能是中转静默丢弃了 tools 字段',
      toolCalls: []
    };
  }

  const toolCalls = list.map((c) => {
    let parsed = null;
    let argsValid = false;
    let argsMatched = false;

    if (c.input && typeof c.input === 'object') {
      // Anthropic 的 input 本来就是对象，不需要解析
      parsed = c.input;
      argsValid = true;
    } else if (c.arguments && typeof c.arguments === 'object') {
      parsed = c.arguments;
      argsValid = true;
    } else {
      const raw = String(c.arguments == null ? '' : c.arguments).trim();
      if (!raw) {
        argsValid = true;             // 无参工具，空字符串算合法
      } else {
        try {
          parsed = JSON.parse(raw);
          argsValid = !!parsed && typeof parsed === 'object';
        } catch {
          argsValid = false;
        }
      }
    }

    if (parsed && typeof parsed === 'object') argsMatched = 'city' in parsed;

    return {
      id: c.id || '',
      name: c.name || '',
      arguments: typeof c.arguments === 'string'
        ? truncate(c.arguments, 400)
        : truncate(JSON.stringify(parsed == null ? {} : parsed), 400),
      argsValid,
      argsMatched
    };
  });

  const named = toolCalls.filter((c) => c.name);
  const wrongName = named.length && !named.some((c) => c.name === 'get_weather');
  const badArgs = toolCalls.filter((c) => !c.argsValid);
  const missingCity = toolCalls.filter((c) => c.argsValid && !c.argsMatched);
  const notes = [];

  if (wrongName) {
    return {
      status: 'partial',
      verdict: `返回了工具调用，但函数名是 ${named.map((c) => c.name).join(' / ')}，不是期望的 get_weather`,
      toolCalls
    };
  }
  if (badArgs.length) {
    return {
      status: 'partial',
      verdict: '返回了工具调用，但 arguments 不是合法 JSON —— 流式分片拼接可能被中转破坏，或模型吐了坏参数',
      toolCalls
    };
  }
  if (missingCity.length) {
    // 参数合法但缺必填字段：说明模型没按 schema 走，能力受限
    notes.push('arguments 缺少必填字段 city，模型没有严格遵循 parameters schema');
  }
  if (expectCalls && toolCalls.length < expectCalls) {
    return {
      status: 'partial',
      verdict: `请求并行调用 ${expectCalls} 个，实际只返回 ${toolCalls.length} 个 —— 该渠道可能不支持并行工具调用`,
      toolCalls
    };
  }
  if (missingCity.length) {
    return {
      status: 'partial',
      verdict: '工具调用成功，但 arguments 缺少必填字段 city（schema 遵循度不足）',
      toolCalls,
      notes
    };
  }

  return {
    status: 'pass',
    verdict: expectCalls
      ? `并行调用正常：一次返回 ${toolCalls.length} 个 tool_call，参数均可解析`
      : '工具调用正常：函数名与 arguments 均符合预期',
    toolCalls,
    notes
  };
}

/**
 * 跑单个探测，返回结构化结果（不含请求体预览由调用方补）。
 */
async function executeProbe(probe, ctx) {
  const base = {
    id: probe.id,
    label: probe.label,
    format: probe.format,
    desc: probe.desc,
    advanced: !!probe.advanced,
    status: 'error',
    verdict: '',
    httpStatus: null,
    elapsed: 0,
    contentType: '',
    toolCalls: [],
    notes: [],
    requestPreview: '',
    responseSnippet: '',
    error: null
  };

  let body;
  try {
    body = probe.build(ctx);
  } catch (err) {
    return { ...base, status: 'skipped', verdict: `构造请求失败：${err.message}` };
  }
  if (!body) {
    return { ...base, status: 'skipped', verdict: '缺少前置条件（未开启思考控制），已跳过' };
  }

  const endpoint = deriveEndpoint(ctx.chatEndpoint, probe.kind);
  if (!endpoint) {
    return {
      ...base,
      status: 'skipped',
      verdict: `无法从当前地址推导出 ${probe.kind === 'responses' ? '/responses' : '/messages'} 端点（需要以 /chat/completions 结尾）`
    };
  }

  const reqBase = { ...base, requestPreview: previewOf(body) };
  const isStream = probe.kind === 'stream';

  if (probe.twoStep) return executeRoundtrip(probe, ctx, endpoint, body, reqBase);

  const resp = await postJson({
    endpoint,
    apiKey: ctx.apiKey,
    kind: probe.kind,
    body,
    timeoutSec: ctx.timeoutSec
  });

  return finishResult(reqBase, { resp, probe, kind: isStream ? 'stream' : probe.kind });
}

/** 两轮回填：第一轮拿 tool_call，第二轮把结果以 role="tool" 送回去 */
async function executeRoundtrip(probe, ctx, endpoint, body, base) {
  const first = await postJson({
    endpoint,
    apiKey: ctx.apiKey,
    kind: probe.kind,
    body,
    timeoutSec: ctx.timeoutSec
  });

  if (!first.ok) {
    const res = finishResult(base, { resp: first, probe, kind: probe.kind });
    res.verdict = `首轮请求就失败了，无法验证回填：${res.verdict}`;
    return res;
  }

  const payload = safeParse(first.text || '');
  const calls = extractToolCalls(payload, 'chat');
  if (!calls.length) {
    return {
      ...base,
      status: 'partial',
      httpStatus: first.status,
      elapsed: first.elapsed,
      contentType: first.contentType,
      responseSnippet: truncate(first.text, 800),
      verdict: '首轮没有返回工具调用，无法验证工具结果回填（先看「标准调用」那一项）'
    };
  }

  const call = calls[0];
  const callId = call.id || 'call_probe_0';
  const toolResult = JSON.stringify({ city: '北京', temperature: 26, condition: '晴', wind: '东北风 3 级' });

  const secondBody = {
    model: ctx.model,
    messages: [
      { role: 'system', content: SYSTEM_HINT },
      { role: 'user', content: PROMPT_SINGLE },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: callId,
          type: 'function',
          function: { name: call.name || 'get_weather', arguments: String(call.arguments || '{"city":"北京"}') }
        }]
      },
      { role: 'tool', tool_call_id: callId, content: toolResult }
    ],
    max_tokens: ctx.maxTokens
  };

  const second = await postJson({
    endpoint,
    apiKey: ctx.apiKey,
    kind: 'chat',
    body: secondBody,
    timeoutSec: ctx.timeoutSec
  });

  const elapsed = first.elapsed + second.elapsed;
  const secondPayload = second.ok ? safeParse(second.text || '') : null;
  const answer = secondPayload
    ? String(
      (secondPayload.choices && secondPayload.choices[0] && secondPayload.choices[0].message && secondPayload.choices[0].message.content) || ''
    ).trim()
    : '';

  const result = {
    ...base,
    httpStatus: second.status,
    elapsed,
    contentType: second.contentType,
    responseSnippet: truncate(second.text, 800),
    requestPreview: `${base.requestPreview}\n\n—— 第二轮（工具结果回填）——\n${previewOf(secondBody)}`,
    toolCalls: judgeCalls(calls, undefined).toolCalls
  };

  if (second.error) {
    return { ...result, status: 'error', error: second.error, verdict: `回填轮网络失败：${second.error}` };
  }
  if (!second.ok) {
    const text = errorTextOf(second);
    return {
      ...result,
      status: second.status >= 400 && second.status < 500 ? 'reject' : 'error',
      error: text,
      verdict: `首轮工具调用正常，但回填 tool 消息被拒绝（HTTP ${second.status}）${text ? '：' + truncate(text, 160) : ''}`
    };
  }
  if (!answer) {
    return {
      ...result,
      status: 'partial',
      verdict: '回填成功但模型返回了空内容 —— 可能没消费工具结果，或该渠道对 role="tool" 只做透传不处理'
    };
  }
  return {
    ...result,
    status: 'pass',
    verdict: `回填链路正常，模型基于工具结果作答：${truncate(answer.replace(/\s+/g, ' '), 80)}`
  };
}

/** 统一的收尾：解析 + 判定 + 组装结果 */
function finishResult(base, { resp, probe, kind }) {
  const result = {
    ...base,
    httpStatus: resp.status == null ? null : resp.status,
    elapsed: resp.elapsed || 0,
    contentType: resp.contentType || ''
  };

  if (resp.error) {
    return { ...result, status: 'error', error: resp.error, verdict: `请求失败：${resp.error}` };
  }

  // 不是接口响应（返回了网页），这是地址填错的典型症状
  const looksLikeApi = /json|event-stream|ndjson/i.test(result.contentType);
  if (resp.ok && !looksLikeApi) {
    return {
      ...result,
      status: 'error',
      responseSnippet: truncate(resp.text, 400),
      verdict: `HTTP 200 但返回的不是接口数据（Content-Type: ${result.contentType || '空'}），地址路径可能不对`
    };
  }

  result.responseSnippet = truncate(resp.text, 1200);
  if (resp.retryNote) result.notes.push(resp.retryNote);
  if (resp.truncated) result.notes.push('响应体过大已截断');

  if (!resp.ok) {
    const text = errorTextOf(resp);
    const hints = fieldHints(text);
    const isReject = resp.status >= 400 && resp.status < 500;
    return {
      ...result,
      status: isReject ? 'reject' : 'error',
      error: text,
      verdict: isReject
        ? `格式被明确拒绝（HTTP ${resp.status}）${text ? '：' + truncate(text, 160) : ''}`
        : `上游服务错误（HTTP ${resp.status || '?'}）${text ? '：' + truncate(text, 160) : ''}`,
      notes: [...result.notes, ...(hints.length ? [`错误信息指向：${hints.join('、')}`] : [])]
    };
  }

  // 2xx：先看有没有被藏在 body 里的错误
  const payload = kind === 'stream' ? null : safeParse(resp.text);
  const latent = bodyError(payload);
  if (latent) {
    return {
      ...result,
      status: 'reject',
      error: latent,
      verdict: `HTTP 200 但响应体里带 error：${truncate(latent, 160)}`
    };
  }

  let calls;
  if (kind === 'stream') calls = parseToolCallsFromStream(resp.text);
  else calls = extractToolCalls(payload, kind);

  const judged = judgeCalls(calls, probe.expectCalls);
  const notes = [...result.notes, ...(judged.notes || [])];

  // finish_reason=length 常常意味着思考把 token 吃光，工具调用还没来得及吐出来
  const finish = payload && payload.choices && payload.choices[0] && payload.choices[0].finish_reason;
  if (finish === 'length' && !judged.toolCalls.length) {
    notes.push('finish_reason=length：输出被 max_tokens 截断，建议调大 Max Tokens 后重测');
  }
  if (kind === 'stream' && !judged.toolCalls.length && /tool/i.test(resp.text || '') === false) {
    notes.push('流式响应里完全没有 tool_calls 相关字段，中转可能把 tools 从请求里剥掉了');
  }

  return { ...result, status: judged.status, verdict: judged.verdict, toolCalls: judged.toolCalls, notes };
}

/* =========================================================
 * 能力汇总
 * ========================================================= */

const CAP_LABELS = {
  tools: 'tools 基础',
  tool_choice_auto: 'tool_choice:auto',
  tool_choice_required: 'tool_choice:required',
  tool_choice_named: 'tool_choice:对象',
  parallel: '并行调用',
  streaming: '流式增量',
  legacy_functions: '旧版 functions',
  roundtrip: '结果回填',
  thinking: '思考+工具',
  responses_api: 'Responses API',
  anthropic_native: 'Messages API'
};

/** 探测 id → 能力键 */
const CAP_OF = {
  tools_basic: 'tools',
  tool_choice_auto: 'tool_choice_auto',
  tool_choice_required: 'tool_choice_required',
  tool_choice_named: 'tool_choice_named',
  parallel: 'parallel',
  stream_delta: 'streaming',
  legacy_functions: 'legacy_functions',
  roundtrip: 'roundtrip',
  thinking_tools: 'thinking',
  responses_api: 'responses_api',
  anthropic_native: 'anthropic_native'
};

/**
 * 汇总成能力矩阵：每项 pass / partial / fail / untested。
 * partial 单独保留 —— 「接受了但没调用」和「明确不支持」是完全不同的结论。
 */
export function summarize(results) {
  const capabilities = {};
  for (const [key, label] of Object.entries(CAP_LABELS)) {
    capabilities[key] = { label, state: 'untested', verdict: '' };
  }
  for (const r of results || []) {
    const key = CAP_OF[r.id];
    if (!key || !capabilities[key]) continue;
    capabilities[key].state = r.status === 'pass' ? 'pass'
      : r.status === 'partial' ? 'partial'
        : r.status === 'reject' ? 'fail'
          : r.status === 'skipped' ? 'untested' : 'fail';
    capabilities[key].verdict = r.verdict;
  }

  const states = Object.values(capabilities).filter((c) => c.state !== 'untested');
  const passCount = states.filter((c) => c.state === 'pass').length;
  const partialCount = states.filter((c) => c.state === 'partial').length;

  let level = 'no';
  let text = '未探测到任何可用形态';
  if (passCount > 0) {
    level = 'yes';
    text = partialCount > 0
      ? `支持工具调用（${passCount} 项通过，${partialCount} 项需人工确认）`
      : `完整支持工具调用（${passCount} 项全部通过）`;
  } else if (partialCount > 0) {
    level = 'maybe';
    text = `可能支持：${partialCount} 项返回了 2xx 但没有拿到合格的 tool_calls`;
  } else if (states.length) {
    text = '不支持工具调用：所有形态都被拒绝或失败';
  }

  return { capabilities, conclusion: { level, text } };
}

/* =========================================================
 * 主流程
 * ========================================================= */

/**
 * 依次执行探测。
 *
 * @param {object} params
 * @param {string} params.chatEndpoint  已规范化的 chat/completions 端点
 * @param {string} params.apiKey
 * @param {string} params.model
 * @param {Array|string} [params.probes]
 * @param {number} [params.timeoutSec=60]
 * @param {number} [params.maxTokens]
 * @param {object} [params.thinkingParams]  已按厂商构造好的思考参数
 * @param {(result:object, index:number, total:number)=>void} [params.onResult]  逐项回调（流式回传用）
 */
export async function runToolProbes(params) {
  const {
    chatEndpoint,
    apiKey,
    model,
    probes,
    timeoutSec = 60,
    maxTokens,
    thinkingParams,
    onResult
  } = params || {};

  const picked = selectProbes(probes);
  const hasThinking = thinkingParams && Object.keys(thinkingParams).length > 0;
  const budget = Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : DEFAULT_MAX_TOKENS;

  const ctx = {
    chatEndpoint: String(chatEndpoint || '').trim(),
    apiKey,
    model,
    timeoutSec: Number(timeoutSec) > 0 ? Number(timeoutSec) : 60,
    // 思考会额外吃 token，预算不够就会以 finish_reason=length 收尾，看起来像「不支持工具」
    maxTokens: hasThinking ? Math.max(budget, THINKING_MIN_MAX_TOKENS) : budget,
    thinkingParams: thinkingParams || {}
  };

  const results = [];
  const startedAt = Date.now();

  for (let i = 0; i < picked.length; i++) {
    const result = await executeProbe(picked[i], ctx);
    results.push(result);
    if (typeof onResult === 'function') {
      try { onResult(result, i, picked.length); } catch { /* 回调异常不影响探测 */ }
    }
  }

  const { capabilities, conclusion } = summarize(results);
  return {
    endpoint: ctx.chatEndpoint,
    model,
    probeCount: picked.length,
    elapsed: Date.now() - startedAt,
    results,
    capabilities,
    conclusion
  };
}
