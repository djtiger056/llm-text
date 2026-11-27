/**
 * concurrency-test.js —— 上游并发承载压测
 *
 * 设计取舍：
 * 1. **纯服务端发起**：浏览器同源 HTTP/1.1 只有 6 条连接，页面里并发 20 个 fetch 实际会被排队，
 *    测出来的是浏览器而不是上游。所以并发全部由 Node 用 worker pool 派发。
 * 2. **极简请求**：默认一句「只回复 OK」，max_tokens 默认 64、思考关闭，
 *    目的是看「网络接入 + 排队 + 生成」整条链路能不能接住，而不是评测模型质量。
 * 3. **定压 / 阶梯两种模式**：定压看固定并发下的稳定性；阶梯按 1→2→4→8→16 逐档加压，
 *    每档单独统计，用来找「从哪一档开始崩」。
 * 4. **成功口径**：HTTP 2xx 且拿到合法 choices / SSE 数据即算接住；
 *    内容为空（思考吃光 max_tokens）也算成功 —— 压测关心的是接住，不是答得好。
 * 5. **延迟统计只用成功请求**：超时请求的延迟恒等于 timeout，混进百分位会把 P95 拉成 timeout 值，
 *    反而掩盖真实延迟分布；失败单独按状态码 / 错误类型统计。
 */

/** 并发上限：再高本机 Node 单进程也会先成为瓶颈，且很容易把中转站 IP 拉黑 */
export const MAX_CONCURRENCY = 64;
/** 单轮总请求上限：防止误填 5000 把额度烧光 */
export const MAX_TOTAL = 500;
/** 阶梯最多档位：超过就没有可读性了 */
export const MAX_STAGES = 8;

export const DEFAULT_PROMPT = '只回复 OK 两个字，不要解释。';

/** 输入不合法（业务层应回 400，而不是 500） */
export class ConcurrencyInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConcurrencyInputError';
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

/**
 * 生成压测计划。
 *
 * steady：`{ concurrency, total }` —— 固定并发 N，总共发 M 个请求（worker pool 一直保持 N 个在飞）。
 * ramp  ：`{ startConcurrency, maxConcurrency, factor, perStage }` —— 每档发 perStage 个请求，并发按 factor 递增。
 *
 * @returns {{mode:'steady'|'ramp', stages:{concurrency:number,count:number}[], totalRequests:number, maxConcurrency:number, estimatedTokens:number}}
 */
export function buildPlan(input = {}, { maxTokens = 64 } = {}) {
  const mode = input.mode === 'ramp' ? 'ramp' : 'steady';
  let stages = [];

  // 超上限一律拒绝而不是静默截断：压测参数被悄悄改小，结果就不可信了
  const rawConcurrency = Number(mode === 'steady' ? input.concurrency : input.maxConcurrency);
  if (Number.isFinite(rawConcurrency) && rawConcurrency > MAX_CONCURRENCY) {
    throw new ConcurrencyInputError(
      `并发数最多 ${MAX_CONCURRENCY}（再高本机单进程会先成为瓶颈）。当前填写 ${rawConcurrency}。`
    );
  }
  const rawTotal = Number(input.total != null ? input.total : input.count);
  if (mode === 'steady' && Number.isFinite(rawTotal) && rawTotal > MAX_TOTAL) {
    throw new ConcurrencyInputError(
      `总请求数 ${rawTotal} 超过单轮上限 ${MAX_TOTAL}，请调小后再压。`
    );
  }

  if (mode === 'steady') {
    const concurrency = clampInt(input.concurrency, 1, MAX_CONCURRENCY, 8);
    const total = clampInt(input.total != null ? input.total : input.count, 1, MAX_TOTAL, concurrency * 3);
    stages = [{ concurrency, count: total }];
  } else {
    const start = clampInt(input.startConcurrency, 1, MAX_CONCURRENCY, 1);
    const max = clampInt(input.maxConcurrency, start, MAX_CONCURRENCY, Math.min(start * 8, 16));
    const rawFactor = Number(input.factor);
    const factor = Number.isFinite(rawFactor) ? Math.min(Math.max(rawFactor, 1.5), 8) : 2;
    const perStage = clampInt(input.perStage, 1, 100, 8);

    let c = start;
    while (c < max && stages.length < MAX_STAGES - 1) {
      stages.push({ concurrency: c, count: perStage });
      const next = Math.ceil(c * factor);
      c = next > c ? Math.min(next, max) : max;
    }
    stages.push({ concurrency: max, count: perStage });
  }

  const totalRequests = stages.reduce((sum, s) => sum + s.count, 0);
  if (totalRequests > MAX_TOTAL) {
    throw new ConcurrencyInputError(
      `这一轮共 ${totalRequests} 个请求，超过单轮上限 ${MAX_TOTAL}。请减少「每档请求数」或降低并发档位。`
    );
  }

  const maxConcurrency = stages.reduce((m, s) => Math.max(m, s.concurrency), 1);
  const perRequestTokens = clampInt(maxTokens, 1, 8192, 64);

  return {
    mode,
    stages,
    totalRequests,
    maxConcurrency,
    // 仅用于给用户一个「最坏情况」的量级提示：请求数 × max_tokens
    estimatedTokens: totalRequests * perRequestTokens
  };
}

