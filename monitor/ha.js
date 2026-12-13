/**
 * 服务高可用（HA）路由。
 *
 * 对外的形态是一个 OpenAI 兼容的「虚拟模型」：
 *   base_url = http://<host>:3210/v1
 *   model    = ha_services.public_model
 *
 * 内部由多个真实渠道成员组成，按策略选出候选顺序，逐级尝试：
 * - 监控探测判定 down 的成员直接跳过（一次主动探测失败也会临时熔断，见 onProbe）；
 * - 运行时连续失败会打开成员级熔断，冷却期内不再使用；
 * - 只有所有成员都不可用才返回 503，并把每一次尝试写进 ha_attempts。
 *
 * 日志口径：
 * - ha_requests 一次外部调用一行（source=proxy/test）；
 * - ha_attempts 调用链的每一步（ok / failed / skipped + 原因）；
 * - ha_events  故障、临时熔断、恢复、失败转移、全部失败。
 */
import express from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { decrypt, encrypt } from './crypto.js';
import {
  buildChatEndpoint,
  buildHeaders,
  classifyHttp,
  classifyNetworkError,
  detectProvider
} from './probe.js';

const STRATEGIES = new Set(['ordered', 'round_robin', 'weighted', 'fastest']);
const MAX_MEMBERS = 20;
/** 这些错误再重试同一成员意义不大，直接打开熔断 */
const PERMANENT_ERRORS = new Set(['auth', 'quota', 'model_not_found', 'not_found', 'bad_thinking_param', 'unsupported_provider']);
/** 值得触发一次主动探测的错误；400 之类通常是请求本身的问题，不必打扰监控 */
const PROBE_WORTHY = new Set(['network', 'timeout', 'tls', 'server', 'http']);

export class HaInputError extends Error {}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 'true' || value === 1 || value === '1';
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest();
}

/** 定长比较，避免 token 前后缀被计时攻击猜出来 */
function safeEqual(a, b) {
  try {
    return timingSafeEqual(sha256(a), sha256(b));
  } catch {
    return false;
  }
}

function tokenOf(req) {
  const header = String(req.headers.authorization || '');
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  const apiKey = String(req.headers['x-api-key'] || '').trim();
  return apiKey || '';
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.socket && req.socket.remoteAddress || '');
}

function previewOf(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : [];
  const last = [...messages].reverse().find((m) => m && m.role === 'user');
  if (!last) return '';
  let text = '';
  if (typeof last.content === 'string') text = last.content;
  else if (Array.isArray(last.content)) {
    text = last.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join(' ');
  }
  return text.replace(/\s+/g, ' ').slice(0, 160);
}

