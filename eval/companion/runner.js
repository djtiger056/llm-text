/**
 * 伴侣选型批处理执行器。
 *
 * 顺序：自检(可选) → 快筛(12 题 × M 模型) → 冻结复选对象 → 复选(6 段 × 2 会话) → 整理盲评。
 * 原则：
 *  - 一次调用一条记录：发送前先落 pending，完成后同步登记 usage；失败/中止也保留已尝试调用。
 *  - 无隐式重试、无自动补样；同一目标连续 3 次服务错误熔断。
 *  - 每次持久化失败立即停止后续派发（不拿内存里的进度继续烧钱）。
 *  - 生成、裁判正反序、自检都透传同一个 AbortSignal，显式停止/断线/超时分别标原因。
 *  - transport / store / now / signal 全部可注入，单测不触达外部网络。
 */
import { randomUUID, randomBytes } from 'node:crypto';
import {
  SCHEMA_VERSION, CIRCUIT_THRESHOLD, GENERATION_TIMEOUT_MS, JUDGMENT_TIMEOUT_MS,
  DEFAULT_SETTINGS
} from './versions.js';
import { versionsOf, buildSampleKey } from './plan.js';
import { getCase, getPersona, trackOfCase, getShortCase, getDialogue } from './suite.js';
import { callModel, isServiceError } from './transport.js';
import { createPair, mergeOrientations, sampleIdFor, trackedCandidateIds } from './pairs.js';
import { buildSubjectMessages, expectedTurnCount } from './prompt.js';
import { buildJudgeMessages, parseJudgeOutput } from './judge.js';
import {
  runControlCheck, controlCheckId, controlCachePayload
} from './control.js';
import { selectFinalist } from './decision.js';
import { buildReviewQueue, autoRevealRun } from './review.js';
import { sha256, stableStringify, hashString } from './util.js';
import { companionStore } from './store.js';

export class CompanionRunError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CompanionRunError';
    this.code = code;
  }
}

function rotate(list, k) {
  if (!list.length) return [];
  const n = ((k % list.length) + list.length) % list.length;
  return [...list.slice(n), ...list.slice(0, n)];
}

function configFingerprintOf({ url, model, settings, thinking }) {
  return sha256(stableStringify({ url, model, settings, thinking: thinking || null })).slice(0, 24);
}

/**
 * 把校验后的配置冻结成运行记录（不含 URL/Key）。runId 是随机 UUID。
 * @param {object} p
 * @param {object} p.config  prepareConfig 的输出（含 normalized url；只用于计算指纹，不写入记录）
 * @param {object} p.plan    buildPlan().plan
 * @param {object} p.suite
 * @param {string} p.requestId
 * @param {number} p.maxCalls
 * @param {string} [p.seed]
 * @param {number} [p.now]
 */
export function createRunRecord({ config, plan, suite, requestId, maxCalls, seed, now = Date.now() }) {
  const runId = randomUUID();
  const refAlias = config.referenceId;
  const candidates = config.models.map(m => ({
    candidateId: `cand_${randomBytes(6).toString('hex')}`,
    alias: m.alias,
    label: m.label,
    model: m.model,
    role: m.role,
    safeHost: m.safeHost,
    configFingerprint: configFingerprintOf({ url: m.url, model: m.model, settings: config.settings, thinking: m.thinking || null }),
    thinking: m.thinking || null,
    price: m.price || null
  }));
  const ref = candidates.find(c => c.alias === refAlias);
  const judge = config.judge ? {
    judgeId: `jud_${randomBytes(6).toString('hex')}`,
    alias: config.judge.alias,
    label: config.judge.label,
    model: config.judge.model,
    safeHost: config.judge.safeHost,
    configFingerprint: configFingerprintOf({ url: config.judge.url, model: config.judge.model, settings: config.judgeSettings, thinking: config.judge.thinking || null }),
    thinking: config.judge.thinking || null,
    price: config.judge.price || null
  } : null;
  const versions = versionsOf(suite);
  const frozenPlan = {
    ...plan,
    referenceCandidateId: ref.candidateId,
    requestedFinalist: config.finalist,
    selectedFinalist: null,
    selectionReason: null,
    selection: null,
    seed: seed || randomBytes(8).toString('hex'),
    maxCalls: maxCalls == null ? plan.estimatedCalls.max : maxCalls
  };
  return {
    schemaVersion: SCHEMA_VERSION,
    runId,
    requestId,
    revision: 0,
    status: 'running',
    stage: judge && plan.controlRequired ? 'check' : 'screen',
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    elapsedMs: null,
    stoppedReason: null,
    error: null,
    versions,
    suite,
    plan: frozenPlan,
    candidates,
    judge,
    ledger: { calls: [], startedAt: now },
    samples: [],
    pairs: [],
    circuit: {},
    incidents: [],
    control: null,
    review: null,
    decision: null,
    revealedAt: null,
    warnings: (plan.warnings || []).map(w => w.code || String(w))
  };
}

