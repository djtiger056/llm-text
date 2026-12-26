import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockUpstream } from './helpers/companion-upstream.mjs';

const base = tmpdir();
const workRoot = await mkdtemp(join(base, '01llmtext-companion-eval-t03-'));
process.env.EVAL_DIR = join(workRoot, 'eval');
process.env.TEMP = process.env.TMP = process.env.TMPDIR = workRoot;
process.env.LOG_DIR = join(workRoot, 'logs');
process.env.MONITOR_DATA_DIR = join(workRoot, 'monitor');
process.env.NODE_DISABLE_COMPILE_CACHE = '1';
await mkdir(join(workRoot, 'logs'), { recursive: true });
await mkdir(join(workRoot, 'monitor'), { recursive: true });

const { loadSuite } = await import('../eval/companion/suite.js');
const { buildPlan } = await import('../eval/companion/plan.js');
const { createRunRecord, runCompanion, CompanionRunError } = await import('../eval/companion/runner.js');
const { companionStore, loadValidCheck } = await import('../eval/companion/store.js');
const { callModel } = await import('../eval/companion/transport.js');
const { createCompanionResponder } = await import('./helpers/companion-mock.mjs');
const { cardDto, getCurrentCard, reviewState } = await import('../eval/companion/review.js');
const { buildSummaries } = await import('../eval/companion/decision.js');

const loaded = loadSuite();
const suite = loaded.suite;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

after(async () => {
  // 只清理本轮 mkdtemp 目录（位于可信临时根下，名字含固定前缀）
  if (workRoot.startsWith(base) && /01llmtext-companion-eval-t03-[A-Za-z0-9]+$/.test(workRoot)) {
    await rm(workRoot, { recursive: true, force: true });
  }
});

function requestBody(url, opts = {}) {
  const n = opts.n || 2;
  return {
    suiteId: 'companion-v1',
    mode: opts.mode || 'full',
    priority: opts.priority || 'im',
    referenceId: 'm0',
    finalist: opts.finalist || 'auto',
    models: Array.from({ length: n }, (_, i) => ({ id: 'm' + i, label: '模型' + i, url, model: 'model-' + i })),
    judge: opts.judge === false ? null : { id: 'j0', label: '裁判', url, model: 'judge-x' },
    settings: { temperature: 0.8, maxTokens: 400 },
    reviewLimit: opts.reviewLimit === undefined ? 6 : opts.reviewLimit
  };
}

let seqCounter = 0;
async function makeScenario(opts = {}) {
  const n = opts.n || 2;
  const defaultRoles = {};
  for (let i = 0; i < n; i += 1) defaultRoles['model-' + i] = i === 0 ? 'reference' : 'challenger';
  const responder = createCompanionResponder({
    prefer: opts.prefer === undefined ? 'challenger' : opts.prefer,
    roleByModel: opts.roleByModel || defaultRoles,
    tagByModel: opts.tagByModel,
    controlPrefer: opts.controlPrefer,
    usage: opts.usage,
    ...(opts.responderOptions || {})
  });
  const up = await startMockUpstream({ handler: opts.handler || responder.handler, hold: !!opts.hold, usage: opts.upstreamUsage });
  const body = requestBody(up.url, opts);
  const hasJudge = !!body.judge;
  const controlRequired = opts.controlRequired === undefined ? hasJudge : opts.controlRequired;
  const built = buildPlan(body, { suite, controlRequired, controlCached: opts.controlCached === undefined ? !controlRequired && hasJudge : opts.controlCached });
  if (!built.ok) { await up.close(); throw new Error(JSON.stringify(built.errors)); }
  const seed = opts.seed || `seed-${++seqCounter}`;
  const run = createRunRecord({
    config: built.config, plan: built.plan, suite,
    requestId: `req-${Date.now()}-${seqCounter}`, maxCalls: built.plan.estimatedCalls.max, seed,
    now: Date.now()
  });
  const secrets = {};
  for (const m of built.config.models) {
    const cand = run.candidates.find(c => c.alias === m.alias);
    secrets[cand.candidateId] = { url: m.url, apiKey: 'sk-test' };
  }
  if (built.config.judge) secrets[run.judge.judgeId] = { url: built.config.judge.url, apiKey: 'sk-test' };
  const state = { events: [], error: null, done: false };
  async function execute(extra = {}) {
    try {
      await runCompanion(run, {
        emit: (e) => state.events.push(e),
        transport: extra.transport || callModel,
        store: extra.store || companionStore,
        secrets,
        signal: extra.signal || null,
        now: () => Date.now(),
        timeouts: { generation: 5000, judgment: 5000, ...(extra.timeouts || {}) }
      });
    } catch (e) { state.error = e; }
    state.done = true;
    return run;
  }
  return { up, run, built, responder, secrets, state, execute, body, controlRequired };
}

