/**
 * llm-endpoint：端点补全 + 思考参数 + 模型版本判断
 *
 * 重点是「版本演进」这组用例：厂商发新版（glm-6 / kimi-k4 / gpt-7）时，
 * 判定必须继续成立，不能再写死 glm-5.3 / kimi-k3 这类区间。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeEndpoint,
  modelMajor,
  isAlwaysThinkingModel,
  looksLikeThinkingModel,
  detectThinkingProvider,
  buildThinkingParams,
  isClaudeRelayRequest,
  applyClaudeRelaySystem,
  claudeRelaySystemPrompt
} from '../llm-endpoint.js';

const ALIYUN = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';

test('端点补全：百炼走 compatible-mode，其余走 /v1', () => {
  assert.equal(
    normalizeEndpoint('https://dashscope.aliyuncs.com'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
  );
  assert.equal(
    normalizeEndpoint('https://api.deepseek.com/v1'),
    'https://api.deepseek.com/v1/chat/completions'
  );
  // 已经是具体端点的原样保留
  const full = 'https://x.com/v1/chat/completions';
  assert.equal(normalizeEndpoint(full), full);
});

test('主版本号解析：能从各家命名里取到数字', () => {
  assert.equal(modelMajor('glm-5.3', 'glm-'), 5);
  assert.equal(modelMajor('kimi-k3.1', 'kimi-k'), 3);
  assert.equal(modelMajor('qwen3.8-max', 'qwen'), 3);
  assert.equal(modelMajor('deepseek-v4.1', 'deepseek-v'), 4);
  assert.equal(modelMajor('GLM-6', 'glm-'), 6);
  assert.equal(modelMajor('qwen-max', 'qwen'), null);
  assert.equal(modelMajor('', 'glm-'), null);
});

test('始终思考模型：新版本自动落在区间内，不依赖写死的小版本', () => {
  // 既有事实
  assert.equal(isAlwaysThinkingModel('glm-5.3'), true);
  assert.equal(isAlwaysThinkingModel('kimi-k3'), true);
  assert.equal(isAlwaysThinkingModel('kimi-k3.1'), true);
  // 版本演进：这是旧正则 /^glm-5\.[3-9]|^kimi-k3/ 会漏掉的
  assert.equal(isAlwaysThinkingModel('glm-6'), true);
  assert.equal(isAlwaysThinkingModel('glm-5.9'), true);
  assert.equal(isAlwaysThinkingModel('kimi-k4'), true);
  assert.equal(isAlwaysThinkingModel('kimi-k10'), true);
  // 老版本与无关模型不应误判
  assert.equal(isAlwaysThinkingModel('glm-4'), false);
  assert.equal(isAlwaysThinkingModel('kimi-k2'), false);
  assert.equal(isAlwaysThinkingModel('qwen3.8-max'), false);
});

test('思考参数：始终思考的模型关闭时不下发，其余正常下发 false', () => {
  const off = { enabled: false };
  assert.deepEqual(buildThinkingParams(off, ALIYUN, 'glm-6'), {});
  assert.deepEqual(buildThinkingParams(off, ALIYUN, 'kimi-k4'), {});
  assert.deepEqual(buildThinkingParams(off, ALIYUN, 'qwen3.8-max'), { enable_thinking: false });
  // 开启时照常下发预算
  const on = buildThinkingParams({ enabled: true, effort: 'high' }, ALIYUN, 'glm-6');
  assert.equal(on.enable_thinking, true);
  assert.ok(on.thinking_budget > 0);
});

test('厂商探测：新版本模型名仍能归到正确厂商', () => {
  assert.equal(detectThinkingProvider('https://api.x.com/v1', 'glm-6'), 'thinking');
  assert.equal(detectThinkingProvider('https://api.x.com/v1', 'kimi-k4'), 'thinking');
  assert.equal(detectThinkingProvider('https://api.x.com/v1', 'kimi-k2-latest'), 'thinking');
  assert.equal(detectThinkingProvider('https://api.x.com/v1', 'qwen4-max'), 'aliyun');
  assert.equal(detectThinkingProvider('https://api.x.com/v1', 'gpt-7'), 'openai');
  assert.equal(detectThinkingProvider('https://api.x.com/v1', 'claude-opus-6'), 'anthropic');
});

test('思考模型粗判：覆盖下一代版本，不误伤非思考模型', () => {
  for (const m of [
    'o3', 'gpt-5', 'gpt-6', 'gpt-7',
    'claude-sonnet-5.5', 'claude-opus-6', 'claude-haiku-4.5',
    'deepseek-v4.1', 'deepseek-v5', 'deepseek-reasoner',
    'qwen3.8-max', 'qwen4',
    'glm-5.3', 'glm-6', 'kimi-k3.1', 'kimi-k4',
    'gemini-4', 'grok-4.7'
  ]) {
    assert.equal(looksLikeThinkingModel(m), true, `${m} 应判为思考模型`);
  }
  for (const m of ['gpt-4o', 'claude-3-haiku', 'qwen2.5-72b', 'glm-4-flash', 'llama-3']) {
    assert.equal(looksLikeThinkingModel(m), false, `${m} 不应判为思考模型`);
  }
});

test('思考参数：deepseek 固定模式模型不下发切换字段', () => {
  assert.deepEqual(buildThinkingParams({ enabled: false }, '', 'deepseek-chat'), {});
  assert.deepEqual(buildThinkingParams({ enabled: true }, '', 'deepseek-reasoner'), {});
  // 可切换的模型要把档位映射到 low/high/max
  assert.equal(buildThinkingParams({ enabled: true, effort: 'minimal' }, '', 'deepseek-v4').reasoning_effort, 'low');
  assert.equal(buildThinkingParams({ enabled: true, effort: 'medium' }, '', 'deepseek-v4').reasoning_effort, 'high');
  assert.equal(buildThinkingParams({ enabled: true, effort: 'xhigh' }, '', 'deepseek-v4').reasoning_effort, 'max');
});

/* ------------------------------------------------------------------
 * 中转站 Claude 空回复兜底
 *
 * 实测：hl-claude（api.huanling.icu / claude-opus-5-5）在 messages 里没有非空
 * system 时返回 200 + 空正文；补一条 system 就正常。规则必须只补不覆盖，
 * 且不碰官方 Anthropic 与非 Claude 模型。
 * ------------------------------------------------------------------ */
