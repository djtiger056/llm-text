/**
 * 语言评估的「思考强度」控制：companion 与经典评测都要把每行/每模型的设置
 * 转成各厂商参数；关闭时保持旧行为（不下发或显式 disabled）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { buildPlan, prepareConfig, planFingerprint } from '../eval/companion/plan.js';
import { loadSuite } from '../eval/companion/suite.js';
import { createRunRecord } from '../eval/companion/runner.js';
import { callModel } from '../eval/companion/transport.js';
import { controlDescriptor, controlCheckId } from '../eval/companion/control.js';
import { startMockUpstream } from './helpers/companion-upstream.mjs';
import { runEvaluation } from '../eval/runner.js';

const suite = loadSuite().suite;

function companionConfig(overrides = {}) {
  return {
    suiteId: 'companion-v1', mode: 'screen', priority: 'im', referenceId: 'm0', finalist: 'auto',
    models: [
      { id: 'm0', label: '参照', url: 'https://m0.invalid/v1', model: 'model-0' },
      { id: 'm1', label: '候选', url: 'https://m1.invalid/v1', model: 'model-1' }
    ],
    judge: null,
    settings: { temperature: 0.8, maxTokens: 400 },
    reviewLimit: 0,
    ...overrides
  };
}

test('companion 计划：thinking 缺省关闭；开启后进入指纹并给出提示；非法值报错', () => {
  const off = buildPlan(companionConfig(), { suite });
  assert.equal(off.ok, true, JSON.stringify(off.errors));
  assert.deepEqual(off.config.models[0].thinking, { enabled: false, style: 'auto', effort: 'medium', budget: null });
  assert.equal(off.plan.warnings.some(w => w.code === 'THINKING_ENABLED'), false);

  const cfg = companionConfig();
  cfg.models[1].thinking = { enabled: true, style: 'deepseek', effort: 'low', budget: 4096 };
  const on = buildPlan(cfg, { suite });
  assert.equal(on.ok, true, JSON.stringify(on.errors));
  assert.deepEqual(on.config.models[1].thinking, { enabled: true, style: 'deepseek', effort: 'low', budget: 4096 });
  assert.notEqual(on.plan.planFingerprint, off.plan.planFingerprint, '思考设置变化必须换计划指纹，防止沿用旧确认');
  assert.equal(on.plan.warnings.some(w => w.code === 'THINKING_ENABLED'), true);
  assert.equal(planFingerprint(on.config, suite, { controlRequired: false }), on.plan.planFingerprint);
  // 关闭时仍参与指纹（避免先关后开却沿用旧计划）
  cfg.models[1].thinking.enabled = false;
  assert.notEqual(buildPlan(cfg, { suite }).plan.planFingerprint, off.plan.planFingerprint);

  const bad = companionConfig();
  bad.models[0].thinking = { enabled: 'yes', style: 'unknown', effort: 'ultra', budget: -1, extra: 1 };
  const invalid = prepareConfig(bad, { suite });
  assert.equal(invalid.ok, false);
  const paths = invalid.errors.map(e => e.path);
  for (const p of ['models[0].thinking.enabled', 'models[0].thinking.style', 'models[0].thinking.effort', 'models[0].thinking.budget', 'models[0].thinking.extra']) {
    assert.ok(paths.includes(p), '应报错 ' + p + '：' + JSON.stringify(paths));
  }
});

test('companion 运行记录与自检指纹：思考设置被保留；裁判思考变化会换 control checkId', () => {
  const cfg = companionConfig({ mode: 'full', judge: { id: 'j0', label: '裁判', url: 'https://judge.invalid/v1', model: 'judge-x', thinking: { enabled: true, style: 'openai', effort: 'high' } } });
  cfg.models[0].thinking = { enabled: true, style: 'aliyun', effort: 'xhigh' };
  const built = buildPlan(cfg, { suite });
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const run = createRunRecord({ config: built.config, plan: built.plan, suite, requestId: 'req-thinking', maxCalls: 1 });
  assert.deepEqual(run.candidates[0].thinking, { enabled: true, style: 'aliyun', effort: 'xhigh', budget: null });
  assert.deepEqual(run.judge.thinking, { enabled: true, style: 'openai', effort: 'high', budget: null });

  const versions = { controlVersion: 'c-thinking', rubricVersion: 'r-thinking', promptVersion: 'p-thinking' };
  const judge = { url: 'https://judge.invalid/v1', model: 'judge-x' };
  const base = controlCheckId({ judge, versions });
  const off = controlCheckId({ judge: { ...judge, thinking: { enabled: false, style: 'openai', effort: 'high' } }, versions });
  assert.equal(off, base, '关闭思考不应改变默认自检缓存');
  const onLow = controlCheckId({ judge: { ...judge, thinking: { enabled: true, style: 'openai', effort: 'low' } }, versions });
  const onHigh = controlCheckId({ judge: { ...judge, thinking: { enabled: true, style: 'openai', effort: 'high' } }, versions });
  assert.notEqual(onLow, base);
  assert.notEqual(onLow, onHigh);
  assert.deepEqual(controlDescriptor({ judge: { ...judge, thinking: { enabled: true, style: 'openai', effort: 'high' } }, versions }).judge.thinking, { enabled: true, style: 'openai', effort: 'high', budget: null });
});

test('companion transport：thinking 设置进入请求体；省略时保持旧的关闭行为', async () => {
  const up = await startMockUpstream({ handler: () => ({ content: '好', finishReason: 'stop' }) });
  try {
    const base = {
      kind: 'generation', url: up.url, apiKey: 'sk-test', model: 'model-thinking',
      messages: [{ role: 'user', content: '你好' }], maxTokens: 100, temperature: 0.8, timeoutMs: 2000
    };
    const enabled = await callModel({ ...base, thinking: { enabled: true, style: 'deepseek', effort: 'low', budget: null } });
    assert.equal(enabled.ok, true);
    assert.deepEqual(up.calls[0].body.thinking, { type: 'enabled' });
    assert.equal(up.calls[0].body.reasoning_effort, 'low');

    await callModel({ ...base, thinking: { enabled: true, style: 'aliyun', effort: 'high', budget: 6000 } });
    assert.equal(up.calls[1].body.enable_thinking, true);
    assert.equal(up.calls[1].body.thinking_budget, 6000);
    assert.equal('reasoning_effort' in up.calls[1].body, false);

    await callModel(base);
    const defaultBody = up.calls[2].body;
    assert.notEqual(defaultBody.thinking && defaultBody.thinking.type, 'enabled', '未传 thinking 时绝不开启思考');
    assert.equal('reasoning_effort' in defaultBody, false);

    await callModel({ ...base, thinking: { enabled: false, style: 'deepseek', effort: 'low' } });
    assert.deepEqual(up.calls[3].body.thinking, { type: 'disabled' }, '显式关闭：DeepSeek 收到 disabled');
  } finally { await up.close(); }
});

test('经典评测 runner：被测模型逐轮与探针请求都带上 thinking；裁判同样透传', async () => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    requests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-thinking', object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '嗯，我在听。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const run = await runEvaluation({
      models: [
        { label: '思考模型', url: base, apiKey: 'sk-test', model: 'deepseek-v4-test', thinking: { enabled: true, style: 'deepseek', effort: 'high' } },
        { label: '普通模型', url: base, apiKey: 'sk-test', model: 'glm-5.3' }
      ],
      judges: [{ label: '思考裁判', url: base, apiKey: 'sk-test', model: 'judge-thinking', thinking: { enabled: true, style: 'openai', effort: 'low' } }],
      scenarioIds: ['daily'], dialoguesPerScenario: 1, turns: 6, personaId: 'xiaoman', userMode: 'scripted'
    });
    assert.equal(run.status, 'done');
    const thinkReqs = requests.filter(b => b.model === 'deepseek-v4-test');
    assert.ok(thinkReqs.length >= 6, '至少 6 轮生成请求');
    for (const b of thinkReqs) {
      assert.deepEqual(b.thinking, { type: 'enabled' });
      assert.equal(b.reasoning_effort, 'high');
    }
    const plainReqs = requests.filter(b => b.model === 'glm-5.3');
    assert.ok(plainReqs.length >= 6);
    for (const b of plainReqs) {
      assert.equal('reasoning_effort' in b, false, '未开启思考的普通模型不应收到思考强度');
      assert.notEqual(b.thinking && b.thinking.type, 'enabled');
    }
    const judgeReqs = requests.filter(b => b.model === 'judge-thinking');
    assert.ok(judgeReqs.length >= 1);
    for (const b of judgeReqs) assert.equal(b.reasoning_effort, 'low');
    assert.equal(run.config.models.find(m => m.label === '思考模型').thinking.effort, 'high');
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('前端静态：经典评估与伴侣选型都提供思考强度/预算控件并收集 thinking', async () => {
  const [classicJs, classicHtml, companionJs, companionCss] = await Promise.all([
    readFile(new URL('../public/eval.js', import.meta.url), 'utf8'),
    readFile(new URL('../public/eval.html', import.meta.url), 'utf8'),
    readFile(new URL('../public/eval-companion.js', import.meta.url), 'utf8'),
    readFile(new URL('../public/pages/eval-companion.css', import.meta.url), 'utf8')
  ]);
  for (const text of [classicJs, companionJs]) {
    assert.match(text, /thinkOn/);
    assert.match(text, /thinkEffort/);
    assert.match(text, /thinkBudget/);
    assert.match(text, /thinking\s*:\s*\{/);
  }
  assert.match(classicJs, /c\.thinking/);
  assert.match(classicJs, /thinking:\s*j\.thinking/);
  assert.match(companionJs, /applyChannelToRow[\s\S]*?thinkingOn/);
  assert.match(companionJs, /data-ce-field['"]:\s*'thinkEffort'/);
  assert.match(classicHtml, /eval-think-row/);
  assert.match(classicHtml, /开启思考/);
  assert.match(companionCss, /\.ce-f-thinking/);
});
