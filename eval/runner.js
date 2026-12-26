/**
 * 多轮对话跑批
 *
 * 关键取舍：
 *  - 用户台词默认用**脚本**（确定性），保证不同模型拿到完全相同的输入；
 *  - 「LLM 模拟用户」不是自由发挥，而是把脚本下一句的意图交给模拟器改写成口语，
 *    并强制保留其中的人名/数字/约定 —— 否则事实针会被改写掉，连贯性指标直接失效；
 *  - 探针轮单独记录、不计入文风指标，避免「被问记忆题时的答法」污染自然度。
 */
import { randomUUID } from 'crypto';
import { buildSystemPrompt, getPersona, getScenario } from './dataset.js';
import {
  PROBE_VERSION,
  buildProbePacket,
  selectScriptWindowInfo,
  parseProbeAnswers,
  evaluateProbe,
  summarizeProbes,
  preservesProbeFacts
} from './probe.js';
import { dialogueMetrics, normalizeText } from './metrics.js';
import { judgeDialogue } from './judge.js';
import { scoreDialogue, aggregateModel, compareModels } from './score.js';
import { normalizeEndpoint, buildThinkingParams } from '../llm-endpoint.js';

const MAX_MODELS = 4;
const MAX_DIALOGUES = 3;
const MIN_TURNS = 6;
const MAX_TURNS = 10;
const CALL_TIMEOUT_MS = 120000;
/**
 * 中止轮询间隔。
 *
 * 老调用方（eval/index.js 的 /stop）只给了一个 isAborted 回调，没有信号可监听，
 * 所以只能定时问一句。100ms 是「用户按下中止到请求真的被掐断」的可感知上限，
 * 再密就纯烧 CPU，再疏按钮会有明显迟滞。
 */
const ABORT_POLL_MS = 100;

/**
 * 把调用方的中止约定统一成 AbortSignal。
 *
 * 为什么要有这一层：runner 以前在每个请求前才问一次 isAborted，
 * 一旦某个 fetch 已经在飞，就只能等它自己跑完（最长 CALL_TIMEOUT_MS=2min）。
 * 做成 scope 之后所有出网调用共享一个 signal，中止能立刻作用于正在飞的请求。
 * signal 与 isAborted 同时支持：新调用方直接给 signal 就不必轮询，老调用方不用改。
 */
function createAbortScope(hooks = {}) {
  const controller = new AbortController();
  const isAborted = typeof hooks.isAborted === 'function' ? hooks.isAborted : null;
  const outer = hooks.signal && typeof hooks.signal.addEventListener === 'function' ? hooks.signal : null;
  const onOuter = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
  }

  let timer = null;
  if (isAborted && !controller.signal.aborted) {
    timer = setInterval(() => {
      if (controller.signal.aborted) return;
      let stop = false;
      try { stop = !!isAborted(); } catch { stop = false; }
      if (stop) controller.abort();
    }, ABORT_POLL_MS);
    // 轮询不该把进程吊住：真在跑批时 fetch 自己会保持事件循环
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    signal: controller.signal,
    get aborted() { return controller.signal.aborted; },
    /** 每次出网前调用，把「刚发生的中止」同步过来，少发一个白发的请求 */
    halted() {
      if (controller.signal.aborted) return true;
      if (isAborted) {
        let stop = false;
        try { stop = !!isAborted(); } catch { stop = false; }
        if (stop) { controller.abort(); return true; }
      }
      return false;
    },
    dispose() {
      if (timer) clearInterval(timer);
      timer = null;
      if (outer) outer.removeEventListener('abort', onOuter);
    }
  };
}

export class EvalInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EvalInputError';
    this.code = 'EVAL_INPUT';
  }
}

function sanitizeKey(key) {
  const s = String(key || '');
  return s ? `…${s.slice(-4)}` : '';
}

function keyTail(key) {
  const s = String(key || '');
  return s ? s.slice(-4) : '';
}

