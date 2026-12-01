/* =========================================================
 * concurrency.js —— 并发压测页
 *
 * 并发全部由服务端 /api/concurrency 发起：
 *   浏览器同源 HTTP/1.1 只有 6 条连接，在页面里并发 20 个 fetch 会被浏览器排队，
 *   测出来的是浏览器而不是上游。
 *
 * 数据流：POST /api/concurrency → NDJSON
 *   {type:'start'}   计划与端点
 *   {type:'request'} 每完成一个请求推一条
 *   {type:'stage'}   阶梯模式每档结束推一条
 *   {type:'summary'} 汇总 + 结论 + 报告路径
 *
 * 页面只做展示与统计复算；最终数值以服务端 summary 为准，
 * 运行中的实时指标用同样的口径在本地重算（见 computeSummary）。
 * ========================================================= */
(function () {
  'use strict';

  var PREFS_KEY = 'llm-concurrency-v1';
  var DETAIL_MAX_ROWS = 150;
  var DEFAULT_PROMPT = '只回复 OK 两个字，不要解释。';

  var ERROR_LABELS = {
    http_429: 'HTTP 429 限流',
    http_5xx: 'HTTP 5xx 上游错误',
    http_4xx: 'HTTP 4xx 请求错误',
    upstream_error: '上游业务错误',
    timeout: '请求超时',
    network: '连接失败',
    aborted: '已停止',
    bad_response: '响应异常'
  };

  var $ = function (id) { return document.getElementById(id); };
  var common = null;

  var state = {
    running: false,
    runId: '',
    mode: 'steady',
    runMode: 'steady',
    plan: null,
    totalRequests: 0,
    startedAt: 0,
    results: [],
    stages: [],
    summary: null,
    verdict: null,
    reportPath: '',
    endpoint: '',
    error: '',
    controller: null,
    stopTimer: null,
    renderTimer: null,
    prefTimer: null
  };

  /* ---------------- 小工具 ---------------- */
  function clampInt(value, min, max, fallback) {
    var n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(Math.round(n), min), max);
  }

  function fmtNum(n) {
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtMs(v) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    var n = Number(v);
    if (n >= 10000) return (n / 1000).toFixed(1) + 's';
    return Math.round(n) + 'ms';
  }

  function fmtSec(ms) {
    var s = (Number(ms) || 0) / 1000;
    return s >= 60 ? (s / 60).toFixed(1) + 'min' : s.toFixed(1) + 's';
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function uid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    return 'c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function toast(msg, type) {
    if (common && typeof common.toast === 'function') return common.toast(msg, type);
    var el = $('scToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'scToast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'sc-toast show' + (type ? ' ' + type : '');
    setTimeout(function () { el.className = 'sc-toast'; }, 2600);
  }

  function percentile(sortedAsc, p) {
    if (!sortedAsc.length) return 0;
    var rank = (Math.min(Math.max(p, 0), 100) / 100) * (sortedAsc.length - 1);
    var lo = Math.floor(rank);
    var hi = Math.ceil(rank);
    if (lo === hi) return sortedAsc[lo];
    return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (rank - lo);
  }

  function round1(n) { return Math.round(n * 10) / 10; }

  function latencyStats(values) {
    if (!values.length) return { count: 0, min: 0, avg: 0, p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var sum = sorted.reduce(function (acc, v) { return acc + v; }, 0);
    return {
      count: sorted.length,
      min: Math.round(sorted[0]),
      avg: round1(sum / sorted.length),
      p50: Math.round(percentile(sorted, 50)),
      p90: Math.round(percentile(sorted, 90)),
      p95: Math.round(percentile(sorted, 95)),
      p99: Math.round(percentile(sorted, 99)),
      max: Math.round(sorted[sorted.length - 1])
    };
  }

  /* ---------------- 表单 ---------------- */
  function readForm() {
    return {
      url: $('apiUrl').value.trim(),
      apiKey: $('apiKey').value.trim(),
      model: $('modelName').value.trim(),
      mode: $('mode').value === 'ramp' ? 'ramp' : 'steady',
      concurrency: clampInt($('concurrency').value, 1, 64, 8),
      total: clampInt($('total').value, 1, 500, 24),
      startConcurrency: clampInt($('startConcurrency').value, 1, 64, 1),
      maxConcurrency: clampInt($('maxConcurrency').value, 1, 64, 16),
      perStage: clampInt($('perStage').value, 1, 100, 8),
      timeoutSec: clampInt($('timeoutSec').value, 3, 120, 60),
      maxTokens: clampInt($('maxTokens').value, 1, 8192, 64),
      temperature: (function () {
        var n = Number($('temperature').value);
        return Number.isFinite(n) ? Math.min(Math.max(n, 0), 2) : 0.7;
      })(),
      prompt: $('testPrompt').value.trim(),
      stream: $('stream').checked,
      uniquePrompt: $('uniquePrompt').checked
    };
  }

  /** 与服务端 buildPlan 同一口径，仅用于「预计请求数」提示 */
  function planPreview(f) {
    if (f.mode === 'steady') {
      return { total: f.total, peak: Math.min(f.concurrency, f.total), stages: 1 };
    }
    var max = Math.max(f.maxConcurrency, f.startConcurrency);
    var list = [];
    var c = f.startConcurrency;
    var guard = 0;
    while (c < max && guard++ < 7) {
      list.push(c);
      c = Math.min(max, Math.ceil(c * 2));
    }
    list.push(max);
    return { total: list.length * f.perStage, peak: max, stages: list.length };
  }

  function updateCostHint() {
    var f = readForm();
    var pv = planPreview(f);
    $('costHint').innerHTML = '预计 <b>' + pv.total + '</b> 个请求 · 峰值并发 <b>' + pv.peak + '</b>' +
      ' · 最多 ≈ <b>' + fmtNum(pv.total * f.maxTokens) + '</b> tokens';
  }

  function applyMode(mode) {
    var m = mode === 'ramp' ? 'ramp' : 'steady';
    state.mode = m;
    $('mode').value = m;
    $('configCard').dataset.mode = m;
    updateCostHint();
  }

  function savePrefsSoon() {
    if (state.prefTimer) clearTimeout(state.prefTimer);
    state.prefTimer = setTimeout(function () {
      state.prefTimer = null;
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(readForm())); } catch (e) { /* 隐私模式忽略 */ }
    }, 400);
  }

  /* 从监控抽屉的「并发压测」跳转过来时带 ?model=，优先于本地存档 */
  function applyModelFromUrl() {
    var m = '';
    try { m = new URLSearchParams(location.search).get('model') || ''; } catch (e) { m = ''; }
    if (!m) return;
    var el = $('modelName');
    if (!el) return;
    el.value = m;
    if (typeof savePrefsSoon === 'function') { try { savePrefsSoon(); } catch (e) { /* 忽略 */ } }
  }

  function restorePrefs() {
    var p = {};
    try { p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (e) { p = {}; }
    if (p.mode) applyMode(p.mode);
    var numeric = ['concurrency', 'total', 'startConcurrency', 'maxConcurrency', 'perStage', 'timeoutSec', 'maxTokens', 'temperature'];
    numeric.forEach(function (k) {
      var el = $(k);
      if (el && p[k] != null && p[k] !== '') el.value = p[k];
    });
    if ($('stream')) $('stream').checked = !!p.stream;
    if ($('uniquePrompt')) $('uniquePrompt').checked = p.uniquePrompt !== false;
    // prompt 只在渠道没带过来时恢复，避免覆盖渠道里为该渠道保存的 prompt
    if ($('testPrompt') && p.prompt && !$('testPrompt').value) $('testPrompt').value = p.prompt;
  }

  /* ---------------- 实时统计（与服务端 summarize 同口径） ---------------- */
  function computeSummary(results, elapsedMs) {
    var okResults = results.filter(function (r) { return r.ok; });
    var failedResults = results.filter(function (r) { return !r.ok; });
    var errorKinds = {};
    failedResults.forEach(function (r) {
      var kind = r.errorKind || 'bad_response';
      if (!errorKinds[kind]) errorKinds[kind] = { kind: kind, label: ERROR_LABELS[kind] || kind, count: 0, sample: '' };
      errorKinds[kind].count++;
      if (!errorKinds[kind].sample && r.error) errorKinds[kind].sample = String(r.error).slice(0, 220);
    });
    var kinds = Object.keys(errorKinds).map(function (k) { return errorKinds[k]; });
    kinds.sort(function (a, b) { return b.count - a.count; });

    var elapsed = Math.max(0, Number(elapsedMs) || 0);
    return {
      requests: results.length,
      ok: okResults.length,
      failed: failedResults.length,
      successRate: results.length ? okResults.length / results.length : 0,
      elapsedMs: Math.round(elapsed),
      qps: elapsed > 0 ? round1((results.length / elapsed) * 1000) : 0,
      latency: latencyStats(okResults.map(function (r) { return Number(r.latencyMs) || 0; })),
      ttft: (function () {
        var list = okResults.map(function (r) { return r.ttftMs; }).filter(function (v) { return Number.isFinite(v); });
        return list.length ? latencyStats(list) : null;
      })(),
      errorKinds: kinds
    };
  }

  function elapsedSinceStart() {
    return state.startedAt ? performance.now() - state.startedAt : 0;
  }

  /* ---------------- 渲染 ---------------- */
  function setStatus(text, kind) {
    var el = $('liveStatus');
    el.textContent = text || '';
    el.className = 'run-status' + (kind ? ' ' + kind : '');
  }

  function updateButtons() {
    var startBtn = $('startBtn');
    startBtn.disabled = state.running;
    startBtn.textContent = state.running ? '压测进行中…' : '▶ 开始压测';
    $('stopBtn').disabled = !state.running;
    $('exportBtn').disabled = state.running || !state.results.length;
  }

  function setKpi(id, text, cls) {
    var el = $(id);
    if (!el) return;
    if (Array.isArray(text)) {
      el.innerHTML = text[0] + ' <small>' + text[1] + '</small>';
    } else {
      el.textContent = text;
    }
    el.className = 'kpi-value' + (cls ? ' ' + cls : '');
  }

  function renderKpi(s) {
    var done = state.results.length;
    var total = state.totalRequests || (state.plan && state.plan.totalRequests) || 0;
    var last = state.results[state.results.length - 1];

    setKpi('kpiProgress', [String(done), '/ ' + (total || 0)], '');
    $('kpiProgressFoot').textContent = state.running
      ? ('当前并发 ' + (last ? last.concurrency : (state.plan ? state.plan.maxConcurrency : 0)))
      : (done ? '已结束 · ' + fmtSec(s.elapsedMs) : '待开始');

    var rate = s.successRate || 0;
    var rateCls = !s.requests ? 'muted' : (rate >= 0.99 ? 'good' : (rate >= 0.8 ? 'warn' : 'bad'));
    setKpi('kpiRate', s.requests ? (rate * 100).toFixed(1) + '%' : '—', rateCls);
    $('kpiRateFoot').textContent = '成功 ' + s.ok + ' · 失败 ' + s.failed;

    setKpi('kpiQps', s.requests ? s.qps.toFixed(1) : '—', s.requests ? '' : 'muted');
    $('kpiQpsFoot').textContent = '墙钟 ' + fmtSec(s.elapsedMs);

    var lat = s.latency || { count: 0 };
    setKpi('kpiP50', lat.count ? fmtMs(lat.p50) : '—', lat.count ? '' : 'muted');
    setKpi('kpiP95', lat.count ? fmtMs(lat.p95) : '—', lat.count ? '' : 'muted');
    setKpi('kpiP99', lat.count ? fmtMs(lat.p99) : '—', lat.count ? '' : 'muted');
    setKpi('kpiAvg', lat.count ? fmtMs(lat.avg) : '—', lat.count ? '' : 'muted');
    $('kpiAvgFoot').textContent = lat.count ? ('最快 ' + fmtMs(lat.min) + ' · 最慢 ' + fmtMs(lat.max)) : '最快 — · 最慢 —';

    var ttft = s.ttft;
    setKpi('kpiTtft', ttft && ttft.count ? fmtMs(ttft.avg) : '—', ttft && ttft.count ? '' : 'muted');
    var fallbackCount = 0;
    state.results.forEach(function (r) { if (r.streamFallback) fallbackCount++; });
    $('kpiTtftFoot').textContent = ttft && ttft.count
      ? ('P95 ' + fmtMs(ttft.p95) + ' · ' + ttft.count + ' 次')
      : (fallbackCount ? ('上游未按流式返回 × ' + fallbackCount) : '仅流式采集');
  }

  function renderVerdict() {
    var v = state.verdict;
    var box = $('verdict');
    if (!v) { box.hidden = true; return; }
    box.hidden = false;
    box.dataset.level = v.level || 'muted';
    $('verdictTitle').textContent = v.title || '';
    var detail = v.detail || '';
    if (state.reportPath) detail += ' 报告：' + shortPath(state.reportPath);
    $('verdictDetail').textContent = detail;
    box.title = state.reportPath || '';
  }

  function shortPath(p) {
    var i = p.lastIndexOf('concurrency');
    return i >= 0 ? p.slice(Math.max(0, i - 5)) : p;
  }

  function renderErrors(s) {
    var kinds = (s && s.errorKinds) || [];
    var card = $('errorCard');
    if (!kinds.length) { card.hidden = true; return; }
    card.hidden = false;
    var max = kinds[0].count || 1;
    $('errorHint').textContent = '按错误类型聚合，点开明细可看单条原因';
    $('errorList').innerHTML = kinds.map(function (k) {
      var width = Math.max(6, Math.round((k.count / max) * 100));
      return '<div class="err-row">' +
        '<div class="err-kind">' + escapeHtml(k.label) + '</div>' +
        '<div class="err-count">' + k.count + '</div>' +
        '<div class="err-detail">' +
        '  <div class="err-bar" style="width:' + width + '%"></div>' +
        '  <div class="err-sample" title="' + escapeHtml(k.sample) + '">' + escapeHtml(k.sample || '（无详细信息）') + '</div>' +
        '</div>' +
        '</div>';
    }).join('');
  }

  function renderStages() {
    var card = $('stageCard');
    if (state.runMode !== 'ramp' || !state.stages.length) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    $('stageBody').innerHTML = state.stages.map(function (s) {
      var rate = s.requests ? s.successRate : 0;
      var cls = rate >= 0.99 ? 'ok' : (rate >= 0.8 ? 'warn' : 'err');
      var top = (s.errorKinds && s.errorKinds[0]) ? (s.errorKinds[0].label + ' × ' + s.errorKinds[0].count) : '—';
      return '<tr>' +
        '<td>#' + (s.stageIndex + 1) + '</td>' +
        '<td class="num">' + s.concurrency + '</td>' +
        '<td class="num">' + s.requests + '</td>' +
        '<td class="num">' + s.ok + '</td>' +
        '<td class="num"><span class="pill ' + cls + '">' + (rate * 100).toFixed(1) + '%</span></td>' +
        '<td class="num">' + (s.latency && s.latency.count ? fmtMs(s.latency.p50) : '—') + '</td>' +
        '<td class="num">' + (s.latency && s.latency.count ? fmtMs(s.latency.p95) : '—') + '</td>' +
        '<td class="num">' + (s.qps ? s.qps.toFixed(1) : '—') + '</td>' +
        '<td>' + escapeHtml(top) + '</td>' +
        '</tr>';
    }).join('');
  }

  function statusPill(r) {
    if (r.ok) return '<span class="pill ok">' + r.status + '</span>';
    if (r.errorKind === 'timeout') return '<span class="pill warn">超时</span>';
    if (r.errorKind === 'aborted') return '<span class="pill muted">停止</span>';
    if (r.errorKind === 'network') return '<span class="pill err">连接失败</span>';
    if (r.errorKind === 'bad_response') return '<span class="pill err">响应异常</span>';
    if (r.errorKind === 'upstream_error') return '<span class="pill err">上游错误</span>';
    return '<span class="pill err">' + (r.status || '失败') + '</span>';
  }

  function renderDetail() {
    var list = state.results;
    var card = $('detailCard');
    if (!list.length) { card.hidden = true; return; }
    card.hidden = false;

    var slice = list.slice(-DETAIL_MAX_ROWS).reverse();
    $('detailBody').innerHTML = slice.map(function (r) {
      return '<tr>' +
        '<td class="num">' + (r.index + 1) + '</td>' +
        '<td class="num">' + r.concurrency + '</td>' +
        '<td>' + statusPill(r) + '</td>' +
        '<td class="num">' + fmtMs(r.latencyMs) + '</td>' +
        '<td class="num">' + (r.ttftMs == null ? '—' : fmtMs(r.ttftMs)) + '</td>' +
        '<td class="num">' + fmtSec(r.finishedAt) + '</td>' +
        '<td class="err-cell" title="' + escapeHtml(r.error) + '">' + escapeHtml(r.error || '') + '</td>' +
        '</tr>';
    }).join('');

    $('detailMeta').textContent = '共 ' + list.length + ' 条' +
      (list.length > DETAIL_MAX_ROWS ? '，显示最近 ' + DETAIL_MAX_ROWS + ' 条' : '') +
      ' · 按完成顺序倒序';
  }

  /* ---------------- 图表 ---------------- */
  function niceMax(v) {
    if (!(v > 0)) return 100;
    var exp = Math.pow(10, Math.floor(Math.log10(v)));
    var f = v / exp;
    var nf = f <= 1 ? 1 : (f <= 2 ? 2 : (f <= 5 ? 5 : 10));
    return nf * exp;
  }

  function drawChart() {
    var canvas = $('latencyChart');
    if (!canvas) return;
    var cssW = canvas.clientWidth || 800;
    var cssH = canvas.clientHeight || 288;
    var dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    var results = state.results;
    $('chartEmpty').style.display = results.length ? 'none' : 'flex';
    if (!results.length) return;

    var pad = { l: 50, r: 16, t: 14, b: 26 };
    var plotW = Math.max(10, cssW - pad.l - pad.r);
    var plotH = Math.max(10, cssH - pad.t - pad.b);

    var maxLatency = 0;
    var maxTime = 0;
    results.forEach(function (r) {
      if (r.latencyMs > maxLatency) maxLatency = r.latencyMs;
      if (r.finishedAt > maxTime) maxTime = r.finishedAt;
    });
    maxLatency = niceMax(maxLatency * 1.12);
    maxTime = Math.max(1000, maxTime * 1.04);

    var mono = "'Cascadia Code', Consolas, monospace";
    ctx.font = '10px ' + mono;
    ctx.textBaseline = 'middle';

    // 横向网格 + Y 轴刻度
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.fillStyle = '#64748b';
    ctx.lineWidth = 1;
    for (var i = 0; i <= 4; i++) {
      var y = pad.t + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y + 0.5);
      ctx.lineTo(pad.l + plotW, y + 0.5);
      ctx.stroke();
      var val = maxLatency * (1 - i / 4);
      ctx.textAlign = 'right';
      ctx.fillText(val >= 1000 ? (val / 1000).toFixed(1) + 's' : Math.round(val) + 'ms', pad.l - 8, y);
    }

    // X 轴刻度（秒）
    ctx.textAlign = 'center';
    for (var j = 0; j <= 4; j++) {
      var x = pad.l + (plotW * j) / 4;
      var sec = (maxTime * j) / 4 / 1000;
      ctx.fillText(sec.toFixed(sec >= 10 ? 0 : 1) + 's', x, pad.t + plotH + 12);
    }

    var xOf = function (t) { return pad.l + (Math.min(t, maxTime) / maxTime) * plotW; };
    var yOf = function (v) { return pad.t + plotH - (Math.min(v, maxLatency) / maxLatency) * plotH; };

    // 阶梯分界线：让「从哪一档开始变慢 / 报错」一眼可见
    if (state.runMode === 'ramp' && state.stages.length > 1) {
      var boundaries = [];
      state.stages.slice(1).forEach(function (s) {
        var first = null;
        for (var k = 0; k < results.length; k++) {
          if (results[k].stageIndex === s.stageIndex) {
            if (first == null || results[k].finishedAt < first) first = results[k].finishedAt;
          }
        }
        if (first != null) boundaries.push({ t: first, label: '×' + s.concurrency });
      });
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = 'rgba(129, 140, 248, 0.35)';
      boundaries.forEach(function (b) {
        var bx = xOf(b.t);
        ctx.beginPath();
        ctx.moveTo(bx, pad.t);
        ctx.lineTo(bx, pad.t + plotH);
        ctx.stroke();
        ctx.fillStyle = 'rgba(129, 140, 248, 0.75)';
        ctx.font = '9px ' + mono;
        ctx.textAlign = 'left';
        ctx.fillText(b.label, bx + 3, pad.t + 7);
      });
      ctx.setLineDash([]);
    }

    // P95 参考线
    var p95 = 0;
    if (state.summary && state.summary.latency && state.summary.latency.count) {
      p95 = state.summary.latency.p95;
    } else {
      var okLat = results.filter(function (r) { return r.ok; }).map(function (r) { return r.latencyMs; }).sort(function (a, b) { return a - b; });
      p95 = okLat.length ? percentile(okLat, 95) : 0;
    }
    if (p95 > 0 && p95 <= maxLatency) {
      var py = yOf(p95);
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)';
      ctx.beginPath();
      ctx.moveTo(pad.l, py);
      ctx.lineTo(pad.l + plotW, py);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(251, 191, 36, 0.8)';
      ctx.font = '9px ' + mono;
      ctx.textAlign = 'right';
      ctx.fillText('P95 ' + Math.round(p95) + 'ms', pad.l + plotW - 2, py - 7);
    }

    // 成功请求的趋势线（按完成时间排序）
    var okSorted = results.filter(function (r) { return r.ok; }).sort(function (a, b) { return a.finishedAt - b.finishedAt; });
    if (okSorted.length > 1) {
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.28)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      okSorted.forEach(function (r, idx) {
        var px = xOf(r.finishedAt);
        var py2 = yOf(r.latencyMs);
        if (idx === 0) ctx.moveTo(px, py2);
        else ctx.lineTo(px, py2);
      });
      ctx.stroke();
    }

    // 点：成功实心，失败空心加粗（失败可能很多，尺寸略大更醒目）
    results.forEach(function (r) {
      var px = xOf(r.finishedAt);
      var py3 = yOf(r.latencyMs);
      if (r.ok) {
        ctx.fillStyle = 'rgba(52, 211, 153, 0.85)';
        ctx.beginPath();
        ctx.arc(px, py3, 2.3, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = 'rgba(248, 113, 113, 0.9)';
        ctx.beginPath();
        ctx.arc(px, py3, 3.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(10, 14, 26, 0.9)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    });

    // Y 轴单位
    ctx.fillStyle = '#475569';
    ctx.font = '9px ' + mono;
    ctx.textAlign = 'left';
    ctx.fillText('延迟', 6, pad.t - 4);
  }

  function scheduleRender() {
    if (state.renderTimer) return;
    state.renderTimer = setTimeout(function () {
      state.renderTimer = null;
      renderAll();
    }, 120);
  }

  function renderAll() {
    var s = state.summary || computeSummary(state.results, elapsedSinceStart());
    renderKpi(s);
    drawChart();
    renderErrors(s);
    renderStages();
    renderDetail();
    renderVerdict();
  }

  /* ---------------- 运行 ---------------- */
  function resetRun() {
    state.results = [];
    state.stages = [];
    state.summary = null;
    state.verdict = null;
    state.reportPath = '';
    state.plan = null;
    state.totalRequests = 0;
    state.error = '';
    $('verdict').hidden = true;
    $('errorCard').hidden = true;
    $('stageCard').hidden = true;
    $('detailCard').hidden = true;
    $('detailBody').innerHTML = '';
    $('stageBody').innerHTML = '';
    $('chartEmpty').style.display = 'flex';
    renderAll();
  }

  function updateLiveStatus() {
    var done = state.results.length;
    var total = state.totalRequests || 0;
    var last = state.results[state.results.length - 1];
    setStatus('压测中 · ' + done + '/' + total + ' · 当前并发 ' + (last ? last.concurrency : '—'));
  }

  function failRun(msg) {
    state.running = false;
    state.error = msg || '压测失败';
    if (state.stopTimer) { clearTimeout(state.stopTimer); state.stopTimer = null; }
    document.body.classList.remove('testing');
    setStatus('失败：' + state.error, 'err');
    updateButtons();
    toast(state.error, 'err');
  }

  function handleEvent(line) {
    var evt;
    try { evt = JSON.parse(line); } catch (e) { return; }

    if (evt.type === 'start') {
      state.plan = evt.plan;
      state.endpoint = evt.endpoint || '';
      state.totalRequests = evt.totalRequests || (evt.plan && evt.plan.totalRequests) || 0;
      $('detailCard').hidden = false;
      $('chartHint').textContent = 'X = 完成时刻 · Y = 请求延迟 · ' + (evt.model || '');
      updateLiveStatus();
      scheduleRender();
      return;
    }

    if (evt.type === 'request') {
      state.results.push(evt);
      if (state.results.length < 10 || state.results.length % 3 === 0) updateLiveStatus();
      scheduleRender();
      return;
    }

    if (evt.type === 'stage') {
      state.stages.push(evt);
      if (state.runMode === 'ramp') scheduleRender();
      return;
    }

    if (evt.type === 'summary') {
      state.summary = evt.summary || null;
      state.verdict = evt.verdict || null;
      state.reportPath = evt.reportPath || '';
      if (Array.isArray(evt.stages) && evt.stages.length) state.stages = evt.stages;
      state.running = false;
      if (state.stopTimer) { clearTimeout(state.stopTimer); state.stopTimer = null; }
      document.body.classList.remove('testing');
      var s = state.summary || computeSummary(state.results, elapsedSinceStart());
      setStatus((evt.stopped ? '已停止' : '完成') + ' · ' + s.ok + '/' + s.requests + ' 成功',
        s.failed ? 'err' : 'done');
      updateButtons();
      renderAll();
      return;
    }

    if (evt.type === 'error') {
      failRun(evt.error || '压测过程中出错');
    }
  }

  async function readStream(resp) {
    var reader = resp.body.getReader();
    var decoder = new TextDecoder('utf-8');
    var buffer = '';

    try {
      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        var nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          var line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) handleEvent(line);
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        failRun('读取结果失败：' + err.message);
        return;
      }
    }

    // 流结束却没收到 summary（服务端异常 / 连接被掐）：用本地统计兜个底
    if (state.running) {
      state.running = false;
      document.body.classList.remove('testing');
      state.summary = computeSummary(state.results, elapsedSinceStart());
      updateButtons();
      renderAll();
      setStatus('已结束（未收到服务端汇总）', 'err');
    }
  }

  async function start() {
    if (state.running) return;
    var f = readForm();

    if (!f.url || !f.apiKey || !f.model) return toast('请先填写 API 地址、API Key 与模型名称', 'err');
    if (!/^https?:\/\//i.test(f.url)) return toast('API 地址需以 http:// 或 https:// 开头', 'err');
    if (f.mode === 'ramp' && f.maxConcurrency < f.startConcurrency) {
      return toast('最大并发不能小于起始并发', 'err');
    }

    var pv = planPreview(f);
    if (pv.total > 500) return toast('这一轮共 ' + pv.total + ' 个请求，超过上限 500，请减少每档请求数', 'err');

    resetRun();
    state.running = true;
    state.runId = uid();
    state.runMode = f.mode;
    state.startedAt = performance.now();
    state.controller = new AbortController();
    document.body.classList.add('testing');
    setStatus('正在连接上游…');
    updateButtons();
    savePrefsSoon();

    var payload = {
      url: f.url,
      apiKey: f.apiKey,
      model: f.model,
      runId: state.runId,
      mode: f.mode,
      concurrency: f.concurrency,
      total: f.total,
      startConcurrency: f.startConcurrency,
      maxConcurrency: f.maxConcurrency,
      perStage: f.perStage,
      prompt: f.prompt,
      maxTokens: f.maxTokens,
      temperature: f.temperature,
      stream: f.stream,
      uniquePrompt: f.uniquePrompt,
      timeoutSec: f.timeoutSec,
      thinking: (typeof LLMCommon !== 'undefined' ? LLMCommon.readThinking() : null)
    };

    var resp;
    try {
      resp = await fetch('/api/concurrency', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: state.controller.signal
      });
    } catch (err) {
      return failRun('请求未发出：' + err.message);
    }

    if (!resp.ok) {
      var msg = 'HTTP ' + resp.status;
      try {
        var j = await resp.json();
        if (j && j.error) msg = j.error;
      } catch (e) { /* 非 JSON 错误体，保留状态码 */ }
      return failRun(msg);
    }
    if (!resp.body) return failRun('当前浏览器不支持流式响应');

    await readStream(resp);
  }

  async function stop() {
    if (!state.running) return;
    setStatus('正在停止，等待在飞请求结束…');
    try {
      await fetch('/api/concurrency/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: state.runId })
      });
    } catch (e) { /* 服务端没收到也没关系，下面有兜底 */ }

    // 兜底：4 秒还没等到 summary 就断开前端连接（服务端 res.close 会跟着中止）
    state.stopTimer = setTimeout(function () {
      if (state.running && state.controller) state.controller.abort();
    }, 4000);
  }

  function exportReport() {
    if (!state.results.length) return;
    var f = readForm();
    var doc = {
      tool: 'llm-speed-test/concurrency',
      version: 1,
      exportedAt: new Date().toISOString(),
      runId: state.runId,
      endpoint: state.endpoint,
      plan: state.plan,
      settings: {
        prompt: f.prompt || DEFAULT_PROMPT,
        maxTokens: f.maxTokens,
        temperature: f.temperature,
        stream: f.stream,
        timeoutSec: f.timeoutSec,
        uniquePrompt: f.uniquePrompt
      },
      summary: state.summary || computeSummary(state.results, elapsedSinceStart()),
      verdict: state.verdict,
      stages: state.stages,
      results: state.results
    };
    var blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    a.href = url;
    a.download = 'concurrency-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    toast('报告已导出', 'ok');
  }

  /* ---------------- 初始化 ---------------- */
  function bind() {
    $('startBtn').addEventListener('click', start);
    $('stopBtn').addEventListener('click', stop);
    $('exportBtn').addEventListener('click', exportReport);

    $('mode').addEventListener('change', function () {
      applyMode(this.value);
      savePrefsSoon();
    });

    ['apiUrl', 'apiKey', 'modelName', 'concurrency', 'total', 'startConcurrency',
      'maxConcurrency', 'perStage', 'timeoutSec', 'maxTokens', 'temperature', 'testPrompt'
    ].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('input', function () { updateCostHint(); savePrefsSoon(); });
      el.addEventListener('change', function () { updateCostHint(); savePrefsSoon(); });
    });

    ['stream', 'uniquePrompt'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('change', savePrefsSoon);
    });

    var keyToggle = $('keyToggle');
    if (keyToggle) {
      keyToggle.addEventListener('click', function () {
        var input = $('apiKey');
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        this.classList.toggle('on', show);
      });
    }

    window.addEventListener('resize', function () { drawChart(); });

    // 压测中关页面会白跑一堆请求，拦一下
    window.addEventListener('beforeunload', function (e) {
      if (!state.running) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  function init() {
    if (typeof LLMCommon !== 'undefined') {
      common = LLMCommon.init('concurrency', { restore: restorePrefs });
    } else {
      restorePrefs();
    }
    bind();
    /* 监控抽屉跳转带 ?model=，覆盖已恢复的存档值 */
    applyModelFromUrl();
    applyMode($('mode').value);
    updateCostHint();
    updateButtons();

    // 探测后端服务是否在线（静态预览没有 /api/health）
    fetch('/api/health', { method: 'GET', cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('not ok');
        return r.json();
      })
      .then(function (info) {
        if (info && Array.isArray(info.features) && info.features.indexOf('concurrency') < 0) {
          $('connBanner').style.display = 'block';
          $('connBanner').innerHTML = '⚠️ 当前后端是旧版本（没有并发压测接口）。请重启服务：' +
            '<code>npm start</code> 或重启 3210 进程后刷新页面。';
        }
      })
      .catch(function () { $('connBanner').style.display = 'block'; });

    drawChart();
  }

  init();
})();
