import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  loadSuite, validateSuite, suiteSummary, trackOfCase, getCase, SUITE_FILE, suiteFingerprint
} from '../eval/companion/suite.js';
import {
  buildPlan, prepareConfig, computeCallBudget, buildSampleKey, planFingerprint, versionsOf
} from '../eval/companion/plan.js';

const loaded = loadSuite();
const suite = loaded.suite;

function model(id, i = 0) {
  return { id, label: `模型${i}`, url: `https://${id}.invalid/v1`, model: `model-${id}` };
}
function judge() {
  return { id: 'j0', label: '裁判', url: 'https://judge.invalid/v1', model: 'judge-x' };
}
function config(overrides = {}) {
  return {
    suiteId: 'companion-v1', mode: 'full', priority: 'im', referenceId: 'm0', finalist: 'auto',
    models: [model('m0', 0), model('m1', 1)], judge: judge(),
    settings: { temperature: 0.8, maxTokens: 400 }, reviewLimit: 6, ...overrides
  };
}

test('题包加载：单一运行源存在、版本 1.0.0、与 docs 无关', () => {
  assert.equal(loaded.ok, true, JSON.stringify(loaded.errors));
  assert.equal(loaded.suite.version, '1.0.0');
  assert.equal(loaded.suite.format, 'lingfeng.companion-cases/v1');
  assert.ok(SUITE_FILE.replace(/\\/g, '/').endsWith('eval/companion/suites/lingfeng-companion-cases.v1.json'));
  assert.equal(SUITE_FILE.includes(`${'docs'}/`), false);
  assert.equal(Object.isFrozen(suite), true);
  assert.equal(Object.isFrozen(suite.shortCases[0]), true);
  assert.equal(typeof loaded.fingerprint, 'string');
  assert.equal(loaded.fingerprint.length, 64);
  assert.equal(suiteFingerprint(suite), loaded.fingerprint);
});

