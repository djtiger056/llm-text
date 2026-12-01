/* LLMCharts — 零依赖 SVG 图表模块（暗色主题 / 屏幕阅读器优先 / 无持续动画）
 * 依赖 public/ui/tokens.css 中的 CSS 变量，也可通过 series.color 传入任意色值。
 */
(function () {
  'use strict';

  var NS = 'http://www.w3.org/2000/svg';
  var PALETTE = [
    'var(--ui-accent)',
    'var(--ui-warn)',
    'var(--ui-recover)',
    'var(--ui-ok)',
    'var(--ui-bad)'
  ];
  var reducedMotion = typeof matchMedia === 'function' &&
    matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- 工具 ---------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtNum(v) {
    if (!isFinite(v)) return '0';
    var r = Math.round(v * 100) / 100;
    return String(r);
  }

  function finiteYs(series) {
    var out = [];
    series.forEach(function (s) {
      (s.points || []).forEach(function (p) {
        if (p && typeof p.y === 'number' && isFinite(p.y)) out.push(p.y);
      });
    });
    return out;
  }

  // 由数值范围生成“好看”的刻度边界
  function niceTicks(min, max, count) {
    if (min === max) { min -= 1; max += 1; }
    var span = max - min;
    var step0 = span / count;
    var mag = Math.pow(10, Math.floor(Math.log10(step0)));
    var norm = step0 / mag;
    var step = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;
    var lo = Math.floor(min / step) * step;
    var hi = Math.ceil(max / step) * step;
    var ticks = [];
    for (var v = lo; v <= hi + step / 2; v += step) {
      if (v >= min - step / 2 && v <= max + step / 2) ticks.push(Math.round(v * 1e6) / 1e6);
    }
    return ticks;
  }

  function svgOpen(w, h, label, cls) {
    return '<svg xmlns="' + NS + '" viewBox="0 0 ' + w + ' ' + h + '"' +
      ' class="llm-chart' + (cls ? ' ' + cls : '') + '"' +
      ' role="img" aria-label="' + esc(label) + '"' +
      ' preserveAspectRatio="xMidYMid meet">';
  }

  /* ---------- 折线图 ---------- */

  function linePath(pts, xOf, yOf) {
    // pts 中 null 表示断线，拆成多段
    var d = '', pen = false;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      if (!p || typeof p.y !== 'number' || !isFinite(p.y)) { pen = false; continue; }
      d += (pen ? 'L' : 'M') + fmtNum(xOf(p.x, i)) + ' ' + fmtNum(yOf(p.y)) + ' ';
      pen = true;
    }
    return d.trim();
  }

  function renderLineChart(el, opts) {
    if (!el) return '';
    opts = opts || {};
    var series = opts.series || [];
    var labels = opts.labels || [];
    var yFormat = typeof opts.yFormat === 'function' ? opts.yFormat : fmtNum;
    var yTickCount = opts.yTicks || 4;
    var xTickCount = opts.xTicks || 5;
    var threshold = opts.threshold || null;
    var legend = opts.legend !== false;
    var interactive = opts.interactive !== false;
    var emptyText = opts.emptyText || '暂无数据';

    var maxLen = 0;
    series.forEach(function (s) { maxLen = Math.max(maxLen, (s.points || []).length); });

    var W = Math.max(320, Math.round(el.clientWidth) || 640);
    var H = Math.max(180, Math.round(opts.height || Math.min(360, Math.round(W * 0.5))));

    if (!series.length || !maxLen) {
      var emptySvg = svgOpen(W, H, emptyText, 'llm-line') +
        '<text class="llm-empty" x="' + W / 2 + '" y="' + H / 2 + '" text-anchor="middle">' +
        esc(emptyText) + '</text></svg>';
      el.innerHTML = emptySvg;
      return emptySvg;
    }

    // 归一化 x：收集全部 x，线性映射到绘图区
    var xs = [];
    series.forEach(function (s) {
      (s.points || []).forEach(function (p) { if (p && isFinite(p.x)) xs.push(p.x); });
    });
    var xMin = Math.min.apply(null, xs), xMax = Math.max.apply(null, xs);
    if (xMin === xMax) { xMin -= 0.5; xMax += 0.5; }

    var ys = finiteYs(series);
    var yMin, yMax;
    if (ys.length) {
      yMin = Math.min.apply(null, ys); yMax = Math.max.apply(null, ys);
    } else { yMin = 0; yMax = 1; }
    if (threshold && typeof threshold.y === 'number') {
      yMin = Math.min(yMin, threshold.y); yMax = Math.max(yMax, threshold.y);
    }
    var yTicks = niceTicks(yMin, yMax, yTickCount);
    yMin = yTicks[0]; yMax = yTicks[yTicks.length - 1];

    var padL = 8, padR = 10, padT = legend ? 30 : 14, padB = 26;
    var plotW = W - padL - padR - 56; // 左侧留给 y 轴标签
    var plotH = H - padT - padB;
    var axisX = padL + 56, axisY = padT;

    function xOf(x) { return axisX + (x - xMin) / (xMax - xMin) * plotW; }
    function yOf(y) { return axisY + plotH - (y - yMin) / (yMax - yMin) * plotH; }

    var out = [];
    var desc = series.map(function (s) { return s.label || s.id || ''; }).join('、');
    out.push(svgOpen(W, H, desc ? '折线图：' + desc : '折线图', 'llm-line'));
    out.push('<g class="llm-grid" aria-hidden="true">');

    // y 网格与标签
    yTicks.forEach(function (t) {
      var y = yOf(t);
      out.push('<line x1="' + axisX + '" y1="' + fmtNum(y) + '" x2="' + fmtNum(axisX + plotW) +
        '" y2="' + fmtNum(y) + '"/>');
      out.push('<text class="llm-axis-y" x="' + (axisX - 8) + '" y="' + fmtNum(y + 4) +
        '" text-anchor="end">' + esc(yFormat(t)) + '</text>');
    });

    // x 刻度：按数据下标均匀取
    var refPts = (series[0] && series[0].points) || [];
    var step = Math.max(1, Math.ceil(refPts.length / xTickCount));
    for (var i = 0; i < refPts.length; i += step) {
      var lx = labels[i] != null ? labels[i] : (refPts[i] ? refPts[i].x : i);
      out.push('<text class="llm-axis-x" x="' + fmtNum(xOf(refPts[i].x)) + '" y="' +
        fmtNum(axisY + plotH + 18) + '" text-anchor="middle">' + esc(lx) + '</text>');
    }
    out.push('</g>');

    // 阈值线
    if (threshold && typeof threshold.y === 'number' && threshold.y >= yMin && threshold.y <= yMax) {
      var ty = yOf(threshold.y);
      out.push('<g class="llm-threshold" aria-hidden="false">');
      out.push('<line x1="' + axisX + '" y1="' + fmtNum(ty) + '" x2="' + fmtNum(axisX + plotW) +
        '" y2="' + fmtNum(ty) + '" stroke="' + esc(threshold.color || 'var(--ui-bad)') + '"/>');
      if (threshold.label) {
        out.push('<text class="llm-threshold-label" x="' + fmtNum(axisX + plotW - 4) + '" y="' +
          fmtNum(ty - 6) + '" text-anchor="end" fill="' + esc(threshold.color || 'var(--ui-bad)') +
          '">' + esc(threshold.label) + '</text>');
      }
      out.push('</g>');
    }

    // 数据线（分段断线）+ 数据点
    series.forEach(function (s, si) {
      var color = s.color || PALETTE[si % PALETTE.length];
      var pts = s.points || [];
      var d = linePath(pts, function (x) { return xOf(x); }, yOf);
      var label = s.label || s.id || ('序列 ' + (si + 1));
      out.push('<g class="llm-series" data-series="' + si + '">');
      if (d) {
        out.push('<path class="llm-line-path" d="' + d + '" fill="none" stroke="' + esc(color) +
          '" stroke-width="2" data-null-gap="1"/>');
      }
      pts.forEach(function (p, pi) {
        if (!p || typeof p.y !== 'number' || !isFinite(p.y)) return;
        out.push('<circle class="llm-dot" data-series="' + si + '" data-index="' + pi + '" tabindex="0"' +
          ' role="button" aria-label="' + esc(label + '，第 ' + (pi + 1) + ' 个点：' + yFormat(p.y)) + '"' +
          ' cx="' + fmtNum(xOf(p.x)) + '" cy="' + fmtNum(yOf(p.y)) + '" r="3.5"' +
          ' fill="' + esc(color) + '"/>');
      });
      out.push('</g>');
    });

    // 图例
    if (legend) {
      out.push('<g class="llm-legend" aria-hidden="true">');
      var lx = axisX;
      series.forEach(function (s, si) {
        var color = s.color || PALETTE[si % PALETTE.length];
        var label = s.label || s.id || ('序列 ' + (si + 1));
        out.push('<rect x="' + lx + '" y="10" width="10" height="10" rx="2" fill="' + esc(color) + '"/>');
        out.push('<text x="' + (lx + 16) + '" y="19">' + esc(label) + '</text>');
        lx += 16 + String(label).length * 13 + 24;
      });
      out.push('</g>');
    }

    // 悬停层：全幅透明热区 + 垂线 + 高亮点（事件一次性委托，不逐帧重排）
    if (interactive) {
      out.push('<g class="llm-hover" aria-hidden="true">');
      out.push('<line class="llm-hover-line" x1="0" y1="' + axisY + '" x2="0" y2="' +
        fmtNum(axisY + plotH) + '" visibility="hidden"/>');
      series.forEach(function (s, si) {
        var color = s.color || PALETTE[si % PALETTE.length];
        out.push('<circle class="llm-hover-dot" data-series="' + si + '" r="5" fill="' + esc(color) +
          '" visibility="hidden"/>');
      });
      out.push('</g>');
      out.push('<rect class="llm-overlay" x="' + axisX + '" y="' + axisY + '" width="' + plotW +
        '" height="' + plotH + '" fill="transparent" tabindex="0" aria-label="图表热区，左右方向键浏览数据点"/>');
    }

    out.push('</svg>');
    var html = out.join('');

    el.innerHTML = html;

    if (interactive) bindLineEvents(el, {
      series: series, labels: labels, yFormat: yFormat, onHover: opts.onHover,
      axisX: axisX, axisY: axisY, plotW: plotW, plotH: plotH,
      refPts: refPts, xOf: xOf, yOf: yOf
    });
    return html;
  }

  function bindLineEvents(el, cfg) {
    var svg = el.querySelector ? el.querySelector('svg') : null;
    if (!svg || !svg.addEventListener) return;
    var hoverLine = null, hoverDots = {}, dots = {}, overlay = null;
    var nodes = svg.querySelectorAll ? svg.querySelectorAll('*') : [];
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var cls = n.getAttribute && n.getAttribute('class') || '';
      if (cls.indexOf('llm-overlay') >= 0) overlay = n;
      else if (cls.indexOf('llm-hover-line') >= 0) hoverLine = n;
      else if (cls.indexOf('llm-hover-dot') >= 0) hoverDots[n.getAttribute('data-series')] = n;
      else if (cls.indexOf('llm-dot') >= 0) {
        var key = n.getAttribute('data-series') + ':' + n.getAttribute('data-index');
        dots[key] = n;
      }
    }
    if (!overlay || !hoverLine) return;

    var n = cfg.refPts.length;
    function nearestIndex(clientX) {
      // 用 SVG 坐标反推最近数据下标（避免每帧读取布局）
      var rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : { left: 0, width: cfg.plotW };
      var scale = (rect.width || cfg.plotW + cfg.axisX * 0 + 1) / (cfg.plotW + 66 + 18) || 1;
      var relX = (clientX - rect.left) / scale;
      var best = 0, bestDist = Infinity;
      for (var i = 0; i < n; i++) {
        var d = Math.abs(cfg.xOf(cfg.refPts[i].x) - relX);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      return best;
    }
    function activate(index, clientX) {
      var p = cfg.refPts[index];
      if (!p) return;
      var hx = cfg.xOf(p.x);
      hoverLine.setAttribute('x1', fmtNum(hx));
      hoverLine.setAttribute('x2', fmtNum(hx));
      hoverLine.setAttribute('visibility', 'visible');
      cfg.series.forEach(function (s, si) {
        var dot = hoverDots[si];
        var pt = (s.points || [])[index];
        if (dot && pt && typeof pt.y === 'number' && isFinite(pt.y)) {
          dot.setAttribute('cx', fmtNum(cfg.xOf(pt.x)));
          dot.setAttribute('cy', fmtNum(cfg.yOf(pt.y)));
          dot.setAttribute('visibility', 'visible');
        } else if (dot) {
          dot.setAttribute('visibility', 'hidden');
        }
      });
      el._llmFocus = { index: index, x: p.x };
      var series = cfg.series, point = p;
      if (typeof cfg.onHover === 'function') cfg.onHover(index, series, point, clientX);
      if (typeof el.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        el.dispatchEvent(new CustomEvent('llmcharts:focus', {
          bubbles: true,
          detail: { index: index, series: cfg.series, point: p }
        }));
      }
    }
    overlay.addEventListener('pointermove', function (e) {
      activate(nearestIndex(e.clientX), e.clientX);
    });
    overlay.addEventListener('pointerleave', function () {
      hoverLine.setAttribute('visibility', 'hidden');
      Object.keys(hoverDots).forEach(function (k) { hoverDots[k].setAttribute('visibility', 'hidden'); });
      el._llmFocus = null;
    });
    overlay.addEventListener('focus', function () { activate(0); });
    // 焦点同步：直接聚焦某个数据点圆点时也触发
    Object.keys(dots).forEach(function (k) {
      dots[k].addEventListener('focus', function () {
        var idx = parseInt(k.split(':')[1], 10);
        activate(idx);
      });
    });
  }

  /* ---------- 热力图 ---------- */

  function renderHeatmap(el, opts) {
    if (!el) return '';
    opts = opts || {};
    var rows = opts.rows || [];
    var thresholds = (opts.thresholds || []).slice().sort(function (a, b) { return a.min - b.min; });
    var emptyText = opts.emptyText || '暂无数据';
    var onRowClick = typeof opts.onRowClick === 'function' ? opts.onRowClick : null;

    var cols = (rows[0] && rows[0].points || []).map(function (p) { return p.label; });
    var cellW = 46, cellH = 24, gap = 3, labelW = 110, headH = 24;
    var W = Math.max(320, labelW + cols.length * (cellW + gap) + gap);
    var H = Math.max(90, headH + rows.length * (cellH + gap) + gap + 8);
    var hasData = rows.length && cols.length;

    var out = [];
    out.push(svgOpen(W, H, '热力图', 'llm-heatmap'));
    if (!hasData) {
      out.push('<text class="llm-empty" x="' + W / 2 + '" y="' + H / 2 + '" text-anchor="middle">' +
        esc(emptyText) + '</text></svg>');
      el.innerHTML = out.join('');
      return out.join('');
    }

    cols.forEach(function (c, ci) {
      out.push('<text class="llm-hm-col" x="' + (labelW + gap + ci * (cellW + gap) + cellW / 2) +
        '" y="' + (headH - 8) + '" text-anchor="middle">' + esc(c) + '</text>');
    });

    rows.forEach(function (row, ri) {
      var y = headH + ri * (cellH + gap);
      var interactive = onRowClick ? ' tabindex="0" role="button" data-row="' + ri + '"' : '';
      out.push('<g class="llm-hm-row' + (onRowClick ? ' clickable' : '') + '"' + interactive +
        ' aria-label="' + esc(row.label || row.id || ('行 ' + (ri + 1))) + '">');
      out.push('<text class="llm-hm-rowlabel" x="' + (labelW - 8) + '" y="' + (y + cellH / 2 + 4) +
        '" text-anchor="end">' + esc(row.label || row.id) + '</text>');
      (row.points || []).forEach(function (p, pi) {
        var x = labelW + gap + pi * (cellW + gap);
        var cls = 'llm-hm-cell empty';
        var title = p.title || '';
        if (typeof p.ratio === 'number' && isFinite(p.ratio)) {
          for (var t = thresholds.length - 1; t >= 0; t--) {
            var th = thresholds[t];
            if (p.ratio >= (th.min || 0) && p.ratio >= (th.ratioFrom || 0)) {
              cls = 'llm-hm-cell ' + (th.cls || '');
              break;
            }
          }
          if (!title) title = (row.label || '') + ' · ' + (p.label || '') + '：' + fmtNum(p.ratio * 100) + '%';
        }
        out.push('<rect class="' + cls + '" x="' + x + '" y="' + y + '" width="' + cellW +
          '" height="' + cellH + '" rx="3"><title>' + esc(title) + '</title></rect>');
      });
      out.push('</g>');
    });
    out.push('</svg>');
    var html = out.join('');
    el.innerHTML = html;

    if (onRowClick && el.addEventListener) {
      el.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('[data-row]') : null;
        if (t) onRowClick(rows[parseInt(t.getAttribute('data-row'), 10)]);
      });
      el.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        var t = e.target && e.target.closest ? e.target.closest('[data-row]') : null;
        if (t) { e.preventDefault(); onRowClick(rows[parseInt(t.getAttribute('data-row'), 10)]); }
      });
    }
    return html;
  }

  /* ---------- Sparkline ---------- */

  function renderSparkline(points, opts) {
    opts = opts || {};
    var cls = opts.cls || '';
    var W = 120, H = 36;
    var pts = (points || []).filter(function (p) { return p && isFinite(p); });
    if (!pts.length) {
      return svgOpen(W, H, '趋势图：暂无数据', 'llm-sparkline ' + cls).replace('llm-chart', 'llm-chart llm-spark') +
        '<text class="llm-empty" x="' + W / 2 + '" y="' + H / 2 + '" text-anchor="middle">—</text></svg>';
    }
    var min = Math.min.apply(null, pts), max = Math.max.apply(null, pts);
    if (min === max) { min -= 1; max += 1; }
    var n = points.length;
    function xOf(i) { return n <= 1 ? W / 2 : i / (n - 1) * (W - 4) + 2; }
    function yOf(v) { return isFinite(v) ? 2 + (1 - (v - min) / (max - min)) * (H - 6) : null; }
    var d = '', pen = false;
    for (var i = 0; i < n; i++) {
      var y = yOf(points[i]);
      if (y === null) { pen = false; continue; }
      d += (pen ? 'L' : 'M') + fmtNum(xOf(i)) + ' ' + fmtNum(y) + ' ';
      pen = true;
    }
    var lastY = null, lastI = -1;
    for (var j = n - 1; j >= 0; j--) {
      if (isFinite(points[j])) { lastY = yOf(points[j]); lastI = j; break; }
    }
    var s = svgOpen(W, H, '趋势图', 'llm-sparkline ' + cls).replace('llm-chart', 'llm-chart llm-spark');
    if (d) s += '<path class="llm-spark-path" d="' + d.trim() + '" fill="none"/>';
    if (lastY !== null) {
      s += '<circle class="llm-spark-dot" cx="' + fmtNum(xOf(lastI)) + '" cy="' + fmtNum(lastY) + '" r="2.5"/>';
    }
    return s + '</svg>';
  }

  /* ---------- 健康度环 ---------- */

  function renderDonut(percent, opts) {
    opts = opts || {};
    var cls = opts.cls || '';
    var label = opts.label || '';
    var p = Math.max(0, Math.min(100, Number(percent) || 0));
    var size = 96, r = 38, c = 2 * Math.PI * r;
    var dash = p / 100 * c;
    var color = opts.color ||
      (p >= 80 ? 'var(--ui-ok)' : p >= 50 ? 'var(--ui-warn)' : 'var(--ui-bad)');
    var s = svgOpen(size, size, '健康度 ' + p + '%' + (label ? '，' + label : ''), 'llm-donut ' + cls);
    s += '<circle class="llm-donut-track" cx="' + size / 2 + '" cy="' + size / 2 + '" r="' + r + '"/>';
    s += '<circle class="llm-donut-arc' + (reducedMotion ? ' no-anim' : '') + '" cx="' + size / 2 +
      '" cy="' + size / 2 + '" r="' + r + '" stroke="' + esc(color) + '"' +
      ' stroke-dasharray="' + fmtNum(dash) + ' ' + fmtNum(c - dash) + '"' +
      ' transform="rotate(-90 ' + size / 2 + ' ' + size / 2 + ')"/>';
    s += '<text class="llm-donut-value" x="' + size / 2 + '" y="' + (size / 2 + 1) +
      '" text-anchor="middle">' + Math.round(p) + '%</text>';
    if (label) {
      s += '<text class="llm-donut-label" x="' + size / 2 + '" y="' + (size / 2 + 16) +
        '" text-anchor="middle">' + esc(label) + '</text>';
    }
    return s + '</svg>';
  }

  window.LLMCharts = {
    renderLineChart: renderLineChart,
    renderHeatmap: renderHeatmap,
    renderSparkline: renderSparkline,
    renderDonut: renderDonut,
    reducedMotion: reducedMotion
  };
})();
