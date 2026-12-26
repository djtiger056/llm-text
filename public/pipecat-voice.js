import { formatLatencyMs, monitorAudio, renderTimeline, renderVadLevel, RUNTIME_START_LABELS, summarizeLatency,
  webRtcAudioStats, webRtcJitterBufferSample, webRtcJitterBufferMs } from './pipecat-monitor.js';

const $ = id => document.getElementById(id);
const workbench = window.pipecatWorkbench;
const storageKey = 'llm-pipecat-workbench-settings-v1';
const savedFields = ['pcMode', 'memoryTurns', 'splitFirstMin', 'splitFirstMax', 'splitMin', 'splitMax',
  'splitSoftMin', 'splitSoft', 'splitStripMd', 'splitKeepTags', 'skipTts', 'pcBreezeBuffer', 'vadThresh', 'vadVolume',
  'vadStartMs', 'vadEndMs', 'pcBargeIn', 'pcBargeInConfirmMs', 'pcVadDynamic', 'pcAgc',
  'pcEou', 'pcEouWaitMs', 'pcAsrFallback'];
const sessionControls = [...savedFields, 'pcSaveAudio', 'micDevice', 'btnMicRefresh'];
const timeMetrics = {
  speechEndToAsrMs: 'm-asr', llmTtftMs: 'm-llm-ttft', ttsFirstPcmMs: 'm-server-ttfa',
  totalMs: 'm-total', bargeInAcceptedMs: 'pcBargeAccepted',
  asrConnectMs: 'pcAsrConnect', firstPartialMs: 'pcAsrPartial', asrFinishToFinalMs: 'pcAsrFinish',
  asrFallbackMs: 'pcAsrFallbackMs', llmTotalMs: 'pcLlmTotal', llmToTtsTextReadyMs: 'pcTtsTextReady',
  ttsSetupWaitMs: 'pcTtsSetup', ttsTextToPcmMs: 'pcTtsUpstream', ttsPrebufferMs: 'pcTtsBuffer',
  ttsTotalMs: 'pcTtsTotal', assistantPcmMs: 'pcPcmDuration',
  vadQuietToDecisionMs: 'pcVadQuiet', vadSilenceAudioMs: 'pcVadSilence', vadQuietToPcmMs: 'pcQuietToPcm',
  asrFinishToProviderFinalMs: 'pcAsrProviderFinal', ttsSubmitToPcmMs: 'pcTtsSubmit',
  ttsCommitToPcmMs: 'pcTtsCommit', breezeProviderTtfaMs: 'pcBreezeTtfa', pcmToOutputStartMs: 'pcOutputStart',
};
const connectMetrics = { totalMs: 'pcConnectTotal', micMs: 'pcConnectMic', sessionMs: 'pcConnectSession',
  offerMs: 'pcOfferRoundTrip', answerToReadyMs: 'pcAfterAnswer' };
const rtcMetricIds = ['pcRtcRtt', 'pcRtcJitter', 'pcRtcJitterBuffer', 'pcRtcLoss'];
const metricEvents = new Set(['vad.state', 'user.transcript.partial', 'user.transcript.final', 'assistant.text.first',
  'assistant.text.final', 'assistant.tts.start', 'assistant.audio.upstream', 'assistant.audio.first',
  'assistant.audio.stopped', 'turn.metrics']);
const pipelineSteps = [...$('pcSignalFlow').children];
const turns = new Map();
const latencySamples = new Map();
let current;
let reconnect;
let resumePlan;
let nextTurnIndex = 0;
let records = [];

const stages = { input: '麦克风', asr: '语音识别', llm: '语言模型', tts: '语音合成', pipeline: '运行时' };
const errors = { timeout: '请求超时', empty_transcript: '没有识别到有效文本', empty_llm: '没有返回回复文本',
  empty_audio: '没有返回音频', invalid_pcm: '音频格式不匹配', provider_rejected: '供应商拒绝任务，请核对 Key、模型和参数',
  breeze_rejected: 'Breeze 拒绝了请求', breeze_turn_cancelled: 'Breeze 取消了这轮合成',
  breeze_stream_closed: 'Breeze 连接提前关闭', breeze_stream_timeout: '等待 Breeze 音频超时', breeze_protocol: 'Breeze 返回了异常事件',
  qwen_tts_rejected: '百炼 Qwen-Audio 拒绝合成，请检查音色和参数', qwen_tts_protocol: 'Qwen-Audio 返回了异常的音频流',
  asr_fallback_failed: '文件转写失败，请重说本轮', asr_fallback_timeout: '文件转写超时，请重说本轮',
  asr_fallback_unavailable: '文件转写回退未就绪',
  upstream_failure: '上游连接或数据异常', llm_timeout: '模型请求超时', llm_failure: '模型调用失败', runtime_failure: '语音管线异常退出' };