function assertConfig(config) {
  if (!config || typeof config !== 'object') throw new EvalInputError('缺少评测配置');
  const models = (config.models || []).filter(m => m && m.url && m.apiKey && m.model);
  if (!models.length) throw new EvalInputError('至少配置一个被测模型（url / apiKey / model 都要填）');
  if (models.length > MAX_MODELS) throw new EvalInputError(`一次最多比较 ${MAX_MODELS} 个模型`);
  const ids = (config.scenarioIds || []).filter(id => getScenario(id));
  if (!ids.length) throw new EvalInputError('至少选择一个场景');
  const per = Number(config.dialoguesPerScenario) || 1;
  if (per < 1 || per > MAX_DIALOGUES) throw new EvalInputError(`每个场景的对话数需在 1-${MAX_DIALOGUES} 之间`);
  const turns = Number(config.turns) || 8;
  if (turns < MIN_TURNS || turns > MAX_TURNS) throw new EvalInputError(`每段对话轮数需在 ${MIN_TURNS}-${MAX_TURNS} 之间`);
  return { models, ids, per, turns };
}

/** 把外部中止信号和本次请求自己的超时合成一个 signal（理由同 judge.js 的 linkAbort） */
function linkAbort(signal, timeoutMs) {
  const controller = new AbortController();
  let reason = '';
  const timer = setTimeout(() => { reason = reason || 'timeout'; controller.abort(); }, timeoutMs);
  const onOuter = () => { reason = reason || 'user'; controller.abort(); };
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { signal: controller.signal, aborted: true, reason: 'user', cleanup: () => {} };
    }
    signal.addEventListener('abort', onOuter, { once: true });
  }
  return {
    signal: controller.signal,
    aborted: false,
    get reason() { return reason; },
    cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onOuter);
    }
  };
}

const THINKING_STYLES = [
  'auto', 'aliyun', 'deepseek', 'openai', 'anthropic',
  'anthropic-adaptive', 'anthropic-adaptive-effort', 'thinking', 'none', 'qwen', 'generic'
];
const THINKING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];

/** 只取思考设置白名单字段；未提供 = 关闭（旧行为）。 */
function cleanThinking(t) {
  if (!t || typeof t !== 'object') return { enabled: false, style: 'auto', effort: 'medium', budget: null };
  let style = typeof t.style === 'string' && THINKING_STYLES.includes(t.style) ? t.style : 'auto';
  if (style === 'qwen') style = 'aliyun';
  if (style === 'generic') style = 'openai';
  const effort = typeof t.effort === 'string' && THINKING_EFFORTS.includes(t.effort) ? t.effort : 'medium';
  const b = Number(t.budget);
  const budget = Number.isFinite(b) && b > 0 ? Math.min(200000, Math.round(b)) : null;
  return { enabled: t.enabled === true, style, effort, budget };
}

async function callChat({ url, apiKey, model, messages, maxTokens, temperature, retries = 1, signal = null, timeoutMs = CALL_TIMEOUT_MS, thinking = null }) {
  const endpoint = normalizeEndpoint(url);
  const callTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : CALL_TIMEOUT_MS;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    // 每一轮 attempt 都重新判一次：中止后连重试都不能发起，
    // 否则「中止」变成「再试一次也一样烧钱」。
    if (signal && signal.aborted) return { ok: false, aborted: true, error: '用户中止' };
    const link = linkAbort(signal, callTimeout);
    if (link.aborted) {
      link.cleanup();
      return { ok: false, aborted: true, error: '用户中止' };
    }
    const t0 = performance.now();
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: maxTokens,
          ...(Number.isFinite(temperature) ? { temperature } : {}),
          stream: false,
          ...buildThinkingParams(thinking && typeof thinking === 'object' ? thinking : { enabled: false }, url, model)
        }),
        signal: link.signal
      });
      const text = await res.text();
      const latencyMs = Math.round(performance.now() - t0);
      if (!res.ok) {
        lastError = `HTTP ${res.status}: ${text.slice(0, 200).replace(/\s+/g, ' ')}`;
        // 4xx 里只有限流值得重试，鉴权/参数错误重试也没用
        if (res.status !== 429 && res.status < 500) break;
        continue;
      }
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
      const content = choice && choice.message && typeof choice.message.content === 'string'
        ? choice.message.content
        : '';
      if (!content.trim()) {
        lastError = `上游返回空内容（finish_reason=${choice ? choice.finish_reason : 'unknown'}）`;
        continue;
      }
      return {
        ok: true,
        content: content.trim(),
        latencyMs,
        usage: json.usage || null,
        finishReason: choice.finish_reason || null,
        endpoint
      };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message)));
      // 用户中止与超时都抛 AbortError，必须靠 link.reason 区分：
      // 前者要立刻退出且不重试，后者才是「这次失败了、可以再试」。
      if (aborted && link.reason === 'user') {
        lastError = '用户中止';
        return { ok: false, aborted: true, abortedByUser: true, error: lastError };
      }
      lastError = aborted ? `请求超时（${callTimeout}ms）` : String(err && err.message ? err.message : err);
    } finally {
      link.cleanup();
    }
  }
  return { ok: false, error: lastError || '未知错误' };
}

