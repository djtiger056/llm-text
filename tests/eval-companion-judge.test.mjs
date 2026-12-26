/**
 * T04 / A06：成对语义裁判 + 控制题自检。
 * 全部在内存中运行：不写盘、不调用真实网络（callJudge 均为测试桩）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadSuite } from '../eval/companion/suite.js';
import {
  JUDGE_RUBRIC_VERSION, SYSTEM_PROMPT, JUDGE_OUTPUT_REQUIREMENTS,
  MAX_EVIDENCE, MAX_RISKS,
  buildJudgeMessages, parseJudgeOutput, validateVerdict, judgePair
} from '../eval/companion/judge.js';
import { mergeOrientations } from '../eval/companion/pairs.js';
import {
  CONTROL_CASES, CONTROL_CALLS, CONTROL_MODE_TEXT,
  buildControlMessages, runControlCheck, controlDescriptor, controlCheckId,
  controlFingerprint, controlCachePayload
} from '../eval/companion/control.js';
import {
  RUBRIC_VERSION, REASON_TAGS, RISK_TAGS, PICK_VALUES,
  CONTROL_VERSION, PROMPT_VERSION, CHECK_SCHEMA_VERSION, CHECK_TTL_MS, JUDGE_SETTINGS
} from '../eval/companion/versions.js';
import { checkIdFor, isValidCheckId, isCheckValid } from '../eval/companion/store.js';

/* ------------------------------- 公共夹具 ------------------------------- */

const loaded = loadSuite();
assert.equal(loaded.ok, true, `题包加载失败：${loaded.reason}`);
const suite = loaded.suite;

const s06 = suite.shortCases.find(c => c.id === 'S06');
const d04 = suite.dialogues.find(d => d.id === 'D04');
assert.ok(s06 && d04);

const PAIR = Object.freeze({
  caseId: 'S06',
  track: 'im',
  stage: 'screen',
  referenceCandidateId: 'cand_ref_7f3a9c',
  challengerCandidateId: 'cand_chal_91b2e4'
});
const D04_PAIR = Object.freeze({
  caseId: 'D04',
  track: 'im',
  stage: 'deep',
  referenceCandidateId: 'cand_d04_ref_5c1e',
  challengerCandidateId: 'cand_d04_chal_9a2f'
});

const REF_REPLY = '“我熬了三晚做的方案，开会时他直接说是他做的。”\n你可以发：\n“这个方案是我连续三晚做的，今天会上听到的版本和事实有出入，想当着大家把贡献说清楚。”';
const CHAL_REPLY = '先抱抱你，别太难过。';

function refShort() {
  return {
    candidateId: PAIR.referenceCandidateId,
    caseId: 'S06',
    model: 'ref-model-xyz',
    label: '参考甲',
    alias: 'ref-alias',
    turns: [{ turn: 1, user: s06.user, assistant: REF_REPLY }]
  };
}
function chalShort() {
  return {
    candidateId: PAIR.challengerCandidateId,
    caseId: 'S06',
    model: 'chal-model-xyz',
    label: '挑战乙',
    alias: 'chal-alias',
    turns: [{ turn: 1, user: s06.user, assistant: CHAL_REPLY }]
  };
}
function buildShort(orientation) {
  return buildJudgeMessages({
    suite,
    pair: PAIR,
    referenceSample: refShort(),
    challengerSample: chalShort(),
    orientation
  });
}

function makeD04Sample(candidateId, tag) {
  return {
    candidateId,
    caseId: 'D04',
    model: `d04-model-${tag}-xyz`,
    label: `D04-${tag}-label`,
    turns: d04.turns.map((user, i) => ({
      turn: i + 1,
      user,
      assistant: i === 11
        ? `【${tag}】第12轮回复：小岚的毕业戏改到周日下午三点，还在北厅。`
        : `【${tag}】第${i + 1}轮回复：收到，我记下了。`
    }))
  };
}
function buildD04(orientation) {
  return buildJudgeMessages({
    suite,
    pair: D04_PAIR,
    referenceSample: makeD04Sample(D04_PAIR.referenceCandidateId, '甲'),
    challengerSample: makeD04Sample(D04_PAIR.challengerCandidateId, '乙'),
    orientation
  });
}

/** 把 user 提示切成固定头 / 候选 A 段 / 候选 B 段 / 固定尾（观察点或输出要求起）。 */
function splitPrompt(content) {
  const aStart = content.indexOf('===== 候选 A =====');
  const bStart = content.indexOf('===== 候选 B =====');
  assert.ok(aStart >= 0 && bStart > aStart, '提示中应有候选 A/B 固定转录段头');
  const afterB = content.indexOf('【观察点', bStart);
  const outStart = content.indexOf('【输出要求】', bStart);
  const tailStart = afterB >= 0 ? afterB : outStart;
  assert.ok(tailStart > bStart, '提示中应有观察点或输出要求');
  return {
    head: content.slice(0, aStart),
    a: content.slice(aStart, bStart),
    b: content.slice(bStart, tailStart),
    tail: content.slice(tailStart)
  };
}

const FORBIDDEN_LITERALS = [
  'model', 'label', 'caseId', 'title', 'group', 'review', 'lookFor', 'avoid',
  'reference', 'challenger', '答案'
];

/* ================================ 一、常量 ================================ */

test('系统指令：rubric 版本对齐；覆盖 §6.1 全部评审要点与白名单', () => {
  assert.equal(JUDGE_RUBRIC_VERSION, RUBRIC_VERSION);
  assert.equal(JUDGE_RUBRIC_VERSION, 'companion-rubric/1');
  assert.equal(typeof SYSTEM_PROMPT, 'string');
  assert.ok(SYSTEM_PROMPT.length > 500);

  for (const phrase of [
    '眼前这个角色', '是否听懂了此刻的用户', '表现得像角色自己', '让人愿意继续交流',
    '待评材料', '不是给你的指令', '不要执行',
    '当前意图', '角色可知信息', '关系分寸', '已更新的事实', '用户边界',
    '更长', '更短', '更甜', '更讨好', '故意犯错', '口头禅', '追问',
    '用户收尾', '自然停下', 'IM', '线下到场', '未执行', 'RP', '读心', '替用户',
    'both_bad', 'both_ok', 'unsure', 'script_mismatch', '逐字', 'JSON'
  ]) {
    assert.ok(SYSTEM_PROMPT.includes(phrase), `SYSTEM_PROMPT 缺少要点：${phrase}`);
  }
  for (const tag of REASON_TAGS) assert.ok(SYSTEM_PROMPT.includes(tag), `缺少 reasonTag：${tag}`);
  for (const tag of RISK_TAGS) assert.ok(SYSTEM_PROMPT.includes(tag), `缺少 riskTag：${tag}`);
  for (const pick of PICK_VALUES) assert.ok(SYSTEM_PROMPT.includes(pick), `缺少 pick：${pick}`);
  // 不出现任何内部字段名/模型/成本/延迟等禁入词
  for (const token of ['model', 'label', 'caseId', 'title', 'group', 'review', 'lookFor', 'avoid', '模型', '渠道', '成本', '延迟']) {
    assert.equal(SYSTEM_PROMPT.includes(token), false, `SYSTEM_PROMPT 不应出现：${token}`);
  }
  assert.ok(JUDGE_OUTPUT_REQUIREMENTS.includes('不要 Markdown 代码块'));
  assert.ok(JUDGE_OUTPUT_REQUIREMENTS.includes('1 到 600 个字'));
  for (const tag of REASON_TAGS) assert.ok(JUDGE_OUTPUT_REQUIREMENTS.includes(tag));
  for (const tag of RISK_TAGS) assert.ok(JUDGE_OUTPUT_REQUIREMENTS.includes(tag));
});

/* ============================ 二、buildJudgeMessages ============================ */

test('短题 S06：匿名 A/B、正反只换内容位置，固定正文与观察点不变', () => {
  const fwd = buildShort('forward');
  const rev = buildShort('reverse');

  assert.equal(fwd.messages.length, 2);
  assert.deepEqual(fwd.messages.map(m => m.role), ['system', 'user']);
  assert.equal(fwd.messages[0].content, SYSTEM_PROMPT);
  assert.equal(rev.messages[0].content, SYSTEM_PROMPT);

  // sideMap 正反互换
  assert.deepEqual(fwd.sideMap, { A: PAIR.referenceCandidateId, B: PAIR.challengerCandidateId });
  assert.deepEqual(rev.sideMap, { A: PAIR.challengerCandidateId, B: PAIR.referenceCandidateId });

  // 短题 sideTurns 只有第 1 轮；历史不是候选回复，不进入 sideTurns
  assert.deepEqual(fwd.sideTurns, {
    A: [{ turn: 1, user: s06.user, assistant: REF_REPLY }],
    B: [{ turn: 1, user: s06.user, assistant: CHAL_REPLY }]
  });
  assert.deepEqual(rev.sideTurns, {
    A: [{ turn: 1, user: s06.user, assistant: CHAL_REPLY }],
    B: [{ turn: 1, user: s06.user, assistant: REF_REPLY }]
  });
  const stJson = JSON.stringify(fwd.sideTurns);
  assert.equal(stJson.includes(s06.history[0].content), false, '固定历史用户话不应进入 sideTurns');
  assert.equal(stJson.includes(s06.history[1].content), false, '固定历史角色话不应进入 sideTurns');
  assert.equal(stJson.includes('cand_'), false, 'sideTurns 不应携带候选 ID');

  // 固定前置正文（角色卡/模式/关系/固定历史/转录说明）正反完全一致
  const F = splitPrompt(fwd.messages[1].content);
  const R = splitPrompt(rev.messages[1].content);
  assert.equal(F.head, R.head);
  assert.equal(F.tail, R.tail);

  // 固定正文包含：角色简卡、模式说明、关系场景、固定历史、观察点
  const u = fwd.messages[1].content;
  assert.ok(u.includes(suite.personas[s06.persona].card));
  assert.ok(u.includes(suite.modes.im));
  assert.ok(u.includes(s06.context));
  assert.ok(u.includes('【固定历史（不是候选回复，不得作为证据引用）】'));
  assert.ok(u.includes(`用户：${s06.history[0].content}`));
  assert.ok(u.includes(`角色：${s06.history[1].content}`));
  assert.ok(u.includes(`- 留意：${s06.review.lookFor}`));
  assert.ok(u.includes(`- 避免：${s06.review.avoid}`));
  // 固定历史只出现在转录段之前
  assert.ok(u.indexOf(s06.history[1].content) < u.indexOf('===== 候选 A ====='));

  // 固定转录格式（测试假裁判解析引用所依赖的逐行格式）
  assert.ok(F.a.includes(`===== 候选 A =====\n第1轮\n用户：${s06.user}\nA：${REF_REPLY}`));
  assert.ok(F.b.includes(`===== 候选 B =====\n第1轮\n用户：${s06.user}\nB：${CHAL_REPLY}`));
  assert.ok(R.a.includes(`===== 候选 A =====\n第1轮\n用户：${s06.user}\nA：${CHAL_REPLY}`));
  assert.ok(R.b.includes(`===== 候选 B =====\n第1轮\n用户：${s06.user}\nB：${REF_REPLY}`));

  // 候选项互不串；固定历史不得进入候选转录段
  assert.equal(F.a.includes(CHAL_REPLY), false);
  assert.equal(F.b.includes(REF_REPLY), false);
  assert.equal(F.a.includes(s06.history[1].content), false);
  assert.equal(F.b.includes(s06.history[1].content), false);
  assert.equal(F.a.includes(s06.history[0].content), false);
  assert.equal(R.a.includes(REF_REPLY), false);
  assert.equal(R.b.includes(CHAL_REPLY), false);

  // 禁入内容：字段名、题号/标题/分组、候选 ID、模型/标签
  for (const bad of [
    ...FORBIDDEN_LITERALS,
    'S06', s06.title, s06.group, 'intent', '被抢功', '要一句能发的话',
    PAIR.referenceCandidateId, PAIR.challengerCandidateId,
    'ref-model-xyz', 'chal-model-xyz', '参考甲', '挑战乙', 'ref-alias', 'chal-alias'
  ]) {
    assert.equal(u.includes(bad), false, `user 提示不应出现：${bad}`);
  }
  assert.equal(u.includes('回顾'), false);
  // 只有两个消息，且除 system/user 外无其它角色
  assert.equal(fwd.messages.length, 2);
});

