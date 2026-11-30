/**
 * 官方 QQ 机器人（QQ 开放平台 v2）。
 *
 * 和 OneBot 最大的不同：官方**没有**「填个 webhook 就能发」的入口，
 * 而且发消息要求机器人有一条活着的 WebSocket 网关连接（离线直接拒发）。
 * 所以这里做了三件事：
 *   1. AppID + AppSecret 换 access_token，带缓存与提前 60 秒续期；
 *   2. 维护 /gateway 的 WebSocket 长连接（心跳、重连、致命码停机）；
 *   3. 从群 / 单聊消息事件里采集 openid，供管理台直接选，并优先用被动回复省额度。
 *
 * 官方限制（2026-11 文档）：
 *   - 被动回复：群聊 60 分钟 / 5 次（开发者是群主或管理员时 50 次），单聊 60 分钟 / 4 次；
 *   - 主动消息：需要权限与额度，群 20 条/分钟 + 每天 1000 条，单聊 20 条/分钟 + 每天 1000 条；
 *   - 主动消息若含 URL 可能被拒（40054010），这里默认把链接抹成「[链接]」。
 */
import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { decrypt } from './crypto.js';

const API_BASE = process.env.QQ_OPENAPI_BASE || 'https://api.sgroup.qq.com';
const SANDBOX_BASE = process.env.QQ_SANDBOX_BASE || 'https://sandbox.api.sgroup.qq.com';
const TOKEN_URLS = process.env.QQ_TOKEN_URL
  ? [process.env.QQ_TOKEN_URL]
  // 官方文档两处写法都出现过，第一个不通就换第二个
  : ['https://bots.qq.com/app/getAppAccessToken', 'https://api.bot.qq.com/app/getAppAccessToken'];

/** GROUP_AND_C2C_EVENT：群 @ 消息 + 单聊消息，openid 只能从这里拿 */
const INTENTS = 1 << 25;

/** 这些关闭码重连也没用，直接停下并提示 */
const FATAL_CLOSE = {
  4013: 'intents 参数不受支持',
  4014: 'intents 无权限：请先在开放平台开通群聊 / 单聊消息权限',
  4914: '机器人已下架，请到开放平台检查状态',
  4915: '机器人已封禁'
};

const ERROR_LABELS = {
  11244: 'access_token 无效或已过期',
  11255: '请求无效：openid 不对，或不是从消息事件里拿到的',
  304023: '主动消息待审核，暂未下发',
  304103: '消息 ID 已过期，无法被动回复',
  304061: '消息内容无效',
  40034024: 'msg_id 无效或越权',
  40034100: '主动消息超过频控限制',
  40034101: '机器人不在该群',
  40034105: '没有主动消息权限（需在开放平台申请）',
  40034128: '被动回复时间或次数超限',
  40054003: '机器人不是群成员',
  40054005: '消息被去重（同一 msg_id + msg_seq）',
  40054007: '消息长度超限',
  40054010: '消息包含不允许的 URL',
  40054016: '机器人已下线',
  50055001: 'QQ 服务端发送异常，请稍后重试'
};

/** 被动回复失败、值得退回主动消息的错误码 */
const PASSIVE_FAIL = new Set([304103, 40034024, 40034128, 40034005]);

const tokenCache = new Map();

function toMessage(err) {
  return err && err.message ? err.message : String(err);
}

function parseConfig(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const c = JSON.parse(String(raw || '{}'));
    return c && typeof c === 'object' ? c : {};
  } catch {
    return {};
  }
}

/**
 * 取 AppSecret：新记录是 AES-256-GCM 加密的 appSecretEnc，
 * 老记录可能还是明文 appSecret，这里一并兼容。
 */
export function qqSecret(cfg) {
  if (!cfg) return '';
  if (cfg.appSecret) return String(cfg.appSecret).trim();
  if (cfg.appSecretEnc) {
    try { return decrypt(String(cfg.appSecretEnc)).trim(); } catch { return ''; }
  }
  return '';
}

