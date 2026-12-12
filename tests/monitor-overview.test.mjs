import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { MonitorStore } from '../monitor/store.js';
import { createMonitorRouter } from '../monitor/api.js';
import { AUTH_TOKEN } from '../monitor/config.js';

test('overview includes the current hour and lists disabled targets without counting them', async t => {
  const store = new MonitorStore(':memory:');
  t.after(() => store.close());
  const baseUrl = 'https://example.invalid';
  const cid = store.createChannel({ name: 'one', baseUrl });
  const other = store.createChannel({ name: 'two', baseUrl, enabled: false });
  const active = store.createTarget(cid, { model: 'active' });
  const off = store.createTarget(cid, { model: 'off', enabled: false });
  const paused = store.createTarget(other, { model: 'paused' });
  const ts = Date.now();
  store.bumpRollup({ target_id: active, ts, ok: true, ttft_ms: 123 });
  store.bumpRollup({ target_id: off, ts, ok: false });
  const app = express();
  app.use(createMonitorRouter({ store }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/overview`, {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
  });
  assert.equal(response.status, 200);
  const { cards, disabled, summary, generatedAt } = await response.json();
  assert.deepEqual(cards.map(c => c.id), [active]);
  assert.deepEqual(new Set(disabled.map(c => c.id)), new Set([off, paused]));
  assert.ok(disabled.every(c => c.state === 'disabled' && !('baseUrl' in c)));
  assert.equal(summary.total, 1);
  assert.equal(summary.probes24h, 1);
  assert.equal(summary.availability, 1);
  const series = cards[0].series;
  assert.equal(series.length, 24);
  assert.equal(series.at(-1).t, Math.floor(generatedAt / 3600000) * 3600000);
  assert.equal(series.find(h => h.total)?.ttft, 123);
});
