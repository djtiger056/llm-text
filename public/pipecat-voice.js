const $ = id => document.getElementById(id);
const workbench = window.pipecatWorkbench;
const storageKey = 'llm-pipecat-workbench-settings-v1';
const savedFields = ['pcMode', 'memoryTurns', 'splitFirstMin', 'splitFirstMax', 'splitMin', 'splitMax',
  'splitSoftMin', 'splitSoft', 'splitStripMd', 'splitKeepTags', 'skipTts', 'vadThresh', 'vadVolume',
  'vadStartMs', 'vadEndMs', 'pcBargeIn', 'pcAgc'];
const sessionControls = [...savedFields, 'pcSaveAudio', 'micDevice', 'btnMicRefresh'];
const metricIds = { asrUpstreamMs: 'm-asr', llmTtftMs: 'm-llm-ttft', ttsFirstPcmMs: 'm-server-ttfa',
  speechEndToPcmMs: 'pcSpeechToPcm', interruptToOutputStoppedMs: 'pcStopped', totalMs: 'm-total' };
const turns = new Map();
let current;
let records = [];

const stages = { input: '麦克风', asr: '语音识别', llm: '语言模型', tts: '语音合成', pipeline: '运行时' };
const errors = { timeout: '请求超时', empty_transcript: '没有识别到有效文本', empty_llm: '没有返回回复文本',
  empty_audio: '没有返回音频', invalid_pcm: '音频格式不匹配', provider_rejected: '供应商拒绝任务，请核对 Key、模型和参数',
  upstream_failure: '上游连接或数据异常', llm_timeout: '模型请求超时', llm_failure: '模型调用失败', runtime_failure: '语音管线异常退出' };
try {
  const saved = JSON.parse(localStorage.getItem(storageKey)) || {};
  for (const id of savedFields) {
    if ($(id).type === 'checkbox' && typeof saved[id] === 'boolean') $(id).checked = saved[id];
    else if (typeof saved[id] === 'string') $(id).value = saved[id];
  }
} catch { /* Storage can be unavailable in a private browser. */ }

for (const id of savedFields) $(id).addEventListener('change', () => {
  try {
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(savedFields.map(name =>
      [name, $(name).type === 'checkbox' ? $(name).checked : $(name).value]))));
  } catch { /* The current settings are still available. */ }
});

