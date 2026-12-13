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

/**
 * 调度抖动下界（scheduleNext 里乘的 0.9 + random*0.2）。
 * 提到模块级是因为 dueLevels 也要用它做「到期」判定的容差：
 * 两处必须用同一个数，否则一侧改抖动区间、另一侧还在按老区间判，间隔会再次失真。
 */
const JITTER_MIN = 0.9;
const JITTER_SPAN = 0.2;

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

  /**
   * 某一层是否到期。
   *
   * L3 走「调度语义」：目标被 tick 捞出来（next_probe_at 已到期）就代表该做一次真实生成，
   * 不再拿「距上次完成 ≥ 完整间隔」二次卡一遍。
   * 二次卡的问题有两层：
   *   1. 抖动本意是打散 tick，却会把 -10% 的那次抖动吃掉，间隔变成 base/0.9（+11%）；
   *   2. 间隔从「完成时刻」算起、下一次却从「启动时刻」排，中间的探测耗时又被重复计入。
   * 两者叠加正是报告里 300s 配置跑成 570s 的来源。
   * 其余层仍按各自节奏：L2 有 300s 地板控成本，L4 是小时级的深探测，
   * 它们与 next_probe_at 的间隔不是一回事。
   */
  dueLevels(t, now = Date.now(), settings = {}) {
    const set = new Set(String(t.levels || 'l1,l2,l3').split(',').map((s) => s.trim()).filter(Boolean));
    const base = Math.max(30_000, (Number(t.interval_sec) || 300) * 1000);
    // 到期判定统一留一个 tick 的余量：上一次探测的完成时刻落在两次扫描之间，
    // 不留余量会整整跳过一个 tick。
    const dueAt = (lastAt, gapMs) => now - (Number(lastAt) || 0) >= gapMs - TICK_MS;
    // 只有由 next_probe_at 驱动的层才需要抖动补偿：它的间隔被打散过 ±10%，
    // 再按完整间隔卡一遍会把偏差吃掉。L2/L4 用的是固定地板与小时级间隔，
    // 补偿只会让它们提前 10% 发请求（L4 提前 36 分钟，白烧钱），所以不给补偿。
    const dueJittered = (lastAt, gapMs) => now - (Number(lastAt) || 0) >= gapMs * JITTER_MIN - TICK_MS;
    const scheduled = Number(t.next_probe_at) || 0;
    const out = [];
    // L1 只是连通性，成本最低，每次扫描都探
    if (set.has('l1')) out.push('l1');
    // L2 要额外发一次请求，保留下限 300s，避免把上游打爆
    if (set.has('l2') && dueAt(t.last_l2_at, Math.max(300_000, base))) out.push('l2');
    // 故障/恢复中按全局复探间隔（默认 60s）重探：不能用 300s 地板，
    // 否则默认 300s 间隔的目标配 60s 复探完全不生效，从故障恢复要等 5 倍时间。
    const unstable = t.state === 'down' || t.state === 'recovering';
    const l3Gap = unstable
      ? Math.min(base, Math.max(15, Number(settings.downIntervalSec) || 60) * 1000)
      : base;
    // L3 由 next_probe_at 决定：tick 只把「计划时间已到」的目标捞进来，
    // 能进来就说明该做一次真实生成了。
    // 不能再用「距上次完成 ≥ 间隔」卡一遍 —— 那会把抖动与探测耗时重复计入，
    // 探测本身慢（一次生成几十秒）时还会再多跳过一整轮，间隔被拉长成倍。
    // 只有计划时间缺失（首次探测 / 老库迁移）时才退回按间隔兜底。
    if (set.has('l3') && (scheduled ? now >= scheduled : dueJittered(t.last_l3_at, l3Gap))) out.push('l3');
    if (set.has('l4') && dueAt(t.last_l4_at, (Number(t.deep_interval_sec) || 21600) * 1000)) out.push('l4');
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
      : this.dueLevels(t, now, settings);
    if (!levels.length) {
      // 没有任何层到期，说明下一次探测还没到 —— 必须把新的 next_probe_at 落库。
      // 早期实现只排了个临时对象（rowToState(t)），库里的 next_probe_at 仍是过期值，
      // 于是 tick 每秒都把它当到期任务捞出来、又什么都不做，白烧 CPU 与 SQL 查询。
      // 基于 rowToState(t) 的完整字段（含 last_l1_at 等）再合并：手动探测时
      // t 可能比库里的新，所以以调用方传入的 t 为准，而不是直接 getState()。
      const pending = rowToState(t);
      this.scheduleNext(t, pending, settings, now);
      // 库里已经排到更晚的时间就不往回挪：只有「确实过期了」才需要推进。
      // 手动探测与 tick 重入都可能带着未来的计划再进来，往回挪会让这一行反复被排期。
      pending.next_probe_at = Math.max(pending.next_probe_at, Number(t.next_probe_at) || 0);
      this.store.saveState(t.id, pending);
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
    const costs = [];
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
        // 费用账本：只有 L3/L4 真的发起了计费请求，L1/L2 不发（见 store.bumpCost）。
        // 放在 insertProbe 之后，是因为 hedge 的用量标记要先落进 flags 才能对账；
        // 任何异常都不能影响探测主流程 —— 记不上账比探测失败轻。
        try {
          const cost = this.store.bumpCost ? this.store.bumpCost(result, t) : null;
          if (cost) {
            cost.channel = t.channel_name;
            costs.push(cost);
            this.events.emit('cost', cost);
          }
        } catch (err) {
          this.logger.error('[monitor] 记录探测费用失败:', err && err.message ? err.message : err);
        }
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
        // 保留旧计划时间传给 scheduleNext 当基准，否则抖动会退化成「每次从 now 重新起算」，
        // 平均间隔被 tick 取整与探测耗时持续放大 —— 这正是 P2-5 要消除的偏差。
        next_probe_at: Number(state.next_probe_at) || 0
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
      // costs 里已经含本次每一层的费用（L3 与 L4 可能是两笔），手动探测返回给页面展示
      return { state: next, result: decisive, results, costs };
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

  /**
   * 排下一次探测时间。
   *
   * 抖动（±10%）只负责把 tick 打散，不能改变平均间隔：
   * 以「上次计划时间」为基准，正的偏差下一轮用负偏差抵回来；
   * 若以 now 为基准，每次都会把「上一轮多等的 tick 取整 + 探测耗时」叠进去，
   * 长期看平均间隔只会单调变长（实测 300s 配置跑成 570s）。
   */
  scheduleNext(t, state, settings = {}, now = Date.now()) {
    // A probe may have started before the user edited its interval.
    const current = (t.id && this.store.getTarget(t.id)) || t;
    const base = Math.max(30_000, (Number(current.interval_sec) || 300) * 1000);
    // 故障/恢复中按设置里的复探间隔加快（默认 60s），但不会比模型自己的间隔更慢
    const downMs = Math.max(15, Number(settings.downIntervalSec) || 60) * 1000;
    const unstable = state.state === 'down' || state.state === 'recovering';
    const wait = unstable ? Math.min(base, downMs) : base;

    // 只在「上一次计划时间刚到期不久」时拿它当基准（即这次探测就是按那个计划触发的）。
    // 计划时间在未来（用户刚改过间隔、rescheduleTarget 重排）或已经过期超过一个间隔
    // （被并发闸门挡掉、暂停后恢复、漏了好几轮）时退回 now，
    // 否则会按过时基准排到过去，把补探挤成一串突发请求。
    const planned = Number(state.next_probe_at) || 0;
    const onSchedule = planned > 0 && planned <= now && now - planned <= wait;
    const anchor = onSchedule ? planned : now;
    state.next_probe_at = Math.round(anchor + wait * (JITTER_MIN + Math.random() * JITTER_SPAN));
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
      // 费用相关的标记也要能事后对账：hedge 双花、token 是否估算
      flags: {
        ...(result.flags || {}),
        tokensEstimated: !!(result.flags && result.flags.tokensEstimated),
        hedgeFallback: !!(result.flags && (result.flags.hedgeSalvaged || result.flags.streamTokensIn || result.flags.streamTokensOut))
      },
      errorKind: result.error_kind || null,
      errorMsg: result.error_msg || '',
      sample: result.sample || '',
      raw: result.raw || ''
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
    if (result.probes || result.rollups || result.incidents || result.costs) {
      this.logger.log(`[monitor] 清理旧数据：probes=${result.probes} rollups=${result.rollups} incidents=${result.incidents} costs=${result.costs || 0}`);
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
