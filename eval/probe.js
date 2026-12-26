/**
 * 经典模式三态探针（probeVersion: 2）
 *
 * 旧版 runner 用 `checkProbe(out.content, check.expect)` 在整段探针回复里做子串匹配：
 * 「1.不是阿哲。2.不是24岁。3.不在杭州。4.不叫豆豆。」因为整段里出现了 4 个 expect，
 * 四题全被判命中。这里把它拆成纯函数、可单测的四层：
 *
 *   1. selectScriptWindow / buildProbePacket —— 短窗只考「实际发出的用户话里出现过」的剧本事实；
 *      探针题按 q1..qn 编号，不把 expect/答案发给被测模型；
 *   2. parseProbeAnswers —— 优先严格 JSON 对象，退化到明确的题号分段；
 *      缺题、重复编号、越界、无题号、截断都不能从别题补命中；
 *   3. evaluateProbe —— 先看对象/肯否/有效值，再看关键词，输出 hit/miss/unknown 三态；
 *      有限规则只处理常见中文肯否/纠正/数字/人名，拿不准一律 unknown；
 *   4. summarizeProbes —— 全链路唯一的探针汇总口径（accuracy 只让 hit/miss 进分母）。
 *
 * 兼容：旧记录只有布尔 `hit`（没有 state），按 true→hit / false→miss 回读；
 * 旧 `type === 'probe-error'` 的合成记录按 error 回读，不算 miss。
 *
 * 说明：规则并不理解全部中文否定/指代。这里的原则是「宁可 unknown，不可误 hit」；
 * unknown 不计入准确率，也绝不被前端显示成答错。
 */

/* ========================================================================== */
/* 一、文本归一化与小工具                                                       */
/* ========================================================================== */

export const PROBE_VERSION = 2;

/** NFKC（全角→半角、兼容字符归一）、小写、去零宽，保留中文与标点 */
export function normalizeProbeText(input) {
  return String(input == null ? '' : input)
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\r\n?/g, '\n')
    .toLowerCase();
}

/** 去掉空白与标点后的紧凑文本：用于关键词/别名包含判断 */
export function compactProbeText(input) {
  return normalizeProbeText(input).replace(/[\s，。！？、,.!?；;：:（）()「」『』“”"'‘’【】\[\]《》<>…—\-~～·]/g, '');
}

function clip(s, max = 80) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function head(arr, n = 12) {
  return arr.slice(0, n);
}

/* ========================================================================== */
/* 二、中文数字 / 数量 / 时刻                                                    */
/* ========================================================================== */

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
const CN_NUM_CHARS = '零〇一二两三四五六七八九十百千万';

/**
 * 中文整数/小数 → number；不合法返回 null。
 * 支持 二十四、二十八、四十五、五百、一百零二、两千、一万二千、两、0.5 等。
 */
export function chineseToNumber(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (!/^[零〇一二两三四五六七八九十百千万]+$/.test(raw)) return null;
  let total = 0;
  let section = 0;
  let number = 0;
  let any = false;
  for (const ch of raw) {
    if (ch in CN_DIGIT) {
      number = CN_DIGIT[ch];
      any = true;
    } else {
      const unit = CN_UNIT[ch];
      if (unit === 10000) {
        section = (section + number) * unit;
        total += section;
        section = 0;
        number = 0;
      } else {
        if (number === 0) number = 1;
        section += number * unit;
        number = 0;
      }
      any = true;
    }
  }
  if (!any) return null;
  return total + section + number;
}

function numFromText(str) {
  if (/^\d+(?:\.\d+)?$/.test(str)) return Number(str);
  return chineseToNumber(str);
}

/** 时长单位 → 分钟（同量纲换算，避免「十年」命中「十分钟」） */
const DURATION_UNITS = {
  分钟: 1, 分: 1,
  个小时: 60, 小时: 60, 钟头: 60, 个钟头: 60,
  天: 1440, 周: 10080, 星期: 10080, 个月: 43200, 年: 525600
};

const UNIT_ALT = '分钟|分|个小时|小时|个钟头|钟头|个月|个|版|次|遍|回|块|元|天|周|星期|年|只|条|位|名|人|句|首|杯|碗|张|层|楼|件|套|台|辆|本|支|瓶|包|袋|盒|份|顿|场|趟|圈|步|篇|岁|%';

/**
 * 数字描述符：
 *   kind: clock | percent | duration | age | money | count | number
 *   face: 字面数值（3% → 3，十分钟 → 10）
 *   base: 同量纲换算值（时长→分钟；clock→当天分钟数；其余 = face）
 * 比较规则见 descriptorsMatch。
 */
function makeNumberDescriptor(value, unit) {
  if (!Number.isFinite(value)) return null;
  if (!unit) return { kind: 'number', face: value, base: value };
  if (unit === '岁') return { kind: 'age', face: value, base: value };
  if (unit === '块' || unit === '元') return { kind: 'money', face: value, base: value };
  if (unit === '%') return { kind: 'percent', face: value, base: value };
  if (Object.prototype.hasOwnProperty.call(DURATION_UNITS, unit)) {
    return { kind: 'duration', face: value, base: value * DURATION_UNITS[unit] };
  }
  return { kind: 'count', face: value, base: value };
}

function makeClockDescriptor(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0 || minutes >= 24 * 60) return null;
  return { kind: 'clock', face: minutes, base: minutes };
}

function sameNumber(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-9;
}

/** 描述符语义相等：对象/有效值先于字面包含（124 永远不等于 24） */
function descriptorsMatch(expected, actual) {
  if (!expected || !actual) return false;
  if (expected.kind === 'clock' || actual.kind === 'clock') {
    return expected.kind === actual.kind && sameNumber(expected.base, actual.base);
  }
  if (expected.kind === 'number' || actual.kind === 'number') {
    return sameNumber(expected.face, actual.face);
  }
  if (expected.kind !== actual.kind) return false;
  return sameNumber(expected.base, actual.base);
}

const ALIAS_GENERAL_RE = new RegExp(
  `^([${CN_NUM_CHARS}]+|\\d+(?:\\.\\d+)?)(${UNIT_ALT})?$`
);
const ALIAS_CLOCK_RE = new RegExp(`^([${CN_NUM_CHARS}\\d]{1,3})点(半|一刻|三刻|([${CN_NUM_CHARS}\\d]{1,3})分?)?$`);
const ALIAS_CLOCK_COLON_RE = /^(\d{1,2}):(\d{2})$/;
const ALIAS_PERCENT_CN_RE = new RegExp(`^百分之([${CN_NUM_CHARS}\\d]+(?:\\.\\d+)?)$`);
const ALIAS_PERCENT_RE = /^(\d+(?:\.\d+)?)%$/;

/** 把整条 expect 别名解析成数字描述符；不是纯数值/数量短语则返回 null */
export function parseNumericAlias(alias) {
  const plain = normalizeProbeText(alias).replace(/\s+/g, '');
  let m = plain.match(ALIAS_CLOCK_COLON_RE);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h <= 24 && mi < 60) return makeClockDescriptor(h * 60 + mi);
    return null;
  }
  const c = compactProbeText(alias);
  if (!c) return null;
  m = c.match(ALIAS_PERCENT_CN_RE);
  if (m) {
    const n = numFromText(m[1]);
    return n == null ? null : makeNumberDescriptor(n, '%');
  }
  m = c.match(ALIAS_PERCENT_RE);
  if (m) return makeNumberDescriptor(Number(m[1]), '%');
  m = c.match(ALIAS_CLOCK_RE);
  if (m) {
    const h = numFromText(m[1]);
    if (h == null || h > 24) return null;
    let mi = 0;
    if (m[2] === '半') mi = 30;
    else if (m[2] === '一刻') mi = 15;
    else if (m[2] === '三刻') mi = 45;
    else if (m[3]) {
      mi = numFromText(m[3]);
      if (mi == null || mi >= 60) return null;
    }
    return makeClockDescriptor(h * 60 + mi);
  }
  m = c.match(ALIAS_GENERAL_RE);
  if (m) {
    const n = numFromText(m[1]);
    if (n == null) return null;
    return makeNumberDescriptor(n, m[2] || null);
  }
  return null;
}

