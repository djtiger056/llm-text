/**
 * 监控 API + SSE。
 *
 * 所有写操作都做了长度/协议校验；渠道 Key 永远不会以明文返回。
 */
import express from 'express';
import { AUTH_TOKEN } from './config.js';
import { decrypt, encrypt, maskKey } from './crypto.js';
import { validateChannelUrl, runProbe } from './probe.js';
import { percentile, errorLabel, STATE_LABELS } from './score.js';
import { addClient, clientCount } from './hub.js';
import { logStats, pruneLogs } from './archive.js';
import { syncGateways, gatewayStatuses, ensureGateway, qqSecret } from './qq-official.js';
import { createHaApiRouter } from './ha-api.js';
import { cleanPrice, dayStart } from './pricing.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, msg) => res.status(400).json({ ok: false, error: msg });

function parseModels(body) {
  if (Array.isArray(body.targets)) {
    return body.targets
      .map((t) => (typeof t === 'string' ? t : t && t.model))
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .slice(0, 30);
  }
  return String(body.models || body.model || '')
    .split(/[\n,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 30);
}

const NOTIFY_TYPES = ['wecom', 'feishu', 'dingtalk', 'bark', 'qq', 'qq-official', 'webhook'];

function maskSecret(v) {
  const s = String(v || '');
  if (!s) return '';
  if (s.length <= 6) return '******';
  return s.slice(0, 4) + '****' + s.slice(-2);
}

/** 库里 config 是 JSON 字符串，前端要对象；AppSecret 永远不下发明文 */
function notifyView(t) {
  let config = {};
  try { config = JSON.parse(t.config || '{}') || {}; } catch { config = {}; }
  if (t.type === 'qq-official') {
    const hadPlain = !!config.appSecret;
    const hasSecret = !!(config.appSecretEnc || hadPlain);
    config = {
      ...config,
      appSecret: '',
      // 老记录没有 secretMask，解密一次现算；新记录直接读缓存的掩码
      appSecretMasked: hasSecret
        ? (config.secretMask || maskSecret(hadPlain ? config.appSecret : qqSecret(config)))
        : '',
      hasSecret
    };
    delete config.appSecretEnc;
  }
  return { ...t, config };
}

/** 官方 QQ 机器人：AppID + 密钥 + 目标 openid；密钥 AES-256-GCM 落库，编辑时留空表示沿用 */
function qqOfficialConfig(raw, prev) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const p = prev && typeof prev === 'object' ? prev : {};
  const typed = String(c.appSecret || '').trim();
  const prevSecret = qqSecret(p);
  const secret = typed || prevSecret;
  const out = {
    appId: String(c.appId || '').trim().slice(0, 40),
    // 老记录里的明文 appSecret 会在下次保存时顺带加密
    appSecretEnc: secret ? (typed || !p.appSecretEnc ? encrypt(secret) : String(p.appSecretEnc)) : '',
    secretMask: secret ? maskSecret(secret) : '',
    targetType: c.targetType === 'c2c' ? 'c2c' : 'group',
    targetId: String(c.targetId || '').trim().slice(0, 120),
    sandbox: !!c.sandbox,
    usePassive: c.usePassive !== false
  };
  return out;
}

const QQ_API_URL = 'https://api.sgroup.qq.com';
const QQ_SANDBOX_URL = 'https://sandbox.api.sgroup.qq.com';

function qqOfficialUrl(cfg) {
  return cfg.sandbox ? QQ_SANDBOX_URL : QQ_API_URL;
}

/** QQ（OneBot v11）只需要 token / 群或私聊 / 目标号 */
function qqConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    accessToken: String(c.accessToken || '').slice(0, 300),
    targetType: c.targetType === 'private' ? 'private' : 'group',
    targetId: String(c.targetId || '').trim().slice(0, 40)
  };
}

