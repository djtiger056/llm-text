/**
 * 监控子系统的存储层（SQLite，Node 22+ 内置 node:sqlite，零原生依赖）。
 *
 * 设计要点：
 * - probes 只留原始明细（默认 7 天），rollups 按分钟聚合后长期保留；
 * - target_state 单独一张表，调度器每秒扫它，避免 JOIN 大表；
 * - 渠道 Key 加密后落盘，任何查询都不返回密文。
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'crypto';
import { statSync } from 'fs';
import { DB_FILE, LOG_DIR, RETENTION_DAYS, ROLLUP_RETENTION_DAYS } from './config.js';
import { encrypt, decrypt } from './crypto.js';
import { normalizeEndpoint } from '../llm-endpoint.js';

const MINUTE = 60;

/**
 * 「同一个上游」的判定键。
 *
 * 测速页存的是用户手填的地址，可能是 `https://x`、`https://x/v1`、
 * `https://x/v1/chat/completions`，也可能是百炼的 compatible-mode 前缀；
 * 直接用字符串比较会把同一个渠道拆成好几条。这里复用请求层的归一化，
 * 把它们收敛成真正会请求的 chat/completions 地址。
 */
export function channelUrlKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    return normalizeEndpoint(text).replace(/\/+$/, '');
  } catch {
    return text.replace(/\/+$/, '').toLowerCase();
  }
}

export const DEFAULT_SETTINGS = {
  paused: false,
  alertEnabled: true,
  consecutiveFail: 3,
  recoverSuccess: 2,
  availabilityWindowMin: 15,
  availabilityThreshold: 90,
  slowTtftMs: 8000,
  silenceSec: 1800,
  /** 明细默认保留一年；重启不会丢，只有超过保留期才会清理 */
  retentionDays: RETENTION_DAYS,
  /** 分钟级聚合的保留期，实际生效值不会短于明细保留期 */
  rollupRetentionDays: ROLLUP_RETENTION_DAYS,
  /** 新建模型的默认超时，已有模型仍用自己的 timeout_ms */
  probeTimeoutMs: 30000,
  /**
   * 卡流兜底：响应头到达后这么久还没有任何 token，就并行补一条非流式请求。
   * 设为 0 关闭。中转站「先回 200 再长时间只发 keepalive」时靠它避免误判。
   */
  probeStallFallbackMs: 20000,
  /** 新建 / 导入目标的默认探测间隔（秒），已有目标仍用自己的 interval_sec */
  defaultIntervalSec: 300,
  /** 判定故障后的快速复探间隔（秒），原来硬编码 60s */
  downIntervalSec: 60,
  /** 降级（单次失败未到故障阈值）是否也发告警 */
  alertDegraded: true,
  /** 是否把上游原始返回写进 probes.raw 与 JSONL 归档 */
  saveRaw: true,
  /** 单条原始返回的最大字符数，防止思考模型把库撑大 */
  rawLimit: 4000,
  /** 是否额外写 data/monitor/logs/YYYY-MM-DD.jsonl */
  archiveLogs: true,
  allowPrivate: false,
  probePrompt: '只回复 OK',
  costPerMTokIn: 0,
  costPerMTokOut: 0
};

function clampNumber(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  return {
    paused: !!s.paused,
    alertEnabled: !!s.alertEnabled,
    consecutiveFail: Math.round(clampNumber(s.consecutiveFail, 1, 20, 3)),
    recoverSuccess: Math.round(clampNumber(s.recoverSuccess, 1, 10, 2)),
    availabilityWindowMin: Math.round(clampNumber(s.availabilityWindowMin, 1, 1440, 15)),
    availabilityThreshold: clampNumber(s.availabilityThreshold, 1, 100, 90),
    slowTtftMs: Math.round(clampNumber(s.slowTtftMs, 500, 120000, 8000)),
    silenceSec: Math.round(clampNumber(s.silenceSec, 0, 86400, 1800)),
    // 一年是默认值，允许拉到 10 年；旧的 1..365 上限会把「长期保存」卡死
    retentionDays: Math.round(clampNumber(s.retentionDays, 1, 3650, RETENTION_DAYS)),
    rollupRetentionDays: Math.round(clampNumber(s.rollupRetentionDays, 30, 3650, ROLLUP_RETENTION_DAYS)),
    probeTimeoutMs: Math.round(clampNumber(s.probeTimeoutMs, 3000, 300000, 30000)),
    probeStallFallbackMs: Math.round(clampNumber(s.probeStallFallbackMs, 0, 180000, 20000)),
    defaultIntervalSec: Math.round(clampNumber(s.defaultIntervalSec, 30, 86400, 300)),
    downIntervalSec: Math.round(clampNumber(s.downIntervalSec, 15, 3600, 60)),
    alertDegraded: s.alertDegraded !== false,
    saveRaw: s.saveRaw !== false,
    rawLimit: Math.round(clampNumber(s.rawLimit, 200, 20000, 4000)),
    archiveLogs: s.archiveLogs !== false,
    allowPrivate: !!s.allowPrivate,
    probePrompt: String(s.probePrompt || DEFAULT_SETTINGS.probePrompt).slice(0, 200),
    costPerMTokIn: clampNumber(s.costPerMTokIn, 0, 1e6, 0),
    costPerMTokOut: clampNumber(s.costPerMTokOut, 0, 1e6, 0)
  };
}

