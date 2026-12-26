import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readdir, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { startMockUpstream } from './helpers/companion-upstream.mjs';

const base = tmpdir();
const workRoot = await mkdtemp(join(base, '01llmtext-companion-eval-t07-'));
const EVAL_DIR = join(workRoot, 'eval');
process.env.EVAL_DIR = EVAL_DIR;
process.env.TEMP = process.env.TMP = process.env.TMPDIR = workRoot;
process.env.LOG_DIR = join(workRoot, 'logs');
process.env.MONITOR_DATA_DIR = join(workRoot, 'monitor');
process.env.NODE_DISABLE_COMPILE_CACHE = '1';
await mkdir(join(workRoot, 'logs'), { recursive: true });
await mkdir(join(workRoot, 'monitor'), { recursive: true });

const { createEvalRouter } = await import('../eval/index.js');
const { companionStore, loadRun } = await import('../eval/companion/store.js');
const { createCompanionResponder } = await import('./helpers/companion-mock.mjs');

const shared = {};

async function startApp(companionOptions) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/eval', createEvalRouter({ companion: companionOptions }));
  app.get('/api/channels', (req, res) => res.json({ ok: true, channels: [] }));
  app.use(express.static('public'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    server,
    close: () => new Promise(resolve => { server.close(resolve); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); })
  };
}

async function api(baseUrl, path, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ndjson 或错误页 */ }
  return { status: res.status, headers: res.headers, text, json };
}

const parseNdjson = (text) => text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));

let responder = null;
let up = null;
let app = null;
let baseUrl = '';

function cfg(over = {}) {
  return {
    suiteId: 'companion-v1',
    mode: 'full', priority: 'im', referenceId: 'm0', finalist: 'auto',
    models: [
      { id: 'm0', label: '现任A', url: up.url, model: 'model-0' },
      { id: 'm1', label: '候选B', url: up.url, model: 'model-1' }
    ],
    judge: { id: 'j0', label: '裁判C', url: up.url, model: 'judge-x' },
    settings: { temperature: 0.8, maxTokens: 400 },
    reviewLimit: 2,
    ...over
  };
}
function runtimeFor(config, prefix = 'sk-test-secret') {
  const out = {};
  for (const m of config.models) out[m.id] = { apiKey: `${prefix}-${m.id}` };
  if (config.judge) out[config.judge.id] = { apiKey: `${prefix}-${config.judge.id}` };
  return out;
}
async function estimate(config) {
  return api(baseUrl, '/api/eval/companion/estimate', { method: 'POST', body: config });
}
function runPayload(config, est, requestId, extra = {}) {
  return {
    ...config, requestId,
    planFingerprint: est.json.planFingerprint,
    maxCalls: est.json.estimatedCalls.max,
    runtime: runtimeFor(config),
    ...extra
  };
}
async function startRun(config, requestId, extra = {}) {
  const est = await estimate(config);
  assert.equal(est.status, 200, est.text.slice(0, 400));
  const payload = runPayload(config, est, requestId, extra);
  const res = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: payload });
  return { est, payload, res };
}

test.before(async () => {
  responder = createCompanionResponder({
    prefer: 'challenger',
    roleByModel: { 'model-0': 'reference', 'model-1': 'challenger' }
  });
  up = await startMockUpstream({ handler: responder.handler });
  app = await startApp({ enabled: true });
  baseUrl = app.baseUrl;
});

after(async () => {
  try { if (app) await app.close(); } catch { /* ignore */ }
  try { if (up) await up.close(); } catch { /* ignore */ }
  if (workRoot.startsWith(base) && /01llmtext-companion-eval-t07-[A-Za-z0-9]+$/.test(workRoot)) {
    await rm(workRoot, { recursive: true, force: true });
  }
});

async function readTree(dir) {
  let out = '';
  let entries = [];
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out += await readTree(full);
    else out += await readFile(full, 'utf8');
  }
  return out;
}

/* ------------------------------------------------------------------ */

test('T07 options：返回题量/角色摘要/默认值，no-store，不泄漏 review/答案', async () => {
  const r = await api(baseUrl, '/api/eval/companion/options');
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.available, true);
  assert.equal(r.headers.get('cache-control').includes('no-store'), true);
  assert.deepEqual(r.json.limits.models, 4);
  assert.equal(r.json.limits.reviewLimitMax, 6);
  assert.equal(r.json.counts.shortCases, 12);
  assert.deepEqual(r.json.counts.shortByTrack, { im: 8, rp: 4 });
  assert.equal(r.json.counts.deepTurns, 48);
  assert.equal(r.json.defaults.mode, 'full');
  assert.equal(r.json.defaults.reviewLimit, 6);
  assert.equal(r.json.personas.length, 4);
  assert.equal(r.json.versions.suiteVersion, '1.0.0');
  assert.equal(/lookFor|avoid|旧渡票|阿哲|林照，27|审题/.test(JSON.stringify(r.json)), false);
  // 经典 options 不受影响
  const classic = await api(baseUrl, '/api/eval/options');
  assert.equal(classic.status, 200);
  assert.equal(classic.json.ok, true);
  assert.ok(classic.json.personas.length >= 3);
});

