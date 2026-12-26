/**
 * 伴侣选型 HTTP 子路由（挂载于 /api/eval/companion）。
 *
 * 所有响应 no-store；未揭榜接口不泄露模型标识、标签、胜负方向、分数或成本。
 * 单进程同一时间只允许一个新版付费批次；requestId 重复请求返回已存在的 runId。
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import {
  buildPlan, prepareConfig, versionsOf, planFingerprint as computePlanFingerprint
} from './plan.js';
import { loadSuite, suiteSummary, SUITE_FILE } from './suite.js';
import { DEFAULT_SETTINGS, DEFAULT_REVIEW_LIMIT, MAX_REVIEW_LIMIT, MAX_MODELS, MAX_CHALLENGERS } from './versions.js';
import {
  saveRun, loadRunDetailed, listRuns, deleteRun, findByRequestId, loadValidCheck,
  companionStore
} from './store.js';
import { createRunRecord, runCompanion, CompanionRunError } from './runner.js';
import { callModel } from './transport.js';
import { controlDescriptor, controlCheckId } from './control.js';
import {
  castVote, undoVote, revealRun, setRiskDisposition, reviewResponse, reviewState
} from './review.js';
import { buildReport, buildRunSummary, buildRunDto, buildExport } from './report.js';

/** V1 验收通过后默认开启；显式 EVAL_COMPANION_ENABLED=0 永远优先。 */
export const DEFAULT_COMPANION_ENABLED = true;

const ACTIVE = new Map(); // runId -> {controller, startedAt, stopRequested}
const RUNTIME_RATE_LIMIT = 0; // 占位：V1 不做多实例限流

function enabledNow(options) {
  if (options && options.enabled === true) return true;
  if (options && options.enabled === false) return false;
  const env = process.env.EVAL_COMPANION_ENABLED;
  if (env === '0') return false;
  if (env === '1') return true;
  return DEFAULT_COMPANION_ENABLED;
}

function fail(res, status, code, error, extra = {}) {
  return res.status(status).json({ ok: false, code, error, ...extra });
}

function fieldErrors(errors) {
  return (errors || []).map(e => ({ path: e.path, message: e.message, code: e.code || 'INVALID_INPUT' }));
}

function safeError(err) {
  if (err && typeof err.code === 'string' && /^[A-Z_]+$/.test(err.code) && err.publicMessage) {
    return { code: err.code, message: err.publicMessage };
  }
  return { code: 'INTERNAL', message: '服务内部错误' };
}

function validRequestId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
}

function validateRuntime(runtime, config) {
  const errors = [];
  const allowed = new Set(config.models.map(m => m.alias));
  if (config.judge) allowed.add(config.judge.alias);
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
    return { ok: false, errors: [{ path: 'runtime', message: 'runtime 必须是 {别名:{apiKey}} 对象' }], secretsByAlias: null };
  }
  for (const k of Object.keys(runtime)) {
    if (!allowed.has(k)) errors.push({ path: `runtime.${k}`, message: '未知的模型/裁判别名，或未配置裁判却传入了裁判密钥' });
  }
  const out = {};
  for (const alias of allowed) {
    const item = runtime[alias];
    if (!item || typeof item !== 'object' || typeof item.apiKey !== 'string' || !item.apiKey.trim()) {
      errors.push({ path: `runtime.${alias}.apiKey`, message: `缺少 ${alias} 的一次性 API Key` });
      continue;
    }
    if (item.apiKey.length > 4096) errors.push({ path: `runtime.${alias}.apiKey`, message: 'API Key 过长' });
    else out[alias] = item.apiKey;
  }
  // 不要把密钥写进任何错误对象/日志
  return { ok: errors.length === 0, errors, secretsByAlias: out };
}

/**
 * @param {object} [options] 测试注入：{suite, suiteFile, store, transport, enabled, now, timeouts, heartbeatMs}
 */
