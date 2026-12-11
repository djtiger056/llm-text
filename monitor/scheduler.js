/**
 * 探测调度器。
 *
 * - 单进程 1s tick 扫到期任务，避免为每个 target 建一个 timer（几百个 target 时定时器会互相踩）；
 * - 全局并发闸门 + 单域名闸门，防止一口气把所有渠道打爆；
 * - 频率自适应：正常按 interval，故障时最短 60s 复探；
 * - 失败不重试三次，直接交给状态机滞回，避免告警风暴。
 */
import { EventEmitter } from 'events';
import { runProbe } from './probe.js';
import { decrypt } from './crypto.js';
import { computeScore, nextState, severityOf } from './score.js';
import { MAX_INFLIGHT, PER_HOST_INFLIGHT, TICK_MS, LOG_DIR } from './config.js';
import { appendProbeLog, pruneLogs } from './archive.js';

function hostOf(baseUrl) {
  try { return new URL(baseUrl).hostname.toLowerCase(); } catch { return 'invalid'; }
}

function rowToState(t) {
  return {
    state: t.state || 'unknown',
    score: Number(t.score) || 0,
    since: Number(t.since) || Date.now(),
    consecutive_fail: Number(t.consecutive_fail) || 0,
    consecutive_ok: Number(t.consecutive_ok) || 0,
    last_probe_at: t.last_probe_at ?? null,
    last_ok_at: t.last_ok_at ?? null,
    last_error_kind: t.last_error_kind ?? null,
    last_error_msg: t.last_error_msg ?? null,
    last_ttft_ms: t.last_ttft_ms ?? null,
    next_probe_at: Number(t.next_probe_at) || 0,
    last_l1_at: Number(t.last_l1_at) || 0,
    last_l2_at: Number(t.last_l2_at) || 0,
    last_l3_at: Number(t.last_l3_at) || 0,
    last_l4_at: Number(t.last_l4_at) || 0
  };
}

export class MonitorScheduler {
  constructor({ store, logger = console }) {
    this.store = store;
    this.logger = logger;
    this.events = new EventEmitter();
    this.timer = null;
    this.cleanupTimer = null;
    this.inFlight = 0;
    this.active = new Set();
    this.hostCount = new Map();
    this.ticking = false;
    this.lastCleanup = 0;
    this.settingsCache = null;
    this.settingsAt = 0;
  }

  getSettings() {
    const now = Date.now();
    if (!this.settingsCache || now - this.settingsAt > 5000) {
      this.settingsCache = this.store.getSettings();
      this.settingsAt = now;
    }
    return this.settingsCache;
  }

