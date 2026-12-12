import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { preview } from './wall-preview.mjs';

const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  .find(path => path && existsSync(path));

describe('中控台交互', { skip: !chrome }, () => {
  let browser, server, url;
  before(async () => {
    server = preview().listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${server.address().port}/wall.html`;
    browser = await chromium.launch({ executablePath: chrome });
  });
  after(async () => {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  });
  async function open(t, search = '', { noGL = false } = {}) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    page.setDefaultTimeout(4500);
    await page.clock.install();
    if (noGL) await page.addInitScript(() => {
      const context = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type === 'webgl2' ? null : context.call(this, type, ...args);
      };
    });
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); this.readyState = 1; window.stream = this; }
      };
    });
    await page.goto(url + search);
    await page.waitForSelector('.mx-row');
    return page;
  }

  test('WebGL 不可用时仍可筛选、查看趋势和详情', async t => {
    const p = await open(t, '', { noGL: true });
    await p.waitForSelector('#orbit.offline');
    await p.click('[data-state=down]');
    assert.equal(await p.locator('.mx-row').count(), 1);
    assert.ok(await p.isVisible('#trend svg'));
    await p.click('.mx-row');
    assert.ok(await p.isVisible('#drawer'));
  });

  test('3D 画布持续渲染，暂停后保持静止，点击节点打开对应目标', async t => {
    const p = await open(t);
    if (!await p.evaluate(() => !!document.createElement('canvas').getContext('webgl2'))) {
      return t.skip('设备没有 WebGL 2');
    }
    await p.waitForSelector('#orbit.ready');
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await p.setViewportSize({ width, height });
      const canvas = p.locator('#earth');
      await p.waitForTimeout(240);
      const a = await canvas.screenshot();
      await p.waitForTimeout(200);
      assert.ok(!a.equals(await canvas.screenshot()), '地球应持续运动');
      await p.click('#motion');
      await p.waitForTimeout(100);
      const frozen = await canvas.screenshot();
      assert.ok(frozen.equals(await canvas.screenshot()), '暂停时画面应保持一致');
      await p.click('#recenter');
      const box = await canvas.boundingBox();
      const radius = Math.min(box.height / 2.62, box.width / 4.38);
      // Slot 0 of the first orbit after recentering.
      const angle = .16 / 11 * Math.PI * 2;
      const dx = 1.73 * Math.cos(angle), dy = -.22 * 1.73 * Math.sin(angle);
      const x = box.x + box.width / 2 + radius * (dx * Math.cos(.31) - dy * Math.sin(.31));
      const y = box.y + box.height / 2 - radius * (dy * Math.cos(.31) + dx * Math.sin(.31));
      await p.mouse.move(x, y);
      assert.match(await p.textContent('#orbitTip'), /星云科技/);
      await p.mouse.click(x, y);
      await p.waitForSelector('#drawer:not([hidden])');
      assert.match(await p.textContent('#drawerTitle'), /星云科技/);
      await p.keyboard.press('Escape');
      await p.click('#motion');
    }
  });

  test('完整列表和每行 24 格，无轮播，SSE、刷新与改宽度不重置页码', async t => {
    const p = await open(t);
    assert.equal(await p.locator('.mx-row').count(), 33);
    assert.equal(await p.locator('.mx-row .bars i').count(), 33 * 24);
    await p.selectOption('#trendTarget', 'target-31');
    await p.selectOption('#hours', { label: '6h' });
    assert.equal(await p.locator('.hints span').count(), 6);
    await p.selectOption('#pageSize', '10');
    await p.click('#next');
    await p.clock.fastForward(16000);
    assert.equal(await p.textContent('#pageText'), '2 / 4');
    await p.evaluate(() => window.stream.dispatchEvent(new MessageEvent('state', { data: JSON.stringify({
      targetId: 'target-10', state: 'down', lastProbeAt: Date.now(), score: 15
    }) })));
    assert.equal(await p.locator('.mx-row .state').first().textContent(), '故障');
    await Promise.all([p.waitForResponse(r => r.url().includes('/overview')),
      p.evaluate(() => window.stream.dispatchEvent(new MessageEvent('incident', { data: '{}' })))]);
    await p.setViewportSize({ width: 1190, height: 735 });
    assert.equal(await p.inputValue('#trendTarget'), 'target-31');
    assert.equal(await p.textContent('#pageText'), '2 / 4');
    await p.click('#prev');
    await p.selectOption('#sort', 'severity');
    assert.equal(await p.locator('.mx-row .state').first().textContent(), '故障');
    await p.fill('#searchInput', '备用模型');
    assert.equal(await p.locator('.mx-row').count(), 1);
    await p.click('[data-f=up]');
    assert.match(await p.textContent('#matrix'), /没有符合/);
    await p.click('[data-f=disabled]');
    assert.equal(await p.locator('.mx-row').isDisabled(), true);
  });

  test('抽屉、紧凑行距、导航和移动端布局', async t => {
    const p = await open(t);
    assert.equal(await p.isVisible('.ui-sidebar'), false);
    await p.click('#uiMenu');
    await p.waitForSelector('.ui-sidebar');
    await p.keyboard.press('Escape');
    await p.waitForSelector('.ui-sidebar', { state: 'hidden' });
    await p.keyboard.press('Control+k');
    assert.ok(await p.isVisible('.ui-command'));
    await p.keyboard.press('Escape');
    await p.click('#density');
    await p.click('#collapse');
    assert.equal(await p.isVisible('#overview'), false);
    assert.ok((await p.locator('.mx-row').first().boundingBox()).height < 45);
    await p.click('#collapse');
    await p.locator('.mx-row').first().click();
    assert.equal(await p.locator('.dv-chain li').count(), 4);
    assert.equal(await p.locator('.dv-links a').count(), 3);
    await p.keyboard.press('Escape');
    await p.evaluate(() => {
      const data = structuredClone(window.__llmWall.state());
      data.cards[0].model = 'long-name-'.repeat(15);
      data.cards[0].channel = '测试渠道'.repeat(25);
      window.__llmWall.render(data);
    });
    for (const width of [1920, 1325, 1141, 961, 768, 390, 320]) {
      await p.setViewportSize({ width, height: 820 });
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${width}px`);
    }
  });

  test('投屏隐藏操作，退出后恢复；空数据不标为运行正常', async t => {
    const p = await open(t, '?kiosk=1');
    await p.locator('.mx-row').first().click();
    assert.equal(await p.isVisible('#probeBtn'), false);
    await p.keyboard.press('Escape');
    await p.keyboard.press('Escape');
    assert.ok(await p.isVisible('#uiMenu'));
    await p.evaluate(() => window.__llmWall.render({ cards: [], summary: {} }));
    assert.equal(await p.textContent('#sysBadge'), '暂无监控');
  });
});