function channelView(store, c) {
  const key = decrypt(c.api_key_enc);
  return {
    id: c.id,
    name: c.name,
    baseUrl: c.base_url,
    provider: c.provider,
    group: c.group_name,
    enabled: !!c.enabled,
    notes: c.notes,
    hasKey: !!key,
    keyMasked: maskKey(key),
    // 单价（¥/M tokens），0 = 未设置，回落到全局
    costIn: cleanPrice(c.cost_in),
    costOut: cleanPrice(c.cost_out),
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    targets: store.listTargets(c.id).map((t) => {
      const s = store.getState(t.id) || {};
      const effective = store.priceFor({ ...t, channel_id: c.id });
      // 模型行要直接显示「今天花了多少」，否则用户得进费用页才能对上号
      const cost = store.targetCostSummary ? store.targetCostSummary(t.id, { days: 1 }) : null;
      return {
        id: t.id,
        model: t.model,
        intervalSec: t.interval_sec,
        timeoutMs: t.timeout_ms,
        maxTokens: t.max_tokens,
        levels: t.levels,
        deepIntervalSec: t.deep_interval_sec,
        enabled: !!t.enabled,
        costIn: cleanPrice(t.cost_in),
        costOut: cleanPrice(t.cost_out),
        effectiveCostIn: effective.in,
        effectiveCostOut: effective.out,
        costSource: effective.source,
        todayCostYuan: cost ? cost.costYuan : 0,
        todayCostProbes: cost ? cost.probes : 0,
        todayCostEstimated: cost ? cost.estimatedProbes > 0 : false,
        state: s.state || 'unknown',
        stateLabel: STATE_LABELS[s.state] || s.state || '未探测',
        score: s.score || 0,
        lastProbeAt: s.last_probe_at || null,
        lastOkAt: s.last_ok_at || null,
        lastErrorKind: s.last_error_kind || null,
        lastErrorLabel: errorLabel(s.last_error_kind),
        lastErrorMsg: s.last_error_msg || '',
        lastTtft: s.last_ttft_ms || null,
        consecutiveFail: s.consecutive_fail || 0
      };
    })
  };
}

/**
 * 给测速页的导出视图：带明文 Key。
 *
 * 只在本机 / 可信环境用，且和其它管理接口同一套 auth；前端拿到后写进
 * localStorage 的 `llm-channels-v1`，字段与测速页自己的渠道结构对齐。
 */
function channelExport(store, c) {
  return {
    id: c.id,
    name: c.name,
    baseUrl: c.base_url,
    apiKey: decrypt(c.api_key_enc),
    provider: c.provider,
    group: c.group_name,
    enabled: !!c.enabled,
    targets: store.listTargets(c.id).map((t) => ({
      model: t.model,
      maxTokens: t.max_tokens,
      intervalSec: t.interval_sec,
      enabled: !!t.enabled
    }))
  };
}

