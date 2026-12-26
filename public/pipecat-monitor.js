/* Read-only diagnostics: tap existing audio tracks without changing playback or capture. */
const $ = id => document.getElementById(id);
const WAVE_INTERVAL = 1000 / 30;
const SIGNAL_THRESHOLD = 0.007;

function clearSurface(surface, label = '—', signal = 'unavailable') {
  const { canvas, ctx, value } = surface;
  if (canvas.dataset.signal !== signal) {
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    canvas.dataset.signal = signal;
  }
  if (value.textContent !== label) value.textContent = label;
}

function sampleTrack(surface, muted) {
  const { track, analyser, samples } = surface;
  if (muted || !analyser || track.readyState !== 'live' || track.muted || !track.enabled) return null;
  analyser.getFloatTimeDomainData(samples);
  let peak = 0;
  let sum = 0;
  for (const value of samples) {
    peak = Math.max(peak, Math.abs(value));
    sum += value * value;
  }
  surface.rms = Math.sqrt(sum / samples.length);
  return peak;
}

function drawWave(surface, peak, muted = false) {
  const { canvas, ctx, samples, color, value } = surface;
  if (peak === null) {
    clearSurface(surface, muted ? '已静音' : '—', muted ? 'muted' : 'unavailable');
    return;
  }
  const active = peak > SIGNAL_THRESHOLD;
  const db = surface.rms > 0.0001 ? Math.round(20 * Math.log10(surface.rms)) + ' dBFS' : '静音';
  if (value.textContent !== db) value.textContent = db;
  const signal = active ? 'active' : 'quiet';
  if (canvas.dataset.signal !== signal) canvas.dataset.signal = signal;
  if (!ctx) return;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  if (peak < 0.001) return;
  ctx.fillStyle = color;
  const bands = 76;
  const dx = width / bands;
  for (let x = 0; x < bands; x++) {
    let min = 0;
    let max = 0;
    const end = Math.floor((x + 1) * samples.length / bands);
    for (let i = Math.floor(x * samples.length / bands); i < end; i++) {
      min = Math.min(min, samples[i]);
      max = Math.max(max, samples[i]);
    }
    const top = height / 2 - Math.min(1, max * 2.6) * height / 2;
    const bottom = height / 2 - Math.max(-1, min * 2.6) * height / 2;
    ctx.fillRect(x * dx, top, Math.max(1, dx * .76), Math.max(1, bottom - top));
  }
}

export function monitorAudio(context, onOutput) {
  const surfaces = [
    { canvas: $('pcMicWave'), value: $('pcMicLevel'), color: '#32c5d2' },
    { canvas: $('pcOutputWave'), value: $('pcOutputLevel'), color: '#a5b4fc' },
  ];
  for (const surface of surfaces) surface.ctx = surface.canvas.getContext('2d');
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const { canvas } of surfaces) {
      const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
    }
  }
  resize();
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (observer) for (const { canvas } of surfaces) observer.observe(canvas);

  function disconnect(surface) {
    surface.source?.disconnect();
    surface.source = surface.analyser = surface.track = null;
  }
  function attach(index, stream) {
    const surface = surfaces[index];
    disconnect(surface);
    if (!stream || context.state === 'closed') return;
    try {
      surface.track = stream.getAudioTracks()[0];
      if (!surface.track) return;
      surface.source = context.createMediaStreamSource(stream);
      surface.analyser = context.createAnalyser();
      surface.analyser.fftSize = 1024;
      surface.samples = new Float32Array(surface.analyser.fftSize);
      surface.source.connect(surface.analyser);
    } catch {
      disconnect(surface);
    }
  }

  let request, lastDraw = -Infinity, micMuted = false;
  function frame(now) {
    const draw = now - lastDraw >= WAVE_INTERVAL;
    const running = context.state === 'running';
    // Check output each frame for the existing first-audio probe, even when not painting a canvas.
    const output = running ? sampleTrack(surfaces[1], false) : null;
    if (output > SIGNAL_THRESHOLD) onOutput(now);
    if (draw) {
      drawWave(surfaces[0], running ? sampleTrack(surfaces[0], micMuted) : null, micMuted);
      drawWave(surfaces[1], output);
      lastDraw = now;
    }
    request = requestAnimationFrame(frame);
  }
  request = requestAnimationFrame(frame);
  return {
    mic: stream => attach(0, stream),
    output: stream => attach(1, stream),
    mute(value) {
      micMuted = value;
      if (value) clearSurface(surfaces[0], '已静音', 'muted');
    },
    close() {
      cancelAnimationFrame(request);
      observer?.disconnect();
      for (const surface of surfaces) {
        disconnect(surface);
        clearSurface(surface);
      }
    },
  };
}