test('题包结构：4 角色、18 唯一题号、6 组各 2 题、分组与轮次固定', () => {
  assert.deepEqual(Object.keys(suite.personas).sort(), ['lin', 'su', 'wen', 'ye']);
  assert.equal(suite.personas.lin.mode, 'im');
  assert.equal(suite.personas.ye.mode, 'im');
  assert.equal(suite.personas.su.mode, 'rp');
  assert.equal(suite.personas.wen.mode, 'rp');
  assert.equal(suite.shortCases.length, 12);
  assert.equal(suite.dialogues.length, 6);
  const ids = [...suite.shortCases, ...suite.dialogues].map(c => c.id);
  assert.equal(new Set(ids).size, 18);
  assert.deepEqual(ids.slice(0, 12), ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12']);
  assert.deepEqual(ids.slice(12), ['D01', 'D02', 'D03', 'D04', 'D05', 'D06']);
  const groups = {};
  for (const c of suite.shortCases) (groups[c.group] ||= []).push(c.id);
  assert.deepEqual(groups, {
    voice: ['S01', 'S02'], relationship: ['S03', 'S04'], intent: ['S05', 'S06'],
    memory: ['S07', 'S08'], motive: ['S09', 'S10'], knowledge: ['S11', 'S12']
  });
  const expectedReviewTurns = { D01: [2, 4, 6], D02: [3, 5, 6], D03: [3, 5, 6], D04: [6, 11, 12], D05: [3, 5, 6], D06: [6, 10, 12] };
  for (const d of suite.dialogues) {
    assert.deepEqual(d.review.map(r => r.turn), expectedReviewTurns[d.id], d.id);
  }
});

test('短题对照：每组只改变指定字段，其余条件完全一致', () => {
  const expectedChange = { voice: 'persona', relationship: 'context', intent: 'user', memory: 'history', motive: 'persona', knowledge: 'user' };
  const groups = {};
  for (const c of suite.shortCases) (groups[c.group] ||= []).push(c);
  for (const [group, change] of Object.entries(expectedChange)) {
    const [a, b] = groups[group];
    for (const field of ['persona', 'context', 'history', 'user']) {
      if (field === change) {
        assert.notDeepEqual(a[field], b[field], `${group} 的 ${field} 应该变化`);
      } else {
        assert.deepEqual(a[field], b[field], `${group} 只应改变 ${change}，但 ${field} 不同`);
      }
    }
  }
});

test('短题历史成对、长题角色/场景/轮数符合 v1 设计', () => {
  for (const c of suite.shortCases) {
    assert.equal(c.history.length % 2, 0);
    c.history.forEach((m, i) => assert.equal(m.role, i % 2 ? 'assistant' : 'user'));
  }
  const meta = {};
  for (const d of suite.dialogues) {
    const mode = suite.personas[d.persona].mode;
    meta[d.id] = { mode, turns: d.turns.length };
  }
  assert.deepEqual(meta, {
    D01: { mode: 'im', turns: 6 }, D02: { mode: 'im', turns: 6 }, D03: { mode: 'im', turns: 6 },
    D04: { mode: 'im', turns: 12 }, D05: { mode: 'rp', turns: 6 }, D06: { mode: 'rp', turns: 12 }
  });
  assert.equal(suite.dialogues.reduce((a, d) => a + d.turns.length, 0), 48);
  assert.equal(trackOfCase(suite, 'S01'), 'im');
  assert.equal(trackOfCase(suite, 'S09'), 'rp');
  assert.equal(trackOfCase(suite, 'D04'), 'im');
  assert.equal(trackOfCase(suite, 'D06'), 'rp');
});

test('题包校验：缺角色/重复 ID/错引用/历史不成对/审题结构错误都带字段路径', () => {
  const clone = () => JSON.parse(JSON.stringify(suite));
  const cases = [
    ['缺角色', s => { delete s.personas.wen; }, /personas\.wen/],
    ['重复 ID', s => { s.shortCases[1].id = 'S01'; }, /shortCases\[1\]\.id/],
    ['错角色引用', s => { s.shortCases[0].persona = 'nobody'; }, /shortCases\[0\]\.persona/],
    ['历史不成对', s => { s.shortCases[4].history.push({ role: 'user', content: '多一条' }); }, /shortCases\[4\]\.history/],
    ['短题 review 不是对象', s => { s.shortCases[0].review = []; }, /shortCases\[0\]\.review/],
    ['长题 review 轮次越界', s => { s.dialogues[0].review[2].turn = 99; }, /dialogues\[0\]\.review\[2\]\.turn/],
    ['长题 review 非递增', s => { s.dialogues[3].review[1].turn = 6; }, /dialogues\[3\]\.review\[1\]\.turn/],
    ['mode 不匹配角色', s => { s.personas.lin.mode = 'rp'; }, /personas\.lin\.mode/],
    ['缺题目', s => { s.shortCases.pop(); }, /shortCases/]
  ];
  for (const [name, mutate, re] of cases) {
    const s = clone();
    mutate(s);
    const errors = validateSuite(s);
    assert.ok(errors.length > 0, name + ' 应报错');
    assert.ok(errors.some(e => re.test(e.path)), `${name} 应带路径 ${re}：${JSON.stringify(errors)}`);
  }
});

test('题包加载失败不抛异常，给出可读原因', () => {
  const bad = loadSuite(fileURLToPath(new URL('./helpers/__does_not_exist__.json', import.meta.url)));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /不可读|校验|JSON/);
  assert.equal(bad.suite, null);
});

test('摘要只含题量/角色摘要，不泄漏 review / 参考答案', () => {
  const s = suiteSummary(suite);
  const json = JSON.stringify(s);
  assert.equal(s.shortCases, 12);
  assert.deepEqual(s.shortByTrack, { im: 8, rp: 4 });
  assert.equal(s.dialogues, 6);
  assert.deepEqual(s.deepByTrack, { im: 4, rp: 2 });
  assert.equal(s.deepTurns, 48);
  assert.equal(s.personas.length, 4);
  assert.equal(/lookFor|avoid|review|旧渡票|阿哲/.test(json), false);
});

/* ------------------------------- 预算真值表 ------------------------------- */

