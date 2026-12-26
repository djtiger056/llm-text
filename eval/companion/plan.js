/**
 * 伴侣选型的配置校验、预算真值表、费用粗估与计划指纹（纯函数，无磁盘/网络）。
 *
 * 所有入口（/estimate、/runs、页面）必须共用 buildPlan；页面不重复写预算公式。
 * 价格只是估算：V1 的硬上限是请求数，不是金额。
 */
import { normalizeEndpoint } from '../../llm-endpoint.js';
import {
  DEFAULT_SETTINGS, JUDGE_SETTINGS, DEFAULT_REVIEW_LIMIT, MAX_REVIEW_LIMIT,
  MAX_MODELS, MIN_MODELS, MAX_CHALLENGERS, SUITE_ID, CONTROL_CALLS,
  PROMPT_VERSION, RUBRIC_VERSION, CONTROL_VERSION, POLICY_VERSION, PLAN_VERSION,
  REPORT_VERSION, CHECK_TTL_MS
} from './versions.js';
import { stableStringify, sha256, hashString, isPlainObject } from './util.js';
import { suiteFingerprint, suiteContentFingerprint, trackOfCase, getCase, getPersona } from './suite.js';

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const THINKING_STYLES = [
  'auto', 'aliyun', 'deepseek', 'openai', 'anthropic',
  'anthropic-adaptive', 'anthropic-adaptive-effort', 'thinking', 'none', 'qwen', 'generic'
];
const THINKING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const THINKING_DEFAULT = { enabled: false, style: 'auto', effort: 'medium', budget: null };

/**
 * 规整思考设置。旧客户端不传 thinking = 关闭（与历史行为一致）；
 * enabled/style/effort 都进入 planFingerprint，budget 为空时由 buildThinkingParams 按强度自动取。
 */
export function normalizeThinking(raw, path, errors) {
  if (raw === undefined || raw === null) return { ...THINKING_DEFAULT };
  if (!isPlainObject(raw)) {
    errors.push(err(path, 'thinking 必须是对象'));
    return { ...THINKING_DEFAULT };
  }
  for (const k of Object.keys(raw)) {
    if (!['enabled', 'style', 'effort', 'budget'].includes(k)) {
      errors.push(err(`${path}.${k}`, 'thinking 只支持 enabled / style / effort / budget'));
    }
  }
  const enabled = raw.enabled === undefined ? false : raw.enabled;
  if (typeof enabled !== 'boolean') errors.push(err(`${path}.enabled`, 'thinking.enabled 必须是布尔值'));
  let style = raw.style === undefined || raw.style === null || raw.style === '' ? 'auto' : String(raw.style);
  if (!THINKING_STYLES.includes(style)) errors.push(err(`${path}.style`, `thinking.style 只能是 ${THINKING_STYLES.join(' / ')}`));
  if (style === 'qwen') style = 'aliyun';
  if (style === 'generic') style = 'openai';
  let effort = raw.effort === undefined || raw.effort === null || raw.effort === '' ? 'medium' : String(raw.effort);
  if (!THINKING_EFFORTS.includes(effort)) errors.push(err(`${path}.effort`, `thinking.effort 只能是 ${THINKING_EFFORTS.join(' / ')}`));
  let budget = raw.budget;
  if (budget === undefined || budget === null || budget === '') budget = null;
  else {
    budget = Number(budget);
    if (!Number.isInteger(budget) || budget < 0 || budget > 200000) {
      errors.push(err(`${path}.budget`, 'thinking.budget 必须是 0-200000 的整数（0/留空 = 按强度自动）'));
      budget = null;
    } else if (budget === 0) budget = null;
  }
  return { enabled: enabled === true, style, effort, budget };
}

function err(path, message, code = 'INVALID_INPUT') {
  return { path, message, code };
}

function validPrice(price, path, errors) {
  if (price === undefined || price === null) return null;
  if (!isPlainObject(price)) { errors.push(err(path, 'price 必须是 {input, output, currency}')); return null; }
  const input = Number(price.input);
  const output = Number(price.output);
  if (!Number.isFinite(input) || input < 0) errors.push(err(`${path}.input`, '每百万输入 token 单价必须是非负数'));
  if (!Number.isFinite(output) || output < 0) errors.push(err(`${path}.output`, '每百万输出 token 单价必须是非负数'));
  const currency = String(price.currency || '').toUpperCase();
  if (!CURRENCY_RE.test(currency)) errors.push(err(`${path}.currency`, 'currency 必须是 3 位字母币种，如 CNY / USD'));
  if (errors.some(e => e.path.startsWith(path))) return null;
  return { input, output, currency };
}

