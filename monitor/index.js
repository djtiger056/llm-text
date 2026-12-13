/**
 * 监控子系统入口：装配存储、调度器、告警与 API。
 *
 * 初始化失败（例如 Node 版本过低没有 node:sqlite）不会拖垮主服务，
 * 只把 /api/monitor 降级成 503，并给出可执行的提示。
 */
import express from 'express';
import { MonitorStore } from './store.js';
import { MonitorScheduler } from './scheduler.js';
import { createAlerter } from './alerts.js';
import { createMonitorRouter } from './api.js';
import { HaStore } from './ha-store.js';
import { createHaRouter } from './ha.js';
import { broadcast, closeAll, clientCount } from './hub.js';
import { syncGateways, stopAllGateways } from './qq-official.js';

export function createMonitor() {
  let store;
  let scheduler;
  let alerter;
  let router;
  let ha;
  let heartbeat;

  try {
    store = new MonitorStore();
    scheduler = new MonitorScheduler({ store });
    alerter = createAlerter({ store });
    const haStore = new HaStore(store.db);
    ha = createHaRouter({ store, haStore, scheduler, broadcast });
    router = createMonitorRouter({ store, scheduler, alerter, ha });
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.error(`[monitor] 初始化失败（需要 Node 22.5+ 的 node:sqlite）：${msg}`);
    const r = express.Router();
    r.use((req, res) => res.status(503).json({ ok: false, error: `监控模块未启用：${msg}` }));
    const proxy = express.Router();
    proxy.use((req, res) => res.status(503).json({
      error: { message: `高可用路由未启用：${msg}`, type: 'ha_unavailable', param: null, code: 'ha_unavailable' }
    }));
    return {
      router: r,
      proxyRouter: proxy,
      start() {},
      stop() {},
      status() { return { enabled: false, error: msg }; }
    };
  }

  scheduler.events.on('probe', (p) => {
    // 先让路由感知单次探测失败（立刻临时熔断），再推给大屏
    try { ha.onProbe(p); } catch (err) {
      console.error('[ha] 处理探测事件失败:', err && err.message ? err.message : err);
    }
    broadcast('probe', p);
  });
  scheduler.events.on('state', (s) => {
    try { ha.onTargetState(s); } catch (err) {
      console.error('[ha] 处理状态事件失败:', err && err.message ? err.message : err);
    }
    broadcast('state', s);
  });
  scheduler.events.on('cost', (c) => {
    // 记一笔开销就推一次：大屏 / 费用页不用轮询也能看到「今天花了多少」在涨
    broadcast('cost', {
      targetId: c.targetId,
      level: c.level,
      ts: c.ts,
      tokensIn: c.tokensIn,
      tokensOut: c.tokensOut,
      estimated: c.estimated,
      costYuan: c.costYuan
    });
  });
  scheduler.events.on('incident', (e) => {
    broadcast('incident', {
      type: e.type,
      target: e.target,
      incident: e.incident ? { id: e.incident.id, severity: e.incident.severity, cause: e.incident.cause } : null
    });
    alerter.onIncident(e).catch((err) => {
      console.error('[monitor] 告警发送失败:', err && err.message ? err.message : err);
    });
  });

  return {
    router,
    proxyRouter: ha.proxyRouter,
    start() {
      scheduler.start();
      heartbeat = setInterval(() => broadcast('heartbeat', { t: Date.now() }), 15_000);
      if (heartbeat.unref) heartbeat.unref();
      // 已配好的官方 QQ 机器人随服务启动保持在线（官方要求在线才能发消息）
      try {
        const gws = syncGateways({ store });
        if (gws.length) console.log(`  🤖 QQ 官方机器人网关：${gws.length} 个（连接中）`);
      } catch (err) {
        console.error('[monitor] QQ 网关启动失败:', err && err.message ? err.message : err);
      }
      const st = store.stats();
      const hs = ha.status();
      console.log(`  📡 渠道监控已启动：${st.channels} 个渠道 / ${st.targets} 个模型目标`);
      if (hs.services) console.log(`  🛡 高可用路由：${hs.services} 个虚拟模型 /v1/chat/completions`);
      console.log(`  ➜ 中控大屏: http://localhost:${process.env.PORT || 3210}/wall.html`);
      console.log(`  ➜ 渠道管理: http://localhost:${process.env.PORT || 3210}/monitor.html`);
      console.log(`  ➜ 高可用路由: http://localhost:${process.env.PORT || 3210}/ha.html\n`);
    },
    stop() {
      if (heartbeat) clearInterval(heartbeat);
      stopAllGateways();
      scheduler.stop();
      closeAll();
      store.close();
    },
    status() {
      return {
        enabled: true,
        ...scheduler.status(),
        store: store.stats(),
        ha: ha.status(),
        sse: clientCount()
      };
    }
  };
}
