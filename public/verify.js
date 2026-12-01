/* 模型验真页面：渠道复用 shared.js，检测走 /api/verify/run 的 NDJSON 流 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var common = null;

  var state = {
    tier: 'standard',
    options: null,
    baselines: [],
    running: false,
    mode: 'verify',          // verify | baseline
    controller: null,
    runId: null,
    lastReport: null,
    extras: {}               // 降智专项题勾选状态，默认全关
  };

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * 把 SDK 的英文原文翻成人话（旧版报告里存的是 `Received 0/3 valid samples...`）。
   * 新报告在探针里就翻译过了，这里只给历史数据兜底。
   */
  function humanize(text) {
    var s = String(text == null ? '' : text);
    if (!/valid samples/i.test(s)) return s;
    return s.replace(
      /Received\s+\d+\/\d+\s+valid samples\.?\s*(Three valid samples are required\.?)?/i,
      '三个样本都没达到可归因的长度（输出被截断或没按要求生成）'
    );
  }

  function fmtTime(ts) {
    var d = new Date(ts || Date.now());
    var p = function (n) { return String(n).padStart(2, '0'); };
    return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function pct(value) {
    return typeof value === 'number' ? Math.round(value * 100) + '%' : '—';
  }

  function toast(msg, type) {
    if (common && common.toast) common.toast(msg, type);
    else console.log(msg);
  }

  function setBusy(busy, mode) {
    state.running = busy;
    state.mode = mode || 'verify';
    $('runBtn').disabled = busy;
    $('collectBaselineBtn').disabled = busy;
    $('cancelBtn').style.display = busy ? '' : 'none';
    if (busy) {
      $('exportBtn').disabled = true;
      renderCapabilityDetails([]);   // 清掉上一轮的答题明细，避免和新结果混淆
    }
  }

  /**
   * 「完整报告」按钮指向服务端渲染的单文件 HTML。
   * 只有跑完 / 载入过历史才有 runId —— 没有时置灰，避免点开一个 404。
   */
  function setReportLink(runId) {
    var a = $('reportBtn');
    if (!a) return;
    if (!runId) {
      a.classList.add('disabled');
      a.removeAttribute('href');
      return;
    }
    a.href = '/api/verify/report/' + encodeURIComponent(runId);
    a.classList.remove('disabled');
  }

  /* ---------- 档位 ---------- */
  function renderTiers(tiers) {
    var box = $('tierRow');
    box.innerHTML = '';
    (tiers || []).forEach(function (t) {
      var btn = document.createElement('button');
      btn.className = 'tier' + (t.id === state.tier ? ' active' : '');
      btn.dataset.tier = t.id;
      btn.innerHTML =
        '<div class="tier-name">' + esc(t.label) + '</div>' +
        '<div class="tier-desc">' + esc(t.desc) + '</div>' +
        '<div class="tier-meta">≈ ' + t.estimateRequests + ' 请求 · ' +
        Math.round(t.estimateTokens / 1000) + 'k tokens · ' +
        Math.round(t.estimateMs / 60000) + ' 分钟</div>';
      btn.addEventListener('click', function () { setTier(t.id); });
      box.appendChild(btn);
    });
  }

  function setTier(id) {
    state.tier = id;
    var t = (state.options && state.options.tiers || []).filter(function (x) { return x.id === id; })[0];
    if (t) {
      $('fpRounds').value = t.fingerprintRounds;
      $('capCount').value = t.capabilityCount;
      $('contextProbe').checked = !!t.contextProbe;
    }
    Array.prototype.forEach.call(document.querySelectorAll('.tier'), function (el) {
      el.classList.toggle('active', el.dataset.tier === id);
    });
    try { localStorage.setItem('verify.tier', id); } catch (e) { /* 忽略 */ }
  }

  function syncTierByInputs() {
    var rounds = Number($('fpRounds').value);
    var count = Number($('capCount').value);
    var tiers = (state.options && state.options.tiers) || [];
    var hit = tiers.filter(function (t) {
      return t.fingerprintRounds === rounds && t.capabilityCount === count;
    })[0];
    if (hit) state.tier = hit.id;
    Array.prototype.forEach.call(document.querySelectorAll('.tier'), function (el) {
      el.classList.toggle('active', hit && el.dataset.tier === hit.id);
    });
  }

  /* ---------- 降智专项题（默认不跑，勾选才追加） ---------- */
  function extrasPayload() {
    var out = {};
    ((state.options && state.options.extras) || []).forEach(function (e) {
      out[e.id] = !!state.extras[e.id];
    });
    return out;
  }

  function extrasCount() {
    return ((state.options && state.options.extras) || []).reduce(function (n, e) {
      return n + (state.extras[e.id] ? e.count : 0);
    }, 0);
  }

  function saveExtras() {
    try { localStorage.setItem('verify.extras', JSON.stringify(state.extras)); } catch (e) { /* 忽略 */ }
  }

  function updateExtraHint() {
    var el = $('extraHint');
    if (!el) return;
    var picked = ((state.options && state.options.extras) || []).filter(function (e) {
      return state.extras[e.id];
    });
    if (!picked.length) {
      el.textContent = '默认不跑：日常抽查用常规题就够。勾选后追加在能力题之后，不参与基线对比。';
      return;
    }
    var count = picked.reduce(function (n, e) { return n + e.count; }, 0);
    var tokens = picked.reduce(function (n, e) { return n + (e.tokens || 0); }, 0);
    el.textContent = '已选 ' + picked.map(function (e) {
      return e.label + '（' + e.count + ' 道）';
    }).join('、') + '：约 +' + count + ' 请求 / ' +
      (tokens >= 1000 ? Math.round(tokens / 1000) + 'k' : tokens) +
      ' tokens，不计入基线对比。';
  }

  function renderExtras(list) {
    var box = $('extraRow');
    if (!box) return;
    box.innerHTML = '';
    (list || []).forEach(function (e) {
      var label = document.createElement('label');
      label.className = 'switch';
      label.title = e.hint || '';

      var input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!state.extras[e.id];
      input.addEventListener('change', function () {
        state.extras[e.id] = input.checked;
        saveExtras();
        updateExtraHint();
      });

      var text = document.createElement('span');
      text.textContent = e.label + '（' + e.count + ' 道）';

      label.appendChild(input);
      label.appendChild(text);
      box.appendChild(label);
    });
    updateExtraHint();
  }

  /* ---------- 参考库 ---------- */
  function renderBank(bank) {
    var el = $('bankHint');
    if (!el) return;
    var btn = $('bankRefreshBtn');
    if (btn) {
      btn.disabled = !!(bank && bank.refreshing);
      btn.textContent = bank && bank.refreshing ? '同步中…' : '同步';
    }
    if (!bank || bank.status === 'idle' || bank.status === 'loading') {
      el.textContent = '正在加载参考库（首次约 4.8MB，之后走本地缓存）…';
      return;
    }
    if (bank.status === 'ready') {
      var built = bank.builtAt ? String(bank.builtAt).slice(0, 10) : '';
      var text = '参考库就绪' + (built ? '（' + built + '）' : '') + '，指纹归因可用';
      // 刷新后 builtAt 变了就提示一次，让人知道新模型库已经生效
      if (bank.previousBuiltAt && bank.builtAt && bank.previousBuiltAt !== bank.builtAt) {
        text += ' · 已更新至 ' + String(bank.builtAt).slice(0, 10);
      }
      if (bank.lastRefreshError) text += ' · 上次同步失败，仍用当前版本';
      el.textContent = text;
      return;
    }
    el.textContent = '参考库不可用：' + (bank.error || '未知错误') + '。仍可运行协议与能力探针。';
  }

  /**
   * 同步参考库。
   *
   * 平常走缓存（秒回）；按住 Shift 点击 = force，丢掉缓存强制重新下载，
   * 用于「上游确实加了新模型，但本地缓存还是旧的」。
   */
  function bindBankRefresh() {
    var btn = $('bankRefreshBtn');
    if (!btn) return;
    btn.addEventListener('click', function (ev) {
      var force = !!(ev && ev.shiftKey);
      btn.disabled = true;
      btn.textContent = force ? '重新下载…' : '同步中…';
      fetch('/api/verify/bank/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: force })
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data.bank) renderBank(data.bank);
          if (!data.ok) throw new Error(data.error || '同步失败');
        })
        .catch(function (err) {
          var el = $('bankHint');
          if (el) el.textContent = '参考库同步失败：' + (err.message || err) + '（当前版本仍可继续使用）';
        })
        .finally(function () {
          btn.disabled = false;
          btn.textContent = '同步';
        });
    });
  }

  /* ---------- 基线 ---------- */
  function modelLooksSame(a, b) {
    var norm = function (s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
    var x = norm(a);
    var y = norm(b);
    if (!x || !y) return false;
    return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
  }

  function renderBaselineSelect() {
    var sel = $('baselineSelect');
    var current = sel.value;
    var model = ($('modelName').value || '').trim();

    sel.innerHTML = '<option value="">不使用基线（按绝对阈值判断）</option>';
    state.baselines.forEach(function (b) {
      var opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = b.name + ' · ' + (b.declaredModel || b.model) +
        ' · ' + (b.passed == null ? '—' : b.passed + '/' + b.total) +
        (b.host ? ' · ' + b.host : '');
      sel.appendChild(opt);
    });

    if (current && state.baselines.some(function (b) { return b.id === current; })) {
      sel.value = current;
      return;
    }

    var match = state.baselines.filter(function (b) {
      return modelLooksSame(b.declaredModel || b.model, model);
    })[0];
    if (match) sel.value = match.id;

    updateBaselineHint();
  }

  function updateBaselineHint() {
    var id = $('baselineSelect').value;
    var el = $('baselineHint');
    if (!id) {
      el.textContent = state.baselines.length
        ? '有可用基线。选中后，能力题会按同一套题对比通过率；不选则按绝对阈值判断。'
        : '还没有基线。建议先用官方直连点「采集当前渠道为基线」，之后测中转站才有可靠对照。';
      return;
    }
    var b = state.baselines.filter(function (x) { return x.id === id; })[0];
    if (!b) return;
    var same = modelLooksSame(b.declaredModel || b.model, ($('modelName').value || '').trim());
    el.textContent = '本次基线：' + b.name + '（' + (b.declaredModel || b.model) + '，' +
      b.passed + '/' + b.total + '，seed ' + b.seed + '）' +
      (same ? '' : ' —— 与当前请求模型不一致，对比只作参考');
  }

  function loadBaselines() {
    fetch('/api/verify/baselines')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        state.baselines = (data && data.baselines) || [];
        renderBaselineSelect();
      })
      .catch(function () { /* 基线读取失败不阻塞检测 */ });
  }

  async function collectBaseline() {
    if (state.running) return;
    var cfg = common.readConfig();
    if (!cfg.url || !cfg.apiKey || !cfg.model) {
      toast('请填写 API 地址、Key 和模型名', 'err');
      return;
    }
    var count = Math.max(6, Math.min(24, Number($('capCount').value) || 12));
    var extraN = extrasCount();
    var msg = '会用当前渠道跑 ' + count + ' 道基础题'
      + (extraN > 0 ? ' + ' + extraN + ' 道专项题' : '')
      + '采集基线，消耗你自己的额度。确认继续？';
    if (!window.confirm(msg)) return;

    state.controller = new AbortController();
    setBusy(true, 'baseline');
    $('runStatus').textContent = '正在采集基线…';
    resetProbes();
    $('summaryCard').style.display = 'none';

    try {
      await consumeNdjson('/api/verify/baseline/run', {
        url: cfg.url,
        apiKey: cfg.apiKey,
        model: cfg.model,
        declaredModel: $('declaredModel').value.trim() || cfg.model,
        name: $('baselineName').value.trim(),
        capabilityCount: count,
        extras: extrasPayload(),
        thinking: cfg.thinking,
        timeoutMs: Number($('timeoutSec').value) * 1000
      }, handleBaselineEvent);
    } catch (err) {
      if (err && err.name === 'AbortError') $('runStatus').textContent = '已停止';
      else {
        toast(err.message || String(err), 'err');
        $('runStatus').textContent = '采集失败：' + (err.message || err);
      }
    } finally {
      setBusy(false);
      loadBaselines();
    }
  }

  function handleBaselineEvent(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'start') {
      $('runStatus').textContent = '采集中 · ' + (ev.host || '') + ' · ' + ev.estimate.requests + ' 题';
      setProbe('baseline', 'running', '基线采集', '准备中');
      return;
    }
    if (ev.type === 'question') {
      var item = ev.item || {};
      if (item.manual) {
        setProbe('baseline', 'info', '基线采集',
          ev.index + '/' + ev.total + ' · ' + item.label + ' · 人工审核');
      } else {
        setProbe('baseline', item.pass ? 'pass' : 'fail', '基线采集',
          ev.index + '/' + ev.total + ' · ' + item.label + (item.pass ? ' ✓' : ' ✗'));
      }
      $('progressHint').textContent = '基线题 ' + ev.index + '/' + ev.total;
      return;
    }
    if (ev.type === 'summary') {
      var b = ev.baseline || {};
      toast('基线已保存：' + (b.name || b.id), 'ok');
      $('runStatus').textContent = '基线已保存 · ' + (b.passed || 0) + '/' + (b.total || 0);
      setProbe('baseline', 'pass', '基线采集', (b.passed || 0) + '/' + (b.total || 0));
      return;
    }
    if (ev.type === 'error') {
      toast(ev.message || '采集失败', 'err');
      $('runStatus').textContent = '错误：' + (ev.message || '');
      return;
    }
    if (ev.type === 'done') {
      $('runStatus').textContent = ev.failed ? '采集未完成' : '采集完成';
      loadBaselines();
    }
  }

  /* ---------- 进度 ---------- */
  function resetProbes() {
    $('probeList').innerHTML = '';
    $('progressCard').style.display = 'flex';
    $('progressHint').textContent = '';
  }

  function ensureProbe(key, titleText) {
    var id = 'probe-' + key;
    var el = $(id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'probe-item';
      el.id = id;
      el.innerHTML =
        '<span class="pv running">等待</span>' +
        '<span class="probe-detail"><span class="ptitle"></span> <span class="probe-sub"></span></span>';
      $('probeList').appendChild(el);
    }
    if (titleText) el.querySelector('.ptitle').textContent = titleText;
    return el;
  }

  function setProbe(key, verdict, titleText, detail) {
    var el = ensureProbe(key, titleText);
    var pv = el.querySelector('.pv');
    pv.className = 'pv ' + (verdict || 'running');
    pv.textContent = verdictLabel(verdict);
    el.querySelector('.probe-sub').textContent = detail || '';
  }

  function verdictLabel(v) {
    return { pass: '通过', warn: '可疑', fail: '失败', info: '提示', skipped: '跳过', running: '进行中' }[v] || '等待';
  }

  /* ---------- 结果 ---------- */
  function renderSummary(payload) {
    var result = payload.result || {};
    var fp = payload.fingerprint || {};
    var cap = payload.capability || {};
    var cost = payload.cost || {};
    var drift = payload.drift || null;

    $('summaryCard').style.display = 'flex';

    var badge = $('verdictBadge');
    badge.className = 'verdict-badge ' + (result.tone || 'muted');
    badge.textContent = result.label || '—';
    $('verdictDesc').textContent = result.desc || '';

    var conf = { high: '置信度 高', medium: '置信度 中', low: '置信度 低' }[result.confidence] || '';
    $('confidence').textContent = conf + (result.declaredModel ? ' · ' + result.declaredModel : '');

    var driftEl = $('driftHint');
    if (drift && drift.previousTop1 && drift.changed) {
      driftEl.style.display = 'block';
      driftEl.textContent = '指纹漂移：上次 ' + drift.previousTop1 + '（' + fmtTime(drift.previousAt) +
        '）→ 本次 ' + (drift.currentTop1 || '无有效归因');
    } else if (drift && drift.previousTop1 && drift.currentTop1) {
      driftEl.style.display = 'block';
      driftEl.textContent = '与上次一致：' + drift.currentTop1 + '（上次 ' + fmtTime(drift.previousAt) + '）';
    } else {
      driftEl.style.display = 'none';
      driftEl.textContent = '';
    }

    var dims = $('dimensions');
    dims.innerHTML = '';
    (result.dimensions || []).forEach(function (d) {
      var el = document.createElement('div');
      el.className = 'dim';
      el.innerHTML =
        '<div class="dim-head"><span class="dot ' + esc(d.verdict) + '"></span>' + esc(d.label) + '</div>' +
        '<div class="dim-detail">' + esc(humanize(d.detail)) + '</div>';
      dims.appendChild(el);
    });

    var bars = $('candidates');
    bars.innerHTML = '';
    var dist = fp.distribution || [];
    if (!dist.length) {
      bars.innerHTML = '<div class="empty">没有有效归因（指纹探针可能未运行或样本不足）</div>';
    } else {
      dist.slice(0, 5).forEach(function (c) {
        var share = Math.max(2, Math.round((c.share || 0) * 100));
        var prob = typeof c.avgProbability === 'number' ? Math.round(c.avgProbability * 100) : null;
        var row = document.createElement('div');
        row.className = 'bar-row';
        row.innerHTML =
          '<div class="bar-name" title="' + esc(c.model) + '">' + esc(c.name || c.model) + '</div>' +
          '<div class="bar-track"><div class="bar-fill" style="width:' + share + '%"></div></div>' +
          '<div class="bar-pct">' + share + '%' + (prob != null ? ' / ' + prob + '%' : '') + '</div>';
        bars.appendChild(row);
      });
    }
    $('fpNote').textContent = dist.length ? (fp.note || '') : humanize(fp.failureReason || fp.note || '');

    var sug = $('suggestions');
    sug.innerHTML = '';
    (result.suggestions || []).forEach(function (s) {
      var el = document.createElement('div');
      el.className = 'suggestion';
      el.textContent = s;
      sug.appendChild(el);
    });

    var parts = [];
    if (cost.requests != null) parts.push('请求 ' + cost.requests);
    if (cost.tokens != null) parts.push('≈' + Math.round(cost.tokens / 100) / 10 + 'k tokens');
    if (cost.elapsedMs != null) parts.push((cost.elapsedMs / 1000).toFixed(1) + 's');
    if (cap.total != null) {
      parts.push('能力 ' + (cap.passed || 0) + '/' + cap.total);
      if (payload.baseline && payload.baseline.total) {
        parts.push('基线 ' + payload.baseline.passed + '/' + payload.baseline.total);
      }
    }
    $('cost').textContent = parts.join(' · ');

    renderCapabilityDetails(cap.results || []);
  }

  /**
   * 答题明细：默认折叠，点开看完整题面、模型原话，可视化题直接渲染 SVG。
   *
   * 折叠而不是全展开，是因为一道糖果题的推理可能有上千字，
   * 12 题全铺开会把结论挤出屏幕。
   */
  function renderCapabilityDetails(results) {
    var section = $('capSection');
    var box = $('capList');
    if (!section || !box) return;

    if (!results.length) {
      section.style.display = 'none';
      box.innerHTML = '';
      return;
    }

    section.style.display = '';
    box.innerHTML = '';

    results.forEach(function (r, i) {
      var manual = !!r.manual;
      var truncated = !!r.truncated;
      var tone = truncated ? 'warn' : (manual ? 'info' : (r.pass ? 'ok' : (r.partial ? 'warn' : 'bad')));
      var flag = truncated ? '截断' : (manual ? '人工审核' : (r.pass ? '通过' : (r.partial ? '部分' : '未过')));

      var item = document.createElement('div');
      // 可视化题默认展开：图本身就是结论，折叠起来等于没展示
      item.className = 'cap-item' + (r.type === 'visual' ? ' open' : '');

      var head = document.createElement('div');
      head.className = 'cap-head';
      head.innerHTML =
        '<span class="cap-idx">' + (i + 1) + '</span>' +
        '<span class="cap-label">' + esc(r.label || r.type || '') + '</span>' +
        '<span class="cap-got">' + esc(r.got == null ? '' : r.got) + '</span>' +
        '<span class="cap-flag ' + tone + '">' + flag + '</span>';

      var body = document.createElement('div');
      body.className = 'cap-body';

      var html = '';
      html += '<div class="cap-block-label">题面</div><pre class="cap-pre">' + esc(r.prompt || '') + '</pre>';

      if (r.html) {
        // 沙箱 iframe 跑模型的完整 HTML：给 allow-scripts 是为了让动画动起来，
        // 不给 allow-same-origin，iframe 读不到本页的 localStorage 和 DOM。
        html += '<div class="cap-block-label">真实渲染效果（沙箱运行）</div>' +
          '<div class="cap-svg"><iframe sandbox="allow-scripts" title="' +
          esc(r.label || '模型生成的动画') + '" srcdoc="' + esc(r.html) + '"></iframe></div>';
      } else if (r.svg) {
        // 旧报告只有 SVG：img 上下文里的 SVG 不执行脚本
        var b64 = '';
        try { b64 = btoa(unescape(encodeURIComponent(r.svg))); } catch (e) { b64 = ''; }
        if (b64) {
          html += '<div class="cap-block-label">渲染效果</div>' +
            '<div class="cap-svg"><img alt="' + esc(r.label || '模型生成的 SVG') +
            '" src="data:image/svg+xml;base64,' + b64 + '"></div>';
        }
      }

      if (truncated) {
        html += '<div class="cap-block-label">输出完整性</div>' +
          '<pre class="cap-pre err">输出被截断，渲染不完整 —— 已尝试 ' + (r.attempts || 1) +
          ' 次（最后一次 max_tokens=' + (r.maxTokens || '?') +
          '）。通常是上游限制输出长度或思考吃了配额，不是模型画错。</pre>';
      }

      html += '<div class="cap-block-label">模型回答' +
        ((r.answer || '').length >= 1200 ? '（预览，仅前 1200 字）' : '') + '</div>' +
        '<pre class="cap-pre">' + esc(r.answer || '（空）') + '</pre>';
      if (r.error) {
        html += '<div class="cap-block-label">判分说明</div><pre class="cap-pre err">' + esc(r.error) + '</pre>';
      }
      if (r.finishReason && r.finishReason !== 'stop') {
        html += '<div class="cap-block-label">finish_reason</div><pre class="cap-pre">' + esc(r.finishReason) + '</pre>';
      }
      body.innerHTML = html;

      head.addEventListener('click', function () { item.classList.toggle('open'); });

      item.appendChild(head);
      item.appendChild(body);
      box.appendChild(item);
    });

    $('capHint').textContent = results.length + ' 题，点标题展开看回答';
  }

  /* ---------- 请求 ---------- */
  async function consumeNdjson(path, body, onEvent) {
    var res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: state.controller.signal
    });

    if (!res.ok) {
      var err = null;
      try { err = await res.json(); } catch (e) { /* 非 JSON */ }
      throw new Error((err && err.error) || ('HTTP ' + res.status));
    }

    if (!res.body || !res.body.getReader) {
      var text = await res.text();
      text.split('\n').filter(Boolean).forEach(function (line) {
        try { onEvent(JSON.parse(line)); } catch (e) { /* 忽略坏行 */ }
      });
      return;
    }

    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    for (;;) {
      var chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      var idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        var line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        try { onEvent(JSON.parse(line)); } catch (e) { console.warn('坏事件', line); }
      }
    }
    if (buffer.trim()) {
      try { onEvent(JSON.parse(buffer)); } catch (e) { /* 忽略 */ }
    }
  }

  async function run() {
    if (state.running) return;
    var cfg = common.readConfig();
    if (!cfg.url || !cfg.apiKey || !cfg.model) {
      toast('请填写 API 地址、Key 和模型名', 'err');
      return;
    }

    state.lastReport = null;
    state.runId = null;
    state.controller = new AbortController();
    setBusy(true, 'verify');
    $('summaryCard').style.display = 'none';
    $('runStatus').textContent = '正在发起…';
    resetProbes();

    var baselineId = $('baselineSelect').value || undefined;
    if (baselineId) {
      var b = state.baselines.filter(function (x) { return x.id === baselineId; })[0];
      if (b && !modelLooksSame(b.declaredModel || b.model, ($('declaredModel').value.trim() || cfg.model))) {
        toast('基线模型与当前请求模型不一致，对比结果只作参考', 'warn');
      }
    }

    try {
      await consumeNdjson('/api/verify/run', {
        url: cfg.url,
        apiKey: cfg.apiKey,
        model: cfg.model,
        declaredModel: $('declaredModel').value.trim() || cfg.model,
        tier: state.tier,
        thinking: cfg.thinking,
        timeoutMs: Number($('timeoutSec').value) * 1000,
        fingerprintRounds: Number($('fpRounds').value),
        capabilityCount: Number($('capCount').value),
        contextProbe: $('contextProbe').checked,
        extras: extrasPayload(),
        baselineId: baselineId || undefined
      }, handleEvent);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        $('runStatus').textContent = '已停止';
      } else {
        toast(err.message || String(err), 'err');
        $('runStatus').textContent = '失败：' + (err.message || err);
      }
    } finally {
      setBusy(false);
      loadHistory();
    }
  }

  function handleEvent(ev) {
    if (!ev || !ev.type) return;

    if (ev.type === 'start') {
      state.runId = ev.runId;
      $('runStatus').textContent = '运行中 · ' + (ev.host || '') + ' · 预计 ' +
        Math.max(1, Math.round(ev.estimate.ms / 60000)) + ' 分钟';
      renderBank(ev.bank);
      if (ev.baseline) {
        $('baselineHint').textContent = '本次使用基线：' + ev.baseline.name +
          '（' + ev.baseline.passed + '/' + ev.baseline.total + '，' + ev.baseline.model + '）';
      }
      if (ev.contextProbe && ev.contextProbe.length) {
        setProbe('context', 'running', '上下文窗口', '准备 ' + ev.contextProbe.join(' / ') + ' 字');
      }
      setProbe('protocol', 'running', '协议取证', '准备中');
      return;
    }

    if (ev.type === 'result') {
      setProbe('p-' + ev.id, ev.verdict, ev.label, ev.detail);
      return;
    }

    if (ev.type === 'round') {
      var title = '指纹归因 · 第 ' + ev.round + '/' + ev.total + ' 轮';
      if (ev.error || !ev.analysis) {
        setProbe('fp-' + ev.round, 'warn', title, ev.error || '没有有效归因');
      } else {
        var a = ev.analysis;
        var prob = typeof a.probability === 'number' ? '（' + Math.round(a.probability * 100) + '%）' : '';
        setProbe('fp-' + ev.round, a.decision === 'scored' ? 'pass' : 'info', title,
          '最像 ' + (a.predictionName || a.prediction) + prob);
      }
      $('progressHint').textContent = '已处理 ' + ev.round + '/' + ev.total + ' 轮指纹';
      return;
    }

    if (ev.type === 'question') {
      var item = ev.item || {};
      var mark = item.manual ? 'info' : (item.pass ? 'pass' : (item.partial ? 'warn' : 'fail'));
      var tail = item.manual ? ' · 人工审核' : (item.pass ? ' ✓' : ' ✗');
      setProbe('cap', mark, '能力抽检', ev.index + '/' + ev.total + ' · ' + item.label + tail);
      $('progressHint').textContent = '能力题 ' + ev.index + '/' + ev.total;
      return;
    }

    if (ev.type === 'summary') {
      state.lastReport = ev;
      renderSummary(ev);
      $('runStatus').textContent = '已完成';
      $('exportBtn').disabled = false;
      setReportLink(ev.id);
      return;
    }

    if (ev.type === 'error') {
      toast(ev.message || '检测失败', 'err');
      $('runStatus').textContent = '错误：' + (ev.message || '');
      return;
    }

    if (ev.type === 'done') {
      $('runStatus').textContent = ev.failed ? '未完成' : '完成';
    }
  }

  function cancel() {
    if (state.controller) state.controller.abort();
  }

  function exportJson() {
    if (!state.lastReport) return;
    var blob = new Blob([JSON.stringify(state.lastReport, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'verify-' + (state.runId || Date.now()) + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---------- 历史 ---------- */
  function loadHistory() {
    fetch('/api/verify/history?limit=20')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var box = $('historyList');
        var runs = (data && data.runs) || [];
        if (!runs.length) {
          box.innerHTML = '<div class="empty">暂无记录</div>';
          return;
        }
        box.innerHTML = '';
        runs.forEach(function (run) {
          var tone = ({
            consistent: 'ok', suspect_swap: 'bad', suspect_downgrade: 'warn',
            suspect_mixed: 'bad', unknown_model: 'info', insufficient: 'muted'
          })[run.verdict] || 'muted';

          var requested = run.declaredModel || run.model || '—';
          var real = run.topCandidateName || run.topCandidate || '—';
          // 结论一致才标绿；指纹给的是「最像」，名字不会和申报完全逐字相同
          var same = run.verdict === 'consistent';
          var shareTxt = (run.topCandidateShare != null) ? ' ' + Math.round(run.topCandidateShare * 100) + '%' : '';

          var el = document.createElement('div');
          el.className = 'history-item';
          el.innerHTML =
            '<span class="history-time">' + fmtTime(run.startedAt) + '</span>' +
            '<div class="history-main">' +
              '<div class="history-host">' + esc(run.host || '未知来源') + '</div>' +
              '<div class="history-models">' +
                '请求 <span class="m-req">' + esc(requested) + '</span>' +
                ' → 实判 <span class="m-real' + (same ? ' same' : '') + '">' + esc(real) + shareTxt + '</span>' +
                (run.mixed ? ' · 混流' : '') +
                (run.driftChanged ? ' · ⚠ 漂移' : '') +
              '</div>' +
            '</div>' +
            '<span class="history-verdict ' + tone + '">' + esc(run.verdictLabel || '—') + '</span>' +
            '<a class="history-report" href="/api/verify/report/' + encodeURIComponent(run.id) +
              '" target="_blank" rel="noopener" title="在新标签打开完整报告">报告</a>';

          // 点行 = 载回主面板；点「报告」= 新标签打开完整报告（不触发载入）
          el.addEventListener('click', function () { openReport(run.id); });
          var link = el.querySelector('.history-report');
          if (link) link.addEventListener('click', function (ev) { ev.stopPropagation(); });

          box.appendChild(el);
        });
      })
      .catch(function () {
        $('historyList').innerHTML = '<div class="empty">读取历史失败</div>';
      });
  }

  function openReport(id) {
    fetch('/api/verify/history/' + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.run) throw new Error((data && data.error) || '报告不存在');
        var run = data.run;
        state.runId = run.id;
        resetProbes();
        $('progressCard').style.display = 'none';

        (run.protocol && run.protocol.checks || []).forEach(function (c) {
          setProbe('p-' + c.id, c.verdict, c.label, c.detail);
        });
        (run.fingerprint && run.fingerprint.rounds || []).forEach(function (r) {
          var a = r.analysis;
          setProbe('fp-' + r.index, a ? 'pass' : 'warn', '指纹 · 第 ' + r.index + ' 轮',
            a ? ('最像 ' + (a.predictionName || a.prediction)) : (r.error || '无有效归因'));
        });
        (run.context && run.context.results || []).forEach(function (r) {
          setProbe('ctx-' + r.chars, r.verdict, '上下文 ' + r.chars + ' 字', r.detail);
        });

        var fpSummary = run.fingerprint ? Object.assign({}, run.fingerprint.summary) : {};
        if (!fpSummary.failureReason && fpSummary.failures && fpSummary.failures[0]) {
          fpSummary.failureReason = fpSummary.failures[0].error;
        }
        renderSummary({
          result: run.result,
          fingerprint: fpSummary,
          capability: {
            total: run.capability ? run.capability.summary.total : 0,
            passed: run.capability ? run.capability.summary.passed : 0,
            results: run.capability ? (run.capability.results || []) : []
          },
          baseline: run.baseline || null,
          context: run.context || null,
          drift: run.drift || null,
          cost: { requests: run.requests, tokens: run.tokens, elapsedMs: run.elapsedMs }
        });
        state.lastReport = run;
        $('exportBtn').disabled = false;
        setReportLink(run.id);
        $('runStatus').textContent = '已载入历史报告';
        window.scrollTo({ top: 0, behavior: 'smooth' });
      })
      .catch(function (err) { toast(err.message || String(err), 'err'); });
  }

  /* ---------- 启动 ---------- */
  function checkHealth() {
    fetch('/api/health')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var ok = data && Array.isArray(data.features) && data.features.indexOf('verify') >= 0;
        if (!ok) {
          $('connBanner').style.display = '';
          $('connBanner').textContent = '服务端是旧版本，没有验真接口。请重启 node server.js 后再刷新本页。';
        }
      })
      .catch(function () {
        $('connBanner').style.display = '';
        $('connHint').textContent = location.origin + '/verify.html';
      });
  }

  function loadOptions() {
    fetch('/api/verify/options')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        state.options = data;
        renderTiers(data.tiers);
        renderExtras(data.extras);
        renderBank(data.bank);
        setTier(state.tier);
        setTimeout(function () {
          fetch('/api/verify/options').then(function (r) { return r.json(); }).then(function (d) {
            state.options = d;
            renderBank(d.bank);
          }).catch(function () {});
        }, 3000);
      })
      .catch(function () {
        $('bankHint').textContent = '读取验真配置失败';
      });
  }

  document.addEventListener('DOMContentLoaded', function () {
    common = LLMCommon.init('verify', {
      restore: function () {
        var saved = null;
        try { saved = localStorage.getItem('verify.tier'); } catch (e) { /* 忽略 */ }
        if (saved === 'quick' || saved === 'standard' || saved === 'deep') state.tier = saved;
        try {
          var ex = JSON.parse(localStorage.getItem('verify.extras') || '{}');
          state.extras = ex && typeof ex === 'object' ? ex : {};
        } catch (e) { state.extras = {}; }
      }
    });

    loadOptions();
    loadHistory();
    loadBaselines();
    checkHealth();
    bindBankRefresh();

    // 从监控抽屉的「模型验真」跳转过来时带 ?model=，覆盖默认模型
    try {
      var qModel = new URLSearchParams(location.search).get('model') || '';
      if (qModel && $('modelName')) $('modelName').value = qModel;
    } catch (e) { /* 参数不可解析时忽略 */ }

    // ?id=<runId> 直接打开某条历史（可收藏 / 分享单次结果）
    var autoId = '';
    try { autoId = new URLSearchParams(location.search).get('id') || ''; } catch (e) { autoId = ''; }
    if (autoId) setTimeout(function () { openReport(autoId); }, 250);

    $('runBtn').addEventListener('click', run);
    $('cancelBtn').addEventListener('click', cancel);
    $('exportBtn').addEventListener('click', exportJson);
    $('refreshHistory').addEventListener('click', loadHistory);
    $('collectBaselineBtn').addEventListener('click', collectBaseline);
    $('baselineSelect').addEventListener('change', updateBaselineHint);
    $('modelName').addEventListener('change', renderBaselineSelect);
    $('fpRounds').addEventListener('input', syncTierByInputs);
    $('capCount').addEventListener('input', syncTierByInputs);
  });
})();
