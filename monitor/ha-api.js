/**
 * 高可用路由的管理接口（挂在 /api/monitor/ha 下）。
 *
 * 鉴权由 monitor 路由统一处理（MONITOR_TOKEN），这里只做参数与错误转译。
 */
import express from 'express';
import { HaInputError } from './ha.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function createHaApiRouter({ ha }) {
  const router = express.Router();

  router.get('/overview', (req, res) => {
    res.json({ ok: true, ...ha.overview() });
  });

  router.get('/targets', (req, res) => {
    res.json({ ok: true, targets: ha.targetOptions() });
  });

  router.get('/services', (req, res) => {
    res.json({ ok: true, services: ha.listServices() });
  });

  router.get('/services/:id/detail', (req, res) => {
    res.json({ ok: true, ...ha.serviceDetail(req.params.id) });
  });

  router.post('/services', wrap(async (req, res) => {
    res.json({ ok: true, ...ha.createService(req.body || {}) });
  }));

  router.put('/services/:id', wrap(async (req, res) => {
    res.json({ ok: true, ...ha.updateService(req.params.id, req.body || {}) });
  }));

  router.delete('/services/:id', wrap(async (req, res) => {
    res.json({ ok: true, ...ha.deleteService(req.params.id) });
  }));

  router.post('/services/:id/token', wrap(async (req, res) => {
    res.json({ ok: true, ...ha.regenerateToken(req.params.id) });
  }));

  router.post('/services/:id/test', wrap(async (req, res) => {
    const test = await ha.runTest(req.params.id, req.body || {});
    res.json({ ok: true, test });
  }));

  router.get('/requests', (req, res) => {
    res.json({ ok: true, requests: ha.listRequests(req.query || {}) });
  });

  router.get('/requests/:id', (req, res) => {
    const detail = ha.getRequestDetail(req.params.id);
    if (!detail) return res.status(404).json({ ok: false, error: '调用记录不存在' });
    res.json({ ok: true, request: detail });
  });

  router.get('/events', (req, res) => {
    res.json({ ok: true, events: ha.listEvents(req.query || {}) });
  });

  router.get('/status', (req, res) => {
    res.json({ ok: true, ...ha.status() });
  });

  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HaInputError) {
      return res.status(400).json({ ok: false, error: err.message });
    }
    if (/UNIQUE/i.test(String(err && err.message))) {
      return res.status(400).json({ ok: false, error: '对外模型名已被占用' });
    }
    console.error('[ha] 管理接口错误:', err && err.stack ? err.stack : err);
    res.status(500).json({ ok: false, error: err && err.message ? err.message : String(err) });
  });

  return router;
}
