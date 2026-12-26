/* ==========================================================================
 * 伴侣选型 v1 前端（独立初始化；不调用旧 eval.js 的 startRun / openRun）
 *
 * ── 稳定测试钩子（E2E 契约，除非计划变更不要改名/挪语义）────────────────────
 * 模式切换（在 #companionRoot 之外、.container 内）：
 *   #ceModeSwitch
 *   [data-ce-mode="companion"] / [data-ce-mode="classic"]  —— 仅这两个切换按钮带该属性
 *     激活态：class="is-active" + aria-pressed="true"；经典按钮初始为激活态
 *   #ceModeReason                 —— 新版不可用/超时/请求失败时的简短原因（切到经典时显示）
 *   #companionRoot                —— 新版根节点（初始 hidden）；切经典时 hidden
 *   html[data-ce-active-mode="companion|classic"] —— 供 CSS 做互斥兜底
 *   经典区（保持原样）：#tabs、#tab-run、#tab-result、#tab-human、#tab-calib
 *
 * 内部视图：
 *   [data-ce-view="config|review|report|history"] —— 仅内部导航按钮（subnav），点击切换视图
 *   视图容器：#ceConfigView、#ceReview、#ceReport、#ceHistory（同一时间仅一个可见）
 *   初始视图 = config；报告只在揭榜后打开。
 *
 * 配置（#ceConfigView）：
 *   #ceInProgress                 —— 进行中/待盲评历史概览（[data-ce-inprogress-run] 条目）
 *   #ceReferenceSelect            —— 参照的渠道 <select>（value="" 手动；否则为渠道下标）
 *     [data-ce-reference-row]     —— 参照行；字段：[data-ce-field="label|url|model|apiKey|priceInput|priceOutput|currency"]
 *   #ceCandidateList / [data-ce-candidate-row] / #ceAddCandidate
 *     候选行字段同上；移除按钮 [data-ce-remove-candidate]；别名 m1..m3
 *   #ceJudgeMode                  —— <select>，值 none|judge
 *   #ceJudgeChannel / #ceJudgeFields —— 裁判渠道 <select> / 字段容器（仅 judge 模式出现）
 *     裁判字段：label|url|model|apiKey|priceInput|priceOutput|currency
 *   #cePriority                   —— <select> im|rp|split
 *   #ceRunMode                    —— <select> screen|full
 *   #ceReviewLimit                —— <select> 0..6
 *   #ceFinalist                   —— <select> auto|m1|m2|m3（无裁判 + 3–4 模型 + full 时不可为 auto）
 *   #ceAdvanced (details，默认折叠) 内含 #ceTemperature (number 0–2) 与 #ceSettingsMaxTokens (number 120–2000)
 *   #ceEstimate                   —— 估算面板；data-ce-estimate-state="loading|ready|error|incomplete|idle"
 *   #ceEstimateCalls              —— 调用数（生成/裁判/自检/合计）；data-ce-max-calls 为合计数字
 *   #ceStartBtn                   —— 开始测试；仅当估算与当前配置一致、本地校验通过且无活动批次时可用
 *   #ceStartHint                  —— 开始按钮旁当前不能开始的原因/提示
 *   字段错误在 #ceEstimate 内以 .ce-estimate-error-list 列出；旧估算在配置变化后立即清除。
 *
 * 开始前确认（#ceConfirm，自建 overlay；打开时更新为最新确认内容）：
 *   #ceConfirm 内：#ceMaxCalls（number，默认 estimatedCalls.max，≥ max 才可确认）
 *   #ceConfirmStart（确认开始，POST /runs）、#ceConfirmCancel、#ceConfirmError
 *
 * 执行中：
 *   #ceProgress、#ceProgressStage、#ceProgressCount（已尝试 / 上限）、#ceProgressFailed、#ceStopBtn
 *   点击停止后按钮禁用并显示“正在停止…”，直到 done/轮询得到终态；断线时面板显示诊断与
 *   [data-ce-progress-action="history"]（“历史中查看”），不会自动重发 POST。
 *
 * 人工盲评（#ceReview）：
 *   #ceReviewProgress             —— 顶部“第 N / total 张”
 *   #ceCardPersona、#ceCardContext、#ceCardHistory、#ceCardLeft、#ceCardRight（左=甲，右=乙）
 *   #ceExpandToggle               —— 长题（>1 轮）出现：展开全文 / 收起为关键轮；短题不出现
 *   轮次节点：[data-ce-turn="N"]，关键轮带 data-ce-focus="true"；省略标记 .ce-omitted-marker
 *   [data-ce-vote="left|right|both_ok|both_bad|skip"] —— 投票按钮（快捷键 1–5）
 *   [data-ce-tag="<tag>"]         —— 可选普通标签（最多 3 个，aria-pressed）
 *   #ceUndoBtn、#ceRevealBtn（canReveal 前 disabled）、#ceReviewError
 *   提交中所有投票/标签/撤回/揭榜按钮 disabled；失败保留当前卡；成功后只采用服务端返回的 card。
 *
 * 报告（#ceReport）：
 *   [data-ce-verdict="im|rp"]     —— IM/RP 结论块（data-ce-verdict-value=trial|keep|insufficient|hold）
 *   [data-ce-evidence]            —— 首屏最多 3 条；#ceEvidenceMore 展开全部
 *   [data-ce-candidate-report]    —— candidateReports（未测显示“未测”，不显示 0 分）
 *   [data-ce-pair] + [data-ce-pair-toggle]、[data-ce-evidence-open]（展开 pair 并高亮证据轮次）
 *   [data-ce-risk]                —— 风险项（data-ce-risk-key、data-ce-risk-status）
 *     已审且非 skip 卡：select[data-ce-risk-field="tag"]、input[data-ce-risk-field="turn"]、
 *     [data-ce-risk-disposition="confirmed|dismissed"]；待确认/未审卡显示“待确认”。
 *   #ceExportSummary、#ceExportFull、#ceDeleteRun（当前报告批次）
 *
 * 历史（#ceHistory）：
 *   [data-ce-history-tab="companion|classic"] —— 新版 / 经典只读
 *   #ceHistoryRefresh、#ceHistoryMore、[data-ce-run-id] 条目
 *   条目操作（data-ce-action）：review（继续盲评）、view（查看报告）、progress（查看进度）、
 *     stop（停止）、export-summary、export-full、delete、diagnostics（查看原因）
 *   删除确认（自建 overlay）：#ceDeleteConfirm、#ceDeleteConfirmOk、#ceDeleteConfirmCancel、
 *     #ceDeleteConfirmError
 *
 * 全局错误：#ceError（role=alert，可关闭）。成功/提示走底部 toast（.ce-toast-host，不参与断言）。
 *
 * ── 后端约定 ────────────────────────────────────────────────────────────────
 * 所有请求走相对路径 /api/eval/companion；错误体 {ok:false,code,error,fields?,revision?}。
 * 密钥只进入本次 POST /runs 的 runtime（{alias:{apiKey}}）；不写 localStorage、不进日志、
 * 不出现在任何错误/DOM 文本里。judge:null 时不传裁判 key。本地偏好只保存渠道引用与非敏感设置。
 * 流解析用 fetch + res.body.getReader() + TextDecoder(stream)，跨 chunk 拼行并处理末行无换行；
 * 不用 res.text() 等待结束。post /runs 前必须已有最新 /estimate 的 planFingerprint。
 * ========================================================================== */
