import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { callJson, callStream } from '../verify/upstream.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('流式：累积正文、思考内容、usage，并识别 [DONE]', async (t) => {
  const { server, port } = await startServer((req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"chatcmpl-1","model":"test-model","choices":[{"delta":{"role":"assistant"}}]}\n\n');
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"reasoning_content":"先想一下"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":8,"total_tokens":11}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 15);
  });
  t.after(() => closeServer(server));

  const r = await callStream({
    url: `http://127.0.0.1:${port}/v1`,
    apiKey: 'k',
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 32,
    thinking: { style: 'none' }
  });

  assert.equal(r.ok, true);
  assert.equal(r.content, '你好，世界');
  assert.equal(r.reasoning, '先想一下');
  assert.equal(r.hasDone, true);
  assert.equal(r.hasUsage, true);
  assert.equal(r.roleSeen, true);
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.responseId, 'chatcmpl-1');
  assert.equal(r.responseModel, 'test-model');
  assert.equal(r.usage.total_tokens, 11);
  assert.ok(r.firstByteMs != null);
});

test('非流式：解析 JSON 正文与 usage', async (t) => {
  const { server, port } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-2',
      model: 'test-model',
      choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }
    }));
  });
  t.after(() => closeServer(server));

  const r = await callJson({
    url: `http://127.0.0.1:${port}/v1`,
    apiKey: 'k',
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 8,
    thinking: { style: 'none' }
  });

  assert.equal(r.ok, true);
  assert.equal(r.json.choices[0].message.content, 'OK');
  assert.equal(r.json.usage.total_tokens, 3);
  assert.equal(r.headers['content-type'], 'application/json');
  // finish_reason 必须带出来：能力题被截断时要靠它判断，否则页面只显示「内容不全」
  assert.equal(r.finishReason, 'stop');
  assert.equal(r.usage.total_tokens, 3);
});

test('错误：400 返回可读错误，不抛异常', async (t) => {
  const { server, port } = await startServer((req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'temperature out of range', type: 'invalid_request_error' } }));
  });
  t.after(() => closeServer(server));

  const r = await callJson({
    url: `http://127.0.0.1:${port}/v1`,
    apiKey: 'k',
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 8,
    temperature: 99,
    thinking: { style: 'none' }
  });

  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.match(r.error, /temperature out of range/);
});

test('超时：短超时被翻译成中文提示', async (t) => {
  const { server, port } = await startServer((req, res) => {
    // 不响应，等客户端超时
  });
  t.after(() => closeServer(server));

  const r = await callJson({
    url: `http://127.0.0.1:${port}/v1`,
    apiKey: 'k',
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 8,
    timeoutMs: 1200,
    thinking: { style: 'none' }
  });

  assert.equal(r.ok, false);
  assert.match(r.error, /超时/);
});