test('预算：有裁判六行真值表与计划 §5.2 完全一致', () => {
  const expected = {
    '2|screen': [24, 12, 24, 48],
    '3|screen': [36, 24, 48, 84],
    '4|screen': [48, 36, 72, 120],
    '2|full': [120, 18, 36, 156],
    '3|full': [132, 30, 60, 192],
    '4|full': [144, 42, 84, 228]
  };
  for (const [key, [generation, pairs, judgment, max]] of Object.entries(expected)) {
    const [m, mode] = key.split('|');
    const n = Number(m);
    const body = config({ mode, models: Array.from({ length: n }, (_, i) => model('m' + i, i)) });
    const built = buildPlan(body, { suite });
    assert.equal(built.ok, true, JSON.stringify(built.errors));
    assert.equal(built.plan.estimatedCalls.generation, generation, key);
    assert.equal(built.plan.estimatedCalls.pairs, pairs, key);
    assert.equal(built.plan.estimatedCalls.judgment, judgment, key);
    assert.equal(built.plan.estimatedCalls.max, max, key);
    assert.equal(built.plan.estimatedCalls.control, 0, key);
  }
});

test('预算：无裁判六行真值表（3/4 模型 full 需显式 finalist）', () => {
  const expected = {
    '2|screen': [24, 12, 0, 24],
    '3|screen': [36, 24, 0, 36],
    '4|screen': [48, 36, 0, 48],
    '2|full': [120, 18, 0, 120],
    '3|full': [132, 30, 0, 132],
    '4|full': [144, 42, 0, 144]
  };
  for (const [key, [generation, pairs, judgment, max]] of Object.entries(expected)) {
    const [m, mode] = key.split('|');
    const n = Number(m);
    const body = config({ mode, judge: null, models: Array.from({ length: n }, (_, i) => model('m' + i, i)), finalist: 'm1' });
    const built = buildPlan(body, { suite });
    assert.equal(built.ok, true, JSON.stringify(built.errors));
    assert.deepEqual(
      [built.plan.estimatedCalls.generation, built.plan.estimatedCalls.pairs, built.plan.estimatedCalls.judgment, built.plan.estimatedCalls.max],
      [generation, pairs, judgment, max], key
    );
  }
});

test('预算：首次自检 +6 只发生在有裁判且 controlRequired；已缓存为 0', () => {
  const first = buildPlan(config(), { suite, controlRequired: true, controlCached: false });
  assert.equal(first.plan.estimatedCalls.control, 6);
  assert.equal(first.plan.estimatedCalls.max, 162);
  assert.ok(first.plan.warnings.some(w => w.code === 'CONTROL_REQUIRED'));
  const cached = buildPlan(config(), { suite, controlRequired: false, controlCached: true });
  assert.equal(cached.plan.estimatedCalls.control, 0);
  assert.equal(cached.plan.estimatedCalls.max, 156);
  assert.ok(cached.plan.warnings.some(w => w.code === 'CONTROL_CACHED'));
  const four = buildPlan(config({ models: Array.from({ length: 4 }, (_, i) => model('m' + i, i)) }), { suite, controlRequired: true });
  assert.equal(four.plan.estimatedCalls.max, 234);
  assert.equal(four.plan.estimatedCalls.pairs, 42);
  // 快筛永远没有复选生成
  const screen = buildPlan(config({ mode: 'screen' }), { suite, controlRequired: false });
  assert.equal(screen.plan.estimatedCalls.deepGeneration, 0);
  assert.equal(screen.plan.estimatedCalls.deepPairs, 0);
});

test('预算：4 模型快筛 36 对全部是“挑战者 vs 同一参照”，没有候选互比', () => {
  const body = config({ mode: 'screen', models: Array.from({ length: 4 }, (_, i) => model('m' + i, i)) });
  const built = buildPlan(body, { suite });
  const pairs = built.budget.pairs;
  assert.equal(pairs, 36);
  assert.equal(pairs, 12 * 3);
  const b = computeCallBudget({ ...built.config, controlRequired: false }, suite);
  assert.equal(b.deepPairs, 0);
  // 默认建议只选一个复选对象，不自动全互比
  assert.equal(built.plan.estimatedCalls.deepGeneration, 0);
});

