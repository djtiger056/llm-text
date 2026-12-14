/**
 * 端点补全 + 思考参数构造（Node 侧唯一实现）
 *
 * 从 server.js 抽出，供测速/工具探测/模型验真共用。
 * ⚠️ public/shared.js 里还有一份同名实现给浏览器用（浏览器不能 import Node 模块），
 *    改动本文件时仍需同步前端那一份，否则页面预览与实际下发会不一致。
 */

/**
 * 阿里云百炼的 OpenAI 兼容前缀是 /compatible-mode/v1，而不是通用的 /v1。
 * 只按 /v1 补全会把地址补到一个不存在的路径 —— 实测上游返回空 body 的 404，
 * 用户只填域名时 100% 撞上，因此这里单独识别。
 */
export const ALIYUN_COMPATIBLE_PREFIX = '/compatible-mode/v1';

/** 百炼主机：主站、国际站、业务空间专属域名（<WorkspaceId>.cn-beijing.maas.aliyuncs.com） */
export function isAliyunBailianHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'dashscope.aliyuncs.com'
    || h === 'dashscope-intl.aliyuncs.com'
    || /\.maas\.aliyuncs\.com$/.test(h);
}

/** 已经指向具体端点的地址（/chat/completions、/responses、/messages 等）不再补全 */
export function isFullEndpointPath(pathname) {
  return /\/(chat\/completions|completions|responses|messages)$/i.test(String(pathname || ''));
}

/**
 * 规范化 API 地址：
 * - 去掉尾部多余斜杠
 * - 填的是 base URL（根路径、/v1、/compatible-mode/v1）时，按服务商补全 OpenAI 兼容端点
 *   （阿里云百炼 → /compatible-mode/v1/chat/completions，其余 → /v1/chat/completions；保留 query 参数）
 */
export function normalizeEndpoint(rawUrl) {
  let endpoint = String(rawUrl || '').trim().replace(/\/+$/, '');
  try {
    const u = new URL(endpoint);
    const path = u.pathname.replace(/\/+$/, '');
    if (isFullEndpointPath(path)) return endpoint;

    const aliyun = isAliyunBailianHost(u.hostname);
    const isBasePath = path === '' || path === '/v1'
      || path === '/compatible-mode' || path === ALIYUN_COMPATIBLE_PREFIX;
    if (isBasePath) {
      const prefix = (aliyun || path.startsWith('/compatible-mode'))
        ? ALIYUN_COMPATIBLE_PREFIX
        : '/v1';
      endpoint = `${u.origin}${prefix}/chat/completions${u.search}`;
    }
  } catch {
    // URL 无效时保持原样，交由 fetch 层报错
  }
  return endpoint;
}

/**
 * 思考（推理）参数构造（2026-10 按各家官方文档核对）
 *
 * 各厂商字段并不通用，硬塞会 400，所以先识别厂商，再下发它认的字段：
 *   aliyun     阿里云百炼：enable_thinking + thinking_budget
 *              ⚠️ 不能同时下发 reasoning_effort —— qwen3.8 系列两者并存会直接报错
 *   deepseek   thinking: { type } + reasoning_effort(low/high/max)
 *   openai     reasoning_effort；o 系列 / gpt-5 无法真正关闭
 *   anthropic  thinking: { type, budget_tokens }
 *   thinking   通用 thinking.type（GLM / 豆包等支持该字段的厂商与中转）
 *   none       完全不发送
 *
 * style = auto 时按「地址 → 模型名」自动识别；手动选择可覆盖。
 */
export const EFFORT_BUDGET = { minimal: 1024, low: 2048, medium: 8192, high: 24576, xhigh: 49152 };

/**
 * 从模型名里取「主版本号」，用于替代写死的版本区间。
 *
 * 为什么不用 `/^glm-5\.[3-9]/` 这类正则：厂商一发新版（glm-6 / kimi-k4 / gpt-7）
 * 区间就失效，而失效方向是「少发或多发思考参数」——要么关不掉思考，要么直接 400。
 * 改成 `>= N` 之后，新版本天然落在区间内，不需要跟着改代码。
 *
 * @param {string} model  模型名，如 glm-5.3 / kimi-k3.1 / qwen3.8-max
 * @param {string} prefix 前缀正则片段，如 'glm-' / 'kimi-k'
 * @returns {number|null} 解析不到返回 null
 */
export function modelMajor(model, prefix) {
  const m = String(model || '').toLowerCase();
  const re = new RegExp(`^${prefix}(\\d+)`);
  const hit = m.match(re);
  return hit ? Number(hit[1]) : null;
}

/**
 * 「始终思考」的模型：传 enable_thinking=false 会被上游拒绝，只能选择不下发。
 *
 * 判定用 `>= 起始主版本`，方向刻意偏保守 —— 新版本来临时多判为「始终思考」只是少发一个参数
 * （思考关不掉，但请求成功），漏判则是 400，代价不对等。若某厂商后来允许关闭，改这里的起始版本即可。
 */
