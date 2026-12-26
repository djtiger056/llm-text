/**
 * 伴侣选型 v1 端到端测试（真实 Chrome + 本地假上游 + 最小 Express 壳）
 *
 * 覆盖计划 §13 的 A01/A02/A05/A06/A10/A13/A15：
 *  - 两视口（1440×900 / 390×844）：配置→估算→确认→运行→盲评前无分数→刷新不重跑→
 *    撤回/重投→揭榜→报告→摘要/全文导出→历史查看；
 *  - 盲评中刷新只恢复队列、不重新派发收费请求；
 *  - ?mode=classic 默认回经典、?legacy=1 进旧壳并能实际打开一份经典结果；
 *  - 所有请求只发往本机；密钥不出现在 DOM/下载文件里。
 *
 * 浏览器：优先 CHROME_PATH，其次常见路径；都没有则整组跳过（不能写成“已通过”）。
 * 运行：node --test tests/e2e/eval-companion.test.mjs
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import express from 'express';
import { startMockUpstream } from '../helpers/companion-upstream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const baseTmp = tmpdir();
const workRoot = await mkdtemp(join(baseTmp, '01llmtext-companion-eval-t09-'));
process.env.EVAL_DIR = join(workRoot, 'eval');
process.env.TEMP = process.env.TMP = process.env.TMPDIR = workRoot;
process.env.LOG_DIR = join(workRoot, 'logs');
process.env.MONITOR_DATA_DIR = join(workRoot, 'monitor');
process.env.NODE_DISABLE_COMPILE_CACHE = '1';
await mkdir(join(workRoot, 'logs'), { recursive: true });
await mkdir(join(workRoot, 'monitor'), { recursive: true });

const { createEvalRouter } = await import('../../eval/index.js');
const { createCompanionResponder } = await import('../helpers/companion-mock.mjs');

function findChrome() {
  return [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean).find(p => existsSync(p)) || '';
}
const CHROME = findChrome();

const SECRETS = {
  reference: 'sk-e2e-ref-AAAA-1111',
  candidate: 'sk-e2e-new-BBBB-2222',
  judge: 'sk-e2e-judge-CCCC-3333'
};

function seedChannels(up) {
  return [
    { id: 'e2e-ref', name: '现任A', url: up.url, model: 'model-0', apiKey: SECRETS.reference },
    { id: 'e2e-new', name: '候选B', url: up.url, model: 'model-1', apiKey: SECRETS.candidate },
    { id: 'e2e-judge', name: '裁判C', url: up.url, model: 'judge-x', apiKey: SECRETS.judge }
  ];
}

const VERDICT_TEXT = ['值得小范围试用', '暂不替换', '证据不足', '暂缓'];
const ALLOWED_VERDICTS = ['trial', 'keep', 'insufficient', 'hold'];

describe('伴侣选型 E2E', { skip: CHROME ? false : '未找到 Chromium，跳过（可设 CHROME_PATH）' }, () => {
  let server = null;
  let base = '';
  let up = null;
  let responder = null;
  let browser = null;
  let classicRunId = '';

  const apiJson = async (path, opts = {}) => {
    const r = await fetch(base + path, {
      method: opts.method || 'GET',
      headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ndjson */ }
    return { status: r.status, headers: r.headers, text, json };
  };

  before(async () => {
    responder = createCompanionResponder({
      prefer: 'challenger',
      roleByModel: { 'model-0': 'reference', 'model-1': 'challenger' }
    });
    up = await startMockUpstream({ handler: responder.handler });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api/eval', createEvalRouter({ companion: { enabled: true } }));
    app.get('/api/health', (req, res) => res.json({ ok: true }));
    app.get('/api/channels', (req, res) => res.json({ ok: true, channels: [] }));
    app.use(express.static(join(ROOT, 'public')));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    base = `http://127.0.0.1:${server.address().port}`;
    // 先造一份经典评测结果，供 ?legacy=1 打开（T01 的 null-safe 渲染实际跑一遍）
    const classic = await apiJson('/api/eval/run/sync', {
      method: 'POST',
      body: {
        models: [{ label: '经典模型', url: up.url, apiKey: 'sk-classic-key', model: 'model-0' }],
        judges: [],
        personaId: 'xiaoman',
        scenarioIds: ['daily'],
        dialoguesPerScenario: 1,
        turns: 6,
        temperature: 0.8,
        maxTokens: 400,
        profile: 'chat',
        userMode: 'scripted',
        simulator: null
      }
    });
    assert.equal(classic.status, 200, classic.text.slice(0, 300));
    classicRunId = classic.json.run.id;
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  });

  after(async () => {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try { if (server) { server.close(); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } } catch { /* ignore */ }
    try { if (up) await up.close(); } catch { /* ignore */ }
    if (/01llmtext-companion-eval-t09-[A-Za-z0-9]+$/.test(workRoot) && workRoot.startsWith(baseTmp)) {
      await rm(workRoot, { recursive: true, force: true });
    }
  });

  async function newPage(viewport) {
    const ctx = await browser.newContext({ viewport, acceptDownloads: true, locale: 'zh-CN' });
    const external = [];
    await ctx.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return route.continue();
      external.push(u.href);
      return route.abort();
    });
    await ctx.addInitScript((channels) => {
      localStorage.setItem('llm-channels-v1', JSON.stringify(channels));
    }, seedChannels(up));
    const page = await ctx.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    return { ctx, page, pageErrors, consoleErrors, external };
  }

  async function openCompanion(page) {
    await page.goto(base + '/eval.html', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#companionRoot', { state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-ce-active-mode') === 'companion', null, { timeout: 15000 });
    await page.waitForSelector('#ceConfigView', { state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => {
      const el = document.querySelector('#ceEstimate');
      return !!el && el.getAttribute('data-ce-estimate-state') === 'ready';
    }, null, { timeout: 15000 });
  }

  async function waitEstimate(page, expectedMax) {
    await page.waitForFunction((expected) => {
      const est = document.querySelector('#ceEstimate');
      const calls = document.querySelector('#ceEstimateCalls');
      return !!est && est.getAttribute('data-ce-estimate-state') === 'ready'
        && !!calls && calls.getAttribute('data-ce-max-calls') === String(expected);
    }, expectedMax, { timeout: 20000 });
    await page.waitForFunction(() => {
      const btn = document.querySelector('#ceStartBtn');
      return !!btn && btn.disabled === false;
    }, null, { timeout: 20000 });
  }

  async function getRunByStatus(status, mode = 'full') {
    const out = await apiJson('/api/eval/companion/runs?limit=30');
    assert.equal(out.status, 200);
    const hit = (out.json.runs || []).find(r => r.status === status && r.mode === mode);
    assert.ok(hit, `找不到 status=${status} mode=${mode} 的新版批次`);
    return hit;
  }

  async function voteAndReveal(page, runId) {
    // 刷新后从历史继续盲评
    await page.click('[data-ce-view="history"]');
    await page.waitForSelector('#ceHistory', { state: 'visible', timeout: 15000 });
    const item = page.locator(`[data-ce-run-id="${runId}"]`);
    await item.waitFor({ state: 'visible', timeout: 15000 });
    await item.locator('[data-ce-action="review"]').click();
    await page.waitForSelector('#ceReview', { state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => /第\s*1\s*\/\s*2\s*张/.test(document.querySelector('#ceReviewProgress')?.textContent || ''), null, { timeout: 15000 });

    // 盲评前：界面不出现模型名/结论/分数；服务端 DTO 也无 report
    const reviewText = await page.textContent('#ceReview');
    for (const leak of ['现任A', '候选B', '裁判C', 'challenger_win', 'reference_win', ...VERDICT_TEXT]) {
      assert.equal(reviewText.includes(leak), false, `盲评界面泄漏 ${leak}`);
    }
    assert.equal(await page.locator('#ceReview [data-ce-verdict]').count(), 0, '盲评前不应出现结论块');
    const dto = await apiJson(`/api/eval/companion/runs/${runId}`);
    assert.equal(dto.json.revealed, false);
    assert.equal(dto.json.report, undefined);
    const dtoText = JSON.stringify(dto.json);
    for (const leak of ['现任A', '候选B', 'model-0', 'model-1', 'challenger_win', 'verdicts']) {
      assert.equal(dtoText.includes(leak), false, `盲评前 DTO 泄漏 ${leak}`);
    }

    // 移动端/桌面：卡片与投票栏可见，不被固定栏遮挡
    await page.locator('#ceCardPersona').scrollIntoViewIfNeeded();
    const personaCovered = await page.evaluate(() => {
      const el = document.querySelector('#ceCardPersona');
      if (!el) return true;
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(8, r.height / 2));
      return !(top && (top === el || el.contains(top)));
    });
    assert.equal(personaCovered, false, '人物卡被固定栏遮挡');
    assert.equal(await page.locator('.ce-vote-dock').isVisible(), true, '投票栏不可见');

    // 第一张：键盘 1 = 左侧；撤回后左右内容不重排，再投一次
    const left1 = (await page.textContent('#ceCardLeft')).trim();
    const right1 = (await page.textContent('#ceCardRight')).trim();
    assert.ok(left1.length > 0 && right1.length > 0);
    await page.keyboard.press('1');
    await page.waitForFunction(() => /第\s*2\s*\/\s*2\s*张/.test(document.querySelector('#ceReviewProgress')?.textContent || ''), null, { timeout: 15000 });
    await page.click('#ceUndoBtn');
    await page.waitForFunction(() => /第\s*1\s*\/\s*2\s*张/.test(document.querySelector('#ceReviewProgress')?.textContent || ''), null, { timeout: 15000 });
    assert.equal((await page.textContent('#ceCardLeft')).trim(), left1, '撤回后左侧内容变了');
    assert.equal((await page.textContent('#ceCardRight')).trim(), right1, '撤回后右侧内容变了');
    await page.click('[data-ce-vote="left"]');
    await page.waitForFunction(() => /第\s*2\s*\/\s*2\s*张/.test(document.querySelector('#ceReviewProgress')?.textContent || ''), null, { timeout: 15000 });
    // 第二张：点击右侧
    await page.click('[data-ce-vote="right"]');
    await page.waitForFunction(() => {
      const btn = document.querySelector('#ceRevealBtn');
      return !!btn && btn.disabled === false;
    }, null, { timeout: 15000 });
    // 底部投票栏不遮最后一条轮次
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const dockOverlap = await page.evaluate(() => {
      const turns = [...document.querySelectorAll('#ceCardLeft [data-ce-turn], #ceCardRight [data-ce-turn]')];
      const dock = document.querySelector('.ce-vote-dock');
      if (!turns.length || !dock) return false;
      const last = turns[turns.length - 1];
      const r = last.getBoundingClientRect();
      const d = dock.getBoundingClientRect();
      return r.bottom > d.top + 1 && r.top < d.bottom;
    });
    assert.equal(dockOverlap, false, '固定投票栏遮挡最后一轮');
    await page.click('#ceRevealBtn');
    await page.waitForSelector('#ceReport', { state: 'visible', timeout: 15000 });
    await page.waitForSelector('#ceReport [data-ce-verdict="im"]', { state: 'visible', timeout: 15000 });
    await page.waitForSelector('#ceReport [data-ce-verdict="rp"]', { state: 'visible', timeout: 15000 });
  }

  async function checkReportAndExports(page, runId, viewport) {
    const verdicts = await page.$$eval('#ceReport [data-ce-verdict]', els => els.map(e => ({
      track: e.getAttribute('data-ce-verdict'),
      value: e.getAttribute('data-ce-verdict-value'),
      text: (e.textContent || '').trim()
    })));
    assert.equal(verdicts.length, 2);
    for (const v of verdicts) {
      assert.equal(ALLOWED_VERDICTS.includes(v.value), true, `未知结论 ${v.track}:${v.value}`);
      assert.ok(v.text.length > 0);
    }
    // 量化语言分：每张结论卡显示本线分数；报告有每个候选的 0–100 综合/IM/RP 分
    assert.ok(verdicts.every(v => v.text.includes('语言分')), '每张结论卡都应显示本线语言分');
    const scoreCards = await page.$$eval('#ceReport [data-ce-score-candidate]', els => els.map(e => ({
      id: e.getAttribute('data-ce-score-candidate'),
      overall: e.getAttribute('data-ce-score-overall'),
      text: (e.textContent || '').trim()
    })));
    assert.equal(scoreCards.length, 2, '参照 + 候选各一张语言分卡');
    for (const card of scoreCards) {
      assert.ok(card.text.includes('综合语言分'));
      assert.ok(card.text.includes('IM') && card.text.includes('RP'));
      if (card.overall !== '') {
        const n = Number(card.overall);
        assert.ok(Number.isInteger(n) && n >= 0 && n <= 100, '语言分必须在 0–100：' + card.overall);
      }
    }
    const reportText = await page.textContent('#ceReport');
    assert.ok(reportText.includes('现任A'));
    assert.ok(reportText.includes('候选B'));
    assert.ok(reportText.includes('费用未知'), '缺单价时报告应明说费用未知');
    for (const secret of Object.values(SECRETS)) {
      assert.equal((await page.content()).includes(secret), false, '页面不得出现 API Key');
    }
    // 无横向溢出
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${viewport.width}px 视口出现横向滚动 ${overflow}px`);

    // 摘要导出：不含 samples/suite/ledger；全文导出：含 samples 与证据原句
    const dlSummary = page.waitForEvent('download');
    await page.click('#ceExportSummary');
    const dSummary = await dlSummary;
    const summary = JSON.parse(await readFile(await dSummary.path(), 'utf8'));
    assert.equal(summary.detail, 'summary');
    assert.equal('samples' in summary, false);
    assert.equal('suite' in summary, false);
    assert.equal('ledger' in summary, false);
    assert.ok(summary.scores && summary.scores.candidates.length === 2, '摘要导出应带语言分');
    assert.equal(summary.scores.scale.neutral, 50);
    assert.equal(JSON.stringify(summary).includes('sk-e2e-'), false);
    assert.ok((dSummary.suggestedFilename() || '').includes(runId), '导出文件名应含 runId');

    const dlFull = page.waitForEvent('download');
    await page.click('#ceExportFull');
    const dFull = await dlFull;
    const full = JSON.parse(await readFile(await dFull.path(), 'utf8'));
    assert.equal(full.detail, 'full');
    assert.ok(Array.isArray(full.samples) && full.samples.length === 36);
    assert.ok(full.samples.some(s => (s.turns || []).some(t => String(t.assistant || '').includes('我在听'))), '全文导出应包含对话正文');
    assert.equal(JSON.stringify(full).includes('sk-e2e-'), false);

    // 历史：揭榜后显示标签与结论；点开报告
    await page.click('[data-ce-view="history"]');
    await page.waitForSelector('#ceHistory', { state: 'visible' });
    const item = page.locator(`[data-ce-run-id="${runId}"]`);
    await item.waitFor({ state: 'visible', timeout: 15000 });
    const itemText = (await item.textContent()).replace(/\s+/g, ' ');
    assert.ok(itemText.includes('已揭榜'), '已揭榜历史应有状态标记');
    assert.ok(VERDICT_TEXT.some(v => itemText.includes(v)) || itemText.includes('结论'), '已揭榜历史应显示结论摘要');
    const hist = await apiJson('/api/eval/companion/runs?limit=30');
    const histItem = (hist.json.runs || []).find(r => r.runId === runId);
    assert.ok(histItem && histItem.revealed === true);
    assert.ok((histItem.labels || []).includes('现任A') && (histItem.labels || []).includes('候选B'), '历史 DTO 应含模型标签');
    await item.locator('[data-ce-action="view"]').click();
    await page.waitForSelector('#ceReport', { state: 'visible', timeout: 15000 });
  }

  async function runViewport(viewport, expectedMaxCalls) {
    const { ctx, page, pageErrors, consoleErrors, external } = await newPage(viewport);
    try {
      await openCompanion(page);
      // 初始无裁判估算
      await page.selectOption('#ceJudgeMode', 'judge');
      await page.waitForSelector('#ceJudgeChannel', { state: 'visible', timeout: 15000 });
      await page.selectOption('#ceJudgeChannel', '2');
      await page.selectOption('#ceReviewLimit', '2');
      await waitEstimate(page, expectedMaxCalls);

      // 确认框内容与调用上限
      await page.click('#ceStartBtn');
      await page.waitForSelector('#ceConfirm', { state: 'visible', timeout: 15000 });
      assert.equal(await page.inputValue('#ceMaxCalls'), String(expectedMaxCalls));
      const confirmText = await page.textContent('#ceConfirm');
      assert.ok(confirmText.includes('现任A') && confirmText.includes('候选B') && confirmText.includes('裁判C'));
      assert.ok(confirmText.includes('自检') || confirmText.includes('控制题'), '确认框应提示自检');
      const upstreamBefore = up.count;
      await page.click('#ceConfirmStart');
      // 等待运行结束进入盲评
      await page.waitForSelector('#ceReview', { state: 'visible', timeout: 30000 });
      await page.waitForFunction(() => /第\s*1\s*\/\s*2\s*张/.test(document.querySelector('#ceReviewProgress')?.textContent || ''), null, { timeout: 30000 });
      assert.equal(up.count - upstreamBefore, expectedMaxCalls, '实际调用数应等于确认的 maxCalls');
      const run = await getRunByStatus('reviewing');
      const runId = run.runId;

      // 盲评中刷新：不重新派发收费请求，历史可恢复
      const countBeforeReload = up.count;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#companionRoot', { state: 'visible', timeout: 15000 });
      await page.waitForFunction(() => document.documentElement.getAttribute('data-ce-active-mode') === 'companion', null, { timeout: 15000 });
      await page.waitForTimeout(1200);
      assert.equal(up.count, countBeforeReload, '刷新不得启动收费请求');

      await voteAndReveal(page, runId);
      await checkReportAndExports(page, runId, viewport);
      assert.deepEqual(pageErrors, [], `${viewport.width}px 有 pageerror`);
      assert.deepEqual(consoleErrors, [], `${viewport.width}px 有 console.error`);
      assert.deepEqual(external, [], '不得请求本机以外地址');

      // 经典/伴侣切换
      await page.click('[data-ce-mode="classic"]');
      await page.waitForFunction(() => {
        const tabs = document.querySelector('#tabs');
        const root = document.querySelector('#companionRoot');
        return !!tabs && tabs.hidden === false && !!root && root.hidden === true;
      }, null, { timeout: 10000 });
      assert.equal(await page.isVisible('#tabs'), true);
      await page.click('#tabs button[data-tab="result"]');
      await page.waitForTimeout(150);
      assert.equal(await page.isVisible('#tab-result'), true);
      await page.click('[data-ce-mode="companion"]');
      await page.waitForSelector('#companionRoot', { state: 'visible', timeout: 10000 });
    } finally {
      await ctx.close();
    }
  }

  test('1440×900：配置→估算→运行→刷新→盲评→揭榜→导出→历史', async () => {
    await runViewport({ width: 1440, height: 900 }, 162);
  });

  test('390×844：同一闭环在窄屏可用，无横向溢出/固定栏遮挡', async () => {
    // 第一批自检已缓存，第二批预算为 156
    await runViewport({ width: 390, height: 844 }, 156);
  });

  test('?mode=classic：默认经典、可切回伴侣；?legacy=1：旧壳能打开经典结果', async () => {
    const { ctx, page, pageErrors, consoleErrors } = await newPage({ width: 1440, height: 900 });
    try {
      await page.goto(base + '/eval.html?mode=classic', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#tabs', { state: 'visible', timeout: 15000 });
      await page.waitForTimeout(600);
      assert.equal(await page.isVisible('#companionRoot'), false, '?mode=classic 不应显示新版');
      assert.equal(await page.isVisible('#tabs'), true);
      const modeReason = (await page.textContent('#ceModeReason')) || '';
      assert.equal(modeReason.includes('不可用'), false, '新版可用时不应提示不可用');
      await page.click('[data-ce-mode="companion"]');
      await page.waitForSelector('#companionRoot', { state: 'visible', timeout: 15000 });
      assert.equal(await page.isVisible('#tabs'), false);
      assert.deepEqual(pageErrors, []);

      // 旧壳（?legacy=1 会由 shell 跳到 /legacy/eval.html）
      await page.goto(base + '/eval.html?legacy=1', { waitUntil: 'domcontentloaded' });
      await page.waitForURL(/\/legacy\/eval\.html/, { timeout: 15000 });
      await page.waitForSelector('#tabs', { state: 'visible', timeout: 15000 });
      assert.equal(await page.locator('#companionRoot').count(), 0, '旧壳不应有新版节点');
      await page.click('#tabs button[data-tab="calib"]');
      await page.waitForSelector('#historyList tr[data-id]', { state: 'visible', timeout: 15000 });
      const row = page.locator('#historyList tr[data-id]').first();
      await row.click();
      await page.waitForSelector('#tab-result', { state: 'visible', timeout: 15000 });
      await page.waitForTimeout(500);
      const resultText = (await page.textContent('#tab-result')) || '';
      assert.ok(resultText.includes('经典模型'), '经典结果页应显示模型名');
      assert.equal(await page.isVisible('#tabs'), true);
      assert.deepEqual(pageErrors, [], '经典/旧壳页面不应有 JS 异常');
    } finally {
      await ctx.close();
    }
  });
});