/** 通知出口可订阅的事件；空值视为「故障 + 恢复」，和旧行为一致 */
export const NOTIFY_EVENTS = ['down', 'degraded', 'recover'];

export function normalizeEvents(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const set = new Set(list.map((s) => String(s).trim().toLowerCase()).filter((e) => NOTIFY_EVENTS.includes(e)));
  if (!set.size) ['down', 'recover'].forEach((e) => set.add(e));
  return NOTIFY_EVENTS.filter((e) => set.has(e)).join(',');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'auto',
  group_name TEXT NOT NULL DEFAULT '默认',
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  interval_sec INTEGER NOT NULL DEFAULT 300,
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  max_tokens INTEGER NOT NULL DEFAULT 512,
  levels TEXT NOT NULL DEFAULT 'l1,l2,l3',
  deep_interval_sec INTEGER NOT NULL DEFAULT 21600,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(channel_id, model)
);

CREATE TABLE IF NOT EXISTS target_state (
  target_id TEXT PRIMARY KEY REFERENCES targets(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'unknown',
  score INTEGER NOT NULL DEFAULT 0,
  since INTEGER NOT NULL,
  consecutive_fail INTEGER NOT NULL DEFAULT 0,
  consecutive_ok INTEGER NOT NULL DEFAULT 0,
  last_probe_at INTEGER,
  last_ok_at INTEGER,
  last_error_kind TEXT,
  last_error_msg TEXT,
  last_ttft_ms INTEGER,
  next_probe_at INTEGER NOT NULL DEFAULT 0,
  last_l1_at INTEGER NOT NULL DEFAULT 0,
  last_l2_at INTEGER NOT NULL DEFAULT 0,
  last_l3_at INTEGER NOT NULL DEFAULT 0,
  last_l4_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  ok INTEGER NOT NULL,
  state TEXT NOT NULL,
  http_status INTEGER,
  ttft_ms INTEGER,
  total_ms INTEGER,
  tokens_in INTEGER,
  tokens_out INTEGER,
  error_kind TEXT,
  error_msg TEXT,
  sample TEXT,
  raw TEXT,
  flags TEXT
);
CREATE INDEX IF NOT EXISTS idx_probes_target_ts ON probes(target_id, ts);

CREATE TABLE IF NOT EXISTS rollups (
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  bucket INTEGER NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  success INTEGER NOT NULL DEFAULT 0,
  degraded INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  ttft_sum INTEGER NOT NULL DEFAULT 0,
  ttft_n INTEGER NOT NULL DEFAULT 0,
  ttft_max INTEGER NOT NULL DEFAULT 0,
  total_sum INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (target_id, bucket)
);

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  severity TEXT NOT NULL,
  cause TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  acked_at INTEGER,
  acked_by TEXT,
  last_notified_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_incidents_target ON incidents(target_id, started_at);

CREATE TABLE IF NOT EXISTS notify_targets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  events TEXT NOT NULL DEFAULT 'down,recover',
  config TEXT NOT NULL DEFAULT '{}',
  last_ok INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  last_sent_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 官方 QQ 机器人：群 / 单聊的 openid 只能从消息事件里拿到，
-- 收到消息时落库，管理台就能直接选，不用去翻 WebSocket 日志。
CREATE TABLE IF NOT EXISTS qq_chats (
  app_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  openid TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  last_msg_id TEXT,
  last_msg_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, kind, openid)
);
`;

export class MonitorStore {
  constructor(file = DB_FILE) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec('PRAGMA synchronous=NORMAL;');
    this.db.exec('PRAGMA foreign_keys=ON;');
    this.db.exec('PRAGMA busy_timeout=3000;');
    this.db.exec(SCHEMA);
    this._migrate();
    this._views = new Map();
    this._prepareViews();
  }

  /** 旧库升级：probes.raw 是后加的列，SCHEMA 的 CREATE TABLE IF NOT EXISTS 不会补 */
  _migrate() {
    this._ensureColumns('probes', [['raw', 'TEXT']]);
    // 通知出口的事件订阅与最近发送结果是后加的，老库里没有
    this._ensureColumns('notify_targets', [
      ['events', "TEXT NOT NULL DEFAULT 'down,recover'"],
      // QQ（OneBot）需要 access_token / 目标类型 / 群号，统一塞进 JSON
      ['config', "TEXT NOT NULL DEFAULT '{}'"],
      ['last_ok', 'INTEGER'],
      ['last_error', "TEXT NOT NULL DEFAULT ''"],
      ['last_sent_at', 'INTEGER']
    ]);
  }

  _ensureColumns(table, cols) {
    let have = [];
    try {
      have = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name));
    } catch {
      have = [];
    }
    if (!have.length) return;
    for (const [name, type] of cols) {
      if (have.includes(name)) continue;
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      } catch (err) {
        if (!/duplicate column/i.test(String(err && err.message))) throw err;
      }
    }
  }

  _prepareViews() {
    const q = (sql) => this.db.prepare(sql);
    this._views.set('listChannels', q('SELECT * FROM channels ORDER BY created_at ASC'));
    this._views.set('listTargets', q('SELECT * FROM targets ORDER BY created_at ASC'));
    this._views.set('listTargetsByChannel', q('SELECT * FROM targets WHERE channel_id = ? ORDER BY created_at ASC'));
    this._views.set('getChannel', q('SELECT * FROM channels WHERE id = ?'));
    this._views.set('getTarget', q(`
      SELECT t.*, c.name AS channel_name, c.base_url, c.provider, c.group_name,
             c.api_key_enc, c.enabled AS channel_enabled
      FROM targets t JOIN channels c ON c.id = t.channel_id WHERE t.id = ?`));
    this._views.set('getState', q('SELECT * FROM target_state WHERE target_id = ?'));
    this._views.set('listCards', q(`
      SELECT t.id, t.channel_id, t.model, t.interval_sec, t.timeout_ms, t.max_tokens, t.levels,
             t.deep_interval_sec, t.enabled, t.created_at,
             c.name AS channel_name, c.base_url, c.provider, c.group_name,
             c.enabled AS channel_enabled,
             s.state, s.score, s.since, s.consecutive_fail, s.consecutive_ok,
             s.last_probe_at, s.last_ok_at, s.last_error_kind, s.last_error_msg,
             s.last_ttft_ms, s.next_probe_at,
             s.last_l1_at, s.last_l2_at, s.last_l3_at, s.last_l4_at
      FROM targets t
      JOIN channels c ON c.id = t.channel_id
      LEFT JOIN target_state s ON s.target_id = t.id
      ORDER BY c.created_at ASC, t.created_at ASC`));
    this._views.set('listRunnable', q(`
      SELECT t.*, c.name AS channel_name, c.base_url, c.provider, c.group_name,
             c.api_key_enc, c.enabled AS channel_enabled,
             COALESCE(s.state, 'unknown') AS state,
             COALESCE(s.score, 0) AS score,
             COALESCE(s.since, 0) AS since,
             COALESCE(s.consecutive_fail, 0) AS consecutive_fail,
             COALESCE(s.consecutive_ok, 0) AS consecutive_ok,
             s.last_probe_at, s.last_ok_at, s.last_error_kind, s.last_error_msg,
             s.last_ttft_ms, COALESCE(s.next_probe_at, 0) AS next_probe_at,
             COALESCE(s.last_l1_at, 0) AS last_l1_at,
             COALESCE(s.last_l2_at, 0) AS last_l2_at,
             COALESCE(s.last_l3_at, 0) AS last_l3_at,
             COALESCE(s.last_l4_at, 0) AS last_l4_at
      FROM targets t
      JOIN channels c ON c.id = t.channel_id
      LEFT JOIN target_state s ON s.target_id = t.id
      WHERE t.enabled = 1 AND c.enabled = 1
      ORDER BY COALESCE(s.next_probe_at, 0) ASC`));
    /**
     * 各层最近一条探测：抽屉要同时画 L1→L4，而各层频次差得远
     * （L1 每轮都跑，L4 几小时一次），按「最近 N 条不分层」取样必然拿不全低频层。
     * 用窗口函数按层分组取最新一条，一次查询拿齐，也和 limit 解耦。
     */
    this._views.set('recentProbesByLevel', q(`
      SELECT ts, level, ok, state, http_status, ttft_ms, total_ms, error_kind, error_msg
      FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY level ORDER BY ts DESC) AS rn
        FROM probes WHERE target_id = ?
      ) WHERE rn = 1`));
    /**
     * 当前异常事件（已停用目标除外）。
     *
     * 运行概览把停用目标单列进 disabled、不计入在线状态，异常事件却按全量取 ——
     * 于是停用的渠道还挂在告警横幅上，两个视图对同一份数据给出两种结论。
     * 这里只过滤停用目标，事件行本身不删：停用那一刻确实出过故障，事后仍要能查，
     * 所以「历史事件」查询（listIncidents）保持原样不过滤。
     */
    this._views.set('listIncidentsEnabled', q(`
      SELECT i.*, t.model, c.name AS channel_name, c.base_url
      FROM incidents i
      JOIN targets t ON t.id = i.target_id
      JOIN channels c ON c.id = t.channel_id
      WHERE t.enabled = 1 AND c.enabled = 1 AND i.ended_at IS NULL
      ORDER BY i.started_at DESC LIMIT ?`));
  }

  /* ---------------- 渠道 ---------------- */

  listChannels() {
    return this._views.get('listChannels').all();
  }

  getChannel(id) {
    return this._views.get('getChannel').get(id) || null;
  }

  createChannel(input) {
    const now = Date.now();
    const id = randomUUID();
    const row = {
      id,
      name: String(input.name || '').trim() || '未命名渠道',
      base_url: String(input.baseUrl || input.url || '').trim(),
      api_key_enc: encrypt(input.apiKey || ''),
      provider: String(input.provider || 'auto'),
      group_name: String(input.group || '默认').trim() || '默认',
      enabled: input.enabled === false ? 0 : 1,
      notes: String(input.notes || ''),
      created_at: now,
      updated_at: now
    };
    this.db.prepare(`INSERT INTO channels
      (id,name,base_url,api_key_enc,provider,group_name,enabled,notes,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      row.id, row.name, row.base_url, row.api_key_enc, row.provider,
      row.group_name, row.enabled, row.notes, row.created_at, row.updated_at
    );
    return id;
  }

  updateChannel(id, patch) {
    const current = this.getChannel(id);
    if (!current) return false;
    const sets = [];
    const vals = [];
    const add = (col, val) => { sets.push(`${col} = ?`); vals.push(val); };
    if (patch.name != null) add('name', String(patch.name).trim() || current.name);
    if (patch.baseUrl != null) add('base_url', String(patch.baseUrl).trim());
    if (patch.apiKey != null && String(patch.apiKey).trim() !== '') add('api_key_enc', encrypt(patch.apiKey));
    if (patch.provider != null) add('provider', String(patch.provider));
    if (patch.group != null) add('group_name', String(patch.group).trim() || '默认');
    if (patch.enabled != null) add('enabled', patch.enabled ? 1 : 0);
    if (patch.notes != null) add('notes', String(patch.notes));
    if (!sets.length) return true;
    add('updated_at', Date.now());
    vals.push(id);
    this.db.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return true;
  }

  deleteChannel(id) {
    return this.db.prepare('DELETE FROM channels WHERE id = ?').run(id).changes > 0;
  }

  /* ---------------- 探测目标 ---------------- */

  listTargets(channelId) {
    return channelId
      ? this._views.get('listTargetsByChannel').all(channelId)
      : this._views.get('listTargets').all();
  }

  getTarget(id) {
    return this._views.get('getTarget').get(id) || null;
  }

  createTarget(channelId, input) {
    const now = Date.now();
    const id = randomUUID();
    this.db.prepare(`INSERT INTO targets
      (id,channel_id,model,interval_sec,timeout_ms,max_tokens,levels,deep_interval_sec,enabled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      channelId,
      String(input.model || '').trim(),
      Math.round(clampNumber(input.intervalSec, 30, 86400, 300)),
      Math.round(clampNumber(input.timeoutMs, 1000, 180000, 30000)),
      Math.round(clampNumber(input.maxTokens, 1, 512, 512)),
      String(input.levels || 'l1,l2,l3'),
      Math.round(clampNumber(input.deepIntervalSec, 600, 604800, 21600)),
      input.enabled === false ? 0 : 1,
      now,
      now
    );
    this.ensureState(id);
    return id;
  }

  updateTarget(id, patch) {
    const current = this.db.prepare('SELECT * FROM targets WHERE id = ?').get(id);
    if (!current) return false;
    const sets = [];
    const vals = [];
    const add = (col, val) => { sets.push(`${col} = ?`); vals.push(val); };
    if (patch.model != null) add('model', String(patch.model).trim());
    if (patch.intervalSec != null) add('interval_sec', Math.round(clampNumber(patch.intervalSec, 30, 86400, current.interval_sec)));
    if (patch.timeoutMs != null) add('timeout_ms', Math.round(clampNumber(patch.timeoutMs, 1000, 180000, current.timeout_ms)));
    if (patch.maxTokens != null) add('max_tokens', Math.round(clampNumber(patch.maxTokens, 1, 512, current.max_tokens)));
    if (patch.levels != null) add('levels', String(patch.levels));
    if (patch.deepIntervalSec != null) add('deep_interval_sec', Math.round(clampNumber(patch.deepIntervalSec, 600, 604800, current.deep_interval_sec)));
    if (patch.enabled != null) add('enabled', patch.enabled ? 1 : 0);
    if (!sets.length) return true;
    add('updated_at', Date.now());
    vals.push(id);
    this.db.prepare(`UPDATE targets SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return true;
  }

  deleteTarget(id) {
    return this.db.prepare('DELETE FROM targets WHERE id = ?').run(id).changes > 0;
  }

  /* ---------------- 状态 ---------------- */

  ensureState(targetId) {
    const now = Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO target_state
      (target_id,state,score,since,next_probe_at,updated_at)
      VALUES (?,?,?,?,?,?)`).run(targetId, 'unknown', 0, now, now, now);
  }

  getState(targetId) {
    return this._views.get('getState').get(targetId) || null;
  }

  saveState(targetId, state) {
    const now = Date.now();
    this.db.prepare(`UPDATE target_state SET
      state=?, score=?, since=?, consecutive_fail=?, consecutive_ok=?,
      last_probe_at=?, last_ok_at=?, last_error_kind=?, last_error_msg=?,
      last_ttft_ms=?, next_probe_at=?, last_l1_at=?, last_l2_at=?, last_l3_at=?, last_l4_at=?,
      updated_at=?
      WHERE target_id=?`).run(
      state.state, Math.round(state.score || 0), state.since || now,
      state.consecutive_fail || 0, state.consecutive_ok || 0,
      state.last_probe_at ?? null, state.last_ok_at ?? null,
      state.last_error_kind ?? null, state.last_error_msg ?? null,
      state.last_ttft_ms ?? null, state.next_probe_at ?? 0,
      state.last_l1_at ?? 0, state.last_l2_at ?? 0, state.last_l3_at ?? 0, state.last_l4_at ?? 0,
      now, targetId
    );
  }

  listCards() {
    return this._views.get('listCards').all();
  }

  listRunnable() {
    return this._views.get('listRunnable').all();
  }

  /* ---------------- 探测明细 ---------------- */

  insertProbe(p) {
    const info = this.db.prepare(`INSERT INTO probes
      (target_id,ts,level,ok,state,http_status,ttft_ms,total_ms,tokens_in,tokens_out,error_kind,error_msg,sample,raw,flags)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      p.target_id, p.ts, p.level, p.ok ? 1 : 0, p.state || 'unknown',
      p.http_status ?? null, p.ttft_ms ?? null, p.total_ms ?? null,
      p.tokens_in ?? null, p.tokens_out ?? null,
      p.error_kind ?? null, String(p.error_msg || '').slice(0, 500),
      String(p.sample || '').slice(0, 200),
      // 设置里的 rawLimit 通常更小；这里再兜一层，避免误把整包 HTML 写进来
      p.raw ? String(p.raw).slice(0, 20000) : null,
      p.flags ? JSON.stringify(p.flags).slice(0, 1000) : null
    );
    return Number(info.lastInsertRowid);
  }

  bumpRollup(p) {
    const bucket = Math.floor(p.ts / 1000 / MINUTE) * MINUTE;
    const success = p.ok && p.state !== 'degraded' ? 1 : 0;
    const degraded = p.ok && p.state === 'degraded' ? 1 : 0;
    const failed = p.ok ? 0 : 1;
    const ttftSum = Number.isFinite(p.ttft_ms) ? p.ttft_ms : 0;
    const ttftN = Number.isFinite(p.ttft_ms) ? 1 : 0;
    const ttftMax = Number.isFinite(p.ttft_ms) ? p.ttft_ms : 0;
    const totalSum = Number.isFinite(p.total_ms) ? p.total_ms : 0;
    this.db.prepare(`INSERT INTO rollups
      (target_id,bucket,total,success,degraded,failed,ttft_sum,ttft_n,ttft_max,total_sum)
      VALUES (?,?,1,?,?,?,?,?,?,?)
      ON CONFLICT(target_id,bucket) DO UPDATE SET
        total = total + 1,
        success = success + excluded.success,
        degraded = degraded + excluded.degraded,
        failed = failed + excluded.failed,
        ttft_sum = ttft_sum + excluded.ttft_sum,
        ttft_n = ttft_n + excluded.ttft_n,
        ttft_max = MAX(ttft_max, excluded.ttft_max),
        total_sum = total_sum + excluded.total_sum`).run(
      p.target_id, bucket, success, degraded, failed, ttftSum, ttftN, ttftMax, totalSum
    );
  }

  aggregate(targetId, fromBucket) {
    // 调用方通常传毫秒时间戳；rollups.bucket 存的是「秒」。
    // 这里统一归一化，避免出现 1.7e12 与 2.9e7 比较导致永远查不到数据。
    const from = fromBucket > 1e12 ? Math.floor(fromBucket / 1000) : fromBucket;
    const row = this.db.prepare(`SELECT
      COALESCE(SUM(total),0) AS total,
      COALESCE(SUM(success),0) AS success,
      COALESCE(SUM(degraded),0) AS degraded,
      COALESCE(SUM(failed),0) AS failed,
      COALESCE(SUM(ttft_sum),0) AS ttftSum,
      COALESCE(SUM(ttft_n),0) AS ttftN,
      COALESCE(SUM(total_sum),0) AS totalSum
      FROM rollups WHERE target_id = ? AND bucket >= ?`).get(targetId, from);
    const total = Number(row.total || 0);
    return {
      total,
      success: Number(row.success || 0),
      degraded: Number(row.degraded || 0),
      failed: Number(row.failed || 0),
      ttftAvg: row.ttftN ? Math.round(Number(row.ttftSum) / Number(row.ttftN)) : null,
      totalAvg: total ? Math.round(Number(row.totalSum) / total) : null
    };
  }

  hourlySeries(targetId, fromBucket) {
    const from = fromBucket > 1e12 ? Math.floor(fromBucket / 1000) : fromBucket;
    const rows = this.db.prepare(`SELECT
      (bucket / 3600) * 3600 AS hour,
      SUM(total) AS total, SUM(success) AS success,
      SUM(degraded) AS degraded, SUM(failed) AS failed,
      SUM(ttft_sum) AS ttftSum, SUM(ttft_n) AS ttftN
      FROM rollups WHERE target_id = ? AND bucket >= ?
      GROUP BY hour ORDER BY hour`).all(targetId, from);
    return rows.map((r) => ({
      hour: Number(r.hour) * 1000,
      total: Number(r.total || 0),
      success: Number(r.success || 0),
      degraded: Number(r.degraded || 0),
      failed: Number(r.failed || 0),
      ttftAvg: r.ttftN ? Math.round(Number(r.ttftSum) / Number(r.ttftN)) : null
    }));
  }

  recentProbes(targetId, limit = 60, level = 'l3') {
    return this.db.prepare(`SELECT ts, level, ok, state, http_status, ttft_ms, total_ms,
      error_kind, error_msg FROM probes
      WHERE target_id = ? AND level = ? ORDER BY ts DESC LIMIT ?`)
      .all(targetId, level, Math.min(500, Math.max(1, limit)))
      .reverse();
  }

  /**
   * 取最近若干条「不分层」的探测记录（按时间倒序）。
   * 注意：中控台的分层链路不要用这个 —— 低频层会被高频层挤出窗口，
   * 要画 L1→L4 请用 recentProbesByLevel。
   */
  recentProbesAll(targetId, limit = 32) {
    return this.db.prepare(`SELECT ts, level, ok, state, http_status, ttft_ms, total_ms,
      error_kind, error_msg FROM probes
      WHERE target_id = ? ORDER BY ts DESC LIMIT ?`)
      .all(targetId, Math.min(200, Math.max(1, limit)));
  }

  /** 各层最近一条（不受层间频次差异影响），供中控台抽屉画 L1→L4 链路 */
  recentProbesByLevel(targetId) {
    return this._views.get('recentProbesByLevel').all(targetId);
  }

  /** 探测历史：hours=0 表示不限时间，只受保留期约束 */
  listProbes(targetId, { hours = 24, level = 'l3', limit = 200 } = {}) {
    const n = Math.min(2000, Math.max(1, Number(limit) || 200));
    const h = Number(hours);
    const since = Number.isFinite(h) && h > 0 ? Date.now() - h * 3600_000 : 0;
    return this.db.prepare(`SELECT ts, level, ok, state, http_status, ttft_ms, total_ms,
      tokens_in, tokens_out, error_kind, error_msg, sample, raw, flags
      FROM probes WHERE target_id = ? AND level = ? AND ts >= ?
      ORDER BY ts DESC LIMIT ?`).all(targetId, level, since, n).reverse();
  }

  errorsSince(targetId, fromTs, limit = 5) {
    return this.db.prepare(`SELECT ts, error_kind, error_msg FROM probes
      WHERE target_id = ? AND ok = 0 AND ts >= ? ORDER BY ts DESC LIMIT ?`)
      .all(targetId, fromTs, limit);
  }

  /* ---------------- 事件 ---------------- */

  getOpenIncident(targetId) {
    return this.db.prepare('SELECT * FROM incidents WHERE target_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1')
      .get(targetId) || null;
  }

  openIncident(targetId, severity, cause, detail) {
    const existing = this.getOpenIncident(targetId);
    if (existing) return null;
    const now = Date.now();
    const info = this.db.prepare(`INSERT INTO incidents
      (target_id,severity,cause,detail,started_at) VALUES (?,?,?,?,?)`)
      .run(targetId, severity, String(cause).slice(0, 200), String(detail || '').slice(0, 1000), now);
    return Number(info.lastInsertRowid);
  }

  closeIncidents(targetId, at = Date.now()) {
    return this.db.prepare('UPDATE incidents SET ended_at = ? WHERE target_id = ? AND ended_at IS NULL')
      .run(at, targetId).changes;
  }

  ackIncident(id, by = 'admin') {
    return this.db.prepare('UPDATE incidents SET acked_at = ?, acked_by = ? WHERE id = ? AND acked_at IS NULL')
      .run(Date.now(), by, id).changes > 0;
  }

  listIncidents(limit = 50, openOnly = false) {
    const sql = `SELECT i.*, t.model, c.name AS channel_name, c.base_url
      FROM incidents i JOIN targets t ON t.id = i.target_id JOIN channels c ON c.id = t.channel_id
      ${openOnly ? 'WHERE i.ended_at IS NULL' : ''}
      ORDER BY i.started_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(Math.min(500, Math.max(1, limit)));
  }

  /**
   * 「当前异常」视图：只留启用目标上还没结束的事件。
   *
   * 与运行概览同口径 —— 停用的目标不计入在线状态，也就不该出现在告警里。
   * 历史不去动：listIncidents 仍然能查到这些事件，只是不再当成「当前在发生」。
   */
  listOpenIncidentsOfEnabled(limit = 50) {
    return this._views.get('listIncidentsEnabled').all(Math.min(500, Math.max(1, limit)));
  }

  markIncidentNotified(id, at = Date.now()) {
    this.db.prepare('UPDATE incidents SET last_notified_at = ? WHERE id = ?').run(at, id);
  }

  /* ---------------- 通知渠道 ---------------- */

  listNotifyTargets() {
    return this.db.prepare(`SELECT id,name,type,url,enabled,events,config,last_ok,last_error,last_sent_at,created_at
      FROM notify_targets ORDER BY created_at ASC`).all();
  }

  createNotifyTarget(input) {
    const id = randomUUID();
    // config 只存 QQ 这类需要额外参数的出口；JSON 化后统一读，避免加一堆空列
    const config = JSON.stringify(input.config && typeof input.config === 'object' ? input.config : {});
    this.db.prepare(`INSERT INTO notify_targets (id,name,type,url,enabled,events,config,created_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, String(input.name || '未命名').slice(0, 40), String(input.type || 'webhook'),
        String(input.url || ''), input.enabled === false ? 0 : 1,
        normalizeEvents(input.events), config, Date.now());
    return id;
  }

  updateNotifyTarget(id, patch) {
    const sets = [];
    const vals = [];
    if (patch.name != null) { sets.push('name = ?'); vals.push(String(patch.name).slice(0, 40)); }
    if (patch.type != null) { sets.push('type = ?'); vals.push(String(patch.type)); }
    if (patch.url != null) { sets.push('url = ?'); vals.push(String(patch.url)); }
    if (patch.enabled != null) { sets.push('enabled = ?'); vals.push(patch.enabled ? 1 : 0); }
    if (patch.events != null) { sets.push('events = ?'); vals.push(normalizeEvents(patch.events)); }
    if (patch.config != null) {
      sets.push('config = ?');
      vals.push(JSON.stringify(patch.config && typeof patch.config === 'object' ? patch.config : {}));
    }
    if (!sets.length) return false;
    vals.push(id);
    return this.db.prepare(`UPDATE notify_targets SET ${sets.join(', ')} WHERE id = ?`).run(...vals).changes > 0;
  }

  /** 记录最近一次发送结果，设置页可直接看到出口是不是通的 */
  markNotifyResult(id, ok, error = '') {
    return this.db.prepare(`UPDATE notify_targets SET last_ok = ?, last_error = ?, last_sent_at = ? WHERE id = ?`)
      .run(ok ? 1 : 0, String(error || '').slice(0, 300), Date.now(), id).changes > 0;
  }

  deleteNotifyTarget(id) {
    return this.db.prepare('DELETE FROM notify_targets WHERE id = ?').run(id).changes > 0;
  }

  /* ---------------- 官方 QQ 机器人会话（openid 采集） ---------------- */

  /**
   * 群 / 单聊每来一条消息就记一次。
   * title 只有单聊能拿到昵称；群聊没有群名，前端用 openid 兜底。
   */
  upsertQQChat({ appId, kind, openid, title = '', msgId = '', at = Date.now() }) {
    this.db.prepare(`INSERT INTO qq_chats (app_id,kind,openid,title,last_msg_id,last_msg_at,updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(app_id,kind,openid) DO UPDATE SET
        title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE qq_chats.title END,
        last_msg_id = CASE WHEN excluded.last_msg_id <> '' THEN excluded.last_msg_id ELSE qq_chats.last_msg_id END,
        last_msg_at = COALESCE(excluded.last_msg_at, qq_chats.last_msg_at),
        updated_at = excluded.updated_at`)
      .run(String(appId), String(kind), String(openid),
        String(title || '').slice(0, 80), String(msgId || ''),
        msgId ? at : null, at);
  }

  listQQChats(appId) {
    return this.db.prepare(`SELECT app_id,kind,openid,title,last_msg_id,last_msg_at,updated_at
      FROM qq_chats WHERE app_id = ? ORDER BY updated_at DESC LIMIT 200`).all(String(appId || ''));
  }

  getQQChat(appId, kind, openid) {
    return this.db.prepare(`SELECT app_id,kind,openid,title,last_msg_id,last_msg_at,updated_at
      FROM qq_chats WHERE app_id = ? AND kind = ? AND openid = ?`)
      .get(String(appId || ''), String(kind), String(openid));
  }

  deleteQQChat(appId, kind, openid) {
    return this.db.prepare('DELETE FROM qq_chats WHERE app_id = ? AND kind = ? AND openid = ?')
      .run(String(appId || ''), String(kind), String(openid)).changes > 0;
  }

  /* ---------------- 设置 ---------------- */

  getSettings() {
    const rows = this.db.prepare('SELECT k,v FROM settings').all();
    const raw = {};
    for (const r of rows) {
      try { raw[r.k] = JSON.parse(r.v); } catch { raw[r.k] = r.v; }
    }
    return normalizeSettings(raw);
  }

  saveSettings(patch) {
    const merged = normalizeSettings({ ...this.getSettings(), ...(patch || {}) });
    const stmt = this.db.prepare(`INSERT INTO settings (k,v) VALUES (?,?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v`);
    for (const [k, v] of Object.entries(merged)) {
      stmt.run(k, JSON.stringify(v));
    }
    return merged;
  }

  /* ---------------- 导入 / 清理 ---------------- */

  /**
   * 从测速页 / 浏览器 localStorage 的渠道记录导入：按「归一化地址 + Key」合并，模型挂成 target。
   *
   * 返回里带 items 明细，前端可以据此显示「新增 / 已存在 / 被跳过」，
   * 而不是只丢一个总数让用户猜。
   */
  importChannels(records, opts = {}) {
    const result = { channels: 0, targets: 0, skipped: 0, updatedKeys: 0, createdChannelIds: [], items: [] };
    if (!Array.isArray(records)) return result;
    const group = String(opts.group || '导入').slice(0, 30);
    // 同步只保存配置，默认不授权真实探测；启用必须由用户明确操作。
    const createEnabled = opts.enabled === true;
    const existing = this.listChannels();
    const keyOf = (c) => {
      try { return decrypt(c.api_key_enc) || ''; } catch { return ''; }
    };

    for (const rec of records.slice(0, 500)) {
      const url = String(rec && (rec.url || rec.baseUrl) || '').trim();
      const key = String(rec && rec.apiKey || '').trim();
      const model = String(rec && rec.model || '').trim();
      if (!url || !model) {
        result.skipped++;
        result.items.push({ model, status: 'skipped', reason: '缺少地址或模型' });
        continue;
      }

      const want = channelUrlKey(url);
      let channel = existing.find((c) => channelUrlKey(c.base_url) === want && keyOf(c) === key);

      // 同地址但监控侧还没填 Key，而这次带了 Key：补 Key，不新建一个空 Key 的重复渠道
      if (!channel && key) {
        const keyless = existing.find((c) => channelUrlKey(c.base_url) === want && !keyOf(c));
        if (keyless) {
          this.updateChannel(keyless.id, { apiKey: key });
          channel = this.getChannel(keyless.id);
          result.updatedKeys++;
        }
      }

      if (!channel) {
        const id = this.createChannel({
          name: rec.name || url,
          baseUrl: url,
          apiKey: key,
          provider: 'auto',
          group,
          enabled: createEnabled
        });
        channel = this.getChannel(id);
        existing.push(channel);
        result.channels++;
        result.createdChannelIds.push(id);
      }

      const has = this.db.prepare('SELECT 1 FROM targets WHERE channel_id = ? AND model = ?')
        .get(channel.id, model);
      if (has) {
        result.skipped++;
        result.items.push({ channelId: channel.id, channel: channel.name, model, status: 'duplicate' });
        continue;
      }

      this.createTarget(channel.id, {
        model,
        // 停用渠道由渠道开关拦住，方便用户启用渠道后开始监控；
        // 已运行渠道的新模型则单独停用，不能借用旧模型的启动授权。
        enabled: createEnabled || !channel.enabled,
        intervalSec: opts.intervalSec || 300,
        // 导入的渠道没有自己的超时设置，沿用全局默认
        timeoutMs: opts.timeoutMs,
        maxTokens: Number(rec.maxTokens) || 512
      });
      result.targets++;
      result.items.push({ channelId: channel.id, channel: channel.name, model, status: 'created' });
    }
    return result;
  }

  cleanup(settings = {}) {
    const days = Math.max(1, Number(settings.retentionDays) || RETENTION_DAYS);
    // 聚合不能比明细先过期：否则时间轴上还有历史，点开却没有任何数据
    const rollupDays = Math.max(30, days, Number(settings.rollupRetentionDays) || ROLLUP_RETENTION_DAYS);
    const incidentDays = Math.max(90, days);
    const now = Date.now();
    const probeCut = now - days * 86400_000;
    const rollupCut = now - rollupDays * 86400_000;
    const incidentCut = now - incidentDays * 86400_000;
    const a = this.db.prepare('DELETE FROM probes WHERE ts < ?').run(probeCut).changes;
    const b = this.db.prepare('DELETE FROM rollups WHERE bucket < ?').run(Math.floor(rollupCut / 1000)).changes;
    const c = this.db.prepare('DELETE FROM incidents WHERE ended_at IS NOT NULL AND ended_at < ?').run(incidentCut).changes;
    // 高可用调用链与探测明细同寿命；故障/恢复事件至少留 180 天
    let haRequests = 0;
    let haEvents = 0;
    try {
      const haEventCut = now - Math.max(180, days) * 86400_000;
      haRequests = this.db.prepare('DELETE FROM ha_requests WHERE ts < ?').run(probeCut).changes;
      haEvents = this.db.prepare('DELETE FROM ha_events WHERE ts < ?').run(haEventCut).changes;
    } catch {
      // ha_* 表尚未创建（监控初始化早期）时忽略
    }
    return {
      probes: Number(a),
      rollups: Number(b),
      incidents: Number(c),
      haRequests: Number(haRequests),
      haEvents: Number(haEvents),
      retentionDays: days,
      rollupDays
    };
  }

  /** 设置页展示用：库在哪、多大、存了多久，避免「重启就丢」的误解 */
  storageInfo() {
    const span = this.db.prepare('SELECT MIN(ts) AS oldest, MAX(ts) AS newest, COUNT(*) AS n FROM probes').get();
    let dbBytes = 0;
    // WAL 模式下新写入还在 -wal 里，只算主库会显示成 4KB，容易让人以为没存下来
    for (const f of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      try { dbBytes += statSync(f).size; } catch { /* 文件尚未落盘 */ }
    }
    return {
      dbFile: this.file,
      dbBytes,
      logDir: LOG_DIR,
      probes: Number(span.n || 0),
      oldestTs: span.oldest ? Number(span.oldest) : null,
      newestTs: span.newest ? Number(span.newest) : null
    };
  }

  stats() {
    const one = (sql) => Number(this.db.prepare(sql).get().n || 0);
    return {
      channels: one('SELECT COUNT(*) AS n FROM channels'),
      targets: one('SELECT COUNT(*) AS n FROM targets'),
      probes: one('SELECT COUNT(*) AS n FROM probes'),
      openIncidents: one('SELECT COUNT(*) AS n FROM incidents WHERE ended_at IS NULL')
    };
  }

  close() {
    try { this.db.close(); } catch { /* 已关闭 */ }
  }
}
