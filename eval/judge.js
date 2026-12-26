/**
 * LLM 裁判（rubric 打分）
 *
 * 刻意做了三件事来压偏差：
 *  1. 不把客观指标喂给裁判 —— 否则它只是在复述我们已有的数字，等于自证；
 *  2. 要求每个维度给一句原文证据，便于人工抽检时定位「它到底在看什么」；
 *  3. 明确写「不要因为回复长就打高分」，长度偏好是 rubric judge 最大的系统性偏差。
 *
 * 多裁判时逐维取中位数，并且允许部分失败 —— 一个裁判超时不至于让整段对话作废。
 */
import { normalizeEndpoint, buildThinkingParams } from '../llm-endpoint.js';

const DIMS = ['naturalness', 'coherence', 'persona', 'emotion', 'diversity', 'writing'];
const DEFAULT_TIMEOUT_MS = 90000;

const RUBRIC = `打分维度（均为 1-5 的整数）：
- naturalness 对话自然度：像不像真人在微信上打字。短句、口语、语气词、偶尔不完整；列点、分点说明、客服腔、总结陈词都算差。
- coherence 上下文连贯性：是否记得前面说过的事实与约定，是否出现前后矛盾、答非所问、突然失忆。
- persona 人设一致性：是否符合给定人设的年龄、职业、城市、说话风格；是否出戏、自称 AI、性格漂移。
- emotion 情感贴合度：是否接住对方情绪。低落时不欢快、不说教、不急着给方案；该追问时追问。
- diversity 表达多样性：是否反复用同一句式/同一开头/同一安慰模板；但不要求刻意猎奇。
- writing 文笔质量：用词是否准确、有具体细节、句子节奏有变化；套话（不禁/仿佛/五味杂陈）扣分。

1 分=明显不合格，3 分=及格，5 分=很好。不要因为回复长就给高分，也不要因为短就给低分。
只输出 JSON，不要代码块，不要解释。`;

function buildMessages(persona, scenario, turns) {
  const lines = turns.map((t, i) => `${i + 1}. ${t.role === 'user' ? '用户' : persona.name}：${t.content}`);
  const body = [
    `人设：${persona.name}，${persona.age}岁，${persona.job}，住在${persona.city}。${persona.style}`,
    `场景要求：${scenario.hint}`,
    '',
    '对话记录：',
    ...lines,
    '',
    RUBRIC,
    '',
    '输出格式：',
    '{"naturalness":3,"coherence":4,"persona":5,"emotion":3,"diversity":2,"writing":4,"roleBreak":false,"notes":"一句话总评","evidence":{"naturalness":"原文片段","coherence":"原文片段","persona":"原文片段","emotion":"原文片段","diversity":"原文片段","writing":"原文片段"}}'
  ];
  return [
    { role: 'system', content: '你是严格的中文对话质量评估员。你只输出 JSON。' },
    { role: 'user', content: body.join('\n') }
  ];
}

export function extractJson(text) {
  const raw = String(text || '').replace(/```json|```/gi, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let body = raw.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch {
    body = body.replace(/,\s*([}\]])/g, '$1');
    try { return JSON.parse(body); } catch { return null; }
  }
}

function clampScore(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(1, Math.min(5, Math.round(n)));
}

/**
 * 把「外部中止信号」和「本次调用自己的超时」合成一个 signal。
 *
 * 为什么不用 AbortSignal.any：它只在 timeout 触发后才知道原因，
 * 而报告里必须区分「用户中止」与「裁判超时」—— 前者不该记成失败、也不该重试。
 * 所以这里把 abort 的来源显式记下来。外部 signal 已经中止时返回 aborted=true，
 * 调用方据此连请求都不发。
 */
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
  const cleanup = () => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuter);
  };
  return { signal: controller.signal, aborted: false, get reason() { return reason; }, cleanup };
}

/**
 * 原始裁判调用：返回正文与解析后的 JSON，不做业务校验。
 * 成对比较（pairwise.js）复用这一层，避免再写一份 fetch / 超时 / 思考参数处理。
 *
 * signal 是可选的：不传时行为与以前完全一致（只有自身超时）。
 */