/** 发出去之前把 markdown 星号和链接处理掉：群里看到的是干净纯文本，也不容易撞 URL 风控 */
export function formatQQContent(text, max = 1500) {
  const s = String(text == null ? '' : text)
    .replace(/\*\*/g, '')
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function qqErrorText(code, message = '') {
  const label = ERROR_LABELS[Number(code)];
  const detail = String(message || '').trim().slice(0, 160);
  if (label && detail) return `code ${code} · ${label}（${detail}）`;
  if (label) return `code ${code} · ${label}`;
  if (code) return `code ${code}${detail ? ' · ' + detail : ''}`;
  return detail || '发送失败';
}

/* ---------------- access_token ---------------- */

export async function getAccessToken(appId, appSecret, { force = false } = {}) {
  const id = String(appId || '').trim();
  const secret = String(appSecret || '').trim();
  if (!id || !secret) throw new Error('AppID / AppSecret 没填全');
  const hit = tokenCache.get(id);
  // 提前 60 秒续期：官方在这个窗口内会同时认新旧两个 token
  if (!force && hit && hit.secret === secret && hit.expiresAt - 60_000 > Date.now()) {
    return hit.token;
  }
  let lastErr = null;
  for (const url of TOKEN_URLS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: id, clientSecret: secret }),
        signal: AbortSignal.timeout(10_000)
      });
      const raw = await res.text();
      let data = {};
      try { data = JSON.parse(raw); } catch { /* 非 JSON 走下面的分支 */ }
      if (!res.ok) {
        lastErr = new Error(`获取 access_token 失败：HTTP ${res.status} ${raw.slice(0, 120)}`);
        continue;
      }
      // 官方业务错误也返回 200，必须看 body 里有没有 access_token
      if (!data.access_token) {
        lastErr = new Error(data.message
          ? `获取 access_token 失败：${qqErrorText(data.code, data.message)}`
          : '获取 access_token 失败：返回里没有 access_token');
        // 凭证错误换端点也没用，直接结束
        if (data.code) break;
        continue;
      }
      const ttl = (Number(data.expires_in) || 7200) * 1000;
      tokenCache.set(id, { token: data.access_token, secret, expiresAt: Date.now() + ttl });
      return data.access_token;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('获取 access_token 失败');
}

export function clearToken(appId) {
  tokenCache.delete(String(appId || ''));
}

/* ---------------- HTTP 发送 ---------------- */

let seq = 0;
const nextSeq = () => (seq = (seq % 60000) + 1);

async function postMessage(cfg, content, msgId) {
  const base = cfg.sandbox ? SANDBOX_BASE : API_BASE;
  const path = cfg.targetType === 'c2c'
    ? `/v2/users/${encodeURIComponent(cfg.targetId)}/messages`
    : `/v2/groups/${encodeURIComponent(cfg.targetId)}/messages`;
  const payload = { content, msg_type: 0 };
  if (msgId) {
    payload.msg_id = msgId;
    payload.msg_seq = nextSeq();
  }

  let token = await getAccessToken(cfg.appId, cfg.appSecret);
  const call = async (tk) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        Authorization: `QQBot ${tk}`,
        'X-Union-Appid': cfg.appId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000)
    });
    const raw = await res.text();
    let data = {};
    try { data = JSON.parse(raw); } catch { /* 错误时可能是纯文本 */ }
    const code = Number(data.code || data.err_code || 0);
    const ok = res.ok && !code;
    return {
      ok,
      status: res.status,
      code,
      httpOk: res.ok,
      error: ok ? '' : qqErrorText(code || res.status, data.message || raw)
    };
  };

  let r = await call(token);
  // token 被平台提前作废时刷一次再试
  if (!r.ok && r.status === 401) {
    clearToken(cfg.appId);
    token = await getAccessToken(cfg.appId, cfg.appSecret, { force: true });
    r = await call(token);
  }
  return r;
}

/**
 * 发一条官方 QQ 消息。
 * @param {{type:string,config:string|object}} target notify_targets 行
 * @param {object} opts { store, waitMs }
 */
