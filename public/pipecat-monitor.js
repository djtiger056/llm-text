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

const time = ms => ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(2) + ' s';
export function renderTimeline(phases = {}, elapsed = 0, stopped = false) {
  const rows = [...document.querySelectorAll('#pcTimeline [data-phase]')];
  let total = Math.max(1, elapsed);
  let present = false;
  for (const row of rows) {
    const span = phases[row.dataset.phase];
    if (!Array.isArray(span) || !Number.isFinite(span[0])) continue;
    present = true;
    total = Math.max(total, span[0], Number.isFinite(span[1]) ? span[1] : 0);
  }
  $('pcTimelineScale').textContent = present ? '0–' + time(total) + ' · 服务端' : '轮次起点 · 服务端';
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
    value.textContent = ongoing ? (stopped ? '未完成' : '进行中') : time(Math.max(0, end - start));
    row.title = '轮次内 ' + time(start) + (ongoing ? ' 开始' : ' → ' + time(end));
  }
}

export function webRtcAudioStats(stats) {
  const reports = [...stats.values()];
  const inbound = reports.find(r => r.type === 'inbound-rtp' && (r.kind || r.mediaType) === 'audio');
  const transport = stats.get(inbound?.transportId) || reports.find(r => r.type === 'transport' && r.selectedCandidatePairId);
  const pair = stats.get(transport?.selectedCandidatePairId);
  return {
    rttMs: Number.isFinite(pair?.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null,
    jitterMs: Number.isFinite(inbound?.jitter) ? inbound.jitter * 1000 : null,
    lost: Number.isFinite(inbound?.packetsLost) ? Math.max(0, inbound.packetsLost) : null,
  };
}
