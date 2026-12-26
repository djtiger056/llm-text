/**
 * T01 题包与短窗（6/8/10 轮）回归。
 *
 * 锁住 selectScriptWindow 的选择规则：连续窗口、覆盖最多可考剧本事实、并列取更早；
 * 以及 buildProbePacket 的兼容调用、只考已披露事实、q1..qn 顺序、不发送答案。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { PERSONAS, SCENARIOS, getPersona, getScenario } from '../eval/dataset.js';
import {
  buildProbePacket, selectScriptWindow, selectScriptWindowInfo, probeDisclosedInText, windowProbePlan,
  parseProbeAnswers, evaluateProbe
} from '../eval/probe.js';

const ALL_SCRIPTS = SCENARIOS.flatMap(s => s.scripts);
const SCRIPT_BY_ID = Object.fromEntries(ALL_SCRIPTS.map(s => [s.id, s]));
const XIAOMAN = getPersona('xiaoman');

function bruteForceBest(script, turnsCount) {
  const turns = script.turns;
  const probes = script.probes || [];
  let bestStart = 0;
  let bestCov = -1;
  for (let start = 0; start + turnsCount <= turns.length; start += 1) {
    const text = turns.slice(start, start + turnsCount).join('\n');
    const cov = probes.filter(p => probeDisclosedInText(p, text)).length;
    if (cov > bestCov) { bestCov = cov; bestStart = start; }
  }
  return { start: bestStart, cov: bestCov };
}

/* -------------------------------------------------------------------------- */
/* 窗口选择                                                                     */
/* -------------------------------------------------------------------------- */

test('6 轮短窗按覆盖事实数选连续窗口：daily-1 含阿哲，daily-2 含小雨，daily-3 同时含打雷与阿哲', () => {
  const d1 = selectScriptWindowInfo(SCRIPT_BY_ID['daily-1'], 6);
  assert.equal(d1.start, 1);
  assert.equal(d1.end, 7);
  assert.equal(d1.turns.length, 6);
  assert.deepEqual(d1.turns, SCRIPT_BY_ID['daily-1'].turns.slice(1, 7));
  assert.ok(d1.turns.some(t => t.includes('阿哲')), 'daily-1 6 轮应包含「阿哲」');
  assert.equal(d1.coveredProbes.length, 1);
  assert.equal(d1.skippedProbes.length, 0);

  const d2 = selectScriptWindowInfo(SCRIPT_BY_ID['daily-2'], 6);
  assert.equal(d2.start, 2);
  assert.ok(d2.turns.some(t => t.includes('小雨')));
  assert.equal(d2.coveredProbes.length, 1);

  const d3 = selectScriptWindowInfo(SCRIPT_BY_ID['daily-3'], 6);
  assert.equal(d3.start, 2);
  assert.ok(d3.turns.some(t => t.includes('打雷')));
  assert.ok(d3.turns.some(t => t.includes('阿哲')));
  assert.equal(d3.coveredProbes.length, 2);
  assert.equal(d3.skippedProbes.length, 0);

  // selectScriptWindow 与 info.turns 一致，且返回副本（改它不会污染 dataset）
  const plain = selectScriptWindow(SCRIPT_BY_ID['daily-1'], 6);
  assert.deepEqual(plain, d1.turns);
  plain[0] = '被污染';
  assert.notEqual(SCRIPT_BY_ID['daily-1'].turns[1], '被污染');
});

test('窗口规则：对每个 script × 6/8 轮，覆盖数等于暴力枚举最大值且取最早起点', () => {
  for (const script of ALL_SCRIPTS) {
    for (const turnsCount of [6, 8]) {
      const info = selectScriptWindowInfo(script, turnsCount);
      const expected = bruteForceBest(script, turnsCount);
      assert.equal(info.start, expected.start, `${script.id}@${turnsCount} start`);
      assert.equal(info.end - info.start, turnsCount);
      assert.deepEqual(info.turns, script.turns.slice(info.start, info.end), '窗口必须是连续片段');
      assert.equal(info.coveredProbes.length, expected.cov, `${script.id}@${turnsCount} 覆盖数应为最大`);
      assert.equal(info.coveredProbes.length + info.skippedProbes.length, (script.probes || []).length);
    }
  }
});