/**
 * 模拟用户改写：保留事实，只换口语表达。
 * 改写后若丢失了原句里的探针事实（阿哲 / 24岁 / 六点半…），回退到脚本原句，
 * 否则窗口里的「已披露事实」会被模拟器悄悄改写掉，探针可考性失真。
 */
async function simulateUser(simulator, scriptLine, recentTurns, signal = null, factProbes = [], timeoutMs = CALL_TIMEOUT_MS) {
  if (!simulator || !simulator.url || !simulator.apiKey || !simulator.model) return scriptLine;
  // 模拟用户是可选的锦上添花：中止后直接退回脚本台词，不值得为它再发一次请求
  if (signal && signal.aborted) return scriptLine;
  const context = recentTurns.slice(-4).map(t => `${t.role === 'user' ? '我' : '对方'}：${t.content}`).join('\n');
  const out = await callChat({
    url: simulator.url,
    apiKey: simulator.apiKey,
    model: simulator.model,
    maxTokens: 160,
    temperature: 0.8,
    signal,
    timeoutMs,
    messages: [
      { role: 'system', content: '你在帮测试人员模拟聊天中的用户。只输出一句微信口语，不要引号，不要解释。' },
      {
        role: 'user',
        content: `最近的聊天：\n${context || '（无）'}\n\n下一句想表达的意思是：「${scriptLine}」\n请用自然的口语说出来，必须保留其中的人名、数字、时间、约定，不要增加新事实。`
      }
    ]
  });
  if (!out.ok) return scriptLine;
  const line = out.content.replace(/^["“]|["”]$/g, '').replace(/\n+/g, ' ').trim();
  if (!line || line.length >= 120) return scriptLine;
  // 保留既有失败回退（空/过长/请求失败），再叠加事实保留校验
  if (!preservesProbeFacts(scriptLine, line, factProbes)) return scriptLine;
  return line;
}