test('Claude 中转兼容：只在缺少非空 system 时补一条', () => {
  const body = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: '你好' }] };
  assert.equal(applyClaudeRelaySystem(body, 'https://api.relay.example/v1/chat/completions', 'claude-opus-5-5'), true);
  assert.equal(body.messages[0].role, 'system');
  assert.ok(body.messages[0].content.trim());
  assert.equal(body.messages.length, 2);
  // 已经有非空 system：不重复补
  assert.equal(applyClaudeRelaySystem(body, 'https://api.relay.example/v1/chat/completions', 'claude-opus-5-5'), false);
  assert.equal(body.messages.length, 2);
});

test('Claude 中转兼容：非 Claude / 官方 Anthropic 不生效', () => {
  const gpt = { model: 'gpt-6', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(applyClaudeRelaySystem(gpt, 'https://api.relay.example/v1/chat/completions', 'gpt-6'), false);
  assert.equal(gpt.messages.length, 1);
  const official = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(applyClaudeRelaySystem(official, 'https://api.anthropic.com/v1/chat/completions', 'claude-opus-5-5'), false);
  assert.equal(official.messages.length, 1);
});

test('Claude 中转兼容：纯空白 system 视为缺失，数组内容算有效', () => {
  const blank = { model: 'claude-5', messages: [{ role: 'system', content: '  \n' }, { role: 'user', content: 'hi' }] };
  assert.equal(applyClaudeRelaySystem(blank, 'https://relay.example/v1/chat/completions', 'claude-5'), true);
  const blocks = { model: 'claude-5', messages: [{ role: 'system', content: [{ type: 'text', text: 'be nice' }] }, { role: 'user', content: 'hi' }] };
  assert.equal(applyClaudeRelaySystem(blocks, 'https://relay.example/v1/chat/completions', 'claude-5'), false);
});

test('Claude 中转兼容：Anthropic 原生 /messages 用顶层 system', () => {
  const body = { model: 'claude-opus-5.5', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(applyClaudeRelaySystem(body, 'https://relay.example/v1/messages', 'claude-opus-5.5'), true);
  assert.ok(body.system);
  assert.equal(body.messages.length, 1);
});

test('Claude 中转兼容：重试换文案并带随机后缀，避开中转固定分池', () => {
  const first = claudeRelaySystemPrompt(0);
  assert.ok(first.trim().length > 0);
  const retry1 = claudeRelaySystemPrompt(1);
  const retry2 = claudeRelaySystemPrompt(1);
  assert.ok(retry1.includes('[compat '), retry1);
  assert.notEqual(retry1, retry2, '随机后缀不应相同');
  const body = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(applyClaudeRelaySystem(body, 'https://relay.example/v1/chat/completions', 'claude-opus-5-5', 1), true);
  assert.match(body.messages[0].content, /\[compat /);
});
