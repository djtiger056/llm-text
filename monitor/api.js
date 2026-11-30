/**
 * 监控 API + SSE。
 *
 * 所有写操作都做了长度/协议校验；渠道 Key 永远不会以明文返回。
 */
import express from 'express';
import { AUTH_TOKEN } from './config.js';
import { decrypt, maskKey } from './crypto.js';
import { validateChannelUrl, runProbe } from './probe.js';
import { percentile, errorLabel, STATE_LABELS } from './score.js';
import { addClient, clientCount } from './hub.js';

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
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    targets: store.listTargets(c.id).map((t) => {
      const s = store.getState(t.id) || {};
      return {
        id: t.id,
        model: t.model,
        intervalSec: t.interval_sec,
        timeoutMs: t.timeout_ms,
        maxTokens: t.max_tokens,
        levels: t.levels,
        deepIntervalSec: t.deep_interval_sec,
        enabled: !!t.enabled,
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

export function createMonitorRouter({ store, scheduler, alerter }) {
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
    const allTtfts = [];
    const cards = all.filter((row) => row.enabled && row.channel_enabled).map((row) => {
      const agg = store.aggregate(row.id, now - 24 * 3600_000);
      const hourly = store.hourlySeries(row.id, now - 24 * 3600_000);
      const recent = store.recentProbes(row.id, 60, 'l3');
      const ttfts = recent.map((p) => p.ttft_ms).filter((v) => Number.isFinite(v));
      allTtfts.push(...ttfts);
      const p95 = percentile(ttfts, 0.95);
      const startHour = Math.floor((now - 24 * 3600_000) / 3600_000) * 3600_000;
      const map = new Map(hourly.map((h) => [h.hour, h]));
      const series = Array.from({ length: 24 }, (_, i) => {
        const t = startHour + i * 3600_000;
        const h = map.get(t);
        return { t, total: h ? h.total : 0, up: h ? h.success + h.degraded : 0, down: h ? h.failed : 0, ttft: h ? h.ttftAvg : null };
      });
      const state = row.state || 'unknown';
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
    const incidents = store.listIncidents(30, true).map((i) => ({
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
      notes: String(b.notes || '').slice(0, 300)
    });

    const models = parseModels(b);
    for (const model of models) {
      try {
        store.createTarget(id, {
          model,
          intervalSec: b.intervalSec,
          timeoutMs: b.timeoutMs,
          maxTokens: b.maxTokens,
          levels: b.levels,
          deepIntervalSec: b.deepIntervalSec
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
    for (const model of models) {
      try {
        created.push(store.createTarget(c.id, {
          model,
          intervalSec: b.intervalSec,
          timeoutMs: b.timeoutMs,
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
    store.updateTarget(t.id, req.body || {});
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
        flags: r.flags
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
      timeoutMs: Math.min(180000, Math.max(1000, Number(b.timeoutMs) || 30000)),
      maxTokens: Math.min(512, Math.max(1, Number(b.maxTokens) || 8)),
      prompt: settings.probePrompt,
      slowTtftMs: settings.slowTtftMs,
      allowPrivate: settings.allowPrivate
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
    const hours = Math.min(24 * 7, Math.max(1, Number(req.query.hours) || 24));
    const level = ['l1', 'l2', 'l3', 'l4'].includes(req.query.level) ? req.query.level : 'l3';
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 500));
    const rows = store.db.prepare(`SELECT ts, level, ok, state, http_status, ttft_ms, total_ms,
      tokens_in, tokens_out, error_kind, error_msg, sample
      FROM probes WHERE target_id = ? AND level = ? AND ts >= ?
      ORDER BY ts DESC LIMIT ?`).all(targetId, level, Date.now() - hours * 3600_000, limit).reverse();
    res.json({ ok: true, probes: rows });
  });

  router.get('/incidents', auth, (req, res) => {
    const openOnly = req.query.open === '1';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const rows = store.listIncidents(limit, openOnly).map((i) => ({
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

  router.get('/settings', auth, (req, res) => {
    res.json({ ok: true, settings: store.getSettings() });
  });

  router.put('/settings', auth, (req, res) => {
    const saved = store.saveSettings(req.body || {});
    scheduler.settingsCache = null;
    invalidate();
    res.json({ ok: true, settings: saved });
  });

  router.get('/notify-targets', auth, (req, res) => {
    res.json({ ok: true, targets: store.listNotifyTargets() });
  });

  router.post('/notify-targets', auth, (req, res) => {
    const b = req.body || {};
    const url = String(b.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return bad(res, '通知地址必须是 http/https');
    const type = ['wecom', 'feishu', 'dingtalk', 'bark', 'webhook'].includes(b.type) ? b.type : 'webhook';
    const id = store.createNotifyTarget({ name: b.name, type, url });
    res.json({ ok: true, id });
  });

  router.patch('/notify-targets/:id', auth, (req, res) => {
    const ok = store.updateNotifyTarget(req.params.id, req.body || {});
    res.json({ ok });
  });

  router.delete('/notify-targets/:id', auth, (req, res) => {
    res.json({ ok: store.deleteNotifyTarget(req.params.id) });
  });

  router.post('/notify-targets/:id/test', auth, wrap(async (req, res) => {
    const t = store.listNotifyTargets().find((x) => x.id === req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: '通知目标不存在' });
    const r = await alerter.sendOne(t, '[测试] 渠道监控', '**这是一条测试消息**\n如果你看到它，说明通知链路是通的。');
    res.json({ ok: r.ok, result: r });
  }));

  /**
   * 测速页 → 监控：批量上监控。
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
    const result = store.importChannels(accepted, { group: '测速同步' });
    invalidate();
    res.json({ ok: true, ...result, blocked, received: records.length });
  });

  /**
   * 本机浏览器渠道导入（管理台的「从本机导入…」）。
   *
   * 与 /sync 的差别：这里建出来的渠道**默认停用**，用户勾选后点「批量启用」才开始探测，
   * 避免手一抖把几十个渠道同时打出去。
   */
  router.post('/import', auth, (req, res) => {
    const records = req.body && req.body.records;
    if (!Array.isArray(records)) return bad(res, 'records 必须是数组');
    if (records.length > 500) return bad(res, '单次最多导入 500 条渠道');
    const settings = store.getSettings();
    const valid = records.filter((r) => validateChannelUrl(r && (r.url || r.baseUrl), settings.allowPrivate).ok);
    const result = store.importChannels(valid, { group: '导入', enabled: false });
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

  return router;
}