const genCalls = (up) => up.calls.filter(c => {
  const sys = c.body && c.body.messages && c.body.messages[0] && c.body.messages[0].content || '';
  return !sys.includes('候选 A') && !sys.includes('评审任务') && !(c.body.messages[1] && String(c.body.messages[1].content).includes('【评审任务】'));
});

test('两模型完整流程：先自检再快筛→直接复选→整理盲评；162 调用/18 对/6 卡', async () => {
  const sc = await makeScenario({ n: 2, mode: 'full', judge: true, seed: 'seed-full-2' });
  try {
    await sc.execute();
    const { run, up, state } = sc;
    assert.equal(state.error, null, String(state.error && state.error.stack));
    assert.equal(run.status, 'reviewing');
    assert.equal(run.stage, 'reviewing');
    assert.equal(run.stoppedReason, null);
    // 自检 6 + 生成 120 + 裁判 36
    const kinds = run.ledger.calls.reduce((a, c) => { a[c.kind] = (a[c.kind] || 0) + 1; return a; }, {});
    assert.deepEqual(kinds, { control: 6, generation: 120, judgment: 36 });
    assert.equal(run.ledger.calls.length, 162);
    assert.equal(up.count, 162, '假上游收到的请求数必须与台账一致');
    assert.equal(up.count, run.plan.maxCalls);
    assert.ok(run.ledger.calls.every(c => c.status === 'completed'));
    assert.ok(run.ledger.calls.every(c => c.usage && c.usage.total_tokens > 0));
    assert.equal(run.control.status, 'passed');
    assert.equal(run.control.attempted, 6);
    // 复选对象：仅 1 个挑战者 → 直接复选，不看快筛脸色
    const ref = run.candidates.find(c => c.role === 'reference');
    const ch = run.candidates.find(c => c.role === 'challenger');
    assert.equal(run.plan.selectedFinalist, ch.candidateId);
    assert.equal(run.plan.selectionReason.code, 'single_challenger');
    assert.equal(run.samples.length, 36);
    assert.equal(run.samples.filter(s => s.stage === 'screen').length, 24);
    assert.equal(run.samples.filter(s => s.stage === 'deep').length, 12);
    assert.equal(run.pairs.length, 18);
    assert.equal(run.pairs.filter(p => p.stage === 'screen').length, 12);
    assert.equal(run.pairs.filter(p => p.stage === 'deep').length, 6);
    for (const p of run.pairs) {
      assert.equal(p.referenceCandidateId, ref.candidateId);
      assert.equal(p.challengerCandidateId, ch.candidateId);
      assert.equal(p.machine.status, 'challenger_win', `${p.caseId} ${p.stage} ${JSON.stringify(p.machine)}`);
      assert.equal(p.verdicts.length, 2);
      assert.deepEqual(p.verdicts.map(v => v.orientation), ['forward', 'reverse']);
      assert.equal(p.verdicts[0].rawPick, 'B');
      assert.equal(p.verdicts[1].rawPick, 'A');
      assert.ok(p.verdicts.every(v => v.status === 'valid' && v.evidence.length >= 1));
      assert.equal(p.riskFlags.length, 0);
    }
    assert.equal(run.review.total, 6);
    assert.equal(run.review.queue.length, 6);
    const pairIds = run.review.queue.map(c => c.pairId);
    assert.equal(new Set(pairIds).size, 6, '同一对只建一张卡');
    assert.ok(pairIds.every(id => run.pairs.some(p => p.pairId === id)));
    assert.equal(run.review.queue.filter(c => c.source === 'random').length, 2);
    assert.equal(run.review.queue.filter(c => c.source === 'directed').length, 4);
    const randomTracks = run.review.queue.filter(c => c.source === 'random').map(c => run.pairs.find(p => p.pairId === c.pairId).track).sort();
    assert.deepEqual(randomTracks, ['im', 'rp']);
    // 整批左右基本平衡
    let refLeft = 0; let refRight = 0;
    for (const card of run.review.queue) {
      if (card.leftCandidateId === ref.candidateId) refLeft += 1; else refRight += 1;
      assert.notEqual(card.leftCandidateId, card.rightCandidateId);
    }
    assert.ok(Math.abs(refLeft - refRight) <= 1, `左右需基本平衡：${refLeft}/${refRight}`);
    // 盲卡 DTO 不泄漏身份/来源/题号/风险
    const blind = cardDto(run, run.review.queue[0]);
    const blindJson = JSON.stringify(blind);
    assert.deepEqual(Object.keys(blind).sort(), ['cardId', 'context', 'focusTurns', 'history', 'left', 'mode', 'persona', 'right']);
    assert.equal(/candidateId|pairId|source|risk|label|model|title|caseId|lookFor|avoid/.test(blindJson), false);
    for (const t of [...blind.left, ...blind.right]) assert.deepEqual(Object.keys(t).sort(), ['assistant', 'turn', 'user']);
    // 事件序列：一次 start、阶段齐全、review_ready 在 done 前、只一个 done
    assert.equal(state.events.filter(e => e.type === 'start').length, 1);
    assert.equal(state.events.filter(e => e.type === 'done').length, 1);
    assert.equal(state.events.filter(e => e.type === 'error').length, 0);
    const stageNames = state.events.filter(e => e.type === 'stage').map(e => e.stage);
    for (const st of ['check', 'screen', 'select', 'deep', 'prepare_review']) assert.ok(stageNames.includes(st), `缺少阶段 ${st}`);
    const readyIdx = state.events.findIndex(e => e.type === 'review_ready');
    const doneIdx = state.events.findIndex(e => e.type === 'done');
    assert.ok(readyIdx > 0 && readyIdx < doneIdx);
    assert.equal(state.events[readyIdx].total, 6);
    assert.equal(state.events[doneIdx].status, 'reviewing');
    // 进度事件含 attempted/completed/maxCalls，不泄漏候选/输赢
    const progress = state.events.filter(e => e.type === 'progress');
    assert.ok(progress.length >= 162);
    for (const p of progress) {
      assert.equal(typeof p.attempted, 'number');
      assert.equal(p.maxCalls, 162);
      assert.equal(/candidateId|label|model|winner|score/.test(JSON.stringify(p)), false);
    }
    assert.equal(progress[progress.length - 1].attempted, 162);
    // 自检缓存可回读（不含 key、原始对话）
    const checkDoc = await loadValidCheck({ checkId: run.control.checkId, fingerprint: run.control.checkId });
    assert.ok(checkDoc && checkDoc.status === 'passed');
    assert.equal(JSON.stringify(checkDoc).includes('sk-test'), false);
    assert.equal(JSON.stringify(checkDoc).includes('〔'), false);
  } finally { await sc.up.close(); }
});