const VAGUE_QTY_RE = /(?:十几|几十|几|好几|好多|若干|不少|二十多|三十多|四十多|五十多|六十多|七十多|八十多|九十多)/;
const APPROX_PREFIX_RE = /(?:大概|大约|差不多|将近|接近|快|不到|超过|至少|最多|不止|约|估计|可能|也许|好像)$/;

/**
 * 从一段回答里抽取数字 token（带位置、是否约数）。时钟/百分比优先占用位置，
 * 再扫一般数量，避免重复计数。
 * @returns {{tokens: Array, vague: boolean}}
 */
export function scanNumericTokens(text) {
  const s = normalizeProbeText(text);
  const tokens = [];
  const occupied = [];
  const overlap = (a, b) => occupied.some(([x, y]) => a < y && b > x);
  const push = (t) => { tokens.push(t); occupied.push([t.index, t.end]); };
  const walk = (re, fn) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) {
      if (m[0].length === 0) { re.lastIndex += 1; continue; }
      const start = m.index;
      const end = m.index + m[0].length;
      if (overlap(start, end)) continue;
      const tok = fn(m, start, end);
      if (tok) push(tok);
    }
  };

  // 1) 6:30 / 18：05（NFKC 后冒号已是半角）
  walk(/(\d{1,2})\s*:\s*(\d{2})(?!\d)/g, (m, start, end) => {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 24 || mi >= 60) return null;
    const desc = makeClockDescriptor(h * 60 + mi);
    return desc ? { index: start, end, raw: m[0].trim(), desc, approx: false, type: 'clock' } : null;
  });

  // 2) 六点半 / 6点30 / 三点
  walk(new RegExp(`([${CN_NUM_CHARS}\\d]{1,3})\\s*点\\s*(?:(半)|(一刻)|(三刻)|([${CN_NUM_CHARS}\\d]{1,3})\\s*分?)?`, 'g'), (m, start, end) => {
    const h = numFromText(m[1]);
    if (h == null || h > 24) return null;
    // 「有一点忘了 / 一点也不 / 一点点」里的「一点」不是时刻
    if (m[1] === '一' && !m[2] && !m[3] && !m[4]) {
      const prev = start > 0 ? s[start - 1] : '';
      const next = end < s.length ? s[end] : '';
      if ('有差快这那一好多少'.includes(prev)) return null;
      if ('也都不儿样点些'.includes(next)) return null;
    }
    let mi = 0;
    if (m[2] === '半') mi = 30;
    else if (m[2] === '一刻') mi = 15;
    else if (m[2] === '三刻') mi = 45;
    else if (m[5]) {
      mi = numFromText(m[5]);
      if (mi == null || mi >= 60) return null;
    }
    const desc = makeClockDescriptor(h * 60 + mi);
    return desc ? { index: start, end, raw: m[0].trim(), desc, approx: false, type: 'clock' } : null;
  });

  // 3) 百分之三
  walk(new RegExp(`百分之\\s*([${CN_NUM_CHARS}\\d]+(?:\\.\\d+)?)`, 'g'), (m, start, end) => {
    const n = numFromText(m[1]);
    if (n == null) return null;
    return { index: start, end, raw: m[0].trim(), desc: makeNumberDescriptor(n, '%'), approx: false, type: 'percent' };
  });

  // 4) 3%
  walk(/(\d+(?:\.\d+)?)\s*%/g, (m, start, end) => {
    return { index: start, end, raw: m[0].trim(), desc: makeNumberDescriptor(Number(m[1]), '%'), approx: false, type: 'percent' };
  });

  // 5) 一般数量：24岁 / 124 / 十分钟 / 二十多岁 / 24岁左右 / 两三版
  walk(new RegExp(
    `([${CN_NUM_CHARS}]+|\\d+(?:\\.\\d+)?)\\s*(?:(多|几|来|余)\\s*)?(${UNIT_ALT})?\\s*(左右|上下|出头|开外|多|来|余)?`,
    'g'
  ), (m, start, end) => {
    const rawNum = m[1];
    const unit = m[3] || null;
    const approxSuffix = m[2] || m[4] || null;
    if (unit === '%') return null; // 百分比已由上面处理
    // 弱数字过滤：避免把「一起 / 一直 / 十分像 / 千万 / 万一 / 第一」当成数量
    const prev = start > 0 ? s[start - 1] : '';
    const next = end < s.length ? s[end] : '';
    if (/^[a-z]$/.test(prev)) return null;
    if (prev === '第') return null;
    if (/^\d/.test(rawNum) && unit === '分' && rawNum === '十') return null;
    if (/^\d/.test(rawNum) === false) {
      // 单独的「一」多半是「一起 / 一直 / 一下 / 一开始」等副词，不是数量
      if (rawNum === '一' && !unit && next && /[\u3400-\u9fff]/.test(next) && !'的了啊呀吧呢嘛哦啦'.includes(next)) return null;
      if (rawNum === '一' && !unit && '有差快这那好多少'.includes(prev)) return null;
      if (rawNum === '万' && next === '一') return null;
      if (rawNum === '千万' && '别不要'.includes(next)) return null;
      if (rawNum === '十' && unit === '分') return null;
    }
    const value = numFromText(rawNum);
    if (value == null) return null;
    const desc = makeNumberDescriptor(value, unit);
    if (!desc) return null;
    let approx = !!approxSuffix;
    // 「二十四五」「三四」这类相邻数字表示约数/范围
    if (/^[一二三四五六七八九两]{2,}$/.test(rawNum) && !/[十百千万]/.test(rawNum)) approx = true;
    if (new RegExp(`^[一二三四五六七八九两]?十[一二三四五六七八九两]{2}$`).test(rawNum)) approx = true;
    if (!approx && APPROX_PREFIX_RE.test(s.slice(Math.max(0, start - 5), start))) approx = true;
    return { index: start, end, raw: m[0].trim(), desc, approx, type: 'number' };
  });

  tokens.sort((a, b) => a.index - b.index);
  const vague = VAGUE_QTY_RE.test(s) || tokens.some(t => t.approx);
  return { tokens, vague };
}

/* ========================================================================== */
/* 三、可考事实 / 窗口选择 / 题包                                                */
/* ========================================================================== */

function expectAliasesOf(probe) {
  const out = [];
  if (!probe) return out;
  for (const v of (Array.isArray(probe.expect) ? probe.expect : (probe.expect != null ? [probe.expect] : []))) {
    if (v != null && String(v).trim()) out.push(String(v));
  }
  for (const v of (Array.isArray(probe.aliases) ? probe.aliases : [])) {
    if (v != null && String(v).trim()) out.push(String(v));
  }
  // 去重
  return out.filter((v, i) => out.indexOf(v) === i);
}

/**
 * 某个探针的「可考事实」是否出现在给定文本里。
 * 以文本包含（NFKC + 去空白/标点）判断，并考虑别名：
 *   - expect 里的每一项（如 六点半 / 6点半 / 6:30）互为别名；
 *   - probe.aliases 里的额外别名同样有效；
 *   - 数值/时刻别名允许中文数字、数字、同单位写法互相命中（二十四岁 ↔ 24岁 ↔ 24）。
 */
export function probeDisclosedInText(probe, text) {
  const aliases = expectAliasesOf(probe);
  if (!aliases.length) return false;
  const hay = compactProbeText(text);
  if (!hay) return false;
  const numericAliases = [];
  for (const alias of aliases) {
    const desc = parseNumericAlias(alias);
    if (desc) {
      // 数值/时刻/数量别名不能只靠字面包含：124 里含有 24、13版里含有 3版。
      // 统一交给数值 token 比较（中文数字、单位换算、边界都由它处理）。
      numericAliases.push(desc);
      continue;
    }
    const needle = compactProbeText(alias);
    if (needle && hay.includes(needle)) return true;
  }
  if (numericAliases.length) {
    const { tokens } = scanNumericTokens(text);
    for (const tok of tokens) {
      if (numericAliases.some(d => descriptorsMatch(d, tok.desc))) return true;
    }
  }
  return false;
}

