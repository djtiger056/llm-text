import express from 'express';
import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildThinkingParams, isAliyunBailianHost, normalizeEndpoint } from './llm-endpoint.js';

const MAX_SESSIONS = 4;
const SESSION_TTL = 30 * 60_000;
const PENDING_TTL = 45_000;
const DEFAULT_LLM = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

class VoiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function text(value, label, max, fallback = '') {
  const result = value == null || value === '' ? fallback : value;
  if (typeof result !== 'string' || result.length > max || result.includes('\0')) {
    throw new VoiceError(400, `${label} 无效`);
  }
  return result.trim();
}

function number(value, label, min, max, fallback) {
  if (value != null && typeof value !== 'number' && typeof value !== 'string') {
    throw new VoiceError(400, `${label} 需为数字`);
  }
  const result = value == null || (typeof value === 'string' && value.trim() === '') ? fallback : Number(value);
  if (!Number.isFinite(result) || result < min || result > max) {
    throw new VoiceError(400, `${label} 需在 ${min}–${max} 之间`);
  }
  return result;
}

const QWEN_STREAMING_ASR = 'qwen-audio-3.1-asr-flash-streaming';
const QWEN_AUDIO_TTS = /^qwen-audio-3\.[01]-tts-(?:flash|plus)$/;
const BREEZE_DEFAULT_BASE = 'https://api.breeze.blue';
const BREEZE_RATE = 24000;

function dashEndpoint(raw, workspace) {
  const fallback = workspace ? `https://${workspace}.cn-beijing.maas.aliyuncs.com` : 'https://dashscope.aliyuncs.com';
  try {
    const url = new URL(raw || fallback);
    if (!['https:', 'wss:'].includes(url.protocol) || !isAliyunBailianHost(url.hostname) || url.port
        || url.username || url.password || url.search || url.hash) throw new Error();
    return `wss://${url.hostname}/api-ws/v1/inference`;
  } catch {
    throw new VoiceError(400, 'ASR / TTS 地址须为官方百炼 HTTPS 或 WSS 地址');
  }
}

/** Breeze 的接口基址，保留自建中转的路径前缀。 */
function breezeBase(raw) {
  let value = String(raw || '').trim();
  if (!value) value = BREEZE_DEFAULT_BASE;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || isAliyunBailianHost(url.hostname)) throw new Error();
    let path = url.pathname.replace(/\/+$/, '');
    path = path.replace(/\/v1(?:\/(?:text-to-speech(?:\/.*)?|voices))?$/i, '');
    return `${url.origin}${path}`;
  } catch {
    throw new VoiceError(400, 'Breeze TTS 地址需为合法的 HTTP/HTTPS 基址');
  }
}

function parseSplit(value = {}) {
  const split = {
    firstMin: Math.round(number(value?.firstMin, '首句最小字数', 2, 40, 4)),
    firstMax: Math.round(number(value?.firstMax, '首句最大字数', 4, 120, 14)),
    minLen: Math.round(number(value?.minLen, '后续最小字数', 2, 120, 8)),
    maxLen: Math.round(number(value?.maxLen, '后续最大字数', 6, 300, 40)),
    softMin: Math.round(number(value?.softMin, '软分隔起点', 4, 200, 10)),
    soft: value?.soft !== false,
    stripMarkdown: value?.stripMarkdown !== false,
    keepTags: value?.keepTags !== false,
  };
  if (split.firstMin > split.firstMax || split.minLen > split.maxLen) throw new VoiceError(400, '分句最小字数不能大于最大字数');
  return split;
}

function parseInitialHistory(value, memoryTurns) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 60 || value.length % 2 !== 0) {
    throw new VoiceError(400, '续聊记录必须是完整的问答对');
  }
  const history = value.map((message, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    const content = text(message?.content, '续聊文本', role === 'user' ? 2000 : 8000);
    if (message?.role !== role || !content) throw new VoiceError(400, '续聊记录必须是完整的问答对');
    return { role, content };
  });
  if (history.reduce((sum, message) => sum + message.content.length, 0) > 16000) {
    throw new VoiceError(400, '续聊记录太长');
  }
  return memoryTurns ? history.slice(-2 * memoryTurns) : [];
}

