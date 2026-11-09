import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'http';

import {
  DEFAULT_PROBE_IDS,
  PROBES,
  deriveEndpoint,
  judgeCalls,
  parseToolCallsFromStream,
  previewOf,
  runToolProbes,
  selectProbes,
  summarize
} from '../tool-probe.js';

/* =========================================================
 * 纯函数
 * ========================================================= */

test('deriveEndpoint 从 chat/completions 推导其它格式端点', () => {
  const chat = 'https://api.example.com/v1/chat/completions';
  assert.equal(deriveEndpoint(chat, 'chat'), chat);
  assert.equal(deriveEndpoint(chat, 'stream'), chat);
  assert.equal(deriveEndpoint(chat, 'responses'), 'https://api.example.com/v1/responses');
  assert.equal(deriveEndpoint(chat, 'anthropic'), 'https://api.example.com/v1/messages');
  // 推导不出来时返回空串，交由调用方记 skipped，而不是猜路径
  assert.equal(deriveEndpoint('https://api.example.com/v1', 'responses'), '');
  assert.equal(deriveEndpoint('', 'responses'), '');
});

test('parseToolCallsFromStream 按 index 拼回被切碎的 arguments', () => {
  const sse = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"get_","arguments":""}}]}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"weather","arguments":"{\\"city\\":"}}]}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"北京\\"}"}}]}}]}',
    'data: [DONE]',
    ''
  ].join('\n\n');

  const calls = parseToolCallsFromStream(sse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'get_weather');
  assert.deepEqual(JSON.parse(calls[0].arguments), { city: '北京' });
});

test('parseToolCallsFromStream 兼容旧版 delta.function_call', () => {
  const sse = [
    'data: {"choices":[{"delta":{"function_call":{"name":"get_weather","arguments":"{\\"city\\""}}}]}',
    'data: {"choices":[{"delta":{"function_call":{"arguments":":\\"上海\\"}"}}}]}',
    'data: [DONE]'
  ].join('\n');
  const calls = parseToolCallsFromStream(sse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'get_weather');
  assert.deepEqual(JSON.parse(calls[0].arguments), { city: '上海' });
});

test('judgeCalls 区分「完全可用」「没有调用」「参数坏」', () => {
  const ok = judgeCalls([{ name: 'get_weather', arguments: '{"city":"北京"}' }]);
  assert.equal(ok.status, 'pass');
  assert.equal(ok.toolCalls[0].argsValid, true);
  assert.equal(ok.toolCalls[0].argsMatched, true);

  const silent = judgeCalls([]);
  assert.equal(silent.status, 'partial');
  assert.match(silent.verdict, /没有返回工具调用/);

  const broken = judgeCalls([{ name: 'get_weather', arguments: '{"city":' }]);
  assert.equal(broken.status, 'partial');
  assert.match(broken.verdict, /不是合法 JSON/);

  const wrongName = judgeCalls([{ name: 'search_web', arguments: '{"q":"x"}' }]);
  assert.equal(wrongName.status, 'partial');

  const oneCall = judgeCalls([{ name: 'get_weather', arguments: '{"city":"北京"}' }], 2);
  assert.equal(oneCall.status, 'partial');
  assert.match(oneCall.verdict, /并行/);
});

test('summarize 把 partial 与 fail 分开，避免把「静默丢弃」误报成不支持', () => {
  const { capabilities, conclusion } = summarize([
    { id: 'tools_basic', status: 'pass', verdict: '' },
    { id: 'tool_choice_required', status: 'partial', verdict: '' },
    { id: 'legacy_functions', status: 'reject', verdict: '' }
  ]);
  assert.equal(capabilities.tools.state, 'pass');
  assert.equal(capabilities.tool_choice_required.state, 'partial');
  assert.equal(capabilities.legacy_functions.state, 'fail');
  assert.equal(capabilities.parallel.state, 'untested');
  assert.equal(conclusion.level, 'yes');
  assert.match(conclusion.text, /1 项需人工确认/);
});

