import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockUpstream } from './helpers/companion-upstream.mjs';
import { callModel, extractUsage, safeErrorText, isServiceError } from '../eval/companion/transport.js';

function base(url) {
  return {
    kind: 'generation', url, apiKey: 'sk-test-transport', model: 'model-t',
    messages: [{ role: 'system', content: 's' }, { role: 'user', content: '你好' }],
    maxTokens: 100, temperature: 0.8, timeoutMs: 2000
  };
}

test('transport：一次调用 = 一次 POST，带鉴权与参数，返回 usage/耗时/截断标记', async () => {
  const up = await startMockUpstream({ handler: () => ({ content: '  你好呀  ', finishReason: 'stop', usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) });
  try {
    const out = await callModel(base(up.url));
    assert.equal(out.ok, true);
    assert.equal(out.content, '你好呀');
    assert.equal(out.finishReason, 'stop');
    assert.equal(out.truncated, false);
    assert.deepEqual(out.usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
    assert.equal(out.usageUnknown, false);
    assert.equal(up.count, 1);
    const body = up.calls[0].body;
    assert.equal(body.model, 'model-t');
    assert.equal(body.max_tokens, 100);
    assert.equal(body.temperature, 0.8);
    assert.equal(body.stream, false);
    assert.deepEqual(body.messages, base(up.url).messages);
    assert.equal(up.calls[0].headers.authorization, 'Bearer sk-test-transport');
  } finally { await up.close(); }
});

test('transport：finish_reason=length 标 truncated；缺 usage 为 null 而非 0', async () => {
  const up = await startMockUpstream({
    handler: ({ index }) => index === 0
      ? { content: '说到一半', finishReason: 'length', usage: null }
      : { content: '正常', usage: null }
  });
  try {
    const a = await callModel(base(up.url));
    assert.equal(a.ok, true);
    assert.equal(a.truncated, true);
    assert.equal(a.finishReason, 'length');
    assert.equal(a.usage, null);
    assert.equal(a.usageUnknown, true);
    const b = await callModel(base(up.url));
    assert.equal(b.ok, true);
    assert.equal(b.usage, null);
    assert.equal(b.usageUnknown, true);
  } finally { await up.close(); }
});

test('transport：空答/非 JSON/4xx/5xx/429 只记固定 errorCode，不重试、不回传上游原文', async () => {
  const sentinel = 'SENTINEL-UPSTREAM-BODY-9f3a';
  const up = await startMockUpstream({
    handler: ({ index }) => [
      { content: '   ', usage: null },
      { text: `not json ${sentinel}` },
      { status: 400, text: `bad request ${sentinel}` },
      { status: 500, text: `internal ${sentinel}` },
      { status: 429, text: `rate ${sentinel}` }
    ][index]
  });
  try {
    const outcomes = [];
    for (let i = 0; i < 5; i += 1) outcomes.push(await callModel(base(up.url)));
    assert.deepEqual(outcomes.map(o => o.errorCode), ['empty_response', 'bad_response', 'upstream_4xx', 'upstream_5xx', 'rate_limited']);
    for (const o of outcomes) {
      assert.equal(o.ok, false);
      assert.equal(JSON.stringify(o).includes(sentinel), false, '错误对象不得含上游正文');
      assert.equal(o.usage, null);
    }
    assert.equal(up.count, 5, '每次调用只发一次，不能隐式重试');
    assert.equal(isServiceError('timeout'), true);
    assert.equal(isServiceError('aborted'), false);
    assert.equal(safeErrorText('upstream_5xx').includes(sentinel), false);
  } finally { await up.close(); }
});

test('transport：超时标 timedOut，外部中止标 aborted，二者都不重试', async () => {
  const up = await startMockUpstream({ hold: true });
  try {
    const timed = await callModel({ ...base(up.url), timeoutMs: 60 });
    assert.equal(timed.ok, false);
    assert.equal(timed.timedOut, true);
    assert.equal(timed.errorCode, 'timeout');
    assert.equal(up.count, 1);
    up.release(0);
    await new Promise(r => setTimeout(r, 20));
  } finally { await up.close(); }

  const up2 = await startMockUpstream({ hold: true });
  try {
    const ac = new AbortController();
    const pending = callModel({ ...base(up2.url), signal: ac.signal, timeoutMs: 5000 });
    await up2.waitForRequests(1);
    ac.abort();
    const out = await pending;
    assert.equal(out.ok, false);
    assert.equal(out.aborted, true);
    assert.equal(out.errorCode, 'aborted');
    assert.equal(up2.count, 1);
  } finally { await up2.close(); }

  // 已中止的 signal 不应再发请求
  let called = false;
  const ac = new AbortController();
  ac.abort();
  const out = await callModel({ ...base('http://127.0.0.1:1/v1/chat/completions'), signal: ac.signal, timeoutMs: 100 });
  assert.equal(out.aborted, true);
  assert.equal(out.errorCode, 'aborted');
  assert.equal(called, false);
});

test('transport：extractUsage 兼容 input/output_tokens，缺项返回 null', () => {
  assert.deepEqual(extractUsage({ input_tokens: 5, output_tokens: 7 }), { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 });
  assert.deepEqual(extractUsage({ prompt_tokens: 5, completion_tokens: 7, total_tokens: 15 }), { prompt_tokens: 5, completion_tokens: 7, total_tokens: 15 });
  assert.equal(extractUsage({ prompt_tokens: 5 }), null);
  assert.equal(extractUsage(null), null);
  assert.equal(extractUsage({ prompt_tokens: 'x', completion_tokens: 7 }), null);
});
