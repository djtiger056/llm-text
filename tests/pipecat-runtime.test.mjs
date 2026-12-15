import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import express from 'express';
import { createPipecatRouter, createPipecatRuntime, parseVoiceConfig } from '../pipecat-runtime.js';

const live = { mode: 'live', dashKey: 'test-dash', llmUrl: 'https://relay.example/', llmKey: 'test-relay' };
const offer = { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n', request_data: { injected: true } };

test('Pipecat validates and normalizes independent provider configuration', () => {
  assert.deepEqual(parseVoiceConfig({ saveAudio: 'true', dashKey: 'ignored' }, {}), { mode: 'loopback', saveAudio: false });
  const config = parseVoiceConfig({ ...live, languages: 'zh, en', vocabularyId: 'vocab-123', workspace: 'llm-ab123' }, {});
  assert.deepEqual(config.asr.languages, ['zh', 'en']);
  assert.equal(config.asr.vocabularyId, 'vocab-123');
  assert.equal(config.tts.apiKey, 'test-dash');
  assert.equal(config.llm.baseUrl, 'https://relay.example/v1/');
  assert.equal(parseVoiceConfig({ mode: 'live' }, { DASHSCOPE_API_KEY: 'dash' }).llm.apiKey, 'dash');
  const workbench = parseVoiceConfig({ ...live, sttModel: 'qwen-audio-3.1-asr-flash-streaming',
    hotWords: '测试词，第二项,测试词', asrKey: 'asr-only', ttsKey: 'tts-only', asrTimeout: 45,
    memoryTurns: 3, vad: { volume: 0.35, stopMs: 740, bargeIn: false }, split: { firstMax: 18 },
    thinking: { enabled: true, style: 'openai', effort: 'high' }, pitch: 1.1, volume: 40 }, {});
  assert.deepEqual(workbench.asr.hotWords, ['测试词', '第二项']);
  assert.equal(workbench.asr.apiKey, 'asr-only');
  assert.equal(workbench.asr.timeoutSec, 45);
  assert.equal(workbench.tts.apiKey, 'tts-only');
  assert.equal(workbench.tts.provider, 'aliyun');
  assert.equal(workbench.tts.pitch, 1.1);
  assert.equal(workbench.tts.volume, 40);
  assert.equal(workbench.memoryTurns, 3);
  assert.equal(workbench.vad.volume, 0.35);
  assert.equal(workbench.vad.stopMs, 740);
  assert.equal(workbench.vad.bargeIn, false);
  assert.equal(workbench.split.firstMax, 18);
  assert.deepEqual(workbench.llm.thinkingParams, { reasoning_effort: 'high' });
  const textOnly = parseVoiceConfig({ ...live, skipTts: true, ttsModel: 'unsupported' }, {});
  assert.equal(textOnly.tts, undefined);
  for (const input of [{ llmUrl: 'https://host.example/v1?token=private' }, { llmKey: 'abc\r\ndef' },
    { sttModel: 'qwen3-asr-flash-filetrans' }, { rate: 3 }, { sampleRate: 25000 }, { workspace: '../x' }]) {
    assert.throws(() => parseVoiceConfig({ ...live, ...input }, {}), { status: 400 });
  }

  const breeze = parseVoiceConfig({ ...live, ttsKind: 'breeze', ttsModel: 'breeze-tts-2', ttsKey: 'brz_test',
    ttsUrl: 'https://api.breeze.blue/v1/text-to-speech/voc_x', voice: 'voc_123', rate: 1.2, volume: 60,
    instruction: '温柔一点', languageCode: 'zh' }, {});
  assert.equal(breeze.tts.provider, 'breeze');
  assert.equal(breeze.tts.model, 'breeze-tts-2');
  assert.equal(breeze.tts.endpoint, 'https://api.breeze.blue');
  assert.equal(breeze.tts.apiKey, 'brz_test');
  assert.equal(breeze.tts.voice, 'voc_123');
  assert.equal(breeze.tts.sampleRate, 24000);
  assert.equal(breeze.tts.rate, 1.2);
  assert.equal(breeze.tts.volume, 1.2);
  assert.equal(breeze.tts.instruction, '温柔一点');
  assert.equal(breeze.tts.languageCode, 'zh');
  const localBreeze = parseVoiceConfig({ ...live, ttsModel: 'breeze-tts-2-multilingual', ttsKey: 'brz_local',
    ttsUrl: 'http://127.0.0.1:3399/v1', voice: 'voc_local', volume: 50 }, {});
  assert.equal(localBreeze.tts.endpoint, 'http://127.0.0.1:3399');
  assert.equal(localBreeze.tts.volume, 1);
  for (const input of [
    { ttsModel: 'breeze-tts-2', ttsKey: '', voice: 'voc_1' },
    { ttsModel: 'breeze-tts-2', ttsKey: 'brz_test', voice: '' },
    { ttsModel: 'breeze-tts-2', ttsKey: 'brz_test', voice: 'bad voice' },
    { ttsModel: 'breeze-unknown', ttsKey: 'brz_test', voice: 'voc_1' },
    { ttsModel: 'cosyvoice-v3-flash', ttsKey: 'sk-test', ttsUrl: 'https://api.breeze.blue', voice: 'longanyang' },
    { ttsModel: 'breeze-tts-2', ttsKey: 'brz_test', ttsUrl: 'ftp://bad', voice: 'voc_1' },
  ]) {
    assert.throws(() => parseVoiceConfig({ ...live, ttsKind: 'breeze', ...input }, {}), { status: 400 });
  }
});

test('Pipecat routes bound signaling to a session and sanitize failures', async t => {
  const calls = [];
  let failOffer = false;
  const runtime = {
    start: async () => ({ ready: true, sessionIds: ['internal'] }),
    request: async (path, options) => {
      calls.push({ path, ...options });
      if (path === '/api/offer' && options.method === 'POST') {
        if (failOffer) throw new DOMException('test-relay', 'TimeoutError');
        return { status: 200, body: { pc_id: 'test-pc', sdp: 'answer-sdp', type: 'answer' } };
      }
      return { status: 200 };
    },
  };
  const app = express();
  app.use('/api/pipecat', createPipecatRouter(runtime));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/pipecat`;
  async function request(path, method = 'GET', body, headers) {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await request('/health', 'GET', null, { Origin: 'https://external.example' })).status, 403);
  assert.deepEqual((await request('/health')).body, { ready: true });
  assert.equal((await request('/sessions', 'POST', { prompt: 'x'.repeat(99_000) })).status, 413);
  const create = await request('/sessions', 'POST', live);
  assert.equal(create.status, 201);
  assert.equal(create.body.asrMode, 'streaming');
  const route = `/sessions/${create.body.sessionId}`;
  const answer = await request(route + '/offer', 'POST', offer);
  assert.deepEqual(answer.body, { pc_id: 'test-pc', sdp: 'answer-sdp', type: 'answer' });
  assert.equal(calls[0].body.request_data.config.llm.apiKey, 'test-relay');
  assert.equal(calls[0].body.request_data.injected, undefined);
  assert.equal((await request(route + '/offer', 'POST', offer)).status, 409);
  assert.equal((await request(route + '/offer', 'PATCH', { pc_id: 'other', candidates: [{}] })).status, 400);
  const patch = { pc_id: 'test-pc', candidates: [{ candidate: '', sdp_mid: '0', sdp_mline_index: 0 }] };
  assert.equal((await request(route + '/offer', 'PATCH', patch)).status, 200);
  assert.equal((await request(route + '/end', 'POST', {})).status, 200);
  assert.equal((await request(route + '/offer', 'PATCH', patch)).status, 404);
  failOffer = true;
  const second = await request('/sessions', 'POST', live);
  const otherRoute = `/sessions/${second.body.sessionId}`;
  const failed = await request(otherRoute + '/offer', 'POST', offer);
  assert.deepEqual(failed, { status: 504, body: { error: 'Pipecat 信令超时' } });
  assert.equal((await request(otherRoute + '/offer', 'POST', offer)).status, 404);
});

test('Pipecat missing venv returns an actionable diagnostic', async () => {
  const runtime = createPipecatRuntime({ appDir: process.cwd(), env: { PIPECAT_PYTHON: 'not-absolute' } });
  assert.match((await runtime.start()).error, /uv sync/);
  runtime.stop();
});
