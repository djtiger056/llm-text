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
  assert.equal(config.breezeBuffer, 'balanced');
  assert.equal(config.asr.fileFallback, true);
  assert.equal(parseVoiceConfig({ ...live, breezeBuffer: 'stable' }, {}).breezeBuffer, 'stable');
  assert.throws(() => parseVoiceConfig({ ...live, breezeBuffer: 'unknown' }, {}), { status: 400 });
  assert.equal(config.llm.baseUrl, 'https://relay.example/v1/');
  assert.equal(parseVoiceConfig({ mode: 'live' }, { DASHSCOPE_API_KEY: 'dash' }).llm.apiKey, 'dash');
  const workbench = parseVoiceConfig({ ...live, sttModel: 'qwen-audio-3.1-asr-flash-streaming',
    hotWords: '测试词，第二项,测试词', asrKey: 'asr-only', ttsKey: 'tts-only', asrTimeout: 45,
    memoryTurns: 3, vad: { volume: 0.35, stopMs: 740, bargeIn: false, bargeInConfirmMs: 430, dynamicVolume: false },
    split: { firstMax: 18 },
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
  assert.equal(workbench.vad.bargeInConfirmMs, 430);
  assert.equal(workbench.vad.dynamicVolume, false);
  assert.equal(parseVoiceConfig({ vad: {} }, {}).vad.bargeInConfirmMs, 320);
  assert.throws(() => parseVoiceConfig({ vad: { bargeInConfirmMs: 150 } }, {}), { status: 400 });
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
    instruction: '温柔一点', languageCode: 'zh', guidanceScale: 2.1 }, {});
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
  assert.equal(breeze.tts.guidanceScale, 2.1);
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

test('Pipecat uses HTTP SSE for Qwen-Audio and accepts only bounded completed history', () => {
  const initialHistory = [
    { role: 'user', content: '第一问' }, { role: 'assistant', content: '第一答' },
    { role: 'user', content: '第二问' }, { role: 'assistant', content: '第二答' },
  ];
  const qwen = { ...live, ttsModel: 'qwen-audio-3.1-tts-flash', voice: 'longanhuan_v3.1',
    ttsUrl: 'https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
    memoryTurns: 1, initialHistory, asrFileFallback: false, vad: { eou: false, eouWaitMs: 1200 },
    instruction: '用轻声回复', paramPlacement: 'parameters' };
  const config = parseVoiceConfig(qwen, {});
  assert.equal(config.tts.provider, 'qwen_audio');
  assert.equal(config.tts.endpoint, qwen.ttsUrl);
  assert.equal(config.tts.instruction, qwen.instruction);
  assert.equal(config.tts.paramPlacement, 'parameters');
  assert.equal(config.asr.fileFallback, false);
  assert.equal(config.vad.eou, false);
  assert.equal(config.vad.eouWaitMs, 1200);
  assert.deepEqual(config.initialHistory, initialHistory.slice(-2));
  assert.deepEqual(parseVoiceConfig({ ...qwen, memoryTurns: 0 }, {}).initialHistory, []);
  for (const patch of [
    { initialHistory: [...initialHistory, { role: 'user', content: '没完成' }] },
    { initialHistory: [{ role: 'system', content: 'bad' }, initialHistory[1]] },
    { initialHistory: [{ role: 'user', content: 'x'.repeat(2001) }, initialHistory[1]] },
    { voice: '' }, { ttsUrl: 'https://relay.example/audio' }, { vad: { eouWaitMs: 2500 } },
  ]) assert.throws(() => parseVoiceConfig({ ...qwen, ...patch }, {}), { status: 400 });
});

test('Pipecat ASR fallback bridge is internal and rejects invalid PCM or hosts before submission', async t => {
  const calls = [];
  const router = createPipecatRouter({ isInternal: token => token === 'sidecar-only' }, {
    transcribeFile: async config => { calls.push(config); return { text: '已识别', raw: 'not exposed' }; },
  });
  const app = express();
  app.use('/api/pipecat', router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = origin + '/api/pipecat/internal/asr-fallback';
  const wav = Buffer.alloc(46);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(38, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(2, 40);
  const headers = { 'Content-Type': 'audio/wav', 'X-Pipecat-Token': 'sidecar-only', 'X-API-Key': 'fixture-asr-key' };
  const query = new URLSearchParams({ base: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', langs: 'zh' });
  const send = (patch, body = wav, qs = query) => fetch(url + '?' + qs, {
    method: 'POST', headers: { ...headers, ...patch }, body,
  });
  assert.equal((await send({ 'X-Pipecat-Token': 'wrong' })).status, 403);
  assert.equal((await send({ Origin: origin })).status, 403);
  assert.equal((await send({}, Buffer.alloc(46))).status, 400);
  assert.equal((await send({}, wav, 'base=https://example.com')).status, 400);
  assert.equal(calls.length, 0);
  const response = await send({});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: '已识别' });
  assert.deepEqual(calls[0].audio, wav);
  assert.equal(calls[0].base, 'https://dashscope.aliyuncs.com');
  assert.equal(calls[0].signal.aborted, false);
});

test('Pipecat routes bound signaling to a session and sanitize failures', async t => {
  const calls = [];
  let failOffer = false;
  const runtime = {
    start: async () => ({ ready: true, sessionIds: ['internal'], runtimeStart: 'cold' }),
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
  assert.deepEqual((await request('/health')).body, { ready: true, runtimeStart: 'cold' });
  assert.equal((await request('/sessions', 'POST', { prompt: 'x'.repeat(99_000) })).status, 413);
  const create = await request('/sessions', 'POST', live);
  assert.equal(create.status, 201);
  assert.equal(create.body.asrMode, 'streaming');
  assert.equal(create.body.runtimeStart, 'cold');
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
