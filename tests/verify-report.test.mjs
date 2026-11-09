/**
 * 验真报告渲染：结构完整性 + 转义 + 空数据容错
 *
 * 报告是「发给人看的存档」，所以两个点必须锁住：
 * 1. 任何来自上游的字符串（模型名、错误信息）都要转义，否则会被注入脚本；
 * 2. 字段缺失时不能抛异常 —— 旧版报告没有 context / baseline，也要能打开。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderReportHtml, reportFileName } from '../verify/report.js';

function sampleRun(over = {}) {
  return {
    version: 2,
    id: 'run-abc123',
    startedAt: Date.parse('2026-11-09T05:00:00Z'),
    elapsedMs: 95000,
    host: 'api.relay.example.com',
    endpoint: 'https://api.relay.example.com/v1/chat/completions',
    model: 'gpt-6',
    declaredModel: 'gpt-6',
    tier: 'standard',
    apiKeyTail: 'ab12',
    requests: 26,
    tokens: 21000,
    protocol: {
      checks: [
        { id: 'model-echo', label: 'model 回显', verdict: 'warn', detail: '回显 gpt-6-mini，与申报 gpt-6 不一致', data: { actual: 'gpt-6-mini' } },
        { id: 'usage', label: 'usage 完整性', verdict: 'pass', detail: '字段齐全' }
      ]
    },
    fingerprint: {
      summary: {
        rounds: 3,
        validRounds: 3,
        dominant: 'gpt-6-mini',
        dominantShare: 0.667,
        distribution: [
          { model: 'gpt-6-mini', name: 'GPT-6 mini', count: 2, share: 0.667, avgProbability: 0.71 },
          { model: 'gpt-6', name: 'GPT-6', count: 1, share: 0.333, avgProbability: 0.52 }
        ],
        mixed: false
      }
    },
    capability: {
      summary: { total: 12, passed: 5, passRate: 0.417 },
      results: [
        { id: 'm1', type: 'math', label: '多步算术', prompt: '计算 17*23-45', answer: '346', pass: true, elapsed: 900 },
        { id: 'i1', type: 'instruction', label: '严格 JSON', prompt: '输出 JSON', answer: '不是 JSON', pass: false, error: '不是合法 JSON', elapsed: 800, finishReason: 'stop' }
      ]
    },
    context: { verdict: 'pass', results: [{ chars: 8192, found: true, verdict: 'pass', detail: '命中埋点' }] },
    result: {
      verdict: 'suspect_swap',
      label: '疑似模型替换',
      desc: '指纹指向 GPT-6 mini',
      confidence: 'medium',
      dimensions: [
        { id: 'identity', label: '身份归因', verdict: 'fail', verdictLabel: '不一致', detail: '最像 GPT-6 mini（67%）' },
        { id: 'capability', label: '能力抽检', verdict: 'warn', verdictLabel: '可疑', detail: '通过 5/12' }
      ],
      suggestions: ['用官方直连跑同一套题做对照']
    },
    ...over
  };
}

test('报告：包含完整 HTML 文档与关键区块', () => {
  const html = renderReportHtml(sampleRun());

  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<\/html>\s*$/);
  assert.match(html, /模型对照/);
  assert.match(html, /各维度判定/);
  assert.match(html, /指纹候选分布/);
  assert.match(html, /能力抽检/);
  assert.match(html, /协议取证/);
  assert.match(html, /上下文窗口探针/);
  assert.match(html, /下一步建议/);
  // 不引任何外部资源
  assert.doesNotMatch(html, /<link[^>]+href=/i);
  assert.doesNotMatch(html, /<script/i);
});

test('报告：模型对照含申报 / 下发 / 回显 / 指纹四行', () => {
  const html = renderReportHtml(sampleRun());
  assert.match(html, /申报模型/);
  assert.match(html, /下发 model 字段/);
  assert.match(html, /上游回显 model/);
  assert.match(html, /指纹判定（真实最像）/);
  // 回显值来自 protocol 的 model-echo
  assert.match(html, /gpt-6-mini/);
  assert.match(html, /api\.relay\.example\.com/);
});

test('报告：上游字符串全部转义，不能注入脚本', () => {
  const html = renderReportHtml(sampleRun({
    host: '<img src=x onerror=alert(1)>',
    declaredModel: '"><script>alert(1)</script>',
    result: {
      verdict: 'consistent',
      label: '<b>结论</b>',
      desc: '<script>bad()</script>',
      dimensions: [{ id: 'x', label: '<i>维度</i>', verdict: 'pass', verdictLabel: 'ok', detail: '<u>详情</u>' }],
      suggestions: ['<script>x</script>']
    }
  }));

  assert.doesNotMatch(html, /<script>alert/);
  // 关键看有没有「未转义的标签」，而不是文本里是否出现 onerror 字样
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;b&gt;结论&lt;\/b&gt;/);
});

test('报告：缺字段的旧报告也能渲染，不抛异常', () => {
  const minimal = {
    id: 'old-1',
    startedAt: Date.now(),
    model: 'x',
    declaredModel: 'x',
    result: { verdict: 'insufficient', label: '证据不足', desc: '', dimensions: [], suggestions: [] }
  };
  const html = renderReportHtml(minimal);
  assert.match(html, /证据不足/);
  assert.match(html, /模型对照/);
});

test('模型对照：连字符 / 点号写法视为同一模型，不误标黄色', () => {
  const html = renderReportHtml(sampleRun({
    model: 'claude-sonnet-5-5',
    declaredModel: 'claude-sonnet-5-5',
    protocol: {
      checks: [{
        id: 'model-echo', label: 'model 回显', verdict: 'pass',
        detail: '回显 claude-sonnet-5.5', data: { actual: 'claude-sonnet-5.5' }
      }]
    },
    fingerprint: {
      summary: {
        rounds: 3, validRounds: 3, dominant: 'claude-sonnet-5.5',
        distribution: [{ model: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', count: 3, share: 1, avgProbability: 0.82 }],
        mixed: false
      }
    },
    result: { verdict: 'consistent', label: '与申报一致', desc: '', dimensions: [], suggestions: [] }
  }));

  // 回显行不该带 warn（会被误读成"上游换了模型"）
  assert.match(html, /<div class="id-value ">claude-sonnet-5\.5<\/div>/);
  // 指纹行与申报一致，标绿
  assert.match(html, /<div class="id-value ok">Claude Sonnet 5\.5<\/div>/);
});

test('模型对照：真正的替换要标出来（gpt-6 vs gpt-6-mini 不能混同）', () => {
  const html = renderReportHtml(sampleRun({
    model: 'gpt-6', declaredModel: 'gpt-6',
    protocol: { checks: [{ id: 'model-echo', label: 'model 回显', verdict: 'warn', detail: '', data: { actual: 'gpt-6-mini' } }] },
    fingerprint: {
      summary: {
        rounds: 3, validRounds: 3, dominant: 'gpt-6-mini',
        distribution: [{ model: 'gpt-6-mini', name: 'GPT-6 mini', count: 3, share: 1, avgProbability: 0.7 }],
        mixed: false
      }
    },
    result: { verdict: 'suspect_swap', label: '疑似模型替换', desc: '', dimensions: [], suggestions: [] }
  }));

  assert.match(html, /<div class="id-value warn">gpt-6-mini<\/div>/);
  assert.match(html, /<div class="id-value warn">GPT-6 mini<\/div>/);
});

test('文件名：去掉路径危险字符，带模型与主机', () => {
  const name = reportFileName(sampleRun());
  assert.match(name, /^verify-gpt-6@api\.relay\.example\.com-\d{8}-\d{4}\.html$/);
  assert.doesNotMatch(name, /[/\\:*?"<>|]/);

  const weird = reportFileName({ declaredModel: '../etc/passwd', host: 'a/b', startedAt: Date.now() });
  assert.doesNotMatch(weird, /\.\.\//);
  assert.doesNotMatch(weird, /\//);
});

test('报告：鹈鹕题用沙箱 iframe 跑完整 HTML，并标人工审核', () => {
  const modelHtml = '<html><body><script>parent.alert(1)<\/script><svg></svg></body></html>';
  const html = renderReportHtml(sampleRun({
    capability: {
      summary: { total: 1, passed: 0, passRate: 0, manual: 1 },
      results: [
        {
          id: 'vis-pelican',
          type: 'visual',
          label: '鹈鹕骑自行车',
          prompt: '请用 HTML 和 SVG 制作一只鹈鹕骑自行车的循环动画。',
          answer: modelHtml,
          html: modelHtml,
          manual: true,
          pass: null,
          elapsed: 1200
        }
      ]
    }
  }));

  assert.match(html, /sandbox="allow-scripts"/);
  assert.doesNotMatch(html, /allow-same-origin/, '不能给同源权限，否则模型脚本能读父页面');
  assert.match(html, /人工审核/, '人工审核题不能标成通过/未过');
  assert.match(html, /1 张图人工审核/);
  // srcdoc 必须整体转义，不能提前闭合属性把标签注进报告
  assert.doesNotMatch(html, /srcdoc="<html>/);
  assert.match(html, /srcdoc="&lt;html&gt;/);
});
