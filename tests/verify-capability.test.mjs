/**
 * 能力探针：可视化题被截断时自动加倍配额重试。
 *
 * 现场问题：gemini-3.8-flash 写「鹈鹕骑车」时 8008 字被切断，正好停在尾羽的 path 中间，
 * 渲染出来只有一辆自行车。看着像模型不会画，其实是输出配额不够。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runCapability } from '../verify/probes/capability.js';
import { generateVisualQuestions } from '../verify/datasets/visual.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

const FULL = '<!DOCTYPE html><html><body><svg viewBox="0 0 10 10"><circle r="3"/></svg></body></html>';
const CUT = '<!DOCTYPE html><html><body><svg viewBox="0 0 10 10"><path id="tail" d="M 1 2';

function ctxFor(port) {
  return {
    url: `http://127.0.0.1:${port}/v1`,
    apiKey: 'k',
    model: 'test-model',
    thinking: { enabled: false },
    timeoutMs: 5000
  };
}

test('可视化题：被截断时把 max_tokens 翻倍重试，拿到完整 HTML', async (t) => {
  const calls = [];
  const { server, port } = await startServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls.push(body.max_tokens);
      const full = body.max_tokens >= 16384;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: full ? FULL : CUT }, finish_reason: full ? 'stop' : 'length' }]
      }));
    });
  });
  t.after(() => closeServer(server));

  const r = await runCapability(ctxFor(port), generateVisualQuestions(1));

  assert.deepEqual(calls, [8192, 16384], '第一次 8192 被截断，第二次应翻倍');
  assert.equal(r.requests, 2);
  assert.equal(r.results[0].truncated, undefined, '重试后拿到完整文档就不该标截断');
  assert.match(r.results[0].html, /<\/html>/);
  assert.match(r.results[0].html, /<circle r="3"/);
});

test('可视化题：重试后仍截断，明确标记 truncated 并保留半截内容', async (t) => {
  const calls = [];
  const { server, port } = await startServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      calls.push(body.max_tokens);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: CUT }, finish_reason: 'length' }]
      }));
    });
  });
  t.after(() => closeServer(server));

  const r = await runCapability(ctxFor(port), generateVisualQuestions(1));

  assert.deepEqual(calls, [8192, 16384], '只重试一次');
  assert.equal(r.results[0].truncated, true);
  assert.equal(r.results[0].manual, true);
  assert.equal(r.results[0].pass, null);
  assert.match(r.results[0].html, /id="tail"/, '半截正文要保留，便于人工判断画到哪一步');
});

test('可视化题：前置说明与代码围栏不进 iframe', async (t) => {
  const noisy = '这是用 SVG 做的动画。\n```html\n' + FULL + '\n```\n希望你喜欢。';
  const { server, port } = await startServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: noisy }, finish_reason: 'stop' }]
      }));
    });
  });
  t.after(() => closeServer(server));

  const r = await runCapability(ctxFor(port), generateVisualQuestions(1));

  assert.equal(r.results[0].truncated, undefined);
  assert.match(r.results[0].html, /^<!DOCTYPE html>/);
  assert.doesNotMatch(r.results[0].html, /这是用 SVG/);
  assert.doesNotMatch(r.results[0].html, /```/);
});
