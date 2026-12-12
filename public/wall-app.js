/* 中控台（wall.html）业务逻辑：事件驱动的实时控制室。
 * classic script，无模块依赖；与 /ui/shell.js 共存（shell 注入导航与工作模式顶栏）。
 * 保留行为：SSE(state/probe/incident/overview)、30s 轮询、?token=、kiosk、F/P/Esc 快捷键、时钟与数据延迟。
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const q = new URLSearchParams(location.search);
  const TOKEN = q.get('token') || (() => {
    try { return localStorage.getItem('llm-monitor-token-v1') || ''; } catch { return ''; }
  })();
  if (TOKEN) {
    try { localStorage.setItem('llm-monitor-token-v1', TOKEN); } catch { /* 忽略 */ }
  }
  if (q.get('kiosk') === '1') document.body.classList.add('kiosk');
  const API = (p) => p + (p.includes('?') ? '&' : '?') + (TOKEN ? 'token=' + encodeURIComponent(TOKEN) : '');

  const backLink = $('backLink');
  if (backLink) {
    try {
      const ref = document.referrer ? new URL(document.referrer) : null;
      if (ref && ref.origin === location.origin && !/\/(monitor|wall)\.html$/.test(ref.pathname)) {
        backLink.href = (ref.pathname === '/' ? '/index.html' : ref.pathname) + ref.search;
      }
    } catch { /* keep the speed-page fallback */ }
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const clockText = (ts) => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
  const ago = (ts) => {
    if (!ts) return '—';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's 前';
    if (s < 3600) return Math.round(s / 60) + 'm 前';
    return Math.round(s / 3600) + 'h 前';
  };
  const pct = (v) => (v == null ? '—' : (v * 100).toFixed(v === 1 ? 0 : 2) + '%');
  const msFmt = (v) => (v == null ? '—' : (v >= 1000 ? (v / 1000).toFixed(2) + 's' : Math.round(v) + 'ms'));

  const STATES = {
    up: '正常', degraded: '降级', down: '故障', recovering: '恢复中', unknown: '未探测', disabled: '已停用'
  };
  const severity = ['down', 'degraded', 'recovering', 'unknown', 'up', 'disabled'];
  const ico = (name) => window.LLMUI.icon(name);
  let S = null;
  let receivedAt = 0;
  let page = 0;
  let stateFilter = 'all';
  let feedMode = null;
  let trendOptions = '';
  let drawerId = null;
  let drawerProbes = null;
  let probing = false;
  let eventSource = null;
  let loading = false;
  let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let orbit = null;
  const targets = () => [...S.cards, ...(S.disabled || [])];
  const channelCount = (rows) => new Set(rows.map(c => c.channelId || c.channel)).size;
  const hour = (ts) => pad(new Date(ts).getHours()) + ':00';
  const quality = (r) => r == null ? 'unknown' : r >= .995 ? 'up' : r >= .9 ? 'degraded' : 'down';
  const message = (c) => c.lastErrorLabel || c.lastErrorKind || STATES[c.state];
  const byName = new Intl.Collator('zh-CN', { numeric: true });

  function sortRows(rows) {
    const key = $('sort').value;
    if (key === 'original') return rows;
    return rows.sort((a, b) => {
      if (key === 'severity') return severity.indexOf(a.state) - severity.indexOf(b.state);
      if (key === 'name') return byName.compare(a.channel, b.channel) || byName.compare(a.model, b.model);
      if (a[key] == null || b[key] == null) return Number(a[key] == null) - Number(b[key] == null);
      return (a[key] - b[key]) * (key === 'p95' || key === 'lastProbeAt' ? -1 : 1);
    });
  }

  function renderKpis() {
    const s = S.summary;
    const online = S.cards.filter(c => c.state === 'up').length;
    const failed = S.cards.filter(c => c.state === 'down').length;
    const slow = S.cards.filter(c => c.state === 'degraded').length;
    const [state, label] = S._err ? ['down', '读取失败'] : S.paused ? ['degraded', '调度已暂停']
      : failed ? ['down', `${failed} 个故障`] : slow ? ['degraded', `${slow} 个降级`]
      : !S.cards.length ? ['unknown', '暂无监控'] : online === S.cards.length ? ['up', '运行正常'] : ['recovering', '观测中'];
    $('sysBadge').className = state;
    $('sysBadge').textContent = label;
    $('orbitCount').textContent = S.cards.length + ' NODES';
    orbit?.update(S.cards);
    const states = Object.keys(STATES).filter(k => k !== 'disabled').map(key => ({
      key, count: S.cards.filter(c => c.state === key).length
    }));
    $('distribution').innerHTML = `<div class="status-scale">${states.map(({key,count}) =>
      `<span class="${key}" style="flex:${count}"></span>`).join('')}</div><div class="status-labels">${states.map(({key,count}) =>
      `<button class="${key}" data-state="${key}"><b>${count}</b>${STATES[key]}</button>`).join('')}</div>`;
    const rate = s.availability;
    const arc = Math.round((rate || 0) * 10000) / 100;
    const kpi = (title, value) => `<div><dt>${title}</dt><dd>${value}</dd></div>`;
    $('kpis').innerHTML = `<div class="gauge ${quality(rate)}">
      <svg viewBox="0 0 180 180" aria-hidden="true" fill="none">
        <circle class="spin" cx="90" cy="90" r="88" stroke="#52ceff" stroke-width="2" pathLength="120" stroke-dasharray="15 2 3 8 2 10"/>
        <circle cx="90" cy="90" r="81" stroke="#407899" stroke-width="5" pathLength="120" stroke-dasharray=".28 .72"/>
        <circle cx="90" cy="90" r="73" stroke="#16344c" stroke-width="7"/>
        <circle cx="90" cy="90" r="73" stroke="currentColor" stroke-width="7" pathLength="100" transform="rotate(-90 90 90)" stroke-dasharray="${arc} 100"/>
        <circle cx="90" cy="90" r="73" stroke="#061721" stroke-width="8" pathLength="100" stroke-dasharray=".23 .77"/>
        <circle class="spin reverse" cx="90" cy="90" r="65" stroke="#56dffc" pathLength="120" stroke-dasharray="22 3 2 3" opacity=".65"/>
        <circle cx="90" cy="90" r="60" stroke="#69dcff" opacity=".24"/>
      </svg>
      <div><strong>${rate == null ? '—' : (rate * 100).toFixed(2) + '<small>%</small>'}</strong>24h 可用率</div>
      </div><dl>${kpi('监控渠道', channelCount(S.cards))}${kpi('正常目标', `${online}<small> / ${S.cards.length}</small>`)}${kpi('24h 探测', (s.probes24h ?? 0).toLocaleString('en-US'))}</dl>`;
  }

  function setLive(mode) {
    $('liveText').className = mode;
    $('liveText').textContent = { up: '实时连接', degraded: '轮询中', down: '连接异常' }[mode];
  }

  function renderQueue() {
    const open = S.incidents || [];
    const active = new Set(S.cards.map(c => c.id));
    const seen = new Set(open.map(i => i.targetId));
    const recent = S.cards.filter(c => c.lastProbeAt).sort((a, b) => b.lastProbeAt - a.lastProbeAt);
    const issues = open.map(i => ({ id: i.targetId, channel: i.channel, model: i.model,
      state: i.severity === 'warning' ? 'degraded' : 'down', ts: i.startedAt, text: i.causeLabel || i.cause || '异常' }));
    for (const c of recent) {
      if (!seen.has(c.id) && ['degraded', 'down'].includes(c.state)) issues.push({ ...c, ts: c.lastProbeAt, text: message(c) });
    }
    if (!feedMode && !S._err) feedMode = issues.length ? 'incidents' : 'probes';
    const mode = feedMode || 'incidents';
    $('incCount').textContent = issues.length;
    for (const button of $('feedMode').children) button.setAttribute('aria-pressed', button.dataset.mode === mode);
    const rows = mode === 'incidents' ? issues : recent.map(c => ({ ...c, ts: c.lastProbeAt,
      text: c.state === 'up' && c.lastTtft != null ? '首包 ' + msFmt(c.lastTtft) : message(c) }));
    $('events').innerHTML = rows.map(c => `<button class="event ${esc(c.state)}" data-id="${esc(c.id)}" ${active.has(c.id) ? '' : 'disabled'}>
      <span class="event-symbol">${ico(c.state === 'up' ? 'check' : c.state === 'recovering' ? 'refresh' : 'alert')}</span>
      <span class="event-info"><b>${esc(c.channel)}</b><span>${esc(c.model)}</span></span>
      <span class="event-meta"><time title="${clockText(c.ts)}">${ago(c.ts)}</time><span>${esc(c.text)}</span></span>
      </button>`).join('') || `<div class="empty">${ico(mode === 'incidents' ? 'check' : 'clock')}${mode === 'incidents' ? '暂无异常事件' : '暂无探测记录'}</div>`;
  }

  // 渠道标识由稳定的渠道 ID 生成，同一渠道的不同模型使用同一图案。
  function identicon(id) {
    let hash = 2166136261;
    for (const char of String(id)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    const palette = ['#63c5ff', '#9c95ff', '#53dbc5', '#f3b86d', '#ea89c8', '#8cdb93'];
    let path = '';
    for (let i = 0; i < 25; i++) {
      const x = i % 5, y = Math.floor(i / 5);
      if (hash & (1 << (y * 3 + Math.abs(x - 2)))) path += `M${x} ${y}h1v1h-1Z`;
    }
    return `<svg class="identicon" aria-hidden="true" viewBox="0 0 5 5" style="color:${palette[(hash >>> 16) % palette.length]}"><path d="${path}" fill="currentColor"/></svg>`;
  }

  function historyBar(c) {
    return Array.from({ length: 24 }, (_, i) => {
      const h = c.series?.[i];
      const rate = h?.total ? h.up / h.total : null;
      const tip = h ? hour(h.t) + (h.total ? ` · 可用率 ${pct(rate)} · ${h.total} 次探测` : ' · 无数据') : '无数据';
      return `<i class="${quality(rate)}" title="${esc(tip)}"></i>`;
    }).join('');
  }

  function rowHtml(c) {
    const score = ['unknown', 'disabled'].includes(c.state) ? null : Math.round(c.score);
    const error = ['degraded', 'down'].includes(c.state);
    const text = error ? message(c) : c.state === 'up' ? '探测正常' : STATES[c.state];
    return `<span class="channel" title="${esc(c.channel)}">${identicon(c.channelId || c.channel)}<b>${esc(c.channel)}</b></span>
      <span class="model" title="${esc(c.model)}">${esc(c.model)}</span>
      <span class="state ${esc(c.state)}">${STATES[c.state]}</span>
      <span class="score ${score == null ? 'unknown' : score >= 80 ? 'up' : score >= 60 ? 'degraded' : 'down'}">${score ?? '—'}<meter min="0" max="100" value="${score || 0}"></meter></span>
      <span class="history"><span>${pct(c.availability)}</span><span class="bars">${historyBar(c)}</span></span>
      <span class="p95">${msFmt(c.p95)}</span><span class="last" data-ts="${c.lastProbeAt || 0}">${ago(c.lastProbeAt)}</span>
      <span class="detail ${error ? esc(c.state) : ''}" title="${esc(text)}">${esc(text)}</span>${ico('arrow')}`;
  }

  function renderMatrix(resetScroll = false) {
    const box = $('matrix');
    const kw = $('searchInput').value.trim().toLowerCase();
    const matches = targets().filter(c => `${c.channel} ${c.model}`.toLowerCase().includes(kw));
    const counts = { all: matches.length };
    for (const c of matches) counts[c.state] = (counts[c.state] || 0) + 1;
    for (const btn of $('stateFilters').children) {
      btn.setAttribute('aria-pressed', btn.dataset.f === stateFilter);
      btn.lastElementChild.textContent = counts[btn.dataset.f] || 0;
    }
    const rows = sortRows(matches.filter(c => stateFilter === 'all' || c.state === stateFilter));
    const size = Number($('pageSize').value) || rows.length || 1;
    const pages = Math.max(1, Math.ceil(rows.length / size));
    page = Math.min(page, pages - 1);
    $('prev').disabled = page === 0;
    $('next').disabled = page === pages - 1;
    $('pageText').textContent = `${page + 1} / ${pages}`;
    $('totalText').textContent = `${channelCount(rows)} 个渠道 · ${rows.length} 个目标`;
    const visible = rows.slice(page * size, (page + 1) * size);
    if (!visible.length) {
      const reason = S._err || (kw || stateFilter !== 'all' ? '没有符合条件的监控目标' : '暂无监控目标');
      box.innerHTML = `<div class="empty">${ico('channel')}${esc(reason)}${!S._err && !targets().length ? '<a class="kiosk-hide" href="/monitor.html?new=1">添加渠道</a>' : ''}</div>`;
    } else {
      // 按目标复用节点，后台刷新保留焦点和滚动位置。
      const old = new Map(Array.from(box.children, row => [row.dataset.id, row]));
      visible.forEach((c, i) => {
        const row = old.get(c.id) || document.createElement('button');
        old.delete(c.id);
        row.dataset.id = c.id;
        row.className = 'mx-row mx-grid';
        row.disabled = c.state === 'disabled';
        if (row.card !== c) {
          row.card = c;
          row.innerHTML = rowHtml(c);
        }
        if (box.children[i] !== row) box.insertBefore(row, box.children[i] || null);
      });
      for (const row of old.values()) row.remove();
    }
    if (resetScroll) box.scrollTop = 0;
  }

  function flashRow(id) {
    if (paused) return;
    orbit?.pulse(id);
    const row = $('matrix').querySelector(`[data-id="${CSS.escape(id)}"]`);
    row?.animate([{ backgroundColor: '#23504b' }, { backgroundColor: 'transparent' }], 650);
  }

  function updateRow(d) {
    if (!S || !d?.targetId) return;
    const i = S.cards.findIndex(c => c.id === d.targetId);
    if (i < 0) return;
    const old = S.cards[i];
    const next = { ...old, ...d, stateLabel: STATES[d.state], lastErrorLabel: d.lastErrorLabel || '' };
    if (d.state === 'up') next.lastOkAt = d.lastProbeAt;
    S.cards[i] = next;
    renderKpis();
    renderQueue();
    renderMatrix();
    flashRow(next.id);
    if (drawerId === next.id) fillDrawer(next, drawerProbes);
  }

  // 小时均值按有数据的目标等权计算；缺测点断开，不画成 0ms。
  function drawLine(values, max, color, area = false) {
    const point = (v, i) => `${i * 600 / (values.length - 1)},${130 - v * 130 / max}`;
    let lines = '', points = '';
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i])) continue;
      const start = i;
      while (Number.isFinite(values[i + 1])) i++;
      const coords = values.slice(start, i + 1).map((v, k) => point(v, start + k));
      if (area) lines += `<polygon fill="url(#wash)" points="${point(0, start)} ${coords.join(' ')} ${point(0, i)}"/>`;
      lines += `<polyline points="${coords.join(' ')}" stroke="${color}" stroke-linejoin="round" stroke-width="2" vector-effect="non-scaling-stroke" fill="none"/>`;
      const [x, y] = coords.at(-1).split(',');
      points += `<circle cx="${x}" cy="${y}" r="3" fill="${color}"/>`;
    }
    return lines + points;
  }

  function plot(lines, area = false) {
    return `<svg viewBox="0 0 600 130" preserveAspectRatio="none" aria-hidden="true">
      ${area ? '<defs><linearGradient id="wash" x1="0" x2="0" y1="0" y2="1"><stop stop-color="var(--ui-ok)" stop-opacity=".24"/><stop offset="1" stop-color="var(--ui-ok)" stop-opacity="0"/></linearGradient></defs>' : ''}${lines}</svg>`;
  }

  function renderTrend() {
    const id = $('trendTarget').value;
    const rows = id ? S.cards.filter(c => c.id === id) : S.cards;
    const count = parseInt($('hours').value, 10);
    const buckets = Array.from({ length: count }, (_, i) => {
      const j = 24 - count + i;
      const values = rows.map(c => c.series?.[j]?.ttft).filter(Number.isFinite);
      const t = rows[0]?.series?.[j]?.t ?? Date.now() - (count - 1 - i) * 3600000;
      const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      return { t, avg, peak: values.length ? Math.max(...values) : null };
    });
    const peak = Math.max(...buckets.map(h => h.peak ?? 0));
    const unit = Math.pow(10, Math.floor(Math.log10(peak || 1)) - 1);
    const max = Math.max(4, Math.ceil(peak / (4 * unit)) * 4 * unit);
    const multi = rows.length > 1;
    const lines = (multi ? drawLine(buckets.map(h => h.peak), max, 'var(--violet)') : '') +
      drawLine(buckets.map(h => h.avg), max, 'var(--ui-ok)', true);
    const ticks = [0, 1, 2, 3, 4].map(n => `<div class="tick" style="bottom:${n * 25}%"><span>${msFmt(n * max / 4)}</span></div>`).join('');
    const labels = Array.from({ length: 5 }, (_, i) => hour(buckets[Math.round(i * (count - 1) / 4)].t));
    const hints = buckets.map(h => `<span data-tip="${hour(h.t)} · 平均 ${msFmt(h.avg)}${multi ? ' · 最高 ' + msFmt(h.peak) : ''}"></span>`).join('');
    const p95 = id ? rows[0]?.p95 : S.summary.p95;
    $('trend').innerHTML = `<div class="trend-key"><span>平均首包</span>${multi ? '<span>最高均值</span>' : ''}<span title="各目标最近 60 次 L3 探测的首包样本">P95 <b>${msFmt(p95)}</b></span></div>
      ${!buckets.some(h => h.avg != null) ? '<div class="empty">暂无首包数据</div>' : `<div class="plot">${ticks}${plot(lines, true)}<div class="hints">${hints}</div></div><div class="axis">${labels.map(t => `<span>${t}</span>`).join('')}</div>`}`;
  }

  function miniTrend(c) {
    const vals = (c.series || []).map(h => h.ttft);
    if (!vals.some(Number.isFinite)) return '';
    return `<div class="dv-mini">${plot(drawLine(vals, Math.max(1, ...vals.filter(Number.isFinite)), 'var(--ui-ok)'))}</div>`;
  }

  function probeRow(p) {
    const st = p.ok ? 'ok' : (p.state === 'degraded' ? 'warn' : 'bad');
    const label = p.ok ? '成功' : esc(p.error_kind || p.state || '失败');
    return '<div class="dv-probe"><time>' + clockText(p.ts) + '</time>' +
      '<span class="st ' + st + '">' + label + '</span>' +
      '<span class="msg" title="' + esc(p.error_msg || '') + '">' + (Number.isFinite(p.ttft_ms) ? msFmt(p.ttft_ms) + ' · ' : '') + esc(p.error_msg || '正常') + '</span></div>';
  }

  /* 分层探测链路：L1 连通 → L2 模型 → L3 生成 → L4 工具。
     排在前面的层失败后，后续层标记「未到达」，避免把连带失败误读成该层也有问题。 */
  const LEVEL_META = [
    ['l1', 'L1 连通', 'DNS / TCP / TLS / HTTP'],
    ['l2', 'L2 模型', '鉴权与模型可用性'],
    ['l3', 'L3 生成', '最小真实生成'],
    ['l4', 'L4 工具', '工具调用能力']
  ];

  function levelChain(c) {
    const cfg = new Set(c.levels || []);
    const byLv = c.lastByLevel || {};
    let blocked = false;
    const rows = LEVEL_META.map(([lv, name, hint]) => {
      const enabled = cfg.has(lv);
      const rec = byLv[lv];
      let cls = 'off';
      let detail = '未启用';
      if (enabled) {
        if (blocked) {
          cls = 'skip';
          detail = '未到达';
        } else if (!rec) {
          cls = 'idle';
          detail = '暂无记录';
        } else if (rec.ok) {
          cls = 'ok';
          detail = rec.ttftMs != null ? '首包 ' + msFmt(rec.ttftMs) : (rec.totalMs != null ? msFmt(rec.totalMs) : '通过');
        } else {
          cls = 'bad';
          detail = rec.errorLabel || '失败';
          blocked = true;
        }
      }
      return '<li class="dv-step ' + cls + '">' +
        '<span class="dv-dot" aria-hidden="true"></span>' +
        '<span class="dv-step-name"><b>' + name + '</b><small>' + esc(hint) + '</small></span>' +
        '<span class="dv-step-val">' + esc(detail) + (rec ? '<time>' + ago(rec.ts) + '</time>' : '') + '</span>' +
        '</li>';
    }).join('');
    return '<ol class="dv-chain" aria-label="分层探测链路">' + rows + '</ol>';
  }

  function fillDrawer(c, probes) {
    $('drawerTitle').textContent = c.channel + ' · ' + c.model;
    const availCls = c.availability == null ? '' : c.availability >= 0.995 ? 'ok' : c.availability >= 0.9 ? 'warn' : 'bad';
    const p95Cls = c.p95 == null ? '' : c.p95 <= 3000 ? 'ok' : c.p95 <= 8000 ? 'warn' : 'bad';
    let errHtml;
    if (c.state === 'down' || c.state === 'degraded') {
      errHtml = '<div class="dv-err' + (c.state === 'degraded' ? ' warn' : '') + '">' +
        esc(c.lastErrorLabel || c.lastErrorKind || c.stateLabel || '异常') +
        (c.lastErrorMsg ? ' · ' + esc(c.lastErrorMsg) : '') + '</div>';
    } else if (c.state === 'up') {
      errHtml = '<div class="dv-calm">连续正常 · 最近成功 ' + ago(c.lastOkAt) + '</div>';
    } else if (c.state === 'recovering') {
      errHtml = '<div class="dv-calm">恢复观察中，等待连续成功确认</div>';
    } else {
      errHtml = '<div class="dv-calm">等待首次探测</div>';
    }
    const probeList = probes && probes.length
      ? probes.slice(0, 8).map(probeRow).join('')
      : '<div class="dv-calm">最近 24h 内没有 L3 探测记录</div>';
    $('drawerBody').innerHTML =
      '<div class="dv-sec"><h4>状态</h4><dl class="dv-kv">' +
      '<dt>状态</dt><dd><span class="ui-status ' + esc(c.state) + '">' + esc(c.stateLabel || STATES[c.state] || c.state) + '</span></dd>' +
      '<dt>健康度</dt><dd>' + Math.round(c.score || 0) + '</dd>' +
      '<dt>24h 可用率</dt><dd class="' + availCls + '">' + pct(c.availability) + '</dd>' +
      '<dt>P95 首包</dt><dd class="' + p95Cls + '">' + msFmt(c.p95) + '</dd>' +
      '<dt>平均首包</dt><dd>' + msFmt(c.ttftAvg) + '</dd>' +
      '<dt>最近探测</dt><dd>' + ago(c.lastProbeAt) + (c.lastProbeAt ? '（' + clockText(c.lastProbeAt) + '）' : '') + '</dd>' +
      '<dt>连续失败</dt><dd>' + (c.consecutiveFail || 0) + ' 次</dd>' +
      '<dt>24h 探测</dt><dd>' + (c.probes24h ?? '—') + ' 次</dd>' +
      '</dl></div>' +
      '<div class="dv-sec"><h4>最近错误</h4>' + errHtml + '</div>' +
      '<div class="dv-sec"><h4>分层探测</h4>' + levelChain(c) + '</div>' +
      '<div class="dv-sec"><h4>首包走势（24h）</h4>' + (miniTrend(c) || '<div class="dv-calm">暂无趋势数据</div>') + '</div>' +
      '<div class="dv-sec"><h4>最近探测记录</h4>' + probeList + '</div>';
  }

  async function loadDrawerProbes(id) {
    try {
      const res = await fetch(API('/api/monitor/probes?targetId=' + encodeURIComponent(id) + '&hours=24&limit=8'), { cache: 'no-store' });
      if (!res.ok) return null;
      const j = await res.json();
      // listProbes 按时间正序返回，展示最新在前
      return Array.isArray(j.probes) ? j.probes.slice().reverse() : null;
    } catch { return null; }
  }

  async function openDrawer(id) {
    const c = (S && (S.cards || []).find((x) => x.id === id)) || null;
    if (!c) return;
    drawerId = id;
    drawerProbes = null;
    $('drawerMask').hidden = false;
    $('drawer').hidden = false;
    $('drawerBody').scrollTop = 0;
    $('probeStatus').textContent = '';
    $('drawerClose').focus();
    fillDrawer(c, null);
    // 带模型上下文跳到诊断页，省去再手填一次模型名
    const ctx = '?model=' + encodeURIComponent(c.model);
    $('drawerFoot').innerHTML =
      '<div class="dv-foot-row">' +
        '<button class="ui-btn primary" id="probeBtn" type="button">' + ico('refresh') + '立即复测</button>' +
        '<a class="ui-btn ghost" href="/monitor.html">渠道管理</a>' +
      '</div>' +
      '<div class="dv-links">' +
        '<a href="/index.html' + ctx + '">' + ico('speed') + '速度测试</a>' +
        '<a href="/concurrency.html' + ctx + '">' + ico('concurrency') + '并发压测</a>' +
        '<a href="/verify.html' + ctx + '">' + ico('verify') + '模型验真</a>' +
      '</div>';
    $('probeBtn').addEventListener('click', () => runProbe(id));
    const probes = await loadDrawerProbes(id);
    if (drawerId !== id) return;
    drawerProbes = probes;
    fillDrawer(S.cards.find(x => x.id === id) || c, probes);
    // 注意：fillDrawer 只重写 drawerBody，按钮节点不变，这里不能再绑一次，否则点一次会发两次复测
  }

  function closeDrawer() {
    const id = drawerId;
    drawerId = null;
    drawerProbes = null;
    $('drawer').hidden = true;
    $('drawerMask').hidden = true;
    $('matrix').querySelector(`[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }

  async function runProbe(id) {
    if (probing) return;
    probing = true;
    const btn = $('probeBtn'), st = $('probeStatus');
    if (btn) btn.disabled = true;
    if (st) { st.className = 'dv-status'; st.textContent = '正在复测（L3 对话探测）…'; }
    try {
      const res = await fetch(API('/api/monitor/targets/' + encodeURIComponent(id) + '/probe'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ level: 'l3' })
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok || !j.ok) throw new Error(j.error || ('HTTP ' + res.status));
      const c = S.cards.find(x => x.id === id);
      const r = j.result || {};
      if (c) updateRow({
        targetId: id, state: j.state || c.state, score: j.score ?? c.score, lastProbeAt: Date.now(),
        lastTtft: r.ttft, lastErrorKind: r.errorKind, lastErrorLabel: r.errorLabel, lastErrorMsg: r.errorMsg || ''
      });
      if (drawerId !== id) return;
      st.className = 'dv-status ' + (r.ok ? 'ok' : 'bad');
      st.textContent = '复测完成：' + (r.ok ? '成功' : (r.errorLabel || '失败')) +
        (Number.isFinite(r.ttft) ? ' · 首包 ' + msFmt(r.ttft) : '') + (r.errorMsg ? ' · ' + r.errorMsg : '');
      const probes = await loadDrawerProbes(id);
      if (drawerId === id && c) {
        drawerProbes = probes;
        fillDrawer(S.cards.find(x => x.id === id) || c, probes);
      }
    } catch (err) {
      if (drawerId === id) { st.className = 'dv-status bad'; st.textContent = '复测失败：' + (err.message || err); }
    } finally {
      probing = false;
      btn.disabled = false;
    }
  }

  function renderAll() {
    const select = $('trendTarget');
    const selected = select.value;
    const options = '<option value="">全部目标</option>' + S.cards.map(c =>
      `<option value="${esc(c.id)}">${esc(c.channel)} · ${esc(c.model)}</option>`).join('');
    if (trendOptions !== options) {
      trendOptions = options;
      select.innerHTML = options;
      select.value = S.cards.some(c => c.id === selected) ? selected : '';
    }
    renderKpis();
    renderMatrix();
    renderQueue();
    renderTrend();
    updateClock();
    if (drawerId) {
      const card = S.cards.find(c => c.id === drawerId);
      if (card) fillDrawer(card, drawerProbes);
      else closeDrawer();
    }
  }

  function updateClock() {
    $('clock').textContent = clockText(Date.now());
    if (!receivedAt) return;
    $('delay').textContent = ago(receivedAt);
    $('delay').classList.toggle('down', Date.now() - receivedAt > 60000);
    for (const t of $('matrix').querySelectorAll('[data-ts]')) {
      const text = ago(Number(t.dataset.ts));
      if (t.textContent !== text) t.textContent = text;
    }
  }

  function snapshot(data) {
    if (!Array.isArray(data.cards) || !data.summary) throw new Error('监控数据格式异常');
    if (data.generatedAt < S?.generatedAt) return;
    S = data;
    receivedAt = Date.now();
    setLive(eventSource?.readyState === 1 ? 'up' : 'degraded');
    renderAll();
  }

  async function load() {
    if (loading) return;
    loading = true;
    $('refresh').disabled = true;
    try {
      const res = await fetch(API('/api/monitor/overview'), { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || ('HTTP ' + res.status));
      }
      snapshot(await res.json());
    } catch (err) {
      setLive('down');
      if (!S || S._err) {
        S = { cards: [], incidents: [], summary: {}, _err: err.message || String(err) };
        renderAll();
      }
    } finally {
      loading = false;
      $('refresh').disabled = false;
    }
  }

  function connect() {
    if (!window.EventSource) return;
    eventSource = new EventSource(API('/api/monitor/stream'));
    const on = (type, fn) => eventSource.addEventListener(type, e => {
      let data;
      try { data = JSON.parse(e.data); } catch { return; }
      fn(data);
    });
    on('overview', snapshot);
    on('state', updateRow);
    on('probe', d => flashRow(d.targetId));
    on('incident', load);
    eventSource.onerror = () => setLive(receivedAt ? 'degraded' : 'down');
  }

  function exitKiosk() {
    document.body.classList.remove('kiosk');
    const u = new URL(location.href);
    u.searchParams.delete('kiosk');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
    document.exitFullscreen?.().catch(() => {});
  }

  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }

  function motion(value) {
    paused = value;
    document.body.classList.toggle('motion-paused', paused);
    const button = $('motion');
    button.setAttribute('aria-pressed', paused);
    button.title = paused ? '恢复动效 (P)' : '暂停动效 (P)';
    button.setAttribute('aria-label', button.title);
    button.innerHTML = ico(paused ? 'play' : 'voice');
    orbit?.pause(paused);
  }

  async function initOrbit() {
    try {
      const { startOrbit } = await import('/wall-orbit.js');
      orbit = await startOrbit({ canvas: $('earth'), tip: $('orbitTip'), reset: $('recenter'), open: openDrawer, labels: STATES });
      orbit.pause(paused);
      orbit.update(S?.cards || []);
      $('orbit').classList.add('ready');
    } catch {
      $('orbit').classList.add('offline');
    }
  }

  function bindEvents() {
    for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = ico(el.dataset.icon);
    motion(paused);
    $('motion').onclick = () => motion(!paused);
    $('distribution').onclick = e => {
      const key = e.target.closest('[data-state]')?.dataset.state;
      if (key) $('stateFilters').querySelector(`[data-f="${key}"]`).click();
    };
    for (const list of [$('matrix'), $('events')]) {
      list.onpointerover = e => orbit?.focus(e.target.closest('[data-id]')?.dataset.id);
      list.onpointerleave = () => orbit?.focus(null);
    }
    $('stateFilters').innerHTML = Object.entries({ all: '全部', ...STATES }).map(([key, label]) =>
      `<button class="${key}" data-f="${key}">${label}<span>0</span></button>`).join('');
    const reset = () => { page = 0; if (S) renderMatrix(true); };
    $('stateFilters').onclick = e => {
      const btn = e.target.closest('button');
      if (!btn) return;
      stateFilter = btn.dataset.f;
      reset();
    };
    $('feedMode').onclick = e => {
      const btn = e.target.closest('button');
      if (btn && S) { feedMode = btn.dataset.mode; renderQueue(); $('events').scrollTop = 0; }
    };
    $('searchInput').oninput = reset;
    $('sort').onchange = $('pageSize').onchange = reset;
    $('prev').onclick = () => { if (page > 0) { page--; renderMatrix(true); } };
    $('next').onclick = () => { if (S) { page++; renderMatrix(true); } };
    $('hours').onchange = $('trendTarget').onchange = () => { if (S) renderTrend(); };
    $('refresh').onclick = load;
    $('collapse').onclick = () => {
      const hidden = $('overview').hidden = !$('overview').hidden;
      $('collapse').setAttribute('aria-expanded', !hidden);
      $('collapse').title = hidden ? '展开概览' : '收起概览';
      $('collapse').setAttribute('aria-label', $('collapse').title);
    };
    $('density').onclick = () => $('density').setAttribute('aria-pressed', document.body.classList.toggle('compact'));
    $('fullscreen').onclick = fullscreen;
    $('fullscreen').hidden = !document.fullscreenEnabled;
    document.onfullscreenchange = () => {
      $('fullscreen').title = document.fullscreenElement ? '退出全屏 (F)' : '全屏 (F)';
      $('fullscreen').setAttribute('aria-label', $('fullscreen').title);
    };
    $('kioskExit').onclick = exitKiosk;
    $('drawerClose').innerHTML = ico('close');
    $('drawerClose').onclick = $('drawerMask').onclick = closeDrawer;
    $('matrix').onclick = $('events').onclick = e => {
      const row = e.target.closest('[data-id]');
      if (row) openDrawer(row.dataset.id);
    };
    document.addEventListener('keydown', e => {
      if (e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (drawerId) closeDrawer();
        else if (document.body.classList.contains('kiosk')) exitKiosk();
      }
      if (e.key.toLowerCase() === 'f') fullscreen();
      if (e.key.toLowerCase() === 'p') motion(!paused);
    });
  }

  bindEvents();
  updateClock();
  load();
  connect();
  initOrbit();
  setInterval(load, 30000);
  setInterval(updateClock, 1000);
  window.__llmWall = { render: snapshot, state: () => S };
})();
