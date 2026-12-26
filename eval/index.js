/**
 * 语言评测 API
 *
 * 挂载点：/api/eval
 *   GET    /options              人设、场景、维度、基线状态、默认参数
 *   POST   /baseline             导入真人基线（一段文本，一行一句）
 *   DELETE /baseline             清除基线
 *   POST   /run                  NDJSON 跑批（start / dialogue / summary）
 *   POST   /stop                 中止当前跑批
 *   GET    /runs                 历史列表
 *   GET    /run/:id              完整记录
 *   DELETE /run/:id              删除
 *   GET    /run/:id/human/queue  盲评队列（已抹掉模型名与自动分）
 *   POST   /run/:id/human        提交一条人工评分
 *   GET    /run/:id/human        标签与进度
 *   GET    /run/:id/calibration  人工 vs 裁判一致性
 *   GET    /run/:id/export       导出 JSON
 */
import express from 'express';
import { runEvaluation, EvalInputError } from './runner.js';
import { PERSONAS, SCENARIOS, personaOptions, scenarioOptions } from './dataset.js';
import { computeBaseline, baselineSummary } from './baseline.js';
import {
  saveRun, getRun, listRuns, deleteRun,
  saveBaseline, loadBaseline, clearBaseline,
  saveLabels, loadLabels, storageUsage,
  savePairwise, loadPairwise, savePairVotes, loadPairVotes
} from './store.js';
import { buildQueue, calibration, humanProgress, buildPairQueue, pairCalibration } from './human.js';
import { buildPairs, runPairwise } from './pairwise.js';
import { DIMS, DIM_META, WEIGHT_PROFILES } from './score.js';
import { createCompanionRouter } from './companion/router.js';

const DIM_KEYS = DIMS;

function bad(res, message, status = 400) {
  return res.status(status).json({ ok: false, error: message });
}

function validateLabel(body) {
  const dims = body && body.dims;
  if (!dims || typeof dims !== 'object') return null;
  const out = {};
  for (const dim of DIM_KEYS) {
    const v = Number(dims[dim]);
    if (!Number.isFinite(v) || v < 1 || v > 5) return null;
    out[dim] = Math.round(v);
  }
  const overall = Number(body.overall);
  if (!Number.isFinite(overall) || overall < 1 || overall > 5) return null;
  return {
    dims: out,
    overall: Math.round(overall),
    flags: {
      roleBreak: !!(body.flags && body.flags.roleBreak),
      repeat: !!(body.flags && body.flags.repeat),
      preachy: !!(body.flags && body.flags.preachy),
      memoryFail: !!(body.flags && body.flags.memoryFail)
    },
    note: String((body.note || '')).slice(0, 500)
  };
}