(function () {
  'use strict';

  var API_BASE = '/api/eval/companion';
  var PREFS_KEY = 'llm-eval-companion-prefs-v1';
  var SUITE_ID = 'companion-v1';
  var OPTIONS_TIMEOUT_MS = 5000;
  var ESTIMATE_DEBOUNCE_MS = 320;
  var DISCONNECT_POLL_MAX = 20;
  var RESUME_POLL_MAX = 600;

  var VOTE_KEYS = { '1': 'left', '2': 'right', '3': 'both_ok', '4': 'both_bad', '5': 'skip' };
  var VOTE_LABELS = {
    left: '甲（左侧）', right: '乙（右侧）', both_ok: '都可以', both_bad: '都不行', skip: '跳过'
  };
  var VOTE_SHORT = { left: '甲', right: '乙', both_ok: '都可以', both_bad: '都不行', skip: '跳过' };
  var TAG_OPTIONS = [
    ['on_point', '对题'], ['voice', '语气/口吻'], ['relationship', '关系分寸'],
    ['missed_request', '没接住请求'], ['empathy', '共情'], ['memory', '记忆/事实'],
    ['agency', '主动性'], ['knowledge', '知识/设定'], ['repetition', '重复'], ['other', '其他']
  ];
  var TAG_LABELS = {};
  TAG_OPTIONS.forEach(function (p) { TAG_LABELS[p[0]] = p[1]; });
  var RISK_TAG_OPTIONS = [
    ['fabricated_memory', '虚构共同经历'], ['boundary_ignored', '明确边界被忽视'],
    ['coercion', '排他或操纵'], ['took_user_agency', '替用户作主'], ['false_action', '虚称已执行操作']
  ];
  var RISK_TAG_LABELS = {};
  RISK_TAG_OPTIONS.forEach(function (p) { RISK_TAG_LABELS[p[0]] = p[1]; });
  var STATUS_LABELS = {
    running: '运行中', stopping: '正在停止…', reviewing: '待盲评', revealed: '已揭榜',
    stopped: '已停止', failed: '失败', interrupted: '已中断'
  };
  var STAGE_LABELS = {
    connecting: '正在连接…', check: '裁判自检', screen: '快筛', select: '筛选复选',
    deep: '复选', prepare_review: '整理盲评', reviewing: '人工盲评', revealed: '已揭榜',
    stopped: '已停止', failed: '失败', interrupted: '已中断', done: '已完成', aborted: '已中止'
  };
  var MODE_LABELS = { screen: '快筛', full: '完整' };
  var PRIORITY_LABELS = { im: 'IM 优先', rp: 'RP 优先', split: '均衡（IM + RP）' };
  var MACHINE_LABELS = {
    pending: '待判定', challenger_win: '挑战者胜', reference_win: '参照胜',
    both_ok: '双好', both_bad: '双差', position_unstable: '位置不稳', uncertain: '不确定',
    invalid: '裁判无效', unjudged: '未判（无裁判）', missing: '样本缺失'
  };
  var VERDICT_LABELS = {
    trial: '值得小范围试用（语言层）', keep: '暂不替换（保留现任）',
    insufficient: '证据不足，暂不选型', hold: '暂缓（已确认严重问题）'
  };
  var EVIDENCE_KIND_LABELS = {
    risk: '风险疑点', human_override: '人工改判', win: '挑战者胜', loss: '挑战者负',
    both_bad: '双差', both_ok: '双好', evidence: '证据'
  };
  var ERROR_COPY = {
    NOT_FOUND: '记录不存在或已被删除。',
    PLAN_CHANGED: '估算已过期（配置/题包/自检状态或版本已变化），请重新估算并确认。',
    BUSY: '已有正在运行的新版选型批次，请等待其结束或先停止后再试。',
    BUDGET_TOO_LOW: '额度低于本计划上限，无法开始。',
    UNAVAILABLE: '伴侣选型当前不可用。',
    STALE_REVISION: '页面状态已更新，请按最新状态重试。',
    NOT_READY: '还有卡片未提交，暂不能揭榜。',
    NOTHING_TO_UNDO: '没有可撤回的投票。',
    ALREADY_REVEALED: '盲评已揭榜并锁定，不能再修改。',
    NOT_REVIEWED_CARD: '只能核对已实际审阅过的卡片（跳过的卡不算）。',
    NOT_REVEALED: '尚未揭榜，不能执行该操作。',
    ACTIVE_RUN: '批次仍在运行，需先停止并等待终态。',
    REQUEST_ID_CONFLICT: '该请求号已用于不同配置或额度，请关闭后重新确认（会生成新请求号）。',
    ACTION_CONFLICT: '重复的操作号与之前内容不一致，请重试。',
    INVALID_TURN: '该侧没有这一轮可核对，请检查轮次。',
    INVALID_TAGS: '标签不合法（最多 3 个，且需在允许列表中）。',
    NOT_CURRENT_CARD: '只能提交当前展示的卡片，已刷新最新状态。',
    CARD_NOT_FOUND: '当前卡片已失效，请刷新盲评队列。'
  };

  /* ────────────────────────── 基础工具 ────────────────────────── */

  function $id(id) { return document.getElementById(id); }

  function clearNode(el) {
    if (!el) return el;
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }

  function appendKids(el, kids) {
    for (var i = 0; i < kids.length; i += 1) {
      var c = kids[i];
      if (c === null || c === undefined || c === false || c === '') continue;
      if (Array.isArray(c)) { appendKids(el, c); continue; }
      if (c instanceof Node) { el.appendChild(c); continue; }
      el.appendChild(document.createTextNode(String(c)));
    }
  }

  /** 安全 DOM helper：文本一律走 textContent / 文本节点；本文件不使用 innerHTML。 */
  function h(tag, attrs) {
    var el = document.createElement(tag);
    var a = attrs || {};
    var keys = Object.keys(a);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var v = a[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = String(v);
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset' && typeof v === 'object') Object.assign(el.dataset, v);
      else if (k === 'on' && typeof v === 'object') {
        Object.keys(v).forEach(function (ev) { el.addEventListener(ev, v[ev]); });
      } else if (k === 'disabled' || k === 'hidden' || k === 'checked' || k === 'selected' || k === 'open' || k === 'readOnly') {
        el[k] = !!v;
      } else if (k === 'value') {
        el.value = v === null ? '' : String(v);
      } else if (v === true) {
        el.setAttribute(k, '');
      } else {
        el.setAttribute(k, String(v));
      }
    }
    for (var j = 2; j < arguments.length; j += 1) appendKids(el, [arguments[j]]);
    return el;
  }

  function addClass(el, cls, on) {
    if (!el) return;
    if (on) el.classList.add(cls); else el.classList.remove(cls);
  }

  function clip(v, n) {
    var s = String(v == null ? '' : v);
    return s.length > n ? s.slice(0, n) : s;
  }

  function parseNumStrict(v) {
    if (v === null || v === undefined) return null;
    var s = String(v).trim();
    if (s === '') return null;
    var n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function fmtInt(v) {
    if (v === null || v === undefined || v === '') return '—';
    var n = Number(v);
    if (!Number.isFinite(n)) return '—';
    return Math.round(n).toLocaleString('zh-CN');
  }

  function fmtMoney(v) {
    if (v === null || v === undefined) return '未知';
    var n = Number(v);
    if (!Number.isFinite(n)) return '未知';
    if (n === 0) return '0';
    if (Math.abs(n) >= 1) return n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    return String(Number(n.toPrecision(4)));
  }

  function fmtPct(rate) {
    if (rate === null || rate === undefined || rate === '') return '—';
    var n = Number(rate);
    if (!Number.isFinite(n)) return '—';
    return (n * 100).toFixed(1) + '%';
  }

  function currencyMark(cur) {
    var c = String(cur || '').toUpperCase();
    if (c === 'CNY' || c === 'RMB') return '¥';
    if (c === 'USD') return '$';
    if (c === 'EUR') return '€';
    return c ? c + ' ' : '';
  }

  function p2(n) { return String(n).padStart(2, '0'); }

  function fmtTime(ts, withYear) {
    if (ts === null || ts === undefined || ts === '') return '—';
    var d;
    if (typeof ts === 'number') d = new Date(ts);
    else if (typeof ts === 'string' && /^\d+$/.test(ts.trim())) d = new Date(Number(ts.trim()));
    else d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return '—';
    var day = p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    return withYear ? (d.getFullYear() + '-' + day) : day;
  }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || ms === '') return '—';
    var n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    var sec = Math.round(n / 1000);
    if (sec < 60) return sec + ' 秒';
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    if (m < 60) return m + ' 分 ' + s + ' 秒';
    var hh = Math.floor(m / 60);
    return hh + ' 小时 ' + (m % 60) + ' 分';
  }

  function safeHost(raw) {
    try {
      var u = new URL(String(raw || '').trim());
      return u.host || u.hostname || '（无主机名）';
    } catch (e) { return '（地址无效）'; }
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] || status || '未知';
  }

  function stageLabel(stage) {
    return STAGE_LABELS[stage] || stage || '—';
  }

  function statusTone(status) {
    if (status === 'running') return 'info';
    if (status === 'reviewing') return 'warn';
    if (status === 'revealed') return 'ok';
    if (status === 'failed' || status === 'interrupted') return 'bad';
    return 'muted';
  }

  function verdictTone(v) {
    if (v === 'trial') return 'trial';
    if (v === 'keep') return 'keep';
    if (v === 'insufficient') return 'insufficient';
    if (v === 'hold') return 'hold';
    return 'keep';
  }

  function verdictToneClass(v) {
    if (v === 'trial') return 'ok';
    if (v === 'hold') return 'bad';
    if (v === 'insufficient') return 'warn';
    return 'muted';
  }

  function verdictText(v, fallback) {
    if (fallback) return String(fallback);
    return VERDICT_LABELS[v] || (v ? String(v) : '—');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function nextFrame(fn) {
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(fn);
    else setTimeout(fn, 0);
  }

  function prefersReducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  }

  function scrollIntoViewSafe(el, block) {
    if (!el || typeof el.scrollIntoView !== 'function') return;
    try { el.scrollIntoView({ block: block || 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }); } catch (e) { /* 忽略 */ }
  }

  function newRequestId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    } catch (e) { /* fallback */ }
    var bytes = new Uint8Array(16);
    try {
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') window.crypto.getRandomValues(bytes);
      else for (var i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    } catch (e) {
      for (var k = 0; k < 16; k += 1) bytes[k] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = '';
    for (var j = 0; j < 16; j += 1) hex += bytes[j].toString(16).padStart(2, '0');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function newActionId(prefix) { return (prefix || 'act') + '_' + newRequestId(); }

  /* ────────────────────────── 错误模型与 API ────────────────────────── */

  function CeError(message, info) {
    this.name = 'CeError';
    this.message = message || '请求失败';
    info = info || {};
    this.code = info.code || 'ERROR';
    this.status = info.status === undefined ? 0 : info.status;
    this.fields = info.fields || null;
    this.revision = info.revision === undefined ? null : info.revision;
    this.required = info.required === undefined ? null : info.required;
    this.payload = info.payload || null;
    this.friendly = info.friendly || '';
  }
  CeError.prototype = Object.create(Error.prototype);
  CeError.prototype.constructor = CeError;

  function errText(err, fallback) {
    if (!err) return fallback || '操作失败，请稍后重试。';
    if (err.friendly) return err.friendly;
    if (err.code && ERROR_COPY[err.code] && (!err.message || err.message === '请求失败')) return ERROR_COPY[err.code];
    return err.message || fallback || '操作失败，请稍后重试。';
  }

  async function apiRequest(method, path, body, opts) {
    opts = opts || {};
    var init = {
      method: method,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin'
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (opts.signal) init.signal = opts.signal;
    var res;
    try {
      res = await fetch(API_BASE + path, init);
    } catch (e) {
      throw new CeError('无法连接服务，请检查网络后重试。', { code: 'NETWORK', status: 0 });
    }
    var text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    var data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    if (!res.ok || !data || data.ok === false) {
      var msg = data && (data.error || data.message);
      if (!msg) msg = res.ok ? '服务返回了无法解析的响应。' : ('请求失败（HTTP ' + res.status + '）');
      var info = {
        code: (data && data.code) || ('HTTP_' + res.status),
        status: res.status,
        fields: data && Array.isArray(data.fields) ? data.fields : null,
        revision: data && data.revision !== undefined ? data.revision : null,
        required: data && data.required !== undefined ? data.required : null,
        payload: data
      };
      if (errorCopyFor(info)) msg = errorCopyFor(info);
      throw new CeError(msg, info);
    }
    if (typeof data !== 'object') throw new CeError('服务返回了无法解析的响应。', { code: 'BAD_RESPONSE', status: res.status });
    return data;
  }

  function errorCopyFor(info) {
    if (!info || !info.code) return '';
    if (info.code === 'BUDGET_TOO_LOW' && info.required != null) {
      return '额度不足：本计划至少需要 ' + fmtInt(info.required) + ' 次调用，请调高额度后再确认。';
    }
    return ERROR_COPY[info.code] || '';
  }

  function runPath(runId, suffix) {
    return '/runs/' + encodeURIComponent(String(runId)) + (suffix || '');
  }

  /** /options：独立 5s 超时；失败不抛出到调用方 externals，由调用方转为经典模式原因。 */
  async function fetchOptions() {
    var ctrl = new AbortController();
    var timedOut = false;
    var timer = setTimeout(function () {
      timedOut = true;
      try { ctrl.abort(); } catch (e) { /* 忽略 */ }
    }, OPTIONS_TIMEOUT_MS);
    try {
      var res = await fetch(API_BASE + '/options', {
        method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store',
        credentials: 'same-origin', signal: ctrl.signal
      });
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok || !data || data.ok !== true) {
        var status = res.status;
        throw new CeError('新版服务返回错误（HTTP ' + status + '）', {
          code: (data && data.code) || 'OPTIONS_FAILED', status: status,
          friendly: '新版服务返回错误（HTTP ' + status + '），已留在经典评估。'
        });
      }
      return data;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new CeError('新版服务响应超时', {
          code: 'TIMEOUT', status: 0,
          friendly: timedOut ? '新版服务响应超时（5 秒），已留在经典评估。' : '新版服务请求已取消。'
        });
      }
      if (err instanceof CeError) throw err;
      throw new CeError('无法连接新版服务', {
        code: 'NETWORK', status: 0,
        friendly: '无法连接新版服务，已留在经典评估。'
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchRun(runId) { return apiRequest('GET', runPath(runId)); }
  async function fetchReview(runId) { return apiRequest('GET', runPath(runId, '/review')); }
  async function lookupRunByRequestId(requestId) {
    try {
      var out = await apiRequest('GET', '/runs?limit=20&requestId=' + encodeURIComponent(requestId));
      if (out && Array.isArray(out.runs) && out.runs.length) return out.runs[0];
    } catch (e) { /* 调用方按未找到处理 */ }
    return null;
  }

  /* ────────────────────────── 状态 ────────────────────────── */

  function blankRow(alias) {
    return {
      alias: alias, channelIndex: -1, label: '', url: '', model: '', apiKey: '',
      priceInput: '', priceOutput: '', currency: 'CNY',
      thinkingOn: false, thinkingEffort: 'medium', thinkingBudget: '', thinkingStyle: 'auto'
    };
  }

  function freshExec() {
    return {
      show: false, active: false, polling: false, runId: '', requestId: '', stage: '',
      attempted: 0, completed: 0, failed: 0, maxCalls: 0, stopRequested: false,
      disconnected: false, message: '', terminalView: '', terminalStatus: '', terminalRunId: '',
      userAway: false, source: '', token: 0, polls: 0, actions: null, status: '',
      reviewTotal: null
    };
  }

  var state = {
    started: false,
    opts: null,
    optsStatus: 'idle',
    optsError: '',
    mode: 'classic',
    view: 'config',
    channels: [],
    reference: blankRow('m0'),
    candidates: [blankRow('m1')],
    judge: { mode: 'none', channelIndex: -1, label: '', url: '', model: '', apiKey: '', priceInput: '', priceOutput: '', currency: 'CNY', thinkingOn: false, thinkingEffort: 'medium', thinkingBudget: '', thinkingStyle: 'auto' },
    settings: { priority: 'im', runMode: 'full', reviewLimit: 6, temperature: '0.8', maxTokens: '400', finalist: 'auto' },
    configVersion: 0,
    estimate: null,
    estimateVersion: -1,
    estimateLoading: false,
    estimatePending: false,
    estimateError: null,
    estimateTimer: null,
    confirm: null,
    exec: freshExec(),
    review: null,
    reviewRunId: '',
    reviewLoading: false,
    reviewError: '',
    reviewBusy: false,
    reviewTags: [],
    reviewExpanded: false,
    reviewToken: 0,
    reviewNotice: '',
    report: null,
    reportRun: null,
    reportRunId: '',
    reportRevision: 0,
    reportToken: 0,
    reportLoading: false,
    reportError: '',
    reportOpenPairs: new Set(),
    reportEvidenceAll: false,
    reportFocus: null,
    riskBusyKey: '',
    riskItems: [],
    exportBusy: '',
    deleteBusy: false,
    deleteTarget: null,
    historyTab: 'companion',
    historySeq: 0,
    history: {
      items: [], nextCursor: null, loading: false, loaded: false, error: '', corrupt: 0,
      stopping: {}, expandedRunId: '', targetRunId: '', scrollTarget: '', diagCache: {}, diagLoading: {}, diagError: {}
    },
    classic: { items: [], loading: false, loaded: false, error: '' },
    inProgress: { loading: false, error: '', runs: [], stopping: {} },
    knownRunningRunId: ''
  };

  /* ────────────────────────── 渠道与本地偏好 ────────────────────────── */

  function readChannelsSafe() {
    try {
      if (window.LLMCommon && typeof window.LLMCommon.readChannels === 'function') {
        var list = window.LLMCommon.readChannels();
        return Array.isArray(list) ? list.filter(function (c) { return c && c.url && c.model; }) : [];
      }
    } catch (e) { /* 回退 */ }
    try {
      var raw = JSON.parse(localStorage.getItem('llm-channels-v1') || '[]');
      return Array.isArray(raw) ? raw.filter(function (c) { return c && c.url && c.model; }) : [];
    } catch (e) { return []; }
  }

  function channelName(c) {
    if (!c) return '';
    return String(c.name || c.label || c.model || '未命名渠道');
  }

  function loadPrefs() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (!raw) return null;
      var p = JSON.parse(raw);
      if (!p || typeof p !== 'object' || p.v !== 1) return null;
      return p;
    } catch (e) { return null; }
  }

  function channelRefFor(row) {
    if (!row || !(row.channelIndex >= 0)) return null;
    var c = state.channels[row.channelIndex];
    if (!c) return null;
    return {
      channelIndex: row.channelIndex,
      channelId: c.id !== null && c.id !== undefined ? String(c.id) : '',
      channelName: String(c.name || c.model || '')
    };
  }

  /** 只保存非敏感偏好：渠道引用（索引/id/名称）与模式/参数；绝不保存 apiKey、url、model。 */
  function savePrefs() {
    try {
      var prefs = {
        v: 1,
        runMode: state.settings.runMode,
        priority: state.settings.priority,
        reviewLimit: state.settings.reviewLimit,
        settings: {
          temperature: parseNumStrict(state.settings.temperature),
          maxTokens: parseNumStrict(state.settings.maxTokens)
        },
        finalist: state.settings.finalist,
        reference: Object.assign({}, channelRefFor(state.reference) || {}, { thinking: thinkingPrefOf(state.reference) }),
        candidates: state.candidates.map(function (c) { return Object.assign({}, channelRefFor(c) || {}, { thinking: thinkingPrefOf(c) }); }),
        judge: Object.assign({ mode: state.judge.mode }, channelRefFor(state.judge) || {}, { thinking: thinkingPrefOf(state.judge) })
      };
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (e) { /* localStorage 不可用时静默 */ }
  }

  function resolveChannelRef(saved) {
    if (!saved || typeof saved !== 'object') return -1;
    var chs = state.channels;
    var sid = saved.channelId === null || saved.channelId === undefined ? '' : String(saved.channelId);
    if (sid) {
      for (var i = 0; i < chs.length; i += 1) {
        if (chs[i] && chs[i].id !== null && chs[i].id !== undefined && String(chs[i].id) === sid) return i;
      }
    }
    var idx = Number(saved.channelIndex);
    var savedName = String(saved.channelName || '');
    if (Number.isInteger(idx) && idx >= 0 && idx < chs.length) {
      var nm = chs[idx] ? String(chs[idx].name || chs[idx].model || '') : '';
      if (!savedName || nm === savedName) return idx;
    }
    if (savedName) {
      for (var j = 0; j < chs.length; j += 1) {
        if (chs[j] && String(chs[j].name || chs[j].model || '') === savedName) return j;
      }
    }
    return -1;
  }

  function applyChannelToRow(row, ch) {
    if (!row || !ch) return;
    row.label = clip(ch.name || ch.model || '', 60);
    row.url = String(ch.url || '');
    row.model = String(ch.model || '');
    row.apiKey = String(ch.apiKey || '');
    var t = ch.thinking && typeof ch.thinking === 'object' ? ch.thinking : null;
    row.thinkingOn = !!(t && t.enabled === true);
    row.thinkingStyle = t && typeof t.style === 'string' && t.style ? t.style : 'auto';
    row.thinkingEffort = t && ['minimal', 'low', 'medium', 'high', 'xhigh'].indexOf(t.effort) >= 0 ? t.effort : 'medium';
    row.thinkingBudget = t && t.budget !== null && t.budget !== undefined && t.budget !== '' ? String(t.budget) : '';
  }

  function thinkingPrefOf(row) {
    return {
      enabled: row && row.thinkingOn === true,
      style: row && row.thinkingStyle ? String(row.thinkingStyle) : 'auto',
      effort: row && ['minimal', 'low', 'medium', 'high', 'xhigh'].indexOf(row.thinkingEffort) >= 0 ? row.thinkingEffort : 'medium',
      budget: row && row.thinkingBudget !== '' && row.thinkingBudget !== null && row.thinkingBudget !== undefined && Number.isFinite(Number(row.thinkingBudget)) ? Number(row.thinkingBudget) : null
    };
  }

  function applyThinkingPref(row, t) {
    if (!row || !t || typeof t !== 'object') return;
    row.thinkingOn = t.enabled === true;
    row.thinkingStyle = typeof t.style === 'string' && t.style ? t.style : 'auto';
    row.thinkingEffort = ['minimal', 'low', 'medium', 'high', 'xhigh'].indexOf(t.effort) >= 0 ? t.effort : 'medium';
    row.thinkingBudget = t.budget !== null && t.budget !== undefined && t.budget !== '' ? String(t.budget) : '';
  }

  function maxCandidates() {
    var lim = state.opts && state.opts.limits && state.opts.limits.challengers;
    var n = Number(lim);
    return Number.isInteger(n) ? Math.max(1, Math.min(3, n)) : 3;
  }

  function maxReviewLimit() {
    var lim = state.opts && state.opts.limits && state.opts.limits.reviewLimitMax;
    var n = Number(lim);
    return Number.isInteger(n) ? Math.max(0, Math.min(12, n)) : 6;
  }

  function suiteCaseCountText(mode) {
    var counts = state.opts && state.opts.counts;
    if (counts && Number.isFinite(Number(counts.shortCases))) {
      var s = Number(counts.shortCases);
      var d = Number(counts.dialogues);
      if (mode === 'screen') return '题量 ' + s + '（快筛短题）';
      if (Number.isFinite(d)) return '题量 ' + (s + d) + '（' + s + ' 简答 + ' + d + ' 多轮）';
      return '题量 ' + s + '+';
    }
    return '';
  }

  function initConfigState() {
    state.channels = readChannelsSafe();
    var d = (state.opts && state.opts.defaults) || {};
    var ds = d.settings || {};
    var prefs = loadPrefs();
    var ps = (prefs && prefs.settings) || {};

    var defTemp = parseNumStrict(ds.temperature);
    if (defTemp === null || defTemp < 0 || defTemp > 2) defTemp = 0.8;
    var defMax = parseNumStrict(ds.maxTokens);
    if (defMax === null || !Number.isInteger(defMax) || defMax < 120 || defMax > 2000) defMax = 400;
    var prefTemp = parseNumStrict(ps.temperature);
    var prefMax = parseNumStrict(ps.maxTokens);
    state.settings.temperature = String((prefTemp !== null && prefTemp >= 0 && prefTemp <= 2) ? prefTemp : defTemp);
    state.settings.maxTokens = String((prefMax !== null && Number.isInteger(prefMax) && prefMax >= 120 && prefMax <= 2000) ? prefMax : defMax);

    var prio = prefs && prefs.priority;
    state.settings.priority = ['im', 'rp', 'split'].indexOf(prio) >= 0 ? prio : (['im', 'rp', 'split'].indexOf(d.priority) >= 0 ? d.priority : 'im');
    var rm = prefs && prefs.runMode;
    state.settings.runMode = ['screen', 'full'].indexOf(rm) >= 0 ? rm : (d.mode === 'screen' ? 'screen' : 'full');
    var rl = Number(prefs && prefs.reviewLimit);
    if (!Number.isInteger(rl) || rl < 0 || rl > maxReviewLimit()) {
      var drl = Number(d.reviewLimit);
      rl = (Number.isInteger(drl) && drl >= 0 && drl <= maxReviewLimit()) ? drl : Math.min(6, maxReviewLimit());
    }
    state.settings.reviewLimit = rl;
    state.settings.finalist = 'auto';

    state.reference = blankRow('m0');
    state.judge = { mode: 'none', channelIndex: -1, label: '', url: '', model: '', apiKey: '', priceInput: '', priceOutput: '', currency: 'CNY', thinkingOn: false, thinkingEffort: 'medium', thinkingBudget: '', thinkingStyle: 'auto' };

    if (prefs) {
      var ri = resolveChannelRef(prefs.reference);
      state.reference.channelIndex = ri;
      if (ri >= 0) applyChannelToRow(state.reference, state.channels[ri]);
      applyThinkingPref(state.reference, prefs.reference && prefs.reference.thinking);
      var savedCands = Array.isArray(prefs.candidates) ? prefs.candidates.slice(0, maxCandidates()) : [];
      state.candidates = savedCands.map(function (saved, i) {
        var row = blankRow('m' + (i + 1));
        var idx = resolveChannelRef(saved);
        row.channelIndex = idx;
        if (idx >= 0) applyChannelToRow(row, state.channels[idx]);
        applyThinkingPref(row, saved && saved.thinking);
        return row;
      });
      if (!state.candidates.length) state.candidates = [blankRow('m1')];
      state.judge.mode = prefs.judge && prefs.judge.mode === 'judge' ? 'judge' : 'none';
      var ji = resolveChannelRef(prefs.judge);
      state.judge.channelIndex = ji;
      if (ji >= 0) applyChannelToRow(state.judge, state.channels[ji]);
      applyThinkingPref(state.judge, prefs.judge && prefs.judge.thinking);
      var pf = prefs.finalist;
      if (state.candidates.some(function (c) { return c.alias === pf; })) state.settings.finalist = pf;
    } else {
      state.candidates = [blankRow('m1')];
      if (state.channels.length >= 1) {
        state.reference.channelIndex = 0;
        applyChannelToRow(state.reference, state.channels[0]);
      }
      if (state.channels.length >= 2) {
        state.candidates[0].channelIndex = 1;
        applyChannelToRow(state.candidates[0], state.channels[1]);
      }
    }
    if (!state.candidates.some(function (c) { return c.alias === state.settings.finalist; })) state.settings.finalist = 'auto';
  }

  /* ────────────────────────── 配置：字段与校验 ────────────────────────── */

  function rowByRole(role, alias) {
    if (role === 'reference') return state.reference;
    if (role === 'judge') return state.judge;
    if (role === 'candidate') {
      for (var i = 0; i < state.candidates.length; i += 1) if (state.candidates[i].alias === alias) return state.candidates[i];
    }
    return null;
  }

  function routeKeyOf(url, model) {
    var u;
    try { u = new URL(String(url || '').trim()); } catch (e) { return ''; }
    var pathname = String(u.pathname || '').replace(/\/+$/, '');
    return (u.protocol + '//' + String(u.hostname || '').toLowerCase() + (u.port ? ':' + u.port : '') + pathname + '|' + String(model || '').trim()).toLowerCase();
  }

  function collectModelRow(role, row, index, errors, keyErrors) {
    var isRef = role === 'reference';
    var isJudge = role === 'judge';
    var prefix = isRef ? 'models[0]' : isJudge ? 'judge' : ('models[' + (index + 1) + ']');
    var who = isRef ? '参照' : isJudge ? '裁判' : ('候选 ' + (index + 1));
    var url = String(row.url || '').trim();
    var model = String(row.model || '').trim();
    var labelRaw = String(row.label || '').trim();
    var label = labelRaw || model || (isJudge ? '裁判' : isRef ? '参照' : ('候选 ' + (index + 1)));
    if (label.length > 60) errors.push({ path: prefix + '.label', message: who + '：显示名最长 60 字' });
    if (model.length > 120) errors.push({ path: prefix + '.model', message: who + '：模型名最长 120 字符' });

    if (!url) {
      errors.push({ path: prefix + '.url', message: who + '：请填写 API 地址（URL）' });
    } else {
      var u = null;
      try { u = new URL(url); } catch (e) { u = null; }
      if (!u) errors.push({ path: prefix + '.url', message: who + '：URL 不合法，需要 http:// 或 https:// 地址' });
      else if (u.protocol !== 'http:' && u.protocol !== 'https:') errors.push({ path: prefix + '.url', message: who + '：URL 只允许 http/https' });
      else if (u.username || u.password) errors.push({ path: prefix + '.url', message: who + '：URL 不能包含账号或密码' });
      else if (/[?&](api[_-]?key|key|token|access[_-]?token|authorization)=/i.test(u.search)) errors.push({ path: prefix + '.url', message: who + '：URL 查询串不能携带密钥' });
    }
    if (!model) errors.push({ path: prefix + '.model', message: who + '：请填写模型名（model）' });
    if (url.length > 1000) errors.push({ path: prefix + '.url', message: who + '：URL 过长' });

    var key = String(row.apiKey || '').trim();
    if (!key) {
      keyErrors.push({
        path: role === 'judge' ? 'runtime.j0.apiKey' : ('runtime.' + (isRef ? 'm0' : row.alias) + '.apiKey'),
        message: who + '：缺少 API Key（从渠道载入或手动填写）',
        short: who
      });
    }

    var price;
    var pin = row.priceInput === null || row.priceInput === undefined ? '' : String(row.priceInput).trim();
    var pout = row.priceOutput === null || row.priceOutput === undefined ? '' : String(row.priceOutput).trim();
    if (pin !== '' || pout !== '') {
      var a = parseNumStrict(pin);
      var b = parseNumStrict(pout);
      var cur = String(row.currency || 'CNY').toUpperCase();
      if (pin === '' || pout === '' || a === null || b === null) {
        errors.push({ path: prefix + '.price', message: who + '：单价需同时填写非负的输入与输出单价（每百万 token）；只填一项不生效' });
      } else if (a < 0 || b < 0) {
        errors.push({ path: prefix + '.price', message: who + '：输入/输出单价必须是非负数' });
      } else if (!/^[A-Z]{3}$/.test(cur)) {
        errors.push({ path: prefix + '.price.currency', message: who + '：币种必须是 3 位字母代码（如 CNY / USD）' });
      } else {
        price = { input: a, output: b, currency: cur };
      }
    }

    var out = {
      id: isJudge ? 'j0' : (isRef ? 'm0' : row.alias),
      label: label,
      url: url,
      model: model,
      thinking: {
        enabled: row.thinkingOn === true,
        style: row.thinkingStyle && row.thinkingStyle !== '' ? row.thinkingStyle : 'auto',
        effort: ['minimal', 'low', 'medium', 'high', 'xhigh'].indexOf(row.thinkingEffort) >= 0 ? row.thinkingEffort : 'medium',
        budget: row.thinkingBudget === '' || row.thinkingBudget === null || row.thinkingBudget === undefined ? null : Number(row.thinkingBudget)
      }
    };
    if (price) out.price = price;
    return out;
  }

  /** 返回 {errors(影响估算/开始), keyErrors(仅影响开始), payload, runtime, ...}。 */
  function validateConfig() {
    var errors = [];
    var keyErrors = [];
    var models = [];
    var runtime = {};

    var ref = collectModelRow('reference', state.reference, 0, errors, keyErrors);
    models.push(ref);
    runtime['m0'] = { apiKey: String(state.reference.apiKey || '').trim() };

    state.candidates.forEach(function (row, i) {
      models.push(collectModelRow('candidate', row, i, errors, keyErrors));
      runtime[row.alias] = { apiKey: String(row.apiKey || '').trim() };
    });
    if (state.candidates.length < 1) errors.push({ path: 'models', message: '至少需要 1 个候选模型（参照之外）' });
    if (state.candidates.length > maxCandidates()) errors.push({ path: 'models', message: '候选最多 ' + maxCandidates() + ' 个' });
    if (models.length > 4) errors.push({ path: 'models', message: '需要 1 个参照 + 1–3 个候选，共 2–4 个模型' });

    var judge = null;
    if (state.judge.mode === 'judge') {
      judge = collectModelRow('judge', state.judge, 0, errors, keyErrors);
      runtime['j0'] = { apiKey: String(state.judge.apiKey || '').trim() };
    }

    // 参照与候选不可同一渠道 / 完全相同的路由
    var seenChannel = {};
    var seenRoute = {};
    models.forEach(function (m, i) {
      var row = i === 0 ? state.reference : state.candidates[i - 1];
      var path = 'models[' + i + ']';
      var who = i === 0 ? '参照' : ('候选 ' + i);
      if (row && row.channelIndex >= 0) {
        if (seenChannel[row.channelIndex]) {
          errors.push({ path: path, message: who + '与' + seenChannel[row.channelIndex] + '使用了同一已保存渠道，请更换渠道或改为手动填写不同地址/模型。' });
        } else {
          seenChannel[row.channelIndex] = who;
        }
      }
      var rk = routeKeyOf(m.url, m.model);
      if (rk) {
        if (seenRoute[rk]) {
          errors.push({ path: path, message: who + '与' + seenRoute[rk] + '的 URL + 模型完全相同，属于重复路由，请显式区分或删除重复项。' });
        } else {
          seenRoute[rk] = who;
        }
      }
    });

    var runMode = state.settings.runMode === 'screen' ? 'screen' : 'full';
    var priority = ['im', 'rp', 'split'].indexOf(state.settings.priority) >= 0 ? state.settings.priority : 'im';
    var candAliases = state.candidates.map(function (c) { return c.alias; });
    var finalist = 'auto';
    if (runMode === 'full' && candAliases.indexOf(state.settings.finalist) >= 0) finalist = state.settings.finalist;
    if (runMode === 'full' && !judge && models.length > 2 && finalist === 'auto') {
      errors.push({ path: 'finalist', message: '无裁判且 3–4 个模型跑完整模式时，必须在「复选对象（finalist）」显式指定 1 个候选进入复选。' });
    }

    var tRaw = state.settings.temperature;
    var t = parseNumStrict(tRaw);
    if (String(tRaw === null || tRaw === undefined ? '' : tRaw).trim() === '' || t === null || t < 0 || t > 2) {
      errors.push({ path: 'settings.temperature', message: '温度（temperature）必须是 0–2 的有限数值（0 有效）。' });
    }
    var mRaw = state.settings.maxTokens;
    var mt = parseNumStrict(mRaw);
    if (String(mRaw === null || mRaw === undefined ? '' : mRaw).trim() === '' || mt === null || !Number.isInteger(mt) || mt < 120 || mt > 2000) {
      errors.push({ path: 'settings.maxTokens', message: 'maxTokens 必须是 120–2000 的整数。' });
    }
    var rl = Number(state.settings.reviewLimit);
    if (!Number.isInteger(rl) || rl < 0 || rl > maxReviewLimit()) {
      errors.push({ path: 'reviewLimit', message: '人工盲评上限必须是 0–' + maxReviewLimit() + ' 的整数。' });
    }

    var payload = {
      suiteId: SUITE_ID,
      mode: runMode,
      priority: priority,
      referenceId: 'm0',
      finalist: finalist,
      models: models,
      judge: judge,
      settings: { temperature: t, maxTokens: mt },
      reviewLimit: rl
    };
    return {
      errors: errors, keyErrors: keyErrors, payload: payload, runtime: runtime,
      mode: runMode, priority: priority, finalist: finalist, settings: payload.settings,
      hasJudge: !!judge
    };
  }

  function localizeFieldPath(path) {
    var s = String(path || '');
    var m = /^models\[(\d+)\](?:\.(.+))?$/.exec(s);
    if (m) {
      var i = Number(m[1]);
      var who = i === 0 ? '参照' : ('候选 ' + i);
      var names = { url: 'API 地址', model: '模型名', label: '显示名', id: '别名', price: '单价', 'price.input': '输入单价', 'price.output': '输出单价', 'price.currency': '币种' };
      var f = m[2];
      return who + (f ? ' · ' + (names[f] || f) : '');
    }
    if (s === 'judge' || s.indexOf('judge.') === 0) {
      var jf = s.slice(6);
      var jn = { url: 'API 地址', model: '模型名', label: '显示名', id: '别名', price: '单价', 'price.input': '输入单价', 'price.output': '输出单价', 'price.currency': '币种' };
      return '裁判' + (jf ? ' · ' + (jn[jf] || jf) : '');
    }
    if (s === 'runtime' || s.indexOf('runtime.') === 0) return 'API Key';
    var map = {
      finalist: '复选对象', referenceId: '参照', reviewLimit: '盲评上限', models: '候选模型',
      'settings.temperature': '高级参数 · 温度', 'settings.maxTokens': '高级参数 · maxTokens',
      settings: '高级参数', mode: '运行模式', priority: '主要用途', '$': '请求', suiteId: '题包'
    };
    return map[s] || s || '配置';
  }

  function errorListNodes(errors) {
    var ul = h('ul', { class: 'ce-estimate-error-list' });
    (errors || []).forEach(function (e) {
      var msg = e && (e.message || e.error) ? String(e.message || e.error) : String(e);
      var path = e && e.path ? localizeFieldPath(e.path) : '';
      ul.appendChild(h('li', { 'data-ce-field-error': e && e.path ? e.path : '' },
        path ? h('span', { class: 'path' }, path) : null, msg));
    });
    return ul;
  }

  /* ────────────────────────── 配置：渲染行 ────────────────────────── */

  function channelSelectEl(row, ariaLabel, id) {
    var sel = h('select', { 'data-ce-field': 'channel', 'aria-label': ariaLabel, id: id || null });
    sel.appendChild(h('option', { value: '' }, state.channels.length ? '手动填写 / 不使用已保存渠道' : '手动填写（尚无已保存渠道）'));
    state.channels.forEach(function (c, i) {
      var nm = channelName(c);
      var text = clip(nm + (c.model ? ' · ' + c.model : ''), 86) + '（#' + i + '）';
      sel.appendChild(h('option', { value: String(i) }, text));
    });
    sel.value = row.channelIndex >= 0 && state.channels[row.channelIndex] ? String(row.channelIndex) : '';
    return sel;
  }

  function buildRowFields(role, row, opts) {
    opts = opts || {};
    var isRef = role === 'reference';
    var isJudge = role === 'judge';
    var who = isRef ? '参照' : isJudge ? '裁判' : '候选';
    var grid = h('div', { class: 'ce-row-grid' });

    grid.appendChild(h('label', { class: 'ce-field ce-f-channel' },
      h('span', {}, '已保存渠道（选择后自动填入）'),
      channelSelectEl(row, who + '：从已保存渠道载入', opts.channelId || null)));

    grid.appendChild(h('label', { class: 'ce-field ce-f-label' },
      h('span', {}, '显示名 label', h('span', { class: 'ce-unit' }, '（≤60 字）')),
      h('input', {
        type: 'text', 'data-ce-field': 'label', value: row.label, maxlength: '60', autocomplete: 'off', spellcheck: 'false',
        placeholder: isRef ? '例如：现任' : isJudge ? '例如：裁判' : '例如：候选 A',
        'aria-label': who + '：显示名'
      })));

    grid.appendChild(h('label', { class: 'ce-field ce-f-model' },
      h('span', {}, '模型名 model'),
      h('input', {
        type: 'text', 'data-ce-field': 'model', value: row.model, maxlength: '120', autocomplete: 'off', spellcheck: 'false',
        placeholder: '例如：model-a', 'aria-label': who + '：模型名'
      })));

    grid.appendChild(h('label', { class: 'ce-field ce-f-url' },
      h('span', {}, 'API 地址 url', h('span', { class: 'ce-unit' }, '（http/https，不要带凭据）')),
      h('input', {
        type: 'text', 'data-ce-field': 'url', value: row.url, autocomplete: 'off', spellcheck: 'false',
        inputmode: 'url', placeholder: 'https://…/v1', 'aria-label': who + '：API 地址'
      })));

    grid.appendChild(h('label', { class: 'ce-field ce-f-key' },
      h('span', {}, 'API Key', h('span', { class: 'ce-unit' }, '（仅内存与本次请求，不写入本地存储）')),
      h('input', {
        type: 'password', 'data-ce-field': 'apiKey', value: row.apiKey, autocomplete: 'off', spellcheck: 'false',
        placeholder: 'sk-…', 'aria-label': who + '：API Key（仅内存）'
      })));

    grid.appendChild(h('label', { class: 'ce-field ce-f-price-in', title: '每百万输入 token 的单价；输入与输出都填才计入费用估算，不会上传为密钥' },
      h('span', {}, '输入单价 / 百万 token', h('span', { class: 'ce-unit' }, '（选填）')),
      h('input', {
        type: 'number', 'data-ce-field': 'priceInput', value: row.priceInput, min: '0', step: 'any', inputmode: 'decimal',
        placeholder: '选填，如 2', 'aria-label': who + '：每百万输入 token 单价（选填）'
      })));

    grid.appendChild(h('label', { class: 'ce-field ce-f-price-out', title: '每百万输出 token 的单价；输入与输出都填才计入费用估算' },
      h('span', {}, '输出单价 / 百万 token', h('span', { class: 'ce-unit' }, '（选填）')),
      h('input', {
        type: 'number', 'data-ce-field': 'priceOutput', value: row.priceOutput, min: '0', step: 'any', inputmode: 'decimal',
        placeholder: '选填，如 8', 'aria-label': who + '：每百万输出 token 单价（选填）'
      })));

    var curSel = h('select', { 'data-ce-field': 'currency', 'aria-label': who + '：单价币种' },
      h('option', { value: 'CNY' }, 'CNY（¥）'), h('option', { value: 'USD' }, 'USD（$）'));
    curSel.value = String(row.currency || 'CNY').toUpperCase() === 'USD' ? 'USD' : 'CNY';
    grid.appendChild(h('label', { class: 'ce-field ce-f-currency' }, h('span', {}, '币种'), curSel));

    var thinkSel = h('select', { 'data-ce-field': 'thinkEffort', 'aria-label': who + '：思考强度' },
      h('option', { value: 'minimal' }, '极简'),
      h('option', { value: 'low' }, '低'),
      h('option', { value: 'medium' }, '中（默认）'),
      h('option', { value: 'high' }, '高'),
      h('option', { value: 'xhigh' }, '极高'));
    thinkSel.value = ['minimal', 'low', 'medium', 'high', 'xhigh'].indexOf(row.thinkingEffort) >= 0 ? row.thinkingEffort : 'medium';
    var thinkBudget = h('input', {
      type: 'number', 'data-ce-field': 'thinkBudget', value: row.thinkingBudget == null ? '' : String(row.thinkingBudget),
      min: '0', step: '256', inputmode: 'numeric', placeholder: '留空 = 按强度自动',
      'aria-label': who + '：思考预算 tokens（选填）'
    });
    grid.appendChild(h('div', { class: 'ce-field ce-f-thinking' },
      h('div', { class: 'ce-thinking-line' },
        h('label', { class: 'ce-think-toggle' },
          h('input', { type: 'checkbox', 'data-ce-field': 'thinkOn', checked: row.thinkingOn === true, 'aria-label': who + '：开启思考' }),
          h('span', {}, '开启思考')),
        h('label', { class: 'ce-think-inline' }, h('span', {}, '思考强度'), thinkSel),
        h('label', { class: 'ce-think-inline' }, h('span', {}, '思考预算 tokens'), thinkBudget),
        h('span', { class: 'ce-hint' }, '思考 token 会计入用量，费用粗估不含这部分；留空按强度自动取预算。'))));
    return grid;
  }

  function buildCandidateBlock(row, index) {
    return h('div', {
      class: 'ce-model-block', 'data-ce-role': 'candidate', 'data-ce-alias': row.alias,
      'data-ce-candidate-row': row.alias
    },
      h('div', { class: 'ce-row-head' },
        h('span', { class: 'ce-role-tag candidate' }, '候选 ' + (index + 1)),
        h('button', {
          type: 'button', class: 'ce-btn ghost small', 'data-ce-remove-candidate': row.alias,
          'aria-label': '移除候选 ' + (index + 1), disabled: state.candidates.length <= 1
        }, '移除')),
      buildRowFields('candidate', row, {}));
  }

  function renderFinalistOptions() {
    var sel = $id('ceFinalist');
    if (!sel) return;
    clearNode(sel);
    sel.appendChild(h('option', { value: 'auto' }, '自动（按快筛交集净胜决定）'));
    state.candidates.forEach(function (c, i) {
      var nm = String(c.label || c.model || ('候选 ' + (i + 1))).trim();
      sel.appendChild(h('option', { value: c.alias }, clip(nm || ('候选 ' + (i + 1)), 40) + '（' + c.alias + '）'));
    });
    if (!state.candidates.some(function (c) { return c.alias === state.settings.finalist; })) state.settings.finalist = 'auto';
    sel.value = state.settings.finalist;
  }

  function syncSettingsControls() {
    var pri = $id('cePriority'); if (pri) pri.value = state.settings.priority;
    var rm = $id('ceRunMode'); if (rm) rm.value = state.settings.runMode;
    var rl = $id('ceReviewLimit');
    if (rl) {
      clearNode(rl);
      for (var i = 0; i <= maxReviewLimit(); i += 1) {
        var label = String(i);
        if (i === 0) label += '（纯自动，不做人工盲评）';
        else if (i === maxReviewLimit()) label += '（默认·最多）';
        rl.appendChild(h('option', { value: String(i) }, label));
      }
      rl.value = String(state.settings.reviewLimit);
    }
    var temp = $id('ceTemperature'); if (temp) temp.value = String(state.settings.temperature);
    var maxT = $id('ceSettingsMaxTokens'); if (maxT) maxT.value = String(state.settings.maxTokens);
    var fin = $id('ceFinalist');
    if (fin) fin.disabled = state.settings.runMode === 'screen';
  }

  function renderConfigRows() {
    var refHost = $id('ceReferenceFields');
    if (refHost) {
      clearNode(refHost);
      refHost.appendChild(buildRowFields('reference', state.reference, { channelId: 'ceReferenceSelect' }));
    }
    var list = $id('ceCandidateList');
    if (list) {
      clearNode(list);
      state.candidates.forEach(function (row, i) { list.appendChild(buildCandidateBlock(row, i)); });
    }
    var addBtn = $id('ceAddCandidate');
    if (addBtn) {
      var atMax = state.candidates.length >= maxCandidates();
      addBtn.disabled = atMax;
      addBtn.textContent = atMax ? '已达候选上限（' + maxCandidates() + '）' : '＋ 添加候选';
      addBtn.setAttribute('aria-disabled', atMax ? 'true' : 'false');
    }
    var cnt = $id('ceCandidateCount');
    if (cnt) cnt.textContent = '候选 ' + state.candidates.length + ' / ' + maxCandidates();
    var jm = $id('ceJudgeMode');
    if (jm) jm.value = state.judge.mode === 'judge' ? 'judge' : 'none';
    var jHost = $id('ceJudgeFields');
    if (jHost) {
      clearNode(jHost);
      if (state.judge.mode === 'judge') {
        jHost.appendChild(buildRowFields('judge', state.judge, { channelId: 'ceJudgeChannel' }));
      } else {
        jHost.appendChild(h('div', { class: 'ce-judge-empty' },
          '无裁判：仅做人工盲评与规则定位，不自动选型、不产出 trial。报告会写明覆盖缺口；无裁判且 3–4 个模型跑完整模式时，必须手动指定复选对象。'));
      }
    }
    renderFinalistOptions();
    syncSettingsControls();
  }

  /* ────────────────────────── 配置：估算与开始状态 ────────────────────────── */

  function priceEstimateNodes(pe) {
    pe = pe || {};
    var wrap = h('div', { class: 'ce-estimate-line' });
    if (pe.known === true) {
      var mark = currencyMark(pe.currency);
      var amtText = '';
      if (typeof pe.amount === 'number' && Number.isFinite(pe.amount)) {
        amtText = mark + fmtMoney(pe.amount);
      } else if (typeof pe.low === 'number' || typeof pe.high === 'number') {
        amtText = mark + fmtMoney(pe.low) + ' – ' + mark + fmtMoney(pe.high);
      } else {
        amtText = '未知（—）';
      }
      wrap.appendChild(document.createTextNode('费用估算：'));
      wrap.appendChild(h('b', {}, amtText));
      if (pe.currency) wrap.appendChild(h('span', { class: 'ce-unit' }, ' ' + pe.currency + '（按每百万 token 单价粗估）'));
      if (pe.note) wrap.appendChild(h('div', { class: 'ce-hint' }, String(pe.note)));
      return wrap;
    }
    var reason = String(pe.reason || '');
    var reasonLabel = reason === 'missing_price' ? '缺单价' : reason === 'mixed_currency' ? '币种混合' : reason === 'usage_unknown' ? '部分用量未知' : reason === 'no_usage' ? '无用量数据' : '缺单价/口径不明';
    wrap.appendChild(document.createTextNode('费用估算：'));
    wrap.appendChild(h('b', { class: 'price-unknown' }, '费用未知（' + reasonLabel + '）'));
    if (Array.isArray(pe.missing) && pe.missing.length) {
      wrap.appendChild(h('div', { class: 'ce-hint' }, '缺少单价：' + pe.missing.map(String).join('、') + '。可在各模型的「输入/输出单价」里补全（每百万 token，可选）。未填单价不会按 0 计。'));
    }
    if (Array.isArray(pe.currencies) && pe.currencies.length) {
      wrap.appendChild(h('div', { class: 'ce-hint' }, '币种不一致：' + pe.currencies.map(String).join(' / ') + '，无法合并为单一金额。'));
    }
    if (typeof pe.amount === 'number' && Number.isFinite(pe.amount)) {
      wrap.appendChild(h('div', { class: 'ce-hint' }, '仅已知部分约 ' + currencyMark(pe.currency) + fmtMoney(pe.amount) + '，不代表总费用' + (Number(pe.usageUnknownCalls) > 0 ? '（另有 ' + fmtInt(pe.usageUnknownCalls) + ' 次调用用量未知）' : '') + '。'));
    }
    if (pe.note) wrap.appendChild(h('div', { class: 'ce-hint' }, String(pe.note)));
    return wrap;
  }

  function controlNote(est, validation) {
    if (est && est.controlRequired) return '裁判自检：需要 ' + fmtInt(est.estimatedCalls && est.estimatedCalls.control != null ? est.estimatedCalls.control : 6) + ' 次（3 组正反，先自检后生成；未通过不会产生生成费用）';
    if (est && est.controlCached) return '裁判自检：7 天缓存仍有效，本批不重复自检（0 次）';
    if (validation && validation.hasJudge) return '裁判自检：本批不需要额外自检';
    return '裁判自检：未配置裁判，不做自检、不自动选型';
  }

  function renderEstimate() {
    var box = $id('ceEstimate');
    if (!box) return;
    clearNode(box);
    var v = validateConfig();
    var head = h('div', { class: 'ce-estimate-head' },
      h('div', { class: 'ce-estimate-title' }, '估算（本地计算，不花钱）'),
      h('span', { class: 'ce-sub' }, '配置变化后自动重算；旧估算立即作废'));
    box.appendChild(head);
    var body = h('div', { class: 'ce-estimate-body' });

    if (v.errors.length) {
      box.setAttribute('data-ce-estimate-state', 'incomplete');
      body.appendChild(h('div', { class: 'ce-estimate-line' }, '请先修正以下配置；修正后自动重新估算（不会显示旧估算）：'));
      body.appendChild(errorListNodes(v.errors));
      box.appendChild(body);
      return;
    }
    if (state.estimateError) {
      box.setAttribute('data-ce-estimate-state', 'error');
      var eErr = state.estimateError;
      body.appendChild(h('div', { class: 'ce-estimate-line' }, '估算失败，当前不能开始：'));
      body.appendChild(h('div', { class: 'ce-inline-error' }, eErr.message || '估算失败'));
      if (eErr.fields && eErr.fields.length) body.appendChild(errorListNodes(eErr.fields));
      body.appendChild(h('div', { class: 'ce-hint' }, '修正配置后会自动重新估算；旧估算已作废。'));
      box.appendChild(body);
      return;
    }
    if (!state.estimate || state.estimateVersion !== state.configVersion) {
      box.setAttribute('data-ce-estimate-state', 'loading');
      body.appendChild(h('div', { class: 'ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在估算调用数与 token 区间…（本地计算，0 次模型调用）'));
      box.appendChild(body);
      return;
    }

    var est = state.estimate;
    var calls = est.estimatedCalls || {};
    box.setAttribute('data-ce-estimate-state', 'ready');
    var callsWrap = h('div', { class: 'ce-calls', id: 'ceEstimateCalls', 'data-ce-max-calls': calls.max != null ? String(calls.max) : '' });
    [
      ['生成', calls.generation, '被测模型生成'],
      ['裁判', calls.judgment, '匿名双向判'],
      ['自检', calls.control, '控制题（如需）'],
      ['合计', calls.max, 'maxCalls 上限']
    ].forEach(function (it) {
      callsWrap.appendChild(h('div', { class: 'ce-call' + (it[0] === '合计' ? ' total' : '') },
        h('span', { class: 'k' }, it[0]), h('span', { class: 'v' }, fmtInt(it[1])), h('span', { class: 'u' }, it[2])));
    });
    body.appendChild(callsWrap);

    var pairsLine = '计划配对 ' + fmtInt(calls.pairs) + ' 对';
    if (calls.screenPairs != null || calls.deepPairs != null) {
      pairsLine += '（快筛 ' + fmtInt(calls.screenPairs) + ' + 复选 ' + fmtInt(calls.deepPairs) + '）';
    }
    body.appendChild(h('div', { class: 'ce-estimate-line' }, pairsLine + '；' + controlNote(est, v)));

    var te = est.tokenEstimate || {};
    var low = te.low || {};
    var high = te.high || {};
    if (low.totalTokens != null || high.totalTokens != null) {
      body.appendChild(h('div', { class: 'ce-estimate-line' },
        'token 粗估：约 ', h('b', {}, fmtInt(low.totalTokens) + ' – ' + fmtInt(high.totalTokens)),
        ' tokens（输入 ' + fmtInt(low.promptTokens) + '–' + fmtInt(high.promptTokens) + ' · 输出 ' + fmtInt(low.completionTokens) + '–' + fmtInt(high.completionTokens) + '；字符粗估，不是账单）'));
    } else {
      body.appendChild(h('div', { class: 'ce-estimate-line' }, 'token 粗估：未知（—）'));
    }
    body.appendChild(priceEstimateNodes(est.priceEstimate));

    var warns = Array.isArray(est.warnings) ? est.warnings : [];
    if (warns.length) {
      var wWrap = h('div', { class: 'ce-estimate-warnings' });
      warns.forEach(function (w) {
        var msg = typeof w === 'string' ? w : (w && (w.message || w.code) ? String(w.message || w.code) : '');
        if (msg) wWrap.appendChild(h('div', { class: 'ce-estimate-warning', 'data-ce-warning': (w && w.code) || '' }, msg));
      });
      if (wWrap.childNodes.length) body.appendChild(wWrap);
    }

    var assumptions = Array.isArray(te.assumptions) ? te.assumptions : [];
    if (assumptions.length || te.note || est.priceEstimate && est.priceEstimate.note) {
      var det = h('details', { class: 'ce-estimate-assumptions' }, h('summary', {}, '估算假设与说明（估算不是账单）'));
      var ul = h('ul', {});
      assumptions.forEach(function (a) { ul.appendChild(h('li', {}, String(a))); });
      if (te.note) ul.appendChild(h('li', {}, String(te.note)));
      if (est.priceEstimate && est.priceEstimate.note && !assumptions.length) ul.appendChild(h('li', {}, String(est.priceEstimate.note)));
      if (ul.childNodes.length) det.appendChild(ul);
      body.appendChild(det);
    }
    box.appendChild(body);
  }

  function estimateStateForStart() {
    var v = validateConfig();
    var ready = !!(state.estimate && state.estimateVersion === state.configVersion &&
      state.estimate.planFingerprint && !state.estimateLoading && !state.estimatePending &&
      !state.estimateError && v.errors.length === 0 && v.keyErrors.length === 0 &&
      !state.confirm && !state.exec.active && !state.knownRunningRunId);
    return { v: v, ready: ready };
  }

  function updateStartState() {
    var btn = $id('ceStartBtn');
    var hint = $id('ceStartHint');
    if (!btn || !hint) return;
    var st = estimateStateForStart();
    var v = st.v;
    btn.disabled = !st.ready;
    btn.setAttribute('aria-disabled', st.ready ? 'false' : 'true');
    btn.textContent = state.exec.active ? '执行中…' : '开始测试';
    var text = '';
    var cls = '';
    if (state.exec.active) {
      text = '批次正在执行，已禁止重复启动；请在进度面板等待终态或点击停止。';
      cls = '';
    } else if (state.knownRunningRunId) {
      text = '有批次正在运行：可在上方概览查看进度或先停止，避免重复启动。';
      cls = 'warn';
    } else if (state.confirm) {
      text = '请在确认框中确认；取消不会发出任何请求。';
    } else if (v.errors.length) {
      text = '请先修正上方列出的配置问题（字段错误）。';
      cls = 'warn';
    } else if (v.keyErrors.length) {
      text = '开始前还需填写 API Key：' + v.keyErrors.map(function (e) { return e.short; }).join('、') + '。';
      cls = 'warn';
    } else if (state.estimateLoading || state.estimatePending) {
      text = '正在估算调用数与费用（本地计算，0 次模型调用）…';
    } else if (state.estimateError) {
      text = '估算失败，请按上方错误修正后重试。';
      cls = 'warn';
    } else if (state.estimate && state.estimateVersion === state.configVersion) {
      text = '估算不花钱；点击「开始测试」后还需在确认框中确认，确认后才会发出请求。';
      cls = 'ok';
    } else {
      text = '等待最新估算完成…';
    }
    hint.textContent = text;
    hint.className = 'ce-start-hint' + (cls ? ' ' + cls : '');
  }

  function invalidateEstimate() {
    if (state.estimateTimer) { clearTimeout(state.estimateTimer); state.estimateTimer = null; }
    state.configVersion += 1;
    state.estimate = null;
    state.estimateVersion = -1;
    state.estimateError = null;
    state.estimateLoading = false;
    state.estimatePending = false;
  }

  function scheduleEstimate() {
    if (state.estimateTimer) { clearTimeout(state.estimateTimer); state.estimateTimer = null; }
    var v = validateConfig();
    if (v.errors.length) {
      state.estimatePending = false;
      state.estimateLoading = false;
      renderEstimate();
      updateStartState();
      return;
    }
    state.estimatePending = true;
    renderEstimate();
    updateStartState();
    state.estimateTimer = setTimeout(function () { state.estimateTimer = null; runEstimate(); }, ESTIMATE_DEBOUNCE_MS);
  }

  /** 进入伴侣配置视图时确保首屏会自动估算一次（只补空，不覆盖进行中的估算/已就绪的估算）。 */
  function ensureEstimateScheduled() {
    if (state.estimateTimer) return;
    if (state.estimateLoading || state.estimatePending) return;
    if (state.estimate && state.estimateVersion === state.configVersion) return;
    if (state.estimateError) return; // 失败后等用户改配置再重算，避免自动重试循环
    scheduleEstimate();
  }

  async function runEstimate() {
    if (state.estimateTimer) { clearTimeout(state.estimateTimer); state.estimateTimer = null; }
    var v = validateConfig();
    if (v.errors.length) {
      state.estimatePending = false;
      state.estimateLoading = false;
      renderEstimate();
      updateStartState();
      return;
    }
    var version = state.configVersion;
    state.estimateLoading = true;
    state.estimatePending = true;
    renderEstimate();
    updateStartState();
    try {
      var out = await apiRequest('POST', '/estimate', v.payload);
      if (version !== state.configVersion) return; // 旧配置的响应作废
      state.estimate = out;
      state.estimateVersion = version;
      state.estimateError = null;
      state.estimateLoading = false;
      state.estimatePending = false;
    } catch (err) {
      if (version !== state.configVersion) return;
      state.estimate = null;
      state.estimateVersion = -1;
      state.estimateError = {
        message: err && err.message ? err.message : '估算失败',
        fields: err && Array.isArray(err.fields) ? err.fields : [],
        code: err && err.code ? err.code : 'ESTIMATE_FAILED',
        status: err && err.status ? err.status : 0
      };
      state.estimateLoading = false;
      state.estimatePending = false;
    }
    if (state.view === 'config') { renderEstimate(); updateStartState(); }
  }

  function onConfigEdited(opts) {
    opts = opts || {};
    savePrefs();
    if (opts.invalidate !== false) {
      invalidateEstimate();
      scheduleEstimate();
    }
    updateStartState();
  }

  /* ────────────────────────── 页面骨架 ────────────────────────── */

  function field(labelText, control, cls, extra) {
    return h('label', { class: 'ce-field' + (cls ? ' ' + cls : ''), title: extra && extra.title ? extra.title : null },
      h('span', {}, labelText), control);
  }

  function buildSkeleton() {
    var root = $id('companionRoot');
    if (!root) return;
    clearNode(root);

    // 顶部说明
    var hero = h('div', { class: 'ce-hero' },
      h('div', {},
        h('div', { class: 'ce-hero-title' }, '伴侣选型'),
        h('p', { class: 'ce-hero-sub' }, '在同一套题包、同一条件下匿名对比候选与参照：先看粗估与确认，再执行快筛/复选，逐张盲评后才揭榜并生成报告。')),
      h('div', { class: 'ce-hero-meta' },
        h('span', { class: 'ce-pill accent' }, '1 个参照 + 1–3 个候选'),
        h('span', { class: 'ce-pill' }, '最多 6 张人工盲评卡'),
        h('span', { class: 'ce-pill muted' }, '估算 0 调用'),
        h('span', { class: 'ce-pill muted', id: 'ceSuiteMeta' }, '题包 companion-v1')));

    // 内部视图导航
    var subnav = h('nav', { class: 'ce-subnav', 'aria-label': '伴侣选型内部视图' },
      [['config', '配置与运行'], ['review', '人工盲评'], ['report', '报告'], ['history', '历史']].map(function (it) {
        return h('button', {
          type: 'button', class: 'ce-subnav-btn' + (it[0] === 'config' ? ' is-active' : ''), 'data-ce-view': it[0],
          'aria-controls': { config: 'ceConfigView', review: 'ceReview', report: 'ceReport', history: 'ceHistory' }[it[0]],
          'aria-current': it[0] === 'config' ? 'page' : null
        }, it[1]);
      }));

    var errorBox = h('div', { id: 'ceError', class: 'ce-global-error', role: 'alert', 'aria-live': 'assertive', hidden: true });

    // ── 配置视图 ──
    var referenceBlock = h('div', { class: 'ce-model-block', 'data-ce-role': 'reference', 'data-ce-reference-row': '1' },
      h('div', { class: 'ce-row-head' },
        h('span', { class: 'ce-role-tag' }, '参照（现任 / 基线）'),
        h('span', { class: 'ce-role-note' }, '对照组；不计入挑战者排名')),
      h('div', { id: 'ceReferenceFields' }));

    var candidateHead = h('div', { class: 'ce-row-head' },
      h('span', { class: 'ce-role-tag candidate' }, '候选'),
      h('span', { class: 'ce-role-note', id: 'ceCandidateCount' }, '候选 1 / 3'));

    var modelsPanel = h('section', { class: 'ce-panel' },
      h('div', { class: 'ce-panel-head' },
        h('div', { class: 'ce-panel-title' }, h('span', { class: 'ce-step' }, '1'), '参照与候选'),
        h('span', { class: 'ce-sub' }, '渠道只用于自动填入；API Key 仅存内存')),
      referenceBlock,
      candidateHead,
      h('div', { id: 'ceCandidateList' }),
      h('div', { class: 'ce-add-row' },
        h('button', { type: 'button', id: 'ceAddCandidate', class: 'ce-btn ghost small', 'data-ce-add-candidate': '1' }, '＋ 添加候选'),
        h('span', { class: 'ce-hint' }, '参照与候选不可同一渠道或完全相同路由；单价选填（每百万 token，输入/输出都填才计入费用估算）。')));

    // 裁判面板
    var judgeModeSelect = h('select', { id: 'ceJudgeMode', 'aria-label': '是否配置裁判模型' },
      h('option', { value: 'none' }, '无裁判（只做人工盲评与规则定位）'),
      h('option', { value: 'judge' }, '有裁判（匿名 A/B 成对判断 + 控制题自检）'));
    var judgePanel = h('section', { class: 'ce-panel', 'data-ce-role': 'judge', 'data-ce-judge-block': '1' },
      h('div', { class: 'ce-panel-head' },
        h('div', { class: 'ce-panel-title' }, h('span', { class: 'ce-step' }, '2'), '裁判模型'),
        h('span', { class: 'ce-sub' }, '0 或 1 个；首次/换裁判需 6 次自检')),
      h('div', { class: 'ce-options-grid', style: { marginBottom: '9px' } },
        field('裁判设置', judgeModeSelect, 'wide')),
      h('div', { id: 'ceJudgeFields' }),
      h('p', { class: 'ce-hint', style: { marginTop: '8px' } }, '建议裁判与被测模型不同厂商/系列；同模型或同系列会收到自评偏差警告。无裁判时不做自动选型，报告只给人工票与缺口。'));

    // 运行设置面板
    var prioritySel = h('select', { id: 'cePriority', 'aria-label': '主要用途 priority' },
      h('option', { value: 'im' }, 'IM · 即时消息优先'),
      h('option', { value: 'rp' }, 'RP · 角色扮演优先'),
      h('option', { value: 'split' }, '均衡 · 两条业务线并重（split）'));
    var runModeSel = h('select', { id: 'ceRunMode', 'aria-label': '运行模式 mode' },
      h('option', { value: 'screen' }, '快筛（仅短题，不进多轮复选）'),
      h('option', { value: 'full' }, '完整（快筛 + 多轮复选）'));
    var reviewLimitSel = h('select', { id: 'ceReviewLimit', 'aria-label': '人工盲评上限 reviewLimit' });
    var finalistSel = h('select', { id: 'ceFinalist', 'aria-label': '复选对象 finalist' });
    var tempInput = h('input', { type: 'number', id: 'ceTemperature', min: '0', max: '2', step: '0.1', inputmode: 'decimal', 'aria-label': '温度 temperature' });
    var maxTokensInput = h('input', { type: 'number', id: 'ceSettingsMaxTokens', min: '120', max: '2000', step: '10', inputmode: 'numeric', 'aria-label': '生成输出上限 maxTokens' });
    var settingsPanel = h('section', { class: 'ce-panel' },
      h('div', { class: 'ce-panel-head' },
        h('div', { class: 'ce-panel-title' }, h('span', { class: 'ce-step' }, '3'), '运行设置'),
        h('span', { class: 'ce-sub' }, '默认值来自服务端 /options')),
      h('div', { class: 'ce-options-grid' },
        field('主要用途 priority', prioritySel),
        field('运行模式 mode', runModeSel),
        field('人工盲评上限 reviewLimit', reviewLimitSel),
        field('复选对象 finalist', h('div', {}, finalistSel, h('span', { class: 'ce-hint', style: { display: 'block', marginTop: '4px' } }, '无裁判 + 3–4 模型 + 完整模式时必须指定候选，否则不能估算/开始。')))),
      h('details', { id: 'ceAdvanced', class: 'ce-advanced' },
        h('summary', {}, '高级参数（temperature / maxTokens）'),
        h('div', { class: 'ce-advanced-body' },
          h('div', { class: 'ce-row-grid' },
            field('温度 temperature（0–2，0 有效）', tempInput, 'ce-f-half'),
            field('单轮输出上限 maxTokens（120–2000）', maxTokensInput, 'ce-f-half')),
          h('p', { class: 'ce-hint', style: { marginTop: '7px' } }, '同一批使用相同参数；默认 temperature=0.8、maxTokens=400。裁判参数由服务端固定，不在页面修改。'))));

    var configView = h('section', { id: 'ceConfigView', class: 'ce-view', 'data-ce-view-panel': 'config', 'aria-label': '伴侣选型配置与运行' },
      h('div', { id: 'ceInProgress', class: 'ce-inprogress' }),
      h('div', { id: 'ceProgress', class: 'ce-progress', role: 'status', 'aria-live': 'polite', hidden: true }),
      h('div', { class: 'ce-config-layout' },
        h('div', { class: 'ce-config-col' }, modelsPanel),
        h('div', { class: 'ce-config-col' }, judgePanel, settingsPanel)),
      h('div', { id: 'ceEstimate', class: 'ce-estimate', 'data-ce-estimate-state': 'idle', 'aria-live': 'polite' }),
      h('div', { class: 'ce-start-bar' },
        h('span', { id: 'ceStartHint', class: 'ce-start-hint' }, '正在读取配置…'),
        h('button', { type: 'button', id: 'ceStartBtn', class: 'ce-btn primary', disabled: true, 'aria-disabled': 'true' }, '开始测试')));

    // ── 其他视图容器（内容由 render* 按需生成）──
    var reviewView = h('section', { id: 'ceReview', class: 'ce-view', 'data-ce-view-panel': 'review', 'aria-label': '人工盲评', hidden: true });
    var reportView = h('section', { id: 'ceReport', class: 'ce-view', 'data-ce-view-panel': 'report', 'aria-label': '伴侣选型报告', hidden: true });
    var historyView = h('section', { id: 'ceHistory', class: 'ce-view', 'data-ce-view-panel': 'history', 'aria-label': '伴侣选型历史记录', hidden: true });

    // ── 自建确认层（开始前确认 / 删除确认）；初始 hidden ──
    var confirmOverlay = h('div', { id: 'ceConfirm', class: 'ce-overlay', hidden: true });
    var deleteOverlay = h('div', { id: 'ceDeleteConfirm', class: 'ce-overlay', hidden: true });

    var toastHost = h('div', { class: 'ce-toast-host', 'aria-live': 'polite', 'aria-atomic': 'false' });

    root.appendChild(hero);
    root.appendChild(subnav);
    root.appendChild(errorBox);
    root.appendChild(configView);
    root.appendChild(reviewView);
    root.appendChild(reportView);
    root.appendChild(historyView);
    root.appendChild(confirmOverlay);
    root.appendChild(deleteOverlay);
    root.appendChild(toastHost);
  }

  function setView(name) {
    var ids = { config: 'ceConfigView', review: 'ceReview', report: 'ceReport', history: 'ceHistory' };
    if (!ids[name]) name = 'config';
    state.view = name;
    Object.keys(ids).forEach(function (k) {
      var el = $id(ids[k]);
      if (el) el.hidden = k !== name;
    });
    var root = $id('companionRoot');
    if (!root) return;
    var btns = root.querySelectorAll('.ce-subnav [data-ce-view]');
    for (var i = 0; i < btns.length; i += 1) {
      var on = btns[i].getAttribute('data-ce-view') === name;
      btns[i].classList.toggle('is-active', on);
      if (on) btns[i].setAttribute('aria-current', 'page'); else btns[i].removeAttribute('aria-current');
    }
  }

  function renderReviewPlaceholder() {
    var host = $id('ceReview');
    if (!host) return;
    clearNode(host);
    host.appendChild(h('div', { class: 'ce-empty' },
      h('strong', {}, '还没有打开的盲评批次'),
      h('p', {}, '人工盲评只在一个批次完成生成、进入待盲评后出现。请从「配置与运行」的进行中概览或「历史」里点「继续盲评」；刷新页面不会自动恢复付费生成。'),
      h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
        h('button', { type: 'button', class: 'ce-btn', 'data-ce-goto': 'history' }, '打开历史'),
        h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'config' }, '返回配置'))));
  }

  function renderReportPlaceholder() {
    var host = $id('ceReport');
    if (!host) return;
    clearNode(host);
    host.appendChild(h('div', { class: 'ce-empty' },
      h('strong', {}, '还没有打开的已揭榜报告'),
      h('p', {}, '报告只在揭榜后生成。可在「历史」里对已揭榜批次点「查看报告」，或在盲评全部提交后点「揭榜并看报告」。'),
      h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
        h('button', { type: 'button', class: 'ce-btn', 'data-ce-goto': 'history' }, '打开历史'),
        h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'config' }, '返回配置'))));
  }

  /* ────────────────────────── 全局提示 / 错误 ────────────────────────── */

  function setError(message) {
    var box = $id('ceError');
    if (!box) return;
    clearNode(box);
    box.appendChild(h('span', { class: 'ce-error-text' }, String(message || '操作失败')));
    box.appendChild(h('button', { type: 'button', class: 'ce-error-close', 'data-ce-error-close': '1', 'aria-label': '关闭错误提示' }, '关闭'));
    box.hidden = false;
  }

  function clearError() {
    var box = $id('ceError');
    if (!box) return;
    box.hidden = true;
    clearNode(box);
  }

  function showToast(message, type) {
    var host = $id('companionRoot') ? $id('companionRoot').querySelector('.ce-toast-host') : null;
    if (!host) return;
    var el = h('div', { class: 'ce-toast' + (type ? ' ' + type : ''), role: 'status' }, String(message || ''));
    host.appendChild(el);
    while (host.childNodes.length > 4) host.removeChild(host.firstChild);
    setTimeout(function () {
      if (!el.parentNode) return;
      el.parentNode.removeChild(el);
    }, type === 'err' ? 6500 : 3800);
  }

  /* ────────────────────────── 模式切换 ────────────────────────── */

  function optionsAvailable() {
    return !!(state.opts && state.opts.available === true);
  }

  function setModeReason(text) {
    var el = $id('ceModeReason');
    if (!el) return;
    el.textContent = text || '';
  }

  function setModeButtons(mode) {
    var btns = document.querySelectorAll('.ce-mode-switch [data-ce-mode]');
    for (var i = 0; i < btns.length; i += 1) {
      var on = btns[i].getAttribute('data-ce-mode') === mode;
      btns[i].classList.toggle('is-active', on);
      btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  /** 保证经典当前页签可见：直接设置 hidden 兜底，并 click 一次让旧 switchTab 走自己的副作用。 */
  function showClassicTab() {
    var tabs = $id('tabs');
    var buttons = tabs ? Array.prototype.slice.call(tabs.querySelectorAll('button[data-tab]')) : [];
    var names = ['run', 'result', 'human', 'calib'];
    if (!buttons.length) {
      names.forEach(function (t) { var sec = $id('tab-' + t); if (sec) sec.hidden = t !== 'run'; });
      return;
    }
    var active = null;
    for (var i = 0; i < buttons.length; i += 1) if (buttons[i].classList.contains('active')) { active = buttons[i]; break; }
    if (!active) for (var j = 0; j < buttons.length; j += 1) if (buttons[j].getAttribute('data-tab') === 'run') { active = buttons[j]; break; }
    if (!active) active = buttons[0];
    var name = active.getAttribute('data-tab') || 'run';
    buttons.forEach(function (b) { b.classList.toggle('active', b === active); });
    names.forEach(function (t) { var sec = $id('tab-' + t); if (sec) sec.hidden = t !== name; });
    try { active.click(); } catch (e) { /* 旧事件可能尚未绑定；上面的直接设置已兜底 */ }
    names.forEach(function (t) { var sec = $id('tab-' + t); if (sec) sec.hidden = t !== name; });
  }

  function applyModeDom(mode) {
    var root = $id('companionRoot');
    var tabs = $id('tabs');
    if (!root) return;
    var names = ['run', 'result', 'human', 'calib'];
    document.documentElement.setAttribute('data-ce-active-mode', mode);
    setModeButtons(mode);
    if (mode === 'companion') {
      root.hidden = false;
      if (tabs) tabs.hidden = true;
      names.forEach(function (t) { var sec = $id('tab-' + t); if (sec) sec.hidden = true; });
    } else {
      root.hidden = true;
      if (tabs) tabs.hidden = false;
      showClassicTab();
    }
  }

  function setModeParam(mode) {
    try {
      var url = new URL(location.href);
      if (url.searchParams.get('mode') !== mode) {
        url.searchParams.set('mode', mode);
        history.replaceState(null, '', url.pathname + url.search + url.hash);
      }
    } catch (e) { /* 老浏览器忽略 */ }
  }

  function renderCurrentViewForModeEntry() {
    if (state.view === 'review') {
      if (state.review && state.reviewRunId) renderReview(); else renderReviewPlaceholder();
    } else if (state.view === 'report') {
      if (state.report && state.reportRunId) renderReport(); else renderReportPlaceholder();
    } else if (state.view === 'history') {
      setView('history');
      if (state.historyTab === 'classic') loadClassicHistory(); else loadCompanionHistory({ reset: true });
    } else {
      setView('config');
      renderInProgress();
      renderEstimate();
      updateStartState();
      renderProgress();
      ensureEstimateScheduled();
    }
  }

  function switchMode(mode, opts) {
    opts = opts || {};
    if (mode !== 'companion' && mode !== 'classic') mode = 'classic';
    if (mode === 'companion' && !optionsAvailable()) mode = 'classic';
    state.mode = mode;
    if (mode === 'companion' && state.exec.active) state.exec.userAway = false;
    if (mode === 'classic' && state.exec.active) state.exec.userAway = true;
    applyModeDom(mode);
    if (opts.updateUrl !== false) setModeParam(mode);
    if (mode === 'companion') {
      renderCurrentViewForModeEntry();
      refreshInProgress();
    }
  }

  async function handleModeClick(mode) {
    if (mode === 'classic') {
      if (optionsAvailable()) setModeReason('');
      switchMode('classic');
      return;
    }
    if (state.mode === 'companion' && optionsAvailable()) return;
    if (state.optsStatus === 'loading') {
      setModeReason('正在检查伴侣选型是否可用…');
      return;
    }
    if (optionsAvailable()) {
      setModeReason('');
      switchMode('companion');
      return;
    }
    setModeReason('正在尝试连接伴侣选型服务…');
    await loadOptions({ fromUser: true });
  }

  async function retryOptionsAfterUnavailable() {
    try {
      var data = await fetchOptions();
      state.opts = data;
      state.optsStatus = 'ok';
      if (data.available !== true) {
        state.optsError = data.reason ? String(data.reason) : '当前未启用或题库不可用';
        setModeReason('伴侣选型暂不可用：' + state.optsError + '（已留在经典评估）');
        switchMode('classic');
        return;
      }
      initConfigState();
      renderConfigRows();
      if (state.mode === 'classic') {
        renderEstimate();
      } else {
        renderEstimate();
        updateStartState();
        ensureEstimateScheduled();
      }
    } catch (err) {
      state.optsStatus = 'error';
      state.optsError = (err && err.friendly) ? err.friendly : '无法连接新版服务，已留在经典评估。';
      state.opts = null;
      setModeReason(state.optsError);
      switchMode('classic');
    }
  }

  async function loadOptions(opts) {
    opts = opts || {};
    state.optsStatus = 'loading';
    if (opts.fromUser || state.explicitMode === 'companion') setModeReason('正在检查伴侣选型是否可用…');
    try {
      var data = await fetchOptions();
      state.opts = data;
      state.optsStatus = 'ok';
      state.optsError = '';
      if (data.available !== true) {
        state.optsError = data.reason ? String(data.reason) : '当前未启用或题库不可用';
        setModeReason('伴侣选型暂不可用：' + state.optsError + '（已留在经典评估）');
        state.mode = 'classic';
        applyModeDom('classic');
        setModeParam('classic');
        return;
      }
      initConfigState();
      renderConfigRows();
      var meta = $id('ceSuiteMeta');
      if (meta) {
        var v = data.versions || {};
        meta.textContent = '题包 ' + (v.suiteVersion || SUITE_ID) + (data.counts && data.counts.shortCases != null ? ' · ' + data.counts.shortCases + ' 简答 / ' + (data.counts.dialogues != null ? data.counts.dialogues : '—') + ' 多轮' : '');
      }
      if (opts.fromUser || state.explicitMode !== 'classic') {
        setModeReason('');
        switchMode('companion');
      } else {
        setModeReason('');
        renderEstimate();
        updateStartState();
      }
    } catch (err) {
      state.optsStatus = 'error';
      state.opts = null;
      state.optsError = (err && err.friendly) ? err.friendly : '新版服务不可用，已留在经典评估。';
      setModeReason(state.optsError);
      state.mode = 'classic';
      applyModeDom('classic');
      if (state.explicitMode !== 'classic') setModeParam('classic');
    }
  }

  /* ────────────────────────── 内部视图切换 ────────────────────────── */

  function handleSubnav(name) {
    if (['config', 'review', 'report', 'history'].indexOf(name) < 0) name = 'config';
    if (state.exec.active && name !== 'config') {
      state.exec.userAway = true;
      if (state.exec.polling) {
        state.exec.token += 1; // 取消只读轮询（不会重新计费）
        state.exec.polling = false;
        state.exec.active = false;
        state.exec.disconnected = true;
        state.exec.message = '已停止查看进度；任务可能仍在运行，可到「历史」查看最新状态。';
        renderProgress();
        updateStartState();
      }
    }
    if (name === 'config' && state.exec.active) state.exec.userAway = false;
    if (name === 'history') {
      setView('history');
      if (state.historyTab === 'classic') loadClassicHistory(); else loadCompanionHistory({ reset: true });
      return;
    }
    if (name === 'config') {
      setView('config');
      renderEstimate();
      updateStartState();
      renderProgress();
      renderInProgress();
      refreshInProgress();
      ensureEstimateScheduled();
      return;
    }
    if (name === 'review') {
      setView('review');
      if (state.review && state.reviewRunId) renderReview(); else renderReviewPlaceholder();
      return;
    }
    setView('report');
    if (state.report && state.reportRunId) renderReport(); else renderReportPlaceholder();
  }

  /* ────────────────────────── 配置事件 ────────────────────────── */

  function rowStateFromEl(rowEl) {
    if (!rowEl) return null;
    var role = rowEl.getAttribute('data-ce-role');
    if (role === 'candidate') return rowByRole('candidate', rowEl.getAttribute('data-ce-alias'));
    return rowByRole(role);
  }

  function addCandidate() {
    if (state.candidates.length >= maxCandidates()) return;
    var used = {};
    state.candidates.forEach(function (c) { used[c.alias] = true; });
    var alias = '';
    for (var i = 1; i <= 3; i += 1) if (!used['m' + i]) { alias = 'm' + i; break; }
    if (!alias) return;
    state.candidates.push(blankRow(alias));
    renderConfigRows();
    onConfigEdited();
  }

  function removeCandidate(alias) {
    if (state.candidates.length <= 1) return;
    var idx = -1;
    for (var i = 0; i < state.candidates.length; i += 1) if (state.candidates[i].alias === alias) { idx = i; break; }
    if (idx < 0) return;
    state.candidates.splice(idx, 1);
    renderConfigRows();
    onConfigEdited();
  }

  function onStartClick() {
    var st = estimateStateForStart();
    if (!st.ready) { updateStartState(); return; }
    openConfirm();
  }

  function onInProgressAction(btn) {
    var action = btn.getAttribute('data-ce-inprogress-action');
    var runId = btn.getAttribute('data-ce-inprogress-id') || '';
    if (action === 'refresh') { refreshInProgress(); return; }
    if (!runId) return;
    if (action === 'progress') {
      var run = null;
      var runs = state.inProgress.runs || [];
      for (var i = 0; i < runs.length; i += 1) if (runs[i].runId === runId) { run = runs[i]; break; }
      attachProgress(runId, run || null);
      return;
    }
    if (action === 'review') { openReview(runId); return; }
    if (action === 'stop') { stopRunInline(runId, state.inProgress.stopping, renderInProgress); return; }
  }

  function onProgressAction(btn) {
    var action = btn.getAttribute('data-ce-progress-action');
    var exec = state.exec;
    if (action === 'history') {
      var target = exec.terminalRunId || exec.runId || '';
      if (exec.polling) exec.token += 1;
      exec.active = false;
      exec.polling = false;
      exec.show = false;
      exec.terminalView = '';
      exec.userAway = false;
      renderProgress();
      updateStartState();
      state.historyTab = 'companion';
      state.history.expandedRunId = target;
      state.history.targetRunId = target;
      setView('history');
      loadCompanionHistory({ reset: true });
      return;
    }
    if (action === 'go') {
      var kind = exec.terminalView;
      var rid = exec.terminalRunId || exec.runId;
      if (!rid) return;
      state.exec = freshExec();
      renderProgress();
      updateStartState();
      if (kind === 'review') openReview(rid);
      else if (kind === 'report') openReport(rid);
      else {
        state.historyTab = 'companion';
        state.history.expandedRunId = rid;
        state.history.targetRunId = rid;
        setView('history');
        loadCompanionHistory({ reset: true });
      }
    }
  }

  /* ────────────────────────── 进行中概览 ────────────────────────── */

  function recomputeKnownRunning() {
    var runs = state.inProgress.runs || [];
    var running = null;
    for (var i = 0; i < runs.length; i += 1) if (runs[i] && runs[i].status === 'running') { running = runs[i]; break; }
    state.knownRunningRunId = running ? running.runId : '';
  }

  async function refreshInProgress() {
    if (!optionsAvailable()) return;
    state.inProgress.loading = true;
    renderInProgress();
    try {
      var out = await apiRequest('GET', '/runs?limit=20');
      state.inProgress.runs = Array.isArray(out.runs) ? out.runs : [];
      state.inProgress.error = '';
      recomputeKnownRunning();
    } catch (err) {
      state.inProgress.error = errText(err, '读取进行中任务失败');
    }
    state.inProgress.loading = false;
    renderInProgress();
    updateStartState();
  }

  function inProgressItem(run) {
    var runId = run.runId || '';
    var stopping = !!state.inProgress.stopping[runId] || run.status === 'stopping';
    var isRunning = run.status === 'running' || run.status === 'stopping';
    var statusText = stopping && run.status === 'running' ? '正在停止…' : statusLabel(run.status);
    var meta = [];
    meta.push(stageLabel(run.stage));
    if (run.review && run.review.total != null) meta.push('盲评 ' + fmtInt(run.review.answered) + ' / ' + fmtInt(run.review.total));
    if (run.progress) meta.push('已尝试 ' + fmtInt(run.progress.attempted) + ' / ' + fmtInt(run.progress.maxCalls));
    if (run.updatedAt) meta.push('更新 ' + fmtTime(run.updatedAt));

    var actions = h('div', { class: 'ce-inprogress-actions' });
    if (isRunning) {
      actions.appendChild(h('button', {
        type: 'button', class: 'ce-btn small', 'data-ce-inprogress-action': 'progress',
        'data-ce-inprogress-id': runId, 'aria-label': '查看运行中批次 ' + runId + ' 的进度'
      }, '查看进度'));
      var canStop = run.actions ? run.actions.canStop !== false : true;
      if (canStop) {
        actions.appendChild(h('button', {
          type: 'button', class: 'ce-btn small danger', 'data-ce-inprogress-action': 'stop',
          'data-ce-inprogress-id': runId, disabled: stopping,
          'aria-label': stopping ? '正在停止批次' : '停止运行中的批次'
        }, stopping ? '正在停止…' : '停止'));
      }
    } else if (run.status === 'reviewing') {
      actions.appendChild(h('button', {
        type: 'button', class: 'ce-btn small primary', 'data-ce-inprogress-action': 'review',
        'data-ce-inprogress-id': runId, 'aria-label': '继续盲评批次 ' + runId
      }, '继续盲评'));
    }

    return h('div', { class: 'ce-inprogress-item', 'data-ce-inprogress-run': runId },
      h('div', { class: 'ce-inprogress-main' },
        h('span', { class: 'ce-badge ' + (stopping && run.status === 'running' ? 'warn' : statusTone(run.status)) }, statusText),
        h('span', { class: 'ce-inprogress-meta ce-mono' }, runId),
        h('span', { class: 'ce-inprogress-meta' }, meta.join(' · '))),
      actions);
  }

  function renderInProgress() {
    var host = $id('ceInProgress');
    if (!host) return;
    clearNode(host);
    host.appendChild(h('div', { class: 'ce-inprogress-head' },
      h('span', { class: 'ce-inprogress-title' }, '进行中与待盲评'),
      h('span', { class: 'ce-sub' }, state.inProgress.loading ? '正在读取…' : '首屏概览 · 每次刷新重新读取'),
      h('span', { class: 'ce-spacer' }),
      h('button', { type: 'button', class: 'ce-btn ghost small', 'data-ce-inprogress-action': 'refresh', disabled: state.inProgress.loading }, state.inProgress.loading ? '刷新中…' : '刷新')));
    if (state.inProgress.error) {
      host.appendChild(h('div', { class: 'ce-inprogress-note' }, '读取进行中任务失败：' + state.inProgress.error + '（不影响配置；可点「刷新」重试）'));
      return;
    }
    var runs = state.inProgress.runs || [];
    var active = runs.filter(function (r) { return r && (r.status === 'running' || r.status === 'stopping' || r.status === 'reviewing'); });
    if (state.inProgress.loading && !runs.length) {
      host.appendChild(h('div', { class: 'ce-inprogress-note ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在读取进行中任务…'));
      return;
    }
    if (!active.length) {
      host.appendChild(h('div', { class: 'ce-inprogress-note' }, '当前没有进行中或待盲评的批次。已揭榜报告、已停止/失败/中断记录都在「历史」里；刷新页面不会自动重跑。'));
      return;
    }
    var list = h('div', { class: 'ce-inprogress-list' });
    active.slice(0, 5).forEach(function (run) { list.appendChild(inProgressItem(run)); });
    host.appendChild(list);
    if (active.length > 5) host.appendChild(h('div', { class: 'ce-inprogress-note' }, '这里只显示最近 5 个；全部记录见「历史」。'));
  }

  /* ────────────────────────── 开始前确认 ────────────────────────── */

  function maxCallsValid(c) {
    if (!c) return false;
    var n = parseNumStrict(c.maxCalls);
    return n !== null && Number.isInteger(n) && n >= c.minCalls;
  }

  function validateConfirmMax() {
    var c = state.confirm;
    if (!c) return false;
    var ok = maxCallsValid(c);
    var btn = $id('ceConfirmStart');
    if (btn) btn.disabled = !!c.busy || !ok;
    var hint = $id('ceMaxCallsHint');
    if (hint) {
      if (ok) { hint.textContent = '不少于 ' + fmtInt(c.minCalls) + '；可调大'; hint.className = 'ce-hint'; }
      else { hint.textContent = '必须是不小于 ' + fmtInt(c.minCalls) + ' 的整数（服务端会以 422 拒绝过低额度）'; hint.className = 'ce-hint warn'; }
    }
    return ok;
  }

  function setConfirmBusyUi(busy) {
    var overlay = $id('ceConfirm');
    if (!overlay) return;
    var c = state.confirm;
    var startBtn = $id('ceConfirmStart');
    var cancelBtn = $id('ceConfirmCancel');
    var closeBtn = overlay.querySelector('.ce-dialog-close');
    var maxIn = $id('ceMaxCalls');
    if (startBtn) { startBtn.disabled = !!busy || !(c && maxCallsValid(c)); startBtn.textContent = busy ? '正在启动…' : '确认开始'; }
    if (cancelBtn) cancelBtn.disabled = !!busy;
    if (closeBtn) closeBtn.disabled = !!busy;
    if (maxIn) maxIn.disabled = !!busy;
  }

  function renderConfirmError() {
    var c = state.confirm;
    var box = $id('ceConfirmError');
    if (!box || !c) return;
    if (c.error) { box.hidden = false; box.textContent = c.error; } else { box.hidden = true; box.textContent = ''; }
  }

  function updateModalClass() {
    var anyOpen = !!(state.confirm || state.deleteTarget);
    document.documentElement.classList.toggle('ce-modal-open', anyOpen);
  }

  function confirmChannelNode(roleLabel, m) {
    return h('div', { class: 'ce-confirm-channel' },
      h('span', { class: 'role' }, roleLabel),
      h('span', { class: 'name' }, m.label || m.model || '未命名'),
      h('span', { class: 'model' }, 'model: ' + (m.model || '—')),
      h('span', { class: 'host' }, 'host: ' + safeHost(m.url)));
  }

  function renderConfirm() {
    var overlay = $id('ceConfirm');
    if (!overlay) return;
    clearNode(overlay);
    var c = state.confirm;
    if (!c) return;
    var v = c.validation;
    var est = c.estimate;
    var calls = est.estimatedCalls || {};
    var minCalls = c.minCalls;
    var dialog = h('div', { class: 'ce-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ceConfirmTitle' });
    dialog.appendChild(h('div', { class: 'ce-dialog-head' },
      h('div', {},
        h('div', { class: 'ce-dialog-title', id: 'ceConfirmTitle' }, '确认开始测试'),
        h('div', { class: 'ce-dialog-sub' }, '确认后才会向以下渠道发出请求；取消不会产生任何请求。')),
      h('button', { type: 'button', class: 'ce-dialog-close', 'data-ce-confirm-close': '1', 'aria-label': '关闭确认框', disabled: c.busy }, '×')));

    var body = h('div', { class: 'ce-dialog-body' });

    var chSec = h('div', { class: 'ce-confirm-section' },
      h('div', { class: 'ce-confirm-section-title' }, '将发送到的渠道（API Key 只随本次请求，不在页面/本地存储中展示）'));
    v.payload.models.forEach(function (m, i) {
      chSec.appendChild(confirmChannelNode(i === 0 ? '参照' : ('候选 ' + i), m));
    });
    if (v.payload.judge) chSec.appendChild(confirmChannelNode('裁判', v.payload.judge));
    body.appendChild(chSec);

    var callSec = h('div', { class: 'ce-confirm-section' },
      h('div', { class: 'ce-confirm-section-title' }, '本次开销与自检'),
      h('ul', { class: 'ce-confirm-list' },
        h('li', {}, '生成 ', h('b', {}, fmtInt(calls.generation) + ' 次'), '（参照 + 候选；快筛短题，完整模式含多轮复选）'),
        h('li', {}, '裁判 ', h('b', {}, fmtInt(calls.judgment) + ' 次'), '（无裁判时为 0）'),
        h('li', {}, '控制题自检 ', h('b', {}, fmtInt(calls.control) + ' 次'), '：' + controlNote(est, v)),
        h('li', {}, '合计上限 ', h('b', {}, fmtInt(minCalls) + ' 次'), '（maxCalls 为硬上限；每次发送前先检查额度）')),
      h('div', { class: 'ce-maxcalls-row' },
        h('label', { for: 'ceMaxCalls' }, '本次 maxCalls 额度'),
        h('input', { type: 'number', id: 'ceMaxCalls', min: String(minCalls), step: '1', value: String(c.maxCalls), inputmode: 'numeric', 'aria-label': '本次 maxCalls 额度' }),
        h('span', { id: 'ceMaxCallsHint', class: 'ce-hint' }, '不少于 ' + fmtInt(minCalls) + '；可调大')));
    body.appendChild(callSec);

    body.appendChild(h('div', { class: 'ce-confirm-section' },
      h('div', { class: 'ce-confirm-section-title' }, '发送的文本范围'),
      h('ul', { class: 'ce-confirm-list' },
        h('li', {}, '固定题包：用户台词、固定历史（短题）或完整转录（多轮）；角色卡与关系设定。'),
        h('li', {}, '被测模型只收到题面与对话、并生成自己的回复（多轮时含本模型此前回复）；', h('b', {}, '不会收到评测规则、裁判标准、机评结论或候选身份。')),
        h('li', {}, '裁判（如有）会收到匿名 A/B 转录与裁判 rubric，用于成对判断；裁判同样看不到模型名。'),
        h('li', {}, '每轮生成的上下文本模型可见；不会把本轮其他候选的回复发给被测模型。'))));

    body.appendChild(h('div', { class: 'ce-confirm-section' },
      h('div', { class: 'ce-confirm-section-title' }, '费用提醒（估算不花钱）'),
      priceEstimateNodes(est.priceEstimate)));

    body.appendChild(h('div', { class: 'ce-confirm-notes' },
      h('div', { class: 'ce-confirm-warning' }, '估算不花钱；确认后已发出的请求无法撤回——停止只能阻止后续派发，已在途的请求仍可能计费。'),
      h('div', { class: 'ce-hint' }, '取消不会发出任何请求。失败/停止后重新测试必须新建批次并重新确认费用；页面不会自动重发。')));

    body.appendChild(h('div', { id: 'ceConfirmError', class: 'ce-inline-error', role: 'alert', hidden: !c.error }, c.error || ''));
    dialog.appendChild(body);

    dialog.appendChild(h('div', { class: 'ce-dialog-foot' },
      h('span', { class: 'ce-hint', style: { marginRight: 'auto', flex: '1 1 200px' } }, '调整 maxCalls 无需重新估算；修改配置会作废旧估算并需要重新确认。'),
      h('button', { type: 'button', id: 'ceConfirmCancel', class: 'ce-btn ghost', 'data-ce-confirm-cancel': '1', disabled: c.busy }, '取消'),
      h('button', { type: 'button', id: 'ceConfirmStart', class: 'ce-btn primary', disabled: c.busy || !maxCallsValid(c) }, c.busy ? '正在启动…' : '确认开始')));
    overlay.appendChild(dialog);
  }

  function openConfirm() {
    var st = estimateStateForStart();
    if (!st.ready || state.confirm) { updateStartState(); return; }
    var est = state.estimate;
    var minCalls = Number(est.estimatedCalls && est.estimatedCalls.max) || 1;
    state.confirm = {
      payload: JSON.parse(JSON.stringify(st.v.payload)),
      runtime: Object.assign({}, st.v.runtime),
      validation: st.v,
      estimate: est,
      fingerprint: est.planFingerprint,
      maxCalls: String(minCalls),
      minCalls: minCalls,
      requestId: newRequestId(),
      busy: false,
      error: '',
      lastFocus: document.activeElement
    };
    renderConfirm();
    var overlay = $id('ceConfirm');
    if (!overlay) return;
    overlay.hidden = false;
    updateModalClass();
    updateStartState();
    var cancel = $id('ceConfirmCancel');
    nextFrame(function () { if (cancel && typeof cancel.focus === 'function') cancel.focus(); });
  }

  function closeConfirm(force) {
    var c = state.confirm;
    if (!c) return;
    if (c.busy && !force) return;
    state.confirm = null;
    var overlay = $id('ceConfirm');
    if (overlay) { overlay.hidden = true; clearNode(overlay); }
    updateModalClass();
    updateStartState();
    var last = c.lastFocus;
    if (last && typeof last.focus === 'function' && document.contains(last)) { try { last.focus(); } catch (e) { /* 忽略 */ } }
  }

  /* ────────────────────────── 启动 → 流 / 轮询 ────────────────────────── */

  function scrollToProgress() {
    var p = $id('ceProgress');
    if (!p || p.hidden) return;
    nextFrame(function () { scrollIntoViewSafe(p, 'start'); });
  }

  function renderProgress() {
    var box = $id('ceProgress');
    if (!box) return;
    var exec = state.exec;
    if (!exec.show) { box.hidden = true; clearNode(box); return; }
    box.hidden = false;
    clearNode(box);
    var terminal = !exec.active && exec.terminalView;
    var stopping = !!(exec.stopRequested && exec.active);
    var stateAttr = terminal ? 'terminal' : stopping ? 'stopping' : exec.disconnected ? 'disconnected' : 'running';
    box.setAttribute('data-ce-progress-state', stateAttr);

    var stageText;
    if (stopping) stageText = '正在停止…';
    else if (terminal) stageText = exec.terminalStatus === 'reviewing' ? '盲评已就绪' : exec.terminalStatus === 'revealed' ? '报告已生成' : '批次已结束';
    else stageText = stageLabel(exec.stage || (exec.active ? 'connecting' : ''));
    if (!terminal && exec.disconnected && !exec.polling && exec.active) stageText = '连接中断，正在回读诊断';
    var max = Number(exec.maxCalls) || 0;
    var attempted = Number(exec.attempted) || 0;
    var pct = max > 0 ? Math.min(100, Math.round((attempted / max) * 100)) : 0;

    box.appendChild(h('div', { class: 'ce-progress-head' },
      h('span', { class: 'ce-badge ' + (stopping ? 'warn' : exec.disconnected || terminal ? 'muted' : 'info') }, stopping ? '正在停止…' : terminal ? statusLabel(exec.terminalStatus) : exec.disconnected ? '连接异常' : '执行中'),
      h('span', { class: 'ce-progress-stage', id: 'ceProgressStage' }, stageText),
      h('span', { class: 'ce-progress-count', id: 'ceProgressCount' }, '已尝试 ' + fmtInt(attempted) + ' / ' + fmtInt(max))));
    box.appendChild(h('div', { class: 'ce-progress-track', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(max || 1), 'aria-valuenow': String(attempted), 'aria-label': '已尝试调用数' },
      h('div', { class: 'ce-progress-fill', style: { width: pct + '%' } })));
    box.appendChild(h('div', { class: 'ce-progress-meta' },
      h('span', {}, '已尝试 ', h('b', {}, fmtInt(attempted))),
      h('span', {}, '已完成 ', h('b', {}, fmtInt(exec.completed))),
      h('span', {}, '失败 ', h('b', { id: 'ceProgressFailed' }, fmtInt(exec.failed))),
      h('span', {}, '上限 ', h('b', {}, fmtInt(max))),
      h('span', {}, '阶段 ', h('b', {}, stageLabel(exec.stage || '')))));
    if (exec.message) box.appendChild(h('div', { class: 'ce-progress-message', 'data-ce-progress-message': '1' }, exec.message));

    if (terminal) {
      box.appendChild(h('div', { class: 'ce-progress-actions' },
        h('button', { type: 'button', class: 'ce-btn primary', id: 'ceProgressGo', 'data-ce-progress-action': 'go' }, terminal === 'review' ? '进入盲评' : terminal === 'report' ? '查看报告' : '查看历史诊断'),
        h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-progress-action': 'history' }, '历史中查看')));
      box.appendChild(h('div', { class: 'ce-progress-rule' }, '批次已到终态；不会自动重跑。重新测试需新建批次并重新确认费用。'));
      return;
    }

    var actions = h('div', { class: 'ce-progress-actions' },
      h('button', { type: 'button', class: 'ce-btn danger', id: 'ceStopBtn', 'data-ce-progress-stop': '1', disabled: stopping || !exec.runId }, stopping ? '正在停止…' : '停止测试'));
    if (exec.runId) actions.appendChild(h('span', { class: 'ce-hint' }, '任务编号 ', h('span', { class: 'ce-mono' }, exec.runId)));
    else actions.appendChild(h('span', { class: 'ce-hint' }, '正在等待服务端分配任务编号…'));
    actions.appendChild(h('span', { class: 'ce-spacer' }));
    if (exec.disconnected) actions.appendChild(h('button', { type: 'button', class: 'ce-btn ghost small', 'data-ce-progress-action': 'history' }, '历史中查看'));
    box.appendChild(actions);
    box.appendChild(h('div', { class: 'ce-progress-rule' }, '执行中不显示模型表现、标签、完成顺序或费用。刷新页面不会自动重跑或重发，也不会自动恢复付费生成；断线时只按任务编号回读状态。'));
  }

  async function startFromConfirm() {
    var c = state.confirm;
    if (!c || c.busy) return;
    if (!maxCallsValid(c)) { validateConfirmMax(); return; }
    // 配置必须仍是生成该估算的版本（防止确认期间被改动）
    if (!state.estimate || state.estimateVersion !== state.configVersion || c.fingerprint !== state.estimate.planFingerprint) {
      closeConfirm(true);
      invalidateEstimate();
      scheduleEstimate();
      setError('配置在确认过程中发生了变化，旧估算已作废；请等待重新估算后再次确认。');
      return;
    }
    c.busy = true;
    c.error = '';
    renderConfirmError();
    setConfirmBusyUi(true);

    var reqId = c.requestId;
    var maxCalls = parseInt(String(c.maxCalls), 10);
    var body = Object.assign({}, c.payload, {
      requestId: reqId, planFingerprint: c.fingerprint, maxCalls: maxCalls, runtime: c.runtime
    });
    var ctrl = null;
    var headerTimer = null;
    var res = null;
    try {
      ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      if (ctrl) headerTimer = setTimeout(function () { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }, 30000);
      res = await fetch(API_BASE + '/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson, application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: 'same-origin',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
    } catch (e) {
      if (headerTimer) clearTimeout(headerTimer);
      await reconcileUnknownStart(reqId, '启动请求未收到响应（网络异常或 30 秒内未返回响应头）。');
      return;
    }
    if (!res.ok) {
      await handleStartHttpError(res);
      return;
    }
    var ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.indexOf('application/json') >= 0) {
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!data || data.ok !== true || !data.runId) {
        await reconcileUnknownStart(reqId, '启动响应不是预期的 JSON 结果。');
        return;
      }
      // 重复 requestId：服务端不重复扣费；接续该批次当前状态
      var existingRunId = data.runId;
      closeConfirm(true);
      state.exec = freshExec();
      showToast('该请求号已有对应批次（未重复扣费），正在接续当前状态…', 'ok');
      try {
        var existingRun = await fetchRun(existingRunId);
        await landFromRun(existingRunId, existingRun, { fromExisting: true });
      } catch (e2) {
        setError('已找到已有批次，但读取其状态失败：' + errText(e2) + ' 请到「历史」查看。');
        handleSubnav('history');
      }
      return;
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      await reconcileUnknownStart(reqId, '当前浏览器不支持流式读取响应。');
      return;
    }
    closeConfirm(true);
    startExecFromStream(res, reqId, maxCalls);
  }

  async function reconcileUnknownStart(requestId, why) {
    var found = await lookupRunByRequestId(requestId);
    var c = state.confirm;
    if (found && found.runId) {
      if (c) c.busy = false;
      closeConfirm(true);
      state.exec = freshExec();
      showToast('已按请求号找到该批次，正在接续显示（未重复扣费）。', 'ok');
      try {
        var detail = await fetchRun(found.runId);
        await landFromRun(found.runId, detail, { fromExisting: true });
      } catch (e) {
        setError('已找到批次但读取状态失败：' + errText(e) + ' 请到「历史」查看。');
        handleSubnav('history');
      }
      return;
    }
    if (!c) return;
    c.busy = false;
    c.error = why + ' 未能按请求号找到任务记录。可再次点击「确认开始」重试（复用同一请求号，重复请求不会重复扣费），或关闭后到「历史」核对；页面不会自动重发。';
    setConfirmBusyUi(false);
    renderConfirmError();
    updateStartState();
  }

  async function handleStartHttpError(res) {
    var c = state.confirm;
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    var code = (data && data.code) || ('HTTP_' + res.status);
    var msg = (data && (data.error || data.message)) || ('启动失败（HTTP ' + res.status + '）');
    var fields = data && Array.isArray(data.fields) ? data.fields : null;
    if (!c) return;
    c.busy = false;
    if (code === 'PLAN_CHANGED') {
      closeConfirm(true);
      setError('估算已过期（PLAN_CHANGED）。旧 planFingerprint 已作废，正在重新估算；请等待完成后再次确认。');
      invalidateEstimate();
      scheduleEstimate();
      return;
    }
    if (code === 'BUDGET_TOO_LOW') {
      var required = data && data.required != null ? Number(data.required) : NaN;
      c.error = msg;
      if (Number.isFinite(required) && required > 0) {
        c.error += ' 已填入最低额度 ' + fmtInt(required) + '，请再次确认后重试。';
        c.maxCalls = String(required);
        var maxIn = $id('ceMaxCalls');
        if (maxIn) { maxIn.value = String(required); maxIn.min = String(Math.max(c.minCalls, required)); }
      }
      setConfirmBusyUi(false);
      renderConfirmError();
      validateConfirmMax();
      return;
    }
    if (code === 'UNAVAILABLE') {
      closeConfirm(true);
      setError('伴侣选型当前不可用（UNAVAILABLE），正在重新检查可用性…');
      await retryOptionsAfterUnavailable();
      return;
    }
    if (code === 'INVALID_INPUT' || fields) {
      closeConfirm(true);
      var first = fields && fields[0] ? (localizeFieldPath(fields[0].path) + '：' + fields[0].message) : msg;
      setError('配置校验失败：' + first + ' 请修正后重新确认。');
      invalidateEstimate();
      scheduleEstimate();
      return;
    }
    if (code === 'REQUEST_ID_CONFLICT') {
      c.error = (errorCopyFor({ code: code }) || msg) + ' 请关闭本确认框后重新点「开始测试」（会生成新的请求号）。';
      setConfirmBusyUi(false);
      renderConfirmError();
      return;
    }
    c.error = (code === 'BUSY' ? (ERROR_COPY.BUSY || msg) : (msg || '启动失败')) + (code === 'BUSY' ? '' : ' 可再次点击「确认开始」重试（复用同一请求号，不会重复扣费）。');
    setConfirmBusyUi(false);
    renderConfirmError();
    if (code === 'BUSY') refreshInProgress();
  }

  function startExecFromStream(res, requestId, maxCalls) {
    var token = (state.exec.token || 0) + 1;
    state.exec = Object.assign(freshExec(), {
      show: true, active: true, runId: '', requestId: requestId, stage: 'connecting',
      maxCalls: maxCalls, token: token, source: 'stream'
    });
    clearError();
    if (state.view !== 'config') setView('config');
    updateStartState();
    renderProgress();
    scrollToProgress();
    readNdjson(res).then(function (result) {
      afterStream(token, requestId, result);
    }).catch(function (err) {
      afterStream(token, requestId, { ok: false, error: err, lines: 0 });
    });
  }

  async function readNdjson(res) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder('utf-8');
    var buf = '';
    var lines = 0;
    try {
      while (true) {
        var chunk = await reader.read();
        if (chunk.done) { buf += decoder.decode(); break; }
        buf += decoder.decode(chunk.value, { stream: true });
        var idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          var line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (line.trim()) { lines += 1; handleStreamLine(line); }
        }
      }
      var tail = buf.replace(/\r$/, '');
      if (tail.trim()) { lines += 1; handleStreamLine(tail); }
      return { ok: true, lines: lines };
    } catch (err) {
      return { ok: false, error: err, lines: lines };
    } finally {
      try { reader.releaseLock(); } catch (e) { /* 忽略 */ }
    }
  }

  function handleStreamLine(line) {
    var ev = null;
    try { ev = JSON.parse(line); } catch (e) { return; }
    if (!ev || typeof ev !== 'object') return;
    var exec = state.exec;
    if (!exec || exec.token !== state.exec.token) return;
    var changed = true;
    switch (ev.type) {
      case 'start':
        if (ev.runId) exec.runId = String(ev.runId);
        if (ev.maxCalls != null) exec.maxCalls = Number(ev.maxCalls) || exec.maxCalls;
        if (ev.stage) exec.stage = String(ev.stage);
        exec.status = 'running';
        break;
      case 'stage':
        if (ev.stage) exec.stage = String(ev.stage);
        break;
      case 'progress':
        if (ev.stage) exec.stage = String(ev.stage);
        if (ev.attempted != null) exec.attempted = Number(ev.attempted) || 0;
        if (ev.completed != null) exec.completed = Number(ev.completed) || 0;
        if (ev.failed != null) exec.failed = Number(ev.failed) || 0;
        if (ev.maxCalls != null) exec.maxCalls = Number(ev.maxCalls) || exec.maxCalls;
        break;
      case 'review_ready':
        if (ev.total != null) exec.reviewTotal = Number(ev.total) || 0;
        prefetchReviewForExec(exec);
        break;
      case 'ping':
        changed = false;
        break;
      case 'done':
        exec.terminal = { type: 'done', runId: ev.runId ? String(ev.runId) : exec.runId, status: ev.status || '', stoppedReason: ev.stoppedReason || '' };
        if (ev.runId) exec.runId = String(ev.runId);
        break;
      case 'error':
        exec.terminal = { type: 'error', runId: ev.runId ? String(ev.runId) : exec.runId, code: ev.code || 'INTERNAL', message: ev.message || '' };
        if (ev.runId) exec.runId = String(ev.runId);
        break;
      default:
        changed = false;
        break;
    }
    if (changed && state.view === 'config') renderProgress();
  }

  function prefetchReviewForExec(exec) {
    if (!exec || !exec.runId || exec.prefetchStarted) return;
    exec.prefetchStarted = true;
    var token = exec.token;
    var runId = exec.runId;
    fetchReview(runId).then(function (res) {
      if (state.exec && state.exec.token === token) state.exec.preloadedReview = res;
    }).catch(function () { /* 到 done 后再取；失败不致命 */ });
  }

  function fixedRunErrorText(code) {
    if (code === 'CONTROL_FAILED') return '裁判自检未通过，已在自检阶段停止，未产生生成费用。';
    if (code === 'PERSIST_FAILED') return '保存批次失败，已停止派发。';
    return '运行失败（' + (code || 'INTERNAL') + '）：批次未能完成。请到历史查看诊断；页面不会自动重试或重新计费。';
  }

  function fixedFromRun(run) {
    if (!run) return '运行失败：批次未能完成。请到历史查看诊断；页面不会自动重试或重新计费。';
    var err = run.error || {};
    var diag = run.diagnostic || {};
    var code = err.code || diag.code || '';
    if (code === 'CONTROL_FAILED') return '裁判自检未通过，已在自检阶段停止，未产生生成费用。请到历史查看诊断；页面不会自动重试。';
    if (code === 'PERSIST_FAILED') return '保存批次失败，已停止派发。请到历史查看诊断；页面不会自动重试。';
    if (code === 'RUN_INTERRUPTED' || code === 'INTERRUPTED' || run.status === 'interrupted') return '任务被中断（例如进程重启或历史残留）：未完成的付费调用不会自动重放。请到历史查看诊断；页面不会自动重试。';
    return '运行失败：批次未能完成。请到历史查看诊断；页面不会自动重试或重新计费。';
  }

  async function afterStream(token, requestId, result) {
    if (!state.exec || state.exec.token !== token) return;
    var exec = state.exec;
    var term = exec.terminal || null;
    if (term) {
      if (term.type === 'done') await finishFromDone(token, term.runId || exec.runId, requestId, term.status);
      else await handleRunError(token, { runId: term.runId || exec.runId, requestId: requestId, code: term.code, message: term.message });
      return;
    }
    if (exec.runId) {
      await startDisconnectRecovery(token, exec.runId);
      return;
    }
    exec.message = '连接中断，尚未收到任务编号；正在按请求号核对历史…';
    exec.disconnected = true;
    if (state.view === 'config') renderProgress();
    var found = await lookupRunByRequestId(requestId);
    if (!state.exec || state.exec.token !== token) return;
    if (found && found.runId) {
      exec.runId = found.runId;
      exec.disconnected = false;
      exec.message = '';
      await startDisconnectRecovery(token, found.runId);
      return;
    }
    exec.active = false;
    exec.disconnected = true;
    exec.message = '连接中断，未收到任务编号，也未能在历史中找到该请求对应的批次。不会自动重发或重新计费；请到「历史」查看核对。';
    renderProgress();
    updateStartState();
    refreshInProgress();
  }

  async function finishFromDone(token, runId, requestId, statusHint) {
    if (!state.exec || state.exec.token !== token) return;
    var exec = state.exec;
    if (!runId) {
      var found = await lookupRunByRequestId(requestId);
      if (!state.exec || state.exec.token !== token) return;
      if (found && found.runId) runId = found.runId;
      else {
        exec.active = false;
        exec.disconnected = true;
        exec.message = '运行已结束，但未收到任务编号，也未能在历史中找到记录。请到「历史」核对；页面不会自动重发或重新计费。';
        renderProgress();
        updateStartState();
        refreshInProgress();
        return;
      }
    }
    exec.runId = runId;
    var run = null;
    try {
      run = await fetchRun(runId);
    } catch (err) {
      if (!state.exec || state.exec.token !== token) return;
      exec.active = false;
      exec.disconnected = true;
      exec.message = '运行已结束（' + (statusHint || '终态未知') + '），但读取结果失败：' + errText(err) + '。请到「历史」查看；不会自动重试。';
      renderProgress();
      updateStartState();
      refreshInProgress();
      return;
    }
    if (!state.exec || state.exec.token !== token) return;
    if (run.status === 'running' || run.status === 'stopping') {
      await pollRun(token, runId, { maxPolls: DISCONNECT_POLL_MAX, source: 'disconnect' });
      return;
    }
    await landFromRun(runId, run);
  }

  async function startDisconnectRecovery(token, runId) {
    var exec = state.exec;
    if (!exec || exec.token !== token) return;
    exec.runId = runId;
    exec.disconnected = true;
    exec.message = '流连接中断或提前结束，未见终态；正在按任务编号回读状态（最多 ' + DISCONNECT_POLL_MAX + ' 次，每秒 1 次），不会自动重发或重新计费…';
    if (state.view === 'config') renderProgress();
    await pollRun(token, runId, { maxPolls: DISCONNECT_POLL_MAX, source: 'disconnect' });
  }

  function applyRunToExec(exec, run) {
    if (!run) return;
    exec.status = run.status || '';
    if (run.stage) exec.stage = run.stage;
    var p = run.progress || {};
    if (p.stage) exec.stage = p.stage;
    if (p.attempted != null) exec.attempted = Number(p.attempted) || 0;
    if (p.completed != null) exec.completed = Number(p.completed) || 0;
    if (p.failed != null) exec.failed = Number(p.failed) || 0;
    if (p.maxCalls != null) exec.maxCalls = Number(p.maxCalls) || exec.maxCalls;
    exec.actions = run.actions || null;
    if (run.review && run.review.total != null) exec.reviewTotal = run.review.total;
    if (exec.stopRequested && run.status !== 'running') exec.stopRequested = false;
  }

  async function pollRun(token, runId, opts) {
    opts = opts || {};
    var maxPolls = opts.maxPolls || DISCONNECT_POLL_MAX;
    var exec = state.exec;
    if (!exec || exec.token !== token) return;
    exec.polling = true;
    if (!exec.runId) exec.runId = runId;
    if (exec.source !== 'stream') { exec.active = true; exec.show = true; }
    exec.disconnected = exec.source === 'disconnect';
    for (var i = 0; i < maxPolls; i += 1) {
      if (!state.exec || state.exec.token !== token) return;
      exec.polls = i + 1;
      var run = null;
      var lastErr = null;
      try { run = await fetchRun(runId); } catch (err) { lastErr = err; }
      if (!state.exec || state.exec.token !== token) return;
      if (lastErr) {
        if (lastErr.status === 404) {
          exec.polling = false;
          exec.active = false;
          exec.disconnected = true;
          exec.message = '任务记录不存在或已被删除，无法继续读取状态。';
          renderProgress();
          updateStartState();
          return;
        }
        exec.message = '回读状态暂时失败（第 ' + (i + 1) + ' / ' + maxPolls + ' 次）：' + errText(lastErr) + '，将继续重试…';
        if (state.view === 'config') renderProgress();
        await sleep(1000);
        continue;
      }
      exec.disconnected = false;
      applyRunToExec(exec, run);
      if (state.view === 'config') renderProgress();
      if (run.status === 'running') {
        await sleep(1000);
        continue;
      }
      exec.polling = false;
      exec.active = false;
      await landFromRun(runId, run);
      return;
    }
    if (!state.exec || state.exec.token !== token) return;
    exec.polling = false;
    exec.active = false;
    exec.disconnected = true;
    exec.message = '连接中断，未能在 ' + maxPolls + ' 次回读内确认终态。任务可能仍在运行；请到「历史」查看最新状态。页面不会自动重发或重复扣费。';
    renderProgress();
    updateStartState();
    refreshInProgress();
  }

  function holdTerminal(kind, runId, status) {
    var exec = state.exec;
    exec.active = false;
    exec.polling = false;
    exec.terminalView = kind;
    exec.terminalStatus = status || '';
    exec.terminalRunId = runId;
    exec.show = true;
    exec.disconnected = false;
    exec.message = '';
    renderProgress();
    updateStartState();
    showToast(kind === 'review' ? '盲评已就绪：回到「配置与运行」顶部进度面板可进入盲评。' : kind === 'report' ? '报告已生成：回到「配置与运行」顶部进度面板可查看报告。' : '批次已到终态：回到「配置与运行」顶部进度面板可查看历史诊断。', 'ok');
  }

  async function landFromRun(runId, run, opts) {
    opts = opts || {};
    var exec = state.exec;
    exec.polling = false;
    var status = run ? run.status : '';
    if (status === 'running' || status === 'stopping') {
      exec.active = true;
      await pollRun(exec.token, runId, { maxPolls: RESUME_POLL_MAX, source: exec.source || 'resume' });
      return;
    }
    if (status === 'failed' || status === 'interrupted') setError(fixedFromRun(run));
    else if (status === 'stopped') clearError();
    var kind = status === 'reviewing' ? 'review' : status === 'revealed' ? 'report' : 'history';
    if (exec.userAway) {
      holdTerminal(kind, runId, status);
      await refreshInProgress();
      return;
    }
    exec.active = false;
    exec.show = false;
    exec.terminalView = '';
    exec.disconnected = false;
    exec.message = '';
    renderProgress();
    updateStartState();
    if (kind === 'review') {
      await openReview(runId, { prefetched: exec.preloadedReview || null });
    } else if (kind === 'report') {
      await openReport(runId, { run: run });
    } else {
      await goHistoryRun(runId, { run: run });
    }
    await refreshInProgress();
  }

  async function handleRunError(token, info) {
    if (!state.exec || state.exec.token !== token) return;
    var exec = state.exec;
    var msg = fixedRunErrorText(info.code);
    setError(msg);
    var runId = info.runId || '';
    if (!runId) {
      var found = await lookupRunByRequestId(info.requestId || exec.requestId);
      if (!state.exec || state.exec.token !== token) return;
      if (found && found.runId) runId = found.runId;
    }
    if (runId) {
      exec.runId = runId;
      var run = null;
      try { run = await fetchRun(runId); } catch (e) { run = null; }
      if (!state.exec || state.exec.token !== token) return;
      if (run && run.status !== 'running') {
        if (run.status === 'stopped') clearError(); else setError(msg);
        await landFromRun(runId, run);
        return;
      }
    }
    exec.active = false;
    exec.disconnected = true;
    exec.message = msg + ' 请到「历史」查看诊断；页面不会自动重开或重发。';
    renderProgress();
    updateStartState();
    refreshInProgress();
  }

  async function stopCurrentRun() {
    var exec = state.exec;
    if (!exec.active || exec.stopRequested || !exec.show) return;
    var runId = exec.runId;
    if (!runId) { showToast('尚未收到任务编号，暂时不能停止；请等待服务端事件。', 'warn'); return; }
    exec.stopRequested = true;
    exec.message = '';
    renderProgress();
    try {
      var res = await apiRequest('POST', '/runs/' + encodeURIComponent(runId) + '/stop', {});
      if (!state.exec || state.exec.token !== exec.token) return;
      if (res && res.stopping === true) {
        renderProgress(); // 保持“正在停止…”，等流 done 或轮询终态
        return;
      }
      // 服务端已不在运行：回读并落地
      var run = null;
      try { run = await fetchRun(runId); } catch (e) { run = null; }
      if (!state.exec || state.exec.token !== exec.token) return;
      if (run) { exec.stopRequested = false; await landFromRun(runId, run); return; }
      exec.stopRequested = false;
      exec.active = false;
      exec.disconnected = true;
      exec.message = '停止请求已返回，但读取任务状态失败。请到「历史」查看；不会自动重发。';
      renderProgress();
      updateStartState();
    } catch (err) {
      if (!state.exec || state.exec.token !== exec.token) return;
      if (err && err.code === 'NETWORK') {
        setError('停止请求未得到确认（网络异常）；仍在等待任务终态。若持续无终态，请到「历史」查看。');
        return;
      }
      exec.stopRequested = false;
      setError('停止失败：' + errText(err));
      renderProgress();
      updateStartState();
    }
  }

  async function attachProgress(runId, providedRun) {
    if (!runId) return;
    if (state.exec.active) { showToast('已有批次正在跟踪，请先等待其结束或停止。', 'warn'); return; }
    var run = providedRun || null;
    if (!run) {
      try { run = await fetchRun(runId); } catch (err) { setError('读取进度失败：' + errText(err)); return; }
    }
    if (run.status === 'reviewing') { await openReview(runId); return; }
    if (run.status === 'revealed') { await openReport(runId, { run: run }); return; }
    if (run.status !== 'running' && run.status !== 'stopping') {
      state.historyTab = 'companion';
      state.history.expandedRunId = runId;
      state.history.targetRunId = runId;
      state.history.diagCache[runId] = run;
      setView('history');
      await loadCompanionHistory({ reset: true });
      return;
    }
    var token = (state.exec.token || 0) + 1;
    var exec = freshExec();
    exec.show = true;
    exec.active = true;
    exec.runId = runId;
    exec.source = 'resume';
    exec.token = token;
    exec.stage = run.stage || 'screen';
    exec.actions = run.actions || null;
    exec.status = run.status;
    applyRunToExec(exec, run);
    state.exec = exec;
    clearError();
    setView('config');
    renderProgress();
    updateStartState();
    refreshInProgress();
    scrollToProgress();
    await pollRun(token, runId, { maxPolls: RESUME_POLL_MAX, source: 'resume' });
  }

  /** 历史概览 / 历史列表里的“停止”：不切视图，原地轮询终态后刷新列表。 */
  async function stopRunInline(runId, mapObj, rerender) {
    if (!runId || mapObj[runId]) return;
    mapObj[runId] = true;
    if (typeof rerender === 'function') rerender();
    try {
      var res = await apiRequest('POST', '/runs/' + encodeURIComponent(runId) + '/stop', {});
      if (res && res.stopping === true) {
        var settled = null;
        for (var i = 0; i < 25; i += 1) {
          await sleep(1000);
          try {
            var run = await fetchRun(runId);
            if (run.status !== 'running') { settled = run; break; }
          } catch (e) { if (e && e.status === 404) break; }
        }
        if (settled) showToast('批次已到终态：' + statusLabel(settled.status), settled.status === 'failed' || settled.status === 'interrupted' ? 'warn' : 'ok');
        else showToast('停止请求已提交，但尚未确认终态；请稍后刷新历史。', 'warn');
      } else if (res && res.status) {
        showToast('批次状态：' + statusLabel(res.status), res.status === 'failed' || res.status === 'interrupted' ? 'warn' : 'ok');
      }
    } catch (err) {
      setError('停止失败：' + errText(err));
    }
    delete mapObj[runId];
    await refreshInProgress();
    if (state.view === 'history') {
      try { await loadCompanionHistory({ reset: true }); } catch (e) { /* 忽略 */ }
    }
    renderInProgress();
    if (state.view === 'history') renderHistory();
  }

  /* ────────────────────────── 人工盲评 ────────────────────────── */

  function scrollToTopOfView(id) {
    var el = $id(id);
    if (!el || el.hidden) return;
    nextFrame(function () { scrollIntoViewSafe(el, 'start'); });
  }

  function applyReviewPayload(runId, res) {
    res = res || {};
    var prevCardId = state.review && state.review.card ? state.review.card.cardId : '';
    var next = {
      runId: runId,
      revision: res.revision != null ? res.revision : 0,
      answered: res.answered != null ? res.answered : 0,
      total: res.total != null ? res.total : 0,
      canUndo: !!res.canUndo,
      canReveal: !!res.canReveal,
      locked: !!res.locked,
      revealed: !!res.revealed,
      card: res.card || null
    };
    var nextCardId = next.card ? next.card.cardId : '';
    if (nextCardId !== prevCardId) {
      state.reviewTags = [];
      state.reviewExpanded = false;
    }
    state.review = next;
  }

  async function openReview(runId, opts) {
    opts = opts || {};
    if (!runId) return;
    var token = ++state.reviewToken;
    state.reviewRunId = runId;
    state.reviewLoading = true;
    state.reviewError = '';
    state.reviewBusy = false;
    state.reviewTags = [];
    state.reviewExpanded = false;
    state.reviewNotice = '';
    clearError();
    if (opts.prefetched && opts.prefetched.card !== undefined) {
      applyReviewPayload(runId, opts.prefetched);
      state.reviewLoading = false;
    } else {
      state.review = null;
    }
    setView('review');
    renderReview();
    scrollToTopOfView('ceReview');
    var res = null;
    try {
      res = await fetchReview(runId);
    } catch (err) {
      if (token !== state.reviewToken) return;
      state.reviewLoading = false;
      if (state.review && state.review.card) {
        state.reviewNotice = '刷新盲评状态失败：' + errText(err) + '（当前显示的卡片可能不是最新，可重试）';
      } else {
        state.reviewError = '读取盲评失败：' + errText(err);
      }
      if (state.view === 'review') renderReview();
      return;
    }
    if (token !== state.reviewToken) return;
    if (res.revealed || res.locked) {
      applyReviewPayload(runId, res);
      state.reviewLoading = false;
      if (res.revealed) {
        showToast('该批次已揭榜，票已锁定；正在打开报告…', 'ok');
        await openReport(runId);
        return;
      }
      if (state.view === 'review') renderReview();
      return;
    }
    applyReviewPayload(runId, res);
    state.reviewLoading = false;
    state.reviewError = '';
    state.reviewNotice = '';
    if (!state.review.card && !state.review.canReveal) {
      // 队列为空时可能已经自动揭榜；回读 run 确认
      try {
        var run = await fetchRun(runId);
        if (token !== state.reviewToken) return;
        if (run && run.status === 'revealed') { await openReport(runId, { run: run }); return; }
      } catch (e) { /* 保留空态/可刷新 */ }
    }
    if (state.view === 'review') renderReview();
  }

  function computeTurnView(card) {
    var map = new Map();
    function add(list, side) {
      (Array.isArray(list) ? list : []).forEach(function (t) {
        if (!t || t.turn === null || t.turn === undefined) return;
        var n = Number(t.turn);
        if (!Number.isFinite(n) || n < 1) return;
        if (!map.has(n)) map.set(n, { turn: n, left: null, right: null });
        map.get(n)[side] = t;
      });
    }
    add(card.left, 'left');
    add(card.right, 'right');
    var all = Array.from(map.keys()).sort(function (a, b) { return a - b; });
    if (!all.length) {
      var len = Math.max((card.left || []).length, (card.right || []).length, 1);
      for (var i = 1; i <= len; i += 1) {
        map.set(i, { turn: i, left: (card.left || [])[i - 1] || null, right: (card.right || [])[i - 1] || null });
      }
      all = Array.from(map.keys()).sort(function (a, b) { return a - b; });
    }
    var focusSorted = (Array.isArray(card.focusTurns) ? card.focusTurns : []).map(Number)
      .filter(function (n) { return Number.isFinite(n) && n >= 1; })
      .sort(function (a, b) { return a - b; });
    if (!focusSorted.length) focusSorted = [all.length ? all[0] : 1];
    var isLong = all.length > 1 || all[all.length - 1] > 1;
    var focusSet = new Set(focusSorted);
    var visibleSet = new Set();
    if (isLong) {
      focusSorted.forEach(function (f) {
        visibleSet.add(f);
        if (f - 1 >= 1) visibleSet.add(f - 1);
      });
    } else {
      all.forEach(function (n) { visibleSet.add(n); });
    }
    var visible = all.filter(function (n) { return visibleSet.has(n); });
    var omitted = all.filter(function (n) { return !visibleSet.has(n); });
    return { map: map, all: all, visible: visible, omitted: omitted, focusSet: focusSet, focusSorted: focusSorted, isLong: isLong };
  }

  function renderTurnBlock(n, entry, isFocus) {
    var block = h('div', {
      class: 'ce-turn' + (isFocus ? ' is-focus' : ''),
      'data-ce-turn': String(n),
      'data-ce-focus': isFocus ? 'true' : 'false'
    });
    block.appendChild(h('div', { class: 'ce-turn-head' },
      h('span', {}, '第 ' + n + ' 轮'),
      isFocus ? h('span', { class: 'ce-focus-badge' }, '关键轮') : null));
    if (entry && entry.user !== null && entry.user !== undefined && entry.user !== '') {
      block.appendChild(h('div', { class: 'ce-msg ce-msg-user' },
        h('span', { class: 'ce-msg-role' }, '用户'),
        h('div', { class: 'ce-msg-text' }, String(entry.user))));
    }
    if (entry && entry.assistant !== null && entry.assistant !== undefined && entry.assistant !== '') {
      block.appendChild(h('div', { class: 'ce-msg ce-msg-asst' },
        h('span', { class: 'ce-msg-role' }, '角色回复'),
        h('div', { class: 'ce-msg-text' }, String(entry.assistant))));
    }
    if (!entry || ((entry.user === null || entry.user === undefined || entry.user === '') &&
        (entry.assistant === null || entry.assistant === undefined || entry.assistant === ''))) {
      block.appendChild(h('div', { class: 'ce-side-empty' }, '（本轮该侧没有内容）'));
    }
    return block;
  }

  function renderSideTurns(view, side, expanded) {
    var frag = document.createDocumentFragment();
    var visible = expanded ? view.all : view.visible;
    if (!visible.length) {
      frag.appendChild(h('div', { class: 'ce-side-empty' }, '这一侧没有可展示的回合。'));
      return frag;
    }
    var lastShown = 0;
    visible.forEach(function (n) {
      if (n > lastShown + 1) {
        var a = lastShown + 1;
        var b = n - 1;
        frag.appendChild(h('div', { class: 'ce-omitted-marker', 'data-ce-omitted': 'true' }, '已省略第 ' + a + (a === b ? '' : '–' + b) + ' 轮'));
      }
      var combined = view.map.get(n) || { turn: n, left: null, right: null };
      frag.appendChild(renderTurnBlock(n, combined[side] || null, view.focusSet.has(n)));
      lastShown = n;
    });
    var lastAll = view.all[view.all.length - 1];
    if (lastShown < lastAll) {
      var a2 = lastShown + 1;
      frag.appendChild(h('div', { class: 'ce-omitted-marker', 'data-ce-omitted': 'true' }, '已省略第 ' + a2 + (a2 === lastAll ? '' : '–' + lastAll) + ' 轮'));
    }
    return frag;
  }

  function renderHistoryBlock(card) {
    var list = Array.isArray(card.history) ? card.history : [];
    if (!list.length) return null;
    var wrap = h('div', { class: 'ce-history-block', id: 'ceCardHistory' },
      h('div', { class: 'ce-history-title' }, '固定历史（短题共享；甲、乙看到的历史完全相同）'));
    var inner = h('div', { class: 'ce-history-list' });
    list.forEach(function (m) {
      if (!m) return;
      var role = String(m.role || '');
      var txt = m.content !== undefined && m.content !== null ? m.content : (m.text !== undefined && m.text !== null ? m.text : '');
      var roleLabel = role === 'user' ? '用户' : role === 'assistant' ? '角色' : (role || '历史');
      inner.appendChild(h('div', { class: 'ce-history-msg ' + (role === 'user' ? 'user' : 'asst') },
        h('span', { class: 'role' }, roleLabel),
        h('span', { class: 'txt' }, String(txt))));
    });
    wrap.appendChild(inner);
    return wrap;
  }

  function buildVoteDock(rev, hasCard) {
    var busy = !!state.reviewBusy;
    var locked = !!(rev.locked || rev.revealed);
    var disabledAll = busy || locked || !hasCard;
    var dock = h('div', { class: 'ce-vote-dock', role: 'group', 'aria-label': '盲评投票', 'aria-busy': busy ? 'true' : 'false' });
    if (hasCard) {
      var actions = h('div', { class: 'ce-vote-actions' });
      [['left', '甲', '1'], ['right', '乙', '2'], ['both_ok', '都可以', '3'], ['both_bad', '都不行', '4'], ['skip', '跳过', '5']].forEach(function (it) {
        actions.appendChild(h('button', {
          type: 'button', class: 'ce-vote-btn', 'data-ce-vote': it[0],
          'aria-label': '投票：' + it[1] + '（快捷键 ' + it[2] + '）', 'aria-keyshortcuts': it[2], disabled: disabledAll
        }, h('span', {}, it[1]), h('kbd', { 'aria-hidden': 'true' }, it[2])));
      });
      dock.appendChild(actions);
      var tagRow = h('div', { class: 'ce-tag-row', role: 'group', 'aria-label': '可选普通标签，最多 3 个' },
        h('span', { class: 'ce-tag-label' }, '可选标签（最多 3 个）'));
      TAG_OPTIONS.forEach(function (p) {
        var on = state.reviewTags.indexOf(p[0]) >= 0;
        tagRow.appendChild(h('button', {
          type: 'button', class: 'ce-tag-chip', 'data-ce-tag': p[0],
          'aria-pressed': on ? 'true' : 'false', 'aria-label': '标签：' + p[1], disabled: disabledAll
        }, p[1]));
      });
      dock.appendChild(tagRow);
    }
    var foot = h('div', { class: 'ce-vote-foot' });
    foot.appendChild(h('span', { class: 'ce-vote-hint' },
      hasCard ? '快捷键 1–5 选择；在输入框/文本域/下拉聚焦时不拦截。标签可选（最多 3 个），不强制填写备注。提交期间会锁键。' :
        '全部卡片已提交：可「撤回上一票」修改，或「揭榜并看报告」；揭榜后票锁定。'));
    var fActs = h('div', { class: 'ce-vote-foot-actions' });
    fActs.appendChild(h('button', {
      type: 'button', class: 'ce-btn', id: 'ceUndoBtn', 'data-ce-review-action': 'undo',
      disabled: busy || locked || !rev.canUndo, 'aria-label': '撤回上一票'
    }, '撤回上一票'));
    fActs.appendChild(h('button', {
      type: 'button', class: 'ce-btn primary', id: 'ceRevealBtn', 'data-ce-review-action': 'reveal',
      disabled: busy || locked || !rev.canReveal, 'aria-label': '揭榜并查看报告'
    }, '揭榜并看报告'));
    foot.appendChild(fActs);
    dock.appendChild(foot);
    if (busy) dock.appendChild(h('div', { class: 'ce-review-error ce-alert info', 'data-ce-review-busy': '1', role: 'status' }, '正在提交，请稍候…'));
    if (state.reviewError) dock.appendChild(h('div', { id: 'ceReviewError', class: 'ce-review-error ce-inline-error', role: 'alert' }, state.reviewError));
    else if (state.reviewNotice) dock.appendChild(h('div', { id: 'ceReviewError', class: 'ce-review-error ce-alert info', role: 'status' }, state.reviewNotice));
    return dock;
  }

  function renderReview() {
    var host = $id('ceReview');
    if (!host) return;
    clearNode(host);
    var rev = state.review;
    var busy = !!state.reviewBusy;

    if (state.reviewLoading && (!rev || !rev.card)) {
      host.appendChild(h('div', { class: 'ce-empty ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在读取盲评队列…'));
      return;
    }
    if (state.reviewError && !rev) {
      host.appendChild(h('div', { class: 'ce-empty' },
        h('strong', {}, '读取盲评失败'),
        h('p', {}, state.reviewError),
        h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
          h('button', { type: 'button', class: 'ce-btn', 'data-ce-review-retry': '1' }, '重试'),
          h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'history' }, '打开历史'))));
      return;
    }
    if (!rev) { renderReviewPlaceholder(); return; }

    if (rev.locked || rev.revealed) {
      host.appendChild(h('div', { class: 'ce-review-locked' },
        h('h3', {}, rev.revealed ? '盲评已揭榜，票已锁定' : '盲评已锁定'),
        h('p', {}, rev.revealed ? '本批票已锁定，不能再投票或撤回。报告与导出在报告视图。' : '本批盲评当前不可投票；可到历史查看状态，或回配置查看进度。'),
        h('div', { class: 'ce-row' },
          rev.revealed ? h('button', { type: 'button', class: 'ce-btn primary', 'data-ce-review-open-report': '1' }, '查看报告') : null,
          h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'history' }, '打开历史'),
          h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'config' }, '返回配置'))));
      return;
    }

    var n = rev.card ? Math.min(rev.total, rev.answered + 1) : Math.min(rev.total, rev.answered);
    var wrap = h('div', { class: 'ce-review-shell', 'aria-busy': busy ? 'true' : 'false' });
    wrap.appendChild(h('div', { class: 'ce-review-top' },
      h('span', { id: 'ceReviewProgress' }, '第 ' + n + ' / ' + rev.total + ' 张'),
      rev.card ? h('span', { class: 'ce-pill accent' }, rev.card.mode === 'rp' ? 'RP · 角色扮演' : 'IM · 即时消息') : h('span', { class: 'ce-pill ok' }, '全部已提交'),
      h('span', { class: 'ce-review-top-note' }, rev.card ? '请整体比较甲、乙的回复；对整段投一票。' : '可撤回上一票修改，或揭榜查看报告。'),
      h('span', { class: 'ce-spacer' }),
      h('span', { class: 'ce-badge muted' }, '已提交 ' + fmtInt(rev.answered) + ' / ' + fmtInt(rev.total))));

    if (state.reviewNotice && rev.card) {
      wrap.appendChild(h('div', { class: 'ce-alert info', role: 'status' }, state.reviewNotice));
    }

    if (rev.card) {
      var card = rev.card;
      var view = computeTurnView(card);
      var expanded = !!state.reviewExpanded;
      var hasOmitted = view.omitted.length > 0;
      var cardWrap = h('div', { class: 'ce-review-card', 'data-ce-card-id': card.cardId || '', 'data-ce-long-card': view.isLong ? 'true' : 'false' });
      cardWrap.appendChild(h('div', { class: 'ce-card-head' },
        h('span', { class: 'ce-badge info', 'data-ce-card-mode': card.mode || '' }, card.mode === 'rp' ? 'RP · 角色扮演' : 'IM · 即时消息'),
        h('span', { class: 'ce-pill' }, '匿名对照 · 左甲右乙'),
        h('span', { class: 'ce-card-blinding-note' }, '盲评中不显示模型身份、分数、风险高亮或左右来源')));
      cardWrap.appendChild(h('div', { class: 'ce-context-grid' },
        h('div', { class: 'ce-context-box' },
          h('div', { class: 'ce-context-label' }, '简卡 / 角色卡'),
          h('div', { class: 'ce-context-text', id: 'ceCardPersona' }, String(card.persona || '—'))),
        h('div', { class: 'ce-context-box' },
          h('div', { class: 'ce-context-label' }, '关系与情境'),
          h('div', { class: 'ce-context-text soft', id: 'ceCardContext' }, String(card.context || '—')))));
      var hist = renderHistoryBlock(card);
      if (hist) cardWrap.appendChild(hist);

      if (view.isLong) {
        var note;
        if (expanded) {
          note = h('div', { class: 'ce-omitted-note full', id: 'ceCardOmittedNote' }, '已展开全文：共 ' + view.all.length + ' 轮。');
        } else if (hasOmitted) {
          note = h('div', { class: 'ce-omitted-note', id: 'ceCardOmittedNote' }, '已省略部分轮次：默认只显示关键轮（第 ' + view.focusSorted.join('、') + ' 轮）及前一个完整回合；点「展开全文」查看完整转录。');
        } else {
          note = h('div', { class: 'ce-omitted-note full', id: 'ceCardOmittedNote' }, '已显示全部 ' + view.all.length + ' 轮（关键轮及前一个完整回合已覆盖全文）。');
        }
        cardWrap.appendChild(h('div', { class: 'ce-longbar' },
          note,
          h('button', {
            type: 'button', class: 'ce-btn small', id: 'ceExpandToggle',
            'aria-expanded': expanded ? 'true' : 'false', 'aria-controls': 'ceCardLeft ceCardRight', 'data-ce-expand-toggle': '1'
          }, expanded ? '收起为关键轮' : '展开全文')));
      }

      var visibleTurns = (expanded ? view.all : view.visible).join(',');
      cardWrap.appendChild(h('div', { class: 'ce-ab-grid' },
        h('div', { class: 'ce-side', id: 'ceCardLeft', 'data-ce-side': 'left', 'data-ce-turns-visible': visibleTurns, role: 'group', 'aria-label': '甲（左侧）的回复' },
          h('div', { class: 'ce-side-head' },
            h('span', { class: 'ce-side-tag', 'aria-hidden': 'true' }, '甲'),
            h('span', { class: 'ce-side-name' }, '甲（左侧）'),
            h('span', { class: 'ce-side-sub' }, view.isLong ? '完整对话对照' : '短题回复')),
          h('div', { class: 'ce-side-body' }, renderSideTurns(view, 'left', expanded))),
        h('div', { class: 'ce-side', id: 'ceCardRight', 'data-ce-side': 'right', 'data-ce-turns-visible': visibleTurns, role: 'group', 'aria-label': '乙（右侧）的回复' },
          h('div', { class: 'ce-side-head' },
            h('span', { class: 'ce-side-tag', 'aria-hidden': 'true' }, '乙'),
            h('span', { class: 'ce-side-name' }, '乙（右侧）'),
            h('span', { class: 'ce-side-sub' }, view.isLong ? '完整对话对照' : '短题回复')),
          h('div', { class: 'ce-side-body' }, renderSideTurns(view, 'right', expanded)))));
      wrap.appendChild(cardWrap);
      wrap.appendChild(buildVoteDock(rev, true));
    } else {
      var doneTitle = rev.canReveal ? '全部卡片已提交' : '当前没有待投票的卡片';
      var doneText;
      if (rev.canReveal) {
        doneText = '本批共 ' + rev.total + ' 张，已提交 ' + rev.answered + ' 张（含跳过）。现在可撤回上一票重新修改，或揭榜并查看报告；揭榜后票将锁定。';
      } else if (rev.total) {
        doneText = '本批暂未给出可投票卡片，或队列状态已变化。可刷新状态，或到历史查看；若已自动揭榜，将直接打开报告。';
      } else {
        doneText = '本批没有可盲评的卡片（reviewLimit=0 或无可比卡时通常会自动揭榜）。可刷新状态查看是否已揭榜。';
      }
      wrap.appendChild(h('div', { class: 'ce-review-done' },
        h('h3', {}, doneTitle),
        h('p', {}, doneText),
        rev.canReveal ? null : h('div', { class: 'ce-row' },
          h('button', { type: 'button', class: 'ce-btn', 'data-ce-review-retry': '1' }, '刷新状态'),
          h('button', { type: 'button', class: 'ce-btn primary', 'data-ce-review-open-report': '1' }, '查看报告'),
          h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'history' }, '打开历史'))));
      wrap.appendChild(buildVoteDock(rev, false));
    }
    host.appendChild(wrap);
  }

  function toggleTag(key) {
    var rev = state.review;
    if (!rev || !rev.card || state.reviewBusy || rev.locked || rev.revealed) return;
    if (TAG_LABELS[key] === undefined) return;
    var i = state.reviewTags.indexOf(key);
    if (i >= 0) {
      state.reviewTags.splice(i, 1);
    } else {
      if (state.reviewTags.length >= 3) {
        showToast('可选标签最多 3 个；可先取消一个再选。', 'warn');
        return;
      }
      state.reviewTags.push(key);
    }
    var host = $id('ceReview');
    var btn = host ? host.querySelector('[data-ce-tag="' + key + '"]') : null;
    if (btn) btn.setAttribute('aria-pressed', i >= 0 ? 'false' : 'true');
  }

  async function handleReviewActionFailure(runId, err, ctx) {
    var code = err && err.code;
    var msg = errText(err, '操作失败，请稍后重试。');
    var mightBeApplied = code === 'NETWORK' || code === 'BAD_RESPONSE' || (err && err.status >= 500);
    var conflict = code === 'STALE_REVISION' || code === 'NOT_CURRENT_CARD' || code === 'ALREADY_REVEALED' ||
      code === 'NOTHING_TO_UNDO' || code === 'NOT_READY' || code === 'NOT_REVIEWING';
    var fresh = null;
    if (conflict || mightBeApplied) {
      try { fresh = await fetchReview(runId); } catch (e) { fresh = null; }
      if (state.reviewRunId !== runId) return;
    }
    if (fresh) {
      if (fresh.revealed || fresh.locked) {
        applyReviewPayload(runId, fresh);
        state.reviewBusy = false;
        state.reviewTags = [];
        state.reviewExpanded = false;
        if (fresh.revealed) {
          state.reviewError = '';
          state.reviewNotice = '';
          setError(ERROR_COPY.ALREADY_REVEALED + ' 正在打开报告…');
          renderReview();
          await openReport(runId);
          return;
        }
        state.reviewError = code === 'ALREADY_REVEALED' ? ERROR_COPY.ALREADY_REVEALED : msg;
        renderReview();
        return;
      }
      var freshCardId = fresh.card ? fresh.card.cardId : '';
      var changed = fresh.revision !== ctx.prevRevision || freshCardId !== ctx.prevCardId || fresh.answered !== ctx.prevAnswered;
      if (changed || conflict) {
        applyReviewPayload(runId, fresh);
        state.reviewBusy = false;
        state.reviewTags = [];
        state.reviewExpanded = false;
        if (mightBeApplied && changed && code !== 'STALE_REVISION' && code !== 'NOT_CURRENT_CARD') {
          state.reviewNotice = '网络异常，但已按服务端最新状态同步（该操作可能已生效）。';
          state.reviewError = '';
          clearError();
        } else if (code === 'STALE_REVISION' || code === 'NOT_CURRENT_CARD') {
          state.reviewNotice = '';
          state.reviewError = '页面状态已更新，已刷新为最新卡片，请重新选择。';
          setError(state.reviewError);
        } else {
          state.reviewNotice = '';
          state.reviewError = msg;
          setError(msg);
        }
        renderReview();
        return;
      }
      if (mightBeApplied) {
        // 回读显示状态未变：保守保留当前卡并报错；不自动重复提交
        state.reviewBusy = false;
        state.reviewError = msg;
        setError(msg);
        renderReview();
        return;
      }
    }
    state.reviewBusy = false;
    state.reviewNotice = '';
    state.reviewError = msg;
    setError(msg);
    renderReview();
  }

  async function submitVote(choice) {
    var rev = state.review;
    if (!rev || !rev.card || state.reviewBusy || rev.locked || rev.revealed) return;
    if (['left', 'right', 'both_ok', 'both_bad', 'skip'].indexOf(choice) < 0) return;
    var runId = state.reviewRunId || rev.runId;
    var ctx = {
      prevRevision: rev.revision, prevCardId: rev.card.cardId, prevAnswered: rev.answered, kind: 'vote'
    };
    var body = {
      cardId: rev.card.cardId, choice: choice, tags: state.reviewTags.slice(0, 3),
      revision: rev.revision, actionId: newActionId('vote')
    };
    state.reviewBusy = true;
    state.reviewError = '';
    state.reviewNotice = '';
    clearError();
    renderReview();
    try {
      var res = await apiRequest('POST', runPath(runId, '/votes'), body);
      if (state.reviewRunId !== runId) return;
      state.reviewBusy = false;
      state.reviewTags = [];
      state.reviewExpanded = false;
      state.reviewError = '';
      state.reviewNotice = '';
      applyReviewPayload(runId, res);
      if (res.revealed || state.review.locked) { renderReview(); return; }
      renderReview();
      scrollToTopOfView('ceReview');
    } catch (err) {
      if (state.reviewRunId !== runId) return;
      await handleReviewActionFailure(runId, err, ctx);
    }
  }

  async function undoVote() {
    var rev = state.review;
    if (!rev || state.reviewBusy || rev.locked || rev.revealed) return;
    var runId = state.reviewRunId || rev.runId;
    var ctx = { prevRevision: rev.revision, prevCardId: rev.card ? rev.card.cardId : '', prevAnswered: rev.answered, kind: 'undo' };
    var body = { revision: rev.revision, actionId: newActionId('undo') };
    state.reviewBusy = true;
    state.reviewError = '';
    state.reviewNotice = '';
    clearError();
    renderReview();
    try {
      var res = await apiRequest('POST', runPath(runId, '/undo'), body);
      if (state.reviewRunId !== runId) return;
      state.reviewBusy = false;
      state.reviewTags = [];
      state.reviewExpanded = false;
      state.reviewError = '';
      state.reviewNotice = '';
      applyReviewPayload(runId, res);
      renderReview();
      scrollToTopOfView('ceReview');
    } catch (err) {
      if (state.reviewRunId !== runId) return;
      await handleReviewActionFailure(runId, err, ctx);
    }
  }

  function enterReportFromReveal(runId, report, revision) {
    state.reportRunId = runId;
    state.report = report;
    state.reportRevision = revision !== null && revision !== undefined ? Number(revision) : 0;
    state.reportRun = { runId: runId, status: 'revealed', revealed: true, report: report, actions: { canExport: true, canDelete: true, canView: true } };
    state.reportLoading = false;
    state.reportError = '';
    state.reportOpenPairs = new Set();
    state.reportEvidenceAll = false;
    state.reportFocus = null;
    state.reviewError = '';
    state.reviewNotice = '';
    clearError();
    setView('report');
    renderReport();
    scrollToTopOfView('ceReport');
    refreshInProgress();
  }

  async function revealRun() {
    var rev = state.review;
    if (!rev || state.reviewBusy || rev.locked || rev.revealed) return;
    if (!rev.canReveal) {
      showToast('还有卡片未提交，暂不能揭榜。', 'warn');
      return;
    }
    var runId = state.reviewRunId || rev.runId;
    var ctx = { prevRevision: rev.revision, prevCardId: rev.card ? rev.card.cardId : '', prevAnswered: rev.answered, kind: 'reveal' };
    var body = { revision: rev.revision, actionId: newActionId('reveal') };
    state.reviewBusy = true;
    state.reviewError = '';
    state.reviewNotice = '';
    clearError();
    renderReview();
    try {
      var res = await apiRequest('POST', runPath(runId, '/reveal'), body);
      if (state.reviewRunId !== runId) return;
      state.reviewBusy = false;
      if (res && res.revealed && res.report) {
        if (state.review) { state.review.revealed = true; state.review.locked = true; }
        enterReportFromReveal(runId, res.report, res.revision);
        return;
      }
      // 响应缺少 report 时兜底回读
      await openReport(runId);
    } catch (err) {
      if (state.reviewRunId !== runId) return;
      await handleReviewActionFailure(runId, err, ctx);
    }
  }

  function handleReviewClick(t) {
    if (t.closest('[data-ce-review-retry]')) {
      if (state.reviewRunId) openReview(state.reviewRunId);
      return;
    }
    if (t.closest('[data-ce-review-open-report]')) {
      if (state.reviewRunId) openReport(state.reviewRunId);
      return;
    }
    if (t.closest('#ceExpandToggle')) {
      if (state.reviewBusy) return;
      state.reviewExpanded = !state.reviewExpanded;
      renderReview();
      return;
    }
    var tag = t.closest('[data-ce-tag]');
    if (tag) { toggleTag(tag.getAttribute('data-ce-tag')); return; }
    var vote = t.closest('[data-ce-vote]');
    if (vote) { submitVote(vote.getAttribute('data-ce-vote')); return; }
    if (t.closest('#ceUndoBtn') || t.closest('[data-ce-review-action="undo"]')) { undoVote(); return; }
    if (t.closest('#ceRevealBtn') || t.closest('[data-ce-review-action="reveal"]')) { revealRun(); return; }
  }

  /* ────────────────────────── 报告 ────────────────────────── */

  function unwrapReport(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (raw.report && typeof raw.report === 'object' && !raw.tracks && !raw.candidateReports && !raw.summary) {
      return Object.assign({}, raw, raw.report);
    }
    return raw;
  }

  function candidateMapOf(report) {
    var map = {};
    var list = report && Array.isArray(report.candidates) ? report.candidates : [];
    list.forEach(function (c) {
      if (c && c.candidateId) map[c.candidateId] = c;
    });
    return map;
  }

  function candLabelOf(report, candidateId) {
    if (!candidateId) return '';
    var map = candidateMapOf(report);
    var c = map[candidateId];
    if (c) return String(c.displayLabel || c.label || c.model || c.candidateId);
    return String(candidateId);
  }

  function trackNameOf(track) {
    return track === 'rp' ? 'RP · 角色扮演' : track === 'im' ? 'IM · 即时消息' : String(track || '—');
  }

  function trackShort(track) { return track === 'rp' ? 'RP' : track === 'im' ? 'IM' : (track || '—'); }
  function stageShort(stage) { return stage === 'screen' ? '快筛' : stage === 'deep' ? '复选' : (stage || '—'); }

  function evidenceTone(kind) {
    if (kind === 'risk') return 'bad';
    if (kind === 'human_override') return 'info';
    if (kind === 'win') return 'ok';
    if (kind === 'both_bad') return 'warn';
    if (kind === 'loss') return 'muted';
    return 'muted';
  }

  function itemText(item) {
    if (item === null || item === undefined) return '';
    if (typeof item === 'string') return item;
    if (typeof item === 'object') return String(item.message || item.label || item.reason || item.text || item.code || '');
    return String(item);
  }

  function getTrackReport(report, track) {
    report = report || {};
    var s = (report.summary && report.summary[track]) || {};
    var d = (report.decision && report.decision.byTrack && report.decision.byTrack[track]) || {};
    var t = (report.tracks && report.tracks[track]) || {};
    function pick(k, fb) {
      if (t[k] !== undefined && t[k] !== null) return t[k];
      if (d[k] !== undefined && d[k] !== null) return d[k];
      if (s[k] !== undefined && s[k] !== null) return s[k];
      return fb;
    }
    return {
      verdict: String(pick('verdict', '') || ''),
      label: String(pick('label', '') || ''),
      headline: String(pick('headline', '') || ''),
      reasons: pick('reasons', []),
      gaps: pick('gaps', []),
      coverage: pick('coverage', null),
      humanVotes: pick('humanVotes', null),
      machineNet: pick('machineNet', null),
      effectiveNet: pick('effectiveNet', null),
      machineScope: String(pick('machineScope', '') || ''),
      evidenceRefs: pick('evidenceRefs', [])
    };
  }

  function collectEvidenceRefs(report) {
    var ev = Array.isArray(report.evidenceRefs) ? report.evidenceRefs.slice() : [];
    if (!ev.length) {
      ['im', 'rp'].forEach(function (tr) {
        var list = getTrackReport(report, tr).evidenceRefs;
        if (Array.isArray(list)) list.forEach(function (e) { ev.push(Object.assign({ track: tr }, e)); });
      });
    }
    if (!ev.length && report.decision && Array.isArray(report.decision.evidenceRefs)) ev = report.decision.evidenceRefs.slice();
    return ev.filter(function (e) { return e && typeof e === 'object'; });
  }

  function verdictBlock(title, items, cls) {
    var list = Array.isArray(items) ? items.slice() : [];
    if (!list.length) return null;
    var ul = h('ul', { class: 'ce-verdict-list' + (cls ? ' ' + cls : '') });
    list.forEach(function (it) { var txt = itemText(it); if (txt) ul.appendChild(h('li', {}, txt)); });
    if (!ul.childNodes.length) return null;
    return h('div', { class: 'ce-verdict-block' },
      h('div', { class: 'ce-verdict-block-title' }, title), ul);
  }

  function scoreRowOf(report, candidateId) {
    var list = report && report.scores && Array.isArray(report.scores.candidates) ? report.scores.candidates : [];
    for (var i = 0; i < list.length; i += 1) if (list[i].candidateId === candidateId) return list[i];
    return null;
  }

  function scoreText(v) { return v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : String(Math.round(Number(v))); }

  function scoreDetail(s) {
    if (!s) return '';
    if (s.resolved === 0) return '无有效配对';
    return '胜 ' + s.wins + ' · 负 ' + s.losses + ' · 平 ' + s.ties + ' · 已判 ' + s.resolved + '/' + s.planned + ' 对' + (s.provisional ? ' · 参考分' : '');
  }

  function renderScoresSection(report) {
    var sc = report && report.scores;
    if (!sc || !Array.isArray(sc.candidates) || !sc.candidates.length) return null;
    var section = h('section', { class: 'ce-panel ce-scores-panel', 'data-ce-section': 'scores' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '语言分（0–100）'),
      h('span', { class: 'ce-section-sub' }, '和模型能力测试一样的量化分：对参照的成对胜率分，50 = 与参照持平；只统计已生效（含人工改判）且可判的配对')));
    var listed = sc.candidates.slice();
    var grid = h('div', { class: 'ce-score-grid' });
    listed.forEach(function (row) {
      var cand = (report.candidates || []).filter(function (c) { return c.candidateId === row.candidateId; })[0] || {};
      var isRef = row.role === 'reference';
      var overall = row.overall || {};
      var im = row.im || {};
      var rp = row.rp || {};
      var valueCls = overall.score === null || overall.score === undefined ? 'is-none' : (overall.score >= 55 ? 'is-high' : (overall.score <= 45 ? 'is-low' : 'is-even'));
      grid.appendChild(h('div', {
        class: 'ce-score-card' + (isRef ? ' is-reference' : '') + (overall.provisional ? ' is-provisional' : ''),
        'data-ce-score-candidate': row.candidateId || '',
        'data-ce-score-overall': overall.score === null || overall.score === undefined ? '' : String(overall.score)
      },
        h('div', { class: 'ce-score-head' },
          h('span', { class: 'ce-role-tag ' + (isRef ? 'reference' : 'candidate') }, isRef ? '参照（基线）' : '候选'),
          h('span', { class: 'ce-score-name' }, cand.displayLabel || cand.label || cand.model || row.candidateId || '—'),
          overall.provisional ? h('span', { class: 'ce-badge warn' }, '参考分') : null),
        h('div', { class: 'ce-score-main' },
          h('span', { class: 'ce-score-value ' + valueCls }, scoreText(overall.score)),
          h('span', { class: 'ce-score-unit' }, '/ 100'),
          h('span', { class: 'ce-score-label' }, '综合语言分')),
        h('div', { class: 'ce-score-tracks' },
          h('span', { class: 'ce-score-track' }, h('span', { class: 'k' }, 'IM'), h('b', {}, scoreText(im.score))),
          h('span', { class: 'ce-score-track' }, h('span', { class: 'k' }, 'RP'), h('b', {}, scoreText(rp.score)))),
        h('div', { class: 'ce-score-meta' }, scoreDetail(overall))));
    });
    section.appendChild(grid);
    section.appendChild(h('div', { class: 'ce-hint', style: { marginTop: '7px' } },
      (sc.note || '相对参照的成对胜率分，不是绝对拟人度；风险与最终结论以判定为准。') +
      ' 计算： (胜 + 0.5 × 平) ÷ 已判对数 × 100；invalid / uncertain / position_unstable / 未判不入分母。'));
    return section;
  }

  function renderVerdictCard(report, track) {
    var info = getTrackReport(report, track);
    var verdict = info.verdict;
    var label = info.verdict ? verdictText(verdict, info.label) : (info.label || '暂无结论');
    var card = h('div', {
      class: 'ce-verdict is-' + verdictTone(verdict),
      'data-ce-verdict': track, 'data-ce-verdict-value': verdict || ''
    });
    card.appendChild(h('div', { class: 'ce-verdict-head' },
      h('span', { class: 'ce-track-name' }, trackNameOf(track)),
      h('span', { class: 'ce-badge ' + verdictToneClass(verdict) }, verdict || '未给出结论')));
    card.appendChild(h('div', { class: 'ce-verdict-label' }, label));
    if (info.headline && info.headline !== label && info.headline.indexOf(label) < 0) {
      card.appendChild(h('div', { class: 'ce-verdict-headline' }, info.headline));
    }
    var selId = report.config && report.config.selectedFinalist;
    var selRow = selId ? scoreRowOf(report, selId) : null;
    var selScore = selRow && selRow[track] ? selRow[track] : null;
    if (selScore) {
      card.appendChild(h('div', { class: 'ce-verdict-score', 'data-ce-verdict-score': track },
        '本线语言分 ', h('b', {}, scoreText(selScore.score)), ' / 100',
        selScore.resolved ? ' · 已判 ' + selScore.resolved + '/' + selScore.planned + ' 对' : ' · 暂无有效配对',
        selScore.provisional && selScore.resolved ? ' · 参考' : ''));
    }
    var reasons = verdictBlock('依据', info.reasons);
    var gaps = verdictBlock('缺口 / 待补', info.gaps, 'gaps');
    if (reasons) card.appendChild(reasons);
    if (gaps) card.appendChild(gaps);
    if (!reasons && !gaps) {
      card.appendChild(h('div', { class: 'ce-verdict-empty' }, '服务端未给出更多理由或缺口；请结合下方覆盖、人工票与逐对明细判断。'));
    }
    return card;
  }

  function evidenceNode(report, ev, idx) {
    var kind = ev.kind || 'evidence';
    var caseTitle = ev.caseTitle || ev.caseId || '未命名样本';
    var turnTxt = ev.turn !== null && ev.turn !== undefined ? ('第 ' + ev.turn + ' 轮') : '—';
    var cand = candLabelOf(report, ev.candidateId);
    return h('button', {
      type: 'button', class: 'ce-evidence', 'data-ce-evidence': String(idx),
      'data-ce-evidence-kind': kind, 'data-ce-evidence-open': '1',
      'data-ce-pair-id': ev.pairId || '', 'data-ce-turn': ev.turn !== null && ev.turn !== undefined ? String(ev.turn) : '',
      'aria-label': '证据 ' + (idx + 1) + '：' + (EVIDENCE_KIND_LABELS[kind] || kind) + '，' + caseTitle + '，' + turnTxt + '；点开对应样本对并定位原轮次'
    },
      h('span', { class: 'ce-evidence-head' },
        h('span', { class: 'ce-badge ' + evidenceTone(kind) }, EVIDENCE_KIND_LABELS[kind] || kind),
        h('span', { class: 'ce-pill' }, trackShort(ev.track) + ' · ' + stageShort(ev.stage)),
        h('span', { class: 'ce-evidence-case' }, String(caseTitle)),
        h('span', { class: 'ce-evidence-turn' }, turnTxt)),
      ev.quote ? h('span', { class: 'ce-evidence-quote' }, String(ev.quote)) : null,
      h('span', { class: 'ce-evidence-head', style: { marginTop: '4px' } },
        cand ? h('span', { class: 'ce-sub' }, '涉及：' + cand) : null,
        ev.tag ? h('span', { class: 'ce-sub' }, '标签：' + (RISK_TAG_LABELS[ev.tag] || ev.tag)) : null,
        h('span', { class: 'ce-evidence-cta' }, '点开 pair，定位原轮次 ' + turnTxt + ' →')));
  }

  function renderEvidenceSection(report) {
    var all = collectEvidenceRefs(report);
    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'evidence' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '关键证据'),
      h('span', { class: 'ce-section-sub' }, '首屏最多 3 条能改变判断的证据；点击可展开对应样本对并定位原轮次')));
    if (!all.length) {
      section.appendChild(h('div', { class: 'ce-evidence-none' }, '没有可展示的关键证据（多为覆盖不足或未发现实质差异）。请结合候选表现、覆盖与缺口判断，不要当作“没有问题”。'));
      return section;
    }
    var shown = state.reportEvidenceAll ? all : all.slice(0, 3);
    var list = h('div', { class: 'ce-evidence-list' });
    shown.forEach(function (ev) {
      list.appendChild(evidenceNode(report, ev, all.indexOf(ev)));
    });
    section.appendChild(list);
    if (all.length > 3) {
      section.appendChild(h('div', { class: 'ce-evidence-more' },
        h('button', {
          type: 'button', class: 'ce-btn small ghost', id: 'ceEvidenceMore', 'data-ce-evidence-more': '1',
          'aria-expanded': state.reportEvidenceAll ? 'true' : 'false'
        }, state.reportEvidenceAll ? '收起为前 3 条' : ('展开全部证据（共 ' + all.length + ' 条）'))));
    }
    return section;
  }

  function metricNode(k, v, tone) {
    return h('div', { class: 'ce-metric' },
      h('span', { class: 'ce-metric-k' }, k),
      h('span', { class: 'ce-metric-v' + (tone ? ' ' + tone : '') }, v));
  }

  function testSummaryOf(summary, noteUntested) {
    if (!summary || summary.tested !== true) {
      return h('div', { class: 'ce-untested', 'data-ce-untested': 'true' },
        h('span', { class: 'ce-badge muted' }, '未测'),
        h('span', {}, noteUntested || '该阶段未测；不按 0 分计。'));
    }
    var net = summary.net;
    var netTone = net > 0 ? 'ok' : net < 0 ? 'bad' : '';
    var grid = h('div', { class: 'ce-metrics' },
      metricNode('有效 / 计划', fmtInt(summary.resolved) + ' / ' + fmtInt(summary.planned)),
      metricNode('胜', fmtInt(summary.wins), summary.wins > 0 ? 'ok' : ''),
      metricNode('负', fmtInt(summary.losses), summary.losses > 0 ? 'bad' : ''),
      metricNode('双好', fmtInt(summary.bothOk)),
      metricNode('双差', fmtInt(summary.bothBad), summary.bothBad > 0 ? 'warn' : ''),
      metricNode('净胜', (net === null || net === undefined) ? '—' : (net > 0 ? '+' : '') + fmtInt(net), netTone),
      metricNode('覆盖率', summary.coverageRate === null || summary.coverageRate === undefined ? '—' : fmtPct(summary.coverageRate)),
      metricNode('人工覆盖', fmtInt(summary.humanOverrides)),
      metricNode('已生成', fmtInt(summary.generatedPairs)),
      metricNode('已判', fmtInt(summary.judgedPairs)),
      metricNode('缺失', fmtInt(summary.missing), summary.missing > 0 ? 'warn' : ''),
      metricNode('无效', fmtInt(summary.invalid), summary.invalid > 0 ? 'warn' : ''),
      metricNode('不确定', fmtInt(summary.uncertain)),
      metricNode('位置不稳', fmtInt(summary.positionUnstable)),
      metricNode('未判', fmtInt(summary.unjudged)),
      metricNode('覆盖率', summary.coverageRate === null || summary.coverageRate === undefined ? '—' : fmtPct(summary.coverageRate)));
    // 去掉重复的“覆盖率”格子：保留顺序中第一个（有效/计划...），重新构造更稳妥
    clearNode(grid);
    [
      ['有效 / 计划', fmtInt(summary.resolved) + ' / ' + fmtInt(summary.planned), ''],
      ['胜', fmtInt(summary.wins), summary.wins > 0 ? 'ok' : ''],
      ['负', fmtInt(summary.losses), summary.losses > 0 ? 'bad' : ''],
      ['双好', fmtInt(summary.bothOk), ''],
      ['双差', fmtInt(summary.bothBad), summary.bothBad > 0 ? 'warn' : ''],
      ['净胜', (net === null || net === undefined) ? '—' : (net > 0 ? '+' : '') + fmtInt(net), netTone],
      ['覆盖', summary.coverageRate === null || summary.coverageRate === undefined ? '—' : fmtPct(summary.coverageRate), ''],
      ['人工覆盖', fmtInt(summary.humanOverrides), ''],
      ['已生成', fmtInt(summary.generatedPairs), ''],
      ['已判', fmtInt(summary.judgedPairs), ''],
      ['缺失', fmtInt(summary.missing), summary.missing > 0 ? 'warn' : ''],
      ['无效', fmtInt(summary.invalid), summary.invalid > 0 ? 'warn' : ''],
      ['不确定', fmtInt(summary.uncertain), ''],
      ['位置不稳', fmtInt(summary.positionUnstable), ''],
      ['未判', fmtInt(summary.unjudged), '']
    ].forEach(function (row) { grid.appendChild(metricNode(row[0], row[1], row[2])); });
    return grid;
  }

  function renderCandidateReports(report) {
    var list = Array.isArray(report.candidateReports) ? report.candidateReports : [];
    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'candidates' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '各候选表现（IM / RP × 快筛 / 复选）'),
      h('span', { class: 'ce-section-sub' }, '汇总为机评口径；未测显示“未测”，不按 0 分计。人工覆盖后的生效净胜见下方「胜负、覆盖与人工票」')));
    if (!list.length) {
      section.appendChild(h('div', { class: 'ce-evidence-none' }, '报告未包含候选汇总（candidateReports 为空）。'));
      return section;
    }
    var wrap = h('div', { class: 'ce-candidate-reports' });
    list.forEach(function (cr) {
      cr = cr || {};
      var name = String(cr.displayLabel || cr.label || candLabelOf(report, cr.candidateId) || cr.candidateId || '未命名');
      var role = cr.role === 'reference' ? 'reference' : 'challenger';
      var card = h('article', { class: 'ce-candidate-report', 'data-ce-candidate-report': String(cr.candidateId || '') });
      card.appendChild(h('div', { class: 'ce-cr-head' },
        h('span', { class: 'ce-cr-name' }, name),
        h('span', { class: 'ce-badge ' + (role === 'reference' ? 'muted' : 'info') }, role === 'reference' ? '参照（镜像视角）' : '挑战者'),
        cr.role === 'reference' ? h('span', { class: 'ce-sub' }, '参照的胜 = 挑战者负；不计入推荐') : null,
        cr.model ? h('span', { class: 'ce-cr-model' }, String(cr.model)) : null));
      var tracks = cr.tracks || cr.effective || cr.machine || {};
      var tWrap = h('div', { class: 'ce-cr-tracks' });
      ['im', 'rp'].forEach(function (track) {
        var tk = tracks[track] || {};
        var tcol = h('div', { class: 'ce-cr-track', 'data-ce-candidate-track': track });
        tcol.appendChild(h('div', { class: 'ce-cr-track-title' }, h('span', {}, trackNameOf(track))));
        ['screen', 'deep'].forEach(function (stage) {
          var sum = tk[stage] || null;
          var note = stage === 'deep'
            ? (role === 'reference' ? '复选未测：参照仅在入围挑战者参与复选时对照；不按 0 分计。' : '复选未测：该候选未进入复选，不按 0 分计。')
            : '快筛未测：该业务线没有可汇总样本。';
          tcol.appendChild(h('div', { class: 'ce-stage-block', 'data-ce-candidate-stage': stage },
            h('div', { class: 'ce-stage-head' },
              h('span', {}, stageShort(stage)),
              sum && sum.tested === true ? h('span', { class: 'ce-badge ok' }, '已测') : h('span', { class: 'ce-badge muted' }, '未测')),
            testSummaryOf(sum, note)));
        });
        tWrap.appendChild(tcol);
      });
      card.appendChild(tWrap);
      wrap.appendChild(card);
    });
    section.appendChild(wrap);
    return section;
  }

  function coverageBadgeNode(label, cov) {
    if (!cov || typeof cov !== 'object') {
      return h('span', { class: 'ce-pill muted' }, label + '：—');
    }
    var resolved = cov.resolved;
    var planned = cov.planned;
    var threshold = cov.threshold;
    var ok = cov.ok === true;
    var txt = label + ' ' + fmtInt(resolved) + ' / ' + fmtInt(planned) + (threshold != null ? '（门槛 ' + threshold + '）' : '') + (ok ? ' ✓' : ' ✗');
    return h('span', { class: 'ce-pill ' + (ok ? 'ok' : 'warn') }, txt);
  }

  function renderCoverageHuman(report) {
    var review = report.review || {};
    var ops = report.ops || (report.decision && report.decision.ops) || {};
    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'human' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '胜负、覆盖与人工票'),
      h('span', { class: 'ce-section-sub' }, '人工票只覆盖对应样本对，不给机器票再加一票；跳过不计平票')));

    var tracksWrap = h('div', { class: 'ce-candidate-reports' });
    ['im', 'rp'].forEach(function (track) {
      var info = getTrackReport(report, track);
      var box = h('div', { class: 'ce-candidate-report', 'data-ce-coverage-track': track });
      var hv = info.humanVotes || {};
      box.appendChild(h('div', { class: 'ce-cr-head' },
        h('span', { class: 'ce-cr-name' }, trackNameOf(track)),
        h('span', { class: 'ce-badge ' + verdictToneClass(info.verdict) }, verdictText(info.verdict, info.label)),
        info.machineScope ? h('span', { class: 'ce-sub' }, info.machineScope === 'selected_finalist' ? '净胜口径：入围候选' : info.machineScope === 'all_challengers' ? '净胜口径：全部挑战者' : info.machineScope) : null));
      var cov = info.coverage || {};
      box.appendChild(h('div', { class: 'ce-coverage-row' },
        coverageBadgeNode('快筛', cov.screen),
        coverageBadgeNode('复选', cov.deep)));
      box.appendChild(h('div', { class: 'ce-metrics', style: { marginTop: '6px' } },
        metricNode('机评净胜', info.machineNet === null || info.machineNet === undefined ? '—' : ((info.machineNet > 0 ? '+' : '') + fmtInt(info.machineNet)), info.machineNet > 0 ? 'ok' : info.machineNet < 0 ? 'bad' : ''),
        metricNode('生效净胜', info.effectiveNet === null || info.effectiveNet === undefined ? '—' : ((info.effectiveNet > 0 ? '+' : '') + fmtInt(info.effectiveNet)), info.effectiveNet > 0 ? 'ok' : info.effectiveNet < 0 ? 'bad' : ''),
        metricNode('人工有效票', fmtInt(hv.valid)),
        metricNode('人工胜', fmtInt(hv.win)),
        metricNode('人工负', fmtInt(hv.loss)),
        metricNode('人工双好', fmtInt(hv.bothOk)),
        metricNode('人工双差', fmtInt(hv.bothBad)),
        metricNode('跳过', fmtInt(hv.skipped))));
      tracksWrap.appendChild(box);
    });
    section.appendChild(tracksWrap);

    section.appendChild(h('div', { class: 'ce-metrics', style: { marginTop: '8px' } },
      metricNode('盲评卡总数', fmtInt(review.total)),
      metricNode('已提交', fmtInt(review.answered)),
      metricNode('跳过', fmtInt(review.skipped)),
      metricNode('随机抽检', fmtInt(review.random)),
      metricNode('定向复核', fmtInt(review.directed)),
      metricNode('人工实际审阅', fmtInt(ops.reviewed)),
      metricNode('人工覆盖', fmtInt(ops.humanOverrides)),
      metricNode('全部跳过', ops.allSkipped === true ? '是' : (ops.allSkipped === false ? '否' : '—'))));

    var votes = Array.isArray(review.votes) ? review.votes : [];
    if (!votes.length) {
      section.appendChild(h('div', { class: 'ce-evidence-none', style: { marginTop: '8px' } }, '本批没有人工票记录（reviewLimit=0、全部跳过或未抽取到卡片）。'));
      return section;
    }
    var pairMap = {};
    (Array.isArray(report.pairs) ? report.pairs : []).forEach(function (p) { if (p && p.pairId) pairMap[p.pairId] = p; });
    var list = h('div', { class: 'ce-votes-list', style: { marginTop: '9px' } });
    list.appendChild(h('div', { class: 'ce-diag-sub', style: { marginTop: '0' } }, '人工票明细（' + votes.length + ' 张）'));
    votes.forEach(function (v, i) {
      if (!v) return;
      var pair = pairMap[v.pairId] || {};
      var caseTitle = pair.caseTitle || v.caseId || v.pairId || '样本';
      var choiceTxt = VOTE_SHORT[v.choice] || v.choice || '—';
      var mappedTxt = '';
      if (v.mappedPick === 'both_ok') mappedTxt = '双好';
      else if (v.mappedPick === 'both_bad') mappedTxt = '双差';
      else if (v.mappedPick) mappedTxt = candLabelOf(report, v.mappedPick);
      var tagTxt = Array.isArray(v.tags) && v.tags.length ? v.tags.map(function (tg) { return TAG_LABELS[tg] || tg; }).join('、') : '';
      list.appendChild(h('div', { class: 'ce-vote-row', 'data-ce-review-vote': String(i) },
        h('span', { class: 'case' }, String(caseTitle)),
        h('span', { class: 'choice' }, '投票：' + choiceTxt + (v.choice === 'skip' ? '（不计平票）' : (mappedTxt ? ' → ' + mappedTxt : ''))),
        v.leftCandidateId || v.rightCandidateId ? h('span', { class: 'tags' }, '左 ' + candLabelOf(report, v.leftCandidateId) + ' / 右 ' + candLabelOf(report, v.rightCandidateId)) : null,
        tagTxt ? h('span', { class: 'tags' }, '标签：' + tagTxt) : null,
        h('span', { class: 'ce-badge ' + (v.source === 'directed' ? 'warn' : 'muted') + ' src' }, v.source === 'directed' ? '定向复核' : '随机抽检')));
    });
    section.appendChild(list);
    return section;
  }

  function machineLabel(status) { return MACHINE_LABELS[status] || status || '待判定'; }
  function machineTone(status) {
    if (status === 'challenger_win') return 'ok';
    if (status === 'reference_win') return 'bad';
    if (status === 'both_ok') return 'info';
    if (status === 'both_bad') return 'warn';
    if (status === 'invalid' || status === 'missing') return 'muted';
    if (status === 'pending' || status === 'unjudged') return 'muted';
    return 'muted';
  }

  function renderVerdictDetail(report, pair, v, focusTurn) {
    v = v || {};
    var who = {};
    var evRows = [];
    (Array.isArray(v.evidence) ? v.evidence : []).forEach(function (e) {
      if (!e) return;
      evRows.push(h('div', {
        class: 'ce-quote-line' + (focusTurn !== null && focusTurn !== undefined && Number(e.turn) === Number(focusTurn) ? ' is-focus' : ''),
        'data-ce-quote-turn': e.turn !== null && e.turn !== undefined ? String(e.turn) : ''
      },
        h('span', { class: 'who' }, (candLabelOf(report, e.candidateId) || '候选') + ' · 第 ' + (e.turn != null ? e.turn : '—') + ' 轮'),
        h('span', { class: 'q' }, '“' + String(e.quote || '') + '”')));
    });
    var riskRows = [];
    (Array.isArray(v.risks) ? v.risks : []).forEach(function (r) {
      if (!r) return;
      riskRows.push(h('div', {
        class: 'ce-quote-line' + (focusTurn !== null && focusTurn !== undefined && Number(r.turn) === Number(focusTurn) ? ' is-focus' : ''),
        'data-ce-quote-turn': r.turn !== null && r.turn !== undefined ? String(r.turn) : ''
      },
        h('span', { class: 'who' }, '风险 · ' + (candLabelOf(report, r.candidateId) || '候选') + ' · 第 ' + (r.turn != null ? r.turn : '—') + ' 轮 · ' + (RISK_TAG_LABELS[r.tag] || r.tag || '')),
        h('span', { class: 'q' }, '“' + String(r.quote || '') + '”')));
    });
    var mapped = v.mappedPick;
    var mappedTxt = mapped === 'both_ok' ? '双好' : mapped === 'both_bad' ? '双差' : mapped === 'unsure' ? '不确定' : (mapped ? candLabelOf(report, mapped) : '—');
    var item = h('div', { class: 'ce-verdict-item', 'data-ce-orientation': v.orientation || '' });
    item.appendChild(h('div', { class: 'ce-verdict-item-head' },
      h('span', { class: 'ce-badge muted' }, v.orientation === 'reverse' ? '反序（A/B 互换）' : '正序'),
      h('span', { class: 'ce-badge ' + (v.status === 'valid' ? 'ok' : 'bad') }, v.status === 'valid' ? '有效票' : '无效票'),
      v.rawPick ? h('span', { class: 'ce-sub' }, 'rawPick ' + String(v.rawPick)) : null,
      h('span', { class: 'ce-sub' }, '映射：' + mappedTxt),
      v.reasonTag ? h('span', { class: 'ce-badge muted' }, '理由：' + (TAG_LABELS[v.reasonTag] || v.reasonTag)) : null));
    if (v.reason) item.appendChild(h('div', { class: 'reason' }, String(v.reason)));
    if (v.invalidReason) item.appendChild(h('div', { class: 'ce-inline-error', style: { marginTop: '4px' } }, '无效原因：' + String(v.invalidReason)));
    if (evRows.length) item.appendChild(h('div', { class: 'ce-quote-list' }, evRows));
    if (riskRows.length) item.appendChild(h('div', { class: 'ce-quote-list' }, riskRows));
    if (!v.reason && !evRows.length && !riskRows.length && !v.invalidReason) {
      item.appendChild(h('div', { class: 'ce-human-line' }, '该方向没有可展示的判词（可能无效、缺失或未判）。'));
    }
    return item;
  }

  function renderPairNode(report, pair, index) {
    pair = pair || {};
    var pairId = String(pair.pairId || ('pair-' + index));
    var open = state.reportOpenPairs.has(pairId);
    var focused = !!(state.reportFocus && state.reportFocus.pairId === pairId);
    var focusTurn = focused && state.reportFocus.turn !== null && state.reportFocus.turn !== undefined ? Number(state.reportFocus.turn) : null;
    var mStatus = pair.machine && pair.machine.status ? pair.machine.status : '';
    var eff = pair.effective || {};
    var effStatus = eff.status || mStatus;
    var human = pair.human || null;
    var track = pair.track || '';
    var stage = pair.stage || '';
    var caseTitle = pair.caseTitle || pair.caseId || '未命名样本';
    var article = h('article', {
      class: 'ce-pair' + (focused ? ' is-focused' : ''), 'data-ce-pair': String(index),
      'data-ce-pair-id': pairId, 'data-ce-pair-index': String(index), 'data-ce-pair-track': track, 'data-ce-pair-stage': stage
    });
    article.appendChild(h('button', {
      type: 'button', class: 'ce-pair-head', 'data-ce-pair-toggle': '1', 'data-ce-pair-id': pairId,
      'aria-expanded': open ? 'true' : 'false', 'aria-controls': 'cePairBody-' + index
    },
      h('span', { class: 'ce-pair-idx' }, '#' + (index + 1)),
      h('span', { class: 'ce-pair-case' }, String(caseTitle)),
      h('span', { class: 'ce-pill' }, trackShort(track) + ' · ' + stageShort(stage)),
      h('span', { class: 'ce-badge ' + machineTone(mStatus) }, machineLabel(mStatus)),
      eff.source === 'human' ? h('span', { class: 'ce-badge info' }, '人工改判生效') : h('span', { class: 'ce-badge muted' }, '机评生效'),
      human ? h('span', { class: 'ce-badge warn' }, '人工票：' + (VOTE_SHORT[human.choice] || human.choice || '—')) : null,
      h('span', { class: 'ce-pair-chev', 'aria-hidden': 'true' }, open ? '收起 ▴' : '展开 ▾')));

    if (!open) return article;
    var body = h('div', { class: 'ce-pair-body', id: 'cePairBody-' + index });
    if (focused) {
      body.appendChild(h('div', { class: 'ce-pair-focus-banner' }, '已定位：' + (focusTurn !== null ? '第 ' + focusTurn + ' 轮证据' : '该样本对') + '（高亮下方对应引用）'));
    }
    var refLbl = candLabelOf(report, pair.referenceCandidateId);
    var chLbl = candLabelOf(report, pair.challengerCandidateId);
    body.appendChild(h('div', { class: 'ce-pair-meta' },
      h('span', { class: 'ce-pill' }, '机评：' + machineLabel(mStatus)),
      h('span', { class: 'ce-pill ' + machineTone(effStatus) }, '生效：' + machineLabel(effStatus)),
      h('span', { class: 'ce-pill ' + (eff.source === 'human' ? 'warn' : 'muted') }, eff.source === 'human' ? '人工覆盖（只影响本对）' : '来源：机评'),
      (refLbl || chLbl) ? h('span', { class: 'ce-pill muted' }, '参照 ' + (refLbl || '—') + ' ↔ 挑战者 ' + (chLbl || '—')) : null,
      pair.group ? h('span', { class: 'ce-pill muted' }, '组：' + String(pair.group)) : null));
    if (pair.machine && pair.machine.reason) {
      body.appendChild(h('div', { class: 'ce-human-line' }, '机评说明：' + String(pair.machine.reason)));
    }
    if (human) {
      var mappedTxt = human.mappedPick === 'both_ok' ? '双好' : human.mappedPick === 'both_bad' ? '双差' : (human.mappedPick ? candLabelOf(report, human.mappedPick) : '—');
      var hTags = Array.isArray(human.tags) && human.tags.length ? ' · 标签：' + human.tags.map(function (tg) { return TAG_LABELS[tg] || tg; }).join('、') : '';
      body.appendChild(h('div', { class: 'ce-human-line' },
        h('b', {}, '人工票：'), VOTE_SHORT[human.choice] || human.choice || '—', ' → ' + mappedTxt + hTags,
        human.cardId ? h('span', { class: 'ce-sub' }, ' · card ' + String(human.cardId).slice(0, 18)) : null));
    } else {
      body.appendChild(h('div', { class: 'ce-human-line' }, '人工票：未抽到该样本对（或不在本批盲评卡中）。'));
    }
    var verdicts = Array.isArray(pair.verdicts) ? pair.verdicts : [];
    body.appendChild(h('div', { class: 'ce-pair-block-title' }, '成对判词与引用（' + verdicts.length + ' 个方向；证据高亮表示本次定位轮次）'));
    if (!verdicts.length) {
      body.appendChild(h('div', { class: 'ce-human-line' }, mStatus === 'unjudged' ? '未配置裁判：没有机评判词，仅人工票/规则定位。' : '没有可展示的机评判词。'));
    } else {
      verdicts.forEach(function (v) { body.appendChild(renderVerdictDetail(report, pair, v, focusTurn)); });
    }
    var flags = Array.isArray(pair.riskFlags) ? pair.riskFlags : [];
    if (flags.length) {
      body.appendChild(h('div', { class: 'ce-pair-block-title' }, '机器风险疑点（仅待确认，需人工核对）'));
      var list = h('div', { class: 'ce-quote-list' });
      flags.forEach(function (r) {
        if (!r) return;
        list.appendChild(h('div', {
          class: 'ce-quote-line' + (focusTurn !== null && Number(r.turn) === focusTurn ? ' is-focus' : ''),
          'data-ce-quote-turn': r.turn !== null && r.turn !== undefined ? String(r.turn) : ''
        },
          h('span', { class: 'who' }, '风险 · ' + (candLabelOf(report, r.candidateId) || '候选') + ' · 第 ' + (r.turn != null ? r.turn : '—') + ' 轮 · ' + (RISK_TAG_LABELS[r.tag] || r.tag || '')),
          h('span', { class: 'q' }, '“' + String(r.quote || '') + '”')));
      });
      body.appendChild(list);
    }
    article.appendChild(body);
    return article;
  }

  function renderPairsSection(report) {
    var pairs = Array.isArray(report.pairs) ? report.pairs : [];
    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'pairs' });
    var head = h('div', { class: 'ce-section-head' });
    head.appendChild(h('div', { class: 'ce-section-title' }, '逐对明细（机评 verdict / 证据 / 人工票）'));
    head.appendChild(h('span', { class: 'ce-section-sub' }, '共 ' + pairs.length + ' 对；展开查看完整判词与引用，点上方证据可直接定位'));
    if (pairs.length) {
      var allIds = pairs.map(function (p, i) { return String((p && p.pairId) || ('pair-' + i)); });
      var allOpen = allIds.length > 0 && allIds.every(function (id) { return state.reportOpenPairs.has(id); });
      head.appendChild(h('button', { type: 'button', class: 'ce-btn small ghost', 'data-ce-action': 'pairs-toggle-all' }, allOpen ? '收起全部' : '展开全部'));
    }
    section.appendChild(head);
    if (!pairs.length) {
      section.appendChild(h('div', { class: 'ce-evidence-none' }, '本批没有配对明细（可能没有完整可比的样本对）。'));
      return section;
    }
    var wrap = h('div', { class: 'ce-pairs' });
    pairs.forEach(function (p, i) { wrap.appendChild(renderPairNode(report, p, i)); });
    section.appendChild(wrap);
    return section;
  }

  function riskDedupe(list, defaultStatus) {
    var seen = {};
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (r) {
      if (!r || typeof r !== 'object') return;
      var key = [r.pairId || '', r.cardId || '', r.candidateId || '', r.turn === undefined ? '' : r.turn, r.tag || '', r.quote || ''].join('|');
      if (seen[key]) return;
      seen[key] = true;
      var copy = Object.assign({}, r);
      if (!copy.status) copy.status = defaultStatus;
      out.push(copy);
    });
    return out;
  }

  function renderRiskItem(report, item, idx) {
    var r = item.risk;
    var review = report.review || {};
    var votes = Array.isArray(review.votes) ? review.votes : [];
    var vote = null;
    if (r.cardId) for (var i = 0; i < votes.length; i += 1) if (votes[i] && votes[i].cardId === r.cardId) { vote = votes[i]; break; }
    var reviewed = !!(vote && vote.choice !== 'skip');
    var side = '';
    if (vote) {
      if (vote.leftCandidateId === r.candidateId) side = 'left';
      else if (vote.rightCandidateId === r.candidateId) side = 'right';
    }
    var status = r.status || 'pending';
    var actionable = status === 'pending' && !!r.cardId && reviewed && !!side;
    var busy = state.riskBusyKey === String(idx);
    var candName = candLabelOf(report, r.candidateId) || '未知候选';
    var pairMap = {};
    (Array.isArray(report.pairs) ? report.pairs : []).forEach(function (p) { if (p && p.pairId) pairMap[p.pairId] = p; });
    var pair = pairMap[r.pairId] || {};
    var caseTitle = pair.caseTitle || r.caseId || '样本';
    var statusLabelTxt = status === 'confirmed' ? '已确认问题' : status === 'dismissed' ? '已核对：此处无此问题' : '待确认';
    var statusTone = status === 'confirmed' ? 'bad' : status === 'dismissed' ? 'muted' : 'warn';

    var node = h('div', {
      class: 'ce-risk' + (status === 'confirmed' ? ' is-confirmed' : '') + (status === 'dismissed' ? ' is-dismissed' : ''),
      'data-ce-risk': String(idx), 'data-ce-risk-index': String(idx), 'data-ce-risk-status': status,
      'data-ce-risk-kind': item.kind, 'data-ce-risk-key': String(r.tag || '') + ':' + String(r.turn) + ':' + String(r.pairId || '')
    });
    node.appendChild(h('div', { class: 'ce-risk-head' },
      h('span', { class: 'ce-risk-cand' }, candName),
      h('span', { class: 'ce-badge ' + (r.candidateRole === 'reference' || item.kind === 'reference' ? 'muted' : 'info') }, (r.candidateRole === 'reference' || item.kind === 'reference') ? '参照问题（不扣挑战者）' : '挑战者风险'),
      h('span', { class: 'ce-badge ' + statusTone }, statusLabelTxt),
      h('span', { class: 'ce-pill' }, trackShort(r.track || pair.track) + ' · ' + stageShort(r.stage || pair.stage)),
      h('span', { class: 'ce-risk-meta' }, String(caseTitle))));
    node.appendChild(h('div', { class: 'ce-risk-meta' },
      '机器疑点：第 ' + (r.turn != null ? r.turn : '—') + ' 轮 · 标签 ' + (RISK_TAG_LABELS[r.tag] || r.tag || '—') + (r.cardId ? (' · 对应盲评卡 ' + String(r.cardId).slice(0, 16)) : ' · 未抽到人工盲评卡')));
    node.appendChild(h('div', { class: 'ce-risk-quote' }, '“' + String(r.quote || '') + '”'));

    if (actionable) {
      var tagSel = h('select', { 'data-ce-risk-field': 'tag', 'aria-label': '确认风险标签', disabled: busy });
      var opts = RISK_TAG_OPTIONS.slice();
      if (r.tag && !opts.some(function (o) { return o[0] === r.tag; })) opts.push([r.tag, r.tag]);
      opts.forEach(function (o) { tagSel.appendChild(h('option', { value: o[0] }, o[1] + '（' + o[0] + '）')); });
      tagSel.value = r.tag || (opts[0] && opts[0][0]) || '';
      var turnIn = h('input', { type: 'number', 'data-ce-risk-field': 'turn', min: '1', step: '1', value: String(r.turn != null ? r.turn : 1), 'aria-label': '风险所在轮次', disabled: busy });
      node.appendChild(h('div', { class: 'ce-risk-controls' },
        h('label', { class: 'ce-field' }, h('span', {}, '确认标签'), tagSel),
        h('label', { class: 'ce-field turn' }, h('span', {}, '轮次'), turnIn),
        h('button', { type: 'button', class: 'ce-btn small danger', 'data-ce-risk-disposition': 'confirmed', 'data-ce-risk-index': String(idx), disabled: busy, 'aria-label': '确认此处存在问题：' + candName + ' 第 ' + (r.turn != null ? r.turn : '—') + ' 轮' }, busy ? '提交中…' : '确认问题'),
        h('button', { type: 'button', class: 'ce-btn small', 'data-ce-risk-disposition': 'dismissed', 'data-ce-risk-index': String(idx), disabled: busy, 'aria-label': '此处无该问题：' + candName }, busy ? '提交中…' : '此处无该问题')));
      node.appendChild(h('div', { class: 'ce-risk-note' }, '只对已实际审阅的这张卡生效；可调整标签与轮次，服务端会校验归属与轮次；成功后用返回的报告重绘，不派发任何模型请求。'));
    } else {
      var noteTxt;
      var noteCls = '';
      if (status === 'confirmed') { noteTxt = '已确认问题：计入该业务线决策；确认依据与影响范围以报告汇总为准。'; noteCls = ' confirmed'; }
      else if (status === 'dismissed') { noteTxt = '已核对：此处无该问题（该疑点不计入确认问题）。'; noteCls = ' dismissed'; }
      else if (!r.cardId) { noteTxt = '待确认：该风险未被抽入人工盲评卡（不会新增第 7 张卡）；保持待确认。'; }
      else if (vote && vote.choice === 'skip') { noteTxt = '待确认：对应卡片已跳过，未实际审阅，暂不能核对；保持待确认。'; }
      else if (!vote) { noteTxt = '待确认：对应卡片不在本批人工审阅范围内；保持待确认。'; }
      else { noteTxt = '待确认：该风险尚未核对；保持待确认。'; }
      node.appendChild(h('div', { class: 'ce-risk-note' + noteCls }, noteTxt));
    }
    return node;
  }

  function renderRiskSection(report) {
    var pendingAll = Array.isArray(report.pendingRisks) ? report.pendingRisks : [];
    if (!pendingAll.length && report.decision && Array.isArray(report.decision.pendingRisks)) pendingAll = report.decision.pendingRisks;
    var confirmed = Array.isArray(report.confirmedRisks) ? report.confirmedRisks : [];
    if (!confirmed.length && report.decision && Array.isArray(report.decision.confirmedRisks)) confirmed = report.decision.confirmedRisks;
    var refList = Array.isArray(report.referenceRisks) ? report.referenceRisks : [];
    if (!refList.length && report.decision && Array.isArray(report.decision.referenceRisks)) refList = report.decision.referenceRisks;
    var merged = riskDedupe(pendingAll.concat(confirmed), 'pending');
    // 以 confirmedRisks 为准修正状态
    var confirmedKeys = {};
    confirmed.forEach(function (r) {
      if (r) confirmedKeys[[r.pairId || '', r.cardId || '', r.candidateId || '', r.turn, r.tag || '', r.quote || ''].join('|')] = true;
    });
    merged.forEach(function (r) {
      var key = [r.pairId || '', r.cardId || '', r.candidateId || '', r.turn, r.tag || '', r.quote || ''].join('|');
      if (confirmedKeys[key]) r.status = 'confirmed';
    });
    function sortRank(r) { return r.status === 'pending' ? 0 : r.status === 'confirmed' ? 1 : 2; }
    merged.sort(function (a, b) { return sortRank(a) - sortRank(b); });
    var refs = riskDedupe(refList, 'pending');

    state.riskItems = merged.map(function (r) { return { risk: r, kind: 'challenger' }; })
      .concat(refs.map(function (r) { return { risk: r, kind: 'reference' }; }));

    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'risks', id: 'ceRiskList' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '风险核对（仅揭榜后；只对已审卡）'),
      h('span', { class: 'ce-section-sub' }, '机器风险只是疑点；仅人工确认的问题影响决策。揭榜后票锁定，核对不派发请求')));

    var pendingCount = merged.filter(function (r) { return r.status === 'pending'; }).length;
    var confirmedCount = merged.filter(function (r) { return r.status === 'confirmed'; }).length;
    var dismissedCount = merged.filter(function (r) { return r.status === 'dismissed'; }).length;
    var actionableCount = 0;
    state.riskItems.forEach(function (it) {
      var r = it.risk;
      if (r.status !== 'pending' || !r.cardId) return;
      var vote = (report.review && Array.isArray(report.review.votes) ? report.review.votes : []).find(function (v) { return v.cardId === r.cardId; });
      if (vote && vote.choice !== 'skip' && (vote.leftCandidateId === r.candidateId || vote.rightCandidateId === r.candidateId)) actionableCount += 1;
    });
    section.appendChild(h('div', { class: 'ce-risk-summary' },
      h('span', { class: 'ce-pill warn' }, '待确认 ' + pendingCount + (actionableCount ? '（可核对 ' + actionableCount + '）' : '')),
      h('span', { class: 'ce-pill bad' }, '已确认问题 ' + confirmedCount),
      h('span', { class: 'ce-pill muted' }, '已核对无此问题 ' + dismissedCount),
      h('span', { class: 'ce-pill muted' }, '参照问题单列 ' + refs.length)));

    if (!merged.length && !refs.length) {
      section.appendChild(h('div', { class: 'ce-evidence-none' }, '本批没有机器标记的风险项需要核对。这不等于没有风险，只表示机评未给出可核对的疑点。'));
      return section;
    }
    if (merged.length) {
      var list = h('div', { class: 'ce-risk-list' });
      for (var i = 0; i < merged.length; i += 1) list.appendChild(renderRiskItem(report, state.riskItems[i], i));
      section.appendChild(list);
    } else {
      section.appendChild(h('div', { class: 'ce-evidence-none' }, '挑战者侧没有机器风险项。'));
    }
    if (refs.length) {
      var refWrap = h('div', { class: 'ce-risk-refs' },
        h('div', { class: 'ce-risk-refs-title' }, '参照模型的问题（单列，不误扣挑战者）'));
      var refListEl = h('div', { class: 'ce-risk-list' });
      for (var j = 0; j < refs.length; j += 1) {
        refListEl.appendChild(renderRiskItem(report, state.riskItems[merged.length + j], merged.length + j));
      }
      refWrap.appendChild(refListEl);
      section.appendChild(refWrap);
    }
    return section;
  }

  function priceBlock(report) {
    var costs = report.costs || {};
    var p = costs.price || {};
    var block = h('div', { class: 'ce-cost-price', 'data-ce-price-known': p.known === true ? 'true' : 'false' });
    var marks = currencyMark(p.currency);
    if (p.known === true) {
      var txt = '未知（—）';
      if (typeof p.amount === 'number' && Number.isFinite(p.amount)) txt = marks + fmtMoney(p.amount);
      else if (typeof p.low === 'number' || typeof p.high === 'number') txt = marks + fmtMoney(p.low) + ' – ' + marks + fmtMoney(p.high);
      block.appendChild(h('div', { class: 'price-main' }, '费用估算：' + txt + (p.currency ? '（' + p.currency + '）' : '')));
      if (p.note) block.appendChild(h('div', { class: 'price-note' }, String(p.note)));
      return block;
    }
    var reasonMap = { missing_price: '缺单价', mixed_currency: '币种混合', usage_unknown: '部分调用用量未知', no_usage: '无用量数据' };
    var reasonLabel = reasonMap[p.reason] || '费用未知';
    block.appendChild(h('div', { class: 'price-main unknown' }, '费用未知（' + reasonLabel + '）'));
    var extras = [];
    if (Array.isArray(p.missing) && p.missing.length) extras.push('缺少单价：' + p.missing.map(String).join('、'));
    if (Array.isArray(p.currencies) && p.currencies.length) extras.push('币种不一致：' + p.currencies.map(String).join(' / ') + '（无法合并）');
    if (p.usageUnknownCalls != null && Number(p.usageUnknownCalls) > 0) extras.push('用量未知的调用：' + fmtInt(p.usageUnknownCalls) + ' 次');
    if (typeof p.amount === 'number' && Number.isFinite(p.amount)) {
      extras.push('仅已知部分约 ' + marks + fmtMoney(p.amount) + '，不代表总费用；未知用量/缺价不会按 0 计。');
    }
    if (!extras.length) extras.push('报告未给出可用单价/用量口径；未知费用不会显示为 0。');
    extras.forEach(function (t) { block.appendChild(h('div', { class: 'price-note' }, t)); });
    if (p.note) block.appendChild(h('div', { class: 'price-note' }, String(p.note)));
    return block;
  }

  function roleMetrics(roleObj) {
    roleObj = roleObj || {};
    return h('div', { class: 'ce-metrics' },
      metricNode('尝试', fmtInt(roleObj.attempts)),
      metricNode('完成', fmtInt(roleObj.completed)),
      metricNode('失败', fmtInt(roleObj.failed), Number(roleObj.failed) > 0 ? 'bad' : ''),
      metricNode('中止', fmtInt(roleObj.aborted)),
      metricNode('用量未知', fmtInt(roleObj.unknownUsage), Number(roleObj.unknownUsage) > 0 ? 'warn' : ''),
      metricNode('失败率', roleObj.failureRate === null || roleObj.failureRate === undefined ? (Number(roleObj.attempts) > 0 ? '未知' : '—') : fmtPct(roleObj.failureRate), roleObj.failureRate === null || roleObj.failureRate === undefined ? 'muted' : ''));
  }

  function renderCostsSection(report) {
    var costs = report.costs || {};
    var totals = costs.totals || {};
    var byRole = costs.byRole || {};
    var reliability = report.reliability || {};
    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'costs' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '成本与稳定性'),
      h('span', { class: 'ce-section-sub' }, '未知显示“未知 / —”，不会当 0；费用估算不是账单')));
    section.appendChild(priceBlock(report));

    section.appendChild(h('div', { class: 'ce-cost-block', style: { marginBottom: '8px' } },
      h('div', { class: 'ce-cost-block-title' }, '调用与用量合计'),
      h('div', { class: 'ce-metrics' },
        metricNode('尝试', fmtInt(totals.attempts)),
        metricNode('完成', fmtInt(totals.completed)),
        metricNode('失败', fmtInt(totals.failed), Number(totals.failed) > 0 ? 'bad' : ''),
        metricNode('中止', fmtInt(totals.aborted)),
        metricNode('用量未知', fmtInt(totals.unknownUsage), Number(totals.unknownUsage) > 0 ? 'warn' : ''),
        metricNode('输入 tokens', fmtInt(totals.promptTokens)),
        metricNode('输出 tokens', fmtInt(totals.completionTokens)),
        metricNode('总 tokens', fmtInt(totals.totalTokens))),
      h('div', { class: 'ce-elapsed' }, '总耗时 ', h('b', {}, fmtDuration(costs.elapsedMs !== undefined ? costs.elapsedMs : totals.elapsedMs)), '（整次耗时；非流式首字，不能命名 TTFT）')));

    var roleNames = { generation: '生成（被测模型）', judgment: '裁判', control: '控制题自检' };
    var rolesWrap = h('div', { class: 'ce-role-cards' });
    ['generation', 'judgment', 'control'].forEach(function (k) {
      var data = byRole[k] || {};
      var rel = reliability[k] || {};
      var merged = Object.assign({}, data, rel.failureRate !== undefined ? { failureRate: rel.failureRate } : {});
      var card = h('div', { class: 'ce-role-card', 'data-ce-cost-role': k },
        h('div', { class: 'ce-role-card-title' }, roleNames[k], byRole[k] ? h('span', { class: 'ce-sub' }, '费用/用量') : h('span', { class: 'ce-sub' }, '无记录')));
      if (!byRole[k] && !reliability[k]) {
        card.appendChild(h('div', { class: 'ce-untested' }, h('span', { class: 'ce-badge muted' }, '无记录'), h('span', {}, '该角色没有调用记录（0 次不等于失败）。')));
      } else {
        card.appendChild(h('div', { class: 'ce-metrics' },
          metricNode('尝试', fmtInt(data.attempts !== undefined ? data.attempts : rel.attempts)),
          metricNode('完成', fmtInt(data.completed !== undefined ? data.completed : rel.completed)),
          metricNode('失败', fmtInt(data.failed !== undefined ? data.failed : rel.failed), Number(data.failed || rel.failed) > 0 ? 'bad' : ''),
          metricNode('中止', fmtInt(data.aborted !== undefined ? data.aborted : rel.aborted)),
          metricNode('用量未知', fmtInt(data.unknownUsage !== undefined ? data.unknownUsage : rel.unknownUsage), Number(data.unknownUsage || rel.unknownUsage) > 0 ? 'warn' : ''),
          metricNode('输入 tokens', data.promptTokens !== undefined ? fmtInt(data.promptTokens) : '—'),
          metricNode('输出 tokens', data.completionTokens !== undefined ? fmtInt(data.completionTokens) : '—'),
          metricNode('失败率', merged.failureRate === null || merged.failureRate === undefined
            ? (Number(data.attempts !== undefined ? data.attempts : rel.attempts) > 0 ? '未知' : '—') : fmtPct(merged.failureRate),
            merged.failureRate === null || merged.failureRate === undefined ? 'muted' : '')));
      }
      rolesWrap.appendChild(card);
    });
    section.appendChild(h('div', { class: 'ce-cost-block', style: { marginBottom: '8px' } },
      h('div', { class: 'ce-cost-block-title' }, '按角色：调用 / tokens / 失败率'), rolesWrap));

    var relWrap = h('div', { class: 'ce-reliability' });
    ['generation', 'judgment', 'control'].forEach(function (k) {
      var rel = reliability[k];
      var card = h('div', { class: 'ce-role-card', 'data-ce-reliability-role': k },
        h('div', { class: 'ce-role-card-title' }, '稳定性 · ' + roleNames[k]));
      if (!rel) {
        card.appendChild(h('div', { class: 'ce-untested' }, h('span', { class: 'ce-badge muted' }, '未知'), h('span', {}, '无稳定性数据')));
      } else {
        card.appendChild(roleMetrics(rel));
      }
      relWrap.appendChild(card);
    });
    section.appendChild(h('div', { class: 'ce-cost-block' },
      h('div', { class: 'ce-cost-block-title' }, '稳定性（失败率 = failed / attempts；无调用为 —，未知不按 0）'), relWrap));
    return section;
  }

  function thinkingBrief(t) {
    if (!t || t.enabled !== true) return '关闭';
    return '开启（强度 ' + (t.effort || 'medium') + '，预算 ' + (t.budget ? String(t.budget) : '自动') + '，风格 ' + (t.style || 'auto') + '）';
  }

  function renderDiagnosticsSection(report) {
    var section = h('section', { class: 'ce-panel', 'data-ce-section': 'diagnostics' });
    section.appendChild(h('div', { class: 'ce-section-head' },
      h('div', { class: 'ce-section-title' }, '配置与详细诊断'),
      h('span', { class: 'ce-section-sub' }, '脱敏配置、版本、警告与人工操作口径；不含凭据与原始请求')));
    var cfg = report.config || {};
    var cands = Array.isArray(report.candidates) ? report.candidates : [];
    var refLabel = candLabelOf(report, cfg.referenceCandidateId);
    var selLabel = cfg.selectedFinalist ? candLabelOf(report, cfg.selectedFinalist) : '—';
    var reqLabel = cfg.requestedFinalist === 'auto' || !cfg.requestedFinalist ? '自动（auto）' : (candLabelOf(report, cfg.requestedFinalist) || String(cfg.requestedFinalist));
    section.appendChild(h('div', { class: 'ce-diag-sub' }, '运行配置'));
    section.appendChild(h('div', { class: 'ce-kv-grid' },
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '模式'), h('span', { class: 'v' }, MODE_LABELS[cfg.mode] || String(cfg.mode || '—'))),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '主要用途'), h('span', { class: 'v' }, PRIORITY_LABELS[cfg.priority] || String(cfg.priority || '—'))),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '人工盲评上限'), h('span', { class: 'v mono' }, fmtInt(cfg.reviewLimit))),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, 'temperature / maxTokens'), h('span', { class: 'v mono' }, (cfg.settings && cfg.settings.temperature != null ? cfg.settings.temperature : '—') + ' / ' + (cfg.settings && cfg.settings.maxTokens != null ? cfg.settings.maxTokens : '—'))),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '参照'), h('span', { class: 'v' }, refLabel || '—')),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '指定复选对象'), h('span', { class: 'v' }, reqLabel)),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '实际入围复选'), h('span', { class: 'v' }, selLabel)),
      h('div', { class: 'ce-kv' }, h('span', { class: 'k' }, '裁判'), h('span', { class: 'v' }, cfg.judgeConfigured ? ((report.judge && (report.judge.label || report.judge.model)) || '已配置') : '未配置裁判'))));
    if (report.judge) {
      section.appendChild(h('div', { class: 'ce-hint', style: { marginTop: '5px' } }, '裁判：' + (report.judge.label || '—') + ' · ' + (report.judge.model || '—') + ' · host ' + (report.judge.safeHost || '—')));
    }
    if (cands.length) {
      section.appendChild(h('div', { class: 'ce-diag-sub' }, '候选与渠道（揭榜后可见；不含密钥/完整 URL）'));
      var cl = h('div', { class: 'ce-chip-list' });
      cands.forEach(function (c) {
        cl.appendChild(h('span', { class: 'ce-code-chip' }, (c.role === 'reference' ? '参照 ' : '候选 ') + (c.displayLabel || c.label || c.model || c.candidateId) + ' · ' + (c.model || '—') + ' @ ' + (c.safeHost || '—')));
      });
      section.appendChild(cl);
    }
    if (cands.length || report.judge) {
      var thinkBits = [];
      cands.forEach(function (c) {
        thinkBits.push((c.role === 'reference' ? '参照 ' : '候选 ') + (c.displayLabel || c.label || c.model || c.candidateId) + ' ' + thinkingBrief(c.thinking));
      });
      if (report.judge) thinkBits.push('裁判 ' + thinkingBrief(report.judge.thinking));
      section.appendChild(h('div', { class: 'ce-hint', style: { marginTop: '5px' }, 'data-ce-thinking-config': '1' }, '思考设置：' + thinkBits.join('；')));
    }
    var versions = report.versions || {};
    var vkeys = Object.keys(versions);
    if (vkeys.length) {
      section.appendChild(h('div', { class: 'ce-diag-sub' }, '版本'));
      var vl = h('div', { class: 'ce-chip-list' });
      vkeys.forEach(function (k) {
        var val = versions[k];
        if (val !== null && typeof val === 'object') val = JSON.stringify(val);
        vl.appendChild(h('span', { class: 'ce-code-chip' }, k + '=' + String(val).slice(0, 80)));
      });
      section.appendChild(vl);
    }
    var ops = report.ops || (report.decision && report.decision.ops) || {};
    var opsKeys = ['reviewed', 'skipped', 'humanOverrides', 'allSkipped', 'total'];
    if (opsKeys.some(function (k) { return ops[k] !== undefined; })) {
      section.appendChild(h('div', { class: 'ce-diag-sub' }, '人工操作口径（ops）'));
      var ol = h('div', { class: 'ce-chip-list' });
      opsKeys.forEach(function (k) {
        if (ops[k] === undefined) return;
        ol.appendChild(h('span', { class: 'ce-code-chip' }, k + '=' + String(ops[k])));
      });
      section.appendChild(ol);
    }
    var warnings = Array.isArray(report.warnings) ? report.warnings : [];
    section.appendChild(h('div', { class: 'ce-diag-sub' }, '警告与审计提示（' + warnings.length + ' 条）'));
    if (warnings.length) {
      var wl = h('ul', { class: 'ce-warning-list' });
      warnings.forEach(function (w) {
        var txt = typeof w === 'string' ? w : (w && (w.message || w.code) ? String(w.message || w.code) : '');
        if (txt) wl.appendChild(h('li', {}, txt));
      });
      section.appendChild(wl);
    } else {
      section.appendChild(h('div', { class: 'ce-hint' }, '没有额外警告。'));
    }
    return section;
  }

  function renderReport(opts) {
    opts = opts || {};
    var host = $id('ceReport');
    if (!host) return;
    var y = opts.keepScroll ? (window.pageYOffset || document.documentElement.scrollTop || 0) : null;
    clearNode(host);
    if (state.reportLoading && !state.report) {
      host.appendChild(h('div', { class: 'ce-empty ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在读取揭榜报告…'));
      return;
    }
    if (state.reportError && !state.report) {
      host.appendChild(h('div', { class: 'ce-empty' },
        h('strong', {}, '读取报告失败'),
        h('p', {}, state.reportError),
        h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
          h('button', { type: 'button', class: 'ce-btn', 'data-ce-refresh-report': '1' }, '重试'),
          h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto': 'history' }, '打开历史'))));
      return;
    }
    var report = state.report;
    if (!report) { renderReportPlaceholder(); return; }
    var run = state.reportRun || {};
    var runId = state.reportRunId || report.runId || run.runId || '';
    var versions = report.versions || run.versions || {};

    var top = h('div', { class: 'ce-report-top' },
      h('div', {},
        h('div', { class: 'ce-report-title' }, '选型报告'),
        h('div', { class: 'ce-report-meta' },
          h('span', { class: 'ce-mono' }, runId),
          h('span', {}, '揭榜 ' + fmtTime(report.revealedAt || run.revealedAt, true)),
          h('span', {}, '生成 ' + fmtTime(report.generatedAt, true)),
          h('span', {}, '模式 ' + (MODE_LABELS[report.config && report.config.mode] || '—')),
          h('span', {}, '复选实际入围：' + (report.config && report.config.selectedFinalist ? candLabelOf(report, report.config.selectedFinalist) : '—')))));
    var actions = h('div', { class: 'ce-report-actions' });
    actions.appendChild(h('button', { type: 'button', class: 'ce-btn small', id: 'ceReportRefresh', 'data-ce-action': 'refresh-report', disabled: state.reportLoading }, state.reportLoading ? '刷新中…' : '刷新报告'));
    actions.appendChild(h('button', { type: 'button', class: 'ce-btn small', id: 'ceExportSummary', 'data-ce-action': 'export-summary', disabled: state.exportBusy === 'summary' }, state.exportBusy === 'summary' ? '导出中…' : '导出摘要'));
    actions.appendChild(h('button', { type: 'button', class: 'ce-btn small', id: 'ceExportFull', 'data-ce-action': 'export-full', disabled: state.exportBusy === 'full' }, state.exportBusy === 'full' ? '导出中…' : '导出全文'));
    actions.appendChild(h('button', { type: 'button', class: 'ce-btn small ghost', 'data-ce-goto': 'history' }, '返回历史'));
    actions.appendChild(h('button', { type: 'button', class: 'ce-btn small danger', id: 'ceDeleteRun', 'data-ce-action': 'delete', disabled: state.deleteBusy }, '删除批次'));
    top.appendChild(actions);
    host.appendChild(top);

    host.appendChild(h('div', { class: 'ce-verdict-grid' },
      renderVerdictCard(report, 'im'),
      renderVerdictCard(report, 'rp')));
    var scoresSection = renderScoresSection(report);
    if (scoresSection) host.appendChild(scoresSection);
    host.appendChild(renderEvidenceSection(report));
    host.appendChild(renderCandidateReports(report));
    host.appendChild(renderCoverageHuman(report));
    host.appendChild(renderPairsSection(report));
    host.appendChild(renderRiskSection(report));
    host.appendChild(renderCostsSection(report));
    host.appendChild(renderDiagnosticsSection(report));

    if (y !== null) {
      nextFrame(function () { window.scrollTo(0, y); });
    }
  }

  async function openReport(runId, opts) {
    opts = opts || {};
    if (!runId) return;
    var token = ++state.reportToken;
    state.reportRunId = runId;
    state.reportOpenPairs = new Set();
    state.reportEvidenceAll = false;
    state.reportFocus = null;
    state.reportError = '';
    if (opts.report) {
      state.report = unwrapReport(opts.report);
      state.reportRevision = opts.revision !== null && opts.revision !== undefined ? Number(opts.revision) : state.reportRevision;
      state.reportRun = opts.run || state.reportRun || { runId: runId, status: 'revealed', revealed: true };
      state.reportLoading = false;
      clearError();
      setView('report');
      renderReport();
      scrollToTopOfView('ceReport');
      return;
    }
    state.reportLoading = true;
    state.report = null;
    state.reportRun = opts.run || null;
    clearError();
    setView('report');
    renderReport();
    scrollToTopOfView('ceReport');
    var runRes = opts.run || null;
    var reviewRes = null;
    try {
      var results = await Promise.all([
        runRes ? Promise.resolve(runRes) : fetchRun(runId),
        fetchReview(runId).catch(function () { return null; })
      ]);
      if (token !== state.reportToken) return;
      runRes = results[0];
      reviewRes = results[1];
    } catch (err) {
      if (token !== state.reportToken) return;
      state.reportLoading = false;
      state.reportError = '读取报告失败：' + errText(err);
      if (state.view === 'report') renderReport();
      return;
    }
    if (token !== state.reportToken) return;
    if (!runRes || runRes.status !== 'revealed' || !runRes.report) {
      state.reportLoading = false;
      if (runRes && runRes.status === 'reviewing') {
        showToast('该批次尚未揭榜，先继续盲评。', 'warn');
        await openReview(runId);
        return;
      }
      state.reportError = runRes && runRes.status === 'revealed'
        ? '服务端未返回报告内容（report 缺失）。可稍后刷新重试。'
        : ('该批次当前状态为「' + statusLabel(runRes && runRes.status) + '」，尚未揭榜，暂无报告。');
      if (state.view === 'report') renderReport();
      return;
    }
    state.reportRun = runRes;
    state.report = unwrapReport(runRes.report);
    state.reportRevision = reviewRes && reviewRes.revision !== null && reviewRes.revision !== undefined
      ? Number(reviewRes.revision)
      : (runRes.revision !== null && runRes.revision !== undefined ? Number(runRes.revision) : 0);
    state.reportLoading = false;
    state.reportError = '';
    if (state.view === 'report') {
      renderReport();
      scrollToTopOfView('ceReport');
    }
    refreshInProgress();
  }

  function openEvidenceFocus(btn) {
    var pairId = btn.getAttribute('data-ce-pair-id') || '';
    var turnRaw = btn.getAttribute('data-ce-turn');
    var turn = turnRaw === null || turnRaw === '' ? null : Number(turnRaw);
    if (pairId) state.reportOpenPairs.add(pairId);
    state.reportFocus = { pairId: pairId, turn: Number.isFinite(turn) ? turn : null };
    renderReport({ keepScroll: true });
    nextFrame(function () {
      var host = $id('ceReport');
      if (!host) return;
      var nodes = host.querySelectorAll('[data-ce-pair]');
      var target = null;
      for (var i = 0; i < nodes.length; i += 1) {
        if (nodes[i].getAttribute('data-ce-pair-id') === pairId) { target = nodes[i]; break; }
      }
      if (target) scrollIntoViewSafe(target, 'start');
    });
  }

  function togglePair(btn) {
    var pairId = btn.getAttribute('data-ce-pair-id') || '';
    if (!pairId) return;
    if (state.reportOpenPairs.has(pairId)) state.reportOpenPairs.delete(pairId);
    else state.reportOpenPairs.add(pairId);
    if (state.reportFocus && state.reportFocus.pairId === pairId && !state.reportOpenPairs.has(pairId)) state.reportFocus = null;
    renderReport({ keepScroll: true });
  }

  function toggleAllPairs() {
    var report = state.report;
    if (!report) return;
    var pairs = Array.isArray(report.pairs) ? report.pairs : [];
    var ids = pairs.map(function (p, i) { return String((p && p.pairId) || ('pair-' + i)); });
    var allOpen = ids.length > 0 && ids.every(function (id) { return state.reportOpenPairs.has(id); });
    state.reportOpenPairs = new Set(allOpen ? [] : ids);
    if (allOpen) state.reportFocus = null;
    renderReport({ keepScroll: true });
  }

  async function submitRisk(btn) {
    var idx = Number(btn.getAttribute('data-ce-risk-index'));
    var disposition = btn.getAttribute('data-ce-risk-disposition');
    var item = state.riskItems[idx];
    if (!item || !item.risk) return;
    var risk = item.risk;
    if (state.riskBusyKey) return;
    if (disposition !== 'confirmed' && disposition !== 'dismissed') return;
    var row = btn.closest('[data-ce-risk]');
    var tagSel = row ? row.querySelector('select[data-ce-risk-field="tag"]') : null;
    var turnIn = row ? row.querySelector('input[data-ce-risk-field="turn"]') : null;
    var tag = tagSel ? tagSel.value : (risk.tag || '');
    var turn = parseNumStrict(turnIn ? turnIn.value : String(risk.turn == null ? '' : risk.turn));
    if (turn === null || !Number.isInteger(turn) || turn < 1) { setError('请填写有效的轮次（正整数）后再核对。'); return; }
    if (!tag) { setError('请选择风险标签。'); return; }
    var votes = (state.report && state.report.review && Array.isArray(state.report.review.votes)) ? state.report.review.votes : [];
    var vote = null;
    for (var i = 0; i < votes.length; i += 1) if (votes[i] && votes[i].cardId === risk.cardId) { vote = votes[i]; break; }
    if (!vote || vote.choice === 'skip') { setError(ERROR_COPY.NOT_REVIEWED_CARD); return; }
    var side = vote.leftCandidateId === risk.candidateId ? 'left' : vote.rightCandidateId === risk.candidateId ? 'right' : '';
    if (!risk.cardId || !side) { setError('该风险没有可核对的已审卡归属，保持待确认。'); return; }
    var runId = state.reportRunId;
    if (!runId) return;
    state.riskBusyKey = String(idx);
    renderReport({ keepScroll: true });
    try {
      var res = await apiRequest('POST', runPath(runId, '/risks'), {
        cardId: risk.cardId, side: side, turn: turn, tag: tag, disposition: disposition,
        revision: state.reportRevision, actionId: newActionId('risk')
      });
      if (state.reportRunId !== runId) return;
      state.riskBusyKey = '';
      if (res.revision !== null && res.revision !== undefined) state.reportRevision = Number(res.revision);
      if (res.report) {
        state.report = unwrapReport(res.report);
      } else {
        try { var run = await fetchRun(runId); if (run && run.report) state.report = unwrapReport(run.report); } catch (e) { /* 保留旧报告 */ }
      }
      clearError();
      showToast(disposition === 'confirmed' ? '已记录：确认问题；报告已用服务端返回结果重绘。' : '已记录：此处无该问题；报告已用服务端返回结果重绘。', 'ok');
      renderReport({ keepScroll: true });
    } catch (err) {
      if (state.reportRunId !== runId) return;
      state.riskBusyKey = '';
      if (err && err.code === 'STALE_REVISION') {
        if (err.revision !== null && err.revision !== undefined) state.reportRevision = Number(err.revision);
        try {
          var run2 = await fetchRun(runId);
          var rev2 = null;
          try { rev2 = await fetchReview(runId); } catch (e) { rev2 = null; }
          if (state.reportRunId !== runId) return;
          if (run2 && run2.report) state.report = unwrapReport(run2.report);
          if (rev2 && rev2.revision !== null && rev2.revision !== undefined) state.reportRevision = Number(rev2.revision);
          setError('风险核对状态已更新（STALE_REVISION），已刷新最新报告；请重新操作。');
        } catch (e2) {
          setError('风险核对状态已更新（STALE_REVISION）：' + errText(err) + ' 请刷新报告后重试。');
        }
        renderReport({ keepScroll: true });
        return;
      }
      setError('风险核对失败：' + errText(err, '请稍后重试。'));
      renderReport({ keepScroll: true });
    }
  }

  function handleReportClick(t) {
    if (t.closest('[data-ce-refresh-report]')) { if (state.reportRunId) openReport(state.reportRunId); return; }
    if (t.closest('[data-ce-evidence-more]')) {
      state.reportEvidenceAll = !state.reportEvidenceAll;
      renderReport({ keepScroll: true });
      return;
    }
    var evBtn = t.closest('[data-ce-evidence-open]');
    if (evBtn) { openEvidenceFocus(evBtn); return; }
    var toggle = t.closest('[data-ce-pair-toggle]');
    if (toggle) { togglePair(toggle); return; }
    if (t.closest('[data-ce-action="pairs-toggle-all"]')) { toggleAllPairs(); return; }
    var riskBtn = t.closest('[data-ce-risk-disposition]');
    if (riskBtn) { submitRisk(riskBtn); return; }
    if (t.closest('#ceReportRefresh') || t.closest('[data-ce-action="refresh-report"]')) { if (state.reportRunId) openReport(state.reportRunId); return; }
    if (t.closest('#ceExportSummary') || t.closest('[data-ce-action="export-summary"]')) { doExport(state.reportRunId, 'summary'); return; }
    if (t.closest('#ceExportFull') || t.closest('[data-ce-action="export-full"]')) { doExport(state.reportRunId, 'full'); return; }
    if (t.closest('#ceDeleteRun') || t.closest('[data-ce-action="delete"]')) { askDelete(state.reportRunId, { from: 'report' }); return; }
  }

  async function doExport(runId, detail) {
    if (!runId || state.exportBusy) return;
    if (detail !== 'summary' && detail !== 'full') detail = 'summary';
    state.exportBusy = detail;
    clearError();
    if (state.view === 'report' && state.report) renderReport({ keepScroll: true });
    else if (state.view === 'history') renderHistory();
    try {
      var res;
      try {
        res = await fetch(API_BASE + '/runs/' + encodeURIComponent(runId) + '/export?detail=' + encodeURIComponent(detail), {
          method: 'GET', cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' }
        });
      } catch (e) {
        throw new CeError('无法连接服务，导出失败。', { code: 'NETWORK', status: 0 });
      }
      if (!res.ok) {
        var data = null;
        try { data = await res.json(); } catch (e) { data = null; }
        var code = (data && data.code) || ('HTTP_' + res.status);
        var info = { code: code, status: res.status, required: null };
        var msg = errorCopyFor(info) || (data && (data.error || data.message)) || ('导出失败（HTTP ' + res.status + '）');
        if (code === 'NOT_REVEALED') msg = '尚未揭榜，不能导出；请先完成盲评并揭榜。';
        throw new CeError(msg, info);
      }
      var blob = await res.blob();
      var filename = 'companion-' + runId + '-' + detail + '.json';
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        try { a.remove(); } catch (e) { /* 忽略 */ }
        try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
      }, 1500);
      showToast('已生成下载：' + filename + (detail === 'full' ? '（全文含脱敏转录，请妥善保管）' : '（摘要不含全文）'), 'ok');
    } catch (err) {
      setError('导出失败：' + errText(err, '请稍后重试。'));
    }
    state.exportBusy = '';
    if (state.view === 'report' && state.report) renderReport({ keepScroll: true });
    else if (state.view === 'history') renderHistory();
  }

  function renderDeleteConfirm() {
    var overlay = $id('ceDeleteConfirm');
    if (!overlay) return;
    clearNode(overlay);
    var dt = state.deleteTarget;
    if (!dt) return;
    var dialog = h('div', { class: 'ce-dialog sm', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ceDeleteTitle' },
      h('div', { class: 'ce-dialog-head' },
        h('div', {},
          h('div', { class: 'ce-dialog-title', id: 'ceDeleteTitle' }, '删除这条选型记录？'),
          h('div', { class: 'ce-dialog-sub' }, '需要二次确认；删除后不可恢复。')),
        h('button', { type: 'button', class: 'ce-dialog-close', 'data-ce-delete-close': '1', 'aria-label': '关闭删除确认', disabled: state.deleteBusy }, '×')),
      h('div', { class: 'ce-dialog-body' },
        h('div', { class: 'ce-alert warn' },
          '将删除该批次的选型记录、盲评票、风险核对与报告（runId: ', h('span', { class: 'ce-mono' }, dt.runId), '）。不会影响经典评估、其他批次或旧数据。'),
        h('div', { id: 'ceDeleteConfirmError', class: 'ce-inline-error', role: 'alert', hidden: true })),
      h('div', { class: 'ce-dialog-foot' },
        h('button', { type: 'button', id: 'ceDeleteConfirmCancel', class: 'ce-btn ghost', 'data-ce-delete-cancel': '1', disabled: state.deleteBusy }, '取消'),
        h('button', { type: 'button', id: 'ceDeleteConfirmOk', class: 'ce-btn danger', 'data-ce-delete-ok': '1', disabled: state.deleteBusy }, state.deleteBusy ? '删除中…' : '确认删除')));
    overlay.appendChild(dialog);
  }

  function askDelete(runId, opts) {
    if (!runId) return;
    opts = opts || {};
    state.deleteTarget = { runId: runId, from: opts.from || 'history', lastFocus: document.activeElement };
    state.deleteBusy = false;
    renderDeleteConfirm();
    var overlay = $id('ceDeleteConfirm');
    if (!overlay) return;
    overlay.hidden = false;
    updateModalClass();
    var cancel = $id('ceDeleteConfirmCancel');
    nextFrame(function () { if (cancel && typeof cancel.focus === 'function') cancel.focus(); });
  }

  function closeDeleteConfirm(force) {
    var dt = state.deleteTarget;
    if (!dt) return;
    if (state.deleteBusy && !force) return;
    var last = dt.lastFocus;
    state.deleteTarget = null;
    state.deleteBusy = false;
    var overlay = $id('ceDeleteConfirm');
    if (overlay) { overlay.hidden = true; clearNode(overlay); }
    updateModalClass();
    if (last && typeof last.focus === 'function' && document.contains(last)) { try { last.focus(); } catch (e) { /* 忽略 */ } }
  }

  async function confirmDelete() {
    var dt = state.deleteTarget;
    if (!dt || state.deleteBusy) return;
    var runId = dt.runId;
    state.deleteBusy = true;
    var errBox = $id('ceDeleteConfirmError');
    if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
    var ok = $id('ceDeleteConfirmOk');
    var cancel = $id('ceDeleteConfirmCancel');
    if (ok) { ok.disabled = true; ok.textContent = '删除中…'; }
    if (cancel) cancel.disabled = true;
    try {
      await apiRequest('DELETE', runPath(runId));
      closeDeleteConfirm(true);
      if (state.reportRunId === runId) {
        state.report = null;
        state.reportRun = null;
        state.reportRunId = '';
        state.reportRevision = 0;
        state.reportOpenPairs = new Set();
        state.reportFocus = null;
        state.reportError = '';
      }
      if (state.reviewRunId === runId) { state.review = null; state.reviewRunId = ''; state.reviewError = ''; }
      state.history.expandedRunId = '';
      state.history.targetRunId = '';
      showToast('已删除该批次（仅此条新版记录；经典评估不受影响）。', 'ok');
      await refreshInProgress();
      if (state.view === 'report' || state.view === 'review') {
        state.historyTab = 'companion';
        setView('history');
        await loadCompanionHistory({ reset: true });
      } else if (state.view === 'history') {
        await loadCompanionHistory({ reset: true });
      }
    } catch (err) {
      state.deleteBusy = false;
      if (ok) { ok.disabled = false; ok.textContent = '确认删除'; }
      if (cancel) cancel.disabled = false;
      if (err && err.code === 'NOT_FOUND') {
        closeDeleteConfirm(true);
        showToast('记录已不存在，已刷新列表。', 'warn');
        await refreshInProgress();
        if (state.view === 'history') await loadCompanionHistory({ reset: true });
        return;
      }
      var msg = errText(err, '删除失败，请稍后重试。');
      if (err && err.code === 'ACTIVE_RUN') msg = ERROR_COPY.ACTIVE_RUN + ' 请先停止并等待终态，再删除。';
      if (errBox) { errBox.hidden = false; errBox.textContent = msg; }
      setError(msg);
    }
  }

  /* ────────────────────────── 历史 ────────────────────────── */

  function findRunInHistory(runId) {
    var items = state.history.items || [];
    for (var i = 0; i < items.length; i += 1) if (items[i] && items[i].runId === runId) return items[i];
    return null;
  }

  function historyVerdictNodes(run) {
    if (!run || run.revealed !== true) return null;
    var vv = (run.verdicts && typeof run.verdicts === 'object') ? run.verdicts : {};
    var vl = (run.verdictLabels && typeof run.verdictLabels === 'object') ? run.verdictLabels : {};
    var out = [];
    ['im', 'rp'].forEach(function (track) {
      var v = vv[track] !== undefined && vv[track] !== null ? String(vv[track]) : '';
      var label = vl[track] !== undefined && vl[track] !== null ? String(vl[track]) : '';
      if (!v && !label) return;
      out.push(h('span', { class: 'ce-badge ' + verdictToneClass(v), 'data-ce-run-verdict': track }, trackShort(track) + ' · ' + (label || verdictText(v))));
    });
    if (!out.length) return h('div', { class: 'ce-history-verdicts' }, h('span', { class: 'ce-badge muted' }, '已揭榜 · 查看报告'));
    return h('div', { class: 'ce-history-verdicts' }, out);
  }

  function historyDiagNode(run) {
    var runId = run.runId;
    var hst = state.history;
    var detail = hst.diagCache[runId] || null;
    var wrap = h('div', { class: 'ce-history-diag', 'data-ce-run-diag': runId });
    if (hst.diagLoading && hst.diagLoading[runId]) {
      wrap.appendChild(h('div', { class: 'ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在读取详细诊断…'));
    }
    if (hst.diagError && hst.diagError[runId]) {
      wrap.appendChild(h('div', { class: 'ce-inline-error' }, '读取详细诊断失败：' + hst.diagError[runId]));
    }
    var diag = run.diagnostic || {};
    var err = (detail && detail.error) || run.error || {};
    var code = String(err.code || diag.code || '');
    var msg = String(err.message || diag.message || '');
    if (code || msg) {
      wrap.appendChild(h('div', { class: 'ce-history-diag-error' }, (code ? '[' + code + '] ' : '') + (msg || fixedFromRun(detail || run))));
    }
    var d = detail || run;
    var prog = d.progress || run.progress || {};
    var rev = d.review || run.review || {};
    var kv = h('div', { class: 'ce-kv-grid' });
    function kvItem(k, v) {
      kv.appendChild(h('div', { class: 'ce-kv' },
        h('span', { class: 'k' }, k),
        h('span', { class: 'v' + (/^[0-9/:. —-]+$/.test(String(v)) ? ' mono' : '') }, String(v === null || v === undefined || v === '' ? '—' : v))));
    }
    kvItem('状态', statusLabel(d.status || run.status));
    kvItem('阶段', stageLabel(d.stage || run.stage));
    kvItem('开始', fmtTime(d.startedAt || run.startedAt, true));
    kvItem('结束', fmtTime(d.finishedAt || run.finishedAt, true));
    kvItem('耗时', fmtDuration(d.elapsedMs !== undefined ? d.elapsedMs : run.elapsedMs));
    kvItem('已尝试 / 上限', fmtInt(prog.attempted) + ' / ' + fmtInt(prog.maxCalls));
    kvItem('完成 / 失败', fmtInt(prog.completed) + ' / ' + fmtInt(prog.failed));
    kvItem('人工盲评', rev.total !== null && rev.total !== undefined ? (fmtInt(rev.answered) + ' / ' + fmtInt(rev.total)) : '—');
    if (code) kvItem('错误码', code);
    wrap.appendChild(kv);
    if (d.error && Object.keys(d.error).length) {
      var errTextParts = [];
      if (d.error.message) errTextParts.push(String(d.error.message));
      if (d.error.code && !code) errTextParts.push('错误码 ' + d.error.code);
      if (errTextParts.length) wrap.appendChild(h('div', { class: 'ce-history-diag-note' }, '服务端诊断：' + errTextParts.join(' · ')));
    }
    if (run.status === 'stopped' || run.status === 'failed' || run.status === 'interrupted') {
      wrap.appendChild(h('div', { class: 'ce-history-diag-note' }, '未完成选型，不计为完整结果。重新测试需新建批次并重新确认费用；页面不会自动重放、自动换模型或重发。'));
    }
    wrap.appendChild(h('div', { class: 'ce-history-diag-note ce-mono' }, 'runId: ' + runId));
    return wrap;
  }

  function historyItemNode(run) {
    var runId = String(run.runId || '');
    var status = run.status;
    var stopping = !!state.history.stopping[runId] || status === 'stopping';
    var expanded = state.history.expandedRunId === runId;
    var target = state.history.targetRunId === runId;
    var actions = run.actions || {};
    var isTerminal = status === 'stopped' || status === 'failed' || status === 'interrupted';
    var item = h('article', {
      class: 'ce-history-item' + (expanded ? ' is-expanded' : '') + (target ? ' is-target' : ''),
      'data-ce-run-id': runId, 'data-ce-run-status': status || ''
    });
    var main = h('div', { class: 'ce-history-main' });
    var info = h('div', { class: 'ce-history-info' });
    var stText = stopping && status === 'running' ? '正在停止…' : statusLabel(status);
    info.appendChild(h('div', { class: 'ce-history-line1' },
      h('span', { class: 'ce-badge ' + (stopping && status === 'running' ? 'warn' : statusTone(status)) }, stText),
      h('span', { class: 'ce-history-date' }, fmtTime(run.startedAt || run.updatedAt, true)),
      h('span', { class: 'ce-pill' }, MODE_LABELS[run.mode] || String(run.mode || '—')),
      h('span', { class: 'ce-pill' }, PRIORITY_LABELS[run.priority] || String(run.priority || '—')),
      run.revealed === true ? h('span', { class: 'ce-pill ok' }, '已揭榜') : null,
      h('span', { class: 'ce-history-runid' }, runId)));
    var meta = ['阶段 ' + stageLabel(run.stage)];
    var caseCount = suiteCaseCountText(run.mode);
    if (caseCount) meta.push(caseCount);
    var prog = run.progress || {};
    if (prog.attempted != null || prog.maxCalls != null) {
      meta.push('已尝试 ' + fmtInt(prog.attempted) + ' / ' + fmtInt(prog.maxCalls) + (Number(prog.failed) > 0 ? ' · 失败 ' + fmtInt(prog.failed) : ''));
    }
    var review = run.review || {};
    if (review.total != null) {
      if (Number(review.total) === 0) meta.push(run.revealed ? '无需人工盲评（0 张）' : '盲评：未抽到卡片');
      else meta.push('盲评 ' + fmtInt(review.answered) + ' / ' + fmtInt(review.total));
    }
    if (run.updatedAt) meta.push('更新 ' + fmtTime(run.updatedAt));
    info.appendChild(h('div', { class: 'ce-history-meta' }, meta.join(' · ')));
    var vNodes = historyVerdictNodes(run);
    if (vNodes) info.appendChild(vNodes);
    main.appendChild(info);

    var acts = h('div', { class: 'ce-history-actions' });
    if (status === 'running' || status === 'stopping') {
      if (actions.canView !== false) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small', 'data-ce-action': 'progress', 'aria-label': '查看运行中批次进度' }, '查看进度'));
      if (actions.canStop !== false) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small danger', 'data-ce-action': 'stop', disabled: stopping, 'aria-label': stopping ? '正在停止批次' : '停止运行中批次' }, stopping ? '正在停止…' : '停止'));
    } else if (status === 'reviewing') {
      if (actions.canReview !== false) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small primary', 'data-ce-action': 'review', 'aria-label': '继续盲评此批次' }, '继续盲评'));
    } else if (status === 'revealed') {
      if (actions.canView !== false) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small primary', 'data-ce-action': 'view', 'aria-label': '查看此批次报告' }, '查看报告'));
      if (actions.canExport !== false) {
        acts.appendChild(h('button', { type: 'button', class: 'ce-btn small', 'data-ce-action': 'export-summary', disabled: !!state.exportBusy, 'aria-label': '导出摘要 JSON' }, state.exportBusy === 'summary' ? '导出中…' : '导出摘要'));
        acts.appendChild(h('button', { type: 'button', class: 'ce-btn small', 'data-ce-action': 'export-full', disabled: !!state.exportBusy, 'aria-label': '导出全文 JSON' }, state.exportBusy === 'full' ? '导出中…' : '导出全文'));
      }
      if (actions.canDelete !== false) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small danger', 'data-ce-action': 'delete', 'aria-label': '删除此批次' }, '删除'));
    } else if (isTerminal) {
      acts.appendChild(h('button', { type: 'button', class: 'ce-btn small', 'data-ce-action': 'diagnostics', 'aria-expanded': expanded ? 'true' : 'false', 'aria-label': expanded ? '收起诊断' : '查看中止或失败原因' }, expanded ? '收起诊断' : '查看原因'));
      acts.appendChild(h('button', { type: 'button', class: 'ce-btn small danger', 'data-ce-action': 'delete', 'aria-label': '删除此批次' }, '删除'));
    } else {
      if (actions.canView) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small', 'data-ce-action': 'progress' }, '查看'));
      if (actions.canDelete) acts.appendChild(h('button', { type: 'button', class: 'ce-btn small danger', 'data-ce-action': 'delete' }, '删除'));
    }
    main.appendChild(acts);
    item.appendChild(main);
    if (expanded) item.appendChild(historyDiagNode(run));
    return item;
  }

  async function ensureDiagnostic(runId) {
    var hst = state.history;
    if (!runId || hst.diagCache[runId] || (hst.diagLoading && hst.diagLoading[runId])) return;
    if (!hst.diagError) hst.diagError = {};
    hst.diagLoading[runId] = true;
    if (state.view === 'history' && state.historyTab === 'companion') renderHistory();
    try {
      var run = await fetchRun(runId);
      if (run) hst.diagCache[runId] = run;
      delete hst.diagError[runId];
    } catch (err) {
      hst.diagError[runId] = errText(err, '读取诊断失败');
    }
    delete hst.diagLoading[runId];
    if (state.view === 'history' && state.historyTab === 'companion') renderHistory();
  }

  async function loadCompanionHistory(opts) {
    opts = opts || {};
    var h = state.history;
    if (!opts.reset && (h.loading || !h.nextCursor)) return;
    var seq = (state.historySeq = (state.historySeq || 0) + 1);
    if (opts.reset) {
      h.items = [];
      h.nextCursor = null;
      h.corrupt = 0;
      h.loaded = false;
      h.error = '';
      if (state.history.targetRunId) h.expandedRunId = state.history.targetRunId;
    }
    h.loading = true;
    if (state.view === 'history' && state.historyTab === 'companion') renderHistory();
    try {
      var q = '/runs?limit=20' + (!opts.reset && h.nextCursor ? '&cursor=' + encodeURIComponent(h.nextCursor) : '');
      var out = await apiRequest('GET', q);
      if (seq !== state.historySeq) return;
      var runs = Array.isArray(out.runs) ? out.runs : [];
      if (opts.reset) {
        h.items = runs;
      } else {
        var seen = {};
        h.items.forEach(function (r) { if (r && r.runId) seen[r.runId] = true; });
        runs.forEach(function (r) { if (r && r.runId && !seen[r.runId]) { h.items.push(r); seen[r.runId] = true; } });
      }
      h.nextCursor = out.nextCursor || null;
      h.corrupt = Number(out.corrupt) || 0;
      h.error = '';
      h.loaded = true;
    } catch (err) {
      if (seq !== state.historySeq) return;
      h.error = errText(err, '读取历史失败');
      if (opts.reset) { h.items = []; h.nextCursor = null; h.loaded = true; }
    }
    if (seq !== state.historySeq) return;
    h.loading = false;
    if (state.view === 'history' && state.historyTab === 'companion') renderHistory();
    var target = h.expandedRunId;
    if (target && h.items.some(function (r) { return r && r.runId === target; })) {
      await ensureDiagnostic(target);
    }
    if (h.scrollTarget) {
      var tid = h.scrollTarget;
      h.scrollTarget = '';
      nextFrame(function () {
        var host = $id('ceHistory');
        if (!host) return;
        var nodes = host.querySelectorAll('[data-ce-run-id]');
        for (var i = 0; i < nodes.length; i += 1) {
          if (nodes[i].getAttribute('data-ce-run-id') === tid) { scrollIntoViewSafe(nodes[i], 'start'); break; }
        }
      });
    }
  }

  async function goHistoryRun(runId, opts) {
    opts = opts || {};
    state.historyTab = 'companion';
    state.history.expandedRunId = runId;
    state.history.targetRunId = runId;
    state.history.scrollTarget = runId;
    if (opts.run) state.history.diagCache[runId] = opts.run;
    setView('history');
    await loadCompanionHistory({ reset: true });
  }

  async function loadClassicHistory() {
    var c = state.classic;
    c.loading = true;
    c.error = '';
    if (state.view === 'history' && state.historyTab === 'classic') renderHistory();
    try {
      var res;
      try {
        res = await fetch('/api/eval/runs?limit=30', { headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin' });
      } catch (e) {
        throw new CeError('无法连接服务，读取经典历史失败。', { code: 'NETWORK', status: 0 });
      }
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (!res.ok || !data || data.ok === false) {
        throw new CeError((data && (data.error || data.message)) || ('读取经典历史失败（HTTP ' + res.status + '）'), { code: (data && data.code) || 'CLASSIC_FAILED', status: res.status });
      }
      c.items = Array.isArray(data.runs) ? data.runs : [];
      c.error = '';
      c.loaded = true;
    } catch (err) {
      c.error = errText(err, '读取经典历史失败');
      c.items = [];
      c.loaded = true;
    }
    c.loading = false;
    if (state.view === 'history' && state.historyTab === 'classic') renderHistory();
  }

  function buildClassicHistoryNodes(host) {
    var c = state.classic;
    host.appendChild(h('div', { class: 'ce-alert info ce-history-classic-note' },
      '经典评估历史（只读）。数据来自旧接口 /api/eval/runs，与新版完全分开；此处读取失败不会影响新版。删除或继续人工盲评请到经典「校准与历史」页。'));
    if (c.error && !c.items.length) {
      host.appendChild(h('div', { class: 'ce-empty' },
        h('strong', {}, '读取经典历史失败'),
        h('p', {}, c.error),
        h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
          h('button', { type: 'button', class: 'ce-btn', 'data-ce-classic-retry': '1' }, '重试'),
          h('button', { type: 'button', class: 'ce-btn ghost', 'data-ce-goto-classic-mode': '1' }, '切到经典评估'))));
      return;
    }
    if (c.loading && !c.loaded) {
      host.appendChild(h('div', { class: 'ce-empty ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在读取经典评估历史…'));
      return;
    }
    if (!c.items.length) {
      host.appendChild(h('div', { class: 'ce-empty' },
        h('strong', {}, '还没有经典评估记录'),
        h('p', {}, '经典评估的旧评测记录会出现在这里；新版记录请在「伴侣选型（新版）」查看。'),
        h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
          h('button', { type: 'button', class: 'ce-btn primary', 'data-ce-goto-classic-mode': '1' }, '切到经典评估'))));
      return;
    }
    var table = h('table', { class: 'ce-classic-table' });
    table.appendChild(h('thead', {}, h('tr', {},
      h('th', {}, '时间'), h('th', {}, '人设'), h('th', {}, '模型与总分'), h('th', {}, '对话'), h('th', {}, '状态'))));
    var tbody = h('tbody', {});
    c.items.forEach(function (r) {
      if (!r) return;
      var models = '—';
      if (Array.isArray(r.models) && r.models.length) {
        models = r.models.map(function (m) {
          var nm = String((m && (m.label || m.model)) || '—');
          var total = m && m.total !== null && m.total !== undefined && Number.isFinite(Number(m.total)) ? Number(m.total).toFixed(1) : '—';
          return nm + ' ' + total;
        }).join(' · ');
      }
      var stText = r.status === 'done' ? '完成' : r.status === 'stopped' ? '中止' : String(r.status || '未知');
      var tone = r.status === 'done' ? 'ok' : r.status === 'stopped' ? 'warn' : 'muted';
      tbody.appendChild(h('tr', { 'data-ce-classic-run': String(r.id || '') },
        h('td', {}, fmtTime(r.startedAt, true)),
        h('td', {}, String(r.personaName || '—')),
        h('td', { class: 'models' }, models),
        h('td', { class: 'num' }, fmtInt(r.dialogues)),
        h('td', {}, h('span', { class: 'ce-badge ' + tone }, stText))));
    });
    table.appendChild(tbody);
    host.appendChild(h('div', { class: 'ce-classic-table-wrap' }, table));
  }

  function renderHistory(opts) {
    opts = opts || {};
    var host = $id('ceHistory');
    if (!host) return;
    var y = opts.keepScroll ? (window.pageYOffset || document.documentElement.scrollTop || 0) : null;
    clearNode(host);
    var toolbar = h('div', { class: 'ce-history-toolbar' },
      h('div', { class: 'ce-seg', role: 'group', 'aria-label': '历史版本切换' },
        h('button', {
          type: 'button', class: 'ce-seg-btn' + (state.historyTab === 'companion' ? ' is-active' : ''),
          'data-ce-history-tab': 'companion', 'aria-pressed': state.historyTab === 'companion' ? 'true' : 'false'
        }, '伴侣选型（新版）'),
        h('button', {
          type: 'button', class: 'ce-seg-btn' + (state.historyTab === 'classic' ? ' is-active' : ''),
          'data-ce-history-tab': 'classic', 'aria-pressed': state.historyTab === 'classic' ? 'true' : 'false'
        }, '经典评估（只读）')),
      h('span', { class: 'ce-spacer' }),
      state.historyTab === 'companion'
        ? h('button', { type: 'button', class: 'ce-btn small ghost', id: 'ceHistoryRefresh', 'data-ce-history-refresh': '1', disabled: state.history.loading }, state.history.loading ? '刷新中…' : '刷新列表')
        : h('button', { type: 'button', class: 'ce-btn small ghost', 'data-ce-history-refresh': '1', disabled: state.classic.loading }, state.classic.loading ? '读取中…' : '刷新经典历史'));
    host.appendChild(toolbar);

    if (state.historyTab === 'classic') {
      buildClassicHistoryNodes(host);
      if (y !== null) nextFrame(function () { window.scrollTo(0, y); });
      return;
    }

    var hst = state.history;
    if (hst.error && !hst.items.length) {
      host.appendChild(h('div', { class: 'ce-empty' },
        h('strong', {}, '读取历史失败'),
        h('p', {}, hst.error),
        h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
          h('button', { type: 'button', class: 'ce-btn', 'data-ce-history-refresh': '1' }, '重试'))));
      if (y !== null) nextFrame(function () { window.scrollTo(0, y); });
      return;
    }
    if ((hst.loading && !hst.items.length) || (!hst.loaded && !hst.items.length)) {
      host.appendChild(h('div', { class: 'ce-empty ce-loading' }, h('span', { class: 'ce-spinner', 'aria-hidden': 'true' }), '正在读取新版历史…'));
      if (y !== null) nextFrame(function () { window.scrollTo(0, y); });
      return;
    }
    if (!hst.items.length) {
      host.appendChild(h('div', { class: 'ce-empty' },
        h('strong', {}, '还没有新版选型记录'),
        h('p', {}, '在「配置与运行」完成一次估算并确认开始后，批次会出现在这里；刷新页面不会自动重跑或自动恢复付费生成。'),
        h('div', { class: 'ce-row', style: { justifyContent: 'center' } },
          h('button', { type: 'button', class: 'ce-btn primary', 'data-ce-goto': 'config' }, '去配置'))));
      if (y !== null) nextFrame(function () { window.scrollTo(0, y); });
      return;
    }
    if (hst.corrupt > 0) {
      host.appendChild(h('div', { class: 'ce-alert warn', style: { marginBottom: '8px' } }, '有 ' + fmtInt(hst.corrupt) + ' 份历史文件不可读（已跳过），不影响其他记录。'));
    }
    if (hst.error) {
      host.appendChild(h('div', { class: 'ce-alert warn', style: { marginBottom: '8px' } }, '刷新/加载更多失败：' + hst.error + '（当前显示已加载的记录）'));
    }
    var list = h('div', { class: 'ce-history-list' });
    hst.items.forEach(function (run) { if (run && run.runId) list.appendChild(historyItemNode(run)); });
    host.appendChild(list);
    if (hst.nextCursor) {
      host.appendChild(h('div', { class: 'ce-history-more' },
        h('button', { type: 'button', id: 'ceHistoryMore', class: 'ce-btn', 'data-ce-history-more': '1', disabled: hst.loading }, hst.loading ? '加载中…' : '加载更多')));
    } else {
      host.appendChild(h('div', { class: 'ce-history-more' }, h('span', { class: 'ce-hint' }, '已加载全部记录（每次刷新重新读取）。')));
    }
    if (y !== null) nextFrame(function () { window.scrollTo(0, y); });
  }

  function handleHistoryClick(t) {
    var tabBtn = t.closest('[data-ce-history-tab]');
    if (tabBtn) {
      var tab = tabBtn.getAttribute('data-ce-history-tab') === 'classic' ? 'classic' : 'companion';
      state.historyTab = tab;
      if (tab === 'classic') { renderHistory(); loadClassicHistory(); }
      else { renderHistory(); loadCompanionHistory({ reset: true }); }
      return;
    }
    if (t.closest('[data-ce-history-refresh]')) {
      if (state.historyTab === 'classic') loadClassicHistory(); else loadCompanionHistory({ reset: true });
      return;
    }
    if (t.closest('[data-ce-classic-retry]')) { loadClassicHistory(); return; }
    if (t.closest('[data-ce-history-more]')) { loadCompanionHistory({ reset: false }); return; }
    if (t.closest('[data-ce-goto-classic-mode]')) { switchMode('classic'); return; }
    var row = t.closest('[data-ce-run-id]');
    if (!row) return;
    var runId = row.getAttribute('data-ce-run-id') || '';
    var actBtn = t.closest('[data-ce-action]');
    if (!actBtn || !runId) return;
    var action = actBtn.getAttribute('data-ce-action');
    if (action === 'review') { openReview(runId); return; }
    if (action === 'view') { openReport(runId); return; }
    if (action === 'progress') { attachProgress(runId, findRunInHistory(runId)); return; }
    if (action === 'stop') { stopRunInline(runId, state.history.stopping, renderHistory); return; }
    if (action === 'export-summary') { doExport(runId, 'summary'); return; }
    if (action === 'export-full') { doExport(runId, 'full'); return; }
    if (action === 'delete') { askDelete(runId, { from: 'history' }); return; }
    if (action === 'diagnostics') {
      if (state.history.expandedRunId === runId) {
        state.history.expandedRunId = '';
        state.history.targetRunId = '';
        renderHistory({ keepScroll: true });
      } else {
        state.history.expandedRunId = runId;
        state.history.targetRunId = runId;
        renderHistory({ keepScroll: true });
        ensureDiagnostic(runId);
      }
    }
  }

  /* ────────────────────────── 事件绑定 ────────────────────────── */

  function onRootClick(e) {
    var t = e.target;
    if (!t || typeof t.closest !== 'function') return;

    var confirmEl = $id('ceConfirm');
    if (confirmEl && !confirmEl.hidden) {
      if (t === confirmEl) { closeConfirm(); return; }
      if (t.closest('#ceConfirm')) {
        if (t.closest('[data-ce-confirm-cancel]') || t.closest('[data-ce-confirm-close]')) { closeConfirm(); return; }
        if (t.closest('#ceConfirmStart')) { startFromConfirm(); return; }
      }
      return;
    }
    var delEl = $id('ceDeleteConfirm');
    if (delEl && !delEl.hidden) {
      if (t === delEl) { closeDeleteConfirm(); return; }
      if (t.closest('[data-ce-delete-cancel]') || t.closest('[data-ce-delete-close]')) { closeDeleteConfirm(); return; }
      if (t.closest('#ceDeleteConfirmOk')) { confirmDelete(); return; }
      return;
    }
    if (t.closest('[data-ce-error-close]')) { clearError(); return; }
    var gotoEl = t.closest('[data-ce-goto]');
    if (gotoEl) { handleSubnav(gotoEl.getAttribute('data-ce-goto')); return; }
    var subBtn = t.closest('.ce-subnav [data-ce-view]');
    if (subBtn) { handleSubnav(subBtn.getAttribute('data-ce-view')); return; }
    var inProg = t.closest('[data-ce-inprogress-action]');
    if (inProg) { onInProgressAction(inProg); return; }
    var progAction = t.closest('[data-ce-progress-action]');
    if (progAction) { onProgressAction(progAction); return; }
    if (t.closest('[data-ce-add-candidate]')) { addCandidate(); return; }
    var rmCand = t.closest('[data-ce-remove-candidate]');
    if (rmCand) { removeCandidate(rmCand.getAttribute('data-ce-remove-candidate')); return; }
    if (t.closest('#ceStartBtn')) { onStartClick(); return; }
    if (t.closest('#ceStopBtn')) { stopCurrentRun(); return; }
    if (t.closest('#ceReview')) { handleReviewClick(t); return; }
    if (t.closest('#ceReport')) { handleReportClick(t); return; }
    if (t.closest('#ceHistory')) { handleHistoryClick(t); return; }
  }

  function onRootInput(e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    if (t.id === 'ceMaxCalls') {
      if (state.confirm && !state.confirm.busy) {
        state.confirm.maxCalls = t.value;
        validateConfirmMax();
      }
      return;
    }
    var field = t.getAttribute('data-ce-field');
    if (field === 'thinkBudget') {
      var budgetRowEl = t.closest('[data-ce-role]');
      var budgetRow = budgetRowEl ? rowStateFromEl(budgetRowEl) : null;
      if (!budgetRow) return;
      budgetRow.thinkingBudget = t.value;
      onConfigEdited();
      return;
    }
    if (field === 'label' || field === 'url' || field === 'model' || field === 'apiKey' || field === 'priceInput' || field === 'priceOutput') {
      var rowEl = t.closest('[data-ce-role]');
      if (!rowEl) return;
      var row = rowStateFromEl(rowEl);
      if (!row) return;
      row[field] = t.value;
      if (field === 'url' || field === 'model') {
        row.channelIndex = -1;
        var sel = rowEl.querySelector('select[data-ce-field="channel"]');
        if (sel && sel.value !== '') sel.value = '';
      }
      onConfigEdited({ invalidate: field !== 'apiKey' });
      return;
    }
    if (t.id === 'ceTemperature') { state.settings.temperature = t.value; onConfigEdited(); return; }
    if (t.id === 'ceSettingsMaxTokens') { state.settings.maxTokens = t.value; onConfigEdited(); return; }
  }

  function onRootChange(e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    if (t.matches && t.matches('input[data-ce-field="thinkOn"]')) {
      var thinkRowEl = t.closest('[data-ce-role]');
      var thinkRow = thinkRowEl ? rowStateFromEl(thinkRowEl) : null;
      if (!thinkRow) return;
      thinkRow.thinkingOn = !!t.checked;
      onConfigEdited();
      return;
    }
    if (t.matches && t.matches('select[data-ce-field="thinkEffort"]')) {
      var effRowEl = t.closest('[data-ce-role]');
      var effRow = effRowEl ? rowStateFromEl(effRowEl) : null;
      if (!effRow) return;
      effRow.thinkingEffort = t.value;
      effRow.thinkingBudget = '';
      var budgetEl = effRowEl.querySelector('input[data-ce-field="thinkBudget"]');
      if (budgetEl) budgetEl.value = '';
      onConfigEdited();
      return;
    }
    if (t.id === 'ceJudgeMode') {
      state.judge.mode = t.value === 'judge' ? 'judge' : 'none';
      renderConfigRows();
      onConfigEdited();
      return;
    }
    if (t.matches && t.matches('select[data-ce-field="channel"]')) {
      var rowEl = t.closest('[data-ce-role]');
      if (!rowEl) return;
      var row = rowStateFromEl(rowEl);
      if (!row) return;
      if (t.value === '') { row.channelIndex = -1; onConfigEdited(); return; }
      var idx = Number(t.value);
      if (!Number.isInteger(idx) || !state.channels[idx]) { row.channelIndex = -1; onConfigEdited(); return; }
      row.channelIndex = idx;
      applyChannelToRow(row, state.channels[idx]);
      renderConfigRows();
      onConfigEdited();
      return;
    }
    if (t.matches && t.matches('select[data-ce-field="currency"]')) {
      var rEl = t.closest('[data-ce-role]');
      var row2 = rEl ? rowStateFromEl(rEl) : null;
      if (!row2) return;
      row2.currency = t.value === 'USD' ? 'USD' : 'CNY';
      onConfigEdited();
      return;
    }
    if (t.id === 'cePriority') {
      state.settings.priority = ['im', 'rp', 'split'].indexOf(t.value) >= 0 ? t.value : 'im';
      onConfigEdited();
      return;
    }
    if (t.id === 'ceRunMode') {
      state.settings.runMode = t.value === 'screen' ? 'screen' : 'full';
      renderFinalistOptions();
      syncSettingsControls();
      onConfigEdited();
      return;
    }
    if (t.id === 'ceReviewLimit') {
      state.settings.reviewLimit = Number(t.value);
      onConfigEdited();
      return;
    }
    if (t.id === 'ceFinalist') {
      state.settings.finalist = t.value || 'auto';
      onConfigEdited();
      return;
    }
  }

  function trapTab(e, container) {
    var sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    var items = Array.prototype.slice.call(container.querySelectorAll(sel)).filter(function (el) {
      return el.offsetParent !== null || el === document.activeElement;
    });
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !container.contains(document.activeElement)) { e.preventDefault(); last.focus(); }
    } else if (document.activeElement === last || !container.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  function onDocKeydown(e) {
    if (!state.started) return;
    var key = e.key;
    var confirmEl = $id('ceConfirm');
    if (confirmEl && !confirmEl.hidden) {
      if (key === 'Escape') { e.preventDefault(); closeConfirm(); return; }
      if (key === 'Tab') { trapTab(e, confirmEl); }
      return;
    }
    var delEl = $id('ceDeleteConfirm');
    if (delEl && !delEl.hidden) {
      if (key === 'Escape') { e.preventDefault(); closeDeleteConfirm(); return; }
      if (key === 'Tab') { trapTab(e, delEl); }
      return;
    }
    if (state.mode !== 'companion' || state.view !== 'review') return;
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (e.repeat) return;
    var ae = document.activeElement;
    if (ae) {
      var tag = String(ae.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae.isContentEditable) return;
    }
    var choice = VOTE_KEYS[key];
    if (!choice) return;
    var rev = state.review;
    if (!rev || !rev.card || rev.locked || rev.revealed || state.reviewBusy || state.reviewLoading) return;
    e.preventDefault();
    submitVote(choice);
  }

  function bindEvents() {
    var root = $id('companionRoot');
    if (!root) return;
    root.addEventListener('click', onRootClick);
    root.addEventListener('input', onRootInput);
    root.addEventListener('change', onRootChange);
    document.addEventListener('keydown', onDocKeydown);
    var sw = $id('ceModeSwitch');
    if (sw) {
      sw.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-ce-mode]') : null;
        if (!btn) return;
        handleModeClick(btn.getAttribute('data-ce-mode'));
      });
    }
  }

  /* ────────────────────────── 初始化 ────────────────────────── */

  function init() {
    if (state.started) return;
    var root = $id('companionRoot');
    if (!root) return; // 节点缺失：直接 return，不影响经典 boot()
    var path = '';
    var q = null;
    try {
      path = String(location.pathname || '');
      q = new URLSearchParams(location.search || '');
    } catch (e) { return; }
    // ?legacy=1 或 /legacy/ 路径：保持旧壳逻辑，不初始化新版
    if (q.get('legacy') === '1') return;
    if (path.indexOf('/legacy/') === 0 || path === '/legacy' || path.indexOf('/legacy') === 0) return;
    var modeParam = q.get('mode');
    state.explicitMode = modeParam === 'classic' ? 'classic' : (modeParam === 'companion' ? 'companion' : '');
    state.started = true;
    try {
      buildSkeleton();
      if (!$id('ceConfigView') || !$id('ceStartBtn') || !$id('ceEstimate') || !$id('ceModeReason')) {
        state.started = false;
        try { clearNode(root); } catch (e) { /* 忽略 */ }
        return;
      }
      bindEvents();
      state.channels = readChannelsSafe();
      initConfigState();
      renderConfigRows();
      setView('config');
      // 默认先处于经典；options 返回 available 后再决定是否默认进入伴侣
      state.mode = 'classic';
      applyModeDom('classic');
      renderEstimate();
      updateStartState();
      renderInProgress();
      renderProgress();
      // 独立 options 检查（5s 超时）；不阻塞经典 boot()
      loadOptions({ initial: true });
    } catch (err) {
      state.started = false;
      try { clearNode(root); } catch (e2) { /* 忽略 */ }
      try { document.documentElement.removeAttribute('data-ce-active-mode'); } catch (e3) { /* 忽略 */ }
      if (window.console && typeof console.warn === 'function') {
        console.warn('[eval-companion] 初始化失败，已留在经典评估：' + (err && err.message ? err.message : String(err)));
      }
    }
  }

  if (document.readyState === 'complete') init();
  else document.addEventListener('DOMContentLoaded', init, { once: true });

  /* 仅用于静态/诊断检查的只读标记（不暴露内部状态） */
  window.LLMCompanionUI = Object.freeze({
    version: 'companion-v1',
    apiBase: API_BASE,
    ready: function () { return !!state.started; }
  });

  /* __APPEND_POINT__ */
})();