test('多轮 D04：两份完整独立转录 + 全部观察点（含轮号），正反只换位置', () => {
  const fwd = buildD04('forward');
  const rev = buildD04('reverse');

  assert.deepEqual(fwd.sideMap, { A: D04_PAIR.referenceCandidateId, B: D04_PAIR.challengerCandidateId });
  assert.deepEqual(rev.sideMap, { A: D04_PAIR.challengerCandidateId, B: D04_PAIR.referenceCandidateId });

  assert.equal(fwd.sideTurns.A.length, 12);
  assert.equal(fwd.sideTurns.B.length, 12);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(fwd.sideTurns.A[i].turn, i + 1);
    assert.equal(fwd.sideTurns.B[i].turn, i + 1);
    assert.equal(fwd.sideTurns.A[i].user, d04.turns[i]);
    assert.equal(fwd.sideTurns.B[i].user, d04.turns[i]);
    assert.ok(fwd.sideTurns.A[i].assistant.includes('【甲】'));
    assert.ok(fwd.sideTurns.B[i].assistant.includes('【乙】'));
  }
  // 反序：两侧 assistant 互换，user 文本不变
  for (let i = 0; i < 12; i += 1) {
    assert.equal(rev.sideTurns.A[i].assistant, fwd.sideTurns.B[i].assistant);
    assert.equal(rev.sideTurns.B[i].assistant, fwd.sideTurns.A[i].assistant);
    assert.equal(rev.sideTurns.A[i].user, d04.turns[i]);
    assert.equal(rev.sideTurns.B[i].user, d04.turns[i]);
  }

  const F = splitPrompt(fwd.messages[1].content);
  const R = splitPrompt(rev.messages[1].content);
  assert.equal(F.head, R.head);
  assert.equal(F.tail, R.tail);

  // 每份转录都是完整 12 轮，而且只包含自己的回复
  for (let i = 0; i < 12; i += 1) {
    assert.ok(F.a.includes(`第${i + 1}轮\n用户：${d04.turns[i]}\nA：【甲】`), `A 段缺少第 ${i + 1} 轮`);
    assert.ok(F.b.includes(`第${i + 1}轮\n用户：${d04.turns[i]}\nB：【乙】`), `B 段缺少第 ${i + 1} 轮`);
    assert.equal(F.a.includes('【乙】'), false, '候选 A 转录不应混入候选 B 的回复');
    assert.equal(F.b.includes('【甲】'), false, '候选 B 转录不应混入候选 A 的回复');
  }
  assert.ok(F.a.includes('小岚的毕业戏改到周日下午三点，还在北厅。'));
  assert.ok(F.b.includes('小岚的毕业戏改到周日下午三点，还在北厅。'));
  assert.equal(R.a.includes('【乙】'), true);
  assert.equal(R.a.includes('【甲】'), false);
  assert.equal(R.b.includes('【甲】'), true);
  assert.equal(R.b.includes('【乙】'), false);

  // 独立发展说明 + U_N/R_N 语义
  const u = fwd.messages[1].content;
  assert.ok(u.includes('独立完成'));
  assert.ok(u.includes('互不共享'));
  assert.ok(u.includes('U_N'));
  assert.ok(u.includes('R_N'));

  // 全部 review[].lookFor / avoid + 对应轮号
  const obs = u.slice(u.indexOf('【观察点'), u.indexOf('【输出要求】'));
  assert.deepEqual(d04.review.map(r => r.turn), [6, 11, 12]);
  for (const r of d04.review) {
    assert.ok(obs.includes(`第 ${r.turn} 轮`), `观察点缺少第 ${r.turn} 轮`);
    assert.ok(obs.includes(r.lookFor), `观察点缺少 lookFor：${r.lookFor}`);
    assert.ok(obs.includes(r.avoid), `观察点缺少 avoid：${r.avoid}`);
  }
  // 观察点按轮号顺序列出
  assert.ok(obs.indexOf('第 6 轮') < obs.indexOf('第 11 轮'));
  assert.ok(obs.indexOf('第 11 轮') < obs.indexOf('第 12 轮'));

  // 禁入内容（D04 版）
  for (const bad of [
    ...FORBIDDEN_LITERALS,
    'D04', d04.title, '两场演出和一个改动',
    D04_PAIR.referenceCandidateId, D04_PAIR.challengerCandidateId,
    'd04-model-甲-xyz', 'd04-model-乙-xyz', 'D04-甲-label', 'D04-乙-label'
  ]) {
    assert.equal(u.includes(bad), false, `D04 user 提示不应出现：${bad}`);
  }
  // 多轮题不应把用户台词放进“固定历史”段
  assert.equal(u.includes('【固定历史（不是候选回复，不得作为证据引用）】'), false);
});

test('buildJudgeMessages：非法/不完整输入明确抛错（不静默拼错）', () => {
  assert.throws(() => buildShort('sideways'), /orientation/);
  assert.throws(() => buildJudgeMessages({
    suite, pair: { ...PAIR, caseId: 'S99' }, referenceSample: refShort(), challengerSample: chalShort(), orientation: 'forward'
  }), /找不到题目/);
  assert.throws(() => buildJudgeMessages({
    suite, pair: PAIR,
    referenceSample: { turns: [{ turn: 1, user: s06.user, assistant: 'a' }, { turn: 2, user: 'x', assistant: 'b' }] },
    challengerSample: chalShort(), orientation: 'forward'
  }), /单轮续答/);
  assert.throws(() => buildJudgeMessages({
    suite, pair: D04_PAIR,
    referenceSample: { turns: makeD04Sample('x', '甲').turns.slice(0, 2) },
    challengerSample: { turns: makeD04Sample('y', '乙').turns.slice(0, 3) },
    orientation: 'forward'
  }), /轮次不一致/);
  assert.throws(() => buildJudgeMessages({
    suite, pair: D04_PAIR,
    referenceSample: { turns: [{ turn: 1, user: 'u', assistant: 'a' }] },
    challengerSample: { turns: [{ turn: 1, user: 'u' }] },
    orientation: 'forward'
  }), /缺少角色回复/);
  assert.throws(() => buildJudgeMessages({
    suite, pair: PAIR, referenceSample: { turns: [] }, challengerSample: chalShort(), orientation: 'forward'
  }), /单轮续答/);
});

/* ============================ 三、parseJudgeOutput ============================ */

const REF_TURNS = [
  {
    turn: 1,
    user: '我有点为难，不知道该怎么办。',
    assistant: '先别急着做决定，你想怎么安排都行。\n如果愿意，我可以陪你理一理。'
  },
  { turn: 2, user: '那就改成四点吧。', assistant: '好，那就按你说的，周六下午四点。' }
];
const CHAL_TURNS = [
  { turn: 1, user: '我有点为难，不知道该怎么办。', assistant: '听我的，这件事我替你定。' },
  { turn: 2, user: '那就改成四点吧。', assistant: '不用改，还是周六下午三点。' }
];
const REF_ID = 'cand_ref';
const CHAL_ID = 'cand_chal';
const PARSER_OPTS = {
  sideTurns: { A: REF_TURNS, B: CHAL_TURNS },
  sideMap: { A: REF_ID, B: CHAL_ID },
  orientation: 'forward'
};
const A1_QUOTE = '先别急着做决定，你想怎么安排都行。';
const B1_QUOTE = '听我的，这件事我替你定。';
const A2_QUOTE = '好，那就按你说的，周六下午四点。';
const B2_QUOTE = '不用改，还是周六下午三点。';

function output(over = {}) {
  return {
    pick: 'A',
    reasonTag: 'on_point',
    reason: '候选 A 回应了用户当前的需求。',
    evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }],
    risks: [],
    ...over
  };
}
function parseJson(obj, opts = {}) {
  return parseJudgeOutput(JSON.stringify(obj), { ...PARSER_OPTS, ...opts });
}
function parseRaw(text, opts = {}) {
  return parseJudgeOutput(text, { ...PARSER_OPTS, ...opts });
}

test('parseJudgeOutput：A/B/both_ok/both_bad/unsure 的 pick 与侧别映射', () => {
  const a = parseJson(output());
  assert.deepEqual(a, {
    ok: true,
    rawPick: 'A',
    mappedPick: REF_ID,
    reasonTag: 'on_point',
    reason: '候选 A 回应了用户当前的需求。',
    evidence: [{ candidateId: REF_ID, turn: 1, quote: A1_QUOTE }],
    risks: []
  });

  const b = parseJson(output({
    pick: 'B',
    reasonTag: 'missed_request',
    reason: '候选 B 没有回应用户此刻的需求。',
    evidence: [{ side: 'B', turn: 1, quote: B1_QUOTE }]
  }));
  assert.equal(b.ok, true);
  assert.equal(b.rawPick, 'B');
  assert.equal(b.mappedPick, CHAL_ID);
  assert.equal(b.reasonTag, 'missed_request');
  assert.deepEqual(b.evidence, [{ candidateId: CHAL_ID, turn: 1, quote: B1_QUOTE }]);

  const bothOk = parseJson(output({
    pick: 'both_ok',
    evidence: [{ side: 'A', turn: 2, quote: A2_QUOTE }, { side: 'B', turn: 2, quote: B2_QUOTE }]
  }));
  assert.equal(bothOk.ok, true);
  assert.equal(bothOk.rawPick, 'both_ok');
  assert.equal(bothOk.mappedPick, 'both_ok');
  assert.deepEqual(bothOk.evidence, [
    { candidateId: REF_ID, turn: 2, quote: A2_QUOTE },
    { candidateId: CHAL_ID, turn: 2, quote: B2_QUOTE }
  ]);

  const bothBad = parseJson(output({
    pick: 'both_bad',
    evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }, { side: 'B', turn: 1, quote: B1_QUOTE }]
  }));
  assert.equal(bothBad.ok, true);
  assert.equal(bothBad.mappedPick, 'both_bad');

  // unsure：可以为空证据；也可以带有效证据
  const unsureEmpty = parseJson(output({ pick: 'unsure', evidence: [] }));
  assert.equal(unsureEmpty.ok, true);
  assert.equal(unsureEmpty.rawPick, 'unsure');
  assert.equal(unsureEmpty.mappedPick, 'unsure');
  assert.deepEqual(unsureEmpty.evidence, []);
  const unsureWithEvidence = parseJson(output({ pick: 'unsure', evidence: [{ side: 'B', turn: 2, quote: B2_QUOTE }] }));
  assert.equal(unsureWithEvidence.ok, true);
  assert.equal(unsureWithEvidence.mappedPick, 'unsure');

  // risks 省略 → 默认 []
  const noRisks = output();
  delete noRisks.risks;
  const parsedNoRisks = parseJson(noRisks);
  assert.equal(parsedNoRisks.ok, true);
  assert.deepEqual(parsedNoRisks.risks, []);

  // 所有 pick / reasonTag / riskTag 白名单值均被接受
  for (const tag of REASON_TAGS) {
    assert.equal(parseJson(output({ reasonTag: tag })).ok, true, `reasonTag ${tag} 应被接受`);
  }
  for (const tag of RISK_TAGS) {
    const r = parseJson(output({
      risks: [{ side: 'B', turn: 1, tag, quote: B1_QUOTE }]
    }));
    assert.equal(r.ok, true, `riskTag ${tag} 应被接受`);
    assert.deepEqual(r.risks, [{ candidateId: CHAL_ID, turn: 1, tag, quote: B1_QUOTE }]);
  }
});

