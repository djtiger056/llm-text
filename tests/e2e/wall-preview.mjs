// 本机大屏预览与浏览器测试共用。只提供模拟接口，不启动调度器或连接监控库。
import express from 'express';
import { mountWallAssets } from '../../wall-assets.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function sample(now = Date.now()) {
  const names = ['星云科技', 'Azure East US', '硅基流动', 'DeepSeek 官方', 'OpenRouter', '阿里云百炼', '火山引擎', 'Google AI', '智谱开放平台', '腾讯云', '北辰节点', '云帆智算'];
  const models = ['gpt-4o', 'gpt-4.1-mini', 'Qwen3-235B-A22B', 'deepseek-chat', 'claude-sonnet-4', 'qwen-plus', 'doubao-seed-1.6', 'gemini-2.5-pro', 'glm-4.5', 'hunyuan-turbo', 'gpt-4.1', 'DeepSeek-R1'];
  const states = { 2: 'degraded', 5: 'down', 8: 'recovering', 12: 'unknown', 17: 'degraded' };
  const cards = Array.from({ length: 32 }, (_, i) => {
    const state = states[i] || 'up';
    const series = Array.from({ length: 24 }, (_, j) => {
      const t = (Math.floor(now / 3600000) - 23 + j) * 3600000;
      const down = state === 'down' && j >= 21 ? 40 : state === 'degraded' && j === 23 ? 12 : (i * 13 + j * 11) % 43 === 9 ? 3 : 0;
      const total = state === 'unknown' || (i + j === 26 && i > 6) ? 0 : 40;
      const ttft = !total || down === total ? null : Math.round(220 + i * 14 + 95 * Math.cos(j * 1.4) + 125 * Math.sin(i + j) + (j % 7 === 3 ? 230 : 0) + (i === 2 && j % 5 === 3 ? 700 : 0));
      return { t, total, up: total ? total - down : 0, ttft };
    });
    const probes24h = series.reduce((n, h) => n + h.total, 0);
    const up24h = series.reduce((n, h) => n + h.up, 0);
    const lastProbeAt = probes24h ? now - 1000 * (8 + i * 12) : null;
    return {
      id: `target-${i}`, channel: names[i % 12] + (i < 12 ? '' : ` · ${Math.floor(i / 12) + 1}`), channelId: `c-${i}`,
      model: models[i % 12], state, series, probes24h, up24h, lastProbeAt,
      levels: ['l1', 'l2', 'l3'], lastTtft: series.at(-1).ttft,
      lastOkAt: state === 'up' ? lastProbeAt : null,
      lastErrorLabel: state === 'down' ? '连接超时' : state === 'degraded' ? '响应过慢' : '',
      availability: probes24h ? up24h / probes24h : null,
      score: state === 'up' ? 100 - i % 5 : state === 'degraded' ? 71 : state === 'down' ? 32 : 82,
      p95: probes24h ? (state === 'degraded' ? 2450 : 304 + (i * 137) % 910) : null
    };
  });
  const disabled = [{ id: 'off', channelId: 'c-0', channel: names[0], model: '备用模型', state: 'disabled' }];
  const probes24h = cards.reduce((n, c) => n + c.probes24h, 0);
  const availability = cards.reduce((n, c) => n + c.up24h, 0) / probes24h;
  return { generatedAt: now, cards, disabled, summary: { probes24h, availability, p95: 1150 }, incidents: [] };
}

export function preview() {
  const app = express();
  mountWallAssets(app);
  app.get('/wall.html', (req, res) => {
    const html = readFileSync(new URL('../../public/wall.html', import.meta.url), 'utf8');
    res.send(html.replace('id="wallHeader"', 'id="wallHeader" data-preview="模拟数据"').replace('<title>', '<title>【模拟数据】'));
  });
  app.get('/api/monitor/overview', (req, res) => res.json(sample()));
  app.get('/api/monitor/stream', (req, res) => {
    res.set('Content-Type', 'text/event-stream');
    res.write(`event: overview\ndata: ${JSON.stringify(sample())}\n\n`);
  });
  app.get('/api/monitor/probes', (req, res) => res.json({ probes: [] }));
  app.post('/api/monitor/targets/:id/probe', (req, res) => res.status(403).json({ error: '模拟数据预览，不执行真实复测' }));
  app.use(express.static(fileURLToPath(new URL('../../public/', import.meta.url))));
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  preview().listen(3319, '127.0.0.1', () => console.log('预览（模拟数据） http://127.0.0.1:3319/wall.html'));
}
