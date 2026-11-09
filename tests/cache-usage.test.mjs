import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CACHE_MIN_PREFIX_TOKENS,
  applyCacheRouting,
  detectCacheProvider,
  estimateMessagesTokens,
  estimateTokens,
  extractCacheUsage,
  resolveCacheRouting,
  sanitizeCacheKey
} from '../cache-usage.js';

test('cache minimum prefix threshold is 1024 tokens', () => {
  assert.equal(CACHE_MIN_PREFIX_TOKENS, 1024);
});

test('extractCacheUsage reads DeepSeek cache fields', () => {
  const result = extractCacheUsage({
    prompt_tokens: 100,
    prompt_cache_hit_tokens: 80,
    prompt_cache_miss_tokens: 20
  });
  assert.equal(result.cacheReported, true);
  assert.equal(result.cachedTokens, 80);
  assert.equal(result.cacheMissTokens, 20);
  assert.equal(result.totalInputTokens, 100);
  assert.equal(result.cacheHitRate, 0.8);
});

test('extractCacheUsage reads OpenAI nested cached tokens', () => {
  const result = extractCacheUsage({
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: 60 }
  });
  assert.equal(result.cacheReported, true);
  assert.equal(result.cachedTokens, 60);
  assert.equal(result.cacheMissTokens, 40);
  assert.equal(result.cacheHitRate, 0.6);
});

test('extractCacheUsage reads Anthropic cache read and write fields', () => {
  const result = extractCacheUsage({
    input_tokens: 100,
    cache_read_input_tokens: 900,
    cache_creation_input_tokens: 100
  });
  assert.equal(result.cacheReported, true);
  assert.equal(result.cachedTokens, 900);
  assert.equal(result.cacheMissTokens, 100);
  assert.equal(result.cacheWriteTokens, 100);
  assert.equal(result.totalInputTokens, 1100);
  assert.ok(Math.abs(result.cacheHitRate - 900 / 1100) < 1e-9);
});

test('extractCacheUsage keeps a reported zero hit', () => {
  const result = extractCacheUsage({
    prompt_tokens: 31,
    prompt_tokens_details: { cached_tokens: 0 }
  });
  assert.equal(result.cacheReported, true);
  assert.equal(result.cachedTokens, 0);
  assert.equal(result.cacheMissTokens, 31);
  assert.equal(result.cacheHitRate, 0);
});

test('extractCacheUsage cannot compute a rate without a denominator', () => {
  const result = extractCacheUsage({ prompt_cache_hit_tokens: 100 });
  assert.equal(result.cacheReported, true);
  assert.equal(result.cachedTokens, 100);
  assert.equal(result.cacheHitRate, null);
});

test('extractCacheUsage marks absent cache fields as unreported', () => {
  const result = extractCacheUsage({ prompt_tokens: 31, completion_tokens: 8 });
  assert.equal(result.cacheReported, false);
  assert.equal(result.cachedTokens, 0);
  assert.equal(result.cacheMissTokens, 0);
  assert.equal(result.totalInputTokens, 31);
  assert.equal(result.cacheHitRate, null);
});

test('extractCacheUsage tolerates missing usage', () => {
  const result = extractCacheUsage(null);
  assert.equal(result.cacheReported, false);
  assert.equal(result.cachedTokens, 0);
  assert.equal(result.cacheHitRate, null);
});

test('estimateTokens returns zero for empty text', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
});

test('estimateTokens grows with CJK and latin text', () => {
  assert.ok(estimateTokens('hello world') >= 2);
  assert.ok(estimateTokens('这是一段用于测试缓存前缀长度的中文文本') > 0);
  assert.ok(estimateTokens('这是中文') <= '这是中文'.length);
});

test('estimateMessagesTokens adds per-message overhead', () => {
  const messages = [{ role: 'user', content: 'hello' }];
  assert.equal(estimateMessagesTokens(messages), estimateTokens('hello') + 4);
});

test('estimateMessagesTokens supports content parts', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'abcd' }] },
    { role: 'user', content: 'efgh' }
  ];
  assert.equal(
    estimateMessagesTokens(messages),
    estimateTokens('abcd') + 4 + estimateTokens('efgh') + 4
  );
});

test('estimateMessagesTokens tolerates non-array input', () => {
  assert.equal(estimateMessagesTokens(null), 0);
});

