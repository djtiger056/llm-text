import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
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

async function waitForWave(page, id) {
  await page.waitForFunction(id => {
    const canvas = document.getElementById(id);
    return canvas.dataset.signal === 'active' &&
      canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(value => value !== 0);
  }, id, { timeout: 12_000 });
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
        await waitForWave(page, 'pcMicWave');
        await page.waitForFunction(() => document.querySelector('#pcVadProb').textContent !== '—');
        await page.locator('#turns .turn-body.user').getByText('[回环音频]', { exact: true }).first().waitFor({ timeout: 18_000 });
        await page.waitForFunction(() => document.querySelector('#pcRemote').currentTime > 0);
        await waitForWave(page, 'pcOutputWave');
        await page.waitForFunction(() => document.querySelector('#pcAudioDetected').textContent !== '—', null, { timeout: 8000 });
        await page.waitForFunction(() => {
          const first = document.querySelector('#pcBrowserFirst').textContent;
          const duration = document.querySelector('#pcPcmDuration').textContent;
          return /\d/.test(first) && /\d/.test(duration) && !document.querySelector('#pcTimeline [data-phase="output"] i').hidden;
        });
        assert.match(await page.locator('#pcBrowserFirstLabel').textContent(), /停说事件/);
        assert.match(await page.locator('#pcQuietToPcm').textContent(), /\d/);
        assert.match(await page.locator('#pcConnectTotal').textContent(), /\d/);
        await page.locator('#turns .turn-foot .mini').filter({ hasText: '停说 → PCM' }).first().waitFor({ timeout: 10_000 });
        await page.locator('#turns .turn-body.user').getByText('[回环音频]', { exact: true }).nth(1).waitFor({ timeout: 20_000 });
        const active = page.locator('#turns .turn').filter({ hasText: '[回环音频]' }).nth(1);
        const turnId = await active.getAttribute('data-turn');
        await page.locator('#interrupt').click();
        await page.locator(`[data-turn="${turnId}"] .turn-tag`).filter({ hasText: '被打断' }).waitFor({ timeout: 5000 });
        await page.locator('#pcLatencySummary > summary').click();
        await page.waitForFunction(() => /中断 [1-9]\d*/.test(document.querySelector('#pcLatencyNote').textContent));
        await page.locator('#pcLatencySummary > summary').click();
        await page.locator('#mute').click();
        await page.getByText('已静音', { exact: true }).first().waitFor();
        assert.equal(await page.locator('#pcMicWave').getAttribute('data-signal'), 'muted');
      }
      await page.locator('#end').click();
      await waitIdle();
    }
    assert.equal(await page.locator('#pcOutputWave').getAttribute('data-signal'), 'unavailable');
    assert.equal(await page.locator('#pcMicLevel').textContent(), '—');
    assert.equal(await page.locator('#pcVadProb').textContent(), '—');
    assert.equal(await page.locator('#pcSignalFlow [aria-current]').count(), 0);
    assert.deepEqual(errors, []);
    const old = await page.goto(`${base}/voice.html`);
    assert.equal(old.status(), 200);
    assert.equal(await page.locator('#pcMicWave').isVisible(), false);
    assert.equal(await page.locator('#pcTimeline').isVisible(), false);
    assert.equal(await page.locator('#vadCanvas').isVisible(), true);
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
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    // Deterministic permission error without asking the host OS for a microphone.
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('Denied', 'NotAllowedError'));
    });
    await page.goto(`${base}/pipecat-voice.html`);
    assert.equal(await page.locator('#pcMicWave').isVisible(), true);
    assert.equal(await page.locator('#pcOutputWave').isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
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
    await page.locator('#pcAsrFallback').uncheck();
    await page.locator('#pcMode').selectOption('live');
    await page.locator('#pcBreezeBuffer').selectOption('stable');
    await page.locator('#vadSettings').click();
    await page.locator('#pcBargeIn').uncheck();
    await page.locator('#pcBargeInConfirmMs').fill('410');
    await page.locator('#pcBargeInConfirmMs').dispatchEvent('change');
    await page.locator('#pcVadDynamic').uncheck();
    await page.locator('#pcEou').uncheck();
    await page.locator('#pcEouWaitMs').fill('1250');
    await page.locator('#vadEndMs').fill('740');
    const requestPromise = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/pipecat/sessions'));
    await page.locator('#connect').click();
    const payload = (await requestPromise).postDataJSON();
    for (const [key, expected] of Object.entries({ mode: 'live', llmModel: 'server-model', llmUrl: 'https://server.invalid/v1',
      llmKey: 'fake-llm-key', temperature: 0.4, maxTokens: 64, ttsModel: 'cosyvoice-v3-flash', ttsKey: 'fake-tts-key',
      voice: 'longanyang', rate: 1.15, pitch: 1.1, sttModel: 'qwen-audio-3.1-asr-flash-streaming', asrKey: 'fake-asr-key',
      languages: 'zh', hotWords: '测试词' })) assert.equal(payload[key], expected, key);
    assert.equal(payload.breezeBuffer, 'stable');
    assert.equal(Number(payload.vad.stopMs), 740);
    assert.equal(payload.vad.bargeIn, false);
    assert.equal(Number(payload.vad.bargeInConfirmMs), 410);
    assert.equal(payload.vad.dynamicVolume, false);
    assert.equal(payload.vad.eou, false);
    assert.equal(Number(payload.vad.eouWaitMs), 1250);
    assert.equal(payload.asrFileFallback, false);
    await page.getByText('测试已捕获会话配置', { exact: true }).waitFor();
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    assert.equal(await page.locator('#llmModel').inputValue(), 'server-model');
    assert.equal(await page.locator('#llmKey').inputValue(), 'fake-llm-key');
    assert.equal(await page.locator('#pcMode').inputValue(), 'live');
    assert.equal(await page.locator('#pcBreezeBuffer').inputValue(), 'stable');
    assert.equal(await page.locator('#pcBargeInConfirmMs').inputValue(), '410');
    assert.equal(await page.locator('#pcVadDynamic').isChecked(), false);
    assert.equal(await page.locator('#pcEou').isChecked(), false);
    assert.equal(await page.locator('#pcEouWaitMs').inputValue(), '1250');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('llm-pipecat-workbench-keys-v1') || '{}')),
      { llm: 'fake-llm-key', asr: 'fake-asr-key' });
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'fake-tts-key');
    assert.equal(await page.locator('#ttsModel').inputValue(), 'cosyvoice-v3-flash');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'fake-asr-key');
    assert.equal(await page.locator('#pcAsrFallback').isChecked(), false);
    // 手改 Key 也要同步到当前资源池并跨刷新保留
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    await page.locator('#ttsKey').fill('fake-tts-key-edited');
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'fake-tts-key-edited');
    const stored = await page.evaluate(keys => Object.fromEntries(keys.map(key => [key, JSON.parse(localStorage.getItem(key))])), Object.keys(legacy));
    assert.deepEqual(stored, legacy);
    await page.evaluate(() => localStorage.setItem('llm-tts-config-v1', JSON.stringify({
      modelId: 'qwen-audio-3.1-tts-flash', voice: 'longanhuan_v3.1', apiKey: 'fixture-qwen-key',
      apiUrl: 'https://dashscope.aliyuncs.com', placement: 'parameters', instruction: '用轻声回复',
    })));
    await page.locator('#btnImportTts').click();
    await dialog.getByRole('button', { name: /语音合成.*qwen-audio-3.1-tts-flash/ }).click();
    await page.getByText('Qwen-Audio TTS 使用百炼 HTTP SSE 分段流式合成（PCM）。', { exact: true }).waitFor();
    await page.locator('#ttsInstruction').waitFor();
    assert.equal(await page.locator('#ttsInstruction').inputValue(), '用轻声回复');
    assert.equal(await page.locator('#ttsPlacement').inputValue(), 'parameters');
    const qwenRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/pipecat/sessions'));
    await page.locator('#connect').click();
    const qwen = (await qwenRequest).postDataJSON();
    assert.equal(qwen.ttsModel, 'qwen-audio-3.1-tts-flash');
    assert.equal(qwen.voice, 'longanhuan_v3.1');
    assert.equal(qwen.ttsKey, 'fixture-qwen-key');
    assert.equal(qwen.paramPlacement, 'parameters');
    await page.getByText('测试已捕获会话配置', { exact: true }).waitFor();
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
        breezeSpeed: 1.1, breezeVol: 1.2, breezeInstr: '温柔', breezeLang: 'zh', breezeGuidance: 2 },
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
    assert.equal(await page.locator('#ttsRate').inputValue(), '1.1');
    assert.equal(await page.locator('#ttsVolume').inputValue(), '60');
    const importedTts = await page.evaluate(() => window.pipecatWorkbench.collectTts());
    assert.equal(importedTts.instruction, '温柔');
    assert.equal(importedTts.languageCode, 'zh');
    assert.equal(importedTts.guidanceScale, 2);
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

