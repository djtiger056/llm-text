export const CACHE_MIN_PREFIX_TOKENS = 1024;

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function firstNumber(...values) {
  for (const value of values) {
    const number = toNumber(value);
    if (number !== null) return number;
  }
  return null;
}

function hostnameOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function extractCacheUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const promptDetails = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? u.prompt_tokens_details
    : null;
  const inputDetails = u.input_tokens_details && typeof u.input_tokens_details === 'object'
    ? u.input_tokens_details
    : null;
  const promptTokens = firstNumber(u.prompt_tokens, u.input_tokens);
  const cached = firstNumber(
    u.prompt_cache_hit_tokens,
    promptDetails && promptDetails.cached_tokens,
    inputDetails && inputDetails.cached_tokens,
    u.cache_read_input_tokens
  );
  const explicitMiss = firstNumber(u.prompt_cache_miss_tokens, u.cache_miss_tokens);
  const written = firstNumber(
    u.cache_creation_input_tokens,
    promptDetails && promptDetails.cache_creation_tokens,
    u.cache_write_tokens
  );
  const reported = [
    u.prompt_cache_hit_tokens,
    u.prompt_cache_miss_tokens,
    u.cache_miss_tokens,
    u.cache_read_input_tokens,
    u.cache_creation_input_tokens,
    u.cache_write_tokens,
    promptDetails && promptDetails.cached_tokens,
    promptDetails && promptDetails.cache_creation_tokens,
    inputDetails && inputDetails.cached_tokens
  ].some((value) => value !== null && value !== undefined);

  let miss = explicitMiss;
  if (miss === null && reported && cached !== null) {
    const isAnthropicShape = u.cache_read_input_tokens !== null && u.cache_read_input_tokens !== undefined;
    if (isAnthropicShape) {
      miss = promptTokens;
    } else if (promptTokens !== null) {
      miss = Math.max(0, promptTokens - cached);
    }
  }

  const cachedTokens = cached ?? 0;
  const cacheMissTokens = miss ?? 0;
  const cacheWriteTokens = written ?? 0;
  const totalInputTokens = reported
    ? cachedTokens + cacheMissTokens + cacheWriteTokens
    : (promptTokens ?? 0);
  const denominatorKnown = !(miss === null && promptTokens === null && cached !== null);
  const cacheHitRate = reported && totalInputTokens > 0 && denominatorKnown
    ? cachedTokens / totalInputTokens
    : null;

  return {
    cacheReported: reported,
    cachedTokens,
    cacheMissTokens,
    cacheWriteTokens,
    totalInputTokens,
    cacheHitRate
  };
}

export function estimateTokens(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  let cjk = 0;
  let other = 0;
  for (const char of value) {
    if (CJK_RE.test(char)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    let text = '';
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (Array.isArray(message.content)) {
      text = message.content
        .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
        .join('');
    }
    total += estimateTokens(text) + 4;
  }
  return total;
}

export function detectCacheProvider(url, model) {
  const host = hostnameOf(url);
  const name = String(model || '').toLowerCase();
  if (/(^|\.)deepseek\.com$/.test(host) || /^deepseek/.test(name)) return 'deepseek';
  if (/(^|\.)openai\.com$/.test(host) || /^(gpt-|chatgpt-|o[1-9](-|$))/.test(name)) return 'openai';
  if (/(^|\.)anthropic\.com$/.test(host) || /^claude/.test(name)) return 'anthropic';
  if (/(^|\.)aliyuncs\.com$/.test(host) || /^qwen/.test(name)) return 'aliyun';
  return 'generic';
}

export function sanitizeCacheKey(value) {
  return String(value ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

export function resolveCacheRouting({ conversationId, url, model } = {}) {
  const key = sanitizeCacheKey(conversationId);
  return {
    applied: key.length > 0,
    key,
    provider: detectCacheProvider(url, model)
  };
}

function isDirectProviderHost(provider, url) {
  const host = hostnameOf(url);
  if (provider === 'deepseek') return /(^|\.)deepseek\.com$/.test(host);
  if (provider === 'openai') return /(^|\.)openai\.com$/.test(host);
  if (provider === 'anthropic') return /(^|\.)anthropic\.com$/.test(host);
  if (provider === 'aliyun') return /(^|\.)aliyuncs\.com$/.test(host);
  return false;
}

export function applyCacheRouting(body, { conversationId, url, model } = {}) {
  if (!body || typeof body !== 'object') return body;
  const routing = resolveCacheRouting({ conversationId, url, model });
  if (!routing.applied) return body;

  const direct = isDirectProviderHost(routing.provider, url);
  const setIfEmpty = (field, value) => {
    if (body[field] === undefined || body[field] === null || body[field] === '') {
      body[field] = value;
    }
  };

  if (routing.provider === 'deepseek') {
    if (!direct) setIfEmpty('user', routing.key);
    setIfEmpty('user_id', routing.key);
    return body;
  }

  if (routing.provider === 'openai') {
    if (direct) setIfEmpty('prompt_cache_key', routing.key);
    else {
      setIfEmpty('user', routing.key);
      setIfEmpty('prompt_cache_key', routing.key);
    }
    return body;
  }

  if (routing.provider === 'anthropic' || routing.provider === 'aliyun') {
    if (direct) return body;
    setIfEmpty('user', routing.key);
    return body;
  }

  setIfEmpty('user', routing.key);
  return body;
}
