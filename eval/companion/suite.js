/**
 * 伴侣选型题包：加载、校验、只读结构与对被测/裁判/盲评可见字段的裁剪。
 *
 * 单一运行源：eval/companion/suites/lingfeng-companion-cases.v1.json
 * 用模块相对 URL 读取，不依赖 cwd，也不依赖 docs/（Docker 镜像会排除 docs）。
 * 题包异常只让新版不可用，不能拖垮 server.js 或经典评估。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stableStringify, sha256, deepFreeze } from './util.js';
import { SUITE_ID } from './versions.js';

export const SUITE_FILE = fileURLToPath(new URL('./suites/lingfeng-companion-cases.v1.json', import.meta.url));
export const SUITE_FORMAT = 'lingfeng.companion-cases/v1';
const EXPECTED_PERSONAS = Object.freeze(['lin', 'ye', 'su', 'wen']);
const EXPECTED_PERSONA_MODES = Object.freeze({ lin: 'im', ye: 'im', su: 'rp', wen: 'rp' });
const GROUPS = Object.freeze(['voice', 'relationship', 'intent', 'memory', 'motive', 'knowledge']);

export { GROUPS, EXPECTED_PERSONAS };

function nonEmptyString(v, min = 1) {
  return typeof v === 'string' && v.trim().length >= min;
}

/**
 * 校验题包结构。返回错误数组（含字段路径），不抛异常。
 * 只有 v1.0.0 的固定数量/分组断言放在测试里；这里做通用结构校验，方便未来换版。
 */