function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = Math.round(n / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${sec % 60 ? `${sec % 60}s` : ''}`;
  const hour = Math.floor(min / 60);
  return `${hour}h${min % 60 ? `${min % 60}m` : ''}`;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function upstreamErrorText(json) {
  const err = json && json.error;
  if (!err) return '';
  if (typeof err === 'string') return err;
  return String(err.message || err.msg || err.code || JSON.stringify(err)).slice(0, 400);
}

function maskToken(token) {
  const s = String(token || '');
  if (!s) return '';
  if (s.length <= 10) return '******';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function newToken() {
  return 'sk-ha-' + randomBytes(24).toString('base64url');
}

function requestId() {
  return 'ha_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex');
}

function sendOpenAiError(res, status, message, type = 'ha_error', extra = {}) {
  if (res.headersSent) {
    try { res.end(); } catch { /* 已断开 */ }
    return;
  }
  res.status(status).json({
    error: { message, type, param: null, code: type },
    ...extra
  });
}

function timeoutSignal(timeoutMs, clientSignal) {
  const timer = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 120000));
  if (!clientSignal) return timer;
  try { return AbortSignal.any([clientSignal, timer]); } catch { return timer; }
}

async function readAll(res) {
  const started = Date.now();
  if (!res.body) {
    const text = await res.text();
    return { text, ttftMs: null, bytes: Buffer.byteLength(text) };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let bytes = 0;
  let firstAt = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.length) continue;
    if (firstAt == null) firstAt = Date.now();
    const buf = Buffer.from(value);
    chunks.push(buf);
    bytes += buf.length;
  }
  return {
    text: Buffer.concat(chunks).toString('utf8'),
    ttftMs: firstAt == null ? null : firstAt - started,
    bytes
  };
}

/** 从 SSE 事件里挖出上游错误文案（没有 error 就返回空串） */
function streamEventError(json) {
  if (!json || typeof json !== 'object') return '';
  const err = json.error;
  if (!err) return '';
  if (typeof err === 'string') return err;
  return String(err.message || err.msg || err.code || JSON.stringify(err)).slice(0, 400);
}

/** 这个 delta/message 里有没有真东西（角色声明不算内容） */
function hasPayloadText(part) {
  if (!part || typeof part !== 'object') return false;
  const candidates = [part.content, part.reasoning_content, part.reasoning, part.text];
  for (const value of candidates) {
    if (typeof value === 'string' && value.length) return true;
    if (Array.isArray(value) && value.some((v) => v && (v.text || v.content))) return true;
  }
  // 部分中转站把正文塞进 tool_calls / function_call
  if (Array.isArray(part.tool_calls) && part.tool_calls.length) return true;
  if (part.function_call && typeof part.function_call === 'object') return true;
  if (part.message && typeof part.message === 'object' && hasPayloadText(part.message)) return true;
  return false;
}

/**
 * 判断一个 SSE data 载荷是不是「第一条有效模型响应」。
 *
 * 只认真正的内容事件：心跳（`: ping`）、空 data 行、`delta:{}`、
 * `delta:{role:'assistant'}` 这类开局帧都不算 —— 中转站常常先发几十拍心跳，
 * 或者先回一个只有 role 的帧再去调上游，此时判定「首包成功」会把
 * 后面才到的 error 变成既成事实，用户只能拿到半截回答。
 */
function isFirstPacketContent(json) {
  if (!json || typeof json !== 'object') return false;
  if (streamEventError(json)) return false;
  if (json.object === 'error' || json.type === 'error') return false;
  // Anthropic 原生事件：content_block_delta 里才有正文/思考正文
  const part = json.delta && typeof json.delta === 'object' ? json.delta : null;
  if (json.type === 'content_block_delta' && hasPayloadText(part)) return true;
  if (json.type === 'content_block_start' && json.content_block && hasPayloadText(json.content_block)) return true;
  if (json.type === 'message_delta' && json.delta && json.delta.stop_reason) return true;

  const choices = Array.isArray(json.choices) ? json.choices : null;
  if (!choices || !choices.length) return false;
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue;
    if (choice.finish_reason) return true;
    if (hasPayloadText(choice.delta)) return true;
    if (hasPayloadText(choice.message)) return true;
    if (typeof choice.text === 'string' && choice.text.length) return true;
  }
  return false;
}

/**
 * 首包扫描窗口：把上游的前几块字节累积起来，直到出现第一条有效内容事件。
 *
 * 只看第一块是不够的：`: keepalive` 心跳、被 TCP 切开的半个事件、
 * 只有 role 的开局帧都可能出现在最前面，而真正的 error 紧随其后。
 * 这里同时保留「已读字节」和客户端能不能用的结论，调用方据此决定
 * 是继续转发（成功）还是换成员（失败）。
 */
class FirstPacketScanner {
  constructor() {
    this.chunks = [];
    this.pending = '';
    this.error = '';
    this.ready = false;
    // 用流式解码器而不是每块 Buffer.toString('utf8')：一个中文字符正好被 TCP
    // 切在两个 chunk 里时，逐块解码会各自得到 U+FFFD，拼出来的 JSON 就永远是坏的。
    this.decoder = new TextDecoder('utf-8');
  }

  get byteLength() {
    return this.chunks.reduce((n, buf) => n + buf.length, 0);
  }

  /** 已读字节原样吐给客户端（含心跳，SSE 的 keepalive 语义要保住） */
  buffer() {
    return Buffer.concat(this.chunks);
  }

  /** 喂一块字节；返回是否已经得出结论（成功或抓到 error） */
  push(value) {
    if (!value || !value.length) return this.ready;
    const buf = Buffer.from(value);
    this.chunks.push(buf);
    this.pending += this.decoder.decode(buf, { stream: true });
    this.scan();
    return this.ready;
  }

  /** 上游在首包之前就把流关了：把解码器里残留的半截字符吐出来再判断一次 */
  flush() {
    if (this.ready) return this.ready;
    const tail = this.decoder.decode();
    if (tail) {
      this.pending += tail;
      this.scan();
    }
    // 最后一帧没有换行结尾（有的站在结束前才发完整事件）
    if (!this.ready) {
      const line = this.pending.trim();
      this.pending = '';
      if (line && !line.startsWith(':')) {
        const payload = line.startsWith('data:') ? line.slice(5).trim() : (line.startsWith('{') ? line : '');
        if (payload && payload !== '[DONE]') {
          const json = safeJson(payload);
          if (json) {
            const error = streamEventError(json);
            if (error || json.object === 'error' || json.type === 'error') {
              this.error = error || '上游在 SSE 首包阶段返回了 error';
              this.ready = true;
            } else if (isFirstPacketContent(json)) {
              this.ready = true;
            }
          }
        }
      }
    }
    return this.ready;
  }

  scan() {
    if (this.ready) return;
    let idx;
    while ((idx = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, idx).replace(/\r$/, '');
      this.pending = this.pending.slice(idx + 1);
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(':')) continue; // 空行 / 注释心跳
      let payload;
      if (trimmed.startsWith('data:')) payload = trimmed.slice(5).trim();
      else if (trimmed.startsWith('{')) payload = trimmed; // 有的站直接吐裸 JSON
      else continue; // event: / id: / retry: 等字段不影响结论
      if (!payload || payload === '[DONE]') continue;
      const json = safeJson(payload);
      if (!json) continue; // 半截帧：等下一块拼完整再判断
      const error = streamEventError(json);
      if (error || json.object === 'error' || json.type === 'error') {
        this.error = error || '上游在 SSE 首包阶段返回了 error';
        this.ready = true;
        return;
      }
      if (isFirstPacketContent(json)) {
        this.ready = true;
        return;
      }
    }
    // 流里没有换行就直接给了一整包 JSON（少数中转站这么干）
    const inline = this.pending.trim();
    if (inline.startsWith('{')) {
      const json = safeJson(inline);
      if (json) {
        const error = streamEventError(json);
        if (error) {
          this.error = error;
          this.ready = true;
          return;
        }
        if (isFirstPacketContent(json)) this.ready = true;
      }
    }
  }
}

/**
 * 首包预算占总超时的比例。
 *
 * 取 0.8 而不是更小，是因为实测有渠道（gemini 类）要 62s 才吐第一个字，
 * 而服务默认超时 120s；预算砍到一半会把「慢但能用」记成失败。
 * 同时留 20% 余量给真正的正文传输，且只发心跳不出字的流不会再挂到客户端超时。
 */
const FIRST_PACKET_BUDGET_RATIO = 0.8;
/** 首包等待和 reader.read() 竞速用的哨兵值（Promise.race 需要可区分的抬头） */
const TIMEOUT_MARK = Symbol('first-packet-timeout');

const HOUR_MS = 3600_000;
const DAY_MS = 86400_000;

/** 把按小时聚合的稀疏行补齐成固定 24 个桶，前端可以直接画热力图 */
function seriesFrom(rows, start, hours = 24) {
  const map = new Map((rows || []).map((r) => [Number(r.bucket), r]));
  const out = [];
  for (let i = 0; i < hours; i++) {
    const ts = start + i * HOUR_MS;
    const r = map.get(ts);
    out.push({
      ts,
      total: r ? Number(r.total) || 0 : 0,
      // rated：可用率分母（口径见 ha-store.hourlyAll），前端只拿它算百分比
      rated: r ? Number(r.rated ?? r.total) || 0 : 0,
      ok: r ? Number(r.ok) || 0 : 0,
      // failed 与 interrupted 分开：和服务顶部的「失败 N / 中断 N」同一口径，
      // 恒等式 ok + failed + interrupted + aborted = total
      failed: r ? Number(r.failed) || 0 : 0,
      interrupted: r ? Number(r.interrupted) || 0 : 0,
      aborted: r ? Number(r.aborted) || 0 : 0,
      failover: r ? Number(r.failover) || 0 : 0,
      avgTtft: r && r.avg_ttft != null ? Math.round(Number(r.avg_ttft)) : null,
      avgMs: r && r.avg_ms != null ? Math.round(Number(r.avg_ms)) : null
    });
  }
  return out;
}

/**
 * 可用率：分母用 rated（已扣掉客户端主动取消的请求）。
 *
 * interrupted（首包后断流）留在分母里且不算 ok，所以「只收到半截回答」会
 * 直接拉低可用率 —— 这正是我们希望页面反映的。
 */
function availabilityOf(series) {
  let total = 0;
  let ok = 0;
  for (const b of series || []) {
    total += b.rated == null ? (b.total || 0) : b.rated;
    ok += b.ok || 0;
  }
  return total ? Math.round((ok / total) * 1000) / 10 : null;
}

/**
 * 高可用就绪度：不是「现在有没有坏」，而是「这套渠道组合能不能扛住单点故障」。
 * 七项检查覆盖 成员数量 / 渠道分散 / 厂商分散 / 当前备用 / 监控覆盖 / 演练 / 真实流量。
 */
function readinessOf(service, members, insight) {
  const live = members.filter((m) => m.enabled && m.targetEnabled && m.channelEnabled);
  const usable = live.filter((m) => m.state === 'up' || m.state === 'unknown' || m.state === 'recovering');
  const channels = new Set(live.map((m) => m.channelId)).size;
  const providers = new Set(live.map((m) => m.provider || 'unknown')).size;
  const probed = live.length > 0 && live.every((m) => m.lastProbeAt && !m.probeStale);
  const drilled = !!(insight && insight.drill && insight.drill.lastOkAt);
  const traffic = !!(insight && insight.series && insight.series.some((b) => b.total > 0));

  const checks = [
    {
      key: 'members', ok: live.length >= 2, weight: 18,
      label: `${live.length} 个路由成员`,
      need: '至少配置 2 个路由成员'
    },
    {
      key: 'channels', ok: channels >= 2, weight: 16,
      label: `分布在 ${channels} 个渠道`,
      need: '成员应分散在 2 个以上渠道'
    },
    {
      key: 'providers', ok: providers >= 2, weight: 14,
      label: `${providers} 个服务商`,
      need: '建议跨服务商，避免同一家整体故障'
    },
    {
      key: 'usable', ok: usable.length >= 2, weight: 16,
      label: `当前 ${usable.length} 个可用`,
      need: '除主用外至少保留 1 个可用备用'
    },
    {
      key: 'probe', ok: probed, weight: 12,
      label: probed ? '探测覆盖完整' : '探测覆盖不足',
      need: '所有成员都要被渠道监控持续探测'
    },
    {
      key: 'drill', ok: drilled, weight: 12,
      label: drilled ? '已完成转移演练' : '未完成转移演练',
      need: '近 7 天跑一次自测并模拟主用故障'
    },
    {
      key: 'traffic', ok: traffic, weight: 12,
      label: traffic ? '24h 有真实流量' : '24h 无真实流量',
      need: '接入真实流量后才能验证切换'
    }
  ];
  const score = checks.reduce((n, c) => n + (c.ok ? c.weight : 0), 0);
  const grade = score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 50 ? 'C' : 'D';
  return {
    score,
    grade,
    checks,
    gaps: checks.filter((c) => !c.ok),
    enabled: !!service.enabled
  };
}

function writeChunk(res, buf) {
  if (res.writableEnded || res.destroyed) return Promise.reject(new Error('客户端已断开'));
  if (res.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('客户端已断开')); };
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
}

export function createHaRouter({ store, haStore, scheduler, broadcast = () => {}, logger = console }) {
  const rrCursor = new Map();
  const probeThrottle = new Map();
  const eventThrottle = new Map();
  const allFailThrottle = new Map();

  /* ---------------- 视图 ---------------- */

  function memberView(row) {
    const now = Date.now();
    const coolingUntil = Number(row.ejected_until) || 0;
    // 路由用 HA 自己观察到的状态：首次 L3 探测成功即可恢复（监控要连续成功 N 次），
    // 否则会出现「已经记了恢复事件，但下一条请求还在跳过」的矛盾。
    const observed = row.member_probe_state || row.probe_state || 'unknown';
    let state = observed;
    if (!row.enabled || !row.target_enabled || !row.channel_enabled) state = 'disabled';
    else if (coolingUntil > now) state = 'cooldown';
    else if (observed === 'down') state = 'down';
    else if (observed === 'degraded') state = 'degraded';

    const errorKind = state === 'down' || state === 'degraded'
      ? (row.probe_error_kind || row.member_error_kind || null)
      : (state === 'cooldown' ? row.member_error_kind : null);
    const errorMsg = state === 'down' || state === 'degraded'
      ? (row.probe_error_msg || row.member_error_msg || '')
      : (state === 'cooldown' ? row.member_error_msg || '' : '');
    const lastOk = Math.max(Number(row.member_last_ok) || 0, Number(row.probe_last_ok) || 0) || null;

    return {
      id: row.id,
      targetId: row.target_id,
      channelId: row.channel_id,
      channel: row.channel_name,
      model: row.model,
      baseUrl: row.base_url,
      provider: row.provider,
      group: row.group_name,
      priority: Number(row.priority) || 0,
      weight: Number(row.weight) || 1,
      enabled: !!row.enabled,
      targetEnabled: !!row.target_enabled,
      channelEnabled: !!row.channel_enabled,
      probeState: row.probe_state || 'unknown',
      observedState: observed,
      state,
      score: Number(row.score) || 0,
      lastProbeAt: row.last_probe_at || null,
      lastOkAt: lastOk,
      lastTtft: row.probe_ttft || null,
      lastLatencyMs: row.last_latency_ms ?? null,
      intervalSec: Number(row.interval_sec) || 300,
      probeAgeMs: row.last_probe_at ? now - Number(row.last_probe_at) : null,
      probeStale: !row.last_probe_at
        || now - Number(row.last_probe_at) > Math.max(120_000, (Number(row.interval_sec) || 300) * 2000),
      lastErrorKind: errorKind,
      lastErrorMsg: errorMsg,
      ejectedUntil: coolingUntil > now ? coolingUntil : null,
      cooldownLeftMs: coolingUntil > now ? coolingUntil - now : 0,
      downSince: row.down_since || null,
      consecutiveFail: Number(row.consecutive_fail) || 0
    };
  }

  function emptyInsight(start) {
    return {
      series: seriesFrom([], start),
      members: new Map(),
      events: new Map(),
      counts: new Map(),
      drill: null
    };
  }

  /**
   * 一次取回所有服务的中控台附加数据（小时桶、成员承接、事件时间、演练记录），
   * 避免在服务列表里对每个服务各查一遍。
   */
  function buildInsights(serviceIds = null) {
    const now = Date.now();
    const start = Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
    const only = serviceIds ? new Set(serviceIds.map(String)) : null;
    const map = new Map();
    const ensure = (id) => {
      const key = String(id || '');
      if (only && !only.has(key)) return null;
      if (!map.has(key)) map.set(key, emptyInsight(start));
      return map.get(key);
    };
    if (only) for (const id of only) ensure(id);

    const buckets = new Map();
    for (const row of haStore.hourlyAll(start)) {
      const id = String(row.service_id || '');
      if (!ensure(id)) continue;
      if (!buckets.has(id)) buckets.set(id, []);
      buckets.get(id).push(row);
    }
    for (const [id, rows] of buckets) map.get(id).series = seriesFrom(rows, start);

    for (const row of haStore.memberStatsAll(start)) {
      const insight = ensure(String(row.service_id || ''));
      if (!insight) continue;
      insight.members.set(String(row.member_id), {
        total: Number(row.total) || 0,
        ok: Number(row.ok) || 0,
        failed: Number(row.failed) || 0,
        interrupted: Number(row.interrupted) || 0,
        avgTtft: row.avg_ttft == null ? null : Math.round(Number(row.avg_ttft)),
        avgMs: row.avg_ms == null ? null : Math.round(Number(row.avg_ms))
      });
    }
    for (const row of haStore.eventRecency(now - 30 * DAY_MS)) {
      const insight = ensure(String(row.service_id || ''));
      if (!insight) continue;
      insight.events.set(row.type, { ts: Number(row.ts) || null, n: Number(row.n) || 0 });
    }
    for (const row of haStore.eventCounts(now - 24 * HOUR_MS)) {
      const insight = ensure(String(row.service_id || ''));
      if (!insight) continue;
      insight.counts.set(row.type, Number(row.n) || 0);
    }
    for (const row of haStore.drillStats(now - 7 * DAY_MS)) {
      const insight = ensure(String(row.service_id || ''));
      if (!insight) continue;
      insight.drill = {
        total: Number(row.total) || 0,
        lastAt: row.last_at ? Number(row.last_at) : null,
        lastOkAt: row.last_ok_at ? Number(row.last_ok_at) : null
      };
    }
    return map;
  }

  function serviceView(row, insight = null) {
    const data = insight
      || buildInsights([row.id]).get(row.id)
      || emptyInsight(Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 23 * HOUR_MS);
    const members = haStore.listMembers(row.id).map((m) => {
      const view = memberView(m);
      const stat = data.members.get(m.id);
      // 成员成功率分母已排除 skipped / 客户端取消（见 memberStatsAll），所以
      // ok + failed + interrupted = total，成功率与上面的数字对得上。
      view.stats24h = stat
        ? {
          ...stat,
          successRate: stat.total ? Math.round((stat.ok / stat.total) * 1000) / 10 : null
        }
        : { total: 0, ok: 0, failed: 0, interrupted: 0, avgTtft: null, avgMs: null, successRate: null };
      return view;
    });
    const live = members.filter((m) => m.enabled && m.targetEnabled && m.channelEnabled);
    const usable = live.filter((m) => m.state !== 'down' && m.state !== 'cooldown');
    let status = 'healthy';
    if (!row.enabled) status = 'paused';
    else if (!live.length) status = 'empty';
    else if (!usable.length) status = 'down';
    else if (live.every((m) => m.state === 'unknown')) status = 'unknown';
    else if (usable.length < live.length || live.some((m) => m.state === 'down' || m.state === 'degraded' || m.state === 'recovering')) status = 'degraded';

    const eventAt = (types) => {
      let best = null;
      for (const type of types) {
        const item = data.events.get(type);
        if (item && item.ts && (!best || item.ts > best)) best = item.ts;
      }
      return best;
    };
    const countOf = (...types) => types.reduce((n, type) => n + (data.counts.get(type) || 0), 0);

    const token = decrypt(row.token_enc);
    return {
      id: row.id,
      name: row.name,
      publicModel: row.public_model,
      strategy: row.strategy,
      enabled: !!row.enabled,
      requireToken: !!row.require_token,
      hasToken: !!token,
      tokenMasked: maskToken(token),
      timeoutMs: Number(row.timeout_ms) || 120000,
      cooldownSec: Number(row.cooldown_sec) || 0,
      skipDown: !!row.skip_down,
      notes: row.notes || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status,
      members,
      stats: haStore.stats(row.id, Date.now() - 24 * HOUR_MS),
      series: data.series,
      availability: availabilityOf(data.series),
      readiness: readinessOf(row, members, data),
      drill: data.drill,
      recent: {
        failoverAt: eventAt(['failover']),
        recoverAt: eventAt(['member_recover']),
        failAt: eventAt(['member_down', 'runtime_eject', 'all_failed']),
        allFailedAt: eventAt(['all_failed'])
      },
      counts24h: {
        failover: countOf('failover'),
        recover: countOf('member_recover'),
        down: countOf('member_down', 'runtime_eject', 'member_probe_fail'),
        allFailed: countOf('all_failed')
      },
      liveMembers: live.length,
      usableMembers: usable.length,
      channels: new Set(live.map((m) => m.channelId)).size,
      providers: new Set(live.map((m) => m.provider || 'unknown')).size
    };
  }

  function eventView(row) {
    return {
      id: row.id,
      ts: row.ts,
      serviceId: row.service_id,
      memberId: row.member_id,
      targetId: row.target_id,
      type: row.type,
      channel: row.channel_name,
      model: row.model,
      detail: row.detail,
      fromState: row.from_state,
      toState: row.to_state,
      requestId: row.request_id
    };
  }

  function requestView(row) {
    if (!row) return null;
    return {
      id: row.id,
      ts: row.ts,
      serviceId: row.service_id,
      serviceName: row.service_name,
      publicModel: row.public_model,
      source: row.source,
      stream: !!row.stream,
      status: row.status,
      winner: row.winner_label || '',
      winnerMemberId: row.winner_member_id || null,
      winnerTargetId: row.winner_target_id || null,
      attempts: Number(row.attempts) || 0,
      failures: Number(row.failures) || 0,
      skipped: Number(row.skipped) || 0,
      ttftMs: row.ttft_ms ?? null,
      totalMs: row.total_ms ?? null,
      httpStatus: row.http_status ?? null,
      errorKind: row.error_kind || null,
      errorMsg: row.error_msg || '',
      preview: row.preview || '',
      clientIp: row.client_ip || ''
    };
  }

  function attemptView(row) {
    return {
      seq: Number(row.seq) || 0,
      memberId: row.member_id || null,
      targetId: row.target_id || null,
      channel: row.channel_name || '',
      model: row.model || '',
      baseUrl: row.base_url || '',
      status: row.status,
      reason: row.reason || null,
      httpStatus: row.http_status ?? null,
      errorMsg: row.error_msg || '',
      ttftMs: row.ttft_ms ?? null,
      totalMs: row.total_ms ?? null,
      bytes: Number(row.bytes) || 0,
      ts: row.ts
    };
  }

  function targetOptions() {
    return store.listCards().map((row) => ({
      id: row.id,
      channelId: row.channel_id,
      channel: row.channel_name,
      model: row.model,
      group: row.group_name,
      provider: row.provider || 'unknown',
      baseUrl: row.base_url,
      state: row.state || 'unknown',
      enabled: !!row.enabled && !!row.channel_enabled,
      intervalSec: row.interval_sec
    }));
  }

  /**
   * 「已有渠道能不能组成高可用」：把监控里同名的渠道模型按型号分组，
   * 只推荐 ≥2 个渠道、且还没被现有服务占用的组合。
   */
  function composeSuggestions(services) {
    const usedModels = new Set(services.map((s) => String(s.publicModel || '').trim().toLowerCase()));
    const usedTargets = new Set(services.flatMap((s) => s.members.map((m) => m.targetId)));
    const groups = new Map();
    for (const t of targetOptions()) {
      if (!t.enabled) continue;
      const key = String(t.model || '').trim().toLowerCase();
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(t);
    }
    const out = [];
    for (const [key, list] of groups) {
      if (usedModels.has(key)) continue;
      const channels = new Set(list.map((t) => t.channelId)).size;
      if (list.length < 2 || channels < 2) continue;
      if (list.every((t) => usedTargets.has(t.id))) continue;
      const providers = new Set(list.map((t) => t.provider || 'unknown')).size;
      const up = list.filter((t) => t.state === 'up' || t.state === 'unknown').length;
      let score = 40;
      score += list.length >= 3 ? 15 : 10;
      score += channels >= 3 ? 20 : 15;
      if (providers >= 2) score += 15;
      score += Math.round((up / list.length) * 10);
      out.push({
        model: list[0].model,
        score: Math.min(100, score),
        count: list.length,
        channels,
        providers,
        up,
        targets: list.map((t) => ({
          id: t.id,
          channelId: t.channelId,
          channel: t.channel,
          model: t.model,
          state: t.state
        }))
      });
    }
    return out.sort((a, b) => b.score - a.score || b.channels - a.channels).slice(0, 6);
  }

  function overview() {
    const rows = haStore.listServices();
    const insights = buildInsights(rows.map((r) => r.id));
    const services = rows.map((r) => serviceView(r, insights.get(r.id)));
    const now = Date.now();
    const start = Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
    // 全局小时桶要把各服务相加：hourlyAll 是「服务 × 小时」，直接 seriesFrom 会被同小时覆盖
    const series = Array.from({ length: 24 }, (_, i) => ({
      ts: start + i * HOUR_MS,
      total: 0, rated: 0, ok: 0, failed: 0, interrupted: 0, aborted: 0, failover: 0,
      avgTtft: null, avgMs: null
    }));
    for (const service of services) {
      (service.series || []).forEach((bucket, i) => {
        const target = series[i];
        if (!target) return;
        target.total += bucket.total;
        target.rated += bucket.rated == null ? bucket.total : bucket.rated;
        target.ok += bucket.ok;
        target.failed += bucket.failed;
        target.interrupted += bucket.interrupted || 0;
        target.aborted += bucket.aborted || 0;
        target.failover += bucket.failover;
      });
    }
    const stats = haStore.stats(null, now - 24 * HOUR_MS);
    const allMembers = services.flatMap((s) => s.members);
    const summary = {
      services: services.length,
      healthy: services.filter((s) => s.status === 'healthy').length,
      degraded: services.filter((s) => s.status === 'degraded').length,
      down: services.filter((s) => s.status === 'down').length,
      paused: services.filter((s) => s.status === 'paused').length,
      empty: services.filter((s) => s.status === 'empty').length,
      unknown: services.filter((s) => s.status === 'unknown').length,
      ...stats,
      members: allMembers.length,
      membersDown: allMembers.filter((m) => m.state === 'down').length,
      membersCooling: allMembers.filter((m) => m.state === 'cooldown').length,
      readinessAvg: services.length
        ? Math.round(services.reduce((n, s) => n + s.readiness.score, 0) / services.length)
        : null,
      recover24h: services.reduce((n, s) => n + s.counts24h.recover, 0),
      drillOk: services.filter((s) => s.drill && s.drill.lastOkAt).length
    };
    const events = haStore.listEvents({ hours: 72, limit: 40 }).map(eventView);
    return {
      services,
      summary,
      events,
      targets: targetOptions(),
      series,
      suggestions: composeSuggestions(services),
      generatedAt: now
    };
  }

  /** 服务诊断抽屉：服务详情 + 近 7 天事件 + 最近调用链 */
  function serviceDetail(id) {
    const row = haStore.getService(id);
    if (!row) throw new HaInputError('服务不存在');
    const service = serviceView(row);
    const events = haStore.listEvents({ serviceId: id, hours: 7 * 24, limit: 30 }).map(eventView);
    const requests = haStore.listRequests({ serviceId: id, hours: 7 * 24, limit: 10 });
    const chains = new Map();
    for (const a of haStore.attemptSummaries(requests.map((r) => r.id))) {
      if (!chains.has(a.request_id)) chains.set(a.request_id, []);
      chains.get(a.request_id).push(attemptView(a));
    }
    return {
      service,
      events,
      requests: requests.map((r) => ({ ...requestView(r), chain: chains.get(r.id) || [] }))
    };
  }

  /* ---------------- 校验 ---------------- */

  function sanitizeService(payload, current = null) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const publicModel = String(p.publicModel ?? current?.public_model ?? '').trim();
    if (!publicModel) throw new HaInputError('对外模型名不能为空');
    if (publicModel.length > 120) throw new HaInputError('对外模型名不能超过 120 个字符');
    if (/[\u0000-\u001f\u007f]/.test(publicModel)) throw new HaInputError('对外模型名不能包含控制字符');
    const name = String(p.name ?? current?.name ?? publicModel).trim().slice(0, 80) || publicModel;
    const strategy = String(p.strategy ?? current?.strategy ?? 'ordered');
    if (!STRATEGIES.has(strategy)) throw new HaInputError(`不支持的调度策略：${strategy}`);
    return {
      name,
      publicModel,
      strategy,
      enabled: toBool(p.enabled, current ? !!current.enabled : true),
      requireToken: toBool(p.requireToken, current ? !!current.require_token : true),
      timeoutMs: clampInt(p.timeoutMs ?? current?.timeout_ms, 3000, 600000, 120000),
      cooldownSec: clampInt(p.cooldownSec ?? current?.cooldown_sec, 0, 3600, 60),
      skipDown: toBool(p.skipDown, current ? !!current.skip_down : true),
      notes: String(p.notes ?? current?.notes ?? '').slice(0, 500)
    };
  }

  function sanitizeMembers(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw.slice(0, MAX_MEMBERS)) {
      const targetId = String(item && (item.targetId || item.id) || '').trim();
      if (!targetId) throw new HaInputError('成员缺少 targetId');
      const target = store.getTarget(targetId);
      if (!target) throw new HaInputError(`模型目标不存在：${targetId}`);
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      out.push({
        targetId,
        priority: out.length,
        weight: clampInt(item.weight, 1, 100, 1),
        enabled: item.enabled !== false
      });
    }
    return out;
  }

  function assertModelFree(publicModel, selfId = '') {
    const existing = haStore.getServiceByModel(publicModel);
    if (existing && existing.id !== selfId) {
      throw new HaInputError(`对外模型名「${publicModel}」已被服务「${existing.name}」占用`);
    }
  }

  /* ---------------- CRUD ---------------- */

  function createService(payload) {
    const input = sanitizeService(payload);
    assertModelFree(input.publicModel);
    // 先校验成员，避免成员非法时留下一个没有路由的空服务
    const members = payload && payload.members !== undefined ? sanitizeMembers(payload.members) : [];
    const token = String(payload && payload.token || '').trim() || newToken();
    let id;
    try {
      id = haStore.createService(input, encrypt(token));
    } catch (err) {
      if (/UNIQUE/i.test(String(err && err.message))) {
        throw new HaInputError(`对外模型名「${input.publicModel}」已存在`);
      }
      throw err;
    }
    haStore.replaceMembers(id, members);
    broadcast('ha', { type: 'service', action: 'created', serviceId: id });
    return { service: serviceView(haStore.getService(id)), token };
  }

  function updateService(id, payload) {
    const current = haStore.getService(id);
    if (!current) throw new HaInputError('服务不存在');
    const input = sanitizeService(payload, current);
    assertModelFree(input.publicModel, id);
    const members = payload && payload.members !== undefined ? sanitizeMembers(payload.members) : null;
    try {
      haStore.updateService(id, input);
    } catch (err) {
      if (/UNIQUE/i.test(String(err && err.message))) {
        throw new HaInputError(`对外模型名「${input.publicModel}」已存在`);
      }
      throw err;
    }
    if (members) haStore.replaceMembers(id, members);
    broadcast('ha', { type: 'service', action: 'updated', serviceId: id });
    return { service: serviceView(haStore.getService(id)) };
  }

  function deleteService(id) {
    const current = haStore.getService(id);
    if (!current) throw new HaInputError('服务不存在');
    haStore.deleteService(id);
    broadcast('ha', { type: 'service', action: 'deleted', serviceId: id });
    return { deleted: true };
  }

  function regenerateToken(id) {
    const current = haStore.getService(id);
    if (!current) throw new HaInputError('服务不存在');
    const token = newToken();
    haStore.setServiceToken(id, encrypt(token));
    broadcast('ha', { type: 'service', action: 'token', serviceId: id });
    return { token, service: serviceView(haStore.getService(id)) };
  }

  function checkToken(service, token) {
    if (!service.require_token) return true;
    const expected = decrypt(service.token_enc);
    if (!expected) return false;
    return safeEqual(expected, token);
  }

  /* ---------------- 候选排序 ---------------- */

  function stateRank(member) {
    const state = member.member_probe_state || 'unknown';
    if (state === 'up') return 0;
    if (state === 'degraded' || state === 'recovering') return 1;
    if (state === 'unknown') return 2;
    return 3;
  }

  function weightedShuffle(list) {
    return list
      .map((m) => ({ m, k: Math.pow(Math.random(), 1 / Math.max(1, Number(m.weight) || 1)) }))
      .sort((a, b) => b.k - a.k)
      .map((x) => x.m);
  }

  function pickMembers(service, now, simulateFail) {
    const rows = haStore.listMembers(service.id)
      .filter((m) => m.enabled && m.target_enabled && m.channel_enabled);
    const usable = [];
    const skipped = [];
    for (const m of rows) {
      if (service.skip_down && m.member_probe_state === 'down') {
        skipped.push({ ...m, skipReason: 'probe_down' });
      } else if (Number(m.ejected_until) > now) {
        skipped.push({ ...m, skipReason: 'cooldown' });
      } else {
        usable.push(m);
      }
    }
    const byPriority = (a, b) => (a.priority - b.priority) || (stateRank(a) - stateRank(b)) || (a.created_at - b.created_at);
    usable.sort(byPriority);
    skipped.sort(byPriority);

    let ordered;
    switch (service.strategy) {
      case 'round_robin': {
        if (usable.length > 1) {
          const cursor = (rrCursor.get(service.id) || 0) % usable.length;
          ordered = usable.slice(cursor).concat(usable.slice(0, cursor));
          rrCursor.set(service.id, (cursor + 1) % usable.length);
        } else {
          ordered = usable.slice();
        }
        ordered = ordered.concat(skipped);
        break;
      }
      case 'weighted':
        ordered = weightedShuffle(usable).concat(skipped);
        break;
      case 'fastest':
        ordered = usable.slice().sort((a, b) => {
          const la = a.last_latency_ms ?? a.probe_ttft ?? Infinity;
          const lb = b.last_latency_ms ?? b.probe_ttft ?? Infinity;
          return (la - lb) || byPriority(a, b);
        }).concat(skipped);
        break;
      case 'ordered':
      default:
        ordered = usable.concat(skipped).sort(byPriority);
        break;
    }

    if (simulateFail && simulateFail.size) {
      ordered = ordered.map((m) => simulateFail.has(m.id) ? { ...m, simulated: true } : m);
    }
    return ordered;
  }

  /* ---------------- 单次成员调用 ---------------- */

  function memberHeaders(member, provider, accept) {
    const apiKey = decrypt(member.api_key_enc || '');
    return { ...buildHeaders(provider, apiKey), Accept: accept };
  }

  async function callMember(service, member, body, { stream, signal, simulate }) {
    if (simulate) {
      return {
        ok: false,
        simulated: true,
        errorKind: 'simulated',
        errorMsg: '手动模拟故障（未请求上游）',
        totalMs: 0
      };
    }
    // 渠道的 provider 可能是 auto；和监控探测保持一致，按地址 / 路径再识别一次
    const provider = detectProvider(member.base_url, member.provider);
    if (provider === 'anthropic') {
      // OpenAI 请求体不能直接发到 Anthropic Messages，硬转会把错误伪装成上游故障，
      // 这里明确拒绝并由调用方记入调用链；需要时后续再加协议转换层。
      return {
        ok: false,
        errorKind: 'unsupported_provider',
        errorMsg: 'HA 代理当前只支持 OpenAI 兼容协议，Anthropic 直连渠道暂不参与转发',
        totalMs: 0
      };
    }
    const started = Date.now();
    const endpoint = buildChatEndpoint(member.base_url, provider);
    const timeoutMs = Number(service.timeout_ms) || 120000;
    const payload = { ...body, model: member.model };
    if (stream) payload.stream = true;
    else payload.stream = false;

    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: 'POST',
        headers: memberHeaders(member, provider, stream ? 'text/event-stream' : 'application/json'),
        body: JSON.stringify(payload),
        signal: timeoutSignal(timeoutMs, signal)
      });
    } catch (err) {
      const e = classifyNetworkError(err, timeoutMs);
      const kind = err && err.name === 'AbortError' && signal && signal.aborted ? 'client_aborted' : e.kind;
      return {
        ok: false,
        errorKind: kind,
        errorMsg: kind === 'client_aborted' ? '客户端提前断开' : e.msg,
        totalMs: Date.now() - started
      };
    }

    if (!stream) {
      const headersAt = Date.now() - started;
      let read;
      try { read = await readAll(upstream); } catch (err) {
        const e = classifyNetworkError(err, timeoutMs);
        return { ok: false, httpStatus: upstream.status, errorKind: e.kind, errorMsg: e.msg, totalMs: Date.now() - started };
      }
      // readAll 的 ttft 从「响应头已到」开始算，补上等待响应头的时间才是真正的首包
      if (read.ttftMs != null) read.ttftMs += headersAt;
      const totalMs = Date.now() - started;
      if (!upstream.ok) {
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: classifyHttp(upstream.status, read.text),
          errorMsg: `HTTP ${upstream.status}${read.text ? `：${read.text.slice(0, 300)}` : '（上游未返回错误详情）'}`,
          totalMs
        };
      }
      const json = safeJson(read.text);
      if (!json) {
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'bad_response',
          errorMsg: `上游返回的不是 JSON：${read.text.slice(0, 200) || '（空响应）'}`,
          totalMs
        };
      }
      if (json.error) {
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'upstream_error',
          errorMsg: upstreamErrorText(json) || '上游返回 error',
          totalMs
        };
      }
      if (!Array.isArray(json.choices)) {
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'bad_response',
          errorMsg: '上游响应缺少 choices 字段',
          totalMs
        };
      }
      return {
        ok: true,
        httpStatus: upstream.status,
        json,
        text: read.text,
        ttftMs: read.ttftMs,
        totalMs,
        bytes: read.bytes
      };
    }

    // 流式：读到「第一条有效内容事件」为止，之前失败都还能换下一个成员
    const ctype = String(upstream.headers.get('content-type') || '').toLowerCase();
    if (!upstream.ok) {
      let read;
      try { read = await readAll(upstream); } catch { read = { text: '' }; }
      return {
        ok: false,
        httpStatus: upstream.status,
        errorKind: classifyHttp(upstream.status, read.text),
        errorMsg: `HTTP ${upstream.status}${read.text ? `：${read.text.slice(0, 300)}` : ''}`,
        totalMs: Date.now() - started
      };
    }
    if (ctype.includes('text/html')) {
      let read;
      try { read = await readAll(upstream); } catch { read = { text: '' }; }
      return {
        ok: false,
        httpStatus: upstream.status,
        errorKind: 'bad_response',
        errorMsg: `上游返回了 HTML 页面而不是 API 响应：${read.text.slice(0, 160)}`,
        totalMs: Date.now() - started
      };
    }
    // 上游忽略 stream 直接回整包 JSON：读出来后包装成一个 SSE 分片，客户端仍能正常消费
    if (ctype.includes('application/json')) {
      let read;
      try { read = await readAll(upstream); } catch (err) {
        const e = classifyNetworkError(err, timeoutMs);
        return { ok: false, errorKind: e.kind, errorMsg: e.msg, totalMs: Date.now() - started };
      }
      const json = safeJson(read.text);
      if (!json || json.error || !Array.isArray(json.choices)) {
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'bad_response',
          errorMsg: json && json.error ? upstreamErrorText(json) : '上游返回了无效 JSON',
          totalMs: Date.now() - started
        };
      }
      return {
        ok: true,
        fallbackJson: json,
        httpStatus: upstream.status,
        ttftMs: read.ttftMs,
        totalMs: Date.now() - started,
        bytes: read.bytes
      };
    }
    if (!upstream.body) {
      return { ok: false, errorKind: 'empty_stream', errorMsg: '上游没有返回响应体', totalMs: Date.now() - started };
    }

    const reader = upstream.body.getReader();
    const scanner = new FirstPacketScanner();
    // 首包预算：只用超时的一部分。上游要是一直只发心跳，客户端会一直干等空页面，
    // 所以过了预算就当作「没等到首包」换成员，而不是陪它耗到总超时。
    const firstPacketBudget = Math.max(1000, Math.round(timeoutMs * FIRST_PACKET_BUDGET_RATIO));
    const deadline = Date.now() + firstPacketBudget;
    let emptyChunks = 0;

    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        try { await reader.cancel(); } catch { /* 已结束 */ }
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'first_packet_timeout',
          errorMsg: `等待首包内容超时（${firstPacketBudget}ms 内只收到心跳/空帧）`,
          totalMs: Date.now() - started
        };
      }
      let timer = null;
      let chunk;
      try {
        chunk = await Promise.race([
          reader.read(),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(TIMEOUT_MARK), left);
            if (typeof timer.unref === 'function') timer.unref();
          })
        ]);
      } catch (err) {
        clearTimeout(timer);
        const e = classifyNetworkError(err, timeoutMs);
        return { ok: false, errorKind: e.kind, errorMsg: e.msg, totalMs: Date.now() - started };
      } finally {
        clearTimeout(timer);
      }
      if (chunk === TIMEOUT_MARK) {
        try { await reader.cancel(); } catch { /* 已结束 */ }
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'first_packet_timeout',
          errorMsg: `等待首包内容超时（${firstPacketBudget}ms 内只收到心跳/空帧）`,
          totalMs: Date.now() - started
        };
      }
      if (!chunk || chunk.done) break;
      if (!chunk.value || !chunk.value.length) {
        // 空块不是结束信号，但也不能无限等：连续空块和心跳一样受首包预算约束
        if ((emptyChunks += 1) > 200) break;
        continue;
      }
      scanner.push(chunk.value);
      if (scanner.error) {
        try { await reader.cancel(); } catch { /* 已结束 */ }
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'upstream_error',
          errorMsg: scanner.error,
          totalMs: Date.now() - started
        };
      }
      if (scanner.ready) break;
    }

    if (!scanner.ready) {
      // 流在首包之前就结束了：把最后一帧（可能没带换行）也判一次，
      // 有的中转站在 res.end() 前才把唯一一个事件吐出来。
      scanner.flush();
    }
    if (!scanner.ready) {
      // 此时还什么都没写给客户端，这些字节随失败一起丢弃，由调用方换下一个成员 ——
      // 这正是「首包之前可以自由切换」的前提。
      try { await reader.cancel(); } catch { /* 已结束 */ }
      if (scanner.error) {
        return {
          ok: false,
          httpStatus: upstream.status,
          errorKind: 'upstream_error',
          errorMsg: scanner.error,
          totalMs: Date.now() - started
        };
      }
      return {
        ok: false,
        httpStatus: upstream.status,
        errorKind: 'empty_stream',
        errorMsg: '上游在首包之前就结束了流，没有产生任何有效内容',
        totalMs: Date.now() - started
      };
    }

    const firstBuf = scanner.buffer();
    return {
      ok: true,
      reader,
      // 首包扫描期间读到的字节（含心跳/空 delta）必须原样转发：有些客户端依赖
      // keepalive，也有些中转站把真正的正文和心跳写在同一块里。
      first: firstBuf,
      httpStatus: upstream.status,
      contentType: ctype,
      ttftMs: Date.now() - started,
      totalMs: Date.now() - started,
      bytes: firstBuf.length
    };
  }

  /* ---------------- 成员状态 ---------------- */

  function addEvent(event) {
    const payload = { ts: Date.now(), ...event };
    try {
      const id = haStore.insertEvent(payload);
      broadcast('ha', {
        type: 'event',
        event: eventView({
          id,
          ts: payload.ts,
          service_id: payload.serviceId || null,
          member_id: payload.memberId || null,
          target_id: payload.targetId || null,
          type: payload.type,
          channel_name: payload.channelName || '',
          model: payload.model || '',
          detail: payload.detail || '',
          from_state: payload.fromState || null,
          to_state: payload.toState || null,
          request_id: payload.requestId || null
        })
      });
    } catch (err) {
      logger.error('[ha] 事件写入失败:', err && err.message ? err.message : err);
    }
  }

  function addEventThrottled(key, ms, event) {
    const now = Date.now();
    const last = eventThrottle.get(key) || 0;
    if (now - last < ms) return;
    eventThrottle.set(key, now);
    addEvent(event);
  }

  function markAttemptSuccess(service, member, result) {
    const prev = haStore.getMemberState(member.id) || {};
    const troubled = !!(prev.down_since
      || Number(prev.ejected_until) > 0
      || (prev.last_fail_at && (!prev.last_ok_at || prev.last_fail_at > prev.last_ok_at)));
    const now = Date.now();
    haStore.saveMemberState(member.id, {
      consecutiveFail: 0,
      ejectedUntil: 0,
      downSince: null,
      lastOkAt: now,
      lastLatencyMs: result.totalMs ?? null,
      lastErrorKind: null,
      lastErrorMsg: null
    });
    if (troubled) {
      const since = prev.down_since || prev.last_fail_at || now;
      addEventThrottled(`recover-${member.id}`, 30_000, {
        type: 'member_recover',
        serviceId: service.id,
        memberId: member.id,
        targetId: member.target_id,
        channelName: member.channel_name,
        model: member.model,
        detail: `请求成功，恢复路由（中断 ${formatDuration(now - since)}）`,
        fromState: prev.probe_state || 'unknown',
        toState: 'up'
      });
    }
  }

  function markAttemptFailure(service, member, result) {
    if (result.simulated) return;
    const prev = haStore.getMemberState(member.id) || {};
    const consecutive = (Number(prev.consecutive_fail) || 0) + 1;
    const permanent = PERMANENT_ERRORS.has(result.errorKind);
    const cooldown = Number(service.cooldown_sec) || 0;
    const shouldEject = cooldown > 0 && (permanent || consecutive >= 2);

    haStore.saveMemberState(member.id, {
      consecutiveFail: shouldEject ? 0 : consecutive,
      ejectedUntil: shouldEject ? Date.now() + cooldown * 1000 : (Number(prev.ejected_until) || 0),
      lastFailAt: Date.now(),
      lastErrorKind: result.errorKind || 'unknown',
      lastErrorMsg: result.errorMsg || ''
    });

    if (shouldEject) {
      addEventThrottled(`eject-${member.id}`, 30_000, {
        type: 'runtime_eject',
        serviceId: service.id,
        memberId: member.id,
        targetId: member.target_id,
        channelName: member.channel_name,
        model: member.model,
        detail: `连续失败触发熔断 ${cooldown}s：${result.errorMsg || result.errorKind}`,
        fromState: 'up',
        toState: 'cooldown'
      });
      broadcast('ha', { type: 'member', memberId: member.id, serviceId: service.id, state: 'cooldown' });
    }
    if (PROBE_WORTHY.has(result.errorKind)) maybeProbe(member.target_id);
  }

  function maybeProbe(targetId) {
    if (!scheduler || typeof scheduler.runManual !== 'function') return;
    const now = Date.now();
    if (now - (probeThrottle.get(targetId) || 0) < 60_000) return;
    probeThrottle.set(targetId, now);
    try {
      Promise.resolve(scheduler.runManual(targetId, ['l3'])).catch(() => {});
    } catch { /* 目标已停用或正在探测 */ }
  }

  function onProbe(evt) {
    if (!evt || !evt.level) return;
    // 失败：L1 连通 / L2 鉴权 / L3 真实生成都能作为「立即摘除」的证据；
    // 成功：只有 L3 能恢复路由（和监控的可用率口径一致，L1/L2 只证明管道通）。
    if (evt.ok) {
      if (evt.level !== 'l3') return;
    } else {
      if (!['l1', 'l2', 'l3'].includes(evt.level)) return;
      if (evt.level === 'l2' && !['auth', 'quota'].includes(evt.errorKind)) return;
    }
    const members = haStore.listMembersByTarget(evt.targetId);
    if (!members.length) return;
    const now = Date.now();
    for (const member of members) {
      const service = haStore.getService(member.service_id);
      if (!service || !service.enabled) continue;
      const state = haStore.getMemberState(member.id) || {};
      if (evt.ok) {
        const troubled = !!(state.down_since
          || Number(state.ejected_until) > 0
          || (state.last_fail_at && (!state.last_ok_at || state.last_fail_at > state.last_ok_at)));
        if (!troubled) continue;
        const since = state.down_since || state.last_fail_at || now;
        haStore.saveMemberState(member.id, {
          consecutiveFail: 0,
          ejectedUntil: 0,
          downSince: null,
          probeState: 'up',
          lastOkAt: now,
          lastErrorKind: null,
          lastErrorMsg: null
        });
        addEventThrottled(`probe-recover-${member.id}`, 30_000, {
          type: 'member_recover',
          serviceId: service.id,
          memberId: member.id,
          targetId: member.target_id,
          channelName: member.channel_name,
          model: member.model,
          detail: `主动探测成功，恢复路由（中断 ${formatDuration(now - since)}）`,
          fromState: state.probe_state || 'down',
          toState: 'up'
        });
      } else {
        // 监控已经判定 down、HA 也同步为 down 时，交给 onTargetState，不重复记事件
        if (member.probe_state === 'down' && member.member_probe_state === 'down') continue;
        if (Number(state.ejected_until) > now + 5_000) continue;
        const configured = Number(service.cooldown_sec) || 0;
        const cooldown = configured > 0 ? Math.max(15, configured) : 0;
        haStore.saveMemberState(member.id, {
          ejectedUntil: cooldown ? now + cooldown * 1000 : (Number(state.ejected_until) || 0),
          lastFailAt: now,
          lastErrorKind: evt.errorKind || 'probe_failed',
          lastErrorMsg: `主动探测失败（${evt.errorKind || 'unknown'}）`,
          probeState: evt.state === 'down' ? 'degraded' : (evt.state || 'degraded')
        });
        addEventThrottled(`probe-fail-${member.id}`, 60_000, {
          type: 'member_probe_fail',
          serviceId: service.id,
          memberId: member.id,
          targetId: member.target_id,
          channelName: member.channel_name,
          model: member.model,
          detail: cooldown
            ? `主动探测失败，临时熔断 ${cooldown}s：${evt.errorKind || 'unknown'}`
            : `主动探测失败（未开启熔断）：${evt.errorKind || 'unknown'}`,
          fromState: member.member_probe_state || 'unknown',
          toState: cooldown ? 'cooldown' : 'degraded'
        });
        if (cooldown) broadcast('ha', { type: 'member', memberId: member.id, serviceId: service.id, state: 'cooldown' });
      }
    }
  }

  function onTargetState(evt) {
    if (!evt || !evt.targetId) return;
    const members = haStore.listMembersByTarget(evt.targetId);
    if (!members.length) return;
    const now = Date.now();
    for (const member of members) {
      const service = haStore.getService(member.service_id);
      if (!service) continue;
      const state = haStore.getMemberState(member.id) || {};
      const prev = state.probe_state || 'unknown';
      if (evt.state === 'down' && prev !== 'down') {
        haStore.saveMemberState(member.id, {
          probeState: 'down',
          downSince: Number(evt.since) || now,
          lastErrorKind: evt.lastErrorKind || state.last_error_kind || null,
          lastErrorMsg: evt.lastErrorMsg || state.last_error_msg || ''
        });
        addEvent({
          type: 'member_down',
          serviceId: service.id,
          memberId: member.id,
          targetId: member.target_id,
          channelName: member.channel_name,
          model: member.model,
          detail: `连续探测失败，判定故障：${evt.lastErrorMsg || evt.lastErrorKind || '未知原因'}`,
          fromState: prev,
          toState: 'down'
        });
        broadcast('ha', { type: 'member', memberId: member.id, serviceId: service.id, state: 'down' });
      } else if ((prev === 'down' || state.down_since) && evt.state !== 'down' && evt.state !== 'unknown') {
        const since = state.down_since || Number(evt.since) || now;
        haStore.saveMemberState(member.id, {
          probeState: evt.state,
          downSince: null,
          ejectedUntil: 0,
          consecutiveFail: 0,
          lastOkAt: now
        });
        addEventThrottled(`state-recover-${member.id}`, 30_000, {
          type: 'member_recover',
          serviceId: service.id,
          memberId: member.id,
          targetId: member.target_id,
          channelName: member.channel_name,
          model: member.model,
          detail: `探测恢复（故障 ${formatDuration(now - since)}）`,
          fromState: 'down',
          toState: evt.state
        });
        broadcast('ha', { type: 'member', memberId: member.id, serviceId: service.id, state: evt.state });
      } else if (prev !== evt.state) {
        haStore.saveMemberState(member.id, { probeState: evt.state });
      }
    }
  }

  /* ---------------- 调用链写入 ---------------- */

  function recordAttempt(reqId, attempt) {
    try {
      haStore.insertAttempt({
        requestId: reqId,
        seq: attempt.seq,
        memberId: attempt.memberId,
        targetId: attempt.targetId,
        channelName: attempt.channel,
        model: attempt.model,
        baseUrl: attempt.baseUrl,
        status: attempt.status,
        reason: attempt.reason,
        httpStatus: attempt.httpStatus,
        errorMsg: attempt.errorMsg,
        ttftMs: attempt.ttftMs,
        totalMs: attempt.totalMs,
        bytes: attempt.bytes
      });
    } catch (err) {
      logger.error('[ha] 调用链写入失败:', err && err.message ? err.message : err);
    }
  }

  function skipAttempt(service, member, seq, reqId) {
    const cooldownLeft = Number(member.ejected_until) > Date.now()
      ? `，剩余 ${Math.ceil((member.ejected_until - Date.now()) / 1000)}s`
      : '';
    const msg = member.skipReason === 'probe_down'
      ? '主动探测判定故障，已跳过'
      : `熔断冷却中${cooldownLeft}`;
    const attempt = {
      seq,
      memberId: member.id,
      targetId: member.target_id,
      channelId: member.channel_id,
      channel: member.channel_name,
      model: member.model,
      baseUrl: member.base_url,
      status: 'skipped',
      reason: member.skipReason,
      httpStatus: null,
      errorKind: member.skipReason,
      errorMsg: msg,
      ttftMs: null,
      totalMs: 0,
      bytes: 0
    };
    recordAttempt(reqId, attempt);
    return attempt;
  }

  function failedAttempt(member, seq, out) {
    return {
      seq,
      memberId: member.id,
      targetId: member.target_id,
      channelId: member.channel_id,
      channel: member.channel_name,
      model: member.model,
      baseUrl: member.base_url,
      status: 'failed',
      reason: out.errorKind || 'failed',
      httpStatus: out.httpStatus ?? null,
      errorKind: out.errorKind || 'failed',
      errorMsg: out.errorMsg || '',
      ttftMs: out.ttftMs ?? null,
      totalMs: out.totalMs ?? null,
      bytes: out.bytes || 0,
      simulated: !!out.simulated
    };
  }

  /**
   * 已经出过首包、但没跑完的尝试。
   *
   * 单独一个终态而不是塞进 'failed'：调用链上「首包成功、后面断了」和
   * 「压根没拿到响应」需要区分，前者通常意味着渠道/中转在长连接上不稳定。
   */
  function interruptedAttempt(member, seq, out, totalMs, reason) {
    return {
      ...okAttempt(member, seq, out, totalMs),
      status: 'interrupted',
      reason,
      errorKind: reason,
      errorMsg: reason === 'client_aborted'
        ? '客户端提前断开（服务端已停止转发）'
        : '上游在首包之后中断了流式传输'
    };
  }

  function okAttempt(member, seq, out, totalMs) {
    return {
      seq,
      memberId: member.id,
      targetId: member.target_id,
      channelId: member.channel_id,
      channel: member.channel_name,
      model: member.model,
      baseUrl: member.base_url,
      status: 'ok',
      reason: null,
      httpStatus: out.httpStatus ?? 200,
      errorKind: null,
      errorMsg: '',
      ttftMs: out.ttftMs ?? null,
      totalMs: totalMs ?? out.totalMs ?? null,
      bytes: out.bytes || 0
    };
  }

  function noteFailover(service, member, out, reqId) {
    // 调用链本身在 ha_attempts 里逐条留痕；事件表只额外记录「确实转到了下一成员」，
    // 不做节流，否则排查时会看到失败的请求却没有对应转移记录。
    addEvent({
      type: 'failover',
      serviceId: service.id,
      memberId: member.id,
      targetId: member.target_id,
      channelName: member.channel_name,
      model: member.model,
      detail: `调用失败，转到下一成员：${out.errorMsg || out.errorKind || 'unknown'}`,
      fromState: 'up',
      toState: 'failed',
      requestId: reqId
    });
  }

  function noteAllFailed(service, reqId, attempts) {
    const now = Date.now();
    if (now - (allFailThrottle.get(service.id) || 0) < 60_000) return;
    allFailThrottle.set(service.id, now);
    const last = attempts[attempts.length - 1];
    addEvent({
      type: 'all_failed',
      serviceId: service.id,
      memberId: last ? last.memberId : null,
      targetId: last ? last.targetId : null,
      channelName: last ? last.channel : '',
      model: last ? last.model : '',
      detail: `全部 ${attempts.length} 个候选不可用：${last ? last.errorMsg || last.reason : '未配置成员'}`,
      toState: 'down',
      requestId: reqId
    });
  }

  function finishRequestRow(reqId, service, attempts, winner, startedAt, error, extra = {}) {
    const failed = attempts.filter((a) => a.status === 'failed').length;
    const skipped = attempts.filter((a) => a.status === 'skipped').length;
    const totalMs = extra.totalMs ?? (Date.now() - startedAt);
    // interrupted：已经出过首包之后断流（上游/网络），客户端只拿到半截回答；
    // aborted：客户端自己断开，不是渠道的问题。
    // 两者都不能记 'ok' —— 可用率只统计真正跑完的请求，否则页面会显示 100% 可用，
    // 而用户看到的却是半截回答。注意 'interrupted' 也已经由 markAttemptFailure()
    // 计入成员失败（见 executeStream），这里只负责请求行的口径。
    const interrupted = extra.interrupted || null;
    const ok = !!winner && !interrupted;
    const status = interrupted === 'client_aborted'
      ? 'aborted'
      : (interrupted ? 'interrupted' : (ok ? 'ok' : 'failed'));
    haStore.finishRequest(reqId, {
      status,
      winnerMemberId: winner ? winner.id : null,
      winnerTargetId: winner ? winner.target_id : null,
      winnerLabel: winner ? `${winner.channel_name} / ${winner.model}` : '',
      attempts: attempts.length,
      failures: failed,
      skipped,
      ttftMs: extra.ttftMs ?? null,
      totalMs,
      // 首包已经写给出去了，HTTP 层确实是 200；状态字段才是「有没有跑完」的真相
      httpStatus: ok || interrupted ? 200 : 503,
      errorKind: ok
        ? (extra.errorKind || null)
        : (interrupted || error?.errorKind || 'all_failed'),
      errorMsg: ok
        ? (extra.errorMsg || '')
        : (interrupted ? (extra.errorMsg || '流式传输中断') : (error?.errorMsg || '所有渠道均不可用'))
    });
    return { ok, totalMs, failed, skipped, status };
  }

  function publishRequest(reqId) {
    try {
      broadcast('ha', { type: 'request', request: requestView(haStore.getRequest(reqId)) });
    } catch { /* 广播失败不影响请求 */ }
  }

  /* ---------------- 非流式执行 ---------------- */

  async function executeNonStream(service, body, opts = {}) {
    const reqId = requestId();
    const startedAt = Date.now();
    const source = opts.source || 'proxy';
    const settings = store.getSettings ? store.getSettings() : {};
    const preview = opts.preview === false || settings.saveRaw === false ? '' : previewOf(body);
    haStore.insertRequest({
      id: reqId,
      serviceId: service.id,
      serviceName: service.name,
      publicModel: service.public_model,
      source,
      stream: false,
      status: 'running',
      preview,
      clientIp: opts.clientIp || '',
      ts: startedAt
    });

    const simulateFail = opts.simulateFail instanceof Set ? opts.simulateFail : new Set(opts.simulateFail || []);
    const queue = pickMembers(service, startedAt, simulateFail);
    const attempts = [];
    let winner = null;
    let winnerData = null;
    let lastError = null;

    for (let i = 0; i < queue.length; i++) {
      const member = queue[i];
      const seq = attempts.length + 1;
      if (member.skipReason) {
        attempts.push(skipAttempt(service, member, seq, reqId));
        continue;
      }
      const out = await callMember(service, member, body, { stream: false, simulate: member.simulated });
      if (out.ok) {
        const attempt = okAttempt(member, seq, out, out.totalMs);
        attempts.push(attempt);
        recordAttempt(reqId, attempt);
        markAttemptSuccess(service, member, out);
        winner = member;
        winnerData = out;
        break;
      }
      const attempt = failedAttempt(member, seq, out);
      attempts.push(attempt);
      recordAttempt(reqId, attempt);
      markAttemptFailure(service, member, out);
      lastError = out;
      if (i < queue.length - 1) noteFailover(service, member, out, reqId);
    }

    const finished = finishRequestRow(reqId, service, attempts, winner, startedAt, lastError, {
      totalMs: winnerData ? Date.now() - startedAt : Date.now() - startedAt,
      ttftMs: winnerData ? winnerData.ttftMs : null
    });
    if (!winner) noteAllFailed(service, reqId, attempts);
    publishRequest(reqId);

    return {
      ok: !!winner,
      statusCode: winner ? 200 : 503,
      requestId: reqId,
      attempts,
      winner: winner ? {
        memberId: winner.id,
        targetId: winner.target_id,
        channel: winner.channel_name,
        model: winner.model
      } : null,
      json: winnerData ? winnerData.json : null,
      text: winnerData ? winnerData.text : '',
      ttftMs: winnerData ? winnerData.ttftMs : null,
      totalMs: finished.totalMs,
      error: winner ? null : {
        kind: lastError ? lastError.errorKind : 'no_members',
        message: lastError ? lastError.errorMsg : (queue.length ? '所有渠道都在熔断/故障中' : '服务未配置可用成员')
      }
    };
  }

  /* ---------------- 流式执行 ---------------- */

  function streamFallbackChunk(service, json) {
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    const raw = choice && choice.message ? choice.message.content : '';
    const content = typeof raw === 'string'
      ? raw
      : (Array.isArray(raw) ? raw.map((part) => (part && part.text) || '').join('') : '');
    const payload = {
      id: json.id || `chatcmpl-${randomUUID()}`,
      object: 'chat.completion.chunk',
      created: json.created || Math.floor(Date.now() / 1000),
      model: service.public_model,
      choices: [{
        index: 0,
        delta: { role: 'assistant', content },
        finish_reason: (choice && choice.finish_reason) || 'stop'
      }]
    };
    if (json.usage) payload.usage = json.usage;
    return `data: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`;
  }

  async function executeStream(service, body, req, res, opts = {}) {
    const reqId = requestId();
    const startedAt = Date.now();
    const source = opts.source || 'proxy';
    const settings = store.getSettings ? store.getSettings() : {};
    const preview = opts.preview === false || settings.saveRaw === false ? '' : previewOf(body);
    haStore.insertRequest({
      id: reqId,
      serviceId: service.id,
      serviceName: service.name,
      publicModel: service.public_model,
      source,
      stream: true,
      status: 'running',
      preview,
      clientIp: clientIp(req),
      ts: startedAt
    });

    const clientAbort = new AbortController();
    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        clientAbort.abort();
      }
    });

    const simulateFail = opts.simulateFail instanceof Set ? opts.simulateFail : new Set(opts.simulateFail || []);
    const queue = pickMembers(service, startedAt, simulateFail);
    const attempts = [];
    let winner = null;
    let lastError = null;
    let bytes = 0;

    for (let i = 0; i < queue.length; i++) {
      const member = queue[i];
      const seq = attempts.length + 1;
      if (member.skipReason) {
        attempts.push(skipAttempt(service, member, seq, reqId));
        continue;
      }
      if (clientGone) break;

      const attemptStarted = Date.now();
      const out = await callMember(service, member, body, {
        stream: true,
        signal: clientAbort.signal,
        simulate: member.simulated
      });
      if (!out.ok) {
        const attempt = failedAttempt(member, seq, out);
        attempts.push(attempt);
        recordAttempt(reqId, attempt);
        markAttemptFailure(service, member, out);
        lastError = out;
        if (i < queue.length - 1) noteFailover(service, member, out, reqId);
        if (out.errorKind === 'client_aborted') break;
        continue;
      }

      // 成功：先把响应头写出去，再开始转发
      winner = member;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('X-HA-Request-Id', reqId);
      res.setHeader('X-HA-Service', encodeURIComponent(service.name));
      res.setHeader('X-HA-Model', encodeURIComponent(service.public_model));
      res.setHeader('X-HA-Winner', encodeURIComponent(`${member.channel_name}/${member.model}`));
      res.setHeader('X-HA-Attempts', String(attempts.length + 1));
      res.setHeader('X-HA-Failovers', String(attempts.filter((a) => a.status === 'failed').length));
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      let interrupted = null;
      /**
       * 上游断流和客户端断流必须分开：用同一句 catch 猜原因，
       * 结果客户端按一下停止就被记成「上游故障」，健康渠道被白白熔断。
       * 这里根据 res 的实际状态判定：客户端断开 → client_aborted，
       * 否则才是上游/网络把流截断。
       */
      const classifyBreak = () => (clientGone || res.destroyed || res.writableEnded || clientAbort.signal.aborted)
        ? 'client_aborted'
        : 'stream_interrupted';
      try {
        if (out.fallbackJson) {
          const chunk = streamFallbackChunk(service, out.fallbackJson);
          bytes = Buffer.byteLength(chunk);
          await writeChunk(res, Buffer.from(chunk));
        } else {
          await writeChunk(res, out.first);
          bytes += out.first.length;
          for (;;) {
            let chunk;
            try {
              chunk = await out.reader.read();
            } catch (err) {
              interrupted = classifyBreak();
              break;
            }
            if (chunk && chunk.done) break;
            if (!chunk || !chunk.value || !chunk.value.length) continue;
            const buf = Buffer.from(chunk.value);
            bytes += buf.length;
            await writeChunk(res, buf);
          }
        }
      } catch (err) {
        interrupted = classifyBreak();
      }

      // 「收到首包」和「跑完整条流」是两件事：以前这里不看 interrupted 就记 ok，
      // 结果是半截回答被算成 100% 可用，成员熔断也被悄悄解除。
      const attempt = interrupted
        ? interruptedAttempt(member, seq, { ...out, bytes }, Date.now() - attemptStarted, interrupted)
        : okAttempt(member, seq, { ...out, bytes }, Date.now() - attemptStarted);
      attempts.push(attempt);
      recordAttempt(reqId, attempt);
      if (interrupted === 'client_aborted') {
        // 客户端自己走的：成员状态一律不动。
        // 记成失败会让用户每按一次停止就误伤一个健康渠道；记成成功又会伪造一次
        // 「渠道健康」的证据（还会清零真实的连续失败），所以宁可什么都不写。
      } else if (interrupted) {
        markAttemptFailure(service, member, {
          errorKind: 'stream_interrupted',
          errorMsg: out.errorMsg || `已向客户端输出 ${bytes} 字节后流式传输中断`
        });
      } else {
        markAttemptSuccess(service, member, out);
      }
      if (res.writableEnded || res.destroyed) {
        try { res.end(); } catch { /* 已断开 */ }
      } else {
        try { res.end(); } catch { /* 已断开 */ }
      }
      const finished = finishRequestRow(reqId, service, attempts, winner, startedAt, null, {
        ttftMs: out.ttftMs,
        totalMs: Date.now() - startedAt,
        interrupted,
        errorMsg: interrupted === 'client_aborted'
          ? `客户端提前断开（已输出 ${bytes} 字节）`
          : (interrupted ? `流式传输中断（已输出 ${bytes} 字节）` : '')
      });
      publishRequest(reqId);
      return { ok: !interrupted, requestId: reqId, attempts, winner, totalMs: finished.totalMs, interrupted };
    }

    // 所有成员都失败 / 跳过
    const finished = finishRequestRow(reqId, service, attempts, null, startedAt, lastError, {
      totalMs: Date.now() - startedAt
    });
    noteAllFailed(service, reqId, attempts);
    publishRequest(reqId);
    if (!res.headersSent && !res.destroyed) {
      sendOpenAiError(res, 503,
        `HA 服务「${service.name}」的 ${attempts.length || 0} 个候选渠道均不可用：${lastError?.errorMsg || '无可用成员'}`,
        'ha_all_failed',
        {
          requestId: reqId,
          ha: {
            service: service.name,
            model: service.public_model,
            attempts: attempts.length,
            totalMs: finished.totalMs,
            chain: attempts.map((a) => ({
              seq: a.seq,
              channel: a.channel,
              model: a.model,
              status: a.status,
              error: a.errorMsg || a.reason
            }))
          }
        });
    }
    return { ok: false, requestId: reqId, attempts, winner: null, totalMs: finished.totalMs, error: lastError };
  }

  /* ---------------- 对外代理 ---------------- */

  const proxyRouter = express.Router();

  proxyRouter.get('/models', (req, res) => {
    const data = haStore.listServices()
      .filter((s) => s.enabled)
      .map((s) => ({
        id: s.public_model,
        object: 'model',
        created: Math.floor((Number(s.created_at) || Date.now()) / 1000),
        owned_by: 'llm-ops-ha',
        ha: { service: s.name, strategy: s.strategy }
      }));
    res.json({ object: 'list', data });
  });

  proxyRouter.post('/chat/completions', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : null;
    if (!body) return sendOpenAiError(res, 400, '请求体必须是 JSON', 'invalid_request');
    const model = String(body.model || '').trim();
    if (!model) return sendOpenAiError(res, 400, '缺少 model 字段', 'invalid_request');

    const service = haStore.getServiceByModel(model);
    if (!service) {
      const names = haStore.listServices().filter((s) => s.enabled).map((s) => s.public_model);
      return sendOpenAiError(res, 404,
        `未知模型「${model}」。当前可用的高可用模型：${names.length ? names.join('、') : '（未配置）'}`,
        'model_not_found');
    }
    if (!service.enabled) {
      return sendOpenAiError(res, 503, `高可用服务「${service.name}」已停用`, 'service_disabled');
    }
    if (!checkToken(service, tokenOf(req))) {
      return sendOpenAiError(res, 401, 'API Key 无效：请使用该高可用服务生成的 sk-ha- 密钥', 'invalid_api_key');
    }

    try {
      if (toBool(body.stream, false)) {
        await executeStream(service, body, req, res, { source: 'proxy' });
      } else {
        const result = await executeNonStream(service, body, {
          source: 'proxy',
          clientIp: clientIp(req)
        });
        if (!result.ok) {
          return sendOpenAiError(res, 503,
            `HA 服务「${service.name}」的 ${result.attempts.length} 个候选渠道均不可用：${result.error?.message || ''}`,
            'ha_all_failed',
            {
              requestId: result.requestId,
              ha: {
                service: service.name,
                model: service.public_model,
                attempts: result.attempts.length,
                totalMs: result.totalMs,
                chain: result.attempts.map((a) => ({
                  seq: a.seq,
                  channel: a.channel,
                  model: a.model,
                  status: a.status,
                  error: a.errorMsg || a.reason
                }))
              }
            });
        }
        const json = result.json;
        json.model = service.public_model;
        res.setHeader('X-HA-Request-Id', result.requestId);
        res.setHeader('X-HA-Service', encodeURIComponent(service.name));
        res.setHeader('X-HA-Model', encodeURIComponent(service.public_model));
        res.setHeader('X-HA-Winner', encodeURIComponent(`${result.winner.channel}/${result.winner.model}`));
        res.setHeader('X-HA-Attempts', String(result.attempts.length));
        res.setHeader('X-HA-Failovers', String(result.attempts.filter((a) => a.status === 'failed').length));
        return res.json(json);
      }
    } catch (err) {
      logger.error('[ha] 代理失败:', err && err.stack ? err.stack : err);
      return sendOpenAiError(res, 500, `HA 路由内部错误：${err && err.message ? err.message : err}`, 'ha_internal');
    }
  });

  proxyRouter.use((req, res) => sendOpenAiError(res, 404,
    `不支持的路径 ${req.method} ${req.path}；当前只提供 OpenAI 兼容的 /v1/chat/completions 与 /v1/models`,
    'not_found'));

  /* ---------------- 高可用自测 ---------------- */

  async function runTest(serviceId, opts = {}) {
    const service = haStore.getService(serviceId);
    if (!service) throw new HaInputError('服务不存在');
    const prompt = String(opts.prompt || '').trim() || '只回复 OK';
    // 思考模型（glm-5.x / kimi-k3+）会先把预算花在 reasoning 上，16 个 token 常常只剩空正文
    const maxTokens = clampInt(opts.maxTokens, 1, 512, 64);
    const body = {
      model: service.public_model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
      temperature: 0,
      stream: false
    };
    const simulateFail = new Set(Array.isArray(opts.simulateFail) ? opts.simulateFail.map(String) : []);
    const result = await executeNonStream(service, body, {
      source: 'test',
      simulateFail,
      preview: false,
      clientIp: String(opts.clientIp || '')
    });
    const content = result.json?.choices?.[0]?.message?.content;
    return {
      ok: result.ok,
      requestId: result.requestId,
      totalMs: result.totalMs,
      ttftMs: result.ttftMs,
      attempts: result.attempts,
      winner: result.winner,
      text: typeof content === 'string' ? content.slice(0, 4000) : '',
      error: result.error,
      simulateFail: [...simulateFail]
    };
  }

  /* ---------------- 管理查询 ---------------- */

  function listRequests(query = {}) {
    const rows = haStore.listRequests({
      serviceId: String(query.serviceId || ''),
      status: String(query.status || ''),
      source: String(query.source || ''),
      hours: clampInt(query.hours, 0, 24 * 365, 24),
      limit: clampInt(query.limit, 1, 500, 50)
    });
    const chains = new Map();
    for (const a of haStore.attemptSummaries(rows.map((r) => r.id))) {
      if (!chains.has(a.request_id)) chains.set(a.request_id, []);
      chains.get(a.request_id).push({
        seq: Number(a.seq) || 0,
        channel: a.channel_name || '',
        model: a.model || '',
        status: a.status,
        reason: a.reason || null
      });
    }
    return rows.map((row) => ({ ...requestView(row), chain: chains.get(row.id) || [] }));
  }

  function getRequestDetail(id) {
    const row = haStore.getRequest(id);
    if (!row) return null;
    return {
      ...requestView(row),
      chain: haStore.listAttempts(id).map(attemptView)
    };
  }

  function listEvents(query = {}) {
    return haStore.listEvents({
      serviceId: String(query.serviceId || ''),
      type: String(query.type || ''),
      hours: clampInt(query.hours, 0, 24 * 365, 72),
      limit: clampInt(query.limit, 1, 500, 100)
    }).map(eventView);
  }

  function status() {
    return { ...haStore.counts(), services: haStore.listServices().length };
  }

  return {
    proxyRouter,
    overview,
    serviceDetail,
    suggestions: composeSuggestions,
    listServices: () => haStore.listServices().map(serviceView),
    getService: (id) => {
      const row = haStore.getService(id);
      return row ? serviceView(row) : null;
    },
    createService,
    updateService,
    deleteService,
    regenerateToken,
    checkToken,
    runTest,
    listRequests,
    getRequestDetail,
    listEvents,
    targetOptions,
    onProbe,
    onTargetState,
    status
  };
}
