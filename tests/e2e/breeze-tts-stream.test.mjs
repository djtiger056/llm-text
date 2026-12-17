import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const base = process.env.PIPECAT_E2E_URL;
const executablePath = process.env.PIPECAT_E2E_BROWSER;
const skip = !(base && executablePath && existsSync(executablePath));

test('Breeze TTS live playback preserves samples through a gap and plays a short final buffer',
  { skip, timeout: 25_000 }, async () => {
    // End to end: the mock writes raw PCM into the real Node proxy. Split one sample
    // across HTTP chunks and stall after the first burst long enough to empty the queue.
    const writes = [];
    const server = createServer(async (req, res) => {
      req.resume();
      await once(req, 'end');
      writes.push({ path: req.url, key: req.headers['xi-api-key'] });
      res.writeHead(200, { 'Content-Type': 'audio/pcm' });
      const pcm = Buffer.alloc(4800, 16); // 100 ms of PCM16LE with sample value 0x1010.
      if (writes.length === 1) {
        res.write(pcm.subarray(0, 4799));
        await delay(10);
        res.write(Buffer.concat([pcm.subarray(4799), pcm, pcm]));
        await delay(650);
        res.write(pcm);
        await delay(30);
        res.end(Buffer.alloc(480, 32)); // 10 ms tail below the rebuffer threshold.
      } else {
        res.end(Buffer.alloc(960, 48)); // A 20 ms reply below the start threshold.
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let browser;
    try {
      browser = await chromium.launch({ executablePath, args: ['--autoplay-policy=no-user-gesture-required'] });
      const page = await browser.newPage();
      await page.addInitScript(() => {
        window.audioContexts = [];
        const NativeAudioContext = window.AudioContext;
        window.AudioContext = class extends NativeAudioContext {
          constructor(options) {
            super(options);
            this.record = { rate: this.sampleRate, scheduled: [], closed: false };
            window.audioContexts.push(this.record);
          }
          createBufferSource() {
            const source = super.createBufferSource();
            const start = source.start.bind(source);
            source.start = at => {
              const samples = source.buffer.getChannelData(0);
              this.record.scheduled.push({ at, duration: source.buffer.duration, count: samples.length,
                first: samples[0], last: samples.at(-1) });
              start(at);
            };
            return source;
          }
          close() {
            this.record.closed = true;
            return super.close();
          }
        };
      });
      await page.goto(`${base}/tts.html`);
      await page.locator('#modelSelect').selectOption('breeze-tts-2');
      await page.locator('#apiUrl').fill(`http://127.0.0.1:${server.address().port}`);
      await page.locator('#apiKey').fill('brz_fixture');
      await page.locator('#voiceQuick').fill('voc_fixture');
      await page.locator('#voiceQuick').dispatchEvent('change');
      await page.locator('#ttsText').fill('Breeze streaming test.');
      const run = page.locator('#runBtn');
      await run.click();
      await page.waitForFunction(() => !document.querySelector('#runBtn').disabled);
      assert.equal(await page.locator('#extraChips').getByText('欠载').locator('..').locator('b').textContent(), '1 次');
      const [stream] = await page.evaluate(() => window.audioContexts);
      assert.equal(stream.rate, 24000);
      const packets = stream.scheduled;
      assert.deepEqual(packets.map(p => p.count), [2400, 2400, 2400, 2400, 240]);
      assert.deepEqual(packets.map(p => [p.first, p.last]), [
        ...Array.from({ length: 4 }, () => [0x1010 / 32768, 0x1010 / 32768]), [0x2020 / 32768, 0x2020 / 32768],
      ]);
      for (const index of [1, 2, 4]) {
        assert.ok(Math.abs(packets[index].at - (packets[index - 1].at + packets[index - 1].duration)) < 1e-6);
      }
      assert.ok(packets[3].at > packets[2].at + packets[2].duration);
      await run.click();
      await page.waitForFunction(() => !document.querySelector('#runBtn').disabled);
      const [previous, short] = await page.evaluate(() => window.audioContexts.filter(ac => ac.scheduled.length));
      assert.equal(previous.closed, true);
      assert.equal(short.scheduled.length, 1);
      assert.equal(short.scheduled[0].count, 480);
      assert.equal(await page.locator('#extraChips').getByText('首音可听').count(), 1);
      assert.deepEqual(writes, Array.from({ length: 2 }, () => ({
        path: '/v1/text-to-speech/voc_fixture/stream?output_format=pcm', key: 'brz_fixture',
      })));
    } finally {
      try { await browser?.close(); }
      finally { await new Promise(resolve => server.close(resolve)); }
    }
  });


test('the synthesis console imports only the Key bound to its current endpoint', { skip, timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ executablePath });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      if (sessionStorage.getItem('seeded-console-key')) return;
      sessionStorage.setItem('seeded-console-key', '1');
      localStorage.setItem('llm-tts-config-v1', JSON.stringify({ modelId: 'breeze-tts-2',
        apiUrl: 'https://relay.example/breeze/v1', voice: 'voc_old' }));
      localStorage.setItem('llm-tts-keys-v1', JSON.stringify({ breeze: 'unscoped-Breeze-key' }));
    });
    await page.goto(`${base}/tts.html`);
    const key = page.locator('#apiKey');
    const endpoint = page.locator('#apiUrl');
    const model = page.locator('#modelSelect');
    assert.equal(await key.inputValue(), '');
    await key.fill('relay-Breeze-key');
    await endpoint.fill('https://relay.example/breeze');
    assert.equal(await key.inputValue(), 'relay-Breeze-key');
    assert.equal(await page.locator('#voiceInput').inputValue(), 'voc_old');
    await endpoint.fill('https://api.breeze.blue');
    assert.equal(await key.inputValue(), '');
    assert.equal(await page.locator('#voiceInput').inputValue(), '');
    await key.fill('official-Breeze-key');
    await model.selectOption('breeze-tts-2-multilingual');
    assert.equal(await key.inputValue(), 'official-Breeze-key');
    await model.selectOption('cosyvoice-v3-flash');
    assert.equal(await key.inputValue(), '');
    await key.fill('aliyun-only');
    await model.selectOption('breeze-tts-2');
    assert.equal(await key.inputValue(), 'official-Breeze-key');
    await endpoint.fill('https://relay.example/breeze/v1/voices?page_size=10');
    assert.equal(await key.inputValue(), 'relay-Breeze-key');
    await page.locator('#voiceInput').fill('voc_relay');
    await page.locator('#voiceInput').dispatchEvent('change');
    await page.reload();
    assert.equal(await key.inputValue(), 'relay-Breeze-key');
    assert.equal(await page.locator('#voiceInput').inputValue(), 'voc_relay');
    await page.goto(`${base}/pipecat-voice.html`);
    await page.locator('#connect:enabled').waitFor();
    await page.locator('#poolTabs button[data-tab="tts"]').click();
    assert.equal(await page.locator('#ttsKey').inputValue(), '');
    await page.locator('#btnImportTts').click();
    await page.getByRole('dialog').getByRole('button', { name: /语音合成.*breeze-tts-2/ }).click();
    assert.equal(await page.locator('#ttsKey').inputValue(), 'relay-Breeze-key');
    assert.equal(await page.locator('#ttsVoice').inputValue(), 'voc_relay');
  } finally {
    await browser.close();
  }
});