const VAD_NAMES = { IDLE: '待命', SUSPECTED: '疑似开口', SPEAKING: '说话中', COOLDOWN: '停顿确认' };
export function renderVadLevel(level, muted = false) {
  const state = level && Object.hasOwn(VAD_NAMES, level.state) && !muted ? level.state : 'IDLE';
  $('pcVadPill').dataset.state = state;
  $('pcVadPill').textContent = muted ? '已静音' : level ? VAD_NAMES[state] : '待连接';
  $('pcVadGate').textContent = level?.strict && !muted ? '播放期 · 抬高开口门槛' : '服务端 VAD';
  const live = level && !muted;
  $('pcVadProb').textContent = live && Number.isFinite(level.probability) ? level.probability.toFixed(2) : '—';
  $('pcVadRms').textContent = live && Number.isFinite(level.rms) ? level.rms.toFixed(3) : '—';
  const width = v => Math.max(0, Math.min(100, v || 0)) + '%';
  $('pcVadProbBar').style.width = width(live ? level.probability * 100 : 0);
  const scale = live ? Math.max(.12, level.onsetRms * 1.1 || 0) : .12;
  $('pcVadRmsBar').style.width = width(live ? level.rms / scale * 100 : 0);
  const threshold = $('pcVadThresholdBar');
  threshold.hidden = !live || !Number.isFinite(level.onsetRms);
  threshold.style.left = width(!threshold.hidden ? level.onsetRms / scale * 100 : 0);
  $('pcVadThreshold').textContent = threshold.hidden ? '黄线表示开口音量门槛' : '开口 RMS 门槛 ' + level.onsetRms.toFixed(3);
}

export const formatLatencyMs = ms => !Number.isFinite(ms) ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(2) + ' s';
export function renderTimeline(phases = {}, elapsed = 0, status = 'running') {
  const rows = [...document.querySelectorAll('#pcTimeline [data-phase]')];
  let total = Math.max(1, elapsed);
  let present = false;
  for (const row of rows) {
    const span = phases[row.dataset.phase];
    if (!Array.isArray(span) || !Number.isFinite(span[0])) continue;
    present = true;
    total = Math.max(total, span[0], Number.isFinite(span[1]) ? span[1] : 0);
  }
  $('pcTimelineScale').textContent = present ? '0–' + formatLatencyMs(total) + ' · 服务端' : '轮次起点 · 服务端';
  for (const row of rows) {
    const span = phases[row.dataset.phase];
    const bar = row.querySelector('i');
    const value = row.querySelector('b');
    bar.hidden = !Array.isArray(span) || !Number.isFinite(span[0]);
    if (bar.hidden) {
      value.textContent = '—';
      row.removeAttribute('title');
      continue;
    }
    const [start, end] = span;
    const ongoing = !Number.isFinite(end);
    bar.style.left = (start / total * 100) + '%';
    bar.style.width = (Math.max(0, (ongoing ? total : end) - start) / total * 100) + '%';
    bar.dataset.open = ongoing;
    const finished = status !== 'running' && (status !== 'ok' || row.dataset.phase !== 'output');
    value.textContent = ongoing ? (finished ? '未完成' : '进行中') : formatLatencyMs(Math.max(0, end - start));
    row.title = '轮次内 ' + formatLatencyMs(start) + (ongoing ? ' 开始' : ' → ' + formatLatencyMs(end));
  }
}

export function webRtcJitterBufferSample(stats) {
  const inbound = audioInbound(stats);
  return inbound && typeof inbound.id === 'string' && Number.isFinite(inbound.jitterBufferDelay) &&
    Number.isFinite(inbound.jitterBufferEmittedCount)
    ? { id: inbound.id, delay: inbound.jitterBufferDelay, count: inbound.jitterBufferEmittedCount } : null;
}

