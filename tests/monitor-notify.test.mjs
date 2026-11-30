/**
 * 通知出口：事件订阅、最近发送结果、旧库迁移。
 *
 * 告警最容易出的问题不是「发不出去」，而是「该发的没发 / 不该发的发了一堆」，
 * 所以这里把事件过滤和降级开关钉死。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MonitorStore, normalizeSettings, normalizeEvents, NOTIFY_EVENTS
} from '../monitor/store.js';
import { createAlerter, sendOne } from '../monitor/alerts.js';
import { MonitorScheduler } from '../monitor/scheduler.js';

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-notify-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  try {
    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('自动化设置默认值：默认间隔 300s、故障复探 60s、降级告警开', () => {
  const s = normalizeSettings({});
  assert.equal(s.defaultIntervalSec, 300);
  assert.equal(s.downIntervalSec, 60);
  assert.equal(s.alertDegraded, true);

  assert.equal(normalizeSettings({ defaultIntervalSec: 10 }).defaultIntervalSec, 30);
  assert.equal(normalizeSettings({ defaultIntervalSec: 999999 }).defaultIntervalSec, 86400);
  assert.equal(normalizeSettings({ downIntervalSec: 1 }).downIntervalSec, 15);
  assert.equal(normalizeSettings({ downIntervalSec: 99999 }).downIntervalSec, 3600);
  assert.equal(normalizeSettings({ alertDegraded: false }).alertDegraded, false);
});

test('事件订阅归一化：空值回落到故障 + 恢复，非法值被丢弃', () => {
  assert.equal(normalizeEvents(''), 'down,recover');
  assert.equal(normalizeEvents([]), 'down,recover');
  assert.equal(normalizeEvents(['recover', 'down']), 'down,recover');
  assert.equal(normalizeEvents('degraded'), 'degraded');
  assert.equal(normalizeEvents('down,recover,whatever'), 'down,recover');
  assert.deepEqual(NOTIFY_EVENTS, ['down', 'degraded', 'recover']);
});

test('通知出口：订阅事件可增改，最近发送结果可记录', () => {
  withStore((store) => {
    const id = store.createNotifyTarget({
      name: '运维群', type: 'wecom', url: 'https://example.invalid/hook', events: ['down', 'degraded']
    });
    let row = store.listNotifyTargets().find((x) => x.id === id);
    assert.equal(row.events, 'down,degraded');
    assert.equal(row.last_ok, null);
    assert.equal(row.last_sent_at, null);
    assert.equal(row.config, '{}');

    // QQ 的 token / 目标类型 / 群号走 config JSON
    store.updateNotifyTarget(id, { type: 'qq', config: { targetType: 'group', targetId: '123456' } });
    row = store.listNotifyTargets().find((x) => x.id === id);
    assert.equal(row.type, 'qq');
    assert.deepEqual(JSON.parse(row.config), { targetType: 'group', targetId: '123456' });

    store.updateNotifyTarget(id, { events: ['recover'], enabled: false });
    row = store.listNotifyTargets().find((x) => x.id === id);
    assert.equal(row.events, 'recover');
    assert.equal(row.enabled, 0);

    store.markNotifyResult(id, false, 'HTTP 404');
    row = store.listNotifyTargets().find((x) => x.id === id);
    assert.equal(row.last_ok, 0);
    assert.equal(row.last_error, 'HTTP 404');
    assert.ok(row.last_sent_at > 0);

    store.markNotifyResult(id, true);
    row = store.listNotifyTargets().find((x) => x.id === id);
    assert.equal(row.last_ok, 1);
    assert.equal(row.last_error, '');
  });
});

test('旧库的 notify_targets 自动补列，旧记录默认订阅故障 + 恢复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-notify-migrate-'));
  const file = join(dir, 'monitor.db');
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE notify_targets (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
    )`);
    old.prepare('INSERT INTO notify_targets (id,name,type,url,enabled,created_at) VALUES (?,?,?,?,?,?)')
      .run('n1', '老出口', 'webhook', 'https://example.invalid/hook', 1, Date.now());
    old.close();

    const store = new MonitorStore(file);
    const cols = store.db.prepare('PRAGMA table_info(notify_targets)').all().map((c) => String(c.name));
    for (const c of ['events', 'config', 'last_ok', 'last_error', 'last_sent_at']) {
      assert.ok(cols.includes(c), `${c} 列应被自动补上`);
    }
    const row = store.listNotifyTargets().find((x) => x.id === 'n1');
    assert.equal(row.events, 'down,recover');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('故障复探间隔按设置生效，正常时仍按模型自己的间隔', () => {
  const sched = new MonitorScheduler({ store: {} });
  const down = { state: 'down' };
  sched.scheduleNext({ interval_sec: 600 }, down, { downIntervalSec: 30 }, 1000);
  // 30s ± 10% → 27~33s
  assert.ok(down.next_probe_at >= 1000 + 27_000 && down.next_probe_at <= 1000 + 33_000,
    `down 复探应约 30s，实际 ${down.next_probe_at - 1000}ms`);

  const up = { state: 'up' };
  sched.scheduleNext({ interval_sec: 600 }, up, { downIntervalSec: 30 }, 1000);
  assert.ok(up.next_probe_at >= 1000 + 540_000 && up.next_probe_at <= 1000 + 660_000,
    `正常间隔应约 600s，实际 ${up.next_probe_at - 1000}ms`);

  // 模型间隔本身比复探间隔还短时，不能因为故障被拉长
  const fast = { state: 'down' };
  sched.scheduleNext({ interval_sec: 30 }, fast, { downIntervalSec: 300 }, 0);
  assert.ok(fast.next_probe_at <= 33_000);
});

test('告警按出口订阅过滤；关闭降级告警后 warning 不再外发', async () => {
  const calls = [];
  const settings = normalizeSettings({ alertEnabled: true, alertDegraded: true });
  const targets = [
    { id: 'a', name: '全量', type: 'webhook', url: 'https://example.invalid/a', enabled: 1, events: 'down,recover' },
    { id: 'b', name: '只看降级', type: 'webhook', url: 'https://example.invalid/b', enabled: 1, events: 'degraded' },
    { id: 'c', name: '停用的', type: 'webhook', url: 'https://example.invalid/c', enabled: 0, events: 'down,recover' }
  ];
  const fakeStore = {
    listNotifyTargets: () => targets,
    getSettings: () => settings,
    markNotifyResult: (id, ok, err) => calls.push({ id, ok, err }),
    markIncidentNotified: () => {}
  };
  const fetched = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    return { ok: true, status: 200 };
  };
  try {
    const alerter = createAlerter({ store: fakeStore, logger: { warn() {} } });

    // 故障只发给订阅了 down 的出口
    let r = await alerter.dispatch('t', 'x', 'down');
    assert.equal(r.sent, 1);
    assert.deepEqual(calls.map((c) => c.id), ['a']);

    calls.length = 0;
    // 降级只发给订阅了 degraded 的出口
    r = await alerter.dispatch('t', 'x', 'degraded');
    assert.equal(r.sent, 1);
    assert.deepEqual(calls.map((c) => c.id), ['b']);

    calls.length = 0;
    // 恢复回到订阅了 recover 的出口
    r = await alerter.dispatch('t', 'x', 'recover');
    assert.equal(r.sent, 1);
    assert.deepEqual(calls.map((c) => c.id), ['a']);

    // 关掉降级告警：warning 事件直接跳过，不发请求
    settings.alertDegraded = false;
    fetched.length = 0;
    calls.length = 0;
    await alerter.onIncident({
      type: 'opened',
      target: { channelName: 'c', model: 'm' },
      incident: { id: 1, severity: 'warning', cause: 'timeout', started_at: Date.now() }
    });
    assert.equal(fetched.length, 0);

    // 故障仍然要发
    await alerter.onIncident({
      type: 'opened',
      target: { channelName: 'c', model: 'm' },
      incident: { id: 2, severity: 'critical', cause: 'timeout', started_at: Date.now() }
    });
    assert.ok(fetched.length > 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('QQ（OneBot v11）：群消息 / 私聊的地址、鉴权与消息体', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 } })
    };
  };
  try {
    const r1 = await sendOne({
      type: 'qq',
      url: 'http://127.0.0.1:3000/',
      config: JSON.stringify({ targetType: 'group', targetId: '123456', accessToken: 'tok' })
    }, '标题', '**渠道告警**\n渠道：a/b');

    assert.equal(r1.ok, true);
    assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_group_msg');
    assert.equal(calls[0].headers.Authorization, 'Bearer tok');
    assert.equal(calls[0].body.group_id, 123456);
    assert.equal(calls[0].body.message.includes('**'), false, 'QQ 是纯文本，应去掉 markdown 星号');

    const r2 = await sendOne({
      type: 'qq',
      url: 'http://127.0.0.1:3000',
      config: JSON.stringify({ targetType: 'private', targetId: '654321' })
    }, 't', 'x');

    assert.equal(r2.ok, true);
    assert.equal(calls[1].url, 'http://127.0.0.1:3000/send_private_msg');
    assert.equal(calls[1].body.user_id, 654321);
    assert.equal(calls[1].headers.Authorization, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('QQ：retcode 非 0 判失败并带回上游 message；目标为空直接报错', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ status: 'failed', retcode: 100, message: '群号不存在' })
  });
  try {
    const r = await sendOne({
      type: 'qq',
      url: 'http://127.0.0.1:3000',
      config: JSON.stringify({ targetType: 'group', targetId: '999' })
    }, 't', 'x');
    assert.equal(r.ok, false);
    assert.match(r.error, /群号不存在/);

    const empty = await sendOne({
      type: 'qq',
      url: 'http://127.0.0.1:3000',
      config: '{}'
    }, 't', 'x');
    assert.equal(empty.ok, false);
    assert.match(empty.error, /目标/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