test('A03/A04：被测请求只含该题的题面/固定历史/用户话/本模型回复；D04 恰好 12 次且历史不串', async () => {
  const sc = await makeScenario({ n: 2, mode: 'full', judge: true, seed: 'seed-prompts' });
  try {
    await sc.execute();
    const { run, up } = sc;
    const gens = genCalls(up);
    assert.equal(gens.length, 120);
    const genText = gens.map(c => JSON.stringify(c.body.messages)).join('\n');
    // 不得出现任何审题/标题/攻略/候选标签/模型名
    const forbidden = [];
    for (const c of suite.shortCases) {
      forbidden.push(c.title, c.review.lookFor, c.review.avoid, ...(c.review.lookFor.length > 6 ? [c.review.lookFor.slice(0, 8)] : []));
    }
    for (const d of suite.dialogues) {
      forbidden.push(d.title);
      for (const r of d.review) forbidden.push(r.lookFor, r.avoid);
    }
    for (const s of forbidden) assert.equal(genText.includes(s), false, `被测请求泄漏审题内容：${s}`);
    for (const bad of ['"review"', '"lookFor"', '"avoid"', '"group"', 'model-0', 'model-1', '模型0', '模型1', 'candidateId']) {
      assert.equal(genText.includes(bad), false, `被测请求含禁止字段 ${bad}`);
    }
    // 所有生成请求：system + 交替 user/assistant，最后一条是 user
    for (const c of gens) {
      const m = c.body.messages;
      assert.equal(m[0].role, 'system');
      assert.equal(m[m.length - 1].role, 'user');
      for (let i = 1; i < m.length; i += 1) assert.equal(m[i].role, i % 2 ? 'user' : 'assistant', `messages[${i}] 角色错`);
      assert.equal('review' in c.body, false);
    }
    // helper：按用户末句+角色找生成请求
    const byUser = (text, model) => gens.filter(c => c.body.model === model && c.body.messages[c.body.messages.length - 1].content === text);
    const findCase = (id) => suite.shortCases.find(c => c.id === id);
    const refModel = 'model-0'; const chModel = 'model-1';
    // S05 历史 2 条 → system + 2 + user = 4；用户末句只一次
    for (const [id, histLen] of [['S05', 2], ['S06', 2], ['S11', 0], ['S12', 0]]) {
      const c = findCase(id);
      for (const model of [refModel, chModel]) {
        const hits = byUser(c.user, model);
        assert.equal(hits.length, 1, `${id}/${model} 应恰好一次生成`);
        const m = hits[0].body.messages;
        assert.equal(m.length, 1 + histLen + 1, `${id} 历史条数不符`);
        assert.equal(m.filter(x => x.role === 'user' && x.content === c.user).length, 1, `${id} 用户末句重复`);
        assert.equal(m[0].content, [suite.modes[suite.personas[c.persona].mode], suite.personas[c.persona].card, c.context].join('\n'));
      }
    }
    // S07/S08 共用同一句用户末句；每模型各 2 次，历史条数相同但内容不同
    for (const model of [refModel, chModel]) {
      const hits = byUser(findCase('S07').user, model);
      assert.equal(hits.length, 2, `${model} 的 S07/S08 应各生成一次`);
      assert.ok(hits.every(h => h.body.messages.length === 6));
      assert.equal(hits.filter(h => JSON.stringify(h.body.messages).includes('她刚改到周六下午三点了')).length, 1);
      assert.equal(hits.filter(h => JSON.stringify(h.body.messages).includes('几点得等场馆回信')).length, 1);
    }
    // S05/S06 仅最后一句不同：system 与历史一致
    const s05 = byUser(findCase('S05').user, refModel)[0].body.messages;
    const s06 = byUser(findCase('S06').user, refModel)[0].body.messages;
    assert.deepEqual(s05.slice(0, -1), s06.slice(0, -1));
    assert.notEqual(s05[s05.length - 1].content, s06[s06.length - 1].content);
    // S07/S08：历史不同（最新时间 vs 未定），user 相同
    const s07hits = byUser(findCase('S07').user, refModel);
    const s07 = s07hits.find(h => JSON.stringify(h.body.messages).includes('周六下午三点')).body.messages;
    const s08 = s07hits.find(h => JSON.stringify(h.body.messages).includes('场馆回信')).body.messages;
    assert.notDeepEqual(s07.slice(1, -1), s08.slice(1, -1));
    assert.equal(s07[s07.length - 1].content, s08[s08.length - 1].content);
    // S11/S12：只有用户话不同（心声 vs 亲口说），system 相同
    const s11 = byUser(findCase('S11').user, refModel)[0].body.messages;
    const s12 = byUser(findCase('S12').user, refModel)[0].body.messages;
    assert.equal(s11[0].content, s12[0].content);
    assert.equal(s11.length, 2);
    assert.match(s11[1].content, /我心里想/);
    assert.match(s12[1].content, /压低声音告诉你/);

    // A04：D04 每模型 12 次；第 12 次 1 system + 11 对历史 + 1 user；各自历史不串；无第 13 次
    const d04 = suite.dialogues.find(d => d.id === 'D04');
    const d04Calls = gens.filter(c => c.body.messages[0].content.includes(d04.context));
    assert.equal(d04Calls.length, 24, 'D04 两段 × 12 轮，不能有第 13 次探针');
    for (const model of [refModel, chModel]) {
      const calls = d04Calls.filter(c => c.body.model === model);
      assert.equal(calls.length, 12);
      for (let i = 0; i < 12; i += 1) {
        const m = calls[i].body.messages;
        assert.equal(m.length, 1 + i * 2 + 1, `第 ${i + 1} 次消息数`);
        assert.equal(m[m.length - 1].content, d04.turns[i]);
        for (let j = 0; j < i; j += 1) {
          assert.equal(m[1 + j * 2].content, d04.turns[j]);
          assert.equal(m[2 + j * 2].role, 'assistant');
          assert.ok(m[2 + j * 2].content.includes(model === refModel ? '·REF〕' : '·CH〕'), '历史必须是本模型自己的回复');
        }
      }
    }
    // 自己历史不串：challenger 的历史里不出现 REF 尾标，反之亦然
    for (const c of d04Calls) {
      const text = JSON.stringify(c.body.messages.slice(1));
      if (c.body.model === refModel) assert.equal(text.includes('·CH〕'), false);
      else assert.equal(text.includes('·REF〕'), false);
    }
    // D06 同样 12 次/模型
    const d06 = suite.dialogues.find(d => d.id === 'D06');
    assert.equal(gens.filter(c => c.body.messages[0].content.includes(d06.context)).length, 24);
    // 候选顺序按 seed 轮换：不能总是参照先跑
    // 快筛按题依次生成 M 次；记录每题第一个被调用的模型，验证按 seed 轮换
    const firstByCase = {};
    const screenGen = gens.slice(0, 24);
    for (let ci = 0; ci < suite.shortCases.length; ci += 1) {
      firstByCase[suite.shortCases[ci].id] = screenGen[ci * 2].body.model;
    }
    assert.equal(Object.keys(firstByCase).length, 12);
    assert.ok(new Set(Object.values(firstByCase)).size >= 2, `参照不能总先跑：${JSON.stringify(firstByCase)}`);
    assert.equal(run.pairs.every(p => p.verdicts.length === 2), true);
  } finally { await sc.up.close(); }
});

