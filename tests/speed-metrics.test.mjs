import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamMetrics, analyzeThroughput, MAX_PLAUSIBLE_TPS, MIN_STREAM_WINDOW_MS } from '../speed-metrics.js';

/** 造一个内容增量 payload */
function delta(text, extra = {}) {
  return { choices: [{ delta: { content: text, ...extra } }] };
}

function reasoningDelta(text) {
  return { choices: [{ delta: { reasoning_content: text } }] };
}

test('正常流式：实测值可信，按首个到最后一个 token 的窗口计时', () => {
  const m = new StreamMetrics(0);
  m.ingest(delta('你好'), 400);
  m.ingest(delta('世界'), 700);
  m.ingest(delta('测试'), 1000);
  m.ingest(delta('流式'), 1300);
  m.ingest(delta('速度'), 1600);
  m.ingest(delta('结束'), 1900);
  m.ingest({ usage: { completion_tokens: 60, prompt_tokens: 20, total_tokens: 80 } }, 1990);

  const out = m.finalize(2000);
  assert.equal(out.ttft, 400);
  assert.equal(out.totalTime, 2000);
  assert.equal(out.outputTokens, 60);
  assert.equal(out.chunkCount, 6);
  assert.equal(out.contentChunks, 6);
  assert.equal(out.streamWindow, 1500);
  assert.equal(out.deliveryMode, 'stream');
  assert.equal(out.tpsReliable, true);
  assert.equal(out.tpsBasis, 'measured');
  assert.equal(out.tpsReason, null);
  // 60 tokens / 1.6s
  assert.equal(out.tokensPerSecond, 37.5);
  assert.equal(out.tokensPerSecondRaw, 37.5);
});

test('整段一次性返回：不再报出四位数，只给保守下限', () => {
  const m = new StreamMetrics(0);
  m.ingest({ ...delta('字'.repeat(600)), usage: { completion_tokens: 400 } }, 3000);

  const out = m.finalize(3100);
  assert.equal(out.deliveryMode, 'single');
  assert.equal(out.tpsReliable, false);
  assert.equal(out.tpsBasis, 'floor');
  assert.equal(out.contentChunks, 1);
  // 原始算法会得到 400 / 0.1 = 4000 t/s
  assert.equal(out.tokensPerSecondRaw, 4000);
  // 展示值退化为 400 tokens / 3.1s
  assert.equal(out.tokensPerSecond, 129.03);
  assert.equal(out.tpsFloor, 129.03);
  assert.match(out.tpsReason, /整段一次性/);
});

test('多块但在极短窗口内到齐：判为 burst，同样不可信', () => {
  const m = new StreamMetrics(0);
  for (let i = 0; i < 5; i++) {
    m.ingest(delta('字'.repeat(100)), 3000 + i * 5);
  }
  m.ingest({ usage: { completion_tokens: 400 } }, 3030);

  const out = m.finalize(3100);
  assert.equal(out.deliveryMode, 'burst');
  assert.equal(out.tpsReliable, false);
  assert.equal(out.tpsBasis, 'floor');
  assert.ok(out.streamWindow < MIN_STREAM_WINDOW_MS);
  assert.equal(out.tokensPerSecond, 129.03);
  assert.match(out.tpsReason, /缓冲/);
});

test('思考内容未下发：分子退回正文 token，避免被放大数倍', () => {
  const m = new StreamMetrics(0);
  const texts = ['一', '二', '三', '四', '五'];
  texts.forEach((t, i) => m.ingest(delta(t), 400 + i * 300));
  m.ingest({
    usage: {
      completion_tokens: 1000,
      prompt_tokens: 30,
      total_tokens: 1030,
      completion_tokens_details: { reasoning_tokens: 800 }
    }
  }, 1900);

  const out = m.finalize(2000);
  assert.equal(out.reasoningTokens, 800);
  assert.equal(out.reasoningChars, 0);
  assert.equal(out.reasoningHidden, true);
  assert.equal(out.tpsScope, 'content');
  assert.equal(out.tpsNumerator, 200);
  assert.equal(out.tpsReliable, true);
  // 若按 1000 tokens 算会是 625 t/s（虚高 5 倍）
  assert.equal(out.tokensPerSecond, 125);
  assert.equal(out.tokensPerSecondRaw, 125);
  assert.match(out.tpsNote, /未下发思考内容/);
});