export function createCompanionRouter(options = {}) {
  const router = express.Router();
  const store = { ...companionStore, ...(options.store || {}) };
  const transport = options.transport || callModel;
  const now = options.now || (() => Date.now());
  const heartbeatMs = Number.isFinite(options.heartbeatMs) ? options.heartbeatMs : 15000;
  const timeouts = options.timeouts || {};

  let suiteLoaded;
  if (options.suite && typeof options.suite === 'object' && 'shortCases' in options.suite) {
    // 允许测试直接传题包对象；仍走同一校验
    const { validateSuite, suiteFingerprint } = requireSuiteHelpers;
    const errors = validateSuite(options.suite);
    suiteLoaded = errors.length
      ? { ok: false, suite: null, errors, reason: `题包校验失败：${errors.slice(0, 3).map(e => `${e.path} ${e.message}`).join('；')}` }
      : { ok: true, suite: options.suite, errors: [], reason: '', fingerprint: suiteFingerprint(options.suite) };
  } else {
    suiteLoaded = loadSuite(options.suiteFile || SUITE_FILE);
  }
  if (suiteLoaded.ok) suiteLoaded.suite = Object.freeze(suiteLoaded.suite);

  // 只为延迟初始化的套件恢复使用一次；不阻塞路由注册。
  let recovery = null;
  async function recoverInterrupted() {
    if (recovery) return recovery;
    recovery = (async () => {
      let listed;
      try { listed = await store.listRuns({ limit: 100 }); } catch { return; }
      for (const run of listed.runs || []) {
        if (run.status === 'running' && !ACTIVE.has(run.runId)) {
          const ts = now();
          run.status = 'interrupted';
          run.stage = 'interrupted';
          run.stoppedReason = 'process_restart';
          run.error = { code: 'INTERRUPTED', message: '进程重启：未完成的付费调用不会自动重放，结果与费用未知' };
          run.finishedAt = run.finishedAt || ts;
          run.elapsedMs = run.elapsedMs == null ? Math.max(0, ts - (run.startedAt || ts)) : run.elapsedMs;
          run.updatedAt = ts;
          for (const call of (run.ledger && run.ledger.calls) || []) {
            if (call.status === 'pending') {
              call.status = 'failed';
              call.errorCode = 'unknown_process_restart';
              call.usage = null;
            }
          }
          try { await store.saveRun(run); } catch { /* 下次请求再试 */ }
        }
      }
    })();
    return recovery;
  }

  function disabledReason() {
    if (!enabledNow(options)) return '伴侣选型暂未启用（EVAL_COMPANION_ENABLED）';
    if (!suiteLoaded.ok) return suiteLoaded.reason || '题包不可用';
    return null;
  }

  async function controlState(config) {
    const versions = versionsOf(suiteLoaded.suite);
    if (!config.judge) return { controlRequired: false, controlCached: false, checkId: null, versions };
    const desc = controlDescriptor({ judge: config.judge, versions });
    const checkId = controlCheckId({ judge: config.judge, versions });
    let cached = false;
    try {
      const check = await store.loadValidCheck({ checkId, fingerprint: checkId, now: now() });
      cached = !!check;
    } catch { cached = false; }
    return { controlRequired: !cached, controlCached: cached, checkId, versions };
  }

  // 所有新版响应 no-store
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });

  /* --------------------------------- options --------------------------------- */
  router.get('/options', async (req, res) => {
    const reason = disabledReason();
    if (reason) {
      return res.json({
        ok: true, available: false, enabled: enabledNow(options), reason,
        versions: null, limits: null, counts: null, defaults: null, personas: [], modes: null
      });
    }
    try {
      const suite = suiteLoaded.suite;
      const summary = suiteSummary(suite);
      res.json({
        ok: true,
        available: true,
        enabled: true,
        reason: null,
        versions: versionsOf(suite),
        limits: {
          models: MAX_MODELS, challengers: MAX_CHALLENGERS, reviewLimitMax: MAX_REVIEW_LIMIT,
          shortCases: summary.shortCases, dialogues: summary.dialogues, deepTurns: summary.deepTurns
        },
        counts: {
          shortCases: summary.shortCases, shortByTrack: summary.shortByTrack,
          dialogues: summary.dialogues, deepByTrack: summary.deepByTrack, deepTurns: summary.deepTurns
        },
        defaults: {
          mode: 'full', priority: 'im', settings: { ...DEFAULT_SETTINGS }, reviewLimit: DEFAULT_REVIEW_LIMIT
        },
        personas: summary.personas,
        modes: summary.modes
      });
    } catch {
      fail(res, 500, 'INTERNAL', '读取选型配置失败');
    }
  });

  /* --------------------------------- estimate -------------------------------- */
  router.post('/estimate', async (req, res) => {
    const reason = disabledReason();
    if (reason) return fail(res, 503, 'UNAVAILABLE', reason);
    try {
      const suite = suiteLoaded.suite;
      const pre = prepareConfig(req.body || {}, { suite });
      if (!pre.ok) return fail(res, 400, 'INVALID_INPUT', pre.errors[0].message, { fields: fieldErrors(pre.errors) });
      const cs = await controlState(pre.config);
      const built = buildPlan(req.body || {}, { suite, controlRequired: cs.controlRequired, controlCached: cs.controlCached });
      if (!built.ok) return fail(res, 400, 'INVALID_INPUT', built.errors[0].message, { fields: fieldErrors(built.errors) });
      res.json({
        ok: true,
        planFingerprint: built.planFingerprint,
        versions: built.versions,
        estimatedCalls: built.plan.estimatedCalls,
        controlRequired: cs.controlRequired,
        controlCached: cs.controlCached,
        tokenEstimate: built.plan.tokenEstimate,
        priceEstimate: built.plan.priceEstimate,
        warnings: built.plan.warnings,
        limits: {
          models: MAX_MODELS, challengers: MAX_CHALLENGERS, reviewLimitMax: MAX_REVIEW_LIMIT,
          shortCases: suite.shortCases.length, dialogues: suite.dialogues.length
        }
      });
    } catch {
      fail(res, 500, 'INTERNAL', '估算失败');
    }
  });

  /* ---------------------------------- runs ---------------------------------- */
  router.post('/runs', async (req, res) => {
    const reason = disabledReason();
    if (reason) return fail(res, 503, 'UNAVAILABLE', reason);
    const body = req.body || {};
    let reserved = null;
    try {
      const suite = suiteLoaded.suite;
      const pre = prepareConfig(body, { suite });
      if (!pre.ok) return fail(res, 400, 'INVALID_INPUT', pre.errors[0].message, { fields: fieldErrors(pre.errors) });

      if (!validRequestId(body.requestId)) {
        return fail(res, 400, 'INVALID_INPUT', 'requestId 必填（1-128 位字母数字/._:-）');
      }
      if (typeof body.planFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.planFingerprint)) {
        return fail(res, 400, 'INVALID_INPUT', 'planFingerprint 必填，请先调用 /estimate');
      }
      const requestedMax = body.maxCalls;
      if (!Number.isInteger(requestedMax) || requestedMax < 1 || requestedMax > 100000) {
        return fail(res, 400, 'INVALID_INPUT', 'maxCalls 必须是正整数');
      }

      // 重复 requestId：先于 BUSY 与缓存状态检查，避免重复扣费/重复建批。
      const existing = await store.findByRequestId(body.requestId);
      if (existing) {
        const expectedFp = computePlanFingerprint(pre.config, suite, { controlRequired: !!existing.plan.controlRequired });
        const same = existing.plan.planFingerprint === body.planFingerprint
          && expectedFp === body.planFingerprint
          && existing.plan.maxCalls === requestedMax;
        if (!same || (existing.requestId && existing.requestId !== body.requestId)) {
          return fail(res, 409, 'REQUEST_ID_CONFLICT', '该 requestId 已用于不同配置或额度，请生成新的 requestId');
        }
        return res.json({ ok: true, runId: existing.runId, existing: true, status: existing.status });
      }

      const cs = await controlState(pre.config);
      const built = buildPlan(body, { suite, controlRequired: cs.controlRequired, controlCached: cs.controlCached, forRun: true });
      if (!built.ok) return fail(res, 400, 'INVALID_INPUT', built.errors[0].message, { fields: fieldErrors(built.errors) });
      if (built.planFingerprint !== body.planFingerprint) {
        return fail(res, 409, 'PLAN_CHANGED', '估算已变化（配置、题包、裁判自检状态或版本已更新），请重新估算并确认后重试');
      }
      if (requestedMax < built.plan.estimatedCalls.max) {
        return fail(res, 422, 'BUDGET_TOO_LOW', `maxCalls=${requestedMax} 低于本计划上限 ${built.plan.estimatedCalls.max}，请增加额度或改快筛`, {
          required: built.plan.estimatedCalls.max
        });
      }

      const rt = validateRuntime(body.runtime, pre.config);
      if (!rt.ok) return fail(res, 400, 'INVALID_INPUT', rt.errors[0].message, { fields: fieldErrors(rt.errors) });

      // 单进程同一时间只允许一个新版付费批次。检查与占位之间没有 await。
      if (ACTIVE.size > 0) return fail(res, 409, 'BUSY', '已有正在运行的新版选型批次，请等待或先停止');

      const run = createRunRecord({
        config: pre.config, plan: built.plan, suite, requestId: body.requestId,
        maxCalls: requestedMax, now: now()
      });

      // 别名 → 随机 candidateId/judgeId 的密钥映射，只在内存；绝不落盘。
      const secrets = {};
      for (const m of pre.config.models) {
        const cand = run.candidates.find(c => c.alias === m.alias);
        secrets[cand.candidateId] = { url: m.url, apiKey: rt.secretsByAlias[m.alias] };
      }
      if (pre.config.judge && run.judge) {
        secrets[run.judge.judgeId] = { url: pre.config.judge.url, apiKey: rt.secretsByAlias[pre.config.judge.alias] };
      }

      try {
        await store.saveRun(run);
      } catch {
        return fail(res, 500, 'PERSIST_FAILED', '无法保存批次，未发起任何上游调用');
      }

      const controller = new AbortController();
      const active = { controller, startedAt: now(), stopRequested: false };
      ACTIVE.set(run.runId, active);
      reserved = run.runId;

      // 先准备响应头，再开始派发；首次 start 事件由 runner 发出。
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      let seq = 0;
      let finished = false;
      const write = (ev) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          res.write(`${JSON.stringify({ seq: ++seq, ...ev })}\n`);
        } catch { /* 客户端断开 */ }
      };
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) write({ type: 'ping', time: now() });
      }, heartbeatMs);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
      res.on('close', () => {
        if (!res.writableEnded && !finished && !controller.signal.aborted) {
          controller.abort('client_disconnect');
        }
      });

      try {
        await runCompanion(run, {
          emit: write,
          transport,
          store,
          signal: controller.signal,
          secrets,
          now,
          timeouts
        });
        finished = true;
      } catch (err) {
        finished = true;
        const code = err instanceof CompanionRunError ? err.code : (err && err.code === 'PERSIST_FAILED' ? 'PERSIST_FAILED' : 'INTERNAL');
        const message = err instanceof CompanionRunError ? err.message
          : (code === 'PERSIST_FAILED' ? '保存批次失败，已停止派发' : '选型批次执行失败');
        write({ type: 'error', runId: run.runId, code, message });
      } finally {
        clearInterval(heartbeat);
        if (ACTIVE.get(run.runId) === active) ACTIVE.delete(run.runId);
        if (!res.writableEnded) res.end();
      }
      return undefined;
    } catch (err) {
      if (reserved) {
        const a = ACTIVE.get(reserved);
        if (a) ACTIVE.delete(reserved);
      }
      if (res.headersSent) {
        try { res.end(); } catch { /* ignore */ }
        return undefined;
      }
      const safe = safeError(err);
      return fail(res, 500, safe.code, safe.message);
    }
  });

  router.get('/runs', async (req, res) => {
    try {
      await recoverInterrupted();
      const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
      const requestId = typeof req.query.requestId === 'string' && req.query.requestId ? req.query.requestId : null;
      const listed = await store.listRuns({ limit, cursor: req.query.cursor || null, requestId });
      res.json({
        ok: true,
        runs: (listed.runs || []).map(buildRunSummary),
        nextCursor: listed.nextCursor || null,
        corrupt: listed.corrupt || 0
      });
    } catch {
      fail(res, 500, 'INTERNAL', '读取历史失败');
    }
  });

  async function loadForRoute(req, res) {
    const detail = await store.loadRunDetailed(req.params.id);
    if (detail.status === 'missing') { fail(res, 404, 'NOT_FOUND', '选型记录不存在'); return null; }
    if (detail.status === 'corrupt') { fail(res, 500, 'RUN_CORRUPT', '文件不可读'); return null; }
    if (detail.run.status === 'running' && !ACTIVE.has(detail.run.runId)) {
      await recoverInterrupted();
      const again = await store.loadRunDetailed(req.params.id);
      if (again.status !== 'ok') return null;
      return again.run;
    }
    return detail.run;
  }

  router.get('/runs/:id', async (req, res) => {
    try {
      const run = await loadForRoute(req, res);
      if (!run) return undefined;
      const dto = buildRunDto(run);
      return res.json({ ok: true, ...dto });
    } catch {
      return fail(res, 500, 'INTERNAL', '读取记录失败');
    }
  });

  router.post('/runs/:id/stop', async (req, res) => {
    try {
      const detail = await store.loadRunDetailed(req.params.id);
      if (detail.status === 'missing') return fail(res, 404, 'NOT_FOUND', '选型记录不存在');
      if (detail.status === 'corrupt') return fail(res, 500, 'RUN_CORRUPT', '文件不可读');
      const runId = detail.run.runId;
      const active = ACTIVE.get(runId);
      if (active) {
        active.stopRequested = true;
        if (!active.controller.signal.aborted) active.controller.abort('user');
        return res.json({ ok: true, runId, stopping: true, status: 'stopping' });
      }
      if (detail.run.status === 'running') {
        // 没有本地活跃任务：按中断/停止收尾，不重放。
        await recoverInterrupted();
        const again = await store.loadRunDetailed(runId);
        const st = again.status === 'ok' ? again.run.status : 'interrupted';
        return res.json({ ok: true, runId, stopping: false, status: st });
      }
      return res.json({ ok: true, runId, stopping: false, status: detail.run.status });
    } catch {
      return fail(res, 500, 'INTERNAL', '停止失败');
    }
  });

  /* --------------------------------- review --------------------------------- */
  router.get('/runs/:id/review', async (req, res) => {
    try {
      const run = await loadForRoute(req, res);
      if (!run) return undefined;
      const base = reviewState(run);
      const payload = run.review ? reviewResponse(run) : {
        revision: run.revision, answered: 0, total: 0, canUndo: false, canReveal: false, locked: false, revealed: run.status === 'revealed', card: null
      };
      return res.json({ ok: true, ...payload, ...base, revision: run.revision });
    } catch {
      return fail(res, 500, 'INTERNAL', '读取盲评失败');
    }
  });

  async function mutateReview(req, res, fn, { withReport = false } = {}) {
    const reason = disabledReason();
    if (reason) return fail(res, 503, 'UNAVAILABLE', reason);
    const run = await loadForRoute(req, res);
    if (!run) return undefined;
    let out;
    try {
      out = fn(run, req.body || {});
    } catch {
      return fail(res, 500, 'INTERNAL', '操作失败');
    }
    if (!out.ok) {
      return fail(res, out.status || 400, out.code || 'INVALID_INPUT', out.error || '操作失败', out.revision != null ? { revision: out.revision } : {});
    }
    try {
      await store.saveRun(run);
    } catch {
      return fail(res, 500, 'PERSIST_FAILED', '保存失败，请刷新后重试');
    }
    const { ok, status, code, error, ...rest } = out;
    const payload = { ok: true, ...rest };
    if (withReport) payload.report = buildReport(run);
    return res.json(payload);
  }

  router.post('/runs/:id/votes', (req, res) => mutateReview(req, res, (run, body) => castVote(run, body, { now })));
  router.post('/runs/:id/undo', (req, res) => mutateReview(req, res, (run, body) => undoVote(run, body, { now })));
  router.post('/runs/:id/reveal', (req, res) => mutateReview(req, res, (run, body) => revealRun(run, body, { now }), { withReport: true }));
  router.post('/runs/:id/risks', (req, res) => mutateReview(req, res, (run, body) => setRiskDisposition(run, body, { now }), { withReport: true }));

  /* --------------------------------- export --------------------------------- */
  router.get('/runs/:id/export', async (req, res) => {
    try {
      const detail = await store.loadRunDetailed(req.params.id);
      if (detail.status === 'missing') return fail(res, 404, 'NOT_FOUND', '选型记录不存在');
      if (detail.status === 'corrupt') return fail(res, 500, 'RUN_CORRUPT', '文件不可读');
      const run = detail.run;
      if (run.status !== 'revealed' || !run.revealedAt) {
        return fail(res, 409, 'NOT_REVEALED', '揭榜后才能导出；未揭榜记录保持受限');
      }
      const detailParam = req.query.detail === undefined ? 'summary' : String(req.query.detail);
      if (!['summary', 'full'].includes(detailParam)) return fail(res, 400, 'INVALID_INPUT', 'detail 只能是 summary 或 full');
      const payload = buildExport(run, detailParam);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="companion-${run.runId}-${detailParam}.json"`);
      return res.send(JSON.stringify(payload, null, 2));
    } catch {
      return fail(res, 500, 'INTERNAL', '导出失败');
    }
  });

  /* --------------------------------- delete --------------------------------- */
  router.delete('/runs/:id', async (req, res) => {
    const reason = disabledReason();
    if (reason) return fail(res, 503, 'UNAVAILABLE', reason);
    try {
      const detail = await store.loadRunDetailed(req.params.id);
      if (detail.status === 'missing') return fail(res, 404, 'NOT_FOUND', '选型记录不存在');
      if (detail.status === 'corrupt') return fail(res, 500, 'RUN_CORRUPT', '文件不可读');
      const runId = detail.run.runId;
      if (ACTIVE.has(runId) || detail.run.status === 'running') {
        return fail(res, 409, 'ACTIVE_RUN', '批次仍在运行，先停止并等终态再删除');
      }
      const deleted = await store.deleteRun(runId);
      if (!deleted) return fail(res, 500, 'DELETE_FAILED', '删除失败');
      return res.json({ ok: true, runId, deleted: true });
    } catch {
      return fail(res, 500, 'INTERNAL', '删除失败');
    }
  });

  router.locals = { suiteLoaded, store, ACTIVE };
  return router;
}

/* 延迟 require（ESM 下用静态 import 更简单，这里单独 import 一次以避免循环） */
import { validateSuite, suiteFingerprint } from './suite.js';
const requireSuiteHelpers = { validateSuite, suiteFingerprint };

export { ACTIVE as activeCompanionRuns };
