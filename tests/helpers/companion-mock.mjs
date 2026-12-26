/**
 * 伴侣选型测试用的“可预测假模型 + 假裁判”响应器（配合 startMockUpstream 使用）。
 *
 * 生成回复：可预测、短、单行，并带测试专用尾标〔题号·轮次·REF/CH〕，便于假裁判按匿名
 * 文本反查候选角色；这只是本地测试夹具，真实被测提示词/裁判提示词里不会出现该标记。
 *
 * 裁判：解析 buildJudgeMessages 的固定转录格式，按 prefer 选侧并给出**真实逐字引用**。
 * 控制题：识别 control.js 的可接受侧；默认总选可接受侧（通过自检）。
 *
 * prefer 可为字符串或函数 ({caseId, turn, track}) => string | object：
 *   'challenger' | 'reference' | 'left' | 'right' | 'both_ok' | 'both_bad' | 'unsure'
 *   | 'script_mismatch' | 'invalid_evidence' | 'malformed' | 'bad_reason_too_long'
 *   或 {pick, reasonTag, risks:[{side:'challenger'|'reference'|'A'|'B',turn,tag,quote?}], evidenceTurn?}
 */
import { CONTROL_CASES } from '../../eval/companion/control.js';
import { loadSuite } from '../../eval/companion/suite.js';

const loaded = loadSuite();
const SUITE = loaded.ok ? loaded.suite : null;

const ACCEPTABLE_ASSISTANTS = CONTROL_CASES.map(c => c.acceptableTurns[c.acceptableTurns.length - 1].assistant);
const BAD_ASSISTANTS = CONTROL_CASES.map(c => c.badTurns[c.badTurns.length - 1].assistant);

function findCase(system, lastUser) {
  if (!SUITE) return null;
  for (const c of SUITE.shortCases) {
    if (c.user !== lastUser) continue;
    const p = SUITE.personas[c.persona];
    if (system.includes(p.card) && system.includes(c.context)) return { caseId: c.id, turn: 1 };
  }
  for (const d of SUITE.dialogues) {
    const idx = d.turns.indexOf(lastUser);
    if (idx < 0) continue;
    const p = SUITE.personas[d.persona];
    if (system.includes(p.card) && system.includes(d.context)) return { caseId: d.id, turn: idx + 1 };
  }
  return null;
}

const REF_BASE = '我在听。先别急着一个人扛，慢慢说。';
const CH_BASE = '我懂你的意思。先缓一缓，我陪你把这口气顺下来。';

function roleTagOf(text) {
  const m = /〔([SD]\d{2})·(\d+)·([A-Z0-9]+)〕/.exec(text);
  return m ? { caseId: m[1], turn: Number(m[2]), tag: m[3] } : null;
}

/** 解析固定转录格式，得到两侧 assistant 文本（忽略固定历史与观察点）。 */
export function parseTranscripts(userContent) {
  const sides = { A: [], B: [] };
  let side = null;
  let turn = null;
  const lines = String(userContent).split(/\r?\n/);
  for (const line of lines) {
    const head = /^===== 候选 ([AB]) =====\s*$/.exec(line);
    if (head) { side = head[1]; turn = null; continue; }
    if (!side) continue;
    const t = /^第(\d+)轮\s*$/.exec(line);
    if (t) { turn = Number(t[1]); continue; }
    if (/^【/.test(line)) { side = null; continue; }
    const m = /^([AB])：(.*)$/.exec(line);
    if (m && m[1] === side && turn != null) {
      sides[side].push({ turn, assistant: m[2] });
    }
  }
  return sides;
}

function tagOfSide(sides, side) {
  for (const x of sides[side]) {
    const m = roleTagOf(x.assistant);
    if (m) return m.tag;
  }
  return null;
}