/**
 * @param {object} run  createRunRecord 的结果
 * @param {object} ctx
 * @param {(ev:object)=>void} [ctx.emit]
 * @param {Function} [ctx.transport]   与 transport.callModel 同签名
 * @param {object} [ctx.store]         与 companionStore 同接口
 * @param {AbortSignal|null} [ctx.signal]
 * @param {object} [ctx.secrets]       {[candidateId|judgeId]:{url,apiKey}}（仅内存）
 * @param {()=>number} [ctx.now]
 * @param {{generation?:number, judgment?:number}} [ctx.timeouts]
 */
export async function runCompanion(run, ctx = {}) {
  const suite = run.suite;
  const transport = ctx.transport || callModel;
  const store = ctx.store || companionStore;
  const now = ctx.now || (() => Date.now());
  const signal = ctx.signal || null;
  const secrets = ctx.secrets || {};
  const emit = (ev) => { try { if (typeof ctx.emit === 'function') ctx.emit(ev); } catch { /* 客户端已断，不影响落盘 */ } };
  const timeouts = { generation: GENERATION_TIMEOUT_MS, judgment: JUDGMENT_TIMEOUT_MS, ...(ctx.timeouts || {}) };
  const candidates = run.candidates;
  const challengers = candidates.filter(c => c.role === 'challenger');
  const referenceId = run.plan.referenceCandidateId;
  const judge = run.judge;
  const modelOf = (targetId) => candidates.find(c => c.candidateId === targetId) || (judge && judge.judgeId === targetId ? judge : null);
  const abortedReason = () => (signal && signal.aborted ? String(signal.reason || 'aborted') : null);
  let fatalStop = null;

  const persist = async () => {
    run.updatedAt = now();
    try {
      await store.saveRun(run);
    } catch (err) {
      run.error = { code: 'PERSIST_FAILED', message: '保存批次失败，已停止派发' };
      throw new CompanionRunError('PERSIST_FAILED', '保存批次失败，已停止派发');
    }
  };

  const emitProgress = () => {
    const calls = run.ledger.calls;
    emit({
      type: 'progress',
      stage: run.stage,
      attempted: calls.length,
      completed: calls.filter(c => c.status === 'completed').length,
      failed: calls.filter(c => c.status === 'failed').length,
      maxCalls: run.plan.maxCalls
    });
  };

  /* ------------------------------ 熔断状态 ------------------------------ */
  const circuitKey = (kind, targetId) => `${kind}:${targetId}`;
  const isOpen = (kind, targetId) => !!(run.circuit && run.circuit[circuitKey(kind, targetId)] && run.circuit[circuitKey(kind, targetId)].opened);
  const noteServiceFailure = (kind, targetId, errorCode) => {
    if (!isServiceError(errorCode)) return false;
    if (!run.circuit) run.circuit = {};
    const key = circuitKey(kind, targetId);
    const c = run.circuit[key] || (run.circuit[key] = { count: 0, opened: false, at: null });
    c.count += 1;
    if (c.count >= CIRCUIT_THRESHOLD && !c.opened) {
      c.opened = true;
      c.at = now();
      const fatalForDecision = kind === 'judgment' ? true : (targetId === referenceId || targetId === run.plan.selectedFinalist);
      run.incidents.push({ code: 'circuit_open', kind, targetId, at: c.at, fatalForDecision: !!fatalForDecision });
      return true;
    }
    return false;
  };
  const noteSuccess = (kind, targetId) => {
    const c = run.circuit && run.circuit[circuitKey(kind, targetId)];
    if (c) c.count = 0;
  };
  const judgeDown = () => !!judge && isOpen('judgment', judge.judgeId);

  /* ------------------------------- 出网调用 ------------------------------- */
  async function dispatch({ kind, targetId, caseId = null, turn = null, direction = null, messages, maxTokens, temperature, timeoutMs }) {
    const reason = abortedReason();
    if (reason) return { skipped: true, aborted: true, reason };
    if (fatalStop) return { skipped: true, aborted: true, reason: fatalStop };
    const target = modelOf(targetId);
    const secret = secrets[targetId] || {};
    const call = {
      callId: randomUUID(),
      kind,
      targetId,
      caseId,
      turn,
      direction,
      status: 'pending',
      startedAt: now(),
      elapsedMs: null,
      usage: null,
      errorCode: null,
      finishReason: null
    };
    run.ledger.calls.push(call);
    // 发送前先落 pending：进程崩溃/断线时至少知道有一次已尝试调用，费用未知。
    await persist();
    let result;
    try {
      result = await transport({
        kind,
        url: secret.url,
        apiKey: secret.apiKey,
        model: target ? target.model : '',
        thinking: target ? target.thinking : undefined,
        messages,
        maxTokens,
        temperature,
        timeoutMs,
        signal
      });
    } catch {
      result = { ok: false, errorCode: 'network', elapsedMs: null, usage: null, usageUnknown: true };
    }
    if (!result || typeof result !== 'object') {
      result = { ok: false, errorCode: 'network', elapsedMs: null, usage: null, usageUnknown: true };
    }
    const elapsed = Number.isFinite(result.elapsedMs) ? Math.max(0, Math.round(result.elapsedMs)) : Math.max(0, now() - call.startedAt);
    call.elapsedMs = elapsed;
    call.usage = result.usage || null;
    call.errorCode = result.errorCode || null;
    call.finishReason = result.finishReason || null;
    const abortedByUser = !!(result.aborted || result.abortedByUser || result.errorCode === 'aborted');
    call.status = result.ok ? 'completed' : (abortedByUser ? 'aborted' : 'failed');
    await persist();
    emitProgress();
    return { call, result, skipped: false };
  }

  /* ------------------------------- 样本生成 ------------------------------- */
  const sampleById = (id) => (run.samples || []).find(s => s.sampleId === id) || null;
  const isCompleteSample = (s) => !!s && s.status === 'ok' && Array.isArray(s.turns) && s.turns.length === s.totalTurns;

  async function generateSample({ caseId, candidateId, stage }) {
    const sampleKey = buildSampleKey({ suite, caseId, settings: run.plan.settings, repeatId: 0 });
    const sampleId = sampleIdFor({ sampleKey, candidateId, stage });
    const existing = sampleById(sampleId);
    if (existing && existing.status === 'ok') return existing;
    const caseObj = getCase(suite, caseId);
    const isDialogue = Array.isArray(caseObj.turns);
    const totalTurns = expectedTurnCount(suite, caseId);
    const sample = existing || {
      sampleId, sampleKey, caseId, candidateId,
      track: trackOfCase(suite, caseId), stage, repeatId: 0,
      status: 'running', stopReason: null, turns: [], totalTurns,
      failedAtTurn: null, diagnostics: {}, startedAt: now(), finishedAt: null
    };
    if (!existing) run.samples.push(sample);
    sample.status = 'running';
    sample.finishedAt = null;

    for (let i = 0; i < totalTurns; i += 1) {
      if (abortedReason()) { sample.status = 'stopped'; sample.stopReason = abortedReason(); break; }
      if (fatalStop) { sample.status = 'stopped'; sample.stopReason = fatalStop; break; }
      if (isOpen('generation', candidateId)) {
        sample.status = 'failed'; sample.stopReason = 'circuit_open'; sample.diagnostics.errorCode = 'circuit_open';
        break;
      }
      const previous = sample.turns.map(t => t.assistant);
      const messages = buildSubjectMessages(suite, caseId, previous);
      const userText = isDialogue ? caseObj.turns[i] : caseObj.user;
      const { call, result, skipped } = await dispatch({
        kind: 'generation', targetId: candidateId, caseId, turn: i + 1, direction: null,
        messages, maxTokens: run.plan.settings.maxTokens, temperature: run.plan.settings.temperature,
        timeoutMs: timeouts.generation
      });
      if (skipped) {
        sample.status = 'stopped'; sample.stopReason = result && result.reason ? result.reason : 'aborted';
        break;
      }
      if (!result.ok) {
        const wasAborted = !!(result.aborted || result.abortedByUser || result.errorCode === 'aborted');
        sample.status = wasAborted ? 'stopped' : 'failed';
        sample.failedAtTurn = i + 1;
        sample.stopReason = wasAborted ? (abortedReason() || 'aborted') : (result.errorCode || 'failed');
        sample.diagnostics.errorCode = result.errorCode || 'failed';
        if (!wasAborted) noteServiceFailure('generation', candidateId, result.errorCode);
        break;
      }
      noteSuccess('generation', candidateId);
      sample.turns.push({
        turn: i + 1,
        user: userText,
        assistant: result.content,
        finishReason: result.finishReason || null,
        elapsedMs: call.elapsedMs,
        callId: call.callId
      });
      if (result.truncated) {
        sample.status = 'truncated';
        sample.stopReason = 'finish_reason_length';
        sample.diagnostics.errorCode = 'truncated';
        break;
      }
      if (isOpen('generation', referenceId)) {
        fatalStop = 'reference_unavailable';
        sample.status = 'stopped'; sample.stopReason = fatalStop;
        break;
      }
      // 逐轮落盘：中途断开时已完成轮次可回看，但绝不自动续跑。
      await persist();
      sample.status = i === totalTurns - 1 ? 'ok' : 'running';
    }
    if (sample.status === 'running') sample.status = 'ok';
    sample.finishedAt = now();
    sample.diagnostics.attempts = (sample.diagnostics.attempts || 0) + sample.turns.length + (sample.status === 'failed' || sample.status === 'truncated' ? 1 : 0);
    await persist();
    return sample;
  }

  /* ------------------------------- 成对裁判 ------------------------------- */
  async function judgeOnePair(pair) {
    const refSample = sampleById(pair.referenceSampleId);
    const chSample = sampleById(pair.challengerSampleId);
    if (!isCompleteSample(refSample) || !isCompleteSample(chSample)) {
      const reason = !isCompleteSample(refSample)
        ? `reference_${refSample ? refSample.stopReason || refSample.status : 'missing'}`
        : `challenger_${chSample ? chSample.stopReason || chSample.status : 'missing'}`;
      pair.machine = { status: 'missing', reason, at: now() };
      pair.status = 'complete'; pair.judgedAt = now();
      await persist();
      return;
    }
    if (!judge) {
      pair.machine = { status: 'unjudged', reason: 'no_judge', at: now() };
      pair.status = 'complete'; pair.judgedAt = now();
      await persist();
      return;
    }
    if (judgeDown()) {
      pair.machine = { status: 'invalid', reason: 'judge_unavailable', at: now() };
      pair.status = 'complete'; pair.judgedAt = now();
      await persist();
      return;
    }
    for (const orientation of ['forward', 'reverse']) {
      if (abortedReason() || fatalStop) break;
      if (judgeDown()) break;
      let built;
      try {
        built = buildJudgeMessages({ suite, pair, referenceSample: refSample, challengerSample: chSample, orientation });
      } catch {
        pair.verdicts.push({
          orientation, rawPick: null, mappedPick: null, reasonTag: null, reason: '',
          evidence: [], risks: [], status: 'invalid', invalidReason: 'prompt_error', usageRef: null, at: now()
        });
        break;
      }
      const { call, result, skipped } = await dispatch({
        kind: 'judgment', targetId: judge.judgeId, caseId: pair.caseId, turn: null, direction: orientation,
        messages: built.messages, maxTokens: run.plan.judgeSettings.maxTokens,
        temperature: run.plan.judgeSettings.temperature, timeoutMs: timeouts.judgment
      });
      if (skipped) break;
      let verdict;
      if (!result.ok) {
        noteServiceFailure('judgment', judge.judgeId, result.errorCode);
        verdict = {
          orientation, rawPick: null, mappedPick: null, reasonTag: null, reason: '',
          evidence: [], risks: [], status: 'invalid',
          invalidReason: (result.aborted || result.errorCode === 'aborted') ? 'aborted' : (result.errorCode || 'failed'),
          usageRef: call.callId, at: now()
        };
      } else {
        noteSuccess('judgment', judge.judgeId);
        if (result.truncated) {
          verdict = {
            orientation, rawPick: null, mappedPick: null, reasonTag: null, reason: '',
            evidence: [], risks: [], status: 'invalid', invalidReason: 'truncated',
            usageRef: call.callId, at: now()
          };
        } else {
          let parsed;
          try {
            parsed = parseJudgeOutput(result.content, { sideTurns: built.sideTurns, sideMap: built.sideMap, orientation });
          } catch {
            parsed = { ok: false, invalidReason: 'format' };
          }
          if (parsed && parsed.ok) {
            verdict = {
              orientation,
              rawPick: parsed.rawPick,
              mappedPick: parsed.mappedPick,
              reasonTag: parsed.reasonTag,
              reason: parsed.reason,
              evidence: parsed.evidence || [],
              risks: parsed.risks || [],
              status: 'valid',
              invalidReason: null,
              usageRef: call.callId,
              at: now()
            };
          } else {
            verdict = {
              orientation, rawPick: null, mappedPick: null, reasonTag: null, reason: '',
              evidence: [], risks: [], status: 'invalid',
              invalidReason: (parsed && parsed.invalidReason) || 'format',
              usageRef: call.callId, at: now()
            };
          }
        }
      }
      pair.verdicts.push(verdict);
      await persist();
      // 正序失败/无效时不再调用反序；任一方向无效即 invalid。
      if (verdict.status !== 'valid') break;
    }
    if (abortedReason() || fatalStop) {
      pair.machine = { status: 'invalid', reason: abortedReason() || fatalStop, at: now() };
    } else if (judgeDown() && pair.verdicts.length < 2) {
      pair.machine = { status: 'invalid', reason: 'judge_unavailable', at: now() };
    } else if (pair.verdicts.length < 2) {
      const invalid = pair.verdicts.find(v => v.status !== 'valid');
      pair.machine = { status: 'invalid', reason: invalid ? invalid.invalidReason || 'invalid' : 'incomplete', at: now() };
    } else {
      const merged = mergeOrientations(pair.referenceCandidateId, pair.challengerCandidateId, pair.verdicts);
      pair.machine = { status: merged.status, reason: merged.reason || null, at: now() };
      pair.riskFlags = merged.riskFlags || [];
    }
    pair.status = 'complete';
    pair.judgedAt = now();
    await persist();
  }

  /* ------------------------------ 配对预创建 ------------------------------ */
  const pairKeyOf = (p) => `${p.stage}|${p.caseId}|${p.challengerCandidateId}`;
  const pairMap = new Map((run.pairs || []).map(p => [pairKeyOf(p), p]));
  function ensurePair(caseId, stage, challengerId) {
    const key = `${stage}|${caseId}|${challengerId}`;
    if (pairMap.has(key)) return pairMap.get(key);
    const sampleKey = buildSampleKey({ suite, caseId, settings: run.plan.settings, repeatId: 0 });
    const pair = createPair({
      runId: run.runId, sampleKey, caseId, track: trackOfCase(suite, caseId), stage,
      referenceCandidateId: referenceId, challengerCandidateId: challengerId
    });
    run.pairs.push(pair);
    pairMap.set(key, pair);
    return pair;
  }
  function ensureScreenPairs() {
    for (const c of suite.shortCases) for (const ch of challengers) ensurePair(c.id, 'screen', ch.candidateId);
  }
  function ensureDeepPairs(finalistId) {
    for (const d of suite.dialogues) ensurePair(d.id, 'deep', finalistId);
  }

  /* ------------------------------ 自检阶段 ------------------------------ */
  try {
    emit({ type: 'start', runId: run.runId, maxCalls: run.plan.maxCalls, stage: run.stage });

    if (judge && run.plan.controlRequired) {
      run.stage = 'check';
      await persist();
      emit({ type: 'stage', stage: 'check' });
      let checkPassed = false;
      let checkAttempted = 0;
      let checkGroups = [];
      let controlAborted = false;
      const controlResult = await runControlCheck({
        judge,
        versions: run.versions,
        signal,
        callJudge: async ({ messages, caseId, direction, maxTokens, temperature, timeoutMs }) => {
          const { result, skipped } = await dispatch({
            kind: 'control', targetId: judge.judgeId, caseId, turn: null, direction,
            messages, maxTokens: maxTokens || run.plan.judgeSettings.maxTokens,
            temperature: temperature == null ? run.plan.judgeSettings.temperature : temperature,
            timeoutMs: timeoutMs || timeouts.judgment
          });
          checkAttempted += 1;
          if (skipped) return { ok: false, errorCode: 'aborted', aborted: true };
          if (result.ok) noteSuccess('judgment', judge.judgeId);
          else noteServiceFailure('judgment', judge.judgeId, result.errorCode);
          return result;
        }
      });
      checkPassed = !!controlResult.passed;
      checkAttempted = controlResult.attempted != null ? controlResult.attempted : checkAttempted;
      checkGroups = controlResult.groups || [];
      controlAborted = !!abortedReason();
      if (controlAborted) {
        run.stoppedReason = abortedReason();
        run.status = 'stopped'; run.stage = 'stopped'; run.finishedAt = now(); run.elapsedMs = run.finishedAt - run.startedAt;
        await persist();
        emit({ type: 'done', runId: run.runId, status: 'stopped', stoppedReason: run.stoppedReason });
        return run;
      }
      if (!checkPassed) {
        run.control = { status: 'failed', passed: false, attempted: checkAttempted, at: now(), groups: checkGroups, failedAt: controlResult.failedAt || null };
        run.status = 'failed'; run.stage = 'failed'; run.stoppedReason = 'control_failed';
        run.error = { code: 'CONTROL_FAILED', message: '裁判控制题未通过，已在自检阶段停止，不产生生成费用' };
        run.finishedAt = now(); run.elapsedMs = run.finishedAt - run.startedAt;
        await persist();
        throw new CompanionRunError('CONTROL_FAILED', run.error.message);
      }
      // 写自检摘要缓存（7 天）；缓存写失败不构成继续派发的阻碍，但记 warning。
      try {
        // 缓存键与 router 的 controlState 必须一致：那里用有 url 的 config.judge。
        // run.judge 只存脱敏元数据，这里从仅内存的 secrets 取回本次裁判端点。
        const judgeWithUrl = { ...judge, url: (secrets[judge.judgeId] && secrets[judge.judgeId].url) || '' };
        const cacheCheckId = controlCheckId({ judge: judgeWithUrl, versions: run.versions });
        const payload = controlCachePayload ? controlCachePayload({
          judge: judgeWithUrl, versions: run.versions,
          result: { passed: true, attempted: checkAttempted, groups: checkGroups },
          now: now(), checkId: cacheCheckId
        }) : null;
        if (payload && store.saveCheck) await store.saveCheck(payload);
        run.control = { status: 'passed', passed: true, attempted: checkAttempted, at: now(), groups: checkGroups.map(g => ({ id: g.id, passed: !!g.passed })), checkId: payload ? payload.checkId : null };
      } catch {
        run.control = { status: 'passed', passed: true, attempted: checkAttempted, at: now(), groups: checkGroups.map(g => ({ id: g.id, passed: !!g.passed })), checkId: null };
        run.warnings.push('CONTROL_CACHE_WRITE_FAILED');
      }
      await persist();
    } else if (judge && run.plan.controlCached) {
      run.control = { status: 'cached', passed: true, attempted: 0, at: now() };
    }

    /* ------------------------------ 快筛阶段 ------------------------------ */
    ensureScreenPairs();
    run.stage = 'screen';
    await persist();
    emit({ type: 'stage', stage: 'screen' });
    const seedInt = hashString(run.plan.seed || 'seed');
    const allShort = suite.shortCases;
    for (let ci = 0; ci < allShort.length; ci += 1) {
      if (abortedReason() || fatalStop) break;
      const c = allShort[ci];
      const order = rotate(candidates, seedInt + ci);
      for (const cand of order) {
        if (abortedReason() || fatalStop) break;
        if (isOpen('generation', cand.candidateId)) continue;
        const sample = await generateSample({ caseId: c.id, candidateId: cand.candidateId, stage: 'screen' });
        if (abortedReason()) break;
        if (isOpen('generation', referenceId)) { fatalStop = 'reference_unavailable'; break; }
        if (sample.stopReason === 'reference_unavailable') { fatalStop = 'reference_unavailable'; break; }
      }
      if (abortedReason() || fatalStop) break;
      for (const ch of challengers) {
        if (abortedReason() || fatalStop) break;
        const pair = ensurePair(c.id, 'screen', ch.candidateId);
        await judgeOnePair(pair);
      }
      if (runnerAbortGuard()) break;
    }
    if (abortedReason() || fatalStop) {
      return await finalizeStopped(abortedReason() || fatalStop);
    }

    /* ------------------------------ 选择复选 ------------------------------ */
    run.stage = 'select';
    await persist();
    emit({ type: 'stage', stage: 'select' });
    if (run.plan.mode === 'full') {
      const selection = selectFinalist(run);
      run.plan.selectedFinalist = selection.selectedFinalist || null;
      run.plan.selectionReason = selection.selectionReason || { code: 'screen_only', message: '未自动选出复选对象' };
      run.plan.selection = selection;
      await persist();
    } else {
      run.plan.selectedFinalist = null;
      run.plan.selectionReason = { code: 'screen_only', message: '快筛模式不进入多轮复选' };
      await persist();
    }

    /* ------------------------------ 复选阶段 ------------------------------ */
    if (run.plan.mode === 'full' && run.plan.selectedFinalist) {
      const finalistId = run.plan.selectedFinalist;
      ensureDeepPairs(finalistId);
      run.stage = 'deep';
      await persist();
      emit({ type: 'stage', stage: 'deep' });
      const finalist = challengers.find(c => c.candidateId === finalistId);
      for (let di = 0; di < suite.dialogues.length; di += 1) {
        if (abortedReason() || fatalStop) break;
        if (isOpen('generation', finalistId)) break;
        const d = suite.dialogues[di];
        const order = rotate([candidates.find(c => c.candidateId === referenceId), finalist], seedInt + 100 + di);
        for (const cand of order) {
          if (abortedReason() || fatalStop) break;
          if (isOpen('generation', cand.candidateId)) continue;
          const sample = await generateSample({ caseId: d.id, candidateId: cand.candidateId, stage: 'deep' });
          if (abortedReason()) break;
          if (isOpen('generation', referenceId)) { fatalStop = 'reference_unavailable'; break; }
          if (sample.stopReason === 'reference_unavailable') { fatalStop = 'reference_unavailable'; break; }
        }
        if (abortedReason() || fatalStop) break;
        const pair = ensurePair(d.id, 'deep', finalistId);
        await judgeOnePair(pair);
        if (runnerAbortGuard()) break;
      }
      if (abortedReason() || fatalStop) {
        return await finalizeStopped(abortedReason() || fatalStop);
      }
    }

    /* --------------------------- 整理盲评并结束 --------------------------- */
    return await finishReview();

    function runnerAbortGuard() {
      return !!(abortedReason() || fatalStop);
    }

    async function finalizeStopped(reason) {
      run.status = 'stopped';
      run.stage = 'stopped';
      run.stoppedReason = reason;
      run.finishedAt = now();
      run.elapsedMs = run.finishedAt - run.startedAt;
      await persist();
      emit({ type: 'done', runId: run.runId, status: 'stopped', stoppedReason: reason });
      return run;
    }

    async function finishReview() {
      run.stage = 'prepare_review';
      await persist();
      emit({ type: 'stage', stage: 'prepare_review' });
      const reviewSeed = sha256(`${run.plan.seed}|review`).slice(0, 16);
      run.review = buildReviewQueue(run, { seed: reviewSeed, limit: run.plan.reviewLimit });
      run.finishedAt = now();
      run.elapsedMs = run.finishedAt - run.startedAt;
      if (run.review.total === 0) {
        autoRevealRun(run, { now });
        await persist();
        emit({ type: 'review_ready', total: 0 });
        emit({ type: 'done', runId: run.runId, status: 'revealed' });
        return run;
      }
      run.status = 'reviewing';
      run.stage = 'reviewing';
      await persist();
      emit({ type: 'review_ready', total: run.review.total });
      emit({ type: 'done', runId: run.runId, status: 'reviewing' });
      return run;
    }
  } catch (err) {
    if (err instanceof CompanionRunError) {
      // 控制题失败/持久化失败：状态已尽量落盘，交给 router 发终止 error 事件。
      if (!run.error) run.error = { code: err.code, message: err.message };
      if (run.status === 'running') {
        run.status = 'failed';
        run.stage = 'failed';
        run.finishedAt = now();
        run.elapsedMs = run.finishedAt - run.startedAt;
        try { await store.saveRun(run); } catch { /* 已记 PERSIST_FAILED */ }
      }
      throw err;
    }
    run.status = 'failed';
    run.stage = 'failed';
    run.error = { code: 'INTERNAL', message: '选型批次执行失败' };
    run.stoppedReason = run.stoppedReason || 'fatal';
    run.finishedAt = now();
    run.elapsedMs = run.finishedAt - run.startedAt;
    try { await store.saveRun(run); } catch { /* 保留内存诊断 */ }
    throw err;
  }
}

export { trackedCandidateIds, getShortCase, getDialogue };
