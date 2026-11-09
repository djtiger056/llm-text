import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreVerification, modelMatches, normalizeModelName } from '../verify/score.js';

function baseInput(over) {
  return {
    declaredModel: 'claude-opus-4.8',
    fingerprint: {
      validRounds: 3,
      rounds: 3,
      mixed: false,
      secondShare: 0,
      distribution: [{
        model: 'claude-opus-4.8',
        name: 'Claude Opus 4.8',
        count: 3,
        share: 1,
        avgProbability: 0.82
      }]
    },
    capability: {
      summary: { total: 12, passed: 10, passRate: 10 / 12 },
      results: [],
      thinking: { requested: false, reported: false, ratio: null, looksLikeThinkingModel: false },
      truncation: { samples: 12, lengthCount: 0, ratio: 0 }
    },
    protocol: { checks: [{ id: 'connect', verdict: 'pass' }] },
    ...(over || {})
  };
}

function withTop(model, probability) {
  return baseInput({
    fingerprint: {
      validRounds: 3,
      rounds: 3,
      mixed: false,
      secondShare: 0,
      distribution: [{
        model,
        name: model,
        count: 3,
        share: 1,
        avgProbability: probability
      }]
    }
  });
}

test('模型名归一化：分隔符与日期后缀', () => {
  assert.equal(normalizeModelName('Claude Opus 4.8'), 'claudeopus48');
  assert.equal(modelMatches('claude-opus-4.8', 'claude-opus-4-8'), true);
  assert.equal(modelMatches('gpt-6-astra', 'gpt-6-astra-2026-01-01'), true);
  assert.equal(modelMatches('claude-opus-4.8', 'claude-haiku-4-5'), false);
});

test('结论：指纹匹配 + 能力正常 → 一致', () => {
  const r = scoreVerification(baseInput());
  assert.equal(r.verdict, 'consistent');
  assert.equal(r.label, '与申报一致');
});

test('结论：指纹指向别的模型且概率高 → 疑似替换', () => {
  const r = scoreVerification(withTop('deepseek-v4-pro', 0.79));
  assert.equal(r.verdict, 'suspect_swap');
});

test('结论：多轮出现第二候选 → 疑似混流（优先于替换）', () => {
  const input = withTop('deepseek-v4-pro', 0.79);
  input.fingerprint.mixed = true;
  input.fingerprint.secondShare = 0.34;
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'suspect_mixed');
});

test('结论：身份对得上但能力崩了 → 疑似降级', () => {
  const input = baseInput();
  input.capability.summary = { total: 12, passed: 3, passRate: 3 / 12 };
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'suspect_downgrade');
});

test('结论：指纹概率不高且不匹配 → 参考库未覆盖', () => {
  const r = scoreVerification(withTop('some-unknown-model', 0.31));
  assert.equal(r.verdict, 'unknown_model');
});

test('结论：全空 → 证据不足', () => {
  const r = scoreVerification({
    declaredModel: 'x',
    fingerprint: { validRounds: 0, rounds: 0, distribution: [] },
    capability: { summary: { total: 0, passed: 0, passRate: 0 }, results: [] },
    protocol: { checks: [] }
  });
  assert.equal(r.verdict, 'insufficient');
});

test('结论：思考被关 + 输出截断 → 疑似降级', () => {
  const input = baseInput();
  input.capability.thinking = { requested: true, reported: true, ratio: 0.005, looksLikeThinkingModel: true };
  input.capability.truncation = { samples: 12, lengthCount: 5, ratio: 5 / 12 };
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'suspect_downgrade');
});

test('结论：指纹没跑出来 + 能力全挂 → 证据不足，而不是降级', () => {
  const input = baseInput({
    fingerprint: {
      validRounds: 0,
      rounds: 1,
      distribution: [],
      failures: [{ error: '输出不像语言模型，无法归因' }]
    }
  });
  input.capability.summary = { total: 12, passed: 0, passRate: 0 };
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'insufficient');
  assert.match(r.dimensions[0].detail, /无法归因/);
});

test('结论：有基线时按同题通过率对比，明显下降判降级', () => {
  const input = baseInput();
  input.capability.summary = { total: 12, passed: 5, passRate: 5 / 12 };
  input.baseline = {
    id: 'bl-1',
    name: '官方直连',
    declaredModel: 'claude-opus-4.8',
    passed: 10,
    total: 12
  };
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'suspect_downgrade');
  assert.ok(r.capabilityCompare.delta < -0.3);
  assert.equal(r.capabilityCompare.baselinePassed, 10);
});

