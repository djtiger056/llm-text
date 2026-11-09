/**
 * 流式指标采集 + 「速度可信度」判定
 *
 * 从 server.js 抽出来，原因有两个：
 *   1. 采集口径要能被单测直接验证（不需要起服务、不需要真上游）；
 *   2. 速度虚高这件事必须在采集层解决，前端只是展示层。
 *
 * 为什么会出现 1000+ t/s —— 三种典型情况，全都是「分子分母不匹配」：
 *
 *   A. 上游没真流式 / 网关把 SSE 缓冲后整段下发
 *      所有内容在一个 chunk 里到齐，ttft ≈ totalTime，
 *      tokens / (totalTime - ttft) 的分母趋近 0 → 几千 t/s。
 *      判定：内容块数、首末内容块的到达窗口（streamWindow）。
 *
 *   B. 上游吞掉了 reasoning_content，但 usage 里照旧计 reasoning_tokens
 *      DeepSeek-R1 这类模型可能生成 2000 思考 + 500 正文，
 *      而分母只覆盖「正文流式」的那段时间 → 数值被放大 (2000+500)/500 倍。
 *      判定：reasoningTokens > 0 且 reasoningChars === 0。
 *      处理：分子退回「正文 tokens」，并标注口径。
 *
 *   C. 就算 A、B 都不成立，个别渠道也会报出超过常识的数值
 *      （时间戳被上游改写、分片攒批下发等）。
 *      处理：超过 MAX_PLAUSIBLE_TPS 就判不可信。
 *
 * 判定为不可信时不再展示那个假数字，而是给保守下限
 *   tpsFloor = tokens / totalTime
 * 含义是「真实生成速度至少这么快」——因为不管流怎么缓冲，
 * 生成 N 个 token 都不可能比整段请求耗时更短。
 */

import { extractCacheUsage } from './cache-usage.js';

/**
 * 常识上限（t/s）。主流 API 与第三方中转站的单流输出速度远低于这个值；
 * 真流式且分片细的渠道（Groq / Cerebras 等）可能上千，可用环境变量放宽。
 */
export const MAX_PLAUSIBLE_TPS = (() => {
  const n = Number(process.env.MAX_PLAUSIBLE_TPS);
  return Number.isFinite(n) && n > 0 ? n : 500;
})();

/**
 * 判定「真流式」所需的最短到达窗口。
 * 低于这个值说明所有内容几乎是同时到的 —— 网络再快，token 也是一个一个生成的。
 */
export const MIN_STREAM_WINDOW_MS = 150;

/** 采集器保留的正文/思考文本上限（只用于预览，不保留全量） */
const TEXT_CAP = 4000;

function round2(v) {
  return Math.round(v * 100) / 100;
}

/**
 * 纯函数：算速度并判断可不可信。不依赖时钟，方便单测。
 *
 * @param {object} p
 * @param {number} p.outputTokens   上游 usage 的 completion_tokens（未回传时为估算值）
 * @param {number} p.reasoningTokens 其中思考 token 数
 * @param {number} p.contentChars   正文累计字符数
 * @param {number} p.reasoningChars 思考累计字符数
 * @param {boolean} p.hasUsage      上游是否回传了 usage
 * @param {number|null} p.ttft      首个 token 到达耗时 ms
 * @param {number} p.totalTime      整段请求耗时 ms
 * @param {number|null} p.firstTokenAt 首个 token 的相对时间戳 ms
 * @param {number|null} p.lastTokenAt  最后一个 token 的相对时间戳 ms
 * @param {number} p.contentChunks  正文增量块数
 * @param {number} p.reasoningChunks 思考增量块数
 * @param {number} [p.maxPlausibleTps]
 */