function checkUrl(rawUrl, path, errors) {
  const s = String(rawUrl || '').trim();
  if (!s) { errors.push(err(path, 'URL 不能为空')); return null; }
  if (s.length > 1000) { errors.push(err(path, 'URL 过长')); return null; }
  let u;
  try { u = new URL(s); } catch { errors.push(err(path, 'URL 不合法')); return null; }
  if (!['http:', 'https:'].includes(u.protocol)) { errors.push(err(path, 'URL 只允许 http/https')); return null; }
  if (u.username || u.password) { errors.push(err(path, 'URL 不能包含凭据')); return null; }
  // 查询串不进入持久化记录；这里只拒绝明显把 Key 放 query 的常见参数名
  if (/[?&](api[_-]?key|key|token|access[_-]?token|authorization)=/i.test(u.search)) {
    errors.push(err(path, 'URL 查询串不能携带密钥，请使用 runtime.apiKey'));
    return null;
  }
  const normalized = normalizeEndpoint(s);
  let n;
  try { n = new URL(normalized); } catch { errors.push(err(path, 'URL 无法规范化')); return null; }
  if (n.username || n.password) { errors.push(err(path, 'URL 不能包含凭据')); return null; }
  return { raw: s, normalized, host: n.host, origin: n.origin };
}

function seriesOf(model) {
  return String(model || '').trim().toLowerCase().split(/[/:]/).pop().split(/[-_]/).filter(Boolean)[0] || '';
}

function sameRoute(a, b) {
  return a.normalized === b.normalized && String(a.model).trim() === String(b.model).trim();
}

/**
 * 校验并规整请求里的配置。不读取凭据，不展开保存 req.body。
 * @param {object} raw
 * @param {{suite: object}} opts
 */