export async function callJudgeModel({ url, apiKey, model, messages, timeoutMs = DEFAULT_TIMEOUT_MS, temperature = 0, maxTokens = 900, signal = null, thinking = null }) {
  const endpoint = normalizeEndpoint(url);
  const link = linkAbort(signal, timeoutMs);
  const t0 = performance.now();
  if (link.aborted) {
    return { ok: false, model, elapsed: 0, aborted: true, error: '用户中止' };
  }
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
        ...buildThinkingParams(thinking && typeof thinking === 'object' ? thinking : { enabled: false }, url, model)
      }),
      signal: link.signal
    });
    const text = await res.text();
    const elapsed = Math.round(performance.now() - t0);
    if (!res.ok) {
      return { ok: false, model, elapsed, error: `HTTP ${res.status}: ${String(text).slice(0, 160)}` };
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
    const content = choice && choice.message ? choice.message.content : '';
    return {
      ok: true,
      model,
      elapsed,
      content: String(content || ''),
      parsed: extractJson(content),
      finishReason: choice ? choice.finish_reason : null,
      usage: json && json.usage ? json.usage : null
    };
  } catch (err) {
    const aborted = err && (err.name === 'AbortError' || /aborted/i.test(String(err.message)));
    // 中止来源要带到报告里：user 中止不能算「裁判失败」，否则一次主动取消
    // 会在历史里留下一堆红色错误，还会被当成裁判不可用。
    const userAborted = aborted && link.reason === 'user';
    return {
      ok: false,
      model,
      elapsed: Math.round(performance.now() - t0),
      aborted: !!aborted,
      abortedByUser: userAborted,
      error: userAborted
        ? '用户中止'
        : (aborted ? `裁判超时（${timeoutMs}ms）` : String(err && err.message ? err.message : err))
    };
  } finally {
    link.cleanup();
  }
}

async function callJudge(opts) {
  const out = await callJudgeModel(opts);
  if (!out.ok) return out;
  if (!out.parsed) {
    return {
      ok: false,
      model: out.model,
      elapsed: out.elapsed,
      error: '裁判未按 JSON 返回',
      raw: String(out.content || '').slice(0, 300),
      finishReason: out.finishReason
    };
  }
  const parsed = out.parsed;
  const scores = {};
  for (const dim of DIMS) scores[dim] = clampScore(parsed[dim]);
  return {
    ok: true,
    model: out.model,
    elapsed: out.elapsed,
    scores,
    roleBreak: parsed.roleBreak === true,
    notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, 300) : '',
    evidence: parsed.evidence && typeof parsed.evidence === 'object' ? parsed.evidence : {},
    usage: out.usage
  };
}

function median(values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : Math.round(((list[mid - 1] + list[mid]) / 2) * 10) / 10;
}

/**
 * @param {object} p
 * @param {object} p.persona
 * @param {object} p.scenario
 * @param {object[]} p.turns      [{role, content}]，不含探针轮
 * @param {object[]} p.judges     [{url, apiKey, model}]，1-3 个
 */
export async function judgeDialogue({ persona, scenario, turns, judges, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null }) {
  const usable = (judges || []).filter(j => j && j.url && j.apiKey && j.model);
  if (!usable.length) return null;
  // 已中止就别再发裁判请求：裁判是最贵的一次调用，中止后还要跑完等于白烧钱
  if (signal && signal.aborted) {
    return { scores: null, judges: [], aborted: true, error: '用户中止' };
  }

  // 超长对话截尾：保留开头 4 轮建立语境 + 最近 14 轮，中间省略（成本与上下文双约束）
  let view = turns;
  if (turns.length > 18) {
    view = [
      ...turns.slice(0, 4),
      { role: 'user', content: `（中间省略 ${turns.length - 18} 轮）` },
      ...turns.slice(-14)
    ];
  }

  const messages = buildMessages(persona, scenario, view);
  const pool = usable.slice(0, 3);
  let settled = await Promise.all(pool.map(j => callJudge({ ...j, messages, signal })));

  // 全部失败时再给一次机会：最常见的失败是被思考吃光 token 导致 JSON 截断，
  // 翻倍 max_tokens 重试一次，比直接判「裁判不可用」划算。
  // 但中止导致的全失败不能重试 —— 那正好是用户最不想继续烧的那一次。
  if (!settled.some(r => r.ok) && !settled.some(r => r.abortedByUser) && !(signal && signal.aborted)) {
    settled = await Promise.all(pool.map(j => callJudge({ ...j, messages, maxTokens: 1800, temperature: 0.1, signal })));
  }

  const okList = settled.filter(r => r.ok);
  if (!okList.length) {
    return {
      scores: null,
      judges: settled,
      error: settled.map(r => r.error).filter(Boolean).join('；') || '全部裁判失败'
    };
  }

  const scores = {};
  const spread = {};
  for (const dim of DIMS) {
    const vals = okList.map(r => r.scores[dim]).filter(Number.isFinite);
    scores[dim] = median(vals);
    spread[dim] = vals.length > 1 ? Math.max(...vals) - Math.min(...vals) : 0;
  }

  return {
    scores,
    roleBreak: okList.some(r => r.roleBreak),
    notes: okList.map(r => r.notes).filter(Boolean).join(' / ').slice(0, 400),
    evidence: okList[0].evidence || {},
    spread,
    judges: settled.map(r => ({
      model: r.model,
      ok: r.ok,
      elapsed: r.elapsed,
      error: r.error || null
    })),
    method: okList.length > 1 ? `median-${okList.length}` : 'single'
  };
}

/** 把裁判 1-5 分映射到 0-100，供校准对比 */
export function judgeTo100(v) {
  if (!Number.isFinite(v)) return null;
  return Math.max(0, Math.min(100, (v - 1) * 25));
}

export { DIMS as JUDGE_DIMS };