  start() {
    if (this.timer) return;
    for (const t of this.store.listTargets()) this.store.ensureState(t.id);

    // 首次启动把 next_probe_at 打散，避免同一秒全部开跑
    const now = Date.now();
    for (const t of this.store.listRunnable()) {
      const state = rowToState(t);
      if (!state.next_probe_at || state.next_probe_at < now - 3600_000) {
        state.next_probe_at = now + Math.floor(Math.random() * Math.min(t.interval_sec * 1000, 30_000));
        this.store.saveState(t.id, state);
      }
      // 重启后先把历史分数重算一遍，避免大屏上全是 0 分
      this.refreshScore(t, state);
    }

    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger.error('[monitor] tick 异常:', err && err.message ? err.message : err));
    }, TICK_MS);
    this.cleanupTimer = setInterval(() => {
      try { this.cleanup(); } catch (err) {
        this.logger.error('[monitor] 清理异常:', err && err.message ? err.message : err);
      }
    }, 3600_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.timer = null;
    this.cleanupTimer = null;
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const settings = this.getSettings();
      if (settings.paused) return;
      const now = Date.now();
      const due = this.store.listRunnable().filter((t) => (Number(t.next_probe_at) || 0) <= now);
      for (const t of due) {
        if (this.inFlight >= MAX_INFLIGHT) break;
        if (this.active.has(t.id)) continue;
        const host = hostOf(t.base_url);
        if ((this.hostCount.get(host) || 0) >= PER_HOST_INFLIGHT) continue;
        this.runTargetRow(t, { settings }).catch((err) => {
          this.logger.error(`[monitor] 探测 ${t.channel_name || ''}/${t.model} 异常:`, err && err.message ? err.message : err);
        });
      }
      if (now - this.lastCleanup > 3600_000) this.cleanup();
    } finally {
      this.ticking = false;
    }
  }

  dueLevels(t, now = Date.now()) {
    const set = new Set(String(t.levels || 'l1,l2,l3').split(',').map((s) => s.trim()).filter(Boolean));
    const base = Math.max(30_000, (Number(t.interval_sec) || 300) * 1000);
    const out = [];
    if (set.has('l1')) out.push('l1');
    if (set.has('l2') && now - (Number(t.last_l2_at) || 0) >= Math.max(300_000, base)) out.push('l2');
    const l3Gap = t.state === 'down' ? Math.max(300_000, base) : base;
    if (set.has('l3') && now - (Number(t.last_l3_at) || 0) >= l3Gap) out.push('l3');
    if (set.has('l4') && now - (Number(t.last_l4_at) || 0) >= (Number(t.deep_interval_sec) || 21600) * 1000) out.push('l4');
    return out;
  }

  async runTargetRow(t, opts = {}) {
    const settings = opts.settings || this.getSettings();
    const manual = !!opts.manual;
    const now = Date.now();

    if (this.active.has(t.id)) return null;
    if (!manual && this.inFlight >= MAX_INFLIGHT) return null;
    const host = hostOf(t.base_url);
    if (!manual && (this.hostCount.get(host) || 0) >= PER_HOST_INFLIGHT) return null;

    const levels = Array.isArray(opts.levels) && opts.levels.length
      ? opts.levels.filter((l) => ['l1', 'l2', 'l3', 'l4'].includes(l))
      : this.dueLevels(t, now);
    if (!levels.length) {
      this.scheduleNext(t, rowToState(t), settings, now);
      return null;
    }

    this.active.add(t.id);
    this.inFlight++;
    this.hostCount.set(host, (this.hostCount.get(host) || 0) + 1);

    const apiKey = decrypt(t.api_key_enc);
    const ctx = {
      baseUrl: t.base_url,
      provider: t.provider,
      apiKey,
      model: t.model,
      // 模型自己的 timeout_ms 优先；老数据是 30000 时也允许全局设置兜底调整
      timeoutMs: Number(t.timeout_ms) || Number(settings.probeTimeoutMs) || 30000,
      maxTokens: Number(t.max_tokens) || 512,
      prompt: settings.probePrompt,
      slowTtftMs: settings.slowTtftMs,
      allowPrivate: settings.allowPrivate,
      stallFallbackMs: settings.probeStallFallbackMs
    };

    const state = rowToState(t);
    const results = [];
    let decisive = null;
    let primary = null;

    try {
      for (const level of levels) {
        const result = await runProbe(level, ctx);
        result.ts = Date.now();
        result.target_id = t.id;
        result.level = level;
        // 真实返回按设置截断：思考模型一次可能吐几十 KB，全存会把库撑爆
        result.raw = settings.saveRaw === false
          ? ''
          : String(result.raw || '').slice(0, Number(settings.rawLimit) || 4000);
        results.push(result);

        if (level === 'l1') state.last_l1_at = result.ts;
        if (level === 'l2') state.last_l2_at = result.ts;
        if (level === 'l3') state.last_l3_at = result.ts;
        if (level === 'l4') state.last_l4_at = result.ts;

        this.store.insertProbe(result);
        this.archiveProbe(t, result, settings);
        this.events.emit('probe', {
          targetId: t.id,
          level,
          ok: result.ok,
          state: result.state,
          ts: result.ts,
          ttft: result.ttft_ms,
          errorKind: result.error_kind
        });

        // L1 挂了没必要继续；鉴权失败也没必要烧 L3 的钱
        if (level === 'l1' && !result.ok) { decisive = result; break; }
        if (level === 'l2' && (result.error_kind === 'auth' || result.error_kind === 'quota')) { decisive = result; break; }
        if (level === 'l3') { primary = result; decisive = result; }
        if (level === 'l4' && (!result.ok || result.state === 'degraded')) {
          if (!decisive || decisive.state === 'up') decisive = result;
        }
      }

      if (!decisive) decisive = results[results.length - 1];
      if (!decisive) return null;

      // 可用率只能用「真实生成」口径，否则 L1 每 60s 的成功会把 L3 的失败平均掉。
      // 没开 L3 的目标才退到 L2 / L1。
      const levelSet = new Set(String(t.levels || 'l1,l2,l3').split(',').map((s) => s.trim()));
      const rollupSource = levelSet.has('l3') ? primary : decisive;
      if (rollupSource && !(rollupSource.flags && rollupSource.flags.skipped)) {
        this.store.bumpRollup(rollupSource);
      }

      const agg24 = this.store.aggregate(t.id, now - 24 * 3600_000);
      const agg7 = this.store.aggregate(t.id, now - 7 * 86400_000);
      const recent = this.store.recentProbes(t.id, 30, 'l3');

      // L1/L2 只能证明「管道通」，不能把 L3 判定过的 degraded/down 抬回 up。
      // 开了 L3 的目标，必须由一次真实生成成功来恢复。
      const functional = levelSet.has('l3') || levelSet.has('l4');
      const decisiveFunctional = decisive.level === 'l3' || decisive.level === 'l4' || !functional;
      const skipped = !!(decisive.flags && decisive.flags.skipped);
      const canTransition = !skipped && !(functional && !decisiveFunctional && decisive.ok);
      const trans = canTransition
        ? nextState(state, decisive, settings)
        : { state: state.state, consecutive_fail: state.consecutive_fail, consecutive_ok: state.consecutive_ok };
      const okForState = decisive.ok && decisiveFunctional && !skipped;

      const score = computeScore({
        agg: agg24,
        baselineTtft: agg7.ttftAvg,
        recent,
        intervalSec: Number(t.interval_sec) || 300,
        lastProbeAt: okForState ? now : (state.last_ok_at || now)
      });

      const next = {
        ...state,
        ...trans,
        score,
        since: trans.state === state.state ? (state.since || now) : now,
        last_probe_at: now,
        last_ok_at: okForState ? now : state.last_ok_at,
        last_error_kind: okForState
          ? null
          : (decisive.ok ? (state.last_error_kind || null) : (decisive.error_kind || 'unknown')),
        last_error_msg: okForState
          ? ''
          : (decisive.ok ? (state.last_error_msg || '') : (decisive.error_msg || '')),
        last_ttft_ms: decisive.level === 'l3' ? (decisive.ttft_ms ?? state.last_ttft_ms) : state.last_ttft_ms,
        next_probe_at: 0
      };
      this.scheduleNext(t, next, settings, now);
      this.store.saveState(t.id, next);

      const payload = {
        targetId: t.id,
        channelId: t.channel_id,
        channelName: t.channel_name,
        model: t.model,
        state: next.state,
        score: next.score,
        since: next.since,
        lastProbeAt: next.last_probe_at,
        lastErrorKind: next.last_error_kind,
        lastErrorMsg: next.last_error_msg,
        lastTtft: next.last_ttft_ms,
        consecutiveFail: next.consecutive_fail,
        availability: agg24.total ? (agg24.success + agg24.degraded) / agg24.total : null,
        ttftAvg: agg24.ttftAvg
      };
      this.events.emit('state', payload);

      this.syncIncident(t, next, decisive, state.state);
      return { state: next, result: decisive, results };
    } finally {
      this.active.delete(t.id);
      this.inFlight = Math.max(0, this.inFlight - 1);
      const left = (this.hostCount.get(host) || 1) - 1;
      if (left <= 0) this.hostCount.delete(host);
      else this.hostCount.set(host, left);
    }
  }

  rescheduleTarget(targetId) {
    const target = this.store.getTarget(targetId);
    const state = this.store.getState(targetId);
    if (!target || !state) return;
    this.scheduleNext(target, state, this.store.getSettings());
    this.store.saveState(targetId, state);
  }

  scheduleNext(t, state, settings = {}, now = Date.now()) {
    // A probe may have started before the user edited its interval.
    const current = (t.id && this.store.getTarget(t.id)) || t;
    const base = Math.max(30_000, (Number(current.interval_sec) || 300) * 1000);
    // 故障时按设置里的复探间隔加快（默认 60s），但不会比模型自己的间隔更慢
    const downMs = Math.max(15, Number(settings.downIntervalSec) || 60) * 1000;
    const wait = state.state === 'down' ? Math.min(base, downMs) : base;
    state.next_probe_at = Math.round(now + wait * (0.9 + Math.random() * 0.2));
  }

  refreshScore(t, state) {
    try {
      const now = Date.now();
      const agg24 = this.store.aggregate(t.id, now - 24 * 3600_000);
      if (!agg24.total) return;
      const agg7 = this.store.aggregate(t.id, now - 7 * 86400_000);
      const recent = this.store.recentProbes(t.id, 30, 'l3');
      state.score = computeScore({
        agg: agg24,
        baselineTtft: agg7.ttftAvg,
        recent,
        intervalSec: Number(t.interval_sec) || 300,
        lastProbeAt: state.last_probe_at
      });
      this.store.saveState(t.id, state);
    } catch { /* 启动阶段算分失败不影响调度 */ }
  }

  syncIncident(t, next, result, prevState) {
    const desired = severityOf(next.state);
    const open = this.store.getOpenIncident(t.id);

    if (!desired) {
      if (open) {
        this.store.closeIncidents(t.id);
        this.events.emit('incident', {
          type: 'recovered',
          target: { id: t.id, channelName: t.channel_name, model: t.model },
          incident: open,
          state: next.state
        });
      }
      return;
    }

    if (open && open.severity === desired) return;
    // 降级升级成故障（或反过来）时静默换级，避免一次事件发两条通知
    if (open) this.store.closeIncidents(t.id);

    const id = this.store.openIncident(t.id, desired, result.error_kind || next.state, result.error_msg || '');
    if (!id) return;
    this.events.emit('incident', {
      type: 'opened',
      target: { id: t.id, channelName: t.channel_name, model: t.model, baseUrl: t.base_url },
      incident: {
        id,
        target_id: t.id,
        severity: desired,
        cause: result.error_kind || next.state,
        detail: result.error_msg || '',
        started_at: Date.now()
      }
    });
  }

  async runManual(targetId, levels) {
    const t = this.store.listRunnable().find((x) => x.id === targetId)
      || (() => {
        const row = this.store.getTarget(targetId);
        if (!row) return null;
        const s = this.store.getState(targetId) || {};
        return { ...row, ...s, state: s.state || 'unknown' };
      })();
    if (!t) return null;
    return this.runTargetRow(t, { manual: true, levels, settings: this.getSettings() });
  }

  /** 逐条写 JSONL：SQLite 之外再留一份纯文本，库被清理/迁移也不至于查不到历史 */
  archiveProbe(t, result, settings) {
    if (settings.archiveLogs === false) return;
    appendProbeLog({
      ts: result.ts,
      targetId: t.id,
      channelId: t.channel_id,
      channel: t.channel_name || '',
      model: t.model,
      level: result.level,
      ok: !!result.ok,
      state: result.state,
      httpStatus: result.http_status ?? null,
      ttftMs: result.ttft_ms ?? null,
      totalMs: result.total_ms ?? null,
      tokensIn: result.tokens_in ?? null,
      tokensOut: result.tokens_out ?? null,
      errorKind: result.error_kind || null,
      errorMsg: result.error_msg || '',
      sample: result.sample || '',
      raw: result.raw || '',
      flags: result.flags || {}
    }, LOG_DIR);
  }

  cleanup() {
    const settings = this.getSettings();
    const result = this.store.cleanup(settings);
    this.lastCleanup = Date.now();
    pruneLogs(LOG_DIR, settings.retentionDays).then((logs) => {
      if (logs.files) {
        this.logger.log(`[monitor] 清理归档日志：${logs.files} 个文件 / ${(logs.bytes / 1048576).toFixed(1)}MB`);
      }
    }).catch(() => { /* 归档清理失败不影响主库 */ });
    if (result.probes || result.rollups || result.incidents) {
      this.logger.log(`[monitor] 清理旧数据：probes=${result.probes} rollups=${result.rollups} incidents=${result.incidents}`);
    }
    return result;
  }

  status() {
    return {
      running: !!this.timer,
      inFlight: this.inFlight,
      activeTargets: this.active.size,
      settings: this.getSettings()
    };
  }
}