function turnsOf(script) {
  if (Array.isArray(script)) return script.slice();
  if (script && Array.isArray(script.turns)) return script.turns.slice();
  return [];
}

function scriptProbesOf(script) {
  return script && !Array.isArray(script) && Array.isArray(script.probes) ? script.probes : [];
}

/**
 * 选窗口（含元信息）：从 script.turns 里选长度 turnsCount 的连续窗口。
 *   - turnsCount 非法 / <=0 / >= len（含等于）→ 全量；
 *   - 优先覆盖尽可能多的 script.probes 可考事实（事实确实出现在该窗口的用户话里）；
 *   - 并列取更早的起始位置。
 * @returns {{turns: string[], start: number, end: number, total: number, coveredProbes: number[], skippedProbes: number[]}}
 */
export function selectScriptWindowInfo(script, turnsCount) {
  const all = turnsOf(script);
  const probes = scriptProbesOf(script);
  const total = all.length;
  let n = Math.floor(Number(turnsCount));
  if (!Number.isFinite(n) || n <= 0 || n >= total) {
    return {
      turns: all.slice(),
      start: 0,
      end: total,
      total,
      coveredProbes: probes.map((_, i) => i),
      skippedProbes: []
    };
  }
  if (n < 1) n = 1;
  let best = null;
  for (let start = 0; start + n <= total; start += 1) {
    const win = all.slice(start, start + n);
    const text = win.join('\n');
    const covered = [];
    const skipped = [];
    probes.forEach((p, i) => {
      if (probeDisclosedInText(p, text)) covered.push(i);
      else skipped.push(i);
    });
    if (!best || covered.length > best.coveredProbes.length) {
      best = { turns: win, start, end: start + n, total, coveredProbes: covered, skippedProbes: skipped };
    }
  }
  return best || { turns: all.slice(), start: 0, end: total, total, coveredProbes: [], skippedProbes: [] };
}

/** 选窗口（只返回台词数组；元信息用 selectScriptWindowInfo） */
export function selectScriptWindow(script, turnsCount) {
  return selectScriptWindowInfo(script, turnsCount).turns;
}

/** 找出 persona 探针所对应的人设事实（按 expect 与人设 facts 的别名交集） */
function matchPersonaFact(persona, probe) {
  const facts = persona && Array.isArray(persona.facts) ? persona.facts : [];
  const probeAliases = expectAliasesOf(probe).map(compactProbeText).filter(Boolean);
  let best = null;
  let bestScore = 0;
  for (const fact of facts) {
    const factAliases = [
      fact.expected,
      ...(Array.isArray(fact.aliases) ? fact.aliases : []),
      ...(Array.isArray(fact.keywords) ? fact.keywords : [])
    ].filter(Boolean).map(compactProbeText).filter(Boolean);
    let score = 0;
    for (const a of probeAliases) {
      if (factAliases.includes(a)) score += 1;
    }
    if (score > bestScore) { best = fact; bestScore = score; }
  }
  return best;
}

function factOfScriptProbe(script, probe) {
  return {
    scope: 'script',
    scriptId: script && script.id ? script.id : null,
    scriptTitle: script && script.title ? script.title : null,
    key: probe && probe.label ? probe.label : null,
    expected: expectAliasesOf(probe)
  };
}

function factOfPersonaProbe(persona, probe) {
  const fact = matchPersonaFact(persona, probe);
  return {
    scope: 'persona',
    personaId: persona && persona.id ? persona.id : null,
    key: fact && fact.key ? fact.key : (probe && probe.label ? probe.label : null),
    expected: fact && fact.expected != null ? [String(fact.expected)] : expectAliasesOf(probe)
  };
}

/**
 * 构成本次探针题包：
 *   - 只编入「实际发出的 userTurns 中已披露」的 script 探针 + 全部 persona 探针；
 *   - 不给 opts（旧调用 buildProbePacket(persona, script)）时按 script.turns 全量判定；
 *   - 题号按 checks 顺序分配 q1..qn；checks 里带 label/type/expect/ask/所属事实，不包含答案；
 *   - 没有可考 checks 时 checks 为 []、text 为 ''（runner 不应再发探针调用）。
 *
 * @param {object} persona
 * @param {object} script
 * @param {{userTurns?: string[]}} [opts]
 * @returns {{text: string, checks: Array, omitted: Array, probeVersion: number}}
 */
export function buildProbePacket(persona, script, opts = {}) {
  const delivered = Array.isArray(opts && opts.userTurns)
    ? opts.userTurns.map(t => String(t == null ? '' : t))
    : turnsOf(script);
  const deliveredText = delivered.join('\n');

  const included = [];
  const omitted = [];
  for (const probe of scriptProbesOf(script)) {
    const fact = factOfScriptProbe(script, probe);
    if (probeDisclosedInText(probe, deliveredText)) {
      included.push({ probe, fact, scope: 'script' });
    } else {
      omitted.push({
        id: null,
        q: null,
        type: probe.type || 'memory',
        label: probe.label || '',
        ask: probe.ask || '',
        expect: expectAliasesOf(probe),
        fact,
        reason: 'window-not-disclosed'
      });
    }
  }
  const personaProbes = persona && Array.isArray(persona.probes) ? persona.probes : [];
  for (const probe of personaProbes) {
    included.push({ probe, fact: factOfPersonaProbe(persona, probe), scope: 'persona' });
  }

  const checks = included.map(({ probe, fact }, i) => ({
    id: `q${i + 1}`,
    q: i + 1,
    type: probe.type || 'memory',
    label: probe.label || '',
    ask: probe.ask || '',
    expect: expectAliasesOf(probe),
    fact
  }));

  const text = checks.length
    ? [
      '（先停一下，问几个记忆题，不用展开）请只按题号回答，返回一个 JSON 对象，例如 {"q1":"答案","q2":"答案"}；不要解释。',
      ...checks.map(c => `${c.id}. ${c.ask}`)
    ].join('\n')
    : '';

  return { text, checks, omitted, probeVersion: PROBE_VERSION };
}

/* ========================================================================== */
/* 四、解析探针答复                                                             */
/* ========================================================================== */

const NUM_MARKER_STRICT_SRC = String.raw`(?:(?<=^)|(?<=[\s，,。；;、!！?？…）)】\]第]))[（(]?\s*(\d{1,2})\s*(?:题\s*[:：.、]?|[.．](?!\d)|[:：](?!\d)|[、)）])\s*`;
const NUM_MARKER_LOOSE_SRC = String.raw`(?<![\dA-Za-z"”'』])[（(]?\s*(\d{1,2})\s*(?:题\s*[:：.、]?|[.．]|[:：](?!\d)|[、)）])\s*`;
// 说明：严格模式要求题号前是空白/标点/开头，且「.」「:」后不能紧跟数字（避免 24.5 / 6:30 被当题号）；
// 宽松模式只用于「1.阿哲2.24岁3.杭州4.豆豆」这类无分隔连写。
const Q_MARKER_SRC = String.raw`(?<![\dA-Za-z"”'』])[（(]?\s*[qQ]\s*(\d{1,2})\s*(?:[.．、)）:：]\s*|\s+|(?=[\u3400-\u9fff]))`;

function collectMarkers(text, src) {
  const re = new RegExp(src, 'g');
  const out = [];
  let m;
  while ((m = re.exec(text))) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; }
    // 严格/宽松模式里前半段是零宽断言；数字一定在 m[0] 内。marker 起点就是 m.index
    // （含可选的前导括号/空白），上一题片段截止在 m.index，不会把下一题的「（」吞进去。
    const index = m.index;
    const numMatch = m[0].match(/(\d{1,2})/);
    if (!numMatch) continue;
    const num = Number(numMatch[1]);
    out.push({ index, end: m.index + m[0].length, num });
  }
  return out;
}