export function prepareConfig(raw, { suite } = {}) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [err('$', '请求体必须是对象')], warnings, config: null };
  }
  if (raw.suiteId !== undefined && raw.suiteId !== SUITE_ID) {
    errors.push(err('suiteId', `未知题包：${String(raw.suiteId).slice(0, 40)}`, 'UNKNOWN_SUITE'));
  }
  const mode = raw.mode === undefined ? 'full' : raw.mode;
  if (!['screen', 'full'].includes(mode)) errors.push(err('mode', 'mode 只能是 screen 或 full'));
  const priority = raw.priority === undefined ? 'im' : raw.priority;
  if (!['im', 'rp', 'split'].includes(priority)) errors.push(err('priority', 'priority 只能是 im / rp / split'));

  const reviewLimit = raw.reviewLimit === undefined ? DEFAULT_REVIEW_LIMIT : raw.reviewLimit;
  if (!Number.isInteger(reviewLimit) || reviewLimit < 0 || reviewLimit > MAX_REVIEW_LIMIT) {
    errors.push(err('reviewLimit', `reviewLimit 必须是 0-${MAX_REVIEW_LIMIT} 的整数`));
  }

  const rawSettings = isPlainObject(raw.settings) ? raw.settings : {};
  for (const k of Object.keys(raw.settings && typeof raw.settings === 'object' ? raw.settings : {})) {
    if (!['temperature', 'maxTokens'].includes(k)) {
      errors.push(err(`settings.${k}`, 'settings 只支持 temperature 与 maxTokens'));
    }
  }
  const temperature = rawSettings.temperature === undefined ? DEFAULT_SETTINGS.temperature : rawSettings.temperature;
  const maxTokens = rawSettings.maxTokens === undefined ? DEFAULT_SETTINGS.maxTokens : rawSettings.maxTokens;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    errors.push(err('settings.temperature', 'temperature 必须是 0-2 的有限数值（0 有效）'));
  }
  if (!Number.isInteger(maxTokens) || maxTokens < 120 || maxTokens > 2000) {
    errors.push(err('settings.maxTokens', 'maxTokens 必须是 120-2000 的整数'));
  }

  const modelsRaw = Array.isArray(raw.models) ? raw.models : null;
  if (!modelsRaw) {
    errors.push(err('models', 'models 必须是数组'));
  } else {
    if (modelsRaw.length < MIN_MODELS || modelsRaw.length > MAX_MODELS) {
      errors.push(err('models', `需要 1 个参照 + 1-${MAX_CHALLENGERS} 个候选，共 ${MIN_MODELS}-${MAX_MODELS} 个模型`));
    }
  }
  const models = [];
  const seenAlias = new Set();
  if (modelsRaw) {
    modelsRaw.forEach((m, i) => {
      const base = `models[${i}]`;
      if (!isPlainObject(m)) { errors.push(err(base, '模型项必须是对象')); return; }
      const alias = String(m.id === undefined ? '' : m.id);
      if (!ALIAS_RE.test(alias)) errors.push(err(`${base}.id`, '模型临时别名需为 1-32 位字母数字/下划线/连字符'));
      else if (seenAlias.has(alias)) errors.push(err(`${base}.id`, `模型别名重复：${alias}`));
      else seenAlias.add(alias);
      const urlInfo = checkUrl(m.url, `${base}.url`, errors);
      const modelName = String(m.model || '').trim();
      if (!modelName) errors.push(err(`${base}.model`, 'model 不能为空'));
      if (modelName.length > 120) errors.push(err(`${base}.model`, 'model 名称过长'));
      let label = String(m.label === undefined || m.label === null || m.label === '' ? (modelName || `模型${i + 1}`) : m.label).trim();
      if (!label) label = `模型${i + 1}`;
      if (label.length > 60) { errors.push(err(`${base}.label`, 'label 最长 60 字')); label = label.slice(0, 60); }
      const price = validPrice(m.price, `${base}.price`, errors);
      const thinking = normalizeThinking(m.thinking, `${base}.thinking`, errors);
      models.push({
        alias,
        label,
        url: urlInfo ? urlInfo.normalized : '',
        rawUrl: urlInfo ? urlInfo.raw : '',
        safeHost: urlInfo ? urlInfo.host : '',
        model: modelName,
        price,
        thinking,
        role: 'challenger'
      });
    });
  }

  let judge = null;
  if (raw.judge !== undefined && raw.judge !== null) {
    if (!isPlainObject(raw.judge)) {
      errors.push(err('judge', 'judge 必须是对象或 null'));
    } else {
      const j = raw.judge;
      const alias = String(j.id === undefined || j.id === '' ? 'judge' : j.id);
      if (!ALIAS_RE.test(alias)) errors.push(err('judge.id', '裁判临时别名需为 1-32 位字母数字/下划线/连字符'));
      else if (seenAlias.has(alias)) errors.push(err('judge.id', `裁判别名与模型别名冲突：${alias}`));
      else seenAlias.add(alias);
      const urlInfo = checkUrl(j.url, 'judge.url', errors);
      const modelName = String(j.model || '').trim();
      if (!modelName) errors.push(err('judge.model', '裁判 model 不能为空'));
      if (modelName.length > 120) errors.push(err('judge.model', '裁判 model 名称过长'));
      let label = String(j.label === undefined || j.label === null || j.label === '' ? (modelName || '裁判') : j.label).trim();
      if (label.length > 60) { errors.push(err('judge.label', '裁判 label 最长 60 字')); label = label.slice(0, 60); }
      const price = validPrice(j.price, 'judge.price', errors);
      const thinking = normalizeThinking(j.thinking, 'judge.thinking', errors);
      judge = {
        alias,
        label: label || '裁判',
        url: urlInfo ? urlInfo.normalized : '',
        rawUrl: urlInfo ? urlInfo.raw : '',
        safeHost: urlInfo ? urlInfo.host : '',
        model: modelName,
        price,
        thinking,
        role: 'judge'
      };
    }
  }

  // 角色归属
  const referenceId = String(raw.referenceId === undefined ? '' : raw.referenceId);
  const ref = models.find(m => m.alias === referenceId);
  if (!referenceId) errors.push(err('referenceId', '必须指定参照模型 referenceId'));
  else if (!ref) errors.push(err('referenceId', `referenceId 不在 models 中：${referenceId}`));
  if (ref) {
    ref.role = 'reference';
    const challengers = models.filter(m => m.alias !== referenceId);
    if (challengers.length < 1) errors.push(err('models', '至少需要 1 个候选模型（参照之外）'));
    if (challengers.length > MAX_CHALLENGERS) errors.push(err('models', `候选最多 ${MAX_CHALLENGERS} 个`));
  }

  // 重复路由：同 URL + 同模型 + 同参数，无法区分谁是谁；拒绝
  for (let i = 0; i < models.length; i += 1) {
    for (let j = i + 1; j < models.length; j += 1) {
      if (sameRoute(models[i], models[j])) {
        errors.push(err(`models[${j}]`, `与 models[${i}] 是完全相同的路由和模型，请显式区分或删除重复项`, 'DUPLICATE_MODEL'));
      }
    }
  }

  const challengerAliases = models.filter(m => m.role === 'challenger').map(m => m.alias);
  let finalist = raw.finalist === undefined || raw.finalist === null || raw.finalist === '' ? 'auto' : String(raw.finalist);
  if (finalist !== 'auto' && !challengerAliases.includes(finalist)) {
    errors.push(err('finalist', 'finalist 必须是 auto 或一个候选模型别名'));
  }
  if (mode === 'full' && !judge && models.length > 2 && finalist === 'auto') {
    errors.push(err('finalist', '无裁判且 3-4 个模型跑 full 时必须显式指定 1 个复选对象', 'FINALIST_REQUIRED'));
  }
  if (mode === 'screen' && finalist !== 'auto') {
    warnings.push({ code: 'FINALIST_IGNORED_IN_SCREEN', message: '快筛不进复选，finalist 设置不会生效' });
    finalist = 'auto';
  }
  if (mode === 'full' && finalist !== 'auto') {
    warnings.push({ code: 'EXPLICIT_FINALIST', message: `复选对象由人工指定（${finalist}），报告将标注` });
  }
  if (finalist === 'auto' && mode === 'full' && models.length === 2) {
    warnings.push({ code: 'SINGLE_CHALLENGER', message: '仅 1 个挑战者：只要双方可执行即直接复选，不以快筛结果跳过' });
  }

  // 裁判同系列提醒
  if (judge) {
    for (const m of models) {
      if (m.model.toLowerCase() === judge.model.toLowerCase()) {
        warnings.push({ code: 'JUDGE_SELF_PREFERENCE', message: `裁判与「${m.label}」使用同一模型，存在自评偏差风险` });
      } else if (seriesOf(m.model) && seriesOf(m.model) === seriesOf(judge.model)) {
        warnings.push({ code: 'JUDGE_SAME_SERIES', message: `裁判与「${m.label}」属于同一模型系列，存在自评偏差风险` });
      }
    }
  }
  if (!judge) {
    warnings.push({ code: 'NO_JUDGE', message: '未配置裁判：仅有人工盲选与规则定位，不自动选型、不产出 trial' });
  }
  if (reviewLimit === 0) {
    warnings.push({ code: 'NO_HUMAN_REVIEW', message: 'reviewLimit=0：纯自动回归，不产出人工确认或 trial' });
  }
  if (mode === 'screen') {
    warnings.push({ code: 'SCREEN_ONLY', message: '快筛不进入多轮复选，不能给出 trial 结论' });
  }
  if (models.some(m => m.thinking && m.thinking.enabled) || (judge && judge.thinking && judge.thinking.enabled)) {
    warnings.push({ code: 'THINKING_ENABLED', message: '已开启思考：思考 token 会让实际用量/费用高于粗估，且响应可能更慢；以账单与 usage 为准' });
  }

  const config = {
    suiteId: SUITE_ID,
    mode,
    priority,
    referenceId,
    finalist,
    models,
    judge,
    settings: { temperature, maxTokens },
    reviewLimit,
    judgeSettings: { ...JUDGE_SETTINGS }
  };
  return { ok: errors.length === 0, errors, warnings, config };
}