export function isAlwaysThinkingModel(model) {
  const glm = modelMajor(model, 'glm-');
  if (glm != null && glm >= 5) return true;
  const kimi = modelMajor(model, 'kimi-k');
  if (kimi != null && kimi >= 3) return true;
  return false;
}

/**
 * 粗判「这名字看起来是思考模型」，用于检查申报为思考模型但没有任何思考内容的异常。
 * 只影响提示语，不参与硬判定，所以宁可放宽。
 */
export function looksLikeThinkingModel(model) {
  const m = String(model || '').toLowerCase();
  if (/^o[1-9](-|$)/.test(m)) return true;
  const gpt = modelMajor(m, 'gpt-');
  if (gpt != null && gpt >= 5) return true;
  if (/^claude-[a-z.]*-\d/.test(m)) return true;
  const ds = modelMajor(m, 'deepseek-v');
  if (ds != null && ds >= 4) return true;
  if (m === 'deepseek-reasoner') return true;
  const qwen = modelMajor(m, 'qwen');
  if (qwen != null && qwen >= 3) return true;
  const glm = modelMajor(m, 'glm-');
  if (glm != null && glm >= 5) return true;
  const kimi = modelMajor(m, 'kimi-k');
  if (kimi != null && kimi >= 3) return true;
  const gemini = modelMajor(m, 'gemini-');
  if (gemini != null && gemini >= 3) return true;
  const grok = modelMajor(m, 'grok-');
  if (grok != null && grok >= 4) return true;
  return false;
}

/** 厂商探测：地址优先，其次看模型名 —— 中转站地址也能猜对大半场景 */
export function detectThinkingProvider(url, model) {
  let host = '';
  try { host = new URL(String(url || '')).hostname.toLowerCase(); } catch { /* 地址无效时忽略 */ }
  const m = String(model || '').toLowerCase();

  if (isAliyunBailianHost(host)) return 'aliyun';
  if (/(^|\.)deepseek\.com$/.test(host)) return 'deepseek';
  if (/(^|\.)anthropic\.com$/.test(host)) return 'anthropic';
  if (/(^|\.)openai\.com$/.test(host)) return 'openai';

  if (/^(qwen|qwq|qvq)/.test(m)) return 'aliyun';
  if (/^deepseek/.test(m)) return 'deepseek';
  if (/^claude/.test(m)) return 'anthropic';
  if (/^(gpt-|chatgpt|codex|o[1-9](-|$))/.test(m)) return 'openai';
  if (/^(glm|doubao|kimi)/.test(m)) return 'thinking';
  return 'generic';
}

export function buildThinkingParams(input, url, model) {
  const t = input || {};
  const enabled = t.enabled === true || t.enabled === 'true';

  let style = String(t.style || 'auto');
  if (style === 'qwen') style = 'aliyun';                 // 兼容旧版渠道里存下的值
  if (style === 'auto') style = detectThinkingProvider(url, model);
  if (style === 'generic') style = 'openai';              // 兜底：reasoning_effort 是最通用的写法

  const effort = String(t.effort || 'medium');
  const custom = Number(t.budget);
  const budget = (Number.isFinite(custom) && custom > 0)
    ? Math.round(custom)
    : (EFFORT_BUDGET[effort] || EFFORT_BUDGET.medium);
  const m = String(model || '').toLowerCase();

  // Explicit channel protocol always takes precedence over automatic model heuristics.
  if (style === 'anthropic-adaptive') {
    return enabled ? { thinking: { type: 'adaptive' } } : {};
  }
  if (style === 'anthropic-adaptive-effort') {
    const adaptiveEffort = effort === 'minimal' ? 'low'
      : (effort === 'xhigh' ? 'high' : (['low', 'medium', 'high'].includes(effort) ? effort : 'medium'));
    return enabled ? { thinking: { type: 'adaptive' }, output_config: { effort: adaptiveEffort } } : {};
  }

  // Automatic defaults only; manual styles below retain their exact wire format.
  if (String(t.style || 'auto') === 'auto' && (style === 'anthropic' || style === 'thinking')
      && /^claude-opus-5[.-]5(?:-|$)/.test(m)) {
    const adaptiveEffort = effort === 'minimal' ? 'low'
      : (effort === 'xhigh' ? 'high' : (['low', 'medium', 'high'].includes(effort) ? effort : 'medium'));
    return enabled ? { thinking: { type: 'adaptive' }, output_config: { effort: adaptiveEffort } } : {};
  }

  // This relay accepts only adaptive/between_tools for Sonnet 5.5, even when disabled.
  // Keep the compatibility rule scoped to the reported model; omission uses upstream defaults.
  if (String(t.style || 'auto') === 'auto' && (style === 'anthropic' || style === 'thinking')
      && /^claude-sonnet-5[.-]5(?:-|$)/.test(m)) {
    return enabled ? { thinking: { type: 'adaptive' } } : {};
  }

  switch (style) {
    case 'none':
      return {};

    case 'aliyun': {
      // glm-5.x / kimi-k3+ 这类「始终思考」的模型传 enable_thinking=false 会被拒，只能选择不发
      if (!enabled) return isAlwaysThinkingModel(m) ? {} : { enable_thinking: false };
      return { enable_thinking: true, thinking_budget: budget };
    }

    case 'deepseek': {
      // deepseek-chat / reasoner 是固定模式（分别对应非思考 / 思考），不能按请求切换
      if (m === 'deepseek-chat' || m === 'deepseek-reasoner') return {};
      if (!enabled) return { thinking: { type: 'disabled' } };
      // DeepSeek 只认 low / high / max：minimal→low，medium/high→high，xhigh→max
      const dsEffort = (effort === 'minimal' || effort === 'low')
        ? 'low'
        : (effort === 'xhigh' ? 'max' : 'high');
      return { thinking: { type: 'enabled' }, reasoning_effort: dsEffort };
    }

    case 'openai': {
      if (!enabled) return {};
      const oe = effort === 'xhigh' ? 'high' : (EFFORT_BUDGET[effort] ? effort : 'medium');
      return { reasoning_effort: oe };
    }

    case 'anthropic':
      return enabled
        ? { thinking: { type: 'enabled', budget_tokens: budget } }
        : { thinking: { type: 'disabled' } };

    case 'thinking':
      return { thinking: { type: enabled ? 'enabled' : 'disabled' } };

    default:
      return {};
  }
}

