/**
 * 伴侣选型前端静态检查（不启动浏览器）。
 *
 * 目标：在 E2E 之外提供快速、稳定的护栏：
 *  - eval.html 的接入点与经典 tabs 必须同时存在，互不破坏；
 *  - eval-companion.js 不使用 innerHTML/confirm 等不安全或破坏体验的 API；
 *  - 关键稳定测试钩子（#id / data-ce-*）不被误删；
 *  - 偏好只保存渠道引用，不落盘 apiKey/url/model；
 *  - CSS 严格限定在 #companionRoot / .ce-* 命名空间，经典页面不受影响。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const htmlPath = fileURLToPath(new URL('public/eval.html', root));
const jsPath = fileURLToPath(new URL('public/eval-companion.js', root));
const cssPath = fileURLToPath(new URL('public/pages/eval-companion.css', root));

const [html, js, css] = await Promise.all([
  readFile(htmlPath, 'utf8'),
  readFile(jsPath, 'utf8'),
  readFile(cssPath, 'utf8')
]);

test('前端文件存在且规模合理', async () => {
  for (const p of [htmlPath, jsPath, cssPath]) {
    const s = await stat(p);
    assert.ok(s.isFile(), p + ' 必须是文件');
    assert.ok(s.size > 1000, p + ' 文件过小，疑似被截断');
  }
  assert.ok(js.length > 150000, 'eval-companion.js 内容过短');
  assert.ok(css.length > 30000, 'eval-companion.css 内容过短');
});

test('eval.html 同时保留经典 tabs 与伴侣选型接入点', () => {
  for (const id of ['tabs', 'tab-run', 'tab-result', 'tab-human', 'tab-calib']) {
    assert.match(html, new RegExp('id="' + id + '"'), '经典节点 #' + id + ' 不能删除');
  }
  assert.match(html, /<link rel="stylesheet" href="\/pages\/eval-companion\.css">/);
  assert.match(html, /<script src="\/eval-companion\.js" defer><\/script>/);
  assert.match(html, /id="ceModeSwitch"[^>]*role="group"/);
  assert.match(html, /data-ce-mode="companion"/);
  assert.match(html, /data-ce-mode="classic"/);
  assert.match(html, /id="ceModeReason"/);
  assert.match(html, /id="companionRoot"[^>]*hidden/);
  // 脚本缺失时经典页仍可用的降级：伴侣根节点必须初始 hidden，经典 tabs 默认可见
  assert.doesNotMatch(html, /id="tabs"[^>]*hidden/);
  assert.doesNotMatch(html, /id="companionRoot"[^>]*style="display:\s*block/);
});

test('eval-companion.js 通过 node --check 且不使用危险 DOM/确认 API', () => {
  execFileSync(process.execPath, ['--check', jsPath], { stdio: 'pipe' });
  // 去掉注释后再查：允许注释里出现“不使用 innerHTML”这类说明文字
  const code = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  assert.doesNotMatch(code, /\binnerHTML\b/);
  assert.doesNotMatch(code, /\bouterHTML\b/);
  assert.doesNotMatch(code, /\binsertAdjacentHTML\b/);
  assert.doesNotMatch(code, /\bdocument\.write\b/);
  assert.doesNotMatch(code, /\bnew Function\b/);
  assert.doesNotMatch(code, /\bwindow\.confirm\b/);
  assert.doesNotMatch(code, /\bwindow\.alert\b/);
  assert.doesNotMatch(code, /\bwindow\.prompt\b/);
  assert.match(js, /textContent/, '动态文本应走 textContent / 文本节点');
  assert.match(js, /data-ce-active-mode/, '模式互斥属性应被脚本维护');
});

test('伴侣选型稳定测试钩子齐全', () => {
  const ids = [
    'ceConfigView', 'ceReview', 'ceReport', 'ceHistory',
    'ceEstimate', 'ceEstimateCalls', 'ceStartBtn', 'ceStartHint',
    'ceConfirm', 'ceMaxCalls', 'ceConfirmStart', 'ceConfirmCancel', 'ceConfirmError',
    'ceProgress', 'ceStopBtn',
    'ceCardPersona', 'ceCardContext', 'ceCardLeft', 'ceCardRight',
    'ceReviewProgress', 'ceUndoBtn', 'ceRevealBtn', 'ceExpandToggle',
    'ceExportSummary', 'ceExportFull', 'ceDeleteRun', 'ceDeleteConfirm',
    'ceDeleteConfirmCancel', 'ceDeleteConfirmOk',
    'ceHistoryRefresh', 'ceHistoryMore'
  ];
  for (const id of ids) assert.ok(js.includes("'" + id + "'") || js.includes('"' + id + '"') || js.includes(id), '缺少钩子 #' + id);
  const dataAttrs = [
    'data-ce-view', 'data-ce-vote', 'data-ce-tag', 'data-ce-evidence',
    'data-ce-pair', 'data-ce-pair-toggle', 'data-ce-risk', 'data-ce-risk-disposition',
    'data-ce-run-id', 'data-ce-history-tab', 'data-ce-mode', 'data-ce-review-action'
  ];
  for (const attr of dataAttrs) assert.ok(js.includes(attr), '缺少稳定选择器 ' + attr);
});

test('盲评与揭榜前的安全文案/行为存在', () => {
  assert.match(js, /盲评中不显示模型身份、分数、风险高亮或左右来源/);
  assert.match(js, /固定历史（短题共享；甲、乙看到的历史完全相同）/);
  assert.match(js, /已省略部分轮次/, '长卡默认窗口应明确提示省略');
  assert.match(js, /确认后已发出的请求无法撤回/);
  assert.match(js, /不会自动重放/);
  assert.match(js, /未测/, '未测候选必须显示“未测”而不是 0 分');
  assert.match(js, /费用未知/);
  assert.match(js, /本批没有人工票记录/);
  assert.match(js, /STALE_REVISION/);
  assert.match(js, /NOT_REVIEWED_CARD/);
  assert.match(js, /ACTIVE_RUN/);
  // 不展示服务端原始 revision 数字（内部并发控制字段）
  assert.doesNotMatch(js, /'rev '\s*\+/);
});

test('进入伴侣配置视图会自动补一次估算（防止首屏卡在 loading）', () => {
  assert.match(js, /function ensureEstimateScheduled\(\)/);
  const entry = js.indexOf('function renderCurrentViewForModeEntry()');
  assert.ok(entry > 0);
  const entryBody = js.slice(entry, js.indexOf('function switchMode', entry));
  assert.match(entryBody, /ensureEstimateScheduled\(\)/, '模式切换进入 config 时应补估算');
  const subnav = js.indexOf('function handleSubnav(name)');
  assert.ok(subnav > 0);
  const subnavBody = js.slice(subnav, js.indexOf('/* ────────────────────────── 配置事件', subnav));
  assert.match(subnavBody, /ensureEstimateScheduled\(\)/, '点击“配置与运行”时应补估算');
});

test('本地偏好只保存渠道引用，不保存 apiKey/url/model', () => {
  assert.match(js, /localStorage\.setItem\(PREFS_KEY/);
  const start = js.indexOf('function savePrefs()');
  assert.ok(start > 0);
  const end = js.indexOf('\n  }', start);
  const body = js.slice(start, end + 4);
  assert.doesNotMatch(body, /apiKey/i);
  assert.doesNotMatch(body, /\burl\b/);
  assert.doesNotMatch(body, /\bmodel\b/);
  assert.match(body, /channelRefFor/);
  // 渠道引用本身只允许索引/id/名称
  const refStart = js.indexOf('function channelRefFor(row)');
  assert.ok(refStart > 0);
  const refBody = js.slice(refStart, js.indexOf('\n  }', refStart) + 4);
  assert.match(refBody, /channelIndex/);
  assert.match(refBody, /channelId/);
  assert.match(refBody, /channelName/);
  assert.doesNotMatch(refBody, /apiKey/i);
});

test('eval-companion.css 严格限定作用域且与经典界面互斥', () => {
  assert.match(css, /html\[data-ce-active-mode="companion"\] #tabs/);
  for (const id of ['#tab-run', '#tab-result', '#tab-human', '#tab-calib']) {
    assert.ok(css.includes(id), '模式互斥缺少 ' + id);
  }
  assert.match(css, /html\[data-ce-active-mode="companion"\][\s\S]{0,400}display:\s*none\s*!important/);
  assert.match(css, /#companionRoot/);
  assert.match(css, /\.ce-mode-switch/);
  assert.match(css, /html\.ce-modal-open/);
  assert.match(css, /@media \(max-width: 860px\)/);
  assert.match(css, /@media \(max-width: 560px\)/);
  // 不允许出现会污染经典页的裸选择器
  assert.doesNotMatch(css, /(^|\n)#tabs\s*\{/);
  assert.doesNotMatch(css, /(^|\n)body\s*\{/);
  assert.doesNotMatch(css, /(^|\n)\.tabs\s*\{/);
  assert.doesNotMatch(css, /(^|\n)\.container\s*\{/);
});

test('伴侣脚本不引用真实外部地址或密钥常量', () => {
  assert.doesNotMatch(js, /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis/i);
  assert.doesNotMatch(js, /sk-[A-Za-z0-9]{20,}/);
});
