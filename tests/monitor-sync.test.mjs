/**
 * 测速页 → 渠道监控 的渠道合并规则。
 *
 * 关键点：同一个上游的地址写法可能完全不同（/v1、/v1/、/v1/chat/completions、
 * 百炼 compatible-mode），如果按字符串比就会把同一个渠道拆成多条，监控里出现
 * 一堆重复项。这里固定住归一化与合并语义。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MonitorStore, channelUrlKey } from '../monitor/store.js';

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-sync-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  try {
    return fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('channelUrlKey 把同一上游的不同写法归一', () => {
  assert.equal(
    channelUrlKey('https://api.demo.com/v1'),
    channelUrlKey('https://api.demo.com/v1/chat/completions')
  );
  assert.equal(
    channelUrlKey('https://api.demo.com/v1/'),
    channelUrlKey('https://API.demo.com/v1')
  );
  // 百炼：只填域名与填 compatible-mode 前缀是同一个渠道
  assert.equal(
    channelUrlKey('https://dashscope.aliyuncs.com'),
    channelUrlKey('https://dashscope.aliyuncs.com/compatible-mode/v1')
  );
  // 不同上游不能被并到一起
  assert.notEqual(
    channelUrlKey('https://a.demo.com/v1'),
    channelUrlKey('https://b.demo.com/v1')
  );
});

test('importChannels 按归一化地址 + Key 合并，重复同步不产生副本', () => {
  withStore((store) => {
    const records = [
      { url: 'https://api.demo.com/v1', apiKey: 'sk-a', model: 'gpt-5.5', name: 'demo' },
      // 同一个渠道同一个模型，只是地址写法不同 → 不应再建
      { url: 'https://api.demo.com/v1/chat/completions', apiKey: 'sk-a', model: 'gpt-5.5', name: 'demo' },
      // 同一个渠道的新模型 → 挂到已有渠道下
      { url: 'https://api.demo.com/v1/', apiKey: 'sk-a', model: 'claude-x', name: 'demo' },
      // Key 不同 = 不同的配额来源 → 必须单独一个渠道
      { url: 'https://api.demo.com/v1', apiKey: 'sk-b', model: 'gpt-5.5', name: 'demo-backup' }
    ];

    const first = store.importChannels(records, { group: '测速同步' });
    assert.equal(first.channels, 2);
    assert.equal(first.targets, 3);
    assert.equal(first.skipped, 1);
    assert.equal(store.listChannels().length, 2);

    // 再同步一次必须完全幂等
    const again = store.importChannels(records, { group: '测速同步' });
    assert.equal(again.channels, 0);
    assert.equal(again.targets, 0);
    assert.equal(again.skipped, 4);
    assert.equal(store.listChannels().length, 2);
  });
});

test('监控侧空 Key 的渠道在同步时补 Key，而不是新建重复渠道', () => {
  withStore((store) => {
    store.importChannels([{ url: 'https://api.blank.com/v1', apiKey: '', model: 'm1', name: 'blank' }]);
    const r = store.importChannels([
      { url: 'https://api.blank.com/v1/chat/completions', apiKey: 'sk-fill', model: 'm2', name: 'blank' }
    ]);
    assert.equal(r.channels, 0);
    assert.equal(r.updatedKeys, 1);
    assert.equal(r.targets, 1);
    assert.equal(store.listChannels().length, 1);
    assert.equal(store.listTargets().length, 2);
  });
});

test('本机导入默认停用：enabled:false 的新渠道不进调度，已有渠道保持原状态', () => {
  withStore((store) => {
    // 已明确启用的渠道保持运行；同步接口本身不再传 enabled:true。
    const a = store.importChannels([{ url: 'https://a.demo.com/v1', apiKey: 'k1', model: 'm1', name: 'A' }], { enabled: true });
    assert.equal(a.channels, 1);
    assert.equal(a.createdChannelIds.length, 1);
    const ca = store.listChannels().find((c) => c.name === 'A');
    assert.equal(ca.enabled, 1);
    assert.equal(store.listRunnable().filter((t) => t.channel_id === ca.id).length, 1);

    // 本机导入（/import）新建渠道停用，且不产生可调度目标
    const b = store.importChannels(
      [{ url: 'https://b.demo.com/v1', apiKey: 'k2', model: 'm2', name: 'B' }],
      { enabled: false }
    );
    assert.equal(b.channels, 1);
    const cb = store.listChannels().find((c) => c.name === 'B');
    assert.equal(cb.enabled, 0);
    assert.equal(b.createdChannelIds[0], cb.id);
    assert.equal(store.listRunnable().filter((t) => t.channel_id === cb.id).length, 0);

    // 再次导入同一渠道（补模型）不能把用户停用的渠道悄悄打开
    store.importChannels(
      [{ url: 'https://b.demo.com/v1', apiKey: 'k2', model: 'm3', name: 'B' }],
      { enabled: false }
    );
    assert.equal(store.getChannel(cb.id).enabled, 0);
    assert.equal(store.listRunnable().filter((t) => t.channel_id === cb.id).length, 0);
  });
});