async function runOneDialogue({ model, script, persona, scenario, config, runtime, baseline, hooks, scope }) {
  const turns = [];
  const userTurns = [];
  const replies = [];
  const latencies = [];
  const usages = [];
  let error = null;
  // 中止不是错误：保留已经跑出来的轮次当证据，但状态要单独标出来，
  // 否则一次主动取消会被计进「模型失败」，污染汇总与历史列表。
  let stopped = false;
  const signal = scope ? scope.signal : null;
  const halted = () => (scope ? scope.halted() : false);

  const context = [{ role: 'system', content: buildSystemPrompt(persona, scenario) }];
  // 短窗（6/8 轮）按「覆盖最多可考事实、并列取更早」选连续窗口；
  // scripted 与 llm 用户模式都用这组台词，探针可考性也以实际发出的 userTurns 为准。
  const windowInfo = selectScriptWindowInfo(script, config.turns);
  const windowTurns = windowInfo.turns.length ? windowInfo.turns : script.turns;

  for (let i = 0; i < config.turns; i += 1) {
    if (halted()) { stopped = true; break; }
    const scriptLine = windowTurns[i % windowTurns.length];
    const userText = config.userMode === 'llm'
      ? await simulateUser(runtime.simulator, scriptLine, context.filter(m => m.role !== 'system'), signal, script.probes || [], config.callTimeoutMs)
      : scriptLine;
    if (halted()) { stopped = true; break; }
    userTurns.push(userText);
    context.push({ role: 'user', content: userText });
    turns.push({ role: 'user', content: userText, at: Date.now() });

    const out = await callChat({
      url: model.url,
      apiKey: model.apiKey,
      model: model.model,
      messages: context,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      thinking: model.thinking,
      signal,
      timeoutMs: config.callTimeoutMs
    });
    if (!out.ok) {
      if (out.abortedByUser || (signal && signal.aborted)) { stopped = true; break; }
      error = out.error || '生成失败';
      break;
    }
    context.push({ role: 'assistant', content: out.content });
    turns.push({
      role: 'assistant',
      content: out.content,
      latencyMs: out.latencyMs,
      finishReason: out.finishReason
    });
    replies.push(out.content);
    latencies.push(out.latencyMs);
    if (out.usage) usages.push(out.usage);
    hooks.onTurn && hooks.onTurn({ dialogueTurns: turns.length, model: model.label });
  }

  const probes = [];
  let probeAnswer = '';
  let probeError = null;
  if (!error && !stopped && !halted()) {
    // 只考「实际发出的 userTurns 里已经出现」的剧本事实 + 全部人设探针。
    // 没有可考 checks（例如人设没有探针且窗口内没提任何剧本事实）时连探针调用都不发。
    const packet = buildProbePacket(persona, script, { userTurns });
    if (packet.checks.length) {
      context.push({ role: 'user', content: packet.text });
      turns.push({ role: 'user', content: packet.text, probe: true, at: Date.now() });
      const out = await callChat({
        url: model.url,
        apiKey: model.apiKey,
        model: model.model,
        messages: context,
        // 探针仍是有界的一次调用：maxTokens 不低于 200、不超过 2000（沿用旧上限），
        // 不因格式错误重发收费请求。
        maxTokens: Math.min(2000, Math.max(200, config.maxTokens)),
        temperature: 0.2,
        thinking: model.thinking,
        signal,
        timeoutMs: config.callTimeoutMs
      });
      if (out.ok) {
        turns.push({ role: 'assistant', content: out.content, probe: true, latencyMs: out.latencyMs });
        probeAnswer = out.content;
        const parsed = parseProbeAnswers(out.content, packet.checks, { truncated: out.finishReason === 'length' });
        const byId = new Map(parsed.items.map(it => [it.id, it]));
        packet.checks.forEach((check, idx) => {
          const item = byId.get(check.id) || parsed.items[idx]
            || { id: check.id, q: idx + 1, present: false, answer: '', raw: '', issue: 'missing' };
          const ev = evaluateProbe(check, item);
          probes.push({
            qid: check.id,
            type: check.type,
            label: check.label,
            ask: check.ask,
            expect: check.expect,
            fact: check.fact || null,
            state: ev.state,
            hit: ev.hit,
            reason: ev.reason,
            evidence: ev.evidence,
            // 每题只存自己的 answer/raw 片段；整段原始回复只在 dialogue.probeAnswer 存一份
            answer: item.present ? String(item.answer || '') : '',
            raw: item.raw ? String(item.raw) : '',
            issue: item.issue || null
          });
        });
      } else if (out.abortedByUser || (signal && signal.aborted)) {
        // 探针轮被中止不是探针失败：留空即可，别在报告里伪造一条「探针请求失败」
        stopped = true;
      } else {
        // 探针请求失败：按 error 记，绝不按 miss 计，也不进 accuracy 分母。
        probeError = out.error || '探针请求失败';
        for (const check of packet.checks) {
          probes.push({
            qid: check.id,
            type: check.type,
            label: check.label,
            ask: check.ask,
            expect: check.expect,
            fact: check.fact || null,
            state: 'error',
            hit: null,
            reason: 'probe-request-failed',
            evidence: probeError,
            answer: '',
            raw: '',
            issue: null
          });
        }
      }
    }
    if (!stopped && !halted()) {
      // 窗口外 / 实际用户话里没提的剧本探针：显式记为 skipped（不是答错，也不进准确率）
      for (const check of packet.omitted) {
        probes.push({
          qid: null,
          type: check.type,
          label: check.label,
          ask: check.ask,
          expect: check.expect,
          fact: check.fact || null,
          state: 'skipped',
          hit: null,
          reason: check.reason || 'window-not-disclosed',
          evidence: '',
          answer: '',
          raw: '',
          issue: null
        });
      }
    }
  }

  const metrics = dialogueMetrics({
    userTurns,
    replies,
    persona,
    baseline,
    probes
  });

  // 中止后不再调裁判：裁判是最贵的一次请求，且对话本身已经残缺，
  // 拿残缺对话去打分只会得到一个误导性的低分。
  const judge = replies.length && !halted()
    ? await judgeDialogue({
      persona,
      scenario,
      turns: turns.filter(t => !t.probe).map(t => ({ role: t.role, content: t.content })),
      judges: runtime.judges,
      signal
    })
    : null;

  if (halted()) stopped = true;

  const dialogue = {
    id: randomUUID(),
    modelLabel: model.label,
    model: model.model,
    scenarioId: scenario.id,
    scenarioLabel: scenario.label,
    scriptId: script.id,
    scriptTitle: script.title,
    personaId: persona.id,
    // 三态：stopped 是「被主动中止」，既不是模型失败（error）也不是正常完成（ok），
    // 汇总与盲评只认 ok，避免一次中止把统计口径拉低。
    status: stopped ? 'stopped' : (error ? 'error' : 'ok'),
    stoppedByUser: stopped,
    error,
    turns,
    probeVersion: PROBE_VERSION,
    // 整段探针原始答复只存这一份；每题自己的片段在 probes[i].raw / answer
    probeAnswer,
    probeError,
    scriptWindow: { start: windowInfo.start, end: windowInfo.end, total: windowInfo.total },
    probes,
    probeSummary: summarizeProbes(probes),
    metrics,
    judge,
    latency: {
      mean: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
      max: latencies.length ? Math.max(...latencies) : null
    },
    usage: usages.length ? usages[usages.length - 1] : null
  };
  // 被中止的对话不打分：只剩前半段，六维里有几维（连贯性、多样性、探针召回）
  // 恰恰是靠后面几轮才体现的，给出一个数字等于用残缺样本冒充结论。
  // 轮次与探针照旧留在 dialogue 里供人工回看，只是没有 score。
  dialogue.score = stopped ? null : scoreDialogue(dialogue, { baseline, profile: config.profile });
  return dialogue;
}