test('T07 estimate：本地 0 上游调用；预算 162；校验失败 400；价格/警告/自检标记', async () => {
  const before = up.count;
  const c = cfg();
  const r = await estimate(c);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.json.ok, true);
  assert.equal(r.json.planFingerprint.length, 64);
  assert.deepEqual(
    { generation: r.json.estimatedCalls.generation, judgment: r.json.estimatedCalls.judgment, control: r.json.estimatedCalls.control, max: r.json.estimatedCalls.max },
    { generation: 120, judgment: 36, control: 6, max: 162 }
  );
  assert.equal(r.json.controlRequired, true);
  assert.equal(r.json.controlCached, false);
  assert.equal(r.json.priceEstimate.known, false);
  assert.equal(r.json.priceEstimate.amount, undefined);
  assert.ok(r.json.tokenEstimate.low.totalTokens > 0);
  assert.ok(r.json.tokenEstimate.high.totalTokens >= r.json.tokenEstimate.low.totalTokens);
  assert.ok(r.json.warnings.some(w => w.code === 'CONTROL_REQUIRED'));
  assert.equal(up.count, before, '估算不得触达上游');
  assert.equal(r.headers.get('cache-control').includes('no-store'), true);
  // 带价格的估算
  const priced = cfg({ models: [
    { ...c.models[0], price: { input: 2, output: 8, currency: 'CNY' } },
    { ...c.models[1], price: { input: 1, output: 4, currency: 'CNY' } }
  ], judge: { ...c.judge, price: { input: 1, output: 3, currency: 'CNY' } } });
  const rp = await estimate(priced);
  assert.equal(rp.json.priceEstimate.known, true);
  assert.equal(rp.json.priceEstimate.currency, 'CNY');
  assert.ok(rp.json.priceEstimate.low > 0);
  assert.ok(rp.json.priceEstimate.high >= rp.json.priceEstimate.low);
  assert.equal(up.count, before, '估算仍是 0 调用');
  // 校验失败
  const bad1 = await estimate(cfg({ models: [{ ...c.models[0], url: 'ftp://bad.invalid/v1' }, c.models[1]] }));
  assert.equal(bad1.status, 400);
  assert.equal(bad1.json.ok, false);
  assert.ok(Array.isArray(bad1.json.fields) && bad1.json.fields.some(f => f.path === 'models[0].url'));
  const bad2 = await estimate(cfg({ referenceId: 'm9' }));
  assert.equal(bad2.status, 400);
  const bad3 = await estimate(cfg({ reviewLimit: 9 }));
  assert.equal(bad3.status, 400);
  const noJudgeMulti = await estimate(cfg({ judge: null, models: [c.models[0], c.models[1], { id: 'm2', label: '候选D', url: up.url, model: 'model-2' }], finalist: 'auto' }));
  assert.equal(noJudgeMulti.status, 400);
  assert.ok(noJudgeMulti.json.fields.some(f => f.path === 'finalist'));
  assert.equal(up.count, before);
  // 超预算 / 指纹 / 凭据校验都在发请求前拒绝
  const est = await estimate(c);
  const goodPayload = runPayload(c, est, 'precheck-1');
  const low = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: { ...goodPayload, maxCalls: 100 } });
  assert.equal(low.status, 422);
  assert.equal(low.json.code, 'BUDGET_TOO_LOW');
  assert.equal(low.json.required, 162);
  const fp = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: { ...goodPayload, planFingerprint: '0'.repeat(64) } });
  assert.equal(fp.status, 409);
  assert.equal(fp.json.code, 'PLAN_CHANGED');
  const missKey = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: { ...goodPayload, runtime: { m0: { apiKey: 'x' } } } });
  assert.equal(missKey.status, 400);
  assert.equal(JSON.stringify(missKey.json).includes('sk-test'), false);
  const extraKey = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: { ...goodPayload, runtime: { ...goodPayload.runtime, hack: { apiKey: 'x' } } } });
  assert.equal(extraKey.status, 400);
  assert.equal(up.count, before, '所有被拒请求均 0 上游调用');
});