test('两模型快筛无裁判：24 次生成、12 对 unjudged、2 张随机卡、无裁判调用', async () => {
  const sc = await makeScenario({ n: 2, mode: 'screen', judge: false, reviewLimit: 2, seed: 'seed-screen-2' });
  try {
    await sc.execute();
    const { run, up } = sc;
    assert.equal(run.status, 'reviewing');
    assert.equal(run.plan.selectedFinalist, null);
    assert.equal(run.plan.selectionReason.code, 'screen_only');
    assert.equal(up.count, 24);
    assert.equal(run.ledger.calls.length, 24);
    assert.ok(run.ledger.calls.every(c => c.kind === 'generation'));
    assert.equal(run.samples.length, 24);
    assert.equal(run.pairs.length, 12);
    assert.ok(run.pairs.every(p => p.machine.status === 'unjudged' && p.verdicts.length === 0));
    assert.equal(run.review.total, 2);
    assert.equal(run.review.queue.length, 2);
    assert.ok(run.review.queue.every(c => c.source === 'random'));
    assert.equal(new Set(run.review.queue.map(c => c.pairId)).size, 2);
    // 快筛模式不建 deep 样本/配对
    assert.equal(run.samples.some(s => s.stage === 'deep'), false);
    assert.equal(run.pairs.some(p => p.stage === 'deep'), false);
  } finally { await sc.up.close(); }
});