export function versionsOf(suite) {
  return {
    suiteVersion: suite.version,
    suiteFingerprint: suiteFingerprint(suite),
    promptVersion: PROMPT_VERSION,
    rubricVersion: RUBRIC_VERSION,
    controlVersion: CONTROL_VERSION,
    policyVersion: POLICY_VERSION,
    planVersion: PLAN_VERSION,
    reportVersion: REPORT_VERSION
  };
}

/** 计划指纹：包含题包、模型/角色与价格口径、参数、控制题需求与版本；不含凭据。 */
export function planFingerprint(config, suite, { controlRequired = false } = {}) {
  const body = {
    planVersion: PLAN_VERSION,
    suiteId: SUITE_ID,
    versions: versionsOf(suite),
    mode: config.mode,
    priority: config.priority,
    referenceId: config.referenceId,
    finalist: config.finalist,
    models: config.models.map(m => ({
      alias: m.alias, label: m.label, url: m.url, model: m.model, role: m.role, price: m.price || null,
      thinking: m.thinking || null
    })),
    judge: config.judge ? {
      alias: config.judge.alias, label: config.judge.label, url: config.judge.url,
      model: config.judge.model, price: config.judge.price || null,
      thinking: config.judge.thinking || null
    } : null,
    settings: config.settings,
    judgeSettings: config.judgeSettings,
    reviewLimit: config.reviewLimit,
    controlRequired: !!controlRequired
  };
  return sha256(stableStringify(body));
}

