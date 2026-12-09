import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.env.E2E_PORT || 3430);
const BASE = `http://127.0.0.1:${PORT}`;
let server, browser, temp;

before(async () => {
  temp = mkdtempSync(join(tmpdir(), 'llm-cross-port-import-'));
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...process.env, HOST: '127.0.0.1', PORT: String(PORT), VAD_PORT: String(PORT + 1), MONITOR_DATA_DIR: join(temp, 'monitor'), LOG_DIR: join(temp, 'logs') }, stdio: 'ignore' });
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) { ready = true; break; } } catch {}
    await delay(100);
  }
  assert.ok(ready, 'isolated candidate server starts');
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
});
after(async () => {
  if (browser) await browser.close();
  if (server) { const done = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGTERM'); await done; }
  if (temp) rmSync(temp, { recursive: true, force: true });
});

test('本机导入合并另一端口的服务端渠道档案，不限于监控页 localStorage', async () => {
  const records = Array.from({ length: 24 }, (_, i) => ({ id: `saved-${i}`, name: '测速保存', url: 'https://fixture.example.invalid/v1', apiKey: 'fixture-key', model: `model-${String(i + 1).padStart(2, '0')}`, createdAt: i + 1, updatedAt: i + 1 }));
  const seeded = await fetch(BASE + '/api/channels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ records }) });
  assert.equal(seeded.status, 200);

  const context = await browser.newContext();
  try {
    await context.addInitScript(() => {
      localStorage.setItem('llm-monitor-autosync-v1', '0');
      localStorage.setItem('llm-channels-v1', JSON.stringify([
        { id: 'local-1', name: 'local', url: 'https://local.example/v1', apiKey: 'local-key', model: 'local-model' },
        { id: 'local-duplicate', name: 'duplicate', url: 'https://fixture.example.invalid/v1/chat/completions', apiKey: 'fixture-key', model: 'model-01' }
      ]));
    });
    const page = await context.newPage();
    await page.goto(BASE + '/monitor.html');
    await page.locator('#importLocal').click();
    await page.getByText('从本机导入到监控', { exact: true }).waitFor();
    const hint = await page.locator('.cp-sub').textContent();
    assert.match(hint || '', /25 个模型/, `picker should include 24 shared models and one local model; got ${hint}`);
    assert.equal(await page.locator('[data-cp-key]').count(), 25);

    const importing = page.waitForResponse(response => new URL(response.url()).pathname === '/api/monitor/import');
    await page.getByRole('button', { name: '导入所选' }).click();
    const imported = await (await importing).json();
    assert.equal(imported.targets, 25);
    const channelList = await fetch(BASE + '/api/monitor/channels').then(response => response.json());
    assert.equal(channelList.channels.length, 2);
    assert.ok(channelList.channels.every(channel => channel.enabled === false));

    await page.locator('#importLocal').click();
    await page.getByRole('dialog', { name: '从本机导入到监控' }).waitFor();
    assert.equal(await page.locator('[data-cp-key]:disabled').count(), 25);
  } finally { await context.close(); }
});