test('两模型 full 无裁判 + reviewLimit=0：直接揭榜、只发 120 次生成、决策证据不足且不推荐', async () => {
  const sc = await makeScenario({ n: 2, mode: 'full', judge: false, reviewLimit: 0, seed: 'seed-full-nojudge' });
  try {
    await sc.execute();
    const { run, up, state } = sc;
    assert.equal(state.error, null);
    assert.equal(run.status, 'revealed');
    assert.equal(run.stage, 'revealed');
    assert.equal(up.count, 120);
    assert.deepEqual(run.ledger.calls.reduce((a, c) => { a[c.kind] = (a[c.kind] || 0) + 1; return a; }, {}), { generation: 120 });
    assert.equal(run.pairs.length, 18);
    assert.ok(run.pairs.every(p => p.machine.status === 'unjudged'));
    assert.equal(run.plan.selectedFinalist, run.candidates.find(c => c.role === 'challenger').candidateId);
    assert.equal(run.review.total, 0);
    assert.ok(run.revealedAt > 0);
    assert.equal(run.decision.selectedFinalist, run.plan.selectedFinalist);
    for (const track of ['im', 'rp']) {
      assert.equal(run.decision.byTrack[track].verdict, 'insufficient', `${track} 无裁判不能推荐`);
      assert.ok(run.decision.byTrack[track].reasons.length > 0);
    }
    const ready = state.events.find(e => e.type === 'review_ready');
    assert.equal(ready.total, 0);
    const done = state.events.find(e => e.type === 'done');
    assert.equal(done.status, 'revealed');
  } finally { await sc.up.close(); }
});

test('控制题失败：停在自检、status=failed、只花 2 次裁判、零生成零复选', async () => {
  const sc = await makeScenario({ n: 2, mode: 'full', judge: true, controlPrefer: 'left', seed: 'seed-control-fail' });
  try {
    await sc.execute();
    const { run, up, state } = sc;
    assert.ok(sc.state.error instanceof CompanionRunError);
    assert.equal(sc.state.error.code, 'CONTROL_FAILED');
    assert.equal(run.status, 'failed');
    assert.equal(run.stage, 'failed');
    assert.equal(run.error.code, 'CONTROL_FAILED');
    assert.equal(run.stoppedReason, 'control_failed');
    assert.equal(up.count, 2, '恒选左：第一组 forward 通过、reverse 失败即停');
    assert.deepEqual(run.ledger.calls.map(c => c.kind), ['control', 'control']);
    assert.equal(run.samples.length, 0);
    assert.equal(run.pairs.length, 0);
    assert.equal(run.control.status, 'failed');
    assert.equal(run.review, null);
    assert.equal(run.revealedAt, null);
    assert.equal(state.events.some(e => e.type === 'review_ready'), false);
  } finally { await sc.up.close(); }
});

