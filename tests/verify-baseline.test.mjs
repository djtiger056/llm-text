import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

// VERIFY_DATA_DIR 必须在 import 之前设置（模块顶层读环境变量）
const dir = await mkdtemp(join(tmpdir(), 'verify-baseline-'));
process.env.VERIFY_DATA_DIR = dir;
const baseline = await import('../verify/baseline.js');

test.after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('基线：保存 → 列表 → 读取 → 删除', async () => {
  const saved = await baseline.saveBaseline({
    name: '官方直连',
    host: 'api.example.com',
    model: 'claude-opus-4.8',
    declaredModel: 'claude-opus-4.8',
    seed: '12345',
    capabilityCount: 12,
    capability: { summary: { passed: 10, total: 12, passRate: 10 / 12 } }
  });

  assert.ok(saved.id.startsWith('bl-'));
  const list = await baseline.listBaselines();
  assert.equal(list.length, 1);
  assert.equal(list[0].passed, 10);
  assert.equal(list[0].total, 12);

  const full = await baseline.getBaseline(saved.id);
  assert.equal(full.seed, '12345');
  assert.equal(full.capability.summary.passed, 10);

  assert.equal(await baseline.deleteBaseline(saved.id), true);
  assert.equal((await baseline.listBaselines()).length, 0);
});

test('基线：pickBaseline 优先同模型同 host', () => {
  const list = [
    { id: 'a', declaredModel: 'claude-opus-4.8', host: 'relay.com', createdAt: 2 },
    { id: 'b', declaredModel: 'claude-opus-4.8', host: 'official.com', createdAt: 3 },
    { id: 'c', declaredModel: 'gpt-6-sol', host: 'x.com', createdAt: 1 }
  ];
  assert.equal(baseline.pickBaseline(list, { model: 'claude-opus-4.8', host: 'official.com' }).id, 'b');
  assert.equal(baseline.pickBaseline(list, { model: 'claude-opus-4-8', host: 'none.com' }).id, 'a');
  assert.equal(baseline.pickBaseline(list, { model: 'deepseek-v4-pro', host: 'x.com' }), null);
});

test('基线：getBaseline 拒绝路径穿越', async () => {
  assert.equal(await baseline.getBaseline('../../etc/passwd'), null);
  assert.equal(await baseline.getBaseline(''), null);
});