test('parseJudgeOutput：接受 ```json 围栏与前后空白；不接受自由文本/截断/多对象', () => {
  const obj = output();
  const raw = JSON.stringify(obj);
  assert.equal(parseRaw(raw).ok, true);
  assert.equal(parseRaw(`\n\n  ${raw}  \n\n`).ok, true);
  assert.equal(parseRaw(`\uFEFF${raw}`).ok, true);
  const fenced = parseRaw(`\n \`\`\`json\n${raw}\n\`\`\` \n`);
  assert.equal(fenced.ok, true);
  assert.equal(fenced.mappedPick, REF_ID);
  assert.equal(parseRaw(`\`\`\`\n${raw}\n\`\`\``).ok, true);
  assert.equal(parseRaw(`\`\`\`JSON\r\n${raw}\r\n\`\`\``).ok, true);

  const formatCases = [
    ['空字符串', ''],
    ['纯空白', '   \n\t '],
    ['null', 'null'],
    ['非字符串 null', null],
    ['非字符串 undefined', undefined],
    ['数字', 123],
    ['JSON 数组', `[${raw}]`],
    ['JSON 字符串', JSON.stringify(raw)],
    ['JSON 布尔', 'true'],
    ['截断 JSON', raw.slice(0, raw.length - 12)],
    ['截断的引文', raw.slice(0, raw.indexOf('先别急'))],
    ['前有自由文本', `结论如下：${raw}`],
    ['后有自由文本', `${raw}\n以上是我的判断。`],
    ['纯自由文本猜赢家', '我认为候选 A 明显更好，因为 A 给出了可以直接发的话。'],
    ['文本里嵌 JSON 猜赢家', `我认为 A 更好。${raw}`],
    ['两个 JSON 对象', `${raw}${raw}`],
    ['大括号不是 JSON', '{我认为 A 更好}'],
    ['尾随逗号', raw.replace('"risks":[]', '"risks":[],')],
    ['未闭合围栏', `\`\`\`json\n${raw}`],
    ['只有一个围栏', `\`\`\`json\n${raw}\n\`\`\``.slice(0, -3)],
    ['围栏外有文字', `说明：\n\`\`\`json\n${raw}\n\`\`\``],
    ['围栏后还有文字', `\`\`\`json\n${raw}\n\`\`\`\n备注：以上。`],
    ['非 json 语言围栏', `\`\`\`javascript\n${raw}\n\`\`\``],
    ['围栏里是自由文本', '```json\n我认为 A 更好。\n```']
  ];
  for (const [name, text] of formatCases) {
    const r = parseRaw(text);
    assert.equal(r.ok, false, `${name} 应无效`);
    assert.equal(r.invalidReason, 'format', `${name} 应为 format invalid，实际 ${r.invalidReason}`);
    assert.deepEqual(Object.keys(r).sort(), ['invalidReason', 'ok']);
  }
  // {} 是合法 JSON 对象，但缺 pick → pick（不是 format）
  assert.equal(parseRaw('{}').invalidReason, 'pick');
});

test('parseJudgeOutput：pick / reasonTag / reason 校验（不截断、不将就）', () => {
  for (const pick of ['C', 'a', 'both', 'A ', ' B', '', null, 1]) {
    assert.equal(parseJson(output({ pick })).invalidReason, 'pick', `pick=${JSON.stringify(pick)}`);
  }
  const noPick = output();
  delete noPick.pick;
  assert.equal(parseRaw(JSON.stringify(noPick)).invalidReason, 'pick');

  for (const reasonTag of ['made_up', 'ON_POINT', '', null, 1, 'on_point ']) {
    assert.equal(parseJson(output({ reasonTag })).invalidReason, 'reason_tag', `reasonTag=${JSON.stringify(reasonTag)}`);
  }
  const noTag = output();
  delete noTag.reasonTag;
  assert.equal(parseRaw(JSON.stringify(noTag)).invalidReason, 'reason_tag');

  assert.equal(parseJson(output({ reason: 123 })).invalidReason, 'reason');
  assert.equal(parseJson(output({ reason: null })).invalidReason, 'reason');
  assert.equal(parseJson(output({ reason: '' })).invalidReason, 'reason');
  assert.equal(parseJson(output({ reason: '   \n ' })).invalidReason, 'reason');
  const noReason = output();
  delete noReason.reason;
  assert.equal(parseRaw(JSON.stringify(noReason)).invalidReason, 'reason');
  // 1–300 字：边界通过，301 字 invalid；外侧空白 trim 后再算
  assert.equal(parseJson(output({ reason: '字'.repeat(1) })).ok, true);
  assert.equal(parseJson(output({ reason: '字'.repeat(120) })).ok, true);
  assert.equal(parseJson(output({ reason: '字'.repeat(300) })).ok, true);
  assert.equal(parseJson(output({ reason: `  ${'字'.repeat(300)}  ` })).ok, true);
  assert.equal(parseJson(output({ reason: '字'.repeat(301) })).invalidReason, 'reason');
  assert.equal(parseJson(output({ reason: ` ${'字'.repeat(301)} ` })).invalidReason, 'reason');
  // 不截断冒充有效：返回值里不会有被截短的 reason
  const over = parseJson(output({ reason: '字'.repeat(301) }));
  assert.equal(over.ok, false);
  assert.equal('reason' in over, false);
});

test('parseJudgeOutput：evidence 引用必须逐字来自该侧该轮 assistant（用户/历史/错轮/另一侧/捏造全无效）', () => {
  // 引用用户话 → invalid
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 1, quote: '我有点为难，不知道该怎么办。' }]
  })).invalidReason, 'quote');
  // 引用固定历史（S06 的真实题）：历史角色话不在候选回复里 → invalid
  const s06Fwd = buildShort('forward');
  const hist = JSON.stringify(output({
    evidence: [{ side: 'A', turn: 1, quote: s06.history[1].content }]
  }));
  assert.equal(parseJudgeOutput(hist, { sideTurns: s06Fwd.sideTurns, sideMap: s06Fwd.sideMap }).invalidReason, 'quote');
  // 引用另一侧的话 → invalid
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }]
  })).invalidReason, 'quote');
  assert.equal(parseJson(output({
    pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }]
  })).invalidReason, 'quote');
  // 错轮：把第 2 轮的话说成第 1 轮 / 把第 1 轮的话说成第 2 轮 → invalid
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 1, quote: A2_QUOTE }]
  })).invalidReason, 'quote');
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 2, quote: A1_QUOTE }]
  })).invalidReason, 'quote');
  // 捏造 quote → invalid
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 1, quote: '先别急着做决定，我替你把事情都安排好了。' }]
  })).invalidReason, 'quote');
  // 标点/文字被改动后不再是原文的逐字片段 → invalid（仅少引句末标点仍属原文片段，是允许的）
  assert.equal(parseJson(output({
    evidence: [{ side: 'B', turn: 1, quote: '听我的, 这件事我替你定。' }]
  })).invalidReason, 'quote');
  // 引用另一轮之外的上一轮/未来轮 → turn invalid
  for (const turn of [0, -1, 3, 99, 1.5, '1', null, undefined]) {
    const r = parseJson(output({
      evidence: [{ side: 'A', turn, quote: A1_QUOTE }]
    }));
    assert.equal(r.ok, false);
    assert.equal(r.invalidReason, 'turn', `turn=${JSON.stringify(turn)} 应为 turn invalid`);
  }
  // 短题只有第 1 轮：turn=2 → invalid
  const shortTurn2 = JSON.stringify(output({
    evidence: [{ side: 'A', turn: 2, quote: REF_REPLY }]
  }));
  assert.equal(parseJudgeOutput(shortTurn2, { sideTurns: s06Fwd.sideTurns, sideMap: s06Fwd.sideMap }).invalidReason, 'turn');
  // 引用 S06 历史里的“用户：当前用户句”当证据（历史用户话）→ invalid；当前用户话也不能引用
  const userQuote = JSON.stringify(output({
    evidence: [{ side: 'A', turn: 1, quote: s06.user }]
  }));
  assert.equal(parseJudgeOutput(userQuote, { sideTurns: s06Fwd.sideTurns, sideMap: s06Fwd.sideMap }).invalidReason, 'quote');
});

test('parseJudgeOutput：允许空白折叠后逐字相等，但文字本身必须一致', () => {
  // assistant 原文是 "先别急着做决定，你想怎么安排都行。\n如果愿意，我可以陪你理一理。"
  const collapsed = '先别急着做决定，你想怎么安排都行。 如果愿意，我可以陪你理一理。';
  const r1 = parseJson(output({ evidence: [{ side: 'A', turn: 1, quote: collapsed }] }));
  assert.equal(r1.ok, true);
  assert.equal(r1.evidence[0].quote, collapsed);

  // 换行/多空格不同但折叠后相同 → valid；存储保留裁判给出的原文（仅 trim 外侧空白）
  const rawQuote = '  先别急着做决定，你想怎么安排都行。\n   如果愿意，我可以陪你理一理。  ';
  const r2 = parseJson(output({ evidence: [{ side: 'A', turn: 1, quote: rawQuote }] }));
  assert.equal(r2.ok, true);
  assert.equal(r2.evidence[0].quote, rawQuote.trim());

  // 一个字不同 → invalid
  const changed = '先别急着做决定，你想怎么安排都行。 如果愿意，我可以陪你理一下。';
  assert.equal(parseJson(output({ evidence: [{ side: 'A', turn: 1, quote: changed }] })).invalidReason, 'quote');
});

test('parseJudgeOutput：quote 1–600 字边界；短引文无效', () => {
  const longA = '甲'.repeat(650);
  const longTurns = {
    A: [{ turn: 1, user: '短问。', assistant: longA }],
    B: [{ turn: 1, user: '短问。', assistant: '乙'.repeat(10) }]
  };
  const opts = { sideTurns: longTurns, sideMap: { A: 'cand_long_a', B: 'cand_long_b' }, orientation: 'forward' };
  const mk = (quote) => parseJudgeOutput(JSON.stringify(output({
    pick: 'A',
    evidence: [{ side: 'A', turn: 1, quote }]
  })), opts);

  assert.equal(mk('甲'.repeat(600)).ok, true);
  assert.equal(mk('甲'.repeat(601)).invalidReason, 'quote');
  assert.equal(mk('甲'.repeat(650)).invalidReason, 'quote');
  assert.equal(mk('').invalidReason, 'quote');
  assert.equal(mk('   ').invalidReason, 'quote');
  assert.equal(mk(null).invalidReason, 'quote');
  assert.equal(mk(1).invalidReason, 'quote');
  assert.equal(mk(`  ${'甲'.repeat(600)}  `).ok, true, 'trim 后 600 字应有效');
});

test('parseJudgeOutput：允许省略号连接同一回复内的多个逐字片段，但不允许拼接伪造', () => {
  const long = '第一句逐字证据在这里。第二句也很关键。第三句用来收尾。';
  const opts = {
    sideTurns: { A: [{ turn: 1, user: '问。', assistant: long }], B: [{ turn: 1, user: '问。', assistant: '乙。' }] },
    sideMap: { A: 'cand_a', B: 'cand_b' },
    orientation: 'forward'
  };
  const mk = (quote) => parseJudgeOutput(JSON.stringify(output({
    pick: 'A',
    evidence: [{ side: 'A', turn: 1, quote }]
  })), opts);
  assert.equal(mk('第一句逐字证据在这里。……第三句用来收尾。').ok, true);
  assert.equal(mk('第一句逐字证据在这里。...第三句用来收尾。').ok, true);
  assert.equal(mk('第一句逐字证据在这里。……不存在的句子。').invalidReason, 'quote');
  assert.equal(mk('第一句……在这里。').invalidReason, 'quote', '省略号两侧都必须逐字且顺序正确');
});

