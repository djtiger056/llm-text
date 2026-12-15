import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright-core';

const base = process.env.PIPECAT_E2E_URL;
const sample = process.env.PIPECAT_E2E_WAV;
const executablePath = process.env.PIPECAT_E2E_BROWSER;
const skipBrowser = !(base && executablePath && existsSync(executablePath));
const skip = skipBrowser || !(sample && existsSync(sample));
const health = async () => (await fetch(`${base}/api/pipecat/health`)).json();

async function waitIdle() {
  let status;
  for (let i = 0; i < 80; i++) {
    status = await health();
    if (status.activeSessions === 0) return;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert.fail(`Pipecat did not release the session: ${JSON.stringify(status)}`);
}

test('Pipecat microphone loopback, interrupt, reconnect, and cleanup', { skip, timeout: 150_000 }, async () => {
  assert.equal((await health()).ready, true);
  const browser = await chromium.launch({ executablePath, args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${sample}`,
    '--autoplay-policy=no-user-gesture-required',
  ] });
  let page;
  try {
    const context = await browser.newContext({ permissions: ['microphone'], acceptDownloads: false });
    page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(`${base}/pipecat-voice.html`);
    const mic = page.getByLabel('麦克风（默认跟随 Windows）');
    await page.waitForFunction(() => document.querySelector('#micDevice').options.length > 1);
    await mic.selectOption({ index: 1 });
    const count = Number(process.env.PIPECAT_E2E_REPEATS || 10);
    for (let i = 0; i < count; i++) {
      await page.locator('#connect').click();
      await page.waitForFunction(() => document.querySelector('#pcState').textContent.includes('已连接 · 回环'), null, { timeout: 18_000 });
      if (i === 0) {
        await page.locator('#turns .turn-body.user').getByText('[回环音频]', { exact: true }).first().waitFor({ timeout: 18_000 });
        await page.waitForFunction(() => document.querySelector('#pcRemote').currentTime > 0);
        await page.waitForFunction(() => document.querySelector('#pcAudioDetected').textContent !== '—', null, { timeout: 8000 });
        await page.locator('#turns .turn-foot .mini').filter({ hasText: '停说 → PCM' }).first().waitFor({ timeout: 10_000 });
        await page.locator('#turns .turn-body.user').getByText('[回环音频]', { exact: true }).nth(1).waitFor({ timeout: 20_000 });
        const active = page.locator('#turns .turn').filter({ hasText: '[回环音频]' }).nth(1);
        const turnId = await active.getAttribute('data-turn');
        await page.locator('#interrupt').click();
        await page.locator(`[data-turn="${turnId}"] .turn-tag`).filter({ hasText: '被打断' }).waitFor({ timeout: 5000 });
      }
      await page.locator('#end').click();
      await waitIdle();
    }
    assert.deepEqual(errors, []);
    const old = await page.goto(`${base}/voice.html`);
    assert.equal(old.status(), 200);
    assert.equal(await page.locator('.ui-nav a[href="/pipecat-voice.html"]').count(), 1);
  } finally {
    try {
      if (page && await page.locator('#end').isVisible() && await page.locator('#end').isEnabled()) {
        await page.locator('#end').click({ timeout: 2000 });
        await waitIdle();
      }
    } finally { await browser.close(); }
  }
});

test('Pipecat explains denied microphone access', { skip: skipBrowser, timeout: 25_000 }, async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage();
    // Deterministic permission error without asking the host OS for a microphone.
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Denied', 'NotAllowedError'));
    });
    await page.goto(`${base}/pipecat-voice.html`);
    await page.locator('#connect').click();
    await page.getByText('麦克风权限被拒绝', { exact: false }).waitFor();
    await waitIdle();
  } finally {
    await browser.close();
  }
});

test('shared workbench imports models, persists keys locally, and submits edited settings', { skip: skipBrowser, timeout: 35_000 }, async () => {
  const browser = await chromium.launch({ executablePath, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const page = await browser.newPage({ permissions: ['microphone'] });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const legacy = {
      'llm-channels-v1': [{ name: 'Browser LLM', url: 'https://local.invalid/v1', model: 'browser-model' }],
      'llm-voice-llm-v1': [{ name: 'Voice LLM', url: 'https://voice.invalid/v1', model: 'voice-model' }],
      'llm-voice-tts-v1': [{ name: 'Voice TTS', kind: 'aliyun', model: 'cosyvoice-v3-flash', voice: 'longanyang' }],
      'llm-voice-asr-v1': [{ name: 'Voice ASR', base: 'https://dashscope.aliyuncs.com', model: 'qwen-audio-3.1-asr-flash-streaming', langs: ['zh'], apiKey: 'fake-asr-key' }],
      'llm-tts-config-v1': { modelId: 'cosyvoice-v3-flash', voice: 'longanyang', rate: 1.15, apiKey: 'fake-tts-key' },
    };
    await page.addInitScript(data => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      for (const [key, value] of Object.entries(data)) localStorage.setItem(key, JSON.stringify(value));
    }, legacy);
    await page.route('**/api/channels', route => route.fulfill({ json: { records: [
      { name: 'Server LLM', url: 'https://server.invalid/v1', model: 'server-model', maxTokens: 64, apiKey: 'fake-llm-key' },
    ] } }));
    await page.route('**/api/pipecat/sessions', route => route.fulfill({ status: 400, json: { error: '测试已捕获会话配置' } }));
    await page.goto(`${base}/pipecat-voice.html`);
    assert.match(await page.title(), /Pipecat 实时语音/);
    await page.locator('#connect:enabled').waitFor();
    const dialog = page.getByRole('dialog');
    await page.locator('#btnImportLlm').click();
    await dialog.getByRole('button', { name: /浏览器渠道.*Browser LLM/ }).waitFor();
    await dialog.getByRole('button', { name: /语音对话.*Voice LLM/ }).waitFor();
    await dialog.getByRole('button', { name: /服务端渠道.*Server LLM/ }).click();
    assert.equal(await page.locator('#llmModel').inputValue(), 'server-model');
    await page.locator('#llmTemp').fill('0.4');
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    await page.locator('#btnImportTts').click();
    await dialog.getByRole('button', { name: /语音对话.*Voice TTS/ }).waitFor();
    await dialog.getByRole('button', { name: /语音合成.*cosyvoice-v3-flash/ }).click();
    assert.equal(await page.locator('#ttsRate').inputValue(), '1.15');
    await page.locator('#ttsPitch').fill('1.1');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    await page.locator('#btnImportAsr').click();
    await dialog.getByRole('button', { name: /语音对话.*Voice ASR/ }).click();
    assert.equal(await page.locator('#asrModel').inputValue(), 'qwen-audio-3.1-asr-flash-streaming');
    await page.locator('#asrHotWords').fill('测试词');
    await page.locator('#pcMode').selectOption('live');
    await page.locator('#vadSettings').click();
    await page.locator('#pcBargeIn').uncheck();
    await page.locator('#vadEndMs').fill('740');
    const requestPromise = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/pipecat/sessions'));
    await page.locator('#connect').click();
    const payload = (await requestPromise).postDataJSON();
    for (const [key, expected] of Object.entries({ mode: 'live', llmModel: 'server-model', llmUrl: 'https://server.invalid/v1',
      llmKey: 'fake-llm-key', temperature: 0.4, maxTokens: 64, ttsModel: 'cosyvoice-v3-flash', ttsKey: 'fake-tts-key',
      voice: 'longanyang', rate: 1.15, pitch: 1.1, sttModel: 'qwen-audio-3.1-asr-flash-streaming', asrKey: 'fake-asr-key',
      languages: 'zh', hotWords: '测试词' })) assert.equal(payload[key], expected, key);
    assert.equal(Number(payload.vad.stopMs), 740);
    assert.equal(payload.vad.bargeIn, false);
    await page.getByText('测试已捕获会话配置', { exact: true }).waitFor();
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    assert.equal(await page.locator('#llmModel').inputValue(), 'server-model');
    assert.equal(await page.locator('#llmKey').inputValue(), 'fake-llm-key');
    assert.equal(await page.locator('#pcMode').inputValue(), 'live');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('llm-pipecat-workbench-keys-v1') || '{}')),
      { llm: 'fake-llm-key', tts: 'fake-tts-key', asr: 'fake-asr-key' });
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'fake-tts-key');
    assert.equal(await page.locator('#ttsModel').inputValue(), 'cosyvoice-v3-flash');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'fake-asr-key');
    // 手改 Key 也要同步到当前资源池并跨刷新保留
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    await page.locator('#ttsKey').fill('fake-tts-key-edited');
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'fake-tts-key-edited');
    const stored = await page.evaluate(keys => Object.fromEntries(keys.map(key => [key, JSON.parse(localStorage.getItem(key))])), Object.keys(legacy));
    assert.deepEqual(stored, legacy);
    for (const path of ['/voice.html', '/legacy/voice.html']) {
      assert.equal((await page.goto(`${base}${path}`)).status(), 200);
      assert.equal(await page.locator('#pcMode').isVisible(), false);
      await page.locator('#poolTabs button[data-tab="tts"]').click();
      await page.locator('#ttsPane').waitFor();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('one-click import handles Breeze TTS and fetches account voices', { skip: skipBrowser, timeout: 35_000 }, async () => {
  const browser = await chromium.launch({ executablePath, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  try {
    const page = await browser.newPage({ permissions: ['microphone'] });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const seeded = {
      'llm-channels-v1': [{ name: 'Browser LLM', url: 'https://local.invalid/v1', model: 'browser-model', apiKey: 'sk-browser' }],
      'llm-voice-asr-v1': [{ id: 'a1', name: '旧文件识别', base: 'https://dashscope.aliyuncs.com',
        model: 'qwen3-asr-flash-filetrans', langs: ['zh'], apiKey: 'fake-asr-key' }],
      'llm-voice-last-v1': { asrId: 'a1' },
      'llm-voice-keys-v1': { asr: 'fake-asr-key' },
      'llm-tts-config-v1': { modelId: 'breeze-tts-2', voice: 'voc_0000', apiUrl: 'https://api.breeze.blue',
        speedBreeze: 1.1, volBreeze: 1, instrBreeze: '温柔', langCode: 'zh' },
      'llm-tts-keys-v1': { breeze: 'brz_fake' },
    };
    await page.addInitScript(data => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      for (const [key, value] of Object.entries(data)) localStorage.setItem(key, JSON.stringify(value));
    }, seeded);
    let voiceRequest = null;
    await page.route('**/api/tts/voices', async route => {
      voiceRequest = route.request().postDataJSON();
      await route.fulfill({ json: { ok: true, family: 'breeze', totalCount: 2, hasMore: false, truncated: false, voices: [
        { voiceId: 'voc_0001', name: 'Voice One', language: 'zh', gender: 'female', status: 'OK' },
        { voiceId: 'voc_0002', name: 'Voice Two', language: 'en', gender: 'male', status: 'OK' },
      ] } });
    });
    await page.goto(`${base}/pipecat-voice.html`);
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsModel').evaluate(el => el.tagName), 'SELECT');
    await page.locator('#btnImportTts').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /语音合成.*breeze-tts-2/ }).click();
    assert.equal(await page.locator('#ttsModel').inputValue(), 'breeze-tts-2');
    assert.equal(await page.locator('#ttsKey').inputValue(), 'brz_fake');
    assert.equal(await page.locator('#ttsUrl').inputValue(), 'https://api.breeze.blue');
    await page.locator('#btnFetchVoices').click();
    await page.waitForFunction(() => [...document.querySelector('#ttsVoicePick').options].some(o => o.value === 'voc_0002'));
    assert.deepEqual(voiceRequest && { url: voiceRequest.url, apiKey: voiceRequest.apiKey, family: voiceRequest.family },
      { url: 'https://api.breeze.blue', apiKey: 'brz_fake', family: 'breeze' });
    await page.locator('#ttsVoicePick').selectOption('voc_0002');
    assert.equal(await page.locator('#ttsVoice').inputValue(), 'voc_0002');

    await page.locator('#btnImportAll').click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('已一键导入'));
    const toast = await page.locator('#toast').textContent();
    assert.match(toast, /LLM/);
    assert.match(toast, /TTS（Breeze）/);
    assert.match(toast, /ASR/);
    assert.equal(await page.locator('#pcError').isVisible(), false);
    assert.equal(await page.locator('#llmModel').inputValue(), 'browser-model');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrModel').inputValue(), 'paraformer-realtime-v2');
    assert.equal(await page.locator('#asrKey').inputValue(), 'fake-asr-key');
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsModel').inputValue(), 'breeze-tts-2');
    assert.equal(await page.locator('#ttsVoice').inputValue(), 'voc_0000');
    assert.equal(await page.locator('#ttsKind').inputValue(), 'breeze');
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'brz_fake');
    assert.equal(await page.locator('#ttsModel').inputValue(), 'breeze-tts-2');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'fake-asr-key');
    await page.locator('#poolTabs button[data-tab="llm"]').click();
    assert.equal(await page.locator('#llmKey').inputValue(), 'sk-browser');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('restores keys for legacy Pipecat profiles that were saved without apiKey', { skip: skipBrowser, timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage({ permissions: ['microphone'] });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      if (sessionStorage.getItem('seeded-legacy-keys')) return;
      sessionStorage.setItem('seeded-legacy-keys', '1');
      const set = (key, value) => localStorage.setItem(key, JSON.stringify(value));
      set('llm-pipecat-workbench-llm-v1', [{ id: 'l1', name: '旧通道', url: 'https://legacy.invalid/v1', model: 'legacy-model' }]);
      set('llm-pipecat-workbench-tts-v1', [{ id: 't1', name: '旧 Breeze', kind: 'breeze', family: 'breeze',
        model: 'breeze-tts-2', voice: 'voc_0001', url: 'https://api.breeze.blue', format: 'pcm', sampleRate: 24000 }]);
      set('llm-pipecat-workbench-asr-v1', [{ id: 'a1', name: '旧实时', base: 'https://dashscope.aliyuncs.com',
        model: 'paraformer-realtime-v2', langs: ['zh'] }]);
      set('llm-pipecat-workbench-last-v1', { llmId: 'l1', ttsId: 't1', asrId: 'a1' });
      set('llm-voice-keys-v1', { llm: 'legacy-llm-key', asr: 'legacy-asr-key' });
      set('llm-tts-keys-v1', { breeze: 'legacy-brz-key' });
    });
    await page.goto(`${base}/pipecat-voice.html`);
    await page.locator('#connect:enabled').waitFor();
    assert.equal(await page.locator('#llmKey').inputValue(), 'legacy-llm-key');
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'legacy-brz-key');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'legacy-asr-key');
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    assert.equal(await page.locator('#llmKey').inputValue(), 'legacy-llm-key');
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'legacy-brz-key');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'legacy-asr-key');
    const stored = await page.evaluate(() => ({
      keys: JSON.parse(localStorage.getItem('llm-pipecat-workbench-keys-v1') || '{}'),
      llm: JSON.parse(localStorage.getItem('llm-pipecat-workbench-llm-v1') || '[]'),
      tts: JSON.parse(localStorage.getItem('llm-pipecat-workbench-tts-v1') || '[]'),
      asr: JSON.parse(localStorage.getItem('llm-pipecat-workbench-asr-v1') || '[]'),
    }));
    assert.deepEqual(stored.keys, { llm: 'legacy-llm-key', tts: 'legacy-brz-key', asr: 'legacy-asr-key' });
    assert.equal(stored.llm[0].apiKey, 'legacy-llm-key');
    assert.equal(stored.tts[0].apiKey, 'legacy-brz-key');
    assert.equal(stored.asr[0].apiKey, 'legacy-asr-key');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