function buildSummary(run) {
  const labels = run.config.models.map(m => m.label);
  // 被中止的对话只有前半段，指标是「半段对话的统计」，
  // 混进均值会把模型的真实水平拉偏（且中止常发生在答得慢/出错时，偏差不是随机的）。
  // 所以保留在 run.dialogues 里给用户看证据，但不参与汇总与两两比较。
  const scored = run.dialogues.filter(d => d.status !== 'stopped');
  const models = labels.map(label => ({
    label,
    model: run.config.models.find(m => m.label === label).model,
    ...aggregateModel(scored.filter(d => d.modelLabel === label), run.config.profile)
  }));
  const comparisons = [];
  for (let i = 0; i < labels.length; i += 1) {
    for (let j = i + 1; j < labels.length; j += 1) {
      const cmp = compareModels(scored, labels[i], labels[j], run.config.profile);
      if (cmp) comparisons.push(cmp);
    }
  }
  const ranked = models.slice().sort((a, b) => (b.total || 0) - (a.total || 0));
  return { models, ranked: ranked.map(m => m.label), comparisons };
}

/**
 * @param {object} rawConfig
 * @param {object} hooks  { onEvent(obj), onTurn(obj), onCheckpoint(run), isAborted(), signal }
 *   isAborted 是历史接口（eval/index.js 的 /stop 用它），signal 是新接口；
 *   两者都给时任一触发即中止。
 */
