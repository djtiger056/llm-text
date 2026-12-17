import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 复刻音色列表是按 voice_id 升序分页返回的。3.1 的 tts 音色排在大量
 * 3.0 / realtime 旧音色之后，之前只取第一页（100 条）时它们永远拉不到；
 * 这里用一个两页的上游回归「翻页取全」。
 */
const QWEN_AUDIO_VOICES = [
  ...Array.from({ length: 120 }, (_, i) => ({
    voice_id: `qwen-audio-3.0-realtime-plus-old${String(i).padStart(3, '0')}`,
    target_model: 'qwen-audio-3.0-realtime-plus',
    gmt_create: '2026-08-01 10:00:00',
    gmt_modified: '2026-08-01 10:00:00',
    status: 'OK'
  })),
  ...Array.from({ length: 41 }, (_, i) => ({
    voice_id: `qwen-audio-3.1-tts-plus-new${String(i).padStart(3, '0')}`,
    target_model: 'qwen-audio-3.1-tts-plus',
    gmt_create: '2026-12-01 10:00:00',
    gmt_modified: '2026-12-01 10:00:00',
    status: 'OK'
  }))
];

const QWEN_TTS_VOICES = Array.from({ length: 130 }, (_, i) => ({
  voice: `qwen3-tts-clone-${String(i).padStart(3, '0')}`,
  target_model: 'qwen3-tts-flash',
  gmt_create: '2026-11-01 10:00:00',
  gmt_modified: '2026-11-01 10:00:00'
}));

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

/** 起一份真实 server（临时 LOG_DIR），返回 base / stop */
async function startServer() {
  const dir = await mkdtemp(join(tmpdir(), 'llm-tts-voices-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      MONITOR_DATA_DIR: join(dir, 'monitor'),
      LOG_DIR: dir
    },
    stdio: 'ignore'
  });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(base + '/api/health')).ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    await delay(200);
  }
  if (!ready) {
    child.kill();
    await rm(dir, { recursive: true, force: true });
    throw new Error('服务端启动超时（20s）');
  }
  return {
    base,
    stop: () => new Promise((resolve) => {
      child.kill();
      rm(dir, { recursive: true, force: true }).then(resolve, resolve);
    })
  };
}

test('拉取自定义音色会翻完所有页，3.1 音色不会落在第一页之外', { timeout: 30_000 }, async (t) => {
  const requests = [];
  const mock = await listen((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const input = body.input || {};
      requests.push({
        model: body.model,
        action: input.action,
        page: input.page_index,
        size: input.page_size,
        prefix: input.prefix
      });
      const all = body.model === 'qwen-voice-enrollment' ? QWEN_TTS_VOICES : QWEN_AUDIO_VOICES;
      const size = input.page_size || 10;
      const page = input.page_index || 0;
      const list = all.slice(page * size, (page + 1) * size);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        output: { page_index: page, page_size: size, total_count: all.length, voice_list: list },
        usage: { count: 1 },
        request_id: 'test-request'
      }));
    });
  });
  t.after(() => closeServer(mock.server));

  const app = await startServer();
  t.after(() => app.stop());

  const fetchVoices = async (family) => {
    const res = await fetch(app.base + '/api/tts/voices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${mock.port}`, apiKey: 'test-key', family, pageSize: 100 })
    });
    return { status: res.status, json: await res.json() };
  };

  const audio = await fetchVoices('qwen-audio-tts');
  assert.equal(audio.status, 200);
  assert.equal(audio.json.totalCount, 161);
  assert.equal(audio.json.voices.length, 161);
  assert.ok(!audio.json.truncated);
  const newest = audio.json.voices.filter((v) => v.targetModel === 'qwen-audio-3.1-tts-plus');
  assert.equal(newest.length, 41, '第二页的 3.1 复刻音色必须被拉回');
  assert.ok(newest.every((v) => v.voiceId.startsWith('qwen-audio-3.1-tts-plus-new')));
  const audioReqs = requests.filter((r) => r.model === 'voice-enrollment');
  assert.deepEqual(audioReqs.map((r) => r.page), [0, 1]);
  assert.ok(audioReqs.every((r) => r.action === 'list_voice' && r.size === 100));

  requests.length = 0;
  const qwen = await fetchVoices('qwen-tts');
  assert.equal(qwen.status, 200);
  assert.equal(qwen.json.voices.length, 130);
  assert.ok(qwen.json.voices.every((v) => v.voiceId.startsWith('qwen3-tts-clone-')));
  assert.deepEqual(requests.map((r) => r.page), [0, 1]);
  assert.ok(requests.every((r) => r.model === 'qwen-voice-enrollment' && r.action === 'list'));
});