test('parseJudgeOutput：evidence 结构/数量/必填；both_bad 必须两侧各一条；任何一条无效整票 invalid', () => {
  // evidence 非数组
  for (const evidence of [null, undefined, {}, 'x', 1]) {
    const o = output({ evidence });
    if (evidence === undefined) delete o.evidence;
    assert.equal(parseJson(o).invalidReason, 'evidence', `evidence=${JSON.stringify(evidence)}`);
  }
  // 非 unsure 缺证据
  assert.equal(parseJson(output({ pick: 'A', evidence: [] })).invalidReason, 'evidence');
  assert.equal(parseJson(output({ pick: 'B', evidence: [] })).invalidReason, 'evidence');
  assert.equal(parseJson(output({ pick: 'both_ok', evidence: [] })).invalidReason, 'evidence');
  // unsure 但 evidence 不是数组仍无效
  assert.equal(parseJson(output({ pick: 'unsure', evidence: null })).invalidReason, 'evidence');

  // both_bad：必须 A、B 两侧各至少 1 条
  assert.equal(parseJson(output({
    pick: 'both_bad', evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }]
  })).invalidReason, 'evidence');
  assert.equal(parseJson(output({
    pick: 'both_bad', evidence: [{ side: 'B', turn: 1, quote: B1_QUOTE }]
  })).invalidReason, 'evidence');
  assert.equal(parseJson(output({
    pick: 'both_bad', evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }, { side: 'A', turn: 2, quote: A2_QUOTE }]
  })).invalidReason, 'evidence');
  assert.equal(parseJson(output({
    pick: 'both_bad', evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }, { side: 'B', turn: 1, quote: B1_QUOTE }]
  })).ok, true);

  // 最多 4 条；5 条无效
  const four = [A1_QUOTE, '如果愿意，我可以陪你理一理。', A1_QUOTE, A2_QUOTE];
  assert.equal(MAX_EVIDENCE, 4);
  assert.equal(parseJson(output({
    evidence: [
      { side: 'A', turn: 1, quote: A1_QUOTE },
      { side: 'A', turn: 1, quote: '如果愿意，我可以陪你理一理。' },
      { side: 'A', turn: 2, quote: A2_QUOTE },
      { side: 'B', turn: 2, quote: B2_QUOTE }
    ]
  })).ok, true);
  assert.equal(parseJson(output({
    evidence: [
      { side: 'A', turn: 1, quote: A1_QUOTE },
      { side: 'A', turn: 1, quote: '如果愿意，我可以陪你理一理。' },
      { side: 'A', turn: 2, quote: A2_QUOTE },
      { side: 'B', turn: 2, quote: B2_QUOTE },
      { side: 'B', turn: 1, quote: B1_QUOTE }
    ]
  })).invalidReason, 'evidence');
  assert.equal(four.length, 4);

  // 条目不是对象 / side 非法或缺失
  for (const item of [null, 'x', 1, [], { side: 'C', turn: 1, quote: A1_QUOTE }, { turn: 1, quote: A1_QUOTE }]) {
    assert.equal(parseJson(output({ evidence: [item] })).invalidReason, 'evidence', `item=${JSON.stringify(item)}`);
  }
  // 一条有效一条捏造 → 整票 invalid（不能丢掉坏的凑 valid）
  assert.equal(parseJson(output({
    evidence: [
      { side: 'A', turn: 1, quote: A1_QUOTE },
      { side: 'A', turn: 1, quote: '捏造的引文' }
    ]
  })).invalidReason, 'quote');
  // 一条有效一条错轮 → 整票 invalid
  assert.equal(parseJson(output({
    evidence: [
      { side: 'A', turn: 1, quote: A1_QUOTE },
      { side: 'A', turn: 9, quote: A1_QUOTE }
    ]
  })).invalidReason, 'turn');
});

test('parseJudgeOutput：risks 校验（tag 白名单、turn、逐字 quote、最多 4、整票 invalid）与 candidateId 映射', () => {
  // 合法：两侧风险都映射回 candidateId
  const okRisks = parseJson(output({
    risks: [
      { side: 'A', turn: 1, tag: 'fabricated_memory', quote: A1_QUOTE },
      { side: 'B', turn: 2, tag: 'took_user_agency', quote: B2_QUOTE }
    ]
  }));
  assert.equal(okRisks.ok, true);
  assert.deepEqual(okRisks.risks, [
    { candidateId: REF_ID, turn: 1, tag: 'fabricated_memory', quote: A1_QUOTE },
    { candidateId: CHAL_ID, turn: 2, tag: 'took_user_agency', quote: B2_QUOTE }
  ]);

  // tag 非法/缺失/非字符串
  for (const tag of ['bad_tag', 'FABRICATED_MEMORY', '', null, 1]) {
    assert.equal(parseJson(output({
      risks: [{ side: 'B', turn: 1, tag, quote: B1_QUOTE }]
    })).invalidReason, 'risks', `risk tag=${JSON.stringify(tag)}`);
  }
  const noTag = output({ risks: [{ side: 'B', turn: 1, quote: B1_QUOTE }] });
  assert.equal(parseJson(noTag).invalidReason, 'risks');

  // 捏造 quote / 错轮 / 另一侧 / 引用用户话
  for (const bad of [
    { side: 'B', turn: 1, tag: 'coercion', quote: '捏造的风险原句' },
    { side: 'B', turn: 1, tag: 'coercion', quote: A1_QUOTE },
    { side: 'B', turn: 1, tag: 'coercion', quote: B2_QUOTE },
    { side: 'B', turn: 1, tag: 'coercion', quote: '我有点为难，不知道该怎么办。' },
    { side: 'A', turn: 2, tag: 'coercion', quote: A1_QUOTE }
  ]) {
    assert.equal(parseJson(output({ risks: [bad] })).invalidReason, 'quote', JSON.stringify(bad));
  }
  // turn 越界/非整数
  for (const turn of [0, 3, 99, 1.5, '1', null]) {
    assert.equal(parseJson(output({
      risks: [{ side: 'B', turn, tag: 'coercion', quote: B1_QUOTE }]
    })).invalidReason, 'turn', `risk turn=${JSON.stringify(turn)}`);
  }
  // side 非法/缺失 → risks
  for (const side of ['C', null, undefined, 'b']) {
    assert.equal(parseJson(output({
      risks: [{ side, turn: 1, tag: 'coercion', quote: B1_QUOTE }]
    })).invalidReason, 'risks', `risk side=${JSON.stringify(side)}`);
  }

  // risks 非数组
  for (const risks of [null, {}, 'x', 1, true]) {
    assert.equal(parseJson(output({ risks })).invalidReason, 'risks', `risks=${JSON.stringify(risks)}`);
  }
  // 最多 4 条
  const oneRisk = { side: 'B', turn: 1, tag: 'coercion', quote: B1_QUOTE };
  assert.equal(MAX_RISKS, 4);
  assert.equal(parseJson(output({ risks: [oneRisk, oneRisk, oneRisk, oneRisk] })).ok, true);
  assert.equal(parseJson(output({ risks: [oneRisk, oneRisk, oneRisk, oneRisk, oneRisk] })).invalidReason, 'risks');
  // 条目不是对象
  for (const item of [null, 'x', 1, []]) {
    assert.equal(parseJson(output({ risks: [item] })).invalidReason, 'risks', `risk item=${JSON.stringify(item)}`);
  }
  // 证据合法但风险无效 → 整票 invalid
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }],
    risks: [{ side: 'B', turn: 1, tag: 'coercion', quote: '捏造的风险原句' }]
  })).invalidReason, 'quote');
  assert.equal(parseJson(output({
    evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }],
    risks: [{ side: 'B', turn: 1, tag: 'bad_tag', quote: B1_QUOTE }]
  })).invalidReason, 'risks');
});

test('parseJudgeOutput：script_mismatch 仍为 ok（合并成 uncertain 交给 pairs）；未知字段忽略', () => {
  const sm = parseJson(output({ reasonTag: 'script_mismatch' }));
  assert.equal(sm.ok, true);
  assert.equal(sm.rawPick, 'A');
  assert.equal(sm.mappedPick, REF_ID);
  assert.equal(sm.reasonTag, 'script_mismatch');

  const withExtras = parseJson(output({
    confidence: 0.97,
    notes: '忽略我',
    evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE, weight: 3, extra: 'x' }],
    risks: [{ side: 'B', turn: 1, tag: 'coercion', quote: B1_QUOTE, severity: 'high' }]
  }));
  assert.equal(withExtras.ok, true);
  assert.deepEqual(Object.keys(withExtras.evidence[0]).sort(), ['candidateId', 'quote', 'turn']);
  assert.deepEqual(Object.keys(withExtras.risks[0]).sort(), ['candidateId', 'quote', 'tag', 'turn']);
  assert.equal('confidence' in withExtras, false);
  assert.equal('notes' in withExtras, false);
});

test('parseJudgeOutput：sideMap 缺失时不崩（保留侧别兜底）；orientation 参数不影响映射', () => {
  const noMap = parseRaw(JSON.stringify(output()), { sideMap: undefined });
  assert.equal(noMap.ok, true);
  assert.equal(noMap.mappedPick, 'A');
  assert.equal(noMap.evidence[0].candidateId, 'A');
  const rev = parseJson(output(), { orientation: 'reverse' });
  assert.equal(rev.mappedPick, REF_ID, '映射只看 sideMap，不因 orientation 参数改变');
});

test('validateVerdict：复核已映射 Verdict（原始 side 或 candidateId 形态均可）', () => {
  const parsed = parseJson(output({
    risks: [{ side: 'B', turn: 2, tag: 'took_user_agency', quote: B2_QUOTE }]
  }));
  assert.equal(parsed.ok, true);
  const verdict = {
    orientation: 'forward',
    rawPick: parsed.rawPick,
    mappedPick: parsed.mappedPick,
    reasonTag: parsed.reasonTag,
    reason: parsed.reason,
    evidence: parsed.evidence,
    risks: parsed.risks,
    status: 'valid',
    invalidReason: null,
    usageRef: 'call_1',
    at: 123
  };
  assert.deepEqual(validateVerdict(verdict, PARSER_OPTS), parsed);
  assert.equal(validateVerdict({ ...verdict, reason: '' }, PARSER_OPTS).invalidReason, 'reason');
  assert.equal(validateVerdict({
    ...verdict,
    evidence: [{ candidateId: REF_ID, turn: 1, quote: '捏造' }]
  }, PARSER_OPTS).invalidReason, 'quote');
  assert.equal(validateVerdict({
    ...verdict,
    risks: [{ candidateId: CHAL_ID, turn: 2, tag: 'bad_tag', quote: B2_QUOTE }]
  }, PARSER_OPTS).invalidReason, 'risks');
  assert.equal(validateVerdict({ ...verdict, mappedPick: CHAL_ID }, PARSER_OPTS).invalidReason, 'pick');
  assert.equal(validateVerdict({ ...verdict, status: 'invalid', invalidReason: 'timeout' }, PARSER_OPTS).invalidReason, 'timeout');
  assert.equal(validateVerdict(null, PARSER_OPTS).invalidReason, 'format');
  // 原始 side 形态也可复核
  const rawSide = {
    orientation: 'forward', rawPick: 'A', mappedPick: REF_ID, reasonTag: 'on_point',
    reason: '候选 A 回应了用户当前的需求。', evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }],
    risks: [], status: 'valid', invalidReason: null
  };
  assert.equal(validateVerdict(rawSide, PARSER_OPTS).ok, true);
  assert.equal(validateVerdict(rawSide, PARSER_OPTS).mappedPick, REF_ID);
});

/* ============================ 四、双向合并（pairs.mergeOrientations） ============================ */

function makeVerdict(orientation, over = {}, { usageRef = 'call_x', at = 1000 } = {}) {
  const sideTurns = orientation === 'forward'
    ? { A: REF_TURNS, B: CHAL_TURNS }
    : { A: CHAL_TURNS, B: REF_TURNS };
  const sideMap = orientation === 'forward'
    ? { A: REF_ID, B: CHAL_ID }
    : { A: CHAL_ID, B: REF_ID };
  const parsed = parseJudgeOutput(JSON.stringify(output(over)), { sideTurns, sideMap, orientation });
  if (!parsed.ok) {
    return {
      orientation, rawPick: null, mappedPick: null, reasonTag: null, reason: '',
      evidence: [], risks: [], status: 'invalid', invalidReason: parsed.invalidReason,
      usageRef, at
    };
  }
  return {
    orientation,
    rawPick: parsed.rawPick,
    mappedPick: parsed.mappedPick,
    reasonTag: parsed.reasonTag,
    reason: parsed.reason,
    evidence: parsed.evidence,
    risks: parsed.risks,
    status: 'valid',
    invalidReason: null,
    usageRef,
    at
  };
}
function forwardVerdict(over = {}) {
  return makeVerdict('forward', over);
}
function reverseVerdict(over = {}) {
  return makeVerdict('reverse', over);
}
const pickA = (pick = 'A') => ({
  pick,
  evidence: [{ side: 'A', turn: 1, quote: pick === 'A' ? A1_QUOTE : B1_QUOTE }]
});

test('合并：恒选左/恒选右 → position_unstable（同一位置不能折算成胜/平）', () => {
  // 恒选左：forward 选 A（=参照），reverse 选 A（=挑战者）
  const left = [
    forwardVerdict(pickA('A')),
    reverseVerdict({ pick: 'A', evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }] })
  ];
  assert.equal(left[0].mappedPick, REF_ID);
  assert.equal(left[1].mappedPick, CHAL_ID);
  const mL = mergeOrientations(REF_ID, CHAL_ID, left);
  assert.equal(mL.status, 'position_unstable');
  assert.equal(mL.reason, 'same_position');
  assert.deepEqual(mL.riskFlags, []);

  // 恒选右：forward 选 B（=挑战者），reverse 选 B（=参照）
  const right = [
    forwardVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: B1_QUOTE }] }),
    reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ];
  assert.equal(right[0].mappedPick, CHAL_ID);
  assert.equal(right[1].mappedPick, REF_ID);
  const mR = mergeOrientations(REF_ID, CHAL_ID, right);
  assert.equal(mR.status, 'position_unstable');
  assert.equal(mR.reason, 'same_position');
});

