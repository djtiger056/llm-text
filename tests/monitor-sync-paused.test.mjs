import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { MonitorStore } from '../monitor/store.js';
import { MonitorScheduler } from '../monitor/scheduler.js';
import { createMonitorRouter } from '../monitor/api.js';
import { AUTH_TOKEN } from '../monitor/config.js';

async function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-paused-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const scheduler = new MonitorScheduler({ store });
  const dispatched = [];
  scheduler.runTargetRow = async row => dispatched.push(row.id);
  scheduler.lastCleanup = Date.now();
  const app = express(); app.use(express.json());
  app.use('/api/monitor', createMonitorRouter({ store, scheduler, alerter: {} }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const request = async (path, body, method = 'POST') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/monitor${path}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` }, body: JSON.stringify(body)
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try { await fn({ store, scheduler, dispatched, request }); }
  finally { server.closeAllConnections(); await new Promise(r => server.close(r)); store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const record = model => ({ url: 'https://fixture.example.invalid/v1', apiKey: 'fixture-key', model, name: 'saved fixture', enabled: true });

test('speed sync creates a disabled channel and dispatches only after explicit enable', async () => {
  await fixture(async ({ store, scheduler, dispatched, request }) => {
    const result = await request('/sync', { records: [record('first')], enabled: true });
    const cid = result.createdChannelIds[0];
    assert.equal(store.getChannel(cid).enabled, 0);
    assert.equal(result.enabled, false);
    await scheduler.tick();
    assert.deepEqual(dispatched, []);
    await request(`/channels/${cid}`, { enabled: true }, 'PATCH');
    await scheduler.tick();
    assert.deepEqual(dispatched, [store.listTargets(cid)[0].id]);
  });
});

test('sync/import new model into a running channel stays disabled and repeated saves preserve manual state', async () => {
  await fixture(async ({ store, scheduler, dispatched, request }) => {
    const cid = store.createChannel({ name: 'running', baseUrl: record('old').url, apiKey: 'fixture-key' });
    const old = store.createTarget(cid, { model: 'old' });
    for (const path of ['/sync', '/import']) {
      await request(path, { records: [record(path)] });
      const added = store.listTargets(cid).find(t => t.model === path);
      assert.equal(added.enabled, 0);
      assert.equal(store.getChannel(cid).enabled, 1);
      await scheduler.tick();
      assert.ok(!dispatched.includes(added.id));
      assert.ok(dispatched.includes(old));
      await request(`/targets/${added.id}`, { enabled: true }, 'PATCH');
      await request(path, { records: [record(path)] });
      assert.equal(store.getTarget(added.id).enabled, 1);
      await request(`/targets/${added.id}`, { enabled: false }, 'PATCH');
      await request(path, { records: [record(path)] });
      assert.equal(store.getTarget(added.id).enabled, 0);
    }
  });
});

test('store imports default to disabled and resaving a paused channel never enables it', async () => {
  await fixture(async ({ store, request }) => {
    const r = store.importChannels([record('first')]);
    const cid = r.createdChannelIds[0];
    assert.equal(store.getChannel(cid).enabled, 0);
    await request('/sync', { records: [record('second')] });
    assert.equal(store.getChannel(cid).enabled, 0);
    assert.equal(store.listRunnable().length, 0);
  });
});