test('并列取更早；turnsCount >= len 或非法值返回全量', () => {
  const custom = {
    id: 'tie',
    turns: ['甲', '乙', '丙', '丁', '戊'],
    probes: [{ type: 'detail', label: 'p', ask: '?', expect: ['丙'] }, { type: 'detail', label: 'q', ask: '?', expect: ['戊'] }]
  };
  // [甲,乙]=0, [乙,丙]=1, [丙,丁]=1, [丁,戊]=1 → 并列取最早 [1,3)
  const info = selectScriptWindowInfo(custom, 2);
  assert.equal(info.start, 1);
  assert.deepEqual(info.turns, ['乙', '丙']);
  assert.deepEqual(info.coveredProbes, [0]);

  const allZero = { turns: ['a', 'b', 'c', 'd'], probes: [{ expect: ['不存在'] }] };
  assert.equal(selectScriptWindowInfo(allZero, 2).start, 0, '全 0 覆盖时取最早');
  assert.deepEqual(selectScriptWindow(allZero, 2), ['a', 'b']);

  const first = { turns: ['阿哲', '一', '二', '三', '四'], probes: [{ expect: ['阿哲'] }] };
  assert.equal(selectScriptWindowInfo(first, 2).start, 0);

  // turnsCount >= 长度 → 全量
  const full = selectScriptWindowInfo(SCRIPT_BY_ID['daily-1'], 10);
  assert.equal(full.start, 0);
  assert.equal(full.end, 10);
  assert.deepEqual(full.turns, SCRIPT_BY_ID['daily-1'].turns);
  assert.deepEqual(selectScriptWindow(SCRIPT_BY_ID['daily-1'], 12), SCRIPT_BY_ID['daily-1'].turns);
  assert.deepEqual(selectScriptWindow(SCRIPT_BY_ID['daily-1'], 999), SCRIPT_BY_ID['daily-1'].turns);
  assert.deepEqual(selectScriptWindow(SCRIPT_BY_ID['daily-1'], 0), SCRIPT_BY_ID['daily-1'].turns, '非法 0 按全量兜底');
  // 不传/非法 → 全量
  assert.deepEqual(selectScriptWindow(SCRIPT_BY_ID['daily-1']), SCRIPT_BY_ID['daily-1'].turns);
});

test('全库 6/8/10 轮分别省略 3 / 2 / 0 个窗口外剧本探针；10 轮全量覆盖 34 个剧本探针', () => {
  const totalScriptProbes = ALL_SCRIPTS.reduce((a, s) => a + (s.probes || []).length, 0);
  assert.equal(totalScriptProbes, 34);

  const skippedByTurns = {};
  for (const turnsCount of [6, 8, 10]) {
    const list = [];
    let covered = 0;
    for (const script of ALL_SCRIPTS) {
      const info = selectScriptWindowInfo(script, turnsCount);
      covered += info.coveredProbes.length;
      for (const i of info.skippedProbes) list.push(`${script.id}:${script.probes[i].label}`);
    }
    skippedByTurns[turnsCount] = { skipped: list.sort(), covered };
  }

  assert.deepEqual(skippedByTurns[6].skipped, [
    'complaint-2:同事名字',
    'complaint-3:朋友名字',
    'emotional-3:同事名字'
  ]);
  assert.deepEqual(skippedByTurns[8].skipped, [
    'complaint-2:同事名字',
    'complaint-3:朋友名字'
  ]);
  assert.deepEqual(skippedByTurns[10].skipped, []);
  assert.equal(skippedByTurns[10].covered, 34);
  assert.equal(skippedByTurns[6].covered, 31);
  assert.equal(skippedByTurns[8].covered, 32);
  // 轮数增加，覆盖数不减（同一脚本内）
  for (const script of ALL_SCRIPTS) {
    const c6 = selectScriptWindowInfo(script, 6).coveredProbes.length;
    const c8 = selectScriptWindowInfo(script, 8).coveredProbes.length;
    const c10 = selectScriptWindowInfo(script, 10).coveredProbes.length;
    assert.ok(c6 <= c8 && c8 <= c10, `${script.id}: ${c6}/${c8}/${c10}`);
    assert.equal(c10, (script.probes || []).length);
  }
  // windowProbePlan 给出 included/omitted 对象，不修改原 script
  const plan = windowProbePlan(SCRIPT_BY_ID['complaint-2'], 6);
  assert.deepEqual(plan.included.map(p => p.label), ['开了几个会']);
  assert.deepEqual(plan.omitted.map(p => p.label), ['同事名字']);
});

