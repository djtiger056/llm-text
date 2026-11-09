/**
 * 指纹探针：截断重试 + 「没有有效样本」的可读归因
 *
 * 这组用例来自一个真实问题：gemini-3.8-flash 在 max_tokens=2048 下只写出 17 个数字
 * 就 finish_reason=length（思考吃掉了配额），三个样本全废，页面只显示一句
 * `Received 0/3 valid samples. Three valid samples are required.`，完全看不出该怎么办。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runOne, explainNoValidSamples } from '../verify/probes/fingerprint.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** 一串 1-355 范围内的合法数字，count 个 */
function numbersText(count) {
  return Array.from({ length: count }, (_, i) => (i % 355) + 1).join(', ');
}

function sse(res, content, finishReason) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReason }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function challenge(expected = 300) {
  return { prompt: '请输出 300 个 1-355 的整数', expected_count: expected };
}

test('指纹：输出不足时自动翻倍 max_tokens 重试，第二次拿满就算成功', async (t) => {
  const seen = [];
  const { server, port } = await startServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      seen.push(parsed.max_tokens);
      if (seen.length === 1) {
        // 第一次：只写了 5 个数字就被截断（模拟思考吃光配额）
        sse(res, '1, 2, 3, 4, 5', 'length');
      } else {
        sse(res, numbersText(300), 'stop');
      }
    });
  });
  t.after(() => closeServer(server));

  const r = await runOne(
    { url: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', fingerprintMaxTokens: 1024 },
    challenge(300)
  );

  assert.deepEqual(seen, [1024, 2048], '应按 1x → 2x 依次请求');
  assert.equal(r.state, 'complete');
  assert.equal(r.attempts, 2);
  assert.equal(r.upgraded, true);
  assert.ok(r.valid_numbers >= 300);
});

test('指纹：两次都被截断时状态为 truncated，并保留预览与思考长度', async (t) => {
  let calls = 0;
  const { server, port } = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      calls++;
      sse(res, '17, 23, 41, 8', 'length');
    });
  });
  t.after(() => closeServer(server));

  const r = await runOne(
    { url: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', fingerprintMaxTokens: 1024 },
    challenge(303)
  );

  assert.equal(calls, 2, '最多重试一次，不能无限翻倍');
  assert.equal(r.state, 'truncated');
  assert.equal(r.attempts, 2);
  assert.equal(r.finish_reason, 'length');
  assert.ok(r.preview.includes('17'), '要留下原文预览，方便判断是思考还是没按要求输出');
  assert.equal(r.valid_numbers, 4);
});

test('指纹：第一次就够数时不重试', async (t) => {
  let calls = 0;
  const { server, port } = await startServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      calls++;
      sse(res, numbersText(300), 'stop');
    });
  });
  t.after(() => closeServer(server));

  const r = await runOne(
    { url: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', fingerprintMaxTokens: 1024 },
    challenge(300)
  );

  assert.equal(calls, 1);
  assert.equal(r.state, 'complete');
  assert.equal(r.attempts, 1);
  assert.notEqual(r.upgraded, true);
});

test('归因说明：截断要说清「要求多少 / 实际多少 / 已提额」', () => {
  const msg = explainNoValidSamples([
    { state: 'truncated', expected_count: 303, valid_numbers: 17, max_tokens: 8192, reasoning_chars: 4200, numbers: 17 },
    { state: 'truncated', expected_count: 308, valid_numbers: 14, max_tokens: 8192, reasoning_chars: 3900, numbers: 14 }
  ]);

  assert.match(msg, /输出被截断/);
  assert.match(msg, /303/);
  assert.match(msg, /17/);
  assert.match(msg, /8192/);
  assert.match(msg, /思考/);
  // 不能把 SDK 的英文原文甩给用户
  assert.doesNotMatch(msg, /valid samples/i);
});

test('归因说明：请求全挂时报错误原因，而不是「截断」', () => {
  const msg = explainNoValidSamples([
    { state: 'failed', error: '连接超时', numbers: 0, valid_numbers: 0 },
    { state: 'failed', error: '连接超时', numbers: 0, valid_numbers: 0 }
  ]);
  assert.match(msg, /全部失败/);
  assert.match(msg, /连接超时/);
});

test('归因说明：数字超出 1-355 范围时单独提示', () => {
  const msg = explainNoValidSamples([
    { state: 'complete', numbers: 300, valid_numbers: 0, expected_count: 300 }
  ]);
  assert.match(msg, /1-355/);
  assert.match(msg, /300/);
});

test('归因说明：模型压根没输出数字', () => {
  const msg = explainNoValidSamples([
    { state: 'complete', numbers: 0, valid_numbers: 0, expected_count: 300, preview: '抱歉，我无法完成这个请求。' }
  ]);
  assert.match(msg, /没有按要求输出数字/);
});
