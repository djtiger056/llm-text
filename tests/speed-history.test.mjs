import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SpeedHistoryStore,
  SPEED_HISTORY_MAX,
  channelNameFromUrl,
  sanitizeUrlForHistory
} from '../speed-history.js';

const METRICS = {
  ttft: 123,
  totalTime: 4567,
  tokensPerSecond: 42.5,
  outputTokens: 128,
  inputTokens: 20,
  reasoningTokens: 0,
  estimated: false
};

async function tempStore(opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'speed-history-'));
  const file = join(dir, 'speed-history.json');
  const store = new SpeedHistoryStore({ file, ...opts });
  return { dir, file, store };
}

test('channelNameFromUrl strips noisy endpoint segments', () => {
  assert.equal(channelNameFromUrl('https://api.deepseek.com/v1/chat/completions'), 'api.deepseek.com');
  assert.equal(channelNameFromUrl('https://relay.example.com/proxy/v1/chat/completions'), 'relay.example.com/proxy');
  assert.equal(channelNameFromUrl(''), '未记录');
});

test('sanitizeUrlForHistory removes query and hash', () => {
  assert.equal(
    sanitizeUrlForHistory('https://api.example.com/v1/chat/completions?key=secret#x'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(sanitizeUrlForHistory(''), '');
});

test('record persists a sanitized record and reloads it', async () => {
  const { dir, file, store } = await tempStore();
  try {
    const rec = await store.record({
      model: 'deepseek-chat',
      url: 'https://api.deepseek.com?x=1',
      endpoint: 'https://api.deepseek.com/v1/chat/completions?y=2',
      channelId: 'c1',
      channelName: '主力渠道',
      metrics: METRICS
    });

    assert.equal(rec.model, 'deepseek-chat');
    assert.equal(rec.channelName, '主力渠道');
    assert.equal(rec.url, 'https://api.deepseek.com');
    assert.equal(rec.endpoint, 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(rec.ttft, 123);
    assert.equal(rec.totalTime, 4567);
    assert.equal(rec.tps, 42.5);
    assert.equal(rec.tokens, 128);
    assert.equal(rec.inputTokens, 20);

    const raw = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(raw.length, 1);

    const store2 = new SpeedHistoryStore({ file });
    const list = await store2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, rec.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('record persists prompt cache metrics', async () => {
  const { dir, store } = await tempStore();
  try {
    const rec = await store.record({
      model: 'deepseek-v4.1-flash-1017',
      url: 'https://api.a6api.vip/v1/chat/completions',
      metrics: {
        ...METRICS,
        cacheReported: true,
        cachedTokens: 800,
        cacheMissTokens: 224,
        cacheWriteTokens: 0,
        cacheHitRate: 800 / 1024,
        prefixTokens: 1100
      }
    });
    assert.equal(rec.cacheReported, true);
    assert.equal(rec.cachedTokens, 800);
    assert.equal(rec.cacheMissTokens, 224);
    assert.equal(rec.cacheWriteTokens, 0);
    assert.equal(rec.cacheHitRate, 800 / 1024);
    assert.equal(rec.prefixTokens, 1100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy records default cache metrics safely', async () => {
  const { dir, store } = await tempStore();
  try {
    const rec = await store.record({ model: 'm1', url: 'https://x.test', metrics: METRICS });
    assert.equal(rec.cacheReported, false);
    assert.equal(rec.cachedTokens, 0);
    assert.equal(rec.cacheMissTokens, 0);
    assert.equal(rec.cacheWriteTokens, 0);
    assert.equal(rec.cacheHitRate, null);
    assert.equal(rec.prefixTokens, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('record generates a channel name from the URL when none is given', async () => {
  const { dir, store } = await tempStore();
  try {
    const rec = await store.record({
      model: 'm1',
      url: 'https://relay.example.com/proxy/v1?token=secret',
      endpoint: 'https://relay.example.com/proxy/v1/chat/completions',
      metrics: METRICS
    });
    assert.equal(rec.channelName, 'relay.example.com/proxy');
    assert.equal(rec.url, 'https://relay.example.com/proxy/v1');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('record rejects a missing model', async () => {
  const { dir, store } = await tempStore();
  try {
    await assert.rejects(
      () => store.record({ url: 'https://x.test', metrics: METRICS }),
      /model/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('record persists speed reliability fields', async () => {
  const { dir, store } = await tempStore();
  try {
    const rec = await store.record({
      model: 'deepseek-v4.1',
      url: 'https://relay.example.com/v1',
      metrics: {
        ...METRICS,
        tokensPerSecond: 129.03,
        tokensPerSecondRaw: 4000,
        tpsBasis: 'floor',
        tpsReliable: false,
        tpsReason: '内容整段一次性到达（单个 chunk）',
        deliveryMode: 'single',
        streamWindow: 0,
        contentChunks: 1,
        reasoningHidden: true
      }
    });
    assert.equal(rec.tps, 129.03);
    assert.equal(rec.tpsReliable, false);
    assert.equal(rec.tpsRaw, 4000);
    assert.equal(rec.tpsBasis, 'floor');
    assert.equal(rec.deliveryMode, 'single');
    assert.equal(rec.streamWindow, 0);
    assert.equal(rec.outputChunks, 1);
    assert.equal(rec.reasoningHidden, true);
    assert.match(rec.tpsReason, /整段/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy records without reliability fields keep null instead of false', async () => {
  const { dir, store } = await tempStore();
  try {
    const rec = await store.record({ model: 'm1', url: 'https://x.test', metrics: METRICS });
    // null 表示「旧记录，当时没有这套判定」，前端按可信处理；false 才是真的不可信
    assert.equal(rec.tpsReliable, null);
    assert.equal(rec.tpsBasis, null);
    assert.equal(rec.tpsRaw, null);
    assert.equal(rec.deliveryMode, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('keeps newest records up to max', async () => {
  const { dir, store } = await tempStore({ max: 3 });
  try {
    for (let i = 1; i <= 5; i++) {
      await store.record({
        model: 'm' + i,
        url: 'https://x.test',
        metrics: { ...METRICS, tokensPerSecond: i }
      });
    }
    const list = await store.list();
    assert.deepEqual(list.map((r) => r.model), ['m5', 'm4', 'm3']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('imports legacy records once and dedupes by composite key', async () => {
  const { dir, store } = await tempStore();
  try {
    const legacy = [
      { ts: 1000, model: 'm1', ttft: 100, totalTime: 2000, tps: 50, tokens: 100 },
      { ts: 2000, model: 'm2', ttft: 200, totalTime: 3000, tps: 40, tokens: 80 }
    ];

    const first = await store.importRecords(legacy);
    assert.equal(first.imported, 2);
    assert.equal((await store.list()).length, 2);
    assert.equal((await store.list())[0].channelName, '未记录');

    const second = await store.importRecords(legacy);
    assert.equal(second.imported, 0);
    assert.equal((await store.list()).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('clear removes all records and persists an empty file', async () => {
  const { dir, file, store } = await tempStore();
  try {
    await store.record({ model: 'm1', url: 'https://x.test', metrics: METRICS });
    const result = await store.clear();
    assert.equal(result.deleted, 1);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('treats a corrupt history file as empty', async () => {
  const { dir, file } = await tempStore();
  try {
    await writeFile(file, 'not json', 'utf8');
    const store = new SpeedHistoryStore({ file, logger: { error() {} } });
    assert.deepEqual(await store.list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('exposes the default max of 1000', () => {
  assert.equal(SPEED_HISTORY_MAX, 1000);
});

/**
 * 回归（P2-8）：没测到的指标不能被 Number() 折算成 0。
 *
 * Number(null) === 0、Number('') === 0，于是「上游没给 / 这一轮没测出来」会变成
 * 「首包 0ms、速度 0 t/s」这类假数据，还会把历史均值拉低。真实数据里 0 也是合法值
 * （比如内容在 0ms 窗口内到齐），所以判据不是值是否等于 0，而是值本身是否为空。
 */
test('record keeps null metrics as null instead of collapsing them to 0', async () => {
  const { dir, file, store } = await tempStore();
  try {
    const rec = await store.record({
      model: 'm-null',
      url: 'https://x.test',
      metrics: {
        ttft: null,
        totalTime: undefined,
        tokensPerSecond: null,
        tokensPerSecondRaw: '',
        streamWindow: '',
        tokens: null,
        contentChunks: null
      }
    });
    assert.equal(rec.ttft, null);
    assert.equal(rec.totalTime, null);
    assert.equal(rec.tps, null);
    assert.equal(rec.tpsRaw, null);
    assert.equal(rec.streamWindow, null);
    // 计数型字段保持 0 默认：这一轮确实没输出内容，0 个 token 是有意义的
    assert.equal(rec.tokens, 0);
    assert.equal(rec.outputChunks, 0);

    // 落盘再读回仍然是 null（否则重启后历史又变成一堆 0）
    const reread = new SpeedHistoryStore({ file });
    const list = await reread.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].ttft, null);
    assert.equal(list[0].streamWindow, null);
    assert.equal(list[0].tpsRaw, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('record keeps an explicit 0 as 0', async () => {
  const { dir, file, store } = await tempStore();
  try {
    const rec = await store.record({
      model: 'm-zero',
      url: 'https://x.test',
      metrics: {
        ttft: 0,
        totalTime: 0,
        tokensPerSecond: 0,
        tokensPerSecondRaw: 0,
        deliveryMode: 'single',
        streamWindow: 0
      }
    });
    assert.equal(rec.ttft, 0);
    assert.equal(rec.totalTime, 0);
    assert.equal(rec.tps, 0);
    assert.equal(rec.tpsRaw, 0);
    assert.equal(rec.streamWindow, 0);

    const reread = new SpeedHistoryStore({ file });
    const list = await reread.list();
    assert.equal(list[0].streamWindow, 0);
    assert.equal(list[0].ttft, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('deliveryMode none means the stream window was never measured', async () => {
  const { dir, file, store } = await tempStore();
  try {
    // 流里没解析到任何内容增量时，采集层的 streamWindow 是兜底的 0，
    // 但那是「没有首末 token 时间戳」，不是「内容在 0ms 内到齐」。
    const rec = await store.record({
      model: 'm-none',
      url: 'https://x.test',
      metrics: { ttft: null, totalTime: 800, tokensPerSecond: 0, deliveryMode: 'none', streamWindow: 0 }
    });
    assert.equal(rec.deliveryMode, 'none');
    assert.equal(rec.streamWindow, null);

    const reread = new SpeedHistoryStore({ file });
    assert.equal((await reread.list())[0].streamWindow, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 测速页的历史渲染在 public/index.html 的内联脚本里，没有模块出口，
 * 所以从源码里取出函数原文来跑 —— 跑的是仓库里真实发布的那份代码，
 * 而不是在测试里复刻一份逻辑（复刻的副本会和线上代码各走各的）。
 */
async function loadNumOrNullFromPage() {
  const source = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  // 依赖它是单行定义；若改成多行请同步改这段提取逻辑
  const hit = source.match(/function numOrNull\(([^)]*)\) \{[^\n]*\}/);
  assert.ok(hit, 'public/index.html 里应能定位到 numOrNull 的定义');
  return new Function(`${hit[0]}\nreturn numOrNull;`)();
}

test('history page treats a missing metric as missing, not as 0', async () => {
  const numOrNull = await loadNumOrNullFromPage();
  for (const empty of [null, undefined, '', '   ']) {
    assert.equal(numOrNull(empty), null, `${JSON.stringify(empty)} 应视为「没有这个指标」`);
  }
  assert.equal(numOrNull(0), 0, '显式 0 必须保留');
  assert.equal(numOrNull('0'), 0);
  assert.equal(numOrNull(123.5), 123.5);
  assert.equal(numOrNull('abc'), null);

  // 历史分组平均：没有 ttft 的行不能按 0 参与平均，否则均值被整段拉低
  const ttfts = [null, 300, '', 500].map(numOrNull).filter((v) => v != null);
  assert.deepEqual(ttfts, [300, 500]);
  assert.equal(ttfts.reduce((a, b) => a + b, 0) / ttfts.length, 400);
});