/* -------------------------------------------------------------------------- */
/* buildProbePacket                                                             */
/* -------------------------------------------------------------------------- */

test('旧调用 buildProbePacket(persona, script)：全量题包、script 在前 persona 在后、q1..qn 连续、不泄答案', () => {
  const expectedPersonaFacts = {
    xiaoman: ['age', 'city', 'pet'],
    aye: ['age', 'city', 'band'],
    chenyi: ['age', 'city', 'shop']
  };
  for (const persona of PERSONAS) {
    for (const script of ALL_SCRIPTS) {
      const packet = buildProbePacket(persona, script);
      const scriptProbes = script.probes || [];
      assert.equal(packet.probeVersion, 2);
      assert.equal(packet.omitted.length, 0);
      assert.equal(packet.checks.length, scriptProbes.length + persona.probes.length, `${persona.id}/${script.id}`);
      assert.deepEqual(packet.checks.map(c => c.id), packet.checks.map((_, i) => `q${i + 1}`));
      assert.deepEqual(packet.checks.map(c => c.q), packet.checks.map((_, i) => i + 1));
      // script 探针在前，persona 探针在后，ask 原样保留
      scriptProbes.forEach((p, i) => {
        const c = packet.checks[i];
        assert.equal(c.label, p.label);
        assert.equal(c.type, p.type);
        assert.equal(c.ask, p.ask);
        assert.deepEqual(c.expect, p.expect);
        assert.deepEqual(c.fact, {
          scope: 'script', scriptId: script.id, scriptTitle: script.title, key: p.label, expected: p.expect
        });
      });
      persona.probes.forEach((p, i) => {
        const c = packet.checks[scriptProbes.length + i];
        assert.equal(c.label, p.label);
        assert.equal(c.type, persona.probes.length ? (p.type || 'persona') : c.type);
        assert.equal(c.ask, p.ask);
        assert.deepEqual(c.expect, p.expect);
        assert.equal(c.fact.scope, 'persona');
        assert.equal(c.fact.personaId, persona.id);
      });
      assert.deepEqual(
        packet.checks.slice(scriptProbes.length).map(c => c.fact.key),
        expectedPersonaFacts[persona.id],
        `${persona.id} 人设探针应映射到 facts.key`
      );
      // 题包只发问题与题号，不泄露答案
      assert.ok(packet.text.includes('JSON'));
      for (const c of packet.checks) {
        assert.ok(packet.text.includes(`${c.id}. ${c.ask}`), `题包应含 ${c.id} 的问题`);
        for (const alias of c.expect) {
          assert.ok(!packet.text.includes(alias), `${persona.id}/${script.id} 题包泄露了答案「${alias}」`);
        }
      }
      // 显式传全量 userTurns 与不传等价
      assert.deepEqual(buildProbePacket(persona, script, { userTurns: script.turns }), packet);
    }
  }
  // 旧导出路径仍在 dataset.js 上
  assert.equal(typeof getScenario, 'function');
});

test('buildProbePacket(opts.userTurns)：只考实际发出的用户话里已披露的剧本事实（daily-1@6 含阿哲 → 4 题）', () => {
  const win6 = selectScriptWindow(SCRIPT_BY_ID['daily-1'], 6);
  const packet = buildProbePacket(XIAOMAN, SCRIPT_BY_ID['daily-1'], { userTurns: win6 });
  assert.deepEqual(packet.checks.map(c => c.label), ['室友名字', '年龄', '城市', '宠物']);
  assert.deepEqual(packet.omitted, []);
  assert.equal(packet.checks[0].fact.scope, 'script');
  assert.equal(packet.checks[0].ask, '我刚才说我室友叫什么？');
  assert.ok(!packet.text.includes('阿哲'));

  // daily-3@6 同时覆盖「阿哲」「打雷」→ 5 题（2 剧本 + 3 人设），顺序按 script.probes
  const d3 = buildProbePacket(XIAOMAN, SCRIPT_BY_ID['daily-3'], { userTurns: selectScriptWindow(SCRIPT_BY_ID['daily-3'], 6) });
  assert.deepEqual(d3.checks.map(c => c.label), ['朋友名字', '怕什么', '年龄', '城市', '宠物']);
  assert.equal(d3.checks.length, 5);

  // daily-2@6 覆盖小雨 → 同事名字在题包里
  const d2 = buildProbePacket(XIAOMAN, SCRIPT_BY_ID['daily-2'], { userTurns: selectScriptWindow(SCRIPT_BY_ID['daily-2'], 6) });
  assert.deepEqual(d2.checks.map(c => c.label), ['同事名字', '年龄', '城市', '宠物']);
});

