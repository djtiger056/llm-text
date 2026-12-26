import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockUpstream, ok, truncation } from './helpers/companion-upstream.mjs';

async function post(url, body, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-secret' },
    body: JSON.stringify(body),
    signal
  });
  return { status: res.status, text: await res.text() };
}

test('假上游：只监听回环，记录顺序与请求体，返回可预测文本与用量', async () => {
  const up = await startMockUpstream();
  try {
    assert.equal(up.host, '127.0.0.1');
    assert.match(up.url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
    const a = await post(up.url, { model: 'm-a', messages: [{ role: 'user', content: '你好' }] });
    const b = await post(up.url, { model: 'm-b', messages: [{ role: 'user', content: '第二句' }] });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const ja = JSON.parse(a.text);
    assert.equal(ja.choices[0].finish_reason, 'stop');
    assert.ok(ja.usage.total_tokens > 0);
    assert.match(ja.choices[0].message.content, /可预测回复#0/);
    assert.equal(up.count, 2);
    assert.deepEqual(up.calls.map(c => c.body.model), ['m-a', 'm-b']);
    assert.equal(up.calls[1].body.messages[0].content, '第二句');
  } finally {
    await up.close();
  }
});

test('假上游：handler 可返回缺 usage、截断、空文本、4xx/5xx、非 JSON', async () => {
  const up = await startMockUpstream({
    handler: ({ index }) => [
      ok('正常', { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
      truncation(),
      { content: '' },
      { status: 429, content: '限流' },
      { status: 503, text: '<html>upstream down secret-sentinel</html>' },
      { text: 'not json at all' }
    ][index]
  });
  try {
    const r0 = JSON.parse((await post(up.url, { messages: [] })).text);
    assert.equal(r0.usage.total_tokens, 5);
    const r1 = JSON.parse((await post(up.url, { messages: [] })).text);
    assert.equal(r1.choices[0].finish_reason, 'length');
    assert.equal('usage' in r1, false);
    const r2 = JSON.parse((await post(up.url, { messages: [] })).text);
    assert.equal(r2.choices[0].message.content, '');
    assert.equal((await post(up.url, { messages: [] })).status, 429);
    const r4 = await post(up.url, { messages: [] });
    assert.equal(r4.status, 503);
    assert.match(r4.text, /secret-sentinel/);
    const r5 = await post(up.url, { messages: [] });
    assert.equal(r5.status, 200);
    assert.equal(r5.text, 'not json at all');
  } finally {
    await up.close();
  }
});

test('假上游：可按请求挂起/释放，也可在客户端中止后不再派发', async () => {
  const up = await startMockUpstream({ hold: true });
  try {
    const controller = new AbortController();
    const pending = post(up.url, { model: 'm', messages: [{ role: 'user', content: 'x' }] }, controller.signal).catch(e => e);
    await up.waitForRequests(1);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(up.count, 1);
    assert.equal(up.pending, 1);
    controller.abort();
    const err = await pending;
    assert.ok(err && err.name === 'AbortError');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(up.calls[0].aborted, true);
    // 中止后不释放也不会再有请求
    assert.equal(up.count, 1);
    up.release(0);
  } finally {
    await up.close();
  }
});

test('假上游：release(index) 后请求完成，计数保留', async () => {
  const up = await startMockUpstream({ hold: true });
  try {
    const p = post(up.url, { messages: [{ role: 'user', content: '等释放' }] });
    await up.waitForRequests(1);
    assert.equal(up.pending, 1);
    up.release(0);
    const r = await p;
    assert.equal(r.status, 200);
    assert.equal(up.pending, 0);
    assert.equal(up.calls[0].released, true);
    assert.equal(up.count, 1);
  } finally {
    await up.close();
  }
});

test('假上游：延迟响应可用于超时注入', async () => {
  const up = await startMockUpstream({ handler: () => ({ content: '迟到', delayMs: 120 }) });
  try {
    const t0 = Date.now();
    const r = await post(up.url, { messages: [] });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - t0 >= 100);
  } finally {
    await up.close();
  }
});