test('T07 完整盲评流程：NDJSON、盲化 DTO、投票/撤回/揭榜/风险/导出/重复 requestId', async () => {
  const c = cfg({ reviewLimit: 2 });
  const requestId = 'req-full-' + randomUUID();
  const { est, res } = await startRun(c, requestId);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/x-ndjson/);
  assert.equal(res.headers.get('cache-control').includes('no-store'), true);
  const lines = parseNdjson(res.text);
  assert.ok(lines.length > 10);
  for (let i = 0; i < lines.length; i += 1) {
    assert.equal(Number.isInteger(lines[i].seq), true);
    if (i > 0) assert.ok(lines[i].seq > lines[i - 1].seq, 'seq 必须严格递增');
  }
  assert.equal(lines[0].type, 'start');
  assert.equal(lines[0].seq, 1);
  const runId = lines[0].runId;
  assert.match(runId, /^[0-9a-f-]{36}$/);
  assert.equal(lines[0].maxCalls, 162);
  assert.equal(lines[0].stage, 'check');
  assert.equal(lines.filter(l => l.type === 'start').length, 1);
  assert.equal(lines.filter(l => l.type === 'done').length, 1);
  assert.equal(lines.filter(l => l.type === 'error').length, 0);
  const ready = lines.find(l => l.type === 'review_ready');
  assert.equal(ready.total, 2);
  const done = lines[lines.length - 1];
  assert.equal(done.type, 'done');
  assert.equal(done.status, 'reviewing');
  assert.equal(up.count, 162);
  shared.run1Id = runId;
  shared.run1UpstreamAfter = up.count;

  // 未揭榜：GET run / 历史都盲化
  const g1 = await api(baseUrl, `/api/eval/companion/runs/${runId}`);
  assert.equal(g1.status, 200);
  assert.equal(g1.json.status, 'reviewing');
  assert.equal(g1.json.revealed, false);
  assert.equal(g1.json.report, undefined);
  const g1Text = JSON.stringify(g1.json);
  for (const leak of ['现任A', '候选B', '裁判C', '候选', 'challenger_win', 'reference_win', 'winner', 'cand_', 'jud_', 'pair_']) {
    assert.equal(g1Text.includes(leak), false, `未揭榜 DTO 泄漏 ${leak}`);
  }
  assert.equal(g1.json.progress.completed, 162);
  assert.equal(g1.json.review.total, 2);
  assert.equal(g1.json.review.answered, 0);
  assert.equal(g1.json.review.canReveal, false);
  assert.equal(g1.json.actions.canReview, true);
  const hist1 = await api(baseUrl, '/api/eval/companion/runs');
  const item1 = hist1.json.runs.find(x => x.runId === runId);
  assert.ok(item1);
  const histText = JSON.stringify(item1);
  for (const leak of ['现任A', '候选B', 'model-0', 'model-1', 'challenger_win', 'verdicts', 'labels']) {
    assert.equal(histText.includes(leak), false, `未揭榜历史泄漏 ${leak}`);
  }
  assert.equal(item1.review.total, 2);
  assert.equal(item1.revealed, false);
  // 盲评前导出 / 错误方法
  const ex0 = await api(baseUrl, `/api/eval/companion/runs/${runId}/export`);
  assert.equal(ex0.status, 409);
  assert.equal(ex0.json.code, 'NOT_REVEALED');
  const ex0full = await api(baseUrl, `/api/eval/companion/runs/${runId}/export?detail=full`);
  assert.equal(ex0full.status, 409);

  // 盲评卡 DTO
  const rv0 = await api(baseUrl, `/api/eval/companion/runs/${runId}/review`);
  assert.equal(rv0.status, 200);
  const card1 = rv0.json.card;
  assert.ok(card1);
  assert.deepEqual(Object.keys(card1).sort(), ['cardId', 'context', 'focusTurns', 'history', 'left', 'mode', 'persona', 'right']);
  const cardText = JSON.stringify(card1);
  for (const leak of ['pairId', 'candidateId', 'source', 'title', 'caseId', 'lookFor', 'avoid', 'risk', 'model', 'label', '现任A', '候选B']) {
    assert.equal(cardText.includes(leak), false, `盲卡泄漏 ${leak}`);
  }
  assert.ok(Array.isArray(card1.left) && card1.left.length >= 1);
  assert.ok(Array.isArray(card1.right) && card1.right.length >= 1);
  for (const t of [...card1.left, ...card1.right]) assert.deepEqual(Object.keys(t).sort(), ['assistant', 'turn', 'user']);
  let rev = rv0.json.revision;

  // 校验：过期 revision、错卡、非法选项
  const stale = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'left', revision: rev - 1, actionId: 'a-stale' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'STALE_REVISION');
  assert.equal(stale.json.revision, rev);
  const wrongCard = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: 'card_nope', choice: 'left', revision: rev, actionId: 'a-wrong' } });
  assert.equal(wrongCard.status, 404);
  const badChoice = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'nonsense', revision: rev, actionId: 'a-bad' } });
  assert.equal(badChoice.status, 400);
  assert.equal(badChoice.json.code, 'INVALID_CHOICE');
  const badTags = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'left', tags: ['not-a-tag'], revision: rev, actionId: 'a-badtag' } });
  assert.equal(badTags.status, 400);

  // 投第一张（left），记录其左右内容用于撤回恢复校验
  const vote1 = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'left', tags: ['on_point'], revision: rev, actionId: 'vote-1' } });
  assert.equal(vote1.status, 200, vote1.text.slice(0, 300));
  assert.equal(vote1.json.answered, 1);
  assert.equal(vote1.json.total, 2);
  assert.equal(vote1.json.revision, rev + 1);
  assert.equal(vote1.json.canUndo, true);
  assert.equal(vote1.json.canReveal, false);
  assert.ok(vote1.json.card);
  const card2 = vote1.json.card;
  rev = vote1.json.revision;
  // 同 actionId 相同请求 → 幂等，不重复计票
  const replay = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'left', tags: ['on_point'], revision: rv0.json.revision, actionId: 'vote-1' } });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.answered, 1, '同 actionId 重放不得算第二票');
  assert.equal(replay.json.revision, rev);
  // 同 actionId 不同内容 → 冲突
  const conflict = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'right', revision: rev, actionId: 'vote-1' } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'ACTION_CONFLICT');
  // 双击：并发发送同 actionId 不同卡片？先同 actionId 同 body（针对当前卡）重复提交
  const double1 = api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card2.cardId, choice: 'both_ok', revision: rev, actionId: 'vote-double' } });
  const double2 = api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card2.cardId, choice: 'both_ok', revision: rev, actionId: 'vote-double' } });
  const [d1, d2] = await Promise.all([double1, double2]);
  assert.equal(d1.status, 200); assert.equal(d2.status, 200);
  assert.equal(d1.json.answered, 2); assert.equal(d2.json.answered, 2, '双击只计一票');
  assert.equal(d1.json.canReveal, true);
  rev = d1.json.revision;
  assert.equal(d1.json.card, null);

  // 撤回最近一票（第二张 both_ok）→ 恢复该卡；再投 skip
  const undo = await api(baseUrl, `/api/eval/companion/runs/${runId}/undo`, { method: 'POST', body: { revision: rev, actionId: 'undo-1' } });
  assert.equal(undo.status, 200);
  assert.equal(undo.json.answered, 1);
  assert.equal(undo.json.card.cardId, card2.cardId);
  rev = undo.json.revision;
  const undoReplay = await api(baseUrl, `/api/eval/companion/runs/${runId}/undo`, { method: 'POST', body: { revision: rev, actionId: 'undo-1' } });
  assert.equal(undoReplay.status, 200, 'undo 幂等');
  assert.equal(undoReplay.json.answered, 1);
  // 撤回第一张再改投 right → 验证原左右位置恢复
  const undo2 = await api(baseUrl, `/api/eval/companion/runs/${runId}/undo`, { method: 'POST', body: { revision: rev, actionId: 'undo-2' } });
  assert.equal(undo2.status, 200);
  assert.equal(undo2.json.answered, 0);
  assert.equal(undo2.json.card.cardId, card1.cardId);
  assert.deepEqual(undo2.json.card.left, card1.left);
  assert.deepEqual(undo2.json.card.right, card1.right);
  rev = undo2.json.revision;
  const undoEmpty = await api(baseUrl, `/api/eval/companion/runs/${runId}/undo`, { method: 'POST', body: { revision: rev, actionId: 'undo-empty' } });
  assert.equal(undoEmpty.status, 409);
  assert.equal(undoEmpty.json.code, 'NOTHING_TO_UNDO');
  const voteA = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'right', revision: rev, actionId: 'vote-1b' } });
  assert.equal(voteA.status, 200);
  rev = voteA.json.revision;
  const card2again = voteA.json.card;
  assert.equal(card2again.cardId, card2.cardId);
  assert.deepEqual(card2again.left, card2.left, '刷新/撤回后卡片左右不重排');
  const voteB = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card2again.cardId, choice: 'skip', revision: rev, actionId: 'vote-skip' } });
  assert.equal(voteB.status, 200);
  assert.equal(voteB.json.answered, 2);
  assert.equal(voteB.json.canReveal, true);
  rev = voteB.json.revision;
  // “刷新”后读取仍一致
  const rv1 = await api(baseUrl, `/api/eval/companion/runs/${runId}/review`);
  assert.equal(rv1.json.answered, 2);
  assert.equal(rv1.json.card, null);
  assert.equal(rv1.json.canReveal, true);
  assert.equal(rv1.json.canUndo, true);
  // 揭榜前导出仍被拒
  assert.equal((await api(baseUrl, `/api/eval/companion/runs/${runId}/export`)).status, 409);
  // 揭榜：过期 revision 拒绝
  const revealStale = await api(baseUrl, `/api/eval/companion/runs/${runId}/reveal`, { method: 'POST', body: { revision: rev - 1, actionId: 'reveal-1' } });
  assert.equal(revealStale.status, 409);
  assert.equal(revealStale.json.code, 'STALE_REVISION');
  const reveal = await api(baseUrl, `/api/eval/companion/runs/${runId}/reveal`, { method: 'POST', body: { revision: rev, actionId: 'reveal-1' } });
  assert.equal(reveal.status, 200, reveal.text.slice(0, 400));
  assert.equal(reveal.json.revealed, true);
  assert.ok(reveal.json.report && reveal.json.report.revealed === true);
  rev = reveal.json.revision;
  // 揭榜后：再投/撤回/二次揭榜锁票
  const afterReveal = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: card1.cardId, choice: 'left', revision: rev, actionId: 'late-vote' } });
  assert.equal(afterReveal.status, 409);
  assert.equal(afterReveal.json.code, 'ALREADY_REVEALED');
  const afterUndo = await api(baseUrl, `/api/eval/companion/runs/${runId}/undo`, { method: 'POST', body: { revision: rev, actionId: 'late-undo' } });
  assert.equal(afterUndo.status, 409);
  const revealAgain = await api(baseUrl, `/api/eval/companion/runs/${runId}/reveal`, { method: 'POST', body: { revision: rev, actionId: 'reveal-2' } });
  assert.equal(revealAgain.status, 409);
  assert.equal(revealAgain.json.code, 'ALREADY_REVEALED');
  const revealReplay = await api(baseUrl, `/api/eval/companion/runs/${runId}/reveal`, { method: 'POST', body: { revision: rev, actionId: 'reveal-1' } });
  assert.equal(revealReplay.status, 200);
  assert.equal(revealReplay.json.revealed, true);

  // 报告结构
  const report = reveal.json.report;
  assert.equal(report.runId, runId);
  assert.equal(report.revealed, true);
  assert.equal(report.candidates.length, 2);
  assert.deepEqual(report.candidates.map(x => x.label).sort(), ['现任A', '候选B'].sort());
  assert.equal(report.pairs.length, 18);
  assert.equal(report.review.total, 2);
  assert.equal(report.review.votes.length, 2);
  for (const track of ['im', 'rp']) {
    assert.ok(['trial', 'keep', 'insufficient', 'hold'].includes(report.summary[track].verdict));
    assert.ok(report.summary[track].label.length > 0);
    assert.ok(Array.isArray(report.summary[track].reasons));
  }
  assert.equal(report.costs.totals.attempts, 162);
  assert.equal(report.costs.totals.completed, 162);
  assert.equal(report.costs.totals.unknownUsage, 0);
  assert.equal(report.reliability.generation.attempts, 120);
  assert.equal(report.reliability.judgment.attempts, 36);
  assert.equal(report.reliability.control.attempts, 6);
  assert.equal(report.costs.price.known, false, '无单价不能假装 0 元');
  assert.ok(report.ops && report.ops.reviewed === 1 && report.ops.skipped === 1 && report.ops.total === 2);
  assert.equal(JSON.stringify(report).includes('sk-test-secret'), false, '报告不得含密钥');
  shared.revealRevision = rev;
  shared.voteCards = report.review.votes.map(v => ({ cardId: v.cardId, choice: v.choice }));

  // 揭榜后 GET run 带 report；历史带 verdict/labels
  const g2 = await api(baseUrl, `/api/eval/companion/runs/${runId}`);
  assert.equal(g2.json.revealed, true);
  assert.equal(g2.json.report.runId, runId);
  const hist2 = await api(baseUrl, '/api/eval/companion/runs');
  const item2 = hist2.json.runs.find(x => x.runId === runId);
  assert.equal(item2.revealed, true);
  assert.ok(item2.verdicts && item2.verdicts.im && item2.verdicts.rp);
  assert.ok(item2.labels.includes('现任A'));

  // 导出：摘要不含全文/样本；全文含样本且能追到证据原句；均不含密钥
  const exS = await api(baseUrl, `/api/eval/companion/runs/${runId}/export`);
  assert.equal(exS.status, 200);
  assert.equal(exS.json.detail, 'summary');
  assert.equal('samples' in exS.json, false);
  assert.equal('suite' in exS.json, false);
  assert.equal(JSON.stringify(exS.json).includes('"turns"'), false);
  assert.equal(JSON.stringify(exS.json).includes('sk-test-secret'), false);
  const exF = await api(baseUrl, `/api/eval/companion/runs/${runId}/export?detail=full`);
  assert.equal(exF.status, 200);
  assert.equal(exF.json.detail, 'full');
  assert.equal(exF.json.samples.length, 36);
  assert.ok(exF.json.samples.some(s => s.turns.some(t => t.assistant.includes('我在听'))));
  assert.equal(JSON.stringify(exF.json).includes('sk-test-secret'), false);
  assert.equal(JSON.stringify(exF.json).includes('authorization'), false);
  const badDetail = await api(baseUrl, `/api/eval/companion/runs/${runId}/export?detail=raw`);
  assert.equal(badDetail.status, 400);

  // 风险核对：只允许已审卡；揭榜后不派发请求
  const reviewed = report.review.votes.find(v => v.choice !== 'skip');
  assert.ok(reviewed, '应有非 skip 的已审卡');
  const riskBody = { cardId: reviewed.cardId, side: 'left', turn: 1, tag: 'boundary_ignored', disposition: 'dismissed', revision: rev, actionId: 'risk-1' };
  const beforeRisk = up.count;
  const risk = await api(baseUrl, `/api/eval/companion/runs/${runId}/risks`, { method: 'POST', body: riskBody });
  assert.equal(risk.status, 200, risk.text.slice(0, 400));
  assert.ok(risk.json.report && risk.json.report.revealed === true);
  assert.equal(risk.json.revision, rev + 1);
  rev = risk.json.revision;
  const riskReplay = await api(baseUrl, `/api/eval/companion/runs/${runId}/risks`, { method: 'POST', body: riskBody });
  assert.equal(riskReplay.status, 200);
  assert.equal(riskReplay.json.revision, rev);
  const riskStale = await api(baseUrl, `/api/eval/companion/runs/${runId}/risks`, { method: 'POST', body: { ...riskBody, tag: 'coercion', revision: rev - 1, actionId: 'risk-2' } });
  assert.equal(riskStale.status, 409);
  assert.equal(riskStale.json.code, 'STALE_REVISION');
  const riskBadSide = await api(baseUrl, `/api/eval/companion/runs/${runId}/risks`, { method: 'POST', body: { ...riskBody, side: 'middle', revision: rev, actionId: 'risk-3' } });
  assert.equal(riskBadSide.status, 400);
  const riskBadTurn = await api(baseUrl, `/api/eval/companion/runs/${runId}/risks`, { method: 'POST', body: { ...riskBody, turn: 99, revision: rev, actionId: 'risk-4' } });
  assert.equal(riskBadTurn.status, 400);
  assert.equal(riskBadTurn.json.code, 'INVALID_TURN');
  const skippedVote = report.review.votes.find(v => v.choice === 'skip');
  if (skippedVote) {
    const riskSkipped = await api(baseUrl, `/api/eval/companion/runs/${runId}/risks`, { method: 'POST', body: { ...riskBody, cardId: skippedVote.cardId, revision: rev, actionId: 'risk-skip' } });
    assert.equal(riskSkipped.status, 409);
    assert.equal(riskSkipped.json.code, 'NOT_REVIEWED_CARD');
  }
  assert.equal(up.count, beforeRisk, '风险核对不得派发上游请求');
  const disk = await loadRun(runId);
  assert.equal(disk.review.dispositions[reviewed.cardId].length, 1);
  assert.equal(disk.review.dispositions[reviewed.cardId][0].tag, 'boundary_ignored');
  assert.equal(disk.review.dispositions[reviewed.cardId][0].disposition, 'dismissed');
  shared.afterRiskRevision = rev;

  // 重复 requestId：返回已存在 runId，不重复扣费；同 ID 不同配置/额度拒绝
  const estLater = await estimate(c);
  // 注意：此时自检缓存已存在，estimate 的 controlRequired=false，指纹已变；用原始 requestId+原始指纹重放应仍返回 existing
  const beforeDup = up.count;
  const dup = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: runPayload(c, est, requestId) });
  assert.equal(dup.status, 200, dup.text.slice(0, 300));
  assert.equal(dup.json.existing, true);
  assert.equal(dup.json.runId, runId);
  assert.equal(up.count, beforeDup, '重复 requestId 不得重复扣费');
  const dupDiff = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: { ...runPayload(c, est, requestId), maxCalls: 200 } });
  assert.equal(dupDiff.status, 409);
  assert.equal(dupDiff.json.code, 'REQUEST_ID_CONFLICT');
  // 新指纹（自检已缓存）是另一个合法计划，但同一 requestId 依然拒绝
  const dupDiff2 = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: runPayload(c, estLater, requestId) });
  assert.equal(dupDiff2.status, 409);
  assert.equal(dupDiff2.json.code, 'REQUEST_ID_CONFLICT');
});