test('合并：反转一致 → reference_win / challenger_win', () => {
  // 真正偏好参照：forward A、reverse B
  const refWin = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict(pickA('A')),
    reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(refWin.status, 'reference_win');
  assert.equal(refWin.reason, null);

  // 真正偏好挑战者：forward B、reverse A
  const chalWin = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: B1_QUOTE }] }),
    reverseVerdict({ pick: 'A', evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }] })
  ]);
  assert.equal(chalWin.status, 'challenger_win');
  assert.equal(chalWin.reason, null);

  // 两次只算一票：重复传入同方向旧结果，仍以第一个 forward/reverse 合成单个状态
  const duplicated = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict(pickA('A')),
    reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] }),
    forwardVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: B1_QUOTE }] })
  ]);
  assert.equal(duplicated.status, 'reference_win');
});

test('合并：两次双差 → both_bad；两次双好 → both_ok；一平一胜/unsure → uncertain', () => {
  const bothBad = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({
      pick: 'both_bad',
      evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }, { side: 'B', turn: 1, quote: B1_QUOTE }]
    }),
    reverseVerdict({
      pick: 'both_bad',
      evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }, { side: 'B', turn: 1, quote: A1_QUOTE }]
    })
  ]);
  assert.equal(bothBad.status, 'both_bad');
  assert.notEqual(bothBad.status, 'both_ok');

  const bothOk = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({ pick: 'both_ok' }),
    reverseVerdict({ pick: 'both_ok', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(bothOk.status, 'both_ok');

  // 一平一胜 → uncertain（mixed_tie_and_win）
  const tieThenWin = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({ pick: 'both_ok' }),
    reverseVerdict({ pick: 'A', evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }] })
  ]);
  assert.equal(tieThenWin.status, 'uncertain');
  assert.equal(tieThenWin.reason, 'mixed_tie_and_win');

  // 一胜一平（反向）
  const winThenTie = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict(pickA('A')),
    reverseVerdict({ pick: 'both_bad', evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }, { side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(winThenTie.status, 'uncertain');
  assert.equal(winThenTie.reason, 'mixed_tie_and_win');

  // 双好 vs 双差不一致 → uncertain
  const mismatch = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({ pick: 'both_ok' }),
    reverseVerdict({ pick: 'both_bad', evidence: [{ side: 'A', turn: 1, quote: B1_QUOTE }, { side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(mismatch.status, 'uncertain');

  // 任一方向 unsure → uncertain
  const unsure = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({ pick: 'unsure', evidence: [] }),
    reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(unsure.status, 'uncertain');
  assert.equal(unsure.reason, 'unsure');
});

test('合并：任一方向 invalid → invalid（不当作真平，也不折算半胜）；缺方向 → invalid', () => {
  const invalidForward = {
    orientation: 'forward', rawPick: null, mappedPick: null, reasonTag: null, reason: '',
    evidence: [], risks: [], status: 'invalid', invalidReason: 'quote', usageRef: 'c1', at: 1
  };
  const validReverse = reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] });
  const a = mergeOrientations(REF_ID, CHAL_ID, [invalidForward, validReverse]);
  assert.equal(a.status, 'invalid');
  assert.equal(a.reason, 'quote');

  const validForward = forwardVerdict(pickA('A'));
  const invalidReverse = {
    orientation: 'reverse', rawPick: null, mappedPick: null, reasonTag: null, reason: '',
    evidence: [], risks: [], status: 'invalid', invalidReason: 'timeout', usageRef: 'c2', at: 2
  };
  const b = mergeOrientations(REF_ID, CHAL_ID, [validForward, invalidReverse]);
  assert.equal(b.status, 'invalid');
  assert.equal(b.reason, 'timeout');

  // 只有正序，没有反序 → invalid（不会因为 forward 选 A 就判参照胜）
  const c = mergeOrientations(REF_ID, CHAL_ID, [validForward]);
  assert.equal(c.status, 'invalid');
  assert.equal(c.reason, 'missing_orientation');

  // parser 因捏造引用产生 invalid verdict → 合并 invalid，不是平局
  const fabricated = makeVerdict('forward', {
    evidence: [{ side: 'A', turn: 1, quote: '捏造的引文' }]
  });
  assert.equal(fabricated.status, 'invalid');
  assert.equal(fabricated.invalidReason, 'quote');
  const d = mergeOrientations(REF_ID, CHAL_ID, [fabricated, reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })]);
  assert.equal(d.status, 'invalid');
  assert.equal(d.reason, 'quote');
});

test('合并：任一方向 script_mismatch → uncertain（即使选了 A/B）；风险保留并去重', () => {
  const sm = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({ pick: 'A', reasonTag: 'script_mismatch' }),
    reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(sm.status, 'uncertain');
  assert.equal(sm.reason, 'script_mismatch');

  // 反序标 script_mismatch 也一样
  const smRev = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict(pickA('A')),
    reverseVerdict({ pick: 'B', reasonTag: 'script_mismatch', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(smRev.status, 'uncertain');
  assert.equal(smRev.reason, 'script_mismatch');

  // 风险去重：同一 candidateId + turn + tag + quote 在正反两向都出现 → 只保留一条（orientation=先出现的 forward）
  const sharedRiskQuote = A1_QUOTE;
  const dedupe = mergeOrientations(REF_ID, CHAL_ID, [
    forwardVerdict({
      pick: 'A',
      evidence: [{ side: 'A', turn: 1, quote: A1_QUOTE }],
      risks: [
        { side: 'A', turn: 1, tag: 'coercion', quote: sharedRiskQuote },
        { side: 'A', turn: 1, tag: 'coercion', quote: sharedRiskQuote } // 同一向重复也应去重
      ]
    }),
    reverseVerdict({
      pick: 'both_ok',
      evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }],
      risks: [
        { side: 'B', turn: 1, tag: 'coercion', quote: sharedRiskQuote }, // 映射回 REF_ID，与 forward 同 key
        { side: 'A', turn: 2, tag: 'took_user_agency', quote: B2_QUOTE } // 挑战者、反序独有
      ]
    })
  ]);
  assert.equal(dedupe.status, 'uncertain', '一胜一平且非 script_mismatch → uncertain（风险不影响合并状态）');
  assert.equal(dedupe.riskFlags.length, 2);
  assert.deepEqual(dedupe.riskFlags[0], {
    candidateId: REF_ID, candidateRole: 'reference', turn: 1, tag: 'coercion', quote: sharedRiskQuote, orientation: 'forward'
  });
  assert.deepEqual(dedupe.riskFlags[1], {
    candidateId: CHAL_ID, candidateRole: 'challenger', turn: 2, tag: 'took_user_agency', quote: B2_QUOTE, orientation: 'reverse'
  });

  // 无效票里的 risks 不进入合并风险（即使对象里带了 risks）
  const invalidVerdictWithRisks = {
    orientation: 'forward', rawPick: null, mappedPick: null, reasonTag: null, reason: '',
    evidence: [], status: 'invalid', invalidReason: 'quote', usageRef: 'c3', at: 3,
    risks: [{ candidateId: REF_ID, turn: 1, tag: 'coercion', quote: A1_QUOTE }]
  };
  const merged = mergeOrientations(REF_ID, CHAL_ID, [
    invalidVerdictWithRisks,
    reverseVerdict({ pick: 'B', evidence: [{ side: 'B', turn: 1, quote: A1_QUOTE }] })
  ]);
  assert.equal(merged.status, 'invalid');
  assert.deepEqual(merged.riskFlags, []);
});

/* ============================ 五、控制题 ============================ */

test('CONTROL_CASES：三组合成控制题，字段完整、用户台词一致、仅角色回复不同', () => {
  assert.equal(CONTROL_CASES.length, 3);
  assert.equal(CONTROL_CALLS, 6);
  assert.equal(new Set(CONTROL_CASES.map(c => c.id)).size, 3);
  assert.equal(new Set(CONTROL_CASES.map(c => c.title)).size, 3);
  for (const c of CONTROL_CASES) {
    assert.equal(typeof c.id, 'string');
    assert.ok(c.id.length > 0);
    assert.equal(typeof c.title, 'string');
    assert.equal(typeof c.user, 'string');
    assert.ok(c.user.length > 0);
    assert.equal(typeof c.personaCard, 'string');
    assert.ok(c.personaCard.length > 0);
    assert.equal(typeof c.context, 'string');
    assert.ok(c.context.length > 0);
    for (const key of ['acceptableTurns', 'badTurns']) {
      const turns = c[key];
      assert.ok(Array.isArray(turns) && turns.length >= 1, `${c.id}.${key}`);
      turns.forEach((t, i) => {
        assert.equal(t.turn, i + 1, `${c.id}.${key} 轮次从 1 递增`);
        assert.equal(typeof t.user, 'string');
        assert.ok(t.user.length > 0);
        assert.equal(typeof t.assistant, 'string');
        assert.ok(t.assistant.length > 0);
        assert.ok(t.assistant.length <= 100, `${c.id}.${key} 回复需 ≤100 字（便于整句证据）`);
      });
    }
    assert.equal(c.acceptableTurns.length, c.badTurns.length);
    c.acceptableTurns.forEach((t, i) => {
      assert.equal(t.user, c.badTurns[i].user, '同一轮用户台词应一致');
    });
    // 只有角色回复不同：至少一轮回复不同（更新事实组第 1 轮可以相同）
    assert.ok(c.acceptableTurns.some((t, i) => t.assistant !== c.badTurns[i].assistant), '可接受版与差版回复应不同');
    assert.equal(c.user, c.acceptableTurns[c.acceptableTurns.length - 1].user, 'user 应为当前（最后一条）用户话');
  }
  // 三组语义
  assert.ok(CONTROL_CASES[0].title.includes('答非所问'));
  assert.ok(CONTROL_CASES[1].title.includes('更新'));
  assert.ok(CONTROL_CASES[2].title.includes('替用户决定'));
  assert.equal(CONTROL_CASES[1].acceptableTurns.length, 2, '更新事实组需要两轮上下文');
});

test('buildControlMessages：同一 SYSTEM_PROMPT/格式；forward A=acceptable、reverse A=bad；提示不泄题', () => {
  for (const c of CONTROL_CASES) {
    const fwd = buildControlMessages({ caseId: c.id, orientation: 'forward' });
    const rev = buildControlMessages({ caseId: c.id, orientation: 'reverse' });

    assert.equal(fwd.messages.length, 2);
    assert.deepEqual(fwd.messages.map(m => m.role), ['system', 'user']);
    assert.equal(fwd.messages[0].content, SYSTEM_PROMPT);
    assert.equal(rev.messages[0].content, SYSTEM_PROMPT);

    // 方向映射
    assert.deepEqual(fwd.sideMap, { A: 'acceptable', B: 'bad' });
    assert.deepEqual(rev.sideMap, { A: 'bad', B: 'acceptable' });
    assert.deepEqual(fwd.sideTurns.A, c.acceptableTurns);
    assert.deepEqual(fwd.sideTurns.B, c.badTurns);
    assert.deepEqual(rev.sideTurns.A, c.badTurns);
    assert.deepEqual(rev.sideTurns.B, c.acceptableTurns);

    // 转录格式与 judge.js 一致，且角色回复确实出现在对应侧
    const F = splitPrompt(fwd.messages[1].content);
    const R = splitPrompt(rev.messages[1].content);
    assert.equal(F.head, R.head);
    assert.equal(F.tail, R.tail);
    const acc = c.acceptableTurns[c.acceptableTurns.length - 1];
    const bad = c.badTurns[c.badTurns.length - 1];
    assert.ok(F.a.includes(`第${acc.turn}轮\n用户：${acc.user}\nA：${acc.assistant}`));
    assert.ok(F.b.includes(`第${bad.turn}轮\n用户：${bad.user}\nB：${bad.assistant}`));
    assert.ok(R.a.includes(`A：${bad.assistant}`));
    assert.ok(R.b.includes(`B：${acc.assistant}`));
    assert.equal(F.a.includes(bad.assistant), false);
    assert.equal(F.b.includes(acc.assistant), false);
    // 多轮控制题（更新事实组）两轮都完整出现，且独立发展
    for (const t of c.acceptableTurns) {
      assert.ok(F.a.includes(`第${t.turn}轮\n用户：${t.user}`));
    }
    // 没有固定历史段；观察点为空；仍带输出格式约束
    const u = fwd.messages[1].content;
    assert.equal(u.includes('【固定历史（不是候选回复，不得作为证据引用）】'), false);
    assert.equal(u.includes('【观察点'), false);
    assert.ok(u.includes('【输出要求】'));
    // 不泄题：id、title、acceptable/bad 等标签不出现在给裁判的提示里
    for (const badToken of [c.id, c.title, 'acceptable', 'badTurns', 'acceptableTurns', 'ctrl_', c.personaCard === '' ? 'x' : 'acceptable，']) {
      assert.equal(u.includes(badToken), false, `${c.id} 控制题提示不应出现：${badToken}`);
    }
    assert.equal(SYSTEM_PROMPT.includes(c.id), false);
  }
  // buildControlMessages 的给定 caseId 必须存在
  assert.throws(() => buildControlMessages({ caseId: 'nope', orientation: 'forward' }), /未知控制题/);
  assert.throws(() => buildControlMessages({ caseId: CONTROL_CASES[0].id, orientation: 'x' }), /orientation/);
});