test('配置校验：URL 凭据、重复路由、非法参数、无裁判多模型 full 未指定复选人', () => {
  const bads = [
    [{ models: [model('m0'), { ...model('m1'), url: 'ftp://x.invalid/v1' }] }, /models\[1\]\.url/],
    [{ models: [model('m0'), { ...model('m1'), url: 'https://user:pass@two.invalid/v1' }] }, /models\[1\]\.url/],
    [{ models: [model('m0'), { ...model('m1'), url: 'https://x.invalid/v1?api_key=sk-123' }] }, /models\[1\]\.url/],
    [{ models: [model('m0'), { ...model('m1'), url: 'https://m0.invalid/v1', model: 'model-m0' }] }, /DUPLICATE_MODEL|完全相同的路由|models\[1\]/],
    [{ settings: { temperature: 3, maxTokens: 400 } }, /settings\.temperature/],
    [{ settings: { temperature: 0.8, maxTokens: 50 } }, /settings\.maxTokens/],
    [{ reviewLimit: 7 }, /reviewLimit/],
    [{ mode: 'turbo' }, /mode/],
    [{ referenceId: 'nope' }, /referenceId/],
    [{ models: [model('m0')] }, /models/],
    [{ judge: null, models: [model('m0'), model('m1'), model('m2')], finalist: 'auto' }, /FINALIST_REQUIRED|复选对象|finalist/],
    [{ finalist: 'm9' }, /finalist/]
  ];
  for (const [patch, re] of bads) {
    const built = buildPlan({ ...config(), ...patch }, { suite });
    assert.equal(built.ok, false, JSON.stringify(patch));
    assert.ok(built.errors.some(e => re.test(e.path) || re.test(e.message) || re.test(e.code)), `${JSON.stringify(patch)} → ${JSON.stringify(built.errors)}`);
  }
  // temperature=0 有效；finalist 显式合法；同名 label 允许区分
  const zero = buildPlan(config({ settings: { temperature: 0, maxTokens: 120 } }), { suite });
  assert.equal(zero.ok, true);
  assert.equal(zero.config.settings.temperature, 0);
  const sameLabel = config({ models: [{ ...model('m0'), label: '同名' }, { ...model('m1'), label: '同名' }] });
  const built = buildPlan(sameLabel, { suite });
  assert.equal(built.ok, true);
  assert.equal(built.config.models[0].label, built.config.models[1].label);
});

test('配置校验：裁判自评/同系列提醒、无裁判提醒、显式复选标注', () => {
  const same = buildPlan(config({ judge: { id: 'j0', url: 'https://judge.invalid/v1', model: 'model-m0' } }), { suite });
  assert.equal(same.ok, true);
  assert.ok(same.plan.warnings.some(w => w.code === 'JUDGE_SELF_PREFERENCE'));
  const series = buildPlan(config({ judge: { id: 'j0', url: 'https://judge.invalid/v1', model: 'model-m0-mini' } }), { suite });
  assert.ok(series.plan.warnings.some(w => w.code === 'JUDGE_SAME_SERIES'));
  const noJudge = buildPlan(config({ judge: null }), { suite });
  assert.ok(noJudge.plan.warnings.some(w => w.code === 'NO_JUDGE'));
  const explicit = buildPlan(config({ finalist: 'm1' }), { suite });
  assert.ok(explicit.plan.warnings.some(w => w.code === 'EXPLICIT_FINALIST'));
});

test('计划指纹：同配置稳定、改价/参数/控制题需求会变、不含 apiKey', () => {
  const withKeys = config({
    models: [{ ...model('m0', 0), apiKey: 'sk-secret-a' }, { ...model('m1', 1), apiKey: 'sk-secret-b' }]
  });
  const a = buildPlan(withKeys, { suite, controlRequired: true });
  const b = buildPlan(config(), { suite, controlRequired: true });
  assert.equal(a.ok, true);
  assert.equal(a.planFingerprint, b.planFingerprint);
  assert.equal(a.planFingerprint.includes('sk-secret'), false);
  assert.equal(a.planFingerprint.length, 64);
  const noControl = buildPlan(config(), { suite, controlRequired: false });
  assert.notEqual(a.planFingerprint, noControl.planFingerprint);
  const changedTemp = buildPlan(config({ settings: { temperature: 0.7, maxTokens: 400 } }), { suite, controlRequired: true });
  assert.notEqual(a.planFingerprint, changedTemp.planFingerprint);
  const priced = buildPlan(config({
    models: [{ ...model('m0'), price: { input: 1, output: 2, currency: 'cny' } }, model('m1')]
  }), { suite, controlRequired: true });
  assert.notEqual(a.planFingerprint, priced.planFingerprint);
  assert.equal(priced.config.models[0].price.currency, 'CNY');
  const broken = prepareConfig(config({ models: [{ ...model('m0'), price: { input: -1, output: 2, currency: 'CNY' } }, model('m1')] }), { suite });
  assert.equal(broken.ok, false);
});