export async function sendQQOfficial(target, title, text, opts = {}) {
  const cfg = parseConfig(target && target.config);
  const appId = String(cfg.appId || '').trim();
  const appSecret = qqSecret(cfg);
  const targetType = cfg.targetType === 'c2c' ? 'c2c' : 'group';
  const targetId = String(cfg.targetId || '').trim();
  if (!appId || !appSecret) return { ok: false, error: '官方 QQ 机器人需要 AppID 与 AppSecret' };
  if (!targetId) return { ok: false, error: targetType === 'c2c' ? '没填接收人的 user_openid' : '没填群 group_openid' };

  const store = opts.store || null;
  const conf = { ...cfg, appId, appSecret, targetType, targetId, sandbox: !!cfg.sandbox };

  // 官方要求机器人在线才能发消息；离线时先等一下网关。
  // requireGateway=false 只给单测/外部已保活的场景用，正常调用不要传。
  if (store && opts.requireGateway !== false) {
    const gw = ensureGateway({ ...conf, store, logger: opts.logger });
    if (!gw.online) {
      await gw.waitOnline(opts.waitMs == null ? 4000 : opts.waitMs);
    }
    if (!gw.online) {
      return {
        ok: false,
        error: '机器人网关未连接：' + (gw.error || '请检查 AppID / AppSecret、IP 白名单与消息权限')
      };
    }
  }

  const content = formatQQContent(text);
  if (!content) return { ok: false, error: '消息内容为空' };

  // 优先被动回复：55 分钟内收到过该会话的消息，就带 msg_id，不占主动消息额度
  let msgId = '';
  if (store && cfg.usePassive !== false) {
    const chat = store.getQQChat(appId, targetType, targetId);
    if (chat && chat.last_msg_id && Date.now() - Number(chat.last_msg_at || 0) < 55 * 60_000) {
      msgId = chat.last_msg_id;
    }
  }

  let r = await postMessage(conf, content, msgId);
  if (!r.ok && msgId && PASSIVE_FAIL.has(r.code)) {
    // 被动窗口过了就退回主动消息，别让告警丢在这
    r = await postMessage(conf, content, '');
    if (r.ok) r.note = '被动回复失败，已改用主动消息';
  }
  return r;
}

/* ---------------- WebSocket 网关 ---------------- */

async function fetchGatewayUrl(token, appId, sandbox) {
  const override = String(process.env.QQ_GATEWAY_URL || '').trim();
  if (override) return override;
  const base = sandbox ? SANDBOX_BASE : API_BASE;
  const res = await fetch(base + '/gateway', {
    headers: { Authorization: `QQBot ${token}`, 'X-Union-Appid': appId },
    signal: AbortSignal.timeout(10_000)
  });
  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch { /* ignore */ }
  if (!res.ok || !data.url) {
    throw new Error(`获取网关地址失败：HTTP ${res.status} ${raw.slice(0, 120)}`);
  }
  return data.url;
}

export class QQGateway extends EventEmitter {
  constructor({ appId, appSecret, sandbox = false, store = null, logger = console, gatewayUrl = '' }) {
    super();
    this.appId = String(appId || '');
    this.appSecret = String(appSecret || '');
    this.sandbox = !!sandbox;
    this.store = store;
    this.logger = logger;
    this.gatewayUrl = gatewayUrl || '';
    this.source = 'manual'; // manual：保存前手动连的临时网关；sync：由通知出口接管
    this.state = 'idle'; // idle | connecting | online | reconnecting | error | disabled
    this.error = '';
    this.since = 0;
    this.retry = 0;
    this.heartbeatMs = 0;
    this.lastSeq = null;
    this.started = false;
    this._stopped = true;
    this._ws = null;
    this._timer = null;
    this._hbTimer = null;
    this._ackedAt = 0;
    this._forceToken = false;
    this._closedOnce = false;
  }

  get online() {
    return this.state === 'online' && this._ws && this._ws.readyState === WebSocket.OPEN;
  }

  get status() {
    return {
      appId: this.appId,
      sandbox: this.sandbox,
      online: this.online,
      state: this.state,
      error: this.error,
      since: this.since || null,
      retry: this.retry,
      heartbeatMs: this.heartbeatMs,
      lastSeq: this.lastSeq
    };
  }

  start() {
    if (this.started && !this._stopped && this.state !== 'disabled') return;
    this.started = true;
    this._stopped = false;
    this.state = 'connecting';
    this._connect();
  }