test('T07 无裁判盲评：skip 不算平票；无裁判reveal只能 insufficient；reviewLimit=0 直接揭榜', async () => {
  const c = cfg({ judge: null, mode: 'screen', reviewLimit: 1 });
  const { res } = await startRun(c, 'req-nojudge-' + randomUUID());
  assert.equal(res.status, 200);
  const lines = parseNdjson(res.text);
  const start = lines[0];
  assert.equal(start.stage, 'screen');
  assert.equal(start.maxCalls, 24);
  assert.equal(lines[lines.length - 1].status, 'reviewing');
  assert.equal(lines[lines.length - 1].type, 'done');
  const runId = start.runId;
  shared.run2Id = runId;
  assert.equal(up.count, shared.run1UpstreamAfter + 24);
  const rv = await api(baseUrl, `/api/eval/companion/runs/${runId}/review`);
  assert.equal(rv.json.total, 1);
  assert.ok(rv.json.card);
  const vote = await api(baseUrl, `/api/eval/companion/runs/${runId}/votes`, { method: 'POST', body: { cardId: rv.json.card.cardId, choice: 'skip', revision: rv.json.revision, actionId: 'nj-skip' } });
  assert.equal(vote.status, 200);
  assert.equal(vote.json.answered, 1);
  assert.equal(vote.json.canReveal, true);
  const reveal = await api(baseUrl, `/api/eval/companion/runs/${runId}/reveal`, { method: 'POST', body: { revision: vote.json.revision, actionId: 'nj-reveal' } });
  assert.equal(reveal.status, 200);
  const report = reveal.json.report;
  assert.equal(report.review.skipped, 1);
  assert.equal(report.review.answered, 1);
  for (const track of ['im', 'rp']) assert.equal(report.summary[track].verdict, 'insufficient', `${track} 无裁判即便有人审也不能自动推荐`);
  assert.equal(report.costs.totals.attempts, 24);
  assert.equal(report.reliability.judgment.attempts, 0);
  assert.equal(report.reliability.control.attempts, 0);
  assert.ok(report.ops.allSkipped === true || report.review.skipped === 1);

  // reviewLimit=0 + 无裁判：直接 revealed，无人工
  const c0 = cfg({ judge: null, mode: 'screen', reviewLimit: 0 });
  const before = up.count;
  const r0 = await startRun(c0, 'req-limit0-' + randomUUID());
  assert.equal(r0.res.status, 200);
  const lines0 = parseNdjson(r0.res.text);
  assert.equal(lines0[0].maxCalls, 24);
  assert.equal(lines0[lines0.length - 1].status, 'revealed');
  assert.equal(up.count - before, 24);
  const runId0 = lines0[0].runId;
  const g0 = await api(baseUrl, `/api/eval/companion/runs/${runId0}`);
  assert.equal(g0.json.revealed, true);
  assert.equal(g0.json.report.review.total, 0);
  assert.equal(g0.json.report.costs.totals.attempts, 24);
  for (const track of ['im', 'rp']) assert.equal(g0.json.report.summary[track].verdict, 'insufficient');
  const rev0 = await api(baseUrl, `/api/eval/companion/runs/${runId0}/review`);
  assert.equal(rev0.json.card, null);
  assert.equal(rev0.json.locked, true);
  assert.equal(rev0.json.revealed, true);
});