test('legacy backfill keeps flat TTS credentials out of keyless profiles', { skip: skipBrowser, timeout: 30_000 }, async () => {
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
      set('llm-voice-keys-v1', { llm: 'legacy-llm-key', asr: 'legacy-asr-key', tts: 'legacy-voice-tts-key' });
      set('llm-pipecat-workbench-keys-v1', { tts: 'legacy-flat-key' });
      set('llm-tts-keys-v1', { breeze: 'legacy-brz-key' });
    });
    await page.goto(`${base}/pipecat-voice.html`);
    await page.locator('#connect:enabled').waitFor();
    assert.equal(await page.locator('#llmKey').inputValue(), 'legacy-llm-key');
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), '');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'legacy-asr-key');
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    assert.equal(await page.locator('#llmKey').inputValue(), 'legacy-llm-key');
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), '');
    await page.locator('#poolTabs button[data-tab="asr"]').click();
    assert.equal(await page.locator('#asrKey').inputValue(), 'legacy-asr-key');
    const stored = await page.evaluate(() => ({
      keys: JSON.parse(localStorage.getItem('llm-pipecat-workbench-keys-v1') || '{}'),
      llm: JSON.parse(localStorage.getItem('llm-pipecat-workbench-llm-v1') || '[]'),
      tts: JSON.parse(localStorage.getItem('llm-pipecat-workbench-tts-v1') || '[]'),
      asr: JSON.parse(localStorage.getItem('llm-pipecat-workbench-asr-v1') || '[]'),
    }));
    assert.deepEqual(stored.keys, { llm: 'legacy-llm-key', tts: 'legacy-flat-key', asr: 'legacy-asr-key' });
    assert.equal(stored.llm[0].apiKey, 'legacy-llm-key');
    assert.equal(stored.tts[0].apiKey, undefined);
    assert.equal(stored.asr[0].apiKey, 'legacy-asr-key');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});


