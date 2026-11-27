/**
 * 告警分发：企微 / 飞书 / 钉钉 / Bark / 通用 Webhook。
 *
 * 只负责「发出去」，去重与静默由调度器的事件生命周期保证：
 * 一个事件只在 opened / recovered 两个时刻各发一次。
 */
import { errorLabel, STATE_LABELS } from './score.js';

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

export async function sendOne(target, title, text) {
  const url = String(target.url || '').trim();
  if (!url) return { ok: false, error: '通知地址为空' };
  const type = String(target.type || 'webhook');
  const body = trimText(text);
  let init;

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
  async function dispatch(title, text) {
    const targets = store.listNotifyTargets().filter((t) => t.enabled);
    if (!targets.length) return { sent: 0, failed: 0 };
    const results = await Promise.allSettled(targets.map((t) => sendOne(t, title, text)));
    let sent = 0;
    let failed = 0;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled' && r.value.ok) sent++;
      else {
        failed++;
        logger.warn(`[monitor] 通知失败 ${targets[i].name}: ${r.status === 'fulfilled' ? r.value.error : r.reason}`);
      }
    });
    return { sent, failed };
  }

  async function onIncident(evt) {
    const settings = store.getSettings();
    if (!settings.alertEnabled) return;
    if (!evt || !evt.incident) return;

    const t = evt.target || {};
    const inc = evt.incident;
    const name = `${t.channelName || '未知渠道'} / ${t.model || '未知模型'}`;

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
      await dispatch(`[${sev}] ${name}`, text);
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
      await dispatch(`[${recovering ? '恢复中' : '恢复'}] ${name}`, text);
    }
  }

  return { onIncident, dispatch, sendOne };
}