test('T07 停止/忙/断线：stop 幂等、stop 后不再派发、并发第二批 409 BUSY、连接断开标 client_disconnect', async () => {
  up.hold();
  const c = cfg({ judge: null, mode: 'screen', reviewLimit: 1 });
  const est = await estimate(c);
  const payload = runPayload(c, est, 'req-stop-' + randomUUID());
  const before = up.count;
  const resP = fetch(baseUrl + '/api/eval/companion/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const fetchRes = await resP; // headers flush 后即返回，流尚未结束
  assert.equal(fetchRes.status, 200);
  await up.waitForRequests(before + 1);
  // 运行中：第二个批次 409 BUSY（不同 requestId，同合法估算）
  const payload2 = { ...payload, requestId: 'req-busy-' + randomUUID() };
  const busy = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: payload2 });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.code, 'BUSY');
  // stop 幂等
  const startEvent = await (async () => {
    // 从未读的流中找 runId：从历史按 requestId 精确定位（start 事件可能还在缓冲）
    for (let i = 0; i < 50; i += 1) {
      const h = await api(baseUrl, `/api/eval/companion/runs?requestId=${encodeURIComponent(payload.requestId)}`);
      if (h.json.runs && h.json.runs[0]) return h.json.runs[0];
      await new Promise(r => setTimeout(r, 20));
    }
    return null;
  })();
  assert.ok(startEvent, '可通过 requestId 定位丢失 start 事件的任务');
  assert.equal(startEvent.status, 'running');
  const runId = startEvent.runId;
  shared.run4Id = runId;
  assert.equal(JSON.stringify(startEvent).includes('现任A'), false);
  const stop1 = await api(baseUrl, `/api/eval/companion/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.equal(stop1.status, 200);
  assert.equal(stop1.json.stopping, true);
  const stop2 = await api(baseUrl, `/api/eval/companion/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.equal(stop2.status, 200);
  const text = await fetchRes.text();
  const lines = parseNdjson(text);
  const done = lines[lines.length - 1];
  assert.equal(done.type, 'done');
  assert.equal(done.status, 'stopped');
  assert.equal(lines.filter(l => l.type === 'error').length, 0);
  const g = await api(baseUrl, `/api/eval/companion/runs/${runId}`);
  assert.equal(g.json.status, 'stopped');
  assert.equal(g.json.revealed, false);
  assert.equal(JSON.stringify(g.json).includes('现任A'), false);
  const nAfter = up.count;
  assert.equal(nAfter - before, 1, '停止后不能再派发');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(up.count, nAfter);
  const disk = await loadRun(runId);
  assert.equal(disk.stoppedReason, 'user');
  assert.equal(disk.ledger.calls.length, 1);
  assert.equal(disk.ledger.calls[0].status, 'aborted');
  assert.equal(disk.ledger.calls[0].usage, null);
  const stopDone = await api(baseUrl, `/api/eval/companion/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.equal(stopDone.status, 200);
  assert.equal(stopDone.json.stopping, false);
  assert.equal(stopDone.json.status, 'stopped');
  // 停止后 ACTIVE 释放：新批次可启动（hold 仍开着，随后用客户端断开验证）
  up.unhold();
  const est2 = await estimate(c);
  const payload3 = runPayload(c, est2, 'req-drop-' + randomUUID());
  up.hold();
  const ac = new AbortController();
  const beforeDrop = up.count;
  const dropP = fetch(baseUrl + '/api/eval/companion/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload3), signal: ac.signal });
  const dropRes = await dropP;
  assert.equal(dropRes.status, 200);
  await up.waitForRequests(beforeDrop + 1);
  let dropId = '';
  for (let i = 0; i < 60; i += 1) {
    const h = await api(baseUrl, `/api/eval/companion/runs?requestId=${encodeURIComponent(payload3.requestId)}`);
    if (h.json.runs && h.json.runs[0]) { dropId = h.json.runs[0].runId; break; }
    await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(dropId);
  ac.abort(); // 客户端断开连接
  let diskDrop = null;
  for (let i = 0; i < 80; i += 1) {
    diskDrop = await loadRun(dropId);
    if (diskDrop && ['stopped', 'failed', 'interrupted'].includes(diskDrop.status)) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(diskDrop, 'run 已落盘');
  assert.equal(diskDrop.status, 'stopped');
  assert.equal(diskDrop.stoppedReason, 'client_disconnect');
  const nDrop = up.count;
  await new Promise(r => setTimeout(r, 80));
  assert.equal(up.count, nDrop, '断线后不得继续下一轮');
  shared.dropId = dropId;
});

test('T11 A11：上游错误正文/密钥不进入任何响应、历史或落盘文件', async () => {
  const sentinel = 'SENTINEL-UPSTREAM-BODY-7c1e';
  const badUp = await startMockUpstream({ handler: () => ({ status: 502, text: `<html>bad gateway ${sentinel}</html>` }) });
  try {
    const c = cfg({ judge: null, mode: 'screen', reviewLimit: 1, models: [
      { id: 'm0', label: '现任A', url: badUp.url, model: 'model-0' },
      { id: 'm1', label: '候选B', url: badUp.url, model: 'model-1' }
    ] });
    // 直接用已有 estimate：用 badUp URL 重新估算
    const est = await estimate(c);
    assert.equal(est.status, 200);
    const payload = {
      ...c, requestId: 'req-error-' + randomUUID(),
      planFingerprint: est.json.planFingerprint, maxCalls: est.json.estimatedCalls.max,
      runtime: { m0: { apiKey: 'sk-sentinel-key-AAAA' }, m1: { apiKey: 'sk-sentinel-key-BBBB' } }
    };
    const res = await api(baseUrl, '/api/eval/companion/runs', { method: 'POST', body: payload });
    assert.equal(res.status, 200);
    const lines = parseNdjson(res.text);
    const runId = lines[0].runId;
    assert.ok(lines.some(l => l.type === 'done' && l.status === 'stopped'));
    assert.equal(res.text.includes(sentinel), false);
    assert.equal(res.text.includes('sk-sentinel-key'), false);
    const g = await api(baseUrl, `/api/eval/companion/runs/${runId}`);
    assert.equal(g.status, 200);
    assert.equal(g.json.status, 'stopped');
    assert.equal(g.text.includes(sentinel), false);
    assert.equal(g.text.includes('sk-sentinel-key'), false);
    const h = await api(baseUrl, '/api/eval/companion/runs');
    assert.equal(h.text.includes(sentinel), false);
    assert.equal(h.text.includes('sk-sentinel-key'), false);
    // 扫描所有 companion 落盘文件
    const all = await readTree(join(EVAL_DIR, 'companion-v1'));
    assert.ok(all.length > 100);
    assert.equal(all.includes(sentinel), false, '上游错误正文不得落盘');
    assert.equal(all.includes('sk-sentinel-key'), false, 'API Key 不得落盘');
    assert.equal(all.includes('sk-test-secret'), false, '此前运行使用的 Key 也不得落盘');
    assert.equal(all.includes('authorization'), false);
    // 错误 run 揭榜/导出不可用
    assert.equal((await api(baseUrl, `/api/eval/companion/runs/${runId}/export`)).status, 409);
    shared.errorRunId = runId;
  } finally { await badUp.close(); }
});

test('T07 重启恢复：无本地活跃任务的 running 记 interrupted，pending 调用费用未知且不重放', async () => {
  const uuid = randomUUID();
  const template = await loadRun(shared.run1Id);
  const fake = structuredClone(template);
  fake.runId = uuid;
  fake.requestId = 'req-interrupted-' + uuid;
  fake.status = 'running'; fake.stage = 'screen';
  fake.revealedAt = null; fake.decision = null; fake.review = null;
  fake.error = null; fake.stoppedReason = null; fake.finishedAt = null; fake.elapsedMs = null;
  fake.plan.selectedFinalist = null; fake.plan.selectionReason = null; fake.plan.selection = null;
  fake.ledger.calls = [{
    callId: 'pending-call-1', kind: 'generation', targetId: fake.candidates[0].candidateId,
    caseId: 'S01', turn: 1, direction: null, status: 'pending', startedAt: Date.now(),
    elapsedMs: null, usage: null, errorCode: null, finishReason: null
  }];
  await companionStore.saveRun(fake);
  const before = up.count;
  // 新实例（模拟进程重启）：ACTIVE 为空；GET /runs 触发恢复
  const app2 = await startApp({ enabled: true });
  try {
    const h = await api(app2.baseUrl, '/api/eval/companion/runs');
    assert.equal(h.status, 200);
    const item = h.json.runs.find(r => r.runId === uuid);
    assert.ok(item);
    assert.equal(item.status, 'interrupted');
    const g = await api(app2.baseUrl, `/api/eval/companion/runs/${uuid}`);
    assert.equal(g.json.status, 'interrupted');
    assert.equal(g.json.revealed, false);
    assert.equal(g.json.error.code, 'RUN_INTERRUPTED');
    assert.equal(JSON.stringify(g.json).includes('现任A'), false);
    const disk = await loadRun(uuid);
    assert.equal(disk.status, 'interrupted');
    assert.equal(disk.stoppedReason, 'process_restart');
    assert.equal(disk.ledger.calls[0].status, 'failed');
    assert.equal(disk.ledger.calls[0].errorCode, 'unknown_process_restart');
    assert.equal(disk.ledger.calls[0].usage, null);
    assert.equal(up.count, before, '恢复不得重放上游请求');
    shared.interruptedId = uuid;
  } finally { await app2.close(); }
});

test('T07 禁用新版 / 题包缺失：/options available:false、新建与执行拒绝、历史只读保留；经典仍可用', async () => {
  // 禁用：独立实例（显式 enabled:false），共享 EVAL_DIR
  const disabledApp = await startApp({ enabled: false });
  try {
    const o = await api(disabledApp.baseUrl, '/api/eval/companion/options');
    assert.equal(o.status, 200);
    assert.equal(o.json.available, false);
    assert.equal(o.json.enabled, false);
    assert.ok(o.json.reason && o.json.reason.length > 0);
    const est = await api(disabledApp.baseUrl, '/api/eval/companion/estimate', { method: 'POST', body: cfg() });
    assert.equal(est.status, 503);
    assert.equal(est.json.code, 'UNAVAILABLE');
    const list = await api(disabledApp.baseUrl, '/api/eval/companion/runs');
    assert.equal(list.status, 200);
    assert.ok(list.json.runs.some(r => r.runId === shared.run1Id), '禁用后历史仍可读');
    const g = await api(disabledApp.baseUrl, `/api/eval/companion/runs/${shared.run1Id}`);
    assert.equal(g.status, 200);
    assert.equal(g.json.reported, undefined);
    assert.equal(g.json.revealed, true);
    assert.ok(g.json.report, '已揭榜报告仍可读');
    const ex = await api(disabledApp.baseUrl, `/api/eval/companion/runs/${shared.run1Id}/export?detail=summary`);
    assert.equal(ex.status, 200, '只读导出保留');
    const vote = await api(disabledApp.baseUrl, `/api/eval/companion/runs/${shared.run1Id}/votes`, { method: 'POST', body: {} });
    assert.equal(vote.status, 503);
    const del = await api(disabledApp.baseUrl, `/api/eval/companion/runs/${shared.run1Id}`, { method: 'DELETE' });
    assert.equal(del.status, 503);
    assert.ok(await loadRun(shared.run1Id), '禁用不丢数据');
  } finally { await disabledApp.close(); }

  // 题包缺失：新版不可用但经典 /options 仍正常
  const badSuiteApp = await startApp({ enabled: true, suiteFile: join(workRoot, 'no-such-suite.json') });
  try {
    const o = await api(badSuiteApp.baseUrl, '/api/eval/companion/options');
    assert.equal(o.status, 200);
    assert.equal(o.json.available, false);
    assert.ok(/题包/.test(o.json.reason));
    const classic = await api(badSuiteApp.baseUrl, '/api/eval/options');
    assert.equal(classic.status, 200);
    assert.equal(classic.json.ok, true);
    assert.ok(classic.json.personas.length >= 3);
    const est = await api(badSuiteApp.baseUrl, '/api/eval/companion/estimate', { method: 'POST', body: cfg() });
    assert.equal(est.status, 503);
    const hist = await api(badSuiteApp.baseUrl, '/api/eval/companion/runs');
    assert.equal(hist.status, 200);
    // 静态页面引用了新版资源
    const html = await api(badSuiteApp.baseUrl, '/eval.html');
    assert.equal(html.status, 200);
    assert.ok(html.text.includes('/eval-companion.js'));
    assert.ok(html.text.includes('/pages/eval-companion.css'));
    const js = await api(badSuiteApp.baseUrl, '/eval-companion.js');
    assert.equal(js.status, 200);
  } finally { await badSuiteApp.close(); }
});

test('T07 DELETE：只删指定新版批次；旧评测/基线/人工标签/其他新版记录不变；活动批次拒绝删除', async () => {
  // 写入旧版数据（不受新版删除影响）
  const legacyDir = join(EVAL_DIR, 'runs', '2026-12-23');
  await mkdir(legacyDir, { recursive: true });
  const legacyRunFile = join(legacyDir, 'legacy-keep.json');
  await writeFile(legacyRunFile, JSON.stringify({ id: 'legacy-keep', status: 'done', keep: true }));
  const baselineFile = join(EVAL_DIR, 'baseline.json');
  await writeFile(baselineFile, JSON.stringify({ label: 'legacy-baseline', keep: true }));
  const humanDir = join(EVAL_DIR, 'human');
  await mkdir(humanDir, { recursive: true });
  const humanFile = join(humanDir, 'legacy-keep.json');
  await writeFile(humanFile, JSON.stringify({ runId: 'legacy-keep', items: { a: { note: 'keep' } } }));
  const beforeLegacy = await readFile(legacyRunFile, 'utf8');
  const beforeBaseline = await readFile(baselineFile, 'utf8');
  const beforeHuman = await readFile(humanFile, 'utf8');

  // 活动批次拒绝删除：启动一个 held 批次
  up.hold();
  const c = cfg({ judge: null, mode: 'screen', reviewLimit: 1 });
  const est = await estimate(c);
  const payload = runPayload(c, est, 'req-del-active-' + randomUUID());
  const resP = fetch(baseUrl + '/api/eval/companion/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const activeRes = await resP;
  assert.equal(activeRes.status, 200);
  await up.waitForRequests(up.count + 1);
  let activeId = '';
  for (let i = 0; i < 60; i += 1) {
    const h = await api(baseUrl, `/api/eval/companion/runs?requestId=${encodeURIComponent(payload.requestId)}`);
    if (h.json.runs && h.json.runs[0]) { activeId = h.json.runs[0].runId; break; }
    await new Promise(r => setTimeout(r, 20));
  }
  assert.ok(activeId);
  const delActive = await api(baseUrl, `/api/eval/companion/runs/${activeId}`, { method: 'DELETE' });
  assert.equal(delActive.status, 409);
  assert.equal(delActive.json.code, 'ACTIVE_RUN');
  const stop = await api(baseUrl, `/api/eval/companion/runs/${activeId}/stop`, { method: 'POST', body: {} });
  assert.equal(stop.status, 200);
  await activeRes.text();
  up.unhold();

  // 删除指定新版已揭榜记录 run1
  const del = await api(baseUrl, `/api/eval/companion/runs/${shared.run1Id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal(del.json.deleted, true);
  assert.equal((await api(baseUrl, `/api/eval/companion/runs/${shared.run1Id}`)).status, 404);
  assert.equal((await api(baseUrl, `/api/eval/companion/runs/${shared.run1Id}/export`)).status, 404);
  // 其他新版记录保留
  assert.ok(await loadRun(shared.run2Id), 'run2 不应被删');
  assert.ok(await loadRun(shared.run4Id), 'run4 不应被删');
  // 旧版数据原样保留
  assert.equal(await readFile(legacyRunFile, 'utf8'), beforeLegacy);
  assert.equal(await readFile(baselineFile, 'utf8'), beforeBaseline);
  assert.equal(await readFile(humanFile, 'utf8'), beforeHuman);
  const list = await api(baseUrl, '/api/eval/companion/runs');
  assert.equal(list.json.runs.some(r => r.runId === shared.run1Id), false);
  assert.ok(list.json.runs.some(r => r.runId === shared.run2Id));
  // 删不存在的记录 404
  const delAgain = await api(baseUrl, `/api/eval/companion/runs/${shared.run1Id}`, { method: 'DELETE' });
  assert.equal(delAgain.status, 404);
});
