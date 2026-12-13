/**
 * 独立验收脚本（lead 编写，不依赖被测代码之外的任何新增文件）。
 *
 * 目的：对报告里的 P1-1 / P1-2 做一次端到端复现，
 * 而不是只看执行者自己写的单测是否自洽。
 *
 * 运行：node scripts/verify-batch-acceptance.mjs
 */
import http from 'node:http';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MonitorStore } from '../monitor/store.js';
import { HaStore } from '../monitor/ha-store.js';
import { createHaRouter } from '../monitor/ha.js';

const results = [];
function check(name, pass, detail = '') {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

/** 上游行为：
 *  - half-stream：发一部分正文后突然断开（模拟流式中断）
 *  - heartbeat-error：先发 SSE 心跳注释行，再发 error 载荷（模拟中转站）
 *  - ok：正常流式
 */
function startUpstream(mode) {
  const state = { calls: 0 };
  const server = http.createServer(async (req, res) => {
    state.calls++;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = JSON.parse(raw); } catch { body = {}; }

    if (mode === 'half-stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"半截回答"}}]}\n\n');
      // 等一下让客户端确实收到首块，再粗暴断连
      setTimeout(() => { res.destroy(); }, 60);
      return;
    }
    if (mode === 'heartbeat-error') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': ping\n\n');
      setTimeout(() => {
        res.write('data: {"error":{"message":"unavailable"}}\n\n');
        res.end();
      }, 30);
      return;
    }
    // ok
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n');
    res.write('data: {"id":"x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n');
    res.end('data: [DONE]\n\n');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1`,
        get calls() { return state.calls; },
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); })
      });
    });
  });
}

async function buildHarness(modes) {
  const dir = mkdtempSync(join(tmpdir(), 'lead-accept-'));
  const store = new MonitorStore(join(dir, 'monitor.db'));
  const haStore = new HaStore(store.db);
  const ha = createHaRouter({ store, haStore });

  const ups = [];
  const members = [];
  for (let i = 0; i < modes.length; i++) {
    const up = await startUpstream(modes[i]);
    ups.push(up);
    const cid = store.createChannel({ name: `渠道${String.fromCharCode(65 + i)}`, baseUrl: up.base, apiKey: 'sk-test', provider: 'openai' });
    const tid = store.createTarget(cid, { model: 'glm-5.3', timeoutMs: 8000 });
    members.push({ cid, tid, up });
  }
  const created = ha.createService({
    name: '验收服务',
    publicModel: 'glm-5.3-ha',
    strategy: 'ordered',
    cooldownSec: 30,
    requireToken: false,
    members: members.map((m) => ({ targetId: m.tid }))
  });

  // 起一个网关，走真实 HTTP 代理路径（而不是 runTest 的非流式内部调用）
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/v1', ha.proxyRouter);
  const gateway = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  return {
    dir, store, haStore, ha, ups, members,
    serviceId: created.service.id,
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}/v1`,
    async close() {
      await new Promise((r) => gateway.close(r));
      await Promise.all(ups.map((u) => u.close()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function streamChat(url, timeoutMs = 15000) {
  return fetch(`${url}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.3-ha', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    signal: AbortSignal.timeout(timeoutMs)
  });
}

/* ---------------- P1-1：流式中断不得记成功 ---------------- */
{
  const h = await buildHarness(['half-stream']);
  try {
    let text = '';
    let thrown = null;
    try {
      const res = await streamChat(h.gatewayUrl);
      text = await res.text();
    } catch (err) {
      thrown = err;
    }

    const requests = h.ha.listRequests({ hours: 0, limit: 10 });
    const row = requests[0] || {};
    check('P1-1 上游半截流后断开：请求状态不是 ok', row.status !== 'ok',
      `status=${JSON.stringify(row.status)} errorKind=${JSON.stringify(row.errorKind)}（客户端收到 ${text.length} 字节${thrown ? '，连接异常：' + thrown.name : ''}）`);

    const availability = h.ha.overview();
    const series = (availability.series || []).reduce((n, b) => n + b.total, 0);
    const okBuckets = (availability.series || []).reduce((n, b) => n + b.ok, 0);
    check('P1-1 中断请求不计入可用率分子', !(series > 0 && okBuckets === series),
      `total=${series} ok=${okBuckets}`);

    const chain = h.ha.getRequestDetail(row.id)?.chain || [];
    check('P1-1 调用链能区分「中断」而不是成功', chain.length > 0 && chain[0].status !== 'ok',
      `chain[0].status=${JSON.stringify(chain[0] && chain[0].status)}`);
  } finally {
    await h.close();
  }
}

/* ---------------- P1-2：SSE 心跳不得当有效首包 ---------------- */
{
  const h = await buildHarness(['heartbeat-error', 'ok']);
  try {
    const res = await streamChat(h.gatewayUrl);
    const text = await res.text();
    const winner = decodeURIComponent(res.headers.get('x-ha-winner') || '');

    check('P1-2 心跳+error 的首个渠道被判失败并转移到备用', winner.includes('渠道B'),
      `winner=${winner}，渠道A 调用次数=${h.ups[1 - 1].calls}，渠道B 调用次数=${h.ups[1].calls}`);
    check('P1-2 客户端拿到的是备用渠道的正常内容', /OK/.test(text) && !/unavailable/.test(text),
      `响应片段=${JSON.stringify(text.slice(0, 80))}`);

    const requests = h.ha.listRequests({ hours: 0, limit: 10 });
    check('P1-2 请求记录有 1 次失败转移', (requests[0]?.failures || 0) === 1,
      `failures=${requests[0]?.failures}`);
  } finally {
    await h.close();
  }
}

const failed = results.filter((r) => !r.pass);
console.log(`\n共 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}`);
process.exit(failed.length ? 1 : 0);
