/**
 * 高可用路由的存储层。
 *
 * 与监控共用同一个 SQLite 库（monitor.db），这样：
 * - 成员直接引用 targets / channels，探测状态天然联动，不需要再同步一份渠道；
 * - 调用链、故障转移事件和探测明细放在同一个文件里，备份与保留期策略一致。
 *
 * 表职责：
 *   ha_services     对外暴露的「虚拟模型」配置（模型名、策略、超时、冷却）
 *   ha_members      虚拟模型 → 真实 target 的有序成员
 *   ha_member_state 成员级熔断/恢复状态（与 target_state 的探活判定分开）
 *   ha_requests     每次外部调用的汇总（成功、失败、转移次数）
 *   ha_attempts     调用链明细：按顺序记录尝试、跳过、失败原因
 *   ha_events       故障、恢复、失败转移、全部失败等时间线
 */
import { randomUUID } from 'crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ha_services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  public_model TEXT NOT NULL,
  strategy TEXT NOT NULL DEFAULT 'ordered',
  enabled INTEGER NOT NULL DEFAULT 1,
  require_token INTEGER NOT NULL DEFAULT 1,
  token_enc TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 120000,
  cooldown_sec INTEGER NOT NULL DEFAULT 60,
  skip_down INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ha_services_model ON ha_services(public_model COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS ha_members (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES ha_services(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 0,
  weight INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(service_id, target_id)
);
CREATE INDEX IF NOT EXISTS idx_ha_members_service ON ha_members(service_id, priority);
CREATE INDEX IF NOT EXISTS idx_ha_members_target ON ha_members(target_id);

CREATE TABLE IF NOT EXISTS ha_member_state (
  member_id TEXT PRIMARY KEY REFERENCES ha_members(id) ON DELETE CASCADE,
  consecutive_fail INTEGER NOT NULL DEFAULT 0,
  ejected_until INTEGER NOT NULL DEFAULT 0,
  down_since INTEGER,
  probe_state TEXT NOT NULL DEFAULT 'unknown',
  last_fail_at INTEGER,
  last_ok_at INTEGER,
  last_latency_ms INTEGER,
  last_error_kind TEXT,
  last_error_msg TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ha_requests (
  id TEXT PRIMARY KEY,
  service_id TEXT,
  service_name TEXT NOT NULL DEFAULT '',
  public_model TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'proxy',
  stream INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running',
  winner_member_id TEXT,
  winner_target_id TEXT,
  winner_label TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  total_ms INTEGER,
  http_status INTEGER,
  error_kind TEXT,
  error_msg TEXT,
  preview TEXT NOT NULL DEFAULT '',
  client_ip TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ha_requests_ts ON ha_requests(ts);
CREATE INDEX IF NOT EXISTS idx_ha_requests_service ON ha_requests(service_id, ts);

CREATE TABLE IF NOT EXISTS ha_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES ha_requests(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  member_id TEXT,
  target_id TEXT,
  channel_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  base_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  reason TEXT,
  http_status INTEGER,
  error_msg TEXT,
  ttft_ms INTEGER,
  total_ms INTEGER,
  bytes INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ha_attempts_request ON ha_attempts(request_id, seq);

CREATE TABLE IF NOT EXISTS ha_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service_id TEXT,
  member_id TEXT,
  target_id TEXT,
  type TEXT NOT NULL,
  channel_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  from_state TEXT,
  to_state TEXT,
  request_id TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ha_events_ts ON ha_events(ts);
CREATE INDEX IF NOT EXISTS idx_ha_events_service ON ha_events(service_id, ts);
`;

const REQUEST_FINISH_COLS = {
  status: 'status',
  winnerMemberId: 'winner_member_id',
  winnerTargetId: 'winner_target_id',
  winnerLabel: 'winner_label',
  attempts: 'attempts',
  failures: 'failures',
  skipped: 'skipped',
  ttftMs: 'ttft_ms',
  totalMs: 'total_ms',
  httpStatus: 'http_status',
  errorKind: 'error_kind',
  errorMsg: 'error_msg'
};

const STATE_COLS = {
  consecutiveFail: 'consecutive_fail',
  ejectedUntil: 'ejected_until',
  downSince: 'down_since',
  probeState: 'probe_state',
  lastFailAt: 'last_fail_at',
  lastOkAt: 'last_ok_at',
  lastLatencyMs: 'last_latency_ms',
  lastErrorKind: 'last_error_kind',
  lastErrorMsg: 'last_error_msg'
};

const MEMBER_VIEW_SQL = `
  SELECT m.*, t.model, t.timeout_ms, t.interval_sec, t.enabled AS target_enabled, t.levels,
         c.id AS channel_id, c.name AS channel_name, c.base_url, c.provider,
         c.group_name, c.enabled AS channel_enabled, c.api_key_enc,
         COALESCE(s.state, 'unknown') AS probe_state,
         COALESCE(s.score, 0) AS score,
         s.since AS probe_since, s.last_probe_at, s.last_ok_at AS probe_last_ok,
         s.last_error_kind AS probe_error_kind, s.last_error_msg AS probe_error_msg,
         s.last_ttft_ms AS probe_ttft,
         COALESCE(ms.consecutive_fail, 0) AS consecutive_fail,
         COALESCE(ms.ejected_until, 0) AS ejected_until,
         ms.down_since, ms.last_fail_at, ms.last_ok_at AS member_last_ok,
         ms.last_latency_ms, ms.last_error_kind AS member_error_kind,
         ms.last_error_msg AS member_error_msg,
         COALESCE(ms.probe_state, 'unknown') AS member_probe_state
  FROM ha_members m
  JOIN targets t ON t.id = m.target_id
  JOIN channels c ON c.id = t.channel_id
  LEFT JOIN target_state s ON s.target_id = t.id
  LEFT JOIN ha_member_state ms ON ms.member_id = m.id
`;

export class HaStore {
  constructor(db) {
    if (!db) throw new Error('HaStore 需要共享的 DatabaseSync 实例');
    this.db = db;
    this.db.exec(SCHEMA);
    this._prepare();
    // 进程异常退出会留下 running 记录，启动时统一收口，避免页面出现永远「进行中」
    this.markRunningAborted();
  }

  _prepare() {
    this._q = {
      getService: this.db.prepare('SELECT * FROM ha_services WHERE id = ?'),
      getServiceByModel: this.db.prepare('SELECT * FROM ha_services WHERE public_model = ? COLLATE NOCASE'),
      listServices: this.db.prepare('SELECT * FROM ha_services ORDER BY created_at ASC'),
      getMember: this.db.prepare(`${MEMBER_VIEW_SQL} WHERE m.id = ?`),
      listMembers: this.db.prepare(`${MEMBER_VIEW_SQL} WHERE m.service_id = ? ORDER BY m.priority ASC, m.created_at ASC`),
      listMembersByTarget: this.db.prepare(`${MEMBER_VIEW_SQL} WHERE m.target_id = ? ORDER BY m.priority ASC`),
      getMemberState: this.db.prepare('SELECT * FROM ha_member_state WHERE member_id = ?')
    };
  }

  /* ---------------- 虚拟服务 ---------------- */

  listServices() {
    return this._q.listServices.all();
  }

  getService(id) {
    return this._q.getService.get(String(id || '')) || null;
  }

  getServiceByModel(model) {
    return this._q.getServiceByModel.get(String(model || '').trim()) || null;
  }

  createService(input, tokenEnc = '') {
    const now = Date.now();
    const id = randomUUID();
    this.db.prepare(`INSERT INTO ha_services
      (id,name,public_model,strategy,enabled,require_token,token_enc,timeout_ms,cooldown_sec,skip_down,notes,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      input.name,
      input.publicModel,
      input.strategy,
      input.enabled ? 1 : 0,
      input.requireToken ? 1 : 0,
      tokenEnc,
      input.timeoutMs,
      input.cooldownSec,
      input.skipDown ? 1 : 0,
      input.notes || '',
      now,
      now
    );
    return id;
  }

  updateService(id, patch) {
    const current = this.getService(id);
    if (!current) return false;
    const map = {
      name: 'name',
      publicModel: 'public_model',
      strategy: 'strategy',
      enabled: 'enabled',
      requireToken: 'require_token',
      timeoutMs: 'timeout_ms',
      cooldownSec: 'cooldown_sec',
      skipDown: 'skip_down',
      notes: 'notes'
    };
    const sets = [];
    const vals = [];
    for (const [key, col] of Object.entries(map)) {
      if (patch[key] === undefined) continue;
      sets.push(`${col} = ?`);
      const v = patch[key];
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (!sets.length) return true;
    sets.push('updated_at = ?');
    vals.push(Date.now(), id);
    this.db.prepare(`UPDATE ha_services SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return true;
  }

  setServiceToken(id, tokenEnc) {
    return this.db.prepare('UPDATE ha_services SET token_enc = ?, updated_at = ? WHERE id = ?')
      .run(tokenEnc, Date.now(), id).changes > 0;
  }

  deleteService(id) {
    return this.db.prepare('DELETE FROM ha_services WHERE id = ?').run(id).changes > 0;
  }

  /* ---------------- 成员 ---------------- */

  listMembers(serviceId) {
    return this._q.listMembers.all(String(serviceId));
  }

  getMember(id) {
    return this._q.getMember.get(String(id || '')) || null;
  }

  listMembersByTarget(targetId) {
    return this._q.listMembersByTarget.all(String(targetId));
  }

  /**
   * 全量替换成员：按 target_id 保留原 member_id，
   * 这样调整顺序/权重不会丢掉已经积累的熔断与恢复时间。
   */
  replaceMembers(serviceId, list) {
    const existing = this.db.prepare('SELECT * FROM ha_members WHERE service_id = ?').all(serviceId);
    const byTarget = new Map(existing.map((m) => [m.target_id, m]));
    const keep = new Set();
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of list) {
        const cur = byTarget.get(item.targetId);
        if (cur) {
          this.db.prepare(`UPDATE ha_members SET priority = ?, weight = ?, enabled = ?, updated_at = ?
            WHERE id = ?`).run(item.priority, item.weight, item.enabled ? 1 : 0, now, cur.id);
          keep.add(cur.id);
        } else {
          const id = randomUUID();
          this.db.prepare(`INSERT INTO ha_members
            (id,service_id,target_id,priority,weight,enabled,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?)`).run(
            id, serviceId, item.targetId, item.priority, item.weight,
            item.enabled ? 1 : 0, now, now
          );
          // 新成员从监控当前状态起步：如果加入时渠道已经是 down，恢复时才能算出中断时长
          let seed = 'unknown';
          let seedSince = null;
          try {
            const row = this.db.prepare('SELECT state, since FROM target_state WHERE target_id = ?').get(item.targetId);
            if (row && row.state) {
              seed = row.state;
              if (seed === 'down') seedSince = row.since || null;
            }
          } catch { /* 状态表尚未建立时按 unknown 处理 */ }
          this.ensureMemberState(id, seed, seedSince);
          keep.add(id);
        }
      }
      for (const m of existing) {
        if (!keep.has(m.id)) this.db.prepare('DELETE FROM ha_members WHERE id = ?').run(m.id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* 事务已结束 */ }
      throw err;
    }
  }

  ensureMemberState(memberId, probeState = 'unknown', downSince = null) {
    const now = Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO ha_member_state
      (member_id,consecutive_fail,ejected_until,probe_state,down_since,updated_at)
      VALUES (?,0,0,?,?,?)`).run(memberId, String(probeState || 'unknown'), downSince, now);
  }

  getMemberState(memberId) {
    return this._q.getMemberState.get(memberId) || null;
  }

  saveMemberState(memberId, patch) {
    const current = this.getMemberState(memberId) || {};
    const merged = {
      consecutiveFail: current.consecutive_fail ?? 0,
      ejectedUntil: current.ejected_until ?? 0,
      downSince: current.down_since ?? null,
      probeState: current.probe_state || 'unknown',
      lastFailAt: current.last_fail_at ?? null,
      lastOkAt: current.last_ok_at ?? null,
      lastLatencyMs: current.last_latency_ms ?? null,
      lastErrorKind: current.last_error_kind ?? null,
      lastErrorMsg: current.last_error_msg ?? null,
      ...patch
    };
    this.db.prepare(`UPDATE ha_member_state SET
      consecutive_fail = ?, ejected_until = ?, down_since = ?, probe_state = ?,
      last_fail_at = ?, last_ok_at = ?, last_latency_ms = ?,
      last_error_kind = ?, last_error_msg = ?, updated_at = ?
      WHERE member_id = ?`).run(
      Number(merged.consecutiveFail) || 0,
      Number(merged.ejectedUntil) || 0,
      merged.downSince ?? null,
      String(merged.probeState || 'unknown'),
      merged.lastFailAt ?? null,
      merged.lastOkAt ?? null,
      merged.lastLatencyMs ?? null,
      merged.lastErrorKind ?? null,
      String(merged.lastErrorMsg || '').slice(0, 500) || null,
      Date.now(),
      memberId
    );
    return this.getMemberState(memberId);
  }

  /* ---------------- 调用记录 ---------------- */

  insertRequest(req) {
    this.db.prepare(`INSERT INTO ha_requests
      (id,service_id,service_name,public_model,source,stream,status,preview,client_ip,ts)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      req.id,
      req.serviceId || null,
      String(req.serviceName || '').slice(0, 120),
      String(req.publicModel || '').slice(0, 200),
      req.source || 'proxy',
      req.stream ? 1 : 0,
      req.status || 'running',
      String(req.preview || '').slice(0, 200),
      String(req.clientIp || '').slice(0, 80),
      req.ts || Date.now()
    );
    return req.id;
  }

  insertAttempt(a) {
    const info = this.db.prepare(`INSERT INTO ha_attempts
      (request_id,seq,member_id,target_id,channel_name,model,base_url,status,reason,http_status,error_msg,ttft_ms,total_ms,bytes,ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      a.requestId,
      a.seq,
      a.memberId || null,
      a.targetId || null,
      String(a.channelName || '').slice(0, 120),
      String(a.model || '').slice(0, 200),
      String(a.baseUrl || '').slice(0, 500),
      a.status,
      a.reason || null,
      a.httpStatus ?? null,
      String(a.errorMsg || '').slice(0, 500) || null,
      a.ttftMs ?? null,
      a.totalMs ?? null,
      Number(a.bytes) || 0,
      a.ts || Date.now()
    );
    return Number(info.lastInsertRowid);
  }

  finishRequest(id, patch) {
    const sets = [];
    const vals = [];
    for (const [key, col] of Object.entries(REQUEST_FINISH_COLS)) {
      if (patch[key] === undefined) continue;
      sets.push(`${col} = ?`);
      const v = patch[key];
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (!sets.length) return false;
    vals.push(id);
    return this.db.prepare(`UPDATE ha_requests SET ${sets.join(', ')} WHERE id = ?`).run(...vals).changes > 0;
  }

  listRequests({ serviceId = '', status = '', source = '', hours = 24, limit = 50 } = {}) {
    const since = hours > 0 ? Date.now() - hours * 3600_000 : 0;
    const where = ['ts >= ?'];
    const vals = [since];
    if (serviceId) { where.push('service_id = ?'); vals.push(serviceId); }
    if (status) { where.push('status = ?'); vals.push(status); }
    if (source) { where.push('source = ?'); vals.push(source); }
    vals.push(Math.min(500, Math.max(1, Number(limit) || 50)));
    return this.db.prepare(`SELECT * FROM ha_requests WHERE ${where.join(' AND ')}
      ORDER BY ts DESC LIMIT ?`).all(...vals);
  }

  getRequest(id) {
    return this.db.prepare('SELECT * FROM ha_requests WHERE id = ?').get(String(id || '')) || null;
  }

  listAttempts(requestId) {
    return this.db.prepare('SELECT * FROM ha_attempts WHERE request_id = ? ORDER BY seq ASC')
      .all(String(requestId || ''));
  }

  /** 列表页一次取回多条请求的调用链缩略，避免前端 N+1 */
  attemptSummaries(requestIds) {
    const ids = Array.isArray(requestIds) ? requestIds.filter(Boolean).slice(0, 600) : [];
    if (!ids.length) return [];
    const marks = ids.map(() => '?').join(',');
    return this.db.prepare(`SELECT request_id, seq, channel_name, model, status, reason
      FROM ha_attempts WHERE request_id IN (${marks}) ORDER BY request_id, seq`).all(...ids);
  }

  /* ---------------- 事件 ---------------- */

  insertEvent(e) {
    const info = this.db.prepare(`INSERT INTO ha_events
      (service_id,member_id,target_id,type,channel_name,model,detail,from_state,to_state,request_id,ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      e.serviceId || null,
      e.memberId || null,
      e.targetId || null,
      e.type,
      String(e.channelName || '').slice(0, 120),
      String(e.model || '').slice(0, 200),
      String(e.detail || '').slice(0, 500),
      e.fromState || null,
      e.toState || null,
      e.requestId || null,
      e.ts || Date.now()
    );
    return Number(info.lastInsertRowid);
  }

  listEvents({ serviceId = '', type = '', hours = 72, limit = 100 } = {}) {
    const since = hours > 0 ? Date.now() - hours * 3600_000 : 0;
    const where = ['ts >= ?'];
    const vals = [since];
    if (serviceId) { where.push('service_id = ?'); vals.push(serviceId); }
    if (type) { where.push('type = ?'); vals.push(type); }
    vals.push(Math.min(500, Math.max(1, Number(limit) || 100)));
    return this.db.prepare(`SELECT * FROM ha_events WHERE ${where.join(' AND ')}
      ORDER BY ts DESC LIMIT ?`).all(...vals);
  }

  /* ---------------- 中控台聚合 ---------------- */

  /**
   * 按小时汇总真实流量（排除自测），供中控台热力图与趋势图使用。
   * bucket 是整点毫秒时间戳；没有流量的小时不会出现，由调用方补零。
   */
  hourlyAll(since) {
    // 口径必须和 stats() 完全一致，否则同一页面会出现两个不等的「失败」数：
    // - total 是「真实请求数」，rated 是可用率分母（扣掉客户端取消）；
    // - failed 严格等于 status='failed'，interrupted 单列，两者不合并 ——
    //   断流和「压根没连上」在调用链上是不同图标（⚠ vs ✕），统计里也不该混；
    // - aborted（客户端自己取消）既不算成功也不算渠道故障，从 rated 里扣掉，
    //   否则用户按一次停止就把可用率压低。
    // 恒等式：ok + failed + interrupted + aborted = total，rated = total - aborted。
    return this.db.prepare(`SELECT service_id,
        (ts / 3600000) * 3600000 AS bucket,
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN COALESCE(status, '') <> 'aborted' THEN 1 ELSE 0 END), 0) AS rated,
        COALESCE(SUM(status = 'ok'), 0) AS ok,
        COALESCE(SUM(status = 'failed'), 0) AS failed,
        COALESCE(SUM(status = 'interrupted'), 0) AS interrupted,
        COALESCE(SUM(status = 'aborted'), 0) AS aborted,
        COALESCE(SUM(CASE WHEN status = 'ok' AND failures > 0 THEN 1 ELSE 0 END), 0) AS failover,
        AVG(CASE WHEN status = 'ok' THEN ttft_ms END) AS avg_ttft,
        AVG(CASE WHEN status = 'ok' THEN total_ms END) AS avg_ms
      FROM ha_requests
      WHERE ts >= ? AND COALESCE(source, 'proxy') <> 'test'
      GROUP BY service_id, bucket
      ORDER BY bucket ASC`).all(since);
  }

  /**
   * 成员实际承接统计：ok / failed / interrupted 与 stats() 同口径。
   *
   * 两条排除规则都写在 WHERE 里，保证 ok + failed + interrupted = total：
   * - skipped 不算「承接」（成员压根没被调用），以前 COUNT(*) 把它算进 total，
   *   会凭空拉低成员成功率，和注释里说的「跳过不算承接」正好相反；
   * - 整个请求被客户端取消（r.status='aborted'）时成员并没有暴露问题，
   *   这条 attempt 记的是 'interrupted'，留下会被用户的「停止」污染成功率。
   */
  memberStatsAll(since) {
    return this.db.prepare(`SELECT r.service_id, a.member_id,
        COUNT(*) AS total,
        COALESCE(SUM(a.status = 'ok'), 0) AS ok,
        COALESCE(SUM(a.status = 'failed'), 0) AS failed,
        COALESCE(SUM(a.status = 'interrupted'), 0) AS interrupted,
        AVG(CASE WHEN a.status = 'ok' THEN a.ttft_ms END) AS avg_ttft,
        AVG(CASE WHEN a.status = 'ok' THEN a.total_ms END) AS avg_ms
      FROM ha_attempts a
      JOIN ha_requests r ON r.id = a.request_id
      WHERE r.ts >= ? AND COALESCE(r.source, 'proxy') <> 'test'
        AND COALESCE(r.status, '') <> 'aborted'
        AND COALESCE(a.status, '') <> 'skipped'
      GROUP BY r.service_id, a.member_id`).all(since);
  }

  /** 每个服务每种事件最近一次发生时间（用于「最近切换 / 最近恢复」） */
  eventRecency(since) {
    return this.db.prepare(`SELECT service_id, type, MAX(ts) AS ts, COUNT(*) AS n
      FROM ha_events
      WHERE ts >= ? AND service_id IS NOT NULL
      GROUP BY service_id, type`).all(since);
  }

  /** 24h 事件次数，和 recency 分开查，避免把 30 天次数当成 24h */
  eventCounts(since) {
    return this.db.prepare(`SELECT service_id, type, COUNT(*) AS n
      FROM ha_events
      WHERE ts >= ? AND service_id IS NOT NULL
      GROUP BY service_id, type`).all(since);
  }

  /** 自测（演练）记录：最近一次成功演练时间，用来判断高可用是否被验证过 */
  drillStats(since) {
    return this.db.prepare(`SELECT service_id,
        COUNT(*) AS total,
        MAX(CASE WHEN status = 'ok' THEN ts END) AS last_ok_at,
        MAX(ts) AS last_at
      FROM ha_requests
      WHERE source = 'test' AND ts >= ?
      GROUP BY service_id`).all(since);
  }

  /* ---------------- 统计 / 清理 ---------------- */

  stats(serviceId, since = Date.now() - 24 * 3600_000) {
    // 自测是主动演练，不该把真实流量的 24h 成功率拉低
    const row = serviceId
      ? this.db.prepare(`SELECT COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN COALESCE(status, '') <> 'aborted' THEN 1 ELSE 0 END), 0) AS rated,
          COALESCE(SUM(status = 'ok'), 0) AS ok,
          COALESCE(SUM(status = 'failed'), 0) AS failed,
          COALESCE(SUM(status = 'interrupted'), 0) AS interrupted,
          COALESCE(SUM(status = 'aborted'), 0) AS aborted,
          COALESCE(SUM(CASE WHEN status = 'ok' AND failures > 0 THEN 1 ELSE 0 END), 0) AS failover,
          COALESCE(SUM(failures), 0) AS attempt_failures,
          COALESCE(SUM(skipped), 0) AS skipped,
          AVG(CASE WHEN status = 'ok' THEN total_ms END) AS avg_ms,
          AVG(CASE WHEN status = 'ok' THEN ttft_ms END) AS avg_ttft
        FROM ha_requests WHERE ts >= ? AND service_id = ? AND COALESCE(source, 'proxy') <> 'test'`).get(since, serviceId)
      : this.db.prepare(`SELECT COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN COALESCE(status, '') <> 'aborted' THEN 1 ELSE 0 END), 0) AS rated,
          COALESCE(SUM(status = 'ok'), 0) AS ok,
          COALESCE(SUM(status = 'failed'), 0) AS failed,
          COALESCE(SUM(status = 'interrupted'), 0) AS interrupted,
          COALESCE(SUM(status = 'aborted'), 0) AS aborted,
          COALESCE(SUM(CASE WHEN status = 'ok' AND failures > 0 THEN 1 ELSE 0 END), 0) AS failover,
          COALESCE(SUM(failures), 0) AS attempt_failures,
          COALESCE(SUM(skipped), 0) AS skipped,
          AVG(CASE WHEN status = 'ok' THEN total_ms END) AS avg_ms,
          AVG(CASE WHEN status = 'ok' THEN ttft_ms END) AS avg_ttft
        FROM ha_requests WHERE ts >= ? AND COALESCE(source, 'proxy') <> 'test'`).get(since);
    const total = Number(row.total || 0);
    const ok = Number(row.ok || 0);
    // rated = 计入可用率分母的请求数（扣掉客户端主动取消）
    const rated = Number(row.rated || 0);
    return {
      total,
      rated,
      ok,
      failed: Number(row.failed || 0),
      // 首包后断流与客户端取消单独计数：前者要算进「不可用」，后者不该怪渠道，
      // 但两者都不能算进 ok，否则可用率会虚高。
      interrupted: Number(row.interrupted || 0),
      aborted: Number(row.aborted || 0),
      failover: Number(row.failover || 0),
      attemptFailures: Number(row.attempt_failures || 0),
      skipped: Number(row.skipped || 0),
      successRate: rated ? Math.round((ok / rated) * 1000) / 10 : null,
      avgMs: row.avg_ms == null ? null : Math.round(Number(row.avg_ms)),
      avgTtft: row.avg_ttft == null ? null : Math.round(Number(row.avg_ttft))
    };
  }

  markRunningAborted() {
    // 只收口仍然挂在 running 的行；已经写了 interrupted / aborted 的记录有明确结论，
    // 不能被这段启动清理改写成「请求未完成」，否则断流统计会被抹掉。
    return this.db.prepare(`UPDATE ha_requests SET status = 'failed', error_kind = 'aborted',
      error_msg = '服务重启前的请求未完成' WHERE status = 'running'`).run().changes;
  }

  cleanup(days = 365) {
    const requestCut = Date.now() - Math.max(1, Number(days) || 365) * 86400_000;
    // 事件是排障证据，至少留 180 天
    const eventCut = Date.now() - Math.max(180, Number(days) || 365) * 86400_000;
    const requests = this.db.prepare('DELETE FROM ha_requests WHERE ts < ?').run(requestCut).changes;
    const events = this.db.prepare('DELETE FROM ha_events WHERE ts < ?').run(eventCut).changes;
    return { requests: Number(requests), events: Number(events) };
  }

  counts() {
    const one = (sql) => Number(this.db.prepare(sql).get().n || 0);
    return {
      services: one('SELECT COUNT(*) AS n FROM ha_services'),
      members: one('SELECT COUNT(*) AS n FROM ha_members'),
      requests: one('SELECT COUNT(*) AS n FROM ha_requests'),
      events: one('SELECT COUNT(*) AS n FROM ha_events')
    };
  }
}
