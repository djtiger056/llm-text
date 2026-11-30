/**
 * 探测日志：原始返回落库、保留期清理、JSONL 归档。
 *
 * 这几条是「重启不丢历史」的底线，改动时别把默认保留期改回 7 天——
 * 用户要的是默认一年，清理必须显式配置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MonitorStore, normalizeSettings } from '../monitor/store.js';
import { appendProbeLog, pruneLogs, dayKey } from '../monitor/archive.js';

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-log-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  try {
    return fn(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function withTarget(store) {
  const cid = store.createChannel({ name: 'demo', baseUrl: 'https://demo.example.invalid/v1', apiKey: 'sk-x' });
  return store.createTarget(cid, { model: 'gpt-x' });
}

test('设置的默认值与边界：明细默认一年、超时 30s、上限放到 10 年', () => {
  const s = normalizeSettings({});
  assert.equal(s.retentionDays, 365);
  assert.equal(s.rollupRetentionDays, 400);
  assert.equal(s.probeTimeoutMs, 30000);
  assert.equal(s.saveRaw, true);
  assert.equal(s.rawLimit, 4000);

  // 旧的 365 天上限会把「长期保存」卡死，现在允许到 3650
  assert.equal(normalizeSettings({ retentionDays: 99999 }).retentionDays, 3650);
  assert.equal(normalizeSettings({ retentionDays: 0 }).retentionDays, 1);
  assert.equal(normalizeSettings({ probeTimeoutMs: 999999 }).probeTimeoutMs, 300000);
  assert.equal(normalizeSettings({ rawLimit: 10 }).rawLimit, 200);
});

test('探测原始返回写入 probes.raw，并能按时间范围读回', () => {
  withStore((store) => {
    const tid = withTarget(store);
    const raw = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]';
    store.insertProbe({
      target_id: tid, ts: Date.now(), level: 'l3', ok: true, state: 'up',
      http_status: 200, ttft_ms: 120, total_ms: 300, tokens_out: 3,
      error_kind: null, error_msg: '', sample: 'OK', raw, flags: { finishReason: 'stop' }
    });

    const rows = store.listProbes(tid, { hours: 0, level: 'l3', limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].raw, raw);
    assert.equal(rows[0].http_status, 200);

    // 24 小时窗口同样能取到
    assert.equal(store.listProbes(tid, { hours: 24, level: 'l3' }).length, 1);
    // 更早的记录不会混进来
    assert.equal(store.listProbes(tid, { hours: 1, level: 'l3' }).length, 1);
  });
});

test('旧库打开时自动补 raw 列，不丢已有记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-migrate-'));
  const file = join(dir, 'monitor.db');
  try {
    // 模拟加 raw 之前的表结构
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE probes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL, ts INTEGER NOT NULL, level TEXT NOT NULL,
      ok INTEGER NOT NULL, state TEXT NOT NULL, http_status INTEGER,
      ttft_ms INTEGER, total_ms INTEGER, tokens_in INTEGER, tokens_out INTEGER,
      error_kind TEXT, error_msg TEXT, sample TEXT, flags TEXT
    )`);
    old.prepare('INSERT INTO probes (target_id,ts,level,ok,state) VALUES (?,?,?,?,?)')
      .run('t-old', Date.now(), 'l3', 1, 'up');
    old.close();

    const store = new MonitorStore(file);
    const cols = store.db.prepare('PRAGMA table_info(probes)').all().map((c) => String(c.name));
    assert.ok(cols.includes('raw'), 'raw 列应被自动补上');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM probes').get().n, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('清理只删超过保留期的明细；聚合不会比明细先过期', () => {
  withStore((store) => {
    const tid = withTarget(store);
    const now = Date.now();
    const old = now - 500 * 86400_000;

    for (const ts of [old, now]) {
      store.insertProbe({
        target_id: tid, ts, level: 'l3', ok: true, state: 'up',
        http_status: 200, ttft_ms: 100, total_ms: 200, raw: 'x'
      });
      store.bumpRollup({ target_id: tid, ts, ok: true, state: 'up', ttft_ms: 100, total_ms: 200 });
    }

    const r = store.cleanup({ retentionDays: 365, rollupRetentionDays: 400 });
    assert.equal(r.probes, 1);
    assert.equal(r.retentionDays, 365);
    assert.equal(r.rollupDays, 400);
    assert.ok(r.rollups >= 1, '500 天前的聚合应被清掉');

    const left = store.listProbes(tid, { hours: 0, level: 'l3', limit: 10 });
    assert.equal(left.length, 1);
    assert.ok(left[0].ts > old, '保留期内的记录必须还在');

    // 明细拉到 10 年时，聚合保留期自动跟随，避免图上有轴没数据
    const r2 = store.cleanup({ retentionDays: 3650, rollupRetentionDays: 400 });
    assert.equal(r2.rollupDays, 3650);
  });
});

test('JSONL 归档：一行一条探测，按保留期删除旧文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-archive-'));
  const now = Date.now();
  try {
    const record = { ts: now, model: 'gpt-x', level: 'l3', ok: true, raw: 'data: {"ok":1}' };
    assert.equal(await appendProbeLog(record, dir), true);

    const name = dayKey(now) + '.jsonl';
    assert.ok(existsSync(join(dir, name)));
    const line = readFileSync(join(dir, name), 'utf8').trim();
    assert.equal(JSON.parse(line).raw, record.raw);

    // 造一个明显过期的文件
    const oldName = dayKey(now - 400 * 86400_000) + '.jsonl';
    writeFileSync(join(dir, oldName), '{"old":1}\n');

    const pruned = await pruneLogs(dir, 365, now);
    assert.equal(pruned.files, 1);
    assert.ok(!existsSync(join(dir, oldName)), '过期归档应被删除');
    assert.ok(existsSync(join(dir, name)), '保留期内的归档不能动');

    // 关闭归档时不应产生新文件
    const before = readdirSync(dir).length;
    assert.equal(await appendProbeLog({ ts: now }, ''), false);
    assert.equal(readdirSync(dir).length, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storageInfo 汇报库路径、大小与时间跨度', () => {
  withStore((store, dir) => {
    const tid = withTarget(store);
    const ts = Date.now() - 1000;
    store.insertProbe({ target_id: tid, ts, level: 'l3', ok: true, state: 'up', raw: 'y' });
    const info = store.storageInfo();
    assert.equal(info.dbFile, join(dir, 'monitor.db'));
    assert.ok(info.dbBytes > 0);
    assert.equal(info.probes, 1);
    assert.equal(info.oldestTs, ts);
    assert.ok(info.logDir);
  });
});