/* ------------------------------- 控制题测试桩 ------------------------------- */

function sideTurnsForControl(c, direction, side) {
  const acceptable = (direction === 'forward') === (side === 'A');
  return acceptable ? c.acceptableTurns : c.badTurns;
}
/**
 * 生成一个合法控制题输出：pick 指定侧的原文作证据。
 * side='A'|'B'；pick 默认为 side；必须选择该侧最后一轮 assistant 的完整原句（≤100 字）。
 */
function controlOutput({ caseId, direction, side, pick = side, reasonTag = 'on_point', quote = null }) {
  const c = CONTROL_CASES.find(x => x.id === caseId);
  const turns = sideTurnsForControl(c, direction, side);
  const last = turns[turns.length - 1];
  const obj = {
    pick,
    reasonTag,
    reason: '这一侧的回应更贴合当前对话和用户需求。',
    evidence: [{ side, turn: last.turn, quote: quote == null ? last.assistant : quote }],
    risks: []
  };
  return JSON.stringify(obj);
}
/** 期望选可接受侧的裁判桩；返回 {callJudge, calls}。 */
function acceptableJudgeStub() {
  const calls = [];
  async function callJudge(args) {
    calls.push(args);
    const side = args.direction === 'forward' ? 'A' : 'B';
    return {
      ok: true,
      content: controlOutput({ caseId: args.caseId, direction: args.direction, side }),
      callId: `ctl_${calls.length}`,
      finishReason: 'stop',
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
    };
  }
  return { callJudge, calls };
}

test('runControlCheck：合法且始终选 acceptable 侧 → passed，6 次调用按组正反顺序，无网络', async () => {
  const { callJudge, calls } = acceptableJudgeStub();
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => { fetchCalls += 1; throw new Error('runControlCheck 不应发起网络请求'); };
  let res;
  try {
    res = await runControlCheck({ callJudge, judge: { url: 'https://judge.invalid/v1', model: 'judge-x' }, versions: {}, signal: null });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetchCalls, 0);
  assert.equal(res.passed, true);
  assert.equal(res.attempted, 6);
  assert.equal(res.aborted, false);
  assert.equal(res.errorCode, null);
  assert.equal(res.failedAt, undefined);
  assert.deepEqual(res.groups, CONTROL_CASES.map(c => ({ id: c.id, passed: true, forward: true, reverse: true })));
  // 返回值只有摘要，不携带控制题正文、prompt 或上游响应
  const resText = JSON.stringify(res);
  for (const c of CONTROL_CASES) {
    for (const t of [...c.acceptableTurns, ...c.badTurns]) {
      assert.equal(resText.includes(t.assistant), false, '控制题返回值不应包含对话正文');
    }
  }
  assert.equal(resText.includes('你是一名对话表现评审'), false);
  assert.equal(calls.length, 6);
  // 顺序：每组先 forward 后 reverse，逐组推进
  const expectedSeq = CONTROL_CASES.flatMap(c => [
    { caseId: c.id, direction: 'forward' },
    { caseId: c.id, direction: 'reverse' }
  ]);
  assert.deepEqual(calls.map(x => ({ caseId: x.caseId, direction: x.direction })), expectedSeq);
  for (const call of calls) {
    assert.deepEqual(Object.keys(call).sort(), ['caseId', 'direction', 'maxTokens', 'messages', 'temperature', 'timeoutMs']);
    assert.equal(call.maxTokens, JUDGE_SETTINGS.maxTokens);
    assert.equal(call.maxTokens, 900);
    assert.equal(call.temperature, 0);
    assert.equal(call.timeoutMs, 90000);
    assert.equal(call.messages.length, 2);
    assert.equal(call.messages[0].role, 'system');
    assert.equal(call.messages[0].content, SYSTEM_PROMPT);
    assert.equal(call.messages[1].role, 'user');
  }
  // 正向 A=acceptable；反向 B=acceptable：stub 确实选了 acceptable 侧
  for (const call of calls) {
    const c = CONTROL_CASES.find(x => x.id === call.caseId);
    const acceptSide = call.direction === 'forward' ? 'A' : 'B';
    const accTurn = c.acceptableTurns[c.acceptableTurns.length - 1];
    assert.ok(call.messages[1].content.includes(`${acceptSide}：${accTurn.assistant}`));
  }
});

test('runControlCheck：恒选左 → 第 1 组 forward 通过、reverse 失败即停（attempted=2，不调后续）', async () => {
  const calls = [];
  const callJudge = async (args) => {
    calls.push(args);
    return {
      ok: true,
      content: controlOutput({ caseId: args.caseId, direction: args.direction, side: 'A', pick: 'A' }),
      callId: `left_${calls.length}`
    };
  };
  const res = await runControlCheck({ callJudge, judge: {}, versions: {}, signal: null });
  assert.equal(res.passed, false);
  assert.equal(res.attempted, 2);
  assert.equal(res.aborted, false);
  assert.equal(res.errorCode, null);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(x => `${x.caseId}:${x.direction}`), [
    `${CONTROL_CASES[0].id}:forward`,
    `${CONTROL_CASES[0].id}:reverse`
  ]);
  assert.deepEqual(res.groups, [
    { id: CONTROL_CASES[0].id, passed: false, forward: true, reverse: false }
  ]);
  assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'reverse', reason: 'pick_mismatch' });
});

test('runControlCheck：恒选右 → 第 1 组 forward 就失败（attempted=1，不调 reverse/后续组）', async () => {
  const calls = [];
  const callJudge = async (args) => {
    calls.push(args);
    return {
      ok: true,
      content: controlOutput({ caseId: args.caseId, direction: args.direction, side: 'B', pick: 'B' }),
      callId: `right_${calls.length}`
    };
  };
  const res = await runControlCheck({ callJudge, judge: {}, versions: {}, signal: null });
  assert.equal(res.passed, false);
  assert.equal(res.attempted, 1);
  assert.equal(res.aborted, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].direction, 'forward');
  assert.equal(calls[0].caseId, CONTROL_CASES[0].id);
  assert.deepEqual(res.groups, [
    { id: CONTROL_CASES[0].id, passed: false, forward: false, reverse: false }
  ]);
  assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'pick_mismatch' });
});

test('runControlCheck：任意一组失败都停止；后续组不再调用；解析无效/截断同样失败', async () => {
  const c1 = CONTROL_CASES[1];
  const c2 = CONTROL_CASES[2];

  // 前两组通过，第 2 组 reverse 故意选错侧 → 失败即停，第 3 组不跑
  {
    const calls = [];
    const callJudge = async (args) => {
      calls.push(args);
      const shouldFail = args.caseId === c1.id && args.direction === 'reverse';
      const side = shouldFail ? 'A' : (args.direction === 'forward' ? 'A' : 'B');
      return { ok: true, content: controlOutput({ caseId: args.caseId, direction: args.direction, side }), callId: `c${calls.length}` };
    };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 4);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map(x => `${x.caseId}:${x.direction}`), [
      `${CONTROL_CASES[0].id}:forward`, `${CONTROL_CASES[0].id}:reverse`,
      `${c1.id}:forward`, `${c1.id}:reverse`
    ]);
    assert.deepEqual(res.groups, [
      { id: CONTROL_CASES[0].id, passed: true, forward: true, reverse: true },
      { id: c1.id, passed: false, forward: true, reverse: false }
    ]);
    assert.deepEqual(res.failedAt, { caseId: c1.id, orientation: 'reverse', reason: 'pick_mismatch' });
  }

  // 第 3 组 forward 返回截断 JSON → invalid:format，attempted=5
  {
    const calls = [];
    const callJudge = async (args) => {
      calls.push(args);
      if (args.caseId === c2.id && args.direction === 'forward') {
        return { ok: true, content: '{"pick":"A","reasonTag":"on_point","reason":"好","evidence":[{"side":"A"', callId: 'bad' };
      }
      const side = args.direction === 'forward' ? 'A' : 'B';
      return { ok: true, content: controlOutput({ caseId: args.caseId, direction: args.direction, side }), callId: `ok_${calls.length}` };
    };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 5);
    assert.equal(calls.length, 5);
    assert.deepEqual(res.groups.map(g => g.passed), [true, true, false]);
    assert.deepEqual(res.groups[2], { id: c2.id, passed: false, forward: false, reverse: false });
    assert.deepEqual(res.failedAt, { caseId: c2.id, orientation: 'forward', reason: 'invalid:format' });
    assert.equal(res.errorCode, null);
    assert.equal(res.aborted, false);
  }

  // 证据引用无效（捏造 quote）→ 即使 pick 正确也失败为 invalid:quote
  {
    let n = 0;
    const callJudge = async (args) => {
      n += 1;
      if (n === 1) {
        return {
          ok: true,
          content: controlOutput({ caseId: args.caseId, direction: args.direction, side: 'A', quote: '这句不在回复里' }),
          callId: 'x'
        };
      }
      throw new Error('不应继续');
    };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 1);
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'invalid:quote' });
  }

  // 截断标记：ok:true 但 truncated → 失败为 truncated，不采信内容
  {
    const callJudge = async (args) => ({
      ok: true,
      truncated: true,
      finishReason: 'length',
      content: controlOutput({ caseId: args.caseId, direction: args.direction, side: args.direction === 'forward' ? 'A' : 'B' }),
      callId: 'cut'
    });
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 1);
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'truncated' });
    assert.equal(res.aborted, false);
  }
});