function fmt(n) { return Math.round(n); }

/**
 * 预算真值表（与实现计划 §5.2 一致）：
 *   生成 = M*S + F*2*L；计划对 = S*(M-1) + F*D；常规裁判 = 计划对*2*J；
 *   自检 = J && controlRequired ? 6 : 0。
 */
export function computeCallBudget(config, suite) {
  const M = config.models.length;
  const S = suite.shortCases.length;
  const D = suite.dialogues.length;
  const L = suite.dialogues.reduce((a, d) => a + d.turns.length, 0);
  const J = config.judge ? 1 : 0;
  const F = config.mode === 'full' ? 1 : 0;
  const screenGeneration = M * S;
  const deepGeneration = F * 2 * L;
  const screenPairs = S * (M - 1);
  const deepPairs = F * D;
  const screenJudgments = screenPairs * 2 * J;
  const deepJudgments = deepPairs * 2 * J;
  const control = J && config.controlRequired ? CONTROL_CALLS : 0;
  const generation = screenGeneration + deepGeneration;
  const judgment = screenJudgments + deepJudgments;
  const pairs = screenPairs + deepPairs;
  return {
    models: M, shortCases: S, dialogues: D, deepTurns: L, judge: J, finalist: F,
    generation, judgment, control,
    max: generation + judgment + control,
    pairs, screenPairs, deepPairs,
    screenGeneration, deepGeneration,
    screenJudgments, deepJudgments
  };
}

/* ----------------------------- 估算（粗估，非账单） ----------------------------- */

const CHARS_PER_TOKEN = 1.6; // 中文粗估；无分词器，仅作量级参考
const AVG_REPLY_TOKENS_LOW = 60; // 假设平均回复 60 tokens
const JUDGE_REASON_TOKENS_LOW = 140;
const ROLE_OVERHEAD_TOKENS = 6;

function tok(chars) { return Math.ceil(chars / CHARS_PER_TOKEN); }

function systemFor(suite, c) {
  const p = getPersona(suite, c.persona);
  return [suite.modes[p.mode], p.card, c.context].join('\n');
}

function shortChars(suite, c) {
  const history = (c.history || []).reduce((a, m) => a + m.content.length + 8, 0);
  return systemFor(suite, c).length + history + c.user.length + ROLE_OVERHEAD_TOKENS * 2;
}

function dialogueInputChars(suite, d, replyChars) {
  const sys = systemFor(suite, d).length;
  let total = 0;
  for (let i = 0; i < d.turns.length; i += 1) {
    let chars = sys + ROLE_OVERHEAD_TOKENS;
    for (let j = 0; j <= i; j += 1) chars += d.turns[j].length + 4;
    for (let j = 0; j < i; j += 1) chars += replyChars + 4;
    total += chars;
  }
  return total;
}

function transcriptCharsForPair(suite, caseId, replyChars) {
  const c = getCase(suite, caseId);
  if (!c) return 0;
  if (c.turns) {
    let chars = 0;
    for (const t of c.turns) chars += t.length + 6;
    chars += c.turns.length * replyChars * 2;
    return chars;
  }
  const hist = (c.history || []).reduce((a, m) => a + m.content.length + 6, 0);
  return hist + c.user.length + 6 + replyChars * 2;
}

function judgeCallChars(suite, caseId, replyChars, isControl = false) {
  // 审题规则（SYSTEM_PROMPT 约 1900 字）+ 简卡/上下文/观察点/输出要求约 1200 字 + 包装；
  // 取 2800 字符作为固定开销，避免把裁判 token 估得明显偏低。
  const base = 2800;
  if (isControl) return base + 420;
  return base + transcriptCharsForPair(suite, caseId, replyChars);
}

/**
 * 粗估 token 与价格。假设会写进返回值，不承诺精确扣费上限。
 */
