import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatLatencyMs, summarizeLatency, webRtcAudioStats, webRtcJitterBufferSample, webRtcJitterBufferMs }
  from '../public/pipecat-monitor.js';

test('Pipecat browser metrics use the selected audio transport and keep zero distinct from unavailable', () => {
  const report = new Map([
    ['video', { type: 'inbound-rtp', kind: 'video', packetsLost: 21 }],
    ['other-transport', { type: 'transport', selectedCandidatePairId: 'other-pair' }],
    ['other-pair', { type: 'candidate-pair', currentRoundTripTime: 1 }],
    ['rtp', { type: 'inbound-rtp', kind: 'audio', transportId: 'audio-transport', jitter: .015, packetsLost: 0 }],
    ['audio-transport', { type: 'transport', selectedCandidatePairId: 'audio-pair' }],
    ['audio-pair', { type: 'candidate-pair', currentRoundTripTime: .023 }],
  ]);
  assert.deepEqual(webRtcAudioStats(report), { rttMs: 23, jitterMs: 15, lost: 0 });
  assert.deepEqual(webRtcAudioStats(new Map()), { rttMs: null, jitterMs: null, lost: null });
});


test('audio jitter-buffer telemetry only uses new samples on the same inbound report', () => {
  const sample = (id, delay, count) => webRtcJitterBufferSample(new Map([[id, {
    id, type: 'inbound-rtp', kind: 'audio', jitterBufferDelay: delay, jitterBufferEmittedCount: count,
  }]]));
  const first = sample('audio', .25, 16);
  const next = sample('audio', .5, 116);
  assert.equal(webRtcJitterBufferMs(first, next), 2.5);
  assert.equal(webRtcJitterBufferMs(first, first), null);
  assert.equal(webRtcJitterBufferMs(first, sample('new-track', .5, 116)), null);
  assert.equal(webRtcJitterBufferMs(first, sample('audio', .1, 150)), null);
  assert.equal(webRtcJitterBufferMs(first, sample('audio', .25, 150)), 0);
  assert.equal(sample('audio', undefined, 0), null);
  assert.equal(formatLatencyMs(null), '—');
  assert.equal(formatLatencyMs(0), '0 ms');
});

test('latency cohorts keep input types, missing values, fallback and non-failure outcomes separate', () => {
  const voice = { mode: 'live', source: 'asr', status: 'ok', breezeBuffer: 'balanced', runtimeStart: 'warm' };
  const row = (status, metrics, extra) => ({ ...voice, status, metrics: { ttsRoute: 'breeze_ws', ...metrics }, ...extra });
  const rows = [row('ok', { firstPcmMs: 1200, assistantTextChars: 20 }, { firstTurn: true }),
    row('ok', { firstPcmMs: 3200, assistantTextChars: 21 }), row('ok', {}),
    row('error', { firstPcmMs: 6600 }), row('interrupted', {}), row('ignored', {}),
    row('disconnected', {}), row('ok', { firstPcmMs: 0 }, { source: 'typed' }),
    row('ok', { firstPcmMs: 4500, ttsRoute: 'breeze_http_fallback', asrRoute: 'file_fallback' }),
    row('ok', { firstPcmMs: 200 }, { mode: 'loopback' })];
  const [ws, ...rest] = summarizeLatency(rows, 'route', 'firstPcmMs');
  assert.deepEqual(ws, { label: '语音 · Breeze WS / balanced', n: 2, p50: 1200, p95: 3200,
    attempts: 5, failed: 2, interrupted: 1, ignored: 1, failureRate: .4 });
  assert.deepEqual(rest.map(g => [g.p50, g.n]).sort((a, b) => a[0] - b[0]), [[0, 1], [200, 1], [4500, 1]]);
  assert.ok(summarizeLatency(rows, 'fallback', 'firstPcmMs').some(g => g.label.includes('ASR + TTS 回退')));
  assert.equal(summarizeLatency(rows, 'session', 'firstPcmMs').find(g => g.label.endsWith('首轮 / 已运行')).p50, 1200);
  assert.equal(summarizeLatency(rows, 'length', 'firstPcmMs').find(g => g.label.endsWith('≤20 字')).n, 1);
});