export function webRtcJitterBufferMs(previous, sample) {
  if (!previous || !sample || previous.id !== sample.id || sample.count <= previous.count || sample.delay < previous.delay) return null;
  return (sample.delay - previous.delay) * 1000 / (sample.count - previous.count);
}

function audioInbound(stats) {
  return [...stats.values()].find(r => r.type === 'inbound-rtp' && (r.kind || r.mediaType) === 'audio');
}

export function webRtcAudioStats(stats) {
  const reports = [...stats.values()];
  const inbound = audioInbound(stats);
  const transport = stats.get(inbound?.transportId) || reports.find(r => r.type === 'transport' && r.selectedCandidatePairId);
  const pair = stats.get(transport?.selectedCandidatePairId);
  return {
    rttMs: Number.isFinite(pair?.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null,
    jitterMs: Number.isFinite(inbound?.jitter) ? inbound.jitter * 1000 : null,
    lost: Number.isFinite(inbound?.packetsLost) ? Math.max(0, inbound.packetsLost) : null,
  };
}

const LATENCY_ROUTES = {
  breeze_ws: 'Breeze WS', breeze_http: 'Breeze HTTP', breeze_http_fallback: 'Breeze HTTP（回退）',
  qwen_audio_sse: 'Qwen-Audio SSE', cosyvoice_ws: 'CosyVoice WS',
};
export const RUNTIME_START_LABELS = { warm: '已运行', cold: '冷启动', waiting: '等待就绪' };
const LATENCY_STATUSES = new Set(['ok', 'error', 'disconnected', 'interrupted', 'ignored']);

// Always separate microphone, text, and loopback; their timers do not have the same origin.
export function summarizeLatency(samples, grouping, metric) {
  const groups = new Map();
  for (const sample of samples) {
    if (!LATENCY_STATUSES.has(sample.status)) continue;
    const mode = sample.mode === 'loopback' ? '回环' : sample.source === 'typed' ? '文字' : '语音';
    let label;
    if (grouping === 'session') {
      label = sample.firstTurn ? '首轮 / ' + (RUNTIME_START_LABELS[sample.runtimeStart] || '启动状态未知') : '后续轮';
    } else if (grouping === 'length') {
      const n = sample.metrics.assistantTextChars;
      label = !Number.isFinite(n) ? '字数未记录' : n <= 20 ? '≤20 字' : n <= 60 ? '21–60 字' : '>60 字';
    } else if (grouping === 'fallback') {
      const asr = sample.metrics.asrRoute === 'file_fallback';
      const tts = sample.metrics.ttsRoute === 'breeze_http_fallback';
      label = asr && tts ? 'ASR + TTS 回退' : asr ? 'ASR 回退' : tts ? 'TTS 回退' : '无已记录回退';
    } else {
      const route = sample.metrics.ttsRoute;
      const buffer = route?.startsWith('breeze_') && sample.breezeBuffer ? ' / ' + sample.breezeBuffer : '';
      label = sample.mode === 'loopback' ? '回环音频' : sample.skipTts ? '只跑文本' : (LATENCY_ROUTES[route] || '未进入 TTS') + buffer;
    }
    const key = mode + ' · ' + label;
    let group = groups.get(key);
    if (!group) groups.set(key, group = { label: key, values: [], attempts: 0, failed: 0, interrupted: 0, ignored: 0 });
    if (sample.status === 'interrupted' || sample.status === 'ignored') {
      group[sample.status]++;
      continue;
    }
    group.attempts++;
    if (sample.status !== 'ok') { group.failed++; continue; }
    const ms = sample.metrics[metric];
    if (Number.isFinite(ms) && ms >= 0) group.values.push(ms);
  }
  return [...groups.values()].map(({ values, ...group }) => {
    const n = values.length;
    values.sort((a, b) => a - b);
    const percentile = p => n ? values[Math.ceil(p * n) - 1] : null;
    return { ...group, n, p50: percentile(.5), p95: percentile(.95), failureRate: group.attempts ? group.failed / group.attempts : null };
  }).sort((a, b) => b.attempts - a.attempts || a.label.localeCompare(b.label));
}
