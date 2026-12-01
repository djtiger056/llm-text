/* =========================================================
 * shared.js —— 「速度测试」页与「聊天测试」页的公共逻辑
 *
 *   1) 渠道（配置档案）：本地保存 / 一键载入 / 覆盖更新 / 删除
 *      · 模式 A：直接手填表单 → 测试
 *      · 模式 B：测试通过后点「保存为渠道」→ 下次从下拉一键载入
 *   2) 思考（推理）开关 + 强度控制，并实时预览实际下发的请求参数
 *   3) 顶部「速度测试 / 聊天测试」切换由各页面静态导航承担
 *
 * 注意：buildThinkingParams 必须与 server.js 中的同名函数保持一致。
 * 渠道配置以服务端 /api/channels 为权威副本（API Key 落盘加密），本机 localStorage
 * 只是缓存：页面打开自动拉回，保存 / 删除自动同步。不向任何第三方上传。
 * ========================================================= */
(function (global) {
  'use strict';

  var CHANNEL_KEY = 'llm-channels-v1';
  var LAST_KEY = 'llm-last-channel-v1';
  /* 与「渠道监控」互通用的本机键：同步过的渠道、自动同步开关、监控 token */
  var MON_SYNCED_KEY = 'llm-monitor-synced-v1';
  var MON_AUTO_KEY = 'llm-monitor-autosync-v1';
  var MON_TOKEN_KEY = 'llm-monitor-token-v1';

  // 逻辑字段名 -> DOM id 映射（各页字段命名不同）
  var FIELD_MAP = {
    index: { url: 'apiUrl', apiKey: 'apiKey', model: 'modelName', maxTokens: 'maxTokens', temperature: 'temperature', extra: 'testPrompt' },
    chat: { url: 'url', apiKey: 'apiKey', model: 'model', maxTokens: 'maxTokens', temperature: 'temperature', extra: 'systemPrompt' },
    // 工具调用探测页：不涉及测试 Prompt，extra 留空即可（保存渠道时写 ''）
    tools: { url: 'apiUrl', apiKey: 'apiKey', model: 'modelName', maxTokens: 'maxTokens' },
    // 模型验真页：只需要地址 / Key / 模型名
    verify: { url: 'apiUrl', apiKey: 'apiKey', model: 'modelName' },
    // 并发压测页：字段命名与首页一致（prompt 也随渠道保存）
    concurrency: { url: 'apiUrl', apiKey: 'apiKey', model: 'modelName', maxTokens: 'maxTokens', temperature: 'temperature', extra: 'testPrompt' }
  };

  // 思考强度 -> 思考预算 tokens（用于 thinking_budget / budget_tokens）
  var EFFORT_BUDGET = { minimal: 1024, low: 2048, medium: 8192, high: 24576, xhigh: 49152 };

  var STYLE_OPTIONS = [
    ['auto', '自动识别（按地址 / 模型选厂商参数）'],
    ['aliyun', '阿里云百炼（enable_thinking + thinking_budget）'],
    ['deepseek', 'DeepSeek（thinking.type + reasoning_effort）'],
    ['openai', 'OpenAI（reasoning_effort）'],
    ['anthropic', 'Anthropic（thinking.budget_tokens）'],
    ['thinking', '通用 thinking.type（GLM / 豆包等）'],
    ['none', '不发送思考参数']
  ];

  var EFFORT_OPTIONS = [
    ['minimal', '极简（最快）'],
    ['low', '低'],
    ['medium', '中（默认）'],
    ['high', '高'],
    ['xhigh', '极高']
  ];

  var PROVIDER_LABELS = {
    aliyun: '阿里云百炼',
    deepseek: 'DeepSeek',
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    thinking: '通用 thinking.type',
    generic: '未识别厂商'
  };

  var STYLE_HINTS = {
    auto: '按 API 地址与模型名自动识别厂商，只下发该厂商支持的字段：阿里云 → enable_thinking + thinking_budget；DeepSeek → thinking.type + reasoning_effort；OpenAI → reasoning_effort。识别不准时可手动指定。',
    aliyun: 'enable_thinking=true + thinking_budget。百炼 qwen3.8 系列不允许同时带 reasoning_effort，本风格刻意不带；glm-5.3 / kimi-k3 这类始终思考的模型，关闭时不下发。',
    deepseek: 'thinking: { type: "enabled"/"disabled" } + reasoning_effort（DeepSeek 只认 low / high / max，档位会自动映射）。deepseek-chat / reasoner 是固定模式，不下发切换参数。',
    openai: '仅下发 reasoning_effort。o 系列 / gpt-5 无法真正关闭思考，关掉开关等于不改动参数。',
    anthropic: '下发 thinking: { type, budget_tokens }，供 Anthropic 兼容端点使用。',
    thinking: '只下发 thinking: { type: "enabled"/"disabled" }，适合 GLM、豆包，以及接受该字段的其他厂商 / 中转。',
    none: '完全不发送思考参数，渠道会按模型自身的默认行为执行（适合 DeepSeek-R1 这类必思考模型）。'
  };

  function $(id) { return document.getElementById(id); }

  /* ---------------------------------------------------------------
   * 思考参数构造（必须与 server.js 中的同名函数保持一致）
   * 各厂商字段不通用：只下发对方认的字段，避免 400。
   * 注意：百炼 qwen3.8 系列不允许 reasoning_effort 与 thinking_budget 并存。
   * --------------------------------------------------------------- */
  function isAliyunBailianHost(hostname) {
    var h = String(hostname || '').toLowerCase();
    return h === 'dashscope.aliyuncs.com'
      || h === 'dashscope-intl.aliyuncs.com'
      || /\.maas\.aliyuncs\.com$/.test(h);
  }

  /**
   * 取模型名的主版本号，用于替代写死的版本区间（glm-5.3 / kimi-k3 / gpt-6 这类）。
   * 厂商发新版时 `>= N` 天然命中，不需要跟着改代码。
   * ⚠️ 与 llm-endpoint.js 的 modelMajor 保持一致。
   */
  function modelMajor(model, prefix) {
    var m = String(model || '').toLowerCase();
    var hit = m.match(new RegExp('^' + prefix + '(\\d+)'));
    return hit ? Number(hit[1]) : null;
  }

  /** 「始终思考」的模型（关闭思考会被上游拒绝，只能不下发）—— 判定偏保守，宁可少发参数 */
  function isAlwaysThinkingModel(model) {
    var glm = modelMajor(model, 'glm-');
    if (glm != null && glm >= 5) return true;
    var kimi = modelMajor(model, 'kimi-k');
    if (kimi != null && kimi >= 3) return true;
    return false;
  }

  /** 厂商探测：地址优先，其次看模型名（中转站地址也能猜对大半场景） */
  function detectThinkingProvider(url, model) {
    var host = '';
    try { host = new URL(String(url || '')).hostname.toLowerCase(); } catch (e) { host = ''; }
    var m = String(model || '').toLowerCase();

    if (isAliyunBailianHost(host)) return 'aliyun';
    if (/(^|\.)deepseek\.com$/.test(host)) return 'deepseek';
    if (/(^|\.)anthropic\.com$/.test(host)) return 'anthropic';
    if (/(^|\.)openai\.com$/.test(host)) return 'openai';

    if (/^(qwen|qwq|qvq)/.test(m)) return 'aliyun';
    if (/^deepseek/.test(m)) return 'deepseek';
    if (/^claude/.test(m)) return 'anthropic';
    if (/^(gpt-|chatgpt|codex|o[1-9](-|$))/.test(m)) return 'openai';
    if (/^(glm|doubao|kimi)/.test(m)) return 'thinking';
    return 'generic';
  }

  function buildThinkingParams(input, url, model) {
    var t = input || {};
    var enabled = t.enabled === true || t.enabled === 'true';

    var style = String(t.style || 'auto');
    if (style === 'qwen') style = 'aliyun';              // 兼容旧配置
    if (style === 'auto') style = detectThinkingProvider(url, model);
    if (style === 'generic') style = 'openai';           // 兜底：reasoning_effort 最通用

    var effort = String(t.effort || 'medium');
    var custom = Number(t.budget);
    var budget = (Number.isFinite(custom) && custom > 0)
      ? Math.round(custom)
      : (EFFORT_BUDGET[effort] || EFFORT_BUDGET.medium);
    var m = String(model || '').toLowerCase();

    switch (style) {
      case 'none':
        return {};

      case 'aliyun': {
        if (!enabled) return isAlwaysThinkingModel(m) ? {} : { enable_thinking: false };
        return { enable_thinking: true, thinking_budget: budget };
      }

      case 'deepseek': {
        if (m === 'deepseek-chat' || m === 'deepseek-reasoner') return {};
        if (!enabled) return { thinking: { type: 'disabled' } };
        var dsEffort = (effort === 'minimal' || effort === 'low')
          ? 'low'
          : (effort === 'xhigh' ? 'max' : 'high');
        return { thinking: { type: 'enabled' }, reasoning_effort: dsEffort };
      }

      case 'openai': {
        if (!enabled) return {};
        var oe = effort === 'xhigh' ? 'high' : (EFFORT_BUDGET[effort] ? effort : 'medium');
        return { reasoning_effort: oe };
      }

      case 'anthropic':
        return enabled
          ? { thinking: { type: 'enabled', budget_tokens: budget } }
          : { thinking: { type: 'disabled' } };

      case 'thinking':
        return { thinking: { type: enabled ? 'enabled' : 'disabled' } };

      default:
        return {};
    }
  }

  /* ---------- localStorage 安全读写 ---------- */
  function safeParse(raw, fallback) {
    try { return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
  }

  function readChannels() {
    var list = safeParse(localStorage.getItem(CHANNEL_KEY), []);
    return Array.isArray(list) ? list.filter(function (c) { return c && c.url && c.model; }) : [];
  }

  function writeChannels(list) {
    try {
      localStorage.setItem(CHANNEL_KEY, JSON.stringify(list));
      return true;
    } catch (e) {
      toast('保存失败：浏览器 localStorage 不可用（隐私模式或空间已满）', 'err');
      return false;
    }
  }

  function getLastId() {
    try { return localStorage.getItem(LAST_KEY) || ''; } catch (e) { return ''; }
  }

  function setLastId(id) {
    try { localStorage.setItem(LAST_KEY, id || ''); } catch (e) { /* 忽略 */ }
  }

  function uid() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  /* ---------- 轻提示 ---------- */
  var toastTimer = null;
  function toast(msg, type) {
    var el = $('scToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'scToast';
      document.body.appendChild(el);
    }
    var base = 'sc-toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    el.className = base + ' show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = base; }, 2600);
  }

  /* ---------- 事件 ---------- */
  var listeners = [];
  function onEvent(fn) { if (typeof fn === 'function') listeners.push(fn); }
  function emit(type, payload) {
    listeners.forEach(function (fn) {
      try { fn(type, payload); } catch (e) { /* 单个监听器异常不影响其他 */ }
    });
  }

  /* ---------- 配置读写 ---------- */
  function readThinking() {
    var enabledEl = $('thinkingEnabled');
    var styleEl = $('thinkingStyle');
    var effortEl = $('thinkingEffort');
    var budgetEl = $('thinkingBudget');
    return {
      enabled: enabledEl ? !!enabledEl.checked : false,
      style: styleEl ? styleEl.value : 'auto',
      effort: effortEl ? effortEl.value : 'medium',
      budget: budgetEl ? budgetEl.value : ''
    };
  }

  function applyThinking(t) {
    t = t || {};
    if ($('thinkingEnabled')) $('thinkingEnabled').checked = !!t.enabled;
    if ($('thinkingStyle') && t.style) $('thinkingStyle').value = t.style;
    if ($('thinkingEffort') && t.effort) $('thinkingEffort').value = t.effort;
    if ($('thinkingBudget')) {
      $('thinkingBudget').value = (t.budget == null ? '' : t.budget);
      $('thinkingBudget').dataset.auto = t.budget ? '0' : '1';
    }
    updateThinkingUI();
  }

  function readConfig(page) {
    var map = FIELD_MAP[page] || FIELD_MAP.index;
    var cfg = {};
    Object.keys(map).forEach(function (k) {
      var el = $(map[k]);
      if (el) cfg[k] = el.value;
    });
    cfg.thinking = readThinking();
    var nameEl = $('channelName');
    cfg.name = nameEl ? nameEl.value.trim() : '';
    return cfg;
  }

  function applyConfig(page, cfg) {
    if (!cfg) return;
    var map = FIELD_MAP[page] || FIELD_MAP.index;
    Object.keys(map).forEach(function (k) {
      var el = $(map[k]);
      if (!el || cfg[k] == null) return;
      if (k === 'extra') {
        // extra 按页隔离存放，避免把聊天系统提示词串到测速 prompt 上
        var v = cfg.extras ? (cfg.extras[page] || '') : (cfg.extra || '');
        if (v !== '') el.value = v;
        return;
      }
      el.value = cfg[k];
    });
    applyThinking(cfg.thinking);
    if ($('channelName') && cfg.name) $('channelName').value = cfg.name;
  }

    function autoName(cfg) {
      // 默认直接用 API 地址作名称，控制在可读长度内
      var raw = String(cfg.url || '').trim();
      if (!raw) return '未命名渠道';
      try {
        var u = new URL(raw);
        var segs = (u.pathname || '').split('/').filter(Boolean);
        // 末段是通用端点名（chat/completions、v1 等）时丢弃，它们没有区分度
        while (segs.length && /^(chat|completions|v\d+|api|messages)$/i.test(segs[segs.length - 1])) {
          segs.pop();
        }
        // 最多保留两段，保证名称短且能区分不同中转站
        return u.host + (segs.length ? '/' + segs.slice(0, 2).join('/') : '');
      } catch (e) {
        return raw.length > 40 ? raw.slice(0, 40) + '…' : raw;
      }
    }

    /** 规范化 URL 用于渠道匹配：忽略 query/hash、尾部斜杠与 host 大小写 */
    function normalizeUrlForMatch(raw) {
      var text = String(raw || '').trim();
      var out = { raw: text, origin: '', host: '', path: '' };
      if (!text) return out;
      try {
        var u = new URL(text);
        var path = u.pathname.replace(/\/+$/, '');
        out.origin = String(u.origin || '').toLowerCase();
        out.host = String(u.hostname || '').toLowerCase();
        out.path = path;
        out.raw = out.origin + path;
      } catch (e) {
        out.raw = text.replace(/\/+$/, '').toLowerCase();
      }
      return out;
    }

    /**
     * 按 URL + 模型 + Key 匹配已保存渠道。
     * 优先级：完整地址+模型+Key → 完整地址+模型 → 同域名+模型 → 同域名唯一渠道。
     */
    function matchChannel(url, model, apiKey) {
      var target = normalizeUrlForMatch(url);
      var wantModel = String(model || '').trim();
      var wantKey = String(apiKey || '').trim();
      if (!target.raw || !wantModel) return null;

      var list = readChannels();
      function sameUrl(c) { return normalizeUrlForMatch(c.url).raw === target.raw; }
      function sameHost(c) {
        var h = normalizeUrlForMatch(c.url).host;
        return !!h && h === target.host;
      }
      function sameModel(c) { return String(c.model || '').trim() === wantModel; }

      var hit = list.filter(function (c) {
        return sameUrl(c) && sameModel(c) && (!wantKey || c.apiKey === wantKey);
      })[0];
      if (hit) return hit;

      hit = list.filter(function (c) { return sameUrl(c) && sameModel(c); })[0];
      if (hit) return hit;

      hit = list.filter(function (c) { return sameHost(c) && sameModel(c); })[0];
      if (hit) return hit;

      var sameHostList = list.filter(sameHost);
      return sameHostList.length === 1 ? sameHostList[0] : null;
    }

    /** 渠道展示信息：命中已保存渠道用渠道名，否则用 API 地址生成名称 */
    function resolveChannel(url, model, apiKey) {
      var c = matchChannel(url, model, apiKey);
      if (c) return { id: c.id, name: c.name, matched: true };
      return { id: '', name: autoName({ url: url }), matched: false };
    }

/* ---------- 渠道气泡 ---------- */
    function renderChannelBar(page) {
      var slot = $('channelBarSlot');
      if (!slot) return;
      slot.innerHTML =
        '<div class="chan-bar">' +
        '  <div class="chan-head">' +
        '    <span class="sc-label" style="margin:0">渠道（点气泡复用）</span>' +
        '    <button class="sc-btn" id="channelSave" title="把当前表单保存为一个渠道">+ 保存当前</button>' +
        '  </div>' +
        '  <div class="chan-bubbles" id="chanBubbles"></div>' +
        '  <div class="chan-row chan-edit">' +
        '    <input class="sc-input" id="channelName" placeholder="渠道名称（留空则自动取 API 地址）">' +
        '    <button class="sc-btn" id="channelOverwrite" title="用当前表单覆盖选中的气泡" disabled>覆盖选中</button>' +
        '  </div>' +
        '  <p class="sc-hint" id="channelHint">点气泡即可把该渠道的配置（含思考设置）载入表单；「×」删除。测试通过后可从底部一键存为新渠道。</p>' +
        '</div>' +
        '<div class="mon-sync" id="srvSync">' +
        '  <span class="mon-sync-label">服务器</span>' +
        '  <button class="mon-btn" id="srvPull" title="从服务器拉取渠道并合并到本页（换浏览器 / 清缓存后恢复）">从服务器拉取</button>' +
        '  <button class="mon-btn" id="srvPush" title="把本页全部渠道上传并覆盖服务器上的渠道">上传覆盖服务器</button>' +
        '  <span class="mon-sync-state" id="srvSyncState"></span>' +
        '</div>' +
        '<div class="mon-sync" id="monSync">' +
        '  <span class="mon-sync-label">渠道监控</span>' +
        '  <button class="mon-btn" id="monPushAll" title="把本页所有渠道（地址 / Key / 模型）加到渠道监控">全部上监控</button>' +
        '  <button class="mon-btn" id="monPull" title="从监控里挑选渠道导入本页（支持全选 / 反选）">从监控导入…</button>' +
        '  <label class="mon-auto" title="每次保存渠道时自动同步到监控"><input type="checkbox" id="monAuto"> 保存时自动上监控</label>' +
        '  <span class="mon-sync-state" id="monSyncState"></span>' +
        '</div>';
      injectMonitorStyle();
      setupChannelStrip();
      setupServerSync();
      setupMonitorSync(page);
    }

    /* ---------- 与渠道监控互通 ---------- */
    var monitorStyleDone = false;
    function injectMonitorStyle() {
      if (monitorStyleDone || $('monSyncStyle')) return;
      monitorStyleDone = true;
      var style = document.createElement('style');
      style.id = 'monSyncStyle';
      style.textContent = [
        '.mon-sync{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;font-size:.72rem;color:var(--text-muted,#94a3b8);line-height:1.4;}',
        '.mon-sync-label{font-weight:600;letter-spacing:.02em;color:var(--text-secondary,#cbd5e1);}',
        '.mon-btn{padding:4px 10px;border-radius:8px;border:1px solid var(--glass-border,rgba(255,255,255,.12));background:rgba(255,255,255,.04);color:var(--text-secondary,#cbd5e1);font-size:.72rem;font-family:inherit;cursor:pointer;transition:all .18s ease;white-space:nowrap;}',
        '.mon-btn:hover:not(:disabled){border-color:var(--accent,#6366f1);color:var(--text-primary,#f1f5f9);background:rgba(99,102,241,.12);}',
        '.mon-btn:disabled{opacity:.45;cursor:not-allowed;}',
        '.mon-auto{display:inline-flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap;}',
        '.mon-auto input{width:13px;height:13px;accent-color:var(--accent,#6366f1);cursor:pointer;}',
        '.mon-sync-state{margin-left:auto;opacity:.8;white-space:nowrap;}',
        '.chan-bubble.is-synced{box-shadow:inset 0 0 0 1px rgba(52,211,153,.35);}',
        '.chan-bubble.is-synced::after{content:"";position:absolute;top:-2px;right:-2px;width:6px;height:6px;border-radius:50%;background:#34d399;}'
      ].join('');
      document.head.appendChild(style);
    }

    function readJson(key, fallback) {
      try {
        var raw = localStorage.getItem(key);
        if (!raw) return fallback;
        var val = JSON.parse(raw);
        return val == null ? fallback : val;
      } catch (e) { return fallback; }
    }

    function writeJson(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; }
    }

    function monitorSyncedMap() {
      var map = readJson(MON_SYNCED_KEY, {});
      return map && typeof map === 'object' ? map : {};
    }

    function markMonitorSynced(list) {
      var map = monitorSyncedMap();
      var now = Date.now();
      list.forEach(function (c) { if (c && c.id) map[c.id] = now; });
      writeJson(MON_SYNCED_KEY, map);
    }

    function autoSyncOn() {
      try { return localStorage.getItem(MON_AUTO_KEY) !== '0'; } catch (e) { return true; }
    }

    function monitorToken() {
      try { return localStorage.getItem(MON_TOKEN_KEY) || ''; } catch (e) { return ''; }
    }

    function monitorErrorText(err) {
      var status = err && err.status;
      if (status === 401) return '监控设了 token：先用 /monitor.html?token=xxx 打开一次，令牌会自动记住';
      if (status === 404) return '服务端还没有同步接口，重启 node server.js 后再试';
      if (status === 503) return '监控模块未启用（需要 Node 22.5+ 的 node:sqlite）';
      return (err && err.message) || '未知错误';
    }

    function monitorRequest(path, opts) {
      opts = opts || {};
      var headers = {};
      if (opts.body) headers['Content-Type'] = 'application/json';
      var token = monitorToken();
      if (token) headers.Authorization = 'Bearer ' + token;
      return fetch('/api/monitor' + path, {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store'
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            var err = new Error((data && data.error) || ('HTTP ' + res.status));
            err.status = res.status;
            throw err;
          }
          return data;
        });
      });
    }

    /** 渠道身份键：与监控侧 normalizeEndpoint 的取向一致，至少要吸收尾斜杠、/v1 与端点后缀 */
    function channelUrlKey(raw) {
      var text = String(raw || '').trim();
      if (!text) return '';
      try {
        var u = new URL(text);
        var path = u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|completions|messages)$/i, '');
        if (path === '/v1') path = '';
        return (u.origin + path).toLowerCase();
      } catch (e) {
        return text.replace(/\/+$/, '').toLowerCase();
      }
    }

    function channelMatchKey(c) {
      return channelUrlKey(c && c.url) + '|' +
        String(c && c.model || '').trim() + '|' + String(c && c.apiKey || '');
    }

    /** 把外部渠道记录并入本机渠道表，返回真正新增的条数 */
    function mergeChannels(records) {
      var list = readChannels();
      var seen = {};
      list.forEach(function (c) { seen[channelMatchKey(c)] = 1; });
      var added = 0;
      var now = Date.now();
      var fresh = [];
      (records || []).forEach(function (r, i) {
        if (!r || !r.url || !r.model) return;
        var k = channelMatchKey(r);
        if (seen[k]) return;
        seen[k] = 1;
        var rec = {
          id: 'm' + (now + i).toString(36) + Math.random().toString(36).slice(2, 6),
          name: String(r.name || autoName(r)),
          url: String(r.url).trim(),
          apiKey: r.apiKey || '',
          model: String(r.model).trim(),
          maxTokens: r.maxTokens || '',
          temperature: r.temperature || '',
          extras: r.extras || {},
          thinking: r.thinking || { enabled: false, style: 'auto', effort: 'medium', budget: '' },
          createdAt: now,
          updatedAt: now
        };
        list.unshift(rec);
        fresh.push(rec);
        added++;
      });
      if (added) {
        writeChannels(list);
        // 从监控导入的也要进服务端仓库，否则换浏览器就又没了
        pushChannelsToServer(fresh);
      }
      return added;
    }

    function renderMonitorState() {
      var el = $('monSyncState');
      if (!el) return;
      var list = readChannels();
      if (!list.length) { el.textContent = ''; return; }
      var map = monitorSyncedMap();
      var n = list.filter(function (c) { return map[c.id]; }).length;
      el.textContent = n ? ('已同步 ' + n + ' / ' + list.length) : '未同步';
    }

    /* 自动同步时「私网被拦」只提示一次，否则每保存一个本地渠道就弹一次 */
    var monitorBlockedNotified = false;

    /**
     * 把渠道推到监控：/api/monitor/sync 会按「归一化地址 + Key」合并，重复调用不会产生副本。
     * opts.auto = true 时用于「保存后自动同步」：没新增就不打扰，旧服务端/未启用模块也不弹错。
     */
    function pushChannelsToMonitor(list, opts) {
      opts = opts || {};
      list = (list || []).filter(function (c) { return c && c.url && c.model; });
      if (!list.length) {
        toast('还没有可同步的渠道', 'err');
        return Promise.resolve(null);
      }
      var records = list.map(function (c) {
        return {
          name: c.name,
          url: c.url,
          apiKey: c.apiKey || '',
          model: c.model,
          maxTokens: Number(c.maxTokens) || 8
        };
      });
      return monitorRequest('/sync', { method: 'POST', body: { records: records } })
        .then(function (d) {
          markMonitorSynced(list);
          renderMonitorState();
          renderChannelBubbles();
          var parts = [];
          if (d.channels) parts.push('新渠道 ' + d.channels);
          if (d.targets) parts.push('新模型 ' + d.targets);
          if (d.updatedKeys) parts.push('补 Key ' + d.updatedKeys);
          if (d.skipped) parts.push('已存在 ' + d.skipped);
          var blocked = Array.isArray(d.blocked) ? d.blocked : [];
          if (blocked.length) parts.push('跳过 ' + blocked.length);
          var changed = !!(d.channels || d.targets || d.updatedKeys);
          if (changed || !opts.auto) {
            var msg = changed
              ? ('已同步到监控：' + parts.join(' / '))
              : '监控里已是最新，没有新增';
            if (!changed && d.skipped) msg += '（已存在 ' + d.skipped + ' 个）';
            if (blocked.length) msg += '（' + (blocked[0].reason || '地址不被允许') + '）';
            toast(msg, changed ? 'ok' : '');
          } else if (blocked.length && !monitorBlockedNotified) {
            monitorBlockedNotified = true;
            toast('有 ' + blocked.length + ' 个渠道没同步：' + (blocked[0].reason || '地址不被允许'), 'err');
          }
          return d;
        })
        .catch(function (err) {
          var status = err && err.status;
          // 自动同步时，模块没启用 / 服务端还是旧版本属于「环境未就绪」，不每次保存都弹错
          if (!opts.auto || status === 400 || status === 401) {
            toast('上监控失败：' + monitorErrorText(err), 'err');
          } else if (typeof console !== 'undefined') {
            console.warn('[monitor] 自动同步跳过：', monitorErrorText(err));
          }
          return null;
        });
    }

    function pushAllChannelsToMonitor() {
      var btn = $('monPushAll');
      if (btn) { btn.disabled = true; btn.textContent = '同步中…'; }
      var done = function () {
        if (btn) { btn.disabled = false; btn.textContent = '全部上监控'; }
      };
      return pushChannelsToMonitor(readChannels()).then(done, done);
    }

    /* ---------- 服务端渠道仓库（/api/channels）----------
     * 渠道配置的权威副本在服务器：打开页面自动拉回，保存 / 删除自动同步，
     * localStorage 退化为缓存，换浏览器 / 换机器不再丢渠道。
     * 接口按用户决策不鉴权，只在可信网络使用。 */
    var serverState = { total: null, at: 0 }; // null = 还没拉过

    function channelsRequest(path, opts) {
      opts = opts || {};
      var headers = {};
      if (opts.body) headers['Content-Type'] = 'application/json';
      return fetch('/api/channels' + (path || ''), {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store'
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            var err = new Error((data && data.error) || ('HTTP ' + res.status));
            err.status = res.status;
            throw err;
          }
          return data;
        });
      });
    }

    function channelsErrorText(err) {
      var status = err && err.status;
      if (status === 404) return '服务端还没有渠道接口，重启 node server.js 后再试';
      return (err && err.message) || '未知错误';
    }

    /** 服务端记录 → 本地记录（字段名一致，补齐缺省字段） */
    function fromServer(r) {
      return {
        id: r.id,
        name: r.name || autoName(r),
        url: String(r.url || '').trim(),
        apiKey: r.apiKey || '',
        model: String(r.model || '').trim(),
        maxTokens: r.maxTokens || '',
        temperature: r.temperature || '',
        extras: r.extras || {},
        thinking: r.thinking || { enabled: false, style: 'auto', effort: 'medium', budget: '' },
        createdAt: r.createdAt || Date.now(),
        updatedAt: r.updatedAt || r.createdAt || Date.now()
      };
    }

    /**
     * 把服务端记录并入本地渠道表：
     *   同 id         → updatedAt 新者胜
     *   同地址+模型+Key → 视为同一渠道，跳过
     *   其余          → 新增
     * 返回 { added, updated, skipped }
     */
    function mergeFromServer(records) {
      var list = readChannels();
      var byId = {};
      var byKey = {};
      list.forEach(function (c) { byId[c.id] = c; byKey[channelMatchKey(c)] = c; });
      var added = 0;
      var updated = 0;
      var skipped = 0;
      (records || []).forEach(function (r) {
        if (!r || !r.url || !r.model) { skipped++; return; }
        var rec = fromServer(r);
        var local = byId[rec.id];
        if (local) {
          if ((rec.updatedAt || 0) > (local.updatedAt || 0)) {
            for (var i = 0; i < list.length; i++) {
              if (list[i].id === local.id) { list[i] = rec; break; }
            }
            updated++;
          } else {
            skipped++;
          }
          return;
        }
        var k = channelMatchKey(rec);
        if (byKey[k]) { skipped++; return; }
        byKey[k] = rec;
        byId[rec.id] = rec;
        list.unshift(rec);
        added++;
      });
      if (added || updated) writeChannels(list);
      return { added: added, updated: updated, skipped: skipped };
    }

    function renderServerState() {
      var el = $('srvSyncState');
      if (!el) return;
      el.textContent = serverState.total == null
        ? ''
        : (serverState.total ? ('服务器 ' + serverState.total + ' 个渠道') : '服务器暂无渠道');
    }

    /** 把指定渠道推到服务端（合并，按 id 覆盖）。失败只记控制台，不打扰操作 */
    function pushChannelsToServer(list) {
      list = (list || []).filter(function (c) { return c && c.url && c.model; });
      if (!list.length) return Promise.resolve(null);
      return channelsRequest('', { method: 'POST', body: { records: list } })
        .then(function (d) {
          serverState.total = readChannels().length;
          renderServerState();
          return d;
        })
        .catch(function (err) {
          if (typeof console !== 'undefined') console.warn('[channels] 自动上传跳过：', channelsErrorText(err));
          return null;
        });
    }

    function deleteChannelOnServer(id) {
      if (!id) return Promise.resolve(null);
      return channelsRequest('/' + encodeURIComponent(id), { method: 'DELETE' })
        .then(function () { serverState.total = Math.max(0, (serverState.total || 0) - 1); renderServerState(); return true; })
        .catch(function () { return null; });
    }

    /**
     * 从服务端拉取：合并到本地，再把「本地有、服务端没有」的补推上去（双向同步）。
     * opts.auto = true 为页面打开时的静默拉取，只在真有变化时才提示。
     */
    function pullChannelsFromServer(opts) {
      opts = opts || {};
      var btn = $('srvPull');
      if (btn && !opts.auto) { btn.disabled = true; btn.textContent = '拉取中…'; }
      var done = function () {
        if (btn && !opts.auto) { btn.disabled = false; btn.textContent = '从服务器拉取'; }
      };
      return channelsRequest('')
        .then(function (d) {
          var remote = Array.isArray(d.records) ? d.records : [];
          var r = mergeFromServer(remote);
          serverState.total = remote.length;
          serverState.at = Date.now();
          renderServerState();
          renderChannelBubbles();
          syncOverwriteBtn();

          // 本地有、服务端没有的 → 补推上去
          var ids = {};
          var keys = {};
          remote.forEach(function (x) { ids[x.id] = 1; keys[channelMatchKey(x)] = 1; });
          var missing = readChannels().filter(function (c) { return !ids[c.id] && !keys[channelMatchKey(c)]; });
          var pushP = missing.length ? pushChannelsToServer(missing) : Promise.resolve(null);

          return pushP.then(function () {
            // 换浏览器 / 清过缓存：本地没有「上次用的渠道」，自动载入服务端最新一条
            if (opts.auto && !getLastId()) {
              var first = readChannels()[0];
              var cfg = readConfig(currentPage);
              if (first && !cfg.url && !cfg.model) {
                applyConfig(currentPage, first);
                setLastId(first.id);
                renderChannelBubbles();
                revealActiveChannel();
                emit('changed', first);
              }
            }
            if (!opts.auto) {
              var parts = [];
              if (r.added) parts.push('新增 ' + r.added);
              if (r.updated) parts.push('更新 ' + r.updated);
              if (missing.length) parts.push('上传本地 ' + missing.length);
              toast(parts.length ? '同步完成：' + parts.join(' / ') : '本地与服务器已一致', parts.length ? 'ok' : '');
            } else if (r.added || r.updated) {
              toast('已从服务器恢复 ' + (r.added + r.updated) + ' 个渠道', 'ok');
            }
            return r;
          });
        })
        .catch(function (err) {
          if (!opts.auto) toast('从服务器拉取失败：' + channelsErrorText(err), 'err');
          return null;
        })
        .then(function (r) { done(); return r; });
    }

    /** 手动：把本页全部渠道上传并覆盖服务器（服务器多出来的会被删） */
    function pushAllChannelsToServer() {
      var list = readChannels();
      if (!list.length) { toast('本页还没有可上传的渠道', 'err'); return Promise.resolve(null); }
      if (!confirm('把本页 ' + list.length + ' 个渠道上传并覆盖服务器？\n服务器上多出来的渠道会被删除。')) return Promise.resolve(null);
      var btn = $('srvPush');
      if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
      return channelsRequest('', { method: 'PUT', body: { records: list } })
        .then(function (d) {
          serverState.total = list.length;
          renderServerState();
          toast('已上传覆盖服务器：' + list.length + ' 个渠道', 'ok');
          return d;
        })
        .catch(function (err) {
          toast('上传失败：' + channelsErrorText(err), 'err');
          return null;
        })
        .then(function (d) {
          if (btn) { btn.disabled = false; btn.textContent = '上传覆盖服务器'; }
          return d;
        });
    }

    var serverPullStarted = false;
    function setupServerSync() {
      if (!$('srvSync')) return;
      if ($('srvPull')) $('srvPull').addEventListener('click', function () { pullChannelsFromServer({}); });
      if ($('srvPush')) $('srvPush').addEventListener('click', pushAllChannelsToServer);
      renderServerState();
      // 页面打开自动拉一次（每个页面只拉一次，避免切换时重复请求）
      if (!serverPullStarted) {
        serverPullStarted = true;
        pullChannelsFromServer({ auto: true });
      }
    }

    /* ---------- 通用渠道选择器（监控页与测速页共用） ---------- */
    var pickerStyleDone = false;
    function injectPickerStyle() {
      if (pickerStyleDone || document.getElementById('chPickerStyle')) return;
      pickerStyleDone = true;
      var style = document.createElement('style');
      style.id = 'chPickerStyle';
      style.textContent = [
        '.cp-mask{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(3,7,18,.66);}',
        '.cp-box{width:min(680px,100%);max-height:min(78vh,760px);display:flex;flex-direction:column;background:#0f172a;color:#e2e8f0;border:1px solid rgba(255,255,255,.14);border-radius:14px;box-shadow:0 24px 70px rgba(0,0,0,.55);font-size:.82rem;overflow:hidden;}',
        '.cp-head{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid rgba(255,255,255,.09);}',
        '.cp-head b{font-size:.92rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.cp-head .cp-sub{margin-left:auto;color:#94a3b8;font-size:.72rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.cp-x{flex-shrink:0;width:26px;height:26px;border-radius:8px;border:1px solid transparent;background:transparent;color:#94a3b8;font-size:1.1rem;line-height:1;cursor:pointer;font-family:inherit;}',
        '.cp-x:hover{background:rgba(255,255,255,.08);color:#f1f5f9;}',
        '.cp-tools{display:flex;align-items:center;gap:6px;padding:9px 16px;border-bottom:1px solid rgba(255,255,255,.06);flex-wrap:wrap;}',
        '.cp-search{margin-left:auto;width:210px;max-width:48%;padding:6px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.04);color:#e2e8f0;font-size:.76rem;font-family:inherit;}',
        '.cp-search:focus{outline:none;border-color:#6366f1;}',
        '.cp-list{flex:1;overflow:auto;padding:6px 10px 12px;}',
        '.cp-group{display:flex;align-items:center;gap:8px;padding:8px 6px 5px;color:#cbd5e1;font-size:.78rem;font-weight:600;position:sticky;top:0;background:#0f172a;z-index:1;}',
        '.cp-group span{font-weight:400;color:#64748b;font-size:.7rem;}',
        '.cp-row{display:flex;align-items:center;gap:9px;padding:6px 8px 6px 26px;border-radius:8px;cursor:pointer;min-width:0;}',
        '.cp-row:hover{background:rgba(255,255,255,.05);}',
        '.cp-row input,.cp-group input{width:14px;height:14px;accent-color:#6366f1;cursor:pointer;flex-shrink:0;}',
        '.cp-row .cp-model{font-family:Consolas,Menlo,monospace;font-size:.76rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
        '.cp-row .cp-url{margin-left:auto;color:#64748b;font-size:.68rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:46%;}',
        '.cp-row.is-existing{cursor:default;}',
        '.cp-row.is-existing .cp-model{color:#94a3b8;}',
        '.cp-tag{flex-shrink:0;padding:1px 6px;border-radius:999px;font-size:.64rem;color:#34d399;background:rgba(52,211,153,.12);border:1px solid rgba(52,211,153,.3);}',
        '.cp-empty{padding:26px 0;text-align:center;color:#64748b;}',
        '.cp-foot{display:flex;align-items:center;gap:10px;padding:11px 16px;border-top:1px solid rgba(255,255,255,.09);}',
        '.cp-count{color:#94a3b8;font-size:.74rem;}',
        '.cp-foot .sp{flex:1;}',
        '.cp-btn{padding:7px 14px;border-radius:9px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.05);color:#e2e8f0;font-size:.78rem;font-family:inherit;cursor:pointer;white-space:nowrap;}',
        '.cp-btn:hover:not(:disabled){border-color:#6366f1;background:rgba(99,102,241,.16);}',
        '.cp-btn.primary{background:#6366f1;border-color:#6366f1;color:#fff;}',
        '.cp-btn.primary:hover:not(:disabled){background:#4f46e5;}',
        '.cp-btn:disabled{opacity:.45;cursor:not-allowed;}'
      ].join('');
      document.head.appendChild(style);
    }

    function escHtml(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    function selectorValue(v) {
      var s = String(v == null ? '' : v);
      if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(s);
      return s.replace(/["\\]/g, '\\$&');
    }

    /**
     * 渠道选择器：全选 / 反选 / 清空 / 搜索，按渠道分组，已导入的置灰不可选。
     *
     * opts: { title, hint, items[{ key, group, label, url, existing }], preselected[], confirmText,
     *         existingLabel, onConfirm(keys) }
     */
    function openChannelPicker(opts) {
      opts = opts || {};
      var items = (Array.isArray(opts.items) ? opts.items : []).filter(function (it) { return it && it.key; });
      if (!items.length) return false;

      injectPickerStyle();
      var existingLabel = String(opts.existingLabel || '已在测速页');

      var selected = {};
      (opts.preselected || []).forEach(function (k) { if (k) selected[k] = 1; });
      var keyword = '';
      var groupOrder = [];
      var groups = {};
      items.forEach(function (it) {
        var g = String(it.group || '未命名渠道');
        if (!groups[g]) { groups[g] = []; groupOrder.push(g); }
        groups[g].push(it);
      });

      var mask = document.createElement('div');
      mask.className = 'cp-mask';
      mask.innerHTML =
        '<div class="cp-box" role="dialog" aria-modal="true" aria-label="' + escHtml(opts.title || '选择渠道') + '">' +
        '<div class="cp-head"><b>' + escHtml(opts.title || '选择渠道') + '</b>' +
        (opts.hint ? '<span class="cp-sub">' + escHtml(opts.hint) + '</span>' : '') +
        '<button type="button" class="cp-x" data-cp="close" aria-label="关闭">×</button></div>' +
        '<div class="cp-tools">' +
        '<button type="button" class="cp-btn" data-cp="all">全选</button>' +
        '<button type="button" class="cp-btn" data-cp="invert">反选</button>' +
        '<button type="button" class="cp-btn" data-cp="none">清空</button>' +
        '<input class="cp-search" type="search" placeholder="搜索渠道 / 模型" spellcheck="false" autocomplete="off">' +
        '</div>' +
        '<div class="cp-list"></div>' +
        '<div class="cp-foot"><span class="cp-count"></span><span class="sp"></span>' +
        '<button type="button" class="cp-btn" data-cp="cancel">取消</button>' +
        '<button type="button" class="cp-btn primary" data-cp="ok">' + escHtml(opts.confirmText || '导入所选') + '</button></div>' +
        '</div>';
      document.body.appendChild(mask);

      var prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      var listEl = mask.querySelector('.cp-list');
      var countEl = mask.querySelector('.cp-count');
      var okBtn = mask.querySelector('[data-cp="ok"]');
      var searchEl = mask.querySelector('.cp-search');

      function visibleItems() {
        if (!keyword) return items;
        var kw = keyword.toLowerCase();
        return items.filter(function (it) {
          return (String(it.group || '') + ' ' + String(it.label || '') + ' ' + String(it.url || ''))
            .toLowerCase().indexOf(kw) >= 0;
        });
      }

      function renderList() {
        var vis = visibleItems();
        if (!vis.length) {
          listEl.innerHTML = '<div class="cp-empty">没有匹配的渠道</div>';
          return;
        }
        var html = '';
        groupOrder.forEach(function (g) {
          var rows = vis.filter(function (it) { return String(it.group || '未命名渠道') === g; });
          if (!rows.length) return;
          var pickable = rows.filter(function (it) { return !it.existing; });
          var checked = pickable.filter(function (it) { return selected[it.key]; }).length;
          var extra = rows.length - pickable.length;
          html += '<label class="cp-group"><input type="checkbox" data-cp-group="' + escHtml(g) + '"' +
            (pickable.length && checked === pickable.length ? ' checked' : '') +
            (pickable.length ? '' : ' disabled') + '>' +
            escHtml(g) + '<span>' + rows.length + ' 个模型' +
            (extra ? ' · ' + extra + ' 个' + existingLabel : '') + '</span></label>';
          rows.forEach(function (it) {
            html += '<label class="cp-row' + (it.existing ? ' is-existing' : '') + '">' +
              '<input type="checkbox" data-cp-key="' + escHtml(it.key) + '" data-cp-of="' + escHtml(g) + '"' +
              (selected[it.key] ? ' checked' : '') + (it.existing ? ' disabled' : '') + '>' +
              '<span class="cp-model">' + escHtml(it.label || '') + '</span>' +
              (it.existing ? '<span class="cp-tag">' + escHtml(existingLabel) + '</span>' : '') +
              (it.url ? '<span class="cp-url" title="' + escHtml(it.url) + '">' + escHtml(it.url) + '</span>' : '') +
              '</label>';
          });
        });
        listEl.innerHTML = html || '<div class="cp-empty">没有匹配的渠道</div>';
        syncGroupBoxes();
      }

      function rowsOfGroup(g) {
        return listEl.querySelectorAll('.cp-row input[data-cp-of="' + selectorValue(g) + '"]:not(:disabled)');
      }

      function syncGroupBoxes() {
        listEl.querySelectorAll('[data-cp-group]').forEach(function (box) {
          var inputs = rowsOfGroup(box.getAttribute('data-cp-group'));
          var total = inputs.length;
          var on = 0;
          inputs.forEach(function (i) { if (i.checked) on++; });
          box.checked = total > 0 && on === total;
          box.indeterminate = on > 0 && on < total;
        });
      }

      function refreshCount() {
        var keys = Object.keys(selected);
        var gset = {};
        keys.forEach(function (k) {
          for (var i = 0; i < items.length; i++) {
            if (items[i].key === k) { gset[String(items[i].group || '')] = 1; break; }
          }
        });
        countEl.textContent = '已选 ' + keys.length + ' 个模型 · ' + Object.keys(gset).length + ' 个渠道';
        okBtn.disabled = !keys.length;
      }

      function close() {
        document.removeEventListener('keydown', onKey);
        document.body.style.overflow = prevOverflow;
        if (mask.parentNode) mask.parentNode.removeChild(mask);
      }

      function onKey(e) { if (e.key === 'Escape') close(); }
      document.addEventListener('keydown', onKey);

      mask.addEventListener('click', function (e) {
        if (e.target === mask) return close();
        var btn = e.target.closest ? e.target.closest('[data-cp]') : null;
        if (!btn) return;
        var act = btn.getAttribute('data-cp');
        if (act === 'close' || act === 'cancel') return close();
        if (act === 'ok') {
          var keys = Object.keys(selected);
          if (!keys.length) return;
          close();
          if (typeof opts.onConfirm === 'function') opts.onConfirm(keys);
          return;
        }
        if (act === 'all') {
          visibleItems().forEach(function (it) { if (!it.existing) selected[it.key] = 1; });
        } else if (act === 'none') {
          visibleItems().forEach(function (it) { delete selected[it.key]; });
        } else if (act === 'invert') {
          visibleItems().forEach(function (it) {
            if (it.existing) return;
            if (selected[it.key]) delete selected[it.key];
            else selected[it.key] = 1;
          });
        }
        renderList();
        refreshCount();
      });

      listEl.addEventListener('change', function (e) {
        var el = e.target;
        if (!el || !el.hasAttribute) return;
        if (el.hasAttribute('data-cp-key')) {
          var key = el.getAttribute('data-cp-key');
          if (el.checked) selected[key] = 1; else delete selected[key];
          refreshCount();
          syncGroupBoxes();
          return;
        }
        if (el.hasAttribute('data-cp-group')) {
          var g = el.getAttribute('data-cp-group');
          rowsOfGroup(g).forEach(function (input) {
            input.checked = el.checked;
            var k = input.getAttribute('data-cp-key');
            if (el.checked) selected[k] = 1; else delete selected[k];
          });
          refreshCount();
          syncGroupBoxes();
        }
      });

      if (searchEl) {
        searchEl.addEventListener('input', function () {
          keyword = searchEl.value.trim();
          renderList();
          refreshCount();
        });
      }

      renderList();
      refreshCount();
      if (searchEl) searchEl.focus();
      return true;
    }

    /** 从监控把渠道拉回来：一条模型一条记录，结构与测速页自己的渠道一致 */
    function pullChannelsFromMonitor() {
      var btn = $('monPull');
      if (btn) { btn.disabled = true; btn.textContent = '拉取中…'; }
      var done = function () {
        if (btn) { btn.disabled = false; btn.textContent = '从监控导入…'; }
      };
      return monitorRequest('/export')
        .then(function (d) {
          var chans = (d && d.channels) || [];
          var records = [];
          chans.forEach(function (c) {
            (c.targets || []).forEach(function (t) {
              if (!t || !t.model) return;
              records.push({
                name: c.name,
                url: c.baseUrl,
                apiKey: c.apiKey || '',
                model: t.model,
                maxTokens: t.maxTokens ? String(t.maxTokens) : '',
                temperature: '',
                thinking: { enabled: false, style: 'auto', effort: 'medium', budget: '' },
                extras: {}
              });
            });
          });
          if (!records.length) {
            toast('监控里还没有渠道', 'err');
            done();
            return 0;
          }

          var exist = {};
          readChannels().forEach(function (c) { exist[channelMatchKey(c)] = 1; });
          var pickItems = records.map(function (r, i) {
            return {
              key: 'r' + i,
              group: r.name,
              label: r.model,
              url: r.url,
              existing: !!exist[channelMatchKey(r)],
              record: r
            };
          });

          done();
          openChannelPicker({
            title: '从监控导入到本页',
            hint: chans.length + ' 个渠道 / ' + records.length + ' 个模型',
            items: pickItems,
            confirmText: '导入所选',
            onConfirm: function (keys) {
              var set = {};
              keys.forEach(function (k) { set[k] = 1; });
              var picked = pickItems.filter(function (it) { return set[it.key]; })
                .map(function (it) { return it.record; });
              var added = mergeChannels(picked);
              if (added) {
                // 从监控拉回来的渠道天然已经「在监控里」，标绿点，避免状态栏显示未同步
                var km = {};
                picked.forEach(function (r) { km[channelMatchKey(r)] = 1; });
                markMonitorSynced(readChannels().filter(function (c) { return km[channelMatchKey(c)]; }));
                renderMonitorState();
              }
              renderChannelBubbles();
              if (added) toast('已从监控导入 ' + added + ' 个渠道', 'ok');
              else toast('选中的渠道本页都已经有了', '');
            }
          });
          return 0;
        })
        .catch(function (err) {
          toast('从监控导入失败：' + monitorErrorText(err), 'err');
          done();
          return 0;
        });
    }

    function setupMonitorSync(page) {
      if (!$('monSync')) return;
      var auto = $('monAuto');
      if (auto) {
        auto.checked = autoSyncOn();
        auto.addEventListener('change', function () {
          try { localStorage.setItem(MON_AUTO_KEY, auto.checked ? '1' : '0'); } catch (e) { /* 忽略 */ }
          toast(auto.checked
            ? '以后保存渠道会自动同步到监控'
            : '已关闭自动上监控，仍可手动点「全部上监控」');
        });
      }
      if ($('monPushAll')) $('monPushAll').addEventListener('click', pushAllChannelsToMonitor);
      if ($('monPull')) $('monPull').addEventListener('click', pullChannelsFromMonitor);
      renderMonitorState();
    }

    /* ---------- 渠道条：按住拖动 / 滚轮横向滚动 ---------- */
    var stripBound = null;   // 已绑定事件的渠道条 DOM
    var stripRefresh = null; // 渲染后重新计算是否可滚

    function setupChannelStrip() {
      var box = $('chanBubbles');
      if (!box || stripBound === box) return;
      stripBound = box;

      var drag = null;
      var suppressClick = false;

      function maxScrollX() { return Math.max(0, box.scrollWidth - box.clientWidth); }
      function maxScrollY() { return Math.max(0, box.scrollHeight - box.clientHeight); }
      function canScroll() { return maxScrollX() > 2 || maxScrollY() > 2; }

      function updateStrip() {
        var on = maxScrollX() > 2 || maxScrollY() > 2;
        box.classList.toggle('is-scrollable', on);
        box.classList.toggle('is-dragging', !!(drag && drag.moved));
      }

      stripRefresh = function () {
        // 气泡刚插入时尺寸还没稳定，下一帧再量
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(updateStrip);
        else updateStrip();
      };

      box.addEventListener('scroll', updateStrip, { passive: true });

      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(updateStrip).observe(box);
      } else {
        window.addEventListener('resize', updateStrip);
      }

      // 横向布局时：上下滚轮 -> 横向滚动；纵向布局交给系统原生滚动
      box.addEventListener('wheel', function (e) {
        var maxX = maxScrollX();
        if (e.ctrlKey || maxX <= 2) return; // Ctrl+滚轮留给缩放
        var delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        if (!delta) return;
        if ((delta < 0 && box.scrollLeft <= 0) || (delta > 0 && box.scrollLeft >= maxX - 1)) return;
        e.preventDefault();
        box.scrollLeft = Math.max(0, Math.min(maxX, box.scrollLeft + delta));
        updateStrip();
      }, { passive: false });

      // 鼠标 / 触控笔按住拖动；触摸保留系统惯性滚动
      box.addEventListener('pointerdown', function (e) {
        if (!canScroll()) return;
        if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        drag = {
          id: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startLeft: box.scrollLeft,
          startTop: box.scrollTop,
          moved: false
        };
      });

      window.addEventListener('pointermove', function (e) {
        if (!drag || e.pointerId !== drag.id) return;
        // 鼠标/笔已经松开（可能在窗口外松手，没收到 pointerup）：结束拖动
        if (e.pointerType !== 'touch' && !e.buttons) { endDrag(e); return; }
        var dx = e.clientX - drag.startX;
        var dy = e.clientY - drag.startY;
        if (!drag.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        if (!drag.moved) {
          drag.moved = true;
          try { box.setPointerCapture(drag.id); } catch (err) { /* 忽略 */ }
        }
        e.preventDefault();
        box.scrollLeft = drag.startLeft - dx;
        box.scrollTop = drag.startTop - dy;
        updateStrip();
      });

      function endDrag(e) {
        var active = drag;
        if (!active || (e && e.pointerId !== active.id)) return;
        drag = null;
        if (active.moved) {
          suppressClick = true;
          setTimeout(function () { suppressClick = false; }, 0);
        }
        try { box.releasePointerCapture(active.id); } catch (err) { /* 忽略 */ }
        updateStrip();
      }

      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
      window.addEventListener('blur', function () { if (drag) endDrag(null); });
      box.addEventListener('lostpointercapture', endDrag);

      // 拖动结束后紧跟的 click 吞掉，避免误触载入渠道
      box.addEventListener('click', function (e) {
        if (!suppressClick) return;
        suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
      }, true);

      box.addEventListener('dragstart', function (e) { e.preventDefault(); });

      stripRefresh();
    }

    /** 当前页面标识（index / chat），供气泡点击回调使用 */
    var currentPage = null;

    /** 渲染渠道气泡列表 */
    function renderChannelBubbles() {
      var box = $('chanBubbles');
      if (!box) return;
      var list = readChannels();
      // 重绘前记住滚动位置：点击渠道会触发重绘，否则条会突然跳回最左边
      var keepLeft = box.scrollLeft;
      var keepTop = box.scrollTop;
      // 清空旧气泡：优先用 replaceChildren（真实浏览器），回退 innerHTML。
      // 注意：不能写 `box.children = []` —— children 是只读访问器，
      // 严格模式下赋值会抛 TypeError，直接中断整个 init()。
      if (typeof box.replaceChildren === 'function') box.replaceChildren();
      else box.innerHTML = '';

      if (!list.length) {
        var empty = document.createElement('span');
        empty.className = 'chan-empty';
        empty.textContent = '还没有保存的渠道 —— 填好配置后点「+ 保存当前」';
        box.appendChild(empty);
        box.scrollLeft = 0;
        box.scrollTop = 0;
        if (stripRefresh) stripRefresh();
        return;
      }

      var activeId = getLastId();
      var syncedMap = monitorSyncedMap();
      list.forEach(function (c) {
        var bubble = document.createElement('button');
        bubble.className = 'chan-bubble' + (c.id === activeId ? ' active' : '');
        if (syncedMap[c.id]) bubble.classList.add('is-synced');
        bubble.title = c.url + '\n模型：' + (c.model || '-') +
          '\n思考：' + ((c.thinking && c.thinking.enabled) ? '开' : '关') +
          (syncedMap[c.id] ? '\n已同步到渠道监控' : '\n未同步到渠道监控');
        bubble.setAttribute('data-id', c.id);

        var label = document.createElement('span');
        label.className = 'chan-name';
        label.textContent = c.name; // textContent 天然防注入
        bubble.appendChild(label);

        var tag = document.createElement('span');
        tag.className = 'chan-model';
        tag.textContent = c.model || '';
        bubble.appendChild(tag);

        // 删除角标（阻止冒泡，避免点删除时误触载入）
        var del = document.createElement('span');
        del.className = 'chan-del';
        del.textContent = '×';
        del.title = '删除该渠道';
        del.addEventListener('click', function (e) {
          e.stopPropagation();
          deleteChannel(c.id);
        });
        bubble.appendChild(del);

        bubble.addEventListener('click', function () {
          applyChannel(c.id, currentPage);
        });

        box.appendChild(bubble);
      });

      box.scrollLeft = keepLeft;
      box.scrollTop = keepTop;
      if (stripRefresh) stripRefresh();
    }

    /** 把当前选中气泡带回可视区（保存/程序化切换后用） */
    function revealActiveChannel() {
      var box = $('chanBubbles');
      if (!box) return;
      var active = box.querySelector('.chan-bubble.active');
      if (!active) return;
      var ar = active.getBoundingClientRect();
      var br = box.getBoundingClientRect();
      var padX = 12;
      var padY = 2;
      var dx = 0;
      var dy = 0;
      if (ar.left < br.left + padX) dx = ar.left - (br.left + padX);
      else if (ar.right > br.right - padX) dx = ar.right - (br.right - padX);
      if (ar.top < br.top + padY) dy = ar.top - (br.top + padY);
      else if (ar.bottom > br.bottom - padY) dy = ar.bottom - (br.bottom - padY);
      box.scrollLeft += dx;
      box.scrollTop += dy;
      if (stripRefresh) stripRefresh();
    }

    function findChannel(id) {
      return readChannels().filter(function (c) { return c.id === id; })[0] || null;
    }

    function deleteChannel(id) {
      var c = findChannel(id);
      if (!c) return;
      if (!confirm('确定删除渠道「' + c.name + '」？此操作不可恢复。')) return;
      writeChannels(readChannels().filter(function (x) { return x.id !== id; }));
      if (getLastId() === id) setLastId('');
      renderChannelBubbles();
      syncOverwriteBtn();
      toast('已删除渠道：' + c.name);
      emit('changed', null);
      // 服务端同步删除，否则下次拉取又会被恢复回来
      deleteChannelOnServer(id);
    }

    /** 载入指定渠道到表单 */
    function applyChannel(id, page) {
      var c = findChannel(id);
      if (!c) {
        toast('渠道不存在或已删除', 'err');
        return null;
      }
      applyConfig(page, c);
      setLastId(id);
      renderChannelBubbles();
      revealActiveChannel();
      syncOverwriteBtn();
      toast('已载入：' + c.name, 'ok');
      emit('changed', c);
      return c;
    }

    /** 「覆盖选中」按钮的可用状态：仅在填了渠道名时才允许新建覆盖 */
    function syncOverwriteBtn() {
      var btn = $('channelOverwrite');
      var input = $('channelName');
      if (!btn) return;
      btn.disabled = !(input && input.value.trim());
    }

    function saveChannel(page, opts) {
      opts = opts || {};
      var cfg = readConfig(page);
      if (!cfg.url || !cfg.model) {
        toast('请先填写 API 地址与模型名称再保存渠道', 'err');
        return null;
      }
      // 名称优先级：显式传入 > 输入框 > 自动取 API 地址
      var name = String(opts.name || cfg.name || autoName(cfg)).trim();
      if (!name) name = autoName(cfg);

      var list = readChannels();
      var existing = opts.overwrite
        ? findChannel(opts.overwrite)
        : list.filter(function (c) { return c.name === name; })[0];

      var now = Date.now();
      var extras = Object.assign({}, (existing && existing.extras) || {});
      extras[page] = cfg.extra || '';

      var record = {
        id: existing ? existing.id : uid(),
        name: name,
        url: String(cfg.url).trim(),
        apiKey: cfg.apiKey || '',
        model: String(cfg.model).trim(),
        maxTokens: cfg.maxTokens || '',
        temperature: cfg.temperature || '',
        extras: extras,
        thinking: cfg.thinking,
        createdAt: existing ? (existing.createdAt || now) : now,
        updatedAt: now
      };

      if (existing) {
        var idx = list.findIndex(function (c) { return c.id === existing.id; });
        list[idx] = record;
      } else {
        list.unshift(record);
      }

      if (!writeChannels(list)) return null;

      setLastId(record.id);
      renderChannelBubbles();
      revealActiveChannel();
      // 保存后清空名称输入框：否则下一次保存会复用旧名字，名称就越积越长
      if ($('channelName')) $('channelName').value = '';
      syncOverwriteBtn();
      var row = $('saveAfterTestRow');
      if (row) row.style.display = 'none';

      toast(existing ? ('已更新：' + record.name) : ('已保存：' + record.name), 'ok');
      emit('saved', record);
      // 服务端是权威副本：保存即上传，换浏览器 / 清缓存都能拉回来
      pushChannelsToServer([record]);
      // 默认开启「保存时自动上监控」；关掉开关时接口根本不会发
      if (autoSyncOn()) pushChannelsToMonitor([record], { auto: true });
      return record;
    }

  /* ---------- 思考控制 ---------- */
  /** 取当前表单里的地址与模型（两页字段名不同） */
  function currentTarget() {
    var urlEl = $('apiUrl') || $('url');
    var modelEl = $('modelName') || $('model');
    return {
      url: urlEl ? urlEl.value : '',
      model: modelEl ? modelEl.value : ''
    };
  }

  function renderThinkingBar() {
    var slot = $('thinkingSlot');
    if (!slot) return;
    var styleOpts = STYLE_OPTIONS.map(function (o) {
      return '<option value="' + o[0] + '">' + o[1] + '</option>';
    }).join('');
    var effortOpts = EFFORT_OPTIONS.map(function (o) {
      return '<option value="' + o[0] + '">' + o[1] + '</option>';
    }).join('');

    slot.innerHTML =
      '<div class="sc-field-block">' +
      '  <div class="sc-label">思考控制（推理模型）</div>' +
      '  <div class="think-grid">' +
      '    <div class="sc-field">' +
      '      <label class="switch"><input type="checkbox" id="thinkingEnabled"><span>开启思考</span></label>' +
      '    </div>' +
      '    <div class="sc-field">' +
      '      <label class="sc-label" for="thinkingStyle">参数风格</label>' +
      '      <select class="sc-select" id="thinkingStyle">' + styleOpts + '</select>' +
      '    </div>' +
      '    <div class="sc-field">' +
      '      <label class="sc-label" for="thinkingEffort">思考强度</label>' +
      '      <select class="sc-select" id="thinkingEffort">' + effortOpts + '</select>' +
      '    </div>' +
      '    <div class="sc-field">' +
      '      <label class="sc-label" for="thinkingBudget">思考预算 tokens</label>' +
      '      <input class="sc-input" id="thinkingBudget" type="number" min="0" step="256" placeholder="留空 = 按强度自动">' +
      '    </div>' +
      '  </div>' +
      '  <div class="sc-code" id="thinkingPreview"></div>' +
      '  <p class="sc-hint" id="thinkingHint"></p>' +
      '</div>';

    $('thinkingStyle').value = 'auto';
    $('thinkingEffort').value = 'medium';
    $('thinkingBudget').dataset.auto = '1';

    function changed() { updateThinkingUI(); emit('config', null); }

    $('thinkingEnabled').addEventListener('change', changed);
    $('thinkingStyle').addEventListener('change', changed);
    $('thinkingEffort').addEventListener('change', function () {
      var b = $('thinkingBudget');
      if (b.dataset.auto === '1') b.value = EFFORT_BUDGET[$('thinkingEffort').value] || '';
      changed();
    });
    $('thinkingBudget').addEventListener('input', function () {
      this.dataset.auto = '0';
      changed();
    });

    // 地址 / 模型变化会影响自动识别的厂商，实时刷新预览
    ['apiUrl', 'url', 'modelName', 'model'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.addEventListener('input', updateThinkingUI);
      el.addEventListener('change', updateThinkingUI);
    });

    updateThinkingUI();
  }

  function updateThinkingUI() {
    var preview = $('thinkingPreview');
    var hint = $('thinkingHint');
    var rawStyle = ($('thinkingStyle') || {}).value || 'auto';
    var target = currentTarget();
    var params = buildThinkingParams(readThinking(), target.url, target.model);
    var keys = Object.keys(params);

    // 自动模式把识别结果显式说出来，避免「以为开了思考其实一个参数都没发」
    var detected = rawStyle === 'auto'
      ? detectThinkingProvider(target.url, target.model)
      : (rawStyle === 'qwen' ? 'aliyun' : rawStyle);
    var label = PROVIDER_LABELS[detected] || detected;
    var head = rawStyle === 'auto' ? ('识别为 ' + label + ' · ') : '';

    if (preview) {
      preview.textContent = head + (keys.length
        ? '本次实际下发：' + JSON.stringify(params)
        : '本次不下发任何思考参数');
      preview.classList.toggle('active', keys.length > 0);
    }
    if (hint) hint.textContent = STYLE_HINTS[rawStyle] || '';
  }

  /* ---------- 测试通过后的「保存为渠道」 ---------- */
  function renderSaveRow(page) {
    var slot = $('saveSlot');
    if (!slot) return;
    slot.innerHTML =
      '<div class="save-row" id="saveAfterTestRow">' +
      '  <input class="sc-input" id="saveAfterTestName" placeholder="渠道名称（留空自动取 API 地址）">' +
      '  <button class="sc-btn accent" id="saveAfterTestBtn">✅ 保存为渠道</button>' +
      '  <span class="sc-hint" id="saveAfterTestHint"></span>' +
      '</div>';

    $('saveAfterTestBtn').addEventListener('click', function () {
      var nameEl = $('saveAfterTestName');
      saveChannel(page, { name: nameEl ? nameEl.value.trim() : '' });
    });
  }

  function markPassed(page, msg) {
    var row = $('saveAfterTestRow');
    if (!row) return;
    var cfg = readConfig(page);
    var nameEl = $('saveAfterTestName');
    // 留空即可：saveChannel 会自动取 API 地址作为名称
    if (nameEl) nameEl.placeholder = '留空则自动取 API 地址，如 api.deepseek.com';
    var hint = $('saveAfterTestHint');
    if (hint) hint.textContent = msg || '本次请求已成功返回，可存为渠道供下次直接测试';
    row.style.display = 'flex';
  }

  /* ---------- 初始化 ---------- */
  function init(page, opts) {
    opts = opts || {};
    currentPage = page;
    renderChannelBar(page);
    renderThinkingBar();
    renderSaveRow(page);

    // 页面自己的本地配置恢复钩子（在思考控件已渲染、渠道套用之前执行）
    if (typeof opts.restore === 'function') {
      try { opts.restore(); } catch (e) { /* 恢复失败不阻断初始化 */ }
    }

    if ($('channelSave')) $('channelSave').addEventListener('click', function () { saveChannel(page, {}); });
    if ($('channelOverwrite')) $('channelOverwrite').addEventListener('click', function () {
      var name = $('channelName') ? $('channelName').value.trim() : '';
      if (!name) {
        toast('先在上方填一个渠道名，再点覆盖', 'err');
        return;
      }
      saveChannel(page, { name: name });
    });
    if ($('channelName')) {
      $('channelName').addEventListener('input', syncOverwriteBtn);
      // 回车即保存，省得再点按钮
      $('channelName').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); saveChannel(page, {}); }
      });
    }

    if (opts.onEvent) onEvent(opts.onEvent);

    renderChannelBubbles();

    // 自动载入上次使用的渠道
    var lastId = getLastId();
    if (lastId && findChannel(lastId)) {
      var last = findChannel(lastId);
      applyConfig(page, last);
      renderChannelBubbles();
      var hint = $('channelHint');
      if (hint) {
        hint.textContent = '已自动载入上次使用的渠道：' + last.name +
          '。想手填就直接改表单，改完点「+ 保存当前」存成新渠道。';
      }
      emit('changed', last);
    }

    return {
      page: page,
      markPassed: function (msg) { markPassed(page, msg); },
      save: function (name) { return saveChannel(page, { name: name }); },
      refreshBubbles: renderChannelBubbles,
      readConfig: function () { return readConfig(page); },
      applyConfig: function (cfg) { applyConfig(page, cfg); },
      toast: toast
    };
  }

  global.LLMCommon = {
    init: init,
    onEvent: onEvent,
    readChannels: readChannels,
    writeChannels: writeChannels,
    mergeChannels: mergeChannels,
    saveChannel: saveChannel,
    applyChannel: applyChannel,
    deleteChannel: deleteChannel,
    refreshBubbles: renderChannelBubbles,
    pushChannelsToMonitor: pushChannelsToMonitor,
    pullChannelsFromMonitor: pullChannelsFromMonitor,
    openChannelPicker: openChannelPicker,
    monitorRequest: monitorRequest,
    readConfig: readConfig,
    applyConfig: applyConfig,
    readThinking: readThinking,
    applyThinking: applyThinking,
    updateThinkingUI: updateThinkingUI,
    buildThinkingParams: buildThinkingParams,
    detectThinkingProvider: detectThinkingProvider,
    autoName: autoName,
    normalizeUrlForMatch: normalizeUrlForMatch,
    matchChannel: matchChannel,
    resolveChannel: resolveChannel,
    markPassed: markPassed,
    toast: toast,
    EFFORT_BUDGET: EFFORT_BUDGET,
    FIELD_MAP: FIELD_MAP
  };
})(window);