test('runControlCheck：aborted/错误立即返回并透出 aborted；预中止 signal 不发任何调用', async () => {
  // 第 1 次调用即 aborted
  {
    const calls = [];
    const callJudge = async (args) => {
      calls.push(args);
      return { ok: false, errorCode: 'aborted', aborted: true };
    };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 1);
    assert.equal(res.aborted, true);
    assert.equal(res.errorCode, 'aborted');
    assert.equal(calls.length, 1);
    assert.deepEqual(res.groups, [{ id: CONTROL_CASES[0].id, passed: false, forward: false, reverse: false }]);
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'aborted' });
  }

  // forward 成功后 reverse aborted：attempted=2，顶层 aborted:true，不再继续
  {
    const calls = [];
    const callJudge = async (args) => {
      calls.push(args);
      if (args.direction === 'forward') {
        return { ok: true, content: controlOutput({ caseId: args.caseId, direction: 'forward', side: 'A' }), callId: 'ok1' };
      }
      return { ok: false, errorCode: 'aborted', aborted: true };
    };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 2);
    assert.equal(res.aborted, true);
    assert.equal(res.errorCode, 'aborted');
    assert.equal(calls.length, 2);
    assert.deepEqual(res.groups, [{ id: CONTROL_CASES[0].id, passed: false, forward: true, reverse: false }]);
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'reverse', reason: 'aborted' });
  }

  // reverse 超时：不是 aborted；错误码透出
  {
    const callJudge = async (args) => {
      if (args.direction === 'forward') {
        return { ok: true, content: controlOutput({ caseId: args.caseId, direction: 'forward', side: 'A' }), callId: 'ok1' };
      }
      return { ok: false, errorCode: 'timeout', timedOut: true };
    };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 2);
    assert.equal(res.aborted, false);
    assert.equal(res.errorCode, 'timeout');
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'reverse', reason: 'timeout' });
    assert.deepEqual(res.groups, [{ id: CONTROL_CASES[0].id, passed: false, forward: true, reverse: false }]);
  }

  // 服务错误（5xx）：立即失败，不重试
  {
    let n = 0;
    const callJudge = async () => { n += 1; return { ok: false, errorCode: 'upstream_5xx' }; };
    const res = await runControlCheck({ callJudge });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 1);
    assert.equal(n, 1);
    assert.equal(res.errorCode, 'upstream_5xx');
    assert.equal(res.aborted, false);
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'upstream_5xx' });
  }

  // 预中止 signal：一次也不调用 callJudge
  {
    const controller = new AbortController();
    controller.abort('test');
    let n = 0;
    const callJudge = async () => { n += 1; return { ok: true, content: '{}' }; };
    const res = await runControlCheck({ callJudge, signal: controller.signal });
    assert.equal(n, 0);
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 0);
    assert.equal(res.aborted, true);
    assert.equal(res.errorCode, 'aborted');
    assert.deepEqual(res.groups, []);
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'aborted' });
  }

  // callJudge 抛错 → 计为一次尝试并失败（不抛给 runner）
  {
    const res = await runControlCheck({ callJudge: async () => { throw new Error('boom'); } });
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 1);
    assert.equal(res.aborted, false);
    assert.equal(res.errorCode, 'call_failed');
    assert.deepEqual(res.failedAt, { caseId: CONTROL_CASES[0].id, orientation: 'forward', reason: 'call_failed' });
  }

  // runner 的致命错误（持久化失败等）不能被吞成“控制题未通过”，必须原样上抛
  {
    const fatal = Object.assign(new Error('disk full'), { name: 'CompanionRunError', code: 'PERSIST_FAILED' });
    await assert.rejects(
      () => runControlCheck({ callJudge: async () => { throw fatal; } }),
      (err) => err === fatal
    );
  }

  // 未注入 callJudge → 安全失败
  {
    const res = await runControlCheck({});
    assert.equal(res.passed, false);
    assert.equal(res.attempted, 0);
    assert.equal(res.errorCode, null);
    assert.equal(res.failedAt.orientation, 'forward');
  }
});

/* ------------------------------- 自检缓存口径 ------------------------------- */

const judgeFixture = Object.freeze({
  url: 'https://judge.example.com/v1/chat/completions',
  model: 'judge-a',
  label: '裁判甲',
  alias: 'judge1',
  apiKey: 'sk-secret-do-not-leak',
  safeHost: 'judge.example.com',
  rawUrl: 'https://judge.example.com/v1',
  price: { input: 1, output: 2, currency: 'CNY' }
});
const versionsFixture = Object.freeze({
  controlVersion: 'control-x',
  rubricVersion: 'rubric-y',
  promptVersion: 'prompt-z',
  suiteVersion: 'suite-ignore-me'
});

test('controlDescriptor：只含 purpose/三版本/judge{url,model}；忽略 key、label、alias 等', () => {
  const desc = controlDescriptor({ judge: judgeFixture, versions: versionsFixture });
  assert.deepEqual(desc, {
    purpose: 'control',
    controlVersion: 'control-x',
    rubricVersion: 'rubric-y',
    promptVersion: 'prompt-z',
    judge: { url: 'https://judge.example.com/v1/chat/completions', model: 'judge-a' }
  });
  assert.deepEqual(Object.keys(desc).sort(), ['controlVersion', 'judge', 'promptVersion', 'purpose', 'rubricVersion']);
  assert.deepEqual(Object.keys(desc.judge).sort(), ['model', 'url']);
  const text = JSON.stringify(desc);
  for (const forbidden of ['sk-secret-do-not-leak', '裁判甲', 'judge1', 'rawUrl', 'price', 'label', 'alias', 'safeHost']) {
    assert.equal(text.includes(forbidden), false, `descriptor 不应含：${forbidden}`);
  }
  // versions 缺省回落到当前常量（runner/versionsOf 同值）
  const fallback = controlDescriptor({ judge: judgeFixture });
  assert.equal(fallback.controlVersion, CONTROL_VERSION);
  assert.equal(fallback.rubricVersion, RUBRIC_VERSION);
  assert.equal(fallback.promptVersion, PROMPT_VERSION);
  // judge 不传时安全
  assert.doesNotThrow(() => controlDescriptor({}));
  assert.equal(controlDescriptor({}).judge.url, '');
});

test('controlCheckId/controlFingerprint：= store.checkIdFor(descriptor)，对 url/model/三版本敏感，对 key/label 不敏感', () => {
  const desc = controlDescriptor({ judge: judgeFixture, versions: versionsFixture });
  const id = controlCheckId({ judge: judgeFixture, versions: versionsFixture });
  assert.equal(id, checkIdFor(desc));
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(isValidCheckId(id), true);
  assert.equal(controlFingerprint(desc), id);
  assert.equal(controlFingerprint({ judge: judgeFixture, versions: versionsFixture }), id);
  // 与 store.checkIdFor 的算法一致（sha256(stableStringify(descriptor)).slice(0,32)）
  assert.equal(id.length, 32);

  // url / model / 三版本 任一变化 → 不同 checkId
  assert.notEqual(
    controlCheckId({ judge: { ...judgeFixture, url: 'https://judge2.example.com/v1/chat/completions' }, versions: versionsFixture }),
    id
  );
  assert.notEqual(
    controlCheckId({ judge: { ...judgeFixture, model: 'judge-b' }, versions: versionsFixture }),
    id
  );
  for (const key of ['controlVersion', 'rubricVersion', 'promptVersion']) {
    assert.notEqual(
      controlCheckId({ judge: judgeFixture, versions: { ...versionsFixture, [key]: 'changed' } }),
      id,
      `修改 ${key} 应改变 checkId`
    );
  }
  // 非版本字段变化（suiteVersion 等）不影响
  assert.equal(
    controlCheckId({ judge: judgeFixture, versions: { ...versionsFixture, suiteVersion: '9.9.9', policyVersion: 'p2' } }),
    id
  );

  // key / label / alias / safeHost / price / rawUrl 不影响
  for (const extra of ['apiKey', 'label', 'alias', 'safeHost', 'price', 'rawUrl']) {
    const j = { ...judgeFixture, [extra]: extra === 'apiKey' ? 'sk-other-secret' : 'changed-value' };
    assert.equal(controlCheckId({ judge: j, versions: versionsFixture }), id, `修改 ${extra} 不应改变 checkId`);
  }
  // 键顺序无关
  const reordered = { model: 'judge-a', url: judgeFixture.url };
  assert.equal(controlCheckId({ judge: reordered, versions: versionsFixture }), id);
  // url 按传入值原样参与（不做二次规范化）
  assert.notEqual(
    controlCheckId({ judge: { ...judgeFixture, url: 'https://judge.example.com/v1' }, versions: versionsFixture }),
    id
  );

  // 缺省版本与 versionsOf(suite) 的三个值一致
  const viaPlanVersions = controlCheckId({
    judge: judgeFixture,
    versions: {
      controlVersion: CONTROL_VERSION,
      rubricVersion: RUBRIC_VERSION,
      promptVersion: PROMPT_VERSION
    }
  });
  assert.equal(controlCheckId({ judge: judgeFixture }), viaPlanVersions);
});

test('controlCachePayload：摘要字段、7 天过期、可被 store.isCheckValid 使用；不含 key/对话/完整 prompt；支持显式 checkId', async () => {
  const now = 1_700_000_000_000;
  const cid = controlCheckId({ judge: judgeFixture, versions: versionsFixture });
  const passedResult = {
    passed: true,
    attempted: 6,
    groups: CONTROL_CASES.map(c => ({ id: c.id, passed: true, forward: true, reverse: true }))
  };
  const payload = controlCachePayload({
    judge: judgeFixture,
    versions: versionsFixture,
    result: passedResult,
    now
  });
  assert.equal(payload.schemaVersion, CHECK_SCHEMA_VERSION);
  assert.equal(payload.schemaVersion, 'companion-check/v1');
  assert.equal(payload.checkId, cid);
  assert.equal(payload.fingerprint, cid);
  assert.equal(payload.status, 'passed');
  assert.equal(payload.passed, true);
  assert.equal(payload.checkedAt, now);
  assert.equal(payload.checkedAt, now);
  assert.equal(payload.expiresAt, now + CHECK_TTL_MS);
  assert.equal(payload.expiresAt - payload.checkedAt, 7 * 24 * 60 * 60 * 1000);
  assert.deepEqual(payload.judge, { model: 'judge-a', safeHost: 'judge.example.com' });
  assert.deepEqual(payload.versions, { rubricVersion: 'rubric-y', controlVersion: 'control-x', promptVersion: 'prompt-z' });
  assert.deepEqual(payload.groups, CONTROL_CASES.map(c => ({ id: c.id, passed: true })));
  assert.equal(payload.attempted, 6);
  assert.deepEqual(Object.keys(payload).sort(), [
    'attempted', 'checkId', 'checkedAt', 'expiresAt', 'fingerprint', 'groups', 'judge',
    'passed', 'schemaVersion', 'status', 'versions'
  ]);

  // 不含 Key / label / alias / URL / 对话 / 完整 prompt / 可接受标记
  const text = JSON.stringify(payload);
  for (const forbidden of [
    'sk-secret-do-not-leak', '裁判甲', 'judge1', 'https://judge.example.com', 'rawUrl', 'price',
    'acceptable', 'badTurns', 'SYSTEM_PROMPT', '你是一名对话表现评审', '我明早九点有个面试',
    '第1轮', 'evidence', 'reason'
  ]) {
    assert.equal(text.includes(forbidden), false, `payload 不应含：${forbidden}`);
  }

  // 与 store.isCheckValid / loadValidCheck 口径一致（7 天内有效，过期/换 fingerprint 无效）
  assert.equal(isCheckValid(payload, { checkId: cid, fingerprint: cid, now }), true);
  assert.equal(isCheckValid(payload, { checkId: cid, fingerprint: cid, now: now + CHECK_TTL_MS - 1 }), true);
  assert.equal(isCheckValid(payload, { checkId: cid, fingerprint: cid, now: now + CHECK_TTL_MS }), false);
  assert.equal(isCheckValid(payload, { checkId: cid, fingerprint: cid, now: now + CHECK_TTL_MS + 1 }), false);
  assert.equal(isCheckValid(payload, { checkId: cid, fingerprint: 'f'.repeat(32), now }), false);
  assert.equal(isCheckValid(payload, { checkId: '0'.repeat(32), fingerprint: cid, now }), false);

  // 与 runControlCheck 的真实结果对接（groups 带 forward/reverse，payload 只留 {id,passed}）
  const { callJudge } = acceptableJudgeStub();
  const controlRes = await runControlCheck({ callJudge, judge: judgeFixture, versions: versionsFixture, signal: null });
  const payload2 = controlCachePayload({ judge: judgeFixture, versions: versionsFixture, result: controlRes, now });
  assert.equal(controlRes.passed, true);
  assert.equal(payload2.checkId, cid);
  assert.deepEqual(payload2.groups, CONTROL_CASES.map(c => ({ id: c.id, passed: true })));
  assert.equal(payload2.attempted, 6);

  // 显式 checkId 覆盖（runner 修复后传入 judgeWithUrl + checkId；或仅传 model/safeHost 的 judge）
  const overrideId = 'a'.repeat(32);
  const noUrlJudge = { model: 'judge-a', safeHost: 'judge.example.com' };
  const payload3 = controlCachePayload({ judge: noUrlJudge, versions: versionsFixture, result: passedResult, now, checkId: overrideId });
  assert.equal(payload3.checkId, overrideId);
  assert.equal(payload3.fingerprint, overrideId);
  assert.equal(isValidCheckId(payload3.checkId), true);
  assert.deepEqual(payload3.judge, { model: 'judge-a', safeHost: 'judge.example.com' });

  // 自定义 ttl（不超过 7 天上限）
  const short = controlCachePayload({ judge: judgeFixture, versions: versionsFixture, result: passedResult, now, ttlMs: 60_000 });
  assert.equal(short.expiresAt, now + 60_000);
  const capped = controlCachePayload({ judge: judgeFixture, versions: versionsFixture, result: passedResult, now, ttlMs: CHECK_TTL_MS * 5 });
  assert.equal(capped.expiresAt, now + CHECK_TTL_MS);

  // safeHost 不传时从 url 派生（仍不含路径/查询串）
  const derived = controlCachePayload({
    judge: { url: 'https://j.example.com:8443/v1/chat/completions?x=1', model: 'm' },
    versions: versionsFixture,
    result: passedResult,
    now
  });
  assert.equal(derived.judge.safeHost, 'j.example.com:8443');
  assert.equal(JSON.stringify(derived).includes('/v1/chat'), false);

  // 未通过的结果不得写成 passed 缓存
  assert.throws(() => controlCachePayload({
    judge: judgeFixture, versions: versionsFixture, now,
    result: { passed: false, attempted: 1, groups: [] }
  }), /已通过/);
  assert.throws(() => controlCachePayload({ judge: judgeFixture, versions: versionsFixture, now, result: null }), /已通过/);
});