test('分片正常但速度超常识：保留实测值并标记不可信', () => {
  const m = new StreamMetrics(0);
  for (let i = 0; i < 10; i++) {
    m.ingest(delta('字'.repeat(20)), 100 + i * 20);
  }
  m.ingest({ usage: { completion_tokens: 300 } }, 300);

  const out = m.finalize(400);
  assert.equal(out.deliveryMode, 'stream');
  assert.equal(out.tpsReliable, false);
  assert.equal(out.tpsBasis, 'measured');
  assert.ok(out.tokensPerSecondRaw > MAX_PLAUSIBLE_TPS);
  assert.equal(out.tokensPerSecond, out.tokensPerSecondRaw);
  assert.match(out.tpsReason, /常识上限/);
});

test('上游没有 usage 时按字符估算 token 数', () => {
  const m = new StreamMetrics(0);
  for (let i = 0; i < 5; i++) m.ingest(delta('字'.repeat(30)), 500 + i * 250);

  const out = m.finalize(2000);
  assert.equal(out.estimated, true);
  assert.equal(out.outputTokens, 100);          // 150 字 / 1.5
  assert.equal(out.tpsReliable, true);
  assert.equal(out.tokensPerSecond, 66.67);     // 100 / 1.5s
});

test('兼容把整包 completion 塞进 message 的网关', () => {
  const m = new StreamMetrics(0);
  m.ingest(
    { choices: [{ message: { role: 'assistant', content: 'hello world' } }], usage: { completion_tokens: 3 } },
    800
  );
  const out = m.finalize(900);
  assert.equal(m.contentText, 'hello world');
  assert.equal(out.contentChars, 11);
  assert.equal(out.deliveryMode, 'single');
  assert.equal(out.tpsReliable, false);
});

test('只有思考内容没有正文时仍按思考窗口计时', () => {
  const m = new StreamMetrics(0);
  for (let i = 0; i < 6; i++) m.ingest(reasoningDelta('想'.repeat(20)), 500 + i * 250);
  m.ingest({ usage: { completion_tokens: 80, completion_tokens_details: { reasoning_tokens: 80 } } }, 1990);

  const out = m.finalize(2000);
  assert.equal(out.reasoningChunks, 6);
  assert.equal(out.contentChunks, 0);
  assert.equal(out.deliveryMode, 'stream');
  assert.equal(out.reasoningHidden, false);   // 思考内容确实下发了
  assert.equal(out.tpsReliable, true);
  assert.equal(out.tokensPerSecond, 53.33);   // 80 / 1.5s
});

test('思考字段兼容 thinking 别名（部分中转站原样透传 Anthropic 写法）', () => {
  const m = new StreamMetrics(0);
  m.ingest({ choices: [{ delta: { thinking: '想一想想' } }] }, 300);
  m.ingest({ choices: [{ delta: { content: '答' } }] }, 900);
  m.ingest({ usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 15 } } }, 950);

  const out = m.finalize(1000);
  assert.equal(m.reasoningChars, 4);
  assert.equal(out.thinkingTtft, 300);
  assert.equal(out.reasoningHidden, false);
  assert.equal(out.deliveryMode, 'stream');
});

test('完全没有内容增量：不给速度，标注不可测', () => {
  const m = new StreamMetrics(0);
  m.ingest({ usage: { completion_tokens: 50 } }, 1200);

  const out = m.finalize(1300);
  assert.equal(out.deliveryMode, 'none');
  assert.equal(out.tpsReliable, false);
  assert.equal(out.tokensPerSecond, 0);
  assert.equal(out.tokensPerSecondRaw, 0);
  assert.match(out.tpsReason, /没有解析到任何内容/);
});

test('analyzeThroughput 是纯函数，可直接给固定值', () => {
  const out = analyzeThroughput({
    outputTokens: 100,
    ttft: 1000,
    totalTime: 3000,
    firstTokenAt: 1000,
    lastTokenAt: 2900,
    contentChunks: 20,
    reasoningChunks: 0
  });
  assert.equal(out.deliveryMode, 'stream');
  assert.equal(out.tokensPerSecond, 50);
  assert.equal(out.tpsReliable, true);
});

test('上限阈值可配置', () => {
  const out = analyzeThroughput({
    outputTokens: 100,
    ttft: 500,
    totalTime: 1500,
    firstTokenAt: 500,
    lastTokenAt: 1400,
    contentChunks: 20,
    maxPlausibleTps: 200
  });
  assert.equal(out.tokensPerSecondRaw, 100);      // 100 / 1.0s
  assert.equal(out.tpsReliable, true);            // 低于自定义上限
});