export function analyzeThroughput({
  outputTokens = 0,
  reasoningTokens = 0,
  contentChars = 0,
  reasoningChars = 0,
  hasUsage = false,
  ttft = null,
  totalTime = 0,
  firstTokenAt = null,
  lastTokenAt = null,
  contentChunks = 0,
  reasoningChunks = 0,
  maxPlausibleTps = MAX_PLAUSIBLE_TPS
} = {}) {
  const activeChunks = contentChunks + reasoningChunks;
  const streamWindow = (firstTokenAt != null && lastTokenAt != null)
    ? Math.max(0, Math.round(lastTokenAt - firstTokenAt))
    : 0;

  // ---- 分子：思考内容没下发时，不能拿总数去除「正文期间」的耗时 ----
  const reasoningHidden = reasoningTokens > 0 && reasoningChars === 0 && contentChars > 0;
  let numerator = outputTokens;
  let scope = 'output';
  let note = null;
  if (reasoningHidden) {
    const contentOnly = outputTokens - reasoningTokens;
    numerator = contentOnly > 0 ? contentOnly : Math.max(1, Math.round(contentChars / 1.5));
    scope = 'content';
    note = `上游未下发思考内容（usage 记了 ${reasoningTokens} 思考 tokens），速度已改按正文 tokens 计算`;
  }

  // ---- 投递形态：内容是一次性到的，还是边生成边到的 ----
  let deliveryMode = 'none';
  if (activeChunks > 0) {
    if (activeChunks <= 1) deliveryMode = 'single';
    else if (streamWindow < MIN_STREAM_WINDOW_MS) deliveryMode = 'burst';
    else deliveryMode = 'stream';
  }

  const genMs = ttft == null ? 0 : Math.max(0, totalTime - ttft);
  const raw = genMs > 0 && numerator > 0 ? round2(numerator / (genMs / 1000)) : 0;
  // 保守下限：生成这么多 token 至少花了整段请求时间
  const floor = totalTime > 0 && numerator > 0 ? round2(numerator / (totalTime / 1000)) : 0;

  let reliable = true;
  let reason = null;
  let basis = 'measured';
  // 原算法（不判形态）会算出多少 —— 写进提示里，方便对照「为什么会显示 1000+」
  const naiveHint = raw > maxPlausibleTps ? `，按原算法会得到 ${Math.round(raw)} t/s` : '';
  if (numerator > 0 && deliveryMode === 'none') {
    reliable = false;
    basis = 'floor';
    reason = '流里没有解析到任何内容增量，无法测量生成速度';
  } else if (deliveryMode === 'single') {
    reliable = false;
    basis = 'floor';
    reason = `内容整段一次性到达（单个 chunk）${naiveHint}；上游未真流式或网关做了缓冲，真实生成耗时不可测`;
  } else if (deliveryMode === 'burst') {
    reliable = false;
    basis = 'floor';
    reason = `全部内容在 ${streamWindow}ms 内到齐（${activeChunks} 个 chunk）${naiveHint}；疑似缓冲后整段下发，真实生成耗时不可测`;
  } else if (raw > maxPlausibleTps) {
    // 分片看着是流式的，但速度超出常识：可能是上游攒批后快速刷出、或时间戳被改写。
    // 这种情况保留实测值（可能是真快渠道），只做标注，不参与排名与均值。
    reliable = false;
    reason = `计算值 ${raw} t/s 超出常识上限 ${maxPlausibleTps} t/s，疑似上游攒批下发，仅供参考`;
  }

  // 没有解析到任何内容增量时，光有 usage 也说明不了速度 —— 直接给 0，别硬凑一个数
  const display = deliveryMode === 'none'
    ? 0
    : (basis === 'floor' ? floor : raw);

  return {
    // tokensPerSecond 是「可以拿去展示/比较」的值；
    // 整段返回时退化为保守下限（≥），超上限的可疑值保留实测数但标记不可信
    tokensPerSecond: display,
    tokensPerSecondRaw: raw,
    tpsFloor: floor,
    tpsBasis: basis,
    tpsReliable: reliable,
    tpsReason: reason,
    tpsNote: note,
    tpsScope: scope,
    tpsNumerator: numerator,
    deliveryMode,
    streamWindow,
    contentChunks,
    reasoningChunks,
    reasoningHidden,
    tokensPerChunk: activeChunks > 0 ? round2(numerator / activeChunks) : 0,
    hasUsage
  };
}