test('TTS switching isolates saved accounts, URLs, and late voice lists', { skip: skipBrowser, timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      if (sessionStorage.getItem('seeded-tts-switch')) return;
      sessionStorage.setItem('seeded-tts-switch', '1');
      const base = { kind: 'breeze', model: 'breeze-tts-2', url: 'https://api.breeze.blue' };
      localStorage.setItem('llm-pipecat-workbench-tts-v1', JSON.stringify([
        { ...base, id: 't1', name: 'Breeze A', apiKey: 'breeze-A', voice: 'voc_A' },
        { ...base, id: 't2', name: 'Breeze B', apiKey: 'breeze-B', voice: 'voc_B' },
      ]));
    });
    let releaseLate;
    const late = new Promise(resolve => { releaseLate = resolve; });
    let lateSent;
    const lateFinished = new Promise(resolve => { lateSent = resolve; });
    const requests = [];
    await page.route('**/api/tts/voices', async route => {
      const request = route.request().postDataJSON();
      requests.push(request);
      if (request.apiKey === 'breeze-A') await late;
      try {
        await route.fulfill({ json: { voices: [{ voiceId: request.apiKey === 'breeze-A' ? 'voc_A_late' : 'voc_B_fetched', status: 'OK' }] } });
      } catch (error) {
        if (request.apiKey !== 'breeze-A') throw error;
      } finally {
        if (request.apiKey === 'breeze-A') lateSent();
      }
    });
    await page.goto(`${base}/pipecat-voice.html`);
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    const key = page.locator('#ttsKey');
    const voice = page.locator('#ttsVoice');
    const endpoint = page.locator('#ttsUrl');
    const model = page.locator('#ttsModel');
    await Promise.all([page.waitForRequest('**/api/tts/voices'), page.locator('#btnFetchVoices').click()]);
    await page.locator('#ttsList [data-id="t2"]').click();
    assert.equal(await key.inputValue(), 'breeze-B');
    assert.equal(await voice.inputValue(), 'voc_B');
    await page.locator('#btnFetchVoices').click();
    await page.locator('#voiceFetchNote').getByText('已拉取 1 个').waitFor();
    releaseLate();
    await lateFinished;
    assert.equal(await page.locator('#ttsVoicePick option[value="voc_A_late"]').count(), 0);
    assert.equal(await page.locator('#ttsVoicePick option[value="voc_B_fetched"]').count(), 1);
    assert.deepEqual(requests.map(r => [r.apiKey, r.url, r.family]), [
      ['breeze-A', 'https://api.breeze.blue', 'breeze'], ['breeze-B', 'https://api.breeze.blue', 'breeze'],
    ]);

    await endpoint.fill('https://API.BREEZE.BLUE/v1/text-to-speech/voc_B/stream?output_format=pcm');
    assert.equal(await key.inputValue(), 'breeze-B');
    assert.equal(await voice.inputValue(), 'voc_B');
    await key.fill('breeze-B-rotated');
    assert.equal(await voice.inputValue(), '');
    assert.equal(await page.locator('#ttsVoicePick option[value="voc_B_fetched"]').count(), 0);
    await model.selectOption('breeze-tts-2-multilingual');
    assert.equal(await key.inputValue(), 'breeze-B-rotated');
    await endpoint.fill('https://relay.example/breeze');
    assert.equal(await key.inputValue(), '');
    await key.fill('relay-only');
    await model.selectOption('cosyvoice-v3-flash');
    assert.equal(await endpoint.inputValue(), 'https://dashscope.aliyuncs.com');
    assert.equal(await key.inputValue(), '');
    await key.fill('aliyun-only');
    await model.selectOption('breeze-tts-2-multilingual');
    assert.equal(await endpoint.inputValue(), 'https://api.breeze.blue');
    assert.equal(await key.inputValue(), 'breeze-B-rotated');
    await endpoint.fill('https://relay.example/breeze/v1');
    assert.equal(await key.inputValue(), 'relay-only');
    await voice.fill('voc_relay');
    await page.reload();
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await model.inputValue(), 'breeze-tts-2-multilingual');
    assert.equal(await key.inputValue(), 'relay-only');
    assert.equal(await voice.inputValue(), 'voc_relay');
    await model.selectOption('cosyvoice-v3-flash');
    assert.equal(await key.inputValue(), 'aliyun-only');
    await page.locator('#ttsList [data-id="t1"]').click();
    assert.equal(await key.inputValue(), 'breeze-A');
    assert.equal(await voice.inputValue(), 'voc_A');
    await page.locator('#ttsList [data-id="t2"]').click();
    assert.equal(await key.inputValue(), 'breeze-B-rotated');
    assert.equal(await model.inputValue(), 'breeze-tts-2');
  } finally {
    await browser.close();
  }
});