/* ==========================================================================
 * 中转站 Claude「空回复」兼容
 *
 * 2026-12 实测：api.huanling.icu 的 claude-5.x 在 messages 里**没有非空 system**
 * 时返回 HTTP 200 + 空正文（原生 /v1/messages 里是 stop_reason=refusal，
 * "Your access to this model is restricted"）；带非空 system 有时恢复。
 * 更深一层：该中转会按「system + 用户问题」把请求分到不同上游账号池，
 * 一部分池没有该模型权限，表现仍是 200 + 空正文；换一条 system 文案（加随机后缀）
 * 会换一个池，因此兜底最多重试 3 次、每次换文案。
 *
 * 但不能对所有 Claude 中转都预先加 system：a6 / pixel / gguu 这些中转原本不带
 * system 也能正常回答，加上 system 反而会切到它们内置的 Claude Code harness 人格
 * （模型自称「通用助手 / Kiro / Quick」）。而且 gguu 拒绝纯空白 system，
 * pixel 对空 system 也会 400。所以只在「原样请求拿到空回复」后兜底重试。
 * ========================================================================== */

const CLAUDE_RELAY_SYSTEM_BASES = [
  'You are a helpful assistant.',
  "Answer the user's question directly.",
  'Be helpful and answer the user accurately.'
];

/** 每次重试换一条 system 文案（带随机后缀），避开中转按文案做的固定分池 */
export function claudeRelaySystemPrompt(attempt = 0) {
  const i = Math.max(0, Number(attempt) || 0);
  const base = CLAUDE_RELAY_SYSTEM_BASES[i % CLAUDE_RELAY_SYSTEM_BASES.length];
  if (i === 0) return base;
  return `${base} [compat ${Math.random().toString(36).slice(2, 8)}]`;
}

/** Claude 模型 + 非官方 Anthropic 主机：中转站才有这类兼容问题 */
export function isClaudeRelayRequest(url, model) {
  if (!/claude/i.test(String(model || ''))) return false;
  let host = '';
  try { host = new URL(String(url || '')).hostname.toLowerCase(); } catch { return false; }
  return !(host === 'anthropic.com' || host.endsWith('.anthropic.com'));
}

/** system 消息 / 字段里是否有实际内容（纯空白不算） */
function hasTextContent(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((b) => b && hasTextContent(b.text));
  if (value && typeof value === 'object') return hasTextContent(value.text);
  return false;
}

/**
 * 给请求体补一条非空 system（只补，不覆盖已有的）。
 * attempt > 0 时使用不同文案 + 随机后缀，绕开中转的固定分池。
 * @returns {boolean} 是否真的补了
 */
export function applyClaudeRelaySystem(body, url, model, attempt = 0) {
  if (!body || typeof body !== 'object') return false;
  if (!isClaudeRelayRequest(url, model)) return false;
  const prompt = claudeRelaySystemPrompt(attempt);

  // Anthropic 原生 /messages：system 是顶层字段，不能放进 messages
  let pathname = '';
  try { pathname = new URL(String(url || '')).pathname; } catch { /* 交给 fetch 报错 */ }
  if (/\/messages$/i.test(pathname)) {
    if (hasTextContent(body.system)) return false;
    body.system = prompt;
    return true;
  }

  if (!Array.isArray(body.messages) || !body.messages.length) return false;
  const hasSystem = body.messages.some((m) => m && /^system$/i.test(String(m.role || '')) && hasTextContent(m.content));
  if (hasSystem) return false;
  body.messages = [{ role: 'system', content: prompt }, ...body.messages];
  return true;
}