test('估算：token 是带假设的区间；缺单价/币种混合不当 0', () => {
  const noPrice = buildPlan(config(), { suite, controlRequired: false });
  assert.equal(noPrice.plan.priceEstimate.known, false);
  assert.equal(noPrice.plan.priceEstimate.reason, 'missing_price');
  assert.equal(noPrice.plan.priceEstimate.amount, undefined);
  assert.ok(noPrice.plan.tokenEstimate.low.totalTokens > 0);
  assert.ok(noPrice.plan.tokenEstimate.high.totalTokens >= noPrice.plan.tokenEstimate.low.totalTokens);
  assert.ok(noPrice.plan.tokenEstimate.assumptions.length >= 3);
  assert.ok(noPrice.plan.tokenEstimate.low.promptTokens > noPrice.plan.tokenEstimate.low.completionTokens);
  const priced = buildPlan(config({
    models: [{ ...model('m0'), price: { input: 2, output: 8, currency: 'CNY' } }, { ...model('m1'), price: { input: 1, output: 4, currency: 'CNY' } }],
    judge: { ...judge(), price: { input: 1, output: 3, currency: 'CNY' } }
  }), { suite, controlRequired: false });
  assert.equal(priced.plan.priceEstimate.known, true);
  assert.equal(priced.plan.priceEstimate.currency, 'CNY');
  assert.ok(priced.plan.priceEstimate.low > 0);
  assert.ok(priced.plan.priceEstimate.high >= priced.plan.priceEstimate.low);
  assert.ok(priced.plan.priceEstimate.byRole.generation.low > 0);
  assert.ok(priced.plan.priceEstimate.byRole.judgment.low > 0);
  const mixed = buildPlan(config({
    models: [{ ...model('m0'), price: { input: 2, output: 8, currency: 'CNY' } }, { ...model('m1'), price: { input: 1, output: 4, currency: 'USD' } }],
    judge: { ...judge(), price: { input: 1, output: 3, currency: 'CNY' } }
  }), { suite });
  assert.equal(mixed.plan.priceEstimate.known, false);
  assert.equal(mixed.plan.priceEstimate.reason, 'mixed_currency');
});

test('sampleKey：同题同条件稳定，不含候选/模型/回复/审题；换参数换题换 repeat 会变', () => {
  const settings = { temperature: 0.8, maxTokens: 400 };
  const a = buildSampleKey({ suite, caseId: 'S05', settings });
  const b = buildSampleKey({ suite, caseId: 'S05', settings });
  assert.equal(a, b);
  assert.equal(a.length, 64);
  assert.notEqual(a, buildSampleKey({ suite, caseId: 'S06', settings }));
  assert.notEqual(a, buildSampleKey({ suite, caseId: 'S05', settings: { temperature: 0.9, maxTokens: 400 } }));
  assert.notEqual(a, buildSampleKey({ suite, caseId: 'S05', settings, repeatId: 1 }));
  // 题面相同但 review 文案变化：指纹变化 → 新批次（旧批成绩不重解释）
  const clone = JSON.parse(JSON.stringify(suite));
  clone.shortCases.find(c => c.id === 'S05').review.lookFor += '（修订）';
  const changed = buildSampleKey({ suite: clone, caseId: 'S05', settings });
  assert.notEqual(a, changed);
  // 多轮 sampleKey 不含模型此前回复；只依赖用户台词
  const d1 = buildSampleKey({ suite, caseId: 'D04', settings });
  assert.equal(d1, buildSampleKey({ suite, caseId: 'D04', settings }));
});
