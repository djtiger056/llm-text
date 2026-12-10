/**
 * 健康度与状态机。
 *
 * 刻意把「状态」和「分数」分开：
 * - 状态由硬规则决定（连续失败、鉴权失败），用于告警与大屏颜色；
 * - 分数只是排序和趋势参考，不能用它把一次硬故障平均掉。
 */
import { wilsonInterval } from '../verify/stats.js';

export const ERROR_LABELS = {
  timeout: '超时',
  auth: '鉴权失败',
  rate_limit: '限流',
  quota: '额度不足',
  model_not_found: '模型不存在',
  not_found: '接口不存在',
  server: '上游 5xx',
  network: '网络不可达',
  tls: 'TLS 失败',
  dns: 'DNS 失败',
  empty: '空响应',
  empty_truncated: '被 max_tokens 截断',
  reasoning_only: '只返回思考',
  blocked: '内容被拦截',
  slow: '响应过慢',
  slow_stream: '流式输出超时',
  no_first_token: '响应后无首包',
  bad_response: '返回格式异常',
  bad_request: '请求被拒',
  tools_stripped: '工具被剥离',
  tools_unsupported: '不支持工具',
  upstream_error: '上游报错',
  cert_expiring: '证书即将到期',
  cert_expired: '证书已过期',
  private_address: '私网地址被拒',
  bad_url: '地址无效',
  models_unsupported: '无 /models',
  models_unparsable: '/models 无法解析',
  models_empty: '/models 为空',
  bad_level: '未知层级',
  unknown: '未知'
};

export function errorLabel(kind) {
  return ERROR_LABELS[kind] || kind || '';
}

export function percentile(values, p = 0.95) {
  const arr = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(p * arr.length) - 1));
  return arr[idx];
}

/**
 * @param {{total:number,success:number,degraded:number,failed:number,ttftAvg:number|null}} agg 24h 聚合
 * @param {number|null} baselineTtft 7 天平均首包，作为延迟基线
 * @param {Array} recent 最近若干条 L3 明细
 */
export function computeScore({ agg, baselineTtft, recent, intervalSec, lastProbeAt, now = Date.now() }) {
  const total = Number(agg && agg.total) || 0;
  if (!total) return 0;

  const weightedSuccess = (Number(agg.success) || 0) + (Number(agg.degraded) || 0) * 0.5;
  const availability = wilsonInterval(weightedSuccess, total).low; // 小样本保守化

  const baseline = Number(baselineTtft) > 0 ? Number(baselineTtft) : 3000;
  const current = Number(agg.ttftAvg) || null;
  let latency = 0.6; // 没有首包数据时给中性分，避免误判
  if (current) {
    const ratio = current / baseline;
    latency = ratio <= 1 ? 1 : Math.max(0, 1 - Math.log2(ratio) / 2);
  }

  const bad = (Number(agg.failed) || 0) * 2 + (Number(agg.degraded) || 0);
  const stability = Math.max(0, 1 - (bad / total) * 4);

  let correctness = 0.7;
  if (Array.isArray(recent) && recent.length) {
    const good = recent.filter((p) => p.ok && p.error_kind !== 'reasoning_only' && p.error_kind !== 'tools_stripped').length;
    correctness = good / recent.length;
  }

  const age = lastProbeAt ? Math.max(0, now - lastProbeAt) : Number.MAX_SAFE_INTEGER;
  const freshness = Number.isFinite(age)
    ? Math.exp(-age / Math.max(60_000, (Number(intervalSec) || 300) * 4000))
    : 0;

  const score = 100 * (
    availability * 0.4 +
    latency * 0.25 +
    stability * 0.15 +
    correctness * 0.15 +
    freshness * 0.05
  );
  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * 状态转移：带滞回，避免一次抖动就报警。
 * up → degraded → down；恢复要求连续成功 recoverSuccess 次，中间显示 recovering。
 */
export function nextState(prev, result, settings) {
  const p = prev || { state: 'unknown', consecutive_fail: 0, consecutive_ok: 0 };
  const failNeed = Math.max(1, Number(settings.consecutiveFail) || 3);
  const okNeed = Math.max(1, Number(settings.recoverSuccess) || 2);

  if (!result.ok) {
    const fail = (Number(p.consecutive_fail) || 0) + 1;
    let state;
    if (fail >= failNeed || p.state === 'down') state = 'down';
    else if (p.state === 'up' || p.state === 'unknown' || p.state === 'recovering') state = 'degraded';
    else state = 'degraded';
    return { state, consecutive_fail: fail, consecutive_ok: 0 };
  }

  const ok = (Number(p.consecutive_ok) || 0) + 1;
  if (p.state === 'down') {
    if (ok < okNeed) return { state: 'recovering', consecutive_fail: 0, consecutive_ok: ok };
    return { state: result.state === 'degraded' ? 'degraded' : 'up', consecutive_fail: 0, consecutive_ok: ok };
  }
  return {
    state: result.state === 'degraded' ? 'degraded' : 'up',
    consecutive_fail: 0,
    consecutive_ok: ok
  };
}

export function severityOf(state) {
  if (state === 'down') return 'critical';
  if (state === 'degraded') return 'warning';
  return null;
}

export const STATE_LABELS = {
  up: '正常',
  degraded: '降级',
  down: '故障',
  recovering: '恢复中',
  unknown: '未探测'
};
