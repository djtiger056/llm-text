/**
 * 探测费用折算。
 *
 * 只解决一个问题：自动探测每天都在花钱，但用户看不到花了多少。
 * 所以这里把「一次探测的 token 用量」按价格换成分币，并按「本地日」汇总。
 *
 * 口径（踩过的坑都写在这里，改之前先看）：
 *
 * 1. **金额一律用整数分**。SaaS 上 0.001 元 × 成千上万次探测，浮点累加会在
 *    第 6 位开始飘；而且 SQLite 的 REAL 求和本身也不适合当账本。换算成「分」后
 *    单次最小粒度为 1e-4 分（= 1e-6 元），一年十亿级别的精确累加仍在安全整数范围内。
 *
 * 2. **按「本地日」切分，不是 UTC 日**。用户看的是「今天花了多少」，
 *    UTC+8 下按 UTC 切会让当天 0–8 点的费用算到前一天。日界由 `dayStart` 决定：
 *    固定偏移（如 28800000）或 'local'（进程时区）。
 *
 * 3. **没拿到 usage 就照数估算，不假装免费**。流式上游经常不回 usage；
 *    按字符估算是保守的（中文 1.5 字符/token，与 speed-metrics 同口径），
 *    并把这次记为 `estimated`，前端会标注「含估算」。
 *
 * 4. **价格是「每百万 token 的元」**，与各区中转站报价口径一致（¥/M tokens）。
 *    0 表示未知价格：那次探测的费用会算成 0，但 token 仍然照记，
 *    填上价格后历史记录会一起重算 —— 所以**不要**把价格快照进明细。
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** 价格上限（¥/M tokens）：再贵也不至于超过 100 万，只是防止手滑多打几个 0 */
export const PRICE_MAX = 1e6;

/**
 * 费用单位：分。所有落库与聚合都用整数分。
 * 1 元 = 100 分。
 */
export const COST_SCALE = 100;

/** 默认日界：+08:00（项目主要使用环境）。可用 MONITOR_COST_TZ 覆盖。 */
export const DEFAULT_COST_TZ = 'local';

const TZ_RE = /^[+-]\d{1,2}(:\d{2})?$/;

/**
 * 解析日界配置：
 *   - 'local' / 空 / 不认识的写法 → 进程本地时区（跟随 TZ 环境变量与夏令时）
 *   - '+08:00' / '-05:30' / '+8' / '-0530' / '8'（正数）→ 固定偏移
 *   - 'UTC+8' / 'GMT-5' / 'local+8' / 'CST-3'（西）→ 取末尾的 ±N 作为偏移
 *
 * 为什么不再接受 'utc' / 'cst' 这类缩写：CST 同时代表 +8 与 -6，猜错的代价是
 * 把一整天的费用记到隔壁那天；本地时区是更安全的下限。
 */
export function parseCostTz(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return DEFAULT_COST_TZ;
  if (text.toLowerCase() === 'local') return 'local';
  // 纯数字（含小数）视为小时数：'8' → +08:00
  if (/^\d+(\.\d+)?$/.test(text)) {
    const hours = Number(text);
    if (hours > 14) return DEFAULT_COST_TZ;
    return Math.round(hours * 3600_000);
  }
  if (TZ_RE.test(text)) return offsetOf(text) ?? DEFAULT_COST_TZ;
  const tail = text.match(/([+-])(\d{1,2})(?::?(\d{2}))?\s*$/);
  if (tail) {
    const parsed = offsetOf(`${tail[1]}${tail[2]}${tail[3] ? ':' + tail[3] : ''}`);
    if (parsed != null) return parsed;
  }
  return DEFAULT_COST_TZ;
}

function offsetOf(text) {
  const m = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(String(text).trim());
  if (!m) return null;
  const hours = Number(m[2]);
  const minutes = Number(m[3] || 0);
  if (hours > 14 || minutes > 59) return null;
  return (m[1] === '-' ? -1 : 1) * (hours * 3600_000 + minutes * 60_000);
}

