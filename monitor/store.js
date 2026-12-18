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
import {
  cleanPrice, costCents, dayKeyOf, dayStart, usageOf,
  parseCostTz, DEFAULT_COST_TZ, DAY_MS
} from './pricing.js';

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
  /**
   * 费用单价（¥ / 百万 token）。0 = 未知，探测照常进行，只是那次费用记 0。
   *
   * 分三层：全局默认 → 渠道覆盖 → 模型目标覆盖，就近生效。
   * 只有 L3 真实生成与 L4 工具调用会产生费用；L1/L2 不发计费请求，永远记 0。
   */
  costPerMTokIn: 0,
  costPerMTokOut: 0,
  /** 最外层单价口径：渠道/目标都没填时套用全局 */
  costGlobalEnabled: true,
  /** 费用页「今天/近 7 天/近 30 天」额外展示的成本口径日界，默认跟随进程本地时区 */
  costTz: DEFAULT_COST_TZ,
  /** 费用页是否把「按字符估算的 token」算进来（关掉只统计上游真实回传的 usage） */
  costIncludeEstimated: true,
  /** 费用页单日柱状/表格的可查询天数上限 */
  costRetentionDays: RETENTION_DAYS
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
    costPerMTokIn: cleanPrice(s.costPerMTokIn),
    costPerMTokOut: cleanPrice(s.costPerMTokOut),
    costGlobalEnabled: s.costGlobalEnabled !== false,
    costTz: parseCostTz(s.costTz),
    costIncludeEstimated: s.costIncludeEstimated !== false,
    costRetentionDays: Math.round(clampNumber(s.costRetentionDays, 1, 3650, RETENTION_DAYS))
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

