import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webRtcAudioStats } from '../public/pipecat-monitor.js';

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