/** 线性插值百分位（输入需升序） */
export function percentile(sortedAsc, p) {
  const list = sortedAsc;
  if (!Array.isArray(list) || !list.length) return 0;
  const rank = (Math.min(Math.max(p, 0), 100) / 100) * (list.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return list[lo];
  return list[lo] + (list[hi] - list[lo]) * (rank - lo);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function latencyStats(values) {
  if (!values.length) {
    return { count: 0, min: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Math.round(sorted[0]),
    avg: round1(sum / sorted.length),
    p50: Math.round(percentile(sorted, 50)),
    p90: Math.round(percentile(sorted, 90)),
    p95: Math.round(percentile(sorted, 95)),
    p99: Math.round(percentile(sorted, 99)),
    max: Math.round(sorted[sorted.length - 1])
  };
}

export const ERROR_LABELS = {
  http_429: 'HTTP 429 限流',
  http_5xx: 'HTTP 5xx 上游错误',
  http_4xx: 'HTTP 4xx 请求错误',
  upstream_error: '上游业务错误',
  timeout: '请求超时',
  network: '连接失败',
  aborted: '已停止',
  bad_response: '响应异常'
};

/**
 * 汇总一批请求结果。
 * @param {Array} results runConcurrency 产出的单请求结果
 * @param {number} elapsedMs 这一批的墙钟耗时
 */
export function summarize(results, elapsedMs = 0) {
  const list = Array.isArray(results) ? results : [];
  const okResults = list.filter((r) => r && r.ok);
  const failedResults = list.filter((r) => r && !r.ok);

  const statusCounts = {};
  for (const r of list) {
    // 0 表示没拿到任何 HTTP 响应（超时 / 连接失败 / 被中止）
    const key = String(r.status || 0);
    statusCounts[key] = (statusCounts[key] || 0) + 1;
  }

  const errorKinds = {};
  for (const r of failedResults) {
    const kind = r.errorKind || 'bad_response';
    if (!errorKinds[kind]) errorKinds[kind] = { kind, label: ERROR_LABELS[kind] || kind, count: 0, sample: '' };
    errorKinds[kind].count++;
    if (!errorKinds[kind].sample && r.error) errorKinds[kind].sample = String(r.error).slice(0, 220);
  }

  const okLatencies = okResults.map((r) => Number(r.latencyMs) || 0);
  const okTtfts = okResults.map((r) => r.ttftMs).filter((v) => Number.isFinite(v));

  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  const qps = elapsed > 0 ? round1((list.length / elapsed) * 1000) : 0;

  return {
    requests: list.length,
    ok: okResults.length,
    failed: failedResults.length,
    successRate: list.length ? round1((okResults.length / list.length) * 1000) / 1000 : 0,
    elapsedMs: Math.round(elapsed),
    qps,
    latency: latencyStats(okLatencies),
    ttft: okTtfts.length ? latencyStats(okTtfts) : null,
    statusCounts,
    errorKinds: Object.values(errorKinds).sort((a, b) => b.count - a.count)
  };
}

/** 每种失败原因的处置建议 */
const ERROR_ADVICE = {
  http_429: '并发 / 速率配额被限流（429）。降并发或拉开间隔，也确认渠道是否有 RPM/TPM 限制。',
  http_5xx: '上游过载或网关异常（5xx）。这一档已经压过它的承载线，降低并发观察是否恢复。',
  http_4xx: '请求被拒（4xx）。先确认模型名、Key 权限与 max_tokens 等参数，再排查并发。',
  upstream_error: '上游在 200 响应里返回业务错误 —— 通常是配置问题（模型名 / Key / 余额），不是并发问题。',
  timeout: '请求在超时时间内没返回。可能是排队过长或生成太慢，先单请求测通再压。',
  network: '连接层失败（DNS / TLS / 连接被重置或拒绝）。检查本机出口、代理与目标域名，也可能是上游直接掐连接。',
  aborted: '压测被手动停止，或客户端断开。',
  bad_response: '返回内容不是合法的 OpenAI 结构。多半是地址路径不对（返回了网页）或被网关拦截。'
};

/**
 * 给出「上游是否接住」的结论。
 * 优先排除「配置错」这种假失败，避免把 401/模型不存在误判成并发顶不住。
 * 手动停止的轮次只统计已完成请求，不能拿成功率去评判上游，单独给 muted 结论。
 */
export function judge(summary, { stopped = false } = {}) {
  const s = summary || {};
  const total = s.requests || 0;
  const ok = s.ok || 0;
  const failed = s.failed || 0;

  if (!total) {
    return {
      level: 'muted',
      title: '没有请求完成',
      detail: '压测还没开始或全部请求在派发前就结束了。'
    };
  }

  if (stopped) {
    return {
      level: 'muted',
      title: `已停止（完成 ${ok}/${total}）`,
      detail: '手动停止的压测只统计已完成的请求，成功率与延迟仅供参考；要判断承载能力请跑完整一轮。'
    };
  }

  const kinds = s.errorKinds || [];
  const dominant = kinds[0] || null;
  const configKinds = new Set(['upstream_error', 'http_4xx', 'bad_response']);
  const allConfigError = failed > 0 && kinds.every((k) => configKinds.has(k.kind));

  // 全部失败且都是配置类错误：先说清楚这不是并发问题，否则用户会一直加并发白试
  if (!ok && allConfigError) {
    return {
      level: 'bad',
      title: '先修配置：请求本身没打通',
      detail: (dominant && ERROR_ADVICE[dominant.kind]) || '所有请求都被上游拒绝，先用单次测速确认地址、Key 与模型名。'
    };
  }

  const rate = s.successRate || 0;
  let level;
  let title;
  if (rate >= 0.99) {
    level = 'good';
    title = `上游稳定接住 ${ok}/${total}`;
  } else if (rate >= 0.95) {
    level = 'ok';
    title = `基本接住 ${ok}/${total}，偶发失败`;
  } else if (rate >= 0.8) {
    level = 'warn';
    title = `开始掉请求 ${ok}/${total}（成功率 ${(rate * 100).toFixed(1)}%）`;
  } else {
    level = 'bad';
    title = `接不住：只有 ${ok}/${total} 成功（${(rate * 100).toFixed(1)}%）`;
  }

  const parts = [];
  if (dominant) {
    parts.push(`主要失败原因：${dominant.label} × ${dominant.count}。`);
    if (ERROR_ADVICE[dominant.kind]) parts.push(ERROR_ADVICE[dominant.kind]);
  } else {
    parts.push('没有失败请求。想找承载上限，把「阶梯压测」的最大并发再往上调一档。');
  }
  if (s.latency && s.latency.count) {
    parts.push(`成功请求 P95 ${s.latency.p95}ms、P99 ${s.latency.p99}ms。`);
  }

  return { level, title, detail: parts.join(' ') };
}

/** 构造单个请求体；uniquePrompt 为 true 时拼一个随机后缀，避开上游对同一 prompt 的缓存 */
export function buildChatBody({
  model,
  prompt = DEFAULT_PROMPT,
  maxTokens = 64,
  temperature = 0.7,
  thinkingParams = {},
  stream = false
} = {}) {
  const body = {
    model,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: maxTokens,
    temperature,
    ...(thinkingParams || {})
  };
  if (stream) {
    body.stream = true;
    // 让上游在最后一个 chunk 带上 usage，能拿到 completion_tokens
    body.stream_options = { include_usage: true };
  }
  return body;
}

function describeFetchError(err) {
  const cause = err && err.cause;
  const code = cause && (cause.code || cause.errno);
  const map = {
    ENOTFOUND: '域名解析失败',
    EAI_AGAIN: 'DNS 解析超时',
    ECONNREFUSED: '连接被拒绝',
    ECONNRESET: '连接被重置',
    ETIMEDOUT: '连接超时',
    CERT_HAS_EXPIRED: 'TLS 证书过期',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS 证书不受信任',
    ERR_TLS_CERT_ALTNAME_INVALID: 'TLS 域名不匹配'
  };
  if (code && map[code]) return `${map[code]}（${code}）`;
  const msg = (err && err.message) || '未知错误';
  return msg.length > 180 ? msg.slice(0, 180) + '…' : msg;
}

function errorTextOf(payload) {
  if (!payload) return '上游返回错误';
  if (typeof payload === 'string') return payload.slice(0, 220);
  const msg = payload.message || payload.error || payload.msg;
  return String(msg || JSON.stringify(payload)).slice(0, 220);
}

/**
 * 单个请求：记录延迟 / TTFT / 状态 / 错误类型。
 * 所有分支都走 finish()，保证不会漏字段。
 */
async function runOne({
  index,
  stageIndex,
  concurrency,
  endpoint,
  apiKey,
  body,
  stream,
  timeoutSec,
  signal,
  dispatchedAt,
  runStart,
  fetchImpl
}) {
  const t0 = performance.now();
  // 下限放到 0.1s：服务端接口会夹到 ≥3s，这里只是让单测能快速验证超时分支
  const timeoutSignal = AbortSignal.timeout(Math.max(0.1, timeoutSec) * 1000);
  const composite = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const finish = (patch) => ({
    index,
    stageIndex,
    concurrency,
    dispatchedAt: Math.round(dispatchedAt),
    finishedAt: Math.round(performance.now() - runStart),
    latencyMs: Math.round(performance.now() - t0),
    ttftMs: null,
    ok: false,
    status: 0,
    errorKind: '',
    error: '',
    ...patch
  });

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body),
      signal: composite
    });

    const status = response.status;

    if (!response.ok) {
      let text = '';
      try { text = (await response.text()).slice(0, 220); } catch { /* 上游没给 body */ }
      const errorKind = status === 429 ? 'http_429' : (status >= 500 ? 'http_5xx' : 'http_4xx');
      return finish({
        status,
        errorKind,
        error: `HTTP ${status}${text ? '：' + text : ''}`
      });
    }

    if (!stream) {
      let text = '';
      try { text = await response.text(); } catch (err) {
        return finish({ status, errorKind: 'network', error: describeFetchError(err) });
      }
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
      if (!json || typeof json !== 'object') {
        return finish({
          status,
          errorKind: 'bad_response',
          error: `返回的不是 JSON：${text.slice(0, 140) || '(空响应)'}`
        });
      }
      if (json.error) {
        return finish({ status, errorKind: 'upstream_error', error: errorTextOf(json.error) });
      }
      if (!Array.isArray(json.choices) || !json.choices.length) {
        return finish({ status, errorKind: 'bad_response', error: '响应里没有 choices 字段' });
      }
      return finish({
        status,
        ok: true,
        completionTokens: json.usage && Number(json.usage.completion_tokens) || 0
      });
    }

    // 流式：读到第一个非空 delta 记为 TTFT；拿到合法 SSE 数据即算接住
    if (!response.body) {
      return finish({ status, errorKind: 'bad_response', error: '响应没有 body' });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let raw = '';          // 完整正文（限额），用于「上游忽略 stream 直接回 JSON」的兜底解析
    let sample = '';
    let sawData = false;
    let ttftMs = null;
    let upstreamError = '';
    let completionTokens = 0;

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (sample.length < 300) sample += text;
      if (raw.length < 262144) raw += text;
      buffer += text;

      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;

        let obj;
        try { obj = JSON.parse(data); } catch {
          // 非 JSON 的 data 行也算收到了流（部分中转会加注释行）
          sawData = sawData || !!data;
          continue;
        }
        if (obj && obj.error) {
          upstreamError = errorTextOf(obj.error);
          continue;
        }
        if (obj && obj.usage && Number(obj.usage.completion_tokens)) {
          completionTokens = Number(obj.usage.completion_tokens);
        }
        const delta = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
        const piece = delta && (delta.content || delta.reasoning_content || delta.reasoning);
        if (piece && ttftMs == null) ttftMs = Math.round(performance.now() - t0);
        if (delta || (obj && Array.isArray(obj.choices) && obj.choices.length)) sawData = true;
      }
    }

    if (upstreamError) {
      return finish({ status, ttftMs, errorKind: 'upstream_error', error: upstreamError });
    }
    if (!sawData) {
      // 部分中转会忽略 stream:true，直接回一个完整 JSON —— 这同样是接住了，
      // 不该记成「响应异常」（否则压测会误报上游接不住）。
      // 但此时没有真正的首包，TTFT 记为 null（用整段耗时冒充首包会误导）。
      let json = null;
      try { json = JSON.parse(raw); } catch { /* 不是 JSON，走下面的错误分支 */ }
      if (json && typeof json === 'object' && !json.error
        && Array.isArray(json.choices) && json.choices.length) {
        return finish({
          status,
          ok: true,
          streamFallback: true,
          completionTokens: (json.usage && Number(json.usage.completion_tokens)) || 0
        });
      }
      if (json && json.error) {
        return finish({ status, errorKind: 'upstream_error', error: errorTextOf(json.error) });
      }
      return finish({
        status,
        errorKind: 'bad_response',
        error: `没有解析到流式数据：${sample.trim().slice(0, 140) || '(空响应)'}`
      });
    }
    return finish({ status, ok: true, ttftMs, completionTokens });

  } catch (err) {
    const stopped = !!(signal && signal.aborted);
    const timedOut = timeoutSignal.aborted;
    if (stopped) {
      return finish({ errorKind: 'aborted', error: '已停止' });
    }
    if (timedOut) {
      return finish({ errorKind: 'timeout', error: `超过 ${timeoutSec}s 未完成` });
    }
    return finish({ errorKind: 'network', error: describeFetchError(err) });
  }
}

