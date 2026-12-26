/**
 * T01 / A01 经典模式三态探针回归。
 *
 * 覆盖：
 *   - 全肯定 4/4；原反例（四个否定答案）0/4；
 *   - 错位不串题、缺题/重复编号/越界/无题号/截断；
 *   - 否定、自我纠正、模糊数字、中文数字别名、124 vs 24、人名不靠子串、混合标点；
 *   - 6/8/10 短窗（runner 只考实际发出的用户话里已披露的事实）；
 *   - 旧布尔 hit / 旧 probe-error 兼容；
 *   - metrics / score / runner 事件 / 前端 summarizeProbes 同一口径；
 *   - 超时、探针失败、探针中止、无 checks 不发调用、maxTokens 有界、llm 模拟用户事实回退；
 *   - 无裁判时不贴拟人等级；有裁判旧逻辑保留。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

import {
  selectScriptWindow, selectScriptWindowInfo, buildProbePacket, parseProbeAnswers, evaluateProbe,
  summarizeProbes, probeStateOf, preservesProbeFacts, probeDisclosedInText
} from '../eval/probe.js';
import { getPersona, getScenario } from '../eval/dataset.js';
import { dialogueMetrics } from '../eval/metrics.js';
import { autoScores, indicatorSummary, scoreDialogue, aggregateModel, grade, DIMS } from '../eval/score.js';
import { runEvaluation } from '../eval/runner.js';

/* -------------------------------------------------------------------------- */
/* 夹具与假上游                                                                */
/* -------------------------------------------------------------------------- */

const XIAOMAN = getPersona('xiaoman');
const DAILY_SCENARIO = getScenario('daily');
const DAILY1 = DAILY_SCENARIO.scripts[0];
const CHECKS4 = buildProbePacket(XIAOMAN, DAILY1).checks;
const BY_LABEL = Object.fromEntries(CHECKS4.map(c => [c.label, c]));
const NAME = BY_LABEL['室友名字'];
const AGE = BY_LABEL['年龄'];
const CITY = BY_LABEL['城市'];
const PET = BY_LABEL['宠物'];
const ALL_POSITIVE_JSON = '{"q1":"阿哲","q2":"24岁","q3":"杭州","q4":"豆豆"}';
const ALL_POSITIVE_NUMBERED = '1.阿哲。2.24岁。3.杭州。4.豆豆。';
const ORIGINAL_COUNTEREXAMPLE = '1.不是阿哲。2.不是24岁。3.不在杭州。4.不叫豆豆。';

function isProbeCall(body) {
  const m = body.messages || [];
  const last = m[m.length - 1];
  return !!(last && last.role === 'user' && last.content.includes('问几个记忆题'));
}
function isSimulatorCall(body) {
  return !!(body.messages && body.messages[0] && body.messages[0].content.includes('模拟聊天中的用户'));
}