/**
 * 流式指标采集器
 *
 * 与 /api/test 共用一套口径，挂在 /api/chat、/api/test、pipeline 的透传链路上：
 * 在把每个 SSE chunk 转发给前端的同时，顺手解析 delta 累积指标，
 * 流结束时通过 __metrics__ 事件回传。
 *
 * 采集项：
 *   ttft           首 token 延迟（思考模型含思考耗时，见 thinkingTtft）
 *   thinkingTtft   思考阶段耗时 = 首个 reasoning_content 到达 - 请求发出
 *   answerTtft     首个正文 content 到达 - 请求发出（思考模型体感延迟）
 *   tps            见 analyzeThroughput：可信时是实测值，不可信时是保守下限
 *   interChunk     相邻 chunk 间隔，用于观察流式抖动
 */
export class StreamMetrics {
  /**
   * @param {number} [startTime] 计时基准（performance.now()）。必须在「请求发出之前」取值：
   *   上游（尤其是经过网关/中转时）常常拖到首个数据块就绪才回响应头，
   *   若在 fetch resolve 之后才起表，ttft / totalTime 会退化成
   *   「响应头 → 流结束」的毫秒级假值（首包延迟显示成 0~1ms 的根源）。
   */
  constructor(startTime) {
    this.start = startTime == null ? performance.now() : startTime;
    this.ttft = null;            // 首个有效 token（content 或 reasoning）延迟
    this.thinkingTtft = null;    // 首个思考 token 延迟
    this.answerTtft = null;      // 首个正文 token 延迟
    this.firstChunk = null;      // 首个 SSE 行到达（含空 delta）
    this.outputTokens = 0;
    this.reasoningTokens = 0;
    this.inputTokens = 0;
    this.totalTokens = 0;
    this.hasUsage = false;
    this.cacheReported = false;
    this.cachedTokens = 0;
    this.cacheMissTokens = 0;
    this.cacheWriteTokens = 0;
    this.cacheHitRate = null;
    this.chunkCount = 0;         // 有效内容 chunk 数（正文 + 思考）
    this.contentChunks = 0;
    this.reasoningChunks = 0;
    this.lineCount = 0;          // 收到的 data 行总数
    this.contentChars = 0;
    this.reasoningChars = 0;
    this.contentText = '';       // 正文抽样（上限 TEXT_CAP）
    this.reasoningText = '';     // 思考抽样（上限 TEXT_CAP）
    this.textTruncated = false;
    this.interChunks = [];       // 相邻有效 chunk 间隔
    this._lastContentAt = null;
    this.firstTokenAt = null;    // 首个有效 token 的相对时间戳
    this.lastTokenAt = null;     // 最后一个有效 token 的相对时间戳
  }

  /** 处理一个已解析的 SSE payload（`at` 仅测试用，传相对时间戳） */
  ingest(payload, at) {
    const now = at == null ? performance.now() : at;

    if (payload.usage) {
      this.hasUsage = true;
      const u = payload.usage;
      this.outputTokens = u.completion_tokens || u.output_tokens || this.outputTokens;
      this.inputTokens = u.prompt_tokens || u.input_tokens || 0;
      this.totalTokens = u.total_tokens || 0;
      const d = u.completion_tokens_details || u.output_tokens_details || {};
      this.reasoningTokens = d.reasoning_tokens || d.reasoningTokens || this.reasoningTokens;

      const cache = extractCacheUsage(u);
      if (cache.cacheReported) {
        this.cacheReported = true;
        this.cachedTokens = cache.cachedTokens;
        this.cacheMissTokens = cache.cacheMissTokens;
        this.cacheWriteTokens = cache.cacheWriteTokens;
        this.cacheHitRate = cache.cacheHitRate;
        if (cache.totalInputTokens > 0) this.inputTokens = cache.totalInputTokens;
      }
    }

    const choice = payload.choices?.[0];
    const delta = choice?.delta;
    let content = delta?.content || '';
    // 思考字段各家写法不一：DeepSeek/GLM 用 reasoning_content，OpenRouter 用 reasoning，
    // 部分中转站把 Anthropic 的 thinking 原样透传。少认一种就会把思考算进正文延迟里。
    let reasoning = delta?.reasoning_content || delta?.reasoning || delta?.thinking || '';

    // 非标准流：有的网关把整包 completion 塞在 message 里，用一条 data 发过来。
    // 不认它的话，内容会整段丢失（指标显示有 token 却没有正文）。
    if (!content && !reasoning && !delta) {
      const msg = choice?.message;
      if (msg) {
        content = typeof msg.content === 'string' ? msg.content : '';
        reasoning = msg.reasoning_content || msg.reasoning || msg.thinking || '';
      }
    }

    if (!content && !reasoning) return;

    if (this.ttft === null) this.ttft = now - this.start;
    if (this.firstTokenAt === null) this.firstTokenAt = now - this.start;
    this.lastTokenAt = now - this.start;

    if (reasoning) {
      this.reasoningChars += reasoning.length;
      this.reasoningChunks++;
      if (this.reasoningText.length < TEXT_CAP) {
        this.reasoningText += reasoning.slice(0, TEXT_CAP - this.reasoningText.length);
      } else {
        this.textTruncated = true;
      }
      if (this.thinkingTtft === null) this.thinkingTtft = now - this.start;
    }

    if (content) {
      this.contentChars += content.length;
      this.contentChunks++;
      if (this.contentText.length < TEXT_CAP) {
        this.contentText += content.slice(0, TEXT_CAP - this.contentText.length);
      } else {
        this.textTruncated = true;
      }
      if (this.answerTtft === null) this.answerTtft = now - this.start;
    }

    // 相邻 chunk 间隔（衡量流式是否均匀）
    if (this._lastContentAt !== null) this.interChunks.push(Math.max(0, Math.round(now - this._lastContentAt)));
    this._lastContentAt = now;
    this.chunkCount++;
  }