function state(text) { $('pcState').textContent = text; }
function fail(message = '') {
  $('pcError').textContent = message;
  $('pcError').hidden = !message;
}
async function api(path, method = 'GET', data, keepalive = false) {
  const response = await fetch(path, {
    method, keepalive, cache: 'no-store',
    headers: data ? { 'Content-Type': 'application/json' } : undefined,
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}
const endpoint = (suffix = '') => `/api/pipecat${suffix}`;
const sessionPath = (id, action) => endpoint(`/sessions/${id}/${action}`);

$('pcHealth').addEventListener('click', async () => {
  $('pcHealth').disabled = true;
  $('pcRuntime').textContent = '正在检查 Runtime…';
  try {
    const health = await api(endpoint('/health'));
    $('pcRuntime').textContent = health.ready ? `Pipecat ${health.version} · 端口 ${health.port} · ${health.activeSessions} 个会话` : health.error;
  } catch (error) { $('pcRuntime').textContent = error.message; }
  finally { $('pcHealth').disabled = false; }
});

function busy(active) {
  $('pcModels').disabled = active;
  for (const id of sessionControls) $(id).disabled = active;
  $('connect').disabled = active;
  $('end').disabled = !active;
  if (!active) {
    $('mute').disabled = $('interrupt').disabled = true;
    $('mute').textContent = '静音麦克风';
  }
}
function command(session, type) {
  if (session?.channel?.readyState === 'open') session.channel.send(JSON.stringify({ type, sessionId: session.id }));
}
function teardown(session, label = '已结束') {
  if (current !== session) return;
  current = null;
  clearInterval(session.ping);
  clearTimeout(session.timer);
  clearTimeout(session.reconnect);
  session.pc?.close();
  for (const track of session.media?.getTracks() || []) track.stop();
  session.audioContext?.close().catch(() => {});
  $('pcRemote').srcObject = null;
  busy(false);
  $('hfNote').textContent = 'Silero VAD · 待连接';
  for (const turn of turns.values()) if (turn.status === 'running') turn.status = 'stopped';
  updateTurns(session);
  state(label);
  if (session.id) void api(sessionPath(session.id, 'end'), 'POST', {}, true).catch(() => {});
}

function updateTurns(session) {
  const list = [...turns.values()];
  workbench.renderTurns(list, session.id?.slice(0, 8));
}

function renderEvent(session, event) {
  if (!event || event.sessionId !== session.id || typeof event.type !== 'string' || !event.data) return;
  if (records.length < 12_000) records.push(event);
  $('pcExport').disabled = false;
  const { data } = event;
  if (event.type === 'session.state') {
    clearTimeout(session.timer);
    session.connectedLabel = `已连接 · ${data.asrMode === 'loopback' ? '回环' : '流式 ASR'}`;
    state(session.connectedLabel);
    workbench.setMetric('pcSignal', workbench.fmtMs(data.offerToConnectedMs));
  }
  if (event.type === 'session.error') fail(`${stages[data.stage] || data.stage}：${errors[data.code] || data.code}`);
  if (!event.turnId) return;
  let turn = turns.get(event.turnId);
  if (!turn) {
    turn = { index: session.turnCount++, ts: event.timestamp, source: 'asr', status: 'running', userText: '', assistantText: '', note: '' };
    turns.set(event.turnId, turn);
    if (turns.size > 40) turns.delete(turns.keys().next().value);
  }
  switch (event.type) {
    case 'vad.state':
      if (data.state === 'speaking') {
        turn.note = '正在说话';
        $('hfNote').textContent = '已检测到说话';
        fail();
        for (const id of [...Object.values(metricIds), 'pcAudioDetected']) workbench.setMetric(id, '—');
      } else {
        turn.note = '已停说，等待识别';
        $('hfNote').textContent = '停说已确认';
      }
      break;
    case 'user.transcript.partial': turn.userText = data.text; turn.note = '转写中'; break;
    case 'user.transcript.final': turn.userText = data.text; turn.note = ''; break;
    case 'assistant.text.delta': turn.assistantText += data.text; break;
    case 'assistant.text.final': turn.assistantText = data.text; break;
    case 'assistant.audio.first': session.audioMarker = { at: performance.now(), turnId: event.turnId }; break;
    case 'assistant.interrupted':
      turn.status = 'interrupted';
      if (session.audioMarker?.turnId === event.turnId) session.audioMarker = null;
      break;
    case 'turn.metrics':
      turn.status = turn.status === 'interrupted' ? 'interrupted' : data.status === 'disconnected' ? 'stopped' : data.status;
      turn.asrMs = data.asrUpstreamMs;
      turn.metrics = data;
      turn.note = '';
      if (turn.index === session.turnCount - 1) {
        for (const [key, id] of Object.entries(metricIds)) workbench.setMetric(id, workbench.fmtMs(data[key]));
      }
      break;
  }
  updateTurns(session);
}

function measureAudio(session, stream) {
  const context = session.audioContext;
  if (!context || context.state === 'closed') return;
  const analyser = context.createAnalyser();
  const source = context.createMediaStreamSource(stream);
  source.connect(analyser);
  const wave = new Float32Array(analyser.fftSize);
  function frame() {
    if (current !== session) return;
    if (session.audioMarker && context.state === 'running') {
      analyser.getFloatTimeDomainData(wave);
      if (wave.some(sample => Math.abs(sample) > 0.007)) {
        const marker = session.audioMarker;
        session.audioMarker = null;
        const ms = Math.max(0, Math.round(performance.now() - marker.at));
        workbench.setMetric('pcAudioDetected', workbench.fmtMs(ms));
        if (records.length < 12_000) records.push({ type: 'browser.audio.detected', sessionId: session.id,
          turnId: marker.turnId, timestamp: Date.now(), data: { markerToSignalMs: ms } });
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function collectConfig() {
  const mode = $('pcMode').value;
  const config = { mode, saveAudio: $('pcSaveAudio').checked, vad: {
    confidence: $('vadThresh').value, volume: $('vadVolume').value, startMs: $('vadStartMs').value,
    stopMs: $('vadEndMs').value, bargeIn: $('pcBargeIn').checked,
  } };
  if (mode === 'loopback') return config;
  const llm = workbench.collectLlm();
  const asr = workbench.collectAsr();
  const tts = workbench.collectTts();
  const skipTts = $('skipTts').checked;
  const missing = !llm.url || !llm.model ? 'llm' : !asr.model ? 'asr' : !skipTts && (!tts.model || !tts.voice) ? 'tts' : '';
  if (missing) {
    workbench.showTab(missing);
    let message = '请先填写或导入 ' + missing.toUpperCase() + ' 配置';
    if (missing === 'tts') {
      message = !tts.model ? '请先选择 TTS 模型'
        : (/^breeze-/i.test(tts.model) ? '请先点「⟳ 拉取音色」选择 Breeze 音色' : '请先选择或填写 TTS 音色');
    } else if (missing === 'asr') {
      message = '请先选择 ASR 模型';
    } else if (!llm.url) {
      message = '请先填写或导入 LLM 地址';
    } else {
      message = '请先填写或导入 LLM 模型';
    }
    throw new Error(message);
  }
  return { ...config, skipTts, split: workbench.collectSplit(), memoryTurns: $('memoryTurns').value,
    llmUrl: llm.url, llmModel: llm.model, llmKey: llm.apiKey, prompt: llm.system, temperature: llm.temperature,
    maxTokens: llm.maxTokens, thinking: llm.thinking, asrUrl: asr.base, asrKey: asr.apiKey, sttModel: asr.model,
    languages: asr.langs.join(','), hotWords: asr.hotWords, vocabularyId: asr.vocabularyId, asrTimeout: asr.timeoutSec,
    ttsUrl: tts.url, ttsKey: tts.apiKey, ttsModel: tts.model, ttsKind: tts.kind, ttsFamily: tts.family,
    voice: tts.voice, sampleRate: tts.sampleRate, rate: tts.rate, pitch: tts.pitch, volume: tts.volume,
    instruction: tts.instruction,
  };
}

$('connect').addEventListener('click', async () => {
  if (current || $('connect').disabled) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) { fail('请使用本机浏览器打开语音页面'); return; }
  let config;
  try { config = collectConfig(); } catch (error) { fail(error.message); return; }
  const micId = workbench.micId();
  const session = { ice: [], patch: Promise.resolve(), turnCount: 0 };
  current = session;
  records = [];
  turns.clear();
  updateTurns(session);
  for (const id of [...Object.values(metricIds), 'pcSignal', 'pcAudioDetected']) workbench.setMetric(id, '—');
  $('pcExport').disabled = true;
  busy(true);
  fail();
  state('等待麦克风授权…');
  try {
    if (window.AudioContext) {
      session.audioContext = new AudioContext();
      void session.audioContext.resume().catch(() => {});
    }
    session.media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true,
      noiseSuppression: true, autoGainControl: $('pcAgc').checked, ...(micId ? { deviceId: { exact: micId } } : {}) } });
    if (current !== session) { session.media.getTracks().forEach(track => track.stop()); return; }
    void workbench.refreshMicList(false);
    $('mute').disabled = false;
    state('启动 Runtime 并创建会话…');
    const { sessionId } = await api(endpoint('/sessions'), 'POST', config);
    session.id = sessionId;
    if (current === session) updateTurns(session);
    if (current !== session) { void api(sessionPath(sessionId, 'end'), 'POST', {}, true).catch(() => {}); return; }
    const pc = session.pc = new RTCPeerConnection({ iceServers: [] });
    const channel = session.channel = pc.createDataChannel('pipecat');
    const patchPath = sessionPath(sessionId, 'offer');
    function flushIce() {
      if (!session.pcId || !session.ice.length || current !== session) return;
      const candidates = session.ice.splice(0, 32);
      session.patch = session.patch.then(async () => {
        if (current === session) await api(patchPath, 'PATCH', { pc_id: session.pcId, candidates });
      }).catch(error => { if (current === session) fail(`ICE 更新失败：${error.message}`); });
      if (session.ice.length) flushIce();
    }
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || candidate.sdpMid == null || candidate.sdpMLineIndex == null) return;
      session.ice.push({ candidate: candidate.candidate, sdp_mid: candidate.sdpMid, sdp_mline_index: candidate.sdpMLineIndex });
      flushIce();
    };
    pc.ontrack = ({ track, streams }) => {
      const stream = streams[0] || new MediaStream([track]);
      $('pcRemote').srcObject = stream;
      $('pcRemote').play().catch(() => { if (current === session) fail('浏览器暂停了自动播放，可用音频控件开始播放'); });
      measureAudio(session, stream);
    };
    pc.onconnectionstatechange = () => {
      if (current !== session) return;
      clearTimeout(session.reconnect);
      if (pc.connectionState === 'failed') teardown(session, 'WebRTC 连接失败');
      if (pc.connectionState === 'disconnected') {
        state('媒体连接中断，等待恢复…');
        session.reconnect = setTimeout(() => teardown(session, '媒体连接已断开'), 4000);
      }
      if (pc.connectionState === 'connected') state(channel.readyState === 'open' ? (session.connectedLabel || '已连接') : '音频连接已建立，等待事件通道…');
    };
    channel.onopen = () => {
      if (current !== session) return;
      $('interrupt').disabled = false;
      channel.send('ping');
      session.ping = setInterval(() => { if (channel.readyState === 'open') channel.send('ping'); }, 1000);
    };
    channel.onclose = () => teardown(session, '事件通道已关闭');
    channel.onmessage = ({ data }) => {
      if (current !== session || typeof data !== 'string') return;
      try { renderEvent(session, JSON.parse(data)); } catch { /* malformed event */ }
    };
    for (const track of session.media.getAudioTracks()) pc.addTrack(track, session.media);
    state('正在建立 WebRTC 连接…');
    await pc.setLocalDescription(await pc.createOffer());
    const { sdp, type, pc_id } = await api(patchPath, 'POST', { sdp: pc.localDescription.sdp, type: 'offer' });
    if (current !== session) return;
    session.pcId = pc_id;
    session.timer = setTimeout(() => teardown(session, 'WebRTC 或事件通道建立超时'), 14_000);
    await pc.setRemoteDescription({ sdp, type });
    flushIce();
  } catch (error) {
    if (current !== session) return;
    teardown(session, '连接未完成');
    fail(error.name === 'NotAllowedError' ? '麦克风权限被拒绝，请允许后重新连接' : error.message);
  }
});

$('mute').addEventListener('click', () => {
  const track = current?.media?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $('mute').textContent = track.enabled ? '静音麦克风' : '取消静音';
});
$('interrupt').addEventListener('click', () => command(current, 'assistant.interrupt'));
function endSession() {
  if (!current) return;
  command(current, 'session.end');
  teardown(current);
}
$('end').addEventListener('click', endSession);
$('btnNewSession').addEventListener('click', () => {
  endSession();
  turns.clear();
  records = [];
  $('pcExport').disabled = true;
  workbench.renderTurns([]);
  for (const id of [...Object.values(metricIds), 'pcSignal', 'pcAudioDetected']) workbench.setMetric(id, '—');
  fail();
});
window.addEventListener('pagehide', () => { if (current) teardown(current); });
$('pcExport').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(records, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'pipecat-voice-events.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

busy(true);
$('end').disabled = true;
workbench.ready.finally(() => busy(false));