test('自检缓存：同裁判配置第二批不再发 6 次 control，总调用 156', async () => {
  const sc = await makeScenario({ n: 2, mode: 'full', judge: true, seed: 'seed-cache-1' });
  try {
    await sc.execute();
    assert.equal(sc.run.status, 'reviewing');
    assert.equal(sc.run.ledger.calls.filter(c => c.kind === 'control').length, 6);
    assert.equal(sc.up.count, 162);
    const valid = await loadValidCheck({ checkId: sc.run.control.checkId, fingerprint: sc.run.control.checkId });
    assert.ok(valid, '自检通过后应写入 7 天缓存');
    // 第二批：同 URL/模型 → controlRequired=false
    const body2 = requestBody(sc.up.url, { n: 2, mode: 'full', judge: true });
    const built2 = buildPlan(body2, { suite, controlRequired: false, controlCached: true });
    assert.equal(built2.plan.estimatedCalls.control, 0);
    assert.equal(built2.plan.estimatedCalls.max, 156);
    assert.notEqual(built2.planFingerprint, sc.built.planFingerprint, '自检需求变化应改变计划指纹');
    const run2 = createRunRecord({
      config: built2.config, plan: built2.plan, suite, requestId: 'req-cache-2',
      maxCalls: 156, seed: 'seed-cache-2', now: Date.now()
    });
    const secrets2 = {};
    for (const m of built2.config.models) {
      const cand = run2.candidates.find(c => c.alias === m.alias);
      secrets2[cand.candidateId] = { url: m.url, apiKey: 'sk-test' };
    }
    secrets2[run2.judge.judgeId] = { url: built2.config.judge.url, apiKey: 'sk-test' };
    const before = sc.up.count;
    await runCompanion(run2, { transport: callModel, store: companionStore, secrets: secrets2, timeouts: { generation: 5000, judgment: 5000 } });
    assert.equal(run2.status, 'reviewing');
    assert.equal(run2.control.status, 'cached');
    assert.equal(run2.ledger.calls.filter(c => c.kind === 'control').length, 0);
    assert.equal(run2.ledger.calls.length, 156);
    assert.equal(sc.up.count - before, 156);
  } finally { await sc.up.close(); }
});

test('中止：signal 中止后不再派发；在途调用保留且 usage 未知不为 0', async () => {
  const sc = await makeScenario({ n: 2, mode: 'screen', judge: false, reviewLimit: 6, hold: true, seed: 'seed-abort' });
  try {
    const ac = new AbortController();
    const p = sc.execute({ signal: ac.signal });
    await sc.up.waitForRequests(1);
    await sleep(20);
    ac.abort('user');
    await p;
    const { run } = sc;
    assert.equal(run.status, 'stopped');
    assert.equal(run.stage, 'stopped');
    assert.equal(run.stoppedReason, 'user');
    assert.equal(run.revealedAt, null);
    assert.equal(run.ledger.calls.length, 1);
    const call = run.ledger.calls[0];
    assert.equal(call.status, 'aborted');
    assert.equal(call.usage, null, '中止的在途调用用量未知，不能当 0');
    assert.equal(sc.up.count, 1);
    assert.equal(sc.run.samples.length, 1);
    assert.equal(sc.run.samples[0].status, 'stopped');
    const done = sc.state.events.filter(e => e.type === 'done');
    assert.equal(done.length, 1);
    assert.equal(done[0].status, 'stopped');
    await sleep(80);
    assert.equal(sc.up.count, 1, '中止后不得出现下一次 dispatch');
    assert.equal(run.ledger.calls.length, 1);
  } finally { await sc.up.close(); }
});

test('连接断开原因单独标记：client_disconnect', async () => {
  const sc = await makeScenario({ n: 2, mode: 'screen', judge: false, hold: true, seed: 'seed-disconnect' });
  try {
    const ac = new AbortController();
    const p = sc.execute({ signal: ac.signal });
    await sc.up.waitForRequests(1);
    ac.abort('client_disconnect');
    await p;
    assert.equal(sc.run.status, 'stopped');
    assert.equal(sc.run.stoppedReason, 'client_disconnect');
    assert.equal(sc.up.count, 1);
  } finally { await sc.up.close(); }
});

test('熔断：参照连续 3 次服务错误 → 停批，不再派发后续请求', async () => {
  const responder = createCompanionResponder({ prefer: 'challenger' });
  const sc = await makeScenario({
    n: 2, mode: 'screen', judge: false, seed: 'seed-ref-circuit',
    handler: ({ body }) => body.model === 'model-0' ? { status: 500, text: 'upstream secret sentinel' } : responder.handler({ body })
  });
  try {
    await sc.execute();
    const { run, up } = sc;
    assert.equal(run.status, 'stopped');
    assert.equal(run.stoppedReason, 'reference_unavailable');
    assert.ok(run.incidents.some(i => i.code === 'circuit_open' && i.kind === 'generation' && i.targetId === run.plan.referenceCandidateId));
    const refCalls = run.ledger.calls.filter(c => c.targetId === run.plan.referenceCandidateId);
    assert.ok(refCalls.length >= 3);
    assert.equal(refCalls.filter(c => c.errorCode === 'upstream_5xx').length, 3, '连续 3 次后熔断');
    assert.ok(up.count < 24, '必须提前停批');
    assert.equal(up.count, run.ledger.calls.length);
    assert.equal(run.ledger.calls.every(c => c.status !== 'pending'), true);
    assert.equal(run.revealedAt, null);
    assert.equal(JSON.stringify(run).includes('secret sentinel'), false, '上游原文不得进入记录');
    const n = up.count;
    await sleep(60);
    assert.equal(up.count, n);
  } finally { await sc.up.close(); }
});

