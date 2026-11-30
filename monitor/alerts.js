/**
 * 告警分发：企微 / 飞书 / 钉钉 / Bark / 通用 Webhook。
 *
 * 只负责「发出去」，去重与静默由调度器的事件生命周期保证：
 * 一个事件只在 opened / recovered 两个时刻各发一次。
 */
import { errorLabel, STATE_LABELS } from './score.js';
import { normalizeEvents } from './store.js';
import { sendQQOfficial } from './qq-official.js';

function trimText(s, max = 1800) {
  const text = String(s == null ? '' : s);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return new Date(ts).toISOString();
  }
}

function notifyConfig(target) {
  try {
    const c = JSON.parse(String(target && target.config || '{}'));
    return c && typeof c === 'object' ? c : {};
  } catch {
    return {};
  }
}

export async function sendOne(target, title, text, opts = {}) {
  const type = String(target.type || 'webhook');

  // 官方 QQ 机器人的地址由代码按沙箱/正式环境决定，没有用户填的 URL
  if (type === 'qq-official') {
    try {
      return await sendQQOfficial(target, title, text, { store: opts.store, logger: opts.logger });
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  const url = String(target.url || '').trim();
  if (!url) return { ok: false, error: '通知地址为空' };
  const body = trimText(text);
  let init;

  if (type === 'qq') {
    // OneBot v11（NapCat / Lagrange / LLOneBot）：填 HTTP API 地址即可，无需公网回调
    const cfg = notifyConfig(target);
    const targetType = cfg.targetType === 'private' ? 'private' : 'group';
    const action = targetType === 'private' ? 'send_private_msg' : 'send_group_msg';
    const idKey = targetType === 'private' ? 'user_id' : 'group_id';
    const to = String(cfg.targetId || '').trim();
    if (!to) return { ok: false, error: 'QQ 目标（群号 / QQ 号）为空' };
    const payload = {
      [idKey]: /^\d+$/.test(to) ? Number(to) : to,
      // OneBot 发纯文本，去掉告警文本里的 markdown 星号，免得群里原样显示
      message: body.replace(/\*\*/g, '')
    };
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.accessToken) headers.Authorization = 'Bearer ' + String(cfg.accessToken).trim();
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/${action}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000)
      });
      const raw = await res.text();
      let data = {};
      try { data = JSON.parse(raw); } catch { /* 有些实现只回空或纯文本 */ }
      // OneBot 正常返回 {status:'ok', retcode:0}；retcode 非 0 视为失败
      const ok = res.ok && (data.retcode == null || data.retcode === 0);
      const error = ok ? '' : (data.message || data.wording || data.error || raw.slice(0, 160) || `HTTP ${res.status}`);
      return { ok, status: res.status, error: String(error) };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  if (type === 'wecom') {
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content: body } })
    };
  } else if (type === 'feishu') {
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: `${title}\n${body}` } })
    };
  } else if (type === 'dingtalk') {
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: body } })
    };
  } else if (type === 'bark') {
    const base = url.replace(/\/+$/, '');
    const short = body.length > 300 ? `${body.slice(0, 300)}…` : body;
    init = {
      method: 'GET',
      headers: {},
      // Bark 的 GET 形式：/{device_key}/{title}/{body}
    };
    try {
      const res = await fetch(`${base}/${encodeURIComponent(title)}/${encodeURIComponent(short)}`, {
        ...init,
        signal: AbortSignal.timeout(8000)
      });
      return { ok: res.ok, status: res.status, error: res.ok ? '' : `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  } else {
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, text: body, source: 'llm-channel-monitor', ts: Date.now() })
    };
  }

  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, status: res.status, error: res.ok ? '' : `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

export function createAlerter({ store, logger = console }) {
  /**
   * @param {string} event down / degraded / recover；空字符串表示不按事件过滤（测试消息）
   */
  async function dispatch(title, text, event = '') {
    const enabled = store.listNotifyTargets().filter((t) => t.enabled);
    const targets = event
      ? enabled.filter((t) => normalizeEvents(t.events).split(',').includes(event))
      : enabled;
    if (!targets.length) return { sent: 0, failed: 0, skipped: enabled.length };
    const results = await Promise.allSettled(targets.map((t) => sendOne(t, title, text, { store, logger })));
    let sent = 0;
    let failed = 0;
    results.forEach((r, i) => {
      const ok = r.status === 'fulfilled' && r.value.ok;
      const error = ok ? '' : (r.status === 'fulfilled' ? r.value.error : String(r.reason || ''));
      // 落库后设置页能看到「最近一次发送」是成功还是失败
      store.markNotifyResult(targets[i].id, ok, error);
      if (ok) sent++;
      else {
        failed++;
        logger.warn(`[monitor] 通知失败 ${targets[i].name}: ${error}`);
      }
    });
    return { sent, failed, skipped: enabled.length - targets.length };
  }

  async function onIncident(evt) {
    const settings = store.getSettings();
    if (!settings.alertEnabled) return;
    if (!evt || !evt.incident) return;

    const t = evt.target || {};
    const inc = evt.incident;
    const name = `${t.channelName || '未知渠道'} / ${t.model || '未知模型'}`;
    const event = evt.type === 'recovered' ? 'recover' : (inc.severity === 'critical' ? 'down' : 'degraded');

    // 降级不想打扰时只跳过 degraded，故障与恢复仍会发
    if (event === 'degraded' && settings.alertDegraded === false) return;

    if (evt.type === 'opened') {
      if (inc.last_notified_at && Date.now() - inc.last_notified_at < settings.silenceSec * 1000) return;
      const sev = inc.severity === 'critical' ? '故障' : '降级';
      const text = [
        `**渠道告警 · ${sev}**`,
        `渠道：${name}`,
        `状态：${STATE_LABELS[inc.severity === 'critical' ? 'down' : 'degraded'] || sev}`,
        `原因：${errorLabel(inc.cause)}${inc.detail ? ` · ${trimText(inc.detail, 300)}` : ''}`,
        `时间：${formatTime(inc.started_at)}`
      ].join('\n');
      await dispatch(`[${sev}] ${name}`, text, event);
      if (inc.id) store.markIncidentNotified(inc.id);
      return;
    }

    if (evt.type === 'recovered') {
      const duration = inc.started_at ? Math.max(0, Math.round((Date.now() - inc.started_at) / 60000)) : 0;
      const recovering = evt.state === 'recovering';
      const text = [
        `**渠道${recovering ? '恢复中' : '恢复'} · ${recovering ? '观察中' : '正常'}**`,
        `渠道：${name}`,
        `中断时长：${duration} 分钟`,
        `时间：${formatTime(Date.now())}`
      ].join('\n');
      await dispatch(`[${recovering ? '恢复中' : '恢复'}] ${name}`, text, event);
    }
  }

  return { onIncident, dispatch, sendOne };
}