-- 自动探测的费用账本：按「目标 × 本地日」累加。
-- 单独的日粒度表而不是在 rollups 上加列，是因为 rollups 会被保留期清理、
-- 且按分钟桶存，拿它算「每天花了多少」要扫几十万行；
-- 这张表一天一个目标一行，几千个目标也只几万行，保留期也比明细长（费用是账，不能随手清）。
CREATE TABLE IF NOT EXISTS cost_daily (
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  day_start INTEGER NOT NULL,
  probes INTEGER NOT NULL DEFAULT 0,
  billed_requests INTEGER NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  estimated_probes INTEGER NOT NULL DEFAULT 0,
  cost_cents REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (target_id, day)
);
CREATE INDEX IF NOT EXISTS idx_cost_daily_day ON cost_daily(day);
`;

/* ---------------- 费用预测 ---------------- */

/** 目标每天大约被 L3 / L4 各探测多少次 —— 与 scheduler.dueLevels 的节奏对齐 */
function probesPerDay(levels, intervalSec, deepIntervalSec) {
  const set = new Set(String(levels || '').split(',').map((s) => s.trim()));
  // 故障/恢复中会按 downIntervalSec（默认 60s）加快，但那是偶发，
  // 预测只用正常节奏，偏高会吓人、偏低会漏算，正常节奏更接近真实账单。
  const l3 = set.has('l3') ? 86400 / Math.max(30, Number(intervalSec) || 300) : 0;
  const l4 = set.has('l4') ? 86400 / Math.max(600, Number(deepIntervalSec) || 21600) : 0;
  return { l3, l4, total: l3 + l4 };
}

/**
 * 自动探测的日消耗预测。
 *
 * 先在内存库上一次性算出「每个目标最近一次 L3 / L4 的 token 用量」，
 * 再按目标自己的探测节奏外推。没有历史的目标用「一次最小生成」的保守值
 * （输入按 prompt 长度估，输出按 max_tokens 的一半估），这样多开一个模型前
 * 就能看到它大概会烧多少钱。
 */
function reportForecast(store, cards, byTarget, settings, now) {
  const blank = { targets: 0, probesPerDay: 0, tokensInPerDay: 0, tokensOutPerDay: 0, costCentsPerDay: 0, costYuanPerDay: 0, samples: 0 };
  if (!cards.length) return { ...blank, currency: 'CNY', note: '还没有监控目标' };

  // 最近一次 L3 / L4 的 token 用量：只查一次，避免 N 个目标 N 次查询
  const sampleStmt = store.db.prepare(`
    SELECT target_id, level, tokens_in, tokens_out FROM (
      SELECT target_id, level, tokens_in, tokens_out, ts,
             ROW_NUMBER() OVER (PARTITION BY target_id, level ORDER BY ts DESC) AS rn
      FROM probes WHERE level IN ('l3','l4') AND ts >= ?
    ) WHERE rn = 1`);
  const samples = new Map();
  for (const row of sampleStmt.all(now - 14 * DAY_MS)) {
    const item = samples.get(row.target_id) || {};
    item[row.level] = {
      tokensIn: Math.max(0, Number(row.tokens_in) || 0),
      tokensOut: Math.max(0, Number(row.tokens_out) || 0)
    };
    samples.set(row.target_id, item);
  }

  // 无历史时的保守估算：输入 = prompt 字符数 / 1.5 + 40（chat 模板开销），输出 = max_tokens/2
  const promptChars = String(settings.probePrompt || '只回复 OK').length;
  const fallbackIn = Math.max(16, Math.round(promptChars / 1.5) + 40);

  let sum = { ...blank };
  let priced = 0;
  for (const card of cards) {
    if (!card.enabled || !card.channel_enabled) continue;
    const target = byTarget.get(card.id);
    if (!target) continue;
    const pace = probesPerDay(card.levels, card.interval_sec, card.deep_interval_sec);
    if (!pace.total) continue;
    const sample = samples.get(card.id) || {};
    const l3 = sample.l3;
    const l4 = sample.l4;
    const l3In = l3 && l3.tokensIn ? l3.tokensIn : fallbackIn;
    const l3Out = l3 && l3.tokensOut ? l3.tokensOut : Math.max(1, Math.round((Number(card.max_tokens) || 512) / 2));
    // L4 的 prompt 里有 tools 定义，输入普遍比 L3 大；没有样本时按 3 倍估
    const l4In = l4 && l4.tokensIn ? l4.tokensIn : l3In * 3;
    const l4Out = l4 && l4.tokensOut ? l4.tokensOut : 8;
    const tokensInPerDay = pace.l3 * l3In + pace.l4 * l4In;
    const tokensOutPerDay = pace.l3 * l3Out + pace.l4 * l4Out;
    const cents = costCents({
      tokensIn: tokensInPerDay,
      tokensOut: tokensOutPerDay,
      priceIn: target.effectivePriceIn,
      priceOut: target.effectivePriceOut
    });
    if (target.effectivePriceIn || target.effectivePriceOut) priced++;
    sum.targets += 1;
    sum.probesPerDay += pace.total;
    sum.tokensInPerDay += tokensInPerDay;
    sum.tokensOutPerDay += tokensOutPerDay;
    sum.costCentsPerDay += cents;
    if (l3 || l4) sum.samples += 1;
  }

  return {
    ...sum,
    currency: 'CNY',
    // 四舍五入到分以下两位，前端直接展示
    costYuanPerDay: Math.round(sum.costCentsPerDay) / 100,
    costYuanPerMonth: Math.round(sum.costCentsPerDay * 30.4) / 100,
    pricedTargets: priced,
    note: priced
      ? '按各目标最近一次 L3 / L4 的真实 token 用量 × 当前探测间隔外推'
      : '还没有配置单价，填上单价后这里会给出每天/每月的大致开销'
  };
}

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
    // 渠道 / 模型目标各自的单价（¥/M tokens），0 = 未设置，回落到全局或上一级
    this._ensureColumns('channels', [
      ['cost_in', 'REAL NOT NULL DEFAULT 0'],
      ['cost_out', 'REAL NOT NULL DEFAULT 0']
    ]);
    this._ensureColumns('targets', [
      ['cost_in', 'REAL NOT NULL DEFAULT 0'],
      ['cost_out', 'REAL NOT NULL DEFAULT 0']
    ]);
    // 老版本可能已经建过 cost_daily，补列（只有本次新增的列需要兜底）
    this._ensureColumns('cost_daily', [
      ['billed_requests', 'INTEGER NOT NULL DEFAULT 0'],
      ['estimated_probes', 'INTEGER NOT NULL DEFAULT 0']
    ]);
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
             t.deep_interval_sec, t.enabled, t.created_at, t.cost_in, t.cost_out,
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
      cost_in: cleanPrice(input.costIn),
      cost_out: cleanPrice(input.costOut),
      created_at: now,
      updated_at: now
    };
    this.db.prepare(`INSERT INTO channels
      (id,name,base_url,api_key_enc,provider,group_name,enabled,notes,cost_in,cost_out,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      row.id, row.name, row.base_url, row.api_key_enc, row.provider,
      row.group_name, row.enabled, row.notes, row.cost_in, row.cost_out,
      row.created_at, row.updated_at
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
    if (patch.costIn != null) add('cost_in', cleanPrice(patch.costIn));
    if (patch.costOut != null) add('cost_out', cleanPrice(patch.costOut));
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
      (id,channel_id,model,interval_sec,timeout_ms,max_tokens,levels,deep_interval_sec,enabled,cost_in,cost_out,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      channelId,
      String(input.model || '').trim(),
      Math.round(clampNumber(input.intervalSec, 30, 86400, 300)),
      Math.round(clampNumber(input.timeoutMs, 1000, 180000, 30000)),
      Math.round(clampNumber(input.maxTokens, 1, 512, 512)),
      String(input.levels || 'l1,l2,l3'),
      Math.round(clampNumber(input.deepIntervalSec, 600, 604800, 21600)),
      input.enabled === false ? 0 : 1,
      cleanPrice(input.costIn),
      cleanPrice(input.costOut),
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
    if (patch.costIn != null) add('cost_in', cleanPrice(patch.costIn));
    if (patch.costOut != null) add('cost_out', cleanPrice(patch.costOut));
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

  /* ---------------- 探测费用 ---------------- */

  /**
   * 单价解析：模型目标 > 渠道 > 全局默认。返回 ¥/M tokens。
   *
   * 为什么不让调用方自己挑：三处价格都可能为 0（未填），
   * 判定规则散在 scheduler / api / 前端会各写一份，最后一定对不上。
   */
  priceFor(targetRow) {
    const t = targetRow || {};
    const settings = this.getSettings();
    const pick = (...vals) => {
      for (const v of vals) {
        const n = cleanPrice(v);
        if (n > 0) return n;
      }
      return 0;
    };
    const channel = t.channel_id ? (this.getChannel(t.channel_id) || {}) : {};
    const useGlobal = settings.costGlobalEnabled !== false;
    return {
      in: pick(t.cost_in, channel.cost_in, useGlobal ? settings.costPerMTokIn : 0),
      out: pick(t.cost_out, channel.cost_out, useGlobal ? settings.costPerMTokOut : 0),
      source: cleanPrice(t.cost_in) || cleanPrice(t.cost_out) ? 'target'
        : (cleanPrice(channel.cost_in) || cleanPrice(channel.cost_out) ? 'channel'
          : (useGlobal && (settings.costPerMTokIn || settings.costPerMTokOut) ? 'global' : 'none'))
    };
  }

  /**
   * 记一次探测的费用。
   *
   * 只有真的产生计费请求的层才会计入：L1 是 DNS/TCP/TLS + HEAD，L2 是 GET /models，
   * 上游都不收费；把它们也记成「探测次数」会让「每天花了多少」看起来很多却对不上账。
   * L3 / L4 以及它们的兜底请求才是真花钱的部分（兜底由 usageOf 合并）。
   */
  bumpCost(result, target) {
    const r = result || {};
    const level = String(r.level || '');
    if (level !== 'l3' && level !== 'l4') return null;
    const t = target || this.getTarget(r.target_id);
    if (!t) return null;

    const usage = usageOf(r);
    // L3 空响应 / 被截断时上游照样计费（input 也计价），所以这里不按 ok 过滤。
    // 唯一的例外是两个 token 都为 0 —— 那种情况是请求根本没到上游（网络层失败）。
    if (!usage.tokensIn && !usage.tokensOut) return null;

    const price = this.priceFor(t);
    const cents = costCents({
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      priceIn: price.in,
      priceOut: price.out
    });
    const ts = Number(r.ts) || Date.now();
    const tz = this.getSettings().costTz;
    const day = dayKeyOf(ts, tz);
    const start = dayStart(ts, tz);
    const estimated = usage.estimated ? 1 : 0;

    this.db.prepare(`INSERT INTO cost_daily
      (target_id,day,day_start,probes,billed_requests,tokens_in,tokens_out,estimated_probes,cost_cents,updated_at)
      VALUES (?,?,?,1,?,?,?,?,?,?)
      ON CONFLICT(target_id,day) DO UPDATE SET
        probes = probes + 1,
        billed_requests = billed_requests + excluded.billed_requests,
        tokens_in = tokens_in + excluded.tokens_in,
        tokens_out = tokens_out + excluded.tokens_out,
        estimated_probes = estimated_probes + excluded.estimated_probes,
        cost_cents = cost_cents + excluded.cost_cents,
        day_start = excluded.day_start,
        updated_at = excluded.updated_at`).run(
      t.id, day, start, usage.billedRequests, usage.tokensIn, usage.tokensOut,
      estimated, cents, Date.now()
    );

    return {
      ts,
      targetId: t.id,
      channelId: t.channel_id || null,
      channel: t.channel_name || t.name || '',
      model: t.model || '',
      level,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      estimated: !!usage.estimated,
      billedRequests: usage.billedRequests,
      priceIn: price.in,
      priceOut: price.out,
      priceSource: price.source,
      costCents: cents,
      costYuan: cents / 100
    };
  }

  /** 某个目标最近 N 天的费用（含今天），用于模型行的「今日 ¥x.xx」 */
  targetCostSummary(targetId, { days = 1, tz, now = Date.now() } = {}) {
    const zone = tz || this.getSettings().costTz;
    const fromDay = dayKeyOf(dayStart(now, zone) - (Math.max(1, days) - 1) * DAY_MS, zone);
    const row = this.db.prepare(`SELECT
        COALESCE(SUM(probes),0) AS probes,
        COALESCE(SUM(tokens_in),0) AS tokensIn,
        COALESCE(SUM(tokens_out),0) AS tokensOut,
        COALESCE(SUM(estimated_probes),0) AS estimated,
        COALESCE(SUM(cost_cents),0) AS cents
      FROM cost_daily WHERE target_id = ? AND day >= ?`).get(targetId, fromDay);
    const tokensIn = Number(row.tokensIn || 0);
    const tokensOut = Number(row.tokensOut || 0);
    const target = this.getTarget(targetId);
    const price = target ? this.priceFor(target) : null;
    // 与 costReport 同口径：按当前单价从 token 重算，不读写入时的 cost_cents 快照
    const cents = price
      ? costCents({ tokensIn, tokensOut, priceIn: price.in, priceOut: price.out })
      : Number(row.cents || 0);
    return {
      days,
      probes: Number(row.probes || 0),
      tokensIn,
      tokensOut,
      estimatedProbes: Number(row.estimated || 0),
      costCents: cents,
      costYuan: cents / 100
    };
  }

  listCostDays(targetId, { days = 30, tz, now = Date.now() } = {}) {
    const zone = tz || this.getSettings().costTz;
    const n = Math.min(3650, Math.max(1, Math.round(Number(days) || 30)));
    const from = dayStart(now, zone) - (n - 1) * DAY_MS;
    const fromDay = dayKeyOf(from, zone);
    const sql = targetId
      ? 'SELECT * FROM cost_daily WHERE target_id = ? AND day >= ? ORDER BY day ASC'
      : 'SELECT * FROM cost_daily WHERE day >= ? ORDER BY day ASC';
    const prices = new Map();
    const priceOf = (id) => {
      if (!prices.has(id)) {
        const t = this.getTarget(id);
        prices.set(id, t ? this.priceFor(t) : null);
      }
      return prices.get(id);
    };
    return (targetId ? this.db.prepare(sql).all(targetId, fromDay) : this.db.prepare(sql).all(fromDay))
      .map((r) => {
        // cost_daily.cost_cents 是写入当时的快照：之后补单价 / 改价，历史行里的
        // 金额还是旧价算出来的。展示一律按「当前单价 × token」重算（pricing.js 第 4 条）。
        const price = priceOf(r.target_id);
        const cents = price
          ? costCents({
            tokensIn: Number(r.tokens_in || 0),
            tokensOut: Number(r.tokens_out || 0),
            priceIn: price.in,
            priceOut: price.out
          })
          : Number(r.cost_cents || 0);
        return {
          day: Number(r.day),
          dayStart: Number(r.day_start),
          targetId: r.target_id,
          probes: Number(r.probes || 0),
          billedRequests: Number(r.billed_requests || 0),
          tokensIn: Number(r.tokens_in || 0),
          tokensOut: Number(r.tokens_out || 0),
          estimatedProbes: Number(r.estimated_probes || 0),
          costCents: cents,
          costYuan: cents / 100
        };
      });
  }

  /**
   * 费用总览：给「费用」页与 /costs 接口。
   *
   * 返回「按本地日铺满的空序列」而不是只回有数据的日子：否则前端画柱状图
   * 要把 0 值补齐，补错一格整张图就错位（ha.js 里踩过同类坑）。
   */
  costReport({ days = 30, tz, now = Date.now() } = {}) {
    const settings = this.getSettings();
    const zone = tz || settings.costTz;
    const n = Math.min(3650, Math.max(1, Math.round(Number(days) || 30)));
    const todayStart = dayStart(now, zone);
    const fromStart = todayStart - (n - 1) * DAY_MS;
    const rows = this.listCostDays(null, { days: n, tz: zone, now });
    const cards = this.listCards();
    const byTarget = new Map();
    for (const row of cards) {
      const price = this.priceFor(row);
      byTarget.set(row.id, {
        targetId: row.id,
        channelId: row.channel_id,
        channel: row.channel_name,
        model: row.model,
        enabled: !!(row.enabled && row.channel_enabled),
        levels: String(row.levels || '').split(',').map((s) => s.trim()).filter(Boolean),
        intervalSec: Number(row.interval_sec) || 300,
        priceIn: cleanPrice(row.cost_in),
        priceOut: cleanPrice(row.cost_out),
        effectivePriceIn: price.in,
        effectivePriceOut: price.out,
        priceSource: price.source,
        probes: 0,
        billedRequests: 0,
        tokensIn: 0,
        tokensOut: 0,
        estimatedProbes: 0,
        costCents: 0
      });
    }
    const blank = () => ({ probes: 0, billedRequests: 0, tokensIn: 0, tokensOut: 0, estimatedProbes: 0, costCents: 0 });
    const bucket = new Map();
    for (let t = fromStart; t <= todayStart; t += DAY_MS) {
      // items 是「这天各个模型花了多少」，前端点开某一天就能看到是谁在烧钱；
      // 不按天再查一次库，顺手在这里累出来。
      bucket.set(t, { day: t, ...blank(), items: new Map() });
    }
    const total = blank();
    for (const r of rows) {
      // day_start 是写入当时的日界；用户改了 costTz 之后老行可能落在空隙里。
      // 这里用 day 反推出属于当前时区的哪一天，但不做四舍五入到半天 —— 日界变化最多几小时，
      // 老数据的归属只影响个别边界，宁可落在相邻日也不要整行丢弃。
      let key = dayKeyOf(r.dayStart, zone) === r.day ? r.dayStart : null;
      if (key == null) {
        const guess = dayStart(r.dayStart, zone);
        key = bucket.has(guess) ? guess : null;
      }
      const card = byTarget.get(r.targetId);
      const add = (into) => {
        into.probes += r.probes;
        into.billedRequests += r.billedRequests;
        into.tokensIn += r.tokensIn;
        into.tokensOut += r.tokensOut;
        into.estimatedProbes += r.estimatedProbes;
        into.costCents += r.costCents;
      };
      const hit = key == null ? null : bucket.get(key);
      if (hit) {
        add(hit);
        if (card) {
          const item = hit.items.get(r.targetId) || {
            targetId: r.targetId, channel: card.channel, model: card.model, ...blank(),
            effectivePriceIn: card.effectivePriceIn, effectivePriceOut: card.effectivePriceOut
          };
          add(item);
          hit.items.set(r.targetId, item);
        }
      }
      add(total);
      if (card) add(card);
    }

    const weekFrom = todayStart - 6 * DAY_MS;
    const today = bucket.get(todayStart) || { ...blank(), day: todayStart, items: new Map() };
    const monthFrom = todayStart - 29 * DAY_MS;
    const sum7 = blank();
    const sum30 = blank();
    for (const [day, b] of bucket) {
      if (day >= monthFrom) { sum30.costCents += b.costCents; sum30.probes += b.probes; }
      if (day >= weekFrom) { sum7.costCents += b.costCents; sum7.probes += b.probes; }
    }
    const series = Array.from(bucket.values())
      .sort((a, b) => a.day - b.day)
      // Map 不能直接 JSON 化；转成按花费倒序的数组，前端拿到就能渲染
      .map((d) => ({ ...d, items: Array.from(d.items.values()).sort((a, b) => b.costCents - a.costCents) }));
    const activeDays = series.filter((d) => d.probes > 0).length;
    const targets = Array.from(byTarget.values()).sort((a, b) => b.costCents - a.costCents);

    // 「按当前单价，一天会花多少」：用这个目标历史平均的每次探测 token 数 × 每天探测次数推算。
    // 让用户填完价格立刻看到量级，而不必等一天。
    const forecast = reportForecast(this, cards, byTarget, settings, now);

    return {
      tz: zone === 'local' ? 'local' : zone,
      days: n,
      from: fromStart,
      todayStart,
      currency: 'CNY',
      pricing: {
        enabled: settings.costGlobalEnabled !== false,
        in: settings.costPerMTokIn,
        out: settings.costPerMTokOut,
        includeEstimated: settings.costIncludeEstimated !== false,
        unit: '¥/M tokens',
        // 三处都没填时前端要提示「填价格才看得到金额」，而不是显示一堆 0
        configured: !!(settings.costPerMTokIn || settings.costPerMTokOut
          || cards.some((c) => cleanPrice(c.cost_in) || cleanPrice(c.cost_out)))
      },
      today: {
        day: todayStart,
        probes: today.probes || 0,
        billedRequests: today.billedRequests || 0,
        tokensIn: today.tokensIn || 0,
        tokensOut: today.tokensOut || 0,
        estimatedProbes: today.estimatedProbes || 0,
        costCents: today.costCents || 0,
        costYuan: (today.costCents || 0) / 100
      },
      last7: { costCents: sum7.costCents, costYuan: sum7.costCents / 100, probes: sum7.probes },
      last30: { costCents: sum30.costCents, costYuan: sum30.costCents / 100, probes: sum30.probes },
      total: {
        ...total,
        costYuan: total.costCents / 100,
        // 折合每天：只按「有探测的日子」摊，停了一周不会把历史成本摊成很便宜
        avgPerDayYuan: activeDays ? total.costCents / 100 / activeDays : 0,
        activeDays
      },
      forecast,
      series,
      targets
    };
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
    // 费用账本单独一个保留期：它是「账」，默认至少留两年，
    // 跟着明细一年就删掉会让「上个月花了多少」变成查不到。
    const costDays = Math.max(90, Number(settings.costRetentionDays) || days);
    const costCut = now - costDays * 86400_000;
    const d = this.db.prepare('DELETE FROM cost_daily WHERE day_start < ?').run(costCut).changes;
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
      costs: Number(d),
      haRequests: Number(haRequests),
      haEvents: Number(haEvents),
      retentionDays: days,
      rollupDays,
      costDays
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
      newestTs: span.newest ? Number(span.newest) : null,
      costDays: Number(this.db.prepare('SELECT COUNT(*) AS n FROM cost_daily').get().n || 0),
      costOldest: (() => {
        const r = this.db.prepare('SELECT MIN(day_start) AS t FROM cost_daily').get();
        return r && r.t ? Number(r.t) : null;
      })()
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