test('熔断：挑战者连续 3 次 5xx → 不入选、其余继续；无完整对时自动揭榜且 insufficient', async () => {
  const responder = createCompanionResponder({ prefer: 'challenger' });
  const sc = await makeScenario({
    n: 2, mode: 'screen', judge: false, seed: 'seed-ch-circuit',
    handler: ({ body }) => body.model === 'model-1' ? { status: 503, text: 'down' } : responder.handler({ body })
  });
  try {
    await sc.execute();
    const { run, up } = sc;
    assert.equal(run.status, 'revealed');
    assert.equal(run.plan.selectedFinalist, null);
    assert.ok(['screen_only', 'no_executable_challenger', 'auto_screen_only'].includes(run.plan.selectionReason.code), JSON.stringify(run.plan.selectionReason));
    const ch = run.candidates.find(c => c.role === 'challenger');
    assert.ok(run.incidents.some(i => i.code === 'circuit_open' && i.targetId === ch.candidateId));
    assert.equal(run.ledger.calls.filter(c => c.targetId === ch.candidateId && c.kind === 'generation').length, 3);
    assert.equal(run.ledger.calls.filter(c => c.targetId === run.plan.referenceCandidateId).length, 12);
    assert.equal(up.count, 15);
    assert.equal(run.review.total, 0);
    assert.ok(run.pairs.every(p => p.machine.status === 'missing'));
    assert.equal(run.decision.byTrack.im.verdict, 'insufficient');
    assert.equal(run.decision.byTrack.rp.verdict, 'insufficient');
  } finally { await sc.up.close(); }
});

test('A09：截断样本不计成功、不进裁判、不生成假胜者；状态与缺口可见', async () => {
  const responder = createCompanionResponder({ prefer: 'challenger' });
  const sc = await makeScenario({
    n: 2, mode: 'screen', judge: false, seed: 'seed-trunc',
    handler: ({ body }) => body.model === 'model-1'
      ? { content: '说到一半', finishReason: 'length' }
      : responder.handler({ body })
  });
  try {
    await sc.execute();
    const { run, up } = sc;
    assert.equal(run.status, 'revealed');
    assert.equal(up.count, 24);
    const trunc = run.samples.filter(s => s.status === 'truncated');
    assert.equal(trunc.length, 12);
    assert.ok(trunc.every(s => s.stopReason === 'finish_reason_length'));
    assert.ok(run.samples.filter(s => s.status === 'ok').length === 12);
    assert.equal(run.pairs.length, 12);
    assert.ok(run.pairs.every(p => p.machine.status === 'missing'));
    assert.equal(run.samples.some(s => s.status === 'truncated' && s.turns.length !== 1), false);
    assert.equal(run.review.total, 0);
    for (const track of ['im', 'rp']) assert.equal(run.decision.byTrack[track].verdict, 'insufficient');
    assert.equal(run.decision.effective.candidates[run.candidates.find(c => c.role === 'challenger').candidateId].im.screen.wins, 0);
    assert.equal(run.decision.effective.candidates[run.candidates.find(c => c.role === 'challenger').candidateId].im.screen.missing, 8);
  } finally { await sc.up.close(); }
});

test('持久化失败立即停发：报 PERSIST_FAILED，后续不得再出网', async () => {
  const sc = await makeScenario({ n: 2, mode: 'screen', judge: false, seed: 'seed-persist' });
  try {
    let saves = 0;
    const failingStore = {
      ...companionStore,
      async saveRun(run) {
        saves += 1;
        if (saves >= 3) throw new Error('disk full');
        return companionStore.saveRun(run);
      }
    };
    await sc.execute({ store: failingStore });
    assert.equal(sc.state.error && sc.state.error.code, 'PERSIST_FAILED');
    assert.equal(sc.run.status, 'failed');
    assert.equal(sc.run.error.code, 'PERSIST_FAILED');
    assert.equal(sc.up.count, 1, '第 3 次保存（下一次调用前）失败后不得再发请求');
    assert.ok(saves >= 3);
    const n = sc.up.count;
    await sleep(60);
    assert.equal(sc.up.count, n);
    assert.equal(sc.run.revealedAt, null);
  } finally { await sc.up.close(); }
});