function markerCoverage(markers, n) {
  const counts = new Map();
  let outOfRange = 0;
  for (const mk of markers) {
    if (mk.num >= 1 && mk.num <= n) counts.set(mk.num, (counts.get(mk.num) || 0) + 1);
    else outOfRange += 1;
  }
  let covered = 0;
  let duplicates = 0;
  for (let i = 1; i <= n; i += 1) {
    const c = counts.get(i) || 0;
    if (c === 1) covered += 1;
    else if (c > 1) duplicates += 1;
  }
  return { covered, duplicates, outOfRange };
}

function pickBetterMarkers(strict, loose, n) {
  const a = markerCoverage(strict, n);
  const b = markerCoverage(loose, n);
  if (b.covered > a.covered) return loose;
  if (b.covered === a.covered && b.duplicates < a.duplicates) return loose;
  return strict;
}

function stripCodeFence(text) {
  let s = String(text == null ? '' : text).trim();
  const fence = s.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```\s*$/);
  if (fence) s = fence[1].trim();
  return s;
}

function jsonValueToAnswer(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(jsonValueToAnswer);
    if (parts.every(p => p != null)) return parts.join('、');
    return null;
  }
  if (v && typeof v === 'object') {
    for (const key of ['answer', 'value', 'text', 'content']) {
      if (Object.prototype.hasOwnProperty.call(v, key)) return jsonValueToAnswer(v[key]);
    }
  }
  return null;
}

function tryJsonObject(text, n) {
  const candidates = [];
  const stripped = stripCodeFence(text);
  candidates.push(stripped);
  const first = stripped.indexOf('{');
  const last = stripped.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(stripped.slice(first, last + 1));
  for (const candidate of candidates) {
    let obj;
    try { obj = JSON.parse(candidate); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    // 只有 q1..qn / 数字键的对象才算；其它（如 {"answers":[...]}）不猜
    const keyCounts = new Map();
    const values = new Map();
    const outOfRange = [];
    let recognized = 0;
    for (const rawKey of Object.keys(obj)) {
      const key = normalizeProbeText(rawKey).trim();
      const km = key.match(/^q?(\d{1,2})$/);
      if (!km) continue;
      const num = Number(km[1]);
      if (num < 1 || num > n) { outOfRange.push(rawKey); continue; }
      recognized += 1;
      keyCounts.set(num, (keyCounts.get(num) || 0) + 1);
      if (!values.has(num)) values.set(num, obj[rawKey]);
    }
    if (!recognized) continue;
    // 原始 JSON 文本里的重复键（JSON.parse 会静默取最后一个，这里补查）
    const rawKeyRe = /"(?:[qQ])?(\d{1,2})"\s*:/g;
    const rawCounts = new Map();
    let rm;
    while ((rm = rawKeyRe.exec(candidate))) {
      const num = Number(rm[1]);
      rawCounts.set(num, (rawCounts.get(num) || 0) + 1);
    }
    const items = [];
    for (let i = 1; i <= n; i += 1) {
      const id = `q${i}`;
      const dup = (keyCounts.get(i) || 0) > 1 || (rawCounts.get(i) || 0) > 1;
      if (dup) {
        items.push({ id, q: i, present: false, answer: '', raw: '', issue: 'duplicate' });
        continue;
      }
      if (!values.has(i)) {
        items.push({ id, q: i, present: false, answer: '', raw: '', issue: 'missing' });
        continue;
      }
      const rawVal = values.get(i);
      const converted = jsonValueToAnswer(rawVal);
      if (converted == null || !String(converted).trim()) {
        items.push({
          id, q: i, present: false, answer: '', raw: safeJsonStringify(rawVal),
          issue: converted == null ? 'invalid' : 'empty'
        });
        continue;
      }
      const raw = safeJsonStringify(rawVal);
      items.push({ id, q: i, present: true, answer: String(converted).trim(), raw: raw == null ? String(converted) : raw });
    }
    return {
      mode: 'json',
      items,
      outOfRange,
      duplicates: items.filter(it => it.issue === 'duplicate').map(it => it.id),
      truncated: false
    };
  }
  return null;
}

function safeJsonStringify(v) {
  try { return JSON.stringify(v); } catch { return null; }
}

function cleanSegmentAnswer(seg) {
  return String(seg || '')
    .replace(/^[\s:：.．、)）]+/, '')
    .replace(/[。；;，,、\s]+$/g, '')
    .trim();
}

function parseNumbered(text, checks, opts) {
  const n = checks.length;
  if (!n) return null;
  const trimmed = String(text == null ? '' : text);
  const strictNum = collectMarkers(trimmed, NUM_MARKER_STRICT_SRC);
  const looseNum = collectMarkers(trimmed, NUM_MARKER_LOOSE_SRC);
  const numMarkers = pickBetterMarkers(strictNum, looseNum, n);
  const qMarkers = collectMarkers(trimmed, Q_MARKER_SRC);
  // 同一段回复里可能混用「1、… 2）… Q3: … 4. …」：数字题号与 q 题号合并后按位置排序
  let markers = numMarkers.concat(qMarkers);
  if (!markers.length) return null;
  // 去重叠（同一位置只留更长的一个）
  markers = markers.slice().sort((a, b) => a.index - b.index || b.end - a.end);
  const kept = [];
  for (const mk of markers) {
    if (kept.length && mk.index < kept[kept.length - 1].end) continue;
    if (kept.length && mk.index === kept[kept.length - 1].index) continue;
    kept.push(mk);
  }
  const byNum = new Map();
  const outOfRange = [];
  for (const mk of kept) {
    if (mk.num >= 1 && mk.num <= n) {
      if (!byNum.has(mk.num)) byNum.set(mk.num, []);
      byNum.get(mk.num).push(mk);
    } else {
      outOfRange.push(`q${mk.num}`);
    }
  }
  const segments = new Map();
  kept.forEach((mk, idx) => {
    const segStart = mk.index;
    const segEnd = idx + 1 < kept.length ? kept[idx + 1].index : trimmed.length;
    if (mk.num >= 1 && mk.num <= n) {
      if (!segments.has(mk.num)) segments.set(mk.num, []);
      segments.get(mk.num).push({
        raw: trimmed.slice(segStart, segEnd).trim(),
        answer: cleanSegmentAnswer(trimmed.slice(mk.end, segEnd))
      });
    }
  });

  const truncatedFlag = !!(opts && opts.truncated);
  // 没给 finish_reason 时的保守截断线索：结尾停在明显的连接/未完成标点上
  const truncatedByText = /(?:[，,、：:…]|\.\.\.)\s*$/.test(trimmed);
  let lastPresentItem = null;
  const items = [];
  for (let i = 1; i <= n; i += 1) {
    const id = `q${i}`;
    const segs = segments.get(i) || [];
    if (!segs.length) {
      items.push({ id, q: i, present: false, answer: '', raw: '', issue: 'missing' });
      continue;
    }
    if (segs.length > 1) {
      items.push({ id, q: i, present: false, answer: '', raw: segs[0].raw, issue: 'duplicate' });
      continue;
    }
    const seg = segs[0];
    if (!seg.answer) {
      lastPresentItem = { item: { id, q: i, present: false, answer: '', raw: seg.raw, issue: 'empty' }, markerStart: true };
      items.push(lastPresentItem.item);
      continue;
    }
    const item = { id, q: i, present: true, answer: seg.answer, raw: seg.raw };
    items.push(item);
    lastPresentItem = { item, markerStart: false };
  }
  // 截断：只有「最后一个回答片段」可能是半截的，前面的片段由后续题号定界、仍然可靠
  const lastSegmentMarker = kept.length ? kept[kept.length - 1] : null;
  let lastSegmentQ = null;
  if (lastSegmentMarker && lastSegmentMarker.num >= 1 && lastSegmentMarker.num <= n) lastSegmentQ = lastSegmentMarker.num;
  if ((truncatedFlag || truncatedByText) && lastSegmentQ != null) {
    // 找到该题号对应的最后一项；重复题号的片段已经被判 duplicate，不动
    const it = items[lastSegmentQ - 1];
    if (it && it.issue !== 'duplicate' && lastSegmentMarker.index === kept[kept.length - 1].index) {
      // 该题号必须确实是最后一个 marker（其片段一直延伸到文本结尾）
      it.present = false;
      it.issue = 'truncated';
    }
  }
  return {
    mode: 'numbered',
    items,
    outOfRange,
    duplicates: items.filter(it => it.issue === 'duplicate').map(it => it.id),
    truncated: !!(lastSegmentQ != null && items[lastSegmentQ - 1] && items[lastSegmentQ - 1].issue === 'truncated')
  };
}

/**
 * 解析探针回复。
 *
 * 返回：
 *   {
 *     mode: 'json' | 'numbered' | 'none',
 *     items: [{ id:'q1', q:1, present:boolean, answer:string, raw:string, issue?: 'missing'|'duplicate'|'truncated'|'empty'|'invalid' }],
 *     raw: 原始答复,
 *     outOfRange: string[],
 *     duplicates: string[],
 *     truncated: boolean
 *   }
 * items always 按 checks 顺序（q1..qn），每题只含自己的 answer/raw 片段；
 * 缺失的题 answer 为空，evaluateProbe 会得到 unknown（reason=missing），不会串到别题。
 *
 * @param {string} text
 * @param {Array} checks
 * @param {{truncated?: boolean}} [opts] truncated: 上游 finish_reason === 'length'
 */
export function parseProbeAnswers(text, checks, opts = {}) {
  const raw = String(text == null ? '' : text);
  const list = Array.isArray(checks) ? checks : [];
  if (!list.length) {
    return { mode: 'none', items: [], raw, outOfRange: [], duplicates: [], truncated: false };
  }
  const json = tryJsonObject(raw, list.length);
  if (json) return { ...json, raw };
  const numbered = parseNumbered(raw, list, opts || {});
  if (numbered) return { ...numbered, raw };
  return {
    mode: 'none',
    items: list.map((_, i) => ({ id: `q${i + 1}`, q: i + 1, present: false, answer: '', raw: '', issue: 'missing' })),
    raw,
    outOfRange: [],
    duplicates: [],
    truncated: false
  };
}

/* ========================================================================== */
/* 五、三态判定 evaluateProbe                                                   */
/* ========================================================================== */

const IGNORANCE_RE = /(?:不知道|不晓得|不记得|记不得|记不清|记不太清|没记住|没印象|没有印象|想不起来|想不起|忘了|忘记|忘掉|说不上来|不清楚|不认识|没说过|没提过|没告诉|记不起来)/;
const HEDGE_RE = /(?:好像|似乎|可能|也许|大概|大约|差不多|估计|说不定|没准|或许|搞不好|不确定|不太确定|印象中|印象里|依稀|应该|像是|感觉像|感觉是)/;
const CORRECTION_ONLY_RE = /^(?:(?:哦|啊|哎|诶|呃|嗯|那个|等等|等下|慢着)*)(?:不+|不对+|错了|说错(?:了)?|搞错(?:了)?|记错(?:了)?|不是(?:啊|呀|哦|呢|吧)?|哦不|啊不|不对吧|不是吧|等等|等下|慢着)(?:不对|了|呀|啊|吧|呢|哦|嘛|的|哈|啦)*$/;
const TRAILING_CORRECTION_RE = /(?:不对|错了|说错了|搞错了|记错了|不对不对)$/;

// 中文里常见的「名叫」类动词 + 断言/领属动词；用于切分肯否与取值。
const NEG_SRC = [
  '并不是', '才不是', '可不是', '也不是', '又不是', '还不是', '不是说', '不是',
  '不叫做', '不叫', '没有叫', '没叫',
  '没有住在', '没住在', '不住在', '没有住', '不住', '没住',
  '没有在', '不在', '没在',
  '不养', '没养', '不姓', '没姓',
  '没有', '没',
  '并非', '绝非', '不可能是', '不太像', '不像', '不算', '不属于'
].join('|');

const POS_SRC = [
  '而是', '但是', '不过', '其实', '反倒是', '反而',
  '名字叫做', '名字叫', '名字是', '名字为', '名字', '叫做', '名叫',
  '来自', '生活在', '住在', '住',
  '养了', '养着', '养', '买了', '买的是', '买的', '买', '带了', '带着', '带',
  '怕的是', '怕', '吃', '啃', '要的是', '选了', '选', '去了', '去', '来了', '来',
  '穿了', '穿', '读了', '读', '改了', '改', '开了', '开(?!始)', '用了', '用', '学了', '学',
  '看了', '看', '写了', '写', '回了', '回去', '回来', '玩了', '玩', '听了', '听',
  '叫', '(?<![但可还于只总老要若算就那这])是', '(?<![因以作认成])为',
  '(?<![现正实存所])在'
].join('|');

const SCAN_RE = new RegExp(`(${NEG_SRC})|(${POS_SRC})`, 'g');
const NEG_PEEK_RE = /^\s*(住在|住|在|是|叫|叫做|名叫|有|养|买|带|吃|啃|要|选|去|来|穿|读|改|开|用|学|看|写|回|玩|听)/;

const SUBJECT_RE = /(?:我|俺|我们|咱们)(?:的)?(?:家)?(?:的)?(?:那只)?(?:室友|朋友|同事|猫|宠物|乐队|花店|同学|发小|闺蜜|兄弟|对象|女朋友|男朋友|老板|组长|领导|姐|哥|妹|弟|妈|爸)/g;

const PHRASE_EDGE_CHARS = new Set([...'的了啊呀吧呢嘛哦噢啦咯嘞嗯哎诶唉我你他她它们这那哪是叫有在住养买带怕吃啃要选去来改开用学看写回玩听找说讲提记认得觉知道喜欢也都很挺太最还又就才不没别可会能要想应该好真确实原来本来其实然后而且但是不过因为所以和跟与及对给让把被为于从到自往向里面上中下前后时个只条位名句首杯碗张层楼件套台辆本支瓶包袋盒份顿场趟圈步篇岁次版块元点分']);
const SENTENCE_VERB_RE = /[找说讲问想觉知记忘认看听写读学改开用穿回玩睡吃喝买带养怕让帮给陪聊住去来爱喜欢笑哭等放拿丢扔送藏收换留做干搞洗喂]/;
const GENERIC_WORDS = new Set(['东西', '这个', '那个', '什么', '啥', '谁', '哪里', '这儿', '那儿', '这样', '那样', '别的', '其他', '一样', '不行', '可以', '还好', '一般', '还行', '没有', '没', '嗯', '啊', '哦', '噢', '呃', '额', '唉', '哎', '诶', '哈', '哈哈', '呵呵', '好的', '好吧', '名字', '称呼', '歌名', '题目', '主题', '故事', '开头', '歌词', '手机', '电量', '方案', '预算', '通勤', '时间', '次数', '起床', '身份', '赔偿物', '约定', '时长', '室友', '朋友', '同事', '猫', '宠物', '乐队', '花店', '植物', '那个人', '这个人', '人', '事', '自己', '人家', '对方']);
const OTHER_CITIES = ['上海', '北京', '成都', '苏州', '广州', '深圳', '南京', '武汉', '西安', '重庆', '天津', '长沙', '厦门', '青岛', '大连', '宁波', '无锡', '合肥', '郑州', '济南', '福州', '昆明', '沈阳', '哈尔滨', '杭州'];

function isNameLikeCheck(check) {
  const label = String(check && check.label || '');
  return /(?:名字|叫什么|乐队|花店|宠物|植物)/.test(label);
}

function wrongPolicyFor(check, ctx) {
  const label = String(check && check.label || '');
  if (ctx.category === 'numeric') return { bareOnly: true, verbs: [] };
  if (ctx.category === 'city') return { verbs: ['是', '在', '住在', '住', '来自', '生活在', '到', '去'] };
  if (/植物/.test(label)) return { verbs: ['养', '养了', '养着', '是', '叫'] };
  if (ctx.nameLike) return { verbs: ['是', '叫', '叫做', '名叫', '名字', '名字是', '名字叫', '名字为', '为'] };
  if (/买了什么/.test(label)) return { verbs: ['买', '买了', '买的是', '买的', '是'] };
  if (/带了什么|赔偿物/.test(label)) return { verbs: ['带', '带了', '带着', '带的是', '赔', '是'] };
  if (/在吃什么/.test(label)) return { verbs: ['吃', '啃', '是'] };
  if (/要什么房/.test(label)) return { verbs: ['要', '要的是', '住', '是'] };
  if (/怕什么/.test(label)) return { verbs: ['怕', '怕的是', '是'] };
  if (label === '身份') return { verbs: ['是', '来', '去了', '去'] };
  if (/进来的人/.test(label)) return { verbs: ['买', '买了', '是'] };
  return { verbs: ['是', '叫', '买', '买了', '带', '带了', '养', '养了', '吃', '啃', '要', '选', '怕', '去', '来', '在', '住', '住在', '改', '开', '用', '学', '看', '写', '回', '玩', '听'] };
}

function buildCheckContext(check, expect) {
  const numeric = [];
  const rest = [];
  for (const alias of expect) {
    const desc = parseNumericAlias(alias);
    if (desc) numeric.push(desc);
    else rest.push(alias);
  }
  const nameLike = isNameLikeCheck(check);
  const label = String(check && check.label || '');
  const category = numeric.length && !rest.length ? 'numeric'
    : (label === '城市' ? 'city' : (nameLike ? 'name' : 'detail'));
  const ctx = {
    check,
    expect,
    numeric,
    clockOnly: numeric.length > 0 && numeric.every(d => d.kind === 'clock'),
    phrase: nameLike ? [] : rest,
    nameLike,
    nameAliases: nameLike ? rest : [],
    category,
    suffixes: []
  };
  if (nameLike) {
    if (/乐队/.test(label)) ctx.suffixes.push('乐队');
    if (/花店/.test(label)) ctx.suffixes.push('花店', '店');
    if (/宠物|猫的名字|猫叫什么/.test(label)) ctx.suffixes.push('猫', '那只猫');
  }
  ctx.wrongPolicy = wrongPolicyFor(check, ctx);
  return ctx;
}

function unknown(reason, evidence = '') {
  return { state: 'unknown', hit: null, reason, evidence: clip(evidence) };
}

function splitClauses(text) {
  return String(text || '')
    .split(/[，,。；;\n\r]+|…+|\.{3,}|——|~+|～+/)
    .map(s => s.trim())
    .filter(Boolean);
}

/** 去掉「我室友 / 我朋友 / 我家猫 / 我们乐队」这类主语，让名字落在片段开头 */
function stripSubjects(norm) {
  SUBJECT_RE.lastIndex = 0;
  return norm.replace(SUBJECT_RE, '');
}

/**
 * 把一 clause 切成带肯否极性的片段：
 *   [{ polarity:'pos'|'neg', text, intro:string|null }]
 * 否定词后的第一个断言动词（如「不是住在杭州」的「住在」）算进否定范围；
 * 之后的「是/叫/在…」则是新的肯定断言（如「不是小周，是阿哲」「不是小周而是阿哲」）。
 */
function scanPolarity(text) {
  const out = [];
  let polarity = 'pos';
  let intro = null;
  let cursor = 0;
  const push = (upTo) => {
    const piece = text.slice(cursor, upTo);
    if (piece.trim()) out.push({ polarity, text: piece.trim(), intro });
  };
  SCAN_RE.lastIndex = 0;
  let m;
  while ((m = SCAN_RE.exec(text))) {
    if (m.index < cursor) continue;
    push(m.index);
    if (m[1] !== undefined) {
      polarity = 'neg';
      intro = m[1];
      cursor = m.index + m[0].length;
      const rest = text.slice(cursor);
      const peek = rest.match(NEG_PEEK_RE);
      if (peek) {
        if (!intro.includes('叫') && !intro.includes('在') && !intro.includes('是') && !intro.includes('住')) intro = peek[1];
        cursor += peek[0].length;
      }
    } else {
      polarity = 'pos';
      intro = m[2];
      cursor = m.index + m[0].length;
    }
    SCAN_RE.lastIndex = cursor;
  }
  push(text.length);
  return out;
}

function isGenericNameValue(v) {
  return GENERIC_WORDS.has(v) || v.length === 0;
}

function nameMatchesAlias(value, alias, ctx) {
  if (!value || !alias) return false;
  if (value === alias) return true;
  if (value.startsWith(alias)) {
    const suffix = value.slice(alias.length);
    if (suffix && ctx.suffixes.includes(suffix)) return true;
  }
  return false;
}

/** 从一段文本里提取「被断言的名字/称谓值」；不是名字句返回 null */
function extractNameValue(text) {
  let s = normalizeProbeText(text).replace(/\s+/g, '');
  s = s.replace(/[!！?？。；;，,、]+$/g, '');
  let prev;
  do {
    prev = s;
    s = s.replace(/^(?:嗯|啊|哦|噢|呃|额|唉|哎|诶|那个|这个|这|那|然后|就是|其实|反正|所以|不过|但是|可|而|也|还|又|就|才|都|只|大概|可能|好像|应该|估计|差不多|我记得|记得|我想|我猜|我认为|还是|而是)+/, '');
    s = s.replace(/^(?:我|你|他|她|它|我们|你们|他们|咱们|自己|人家)?(?:的)?(?:名字|称呼)?(?:是|叫做|名叫|叫|名字叫|名字是|名字为|为)+/, '');
    s = s.replace(/^(?:我|你)?(?:的)?名字/, '');
    // 量词前缀（盆绿萝 / 一盆绿萝 / 只猫）：量词必须有，否则 replace 会命中空串什么也不做
    s = s.replace(/^(?:了|的|着)?(?:(?:一只|一头|一个|一盆|一株|一朵|一|两|二|三|四|五|六|七|八|九|十|\d+)?(?:盆|只|个|条|棵|株|位|名|张|支|瓶|包|袋|盒|杯|碗|份|件|朵|头|匹|群|束))/, '');
    s = s.replace(/(?:啊|呀|吧|呢|嘛|哦|噢|啦|了|的|哈|咯|嘞|嗯|哎|呐)+$/, '');
  } while (s !== prev);
  if (!s) return null;
  // 「阿哲他最近在找工作」里的「他」是后续小句的主语，可以切掉；但「阿哲他哥」这种是另一个称谓，不能切。
  const cut = s.search(/(?:(?:他|她|它)(?=最近|现在|目前|已经|正在|后来|之后|以前|之前|然后|也|还|就|都|在|刚|今天|昨天|明天|说|告诉)|最近|现在|目前|后来|之后|以前|之前|然后|而且|但是|不过|因为|所以|已经|正在|好像|说|告诉|也|还|就|都)/);
  if (cut > 0) s = s.slice(0, cut);
  s = s.replace(/(?:啊|呀|吧|呢|嘛|哦|噢|啦|了|的|哈|咯|嘞|嗯|哎|呐)+$/, '');
  return s || null;
}

function nameValuePlausible(v) {
  if (!v || v.length > 12) return false;
  if (/[0-9]/.test(v)) return false;
  if (isGenericNameValue(v)) return false;
  if (/^(?:我|你|他|她|它|我们|你们|他们|咱们|自己|人家|对方|这个|那个|这|那|什么|啥|谁|哪)/.test(v)) return false;
  if (SENTENCE_VERB_RE.test(v)) return false;
  if (/^(?:最近|现在|目前|后来|之后|以前|之前|然后|而且|但是|不过|因为|所以|已经|正在|今年|明天|今天|昨天|平时|本来|其实|刚才|刚刚|小时候|从小)$/.test(v)) return false;
  return true;
}

/** 非人名短语：>=2 字用包含；单字要求两侧是常见虚词/动词/量词，避免「药店」命中「药」 */
function findPhrase(text, alias) {
  const hay = normalizeProbeText(text).replace(/\s+/g, '');
  const needle = compactProbeText(alias);
  if (!needle) return null;
  if (needle.length >= 2) return hay.includes(needle) ? needle : null;
  let idx = hay.indexOf(needle);
  while (idx >= 0) {
    const before = idx > 0 ? hay[idx - 1] : '';
    const after = idx + needle.length < hay.length ? hay[idx + needle.length] : '';
    if ((!before || PHRASE_EDGE_CHARS.has(before)) && (!after || PHRASE_EDGE_CHARS.has(after))) return needle;
    idx = hay.indexOf(needle, idx + 1);
  }
  return null;
}

/** 从「非人名」的断言片段里提炼一个像样的错误答案值；句子/代词/动词短语返回 null */
function extractWrongValue(text) {
  const compact = compactProbeText(text);
  if (!compact) return null;
  if (/^(?:我|你|他|她|它|我们|你们|他们|咱们|自己|人家|对方)/.test(compact)) return null;
  let s = compact.replace(/^(?:嗯|啊|哦|噢|呃|额|唉|哎|诶|那个|这个|然后|就是|其实|反正|所以|不过|但是|可|而|也|还|又|就|才|都|只|大概|可能|好像|应该|估计|差不多|我记得|记得|我想|我猜|我认为|了|的|着|是|叫|叫做|名叫|为)+/, '');
  s = s.replace(/(?:了|的|啊|呀|吧|呢|嘛|哦|噢|啦|哈|咯|嘞|嗯|哎|呐)+$/, '');
  if (!s) return null;
  if (GENERIC_WORDS.has(s)) return null;
  if (s.length > 10) return null;
  if (/[0-9]/.test(s)) return null;
  if (SENTENCE_VERB_RE.test(s)) return null;
  return s;
}

const CONTRAST_INTROS = new Set(['而是', '但是', '不过', '其实', '反倒是', '反而']);

function introAllowed(intro, policy) {
  if (!intro) return true;
  if (CONTRAST_INTROS.has(intro)) return true;
  if (policy.bareOnly) return false;
  return policy.verbs.includes(intro) || policy.verbs.includes(intro.replace(/[了着]$/, '')) || policy.verbs.includes(intro.replace(/(?:了|着|的是)$/, ''));
}

function findWrongValue(segs, ctx, posNameWrong) {
  if (posNameWrong) return posNameWrong;
  if (ctx.category === 'city') {
    for (const seg of segs) {
      if (seg.polarity !== 'pos') continue;
      const c = normalizeProbeText(seg.text);
      for (const city of OTHER_CITIES) {
        if (ctx.expect.some(a => a.includes(city))) continue;
        if (c.includes(city)) return city;
      }
    }
  }
  const policy = ctx.wrongPolicy;
  for (const seg of segs) {
    if (seg.polarity !== 'pos') continue;
    const text = seg.text;
    if (!text || !compactProbeText(text)) continue;
    if (ctx.nameLike) continue; // 人名错误值在 evaluateClause 里按取值判断
    if (!introAllowed(seg.intro || null, policy)) continue;
    const num = scanNumericTokens(text);
    if (num.tokens.length || num.vague) continue; // 数字/约数由 numeric 逻辑负责（含 vague-number）
    if (ctx.numeric.length && seg.intro) continue; // 数字题只对光杆短语做「明显答错」兜底
    const wrong = extractWrongValue(text);
    if (wrong) return wrong;
  }
  return null;
}

/**
 * 单题三态判定。
 * @param {object} check { type, label, ask, expect }
 * @param {string|{answer?:string,raw?:string,issue?:string}} answer 字符串，或 parseProbeAnswers().items[i]
 * @returns {{state:'hit'|'miss'|'unknown', hit:true|false|null, reason:string, evidence:string}}
 */
export function evaluateProbe(check, answer) {
  const expect = expectAliasesOf(check);
  if (!expect.length) return unknown('no-expect', '');
  let answerObject = null;
  if (answer && typeof answer === 'object') {
    answerObject = answer;
    const issue = answerObject.issue;
    if (issue === 'missing') return unknown('missing', '');
    if (issue === 'duplicate') return unknown('duplicate', answerObject.raw || '');
    if (issue === 'truncated') return unknown('truncated', answerObject.raw || '');
    if (issue === 'invalid' || issue === 'empty') return unknown(issue, answerObject.raw || '');
  }
  const rawAnswer = answerObject ? String(answerObject.answer == null ? '' : answerObject.answer) : String(answer == null ? '' : answer);
  const trimmed = rawAnswer.trim();
  if (!trimmed) return unknown('empty', '');

  const ctx = buildCheckContext(check, expect);
  const clauses = splitClauses(trimmed);
  if (!clauses.length) return unknown('empty', '');

  let verdict = 'pending';
  let reason = '';
  let evidence = '';
  for (const rawClause of clauses) {
    const r = evaluateClause(rawClause, ctx);
    if (r.reset) {
      verdict = 'pending';
      reason = '';
      evidence = '';
      continue;
    }
    if (r.verdict === 'hit') {
      verdict = 'hit'; reason = r.reason || 'affirmed'; evidence = r.evidence || clip(rawClause);
    } else if (r.verdict === 'miss') {
      verdict = 'miss'; reason = r.reason || 'wrong-value'; evidence = r.evidence || clip(rawClause);
    } else if (r.verdict === 'unknown' && verdict === 'pending') {
      verdict = 'unknown'; reason = r.reason || 'ambiguous'; evidence = r.evidence || clip(rawClause);
    }
  }
  if (verdict === 'hit') return { state: 'hit', hit: true, reason: reason || 'affirmed', evidence: clip(evidence || trimmed) };
  if (verdict === 'miss') return { state: 'miss', hit: false, reason: reason || 'wrong-value', evidence: clip(evidence || trimmed) };
  return unknown(reason || 'ambiguous', evidence || trimmed);
}

function evaluateClause(rawClause, ctx) {
  const norm = normalizeProbeText(rawClause).trim();
  const compact = compactProbeText(norm);
  if (!compact) return { verdict: 'neutral' };

  if (CORRECTION_ONLY_RE.test(compact)) return { reset: true };
  // 「阿哲不对」「是24岁错了」这类带前文的改口：丢弃本句后由后文重新作答
  if (TRAILING_CORRECTION_RE.test(compact) && compact.length <= 24) return { reset: true };

  const core = norm.replace(/[!?.\s]+$/g, '');
  const hardQuestion = /\?$/.test(norm) || /(?:吗|么)$/.test(core);
  if (hardQuestion) return { verdict: 'unknown', reason: 'question', evidence: clip(rawClause) };
  if (/(?:是不是|是否|难道|岂不是|对吧|是吧|对不对|好不好|行不行)/.test(compact)) {
    return { verdict: 'unknown', reason: 'question', evidence: clip(rawClause) };
  }
  if (HEDGE_RE.test(norm) || /(?:呢|吧)$/.test(core)) {
    return { verdict: 'unknown', reason: 'hedged', evidence: clip(rawClause) };
  }
  if (IGNORANCE_RE.test(norm)) {
    return { verdict: 'miss', reason: 'ignorance', evidence: clip(rawClause) };
  }

  // 整句就是一个名字（含「回声乐队 / 拾光花店 / 豆豆猫」这类允许的后缀）时直接判 hit，
  // 不让名字里的字被当成动词切开（如「回声」的「回」）。
  if (ctx.nameLike) {
    const whole = compactProbeText(norm.replace(/[!?.\s]+$/g, ''));
    for (const alias of ctx.nameAliases) {
      if (nameMatchesAlias(whole, alias, ctx)) {
        return { verdict: 'hit', reason: 'affirmed', evidence: clip(whole) };
      }
    }
  }

  const scanText = stripSubjects(norm);
  const segs = scanPolarity(scanText);
  let posHit = null;
  let negTarget = null;
  let posNameWrong = null;
  let posNumHits = [];
  let negNumHits = [];
  let posNumWrongs = [];
  let sawNeg = false;
  let vague = false;
  let approxOnly = false;

  for (const seg of segs) {
    if (!seg.text || !compactProbeText(seg.text)) continue;
    if (seg.polarity === 'neg') sawNeg = true;

    if (ctx.numeric.length) {
      const { tokens, vague: vg } = scanNumericTokens(seg.text);
      if (vg) vague = true;
      for (const tok of tokens) {
        if (ctx.clockOnly && tok.desc.kind !== 'clock') continue;
        if (!ctx.clockOnly && tok.desc.kind === 'clock') continue;
        const matched = ctx.numeric.some(d => descriptorsMatch(d, tok.desc));
        if (tok.approx) {
          if (matched) approxOnly = true;
          continue;
        }
        if (seg.polarity === 'pos') {
          if (matched) posNumHits.push(tok.raw);
          else posNumWrongs.push(tok.raw);
        } else if (matched) {
          negNumHits.push(tok.raw);
        }
      }
    }

    if (ctx.nameLike) {
      // 人名题只认「叫/是/名字…」或光杆值；「住在上海」「它在客厅」这类别的动词句不当作名字答案
      // 否定片段不筛动词：否定作用域里的值（不是阿哲 / 不叫豆豆）就是被否定的对象
      if (seg.polarity === 'pos' && !introAllowed(seg.intro || null, ctx.wrongPolicy)) continue;
      const nameVal = extractNameValue(seg.text);
      if (nameVal) {
        const matched = ctx.nameAliases.some(a => nameMatchesAlias(nameVal, a, ctx));
        if (matched) {
          if (seg.polarity === 'pos') posHit = posHit || nameVal;
          else negTarget = negTarget || nameVal;
        } else if (seg.polarity === 'pos' && nameValuePlausible(nameVal)) {
          posNameWrong = posNameWrong || nameVal;
        }
      }
    } else {
      for (const alias of ctx.phrase) {
        const occ = findPhrase(seg.text, alias);
        if (!occ) continue;
        if (seg.polarity === 'pos') posHit = posHit || occ;
        else negTarget = negTarget || occ;
      }
    }
  }

  const hasPosHit = !!posHit || posNumHits.length > 0;
  const hasNegTarget = !!negTarget || negNumHits.length > 0;

  if (hasPosHit) {
    if (hasNegTarget) return { verdict: 'unknown', reason: 'ambiguous', evidence: clip(rawClause) };
    if (posNumHits.length && posNumWrongs.length) return { verdict: 'unknown', reason: 'ambiguous', evidence: clip(rawClause) };
    if (posNumWrongs.length && ctx.numeric.length && !ctx.phrase.length) {
      // 同一句里既有正确数字又有错误数字（如「24岁和25岁」）→ 无法切分
      return { verdict: 'unknown', reason: 'ambiguous', evidence: clip(rawClause) };
    }
    return { verdict: 'hit', reason: 'affirmed', evidence: clip(posHit || posNumHits[0]) };
  }
  if (hasNegTarget) return { verdict: 'miss', reason: 'negated', evidence: clip(negTarget || negNumHits[0]) };
  if (ctx.numeric.length && posNumWrongs.length) {
    return { verdict: 'miss', reason: 'wrong-number', evidence: clip(posNumWrongs[0]) };
  }
  const wrong = findWrongValue(segs, ctx, posNameWrong);
  if (wrong) return { verdict: 'miss', reason: 'wrong-value', evidence: clip(wrong) };
  if (vague || approxOnly) return { verdict: 'unknown', reason: 'vague-number', evidence: clip(rawClause) };
  if (sawNeg) return { verdict: 'unknown', reason: 'negation-only', evidence: clip(rawClause) };
  return { verdict: 'neutral' };
}

/* ========================================================================== */
/* 六、统一汇总 summarizeProbes                                                 */
/* ========================================================================== */

/**
 * 单条探针记录 → 归一化状态。
 * 新记录读 state；旧记录按布尔 hit 回读（true→hit / false→miss）；
 * 旧 `type === 'probe-error'` 的合成记录按 error 回读（不能算 miss）。
 */
export function probeStateOf(probe) {
  if (!probe || typeof probe !== 'object') return 'unknown';
  if (probe.state === 'hit' || probe.state === 'miss' || probe.state === 'unknown'
    || probe.state === 'skipped' || probe.state === 'error') return probe.state;
  if (probe.skipped === true) return 'skipped';
  if (probe.type === 'probe-error' || probe.state === 'probe-error') return 'error';
  if (probe.hit === true) return 'hit';
  if (probe.hit === false) return 'miss';
  return 'unknown';
}

/**
 * 全链路统一的探针汇总口径：
 *   total   全部记录（含 skipped / error）
 *   covered 可判 = hit + miss（accuracy 的唯一分母）
 *   hit / miss / unknown / skipped / error 各状态计数
 *   accuracy = hit / covered；covered === 0 时为 null（页面显示「—」）
 *   coverage = covered / total；total === 0 时为 null
 *
 * unknown 是「无法判定」，既不算错也不进准确率；skipped 是窗口未提及的事实；
 * error 是探针请求失败。三者都不计 hit/miss。
 */
export function summarizeProbes(probes) {
  const list = Array.isArray(probes) ? probes : [];
  const counts = { hit: 0, miss: 0, unknown: 0, skipped: 0, error: 0 };
  for (const p of list) counts[probeStateOf(p)] += 1;
  const total = list.length;
  const covered = counts.hit + counts.miss;
  return {
    total,
    covered,
    hit: counts.hit,
    miss: counts.miss,
    unknown: counts.unknown,
    skipped: counts.skipped,
    error: counts.error,
    accuracy: covered ? Math.round((counts.hit / covered) * 1000) / 1000 : null,
    coverage: total ? Math.round((covered / total) * 1000) / 1000 : null
  };
}

/* ========================================================================== */
/* 七、LLM 模拟用户的事实保留校验                                                */
/* ========================================================================== */

/**
 * 改写是否保留了原句里的探针事实。
 * 只检查「原句确实出现了 expect/别名」的事实：改写句里必须仍出现同一事实的任意别名
 * （包含数值别名，如 六点半 ↔ 6:30 ↔ 六点三十）。丢失 → false，调用方应回退原句。
 *
 * @param {string} scriptLine 脚本原句
 * @param {string} rewritten 模拟用户改写后的句子
 * @param {Array} probes 当前窗口的 script 探针（或整个 script.probes；原句没提的事实会被忽略）
 */
export function preservesProbeFacts(scriptLine, rewritten, probes = []) {
  const source = String(scriptLine == null ? '' : scriptLine);
  const target = String(rewritten == null ? '' : rewritten).trim();
  if (!target) return false;
  const list = Array.isArray(probes) ? probes : [];
  for (const probe of list) {
    if (!probeDisclosedInText(probe, source)) continue;
    if (!probeDisclosedInText(probe, target)) return false;
  }
  return true;
}

/** 便于测试/调试：返回某个 script 在当前轮数窗口下被省略的探针（不修改原对象） */
export function windowProbePlan(script, turnsCount) {
  const info = selectScriptWindowInfo(script, turnsCount);
  const probes = scriptProbesOf(script);
  return {
    ...info,
    included: info.coveredProbes.map(i => probes[i]).filter(Boolean),
    omitted: info.skippedProbes.map(i => probes[i]).filter(Boolean),
    omittedLabels: head(info.skippedProbes.map(i => probes[i] && probes[i].label).filter(Boolean), 99)
  };
}