export function estimateTokensAndPrice(config, suite, budget) {
  const S = suite.shortCases;
  const D = suite.dialogues;
  const M = config.models.length;
  const ref = config.models.find(m => m.role === 'reference');
  const challengers = config.models.filter(m => m.role === 'challenger');
  let deepChallenger = null;
  if (config.mode === 'full') {
    if (config.finalist !== 'auto') deepChallenger = challengers.find(m => m.alias === config.finalist) || null;
    else if (challengers.length === 1) deepChallenger = challengers[0];
    else deepChallenger = null; // 多候选 auto：只能确定最多 1 个进入复选
  }

  const lowReplyChars = AVG_REPLY_TOKENS_LOW * CHARS_PER_TOKEN;
  const highReplyChars = config.settings.maxTokens * CHARS_PER_TOKEN;

  const genByModel = new Map();
  const addGen = (model, key, low, high) => {
    if (!genByModel.has(model.alias)) genByModel.set(model.alias, { low: 0, high: 0 });
    const row = genByModel.get(model.alias);
    row.low += low; row.high += high;
  };
  let deepUnknownChallenger = false;
  for (const m of config.models) {
    let low = 0; let high = 0;
    for (const c of S) {
      low += shortChars(suite, c) + AVG_REPLY_TOKENS_LOW;
      high += shortChars(suite, c) + config.settings.maxTokens;
    }
    if (config.mode === 'full' && (m.role === 'reference' || (deepChallenger && m.alias === deepChallenger.alias))) {
      for (const d of D) {
        low += tok(dialogueInputChars(suite, d, lowReplyChars)) + d.turns.length * AVG_REPLY_TOKENS_LOW;
        high += tok(dialogueInputChars(suite, d, highReplyChars)) + d.turns.length * config.settings.maxTokens;
      }
    } else if (config.mode === 'full' && m.role === 'challenger' && config.finalist === 'auto' && challengers.length > 1) {
      deepUnknownChallenger = true;
    }
    addGen(m, 'generation', low, high);
  }

  // 生成 prompt tokens 需要按字符算，上面 low/high 已混入 completion；拆开重算
  const genPrompt = new Map();
  const genCompletion = new Map();
  const bump = (map, alias, n) => map.set(alias, (map.get(alias) || 0) + n);
  for (const m of config.models) {
    let prompt = 0;
    for (const c of S) prompt += tok(shortChars(suite, c));
    if (config.mode === 'full' && (m.role === 'reference' || (deepChallenger && m.alias === deepChallenger.alias))) {
      for (const d of D) {
        prompt += tok(dialogueInputChars(suite, d, lowReplyChars));
        prompt += tok(dialogueInputChars(suite, d, highReplyChars));
        prompt = Math.ceil(prompt / 2); // 低/高假设各算一次取中
      }
    }
    bump(genPrompt, m.alias, prompt);
    let completion = S.length * AVG_REPLY_TOKENS_LOW;
    if (config.mode === 'full' && (m.role === 'reference' || (deepChallenger && m.alias === deepChallenger.alias))) {
      completion += budget.deepTurns * AVG_REPLY_TOKENS_LOW;
    }
    bump(genCompletion, m.alias, completion);
  }

  // 裁判：按每个配对两侧完整转录
  const judgeCandidates = config.judge ? [config.judge] : [];
  let judgePromptLow = 0;
  let judgePromptHigh = 0;
  if (config.judge) {
    const shortPairs = budget.screenPairs;
    const deepPairs = budget.deepPairs;
    const avgShortChars = S.reduce((a, c) => a + c.user.length, 0) / S.length;
    for (let i = 0; i < shortPairs; i += 1) {
      const c = S[i % S.length];
      judgePromptLow += tok(judgeCallChars(suite, c.id, lowReplyChars));
      judgePromptHigh += tok(judgeCallChars(suite, c.id, highReplyChars));
    }
    for (let i = 0; i < deepPairs; i += 1) {
      const d = D[i % D.length];
      judgePromptLow += tok(judgeCallChars(suite, d.id, lowReplyChars));
      judgePromptHigh += tok(judgeCallChars(suite, d.id, highReplyChars));
    }
    // 每个配对 2 个方向
    judgePromptLow = Math.ceil(judgePromptLow * 2);
    judgePromptHigh = Math.ceil(judgePromptHigh * 2);
    // 控制题（若需要）
    if (budget.control) {
      const per = tok(judgeCallChars(suite, null, lowReplyChars, true));
      judgePromptLow += per * budget.control;
      judgePromptHigh += per * budget.control;
    }
  }

  const genPromptTotal = [...genPrompt.values()].reduce((a, b) => a + b, 0);
  const genCompletionLow = [...genCompletion.values()].reduce((a, b) => a + b, 0);
  const genCompletionHigh = S.length * config.settings.maxTokens * M
    + (config.mode === 'full' ? (deepChallenger || challengers.length === 1 ? 2 : 2) * budget.deepTurns * config.settings.maxTokens : 0);
  const judgeOutLow = budget.judgment * JUDGE_REASON_TOKENS_LOW + budget.control * 60;
  const judgeOutHigh = (budget.judgment + budget.control) * JUDGE_SETTINGS.maxTokens;
  const judgePromptTotal = Math.round((judgePromptLow + judgePromptHigh) / 2);

  const low = {
    promptTokens: genPromptTotal + judgePromptLow,
    completionTokens: genCompletionLow + judgeOutLow,
    totalTokens: genPromptTotal + judgePromptLow + genCompletionLow + judgeOutLow
  };
  const high = {
    promptTokens: genPromptTotal + judgePromptHigh,
    completionTokens: genCompletionHigh + judgeOutHigh,
    totalTokens: genPromptTotal + judgePromptHigh + genCompletionHigh + judgeOutHigh
  };

  const tokenEstimate = {
    method: 'coarse-char-ratio',
    charsPerToken: CHARS_PER_TOKEN,
    assumptions: [
      `按字符数 / ${CHARS_PER_TOKEN} 粗估 token，未使用真实分词器`,
      `输入含 system + 固定历史 + 全部用户台词；多轮含本模型此前回复（低假设 ${AVG_REPLY_TOKENS_LOW} tokens/句）`,
      `输出高假设按 maxTokens=${config.settings.maxTokens} 封顶，裁判输出按 maxTokens=${JUDGE_SETTINGS.maxTokens}`,
      '不含请求头、JSON 包装、缓存命中与供应商重试（本实现不重试）',
      deepUnknownChallenger ? '多候选自动筛选最多 1 个进入复选；token/价格上限按 2 个复选会话估算' : ''
    ].filter(Boolean),
    low,
    high,
    controlCalls: budget.control,
    note: '估算不是账单；V1 以请求数 maxCalls 为硬上限，金额仅为量级提醒'
  };

  // 价格
  const targets = [...config.models, ...judgeCandidates];
  for (const m of targets) {
    if (!m.price) {
      const missing = targets.filter(t => !t.price).map(t => t.label);
      return {
        tokenEstimate,
        priceEstimate: {
          known: false,
          reason: 'missing_price',
          currency: null,
          missing,
          note: `缺少单价：${missing.join('、')}；费用未知，不会按 0 计`
        }
      };
    }
  }
  const currencies = [...new Set(targets.map(t => t.price.currency))];
  if (currencies.length > 1) {
    return {
      tokenEstimate,
      priceEstimate: {
        known: false,
        reason: 'mixed_currency',
        currency: null,
        currencies,
        note: '模型单价币种不一致，无法合并为一个金额'
      }
    };
  }
  const currency = currencies[0];
  const round = n => Math.round(n * 1e6) / 1e6;
  const costOf = (model, promptTokens, completionTokens) => (
    (promptTokens / 1e6) * model.price.input + (completionTokens / 1e6) * model.price.output
  );
  // 生成按模型拆分（高假设给每个候选都算 12 道快筛；复选给 ref + 1 个挑战者）
  let lowAmt = 0;
  let highAmt = 0;
  for (const m of config.models) {
    const p = genPrompt.get(m.alias) || 0;
    const cLow = genCompletion.get(m.alias) || 0;
    let cHigh = S.length * config.settings.maxTokens;
    if (config.mode === 'full' && (m.role === 'reference' || (deepChallenger && m.alias === deepChallenger.alias) || (m.role === 'challenger' && challengers.length === 1 && config.finalist === 'auto'))) {
      cHigh += budget.deepTurns * config.settings.maxTokens;
    }
    lowAmt += costOf(m, p, cLow);
    highAmt += costOf(m, p, cHigh);
  }
  let judgeLowAmt = 0;
  let judgeHighAmt = 0;
  if (config.judge) {
    judgeLowAmt = costOf(config.judge, judgePromptLow, judgeOutLow);
    judgeHighAmt = costOf(config.judge, judgePromptHigh, judgeOutHigh);
  }
  const priceEstimate = {
    known: true,
    currency,
    low: round(lowAmt + judgeLowAmt),
    high: round(highAmt + judgeHighAmt),
    byRole: {
      generation: { low: round(lowAmt), high: round(highAmt) },
      judgment: { low: round(judgeLowAmt), high: round(judgeHighAmt) },
      control: config.judge && budget.control ? {
        low: round(costOf(config.judge, tok(judgeCallChars(suite, null, lowReplyChars, true)) * budget.control, budget.control * 60)),
        high: round(costOf(config.judge, tok(judgeCallChars(suite, null, highReplyChars, true)) * budget.control, budget.control * JUDGE_SETTINGS.maxTokens))
      } : { low: 0, high: 0 }
    },
    note: '按每百万 token 单价与粗估 token 计算；实际以供应商账单为准'
  };
  return { tokenEstimate, priceEstimate };
}

