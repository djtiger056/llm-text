/* pipeline.js —— 语音链路联调工作台脚本（第3批结构级重构，自 pipeline.html 内联脚本原样抽出） */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC_MAP[c]; });
  }

  var LS_LLM = 'llm-pipeline-llm-v1';
  var LS_TTS = 'llm-pipeline-tts-v1';
  var LS_CFG = 'llm-pipeline-split-v1';
  var LS_LAST = 'llm-pipeline-last-v1';
  var LS_HIST = 'llm-pipeline-history-v1';
  var MAX_PCM_RUNS = 5;
  var MAX_PCM_BYTES = 20 * 1024 * 1024;
  var HIST_LIMIT = 20;

  var PRESETS = {
    chat: '用三句话介绍一下你自己，口语一点。',
    long: '请用大约三百字讲讲「为什么流式分句能让语音助手听起来更自然」，分成几个自然段，尽量多用短句。',
    markdown: '用 Markdown 列出三条学习建议：**第一条**要具体，第二条给个例子，第三条用 `代码块` 演示。最后总结一句。'
  };

  var state = {
    tab: 'llm',
    llm: [],
    tts: [],
    activeLlm: '',
    activeTts: '',
    mode: 'idle',
    controller: null,
    player: null,
    replayPlayer: null,
    localT0: 0,
    runId: '',
    run: null,
    sentMap: new Map(),
    chunks: [],
    chunkBytes: 0,
    pcmCache: new Map(),
    cacheOrder: [],
    cacheBytes: 0,
    history: [],
    sampleRate: 24000,
    pcmMode: false,
    warnings: [],
    errors: [],
    elapsedTimer: 0
  };

  /* ==================== 基础工具 ==================== */

  function safeGet(key, dflt) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return dflt;
      var v = JSON.parse(raw);
      return v == null ? dflt : v;
    } catch (e) { return dflt; }
  }

  function safeSet(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      toast('本地保存失败：隐私模式或空间已满', true);
      return false;
    }
  }

  function uid() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function num(v, dflt) {
    var n = Number(v);
    return isFinite(n) ? n : dflt;
  }

  function fmtMs(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    return ms < 1000 ? Math.round(ms) + '<small>ms</small>' : (ms / 1000).toFixed(2) + '<small>s</small>';
  }

  function fmtNum(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    return ms < 1000 ? Math.round(ms) : (ms / 1000).toFixed(2) + 's';
  }

  function fmtBytes(n) {
    if (n == null || !isFinite(n)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  function fmtClock(ts) {
    var d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function toast(msg, isErr) {
    var el = $('toast');
    el.textContent = msg;
    el.style.borderColor = isErr ? 'rgba(248,113,113,.5)' : 'rgba(255,255,255,.12)';
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove('show'); }, 2000);
  }

  function showError(msg) {
    var box = $('errorBox');
    box.innerHTML = '<b>出错了</b> · ' + esc(msg);
    box.classList.add('show');
  }

  function hideError() { $('errorBox').classList.remove('show'); }

  function setMetric(id, html, cls) {
    var el = $(id);
    if (!el) return;
    el.innerHTML = html;
    el.className = 'm-value' + (cls ? ' ' + cls : '');
  }

  function metricClass(ms, good, warn) {
    if (ms == null) return '';
    return ms <= good ? 'v-good' : (ms <= warn ? 'v-warn' : 'v-bad');
  }

  /* ==================== 资源池 ==================== */

  function loadStore() {
    state.llm = safeGet(LS_LLM, []);
    if (!Array.isArray(state.llm)) state.llm = [];
    state.tts = safeGet(LS_TTS, []);
    if (!Array.isArray(state.tts)) state.tts = [];
    state.history = safeGet(LS_HIST, []);
    if (!Array.isArray(state.history)) state.history = [];
  }

  function persistLlm() { safeSet(LS_LLM, state.llm.slice(0, 30)); }
  function persistTts() { safeSet(LS_TTS, state.tts.slice(0, 30)); }

  function renderPool() {
    renderList('llm');
    renderList('tts');
  }

  function renderList(kind) {
    var wrap = $(kind === 'llm' ? 'llmList' : 'ttsList');
    var list = state[kind];
    var activeId = kind === 'llm' ? state.activeLlm : state.activeTts;
    if (!list.length) {
      wrap.innerHTML = '<div class="pool-empty">' +
        (kind === 'llm' ? '还没有 LLM 通道，点「＋ 新建」或「⇩ 导入渠道」' : '还没有 TTS 通道，点「＋ 新建」或「⇩ 导入配置」') +
        '</div>';
      return;
    }
    wrap.innerHTML = list.map(function (r) {
      var active = r.id === activeId;
      var meta = kind === 'llm'
        ? (r.model || '') + (r.thinking && r.thinking.enabled ? ' · 思考' : '')
        : ((r.kind === 'openai' ? 'OpenAI' : (r.kind === 'breeze' ? 'Breeze' : (r.family || ''))) + ' · ' + (r.model || ''));
      return '<div class="pool-item' + (active ? ' active' : '') + '" data-id="' + esc(r.id) + '">' +
        '<div class="pool-main"><b>' + esc(r.name || r.model || '未命名') + '</b><span>' + esc(meta) + '</span></div>' +
        '<button class="pool-del" data-del="' + esc(r.id) + '" title="删除">×</button>' +
        '</div>';
    }).join('');
  }

  function collectThinking() {
    return {
      enabled: $('thinkEnabled').value === '1',
      style: $('thinkStyle').value,
      effort: $('thinkEffort').value,
      budget: $('thinkBudget').value
    };
  }

  function applyThinking(t) {
    t = t || {};
    $('thinkEnabled').value = t.enabled ? '1' : '0';
    $('thinkStyle').value = t.style || 'auto';
    $('thinkEffort').value = t.effort || 'medium';
    $('thinkBudget').value = t.budget == null ? '' : t.budget;
    updateThinkPreview();
  }

  function updateThinkPreview() {
    var lib = window.LLMCommon;
    var url = $('llmUrl').value.trim();
    var model = $('llmModel').value.trim();
    if (!lib) return;
    var provider = lib.detectThinkingProvider(url, model);
    $('thinkDetected').textContent = provider;
    var params = lib.buildThinkingParams(collectThinking(), url, model);
    $('thinkPreview').textContent = Object.keys(params).length
      ? JSON.stringify(params, null, 2)
      : '（不下发任何思考参数）';
  }

  function collectLlm() {
    return {
      id: state.activeLlm || '',
      name: $('llmName').value.trim() || $('llmModel').value.trim() || '未命名 LLM',
      url: $('llmUrl').value.trim(),
      apiKey: $('llmKey').value.trim(),
      model: $('llmModel').value.trim(),
      maxTokens: num($('llmMaxTokens').value, 256),
      temperature: num($('llmTemp').value, 0.7),
      system: $('llmSystem').value,
      thinking: collectThinking()
    };
  }

  function applyLlm(rec) {
    rec = rec || {};
    $('llmName').value = rec.name || '';
    $('llmUrl').value = rec.url || '';
    $('llmKey').value = rec.apiKey || '';
    $('llmModel').value = rec.model || '';
    $('llmMaxTokens').value = rec.maxTokens || 256;
    $('llmTemp').value = rec.temperature == null ? 0.7 : rec.temperature;
    $('llmSystem').value = rec.system || '';
    applyThinking(rec.thinking);
    state.activeLlm = rec.id || '';
    renderPool();
    saveLast();
  }

  function detectFamily(model) {
    var m = String(model || '').toLowerCase();
    if (/^breeze-/.test(m)) return 'breeze';
    if (/^cosyvoice/.test(m)) return 'cosyvoice';
    if (/^qwen3?-tts/.test(m)) return 'qwen-tts';
    if (/^qwen-audio/.test(m)) return 'qwen-audio-tts';
    return 'qwen-audio-tts';
  }

  /**
   * 协议与家族的一致性由模型名兜底。
   * 只改模型框、联动事件没触发时（鼠标选 datalist / 回填旧通道 / 输入法组合态），
   * kind 会停在 aliyun，请求打到 dashscope，Breeze 的 Key 直接 401。
   */
  function resolveTtsKind() {
    var kind = $('ttsKind').value;
    var model = $('ttsModel').value.trim();
    var fam = $('ttsFamily').value || detectFamily(model);
    if (kind !== 'openai' && /^breeze-/i.test(model)) {
      kind = 'breeze';
      fam = 'breeze';
    }
    return { kind: kind, family: fam };
  }

  function collectTts() {
    var rk = resolveTtsKind();
    return {
      id: state.activeTts || '',
      name: $('ttsName').value.trim() || $('ttsModel').value.trim() || '未命名 TTS',
      kind: rk.kind,
      url: $('ttsUrl').value.trim(),
      apiKey: $('ttsKey').value.trim(),
      family: rk.family,
      model: $('ttsModel').value.trim(),
      voice: $('ttsVoice').value.trim(),
      format: $('ttsFormat').value,
      sampleRate: num($('ttsSampleRate').value, 24000),
      rate: num($('ttsRate').value, 1),
      pitch: num($('ttsPitch').value, 1),
      volume: num($('ttsVolume').value, 50),
      instruction: $('ttsInstruction').value.trim(),
      paramPlacement: $('ttsPlacement').value,
      languageType: '',
      languageCode: '',
      guidanceScale: 1
    };
  }

  function applyTts(rec) {
    rec = rec || {};
    // 资源池里可能残留「breeze 模型 + 百炼协议」的旧组合，回填时按模型名纠正
    var recModel = String(rec.model || '');
    var recIsBreeze = /^breeze-/i.test(recModel);
    $('ttsName').value = rec.name || '';
    $('ttsKind').value = rec.kind === 'openai'
      ? 'openai'
      : (rec.kind === 'breeze' || rec.family === 'breeze' || recIsBreeze ? 'breeze' : 'aliyun');
    $('ttsUrl').value = rec.url || '';
    $('ttsKey').value = rec.apiKey || '';
    $('ttsFamily').value = recIsBreeze ? 'breeze' : (rec.family || detectFamily(rec.model));
    $('ttsModel').value = rec.model || '';
    $('ttsVoice').value = rec.voice || '';
    $('ttsFormat').value = rec.format || 'pcm';
    $('ttsSampleRate').value = String(rec.sampleRate || 24000);
    $('ttsRate').value = rec.rate == null ? 1 : rec.rate;
    $('ttsPitch').value = rec.pitch == null ? 1 : rec.pitch;
    $('ttsVolume').value = rec.volume == null ? 50 : rec.volume;
    $('ttsInstruction').value = rec.instruction || '';
    $('ttsPlacement').value = rec.paramPlacement || 'input';
    state.activeTts = rec.id || '';
    syncTtsKind();
    refreshVoices();
    renderPool();
    saveLast();
  }

  function syncTtsKind() {
    var kind = $('ttsKind').value;
    var openai = kind === 'openai';
    var breeze = kind === 'breeze';

    // Breeze 的家族固定，参数位置也没意义（body 是扁平的）
    $('ttsFamily').disabled = openai || breeze;
    $('ttsPlacement').disabled = openai || breeze;
    if (breeze) $('ttsFamily').value = 'breeze';

    // format 只支持 pcm / mp3 / wav，采样率固定 24000（上游没有该参数）
    $('ttsFormat').querySelectorAll('option').forEach(function (o) {
      if (o.value === 'opus') o.disabled = openai || breeze;
    });
    if ((openai || breeze) && $('ttsFormat').value === 'opus') $('ttsFormat').value = 'pcm';
    $('ttsSampleRate').disabled = breeze;
    if (breeze) $('ttsSampleRate').value = '24000';

    // 语速/音调/音量对 Breeze 的语义不同：语速映射 speed（同值域），
    // 音量按 0–100 → 0.01–2.0 换算，音调不支持
    $('ttsPitch').disabled = breeze;
    if (breeze) $('ttsPitch').value = 1;

    // 地址与音色占位符跟着协议走。只替换两家各自的默认域名，
    // 自建中转地址（不命中 dashscope / breeze 域名）原样保留。
    var urlEl = $('ttsUrl');
    var cur = urlEl.value.trim();
    if (breeze) {
      if (!cur || /dashscope(-intl)?\.aliyuncs\.com$|\.maas\.aliyuncs\.com$/i.test(cur)) {
        urlEl.value = 'https://api.breeze.blue';
      }
    } else if (!cur || cur === 'https://api.breeze.blue') {
      urlEl.value = 'https://dashscope.aliyuncs.com';
    }
    $('ttsVoice').placeholder = breeze ? 'voc_xxxxxxxx' : 'longanhuan_v3.1';
  }

  function refreshVoices() {
    var model = $('ttsModel').value.trim();
    var lib = (window.TTS_VOICE_LIBRARY || {})[model] || [];
    var total = 0;
    var html = [];
    lib.forEach(function (g) {
      g.voices.forEach(function (v) {
        total++;
        html.push('<option value="' + esc(v.id) + '">' + esc(v.name + (v.note ? ' · ' + v.note : '')) + '</option>');
      });
    });
    $('voiceOptions').innerHTML = html.join('');
    $('voiceHint').textContent = total
      ? ('内置 ' + total + ' 个')
      : (detectFamily(model) === 'breeze' ? '（voc_ 开头，可在语音合成页拉取）' : '（可手输）');
  }

  function newLlm() {
    state.activeLlm = '';
    applyLlm({ maxTokens: 256, temperature: 0.7, thinking: { enabled: false, style: 'auto', effort: 'medium' } });
  }

  function newTts() {
    state.activeTts = '';
    applyTts({ kind: 'aliyun', family: 'qwen-audio-tts', format: 'pcm', sampleRate: 24000, rate: 1, pitch: 1, volume: 50, paramPlacement: 'input' });
  }

  function saveLlm() {
    var rec = collectLlm();
    if (!rec.url || !rec.model) return toast('先填 API 地址和模型', true);
    var idx = -1;
    for (var i = 0; i < state.llm.length; i++) { if (state.llm[i].id === state.activeLlm) { idx = i; break; } }
    if (idx >= 0) {
      rec.createdAt = state.llm[idx].createdAt || Date.now();
      rec.updatedAt = Date.now();
      state.llm[idx] = rec;
      state.activeLlm = rec.id;
    } else {
      rec.id = uid();
      rec.createdAt = Date.now();
      state.llm.unshift(rec);
      state.activeLlm = rec.id;
    }
    persistLlm();
    renderPool();
    saveLast();
    toast('已保存 LLM 通道');
  }

  function saveTts() {
    var rec = collectTts();
    if (!rec.url || !rec.model || !rec.voice) return toast('先填地址、模型和音色', true);
    var idx = -1;
    for (var i = 0; i < state.tts.length; i++) { if (state.tts[i].id === state.activeTts) { idx = i; break; } }
    if (idx >= 0) {
      rec.createdAt = state.tts[idx].createdAt || Date.now();
      rec.updatedAt = Date.now();
      state.tts[idx] = rec;
      state.activeTts = rec.id;
    } else {
      rec.id = uid();
      rec.createdAt = Date.now();
      state.tts.unshift(rec);
      state.activeTts = rec.id;
    }
    persistTts();
    renderPool();
    saveLast();
    toast('已保存 TTS 通道');
  }

  function importLlm() {
    var list = safeGet('llm-channels-v1', []);
    if (!Array.isArray(list) || !list.length) return toast('测速/聊天页还没有保存过渠道', true);
    var added = 0, skipped = 0;
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (!c || !c.url || !c.model) continue;
      var dup = state.llm.some(function (x) { return x.url === c.url && x.model === c.model; });
      if (dup) { skipped++; continue; }
      state.llm.unshift({
        id: uid(),
        name: c.name || c.model,
        url: c.url,
        apiKey: c.apiKey || '',
        model: c.model,
        maxTokens: num(c.maxTokens, 256),
        temperature: num(c.temperature, 0.7),
        system: (c.extras && c.extras.chat) || '',
        thinking: c.thinking || { enabled: false, style: 'auto', effort: 'medium', budget: '' },
        createdAt: Date.now()
      });
      added++;
    }
    persistLlm();
    renderPool();
    toast('导入 ' + added + ' 个 LLM 通道' + (skipped ? '，跳过 ' + skipped + ' 个重复' : ''));
  }

  function importTts() {
    var c = safeGet('llm-tts-config-v1', null);
    if (!c || !c.modelId) return toast('语音合成页还没有保存过配置', true);
    var fam = detectFamily(c.modelId);
    var breeze = fam === 'breeze';
    state.tts.unshift({
      id: uid(),
      name: c.modelId + (c.voice ? ' · ' + c.voice : ''),
      kind: breeze ? 'breeze' : 'aliyun',
      url: c.apiUrl || (breeze ? 'https://api.breeze.blue' : 'https://dashscope.aliyuncs.com'),
      apiKey: c.apiKey || '',
      family: fam,
      model: c.modelId,
      voice: c.voice || '',
      format: breeze && c.fmtBreeze ? c.fmtBreeze : 'pcm', // 联调台默认走 PCM 流式，才能测真实首音
      sampleRate: breeze ? 24000 : num(c.sampleRate, 24000),
      rate: breeze ? num(c.speedBreeze, 1) : num(c.rate, 1),
      pitch: breeze ? 1 : num(c.pitch, 1),
      volume: breeze ? Math.round(num(c.volBreeze, 1) * 50) : num(c.volume, 50),
      instruction: breeze ? (c.instrBreeze || '') : (c.instruction || ''),
      paramPlacement: c.placement === 'parameters' ? 'parameters' : 'input',
      languageType: c.languageType || '',
      languageCode: breeze ? (c.langCode || '') : '',
      guidanceScale: breeze ? num(c.guidance, 1) : 1,
      createdAt: Date.now()
    });
    persistTts();
    renderPool();
    toast('已导入语音合成页的配置');
  }

  function saveLast() {
    safeSet(LS_LAST, {
      llmId: state.activeLlm,
      ttsId: state.activeTts,
      prompt: $('prompt').value
    });
  }

  function restoreLast() {
    var last = safeGet(LS_LAST, null) || {};
    // 先把 prompt 放回去，再 apply*（apply 内部会 saveLast，晚放会把旧文本覆盖掉）
    if (last.prompt) $('prompt').value = last.prompt;
    var llmRec = null, ttsRec = null;
    for (var i = 0; i < state.llm.length; i++) { if (state.llm[i].id === last.llmId) llmRec = state.llm[i]; }
    for (var j = 0; j < state.tts.length; j++) { if (state.tts[j].id === last.ttsId) ttsRec = state.tts[j]; }
    if (!llmRec && state.llm.length) llmRec = state.llm[0];
    if (!ttsRec && state.tts.length) ttsRec = state.tts[0];
    applyLlm(llmRec || { maxTokens: 256, temperature: 0.7, thinking: { enabled: false, style: 'auto', effort: 'medium' } });
    applyTts(ttsRec || { kind: 'aliyun', family: 'qwen-audio-tts', format: 'pcm', sampleRate: 24000, rate: 1, pitch: 1, volume: 50, paramPlacement: 'input' });
    saveLast();
  }

  /* ==================== 配置（分句 / 播放） ==================== */

  function collectSplit() {
    return {
      firstMin: num($('splitFirstMin').value, 4),
      firstMax: num($('splitFirstMax').value, 14),
      minLen: num($('splitMin').value, 8),
      maxLen: num($('splitMax').value, 40),
      soft: $('splitSoft').checked,
      softMin: num($('splitSoftMin').value, 10),
      idleMs: num($('splitIdleMs').value, 400),
      stripMarkdown: $('splitStripMd').checked,
      keepTags: $('splitKeepTags').checked
    };
  }

  function saveCfg() {
    safeSet(LS_CFG, {
      split: collectSplit(),
      concurrency: (document.querySelector('input[name="conc"]:checked') || {}).value || '1',
      leadMs: $('leadMs').value
    });
  }

  function restoreCfg() {
    var c = safeGet(LS_CFG, null);
    if (!c) return;
    var s = c.split || {};
    if (s.firstMin != null) $('splitFirstMin').value = s.firstMin;
    if (s.firstMax != null) $('splitFirstMax').value = s.firstMax;
    if (s.minLen != null) $('splitMin').value = s.minLen;
    if (s.maxLen != null) $('splitMax').value = s.maxLen;
    if (s.soft != null) $('splitSoft').checked = !!s.soft;
    if (s.softMin != null) $('splitSoftMin').value = s.softMin;
    if (s.idleMs != null) $('splitIdleMs').value = s.idleMs;
    if (s.stripMarkdown != null) $('splitStripMd').checked = !!s.stripMarkdown;
    if (s.keepTags != null) $('splitKeepTags').checked = !!s.keepTags;
    if (c.concurrency) {
      var radio = document.querySelector('input[name="conc"][value="' + c.concurrency + '"]');
      if (radio) radio.checked = true;
    }
    if (c.leadMs) $('leadMs').value = c.leadMs;
  }

  /* ==================== PCM 播放器 ==================== */

  function PcmPlayer(leadMs) {
    var AC = window.AudioContext || window.webkitAudioContext;
    this.ac = new AC();
    this.gain = this.ac.createGain();
    this.gain.connect(this.ac.destination);
    this.sr = 24000;
    this.lead = (leadMs || 120) / 1000;
    this.nextTime = 0;
    this.sources = new Set();
    this.underruns = 0;
    this.minDepthMs = Infinity;
    this.firstAudibleAt = null;
    this.decodeChain = Promise.resolve();
    this.scheduledMs = 0;
  }

  PcmPlayer.prototype.resume = function () {
    var self = this;
    if (this.ac.state === 'suspended') {
      return this.ac.resume().catch(function () { /* 手势外无法恢复 */ });
    }
    return Promise.resolve();
  };

  PcmPlayer.prototype.setRate = function (sr) {
    if (sr && isFinite(sr)) this.sr = sr;
  };

  PcmPlayer.prototype.push = function (bytes) {
    if (!bytes || !bytes.length) return;
    var n = Math.floor(bytes.length / 2);
    if (!n) return;
    var f32 = new Float32Array(n);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (var i = 0; i < n; i++) {
      f32[i] = view.getInt16(i * 2, true) / 32768;
    }
    var buf;
    try {
      buf = this.ac.createBuffer(1, n, this.sr);
    } catch (e) {
      return; // 采样率非法时直接丢弃，避免整页崩掉
    }
    buf.copyToChannel(f32, 0);
    this._schedule(buf);
  };

  PcmPlayer.prototype.pushEncoded = function (bytes) {
    var self = this;
    this.decodeChain = this.decodeChain.then(function () {
      return self.ac.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
        .then(function (buf) { self._schedule(buf); })
        .catch(function () { /* mp3 分片不完整时忽略 */ });
    });
    return this.decodeChain;
  };

  PcmPlayer.prototype._schedule = function (buf) {
    var now = this.ac.currentTime;
    var startAt = this.nextTime;
    if (!startAt || startAt < now + 0.005) {
      if (this.nextTime > 0) this.underruns++;  // 已经起播过又追不上 => 欠载
      startAt = now + this.lead;
    }
    if (this.firstAudibleAt === null) {
      this.firstAudibleAt = performance.now() + (startAt - now) * 1000;
    }
    var src = this.ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    src.start(startAt);
    this.nextTime = startAt + buf.duration;
    this.scheduledMs += buf.duration * 1000;
    var depth = (this.nextTime - this.ac.currentTime) * 1000;
    if (depth < this.minDepthMs) this.minDepthMs = depth;
    var self = this;
    this.sources.add(src);
    src.onended = function () {
      self.sources.delete(src);
      try { src.disconnect(); } catch (e) { /* 已断开 */ }
    };
  };

  PcmPlayer.prototype.stopAll = function () {
    this.sources.forEach(function (s) {
      try { s.stop(); } catch (e) { /* 未开始播放 */ }
    });
    this.sources.clear();
    this.nextTime = 0;
  };

  PcmPlayer.prototype.close = function () {
    this.stopAll();
    var ac = this.ac;
    setTimeout(function () { try { ac.close(); } catch (e) { /* 已关闭 */ } }, 80);
  };

  PcmPlayer.prototype.depthMs = function () {
    return this.nextTime ? Math.max(0, (this.nextTime - this.ac.currentTime) * 1000) : 0;
  };

  /* ==================== 运行 ==================== */

  function validate(payload) {
    if (!payload.llm.dryRun) {
      if (!payload.llm.url) throw new Error('缺少 LLM API 地址');
      if (!payload.llm.apiKey) throw new Error('缺少 LLM API Key');
      if (!payload.llm.model) throw new Error('缺少 LLM 模型名');
      if (!payload.llm.prompt && !payload.llm.system) throw new Error('先写一句要问的话');
    }
    if (!payload.skipTts) {
      if (!payload.tts.url) throw new Error('缺少 TTS API 地址');
      if (!payload.tts.apiKey) throw new Error('缺少 TTS API Key');
      if (!payload.tts.model) throw new Error('缺少 TTS 模型');
      if (!payload.tts.voice) throw new Error('缺少 TTS 音色');
    }
    if (!payload.llm.dryRun && !payload.llm.prompt) throw new Error('先写一句要问的话');
  }

  function buildPayload() {
    var llm = collectLlm();
    var tts = collectTts();
    var conc = document.querySelector('input[name="conc"]:checked');
    return {
      llm: {
        url: llm.url,
        apiKey: llm.apiKey,
        model: llm.model,
        system: llm.system,
        prompt: $('prompt').value.trim(),
        maxTokens: llm.maxTokens,
        temperature: llm.temperature,
        thinking: llm.thinking,
        idleTimeoutSec: 20,
        timeoutSec: 120,
        dryRun: $('dryRun').checked
      },
      tts: {
        kind: tts.kind,
        url: tts.url,
        apiKey: tts.apiKey,
        family: tts.family,
        model: tts.model,
        voice: tts.voice,
        format: tts.format,
        sampleRate: tts.sampleRate,
        rate: tts.rate,
        pitch: tts.pitch,
        volume: tts.volume,
        instruction: tts.instruction,
        paramPlacement: tts.paramPlacement,
        languageCode: '',
        guidanceScale: 1,
        timeoutSec: 30
      },
      split: collectSplit(),
      concurrency: Number(conc ? conc.value : 1) || 1,
      skipTts: $('skipTts').checked,
      maxTotalSec: 180
    };
  }

  function setMode(mode) {
    state.mode = mode;
    $('btnRun').disabled = mode !== 'idle';
    $('btnStop').disabled = mode === 'idle';
    var dot = $('statusDot');
    dot.className = 'status-dot' + (mode === 'running' ? ' running' : (mode === 'stopping' ? ' stopping' : ''));
    if (mode === 'idle') {
      clearInterval(state.elapsedTimer);
    }
    $('poolTabs').querySelectorAll('button').forEach(function (b) { b.disabled = mode !== 'idle'; });
  }

  function setStatus(text) { $('statusText').textContent = text; }

  function startElapsed() {
    clearInterval(state.elapsedTimer);
    state.elapsedTimer = setInterval(function () {
      if (state.mode === 'idle') return;
      var ms = performance.now() - state.localT0;
      $('runElapsed').textContent = (ms / 1000).toFixed(1) + 's';
    }, 100);
  }

  function resetRunUI() {
    state.run = null;
    state.sentMap = new Map();
    state.chunks = [];
    state.chunkBytes = 0;
    state.warnings = [];
    state.errors = [];
    state.runId = '';
    state.pcmMode = false;
    $('llmOut').textContent = '';
    $('llmOut').classList.remove('streaming');
    $('reasonOut').textContent = '';
    $('reasonFold').style.display = 'none';
    $('llmStat').textContent = '—';
    $('sentStat').textContent = '—';
    $('runTag').textContent = '—';
    $('runElapsed').textContent = '0.0s';
    $('llmBodyPreview').textContent = '—';
    $('ttsBodyPreview').textContent = '—';
    $('warnList').innerHTML = '';
    $('sentBody').innerHTML = '<tr class="empty-row"><td colspan="9">等待第一句…</td></tr>';
    ['m-llm-ttft', 'm-first-sent', 'm-server-ttfa', 'm-e2e', 'm-first-gap', 'm-tts-ttfa', 'm-audio', 'm-rtf', 'm-underrun', 'm-total', 'm-tokens', 'm-sent-count'].forEach(function (id) {
      setMetric(id, '—', '');
    });
    drawTimeline();
    hideError();
  }

  function startRun() {
    if (state.mode !== 'idle') return;
    hideError();

    var payload;
    try {
      payload = buildPayload();
      validate(payload);
    } catch (e) {
      if (/TTS/.test(e.message)) switchTab('tts');
      else if (/LLM|prompt|问的话/.test(e.message)) switchTab('llm');
      showError(e.message);
      return;
    }

    // AudioContext 必须在用户手势内创建，否则会被自动播放策略挂起
    try {
      if (state.player) { state.player.close(); state.player = null; }
      state.player = new PcmPlayer(num($('leadMs').value, 120));
      state.player.resume();
    } catch (e) {
      state.player = null;
      showError('浏览器不支持 Web Audio，音频将不会播放：' + e.message);
    }

    resetRunUI();
    state.mode = 'running';
    setMode('running');
    setStatus('已发起请求…');
    state.localT0 = performance.now();
    state.run = {
      llm: null,
      sentences: [],
      firstSentenceMs: null,
      serverTtfaMs: null,
      e2eTtfa: null,
      totalMs: null,
      underruns: 0,
      audioBytes: 0
    };
    state.controller = new AbortController();
    startElapsed();

    fetch('/api/pipeline/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: state.controller.signal
    }).then(function (res) {
      var ct = res.headers.get('content-type') || '';
      if (!res.ok) {
        return res.text().then(function (text) {
          var msg = text;
          try { msg = JSON.parse(text).error || text; } catch (e) { /* 非 JSON */ }
          throw new Error('HTTP ' + res.status + '：' + msg);
        });
      }
      if (ct.indexOf('text/event-stream') < 0) {
        return res.text().then(function (text) {
          throw new Error('服务端没有返回 SSE（可能还是旧版服务端，请重启 npm start）：' + text.slice(0, 160));
        });
      }
      return consume(res);
    }).catch(function (err) {
      if (err && err.name === 'AbortError') {
        setStatus('已停止');
        return;
      }
      showError(err && err.message ? err.message : String(err));
      setStatus('出错');
    }).then(function () {
      finishRun();
    });
  }

  function consume(res) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';

    function pump() {
      return reader.read().then(function (r) {
        if (r.done) return;
        buffer += decoder.decode(r.value, { stream: true });
        var lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          if (!line || line.charAt(0) === ':' || line.indexOf('data:') !== 0) continue;
          var data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          var ev;
          try { ev = JSON.parse(data); } catch (e) { continue; }
          handleEvent(ev);
        }
        return pump();
      });
    }
    return pump();
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case 'start': onStart(ev); break;
      case 'llm_delta': appendLlm(ev.text); break;
      case 'llm_reasoning': appendReason(ev.text); break;
      case 'sentence': onSentence(ev); break;
      case 'tts_start': onTtsStart(ev); break;
      case 'audio': onAudio(ev); break;
      case 'tts_done': onTtsDone(ev); break;
      case 'warn': pushWarn(ev.message, false); break;
      case 'error': pushWarn(ev.message, true); break;
      case 'llm_done':
        state.run.llm = ev;
        state.run.llmChars = ev.chars || 0;
        renderLlmStat(ev);
        break;
      case 'done': onDone(ev); break;
      default: break;
    }
  }

  function onStart(ev) {
    state.runId = ev.runId;
    state.sampleRate = ev.effectiveSampleRate || ev.sampleRate || 24000;
    state.pcmMode = ev.effectiveSampleRate != null;
    if (state.player) state.player.setRate(state.sampleRate);

    $('runTag').textContent = '#' + ev.runId + ' · ' + (ev.effectiveSampleRate ? (ev.effectiveSampleRate + 'Hz PCM') : (ev.format + ' 整句解码'));
    $('llmBodyPreview').textContent = JSON.stringify(ev.body && ev.body.llm, null, 2);
    $('ttsBodyPreview').textContent = JSON.stringify(ev.body && ev.body.tts, null, 2);

    (ev.warnings || []).forEach(function (w) { pushWarn(w, false); });
    if (!state.pcmMode && !$('skipTts').checked) pushWarn('当前配置走整句解码播放，首音延迟会偏高；想测真实首音请用 pcm 格式', false);

    setStatus(ev.endpoint ? ('已连接 · ' + shorten(ev.endpoint.tts)) : '运行中');
  }

  function shorten(url) {
    var s = String(url || '');
    return s.replace(/^https?:\/\//, '').slice(0, 46);
  }

  function appendLlm(text) {
    var el = $('llmOut');
    el.classList.add('streaming');
    el.textContent += text;
    el.scrollTop = el.scrollHeight;
  }

  function appendReason(text) {
    $('reasonFold').style.display = '';
    var el = $('reasonOut');
    el.textContent += text;
    el.scrollTop = el.scrollHeight;
  }

  function renderLlmStat(ev) {
    var parts = [];
    if (ev.ttft != null) parts.push('TTFT ' + Math.round(ev.ttft) + 'ms');
    if (ev.outputTokens) parts.push(ev.outputTokens + ' tokens');
    if (ev.chars) parts.push(ev.chars + ' 字');
    $('llmStat').textContent = parts.length ? parts.join(' · ') : '—';
  }

  function pushWarn(msg, isErr) {
    if (!msg) return;
    var list = $('warnList');
    var div = document.createElement('div');
    div.className = 'warn-item' + (isErr ? ' err' : '');
    div.textContent = msg;
    list.appendChild(div);
    while (list.children.length > 6) list.removeChild(list.firstChild);
    if (isErr) state.errors.push(msg);
  }

  function onSentence(ev) {
    if (state.run.firstSentenceMs == null) {
      state.run.firstSentenceMs = ev.atMs;
      setMetric('m-first-sent', fmtMs(ev.atMs), metricClass(ev.atMs, 800, 1500));
    }
    state.sentMap.set(ev.seq, {
      seq: ev.seq,
      text: ev.text,
      chars: ev.chars,
      reason: ev.reason,
      splitMs: ev.atMs,
      ttsStartMs: null,
      ttfaMs: null,
      synthMs: null,
      bytes: 0,
      audioMs: null,
      ok: null,
      error: null
    });
    renderSentences();
    drawTimeline();
    setStatus('合成第 ' + (ev.seq + 1) + ' 句 · ' + ev.chars + ' 字');
  }

  function onTtsStart(ev) {
    var it = state.sentMap.get(ev.seq);
    if (it) { it.ttsStartMs = ev.atMs; renderSentences(); }
  }

  function onAudio(ev) {
    if (state.run.serverTtfaMs == null) {
      state.run.serverTtfaMs = ev.atMs;
      setMetric('m-server-ttfa', fmtMs(ev.atMs), 'v-good');
    }
    var bytes = b64ToBytes(ev.data);
    if (!bytes.length) return;
    state.chunks.push(bytes);
    state.chunkBytes += bytes.length;
    state.run.audioBytes += bytes.length;

    var it = state.sentMap.get(ev.seq);
    if (it) {
      it.bytes += bytes.length;
      if (it.audioMs == null && ev.durMs != null) it.audioMs = 0;
      if (ev.durMs != null) it.audioMs += ev.durMs;
    }

    if (state.player) {
      if (state.pcmMode) state.player.push(bytes);
      else state.player.pushEncoded(bytes);
    }
  }

  function onTtsDone(ev) {
    var it = state.sentMap.get(ev.seq);
    if (it) {
      it.ttfaMs = ev.ttfaMs == null ? null : ev.ttfaMs;
      it.synthMs = ev.synthMs == null ? null : ev.synthMs;
      it.ok = ev.ok !== false;
      it.error = ev.error || null;
      if (ev.bytes != null && !it.bytes) it.bytes = ev.bytes;
      renderSentences();
      drawTimeline();
    }
    if (state.player) {
      state.run.underruns = state.player.underruns;
      setMetric('m-underrun', String(state.player.underruns), state.player.underruns === 0 ? 'v-good' : (state.player.underruns <= 2 ? 'v-warn' : 'v-bad'));
    }
  }

  function onDone(ev) {
    var m = ev.metrics || {};
    state.run.totalMs = m.totalMs != null ? m.totalMs : ev.atMs;
    state.run.firstSentenceMs = m.firstSentenceMs;
    state.run.serverTtfaMs = m.serverTtfaMs;

    // 用服务端的句子明细补全（流式阶段可能漏掉某些统计）
    (m.sentences || []).forEach(function (s) {
      var it = state.sentMap.get(s.seq);
      if (!it) {
        state.sentMap.set(s.seq, {
          seq: s.seq, text: s.text, chars: s.chars, reason: s.reason,
          splitMs: s.splitMs, ttsStartMs: s.ttsStartMs, ttfaMs: s.ttfaMs, synthMs: s.synthMs,
          bytes: s.bytes, audioMs: s.audioMs, ok: s.ok, error: s.error
        });
      } else {
        if (s.ttfaMs != null) it.ttfaMs = s.ttfaMs;
        if (s.synthMs != null) it.synthMs = s.synthMs;
        if (s.audioMs != null) it.audioMs = s.audioMs;
        if (s.bytes) it.bytes = s.bytes;
        it.ok = s.ok;
        it.error = s.error;
      }
    });
    renderSentences();

    var underruns = state.player ? state.player.underruns : 0;
    var e2e = (state.player && state.player.firstAudibleAt != null)
      ? Math.round(state.player.firstAudibleAt - state.localT0)
      : null;
    state.run.e2eTtfa = e2e;
    state.run.underruns = underruns;

    setMetric('m-llm-ttft', fmtMs(m.llmTtftMs), metricClass(m.llmTtftMs, 500, 1500));
    setMetric('m-first-sent', fmtMs(m.firstSentenceMs), metricClass(m.firstSentenceMs, 800, 1500));
    setMetric('m-server-ttfa', fmtMs(m.serverTtfaMs), 'v-good');
    setMetric('m-e2e', fmtMs(e2e), metricClass(e2e, 1000, 2000));
    setMetric('m-first-gap', fmtMs(m.firstAudioGapMs), '');
    setMetric('m-tts-ttfa', fmtMs(m.ttsTtfaAvgMs), '');
    setMetric('m-audio', m.audioMs == null ? '—' : fmtMs(m.audioMs), '');
    setMetric('m-rtf', m.rtf == null ? '—' : String(m.rtf), m.rtf == null ? '' : (m.rtf >= 1 ? 'v-good' : (m.rtf >= 0.8 ? 'v-warn' : 'v-bad')));
    setMetric('m-underrun', String(underruns), underruns === 0 ? 'v-good' : (underruns <= 2 ? 'v-warn' : 'v-bad'));
    setMetric('m-total', fmtMs(m.totalMs), '');
    setMetric('m-sent-count', String(m.sentenceCount == null ? state.sentMap.size : m.sentenceCount), '');
    var tk = m.tokens || {};
    setMetric('m-tokens', tk.output ? (tk.output + (tk.estimated ? '<small>~</small>' : '')) : '—', '');

    $('llmStat').textContent = (m.tokens && m.tokens.output ? m.tokens.output + ' tokens' : '') +
      (m.rtf != null ? ' · RTF ' + m.rtf : '');
    $('sentStat').textContent = (m.sentenceCount || 0) + ' 句 · ' + fmtBytes(m.audioBytes || 0);
    setStatus(ev.partial ? '完成（部分失败）' : '完成');
    drawTimeline();

    // 非 PCM（wav/mp3）服务端算不出时长，等 decode 完成后用播放器排播的时长兜底
    var p = state.player;
    if (m.audioMs == null && p) {
      p.decodeChain.then(function () {
        var dur = Math.round(p.scheduledMs);
        if (dur > 0) {
          setMetric('m-audio', fmtMs(dur), '');
          if (m.totalMs) {
            var rtf = Math.round((dur / m.totalMs) * 100) / 100;
            setMetric('m-rtf', String(rtf), rtf >= 1 ? 'v-good' : (rtf >= 0.8 ? 'v-warn' : 'v-bad'));
          }
        }
      });
    }

    cacheRunAudio();
    pushHistory(m, e2e, underruns);
  }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function finishRun() {
    if (state.mode === 'idle') return;
    var player = state.player;
    if (player) {
      // 让已排队的音频播完再关，避免最后一句被截断
      var wait = Math.max(0, player.depthMs());
      setTimeout(function () { if (state.player === player) { player.close(); state.player = null; } }, Math.min(60000, wait + 220));
    }
    $('llmOut').classList.remove('streaming');
    setMode('idle');
    $('runElapsed').textContent = (performance.now() - state.localT0 >= 0 && state.run && state.run.totalMs != null)
      ? (state.run.totalMs / 1000).toFixed(2) + 's'
      : $('runElapsed').textContent;
    if (state.mode === 'idle' && !$('statusText').textContent) setStatus('待运行');
    state.controller = null;
  }

  function stopRun() {
    if (state.mode !== 'running') return;
    setMode('stopping');
    setStatus('正在停止…');
    if (state.controller) state.controller.abort();
    if (state.player) { state.player.stopAll(); }
    setTimeout(function () {
      setMode('idle');
      setStatus('已停止');
      if (state.player) { state.player.close(); state.player = null; }
    }, 120);
  }

  /* ==================== 句子表 / 时间轴 ==================== */

  function renderSentences() {
    var list = Array.from(state.sentMap.values()).sort(function (a, b) { return a.seq - b.seq; });
    var body = $('sentBody');
    if (!list.length) {
      body.innerHTML = '<tr class="empty-row"><td colspan="9">等待第一句…</td></tr>';
      return;
    }
    body.innerHTML = list.map(function (it) {
      var cls = it.ok === true ? 'chip-ok' : (it.ok === false ? 'chip-err' : (it.ttsStartMs != null ? 'chip-run' : 'chip-wait'));
      var label = it.ok === true ? 'ok' : (it.ok === false ? 'err' : (it.ttsStartMs != null ? '合成' : '排队'));
      return '<tr>' +
        '<td class="num">' + (it.seq + 1) + '</td>' +
        '<td class="sent" title="' + esc(it.text) + '">' + esc(it.text) + '</td>' +
        '<td class="num">' + it.chars + '</td>' +
        '<td class="num">' + (it.splitMs == null ? '—' : Math.round(it.splitMs)) + '</td>' +
        '<td class="num">' + (it.ttfaMs == null ? '—' : Math.round(it.ttfaMs)) + '</td>' +
        '<td class="num">' + (it.synthMs == null ? '—' : Math.round(it.synthMs)) + '</td>' +
        '<td class="num">' + (it.audioMs == null ? '—' : Math.round(it.audioMs)) + '</td>' +
        '<td class="num">' + (it.bytes ? Math.round(it.bytes / 1024) + 'k' : '—') + '</td>' +
        '<td><span class="chip ' + cls + '" title="' + esc(it.error || '') + '">' + label + '</span></td>' +
        '</tr>';
    }).join('');
    $('sentStat').textContent = list.length + ' 句';
  }

  function niceStep(total) {
    var steps = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000];
    for (var i = 0; i < steps.length; i++) {
      if (total / steps[i] <= 8) return steps[i];
    }
    return 60000;
  }

  function drawTimeline() {
    var cv = $('timelineCanvas');
    if (!cv) return;
    var cssW = cv.clientWidth || 600;
    var items = state.run ? Array.from(state.sentMap.values()).sort(function (a, b) { return a.seq - b.seq; }) : [];
    var total = Math.max(1000, (state.run && state.run.totalMs) || (state.run && state.run.serverTtfaMs) || 1000);
    var rows = items.length + 1;
    var cssH = 22 + rows * 23;
    var dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
    cv.style.height = cssH + 'px';

    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    var padL = 30, padR = 8, padT = 8;
    var w = Math.max(50, cssW - padL - padR);
    function x(ms) { return padL + Math.min(1, Math.max(0, ms / total)) * w; }

    // 网格
    var step = niceStep(total);
    ctx.font = '9px Consolas, monospace';
    ctx.textBaseline = 'middle';
    for (var t = 0; t <= total; t += step) {
      var px = x(t);
      ctx.strokeStyle = 'rgba(255,255,255,.055)';
      ctx.beginPath();
      ctx.moveTo(px, padT);
      ctx.lineTo(px, cssH - 4);
      ctx.stroke();
      ctx.fillStyle = '#64748b';
      ctx.fillText(t >= 1000 ? (t / 1000).toFixed(t % 1000 ? 1 : 0) + 's' : t + 'ms', px + 2, cssH - 6);
    }

    // 行：LLM
    var rowY = function (i) { return padT + i * 23 + 9; };
    ctx.fillStyle = 'rgba(99,102,241,.55)';
    var llmTtft = state.run && state.run.llm && state.run.llm.ttft != null ? state.run.llm.ttft : null;
    var llmMs = state.run && state.run.llm ? state.run.llm.atMs : null;
    if (llmTtft != null && llmMs != null) {
      ctx.fillRect(x(llmTtft), rowY(0) - 5, Math.max(2, x(llmMs) - x(llmTtft)), 10);
    } else {
      ctx.fillStyle = 'rgba(148,163,184,.18)';
      ctx.fillRect(padL, rowY(0) - 5, w * 0.2, 10);
    }

    // 行：每句
    items.forEach(function (it, i) {
      var y = rowY(i + 1);
      var split = it.splitMs == null ? 0 : it.splitMs;
      var start = it.ttsStartMs == null ? split : it.ttsStartMs;
      var ttfa = it.ttfaMs == null ? null : start + it.ttfaMs;
      var end = it.synthMs == null ? null : start + it.synthMs;

      // 排队
      if (start > split) {
        ctx.fillStyle = 'rgba(148,163,184,.35)';
        ctx.fillRect(x(split), y - 2, Math.max(1, x(start) - x(split)), 4);
      }
      // 合成中（TTFA 之前）
      if (ttfa != null) {
        ctx.fillStyle = 'rgba(99,102,241,.5)';
        ctx.fillRect(x(start), y - 5, Math.max(2, x(ttfa) - x(start)), 10);
      }
      // 音频产出
      if (ttfa != null && end != null) {
        ctx.fillStyle = 'rgba(129,140,248,.85)';
        ctx.fillRect(x(ttfa), y - 5, Math.max(2, x(end) - x(ttfa)), 10);
      }
      // 可播时长
      if (it.audioMs) {
        ctx.fillStyle = 'rgba(129,140,248,.22)';
        ctx.fillRect(x(start), y + 5, Math.max(2, (it.audioMs / total) * w), 2);
      }
      // 失败标记
      if (it.ok === false) {
        ctx.fillStyle = '#f87171';
        ctx.fillRect(x(start), y - 6, 3, 12);
      }
    });

    // 三条竖线
    function marker(ms, color, dashed) {
      if (ms == null) return;
      var px = x(ms);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      if (dashed) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(px, padT - 2);
      ctx.lineTo(px, cssH - 16);
      ctx.stroke();
      ctx.restore();
    }
    marker(state.run && state.run.firstSentenceMs, 'rgba(129,140,248,.9)', true);
    marker(state.run && state.run.serverTtfaMs, 'rgba(52,211,153,.95)', false);
    marker(state.run && state.run.e2eTtfa, 'rgba(34,211,238,.95)', false);
  }

  /* ==================== 历史与回放 ==================== */

  function cacheRunAudio() {
    if (!state.runId || !state.chunks.length || state.chunkBytes > MAX_PCM_BYTES) return;
    state.pcmCache.set(state.runId, {
      chunks: state.chunks.slice(),
      sampleRate: state.sampleRate,
      pcm: state.pcmMode
    });
    state.cacheOrder.push(state.runId);
    state.cacheBytes += state.chunkBytes;
    while (state.cacheOrder.length > MAX_PCM_RUNS || state.cacheBytes > MAX_PCM_BYTES) {
      var oldId = state.cacheOrder.shift();
      if (!oldId) break;
      var rec = state.pcmCache.get(oldId);
      if (rec) {
        state.cacheBytes -= rec.chunks.reduce(function (n, c) { return n + c.length; }, 0);
        state.pcmCache.delete(oldId);
      }
    }
  }

  function pushHistory(m, e2e, underruns) {
    var llm = collectLlm();
    var tts = collectTts();
    state.history.unshift({
      id: state.runId || uid(),
      ts: Date.now(),
      llmName: llm.name || llm.model,
      ttsName: tts.name || tts.model,
      chars: state.run.llmChars || 0,
      sentences: m.sentenceCount || 0,
      llmTtft: m.llmTtftMs,
      firstSentence: m.firstSentenceMs,
      serverTtfa: m.serverTtfaMs,
      e2e: e2e,
      underruns: underruns,
      totalMs: m.totalMs,
      ok: !m.partial
    });
    state.history = state.history.slice(0, HIST_LIMIT);
    safeSet(LS_HIST, state.history);
    renderHistory();
  }

  function renderHistory() {
    var body = $('histBody');
    $('histCount').textContent = state.history.length + ' 条';
    if (!state.history.length) {
      body.innerHTML = '<tr class="empty-row"><td colspan="10">跑一次就会出现在这里</td></tr>';
      return;
    }
    body.innerHTML = state.history.map(function (r) {
      var canReplay = state.pcmCache.has(r.id);
      return '<tr>' +
        '<td class="num">' + fmtClock(r.ts) + '</td>' +
        '<td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(r.llmName) + ' <span style="color:var(--text-muted)">/</span> ' + esc(r.ttsName) + '</td>' +
        '<td class="num">' + (r.chars || 0) + '</td>' +
        '<td class="num">' + (r.sentences || 0) + '</td>' +
        '<td class="num">' + fmtNum(r.llmTtft) + '</td>' +
        '<td class="num">' + fmtNum(r.firstSentence) + '</td>' +
        '<td class="num" style="color:var(--info)">' + fmtNum(r.e2e) + '</td>' +
        '<td class="num" style="color:' + (r.underruns ? 'var(--warning)' : 'var(--text-muted)') + '">' + (r.underruns == null ? '—' : r.underruns) + '</td>' +
        '<td class="num">' + fmtNum(r.totalMs) + '</td>' +
        '<td>' + (canReplay
          ? '<button class="btn btn-sm" data-replay="' + esc(r.id) + '">▶ 回放</button>'
          : '<button class="btn btn-sm" disabled title="音频缓存已被淘汰">▶ 回放</button>') + '</td>' +
        '</tr>';
    }).join('');
  }

  function replay(runId) {
    var rec = state.pcmCache.get(runId);
    if (!rec) return toast('这次运行的音频已被淘汰', true);
    if (state.replayPlayer) { state.replayPlayer.close(); state.replayPlayer = null; }
    var p = new PcmPlayer(60);
    state.replayPlayer = p;
    p.setRate(rec.sampleRate);
    p.resume();
    if (rec.pcm) {
      var total = rec.chunks.reduce(function (n, c) { return n + c.length; }, 0);
      var all = new Uint8Array(total);
      var off = 0;
      rec.chunks.forEach(function (c) { all.set(c, off); off += c.length; });
      p.push(all);
    } else {
      rec.chunks.forEach(function (c) { p.pushEncoded(c); });
    }
    toast('回放中…');
  }

  /* ==================== 事件绑定 ==================== */

  function switchTab(kind) {
    state.tab = kind;
    $('poolTabs').querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-tab') === kind);
    });
    $('llmPane').style.display = kind === 'llm' ? '' : 'none';
    $('ttsPane').style.display = kind === 'tts' ? '' : 'none';
  }

  function bindEvents() {
    $('poolTabs').addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-tab]');
      if (!btn) return;
      switchTab(btn.getAttribute('data-tab'));
    });

    $('llmList').addEventListener('click', function (e) {
      var del = e.target.closest('[data-del]');
      if (del) {
        var id = del.getAttribute('data-del');
        state.llm = state.llm.filter(function (r) { return r.id !== id; });
        if (state.activeLlm === id) state.activeLlm = '';
        persistLlm(); renderPool(); return;
      }
      var item = e.target.closest('[data-id]');
      if (!item) return;
      var rid = item.getAttribute('data-id');
      for (var i = 0; i < state.llm.length; i++) {
        if (state.llm[i].id === rid) { applyLlm(state.llm[i]); return; }
      }
    });

    $('ttsList').addEventListener('click', function (e) {
      var del = e.target.closest('[data-del]');
      if (del) {
        var id = del.getAttribute('data-del');
        state.tts = state.tts.filter(function (r) { return r.id !== id; });
        if (state.activeTts === id) state.activeTts = '';
        persistTts(); renderPool(); return;
      }
      var item = e.target.closest('[data-id]');
      if (!item) return;
      var rid = item.getAttribute('data-id');
      for (var i = 0; i < state.tts.length; i++) {
        if (state.tts[i].id === rid) { applyTts(state.tts[i]); return; }
      }
    });

    $('btnNewLlm').addEventListener('click', newLlm);
    $('btnNewTts').addEventListener('click', newTts);
    $('btnImportLlm').addEventListener('click', importLlm);
    $('btnImportTts').addEventListener('click', importTts);
    $('btnSaveLlm').addEventListener('click', saveLlm);
    $('btnSaveTts').addEventListener('click', saveTts);

    ['llmUrl', 'llmModel', 'thinkEnabled', 'thinkStyle', 'thinkEffort', 'thinkBudget'].forEach(function (id) {
      $(id).addEventListener('input', updateThinkPreview);
      $(id).addEventListener('change', updateThinkPreview);
    });

    /* input 与 change 双绑：鼠标从 datalist 选项确认、输入法组合态收尾时，
       部分浏览器只派发 change。只绑 input 会漏掉「模型换了但协议没换」的情况。 */
    var onTtsModelChange = function () {
      var fam = detectFamily($('ttsModel').value);
      $('ttsFamily').value = fam;
      if (fam === 'breeze' && $('ttsKind').value !== 'breeze') {
        $('ttsKind').value = 'breeze';
        syncTtsKind();
      }
      refreshVoices();
    };
    $('ttsModel').addEventListener('input', onTtsModelChange);
    $('ttsModel').addEventListener('change', onTtsModelChange);
    $('ttsKind').addEventListener('change', syncTtsKind);

    $('prompt').addEventListener('input', saveLast);
    document.querySelectorAll('[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        $('prompt').value = PRESETS[b.getAttribute('data-preset')] || '';
        saveLast();
      });
    });

    ['splitFirstMin', 'splitFirstMax', 'splitMin', 'splitMax', 'splitSoftMin', 'splitIdleMs', 'leadMs'].forEach(function (id) {
      $(id).addEventListener('change', saveCfg);
    });
    ['splitSoft', 'splitStripMd', 'splitKeepTags'].forEach(function (id) {
      $(id).addEventListener('change', saveCfg);
    });
    document.querySelectorAll('input[name="conc"]').forEach(function (r) {
      r.addEventListener('change', saveCfg);
    });

    $('btnRun').addEventListener('click', startRun);
    $('btnStop').addEventListener('click', stopRun);
    $('errorBox').addEventListener('click', hideError);

    $('histBody').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-replay]');
      if (btn) replay(btn.getAttribute('data-replay'));
    });

    $('btnClearHist').addEventListener('click', function () {
      if (!state.history.length) return;
      state.history = [];
      safeSet(LS_HIST, []);
      renderHistory();
      toast('历史已清空');
    });

    var rt = 0;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(drawTimeline, 120);
    });

    window.addEventListener('beforeunload', function () {
      if (state.controller) state.controller.abort();
    });

    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        startRun();
      }
    });
  }

  /* ==================== 启动 ==================== */

  /** 页面里是否存在 Breeze 协议选项 —— 没有就说明 HTML 还是改动前的旧版本 */
  function hasBreezeTtsOption() {
    var sel = $('ttsKind');
    if (!sel) return false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === 'breeze') return true;
    }
    return false;
  }

  function checkServer() {
    fetch('/api/health', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var list = j && j.features;
        var bar = $('connBanner');
        if (Array.isArray(list) && list.indexOf('pipeline') < 0) {
          bar.style.display = '';
          bar.textContent = '⚠️ 服务端还没加载联调接口（旧版进程）：请重启 `npm start` 后再刷新本页';
        } else if (Array.isArray(list) && list.indexOf('tts-breeze') >= 0 && !hasBreezeTtsOption()) {
          // 服务端已支持 Breeze，页面里却没有该选项：HTML 与脚本版本错位
          bar.style.display = '';
          bar.textContent = '⚠️ 页面是旧版本（缺少 Breeze 协议选项）：请按 Ctrl+F5 强制刷新';
        }
      })
      .catch(function () {
        var bar = $('connBanner');
        bar.style.display = '';
        bar.textContent = '⚠️ 连不上本地服务（3210）。请先运行 `npm start`，并通过 http://localhost:3210/pipeline.html 打开本页';
      });
  }

  function init() {
    loadStore();
    restoreCfg();
    restoreLast();
    renderPool();
    renderHistory();
    syncTtsKind();
    refreshVoices();
    updateThinkPreview();
    bindEvents();
    setMode('idle');
    drawTimeline();
    checkServer();
  }

  init();
})();