test('previewOf 压掉长文本但保留结构', () => {
  const text = previewOf({
    model: 'm',
    messages: [{ role: 'user', content: 'x'.repeat(500) }],
    tools: [{ type: 'function' }]
  });
  assert.ok(text.includes('"model": "m"'));
  assert.ok(text.includes('tools'));
  assert.ok(text.includes('…'));
});

test('selectProbes 默认只取核心项，all 取全部', () => {
  assert.equal(selectProbes(null).length, DEFAULT_PROBE_IDS.length);
  assert.equal(selectProbes('all').length, PROBES.length);
  assert.equal(selectProbes(['tools_basic']).length, 1);
  // 全是非法 id 时回落到默认集合，不会返回空数组
  assert.equal(selectProbes(['nope']).length, DEFAULT_PROBE_IDS.length);
});

/* =========================================================
 * 端到端：对着 mock 上游跑完整探测
 * ========================================================= */

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

/** 一个「一切正常」的上游：正常回 tool_calls、支持并行、流式分片、旧版 functions、回填 */
async function startNormalUpstream() {
  const requests = [];

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
    requests.push({ path: req.url, body: parsed });

    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    // 模拟只认 max_completion_tokens 的新模型
    if (parsed.model === 'needs-max-completion' && parsed.max_tokens != null) {
      return json({
        error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." }
      }, 400);
    }

    // 工具结果回填：模型读到 role="tool" 后正常作答
    if ((parsed.messages || []).some((m) => m && m.role === 'tool')) {
      return json({ choices: [{ message: { role: 'assistant', content: '北京今天 26 度，晴。' }, finish_reason: 'stop' }] });
    }

    // 明确拒绝 required 与对象形态的 tool_choice —— 正是要探测出来的差异
    if (parsed.tool_choice === 'required') {
      return json({ error: { message: 'tool_choice: required is not supported by this gateway' } }, 400);
    }
    if (parsed.tool_choice && typeof parsed.tool_choice === 'object') {
      return json({ error: { message: 'invalid tool_choice: expected string' } }, 400);
    }

    // 旧版 functions
    if (Array.isArray(parsed.functions)) {
      return json({
        choices: [{
          message: { role: 'assistant', content: null, function_call: { name: 'get_weather', arguments: '{"city":"北京"}' } },
          finish_reason: 'function_call'
        }]
      });
    }

    // 流式：故意把函数名和 arguments 切成多片
    if (parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: 'get_', arguments: '' } }] } }] }));
      res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'weather', arguments: '{"city":' } }] } }] }));
      res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] } }] }));
      res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 并行：只回 1 个，用于验证「数量不足」判定
    if (parsed.parallel_tool_calls) {
      return json({
        choices: [{
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_p', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
          finish_reason: 'tool_calls'
        }]
      });
    }

    // 默认：标准 tool_calls
    return json({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }]
        },
        finish_reason: 'tool_calls'
      }]
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    close: () => new Promise((r) => server.close(r))
  };
}

/** 一个把 tools 静默丢掉的上游：永远只回自然语言，HTTP 200 */
async function startSilentUpstream() {
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* 丢弃请求体 */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '北京今天天气不错。' }, finish_reason: 'stop' }]
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    close: () => new Promise((r) => server.close(r))
  };
}