const breezeErrors = {
  AUTH_REQUIRED: 'Breeze 无法验证当前配置的 Key', HTTP_401: 'Breeze 无法验证当前配置的 Key',
  FORBIDDEN: '当前 Key 无权调用 Breeze 合成', HTTP_403: '当前 Key 无权调用 Breeze 合成',
  RESOURCE_NOT_FOUND: 'Breeze 找不到该模型或音色，请用当前 Key 拉取后重新选择',
  VOICE_NOT_FOUND: '此音色对当前 Breeze 账号不可用，请重新拉取音色',
  VOICE_ACCESS_DENIED: '当前 Breeze 账号无权合成此音色',
  MODEL_NOT_FOUND: '当前 Breeze 账号找不到此模型', MODEL_NOT_AVAILABLE: '当前 Breeze 模型不可用',
  BILLING_INSUFFICIENT_CREDITS: 'Breeze 余额不足', API_KEY_CREDIT_LIMIT_EXCEEDED: '此 Breeze Key 已达额度上限', HTTP_402: '请检查 Breeze 额度',
  RATE_LIMITED: 'Breeze 限流，请稍后再试', HTTP_429: 'Breeze 限流，请稍后再试',
  SESSION_LIMIT_EXCEEDED: 'Breeze 实时会话数已达上限',
  GENERATION_CAPACITY_EXCEEDED: 'Breeze 合成服务当前繁忙', GENERATION_CONCURRENCY_EXCEEDED: '当前 Breeze 账号的合成并发已达上限',
  VALIDATION_ERROR: 'Breeze 参数校验失败，请检查模型、音色和语种等设置', BAD_REQUEST: 'Breeze 请求参数无效',
  UPSTREAM_GENERATION_ERROR: 'Breeze 上游合成失败', UPSTREAM_GENERATION_SERVICE_ERROR: 'Breeze 上游合成失败', UPSTREAM_TIMEOUT: 'Breeze 上游合成超时',
  AUTH_SESSION_EXPIRED: 'Breeze 实时连接的临时凭证已过期', IDLE_TIMEOUT: 'Breeze 实时连接已空闲超时', SESSION_EXPIRED: 'Breeze 实时连接已到期',
};
const breezePhases = { session: '创建实时会话', connect: 'WebSocket 握手', ready: '等待实时就绪', turn: '实时合成', http: 'HTTP 合成' };
function errorMessage(data) {
  const message = (data.code?.startsWith('breeze_') && breezeErrors[data.providerCode]) || errors[data.code] || data.code;
  const details = [breezePhases[data.phase], data.providerCode].filter(Boolean).join(' · ');
  const retry = data.retryAfterSec ? `，约 ${Math.ceil(data.retryAfterSec)} 秒后可再试` : '';
  return `${stages[data.stage] || data.stage} · ${message}${details ? `（${details}）` : ''}${retry}`;
}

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
async function api(path, method = 'GET', data, keepalive = false, timeout = 20_000) {
  const response = await fetch(path, {
    method, keepalive, cache: 'no-store',
    headers: data ? { 'Content-Type': 'application/json' } : undefined,
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(timeout),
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
function command(session, type, fields) {
  if (session?.channel?.readyState !== 'open') return false;
  try {
    session.channel.send(JSON.stringify({ type, sessionId: session.id, ...fields }));
    return true;
  } catch { return false; }
}
const ttsRoutes = { breeze_ws: 'Breeze 实时 WebSocket', breeze_http: 'Breeze HTTP',
  breeze_http_fallback: 'Breeze HTTP 回退', cosyvoice_ws: 'CosyVoice WebSocket', qwen_audio_sse: 'Qwen-Audio HTTP SSE' };
function setTurnState(text = '', phase = 'idle') {
  const status = $('pcTurnState');
  status.textContent = text;
  status.hidden = !text;
  status.dataset.phase = phase;
  const step = phase === 'eou' ? 'listen' : phase;
  for (const item of pipelineSteps) {
    if (item.dataset.step === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  }
}
function visibleMetrics(turn) {
  const metrics = turn?.metrics || {};
  for (const [key, id] of Object.entries(timeMetrics)) {
    workbench.setMetric(id, workbench.fmtMs(metrics[key]));
  }
  $('runTag').textContent = turn ? '第 ' + (turn.index + 1) + ' 轮' : '—';
  $('pcTextChars').textContent = metrics.assistantTextChars ?? '—';
  $('pcRebuffers').textContent = metrics.ttsEstimatedRebuffers ?? '—';
  $('pcAsrRoute').textContent = metrics.asrRoute === 'file_fallback' ? '文件转写回退'
    : metrics.asrRoute === 'streaming' ? '实时流式' : '—';
  const route = ttsRoutes[metrics.ttsRoute || turn?.ttsRoute];
  const connection = metrics.ttsConnection === 'reused' ? ' · 复用' : metrics.ttsConnection === 'warm' ? ' · 已预热' : '';
  $('pcTtsRoute').textContent = route ? route + connection : '—';
  $('pcTtsRoute').title = metrics.ttsFallbackReason || '';
  $('pcEouMetric').textContent = metrics.eouWaitMs == null ? '—'
    : Math.round(metrics.eouWaitMs) + ' ms / ' + (metrics.continuations ?? 0) + ' 次';
  const typed = turn?.source === 'typed';
  $('pcPcmLabel').textContent = typed ? '收到文字 → 首 PCM' : 'VAD 确认 → 首 PCM';
  workbench.setMetric('pcSpeechToPcm', workbench.fmtMs(typed ? metrics.textSubmitToPcmMs : metrics.speechEndToPcmMs));
  workbench.setMetric('pcAudioDetected', workbench.fmtMs(turn?.markerToSignalMs));
  $('pcBrowserFirstLabel').textContent = typed ? '发送文字 → 浏览器探针' : '停说事件 → 浏览器探针';
  workbench.setMetric('pcBrowserFirst', workbench.fmtMs(turn?.browserFirstMs), 'v-accent');
  renderTimeline(metrics.phaseTimes, turn?.elapsedMs, turn?.status);
}
function resetConnectionMetrics() {
  for (const id of ['pcSignal', 'pcStopped', 'pcStartKind', ...Object.values(connectMetrics), ...rtcMetricIds]) workbench.setMetric(id, '—');
}
function showConnectMetrics(session) {
  const marks = session.connectTiming;
  const timings = { ...marks, totalMs: session.readyAt - session.connectAt, answerToReadyMs: session.readyAt - session.answerAt };
  for (const [key, id] of Object.entries(connectMetrics)) workbench.setMetric(id, workbench.fmtMs(timings[key]));
  workbench.setMetric('pcStartKind', RUNTIME_START_LABELS[session.runtimeStart] || '—');
  if (records.length < 12_000) records.push({ type: 'browser.session.timing', sessionId: session.id, turnId: null,
    timestamp: Date.now(), data: { ...timings, runtimeStart: session.runtimeStart, recovering: session.recovering,
      mode: session.mode, breezeBuffer: session.plan.config.breezeBuffer } });
}
function renderLatencySummary() {
  if (!$('pcLatencySummary').open) return;
  const groups = summarizeLatency(latencySamples.values(), $('pcLatencyGroup').value, $('pcLatencyStage').value);
  const rows = groups.map(group => {
    const row = document.createElement('tr');
    const rate = group.failureRate == null ? '—' : (group.failureRate * 100).toFixed(0) + '%';
    for (const value of [group.label, group.n, formatLatencyMs(group.p50), formatLatencyMs(group.p95), rate]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    row.lastElementChild.title = group.failed + ' / ' + group.attempts;
    return row;
  });
  $('pcLatencyRows').replaceChildren(...rows);
  const interrupted = groups.reduce((n, group) => n + group.interrupted, 0);
  const ignored = groups.reduce((n, group) => n + group.ignored, 0);
  $('pcLatencyNote').textContent = groups.length
    ? '本页近 ' + latencySamples.size + ' 轮 · 中断 ' + interrupted + ' · 忽略 ' + ignored : '尚无轮次。';
}
function recordLatency(session, turnId, turn, status) {
  if (!['ok', 'error', 'disconnected', 'interrupted', 'ignored'].includes(status)) return;
  const metrics = turn.metrics || {};
  latencySamples.set(turnId, { mode: session.mode, source: turn.source, firstTurn: session.firstTurnId === turnId,
    runtimeStart: session.runtimeStart, breezeBuffer: session.plan.config.breezeBuffer, skipTts: session.plan.config.skipTts, status,
    metrics: { ...metrics, firstPcmMs: turn.source === 'typed' ? metrics.textSubmitToPcmMs : metrics.speechEndToPcmMs,
      browserFirstMs: turn.browserFirstMs } });
  if (latencySamples.size > 120) latencySamples.delete(latencySamples.keys().next().value);
  renderLatencySummary();
}
$('pcLatencySummary').addEventListener('toggle', renderLatencySummary);
$('pcLatencyGroup').addEventListener('change', renderLatencySummary);
$('pcLatencyStage').addEventListener('change', renderLatencySummary);
function watchWebRtc(session) {
  if (session.statsTimer || typeof session.pc?.getStats !== 'function') return;
  async function updateStats() {
    if (current !== session || document.hidden || session.statsPending) return;
    session.statsPending = true;
    try {
      const report = await session.pc.getStats();
      if (current !== session) return;
      const stats = webRtcAudioStats(report);
      const buffer = webRtcJitterBufferSample(report);
      const bufferedMs = webRtcJitterBufferMs(session.lastRtcBuffer, buffer);
      session.lastRtcBuffer = buffer;
      workbench.setMetric('pcRtcJitterBuffer', workbench.fmtMs(bufferedMs));
      workbench.setMetric('pcRtcRtt', workbench.fmtMs(stats.rttMs));
      workbench.setMetric('pcRtcJitter', workbench.fmtMs(stats.jitterMs));
      $('pcRtcLoss').textContent = stats.lost ?? '—';
    } catch { /* Optional diagnostics should never interrupt the call. */ }
    finally { session.statsPending = false; }
  }
  session.statsTimer = setInterval(updateStats, 2000);
  void updateStats();
}
function setTextPending(session, pending) {
  clearTimeout(session.textTimer);
  const ready = session.ready && session.mode === 'live';
  $('pcText').disabled = !ready;
  $('pcSendText').disabled = !ready || pending;
}
function teardown(session, label = '已结束', retry = false) {
  if (current !== session) return;
  current = null;
  clearInterval(session.ping);
  clearInterval(session.statsTimer);
  clearTimeout(session.timer);
  clearTimeout(session.disconnectTimer);
  clearTimeout(session.textTimer);
  cancelAnimationFrame(session.turnFrame);
  $('pcText').disabled = $('pcSendText').disabled = true;
  setTurnState();
  session.audioMonitor?.close();
  session.audioMarker = null;
  session.pc?.close();
  for (const track of session.media?.getTracks() || []) track.stop();
  session.audioContext?.close().catch(() => {});
  $('pcRemote').srcObject = null;
  $('hfNote').textContent = 'Silero VAD · 待连接';
  renderVadLevel(null);
  for (const id of rtcMetricIds) workbench.setMetric(id, '—');
  for (const [turnId, turn] of turns) {
    if (turn.sessionId !== session.id || turn.status !== 'running') continue;
    turn.status = 'stopped';
    if (retry && !turn.latencyStatus) recordLatency(session, turnId, turn, 'disconnected');
  }
  updateTurns(session);
  const ended = session.id ? api(sessionPath(session.id, 'end'), 'POST', {}, true, 3500).catch(() => {}) : Promise.resolve();
  const plan = session.plan;
  if (session.readyAt && performance.now() - session.readyAt >= 15_000) plan.retries = 0;
  const recover = retry && session.mode === 'live' && (session.ready || session.recovering) && plan.retries < 2;
  $('mute').textContent = '静音麦克风';
  busy(recover);
  $('mute').disabled = $('interrupt').disabled = true;
  if (!recover) {
    if (session.recovering) resumePlan = plan;
    state(session.recovering ? '重连未成功 · 配置不变时可点连接续聊' : label);
    return;
  }
  const attempt = ++plan.retries;
  fail();
  state(`连接中断 · 正在重连（${attempt}/2）`);
  const scheduled = { timer: null };
  reconnect = scheduled;
  scheduled.timer = setTimeout(async () => {
    await ended;
    if (reconnect !== scheduled) return;
    reconnect = null;
    await connect(plan, true);
  }, attempt === 1 ? 450 : 1000);
}

function completedHistory(memoryTurns) {
  const history = [];
  let length = 0;
  for (const turn of [...turns.values()].reverse()) {
    if (history.length >= 2 * memoryTurns) break;
    if (turn.status !== 'ok' || !turn.userText.trim() || !turn.assistantText.trim()) continue;
    const user = turn.userText.slice(0, 2000);
    const assistant = turn.assistantText.slice(0, 8000);
    if (length + user.length + assistant.length > 16000) break;
    history.unshift({ role: 'user', content: user }, { role: 'assistant', content: assistant });
    length += user.length + assistant.length;
  }
  return history;
}

function updateTurns(session) {
  const list = [...turns.values()];
  workbench.renderTurns(list, session.id?.slice(0, 8));
}

function queueTurnRender(session) {
  if (session.turnFrame) return;
  session.turnFrame = requestAnimationFrame(() => {
    session.turnFrame = null;
    if (current === session) updateTurns(session);
  });
}

function renderEvent(session, event) {
  if (!event || event.sessionId !== session.id || typeof event.type !== 'string' || !event.data) return;
  const { data } = event;
  if (event.type === 'vad.level') {
    renderVadLevel(data, session.plan.muted);
    return; // Live meters are intentionally not part of the turn log or the export.
  }
  if (records.length < 12_000) records.push(event);
  $('pcExport').disabled = false;
  if (event.type === 'session.state') {
    clearTimeout(session.timer);
    session.connectedLabel = `已连接 · ${data.asrMode === 'loopback' ? '回环' : '流式 ASR'}`;
    state(session.connectedLabel);
    session.ready = true;
    session.readyAt = performance.now();
    setTextPending(session, false);
    $('interrupt').disabled = false;
    setTurnState(data.asrMode === 'loopback' ? '请说话测试回环'
      : session.recovering ? '已重连 · 可继续对话，未完成的消息不会重发' : '等待输入', 'listen');
    workbench.setMetric('pcSignal', workbench.fmtMs(data.offerToConnectedMs));
    showConnectMetrics(session);
    watchWebRtc(session);
  }
  if (event.type === 'session.error') fail(errorMessage(data));
  if (event.type === 'user.text.result') {
    setTextPending(session, false);
    if (data.accepted) {
      if ($('pcText').value.trim() === session.sentText) $('pcText').value = '';
      session.acceptedTextAt = session.sentAt;
    } else {
      fail('当前正在识别语音，停说后可发送文字');
    }
  }
  if (!event.turnId) return;
  let switchedFocus = false;
  const focusTurn = () => {
    if (session.focusTurnId === event.turnId) return;
    session.focusTurnId = event.turnId;
    switchedFocus = true;
  };
  let turn = turns.get(event.turnId);
  if (!turn) {
    session.firstTurnId ??= event.turnId;
    turn = { index: session.turnCount++, sessionId: session.id, ts: event.timestamp, source: 'asr', status: 'running',
      userText: '', assistantText: '', note: '' };
    nextTurnIndex = session.turnCount;
    turns.set(event.turnId, turn);
    session.newestTurnId = event.turnId;
    if (turns.size > 40) turns.delete(turns.keys().next().value);
    if (data.checkingBargeIn !== true) focusTurn();
  }
  const newest = turn.index === session.turnCount - 1;
  if (newest && (event.type === 'user.speech.accepted' || event.type === 'user.transcript.final')) focusTurn();
  const latest = session.focusTurnId === event.turnId;
  const showReplyStatus = latest && (newest || turns.get(session.newestTurnId)?.status !== 'running');
  if (Number.isFinite(event.elapsedMs)) turn.elapsedMs = event.elapsedMs;
  const freshMetrics = metricEvents.has(event.type) && (
    data.phaseTimes || data.ttsFirstPcmMs != null || data.continued === true || event.type === 'turn.metrics' || event.type === 'assistant.tts.start'
  );
  if (freshMetrics) {
    const { text, ...metrics } = data;
    turn.metrics = data.continued === true ? metrics : { ...turn.metrics, ...metrics };
  }
  switch (event.type) {
    case 'vad.state':
      if (data.state === 'speaking') {
        turn.checkingBargeIn = data.checkingBargeIn === true;
        turn.browserSpeechEndAt = null;
        turn.note = data.continued ? '正在续说，保留前半句' : turn.checkingBargeIn ? '确认是否插话' : '正在说话';
        $('hfNote').textContent = '已检测到说话';
        fail();
        if (newest) setTurnState(data.continued ? '正在听你继续说'
          : turn.checkingBargeIn ? '正在确认插话 · 原回复继续' : '正在听', 'listen');
      } else {
        if (turn.status === 'ignored') break;
        turn.note = turn.checkingBargeIn ? '核验插话' : '已停说，等待识别';
        turn.browserSpeechEndAt = performance.now();
        $('hfNote').textContent = '停说已确认';
        if (newest) setTurnState(turn.checkingBargeIn ? '正在确认插话 · 等待转写' : '等待最终转写', 'asr');
      }
      break;
    case 'user.eou.wait':
      turn.userText = data.text;
      turn.note = '等待续说';
      if (newest) setTurnState('可能还没说完 · 等待续说', 'eou');
      break;
    case 'user.asr.fallback':
      turn.note = '流式识别未完成 · 尝试文件转写';
      if (newest) setTurnState(turn.note, 'asr');
      break;
    case 'user.speech.accepted':
      turn.checkingBargeIn = false;
      turn.note = '已确认插话';
      if (latest) setTurnState('插话已确认 · 继续识别', 'asr');
      break;
    case 'user.transcript.partial':
      turn.userText = data.text;
      turn.note = turn.checkingBargeIn ? '核验插话' : '转写中';
      break;
    case 'user.transcript.ignored':
      turn.checkingBargeIn = false;
      turn.status = 'ignored';
      turn.userText = data.text || '';
      turn.note = data.reason === 'filler' ? '已忽略单独语气词'
        : data.reason === 'superseded' ? '已改用更晚的输入' : '未识别到有效对话';
      if (newest) {
        $('hfNote').textContent = turn.note;
        setTurnState(data.replyActive ? '原回复继续' : '等待输入', session.outputTurnId ? 'play' : 'listen');
      }
      break;
    case 'user.transcript.final':
      turn.checkingBargeIn = false;
      turn.userText = data.text;
      turn.source = data.source || 'asr';
      turn.note = '';
      if (turn.source === 'typed') {
        turn.browserTextAt = session.acceptedTextAt;
        session.acceptedTextAt = null;
        fail();
      }
      if (showReplyStatus) {
        setTurnState(session.mode === 'loopback' ? '准备播放回环' : '等待模型回答', session.mode === 'loopback' ? 'play' : 'llm');
      }
      break;
    case 'assistant.text.first':
      if (showReplyStatus) setTurnState('正在生成回答', 'llm');
      break;
    case 'assistant.tts.start': {
      const route = data.ttsRoute || data.route;
      turn.ttsRoute = route;
      if (showReplyStatus) {
        const qualifier = data.ttsConnection === 'reused' ? '（复用连接）'
          : data.ttsFallbackReason === 'breeze_setup_wait' ? '（实时连接仍在预热）' : '';
        setTurnState(`等待首音 · ${ttsRoutes[route] || '语音合成'}${qualifier}`, 'tts');
      }
      break;
    }
    case 'assistant.text.delta': turn.assistantText += data.text; break;
    case 'assistant.text.final': turn.assistantText = data.text; break;
    case 'assistant.audio.upstream':
      if (showReplyStatus && session.mode === 'live') setTurnState('已收到合成音频 · 播放准备中', 'tts');
      break;
    case 'assistant.audio.first':
      session.outputTurnId = event.turnId;
      session.audioMarker = { at: performance.now(), turnId: event.turnId };
      if (showReplyStatus) setTurnState('音频已发出 · 等待浏览器', 'play');
      break;
    case 'assistant.audio.stopped':
      if (session.outputTurnId === event.turnId) session.outputTurnId = null;
      if (showReplyStatus && turn.status !== 'interrupted') setTurnState('等待输入', 'listen');
      break;
    case 'assistant.interrupted':
      turn.status = 'interrupted';
      turn.latencyStatus = 'interrupted';
      if (latencySamples.has(event.turnId)) recordLatency(session, event.turnId, turn, turn.latencyStatus);
      if (session.audioMarker?.turnId === event.turnId) session.audioMarker = null;
      if (showReplyStatus) setTurnState('回复已打断', 'interrupted');
      break;
    case 'turn.metrics':
      turn.latencyStatus = turn.status === 'interrupted' ? 'interrupted' : data.status;
      recordLatency(session, event.turnId, turn, turn.latencyStatus);
      turn.status = turn.status === 'interrupted' ? 'interrupted' : data.status === 'disconnected' ? 'stopped' : data.status;
      if (turn.status !== 'ignored') turn.note = '';
      if (showReplyStatus) {
        if (data.status === 'error') setTurnState('本轮失败 · 可继续输入', 'error');
        else if (data.status === 'ok' && data.ttsFirstPcmMs == null && session.mode !== 'loopback') setTurnState('等待输入', 'listen');
      }
      break;
  }
  if (Number.isFinite(data.interruptToOutputStoppedMs)) {
    workbench.setMetric('pcStopped', workbench.fmtMs(data.interruptToOutputStoppedMs));
  }
  if (latest && (switchedFocus || freshMetrics)) visibleMetrics(turn);
  queueTurnRender(session);
}

function detectAudio(session, now) {
  if (current !== session || !session.audioMarker) return;
  const { turnId, at } = session.audioMarker;
  session.audioMarker = null;
  if (now - at > 5000) return; // Don't attribute a much later sound to the old first-frame marker.
  const turn = turns.get(turnId);
  if (!turn) return;
  turn.markerToSignalMs = Math.max(0, Math.round(now - at));
  const typed = turn.source === 'typed';
  const start = typed ? turn.browserTextAt : turn.browserSpeechEndAt;
  if (Number.isFinite(start)) turn.browserFirstMs = Math.max(0, Math.round(now - start));
  if (latencySamples.has(turnId)) recordLatency(session, turnId, turn, turn.latencyStatus);
  if (records.length < 12_000) records.push({ type: 'browser.audio.detected', sessionId: session.id,
    turnId, timestamp: Date.now(), data: { markerToSignalMs: turn.markerToSignalMs,
      ...(Number.isFinite(turn.browserFirstMs) && { [typed ? 'textSubmitToSignalMs' : 'speechEndEventToSignalMs']: turn.browserFirstMs }) } });
  if (session.focusTurnId === turnId) {
    visibleMetrics(turn);
    const newerRunning = session.newestTurnId !== turnId && turns.get(session.newestTurnId)?.status === 'running';
    if (!newerRunning && session.outputTurnId === turnId && !$('pcRemote').paused) setTurnState('正在播放', 'play');
  }
}

function collectConfig() {
  const mode = $('pcMode').value;
  const config = { mode, saveAudio: $('pcSaveAudio').checked, vad: {
    confidence: $('vadThresh').value, volume: $('vadVolume').value, startMs: $('vadStartMs').value,
    stopMs: $('vadEndMs').value, bargeIn: $('pcBargeIn').checked,
    bargeInConfirmMs: $('pcBargeInConfirmMs').value, dynamicVolume: $('pcVadDynamic').checked,
    eou: $('pcEou').checked, eouWaitMs: $('pcEouWaitMs').value,
  } };
  if (mode === 'loopback') return config;
  const llm = workbench.collectLlm();
  const asr = workbench.collectAsr();
  const tts = workbench.collectTts();
  const skipTts = $('skipTts').checked;
  const breeze = tts.kind === 'breeze';
  const missingTts = !tts.model || !tts.voice || (breeze && !tts.apiKey);
  const missing = !llm.url || !llm.model ? 'llm' : !asr.model ? 'asr' : !skipTts && missingTts ? 'tts' : '';
  if (missing) {
    workbench.showTab(missing);
    let message = '请先填写或导入 ' + missing.toUpperCase() + ' 配置';
    if (missing === 'tts') {
      message = !tts.model ? '请先选择 TTS 模型'
        : breeze && !tts.apiKey ? '请填写当前 Breeze 合成地址对应的 API Key，或导入已有配置'
        : breeze ? '请先点「⟳ 拉取音色」选择 Breeze 音色' : '请先选择或填写 TTS 音色';
    } else if (missing === 'asr') {
      message = '请先选择 ASR 模型';
    } else if (!llm.url) {
      message = '请先填写或导入 LLM 地址';
    } else {
      message = '请先填写或导入 LLM 模型';
    }
    throw new Error(message);
  }
  return { ...config, skipTts, breezeBuffer: $('pcBreezeBuffer').value, split: workbench.collectSplit(), memoryTurns: $('memoryTurns').value,
    llmUrl: llm.url, llmModel: llm.model, llmKey: llm.apiKey, prompt: llm.system, temperature: llm.temperature,
    maxTokens: llm.maxTokens, thinking: llm.thinking, asrUrl: asr.base, asrKey: asr.apiKey, sttModel: asr.model,
    languages: asr.langs.join(','), hotWords: asr.hotWords, vocabularyId: asr.vocabularyId, asrTimeout: asr.timeoutSec,
    asrFileFallback: $('pcAsrFallback').checked,
    ttsUrl: tts.url, ttsKey: tts.apiKey, ttsModel: tts.model, ttsKind: tts.kind, ttsFamily: tts.family,
    voice: tts.voice, sampleRate: tts.sampleRate, rate: tts.rate, pitch: tts.pitch, volume: tts.volume,
    instruction: tts.instruction, paramPlacement: tts.paramPlacement,
    languageCode: tts.languageCode, guidanceScale: tts.guidanceScale,
  };
}

$('connect').addEventListener('click', () => {
  if (current || reconnect || $('connect').disabled) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) { fail('请使用本机浏览器打开语音页面'); return; }
  let config;
  try { config = collectConfig(); } catch (error) { fail(error.message); return; }
  const micId = workbench.micId();
  const agc = $('pcAgc').checked;
  const previous = resumePlan;
  resumePlan = null;
  if (previous && micId === previous.micId && agc === previous.agc
      && JSON.stringify(config) === JSON.stringify(previous.config)) {
    previous.retries = 0;
    void connect(previous, true);
    return;
  }
  const plan = { config, micId, agc, muted: false, retries: 0 };
  records = [];
  turns.clear();
  nextTurnIndex = 0;
  $('pcExport').disabled = true;
  void connect(plan);
});

async function connect(plan, recovering = false) {
  const { config, micId } = plan;
  const session = { ice: [], patch: Promise.resolve(), turnCount: nextTurnIndex, mode: config.mode, plan, recovering,
    connectAt: performance.now(), connectTiming: {} };
  current = session;
  updateTurns(session);
  visibleMetrics();
  resetConnectionMetrics();
  busy(true);
  fail();
  $('pcTextForm').hidden = session.mode !== 'live';
  state(recovering ? '正在重新连接麦克风…' : '等待麦克风授权…');
  try {
    try {
      if (window.AudioContext) {
        session.audioContext = new AudioContext();
        void session.audioContext.resume().catch(() => {});
      }
    } catch { /* The <audio> element can still play without the diagnostics context. */ }
    const micAt = performance.now();
    session.media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true,
      noiseSuppression: true, autoGainControl: plan.agc, ...(micId ? { deviceId: { exact: micId } } : {}) } });
    session.connectTiming.micMs = performance.now() - micAt;
    if (current !== session) { session.media.getTracks().forEach(track => track.stop()); return; }
    void workbench.refreshMicList(false);
    const track = session.media.getAudioTracks()[0];
    track.enabled = !plan.muted;
    $('mute').textContent = plan.muted ? '取消静音' : '静音麦克风';
    $('mute').disabled = false;
    if (session.audioContext) {
      try {
        session.audioMonitor = monitorAudio(session.audioContext, now => detectAudio(session, now));
        session.audioMonitor.mic(session.media);
        session.audioMonitor.mute(plan.muted);
      } catch { /* Visual monitoring is optional. */ }
    }
    renderVadLevel(null, plan.muted);
    state('启动 Runtime 并创建会话…');
    const payload = recovering ? { ...config, initialHistory: completedHistory(Number(config.memoryTurns || 8)) } : config;
    const sessionAt = performance.now();
    const { sessionId, runtimeStart } = await api(endpoint('/sessions'), 'POST', payload);
    session.connectTiming.sessionMs = performance.now() - sessionAt;
    session.runtimeStart = runtimeStart;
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
      if (current !== session || track.kind !== 'audio') return;
      const stream = streams[0] || new MediaStream([track]);
      $('pcRemote').srcObject = stream;
      $('pcRemote').play().catch(() => { if (current === session) fail('浏览器暂停了自动播放，可用音频控件开始播放'); });
      session.audioMonitor?.output(stream);
    };
    pc.onconnectionstatechange = () => {
      if (current !== session) return;
      clearTimeout(session.disconnectTimer);
      if (pc.connectionState === 'failed') teardown(session, 'WebRTC 连接失败', true);
      if (pc.connectionState === 'disconnected') {
        state('媒体连接中断，等待恢复…');
        session.disconnectTimer = setTimeout(() => teardown(session, '媒体连接已断开', true), 4000);
      }
      if (pc.connectionState === 'connected') state(channel.readyState === 'open' ? (session.connectedLabel || '已连接') : '音频连接已建立，等待事件通道…');
    };
    channel.onopen = () => {
      if (current !== session) return;
      channel.send('ping');
      session.ping = setInterval(() => { if (channel.readyState === 'open') channel.send('ping'); }, 1000);
    };
    channel.onclose = () => teardown(session, '事件通道已关闭', true);
    channel.onmessage = ({ data }) => {
      if (current !== session || typeof data !== 'string') return;
      try { renderEvent(session, JSON.parse(data)); } catch { /* malformed event */ }
    };
    for (const track of session.media.getAudioTracks()) pc.addTrack(track, session.media);
    state('正在建立 WebRTC 连接…');
    await pc.setLocalDescription(await pc.createOffer());
    const offerAt = performance.now();
    const { sdp, type, pc_id } = await api(patchPath, 'POST', { sdp: pc.localDescription.sdp, type: 'offer' });
    if (current !== session) return;
    session.answerAt = performance.now();
    session.connectTiming.offerMs = session.answerAt - offerAt;
    session.pcId = pc_id;
    session.timer = setTimeout(() => teardown(session, 'WebRTC 或事件通道建立超时', recovering), 14_000);
    await pc.setRemoteDescription({ sdp, type });
    flushIce();
  } catch (error) {
    if (current !== session) return;
    teardown(session, '连接未完成', recovering && !['NotAllowedError', 'NotFoundError'].includes(error.name));
    if (!reconnect) fail(error.name === 'NotAllowedError' ? '麦克风权限被拒绝，请允许后重新连接' : error.message);
  }
}