/**
 * 执行压测。
 *
 * 每个 stage 用 worker pool 派发：启动 min(concurrency, count) 个 worker，
 * 共同消费 count 个任务，因此「最大同时在飞数 = concurrency」，
 * 且开头瞬间就会把 concurrency 个请求一起发出去 —— 这正是「一把压上去」的效果。
 *
 * @param {object} opts
 * @param {string} opts.endpoint 已规范化的上游地址
 * @param {object} opts.plan buildPlan 的返回值
 * @param {boolean} [opts.uniquePrompt] 每个请求带唯一后缀，避开上游 prompt 缓存
 * @param {AbortSignal} [opts.signal] 中止信号
 * @param {(r:object)=>void} [opts.onEvent] 每完成一个请求回调
 * @param {(s:object)=>void} [opts.onStage] 每档结束回调
 * @param {typeof fetch} [opts.fetchImpl] 便于单测注入
 */
export async function runConcurrency({
  endpoint,
  apiKey,
  model,
  plan,
  prompt = DEFAULT_PROMPT,
  maxTokens = 64,
  temperature = 0.7,
  thinkingParams = {},
  stream = false,
  timeoutSec = 60,
  uniquePrompt = true,
  signal,
  onEvent,
  onStage,
  fetchImpl = fetch
}) {
  const runStart = performance.now();
  const results = [];
  const stageSummaries = [];
  const nonce = Math.random().toString(36).slice(2, 8);
  let seq = 0;
  let stopped = false;

  for (let si = 0; si < plan.stages.length; si++) {
    if (signal && signal.aborted) { stopped = true; break; }
    const stage = plan.stages[si];
    const stageStart = performance.now();
    const stageResults = [];
    const workerCount = Math.min(stage.concurrency, stage.count);
    let cursor = 0;

    const workers = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push((async () => {
        for (;;) {
          if (signal && signal.aborted) { stopped = true; return; }
          const slot = cursor++;
          if (slot >= stage.count) return;

          const index = seq++;
          const dispatchedAt = performance.now() - runStart;
          const body = buildChatBody({
            model,
            prompt: uniquePrompt ? `${prompt} [${nonce}-${index}]` : prompt,
            maxTokens,
            temperature,
            thinkingParams,
            stream
          });

          const result = await runOne({
            index,
            stageIndex: si,
            concurrency: stage.concurrency,
            endpoint,
            apiKey,
            body,
            stream,
            timeoutSec,
            signal,
            dispatchedAt,
            runStart,
            fetchImpl
          });

          results.push(result);
          stageResults.push(result);
          if (onEvent) {
            try { onEvent(result); } catch { /* 回调异常不影响压测 */ }
          }
        }
      })());
    }

    await Promise.all(workers);

    const summary = summarize(stageResults, performance.now() - stageStart);
    const stageSummary = {
      stageIndex: si,
      concurrency: stage.concurrency,
      planned: stage.count,
      ...summary
    };
    stageSummaries.push(stageSummary);
    if (onStage) {
      try { onStage(stageSummary); } catch { /* 同上 */ }
    }
    if (signal && signal.aborted) { stopped = true; break; }
  }

  return {
    results,
    stageSummaries,
    elapsedMs: Math.round(performance.now() - runStart),
    stopped
  };
}