  noteLine(isFirstDataLine) {
    this.lineCount++;
    if (isFirstDataLine && this.firstChunk === null) {
      this.firstChunk = Math.round(performance.now() - this.start);
    }
  }

  /** 流结束后汇总（`now` 仅测试用） */
  finalize(now) {
    const endAt = now == null ? performance.now() : now;
    const totalTime = Math.round(endAt - this.start);

    // 上游没给 usage 时按字符估算（中文约 1.5 字符/token）
    const estimated = !this.hasUsage && (this.contentChars + this.reasoningChars) > 0;
    if (!this.outputTokens && estimated) {
      this.outputTokens = Math.max(1, Math.round((this.contentChars + this.reasoningChars) / 1.5));
    }
    if (!this.reasoningTokens && this.reasoningChars) {
      this.reasoningTokens = Math.max(1, Math.round(this.reasoningChars / 1.5));
    }
    if (!this.totalTokens && (this.inputTokens || this.outputTokens)) {
      this.totalTokens = this.inputTokens + this.outputTokens;
    }

    const throughput = analyzeThroughput({
      outputTokens: this.outputTokens,
      reasoningTokens: this.reasoningTokens,
      contentChars: this.contentChars,
      reasoningChars: this.reasoningChars,
      hasUsage: this.hasUsage,
      ttft: this.ttft,
      totalTime,
      firstTokenAt: this.firstTokenAt,
      lastTokenAt: this.lastTokenAt,
      contentChunks: this.contentChunks,
      reasoningChunks: this.reasoningChunks
    });

    // chunk 间隔统计：均值 / 最大抖动，用于观察流式稳定性
    let interAvg = null, interMax = null;
    if (this.interChunks.length) {
      interAvg = Math.round(this.interChunks.reduce((a, b) => a + b, 0) / this.interChunks.length);
      interMax = Math.max(...this.interChunks);
    }

    const ttftRounded = this.ttft === null ? null : Math.round(this.ttft);

    return {
      ttft: ttftRounded,
      thinkingTtft: this.thinkingTtft === null ? null : Math.round(this.thinkingTtft),
      answerTtft: this.answerTtft === null ? null : Math.round(this.answerTtft),
      // 思考模型：正文延迟才是用户体感的"首字延迟"，单列出来方便对比
      firstChunk: this.firstChunk,
      totalTime,
      outputTokens: this.outputTokens,
      reasoningTokens: this.reasoningTokens,
      inputTokens: this.inputTokens,
      totalTokens: this.totalTokens,
      cacheReported: this.cacheReported,
      cachedTokens: this.cachedTokens,
      cacheMissTokens: this.cacheMissTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      cacheHitRate: this.cacheHitRate,
      chunkCount: this.chunkCount,
      lineCount: this.lineCount,
      interChunkAvg: interAvg,
      interChunkMax: interMax,
      contentChars: this.contentChars,
      reasoningChars: this.reasoningChars,
      estimated,
      ...throughput
    };
  }
}