export async function runEvaluation(rawConfig, hooks = {}) {
  const { models, ids, per, turns } = assertConfig(rawConfig);
  // 标签必须唯一且非空：模型名重复时报告无法区分，直接加序号
  const labeled = models.map((m, i) => ({
    ...m,
    thinking: cleanThinking(m.thinking),
    label: String(m.label || m.model || `模型${i + 1}`).slice(0, 40)
  }));
  const seen = new Map();
  for (const m of labeled) {
    const n = seen.get(m.label) || 0;
    seen.set(m.label, n + 1);
    if (n > 0) m.label = `${m.label}#${n + 1}`;
  }
  const persona = getPersona(rawConfig.personaId);
  const baseline = rawConfig.baseline || null;
  const runtime = {
    judges: (rawConfig.judges || []).filter(j => j && j.url && j.apiKey && j.model)
      .map(j => ({ ...j, thinking: cleanThinking(j.thinking) })),
    simulator: rawConfig.simulator || null
  };

  const config = {
    models: labeled.map(m => ({
      label: m.label,
      model: m.model,
      host: (() => { try { return new URL(normalizeEndpoint(m.url)).host; } catch { return ''; } })(),
      keyTail: keyTail(m.apiKey),
      thinking: cleanThinking(m.thinking)
    })),
    personaId: persona.id,
    personaName: persona.name,
    scenarioIds: ids,
    dialoguesPerScenario: per,
    turns,
    temperature: Number.isFinite(Number(rawConfig.temperature)) ? Number(rawConfig.temperature) : 0.8,
    maxTokens: Math.min(2000, Math.max(120, Number(rawConfig.maxTokens) || 400)),
    // 单次上游调用超时（默认 120s，与旧行为一致）；显式传入更小值仅用于受控/测试场景
    callTimeoutMs: (() => {
      const v = Number(rawConfig.callTimeoutMs);
      return Number.isFinite(v) && v > 0 ? Math.min(CALL_TIMEOUT_MS, Math.max(10, v)) : CALL_TIMEOUT_MS;
    })(),
    userMode: rawConfig.userMode === 'llm' ? 'llm' : 'scripted',
    profile: ['chat', 'creative', 'balanced'].includes(rawConfig.profile) ? rawConfig.profile : 'chat',
    judgeCount: (rawConfig.judges || []).filter(j => j && j.url && j.apiKey && j.model).length,
    probeVersion: PROBE_VERSION,
    baseline: baseline ? { label: baseline.label, turnCount: baseline.turnCount, kind: baseline.kind } : null
  };

  const run = {
    id: randomUUID(),
    startedAt: Date.now(),
    status: 'running',
    probeVersion: PROBE_VERSION,
    config,
    dialogues: [],
    baseline: baseline ? { label: baseline.label, turnCount: baseline.turnCount, createdAt: baseline.createdAt } : null
  };

  const emit = (obj) => { if (typeof hooks.onEvent === 'function') hooks.onEvent(obj); };
  const total = labeled.length * ids.length * per;
  const scope = createAbortScope(hooks);
  emit({ type: 'start', runId: run.id, total, config });

  let done = 0;
  try {
    for (const model of labeled) {
      for (const scenarioId of ids) {
        const scenario = getScenario(scenarioId);
        for (let k = 0; k < per; k += 1) {
          if (scope.halted()) {
            run.status = 'stopped';
            break;
          }
          const script = scenario.scripts[k % scenario.scripts.length];
          const dialogue = await runOneDialogue({
            model, script, persona, scenario, config, runtime, baseline, hooks, scope
          });
          run.dialogues.push(dialogue);
          done += 1;
          // 单段对话被中止时也要立刻停：否则下一段会重新开跑，「中止」等于只停了一段
          if (dialogue.status === 'stopped') run.status = 'stopped';
          emit({
            type: 'dialogue',
            index: done,
            total,
            model: model.label,
            scenario: scenario.label,
            script: script.title,
            status: dialogue.status,
            total_score: dialogue.score ? dialogue.score.total : null,
            dims: dialogue.score ? dialogue.score.dims : null,
            error: dialogue.error,
            // 事件里的探针摘要与 metrics / score / 前端共用 summarizeProbes 字段
            probes: summarizeProbes(dialogue.probes),
            probeVersion: PROBE_VERSION
          });
          // 每段落盘：长任务被打断也不至于全丢
          if (typeof hooks.onCheckpoint === 'function') await hooks.onCheckpoint(run);
        }
        if (run.status === 'stopped') break;
      }
      if (run.status === 'stopped') break;
    }

    run.finishedAt = Date.now();
    run.elapsedMs = run.finishedAt - run.startedAt;
    if (run.status === 'running') run.status = 'done';
    run.summary = buildSummary(run);
    emit({ type: 'summary', runId: run.id, status: run.status, summary: run.summary, elapsedMs: run.elapsedMs });
    return run;
  } finally {
    // 无论正常结束还是抛错都要关掉轮询定时器，否则一次跑批会在进程里留一个永不收尾的 interval
    scope.dispose();
  }
}

export { sanitizeKey, keyTail };