  stop() {
    this._stopped = true;
    this.started = false;
    this.state = 'idle';
    this._clearTimers();
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try { ws.removeAllListeners(); ws.close(1000, 'stop'); } catch { /* ignore */ }
    }
  }

  waitOnline(timeoutMs = 5000) {
    if (this.online) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('online', on);
        resolve(v);
      };
      const on = () => finish(true);
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      this.once('online', on);
    });
  }

  _clearTimers() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null; }
  }

  _scheduleReconnect() {
    if (this._stopped) return;
    this.state = 'reconnecting';
    const base = Math.min(60_000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
    const wait = Math.round(base * (0.8 + Math.random() * 0.4));
    this.retry += 1;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this._connect();
    }, wait);
    if (this._timer.unref) this._timer.unref();
  }

  async _connect() {
    if (this._stopped) return;
    this.state = 'connecting';
    this._clearTimers();
    try {
      const tk = await getAccessToken(this.appId, this.appSecret, { force: this._forceToken });
      this._forceToken = false;
      const url = this.gatewayUrl || await fetchGatewayUrl(tk, this.appId, this.sandbox);
      if (this._stopped) return;

      const ws = new WebSocket(url, {
        headers: {
          Authorization: `QQBot ${tk}`,
          'X-Union-Appid': this.appId
        },
        handshakeTimeout: 12_000
      });
      this._ws = ws;
      this._closedOnce = false;

      ws.on('open', () => {
        if (this._ws !== ws) return;
        this.state = 'connecting';
        this.emit('open');
      });
      ws.on('message', (buf) => {
        if (this._ws !== ws) return;
        this._onFrame(buf, tk);
      });
      ws.on('error', (err) => {
        if (this._ws !== ws) return;
        this.error = toMessage(err);
        this.emit('gateway-error', err);
      });
      ws.on('close', (code, reason) => {
        if (this._ws !== ws) return;
        this._onClose(code, String(reason || ''));
      });
    } catch (err) {
      this.error = toMessage(err);
      this.emit('gateway-error', err);
      this._scheduleReconnect();
    }
  }

  _onClose(code, reason) {
    if (this._closedOnce) return;
    this._closedOnce = true;
    this._clearTimers();
    this.since = 0;
    if (this._stopped) {
      this.state = 'idle';
      return;
    }
    if (FATAL_CLOSE[code]) {
      this.state = 'disabled';
      this.error = `${FATAL_CLOSE[code]}（close ${code}${reason ? ' · ' + reason : ''}）`;
      this.logger.warn(`[monitor] QQ 机器人 ${this.appId} 已停止：${this.error}`);
      this.emit('disabled', this.error);
      return;
    }
    this.error = code === 1000 ? '' : `连接断开（close ${code}${reason ? ' · ' + reason : ''}）`;
    this._scheduleReconnect();
  }

  _onFrame(buf, token) {
    let msg;
    try {
      msg = JSON.parse(String(buf));
    } catch {
      return;
    }
    if (msg.s != null) this.lastSeq = msg.s;

    if (msg.op === 10) {
      this.heartbeatMs = Number(msg.d && msg.d.heartbeat_interval) || 30_000;
      this._startHeartbeat();
      this._identify(token);
      return;
    }
    if (msg.op === 11) {
      this._ackedAt = Date.now();
      return;
    }
    if (msg.op === 7) {
      // 服务端要求重连
      try { this._ws.close(4000, 'reconnect'); } catch { /* ignore */ }
      return;
    }
    if (msg.op === 9) {
      // invalid session：token 可能失效，刷新后重连
      this._forceToken = true;
      try { this._ws.close(4001, 'invalid session'); } catch { /* ignore */ }
      return;
    }
    if (msg.op === 0) {
      this._onEvent(msg.t, msg.d || {});
    }
  }

  _identify(token) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
    this._ws.send(JSON.stringify({
      op: 2,
      d: {
        token: `QQBot ${token}`,
        intents: INTENTS,
        shard: [0, 1],
        properties: { $os: process.platform, $browser: 'llm-speed-test', $device: 'server' }
      }
    }));
  }

  _startHeartbeat() {
    if (this._hbTimer) clearInterval(this._hbTimer);
    this._ackedAt = Date.now();
    this._hbTimer = setInterval(() => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
      // 连续两个周期没收到 ACK，认为连接假死
      if (this.heartbeatMs && Date.now() - this._ackedAt > this.heartbeatMs * 2.5) {
        try { this._ws.terminate(); } catch { /* ignore */ }
        return;
      }
      try {
        this._ws.send(JSON.stringify({ op: 1, d: this.lastSeq }));
      } catch { /* ignore */ }
    }, Math.max(5000, Math.floor(this.heartbeatMs / 2)));
    if (this._hbTimer.unref) this._hbTimer.unref();
  }

  _onEvent(type, d) {
    if (type === 'READY' || type === 'RESUMED') {
      this.state = 'online';
      this.since = Date.now();
      this.error = '';
      this.retry = 0;
      this.emit('online');
      return;
    }
    if (!this.store) return;

    if (type === 'GROUP_AT_MESSAGE_CREATE' || type === 'GROUP_MESSAGE_CREATE') {
      const openid = String(d.group_openid || '');
      if (!openid) return;
      this.store.upsertQQChat({
        appId: this.appId,
        kind: 'group',
        openid,
        msgId: String(d.id || ''),
        at: Date.now()
      });
      this.emit('chat', { kind: 'group', openid, msgId: d.id, content: d.content });
      return;
    }
    if (type === 'C2C_MESSAGE_CREATE') {
      const openid = String((d.author && d.author.user_openid) || '');
      if (!openid) return;
      this.store.upsertQQChat({
        appId: this.appId,
        kind: 'c2c',
        openid,
        title: String((d.author && d.author.username) || ''),
        msgId: String(d.id || ''),
        at: Date.now()
      });
      this.emit('chat', { kind: 'c2c', openid, msgId: d.id, content: d.content });
    }
  }
}