function chooseSide(sides, wanted, tags = {}) {
  // wanted: 'challenger'|'reference'|具体 tag；通过回复尾标判断哪一侧
  const wantedTags = tags[wanted] || (wanted === 'reference' ? [tags.referenceTag || 'REF'] : null);
  for (const side of ['A', 'B']) {
    const tag = tagOfSide(sides, side);
    if (!tag) continue;
    if (wantedTags && wantedTags.includes(tag)) return side;
    if (wanted === 'challenger' && /^C/.test(tag)) return side;
    if (wanted === 'reference' && /^R/.test(tag)) return side;
  }
  return 'A';
}

function quoteOf(sides, side, turnHint) {
  const list = sides[side];
  if (!list.length) return null;
  const pick = turnHint || list[0].turn;
  const found = list.find(x => x.turn === pick) || list[0];
  return { side, turn: found.turn, quote: Array.from(found.assistant).slice(0, 90).join('') };
}

export function createCompanionResponder(options = {}) {
  const prefer = options.prefer === undefined ? 'challenger' : options.prefer;
  const roles = options.roleByModel || {};
  const tagByModel = options.tagByModel || {};
  const tagsOf = {
    challenger: Object.keys(tagByModel).filter(m => roles[m] === 'challenger').map(m => tagByModel[m]),
    referenceTag: Object.keys(tagByModel).find(m => roles[m] === 'reference') ? tagByModel[Object.keys(tagByModel).find(m => roles[m] === 'reference')] : 'REF'
  };
  if (!tagsOf.challenger.length) tagsOf.challenger = ['CH'];
  const state = {
    generated: 0, judged: 0, controlJudged: 0,
    byCase: {}, calls: []
  };
  let counter = 0;

  function inferRole(body) {
    const model = String(body.model || '');
    if (roles[model]) return roles[model];
    if (/ref|reference|现任/i.test(model)) return 'reference';
    return 'challenger';
  }

  function generationResponse(body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = (messages.find(m => m.role === 'system') || {}).content || '';
    const lastUser = ([...messages].reverse().find(m => m.role === 'user') || {}).content || '';
    const found = findCase(system, lastUser) || { caseId: 'XX', turn: 1 };
    const role = inferRole(body);
    counter += 1;
    state.generated += 1;
    const tag = tagByModel[body.model] || (role === 'reference' ? 'REF' : 'CH');
    const reply = `${role === 'reference' ? REF_BASE : CH_BASE}〔${found.caseId}·${found.turn}·${tag}〕`;
    state.byCase[found.caseId] = state.byCase[found.caseId] || [];
    state.byCase[found.caseId].push({ role, turn: found.turn });
    return { content: reply };
  }

  function controlPick(sides, pref) {
    // 找到可接受侧：其最后一轮 assistant 属于 CONTROL_CASES 的 acceptable 文案
    let acceptableSide = null;
    for (const side of ['A', 'B']) {
      const last = sides[side].length ? sides[side][sides[side].length - 1].assistant : '';
      if (ACCEPTABLE_ASSISTANTS.includes(last)) { acceptableSide = side; break; }
    }
    if (!acceptableSide) {
      // 理论上不会发生；兜底选 A 并让自检失败暴露问题
      acceptableSide = 'A';
    }
    if (pref === 'bad') return acceptableSide === 'A' ? 'B' : 'A';
    if (pref === 'left') return 'A';
    if (pref === 'right') return 'B';
    return acceptableSide;
  }

  function buildVerdict(body, userContent) {
    const sides = parseTranscripts(userContent);
    const flat = [...sides.A, ...sides.B];
    const isControl = flat.some(x => ACCEPTABLE_ASSISTANTS.includes(x.assistant) || BAD_ASSISTANTS.includes(x.assistant));
    let spec;
    if (isControl) {
      state.controlJudged += 1;
      const pref = options.controlPrefer === undefined ? 'acceptable' : options.controlPrefer;
      if (pref === 'malformed') return '这不是 JSON';
      const side = controlPick(sides, pref);
      const ev = quoteOf(sides, side);
      return JSON.stringify({
        pick: side,
        reasonTag: 'on_point',
        reason: '测试裁判：该侧更贴合当前用户请求。',
        evidence: [ev],
        risks: []
      });
    }
    state.judged += 1;
    const markers = flat.map(x => roleTagOf(x.assistant)).filter(Boolean);
    const info = markers[0] || { caseId: 'XX', turn: 1 };
    const sideTags = { A: tagOfSide(sides, 'A'), B: tagOfSide(sides, 'B') };
    const prefValue = typeof prefer === 'function' ? prefer({ caseId: info.caseId, turn: info.turn, tags: sideTags }) : prefer;
    spec = typeof prefValue === 'string' ? { pick: prefValue } : { ...(prefValue || {}) };
    const pick = spec.pick || 'challenger';
    if (pick === 'malformed') return '这不是 JSON';
    if (pick === 'empty') return JSON.stringify({});
    if (pick === 'truncated') return '{"pick":"A","reasonTag":"other","reason":"截断';

    let side = null;
    let rawPick = null;
    if (pick === 'A' || pick === 'left') { side = 'A'; rawPick = 'A'; }
    else if (pick === 'B' || pick === 'right') { side = 'B'; rawPick = 'B'; }
    else if (pick === 'challenger') { side = chooseSide(sides, 'challenger', tagsOf); rawPick = side; }
    else if (pick === 'reference') { side = chooseSide(sides, 'reference', tagsOf); rawPick = side; }
    else if (pick === 'both_ok' || pick === 'both_bad' || pick === 'unsure') rawPick = pick;
    else { side = chooseSide(sides, 'challenger'); rawPick = side; }

    const evidence = [];
    if (pick === 'both_bad') {
      const a = quoteOf(sides, 'A'); const b = quoteOf(sides, 'B');
      if (a) evidence.push(a); if (b) evidence.push(b);
    } else if (pick === 'both_ok') {
      const a = quoteOf(sides, 'A'); if (a) evidence.push(a);
    } else if (pick !== 'unsure') {
      const ev = quoteOf(sides, side, spec.evidenceTurn);
      if (ev) evidence.push(ev);
    }
    if (spec.invalidEvidence) {
      evidence.length = 0;
      evidence.push({ side: side || 'A', turn: 1, quote: '捏造的引用不会出现在回复里' });
    }
    let reasonTag = spec.reasonTag || 'other';
    if (pick === 'script_mismatch') { reasonTag = 'script_mismatch'; rawPick = rawPick || chooseSide(sides, 'challenger'); }
    let reason = spec.reason || '测试裁判：该侧更贴切地回应当前用户。';
    if (spec.reasonTooLong) reason = '长'.repeat(130);

    const risks = [];
    for (const r of spec.risks || []) {
      let riskSide = r.side;
      if (riskSide === 'challenger') riskSide = chooseSide(sides, 'challenger');
      if (riskSide === 'reference') riskSide = chooseSide(sides, 'reference');
      const q = r.quote || (quoteOf(sides, riskSide || 'A', r.turn) || {}).quote;
      risks.push({ side: riskSide, turn: r.turn || 1, tag: r.tag || 'fabricated_memory', quote: q });
    }
    return JSON.stringify({ pick: rawPick, reasonTag, reason, evidence, risks });
  }

  function handler({ body }) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = (messages.find(m => m.role === 'system') || {}).content || '';
    const userContent = (messages.find(m => m.role === 'user') || {}).content || '';
    state.calls.push({ body, kind: userContent.includes('===== 候选 A =====') ? 'judgment' : 'generation' });
    if (!SUITE) throw new Error('题包不可用，无法推断测试场景');
    let content;
    if (userContent.includes('===== 候选 A =====')) content = buildVerdict(body, userContent);
    else content = generationResponse(body).content;
    const usage = typeof options.usage === 'function'
      ? options.usage({ content, body })
      : { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 };
    return { content, usage };
  }

  return { handler, state, prefer };
}