export function createEvalRouter(options = {}) {
  const router = express.Router();
  // 伴侣选型 v1：独立子路由与存储；经典 /options、/run、/pairwise 等路径保持不变。
  router.use('/companion', createCompanionRouter(options.companion || {}));
  /** @type {Map<string, {aborted: boolean}>} */
  const running = new Map();

  router.get('/options', async (req, res) => {
    try {
      const baseline = await loadBaseline();
      const usage = await storageUsage();
      res.json({
        ok: true,
        personas: personaOptions(),
        scenarios: scenarioOptions(),
        dims: DIM_KEYS.map(id => ({ id, ...DIM_META[id] })),
        profiles: Object.entries(WEIGHT_PROFILES).map(([id, p]) => ({ id, label: p.label, weights: p })),
        baseline: baselineSummary(baseline),
        storage: usage,
        defaults: {
          personaId: 'xiaoman',
          scenarioIds: ['daily', 'emotional', 'roleplay'],
          dialoguesPerScenario: 2,
          turns: 10,
          temperature: 0.8,
          maxTokens: 400,
          profile: 'chat',
          userMode: 'scripted'
        },
        limits: { models: 4, dialoguesPerScenario: 3, turns: [6, 10] }
      });
    } catch (err) {
      bad(res, `读取评测配置失败：${err.message}`, 500);
    }
  });

  router.post('/baseline', async (req, res) => {
    try {
      const { text, label } = req.body || {};
      if (!text || String(text).length < 40) return bad(res, '基线文本太短：至少 20 行真人发言');
      const profile = computeBaseline(String(text), { label: String(label || '').slice(0, 60) });
      await saveBaseline(profile);
      res.json({ ok: true, baseline: baselineSummary(profile) });
    } catch (err) {
      if (err.code === 'BASELINE_TOO_SMALL') return bad(res, err.message);
      bad(res, `生成基线失败：${err.message}`, 500);
    }
  });

  router.delete('/baseline', async (req, res) => {
    const ok = await clearBaseline();
    res.json({ ok });
  });

  /**
   * 跑批：默认 NDJSON 流。
   * 断线判断必须看 res 而不是 req —— req 的 close 在 body 读完后就会触发。
   */
  router.post('/run', async (req, res) => {
    const body = req.body || {};
    let run;
    try {
      const baseline = await loadBaseline();
      // 先建一个空 run 占位，让前端在建立流之前就能拿到 id？不必：start 事件里带 id
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      let closed = false;
      const state = { aborted: false };
      let activeId = '';
      const write = (obj) => {
        if (closed || res.writableEnded) return;
        try { res.write(`${JSON.stringify(obj)}\n`); } catch { /* 客户端断开 */ }
      };
      res.on('close', () => {
        if (!res.writableEnded) { closed = true; state.aborted = true; }
      });

      const heartbeat = setInterval(() => write({ type: 'ping', time: Date.now() }), 15000);

      try {
        run = await runEvaluation({ ...body, baseline }, {
          onEvent: (obj) => {
            if (obj.type === 'start') {
              activeId = obj.runId;
              running.set(obj.runId, state);
            }
            write(obj);
          },
          onCheckpoint: async (draft) => { await saveRun(draft); },
          isAborted: () => state.aborted
        });
      } finally {
        clearInterval(heartbeat);
        if (activeId) running.delete(activeId);
      }

      await saveRun(run);
      write({
        type: 'done',
        runId: run.id,
        status: run.status,
        elapsedMs: run.elapsedMs,
        dialogues: run.dialogues.length
      });
      if (!res.writableEnded) res.end();
    } catch (err) {
      const message = err instanceof EvalInputError ? err.message : `评测失败：${err.message}`;
      const status = err instanceof EvalInputError ? 400 : 500;
      if (res.headersSent) {
        try {
          res.write(`${JSON.stringify({ type: 'error', error: message })}\n`);
          res.end();
        } catch { /* 忽略 */ }
      } else {
        bad(res, message, status);
      }
    }
  });

  router.post('/stop', (req, res) => {
    const { runId } = req.body || {};
    const state = running.get(runId);
    if (!state) return res.json({ ok: false, error: '没有正在运行的评测，或 runId 不匹配' });
    state.aborted = true;
    res.json({ ok: true });
  });

  router.get('/runs', async (req, res) => {
    try {
      const list = await listRuns(Number(req.query.limit) || 20);
      res.json({ ok: true, runs: list });
    } catch (err) {
      bad(res, `读取历史失败：${err.message}`, 500);
    }
  });

  router.get('/run/:id', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const labels = await loadLabels(run.id);
    res.json({ ok: true, run, human: { ...humanProgress(run, labels), labels } });
  });

  router.delete('/run/:id', async (req, res) => {
    const ok = await deleteRun(req.params.id);
    res.json({ ok });
  });

  router.get('/run/:id/human/queue', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const labels = await loadLabels(run.id);
    const count = Math.max(1, Math.min(30, Number(req.query.count) || 8));
    const seed = Number(req.query.seed) || 11;
    const queue = buildQueue(run, { count, seed, labeledIds: Object.keys(labels.items || {}) });
    res.json({
      ok: true,
      queue,
      progress: humanProgress(run, labels),
      reviewer: labels.reviewer || ''
    });
  });

  router.post('/run/:id/human', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const body = req.body || {};
    const dialogue = (run.dialogues || []).find(d => d.id === body.dialogueId);
    if (!dialogue) return bad(res, '对话不存在');
    const label = validateLabel(body);
    if (!label) return bad(res, '评分不完整：六个维度和整体分都需 1-5 的整数');

    const doc = await loadLabels(run.id);
    doc.runId = run.id;
    doc.reviewer = String(body.reviewer || doc.reviewer || '').slice(0, 40);
    doc.items = doc.items || {};
    doc.items[dialogue.id] = {
      ...label,
      // 盲评结束后才回填，用于校准与审计；页面上不展示
      modelLabel: dialogue.modelLabel,
      scenarioId: dialogue.scenarioId,
      at: Date.now()
    };
    await saveLabels(run.id, doc);
    res.json({
      ok: true,
      progress: humanProgress(run, doc),
      next: buildQueue(run, { count: 1, seed: Date.now() % 100000, labeledIds: Object.keys(doc.items) })[0] || null
    });
  });

  router.get('/run/:id/human', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const doc = await loadLabels(run.id);
    res.json({ ok: true, progress: humanProgress(run, doc), labels: doc });
  });

  router.get('/run/:id/calibration', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const [doc, pairDoc, voteDoc] = await Promise.all([
      loadLabels(run.id),
      loadPairwise(run.id),
      loadPairVotes(run.id)
    ]);
    res.json({
      ok: true,
      calibration: calibration(run, doc),
      progress: humanProgress(run, doc),
      pairs: pairCalibration(run, pairDoc, voteDoc),
      pairProgress: {
        voted: Object.keys((voteDoc && voteDoc.items) || {}).length,
        total: buildPairs(run.dialogues).length
      }
    });
  });

  /* ---------------- 成对比较 ---------------- */

  router.get('/run/:id/pairwise', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const doc = await loadPairwise(run.id);
    res.json({ ok: true, pairwise: doc, available: buildPairs(run.dialogues).length });
  });

  /**
   * 跑成对裁判：同一脚本、两个模型、交换顺序各问一次。
   * 成本 = 对数 × 2 × 裁判数，页面按钮上会先给出估算。
   */
  router.post('/run/:id/pairwise', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);

    const judges = (req.body && req.body.judges || []).filter(j => j && j.url && j.apiKey && j.model);
    if (!judges.length) return bad(res, '至少填一个裁判（地址 / Key / 模型）');
    const limit = Math.max(1, Math.min(120, Number(req.body && req.body.limit) || 60));

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let closed = false;
    const state = { aborted: false };
    const write = (obj) => {
      if (closed || res.writableEnded) return;
      try { res.write(`${JSON.stringify(obj)}\n`); } catch { /* 客户端断开 */ }
    };
    res.on('close', () => { if (!res.writableEnded) { closed = true; state.aborted = true; } });

    const total = Math.min(limit, buildPairs(run.dialogues).length);
    write({ type: 'start', runId: run.id, total, judgeCount: judges.length });

    try {
      const doc = await runPairwise({
        run,
        judges,
        limit,
        isAborted: () => state.aborted,
        onPair: (row) => write({ type: 'pair', ...row })
      });
      await savePairwise(run.id, doc);
      write({ type: 'summary', summary: doc.summary });
      write({ type: 'done', runId: run.id });
    } catch (err) {
      write({ type: 'error', error: `成对比较失败：${err.message}` });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  /* ---------------- 人工 A/B ---------------- */

  router.get('/run/:id/human/pairs', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const votes = await loadPairVotes(run.id);
    const count = Math.max(1, Math.min(20, Number(req.query.count) || 6));
    const seed = Number(req.query.seed) || 23;
    const queue = buildPairQueue(run, { count, seed, votedKeys: Object.keys(votes.items || {}) });
    res.json({
      ok: true,
      queue,
      progress: {
        voted: Object.keys(votes.items || {}).length,
        total: buildPairs(run.dialogues).length
      }
    });
  });

  router.post('/run/:id/human/pair', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const body = req.body || {};
    if (!['a', 'b', 'tie'].includes(body.winner)) return bad(res, 'winner 必须是 a / b / tie');

    const a = (run.dialogues || []).find(d => d.id === body.aId);
    const b = (run.dialogues || []).find(d => d.id === body.bId);
    if (!a || !b) return bad(res, '对话不存在');
    if (a.modelLabel === b.modelLabel) return bad(res, '两个版本来自同一个模型，不能比较');

    const key = [a.id, b.id].sort().join('|');
    const doc = await loadPairVotes(run.id);
    doc.runId = run.id;
    doc.reviewer = String(body.reviewer || doc.reviewer || '').slice(0, 40);
    doc.items = doc.items || {};
    doc.items[key] = {
      aId: a.id,
      bId: b.id,
      aLabel: a.modelLabel,
      bLabel: b.modelLabel,
      winner: body.winner,
      winnerLabel: body.winner === 'a' ? a.modelLabel : (body.winner === 'b' ? b.modelLabel : '平'),
      note: String(body.note || '').slice(0, 500),
      at: Date.now()
    };
    await savePairVotes(run.id, doc);

    const queue = buildPairQueue(run, {
      count: 1,
      seed: Date.now() % 100000,
      votedKeys: Object.keys(doc.items)
    });
    res.json({
      ok: true,
      progress: { voted: Object.keys(doc.items).length, total: buildPairs(run.dialogues).length },
      next: queue[0] || null
    });
  });

  router.get('/run/:id/export', async (req, res) => {
    const run = await getRun(req.params.id);
    if (!run) return bad(res, '评测记录不存在', 404);
    const doc = await loadLabels(run.id);
    const payload = { ...run, human: doc };
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="eval-${run.id}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  });

  /** 供测试或脚本调用：不发 HTTP，直接跑 */
  router.post('/run/sync', async (req, res) => {
    try {
      const baseline = await loadBaseline();
      const run = await runEvaluation({ ...(req.body || {}), baseline });
      await saveRun(run);
      res.json({ ok: true, run });
    } catch (err) {
      bad(res, err.message, err instanceof EvalInputError ? 400 : 500);
    }
  });

  return router;
}

export { PERSONAS, SCENARIOS };