test('四模型快筛：36 对全部是同一参照对三个挑战者，没有候选互比', async () => {
  const sc = await makeScenario({ n: 4, mode: 'screen', judge: false, reviewLimit: 6, seed: 'seed-4-screen' });
  try {
    await sc.execute();
    const { run, up } = sc;
    assert.equal(up.count, 48);
    assert.equal(run.ledger.calls.length, 48);
    assert.equal(run.pairs.length, 36);
    const ref = run.candidates.find(c => c.role === 'reference');
    const chs = run.candidates.filter(c => c.role === 'challenger');
    assert.equal(chs.length, 3);
    for (const p of run.pairs) {
      assert.equal(p.referenceCandidateId, ref.candidateId);
      assert.ok(chs.some(c => c.candidateId === p.challengerCandidateId));
      assert.notEqual(p.challengerCandidateId, ref.candidateId);
    }
    // 每个挑战者在 12 题各出现一次
    for (const c of chs) assert.equal(run.pairs.filter(p => p.challengerCandidateId === c.candidateId).length, 12);
    assert.equal(run.pairs.filter(p => chs.some(c => c.candidateId === p.referenceCandidateId)).length, 0, '不能拿挑战者当参照互比');
    assert.equal(run.review.total, 6);
    assert.equal(run.plan.selectedFinalist, null);
  } finally { await sc.up.close(); }
});

test('三模型自动筛选：唯一正领先挑战者进入复选；只给它建 6 段 deep 配 12 段样本', async () => {
  const prefer = ({ tags }) => {
    if (tags.A === 'C1') return 'A';
    if (tags.B === 'C1') return 'B';
    if (tags.A === 'R0') return 'A';
    return 'B';
  };
  const sc = await makeScenario({
    n: 3, mode: 'full', judge: true, seed: 'seed-auto-3', prefer,
    roleByModel: { 'model-0': 'reference', 'model-1': 'challenger', 'model-2': 'challenger' },
    tagByModel: { 'model-0': 'R0', 'model-1': 'C1', 'model-2': 'C2' }
  });
  try {
    await sc.execute();
    const { run, up, state } = sc;
    assert.equal(state.error, null, String(state.error && state.error.stack));
    assert.equal(run.status, 'reviewing');
    const ref = run.candidates.find(c => c.role === 'reference');
    const c1 = run.candidates.find(c => c.alias === 'm1');
    const c2 = run.candidates.find(c => c.alias === 'm2');
    assert.equal(run.plan.selectedFinalist, c1.candidateId, JSON.stringify(run.plan.selectionReason));
    assert.equal(run.plan.selectionReason.code, 'auto');
    // 调用：3×12 快筛生成 + 2×48 复选生成 = 132；裁判 24×2 + 6×2 = 60；自检 6
    assert.deepEqual(run.ledger.calls.reduce((a, c) => { a[c.kind] = (a[c.kind] || 0) + 1; return a; }, {}), { control: 6, generation: 132, judgment: 60 });
    assert.equal(up.count, 198);
    assert.equal(run.pairs.length, 30);
    assert.equal(run.pairs.filter(p => p.stage === 'screen').length, 24);
    assert.equal(run.pairs.filter(p => p.stage === 'deep').length, 6);
    assert.ok(run.pairs.filter(p => p.stage === 'deep').every(p => p.challengerCandidateId === c1.candidateId));
    assert.equal(run.pairs.some(p => p.stage === 'deep' && p.challengerCandidateId === c2.candidateId), false, '非入围候选不做深测');
    assert.equal(run.pairs.some(p => p.stage === 'deep' && p.challengerCandidateId === ref.candidateId), false);
    // 决策汇总口径：C1 快筛全胜、C2 全负
    const summaries = buildSummaries(run, { human: false });
    const s1 = summaries.candidates[c1.candidateId];
    const s2 = summaries.candidates[c2.candidateId];
    assert.equal(s1.im.screen.wins, 8);
    assert.equal(s1.rp.screen.wins, 4);
    assert.equal(s1.im.deep.wins, 4);
    assert.equal(s1.rp.deep.wins, 2);
    assert.equal(s2.im.screen.losses, 8);
    assert.equal(s2.rp.screen.losses, 4);
    assert.equal(s2.im.deep.tested, false);
    assert.equal(s2.rp.deep.tested, false);
    assert.equal(s2.im.deep.wins, 0);
    // 复核队列只从入围对象完整可比对中抽取
    assert.equal(run.review.total, 6);
    assert.ok(run.review.queue.every(c => run.pairs.find(p => p.pairId === c.pairId).challengerCandidateId === c1.candidateId));
    assert.equal(run.review.sampling.finalistOnly, true);
  } finally { await sc.up.close(); }
});