/**
 * 构建完整计划（估算与启动共用）。
 * @param {object} raw 请求配置
 * @param {{suite: object, controlRequired?: boolean, controlCached?: boolean, forRun?: boolean}} opts
 */
export function buildPlan(raw, { suite, controlRequired = false, controlCached = false, forRun = false } = {}) {
  const prepared = prepareConfig(raw, { suite });
  const errors = prepared.errors.slice();
  const warnings = prepared.warnings.slice();
  if (!suite) errors.push(err('$', '题包不可用', 'SUITE_UNAVAILABLE'));
  if (errors.length || !prepared.config) return { ok: false, errors, warnings, plan: null, config: null };
  const config = { ...prepared.config, controlRequired: !!controlRequired };
  const fp = planFingerprint(config, suite, { controlRequired: !!controlRequired });
  const budget = computeCallBudget(config, suite);
  const { tokenEstimate, priceEstimate } = estimateTokensAndPrice(config, suite, budget);
  const versions = versionsOf(suite);

  const estimateWarnings = warnings.slice();
  if (priceEstimate.known === false) {
    estimateWarnings.push({ code: 'PRICE_UNKNOWN', message: priceEstimate.note || '费用未知（缺单价）' });
  }
  if (budget.control) {
    estimateWarnings.push({ code: 'CONTROL_REQUIRED', message: `首次使用或裁判配置变化，需要 ${CONTROL_CALLS} 次控制题自检；未通过不会进入生成` });
  } else if (config.judge) {
    estimateWarnings.push({ code: 'CONTROL_CACHED', message: '裁判自检仍在 7 天有效期内，本批不重复扣自检调用' });
  }

  const plan = {
    suiteId: SUITE_ID,
    mode: config.mode,
    priority: config.priority,
    referenceId: config.referenceId,
    requestedFinalist: config.finalist,
    selectedFinalist: null,
    selectionReason: null,
    settings: config.settings,
    judgeSettings: config.judgeSettings,
    reviewLimit: config.reviewLimit,
    controlRequired: !!controlRequired,
    controlCached: !!controlCached,
    planFingerprint: fp,
    versions,
    estimatedCalls: {
      generation: budget.generation,
      judgment: budget.judgment,
      control: budget.control,
      max: budget.max,
      pairs: budget.pairs,
      screenPairs: budget.screenPairs,
      deepPairs: budget.deepPairs,
      screenGeneration: budget.screenGeneration,
      deepGeneration: budget.deepGeneration,
      screenJudgments: budget.screenJudgments,
      deepJudgments: budget.deepJudgments
    },
    tokenEstimate,
    priceEstimate,
    warnings: estimateWarnings
  };
  return { ok: true, errors: [], warnings: estimateWarnings, plan, config, budget, versions, planFingerprint: fp };
}

/**
 * sampleKey：同题同条件的样本指纹。不包含候选/渠道/模型/回复/裁判/review。
 */
export function buildSampleKey({ suite, caseId, settings, repeatId = 0 }) {
  const c = getCase(suite, caseId);
  if (!c) throw new Error(`未知题目：${caseId}`);
  const p = getPersona(suite, c.persona);
  const versions = versionsOf(suite);
  const common = {
    v: 1,
    suiteVersion: versions.suiteVersion,
    suiteFingerprint: versions.suiteFingerprint,
    caseId,
    mode: p.mode,
    personaCard: p.card,
    context: c.context,
    settings: { temperature: settings.temperature, maxTokens: settings.maxTokens },
    repeatId
  };
  const body = c.turns !== undefined
    ? { ...common, kind: 'dialogue', turns: c.turns }
    : { ...common, kind: 'short', history: c.history || [], user: c.user };
  return sha256(stableStringify(body));
}

export { suiteContentFingerprint, suiteFingerprint, hashString };
export const planPaths = { planFingerprint };