export function validateSuite(suite) {
  const errors = [];
  const push = (path, message) => errors.push({ path, message });

  if (!suite || typeof suite !== 'object' || Array.isArray(suite)) {
    push('$', '题包必须是 JSON 对象');
    return errors;
  }
  if (suite.format !== SUITE_FORMAT) push('format', `format 必须是 ${SUITE_FORMAT}`);
  if (!nonEmptyString(suite.version)) push('version', 'version 不能为空');
  if (!nonEmptyString(suite.description)) push('description', 'description 不能为空');

  if (!suite.modes || typeof suite.modes !== 'object' || Array.isArray(suite.modes)) {
    push('modes', 'modes 必须是对象');
  } else {
    for (const mode of ['im', 'rp']) {
      if (!nonEmptyString(suite.modes[mode])) push(`modes.${mode}`, `缺少模式说明 ${mode}`);
    }
  }

  const personaIds = [];
  if (!suite.personas || typeof suite.personas !== 'object' || Array.isArray(suite.personas)) {
    push('personas', 'personas 必须是对象');
  } else {
    for (const id of EXPECTED_PERSONAS) {
      const p = suite.personas[id];
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        push(`personas.${id}`, `缺少角色 ${id}`);
        continue;
      }
      personaIds.push(id);
      if (!nonEmptyString(p.card, 8)) push(`personas.${id}.card`, '角色卡不能为空');
      if (!['im', 'rp'].includes(p.mode)) push(`personas.${id}.mode`, 'mode 必须是 im 或 rp');
      else if (p.mode !== EXPECTED_PERSONA_MODES[id]) {
        push(`personas.${id}.mode`, `角色 ${id} 的 mode 应为 ${EXPECTED_PERSONA_MODES[id]}`);
      }
    }
    const extra = Object.keys(suite.personas).filter(k => !EXPECTED_PERSONAS.includes(k));
    for (const id of extra) push(`personas.${id}`, `未定义的角色 ${id}`);
  }

  const allIds = new Map();
  const registerId = (id, path) => {
    if (!nonEmptyString(id)) { push(`${path}.id`, 'id 不能为空'); return; }
    if (allIds.has(id)) push(`${path}.id`, `id 重复：${id}（已见于 ${allIds.get(id)}）`);
    else allIds.set(id, path);
  };

  if (!Array.isArray(suite.shortCases)) {
    push('shortCases', 'shortCases 必须是数组');
  } else {
    if (!suite.shortCases.length) push('shortCases', 'shortCases 不能为空');
    const groupCounts = new Map();
    suite.shortCases.forEach((c, i) => {
      const base = `shortCases[${i}]`;
      if (!c || typeof c !== 'object' || Array.isArray(c)) { push(base, '题目必须是对象'); return; }
      registerId(c.id, base);
      if (!nonEmptyString(c.title)) push(`${base}.title`, 'title 不能为空');
      if (!nonEmptyString(c.group)) push(`${base}.group`, 'group 不能为空');
      else {
        groupCounts.set(c.group, (groupCounts.get(c.group) || 0) + 1);
        if (!GROUPS.includes(c.group)) push(`${base}.group`, `未知分组 ${c.group}`);
      }
      if (!nonEmptyString(c.persona)) push(`${base}.persona`, 'persona 不能为空');
      else if (!suite.personas || !suite.personas[c.persona]) push(`${base}.persona`, `角色引用不存在：${c.persona}`);
      if (!nonEmptyString(c.context)) push(`${base}.context`, 'context 不能为空');
      if (!nonEmptyString(c.user)) push(`${base}.user`, 'user 不能为空');
      if (!Array.isArray(c.history)) {
        push(`${base}.history`, 'history 必须是数组');
      } else {
        if (c.history.length % 2 !== 0) push(`${base}.history`, 'history 必须按 user/assistant 成对');
        c.history.forEach((m, j) => {
          const mp = `${base}.history[${j}]`;
          if (!m || typeof m !== 'object') { push(mp, '消息必须是对象'); return; }
          const want = j % 2 === 0 ? 'user' : 'assistant';
          if (m.role !== want) push(`${mp}.role`, `第 ${j + 1} 条历史角色应为 ${want}`);
          if (!nonEmptyString(m.content)) push(`${mp}.content`, '历史内容不能为空');
        });
      }
      if (!c.review || typeof c.review !== 'object' || Array.isArray(c.review)) {
        push(`${base}.review`, '短题 review 必须是对象');
      } else {
        if (!nonEmptyString(c.review.lookFor)) push(`${base}.review.lookFor`, 'lookFor 不能为空');
        if (!nonEmptyString(c.review.avoid)) push(`${base}.review.avoid`, 'avoid 不能为空');
        for (const k of Object.keys(c.review)) {
          if (!['lookFor', 'avoid'].includes(k)) push(`${base}.review.${k}`, '短题 review 只允许 lookFor/avoid');
        }
      }
    });
    for (const g of GROUPS) {
      const n = groupCounts.get(g) || 0;
      if (n !== 2) push('shortCases', `分组 ${g} 应恰好 2 题，实际 ${n}`);
    }
  }

  if (!Array.isArray(suite.dialogues)) {
    push('dialogues', 'dialogues 必须是数组');
  } else {
    if (!suite.dialogues.length) push('dialogues', 'dialogues 不能为空');
    suite.dialogues.forEach((d, i) => {
      const base = `dialogues[${i}]`;
      if (!d || typeof d !== 'object' || Array.isArray(d)) { push(base, '对话必须是对象'); return; }
      registerId(d.id, base);
      if (!nonEmptyString(d.title)) push(`${base}.title`, 'title 不能为空');
      if (!nonEmptyString(d.persona)) push(`${base}.persona`, 'persona 不能为空');
      else if (!suite.personas || !suite.personas[d.persona]) push(`${base}.persona`, `角色引用不存在：${d.persona}`);
      if (!nonEmptyString(d.context)) push(`${base}.context`, 'context 不能为空');
      const turns = d.turns;
      if (!Array.isArray(turns) || !turns.length) {
        push(`${base}.turns`, 'turns 必须是非空数组');
      } else {
        turns.forEach((t, j) => {
          if (!nonEmptyString(t)) push(`${base}.turns[${j}]`, '用户台词不能为空');
        });
      }
      if (!Array.isArray(d.review) || !d.review.length) {
        push(`${base}.review`, '长题 review 必须是非空数组');
      } else {
        const seen = new Set();
        let prev = 0;
        d.review.forEach((r, j) => {
          const rp = `${base}.review[${j}]`;
          if (!r || typeof r !== 'object' || Array.isArray(r)) { push(rp, 'review 项必须是对象'); return; }
          if (!Number.isInteger(r.turn)) push(`${rp}.turn`, 'turn 必须是整数');
          else {
            if (r.turn < 1) push(`${rp}.turn`, 'turn 必须从 1 开始');
            else if (Array.isArray(turns) && r.turn > turns.length) push(`${rp}.turn`, `turn 超出轮数 ${turns.length}`);
            else if (r.turn <= prev) push(`${rp}.turn`, 'turn 必须严格递增');
            else prev = r.turn;
            if (seen.has(r.turn)) push(`${rp}.turn`, '同一轮重复的 review 项');
            seen.add(r.turn);
          }
          if (!nonEmptyString(r.lookFor)) push(`${rp}.lookFor`, 'lookFor 不能为空');
          if (!nonEmptyString(r.avoid)) push(`${rp}.avoid`, 'avoid 不能为空');
        });
      }
    });
  }

  return errors;
}

