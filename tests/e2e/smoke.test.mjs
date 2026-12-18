/**
 * 前端冒烟测试（E2E）
 *
 * 目的：重构后前端大量逻辑从 HTML 内联脚本搬到 public/ui 与 public/pages，
 * 单元测试（tests/*.test.mjs）只覆盖后端，页面壳层/导航/跳转一旦回归没有人兜底。
 * 这里只做「页面能起、壳层在、控制台干净、关键交互能用」的冒烟级别验证，
 * 不做像素比对，也不依赖真实 API Key。
 *
 * 运行：npm run test:e2e
 * 浏览器：优先用环境变量 CHROME_PATH，其次常见系统路径；都没有则整组跳过（不判失败）。
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.E2E_PORT || 3299);
const BASE = `http://127.0.0.1:${PORT}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || '';
}

const CHROME = findChrome();

/* 页面清单：路径 + 期望的 h1 片段 */
const PAGES = [
  ['/', '模型速度测试'],
  ['/wall.html', '实时运行中控台'],
  ['/monitor.html', '渠道资产'],
  ['/concurrency.html', '并发压测工作台'],
  ['/verify.html', '模型验真工作台'],
  ['/tools.html', '工具调用诊断'],
  ['/eval.html', '语言质量评估'],
  ['/chat.html', '聊天'],
  ['/tts.html', '语音合成工作台'],
  ['/pipeline.html', '语音链路联调'],
  ['/voice.html', '实时语音对话']
];