test('runToolProbes：正常上游逐项给出正确结论', async (t) => {
  const upstream = await startNormalUpstream();
  t.after(() => upstream.close());

  const out = await runToolProbes({
    chatEndpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock-model',
    probes: ['tools_basic', 'tool_choice_required', 'tool_choice_named', 'parallel', 'stream_delta', 'legacy_functions', 'roundtrip'],
    timeoutSec: 10
  });

  const by = Object.fromEntries(out.results.map((r) => [r.id, r]));

  assert.equal(by.tools_basic.status, 'pass', by.tools_basic.verdict);
  assert.equal(by.tools_basic.httpStatus, 200);
  assert.equal(by.tools_basic.toolCalls[0].name, 'get_weather');
  assert.equal(by.tools_basic.toolCalls[0].argsMatched, true);

  // 明确不支持 required / 对象形态 —— 这两条是排查「接不通」的关键线索
  assert.equal(by.tool_choice_required.status, 'reject');
  assert.match(by.tool_choice_required.verdict, /tool_choice/);
  assert.equal(by.tool_choice_named.status, 'reject');

  // 只回了 1 个调用 → 不是 pass，而是「待确认」
  assert.equal(by.parallel.status, 'partial');
  assert.match(by.parallel.verdict, /并行/);

  // 流式分片拼装
  assert.equal(by.stream_delta.status, 'pass', by.stream_delta.verdict);
  assert.equal(by.stream_delta.toolCalls[0].name, 'get_weather');
  assert.equal(by.stream_delta.toolCalls[0].argsMatched, true);

  // 旧版 functions
  assert.equal(by.legacy_functions.status, 'pass', by.legacy_functions.verdict);

  // 两轮回填
  assert.equal(by.roundtrip.status, 'pass', by.roundtrip.verdict);
  assert.match(by.roundtrip.verdict, /回填链路正常/);

  assert.equal(out.conclusion.level, 'yes');
  // 至少一次真的把 tools 发出去了
  assert.ok(upstream.requests.some((r) => Array.isArray(r.body.tools)));
});

test('runToolProbes：静默丢弃 tools 的上游只会落到 partial，不会被误判为通过', async (t) => {
  const upstream = await startSilentUpstream();
  t.after(() => upstream.close());

  const out = await runToolProbes({
    chatEndpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock-model',
    probes: ['tools_basic', 'tool_choice_required'],
    timeoutSec: 10
  });

  for (const r of out.results) {
    assert.equal(r.status, 'partial', `${r.id} 应为 partial，实际 ${r.status}: ${r.verdict}`);
    assert.match(r.verdict, /没有返回工具调用/);
  }
  assert.equal(out.conclusion.level, 'maybe');
});

test('runToolProbes：max_tokens 被拒时自动换成 max_completion_tokens 重试', async (t) => {
  const upstream = await startNormalUpstream();
  t.after(() => upstream.close());

  const out = await runToolProbes({
    chatEndpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'needs-max-completion',
    probes: ['tools_basic'],
    timeoutSec: 10
  });

  const r = out.results[0];
  assert.equal(r.status, 'pass', r.verdict);
  assert.ok(r.notes.some((n) => /max_completion_tokens/.test(n)), JSON.stringify(r.notes));

  const hits = upstream.requests.filter((x) => x.body.model === 'needs-max-completion');
  assert.ok(hits.length >= 2, '应当先失败一次再重试');
  assert.equal(hits[0].body.max_tokens != null, true);
  assert.equal(hits[1].body.max_tokens, undefined);
  assert.equal(hits[1].body.max_completion_tokens != null, true);
});

test('runToolProbes：没有思考参数时「思考+工具」记为 skipped', async (t) => {
  const upstream = await startNormalUpstream();
  t.after(() => upstream.close());

  const out = await runToolProbes({
    chatEndpoint: upstream.url,
    apiKey: 'sk-test',
    model: 'mock-model',
    probes: ['thinking_tools'],
    timeoutSec: 10
  });

  assert.equal(out.results[0].status, 'skipped');
  assert.equal(out.capabilities.thinking.state, 'untested');
});

test('runToolProbes：地址推导不出 /responses 时记 skipped 而不是报错', async (t) => {
  const out = await runToolProbes({
    chatEndpoint: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    model: 'm',
    probes: ['responses_api'],
    timeoutSec: 5
  });
  assert.equal(out.results[0].status, 'skipped');
  assert.match(out.results[0].verdict, /无法从当前地址推导/);
});