/* 阶段条高亮（第3批新增，仅展示，不改变链路逻辑） */
(function () {
  var strip = document.getElementById('pipeStages');
  if (!strip) return;
  var map = { llm: 'm-llm-ttft', split: 'm-first-sent', tts: 'm-first-gap', e2e: 'm-e2e' };
  var order = ['llm', 'split', 'tts', 'e2e'];
  function val(id) { var el = document.getElementById(id); return el ? el.textContent.trim() : ''; }
  function paint() {
    var running = (document.getElementById('statusText') || {}).textContent || '';
    var runningNow = /已发起请求|运行中|已连接|合成第|正在停止/.test(running);
    var firstPending = null;
    order.forEach(function (k) {
      var tile = strip.querySelector('[data-stage="' + k + '"]');
      if (!tile) return;
      var done = val(map[k]) && val(map[k]) !== '—';
      tile.classList.toggle('is-done', !!done);
      if (!done && firstPending === null) firstPending = k;
      tile.classList.remove('is-active');
    });
    if (runningNow && firstPending) {
      var t = strip.querySelector('[data-stage="' + firstPending + '"]');
      if (t) t.classList.add('is-active');
    }
  }
  var mo = new MutationObserver(paint);
  order.forEach(function (k) {
    var el = document.getElementById(map[k]);
    if (el) mo.observe(el, { childList: true, subtree: true, characterData: true });
  });
  var st = document.getElementById('statusText');
  if (st) mo.observe(st, { childList: true, subtree: true, characterData: true });
  paint();
})();