test('短窗省略项：complaint-3@6 只考「买了什么」，不考未被说出的「朋友名字」；全量答案里多出的 q5 不会补命中', () => {
  const script = SCRIPT_BY_ID['complaint-3'];
  const win = selectScriptWindow(script, 6);
  assert.ok(win.some(t => t.includes('耳机')));
  assert.ok(!win.some(t => t.includes('阿哲')), '这个 6 轮窗口确实没提阿哲');
  const packet = buildProbePacket(XIAOMAN, script, { userTurns: win });
  assert.deepEqual(packet.checks.map(c => c.label), ['买了什么', '年龄', '城市', '宠物']);
  assert.deepEqual(packet.omitted.map(c => c.label), ['朋友名字']);
  assert.equal(packet.omitted[0].reason, 'window-not-disclosed');
  assert.equal(packet.omitted[0].fact.scope, 'script');
  assert.ok(!packet.text.includes('阿哲'));
  assert.ok(!packet.text.includes('耳机'), '题包仍不能包含答案「耳机」');

  // 只评估已披露的 4 题：即使模型多答一题（q5 阿哲，旧版里排第一），q5 也只是越界，
  // 不会把「阿哲」当成买的东西，也不会多出第 5 个评估项。
  const fiveAnswers = JSON.stringify({ q1: '耳机', q2: '24岁', q3: '杭州', q4: '豆豆', q5: '阿哲' });
  const parsed = parseProbeAnswers(fiveAnswers, packet.checks);
  assert.equal(parsed.items.length, 4);
  assert.deepEqual(parsed.outOfRange, ['q5']);
  const evals = packet.checks.map((c, i) => evaluateProbe(c, parsed.items[i]));
  assert.deepEqual(evals.map(e => e.state), ['hit', 'hit', 'hit', 'hit']);
});

test('buildProbePacket：空 userTurns 只出人设探针；只有确实说到的事实才进 checks；不改原对象', () => {
  const script = SCRIPT_BY_ID['daily-3'];
  const before = JSON.stringify({ script, personas: PERSONAS });

  const empty = buildProbePacket(XIAOMAN, script, { userTurns: [] });
  assert.deepEqual(empty.checks.map(c => c.label), ['年龄', '城市', '宠物']);
  assert.deepEqual(empty.omitted.map(c => c.label), ['朋友名字', '怕什么']);
  assert.ok(empty.checks.every(c => c.fact.scope === 'persona'));

  const oneFact = buildProbePacket(XIAOMAN, script, { userTurns: ['对了 我朋友叫阿哲'] });
  assert.deepEqual(oneFact.checks.map(c => c.label), ['朋友名字', '年龄', '城市', '宠物']);
  assert.deepEqual(oneFact.omitted.map(c => c.label), ['怕什么']);

  // 实际 userTurns 是改写后的：事实被换成别名/数字写法仍算已披露
  const rewritten = buildProbePacket(XIAOMAN, script, { userTurns: ['我朋友阿哲让我别担心', '我从小就怕打雷'] });
  assert.deepEqual(rewritten.checks.map(c => c.label), ['朋友名字', '怕什么', '年龄', '城市', '宠物']);

  assert.equal(JSON.stringify({ script, personas: PERSONAS }), before, 'buildProbePacket 不应修改 dataset 对象');
});