/** 某个时刻所在「日」的起点（毫秒）。tz 为固定偏移或 'local'。 */
export function dayStart(ts, tz = DEFAULT_COST_TZ) {
  const t = Number(ts);
  if (!Number.isFinite(t)) return 0;
  if (tz === 'local') {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  const offset = Number(tz) || 0;
  // 先平移到目标时区的「墙上时间」，再按整天取整，最后平移回来
  return Math.floor((t + offset) / DAY_MS) * DAY_MS - offset;
}

/**
 * 按天切分用的「日键」：固定偏移时是自 1970 起的第几天（整数，落库用来分组），
 * 'local' 时退回日起点毫秒（本地时区下整数天序号没有绝对意义）。
 */
export function dayKeyOf(ts, tz = DEFAULT_COST_TZ) {
  const start = dayStart(ts, tz);
  return tz === 'local' ? start : Math.round((start + Number(tz)) / DAY_MS);
}

/** 生成从 from 到 to（含两端所在日）的连续日起点数组，最多 maxDays 天 */
export function dayRange(fromTs, toTs, tz = DEFAULT_COST_TZ, maxDays = 400) {
  const start = dayStart(fromTs, tz);
  const end = dayStart(toTs, tz);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const out = [];
  for (let t = end; t >= start && out.length < maxDays; t -= DAY_MS) out.push(t);
  return out.reverse();
}

/** 价格清洗：¥/M tokens，负数/NaN 归 0 */
export function cleanPrice(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(PRICE_MAX, Math.round(n * 1e6) / 1e6);
}

/**
 * 单次费用（分）。
 * @param {{tokensIn?:number, tokensOut?:number, priceIn?:number, priceOut?:number}} p
 *        priceIn / priceOut 单位是 ¥/M tokens
 * @returns {number} 分；四舍五入到 1e-4 分以保证整数运算仍精确
 */
export function costCents(p = {}) {
  const { tokensIn = 0, tokensOut = 0, priceIn = 0, priceOut = 0 } = p || {};
  const tin = Math.max(0, Number(tokensIn) || 0);
  const tout = Math.max(0, Number(tokensOut) || 0);
  const yuan = (tin * cleanPrice(priceIn) + tout * cleanPrice(priceOut)) / 1e6;
  if (!Number.isFinite(yuan) || yuan <= 0) return 0;
  // 直接乘进来再取整，不做中间舍入：一次 L3 探测常常只有 0.0003 元（= 0.03 分），
  // 先舍入到 1e-4 分就会在「价格 × 30 次探测」的日累计上累积出可见误差。
  return Math.round(yuan * COST_SCALE * 1e6) / 1e6;
}

/**
 * 分 → 元。只用于展示与接口输出，落库始终是分。
 */
export function centsToYuan(cents) {
  const n = Number(cents);
  return Number.isFinite(n) ? n / COST_SCALE : 0;
}

/**
 * 元 → 分，同样只用于接口入参。
 */
export function yuanToCents(yuan) {
  const n = Number(yuan);
  return Number.isFinite(n) ? Math.round(n * COST_SCALE * 1e4) / 1e4 : 0;
}

/**
 * 从探测结果的 flags 里拆出「这次探测真正花了多少 token」。
 *
 * 为什么不能直接用 result.tokens_*：
 *
 * - 卡流兜底（hedge）会在主请求之外**再发一条非流式请求**，上游对两条都计费。
 *   触发兜底的原因不同，记账口径也不同：
 *     a) 主流一个 token 都没出、被兜底取代  → 主流多半没被计费（或只算了极短的 input），
 *        结果里的 tokens_* 就是兜底那条的用量，只记这一笔；
 *     b) 主流已经出了字 / 已把 usage 发过来   → 两面都算钱，
 *        probe.js 会把主流那一笔放进 flags.streamTokens*，这里合并成两笔。
 * - 被 total 预算截断的流（slow_stream）同理，已生成的 token 照样计费。
 * - 上游没给 usage 时 probe.js 会按字符估一个 output，并置 tokensEstimated，
 *   费用只能当量级参考 —— 前端会标注「含估算」。
 */
export function usageOf(result) {
  const r = result || {};
  const flags = r.flags && typeof r.flags === 'object' ? r.flags : {};
  let tokensIn = Math.max(0, Number(r.tokens_in) || 0);
  let tokensOut = Math.max(0, Number(r.tokens_out) || 0);
  const extraIn = Math.max(0, Number(flags.streamTokensIn) || 0);
  const extraOut = Math.max(0, Number(flags.streamTokensOut) || 0);
  tokensIn += extraIn;
  tokensOut += extraOut;
  return {
    tokensIn,
    tokensOut,
    // usage 是否来自上游真实回传（否则是按字符估算，费用只是量级参考）
    estimated: !!flags.tokensEstimated || (!!flags.streamTokensEstimated && !(r.tokens_in || r.tokens_out)),
    // 同一次探测里被上游计费的请求数（1 或 2，见上）
    billedRequests: 1 + (extraIn || extraOut ? 1 : 0)
  };
}

/**
 * 估算没有 usage 时输出 token 数：与 speed-metrics.finalize 同口径（中文 1.5 字符/token）。
 */
export function estimateTokens({ contentChars = 0, reasoningChars = 0 } = {}) {
  const chars = Math.max(0, Number(contentChars) || 0) + Math.max(0, Number(reasoningChars) || 0);
  return chars > 0 ? Math.max(1, Math.round(chars / 1.5)) : 0;
}
