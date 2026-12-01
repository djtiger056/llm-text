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
  const pct = (v) => (v == null ? '—' : (v * 100).toFixed(v >= 0.995 ? 1 : 2) + '%');
  const msFmt = (v) => (v == null ? '—' : (v >= 1000 ? (v / 1000).toFixed(2) + 's' : Math.round(v) + 'ms'));

  const STATE_ORDER = { down: 0, degraded: 1, recovering: 2, unknown: 3, up: 4 };
  const STATE_LABEL = { up: '正常', degraded: '降级', down: '故障', recovering: '恢复中', unknown: '未探测' };
  const FILTERS = [
    ['all', '全部'], ['up', '正常'], ['degraded', '降级'], ['down', '故障'],
    ['recovering', '恢复中'], ['unknown', '未探测']
  ];
  const TREND_COLORS = ['#78e2e9', '#55d6a0', '#f3bd5b', '#ff9e8f', '#79aefc', '#c7a6f5', '#5ad0c8', '#f0a35e'];
  const MAX_TREND = 8;
  const MAX_HEAT_ROWS = 10;

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ico = (name) => (window.LLMUI && LLMUI.icon) ? LLMUI.icon(name) : '';

  let S = null;
  let page = 0;
  let receivedAt = 0;
  let paused = reduceMotion;
  let stateFilter = 'all';
  let search = '';
  let drawerId = null;
  let drawerProbes = null;
  let probing = false;
  let eventSource = null;
  let matrixHover = false;
  let heatHover = false;
  // 趋势图聚焦：默认全部显示；点击图例可隐藏某条线
  const trendOff = new Set();

  /* ---------- 数据排序与筛选 ---------- */
  function sortedCards() {
    return ((S && S.cards) || []).slice().sort((a, b) => {
      const d = (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9);
      if (d) return d;
      return String(a.channel + a.model).localeCompare(String(b.channel + b.model), 'zh-CN');
    });
  }
  function filteredCards() {
    const kw = search.trim().toLowerCase();
    return sortedCards().filter((c) => {
      if (stateFilter !== 'all' && c.state !== stateFilter) return false;
      if (kw && !(c.channel + ' ' + c.model).toLowerCase().includes(kw)) return false;
      return true;
    });
  }
  function pageSize() {
    if (window.innerWidth >= 1500) return 12;
    if (window.innerWidth >= 1100) return 9;
    return 6;
  }
  function pageCount() {
    return Math.max(1, Math.ceil(filteredCards().length / pageSize()));
  }

  /* ---------- 顶部状态条 ---------- */
  function renderFilters() {
    const counts = { all: (S && S.cards || []).length };
    for (const k of ['up', 'degraded', 'down', 'recovering', 'unknown']) {
      counts[k] = (S && S.cards || []).filter((c) => c.state === k).length;
    }
    $('stateFilters').innerHTML = FILTERS.map(([k, label]) =>
      '<button class="chip' + (stateFilter === k ? ' active' : '') + '" data-f="' + k + '" type="button">' +
      label + '<span class="n">' + counts[k] + '</span></button>'
    ).join('');
  }

  function renderKpis() {
    if (!S) return;
    const s = S.summary || {};
    const avail = s.availability;
    const p95 = s.p95;
    const cells = [
      ['总数', s.total ?? 0, ''],
      ['在线', s.up ?? 0, ''],
      ['降级', s.degraded ?? 0, s.degraded ? 'warn' : ''],
      ['故障', s.down ?? 0, s.down ? 'bad' : ''],
      ['恢复中', s.recovering ?? 0, s.recovering ? 'recover' : ''],
      ['未探测', s.unknown ?? 0, s.unknown ? 'mute' : ''],
      ['24h 可用率', avail == null ? '—' : (avail * 100).toFixed(2) + '<small>%</small>', avail != null && avail < 0.99 ? 'warn' : 'ok'],
      ['P95 首包', p95 == null ? '—' : (p95 >= 1000 ? (p95 / 1000).toFixed(2) + '<small>s</small>' : Math.round(p95) + '<small>ms</small>'), '']
    ];
    $('kpis').innerHTML = cells.map(([k, v, cls]) =>
      '<div class="kpi"><div class="k">' + k + '</div><div class="v ' + cls + '">' + v + '</div></div>'
    ).join('');

    const badge = $('sysBadge');
    const down = s.down ?? 0, degraded = s.degraded ?? 0;
    const next = down > 0 ? 'bad' : degraded > 0 ? 'warn' : 'ok';
    const html = down > 0 ? '系统告警 · ' + down + ' 个故障'
      : degraded > 0 ? '注意 · ' + degraded + ' 个降级'
      : '系统正常';
    if (badge.dataset.state !== next) {
      badge.className = 'sys-badge ' + next + ' swap';
      badge.textContent = html;
      badge.dataset.state = next;
      setTimeout(() => badge.classList.remove('swap'), 500);
    }
  }

  function setLive(mode) {
    const dot = $('liveDot'), txt = $('liveText');
    dot.className = 'sb-dot ' + (mode === 'on' ? 'on' : mode === 'warn' ? 'warn' : mode === 'bad' ? 'bad' : '');
    txt.textContent = mode === 'on' ? '实时' : mode === 'warn' ? '重连中' : mode === 'bad' ? '连接异常' : '连接中';
  }

  /* ---------- 启动引导 ---------- */
  function bootHtml(errMsg, compact) {
    if (compact) {
      return '<div class="boot compact">' +
        '<p>还没有探测数据。添加渠道后，调度器会按间隔探测，这里会自动出现曲线。</p>' +
        '<div class="boot-steps"><a class="boot-step" href="/monitor.html?new=1">' + ico('plus') + '添加渠道</a></div>' +
        '</div>';
    }
    return '<div class="boot">' +
      '<h3>控制台还没有数据</h3>' +
      '<p>添加渠道后，调度器会按固定间隔探测每个模型，事件队列、健康矩阵与 24 小时趋势会自动出现。</p>' +
      '<div class="boot-steps">' +
      '<a class="boot-step" href="/monitor.html?new=1">' + ico('plus') + '添加渠道</a>' +
      '<a class="boot-step" href="/monitor.html?new=1">' + ico('import') + '导入渠道</a>' +
      '<a class="boot-step" href="/legacy/wall.html">' + ico('history') + '原版页面</a>' +
      '</div>' +
      (errMsg ? '<div class="boot-err">' + esc(errMsg) + '</div>' : '') +
      '</div>';
  }

  /* ---------- 事件队列 ---------- */
  function renderQueue() {
    if (!S) return;
    const incs = (S.incidents || []).slice(0, 8);
    $('incCount').textContent = (S.incidents || []).length + ' 条';
    $('incidents').innerHTML = incs.length ? incs.map((i) => {
      const mins = Math.max(1, Math.round((Date.now() - i.startedAt) / 60000));
      const why = (i.causeLabel || i.cause || '异常') + (i.detail ? ' · ' + i.detail : '');
      return '<div class="q-item ' + (i.severity === 'warning' ? 'warn' : 'bad') + '" data-t="' + esc(i.targetId || '') + '" role="button" tabindex="0">' +
        '<div class="q-name">' + esc(i.channel) + ' · ' + esc(i.model) + '</div>' +
        '<div class="q-why" title="' + esc(why) + '">' + esc(why) + '</div>' +
        '<div class="q-time">已持续 ' + mins + ' 分钟 · 点击定位</div>' +
      '</div>';
    }).join('') : '<div class="q-empty">当前没有未恢复事件</div>';

    const bad = (S.cards || [])
      .filter((c) => c.state === 'down' || c.state === 'degraded')
      .sort((a, b) => (b.lastProbeAt || 0) - (a.lastProbeAt || 0))
      .slice(0, 6);
    $('events').innerHTML = bad.length ? bad.map((c) => {
      const why = (c.lastErrorLabel || c.lastErrorKind || c.stateLabel) + (c.lastErrorMsg ? ' · ' + c.lastErrorMsg : '');
      return '<div class="q-item" data-t="' + esc(c.id) + '" role="button" tabindex="0">' +
        '<div class="q-why" title="' + esc(why) + '"><b style="color:var(--ui-text)">' + esc(c.channel) + '</b> · ' + esc(why) + '</div>' +
        '<div class="q-time">' + (c.lastProbeAt ? clockText(c.lastProbeAt) : '--:--') + ' · 点击定位</div>' +
      '</div>';
    }).join('') : '<div class="q-empty">最近没有异常</div>';
  }

  /* ---------- 健康矩阵 ---------- */
  function rowHtml(c) {
    const score = Math.round(c.score || 0);
    const scoreCls = score >= 80 ? 'ok' : score >= 60 ? 'warn' : 'bad';
    const availCls = c.availability == null ? '' : c.availability >= 0.995 ? 'ok' : c.availability >= 0.9 ? 'warn' : 'bad';
    const errCls = c.state === 'down' ? 'bad' : c.state === 'degraded' ? 'warn' : '';
    const errText = c.state === 'down' || c.state === 'degraded'
      ? (c.lastErrorLabel || c.lastErrorKind || c.stateLabel || '') + (c.lastErrorMsg ? ' · ' + c.lastErrorMsg : '')
      : c.state === 'up' ? '连续正常 · 最近成功 ' + ago(c.lastOkAt)
      : c.state === 'recovering' ? '恢复观察中 · 等待连续成功确认'
      : '等待首次探测';
    return '<div class="mx-id"><div class="mx-name" title="' + esc(c.channel) + '">' + esc(c.channel) + '</div>' +
      '<div class="mx-model" title="' + esc(c.model) + '">' + esc(c.model) + '</div></div>' +
      '<div><span class="ui-status ' + esc(c.state) + '">' + esc(c.stateLabel || STATE_LABEL[c.state] || c.state) + '</span></div>' +
      '<div><div class="mx-num">' + score + '</div><div class="scorebar"><i class="' + scoreCls + '" style="--pct:' + Math.max(0, Math.min(100, score)) + '%"></i></div></div>' +
      '<div class="mx-num ' + availCls + '">' + pct(c.availability) + '</div>' +
      '<div class="mx-num mx-hide-m">' + msFmt(c.p95) + '</div>' +
      '<div class="mx-num mx-hide-m" style="color:var(--ui-text-muted)">' + ago(c.lastProbeAt) + '</div>' +
      '<div class="mx-err ' + errCls + '" title="' + esc(errText) + '">' + esc(errText) + '</div>';
  }

  function renderMatrix() {
    const box = $('matrix');
    if (!S) return;
    const all = (S.cards || []);
    if (!all.length) { box.innerHTML = bootHtml(S._err || ''); return; }
    const list = filteredCards();
    const pages = Math.max(1, Math.ceil(list.length / pageSize()));
    if (page >= pages) page = 0;
    $('pageText').textContent = (page + 1) + '/' + pages;
    const size = pageSize();
    const slice = list.slice(page * size, page * size + size);
    if (!slice.length) {
      box.innerHTML = '<div class="q-empty" style="padding:30px 14px;">没有匹配「' + esc(search) + '」的渠道或模型</div>';
      return;
    }
    box.innerHTML = '<div class="mx-head"><span>渠道 / 模型</span><span>状态</span><span>健康度</span><span>可用率</span><span class="mx-hide-m">P95 首包</span><span class="mx-hide-m">最近探测</span><span>最近错误</span></div>' +
      slice.map((c) =>
        '<div class="mx-row s-' + esc(c.state) + '" data-id="' + esc(c.id) + '" role="button" tabindex="0">' + rowHtml(c) + '</div>'
      ).join('');
  }

  // SSE 局部更新：只重绘受影响行与计数，不整页刷新
  function updateRow(d) {
    if (!S || !d || !d.targetId) return;
    const c = (S.cards || []).find((x) => x.id === d.targetId);
    if (!c) return;
    Object.assign(c, {
      state: d.state,
      stateLabel: STATE_LABEL[d.state] || d.state,
      score: d.score,
      lastProbeAt: d.lastProbeAt,
      lastErrorKind: d.lastErrorKind,
      lastErrorMsg: d.lastErrorMsg,
      lastErrorLabel: d.lastErrorLabel,
      lastTtft: d.lastTtft,
      consecutiveFail: d.consecutiveFail,
      availability: d.availability == null ? c.availability : d.availability,
      ttftAvg: d.ttftAvg
    });
    const cards = S.cards || [];
    S.summary.up = cards.filter((x) => x.state === 'up').length;
    S.summary.degraded = cards.filter((x) => x.state === 'degraded').length;
    S.summary.down = cards.filter((x) => x.state === 'down').length;
    S.summary.recovering = cards.filter((x) => x.state === 'recovering').length;
    S.summary.unknown = cards.filter((x) => x.state === 'unknown').length;
    renderKpis();
    renderFilters();
    renderQueue();
    const box = $('matrix');
    const sc = box.scrollTop;
    renderMatrix();
    box.scrollTop = sc;
    const el = box.querySelector('.mx-row[data-id="' + CSS.escape(d.targetId) + '"]');
    if (el) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 950); }
    renderTrend();
    renderHeat();
    if (drawerId === d.targetId) fillDrawer(c, drawerProbes);
  }

  function flashRow(id) {
    const el = document.querySelector('.mx-row[data-id="' + CSS.escape(id) + '"]');
    if (el) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 700); }
  }

  /* ---------- 首包趋势 ---------- */
  function niceMax(v) {
    if (v <= 0) return 1;
    const pow = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / pow;
    const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return nice * pow;
  }

  function renderTrend() {
    const box = $('trend');
    if (!S) return;
    const rows = sortedCards()
      .filter((c) => (c.series || []).some((h) => Number.isFinite(h.ttft)))
      .slice(0, MAX_TREND);
    if (!(S.cards || []).length) {
      box.innerHTML = '<div class="panel-head"><h2>首包趋势（24h）</h2></div>' + bootHtml('', true);
      return;
    }
    const thresh = (S.thresholds && S.thresholds.slowTtftMs) || 8000;
    if (!rows.length) {
      box.innerHTML = '<div class="panel-head"><h2>首包趋势（24h）</h2></div>' +
        '<div class="trend-body"><div class="q-empty">数据积累中：至少两个小时的探测后出现趋势线（慢阈值 ' + msFmt(thresh) + '）</div></div>';
      return;
    }
    const W = 720, H = 230, PL = 50, PR = 10, PT = 12, PB = 24;
    const iw = W - PL - PR, ih = H - PT - PB;
    const vals = rows.flatMap((c) => (c.series || []).map((h) => h.ttft)).filter((v) => Number.isFinite(v));
    const max = niceMax(Math.max(thresh * 1.05, (vals.length ? Math.max.apply(null, vals) : 0) * 1.12, 1000));
    const x = (i) => PL + (i / 23) * iw;
    const y = (v) => PT + (1 - Math.min(1, v / max)) * ih;

    let grid = '';
    for (let g = 0; g <= 4; g++) {
      const v = (max * g) / 4, yy = y(v);
      grid += '<line class="trend-grid" x1="' + PL + '" y1="' + yy + '" x2="' + (W - PR) + '" y2="' + yy + '"/>' +
        '<text class="trend-ylab" x="' + (PL - 6) + '" y="' + (yy + 3) + '" text-anchor="end">' + msFmt(v) + '</text>';
    }
    let xlab = '';
    for (let i = 0; i < 24; i += 4) {
      const d = new Date(rows[0].series[i].t);
      xlab += '<text class="trend-xlab" x="' + x(i) + '" y="' + (H - 8) + '" text-anchor="middle">' + pad(d.getHours()) + ':00</text>';
    }
    let threshSvg = '';
    if (thresh < max) {
      threshSvg = '<line class="trend-thresh" x1="' + PL + '" y1="' + y(thresh) + '" x2="' + (W - PR) + '" y2="' + y(thresh) + '"/>' +
        '<text class="trend-thlab" x="' + (W - PR - 4) + '" y="' + (y(thresh) - 4) + '" text-anchor="end">慢阈值 ' + msFmt(thresh) + '</text>';
    }
    let lines = '', pts = '';
    rows.forEach((c, idx) => {
      const color = TREND_COLORS[idx % TREND_COLORS.length];
      const dim = trendOff.has(c.id) ? ' dim' : '';
      const parts = [];
      (c.series || []).forEach((h, i) => {
        if (!Number.isFinite(h.ttft)) return;
        parts.push(x(i).toFixed(1) + ',' + y(h.ttft).toFixed(1));
        const d = new Date(h.t);
        pts += '<circle class="trend-pt" data-t="' + esc(c.id) + '" cx="' + x(i).toFixed(1) + '" cy="' + y(h.ttft).toFixed(1) + '" r="6">' +
          '<title>' + esc(c.channel + ' · ' + c.model) + ' ' + pad(d.getHours()) + ':00 ' + msFmt(h.ttft) + '</title></circle>';
      });
      if (parts.length > 1) lines += '<polyline class="trend-line' + dim + '" data-t="' + esc(c.id) + '" points="' + parts.join(' ') + '" stroke="' + color + '"/>';
    });
    const legend = rows.map((c, idx) => {
      const color = TREND_COLORS[idx % TREND_COLORS.length];
      return '<button type="button" data-t="' + esc(c.id) + '" class="' + (trendOff.has(c.id) ? 'off' : '') + '" title="点击聚焦/淡化 ' + esc(c.model) + '"><i style="background:' + color + '"></i>' + esc(c.model) + '</button>';
    }).join('');
    box.innerHTML = '<div class="panel-head"><h2>首包趋势（24h · 单位 ms）</h2><div class="trend-legend">' + legend + '</div></div>' +
      '<div class="trend-body"><div class="trend-svg-wrap"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="24 小时首包趋势图">' +
      grid + '<line class="trend-axis" x1="' + PL + '" y1="' + (H - PB) + '" x2="' + (W - PR) + '" y2="' + (H - PB) + '"/>' +
      xlab + threshSvg + lines + pts +
      '</svg></div></div>';
  }

  /* ---------- 24h 可用率热力 ---------- */
  function renderHeat() {
    const box = $('heat');
    if (!S) return;
    if (!(S.cards || []).length) {
      box.innerHTML = '<div class="panel-head"><h2>24h 可用率热力</h2></div>' + bootHtml('', true);
      return;
    }
    const rows = sortedCards().slice(0, MAX_HEAT_ROWS);
    const ticks = '<div class="heat-lab"></div>' + rows[0].series.map((h, i) =>
      i % 4 === 0 ? '<div class="heat-tick">' + pad(new Date(h.t).getHours()) + '</div>' : '<div></div>'
    ).join('');
    const body = rows.map((c) => {
      const cells = (c.series || []).map((h) => {
        const d = new Date(h.t);
        const label = pad(d.getHours()) + ':00';
        if (!h.total) return '<div class="heat-cell" data-t="' + esc(c.id) + '" title="' + esc(c.channel + ' · ' + c.model) + ' ' + label + ' 无数据"></div>';
        const r = h.up / h.total;
        const cls = r >= 0.995 ? 'ok' : r >= 0.9 ? 'warn' : 'bad';
        return '<div class="heat-cell ' + cls + '" data-t="' + esc(c.id) + '" title="' + esc(c.channel + ' · ' + c.model) + ' ' + label + ' 可用率 ' + (r * 100).toFixed(1) + '% · ' + h.total + ' 次"></div>';
      }).join('');
      return '<div class="heat-lab" data-t="' + esc(c.id) + '" title="' + esc(c.channel + ' / ' + c.model) + '">' + esc(c.channel + ' · ' + c.model) + '</div>' + cells;
    }).join('');
    box.innerHTML = '<div class="panel-head"><h2>24h 可用率热力</h2></div>' +
      '<div class="heat-body"><div class="heat-grid">' + ticks + body + '</div></div>' +
      '<div class="heat-foot"><span class="ok"><i></i>≥99.5%</span><span class="warn"><i></i>≥90%</span><span class="bad"><i></i>&lt;90%</span><span class="none"><i></i>无数据</span><span style="margin-left:auto">点击行/格查看证据</span></div>';
  }

  /* ---------- 抽屉：证据与操作 ---------- */
  function miniTrend(c) {
    const vals = (c.series || []).map((h) => Number.isFinite(h.ttft) ? h.ttft : null);
    if (!vals.some((v) => Number.isFinite(v))) return '';
    const max = niceMax(Math.max.apply(null, vals.filter((v) => Number.isFinite(v))) || 1);
    const pts = vals.map((v, i) => v == null ? null : ((i / 23) * 100).toFixed(2) + ',' + (92 - (v / max) * 84).toFixed(2)).filter(Boolean).join(' ');
    return '<svg class="dv-mini" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">' +
      '<polyline points="' + pts + '" fill="none" stroke="var(--ui-accent)" stroke-width="1.4" vector-effect="non-scaling-stroke"/></svg>';
  }

  function probeRow(p) {
    const st = p.ok ? 'ok' : (p.state === 'degraded' ? 'warn' : 'bad');
    const label = p.ok ? '成功' : (esc(p.error_kind || '') || p.state || '失败');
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
      : '<div class="dv-calm">最近 24h 内没有 L3 探测记录</div>';    $('drawerBody').innerHTML =
      '<div class="dv-sec"><h4>状态</h4><dl class="dv-kv">' +
      '<dt>状态</dt><dd><span class="ui-status ' + esc(c.state) + '">' + esc(c.stateLabel || STATE_LABEL[c.state] || c.state) + '</span></dd>' +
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
      '<div class="dv-sec"><h4>最近探测记录</h4>' + probeList + '</div>' +
      '<div class="dv-status" id="probeStatus"></div>';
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
    fillDrawer(c, probes);
    if (probing) $('probeStatus').textContent = '正在复测…';
    // 注意：fillDrawer 只重写 drawerBody，按钮节点不变，这里不能再绑一次，否则点一次会发两次复测
  }

  function closeDrawer() {
    drawerId = null;
    drawerProbes = null;
    $('drawer').hidden = true;
    $('drawerMask').hidden = true;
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
      const c = (S && (S.cards || []).find((x) => x.id === id)) || null;
      if (c) {
        c.state = j.state || c.state;
        c.stateLabel = STATE_LABEL[c.state] || c.state;
        if (Number.isFinite(j.score)) c.score = j.score;
        c.lastProbeAt = Date.now();
        if (j.result) {
          c.lastTtft = j.result.ttft;
          if (j.result.ok) { c.lastErrorKind = null; c.lastErrorMsg = ''; c.lastErrorLabel = ''; c.lastOkAt = Date.now(); }
          else { c.lastErrorKind = j.result.errorKind; c.lastErrorMsg = j.result.errorMsg || ''; c.lastErrorLabel = j.result.errorLabel || ''; }
        }
        if (st) {
          const r = j.result || {};
          st.className = 'dv-status ' + (r.ok ? 'ok' : 'bad');
          st.textContent = '复测完成：' + (r.ok ? '成功' : (r.errorLabel || '失败')) +
            (Number.isFinite(r.ttft) ? ' · 首包 ' + msFmt(r.ttft) : '') +
            (r.errorMsg ? ' · ' + r.errorMsg : '');
        }
        updateRow({ targetId: id, state: c.state, score: c.score, lastProbeAt: c.lastProbeAt, lastErrorKind: c.lastErrorKind, lastErrorMsg: c.lastErrorMsg, lastErrorLabel: c.lastErrorLabel, lastTtft: c.lastTtft, consecutiveFail: c.consecutiveFail, availability: null, ttftAvg: c.ttftAvg });
        if (drawerId === id) fillDrawer(c, drawerProbes);
        if (st) {
          st.className = 'dv-status ' + ((j.result && j.result.ok) ? 'ok' : 'bad');
          const r = j.result || {};
          st.textContent = '复测完成：' + (r.ok ? '成功' : (r.errorLabel || '失败')) +
            (Number.isFinite(r.ttft) ? ' · 首包 ' + msFmt(r.ttft) : '') +
            (r.errorMsg ? ' · ' + r.errorMsg : '');
        }
      }
    } catch (err) {
      if (st) { st.className = 'dv-status bad'; st.textContent = '复测失败：' + (err.message || err); }
    } finally {
      probing = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ---------- 总渲染 ---------- */
  function renderAll() {
    renderKpis();
    renderFilters();
    renderQueue();
    renderMatrix();
    renderTrend();
    renderHeat();
    updateClock();
  }

  function updateClock() {
    const now = new Date();
    $('clock').textContent = pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
    if (!receivedAt) return;
    const delay = Math.max(0, Math.round((Date.now() - receivedAt) / 1000));
    const el = $('delay');
    el.textContent = delay + 's';
    el.className = delay > 60 ? 'stale' : '';
  }

  /* ---------- 数据加载 ---------- */
  async function load() {
    try {
      const res = await fetch(API('/api/monitor/overview'), { cache: 'no-store' });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || ('HTTP ' + res.status));
      }
      S = await res.json();
      delete S._err;
      receivedAt = Date.now();
      setLive('on');
      renderAll();
    } catch (err) {
      setLive('bad');
      if (!S) {
        S = { cards: [], incidents: [], summary: {}, _err: err.message || String(err) };
        renderAll();
      }
    }
  }

  function connect() {
    try {
      eventSource = new EventSource(API('/api/monitor/stream'));
      eventSource.addEventListener('overview', (e) => {
        try {
          S = JSON.parse(e.data);
          delete S._err;
          receivedAt = Date.now();
          setLive('on');
          renderAll();
        } catch { /* 单帧解析失败忽略 */ }
      });
      eventSource.addEventListener('state', (e) => {
        try { updateRow(JSON.parse(e.data)); } catch { /* 忽略 */ }
      });
      eventSource.addEventListener('probe', (e) => {
        try { flashRow(JSON.parse(e.data).targetId); } catch { /* 忽略 */ }
      });
      eventSource.addEventListener('incident', () => {
        page = 0;
        load();
      });
      eventSource.onerror = () => setLive('warn');
    } catch {
      /* EventSource 不可用时靠轮询 */
    }
  }

  /* ---------- 交互 ---------- */
  function exitKiosk() {
    document.body.classList.remove('kiosk');
    try {
      const u = new URL(location.href);
      u.searchParams.delete('kiosk');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch { /* 忽略 */ }
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  }

  function setPaused(v) {
    paused = v;
    document.body.classList.toggle('motion-paused', v);
    const btn = $('motionToggle');
    if (btn) btn.textContent = v ? '继续动效' : '暂停动效';
  }

  function bindEvents() {
    $('stateFilters').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-f]');
      if (!btn) return;
      stateFilter = btn.dataset.f;
      page = 0;
      renderFilters();
      renderMatrix();
    });
    $('searchInput').addEventListener('input', (e) => {
      search = e.target.value;
      page = 0;
      renderMatrix();
    });
    $('motionToggle').addEventListener('click', () => setPaused(!paused));
    $('kioskExit').addEventListener('click', exitKiosk);
    $('drawerClose').innerHTML = ico('close');
    $('drawerClose').addEventListener('click', closeDrawer);
    $('drawerMask').addEventListener('click', closeDrawer);

    const locate = (e) => {
      const el = e.target.closest('[data-t]');
      if (!el || !el.dataset.t) return false;
      openDrawer(el.dataset.t);
      return true;
    };
    $('matrix').addEventListener('click', (e) => {
      const row = e.target.closest('.mx-row');
      if (row) openDrawer(row.dataset.id);
    });
    $('matrix').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const row = e.target.closest('.mx-row');
      if (row) { e.preventDefault(); openDrawer(row.dataset.id); }
    });
    $('incidents').addEventListener('click', locate);
    $('events').addEventListener('click', locate);
    $('heat').addEventListener('click', locate);
    $('trend').addEventListener('click', (e) => {
      const pt = e.target.closest('.trend-pt');
      if (pt) { openDrawer(pt.dataset.t); return; }
      const leg = e.target.closest('.trend-legend button');
      if (leg) {
        const id = leg.dataset.t;
        if (trendOff.has(id)) trendOff.delete(id); else trendOff.add(id);
        renderTrend();
      }
    });
    $('matrix').addEventListener('mouseenter', () => { matrixHover = true; }, true);
    $('matrix').addEventListener('mouseleave', () => { matrixHover = false; }, true);
    $('heat').addEventListener('mouseenter', () => { heatHover = true; }, true);
    $('heat').addEventListener('mouseleave', () => { heatHover = false; }, true);

    document.addEventListener('keydown', (e) => {
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      if (e.key === 'Escape') {
        if (drawerId) { closeDrawer(); return; }
        if (document.body.classList.contains('kiosk')) exitKiosk();
        return;
      }
      const k = e.key.toLowerCase();
      if (k === 'f') {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
        else document.exitFullscreen().catch(() => {});
      }
      if (k === 'p') setPaused(!paused);
    });

    window.addEventListener('resize', () => {
      page = 0;
      renderMatrix();
      renderTrend();
      renderHeat();
    });
  }

  /* ---------- 启动 ---------- */
  bindEvents();
  setPaused(paused);
  load();
  connect();
  setInterval(load, 30000);
  setInterval(updateClock, 1000);
  // 大屏轮播：有抽屉打开或悬停矩阵/热力时暂停，避免打断查看
  // 调试/截图用只读入口：注入演示数据后手动触发一次重绘，不影响正常轮询与 SSE。
  window.__llmWall = {
    render: (state) => { if (state) { S = state; receivedAt = Date.now(); } renderAll(); },
    state: () => S
  };
  setInterval(() => {
    if (paused || !S || drawerId || matrixHover || heatHover) return;
    if (pageCount() > 1) {
      page = (page + 1) % pageCount();
      renderMatrix();
    }
  }, 15000);
})();
