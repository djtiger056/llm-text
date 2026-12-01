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
  const dir = mkdtempSync(join(tmpdir(), 'monitor-interval-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const scheduler = new MonitorScheduler({ store });
  const app = express(); app.use(express.json());
  app.use('/api/monitor', createMonitorRouter({ store, scheduler, alerter: {} }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/monitor${path}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` }, body: JSON.stringify(body)
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try { await fn({ store, scheduler, request }); }
  finally { await new Promise(r => server.close(r)); store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('editing a channel updates existing model intervals and pending schedule without changing key/history', async () => {
  await fixture(async ({ store, request }) => {
    const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1', apiKey: 'fixture-key' });
    const ids = [300, 600].map(intervalSec => store.createTarget(cid, { model: `fixture-${intervalSec}`, intervalSec }));
    for (const id of ids) store.saveState(id, { ...store.getState(id), state: 'up', next_probe_at: Date.now() + 3600000 });
    const encrypted = store.getChannel(cid).api_key_enc;
    const now = Date.now();
    await request(`/channels/${cid}`, { name: 'edited', intervalSec: 60, timeoutMs: 45000 });
    for (const id of ids) {
      assert.equal(store.getTarget(id).interval_sec, 60);
      assert.equal(store.getTarget(id).timeout_ms, 45000);
      assert.ok(store.getState(id).next_probe_at >= now + 54000);
      assert.ok(store.getState(id).next_probe_at <= Date.now() + 66000);
    }
    assert.equal(store.getChannel(cid).api_key_enc, encrypted);
  });
});

test('a probe finishing with an old target row schedules using the newly saved interval', async () => {
  await fixture(async ({ store, scheduler, request }) => {
    const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1' });
    const id = store.createTarget(cid, { model: 'one', intervalSec: 300 });
    const old = store.getTarget(id);
    await request(`/targets/${id}`, { intervalSec: 60 });
    const state = { state: 'up' };
    scheduler.scheduleNext(old, state, {}, 1000);
    assert.ok(state.next_probe_at >= 55000 && state.next_probe_at <= 67000);
  });
});

test('editing one model replaces its queued time but preserves other models', async () => {
  await fixture(async ({ store, request }) => {
    const cid = store.createChannel({ name: 'fixture', baseUrl: 'https://fixture.example.invalid/v1' });
    const id = store.createTarget(cid, { model: 'one', intervalSec: 300 });
    const other = store.createTarget(cid, { model: 'two', intervalSec: 180 });
    store.saveState(id, { ...store.getState(id), state: 'up', next_probe_at: Date.now() + 3600000 });
    const otherDue = store.getState(other).next_probe_at;
    await request(`/targets/${id}`, { intervalSec: 60 });
    assert.ok(store.getState(id).next_probe_at <= Date.now() + 66000);
    assert.equal(store.getState(other).next_probe_at, otherDue);
    assert.equal(store.getTarget(other).interval_sec, 180);
  });
});