export function parseVoiceConfig(body, env = process.env) {
  const mode = body?.mode ?? 'loopback';
  if (!['loopback', 'live'].includes(mode)) throw new VoiceError(400, '语音模式无效');
  const config = { mode, saveAudio: body?.saveAudio === true };
  if (body?.vad) config.vad = {
    confidence: number(body.vad.confidence, 'VAD 概率阈值', .2, .9, .45),
    volume: number(body.vad.volume, 'VAD 音量阈值', 0, 1, .015),
    startMs: number(body.vad.startMs, '开口确认', 100, 800, 280),
    stopMs: number(body.vad.stopMs, '停说确认', 300, 2000, 650),
    bargeInConfirmMs: Math.round(number(body.vad.bargeInConfirmMs, '播放期开口确认', 160, 1200, 320)),
    dynamicVolume: body.vad.dynamicVolume !== false,
    eou: body.vad.eou !== false,
    eouWaitMs: Math.round(number(body.vad.eouWaitMs, '续说等待', 400, 1800, 900)),
    bargeIn: body.vad.bargeIn !== false,
  };
  if (mode === 'loopback') return config;
  const workspace = text(body.workspace, '百炼业务空间 ID', 80);
  if (workspace && !/^[a-z0-9-]+$/.test(workspace)) throw new VoiceError(400, '百炼业务空间 ID 无效');
  const sharedKey = text(body.dashKey, 'DashScope Key', 1024, env.DASHSCOPE_API_KEY || '');
  const asrKey = text(body.asrKey, 'ASR Key', 1024, sharedKey);
  const skipTts = body.skipTts === true;
  const breezeBuffer = body.breezeBuffer ?? 'balanced';
  if (!['fast', 'balanced', 'stable'].includes(breezeBuffer)) throw new VoiceError(400, 'Breeze 播放缓冲档位无效');
  const llmUrl = text(body.llmUrl, 'LLM 地址', 2048, DEFAULT_LLM);
  let llmBase;
  try {
    llmBase = new URL(normalizeEndpoint(llmUrl));
    if (!['https:', 'http:'].includes(llmBase.protocol) || llmBase.username || llmBase.password || llmBase.hash
        || llmBase.search || !llmBase.pathname.endsWith('/chat/completions')) throw new Error();
    llmBase.pathname = llmBase.pathname.slice(0, -'/chat/completions'.length) + '/';
  } catch {
    throw new VoiceError(400, '填写 OpenAI-compatible HTTPS/HTTP 基址，或无查询参数的 /chat/completions 地址');
  }
  const aliyun = isAliyunBailianHost(llmBase.hostname);
  const llmKey = text(body.llmKey, 'LLM Key', 1024, aliyun ? sharedKey : '');
  if (!asrKey || /[\r\n]/.test(asrKey)) throw new VoiceError(400, '请填写有效的 ASR Key');
  if (!llmKey || /[\r\n]/.test(llmKey)) throw new VoiceError(400, '请填写有效的 LLM Key');
  const sttModel = text(body.sttModel, 'ASR 模型', 100, 'paraformer-realtime-v2');
  const qwenAsr = sttModel === QWEN_STREAMING_ASR;
  if (!qwenAsr && !/^paraformer-realtime-v[12]$/.test(sttModel)) throw new VoiceError(400, '请选择 Qwen-Audio 流式或 Paraformer 实时 ASR');
  const languages = text(body.languages, '语言提示', 120).split(/[,，\s]+/).filter(Boolean);
  if (languages.length > 4 || languages.some(lang => !/^[a-z]{2,8}(-[a-zA-Z]{2,8})?$/.test(lang))) {
    throw new VoiceError(400, '语言提示最多四项，例如 zh,en');
  }
  let tts;
  if (!skipTts) {
    const ttsModel = text(body.ttsModel, 'TTS 模型', 100, 'cosyvoice-v3-flash');
    const breeze = body.ttsKind === 'breeze' || body.ttsFamily === 'breeze' || /^breeze-/i.test(ttsModel);
    const ttsKey = text(body.ttsKey, 'TTS Key', 1024, breeze ? '' : sharedKey);
    if (!ttsKey || /[\r\n]/.test(ttsKey)) throw new VoiceError(400, breeze ? '请填写有效的 Breeze TTS Key' : '请填写有效的 TTS Key');
    const rate = number(body.rate, '语速', .5, 2, 1);
    if (breeze) {
      if (!/^breeze-tts-[a-z0-9.-]+$/i.test(ttsModel)) throw new VoiceError(400, '请选择 Breeze TTS 模型');
      const voice = text(body.voice, '音色', 100);
      if (!voice || /\s/.test(voice)) throw new VoiceError(400, '请选择或拉取 Breeze 音色');
      const volumePercent = number(body.volume, '音量', 0, 100, 50);
      const volume = Math.round(Math.min(2, Math.max(.01, volumePercent / 50)) * 100) / 100;
      tts = { provider: 'breeze', model: ttsModel, endpoint: breezeBase(text(body.ttsUrl, 'TTS 地址', 2048)),
        apiKey: ttsKey, voice, sampleRate: BREEZE_RATE, rate, volume,
        instruction: text(body.instruction, '合成指令', 1000),
        guidanceScale: number(body.guidanceScale, 'Breeze 指导强度', 1, 10, 1),
        ...(text(body.languageCode, '语种', 8) ? { languageCode: text(body.languageCode, '语种', 8).toLowerCase() } : {}) };
    } else {
      const qwenAudio = QWEN_AUDIO_TTS.test(ttsModel);
      const voice = text(body.voice, '音色', 100, qwenAudio ? '' : 'longanyang');
      if ((!qwenAudio && !/^cosyvoice-[a-z0-9.-]+$/.test(ttsModel)) || !voice) {
        throw new VoiceError(400, '请填写 Qwen-Audio TTS 或 CosyVoice 的有效模型和音色');
      }
      const sampleRate = number(body.sampleRate, '合成采样率', 8000, 48000, 24000);
      if (![8000, 16000, 22050, 24000, 44100, 48000].includes(sampleRate)) throw new VoiceError(400, '合成采样率无效');
      const wsEndpoint = dashEndpoint(text(body.ttsUrl, 'TTS 地址', 2048), workspace);
      tts = { provider: qwenAudio ? 'qwen_audio' : 'aliyun', model: ttsModel,
        endpoint: qwenAudio ? `https://${new URL(wsEndpoint).host}/api/v1/services/audio/tts/SpeechSynthesizer` : wsEndpoint,
        apiKey: ttsKey, voice, sampleRate, rate,
        pitch: number(body.pitch, '音调', .5, 2, 1), volume: Math.round(number(body.volume, '音量', 0, 100, 50)) };
      if (qwenAudio) {
        tts.instruction = text(body.instruction, '合成指令', 1000).slice(0, 100);
        tts.paramPlacement = body.paramPlacement === 'parameters' ? 'parameters' : 'input';
      }
    }
  }
  const llmModel = text(body.llmModel, 'LLM 模型', 200, 'qwen-plus');
  const thinking = body.thinking;
  const thinkingParams = thinking && typeof thinking === 'object'
    ? buildThinkingParams({ enabled: thinking.enabled === true, style: text(thinking.style, '思考协议', 50, 'auto'),
      effort: text(thinking.effort, '思考强度', 20, 'medium'), budget: number(thinking.budget, '思考预算', 0, 131072, 0) }, llmUrl, llmModel)
    : (aliyun && body.disableThinking === true ? { enable_thinking: false } : {});
  const memoryTurns = Math.floor(number(body.memoryTurns, '历史轮数', 0, 30, 8));
  return {
    ...config, skipTts, breezeBuffer, split: parseSplit(body.split),
    memoryTurns, initialHistory: parseInitialHistory(body.initialHistory, memoryTurns),
    asr: { model: sttModel, endpoint: dashEndpoint(text(body.asrUrl, 'ASR 地址', 2048), workspace), apiKey: asrKey,
      languages, vocabularyId: qwenAsr ? '' : text(body.vocabularyId, '热词表 ID', 128),
      hotWords: qwenAsr ? [...new Set(text(body.hotWords, '热词', 2000).split(/[,，\n]+/).map(word => word.trim()).filter(Boolean))].slice(0, 50) : [],
      timeoutSec: number(body.asrTimeout, 'ASR 超时', 10, 300, 90), fileFallback: body.asrFileFallback !== false },
    llm: { baseUrl: llmBase.toString(), apiKey: llmKey, model: llmModel,
      prompt: text(body.prompt, '系统提示', 8000, '你是语音助手。保持回答简洁、自然，适合直接朗读。'),
      temperature: number(body.temperature, '温度', 0, 2, 0.7),
      maxTokens: Math.floor(number(body.maxTokens, '最大 tokens', 1, 32768, 512)), thinkingParams },
    ...(tts && { tts }),
  };
}