$('mute').addEventListener('click', () => {
  const track = current?.media?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  current.plan.muted = !track.enabled;
  current.audioMonitor?.mute(!track.enabled);
  renderVadLevel(null, !track.enabled);
  $('mute').textContent = track.enabled ? '静音麦克风' : '取消静音';
});
$('interrupt').addEventListener('click', () => command(current, 'assistant.interrupt'));
$('pcTextForm').addEventListener('submit', event => {
  event.preventDefault();
  const session = current;
  const text = $('pcText').value.trim();
  if (!session?.ready || session.mode !== 'live' || $('pcSendText').disabled || !text) return;
  const sentAt = performance.now();
  if (!command(session, 'user.text.submit', { text })) {
    fail('事件通道暂不可用');
    return;
  }
  session.sentText = text;
  session.sentAt = sentAt;
  setTextPending(session, true);
  session.textTimer = setTimeout(() => {
    if (current !== session) return;
    setTextPending(session, false);
    fail('未收到文本发送确认');
  }, 8000);
});
function endSession() {
  resumePlan = null;
  if (reconnect) {
    clearTimeout(reconnect.timer);
    reconnect = null;
    busy(false);
    state('已结束');
  }
  if (!current) return;
  current.recovering = false;
  command(current, 'session.end');
  teardown(current);
}
$('end').addEventListener('click', endSession);
$('btnNewSession').addEventListener('click', () => {
  endSession();
  turns.clear();
  latencySamples.clear();
  renderLatencySummary();
  records = [];
  $('pcExport').disabled = true;
  workbench.renderTurns([]);
  visibleMetrics();
  resetConnectionMetrics();
  fail();
});
window.addEventListener('pagehide', endSession);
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