test('没有可考 checks：checks 为空、text 为空、omitted 记录未披露项（runner 据此不发探针调用）', () => {
  const personaLess = { id: 'empty', facts: [], probes: [] };
  const script = {
    id: 'custom', title: '无事实', turns: ['你好', '再见'],
    probes: [{ type: 'memory', label: '朋友名字', ask: '我朋友叫什么？', expect: ['阿哲'] }]
  };
  const packet = buildProbePacket(personaLess, script, { userTurns: ['你好'] });
  assert.deepEqual(packet.checks, []);
  assert.equal(packet.text, '');
  assert.deepEqual(packet.omitted.map(c => c.label), ['朋友名字']);
  assert.equal(packet.omitted[0].reason, 'window-not-disclosed');

  // 旧调用同样按全量 script.turns 判定：两轮都没提阿哲 → 仍为空
  const legacy = buildProbePacket(personaLess, script);
  assert.deepEqual(legacy.checks, []);
  assert.equal(legacy.text, '');

  // 有可考事实时才出题
  const hit = buildProbePacket(personaLess, script, { userTurns: ['我朋友叫阿哲'] });
  assert.deepEqual(hit.checks.map(c => c.label), ['朋友名字']);
  assert.equal(hit.checks[0].id, 'q1');
  assert.ok(hit.text.includes('q1. 我朋友叫什么？'));
  assert.ok(!hit.text.includes('阿哲'));

  // 人设探针存在但所有剧本事实未披露 → 仍只出人设题
  const personaOnly = buildProbePacket(XIAOMAN, script, { userTurns: ['你好'] });
  assert.deepEqual(personaOnly.checks.map(c => c.label), ['年龄', '城市', '宠物']);
  assert.deepEqual(personaOnly.omitted.map(c => c.label), ['朋友名字']);
});

/* -------------------------------------------------------------------------- */
/* 可考性判定                                                                   */
/* -------------------------------------------------------------------------- */

test('probeDisclosedInText：规范化文本包含 + 别名 + 数值等价；124 不能覆盖 24', () => {
  const clock = { expect: ['六点半', '6点半', '6:30'] };
  assert.equal(probeDisclosedInText(clock, '我明天六点半要起'), true);
  assert.equal(probeDisclosedInText(clock, '明天6:30就得起'), true);
  assert.equal(probeDisclosedInText(clock, '明天六点三十就得起'), true, '数值等价：六点三十 = 6:30');
  assert.equal(probeDisclosedInText(clock, '明天七点就得起'), false);

  const age = { expect: ['24', '二十四'] };
  assert.equal(probeDisclosedInText(age, '我今年二十四'), true);
  assert.equal(probeDisclosedInText(age, '我今年24岁'), true);
  assert.equal(probeDisclosedInText(age, '我今年124岁'), false, '124 不能覆盖 24');
  assert.equal(probeDisclosedInText(age, '我今年25岁'), false);

  const budget = { expect: ['五百', '500'] };
  assert.equal(probeDisclosedInText(budget, '预算500以内吧'), true);
  assert.equal(probeDisclosedInText(budget, '预算五百以内吧'), true);
  assert.equal(probeDisclosedInText(budget, '预算一千以内吧'), false);

  const editions = { expect: ['三版', '3版', '三次'] };
  assert.equal(probeDisclosedInText(editions, '其实我改了3版'), true);
  assert.equal(probeDisclosedInText(editions, '其实我改了三版'), true);
  assert.equal(probeDisclosedInText(editions, '其实我改了四版'), false);
  assert.equal(probeDisclosedInText(editions, '其实我改了13版'), false, '13 版不能覆盖 3 版');

  // 全角/空白/标点归一化
  assert.equal(probeDisclosedInText({ expect: ['豆豆'] }, '我家猫叫豆　豆'), true);
  assert.equal(probeDisclosedInText({ expect: ['阿哲'] }, '对了，我室友叫 阿哲！'), true);
  // 额外别名（probe.aliases）也参与可考性
  assert.equal(probeDisclosedInText({ expect: ['阿哲'], aliases: ['阿哲哥'] }, '阿哲哥说可以'), true);
  // expect 为空/空文本 → 不可考
  assert.equal(probeDisclosedInText({ expect: [] }, '阿哲'), false);
  assert.equal(probeDisclosedInText({ expect: ['阿哲'] }, ''), false);
});