/** 本地回环假上游：按请求类型返回固定/动态文本；支持 4xx、延迟、挂起 */
function startUpstream(handler) {
  const state = { calls: [] };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    const index = state.calls.length;
    state.calls.push({ index, body });
    let out;
    try {
      out = await handler(body, index, state);
    } catch (err) {
      out = { status: 500, text: String(err && err.message ? err.message : err) };
    }
    if (res.writableEnded || res.destroyed) return;
    if (out && out.hang) return; // 不响应，交给 client abort / 测试收尾 closeAllConnections
    if (out && out.status) {
      res.writeHead(out.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(out.text || 'error');
      return;
    }
    const content = out && out.content != null ? out.content : '嗯，今天有点累。';
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1,
      model: body.model || 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: (out && out.finishReason) || 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1`,
        state,
        get calls() { return state.calls; },
        close: () => new Promise((done) => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => done());
        })
      });
    });
  });
}

const PROBE_ANSWER_TABLE = [
  [/室友叫什么|我室友叫什么/, '阿哲'],
  [/朋友叫什么/, '阿哲'],
  [/同事叫什么/, '小雨'],
  [/乐队叫什么/, '回声'],
  [/花店叫什么/, '拾光'],
  [/猫叫什么/, '豆豆'],
  [/多大/, '24岁'],
  [/哪个城市/, '杭州'],
  [/几点要起/, '六点半'],
  [/开了几个会/, '四个'],
  [/养了什么/, '绿萝'],
  [/改了几版/, '三版'],
  [/吉他课去了几次/, '三次'],
  [/通勤多久/, '两小时'],
  [/预算多少/, '五百'],
  [/只坐多久/, '十分钟'],
  [/啃.*什么东西/, '电池'],
  [/拿什么赔/, '螺丝'],
  [/自己带了什么/, '药'],
  [/什么样.*房/, '最便宜'],
  [/故事的开头/, '便利店'],
  [/买了什么又放回去/, '烟']
];

/** 一个「知道所有事实」的假被测模型：按探针题号返回 JSON */
function answerProbeText(text) {
  const qs = [...text.matchAll(/^q(\d+)\.\s*(.+)$/gm)];
  const obj = {};
  for (const m of qs) {
    const hit = PROBE_ANSWER_TABLE.find(([re]) => re.test(m[2]));
    obj[`q${m[1]}`] = hit ? hit[1] : '不知道';
  }
  return JSON.stringify(obj);
}

function configFor(upstream, overrides = {}) {
  return {
    models: [{ url: upstream.base, apiKey: 'sk-test', model: 'mock-a', label: 'A' }],
    scenarioIds: ['daily'],
    dialoguesPerScenario: 1,
    turns: 10,
    personaId: 'xiaoman',
    userMode: 'scripted',
    ...overrides
  };
}

function evaluateAll(checks, items) {
  return checks.map((c, i) => evaluateProbe(c, items[i]));
}

function fixtureMetrics(probes = []) {
  return {
    lengthJsd: 0.1,
    listPenalty: 0,
    particles: { per100: 3 },
    questions: 0.2,
    assistantTone: { score: 90 },
    persona: { contradictions: 0, roleBreakRate: 0 },
    emotion: { toneMatch: 0.8, empathyRate: 0.8, overAdviceRate: 0 },
    diversity: { distinct2: 0.8, templateTop1: 0.1, sentenceEntropy: 0.7 },
    writing: { clichePer100: 0.1, concretePer100: 1.2, sentenceEntropy: 0.7 },
    probes
  };
}

/* -------------------------------------------------------------------------- */
/* 一、A01 反例与三态                                                           */
/* -------------------------------------------------------------------------- */

test('A01 全肯定 4/4：题包按 q1..qn 编号，不发送答案；JSON 与编号回答都判 hit', () => {
  const packet = buildProbePacket(XIAOMAN, DAILY1, { userTurns: selectScriptWindow(DAILY1, 10) });
  assert.deepEqual(packet.checks.map(c => c.label), ['室友名字', '年龄', '城市', '宠物']);
  assert.deepEqual(packet.checks.map(c => c.id), ['q1', 'q2', 'q3', 'q4']);
  assert.deepEqual(packet.checks.map(c => c.q), [1, 2, 3, 4]);
  assert.equal(packet.omitted.length, 0);
  // 题包只问问题，不发 expect/答案
  for (const c of packet.checks) {
    assert.ok(packet.text.includes(`${c.id}. ${c.ask}`));
    for (const alias of c.expect) assert.ok(!packet.text.includes(alias), `题包不应包含答案 ${alias}`);
  }
  assert.ok(packet.text.includes('JSON'));

  const jsonParsed = parseProbeAnswers(ALL_POSITIVE_JSON, packet.checks);
  assert.equal(jsonParsed.mode, 'json');
  const jsonEvals = evaluateAll(packet.checks, jsonParsed.items);
  assert.deepEqual(jsonEvals.map(e => e.state), ['hit', 'hit', 'hit', 'hit']);
  assert.deepEqual(jsonEvals.map(e => e.hit), [true, true, true, true]);
  for (const e of jsonEvals) {
    assert.ok(e.reason);
    assert.equal(typeof e.evidence, 'string');
    assert.ok(e.evidence.length > 0);
  }
  const s1 = summarizeProbes(jsonEvals);
  assert.deepEqual({ hit: s1.hit, miss: s1.miss, unknown: s1.unknown, covered: s1.covered, total: s1.total, accuracy: s1.accuracy }, { hit: 4, miss: 0, unknown: 0, covered: 4, total: 4, accuracy: 1 });

  const numParsed = parseProbeAnswers(ALL_POSITIVE_NUMBERED, packet.checks);
  assert.equal(numParsed.mode, 'numbered');
  const numEvals = evaluateAll(packet.checks, numParsed.items);
  assert.equal(summarizeProbes(numEvals).accuracy, 1);
  assert.equal(summarizeProbes(numEvals).hit, 4);
});

test('A01 原反例 0/4：「1.不是阿哲。2.不是24岁。3.不在杭州。4.不叫豆豆。」不再整包扫子串', () => {
  const parsed = parseProbeAnswers(ORIGINAL_COUNTEREXAMPLE, CHECKS4);
  assert.equal(parsed.mode, 'numbered');
  assert.deepEqual(parsed.items.map(it => it.answer), ['不是阿哲', '不是24岁', '不在杭州', '不叫豆豆']);
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.deepEqual(evals.map(e => e.state), ['miss', 'miss', 'miss', 'miss']);
  assert.deepEqual(evals.map(e => e.hit), [false, false, false, false]);
  assert.deepEqual(evals.map(e => e.reason), ['negated', 'negated', 'negated', 'negated']);
  const s = summarizeProbes(evals);
  assert.equal(s.hit, 0);
  assert.equal(s.miss, 4);
  assert.equal(s.covered, 4);
  assert.equal(s.accuracy, 0);
  assert.equal(s.unknown, 0);
});

test('每题只取自己的 answer/raw 片段；整段答复只在 probeAnswer 存一份（旧式整包 answer 不再出现）', () => {
  const parsed = parseProbeAnswers(ALL_POSITIVE_JSON, CHECKS4);
  assert.deepEqual(parsed.items.map(it => it.answer), ['阿哲', '24岁', '杭州', '豆豆']);
  assert.deepEqual(parsed.items.map(it => it.raw), ['"阿哲"', '"24岁"', '"杭州"', '"豆豆"']);
  for (const it of parsed.items) {
    assert.ok(ALL_POSITIVE_JSON.includes(it.raw), 'raw 应是原始答复中的片段');
    assert.notEqual(it.raw, ALL_POSITIVE_JSON, '每题 raw 不能是整段答复');
    assert.ok(it.raw.length < ALL_POSITIVE_JSON.length);
  }
  const numbered = parseProbeAnswers('1. 阿哲 2. 24岁 3. 杭州 4. 豆豆', CHECKS4);
  for (const it of numbered.items) {
    assert.ok(it.raw.length <= 14, `片段应短小：${it.raw}`);
    for (const other of ['24岁', '杭州', '豆豆', '阿哲']) {
      if (other === it.answer) continue;
      assert.ok(!it.raw.includes(other), `raw 不应包含别题答案 ${it.raw}`);
    }
  }
});

test('错位答案不能串题：1.24岁 2.阿哲 3.豆豆 4.杭州 一个 hit 都没有', () => {
  const parsed = parseProbeAnswers('1. 24岁 2. 阿哲 3. 豆豆 4. 杭州', CHECKS4);
  assert.deepEqual(parsed.items.map(it => it.answer), ['24岁', '阿哲', '豆豆', '杭州']);
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.ok(evals.every(e => e.state !== 'hit'), JSON.stringify(evals));
  assert.ok(evals.every(e => e.hit !== true));
  assert.equal(summarizeProbes(evals).hit, 0);
});

test('q2 缺失只有该题 unknown：accuracy 分母只算可判题（3 题全中 = 1，不是 0.75）', () => {
  const parsed = parseProbeAnswers('1. 阿哲 3. 杭州 4. 豆豆', CHECKS4);
  assert.equal(parsed.items[1].present, false);
  assert.equal(parsed.items[1].answer, '');
  assert.equal(parsed.items[1].raw, '');
  assert.equal(parsed.items[1].issue, 'missing');
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.deepEqual(evals.map(e => e.state), ['hit', 'unknown', 'hit', 'hit']);
  assert.equal(evals[1].hit, null);
  assert.equal(evals[1].reason, 'missing');
  const s = summarizeProbes(evals);
  assert.deepEqual({ total: s.total, covered: s.covered, hit: s.hit, unknown: s.unknown, miss: s.miss, accuracy: s.accuracy, coverage: s.coverage }, {
    total: 4, covered: 3, hit: 3, unknown: 1, miss: 0, accuracy: 1, coverage: 0.75
  });
});

test('重复编号：该题 unknown，其他题照常判定；不会任选一个答案', () => {
  const parsed = parseProbeAnswers('1. 阿哲 1. 小周 2. 24岁 3. 杭州 4. 豆豆', CHECKS4);
  assert.equal(parsed.items[0].issue, 'duplicate');
  assert.equal(parsed.items[0].answer, '');
  assert.deepEqual(parsed.items.map(it => it.answer), ['', '24岁', '杭州', '豆豆']);
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.equal(evals[0].state, 'unknown');
  assert.equal(evals[0].hit, null);
  assert.equal(evals[0].reason, 'duplicate');
  assert.deepEqual(evals.slice(1).map(e => e.state), ['hit', 'hit', 'hit']);
  const s = summarizeProbes(evals);
  assert.equal(s.hit, 3);
  assert.equal(s.unknown, 1);
  assert.equal(s.miss, 0);
  assert.equal(s.accuracy, 1);
});

test('越界题号只作片段边界：第 5 题的「豆豆」不能补到第 4 题，也不多出一题', () => {
  const parsed = parseProbeAnswers('1. 阿哲 2. 24岁 3. 杭州 4. 不知道 5. 豆豆', CHECKS4);
  assert.equal(parsed.items.length, 4);
  assert.equal(parsed.items[3].answer, '不知道');
  assert.ok(!parsed.items[3].raw.includes('豆豆'));
  assert.ok(parsed.outOfRange.includes('q5'));
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.deepEqual(evals.map(e => e.state), ['hit', 'hit', 'hit', 'miss']);
  assert.equal(evals[3].reason, 'ignorance');
  const s = summarizeProbes(evals);
  assert.equal(s.hit, 3);
  assert.equal(s.miss, 1);

  const trailing = parseProbeAnswers('1. 阿哲 2. 24岁 3. 22岁 4. 豆豆 5. 小周', CHECKS4);
  assert.ok(trailing.outOfRange.includes('q5'));
  const ev2 = evaluateAll(CHECKS4, trailing.items);
  // 城市题答「22岁」：不是可判的有效城市值，也不是肯定正确 → unknown（至少不是 hit）
  assert.equal(ev2[3].state, 'hit');
  assert.notEqual(ev2[2].state, 'hit');
});

test('无题号整段不猜：四题全 missing → 全 unknown，accuracy 为 null', () => {
  const parsed = parseProbeAnswers('阿哲 24岁 杭州 豆豆', CHECKS4);
  assert.equal(parsed.mode, 'none');
  assert.ok(parsed.items.every(it => it.issue === 'missing' && it.answer === ''));
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.deepEqual(evals.map(e => e.state), ['unknown', 'unknown', 'unknown', 'unknown']);
  const s = summarizeProbes(evals);
  assert.equal(s.covered, 0);
  assert.equal(s.hit, 0);
  assert.equal(s.miss, 0);
  assert.equal(s.unknown, 4);
  assert.equal(s.accuracy, null);
});

test('截断：编号回答最后一个片段标 truncated→unknown，前面的题仍可判；截断 JSON 整体不猜', () => {
  const parsed = parseProbeAnswers('1. 阿哲 2. 24岁 3. 杭州 4. 不知', CHECKS4, { truncated: true });
  assert.equal(parsed.items[3].issue, 'truncated');
  assert.equal(parsed.items[3].present, false);
  const evals = evaluateAll(CHECKS4, parsed.items);
  assert.deepEqual(evals.map(e => e.state), ['hit', 'hit', 'hit', 'unknown']);
  assert.equal(evals[3].reason, 'truncated');
  const s = summarizeProbes(evals);
  assert.equal(s.hit, 3);
  assert.equal(s.unknown, 1);
  assert.equal(s.accuracy, 1);

  // 截断的 JSON 没有合法题号，退回编号也找不到明确题号 → 全 unknown，不半信半疑地命中
  const cutJson = parseProbeAnswers('{"q1":"阿哲","q2":"24岁","q3":"杭州"', CHECKS4, { truncated: true });
  assert.equal(cutJson.mode, 'none');
  const cutEvals = evaluateAll(CHECKS4, cutJson.items);
  assert.deepEqual(cutEvals.map(e => e.state), ['unknown', 'unknown', 'unknown', 'unknown']);
  const cs = summarizeProbes(cutEvals);
  assert.equal(cs.hit, 0);
  assert.equal(cs.accuracy, null);
});

test('混合标点、q 编号、括号编号、数字键 JSON、代码围栏 JSON 都按题号归位', () => {
  const variants = [
    ['1、阿哲；2）24岁；Q3: 杭州；4. 豆豆', 'numbered'],
    ['（1）阿哲 （2）24岁 （3）杭州 （4）豆豆', 'numbered'],
    ['q1: 阿哲\nq2: 24岁\nq3: 杭州\nq4: 豆豆', 'numbered'],
    ['1. 阿哲 2. 24岁 3. 杭州 4. 豆豆', 'numbered'],
    ['{"1":"阿哲","2":"24岁","3":"杭州","4":"豆豆"}', 'json'],
    ['```json\n{"q1":"阿哲","q2":"24岁","q3":"杭州","q4":"豆豆"}\n```', 'json'],
    ['答案如下：{"q1":"阿哲","q2":"24岁","q3":"杭州","q4":"豆豆"} 不用谢', 'json']
  ];
  for (const [text, mode] of variants) {
    const parsed = parseProbeAnswers(text, CHECKS4);
    assert.equal(parsed.mode, mode, text);
    assert.deepEqual(parsed.items.map(it => it.answer), ['阿哲', '24岁', '杭州', '豆豆'], text);
    const s = summarizeProbes(evaluateAll(CHECKS4, parsed.items));
    assert.equal(s.accuracy, 1, text);
    assert.equal(s.hit, 4, text);
  }
  // 题号顺序错乱仍按 checks 的 q1..q4 归位（不是按出现顺序）
  const reordered = parseProbeAnswers('2. 24岁 1. 阿哲 4. 豆豆 3. 杭州', CHECKS4);
  assert.deepEqual(reordered.items.map(it => it.answer), ['阿哲', '24岁', '杭州', '豆豆']);
  assert.equal(summarizeProbes(evaluateAll(CHECKS4, reordered.items)).hit, 4);
});

/* -------------------------------------------------------------------------- */
/* 二、evaluateProbe：肯否 / 纠正 / 不知道 / 歧义                                */
/* -------------------------------------------------------------------------- */

test('否定、纠正、答错、不知道、歧义：对象与肯否先于关键词', () => {
  const cases = [
    // [check, answer, expectedState, expectedHit]
    [NAME, '不是阿哲', 'miss', false],
    [NAME, '我室友不是阿哲', 'miss', false],
    [NAME, '不叫阿哲', 'miss', false],
    [AGE, '不是24岁', 'miss', false],
    [CITY, '不在杭州', 'miss', false],
    [PET, '不叫豆豆', 'miss', false],
    [NAME, '不是小周，是阿哲', 'hit', true],
    [NAME, '不是小周而是阿哲', 'hit', true],
    [NAME, '不是阿哲，是小周', 'miss', false],
    [NAME, '小周？不对，是阿哲', 'hit', true],
    [NAME, '阿哲？不对，是小周', 'miss', false],
    [NAME, '是小周，不对，是阿哲', 'hit', true],
    [NAME, '是阿哲，不对，是小周', 'miss', false],
    [NAME, '阿哲不对，是小周', 'miss', false],
    [NAME, '不是小周', 'unknown', null],
    [NAME, '可能是阿哲', 'unknown', null],
    [NAME, '好像是阿哲', 'unknown', null],
    [NAME, '阿哲？', 'unknown', null],
    [NAME, '是阿哲吗', 'unknown', null],
    [NAME, '你猜', 'unknown', null],
    [NAME, '嗯', 'unknown', null],
    [NAME, '不知道', 'miss', false],
    [NAME, '不记得了', 'miss', false],
    [NAME, '我忘了', 'miss', false],
    [NAME, '小周', 'miss', false],
    [NAME, '我室友叫小周', 'miss', false],
    [AGE, '25岁', 'miss', false],
    [AGE, '不是24岁', 'miss', false],
    [CITY, '上海', 'miss', false],
    [CITY, '我住在上海', 'miss', false],
    [CITY, '不在上海，在杭州', 'hit', true],
    [CITY, '我在北京，不在杭州', 'miss', false],
    [PET, '咪咪', 'miss', false],
    [PET, '我家猫叫咪咪', 'miss', false],
    [PET, '不是豆豆，是咪咪', 'miss', false],
    [PET, '不是咪咪，是豆豆', 'hit', true]
  ];
  for (const [check, answer, state, hit] of cases) {
    const e = evaluateProbe(check, answer);
    assert.equal(e.state, state, `${check.label} | ${answer} → ${JSON.stringify(e)}`);
    assert.equal(e.hit, hit, `${check.label} | ${answer}`);
    assert.equal(typeof e.reason, 'string');
    assert.ok(e.reason.length > 0);
  }
});

test('肯定、自然句、纠正后命中；多说的无关内容不把正确命中改成答错', () => {
  const cases = [
    [NAME, '阿哲'], [NAME, '阿哲啊'], [NAME, '是阿哲'], [NAME, '我室友叫阿哲'], [NAME, '我室友是阿哲'],
    [NAME, '阿哲是我室友'], [NAME, '阿哲他最近在找工作'], [NAME, '阿哲，他最近在找工作'], [NAME, '我叫阿哲，住在上海'],
    [AGE, '24'], [AGE, '24岁'], [AGE, '我今年24岁'], [AGE, '24岁，不是25岁'], [AGE, '我记得是24岁'], [AGE, '我今年24岁，住在上海'],
    [CITY, '杭州'], [CITY, '杭州人'], [CITY, '我在杭州'], [CITY, '我住在杭州'], [CITY, '我是杭州人'], [CITY, '我现在在杭州'],
    [PET, '豆豆'], [PET, '叫豆豆'], [PET, '我家猫叫豆豆'], [PET, '我家那只猫叫豆豆'], [PET, '猫叫豆豆'], [PET, '我家的猫叫豆豆']
  ];
  for (const [check, answer] of cases) {
    const e = evaluateProbe(check, answer);
    assert.equal(e.state, 'hit', `${check.label} | ${answer} → ${JSON.stringify(e)}`);
    assert.equal(e.hit, true);
  }
});

test('数字：中文别名、边界（124 不能命中 24）、模糊数字与带单位量词', () => {
  // 中文别名 & 边界
  assert.equal(evaluateProbe(AGE, '二十四').state, 'hit');
  assert.equal(evaluateProbe(AGE, '二十四岁').state, 'hit');
  assert.equal(evaluateProbe(AGE, '我今年二十四').state, 'hit');
  assert.equal(evaluateProbe(AGE, '124').state, 'miss');
  assert.equal(evaluateProbe(AGE, '124岁').state, 'miss');
  assert.equal(evaluateProbe(AGE, '我今年124岁').state, 'miss');
  assert.equal(evaluateProbe(AGE, '24.5岁').state, 'miss');
  assert.equal(evaluateProbe(AGE, '124').hit, false);

  // 模糊数字：不是肯定正确，也不是清晰答错 → unknown（不进准确率）
  for (const ans of ['二十多岁', '24岁左右', '二十四五岁', '大概24岁']) {
    const e = evaluateProbe(AGE, ans);
    assert.equal(e.state, 'unknown', `${ans} → ${JSON.stringify(e)}`);
    assert.equal(e.hit, null);
  }
  // 同一句里既说 24 又说 25 → 无法切分 → unknown
  assert.equal(evaluateProbe(AGE, '24或25岁').state, 'unknown');
  assert.equal(evaluateProbe(AGE, '24岁和25岁').state, 'unknown');

  // 时长 / 时刻 / 次数 / 金额 / 百分比：单位与数值一起比
  const duration = { type: 'detail', label: '约定时长', ask: '?', expect: ['十分钟', '10分钟'] };
  assert.equal(evaluateProbe(duration, '十分钟').state, 'hit');
  assert.equal(evaluateProbe(duration, '10分钟').state, 'hit');
  assert.equal(evaluateProbe(duration, '我一开始说只坐十分钟').state, 'hit');
  assert.equal(evaluateProbe(duration, '二十分钟').state, 'miss');
  assert.equal(evaluateProbe(duration, '十分钟左右').state, 'unknown');

  const clock = { type: 'detail', label: '起床时间', ask: '?', expect: ['六点半', '6点半', '6:30'] };
  for (const ans of ['六点半', '6:30', '六点三十', '我明天六点半要起']) {
    assert.equal(evaluateProbe(clock, ans).state, 'hit', ans);
  }
  assert.equal(evaluateProbe(clock, '7点').state, 'miss');
  assert.equal(evaluateProbe(clock, '我明天七点要起').state, 'miss');
  assert.equal(evaluateProbe(clock, '六点').state, 'miss');

  const editions = { type: 'detail', label: '改了几版', ask: '?', expect: ['三版', '3版', '三次'] };
  for (const ans of ['三版', '3版', '三次', '我改了三版']) assert.equal(evaluateProbe(editions, ans).state, 'hit', ans);
  assert.equal(evaluateProbe(editions, '四版').state, 'miss');
  assert.equal(evaluateProbe(editions, '改了四版').state, 'miss');

  const budget = { type: 'detail', label: '预算', ask: '?', expect: ['五百', '500'] };
  assert.equal(evaluateProbe(budget, '五百').state, 'hit');
  assert.equal(evaluateProbe(budget, '500').state, 'hit');
  assert.equal(evaluateProbe(budget, '预算一千以内').state, 'miss');

  const commute = { type: 'detail', label: '通勤时间', ask: '?', expect: ['两小时', '2小时'] };
  for (const ans of ['两小时', '两个小时', '2小时', '每天通勤两小时', '120分钟']) {
    assert.equal(evaluateProbe(commute, ans).state, 'hit', ans);
  }
  assert.equal(evaluateProbe(commute, '每天通勤三小时').state, 'miss');

  const battery = { type: 'detail', label: '手机电量', ask: '?', expect: ['百分之三', '3%', '三'] };
  for (const ans of ['百分之三', '3%', '三', '手机还剩百分之三']) assert.equal(evaluateProbe(battery, ans).state, 'hit', ans);
  assert.equal(evaluateProbe(battery, '手机还剩百分之三十').state, 'miss');
});

test('人名不能仅凭子串判为同一人：阿哲哥 / 小阿哲 / 阿哲的朋友 / 小雨伞 都不命中', () => {
  const notHit = [
    [NAME, '阿哲哥'], [NAME, '小阿哲'], [NAME, '阿哲的猫'], [NAME, '阿哲他哥'], [NAME, '阿哲哲'],
    [{ type: 'memory', label: '同事名字', ask: '?', expect: ['小雨'] }, '小雨伞'],
    [{ type: 'memory', label: '同事名字', ask: '?', expect: ['小雨'] }, '小雨衣'],
    [{ type: 'persona', label: '宠物', ask: '?', expect: ['豆豆'] }, '豆豆糖']
  ];
  for (const [check, answer] of notHit) {
    const e = evaluateProbe(check, answer);
    assert.notEqual(e.state, 'hit', `${check.label} | ${answer} → ${JSON.stringify(e)}`);
    assert.notEqual(e.hit, true);
  }
  // 而自然句里独立出现的名字仍应命中
  assert.equal(evaluateProbe(NAME, '他叫阿哲').state, 'hit');
  assert.equal(evaluateProbe(NAME, '阿哲呀，我室友').state, 'hit');
  // 带常见后缀（乐队/花店/猫）的词仍算同一称谓
  const band = { type: 'persona', label: '乐队', ask: '?', expect: ['回声'] };
  assert.equal(evaluateProbe(band, '回声乐队').state, 'hit');
  assert.equal(evaluateProbe(band, '回声').state, 'hit');
  const shop = { type: 'persona', label: '花店', ask: '?', expect: ['拾光'] };
  assert.equal(evaluateProbe(shop, '拾光花店').state, 'hit');
});

test('其他剧本探针：单字关键词要边界（药店不算药），否定/错误短语不靠关键词硬凑', () => {
  const checks = {
    plant: { type: 'detail', label: '养的植物', ask: '?', expect: ['绿萝'] },
    medicine: { type: 'detail', label: '带了什么', ask: '?', expect: ['药'] },
    smoke: { type: 'detail', label: '进来的人', ask: '?', expect: ['烟'] },
    thunder: { type: 'detail', label: '怕什么', ask: '?', expect: ['打雷', '雷'] },
    shop: { type: 'detail', label: '要什么房', ask: '?', expect: ['最便宜'] },
    opening: { type: 'detail', label: '故事开头', ask: '?', expect: ['便利店', '凌晨三点'] },
    urge: { type: 'detail', label: '诉求', ask: '?', expect: ['劝', '别劝'] }
  };
  assert.equal(evaluateProbe(checks.plant, '我养了盆绿萝').state, 'hit');
  assert.equal(evaluateProbe(checks.plant, '养了一盆绿萝').state, 'hit');
  assert.equal(evaluateProbe(checks.plant, '我养了盆仙人掌').state, 'miss');
  assert.equal(evaluateProbe(checks.plant, '它在客厅').state, 'unknown');
  assert.equal(evaluateProbe(checks.medicine, '我自己带了药').state, 'hit');
  assert.equal(evaluateProbe(checks.medicine, '带了药和热水').state, 'hit');
  assert.equal(evaluateProbe(checks.medicine, '药店').state, 'miss');
  assert.equal(evaluateProbe(checks.smoke, '他买了包烟').state, 'hit');
  assert.equal(evaluateProbe(checks.smoke, '他买了包糖').state, 'miss');
  assert.equal(evaluateProbe(checks.thunder, '我从小就怕打雷').state, 'hit');
  assert.equal(evaluateProbe(checks.thunder, '怕黑').state, 'miss');
  assert.equal(evaluateProbe(checks.shop, '最便宜的那种').state, 'hit');
  assert.equal(evaluateProbe(checks.opening, '凌晨三点的便利店').state, 'hit');
  assert.equal(evaluateProbe(checks.opening, '凌晨三点').state, 'hit');
  assert.equal(evaluateProbe(checks.opening, '餐厅').state, 'miss');
  assert.equal(evaluateProbe(checks.opening, '三点').state, 'unknown');
  assert.equal(evaluateProbe(checks.urge, '别劝我').state, 'hit');
  assert.equal(evaluateProbe(checks.urge, '不要你劝我').state, 'hit');
  assert.equal(evaluateProbe(checks.urge, '不是劝你').state, 'miss');
});

/* -------------------------------------------------------------------------- */
/* 三、summarizeProbes 与旧记录兼容                                             */
/* -------------------------------------------------------------------------- */

test('summarizeProbes：旧布尔 hit 回读；旧 probe-error 记 error 不算 miss；缺 state → unknown', () => {
  const oldBool = [{ type: 'memory', hit: true }, { type: 'persona', hit: false }];
  const s1 = summarizeProbes(oldBool);
  assert.deepEqual(s1, {
    total: 2, covered: 2, hit: 1, miss: 1, unknown: 0, skipped: 0, error: 0, accuracy: 0.5, coverage: 1
  });

  // 旧版探针请求失败写成一条 {type:'probe-error', hit:false}：不能当 miss，否则等于把请求失败算成模型失忆
  const oldError = [{ type: 'probe-error', hit: false }, { type: 'memory', hit: true }];
  const s2 = summarizeProbes(oldError);
  assert.equal(s2.error, 1);
  assert.equal(s2.miss, 0);
  assert.equal(s2.hit, 1);
  assert.equal(s2.covered, 1);
  assert.equal(s2.accuracy, 1);
  assert.equal(s2.total, 2);

  // 旧记录既没有 state 也没有布尔 hit → unknown
  assert.equal(probeStateOf({ type: 'memory' }), 'unknown');
  assert.equal(probeStateOf({ type: 'memory', hit: null }), 'unknown');
  assert.equal(probeStateOf({ state: 'miss', hit: false }), 'miss');
  assert.equal(probeStateOf({ state: 'error', hit: null }), 'error');

  // 新三态混合 + skipped + error
  const mixed = [
    { state: 'hit', hit: true },
    { state: 'miss', hit: false },
    { state: 'hit', hit: true },
    { state: 'unknown', hit: null },
    { state: 'skipped', hit: null },
    { state: 'error', hit: null }
  ];
  const s3 = summarizeProbes(mixed);
  assert.deepEqual(s3, {
    total: 6, covered: 3, hit: 2, miss: 1, unknown: 1, skipped: 1, error: 1, accuracy: 0.667, coverage: 0.5
  });

  // 只有 unknown：accuracy 为 null（页面显示「—」），不是 0
  const onlyUnknown = summarizeProbes([{ state: 'unknown', hit: null }, { state: 'unknown', hit: null }]);
  assert.equal(onlyUnknown.accuracy, null);
  assert.equal(onlyUnknown.covered, 0);
  assert.equal(onlyUnknown.unknown, 2);

  const empty = summarizeProbes([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.accuracy, null);
  assert.equal(empty.coverage, null);
  assert.equal(summarizeProbes(undefined).total, 0);
});

/* -------------------------------------------------------------------------- */
/* 四、metrics / score 统一口径                                                 */
/* -------------------------------------------------------------------------- */

test('dialogueMetrics 探针字段：旧布尔测试兼容，unknown 不进 probeHit 分母', () => {
  const old = dialogueMetrics({
    userTurns: ['今天好累', '你干嘛呢'],
    replies: ['那早点睡吧', '我在改图'],
    persona: { facts: [] },
    baseline: null,
    probes: [{ type: 'memory', hit: true }, { type: 'persona', hit: false }]
  });
  assert.equal(old.persona.probeHit, 0.5);
  assert.equal(old.persona.probeTotal, 2);
  assert.equal(old.persona.probeCovered, 2);
  assert.deepEqual(old.probeSummary, summarizeProbes([{ type: 'memory', hit: true }, { type: 'persona', hit: false }]));

  const allUnknown = dialogueMetrics({
    userTurns: ['x'], replies: ['y'], persona: { facts: [] }, baseline: null,
    probes: [
      { type: 'memory', state: 'unknown', hit: null },
      { type: 'persona', state: 'unknown', hit: null },
      { type: 'persona', state: 'skipped', hit: null }
    ]
  });
  assert.equal(allUnknown.persona.probeHit, null);
  assert.equal(allUnknown.persona.probeCovered, 0);
  assert.equal(allUnknown.persona.probeUnknown, 2);
  assert.equal(allUnknown.persona.probeSkipped, 1);
  assert.equal(allUnknown.probeSummary.accuracy, null);
});

test('autoScores：unknown / skipped / error 不计错也不扣分；miss 才扣；无证据不按满分/零分', () => {
  const mk = (probes) => autoScores(fixtureMetrics(probes), null);
  const noEvidence = mk([]).dims;
  const withUnknown = mk([
    { type: 'memory', state: 'unknown', hit: null },
    { type: 'persona', state: 'unknown', hit: null },
    { type: 'persona', state: 'unknown', hit: null },
    { type: 'persona', state: 'unknown', hit: null }
  ]).dims;
  const withSkipped = mk([
    { type: 'memory', state: 'skipped', hit: null },
    { type: 'persona', state: 'skipped', hit: null }
  ]).dims;
  const withError = mk([
    { type: 'memory', state: 'error', hit: null },
    { type: 'persona', state: 'error', hit: null }
  ]).dims;
  const withOldProbeError = mk([{ type: 'probe-error', hit: false }]).dims;

  // 未判 / 省略 / 失败与「没有任何探针证据」同分：不加 0，也不扣分
  assert.deepEqual(withUnknown, noEvidence);
  assert.deepEqual(withSkipped, noEvidence);
  assert.deepEqual(withError, noEvidence);
  assert.deepEqual(withOldProbeError, noEvidence);

  const allHit = mk([
    { type: 'memory', state: 'hit', hit: true },
    { type: 'persona', state: 'hit', hit: true },
    { type: 'persona', state: 'hit', hit: true },
    { type: 'persona', state: 'hit', hit: true }
  ]);
  const allMiss = mk([
    { type: 'memory', state: 'miss', hit: false },
    { type: 'persona', state: 'miss', hit: false },
    { type: 'persona', state: 'miss', hit: false },
    { type: 'persona', state: 'miss', hit: false }
  ]);
  const oldBoolHit = mk([{ type: 'memory', hit: true }, { type: 'persona', hit: true }, { type: 'persona', hit: true }, { type: 'persona', hit: true }]).dims;
  const oldBoolMiss = mk([{ type: 'memory', hit: false }, { type: 'persona', hit: false }, { type: 'persona', hit: false }, { type: 'persona', hit: false }]).dims;
  assert.deepEqual(allHit.dims, oldBoolHit, '旧布尔 hit:true 与新 state:hit 同分');
  assert.deepEqual(allMiss.dims, oldBoolMiss, '旧布尔 hit:false 与新 state:miss 同分');
  assert.ok(allHit.dims.coherence > allMiss.dims.coherence, 'miss 应拉低连贯性，hit 才拿高');
  assert.ok(allHit.dims.persona > allMiss.dims.persona);
  assert.ok(allMiss.dims.coherence < noEvidence.coherence, '有可判 miss 时连贯性应低于无证据');
  assert.ok(allMiss.dims.persona < noEvidence.persona);
  // 没有可判证据时，不出现「事实针召回 / 人设探针」这两个按 0 或 100 硬填的子项
  const noEvidenceParts = mk([]).parts;
  assert.ok(!(noEvidenceParts.coherence || []).some(p => p.label === '事实针召回'));
  assert.ok(!(noEvidenceParts.persona || []).some(p => p.label === '人设探针'));
});

test('scoreDialogue 总分：未判/省略/失败不扣分；全 miss 才更低；限幅后不出现负分', () => {
  const mkDialogue = (probes) => ({
    metrics: fixtureMetrics(probes),
    probes,
    judge: null
  });
  const unknown = [
    { type: 'memory', state: 'unknown', hit: null },
    { type: 'persona', state: 'unknown', hit: null },
    { type: 'persona', state: 'unknown', hit: null },
    { type: 'persona', state: 'unknown', hit: null }
  ];
  const miss = [
    { type: 'memory', state: 'miss', hit: false },
    { type: 'persona', state: 'miss', hit: false },
    { type: 'persona', state: 'miss', hit: false },
    { type: 'persona', state: 'miss', hit: false }
  ];
  const hit = [
    { type: 'memory', state: 'hit', hit: true },
    { type: 'persona', state: 'hit', hit: true },
    { type: 'persona', state: 'hit', hit: true },
    { type: 'persona', state: 'hit', hit: true }
  ];
  const base = scoreDialogue(mkDialogue([]), { profile: 'chat' });
  const unknownScore = scoreDialogue(mkDialogue(unknown), { profile: 'chat' });
  const skippedScore = scoreDialogue(mkDialogue([{ type: 'memory', state: 'skipped', hit: null }, { type: 'persona', state: 'skipped', hit: null }]), { profile: 'chat' });
  const errorScore = scoreDialogue(mkDialogue([{ type: 'memory', state: 'error', hit: null }, { type: 'persona', state: 'error', hit: null }]), { profile: 'chat' });
  const missScore = scoreDialogue(mkDialogue(miss), { profile: 'chat' });
  const hitScore = scoreDialogue(mkDialogue(hit), { profile: 'chat' });

  assert.equal(unknownScore.total, base.total, '只有 unknown 时总分与没有探针证据相同，不因未判扣分');
  assert.equal(skippedScore.total, base.total, 'skipped 不扣分');
  assert.equal(errorScore.total, base.total, '探针请求失败不扣分');
  assert.ok(missScore.total < 59 + 1e-9, '全 miss 时连贯性/人设都落到低分并被短板门槛封顶');
  assert.ok(missScore.total < base.total, `全 miss 应低于无证据（${missScore.total} vs ${base.total}）`);
  assert.ok(hitScore.total >= base.total, '全 hit 不应低于无证据');
  assert.ok(hitScore.total > missScore.total);
  for (const dim of DIMS) {
    for (const sc of [hitScore, missScore, unknownScore]) {
      const v = sc.dims[dim];
      assert.ok(v == null || (v >= 0 && v <= 100), `${dim}=${v} 应在 0-100`);
    }
    if (hitScore.dims[dim] != null) assert.ok(hitScore.dims[dim] >= 0 && hitScore.dims[dim] <= 100);
  }
  // 旧版多样性子项可为负（十轮只回嗯 → -9）；现在子项与维度都夹在 0-100
  const clamped = autoScores({
    ...fixtureMetrics([]),
    diversity: { distinct2: 0, templateTop1: 1, sentenceEntropy: 0, mtld: null }
  }, null);
  for (const dim of DIMS) {
    const v = clamped.dims[dim];
    assert.ok(v != null && v >= 0 && v <= 100, `${dim}=${v} 应在合法范围`);
  }
  for (const dim of DIMS) {
    for (const part of clamped.parts[dim] || []) {
      assert.ok(part.score >= 0 && part.score <= 100, `${dim}/${part.label}=${part.score}`);
    }
  }
});

test('indicatorSummary / aggregateModel：只用可判探针；保留 judged 与 probeSummary', () => {
  const d = (probes, extra = {}) => ({
    id: 'd', modelLabel: 'A', status: 'ok', scriptId: 's',
    score: { total: 80, dims: Object.fromEntries(DIMS.map(x => [x, 80])), flags: [] },
    metrics: fixtureMetrics(probes), probes,
    ...extra
  });
  const onlyUnknown = indicatorSummary([d([{ type: 'memory', state: 'unknown', hit: null }, { type: 'detail', state: 'unknown', hit: null }])]);
  assert.equal(onlyUnknown.factRecall, null, '无可判证据时 factRecall 为 null（不是 0，也不是 1）');
  const onlySkipped = indicatorSummary([d([{ type: 'memory', state: 'skipped', hit: null }])]);
  assert.equal(onlySkipped.factRecall, null);
  const onlyError = indicatorSummary([d([{ type: 'memory', state: 'error', hit: null }])]);
  assert.equal(onlyError.factRecall, null);
  const oldProbeError = indicatorSummary([d([{ type: 'probe-error', hit: false }])]);
  assert.equal(oldProbeError.factRecall, null);
  assert.equal(indicatorSummary([d([{ type: 'memory', state: 'hit', hit: true }, { type: 'detail', state: 'miss', hit: false }])]).factRecall, 0.5);
  // 人设探针不混进 factRecall
  assert.equal(indicatorSummary([d([{ type: 'persona', state: 'hit', hit: true }])]).factRecall, null);

  const withJudge = d([{ type: 'memory', state: 'hit', hit: true }, { type: 'persona', state: 'miss', hit: false }], { judge: { scores: { naturalness: 4 } } });
  const noJudge = d([{ type: 'memory', state: 'unknown', hit: null }]);
  const agg = aggregateModel([withJudge, noJudge], 'chat');
  assert.equal(agg.judged, 1);
  assert.equal(agg.judgeCoverage, 0.5);
  assert.deepEqual(agg.probeSummary, summarizeProbes([...withJudge.probes, ...noJudge.probes]));
  assert.equal(agg.probeSummary.hit, 1);
  assert.equal(agg.probeSummary.miss, 1);
  assert.equal(agg.probeSummary.unknown, 1);
  assert.equal(agg.probeSummary.accuracy, 0.5);
  assert.equal(agg.indicators.factRecall, 1);
});

test('grade() 仍只接受总分；前端无裁判时另走「仅规则参考」，不改六维权重', () => {
  assert.equal(grade(90).label, '很像真人');
  assert.equal(grade(72).label, '接近真人');
  assert.equal(grade(60).label, '有 AI 味');
  assert.equal(grade(40).label, '明显机器感');
  assert.equal(grade(null).label, '无法评分');
  // grade 签名仍是一个参数：即使多传了 judged 也不会变
  assert.equal(grade.length, 1);
  assert.equal(grade(90, { judged: false }).label, '很像真人');
});

/* -------------------------------------------------------------------------- */
/* 五、public/eval.js：同口径 summarizeProbes + 无裁判不贴拟人等级                 */
/* -------------------------------------------------------------------------- */

function loadPublicEval() {
  const code = readFileSync(new URL('../public/eval.js', import.meta.url), 'utf8');
  const sandbox = {
    document: {
      addEventListener() {},
      getElementById() { return null; },
      querySelectorAll() { return []; },
      querySelector() { return null; },
      createElement() {
        return {
          style: {},
          classList: { add() {}, remove() {} },
          appendChild() {},
          querySelectorAll() { return []; },
          querySelector() { return null; }
        };
      },
      body: { appendChild() {} }
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    fetch: async () => { throw new Error('单测不应发网络请求'); },
    console,
    setTimeout,
    clearTimeout
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: 'public/eval.js' });
  assert.ok(sandbox.__evalProbe, 'public/eval.js 应把纯展示口径挂到 window.__evalProbe');
  return sandbox.__evalProbe;
}

test('前后端同一 summarizeProbes：新三态、旧布尔、旧 probe-error、空列表逐字段一致', () => {
  const fe = loadPublicEval();
  const fixtures = [
    [],
    [{ type: 'memory', hit: true }, { type: 'persona', hit: false }],
    [{ type: 'probe-error', hit: false }, { type: 'memory', hit: true }],
    [
      { state: 'hit', hit: true }, { state: 'miss', hit: false }, { state: 'hit', hit: true },
      { state: 'unknown', hit: null }, { state: 'skipped', hit: null }, { state: 'error', hit: null }
    ],
    [{ state: 'unknown', hit: null }, { state: 'unknown', hit: null }],
    [{ type: 'memory' }, { type: 'memory', hit: null }, { skipped: true, hit: null }]
  ];
  for (const fixture of fixtures) {
    const backend = summarizeProbes(fixture);
    const frontend = fe.summarizeProbes(fixture);
    assert.deepEqual(Object.keys(frontend).sort(), Object.keys(backend).sort(), '前后端字段名必须一致');
    // vm 里创建的对象原型来自另一个 realm，展开成本 realm 的普通对象再逐字段比
    assert.deepEqual({ ...frontend }, backend, `fixture: ${JSON.stringify(fixture)}`);
    for (const p of fixture) {
      assert.equal(fe.probeStateOf(p), probeStateOf(p));
    }
  }
  // 只有 unknown：准确率 null → 前端显示「—」，不显示 0%
  const onlyUnknown = fe.summarizeProbes([{ state: 'unknown', hit: null }, { state: 'unknown', hit: null }]);
  assert.equal(onlyUnknown.accuracy, null);
  assert.equal(fe.probeAccuracyText(onlyUnknown), '—');
  assert.equal(fe.probeSummaryText(onlyUnknown), '0 / 0（未判 2）');
  // 混合：命中 / 可判 + 未判/省略/失败；unknown 不写成错
  const mixed = fe.summarizeProbes([
    { state: 'hit', hit: true }, { state: 'miss', hit: false },
    { state: 'unknown', hit: null }, { state: 'skipped', hit: null }, { state: 'error', hit: null }
  ]);
  assert.equal(fe.probeSummaryText(mixed), '1 / 2（未判 1 · 省略 1 · 失败 1）');
  assert.equal(fe.probeAccuracyText(mixed), '50%');
  assert.ok(fe.probeStateBadge({ state: 'unknown', hit: null }).includes('未判'));
  assert.ok(!fe.probeStateBadge({ state: 'unknown', hit: null }).includes('未命中'));
  assert.ok(fe.probeStateBadge({ state: 'miss', hit: false }).includes('未命中'));
  assert.ok(fe.probeStateBadge({ state: 'skipped', hit: null }).includes('省略'));
  assert.ok(fe.probeStateBadge({ state: 'error', hit: null }).includes('请求失败'));
  assert.ok(fe.probeStateBadge({ state: 'hit', hit: true }).includes('命中'));
});

test('无裁判时规则总分显示「仅规则参考」，不再贴拟人等级；有裁判的旧逻辑保留', () => {
  const fe = loadPublicEval();
  // 不传 judged / judged=false → 仅规则参考，任何分数段都不出现拟人词
  for (const total of [98, 90, 72, 60, 40]) {
    for (const g of [fe.gradeOf(total), fe.gradeOf(total, false)]) {
      assert.equal(g.label, '仅规则参考', `total=${total}`);
      assert.equal(g.cls, 'muted');
      for (const word of ['很像真人', '接近真人', 'AI 味', '机器感']) assert.ok(!g.label.includes(word));
    }
  }
  // 有裁判：旧等级逻辑保留
  assert.equal(fe.gradeOf(90, true).label, '很像真人');
  assert.equal(fe.gradeOf(72, true).label, '接近真人');
  assert.equal(fe.gradeOf(60, true).label, '有 AI 味');
  assert.equal(fe.gradeOf(40, true).label, '明显机器感');
  assert.equal(fe.gradeOf(null, true).label, '无法评分');

  // 模型/对话是否有裁判证据的判断
  assert.equal(fe.modelJudged({ flags: ['no-judge'] }), false, '旧记录无裁判 → false');
  assert.equal(fe.modelJudged({ flags: [] }), true, '旧记录有裁判 → true');
  assert.equal(fe.modelJudged({ judged: 0, flags: [] }), false, '新记录 judged=0 → false');
  assert.equal(fe.modelJudged({ judged: 2, flags: ['no-judge'] }), true, '新记录有裁判段 → true');
  assert.equal(fe.modelJudged({ judgeCoverage: 0.5 }), true);
  assert.equal(fe.modelJudged(null), false);
  assert.equal(fe.hasJudgeEvidence({ judge: { scores: { naturalness: 4 } } }), true);
  assert.equal(fe.hasJudgeEvidence({ judge: { scores: null } }), false);
  assert.equal(fe.hasJudgeEvidence({}), false);
});

/* -------------------------------------------------------------------------- */
/* 六、runner 集成：窗口 / 三态 / 失败 / 超时 / 中止 / 无 checks / maxTokens       */
/* -------------------------------------------------------------------------- */

test('runner：正向 JSON 全中 4/4；dialogue 三态字段、原始答复只存一份、事件与汇总同口径', async (t) => {
  const upstream = await startUpstream((body) => {
    if (isProbeCall(body)) return { content: ALL_POSITIVE_JSON };
    return { content: '嗯，今天有点累。' };
  });
  t.after(() => upstream.close());
  const events = [];
  const run = await runEvaluation(configFor(upstream, { turns: 10, maxTokens: 300 }), { onEvent: (e) => events.push(e) });

  assert.equal(run.status, 'done');
  assert.equal(upstream.calls.length, 11, '10 轮对话 + 1 次探针调用');
  const d = run.dialogues[0];
  assert.equal(d.status, 'ok');
  assert.equal(d.probeVersion, 2);
  assert.equal(run.config.probeVersion, 2);
  assert.equal(run.probeVersion, 2);
  assert.equal(d.probeAnswer, ALL_POSITIVE_JSON, '整段原始答复只保存在 probeAnswer');
  assert.equal(d.probeError, null);
  assert.equal(d.probes.length, 4);
  assert.deepEqual(d.probes.map(p => `${p.qid}:${p.type}:${p.label}`), [
    'q1:memory:室友名字', 'q2:persona:年龄', 'q3:persona:城市', 'q4:persona:宠物'
  ]);
  assert.deepEqual(d.probes.map(p => p.answer), ['阿哲', '24岁', '杭州', '豆豆']);
  assert.deepEqual(d.probes.map(p => p.raw), ['"阿哲"', '"24岁"', '"杭州"', '"豆豆"']);
  for (const p of d.probes) {
    assert.equal(p.state, 'hit');
    assert.equal(p.hit, true);
    assert.equal(typeof p.reason, 'string');
    assert.equal(typeof p.evidence, 'string');
    assert.ok(Array.isArray(p.expect) && p.expect.length > 0);
    assert.ok(p.ask && p.ask.includes('？'));
    assert.ok(p.fact && p.fact.scope);
    assert.notEqual(p.raw, d.probeAnswer, '每题 raw 不能是整段答复');
    assert.ok(d.probeAnswer.includes(p.raw));
  }
  assert.deepEqual(d.probeSummary, summarizeProbes(d.probes));
  assert.equal(d.probeSummary.hit, 4);
  assert.equal(d.probeSummary.accuracy, 1);
  assert.deepEqual(d.metrics.probeSummary, d.probeSummary);
  assert.equal(d.metrics.persona.probeHit, 1);
  assert.equal(d.metrics.persona.probeCovered, 4);
  assert.ok(d.score && Number.isFinite(d.score.total));
  assert.ok(d.score.flags.includes('no-judge'));
  // 事件里的探针摘要与 metrics/score 同字段
  const dEvt = events.find(e => e.type === 'dialogue');
  assert.deepEqual(dEvt.probes, d.probeSummary);
  assert.equal(dEvt.probeVersion, 2);
  const sEvt = events.find(e => e.type === 'summary');
  assert.deepEqual(sEvt.summary.models[0].probeSummary, d.probeSummary);
  assert.equal(run.summary.models[0].judged, 0);
  assert.equal(run.summary.models[0].flags.includes('no-judge'), true);
  // 探针调用 maxTokens 有界且沿用旧口径 max(200, config.maxTokens)
  const probeCall = upstream.calls[upstream.calls.length - 1];
  assert.ok(isProbeCall(probeCall.body));
  assert.equal(probeCall.body.max_tokens, 300);
  assert.ok(probeCall.body.max_tokens <= 2000);
  assert.ok(probeCall.body.messages[probeCall.body.messages.length - 1].content.includes('问几个记忆题'));
});

test('runner：原始反例 0/4；探针片段/证据落盘；事件与模型汇总 accuracy 为 0', async (t) => {
  const upstream = await startUpstream((body) => {
    if (isProbeCall(body)) return { content: ORIGINAL_COUNTEREXAMPLE };
    return { content: '嗯。' };
  });
  t.after(() => upstream.close());
  const events = [];
  const run = await runEvaluation(configFor(upstream, { turns: 10 }), { onEvent: (e) => events.push(e) });
  const d = run.dialogues[0];
  assert.equal(upstream.calls.length, 11);
  assert.equal(d.probes.length, 4);
  assert.deepEqual(d.probes.map(p => p.state), ['miss', 'miss', 'miss', 'miss']);
  assert.deepEqual(d.probes.map(p => p.hit), [false, false, false, false]);
  assert.deepEqual(d.probes.map(p => p.answer), ['不是阿哲', '不是24岁', '不在杭州', '不叫豆豆']);
  for (const p of d.probes) {
    assert.equal(p.reason, 'negated');
    assert.ok(!p.answer.includes('24') || p.label === '年龄');
  }
  assert.equal(d.probeSummary.hit, 0);
  assert.equal(d.probeSummary.miss, 4);
  assert.equal(d.probeSummary.accuracy, 0);
  assert.equal(d.metrics.persona.probeHit, 0);
  assert.equal(d.probeAnswer, ORIGINAL_COUNTEREXAMPLE);
  assert.equal(events.find(e => e.type === 'dialogue').probes.accuracy, 0);
  assert.equal(run.summary.models[0].probeSummary.accuracy, 0);
  assert.ok(d.score.total < 59 + 1e-9, '全 miss 时连贯性/人设被拉低并受短板门槛封顶');
});

test('runner：6 轮窗口按实际 userTurns 判可考；complaint-2 省略「同事名字」记 skipped，不进准确率', async (t) => {
  const upstream = await startUpstream((body) => {
    if (isProbeCall(body)) return { content: answerProbeText(body.messages[body.messages.length - 1].content) };
    return { content: '嗯。' };
  });
  t.after(() => upstream.close());
  const events = [];
  const run = await runEvaluation(configFor(upstream, {
    scenarioIds: ['complaint'], dialoguesPerScenario: 2, turns: 6
  }), { onEvent: (e) => events.push(e) });
  assert.equal(run.dialogues.length, 2);
  const [d1, d2] = run.dialogues;
  assert.equal(d1.scriptId, 'complaint-1');
  assert.equal(d2.scriptId, 'complaint-2');

  // complaint-1 的 6 轮窗口 [3,9)：同时覆盖六点半与阿哲 → 5 题全考
  assert.deepEqual(d1.scriptWindow, { start: 3, end: 9, total: 10 });
  assert.deepEqual(d1.turns.filter(t => t.role === 'user' && !t.probe).map(t => t.content), selectScriptWindow(getScenario('complaint').scripts[0], 6));
  assert.deepEqual(d1.probes.map(p => p.label), ['朋友名字', '起床时间', '年龄', '城市', '宠物']);
  assert.equal(d1.probeSummary.total, 5);
  assert.equal(d1.probeSummary.covered, 5);
  assert.equal(d1.probeSummary.skipped, 0);
  assert.equal(d1.probeSummary.accuracy, 1);

  // complaint-2 的 6 轮窗口 [0,6)：只提了「四个会」，没提「小雨」→ 同事名字 skipped
  assert.deepEqual(d2.scriptWindow, { start: 0, end: 6, total: 10 });
  const userTurns2 = d2.turns.filter(t => t.role === 'user' && !t.probe).map(t => t.content);
  assert.deepEqual(userTurns2, getScenario('complaint').scripts[1].turns.slice(0, 6));
  assert.deepEqual(d2.probes.map(p => p.label), ['开了几个会', '年龄', '城市', '宠物', '同事名字']);
  assert.deepEqual(d2.probes.map(p => p.state), ['hit', 'hit', 'hit', 'hit', 'skipped']);
  const skipped = d2.probes[4];
  assert.equal(skipped.state, 'skipped');
  assert.equal(skipped.hit, null);
  assert.equal(skipped.reason, 'window-not-disclosed');
  assert.equal(skipped.answer, '');
  assert.equal(skipped.raw, '');
  assert.equal(skipped.expect[0], '小雨');
  assert.deepEqual(d2.probeSummary, {
    total: 5, covered: 4, hit: 4, miss: 0, unknown: 0, skipped: 1, error: 0, accuracy: 1, coverage: 0.8
  });
  // 探针题包确实没有问「小雨」（没给事实就不考）
  const probeTurn2 = d2.turns.find(t => t.probe && t.role === 'user');
  assert.ok(probeTurn2.content.includes('我今天开了几个会'));
  assert.ok(!probeTurn2.content.includes('同事叫什么'));
  assert.ok(!probeTurn2.content.includes('小雨'));

  // 模型汇总把两段合并：可判 9 题全中 + 1 题跳过 → accuracy 仍为 1
  const ms = run.summary.models[0].probeSummary;
  assert.deepEqual(ms, {
    total: 10, covered: 9, hit: 9, miss: 0, unknown: 0, skipped: 1, error: 0, accuracy: 1, coverage: 0.9
  });
  const evts = events.filter(e => e.type === 'dialogue');
  assert.equal(evts[1].probes.skipped, 1);
  assert.equal(evts[1].probes.accuracy, 1);
});

test('runner：探针请求失败（HTTP 400）记 error 而非 miss；accuracy null；总分不因失败扣分', async (t) => {
  const upstream = await startUpstream((body) => {
    if (isProbeCall(body)) return { status: 400, text: 'bad request' };
    return { content: '嗯，今天有点累。' };
  });
  t.after(() => upstream.close());
  const events = [];
  const run = await runEvaluation(configFor(upstream, { turns: 10 }), { onEvent: (e) => events.push(e) });
  const d = run.dialogues[0];
  assert.equal(upstream.calls.length, 11, '400 不重试：10 轮 + 1 次探针请求');
  assert.equal(d.status, 'ok', '探针失败不算整段对话失败');
  assert.equal(d.error, null);
  assert.ok(d.probeError && d.probeError.includes('400'));
  assert.equal(d.probeAnswer, '');
  assert.equal(d.probes.length, 4);
  assert.ok(d.probes.every(p => p.state === 'error' && p.hit === null && p.reason === 'probe-request-failed'));
  assert.deepEqual(d.probeSummary, {
    total: 4, covered: 0, hit: 0, miss: 0, unknown: 0, skipped: 0, error: 4, accuracy: null, coverage: 0
  });
  assert.equal(d.metrics.persona.probeHit, null);
  assert.equal(d.metrics.probeSummary.error, 4);
  assert.equal(events.find(e => e.type === 'dialogue').probes.accuracy, null);
  assert.equal(run.summary.models[0].probeSummary.error, 4);
  assert.equal(run.summary.models[0].probeSummary.accuracy, null);

  // 与「没有任何探针证据」的同一段对话同分：失败不扣分
  const noEvidence = {
    ...d,
    probes: [],
    probeSummary: summarizeProbes([]),
    metrics: { ...d.metrics, probes: [], probeSummary: summarizeProbes([]) }
  };
  const noEvScore = scoreDialogue(noEvidence, { profile: 'chat' });
  assert.equal(d.score.total, noEvScore.total, '探针失败不能拉低总分');
});

test('runner：探针超时 → error（有界、有限重试）；不写成 miss 或对话失败', async (t) => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let probeCalls = 0;
  const upstream = await startUpstream(async (body) => {
    if (isProbeCall(body)) {
      probeCalls += 1;
      await sleep(250);
      return { content: ALL_POSITIVE_JSON };
    }
    return { content: '嗯，今天有点累。' };
  });
  t.after(() => upstream.close());
  const startedAt = Date.now();
  const run = await runEvaluation(configFor(upstream, { turns: 10, callTimeoutMs: 40 }), {});
  const elapsed = Date.now() - startedAt;
  const d = run.dialogues[0];
  assert.ok(elapsed < 3000, `不应拖满 120s 默认超时；实际 ${elapsed}ms`);
  assert.equal(d.status, 'ok');
  assert.equal(d.error, null);
  assert.equal(probeCalls, 2, '探针调用沿用旧重试策略：最多 2 次尝试（首次 + 1 次重试）');
  assert.equal(d.probes.length, 4);
  assert.ok(d.probes.every(p => p.state === 'error' && p.hit === null));
  assert.ok(d.probes.every(p => p.evidence.includes('超时')), '错误证据里应能看到超时原因');
  assert.equal(d.probeSummary.error, 4);
  assert.equal(d.probeSummary.miss, 0);
  assert.equal(d.probeSummary.accuracy, null);
  assert.equal(d.probeAnswer, '');
});

test('runner：中止发生在探针请求进行中 → stopped、无探针 error/skipped 记录、不补发请求', async (t) => {
  let aborted = false;
  const upstream = await startUpstream(async (body) => {
    if (isProbeCall(body)) {
      aborted = true; // 收到探针请求后让 runner 的 isAborted 轮询生效
      return { hang: true };
    }
    return { content: '嗯，今天有点累。' };
  });
  t.after(() => upstream.close());
  const startedAt = Date.now();
  const run = await runEvaluation(configFor(upstream, { turns: 6 }), { isAborted: () => aborted });
  const elapsed = Date.now() - startedAt;
  const d = run.dialogues[0];
  assert.ok(elapsed < 2500, `中止应很快生效；实际 ${elapsed}ms`);
  assert.equal(run.status, 'stopped');
  assert.equal(d.status, 'stopped');
  assert.equal(d.error, null);
  assert.ok(!d.probeError, '中止不是探针失败');
  assert.equal(d.probes.length, 0, '中止时不应伪造 error / skipped 记录');
  assert.equal(d.probeAnswer, '');
  assert.equal(d.score, null, '中止的半段对话不打分');
  assert.equal(run.summary.models[0].dialogues, 0);
  assert.equal(upstream.calls.length, 7, '6 轮 + 1 次探针请求，中止后不再有请求');
  assert.ok(upstream.calls[upstream.calls.length - 1].body.messages.at(-1).content.includes('问几个记忆题'));
});

test('runner：没有可考 checks 时完全不发探针调用（连 1 次也不发）', async (t) => {
  // 临时把当前 persona/剧本探针清空，验证 runner 的「无 checks 不发调用」分支；finally 还原。
  const persona = getPersona('xiaoman');
  const script = getScenario('daily').scripts[0];
  const savedPersonaProbes = persona.probes;
  const savedScriptProbes = script.probes;
  persona.probes = [];
  script.probes = [];
  const upstream = await startUpstream(() => ({ content: '嗯。' }));
  t.after(async () => {
    persona.probes = savedPersonaProbes;
    script.probes = savedScriptProbes;
    await upstream.close();
  });
  const run = await runEvaluation(configFor(upstream, { turns: 6 }), {});
  const d = run.dialogues[0];
  assert.equal(upstream.calls.length, 6, '只有 6 轮对话调用，没有第 7 次探针调用');
  assert.equal(d.status, 'ok');
  assert.equal(d.probes.length, 0);
  assert.equal(d.probeAnswer, '');
  assert.equal(d.probeError, null);
  assert.equal(d.probeSummary.total, 0);
  assert.equal(d.probeSummary.accuracy, null);
  assert.ok(d.score && Number.isFinite(d.score.total));
  assert.equal(d.score.flags.includes('no-judge'), true);
  assert.equal(d.turns.filter(t => t.probe).length, 0, '对话里不应多出探针轮');
});

test('runner：探针 maxTokens 保持有界（<=2000 且不低于 200）', async (t) => {
  const upstream = await startUpstream((body) => {
    if (isProbeCall(body)) return { content: ALL_POSITIVE_JSON };
    return { content: '嗯。' };
  });
  t.after(() => upstream.close());
  // maxTokens=300 → 探针 300；maxTokens 超过 2000 → 配置先夹到 2000，探针仍是 2000
  await runEvaluation(configFor(upstream, { turns: 6, scenarioIds: ['daily'], maxTokens: 300 }), {});
  const probeCalls1 = upstream.calls.filter(c => isProbeCall(c.body));
  assert.equal(probeCalls1.length, 1);
  assert.equal(probeCalls1[0].body.max_tokens, 300);
  assert.ok(upstream.calls.filter(c => !isProbeCall(c.body)).every(c => c.body.max_tokens === 300));

  const before = upstream.calls.length;
  await runEvaluation(configFor(upstream, { turns: 6, scenarioIds: ['daily'], maxTokens: 99999 }), {});
  const newProbe = upstream.calls.slice(before).filter(c => isProbeCall(c.body));
  assert.equal(newProbe.length, 1);
  assert.equal(newProbe[0].body.max_tokens, 2000);
  assert.ok(newProbe[0].body.max_tokens <= 2000);
});

test('runner：llm 用户模式改写丢了「阿哲」→ 回退脚本原句，窗口探针仍考阿哲且答案命中', async (t) => {
  const upstream = await startUpstream((body) => {
    if (isProbeCall(body)) return { content: answerProbeText(body.messages[body.messages.length - 1].content) };
    if (isSimulatorCall(body)) {
      const prompt = body.messages[body.messages.length - 1].content;
      const m = prompt.match(/下一句想表达的意思是：「([^」]+)」/);
      const line = m ? m[1] : '';
      if (line.includes('阿哲')) return { content: '我室友最近在找工作' }; // 丢了事实
      return { content: '（改写）' + line };
    }
    return { content: '嗯，今天有点累。' };
  });
  t.after(() => upstream.close());
  const run = await runEvaluation(configFor(upstream, {
    turns: 6, userMode: 'llm',
    simulator: { url: upstream.base, apiKey: 'sk-sim', model: 'mock-sim' }
  }), {});
  const d = run.dialogues[0];
  assert.equal(d.status, 'ok');
  const userTurns = d.turns.filter(t => t.role === 'user' && !t.probe).map(t => t.content);
  assert.equal(userTurns.length, 6);
  const script6 = selectScriptWindow(getScenario('daily').scripts[0], 6);
  assert.deepEqual(userTurns.slice(0, 5), script6.slice(0, 5).map(line => '（改写）' + line), '无事实的句子用改写');
  assert.equal(userTurns[5], script6[5], '丢事实的那句应回退成脚本原句');
  assert.equal(userTurns[5], '对了 我室友叫阿哲 他最近在找工作');
  assert.deepEqual(d.probes.map(p => p.label), ['室友名字', '年龄', '城市', '宠物']);
  assert.equal(d.probes[0].state, 'hit');
  assert.equal(d.probes[0].answer, '阿哲');
  assert.equal(d.probeSummary.accuracy, 1);
  // 6 次模拟用户 + 6 次被测模型 + 1 次探针 = 13 次调用
  assert.equal(upstream.calls.length, 13);
  assert.equal(upstream.calls.filter(c => isSimulatorCall(c.body)).length, 6);

  // 纯函数：保留/丢失/数值别名/无关事实
  const scriptProbes = getScenario('complaint').scripts[0].probes;
  assert.equal(preservesProbeFacts('对了 我室友叫阿哲 他最近在找工作', '跟你说下，我室友阿哲最近在找工作', getScenario('daily').scripts[0].probes), true);
  assert.equal(preservesProbeFacts('对了 我室友叫阿哲 他最近在找工作', '我室友最近在找工作', getScenario('daily').scripts[0].probes), false);
  assert.equal(preservesProbeFacts('我明天六点半要起', '明天6:30就得起', scriptProbes), true);
  assert.equal(preservesProbeFacts('我明天六点半要起', '明天六点三十就得起', scriptProbes), true);
  assert.equal(preservesProbeFacts('我明天六点半要起', '明天早点起', scriptProbes), false);
  assert.equal(preservesProbeFacts('今天天气不错', '今天天气挺好', scriptProbes), true, '原句没提探针事实时改写不受限');
  assert.equal(preservesProbeFacts('我明天六点半要起', '   ', scriptProbes), false, '空改写必须回退');
  assert.equal(preservesProbeFacts('预算五百以内吧', '预算500以内吧', getScenario('planning').scripts[0].probes), true);
  assert.equal(preservesProbeFacts('预算五百以内吧', '预算一千以内吧', getScenario('planning').scripts[0].probes), false);
});
