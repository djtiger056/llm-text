import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChannelStore, CHANNELS_MAX, createCipher } from '../channels-store.js';

const BASE = {
  id: 'c1',
  name: '主力渠道',
  url: 'https://api.deepseek.com/v1',
  apiKey: 'sk-live-secret-001',
  model: 'deepseek-chat',
  maxTokens: '512',
  temperature: '0.7',
  extras: { index: '你好' },
  thinking: { enabled: true, style: 'deepseek', effort: 'high', budget: '' }
};

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'channels-'));
}

/** 模拟进程重启：同一文件、全新实例 */
function reopen(file) {
  return new ChannelStore({ file });
}

test('upsert 加密落盘：磁盘无明文 Key，重启后能解密读回', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    const store = new ChannelStore({ file });
    const saved = await store.upsert(BASE);

    assert.equal(saved.id, 'c1');
    assert.equal(saved.apiKey, 'sk-live-secret-001');
    assert.equal(saved.thinking.style, 'deepseek');

    const raw = await readFile(file, 'utf8');
    assert.ok(!raw.includes('sk-live-secret-001'), '磁盘不应出现明文 Key');
    assert.ok(raw.includes('apiKeyEnc'), '应以加密字段落盘');

    const again = reopen(file);
    const list = await again.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].apiKey, 'sk-live-secret-001');
    assert.equal(list[0].extras.index, '你好');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('密钥文件 0600 并持久化到数据目录', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    await new ChannelStore({ file }).upsert(BASE);
    const secretFile = join(dir, '.channels-secret');
    const secret = (await readFile(secretFile, 'utf8')).trim();
    assert.ok(secret.length >= 32);
    const { statSync } = await import('fs');
    // Windows 没有 POSIX 权限位：chmod 是 no-op，mode 恒为 0666，只在类 Unix 上校验
    if (process.platform !== 'win32') {
      assert.equal(statSync(secretFile).mode & 0o777, 0o600);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MONITOR_SECRET 存在时以其为密钥，两个实例互通', async () => {
  const dir = await tempDir();
  const prev = process.env.MONITOR_SECRET;
  process.env.MONITOR_SECRET = 'x'.repeat(32);
  try {
    const file = join(dir, 'channels.json');
    await new ChannelStore({ file }).upsert(BASE);
    const list = await reopen(file).list();
    assert.equal(list[0].apiKey, 'sk-live-secret-001');
  } finally {
    if (prev == null) delete process.env.MONITOR_SECRET; else process.env.MONITOR_SECRET = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test('merge：新增 / 更新者胜 / 旧者跳过 / 非法跳过', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    const store = new ChannelStore({ file });
    const t0 = Date.now() - 10000;
    await store.upsert({ ...BASE, id: 'c1', createdAt: t0, updatedAt: t0, name: '旧名' });

    const r = await store.merge([
      { ...BASE, id: 'c2', name: '新渠道' },                              // 新增
      { ...BASE, id: 'c1', name: '新名', updatedAt: t0 + 5000 },          // 更新者胜
      { ...BASE, id: 'c1', name: '更旧名', updatedAt: t0 - 5000 },        // 旧者跳过
      { url: '', model: '' },                                              // 非法跳过
    ]);

    assert.deepEqual(r, { added: 1, updated: 1, skipped: 2 });
    const list = await store.list();
    assert.equal(list.length, 2);
    assert.equal(list.find((x) => x.id === 'c1').name, '新名');
    assert.equal(list.find((x) => x.id === 'c2').name, '新渠道');
    // createdAt 在更新时保留
    assert.equal(list.find((x) => x.id === 'c1').createdAt, t0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('remove / clear / replaceAll', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    const store = new ChannelStore({ file });
    await store.merge([{ ...BASE, id: 'a' }, { ...BASE, id: 'b' }, { ...BASE, id: 'c' }]);

    assert.equal(await store.remove('b'), true);
    assert.equal(await store.remove('not-exist'), false);
    assert.deepEqual((await store.list()).map((x) => x.id).sort(), ['a', 'c']);

    await store.replaceAll([{ ...BASE, id: 'z', name: '覆盖后' }]);
    const after = await store.list();
    assert.equal(after.length, 1);
    assert.equal(after[0].name, '覆盖后');

    assert.deepEqual(await store.clear(), { deleted: 1, total: 0 });
    assert.equal((await store.list()).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('字段清洗：非法 id 重生成、thinking 回退默认、extras 过滤非法键', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    const store = new ChannelStore({ file });
    const saved = await store.upsert({
      ...BASE,
      id: 'has space and 中文',
      thinking: { enabled: 'yes', style: 'bogus', effort: 'nope', budget: 12345678901234567890 },
      extras: { index: 'ok', 'bad key!': 'x', aaaaaaaaaaaaaaaaaaaaaaaaa: 'y', num: 42 }
    });
    assert.match(saved.id, /^ch-[0-9a-f]{8}$/);
    assert.deepEqual(saved.thinking, { enabled: false, style: 'auto', effort: 'medium', budget: '1234567890123456' });
    assert.deepEqual(saved.extras, { index: 'ok', num: '42' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('upsert 缺 url 或 model 抛错', async () => {
  const dir = await tempDir();
  try {
    const store = new ChannelStore({ file: join(dir, 'channels.json') });
    await assert.rejects(() => store.upsert({ id: 'x', url: '', model: 'm' }), /必填/);
    await assert.rejects(() => store.upsert({ id: 'x', url: 'https://a.com', model: '' }), /必填/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('损坏 / 非数组文件容错为空列表', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    await writeFile(file, '{not json', 'utf8');
    assert.deepEqual(await new ChannelStore({ file, logger: { error() {} } }).list(), []);

    await writeFile(file, '{"records": []}', 'utf8');
    assert.deepEqual(await new ChannelStore({ file, logger: { error() {} } }).list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('超过上限时只保留最新 max 条', async () => {
  const dir = await tempDir();
  try {
    const file = join(dir, 'channels.json');
    const store = new ChannelStore({ file, max: 3 });
    for (let i = 0; i < 5; i++) {
      await store.upsert({ ...BASE, id: 'c' + i, updatedAt: Date.now() + i });
    }
    const list = await store.list();
    assert.equal(list.length, 3);
    assert.equal(CHANNELS_MAX, 500);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createCipher 往返与篡改检测', () => {
  const c = createCipher('secret-'.repeat(4));
  const enc = c.encrypt('hello 你好');
  assert.ok(enc.startsWith('v1:'));
  assert.equal(c.decrypt(enc), 'hello 你好');
  assert.equal(c.encrypt(''), '');
  assert.equal(c.decrypt(''), '');
  // 兼容早期明文
  assert.equal(c.decrypt('plain-text'), 'plain-text');
  // 密文被改动 → 解密失败返回空串而不是乱码
  const tampered = enc.slice(0, -4) + 'AAAA';
  assert.equal(c.decrypt(tampered), '');
  // 不同密钥解不开
  assert.equal(createCipher('other-'.repeat(5)).decrypt(enc), '');
});