/* ---------------- 网关注册表 ---------------- */

const gateways = new Map();

export function gatewayKey(appId, sandbox) {
  return `${appId}:${sandbox ? 'sandbox' : 'prod'}`;
}

export function ensureGateway({ appId, appSecret, sandbox = false, store = null, logger = console, source = 'manual' }) {
  const id = String(appId || '').trim();
  const secret = String(appSecret || '').trim();
  if (!id || !secret) throw new Error('AppID / AppSecret 没填全');
  const key = gatewayKey(id, sandbox);
  let gw = gateways.get(key);
  if (!gw) {
    gw = new QQGateway({ appId: id, appSecret: secret, sandbox, store, logger });
    gw.on('gateway-error', (err) => {
      logger.warn(`[monitor] QQ 网关 ${id}${sandbox ? '(沙箱)' : ''}: ${toMessage(err)}`);
    });
    gateways.set(key, gw);
  } else {
    gw.appSecret = secret;
    if (store) gw.store = store;
  }
  // 一旦被某个通知出口引用，就不再是「临时」网关
  if (source === 'sync') gw.source = 'sync';
  if (!gw.started || gw._stopped || gw.state === 'disabled') gw.start();
  return gw;
}

/** 按当前启用的通知出口增删网关：删掉出口或停用后不再空跑连接 */
export function syncGateways({ store, logger = console }) {
  const wanted = new Map();
  for (const t of store.listNotifyTargets()) {
    if (t.type !== 'qq-official' || !t.enabled) continue;
    const c = parseConfig(t.config);
    const appId = String(c.appId || '').trim();
    const appSecret = qqSecret(c);
    if (!appId || !appSecret) continue;
    wanted.set(gatewayKey(appId, !!c.sandbox), { appId, appSecret, sandbox: !!c.sandbox });
  }
  for (const [key, gw] of gateways) {
    if (wanted.has(key)) continue;
    // 只回收自己拉起的连接；保存前手动连的临时网关留着，等用户配完
    if (gw.source === 'sync') {
      gw.stop();
      gateways.delete(key);
    }
  }
  for (const c of wanted.values()) ensureGateway({ ...c, store, logger, source: 'sync' });
  return gatewayStatuses();
}

export function gatewayStatuses() {
  return [...gateways.values()].map((g) => g.status);
}

export function getGateway(appId, sandbox) {
  return gateways.get(gatewayKey(String(appId || '').trim(), !!sandbox)) || null;
}

export function stopAllGateways() {
  for (const gw of gateways.values()) gw.stop();
  gateways.clear();
}