export function createMonitorRouter({ store, scheduler, alerter, ha }) {
  const router = express.Router();
  let cache = { at: 0, data: null };

  const invalidate = () => { cache = { at: 0, data: null }; };

  function auth(req, res, next) {
    if (!AUTH_TOKEN) return next();
    const header = String(req.headers.authorization || '');
    const token = header.toLowerCase().startsWith('bearer ')
      ? header.slice(7).trim()
      : String(req.query.token || '');
    if (token === AUTH_TOKEN) return next();
    return res.status(401).json({ ok: false, error: '未授权：请提供 MONITOR_TOKEN' });
  }

  function buildOverview() {
    const now = Date.now();
    const settings = store.getSettings();
    const all = store.listCards();
    // 停用目标仅用于清点，不混入在线状态、探测量和可用率。
    const disabled = all.filter((row) => !row.enabled || !row.channel_enabled).map((row) => ({
      id: row.id, channelId: row.channel_id, channel: row.channel_name, model: row.model,
      state: 'disabled', stateLabel: '已停用', lastProbeAt: row.last_probe_at || null
    }));
    const startHour = Math.floor(now / 3600_000) * 3600_000 - 23 * 3600_000;
    const allTtfts = [];
    const cards = all.filter((row) => row.enabled && row.channel_enabled).map((row) => {
      const agg = store.aggregate(row.id, now - 24 * 3600_000);
      const hourly = store.hourlySeries(row.id, startHour);
      const recent = store.recentProbes(row.id, 60, 'l3');
      const ttfts = recent.map((p) => p.ttft_ms).filter((v) => Number.isFinite(v));
      allTtfts.push(...ttfts);
      const p95 = percentile(ttfts, 0.95);
      const map = new Map(hourly.map((h) => [h.hour, h]));
      const series = Array.from({ length: 24 }, (_, i) => {
        const t = startHour + i * 3600_000;
        const h = map.get(t);
        return { t, total: h ? h.total : 0, up: h ? h.success + h.degraded : 0, down: h ? h.failed : 0, ttft: h ? h.ttftAvg : null };
      });
      const state = row.state || 'unknown';
      const levelsCfg = String(row.levels || 'l1,l2,l3').split(',').map((s) => s.trim()).filter(Boolean);
      // 按层各取最近一条：各层频次差得远（L1 每轮都跑，L4 几小时一次），
      // 用「最近 N 条不分层」取样会让低频层被挤掉，抽屉误显示「暂无记录」
      const perLevel = store.recentProbesByLevel(row.id);
      const byLevelMap = new Map(perLevel.map((p) => [p.level, p]));
      const lastByLevel = {};
      for (const lv of ['l1', 'l2', 'l3', 'l4']) {
        const hit = byLevelMap.get(lv);
        lastByLevel[lv] = hit ? {
          ok: !!hit.ok,
          ts: hit.ts,
          state: hit.state || null,
          ttftMs: Number.isFinite(hit.ttft_ms) ? hit.ttft_ms : null,
          totalMs: Number.isFinite(hit.total_ms) ? hit.total_ms : null,
          errorKind: hit.error_kind || null,
          errorLabel: errorLabel(hit.error_kind),
          errorMsg: hit.error_msg || ''
        } : null;
      }
      return {
        id: row.id,
        channelId: row.channel_id,
        channel: row.channel_name,
        model: row.model,
        group: row.group_name,
        provider: row.provider,
        state,
        stateLabel: STATE_LABELS[state] || state,
        score: Number(row.score) || 0,
        since: row.since || null,
        levels: levelsCfg,
        lastByLevel,
        lastProbeAt: row.last_probe_at || null,
        lastOkAt: row.last_ok_at || null,
        lastErrorKind: row.last_error_kind || null,
        lastErrorLabel: errorLabel(row.last_error_kind),
        lastErrorMsg: row.last_error_msg || '',
        lastTtft: row.last_ttft_ms || null,
        consecutiveFail: row.consecutive_fail || 0,
        intervalSec: row.interval_sec,
        probes24h: agg.total,
        up24h: agg.success + agg.degraded,
        availability: agg.total ? (agg.success + agg.degraded) / agg.total : null,
        ttftAvg: agg.ttftAvg,
        p95,
        series
      };
    });

    const totalProbes = cards.reduce((s, c) => s + c.probes24h, 0);
    const upProbes = cards.reduce((s, c) => s + c.up24h, 0);
    const summary = {
      total: cards.length,
      up: cards.filter((c) => c.state === 'up').length,
      degraded: cards.filter((c) => c.state === 'degraded').length,
      down: cards.filter((c) => c.state === 'down').length,
      recovering: cards.filter((c) => c.state === 'recovering').length,
      unknown: cards.filter((c) => c.state === 'unknown').length,
      availability: totalProbes ? upProbes / totalProbes : null,
      p95: percentile(allTtfts, 0.95),
      probes24h: totalProbes
    };
    // 只取启用目标上的未结束事件：停用目标已不计入在线状态，也不该继续挂在异常列表里。
    // （历史事件仍在库里，监控页「事件」标签按原口径能查到，见 GET /incidents）
    const incidents = store.listOpenIncidentsOfEnabled(30).map((i) => ({
      id: i.id,
      targetId: i.target_id,
      severity: i.severity,
      cause: i.cause,
      causeLabel: errorLabel(i.cause),
      detail: i.detail,
      startedAt: i.started_at,
      channel: i.channel_name,
      model: i.model
    }));
    return {
      ok: true,
      generatedAt: now,
      paused: settings.paused,
      summary,
      cards,
      disabled,
      incidents,
      thresholds: {
        slowTtftMs: settings.slowTtftMs,
        consecutiveFail: settings.consecutiveFail,
        recoverSuccess: settings.recoverSuccess
      }
    };
  }

  function overview() {
    if (cache.data && Date.now() - cache.at < 2000) return cache.data;
    const data = buildOverview();
    cache = { at: Date.now(), data };
    return data;
  }

  router.get('/status', auth, (req, res) => {
    res.json({
      ok: true,
      scheduler: scheduler.status(),
      store: store.stats(),
      sse: clientCount(),
      uptime: Math.round(process.uptime()),
      overviewCacheAge: cache.data ? Date.now() - cache.at : null
    });
  });

  router.get('/overview', auth, (req, res) => {
    res.json(overview());
  });

  router.get('/channels', auth, (req, res) => {
    res.json({ ok: true, channels: store.listChannels().map((c) => channelView(store, c)) });
  });

  /** 全量导出（含明文 Key），供测速页「从监控导入」一键拉取 */
  router.get('/export', auth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      channels: store.listChannels().map((c) => channelExport(store, c))
    });
  });

  router.get('/channels/:id/export', auth, (req, res) => {
    const c = store.getChannel(req.params.id);
    if (!c) return res.status(404).json({ ok: false, error: '渠道不存在' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, channel: channelExport(store, c) });
  });

  router.post('/channels', auth, (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const baseUrl = String(b.baseUrl || b.url || '').trim();
    if (!name) return bad(res, '渠道名称不能为空');
    if (name.length > 60) return bad(res, '渠道名称过长');
    const settings = store.getSettings();
    const valid = validateChannelUrl(baseUrl, settings.allowPrivate);
    if (!valid.ok) return bad(res, valid.error);

    const id = store.createChannel({
      name,
      baseUrl,
      apiKey: String(b.apiKey || ''),
      provider: ['auto', 'openai', 'anthropic'].includes(b.provider) ? b.provider : 'auto',
      group: String(b.group || '默认').slice(0, 30),
      notes: String(b.notes || '').slice(0, 300),
      costIn: cleanPrice(b.costIn),
      costOut: cleanPrice(b.costOut)
    });

    const models = parseModels(b);
    for (const model of models) {
      try {
        store.createTarget(id, {
          model,
          // 表单没填时继承「设置 → 默认探测间隔 / 探测超时」
          intervalSec: b.intervalSec || settings.defaultIntervalSec,
          timeoutMs: b.timeoutMs || settings.probeTimeoutMs,
          maxTokens: b.maxTokens,
          levels: b.levels,
          deepIntervalSec: b.deepIntervalSec,
          costIn: cleanPrice(b.costIn),
          costOut: cleanPrice(b.costOut)
        });
      } catch (err) {
        if (!/UNIQUE/i.test(String(err && err.message))) throw err;
      }
    }
    invalidate();
    res.json({ ok: true, channel: channelView(store, store.getChannel(id)), createdTargets: models.length });
  });

  router.patch('/channels/:id', auth, (req, res) => {
    const c = store.getChannel(req.params.id);
    if (!c) return res.status(404).json({ ok: false, error: '渠道不存在' });
    const b = req.body || {};
    if (b.baseUrl != null) {
      const settings = store.getSettings();
      const valid = validateChannelUrl(b.baseUrl, settings.allowPrivate);
      if (!valid.ok) return bad(res, valid.error);
    }
    store.updateChannel(c.id, b);
    // Probe fields in the channel editor apply to its existing model targets.
    const targetPatch = {};
    for (const key of ['intervalSec', 'timeoutMs', 'maxTokens', 'levels', 'deepIntervalSec']) {
      if (b[key] != null) targetPatch[key] = b[key];
    }
    // 渠道级单价可以「下沉」到模型：用户直接在渠道表单填单价，期望的是这个渠道都按这个价算。
    // 只覆盖还没单独设过价格的模型 —— 已经手填过价格的模型不能被他人的批量操作抹掉。
    if (b.costIn != null || b.costOut != null) {
      const inV = cleanPrice(b.costIn);
      const outV = cleanPrice(b.costOut);
      for (const target of store.listTargets(c.id)) {
        const patch = {};
        if (b.costIn != null && !cleanPrice(target.cost_in)) patch.costIn = inV;
        if (b.costOut != null && !cleanPrice(target.cost_out)) patch.costOut = outV;
        if (Object.keys(patch).length) store.updateTarget(target.id, patch);
      }
    }
    if (Object.keys(targetPatch).length) {
      for (const target of store.listTargets(c.id)) {
        store.updateTarget(target.id, targetPatch);
        if (targetPatch.intervalSec != null) scheduler.rescheduleTarget(target.id);
      }
    }
    invalidate();
    res.json({ ok: true, channel: channelView(store, store.getChannel(c.id)) });
  });

  router.delete('/channels/:id', auth, (req, res) => {
    const ok = store.deleteChannel(req.params.id);
    invalidate();
    res.json({ ok, removed: ok });
  });

  router.post('/channels/:id/targets', auth, (req, res) => {
    const c = store.getChannel(req.params.id);
    if (!c) return res.status(404).json({ ok: false, error: '渠道不存在' });
    const b = req.body || {};
    const models = parseModels(b);
    if (!models.length) return bad(res, '请提供模型名称');
    const created = [];
    const settings = store.getSettings();
    for (const model of models) {
      try {
        created.push(store.createTarget(c.id, {
          model,
          intervalSec: b.intervalSec || settings.defaultIntervalSec,
          timeoutMs: b.timeoutMs || settings.probeTimeoutMs,
          maxTokens: b.maxTokens,
          levels: b.levels,
          deepIntervalSec: b.deepIntervalSec
        }));
      } catch (err) {
        // 唯一键冲突（同渠道同模型）直接跳过
        if (!/UNIQUE/i.test(String(err && err.message))) throw err;
      }
    }
    invalidate();
    res.json({ ok: true, created: created.length, channel: channelView(store, store.getChannel(c.id)) });
  });

  router.patch('/targets/:id', auth, (req, res) => {
    const t = store.getTarget(req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '模型目标不存在' });
    const patch = req.body || {};
    store.updateTarget(t.id, patch);
    if (patch.intervalSec != null) scheduler.rescheduleTarget(t.id);
    invalidate();
    res.json({ ok: true });
  });

  router.delete('/targets/:id', auth, (req, res) => {
    const ok = store.deleteTarget(req.params.id);
    invalidate();
    res.json({ ok, removed: ok });
  });

  router.post('/targets/:id/probe', auth, wrap(async (req, res) => {
    const t = store.getTarget(req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '模型目标不存在' });
    const level = String((req.body && req.body.level) || 'l3');
    const levels = level === 'all' ? ['l1', 'l2', 'l3'] : [level];
    if (!levels.every((l) => ['l1', 'l2', 'l3', 'l4'].includes(l))) return bad(res, '无效的探测层级');
    const out = await scheduler.runManual(t.id, levels);
    invalidate();
    if (!out) return res.status(409).json({ ok: false, error: '探测未执行（可能已在运行）' });
    const r = out.result;
    const price = store.priceFor ? store.priceFor(t) : { in: 0, out: 0, source: 'none' };
    res.json({
      ok: true,
      level: r.level,
      state: out.state.state,
      score: out.state.score,
      result: {
        ok: r.ok,
        state: r.state,
        level: r.level,
        httpStatus: r.http_status,
        ttft: r.ttft_ms,
        total: r.total_ms,
        tokensIn: r.tokens_in,
        tokensOut: r.tokens_out,
        errorKind: r.error_kind,
        errorLabel: errorLabel(r.error_kind),
        errorMsg: r.error_msg,
        sample: r.sample,
        raw: r.raw || '',
        flags: r.flags
      },
      // 这次手动探测花了多少：手动复测同样花用户的钱，页面上要能看见
      cost: {
        items: (out.costs || []).map((c) => ({
          level: c.level,
          tokensIn: c.tokensIn,
          tokensOut: c.tokensOut,
          estimated: c.estimated,
          billedRequests: c.billedRequests,
          costYuan: c.costYuan
        })),
        totalYuan: (out.costs || []).reduce((s, c) => s + c.costYuan, 0),
        priceIn: price.in,
        priceOut: price.out,
        priceSource: price.source
      }
    });
  }));

  /** 未保存渠道的临时测试：加渠道前先确认地址/Key/模型可用 */
  router.post('/probe-temp', auth, wrap(async (req, res) => {
    const b = req.body || {};
    const settings = store.getSettings();
    const valid = validateChannelUrl(b.baseUrl, settings.allowPrivate);
    if (!valid.ok) return bad(res, valid.error);
    if (!b.model) return bad(res, '请提供模型名称');
    const level = ['l1', 'l2', 'l3', 'l4'].includes(b.level) ? b.level : 'l3';
    const result = await runProbe(level, {
      baseUrl: String(b.baseUrl),
      provider: ['auto', 'openai', 'anthropic'].includes(b.provider) ? b.provider : 'auto',
      apiKey: String(b.apiKey || ''),
      model: String(b.model),
      timeoutMs: Math.min(180000, Math.max(1000, Number(b.timeoutMs) || settings.probeTimeoutMs || 30000)),
      maxTokens: Math.min(512, Math.max(1, Number(b.maxTokens) || 512)),
      prompt: settings.probePrompt,
      slowTtftMs: settings.slowTtftMs,
      allowPrivate: settings.allowPrivate,
      stallFallbackMs: settings.probeStallFallbackMs
    });
    res.json({
      ok: true,
      result: {
        ...result,
        errorLabel: errorLabel(result.error_kind)
      }
    });
  }));

  router.get('/probes', auth, (req, res) => {
    const targetId = String(req.query.targetId || '');
    if (!targetId) return bad(res, '缺少 targetId');
    // hours=0 / all → 不限时间，按保留期取；上限仍由 limit 控制
    const rawHours = String(req.query.hours || '24');
    const hours = /^(0|all|max)$/i.test(rawHours) ? 0 : Math.min(24 * 365, Math.max(1, Number(rawHours) || 24));
    const level = ['l1', 'l2', 'l3', 'l4'].includes(req.query.level) ? req.query.level : 'l3';
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 200));
    res.json({ ok: true, probes: store.listProbes(targetId, { hours, level, limit }), retentionDays: store.getSettings().retentionDays });
  });

  router.get('/incidents', auth, (req, res) => {
    const openOnly = req.query.open === '1';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    /**
     * 两个口径，和 /overview 保持一致：
     *   open=1  「当前异常」——只留启用目标上未结束的事件，与中控台横幅同一份数据；
     *   不带 open「事件历史」——全量保留，含已结束的与已停用目标上的事件。
     * 停用目标的历史不删：那一刻确实出过故障，事后追查还要看得到。
     */
    const source = openOnly ? store.listOpenIncidentsOfEnabled(limit) : store.listIncidents(limit, false);
    const rows = source.map((i) => ({
      id: i.id,
      targetId: i.target_id,
      severity: i.severity,
      cause: i.cause,
      causeLabel: errorLabel(i.cause),
      detail: i.detail,
      startedAt: i.started_at,
      endedAt: i.ended_at,
      ackedAt: i.acked_at,
      ackedBy: i.acked_by,
      channel: i.channel_name,
      model: i.model
    }));
    res.json({ ok: true, incidents: rows });
  });

  router.post('/incidents/:id/ack', auth, (req, res) => {
    const ok = store.ackIncident(Number(req.params.id), String((req.body && req.body.by) || 'admin').slice(0, 30));
    res.json({ ok });
  });

  async function storageView() {
    const info = store.storageInfo();
    const logs = await logStats(info.logDir);
    return {
      ...info,
      logFiles: logs.files,
      logBytes: logs.bytes,
      logOldest: logs.oldest,
      logNewest: logs.newest
    };
  }

  /**
   * 探测开销（自动探测每天花了多少钱）。
   *
   * 口径：
   * - 只有 L3 真实生成与 L4 工具调用计入，L1/L2 不发计费请求；
   * - token 用量优先取上游 usage，没回 usage 时按字符估算并标记 estimated；
   * - 每天按设置里的 costTz（默认进程本地时区）切分，不是 UTC；
   * - 单价的生效顺序是 模型 > 渠道 > 全局，0 表示未填、那次费用记 0。
   *
   * 查询参数：
   *   days=7|14|30|90|max   区间（默认 30，最多 365）
   *   targetId=...          只看单个模型目标
   */
  router.get('/costs', auth, (req, res) => {
    const raw = String(req.query.days || '30');
    const days = /^(max|all)$/i.test(raw)
      ? 365
      : Math.min(365, Math.max(1, Number(raw) || 30));
    const targetId = String(req.query.targetId || '');
    if (targetId && !store.getTarget(targetId)) {
      return res.status(404).json({ ok: false, error: '模型目标不存在' });
    }
    const report = store.costReport({ days });
    if (!targetId) return res.json({ ok: true, ...report });

    // 单目标视图：只保留该目标的每日明细，供给模型行的「费用」抽屉
    const t = store.getTarget(targetId);
    const rows = store.listCostDays(targetId, { days });
    const byDay = new Map(rows.map((r) => [dayStart(r.dayStart, report.tz), r]));
    const blank = () => ({ probes: 0, billedRequests: 0, tokensIn: 0, tokensOut: 0, estimatedProbes: 0, costCents: 0, costYuan: 0 });
    const own = report.series.map((d) => ({ day: d.day, ...blank(), ...(byDay.get(d.day) || {}) }));
    const sum = own.reduce((acc, d) => {
      acc.probes += d.probes;
      acc.billedRequests += d.billedRequests || 0;
      acc.tokensIn += d.tokensIn;
      acc.tokensOut += d.tokensOut;
      acc.estimatedProbes += d.estimatedProbes || 0;
      acc.costCents += d.costCents;
      return acc;
    }, blank());
    const price = store.priceFor(t);
    return res.json({
      ok: true,
      targetId,
      channel: t.channel_name,
      model: t.model,
      tz: report.tz,
      days,
      currency: 'CNY',
      pricing: { ...report.pricing, effectiveIn: price.in, effectiveOut: price.out, source: price.source },
      today: own[own.length - 1],
      total: { ...sum, costYuan: sum.costCents / 100 },
      series: own
    });
  });

  router.get('/settings', auth, wrap(async (req, res) => {
    res.json({ ok: true, settings: store.getSettings(), storage: await storageView() });
  }));

  router.put('/settings', auth, (req, res) => {
    const saved = store.saveSettings(req.body || {});
    scheduler.settingsCache = null;
    invalidate();
    res.json({ ok: true, settings: saved });
  });

  /** 立即按当前保留期清理一次，并返回清理前后的存储概况 */
  router.post('/settings/prune', auth, wrap(async (req, res) => {
    const settings = store.getSettings();
    const cleaned = scheduler.cleanup();
    // scheduler.cleanup 里的归档清理是异步的，这里等它跑完再统计，否则页面会显示旧文件数
    const archived = await pruneLogs(store.storageInfo().logDir, settings.retentionDays);
    res.json({ ok: true, cleaned: { ...cleaned, logs: archived }, storage: await storageView() });
  }));

  router.get('/notify-targets', auth, (req, res) => {
    res.json({ ok: true, targets: store.listNotifyTargets().map(notifyView) });
  });

  router.post('/notify-targets', auth, (req, res) => {
    const b = req.body || {};
    const type = NOTIFY_TYPES.includes(b.type) ? b.type : 'webhook';

    if (type === 'qq-official') {
      const config = qqOfficialConfig(b.config);
      if (!config.appId) return bad(res, '官方 QQ 机器人需要 AppID');
      if (!config.appSecretEnc) return bad(res, '官方 QQ 机器人需要 AppSecret');
      if (!config.targetId) {
        return bad(res, config.targetType === 'c2c' ? '请填接收人的 user_openid' : '请填群的 group_openid');
      }
      const id = store.createNotifyTarget({
        name: b.name, type, url: qqOfficialUrl(config), events: b.events, config
      });
      invalidate();
      syncGateways({ store });
      return res.json({ ok: true, id });
    }

    const url = String(b.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return bad(res, '通知地址必须是 http/https');
    const config = type === 'qq' ? qqConfig(b.config) : {};
    if (type === 'qq' && !config.targetId) return bad(res, 'QQ 通知需要填群号或 QQ 号');
    const id = store.createNotifyTarget({ name: b.name, type, url, events: b.events, config });
    invalidate();
    res.json({ ok: true, id });
  });

  router.patch('/notify-targets/:id', auth, (req, res) => {
    const b = req.body || {};
    const cur = store.listNotifyTargets().find((x) => x.id === req.params.id);
    if (!cur) return res.status(404).json({ ok: false, error: '通知目标不存在' });
    const type = NOTIFY_TYPES.includes(b.type) ? b.type : cur.type;

    if (type === 'qq-official') {
      let prev = {};
      try { prev = JSON.parse(cur.config || '{}') || {}; } catch { prev = {}; }
      const merged = qqOfficialConfig(b.config != null ? b.config : prev, prev);
      if (!merged.appId) return bad(res, '官方 QQ 机器人需要 AppID');
      if (!merged.appSecretEnc) return bad(res, '官方 QQ 机器人需要 AppSecret');
      if (!merged.targetId) {
        return bad(res, merged.targetType === 'c2c' ? '请填接收人的 user_openid' : '请填群的 group_openid');
      }
      b.type = 'qq-official';
      b.config = merged;
      b.url = qqOfficialUrl(merged);
    } else {
      if (b.url != null && !/^https?:\/\//i.test(String(b.url).trim())) {
        return bad(res, '通知地址必须是 http/https');
      }
      if (type === 'qq') {
        const merged = qqConfig(b.config != null ? b.config : notifyView(cur).config);
        if (!merged.targetId) return bad(res, 'QQ 通知需要填群号或 QQ 号');
        b.config = merged;
        b.type = 'qq';
      } else if (b.type != null) {
        // 换成其他类型时清掉 QQ 专用参数
        b.config = {};
      }
    }

    const ok = store.updateNotifyTarget(req.params.id, b);
    invalidate();
    syncGateways({ store });
    res.json({ ok });
  });

  router.delete('/notify-targets/:id', auth, (req, res) => {
    const ok = store.deleteNotifyTarget(req.params.id);
    invalidate();
    // 删掉最后一个使用该 AppID 的出口后，网关也一起停掉
    syncGateways({ store });
    res.json({ ok });
  });

  /* ---------------- 官方 QQ 机器人：网关状态与已发现的会话 ---------------- */

  router.get('/qq/status', auth, (req, res) => {
    res.json({ ok: true, gateways: gatewayStatuses() });
  });

  router.get('/qq/chats', auth, (req, res) => {
    const appId = String(req.query.appId || '').trim();
    if (!appId) return bad(res, '缺少 appId');
    res.json({ ok: true, chats: store.listQQChats(appId) });
  });

  /** 手动重连：改完 IP 白名单或权限后不想重启服务时用 */
  router.post('/qq/reconnect', auth, (req, res) => {
    const gateways = syncGateways({ store });
    res.json({ ok: true, gateways });
  });

  /**
   * 保存前先把网关连起来。
   * 官方后台不展示群 openid，只能等消息事件，所以必须先连上才能「读」到会话；
   * 这里建的是临时网关，保存出口后会被 syncGateways 接管。
   */
  router.post('/qq/connect', auth, wrap(async (req, res) => {
    const b = req.body || {};
    const appId = String(b.appId || '').trim();
    let appSecret = String(b.appSecret || '').trim();
    if (!appId) return bad(res, 'AppID 要填');
    // 编辑已有出口时前端拿不到明文密钥，用库里同 AppID 的密钥兜底
    if (!appSecret) {
      for (const t of store.listNotifyTargets()) {
        if (t.type !== 'qq-official') continue;
        let cfg = {};
        try { cfg = JSON.parse(t.config || '{}'); } catch { cfg = {}; }
        if (String(cfg.appId || '') !== appId) continue;
        const stored = qqSecret(cfg);
        if (stored) { appSecret = stored; break; }
      }
    }
    if (!appSecret) return bad(res, 'AppSecret 要填');
    try {
      const gw = ensureGateway({ appId, appSecret, sandbox: !!b.sandbox, store });
      await gw.waitOnline(6000);
      res.json({
        ok: gw.online,
        status: gw.status,
        error: gw.online ? '' : (gw.error || '还没连上：检查 IP 白名单、AppID / AppSecret')
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  }));

  router.post('/notify-targets/:id/test', auth, wrap(async (req, res) => {
    const t = store.listNotifyTargets().find((x) => x.id === req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '通知目标不存在' });
    // 官方 QQ 要先把网关拉起来，否则第一次测试会因为没过 READY 而失败
    if (t.type === 'qq-official') syncGateways({ store });
    const r = await alerter.sendOne(t, '[测试] 渠道监控', '**这是一条测试消息**\n如果你看到它，说明通知链路是通的。', { store });
    store.markNotifyResult(t.id, r.ok, r.ok ? '' : r.error);
    invalidate();
    res.json({ ok: r.ok, result: r });
  }));

  /**
   * 测速页 → 监控：批量同步配置，新增项停用，手动启用后才探测。
   *
   * 与 /import 的区别是语义：这里按「归一化地址 + Key」合并，
   * 逐条返回 created / duplicate / blocked，前端可以直接告诉用户发生了什么。
   */
  router.post('/sync', auth, (req, res) => {
    const records = req.body && req.body.records;
    if (!Array.isArray(records)) return bad(res, 'records 必须是数组');
    if (records.length > 500) return bad(res, '单次最多同步 500 条渠道');
    const settings = store.getSettings();
    const accepted = [];
    const blocked = [];
    for (const rec of records) {
      const url = String((rec && (rec.url || rec.baseUrl)) || '').trim();
      const valid = validateChannelUrl(url, settings.allowPrivate);
      if (!valid.ok) {
        blocked.push({
          name: rec && rec.name,
          model: rec && rec.model,
          reason: valid.error
        });
        continue;
      }
      accepted.push(rec);
    }
    const result = store.importChannels(accepted, {
      group: '测速同步',
      enabled: false,
      intervalSec: settings.defaultIntervalSec,
      timeoutMs: settings.probeTimeoutMs
    });
    invalidate();
    res.json({ ok: true, ...result, blocked, received: records.length, enabled: false });
  });

  /**
   * 本机浏览器渠道导入（管理台的「从本机导入…」）。
   *
   * 与 /sync 一样，新建渠道默认停用，用户勾选后点「批量启用」才开始探测，
   * 避免手一抖把几十个渠道同时打出去。
   */
  router.post('/import', auth, (req, res) => {
    const records = req.body && req.body.records;
    if (!Array.isArray(records)) return bad(res, 'records 必须是数组');
    if (records.length > 500) return bad(res, '单次最多导入 500 条渠道');
    const settings = store.getSettings();
    const valid = records.filter((r) => validateChannelUrl(r && (r.url || r.baseUrl), settings.allowPrivate).ok);
    const result = store.importChannels(valid, {
      group: '导入',
      enabled: false,
      intervalSec: settings.defaultIntervalSec,
      timeoutMs: settings.probeTimeoutMs
    });
    invalidate();
    res.json({ ok: true, ...result, skippedInvalid: records.length - valid.length, enabled: false });
  });

  router.get('/stream', auth, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 5000\n\n');
    addClient(res);
    try {
      const snap = overview();
      res.write(`event: overview\ndata: ${JSON.stringify(snap)}\n\n`);
    } catch { /* 首帧失败不影响后续推送 */ }
  });

  /* ---------------- 服务高可用（HA） ---------------- */
  if (ha) {
    router.use('/ha', auth, createHaApiRouter({ ha }));
  } else {
    router.use('/ha', auth, (req, res) => res.status(503).json({
      ok: false,
      error: '高可用路由未启用（需要 Node 22.5+ 的 node:sqlite）'
    }));
  }

  return router;
}
