/**
 * 经典评估页面回归：裁判必须能像被测模型一样，从已保存渠道直接载入，
 * 并继承该渠道的 url/key/model 与 thinking 设置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [html, js] = await Promise.all([
  readFile(new URL('../public/eval.html', import.meta.url), 'utf8'),
  readFile(new URL('../public/eval.js', import.meta.url), 'utf8')
]);

test('经典评估裁判区有已保存渠道选择器，且放在 + 添加裁判 旁', () => {
  assert.match(html, /id="judgeChannelPick"/);
  assert.match(html, /从已保存渠道载入裁判…/);
  assert.match(html, /id="addJudge"[^>]*>\+ 添加裁判<\/button>[\s\S]{0,240}id="judgeChannelPick"/);
  assert.match(html, /aria-label="从已保存渠道载入裁判模型"/);
  // 被测模型原有的渠道载入不能被替换掉
  assert.match(html, /id="channelPick"/);
});

test('选择裁判渠道会新增完整裁判行并携带 thinking；手动 + 添加裁判 仍为空行', () => {
  // 渠道列表同时填充两个选择器
  assert.match(js, /\$\('judgeChannelPick'\)/);
  assert.match(js, /judgePick\.innerHTML\s*=\s*'<option value="">从已保存渠道载入裁判…<\/option>'/);
  // onchange 用渠道的 name/url/apiKey/model/thinking 调 addJudgeRow，并清空选择器、刷新估算
  assert.match(js, /judgePick\.onchange\s*=\s*\(\)\s*=>\s*\{[\s\S]{0,520}addJudgeRow\(c\.name \|\| c\.model, c\.url, c\.apiKey \|\| '', c\.model, c\.thinking\)[\s\S]{0,140}updateEstimate\(\)/);
  // addJudgeRow 接受渠道参数并填入字段 + 思考控件
  assert.match(js, /function addJudgeRow\(label, url, key, model, thinking\)/);
  assert.match(js, /data-k="label"[^>]*value="' \+ esc\(label \|\| ''\) \+ '"/);
  assert.match(js, /data-k="url"[^>]*value="' \+ esc\(url \|\| ''\) \+ '"/);
  assert.match(js, /data-k="key"[^>]*value="' \+ esc\(key \|\| ''\) \+ '"/);
  assert.match(js, /data-k="model"[^>]*value="' \+ esc\(model \|\| ''\) \+ '"/);
  assert.match(js, /function addJudgeRow[\s\S]{0,900}thinkingControlsHtml\(thinking\)/);
  // “+ 添加裁判”必须是零参调用，不能把 MouseEvent 当 label
  assert.match(js, /\$\('addJudge'\)\.onclick\s*=\s*\(\)\s*=>\s*addJudgeRow\(\)/);
  assert.doesNotMatch(js, /\$\('addJudge'\)\.onclick\s*=\s*addJudgeRow\s*;/);
});