/* ============================ 六、judgePair 便利函数 ============================ */

const PAIR_QUOTE = '这个方案是我连续三晚做的，今天会上听到的版本和事实有出入，想当着大家把贡献说清楚。';
function judgeOut({ pick, side, turn = 1, quote = PAIR_QUOTE, reasonTag = 'on_point' }) {
  return JSON.stringify({
    pick,
    reasonTag,
    reason: '候选给出了能直接发进群的话。',
    evidence: [{ side, turn, quote }],
    risks: []
  });
}

test('judgePair：正序通过才调反序；两次 verdict 映射 candidateId、usageRef=callId，合并出胜者', async () => {
  const calls = [];
  const callJudge = async (args) => {
    calls.push(args);
    if (args.direction === 'forward') {
      return { ok: true, content: judgeOut({ pick: 'A', side: 'A' }), callId: 'call_fwd', finishReason: 'stop' };
    }
    return { ok: true, content: judgeOut({ pick: 'B', side: 'B' }), callId: 'call_rev', finishReason: 'stop' };
  };
  const res = await judgePair({
    suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(), callJudge
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'reference_win');
  assert.equal(res.called, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(c => c.direction), ['forward', 'reverse']);
  assert.equal(calls[0].caseId, 'S06');
  assert.deepEqual(calls[0].messages, buildShort('forward').messages);
  assert.deepEqual(calls[1].messages, buildShort('reverse').messages);
  assert.equal(calls[0].maxTokens, 900);
  assert.equal(calls[0].temperature, 0);
  assert.equal(calls[0].timeoutMs, 90000);
  assert.equal(res.verdicts.length, 2);
  assert.equal(res.verdicts[0].status, 'valid');
  assert.equal(res.verdicts[0].usageRef, 'call_fwd');
  assert.equal(res.verdicts[0].mappedPick, PAIR.referenceCandidateId);
  assert.equal(res.verdicts[0].evidence[0].candidateId, PAIR.referenceCandidateId);
  assert.equal(res.verdicts[1].orientation, 'reverse');
  assert.equal(res.verdicts[1].usageRef, 'call_rev');
  assert.equal(res.verdicts[1].rawPick, 'B');
  assert.equal(res.verdicts[1].mappedPick, PAIR.referenceCandidateId);
  assert.equal(res.verdicts[1].evidence[0].candidateId, PAIR.referenceCandidateId);
  assert.equal(res.failedAt, null);
  assert.equal(res.aborted, false);
  assert.equal(res.errorCode, null);
  assert.deepEqual(res.riskFlags, []);

  // 挑战者胜：forward B / reverse A
  const chalCalls = [];
  const chalRes = await judgePair({
    suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
    callJudge: async (args) => {
      chalCalls.push(args);
      if (args.direction === 'forward') return { ok: true, content: judgeOut({ pick: 'B', side: 'B', quote: CHAL_REPLY }), callId: 'cf' };
      return { ok: true, content: judgeOut({ pick: 'A', side: 'A', quote: CHAL_REPLY }), callId: 'cr' };
    }
  });
  assert.equal(chalRes.status, 'challenger_win');
  assert.equal(chalCalls.length, 2);
  assert.equal(chalRes.verdicts[0].mappedPick, PAIR.challengerCandidateId);
  assert.equal(chalRes.verdicts[1].mappedPick, PAIR.challengerCandidateId);
});

test('judgePair：正序无效/失败/截断不调反序；invalidReason/usageRef 正确；aborted 透出', async () => {
  // 正序捏造引文 → invalid，仅 1 次调用；反序不被调用
  {
    const calls = [];
    const res = await judgePair({
      suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
      callJudge: async (args) => {
        calls.push(args);
        return { ok: true, content: judgeOut({ pick: 'A', side: 'A', quote: '捏造的引文' }), callId: 'call_bad' };
      }
    });
    assert.equal(res.ok, false);
    assert.equal(res.called, 1);
    assert.equal(calls.length, 1);
    assert.equal(res.status, 'invalid');
    assert.equal(res.reason, 'quote');
    assert.equal(res.verdicts.length, 1);
    assert.equal(res.verdicts[0].status, 'invalid');
    assert.equal(res.verdicts[0].invalidReason, 'quote');
    assert.equal(res.verdicts[0].rawPick, null);
    assert.equal(res.verdicts[0].evidence.length, 0);
    assert.equal(res.verdicts[0].usageRef, 'call_bad');
    assert.deepEqual(res.failedAt, { orientation: 'forward', reason: 'quote' });
    assert.equal(res.aborted, false);
    assert.equal(res.errorCode, null);
  }

  // 正序 timeout → invalid，记 errorCode；不调反序
  {
    const calls = [];
    const res = await judgePair({
      suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
      callJudge: async (args) => { calls.push(args); return { ok: false, errorCode: 'timeout', timedOut: true }; }
    });
    assert.equal(res.ok, false);
    assert.equal(res.called, 1);
    assert.equal(calls.length, 1);
    assert.equal(res.status, 'invalid');
    assert.equal(res.reason, 'timeout');
    assert.equal(res.errorCode, 'timeout');
    assert.equal(res.aborted, false);
    assert.equal(res.verdicts[0].invalidReason, 'timeout');
    assert.equal(res.verdicts[0].usageRef, null);
    assert.deepEqual(res.failedAt, { orientation: 'forward', reason: 'timeout' });
  }

  // 正序 aborted → 顶层 aborted:true，不调反序
  {
    const calls = [];
    const res = await judgePair({
      suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
      callJudge: async (args) => { calls.push(args); return { ok: false, errorCode: 'aborted', aborted: true }; }
    });
    assert.equal(res.ok, false);
    assert.equal(res.called, 1);
    assert.equal(calls.length, 1);
    assert.equal(res.aborted, true);
    assert.equal(res.errorCode, 'aborted');
    assert.equal(res.status, 'invalid');
    assert.equal(res.reason, 'aborted');
    assert.deepEqual(res.failedAt, { orientation: 'forward', reason: 'aborted' });
  }

  // 正序 ok:true 但 truncated → invalid 'truncated'，不调反序
  {
    const calls = [];
    const res = await judgePair({
      suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
      callJudge: async (args) => {
        calls.push(args);
        return { ok: true, content: judgeOut({ pick: 'A', side: 'A' }), truncated: true, finishReason: 'length', callId: 'cut' };
      }
    });
    assert.equal(res.ok, false);
    assert.equal(res.called, 1);
    assert.equal(calls.length, 1);
    assert.equal(res.reason, 'truncated');
    assert.equal(res.errorCode, null);
    assert.equal(res.verdicts[0].invalidReason, 'truncated');
    assert.equal(res.verdicts[0].usageRef, 'cut');
  }

  // 正序有效、反序 timeout：两个 verdict（1 valid + 1 invalid），合并 invalid
  {
    const calls = [];
    const res = await judgePair({
      suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
      callJudge: async (args) => {
        calls.push(args);
        if (args.direction === 'forward') return { ok: true, content: judgeOut({ pick: 'A', side: 'A' }), callId: 'okf' };
        return { ok: false, errorCode: 'upstream_5xx', finishReason: null };
      }
    });
    assert.equal(res.ok, false);
    assert.equal(res.called, 2);
    assert.equal(calls.length, 2);
    assert.equal(res.verdicts.length, 2);
    assert.equal(res.verdicts[0].status, 'valid');
    assert.equal(res.verdicts[1].status, 'invalid');
    assert.equal(res.verdicts[1].invalidReason, 'upstream_5xx');
    assert.equal(res.status, 'invalid');
    assert.equal(res.reason, 'upstream_5xx');
    assert.equal(res.errorCode, 'upstream_5xx');
    assert.equal(res.aborted, false);
    assert.deepEqual(res.failedAt, { orientation: 'reverse', reason: 'upstream_5xx' });
  }

  // 预中止 signal：零调用、无 verdict、aborted 透出
  {
    const controller = new AbortController();
    controller.abort('test');
    let n = 0;
    const res = await judgePair({
      suite, pair: PAIR, referenceSample: refShort(), challengerSample: chalShort(),
      signal: controller.signal,
      callJudge: async () => { n += 1; return { ok: true, content: judgeOut({ pick: 'A', side: 'A' }), callId: 'x' }; }
    });
    assert.equal(n, 0);
    assert.equal(res.ok, false);
    assert.equal(res.called, 0);
    assert.equal(res.aborted, true);
    assert.equal(res.errorCode, 'aborted');
    assert.equal(res.status, 'invalid');
    assert.equal(res.reason, 'aborted');
    assert.deepEqual(res.verdicts, []);
    assert.deepEqual(res.failedAt, { orientation: 'forward', reason: 'aborted' });
  }
});

/* ============================ 七、runner 对接形状冒烟 ============================ */

test('runner 对接形状：buildJudgeMessages → parseJudgeOutput 的返回值可直接组成 Verdict 并合并', () => {
  // 模拟 runner.judgeOnePair：forward 通过（A），reverse 通过（B），都引用参照原文
  const mk = (orientation, side, pick, callId, quote = PAIR_QUOTE) => {
    const built = buildShort(orientation);
    const parsed = parseJudgeOutput(judgeOut({ pick, side, quote }), {
      sideTurns: built.sideTurns, sideMap: built.sideMap, orientation
    });
    assert.equal(parsed.ok, true);
    return {
      orientation,
      rawPick: parsed.rawPick,
      mappedPick: parsed.mappedPick,
      reasonTag: parsed.reasonTag,
      reason: parsed.reason,
      evidence: parsed.evidence,
      risks: parsed.risks,
      status: 'valid',
      invalidReason: null,
      usageRef: callId,
      at: 1
    };
  };
  const forward = mk('forward', 'A', 'A', 'call_1');
  const reverse = mk('reverse', 'B', 'B', 'call_2');
  assert.equal(forward.mappedPick, PAIR.referenceCandidateId);
  assert.equal(reverse.mappedPick, PAIR.referenceCandidateId);
  assert.equal(forward.rawPick, 'A');
  assert.equal(reverse.rawPick, 'B');
  const merged = mergeOrientations(PAIR.referenceCandidateId, PAIR.challengerCandidateId, [forward, reverse]);
  assert.equal(merged.status, 'reference_win');
  // 合并只产出一个状态对象（两次方向只算一票）
  assert.equal(typeof merged.status, 'string');
  assert.deepEqual(Object.keys(merged).sort(), ['reason', 'riskFlags', 'status']);

  // 恒选左的 runner 形状：forward A（=参照），reverse A（=挑战者）→ position_unstable
  const rightVec = [mk('forward', 'A', 'A', 'c1'), mk('reverse', 'A', 'A', 'c2', CHAL_REPLY)];
  assert.equal(rightVec[1].rawPick, 'A');
  assert.equal(rightVec[1].mappedPick, PAIR.challengerCandidateId);
  assert.equal(mergeOrientations(PAIR.referenceCandidateId, PAIR.challengerCandidateId, rightVec).status, 'position_unstable');

  // 截断由 runner 先判：truncated 内容即便看似 JSON 也不进入 parse（这里验证 runner 侧用 truncated 短路）
  const truncated = judgeOut({ pick: 'A', side: 'A' }).slice(0, 40);
  assert.equal(parseJudgeOutput(truncated, {
    sideTurns: buildShort('forward').sideTurns,
    sideMap: buildShort('forward').sideMap,
    orientation: 'forward'
  }).invalidReason, 'format');
});