test('Pipecat keeps whole Breeze replies and reconnects without replaying unfinished messages',
  { skip: skipBrowser, timeout: 55_000 }, async () => {
    const messages = [];
    const flushed = [];
    const synthesized = [];
    const llmResponses = [];
    const turnIds = [];
    const firstSentence = '好。';
    const secondSentence = '我来帮你。';
    const reply = firstSentence + secondSentence;
    const sseDelta = content => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    let sessionCreations = 0;
    const upstream = createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      if (req.url === '/v1/chat/completions') {
        messages.push(JSON.parse(Buffer.concat(parts).toString()).messages);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(sseDelta(firstSentence));
        llmResponses.push(res);
      } else if (req.url === '/v1/text-to-speech/voc_fixture/realtime-sessions') {
        sessionCreations++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_secret: 'fixture', websocket_url: `ws://127.0.0.1:${upstream.address().port}/tts` }));
      } else {
        res.writeHead(404).end();
      }
    });
    const ws = new WebSocketServer({ server: upstream, path: '/tts' });
    ws.on('connection', socket => {
      let text = '';
      let turnId;
      socket.send(JSON.stringify({ type: 'session.ready' }));
      socket.on('message', data => {
        const message = JSON.parse(data);
        if (message.type === 'turn.start') {
          turnId = message.turn_id;
          turnIds.push(turnId);
          text = '';
        }
        if (message.type === 'text.append') text += message.text;
        if (message.type === 'text.flush') flushed.push(text);
        if (message.type === 'turn.end') {
          synthesized.push(text);
          socket.send(JSON.stringify({ type: 'audio.started', turn_id: turnId, ttfa_ms: 123 }));
          const pcm = Buffer.alloc(24000 * 2 * 0.4);
          for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(2000 * Math.sin(i / 10)), i * 2);
          socket.send(pcm);
          socket.send(JSON.stringify({ type: 'turn.done', turn_id: turnId }));
        }
      });
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    let browser;
    try {
      browser = await chromium.launch({ executablePath, args: ['--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
      const page = await browser.newPage({ permissions: ['microphone'] });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const origin = `http://127.0.0.1:${upstream.address().port}`;
      await page.addInitScript(({ origin }) => {
        const create = RTCPeerConnection.prototype.createDataChannel;
        RTCPeerConnection.prototype.createDataChannel = function (...args) {
          const channel = create.apply(this, args);
          if (args[0] === 'pipecat') window.fixtureVoiceChannel = channel;
          return channel;
        };
        // A live but deliberately silent track ensures this fixture never calls the real ASR.
        navigator.mediaDevices.getUserMedia = async () => {
          const audio = new AudioContext();
          const { stream } = audio.createMediaStreamDestination();
          const track = stream.getAudioTracks()[0];
          const stop = track.stop.bind(track);
          track.stop = () => { stop(); void audio.close().catch(() => {}); };
          void audio.resume().catch(() => {});
          return stream;
        };
        localStorage.setItem('llm-voice-llm-v1', JSON.stringify([{ name: 'Local fixture', url: origin, model: 'fixture-llm', apiKey: 'fixture-llm-key' }]));
        localStorage.setItem('llm-voice-asr-v1', JSON.stringify([{ name: 'ASR fixture', base: 'https://dashscope.aliyuncs.com', model: 'paraformer-realtime-v2', apiKey: 'fixture-asr-key' }]));
        localStorage.setItem('llm-tts-config-v1', JSON.stringify({ modelId: 'breeze-tts-2', voice: 'voc_fixture', apiUrl: origin }));
        localStorage.setItem('llm-tts-endpoint-keys-v2', JSON.stringify({ [JSON.stringify(['breeze', origin])]: 'brz_fixture' }));
      }, { origin });
      await page.goto(`${base}/pipecat-voice.html`);
      await page.locator('#btnImportAll').click();
      await page.locator('#pcMode').selectOption('live');
      await page.locator('#connect').click();
      await page.locator('#pcSendText:enabled').waitFor({ timeout: 18_000 });
      for (const [index, text] of ['第一条测试', '第二条测试'].entries()) {
        await page.locator('#pcText').fill(text);
        await page.locator('#pcText').press('Enter');
        const turn = page.locator('#turns .turn').filter({ hasText: text });
        await turn.getByText(text, { exact: true }).waitFor();
        await turn.getByText(firstSentence, { exact: true }).waitFor();
        assert.equal(await page.locator('#pcSignalFlow [aria-current="step"]').getAttribute('data-step'), 'llm');
        llmResponses[index].write(sseDelta(secondSentence));
        await turn.getByText(reply, { exact: true }).waitFor();
        assert.equal(turnIds.length, index);
        assert.equal(await page.locator('#pcAudioDetected').textContent(), '—');
        llmResponses[index].end('data: [DONE]\n\n');
        await page.waitForFunction(() => document.querySelector('#pcAudioDetected').textContent !== '—', null, { timeout: 8000 });
        assert.equal(synthesized[index], reply);
        await turn.getByText('完成', { exact: true }).waitFor();
        await page.waitForFunction(() => document.querySelector('#pcTurnState').textContent === '等待输入',
          null, { timeout: 8000 }); // Synthesis can finish while the last PCM is still queued.
        assert.equal(await turn.getByText('⌨ 文本', { exact: true }).count(), 1);
        assert.equal(await turn.getByText('播放预缓冲', { exact: true }).count(), 1);
        assert.equal(await page.locator('#pcTextChars').textContent(), String([...reply].length));
        assert.match(await page.locator('#pcTtsRoute').textContent(), /Breeze 实时 WebSocket/);
        assert.equal(await page.locator('#pcBreezeTtfa').textContent(), '123ms');
        assert.match(await page.locator('#pcTtsCommit').textContent(), /\d/);
        assert.match(await page.locator('#pcBrowserFirst').textContent(), /\d/);
        assert.match(await page.locator('#pcPcmLabel').textContent(), /收到文字/);
        assert.equal(await page.locator('#pcTimeline [data-phase="llm"] i').isVisible(), true);
        assert.equal(await page.locator('#pcTimeline [data-phase="tts"] i').isVisible(), true);
      }
      await page.locator('#pcLatencySummary > summary').click();
      await page.locator('#pcLatencyStage').selectOption('breezeProviderTtfaMs');
      const cohort = page.locator('#pcLatencyRows tr').filter({hasText: '文字 · Breeze WS'});
      assert.deepEqual(await cohort.locator('td').allTextContents(), ['文字 · Breeze WS / balanced', '2', '123 ms', '123 ms', '0%']);
      await page.locator('#pcLatencySummary > summary').click();
      assert.equal(sessionCreations, 1);
      assert.equal(turnIds.length, 2);
      assert.equal(new Set(turnIds).size, 2);
      assert.deepEqual(flushed, []);
      assert.equal(await page.locator('#turns .turn').filter({ hasText: '第二条测试' }).getByText('复用连接', { exact: true }).count(), 1);
      assert.deepEqual(messages[1].slice(1), [
        { role: 'user', content: '第一条测试' }, { role: 'assistant', content: reply }, { role: 'user', content: '第二条测试' },
      ]);
      await page.locator('#pcText').fill('连接故障前未完成的问题');
      await page.locator('#pcText').press('Enter');
      const abandoned = page.locator('#turns .turn').filter({ hasText: '连接故障前未完成的问题' });
      await abandoned.getByText(firstSentence, { exact: true }).waitFor();
      await page.locator('#mute').click();
      const resumeRequest = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/pipecat/sessions'));
      await page.evaluate(() => window.fixtureVoiceChannel.close());
      const resume = (await resumeRequest).postDataJSON();
      const expected = [
        { role: 'user', content: '第一条测试' }, { role: 'assistant', content: reply },
        { role: 'user', content: '第二条测试' }, { role: 'assistant', content: reply },
      ];
      assert.deepEqual(resume.initialHistory, expected, JSON.stringify({
        memoryTurns: resume.memoryTurns, turns: await page.locator('#turns .turn').allTextContents(),
      }));
      await page.getByText(/^已重连 · 可继续对话/).waitFor({ timeout: 18_000 });
      await abandoned.getByText('已停止', { exact: true }).waitFor();
      assert.equal(await page.locator('#mute').textContent(), '取消静音');
      assert.equal(messages.length, 3);
      assert.equal(turnIds.length, 2);

      await page.locator('#pcText').fill('重连后继续提问');
      await page.locator('#pcText').press('Enter');
      const resumed = page.locator('#turns .turn').filter({ hasText: '重连后继续提问' });
      await resumed.getByText(firstSentence, { exact: true }).waitFor();
      assert.deepEqual(messages[3].slice(1), [...expected, { role: 'user', content: '重连后继续提问' }]);
      llmResponses[3].end('data: [DONE]\n\n');
      await resumed.getByText('完成', { exact: true }).waitFor();
      assert.deepEqual(errors, []);
      await page.locator('#end').click();
      await waitIdle();
    } finally {
      try { await browser?.close(); }
      finally {
        for (const client of ws.clients) client.terminate();
        ws.close();
        upstream.closeAllConnections();
        await new Promise(resolve => upstream.close(resolve));
      }
    }
  });