test('detectCacheProvider recognizes hosts and model families', () => {
  assert.equal(detectCacheProvider('https://api.deepseek.com/chat/completions', 'deepseek-chat'), 'deepseek');
  assert.equal(detectCacheProvider('https://api.a6api.vip/v1/chat/completions', 'deepseek-v4.1-flash-1017'), 'deepseek');
  assert.equal(detectCacheProvider('https://api.openai.com/v1/chat/completions', 'gpt-5'), 'openai');
  assert.equal(detectCacheProvider('https://api.anthropic.com/v1/messages', 'claude-sonnet-4'), 'anthropic');
  assert.equal(detectCacheProvider('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', 'qwen3.8-flash'), 'aliyun');
  assert.equal(detectCacheProvider('https://relay.example.com/v1/chat/completions', 'some-model'), 'generic');
});

test('sanitizeCacheKey strips unsafe characters and limits length', () => {
  assert.equal(sanitizeCacheKey(' chat:abc/123 '), 'chatabc123');
  assert.equal(sanitizeCacheKey('a'.repeat(100)).length, 64);
  assert.equal(sanitizeCacheKey(''), '');
});

test('applyCacheRouting adds stable identifiers for DeepSeek relays', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-abc',
    url: 'https://api.a6api.vip/v1/chat/completions',
    model: 'deepseek-v4.1-flash-1017'
  });
  assert.equal(body.user, 'chat-abc');
  assert.equal(body.user_id, 'chat-abc');
  assert.equal(body.prompt_cache_key, undefined);
});

test('applyCacheRouting uses only user_id for direct DeepSeek', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-abc',
    url: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat'
  });
  assert.equal(body.user, undefined);
  assert.equal(body.user_id, 'chat-abc');
  assert.equal(body.prompt_cache_key, undefined);
});

test('applyCacheRouting uses only prompt_cache_key for direct OpenAI', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-abc',
    url: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-5'
  });
  assert.equal(body.user, undefined);
  assert.equal(body.user_id, undefined);
  assert.equal(body.prompt_cache_key, 'chat-abc');
});

test('applyCacheRouting leaves direct Anthropic requests untouched', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-abc',
    url: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4'
  });
  assert.deepEqual(body, {});
});

test('applyCacheRouting adds affinity for Aliyun relays', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-abc',
    url: 'https://relay.example.com/v1/chat/completions',
    model: 'qwen-plus'
  });
  assert.deepEqual(body, { user: 'chat-abc' });
});

test('applyCacheRouting uses only user for generic relays', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-xyz',
    url: 'https://relay.example.com/v1/chat/completions',
    model: 'some-model'
  });
  assert.equal(body.user, 'chat-xyz');
  assert.equal(body.prompt_cache_key, undefined);
  assert.equal(body.user_id, undefined);
});

test('applyCacheRouting adds affinity and cache key for OpenAI relays', () => {
  const body = {};
  applyCacheRouting(body, {
    conversationId: 'chat-xyz',
    url: 'https://relay.example.com/v1/chat/completions',
    model: 'gpt-5'
  });
  assert.equal(body.user, 'chat-xyz');
  assert.equal(body.prompt_cache_key, 'chat-xyz');
  assert.equal(body.user_id, undefined);
});

test('applyCacheRouting keeps identifiers supplied by the caller', () => {
  const body = { user: 'custom-user', prompt_cache_key: 'custom-key' };
  applyCacheRouting(body, {
    conversationId: 'chat-xyz',
    url: 'https://relay.example.com/v1/chat/completions',
    model: 'some-model'
  });
  assert.equal(body.user, 'custom-user');
  assert.equal(body.prompt_cache_key, 'custom-key');
});

test('applyCacheRouting is a no-op without a conversation id', () => {
  const body = { model: 'deepseek-chat' };
  applyCacheRouting(body, { conversationId: '', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' });
  assert.deepEqual(body, { model: 'deepseek-chat' });
});

test('resolveCacheRouting reports the sanitized key and provider', () => {
  const routing = resolveCacheRouting({
    conversationId: ' chat:abc ',
    url: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat'
  });
  assert.deepEqual(routing, { applied: true, key: 'chatabc', provider: 'deepseek' });
});