/** 内容指纹：不含 version/description 等元信息，题目与模式任何变化都会变。 */
export function suiteContentFingerprint(suite) {
  return sha256(stableStringify({
    format: suite.format,
    modes: suite.modes,
    personas: suite.personas,
    shortCases: suite.shortCases,
    dialogues: suite.dialogues
  }));
}

/** 完整指纹（含 version），用于对外记录的 suiteFingerprint。 */
export function suiteFingerprint(suite) {
  return sha256(stableStringify({
    version: suite.version,
    format: suite.format,
    modes: suite.modes,
    personas: suite.personas,
    shortCases: suite.shortCases,
    dialogues: suite.dialogues
  }));
}

/**
 * 加载并校验题包。永不抛异常，失败时返回 {ok:false, reason, errors}。
 * @param {string} [file]
 */
export function loadSuite(file = SUITE_FILE) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { ok: false, suite: null, errors: [{ path: '$', message: '题包文件不可读' }], reason: '题包文件不可读' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, suite: null, errors: [{ path: '$', message: '题包不是合法 JSON' }], reason: '题包不是合法 JSON' };
  }
  const errors = validateSuite(parsed);
  if (errors.length) {
    return {
      ok: false,
      suite: null,
      errors,
      reason: `题包校验失败：${errors.slice(0, 3).map(e => `${e.path} ${e.message}`).join('；')}`
    };
  }
  const frozen = deepFreeze(parsed);
  return {
    ok: true,
    suite: frozen,
    errors: [],
    reason: '',
    fingerprint: suiteFingerprint(frozen)
  };
}

export function getPersona(suite, id) {
  return (suite && suite.personas && suite.personas[id]) || null;
}

export function getShortCase(suite, id) {
  return (suite.shortCases || []).find(c => c.id === id) || null;
}

export function getDialogue(suite, id) {
  return (suite.dialogues || []).find(d => d.id === id) || null;
}

export function getCase(suite, id) {
  return getShortCase(suite, id) || getDialogue(suite, id);
}

/** 题目所属业务线：im / rp，由角色卡决定。 */
export function trackOfCase(suite, caseId) {
  const c = getCase(suite, caseId);
  if (!c) return null;
  const p = getPersona(suite, c.persona);
  return p ? p.mode : null;
}

/** 题包只读摘要（/options 用）：不返回 review / 参考答案。 */
export function suiteSummary(suite) {
  const shortByTrack = { im: 0, rp: 0 };
  for (const c of suite.shortCases) {
    const t = trackOfCase(suite, c.id);
    if (t && shortByTrack[t] != null) shortByTrack[t] += 1;
  }
  const deepByTrack = { im: 0, rp: 0 };
  let deepTurns = 0;
  let deepCalls = 0;
  for (const d of suite.dialogues) {
    const t = trackOfCase(suite, d.id);
    if (t && deepByTrack[t] != null) deepByTrack[t] += 1;
    deepTurns += d.turns.length;
    deepCalls += d.turns.length * 2;
  }
  return {
    suiteId: SUITE_ID,
    suiteVersion: suite.version,
    suiteFingerprint: suiteFingerprint(suite),
    shortCases: suite.shortCases.length,
    shortByTrack,
    dialogues: suite.dialogues.length,
    deepByTrack,
    deepTurns,
    deepCalls,
    personas: EXPECTED_PERSONAS.map(id => {
      const p = suite.personas[id];
      const name = String(p.card || '').split(/[，,。]/)[0];
      return { id, name, mode: p.mode };
    }),
    modes: { im: suite.modes.im, rp: suite.modes.rp }
  };
}

/** 盲评卡上的简卡：题包完整 card 文本，不含姓名之外的审题信息。 */
export function personaCard(suite, personaId) {
  const p = getPersona(suite, personaId);
  return p ? p.card : '';
}

export const suitePaths = { SUITE_FILE };