describe('前端冒烟', { skip: CHROME ? false : '未找到 Chromium，跳过（可设 CHROME_PATH）' }, () => {
  let server;
  let browser;

  before(async () => {
    server = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', VAD_PORT: String(PORT + 1) },
      stdio: 'ignore'
    });
    // 等 /api/health 就绪，最多 20s
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(BASE + '/api/health');
        if (r.ok) break;
      } catch { /* 还没起来 */ }
      await delay(300);
    }
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  });

  after(async () => {
    if (browser) await browser.close();
    if (server) server.kill('SIGTERM');
  });

  async function openPage(path) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));
    const resp = await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);
    return { ctx, page, resp, errors };
  }

  test('全部页面返回 200 且注入统一外壳', async () => {
    for (const [path, title] of PAGES) {
      const { ctx, page, resp, errors } = await openPage(path);
      assert.equal(resp.status(), 200, `${path} 状态码`);
      assert.ok(await page.$('.ui-sidebar'), `${path} 缺少侧栏`);
      assert.ok(await page.$('.ui-topbar'), `${path} 缺少顶栏`);
      const h1 = (await page.textContent('h1')) || '';
      assert.ok(h1.includes(title), `${path} 标题应为「${title}」，实际「${h1.trim()}」`);
      assert.deepEqual(errors, [], `${path} 控制台有错误`);
      await ctx.close();
    }
  });

  test('侧栏包含四个任务域与系统分组', async () => {
    const { ctx, page } = await openPage('/wall.html');
    const groups = await page.$$eval('.ui-nav-title', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(groups, ['观测', '诊断', '体验', '系统']);
    await ctx.close();
  });

  test('命令面板可打开并列出页面', async () => {
    const { ctx, page } = await openPage('/wall.html');
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(300);
    assert.ok(await page.isVisible('.ui-command'), '命令面板未显示');
    const count = await page.$$eval('.ui-command-list [data-command]', (els) => els.length);
    assert.ok(count >= 10, `命令条目过少：${count}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    assert.equal(await page.isVisible('.ui-command'), false, 'Esc 未关闭命令面板');
    await ctx.close();
  });

  test('系统分组深链能切到对应页签并高亮', async () => {
    for (const [tab, label] of [['notify', '通知出口'], ['settings', '存储与设置'], ['costs', '探测费用']]) {
      const { ctx, page } = await openPage(`/monitor.html?tab=${tab}`);
      assert.equal(await page.getAttribute('.mon-tab.on', 'data-tab'), tab);
      assert.ok(await page.isVisible(`#p-${tab}`), `${tab} 面板未显示`);
      const active = (await page.textContent('.ui-nav-link.active')) || '';
      assert.ok(active.includes(label), `侧栏高亮应为「${label}」`);
      await ctx.close();
    }
  });

  test('监控抽屉「添加渠道」可打开并用 Esc 关闭', async () => {
    const { ctx, page } = await openPage('/monitor.html');
    await page.click('text=新增渠道');
    await page.waitForTimeout(400);
    assert.equal(await page.isVisible('#channelDrawer'), true, '抽屉未打开');
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'f-name', '焦点未落在渠道名称');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    assert.equal(await page.isVisible('#channelDrawer'), false, 'Esc 未关闭抽屉');
    await ctx.close();
  });

  test('中控台抽屉渲染 L1-L4 链路并带模型上下文跳转', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const now = Date.now();
    const card = {
      id: 't1', channelId: 'c1', channel: '测试站', model: 'gpt-5.5', group: '默认', provider: 'openai',
      state: 'down', stateLabel: '故障', score: 42, since: now - 7200000,
      lastProbeAt: now - 60000, lastOkAt: now - 5400000,
      lastErrorKind: 'auth', lastErrorLabel: '鉴权失败', lastErrorMsg: '401 Unauthorized',
      lastTtft: null, consecutiveFail: 3, intervalSec: 300,
      probes24h: 120, up24h: 104, availability: 0.867, ttftAvg: 1320, p95: 9200,
      levels: ['l1', 'l2', 'l3', 'l4'],
      lastByLevel: {
        l1: { ok: true, ts: now - 60000, ttftMs: 118, totalMs: 142, errorKind: null, errorLabel: null, errorMsg: '' },
        l2: { ok: false, ts: now - 60000, ttftMs: null, totalMs: 310, errorKind: 'auth', errorLabel: '鉴权失败', errorMsg: '401' },
        l3: null,
        l4: null
      },
      series: Array.from({ length: 24 }, (_, i) => ({
        t: now - (23 - i) * 3600000, total: 6, up: i > 20 ? 0 : 6, down: i > 20 ? 6 : 0, ttft: i > 20 ? null : 1100 + i * 60
      }))
    };
    const overview = {
      ok: true, generatedAt: now, paused: false,
      summary: { total: 1, up: 0, degraded: 0, down: 1, recovering: 0, unknown: 0, availability: 0.867, p95: 9200, probes24h: 120 },
      cards: [card], incidents: [], events: []
    };
    await page.route('**/api/monitor/overview*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(overview) }));
    await page.route('**/api/monitor/probes*', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, probes: [] }) }));
    await page.route('**/api/monitor/stream*', (r) => r.abort());
    await page.goto(BASE + '/wall.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    await page.click('.mx-row');
    await page.waitForTimeout(700);

    const steps = await page.$$eval('.dv-chain .dv-step', (els) => els.map((e) => e.className.replace('dv-step ', '') + ':' + e.innerText.replace(/\n+/g, ' ').trim()));
    assert.equal(steps.length, 4, '分层链路应为 4 条');
    assert.ok(steps[0].startsWith('ok'), 'L1 应为通过：' + steps[0]);
    assert.ok(steps[1].startsWith('bad'), 'L2 应为失败：' + steps[1]);
    assert.ok(steps[2].startsWith('skip') && steps[2].includes('未到达'), 'L3 应标记未到达：' + steps[2]);

    const links = await page.$$eval('.dv-links a', (els) => els.map((a) => a.getAttribute('href')));
    assert.equal(links.length, 3, '应有三个诊断跳转');
    assert.ok(links.every((h) => h.includes('model=gpt-5.5')), '跳转应带模型参数：' + links.join(','));
    await ctx.close();
  });

  test('诊断页支持 ?model= 预填', async () => {
    for (const path of ['/index.html?model=claude-opus-4.8', '/concurrency.html?model=gpt-5.5', '/verify.html?model=qwen-max']) {
      const { ctx, page } = await openPage(path);
      const val = await page.inputValue('#modelName');
      assert.ok(val === path.split('model=')[1], `${path} 预填失败，实际「${val}」`);
      await ctx.close();
    }
  });

  test('移动端 390px 无横向溢出', async () => {
    for (const path of ['/wall.html', '/monitor.html']) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      const page = await ctx.newPage();
      await page.goto(BASE + path, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(900);
      const ovf = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.equal(ovf, 0, `${path} 出现横向溢出 ${ovf}px`);
      await ctx.close();
    }
  });
});
