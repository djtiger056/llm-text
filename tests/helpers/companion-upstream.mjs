/**
 * 伴侣选型测试用的本地假上游（OpenAI 兼容 chat/completions）。
 *
 * 只监听 127.0.0.1，不读取任何真实渠道信息，也不把请求写进项目日志。
 * 每个测试可给 handler 注入自己的响应；默认返回可预测的、带序号的短文本。
 *
 * 用法：
 *   const up = await startMockUpstream({ handler: ({ body, index }) => ({ content: '...' }) });
 *   try { ... up.url ... } finally { await up.close(); }
 *
 * handler 可返回：
 *   { content, finishReason, usage, status, headers, text, rawJson, delayMs, gate }
 *   - usage: undefined => 默认带 usage；null => 不返回 usage 字段
 *   - gate: Promise => 等它 resolve 才响应；也可用 up.hold() + up.release(index) 挂起
 *   - delayMs: 延迟响应（可配合 runner 的超时测试）
 *   - text: 原样返回正文（模拟非 JSON / 原始错误页）
 *   - status: 非 2xx 时按 { text } 或 { rawJson } 返回
 */
import http from 'node:http';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function normaliseUsage(usage, fallback) {
  if (usage === null) return null;
  if (usage === undefined) return fallback === false ? null : { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
  return usage;
}

/**
 * @param {object} [opts]
 * @param {(ctx: {body: any, index: number, method: string, url: string, call: object, req: any}) => any} [opts.handler]
 * @param {boolean} [opts.hold] 初始是否挂起每个响应，直到 release()
 * @param {boolean} [opts.usage] 默认响应是否带 usage（false 则省略）
 * @param {boolean} [opts.recordAuth] 是否在 calls 里记录 Authorization 头（仅测试用；默认 true）
 * @param {number} [opts.port]
 */
export async function startMockUpstream(opts = {}) {
  const host = '127.0.0.1';
  const calls = [];
  const gates = new Map();
  const sockets = new Set();
  let holdMode = !!opts.hold;
  let handler = typeof opts.handler === 'function' ? opts.handler : null;
  let closed = false;
  let waiters = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }
      const index = calls.length;
      const gate = deferred();
      gates.set(index, gate);
      const call = {
        index,
        method: req.method || '',
        url: req.url || '',
        headers: { ...req.headers },
        body,
        rawBody,
        receivedAt: Date.now(),
        releasedAt: null,
        respondedAt: null,
        aborted: false,
        released: false,
        status: null
      };
      if (opts.recordAuth === false) delete call.headers.authorization;
      calls.push(call);
      for (const w of waiters.splice(0)) w();
      // 注意：不能盯 req 的 close —— 请求体读完它就会触发，即使响应还挂着。
      res.on('close', () => {
        if (!res.writableEnded) call.aborted = true;
      });

      try {
        let spec = null;
        if (handler) {
          spec = await handler({ body, index, method: call.method, url: call.url, call, req });
        }
        if (spec == null) spec = {};
        if (typeof spec === 'string') spec = { content: spec };
        const waitGate = spec.gate || (holdMode || spec.hold ? gate.promise : null);
        if (waitGate) {
          await waitGate;
          call.released = true;
          call.releasedAt = Date.now();
        }
        if (spec.delayMs) await new Promise(r => setTimeout(r, spec.delayMs));
        if (closed || res.writableEnded || res.destroyed) return;
        await sendSpec(res, spec, call, opts);
      } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: { message: String(err && err.message || err) } }));
          } catch { /* socket 已断 */ }
        }
      }
    });
  });

  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(opts.port) || 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = address.port;
  const url = `http://${host}:${port}/v1/chat/completions`;

  return {
    url,
    port,
    host,
    get calls() { return calls; },
    get count() { return calls.length; },
    get pending() { return calls.filter(c => c.status == null && !c.aborted).length; },
    setHandler(fn) { handler = fn; },
    hold() { holdMode = true; },
    unhold() { holdMode = false; },
    release(target) {
      if (target === undefined || target === 'all') {
        for (const g of gates.values()) g.resolve();
        holdMode = false;
        return;
      }
      const idx = typeof target === 'number' ? target : calls.findIndex(c => c.index === target);
      const g = gates.get(idx);
      if (g) g.resolve();
      if (idx >= 0 && calls[idx]) calls[idx].released = true;
    },
    releaseAll() {
      for (const g of gates.values()) g.resolve();
      holdMode = false;
    },
    reset() {
      calls.length = 0;
      gates.clear();
    },
    waitForRequests(n, timeoutMs = 4000) {
      if (calls.length >= n) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待第 ${n} 个上游请求超时（当前 ${calls.length}）`)), timeoutMs);
        const check = () => {
          if (calls.length >= n) { clearTimeout(timer); resolve(); }
          else waiters.push(check);
        };
        waiters.push(check);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const g of gates.values()) g.resolve();
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      await new Promise(resolve => server.close(() => resolve()));
      // server.close 在 keep-alive 连接下可能晚回调；这里再兜底一次
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    }
  };
}

async function sendSpec(res, spec, call, opts) {
  const usageFallback = opts.usage !== false;
  const status = Number(spec.status) || 200;
  call.status = status;
  call.respondedAt = Date.now();
  if (spec.destroy) {
    res.destroy();
    return;
  }
  if (spec.headers && typeof spec.headers === 'object') {
    for (const [k, v] of Object.entries(spec.headers)) {
      try { res.setHeader(k, v); } catch { /* ignore */ }
    }
  }
  if (spec.text !== undefined) {
    res.statusCode = status;
    if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(String(spec.text));
    return;
  }
  let payload;
  if (spec.rawJson !== undefined) {
    payload = spec.rawJson;
  } else {
    const content = spec.content !== undefined ? spec.content : defaultContent(call);
    payload = {
      id: `mock-${call.index}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: (call.body && call.body.model) || 'mock-model',
      choices: [{
        index: 0,
        finish_reason: spec.finishReason || 'stop',
        message: { role: 'assistant', content: content == null ? '' : String(content) }
      }]
    };
    const usage = normaliseUsage(spec.usage, usageFallback);
    if (usage !== null) payload.usage = usage;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function defaultContent(call) {
  const body = call.body || {};
  const lastUser = Array.isArray(body.messages)
    ? [...body.messages].reverse().find(m => m && m.role === 'user')
    : null;
  const text = lastUser && typeof lastUser.content === 'string' ? lastUser.content : '';
  return `可预测回复#${call.index}：${text.slice(0, 24)}`;
}

/** 构造一个带 usage 的标准成功响应 spec（供 handler 复用） */
export function ok(content, extra = {}) {
  return { content, ...extra };
}

/** 从一次请求体里取出 messages（简化测试断言） */
export function messagesOf(call) {
  return (call && call.body && Array.isArray(call.body.messages)) ? call.body.messages : [];
}

/**
 * 兼容 OpenAI 但故意不规范的响应：缺 usage / finish_reason=length / 空文本。
 * 这些是失败注入，不是正常路径。
 */
export function truncation(content = '说到一半', extra = {}) {
  return { content, finishReason: 'length', usage: null, ...extra };
}