export function createPipecatRuntime({ appDir, logDir, nodePort, env = process.env }) {
  const cwd = join(appDir, 'voice_runtime', 'pipecat');
  const port = Number(env.PIPECAT_PORT || 3222);
  const validPort = Number.isInteger(port) && port >= 1024 && port <= 65535;
  const python = env.PIPECAT_PYTHON || join(cwd, '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const secret = randomUUID();
  const secretBytes = Buffer.from(secret);
  let proc;
  let starting;
  let lastError = '';
  let closed = false;

  async function request(path, { method = 'GET', body, timeout = 2500 } = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'X-Pipecat-Token': secret, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  async function ready() {
    if (!proc) return null;
    try {
      const { status, body } = await request('/health', { timeout: 600 });
      if (status === 200 && proc && body.ready === true) return body; // Token also covers the Windows venv launcher child.
    } catch { /* not ready */ }
    return null;
  }

  function stop() {
    closed = true;
    proc?.stdin.end();
  }

  async function start() {
    if (starting) return starting;
    starting = (async () => {
      if (closed || !validPort) return { ready: false, port, error: 'PIPECAT_PORT 无效或服务正在退出' };
      const current = await ready();
      if (current) return { ...current, runtimeStart: 'warm' };
      const runtimeStart = proc ? 'waiting' : 'cold';
      if (!proc) {
        if (!isAbsolute(python) || !existsSync(python)) {
          return { ready: false, port, error: '未找到独立 Python 环境。请按 README 执行 uv sync，或设置绝对路径 PIPECAT_PYTHON。' };
        }
        if (closed) return { ready: false, port, error: '服务正在退出' };
        lastError = '';
        const child = spawn(python, ['-B', '-u', '-m', 'app', '--port', String(port)], {
          cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...env, PIPECAT_INTERNAL_TOKEN: secret, PIPECAT_LOG_DIR: logDir, PIPECAT_NODE_PORT: String(nodePort ?? '') },
        });
        proc = child;
        child.stdin.on('error', () => {});
        child.stdout.resume();
        // Raw subprocess output can include SDK errors or SDP. Only expose recognized startup diagnostics.
        child.stderr.on('data', chunk => {
          const message = chunk.toString();
          if (/address already in use|10048|EADDRINUSE/i.test(message)) lastError = `端口 ${port} 被占用，请设置 PIPECAT_PORT`;
          if (/ModuleNotFoundError|ImportError/i.test(message)) lastError = 'Python 依赖不可用。请重跑 uv sync --locked。';
        });
        child.on('error', error => { lastError = `Pipecat 进程启动失败（${error.code || 'spawn'}）`; });
        child.on('close', code => {
          if (proc === child) proc = null;
          lastError ||= `Pipecat 进程已退出（${code ?? 'signal'}，端口 ${port}）`;
        });
      }
      for (let until = Date.now() + 15_000; proc && !closed && Date.now() < until;) {
        const health = await ready();
        if (health) return { ...health, runtimeStart };
        await delay(150);
      }
      proc?.stdin.end();
      return { ready: false, port, error: lastError || 'Pipecat runtime 启动超时' };
    })().finally(() => { starting = null; });
    return starting;
  }
  function isInternal(token) {
    if (typeof token !== 'string') return false;
    const supplied = Buffer.from(token);
    return supplied.length === secretBytes.length && timingSafeEqual(supplied, secretBytes);
  }
  return { start, stop, request, isInternal };
}

export function createPipecatRouter(runtime, { transcribeFile } = {}) {
  const router = express.Router();
  const sessions = new Map();
  const loopbacks = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const host = req.get('host') || '';
    const origin = req.get('origin');
    if (!loopbacks.has(req.socket.remoteAddress) || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)
        || (origin && origin !== `${req.protocol}://${host}`) || req.get('sec-fetch-site') === 'cross-site') {
      return res.status(403).json({ error: 'Pipecat 验证接口只接受本机同源请求' });
    }
    next();
  });
  const wrap = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  if (transcribeFile) {
    router.post('/internal/asr-fallback', (req, res, next) => {
      if (!runtime.isInternal?.(req.get('x-pipecat-token')) || req.get('origin')) return res.sendStatus(403);
      next();
    }, express.raw({ type: 'audio/wav', limit: '840kb', inflate: false }), wrap(async (req, res) => {
      const base = `https://${new URL(dashEndpoint(text(req.query.base, 'ASR 地址', 2048), '')).host}`;
      const langs = text(req.query.langs, '语言提示', 120);
      const apiKey = text(req.get('x-api-key'), 'ASR Key', 1024);
      const audio = req.body;
      if (!apiKey || /[\r\n]/.test(apiKey) || !Buffer.isBuffer(audio) || audio.length < 46 || audio.length > 850_000
          || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 16) !== 'WAVEfmt '
          || audio.readUInt32LE(16) !== 16 || audio.readUInt16LE(20) !== 1 || audio.readUInt16LE(22) !== 1
          || audio.readUInt32LE(24) !== 16000 || audio.readUInt16LE(34) !== 16
          || audio.toString('ascii', 36, 40) !== 'data' || audio.readUInt32LE(40) !== audio.length - 44 || audio.length % 2) {
        throw new VoiceError(400, '无效的回退转写音频或凭证');
      }
      const client = new AbortController();
      res.once('close', () => { if (!res.writableEnded) client.abort(); });
      const signal = AbortSignal.any([client.signal, AbortSignal.timeout(11_000)]);
      try {
        const result = await transcribeFile({ base, langs, apiKey, audio, signal });
        if (!res.destroyed) res.json({ text: String(result.text || '').slice(0, 16000) });
      } catch {
        if (!res.destroyed) res.status(signal.aborted ? 504 : 502).json({ error: 'asr_fallback_failed' });
      }
    }));
  }
  router.use(express.json({ limit: '96kb', inflate: false }));

  async function end(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    session.config = null;
    // An in-flight offer may create the peer after this HTTP request arrives.
    await session.offer?.catch(() => {});
    if (session.offered) await runtime.request(`/api/sessions/${id}/end`, { method: 'POST' }).catch(() => {});
  }

  router.get('/health', wrap(async (req, res) => {
    const { sessionIds, ...health } = await runtime.start();
    res.json(health);
  }));
  router.post('/sessions', wrap(async (req, res) => {
    const config = parseVoiceConfig(req.body);
    const health = await runtime.start();
    if (!health.ready) throw new VoiceError(503, health.error);
    for (const [id, session] of sessions) {
      if (session.pcId && Date.now() - session.offeredAt > 2000 && !health.sessionIds?.includes(id)) void end(id);
    }
    if (sessions.size >= MAX_SESSIONS) throw new VoiceError(429, '会话数已达上限，请先结束现有会话');
    const id = randomUUID();
    const timer = setTimeout(() => void end(id), PENDING_TTL).unref();
    sessions.set(id, { config, timer });
    res.status(201).json({ sessionId: id, mode: config.mode, asrMode: config.mode === 'live' ? 'streaming' : 'loopback',
      runtimeStart: health.runtimeStart });
  }));
  router.post('/sessions/:id/offer', wrap(async (req, res) => {
    const { id } = req.params;
    const session = sessions.get(id);
    if (!session) throw new VoiceError(404, '会话不存在或已过期');
    if (session.offered) throw new VoiceError(409, '会话已提交 offer，请重新连接');
    const { sdp, type } = req.body || {};
    if (type !== 'offer' || typeof sdp !== 'string' || sdp.length > 64_000 || !sdp.startsWith('v=0') || !/^m=audio /m.test(sdp)) {
      throw new VoiceError(400, '音频 SDP offer 无效');
    }
    session.offered = true;
    session.offeredAt = Date.now();
    session.offer = runtime.request('/api/offer', {
      method: 'POST', body: { sdp, type, request_data: { id, config: session.config } }, timeout: 12_000,
    });
    session.config = null;
    try {
      const { status, body } = await session.offer;
      if (status !== 200 || !body.pc_id) throw new VoiceError(status === 200 ? 502 : status, 'Pipecat 拒绝音频 offer');
      if (!sessions.has(id)) throw new VoiceError(410, '会话已结束');
      session.pcId = body.pc_id;
      clearTimeout(session.timer);
      session.timer = setTimeout(() => void end(id), SESSION_TTL).unref();
      res.json({ sdp: body.sdp, type: body.type, pc_id: body.pc_id });
    } catch (error) {
      void end(id);
      throw error;
    }
  }));
  router.patch('/sessions/:id/offer', wrap(async (req, res) => {
    const { id } = req.params;
    const session = sessions.get(id);
    if (!session?.pcId) throw new VoiceError(404, '没有可更新的会话');
    const { pc_id, candidates } = req.body || {};
    if (pc_id !== session.pcId || !Array.isArray(candidates) || candidates.length < 1 || candidates.length > 32) {
      throw new VoiceError(400, 'ICE 更新与当前会话不匹配');
    }
    const clean = candidates.map(c => {
      if (typeof c?.candidate !== 'string' || c.candidate.length > 1024 ||
          !Number.isInteger(c.sdp_mline_index) || c.sdp_mline_index < 0 || c.sdp_mline_index > 8 ||
          typeof c.sdp_mid !== 'string' || c.sdp_mid.length > 16) throw new VoiceError(400, 'ICE candidate 无效');
      return { candidate: c.candidate, sdp_mid: c.sdp_mid, sdp_mline_index: c.sdp_mline_index };
    });
    const { status } = await runtime.request('/api/offer', { method: 'PATCH', body: { pc_id, candidates: clean } });
    if (status !== 200) throw new VoiceError(status, 'Pipecat 拒绝 ICE 更新');
    res.json({ ok: true });
  }));
  router.post('/sessions/:id/end', wrap(async (req, res) => {
    await end(req.params.id);
    res.json({ ok: true });
  }));
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof VoiceError) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: '信令或配置请求超限' });
    if (error.status === 400 || error.status === 415) return res.status(error.status).json({ error: '配置或信令请求格式无效' });
    const timeout = error.name === 'TimeoutError';
    res.status(timeout ? 504 : 502).json({ error: timeout ? 'Pipecat 信令超时' : 'Pipecat runtime 请求失败' });
  });
  return router;
}