test('结论：有基线但差距不大 → 一致', () => {
  const input = baseInput();
  input.capability.summary = { total: 12, passed: 9, passRate: 9 / 12 };
  input.baseline = { id: 'bl-1', name: '官方直连', declaredModel: 'claude-opus-4.8', passed: 10, total: 12 };
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'consistent');
  assert.ok(r.capabilityCompare.delta > -0.15);
});

test('专项题不计入基线对比：基础题持平但糖果题答错，结论仍是一致', () => {
  const input = baseInput();
  // 13 道计分题 = 12 基础 + 1 糖果；另有 1 张鹈鹕图人工审核
  input.capability.summary = {
    total: 13,
    passed: 10,
    passRate: 10 / 13,
    manual: 1,
    byType: {
      math: { total: 6, passed: 5, score: 5 },
      instruction: { total: 3, passed: 3, score: 3 },
      code: { total: 3, passed: 2, score: 2 },
      reasoning: { total: 1, passed: 0, score: 0 }
    }
  };
  input.baseline = { id: 'bl-1', name: '官方直连', declaredModel: 'claude-opus-4.8', passed: 10, total: 12 };

  const r = scoreVerification(input);
  const cap = r.dimensions.find(d => d.id === 'capability');
  const extras = r.dimensions.find(d => d.id === 'extras');

  assert.equal(r.verdict, 'consistent', '专项题不参与结论推导');
  assert.equal(Math.round(r.capabilityCompare.delta), 0, '对比只用基础题');
  assert.match(cap.detail, /基础题 10\/12/);
  assert.match(cap.detail, /专项题 0\/1/);
  assert.equal(extras.verdict, 'fail', '糖果题自己单独标红，供人工判断');
  assert.match(extras.detail, /糖果题 0\/1/);
  assert.match(extras.detail, /1 张图待人工审核/);
  assert.equal(extras.detail.includes('不改结论'), true);
});

test('只勾专项题、不跑基础题时，专项题仍然单独归类', () => {
  const input = baseInput();
  // 只勾了糖果题与鹈鹕图：糖果答错，图不计分
  input.capability.summary = {
    total: 1,
    passed: 0,
    passRate: 0,
    manual: 1,
    byType: {
      reasoning: { total: 1, passed: 0, score: 0 }
    }
  };
  const r = scoreVerification(input);
  const cap = r.dimensions.find(d => d.id === 'capability');
  const extras = r.dimensions.find(d => d.id === 'extras');
  // 没跑基础题：能力维度不应把专项题算成基础题
  assert.equal(cap.verdict, 'skipped');
  assert.match(cap.detail, /未运行基础题/);
  assert.equal(extras.verdict, 'fail');
  assert.match(extras.detail, /糖果题 0\/1/);
});

test('只勾鹈鹕图（不判分）时，专项题维度只提示人工审核', () => {
  const input = baseInput();
  input.capability.summary = {
    total: 0,
    passed: 0,
    passRate: 0,
    manual: 1,
    byType: {}
  };
  const r = scoreVerification(input);
  const extras = r.dimensions.find(d => d.id === 'extras');
  assert.equal(extras.verdict, 'info');
  assert.match(extras.detail, /1 张图待人工审核/);
  // 没有可判分的能力题时，结论只由指纹决定（与快检档一致）
  assert.equal(r.verdict, 'consistent');
});

test('没有勾选专项题时不出现「降智专项题」维度', () => {
  const r = scoreVerification(baseInput());
  assert.equal(r.dimensions.some(d => d.id === 'extras'), false);
});

test('结论：上下文 24K 被上游拒绝 → 疑似降级', () => {
  const input = baseInput();
  input.context = {
    verdict: 'fail',
    results: [{ chars: 24000, found: false, verdict: 'fail', detail: 'context length exceeded' }]
  };
  const r = scoreVerification(input);
  assert.equal(r.verdict, 'suspect_downgrade');
});

test('维度：上下文探针结果进入证据列表', () => {
  const input = baseInput();
  input.context = {
    verdict: 'pass',
    results: [
      { chars: 8000, found: true, verdict: 'pass' },
      { chars: 24000, found: true, verdict: 'pass' }
    ]
  };
  const r = scoreVerification(input);
  const dim = r.dimensions.find(d => d.id === 'context');
  assert.ok(dim);
  assert.equal(dim.verdict, 'pass');
  assert.match(dim.detail, /24000/);
});

test('维度：每个结论都带可读证据与下一步', () => {
  const r = scoreVerification(baseInput());
  assert.ok(r.dimensions.length >= 5);
  assert.ok(r.evidence.length >= 3);
  assert.ok(Array.isArray(r.suggestions) && r.suggestions.length > 0);
});
