/* tts.js —— 语音合成工作台脚本（第3批结构级重构，自 tts.html 内联脚本原样抽出） */
  (function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const qs = (sel, root) => (root || document).querySelector(sel);
    const qsa = (sel, root) => Array.from((root || document).querySelectorAll(sel));

    /* ==================== 模型定义 ==================== */
    /* family 决定端点路径与参数适用性，必须与 server.js 的 TTS_FAMILY_PATH 对应 */
    const MODELS = [
      { id: 'qwen-audio-3.1-tts-flash', family: 'qwen-audio-tts', group: 'Qwen-Audio-TTS', label: 'qwen-audio-3.1-tts-flash', note: '低延迟 · 方言/多语种', defaultVoice: 'longanhuan_v3.1' },
      { id: 'qwen-audio-3.1-tts-plus', family: 'qwen-audio-tts', group: 'Qwen-Audio-TTS', label: 'qwen-audio-3.1-tts-plus', note: '最新旗舰 · 音质优先', defaultVoice: 'longanlingxin_v3.1', hint: '旗舰音色 · 仅 4 个 · 按字符计费' },
      { id: 'qwen-audio-3.0-tts-plus', family: 'qwen-audio-tts', group: 'Qwen-Audio-TTS', label: 'qwen-audio-3.0-tts-plus', note: '上一代 · 音质优先', defaultVoice: 'longanlingxin' },
      { id: 'qwen-audio-3.0-tts-flash', family: 'qwen-audio-tts', group: 'Qwen-Audio-TTS', label: 'qwen-audio-3.0-tts-flash', note: '上一代 · 速度优先', defaultVoice: 'longanfengyue' },
      { id: 'cosyvoice-v3.5-flash', family: 'cosyvoice', group: 'CosyVoice', label: 'cosyvoice-v3.5-flash', note: '仅复刻/设计音色', defaultVoice: '' },
      { id: 'cosyvoice-v3.5-plus', family: 'cosyvoice', group: 'CosyVoice', label: 'cosyvoice-v3.5-plus', note: '仅复刻/设计音色', defaultVoice: '' },
      { id: 'cosyvoice-v3-flash', family: 'cosyvoice', group: 'CosyVoice', label: 'cosyvoice-v3-flash', note: '系统音色丰富', defaultVoice: 'longanyang' },
      { id: 'cosyvoice-v3-plus', family: 'cosyvoice', group: 'CosyVoice', label: 'cosyvoice-v3-plus', note: '', defaultVoice: 'longanyang' },
      { id: 'cosyvoice-v2', family: 'cosyvoice', group: 'CosyVoice', label: 'cosyvoice-v2', note: '', defaultVoice: '' },
      { id: 'qwen3-tts-flash', family: 'qwen-tts', group: 'Qwen-TTS', label: 'qwen3-tts-flash', note: '48 音色 · 多语种', defaultVoice: 'Cherry' }
    ];

    const FAMILY_HINT = {
      'qwen-audio-tts': 'Qwen-Audio-TTS 家族 · 参数最全',
      'cosyvoice': 'CosyVoice 家族',
      'qwen-tts': 'Qwen-TTS 家族 · 参数较少'
    };

    /* 情感 / 富语言标签（Qwen-Audio-TTS 3.1 & 3.0 支持）
       官方控制类标签共 24 个，这里挑最高频的 12 个做成按钮，其余可手输 */
    const EMOTION_TAGS = ['excited', 'serious', 'sad', 'angry', 'amazed', 'curious', 'crying', 'whispers', 'asmr', 'mischievously', 'very fast', 'very slowly'];
    const SOUND_TAGS = ['laughing', 'giggles', 'sighing', 'gasp', 'cough', 'clears throat', 'snorts'];

    const LS_CONFIG = 'llm-tts-config-v1';
    const LS_HISTORY = 'llm-tts-history-v1';
    const LS_CLONED = 'llm-tts-cloned-v1';
    const DEFAULT_URL = 'https://dashscope.aliyuncs.com';
    const DEFAULT_TEXT = '[excited]你好呀！我是由通义千问驱动的语音合成模型。[laughing]今天想听点什么？';

    /* ==================== 状态 ==================== */
    let lib = window.TTS_VOICE_LIBRARY || {};
    let state = {
      modelId: MODELS[0].id,
      family: MODELS[0].family,
      voice: MODELS[0].defaultVoice,
      groupFilter: '',
      search: '',
      cloned: [],          // 已拉取的复刻音色 [{ voiceId, status, gmtCreate, ... }]
      clonedAt: 0
    };
    let running = false;
    let cloneFileRaw = null;     // 用户选择的原始文件
    let cloneFileBlob = null;    // 实际上传的 Blob（优先转成 24k 单声道 WAV）
    let cloneFileDuration = 0;   // 原始音频时长（秒，解码失败时为 0）
    let controller = null;      // 当前请求的 AbortController
    let currentAudio = null;    // { url, durationMs, bytes, format, params, ts }
    let peaks = [];             // 波形峰值
    let decodedBuffer = null;   // Web Audio 解码结果（用于时长与波形）
    let rafId = 0;
    let livePlayer = null;      // 边收边播的 PCM 播放器（runSynthesis 期间有效）
    let firstAudibleMs = null;  // 首音真正可听的时间点（相对本次请求）

    /* ==================== 工具 ==================== */
    function toast(msg, ms) {
      const el = $('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('show'), ms || 1900);
    }

    function showError(msg) {
      const box = $('errorBox');
      box.innerHTML = '<b>出错了</b><br>' + String(msg).replace(/</g, '&lt;');
      box.classList.add('show');
    }
    $('errorBox').addEventListener('click', () => $('errorBox').classList.remove('show'));

    function fmtMs(ms) {
      if (ms == null || !isFinite(ms)) return '—';
      if (ms < 1000) return Math.round(ms) + ' ms';
      return (ms / 1000).toFixed(2) + ' s';
    }
    function fmtBytes(n) {
      if (n == null || !isFinite(n)) return '—';
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1024 / 1024).toFixed(2) + ' MB';
    }
    function fmtClock(sec) {
      if (!isFinite(sec) || sec < 0) sec = 0;
      const m = Math.floor(sec / 60);
      const s = Math.floor(sec % 60);
      return m + ':' + String(s).padStart(2, '0');
    }
    function fmtTime(ts) {
      const d = new Date(ts);
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
    }
    function esc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function setMetric(id, main, unit, tone) {
      const el = $(id);
      el.innerHTML = esc(String(main)) + (unit ? '<span class="unit">' + esc(unit) + '</span>' : '');
      el.className = 'metric-value' + (tone ? ' ' + tone : '');
    }

    /* ==================== 模型与音色联动 ==================== */
    function buildModelSelect() {
      const sel = $('modelSelect');
      const groups = {};
      MODELS.forEach((m) => { (groups[m.group] = groups[m.group] || []).push(m); });
      sel.innerHTML = Object.keys(groups).map((g) =>
        '<optgroup label="' + esc(g) + '">' +
        groups[g].map((m) =>
          '<option value="' + esc(m.id) + '">' + esc(m.label) + (m.note ? ' · ' + esc(m.note) : '') + '</option>'
        ).join('') + '</optgroup>'
      ).join('');
      sel.value = state.modelId;
    }

    function currentModel() {
      return MODELS.find((m) => m.id === state.modelId) || MODELS[0];
    }

    /** 当前模型的音色分组数据 */
    function voiceGroups() {
      return lib[state.modelId] || [];
    }

    const CLONED_GROUP = '__cloned__';
    const CLONED_STATUS = {
      OK: { label: '可用', cls: 'ok' },
      DEPLOYING: { label: '审核中', cls: 'warn' },
      UNDEPLOYED: { label: '未通过', cls: 'bad' }
    };

    function renderVoiceGroups() {
      const groups = voiceGroups();
      const box = $('voiceGroups');
      const parts = [];
      // 复刻音色组：拉取成功后常驻（账号级音色，与当前模型无关）
      if (state.cloned.length) {
        parts.push('<button type="button" class="vgroup cloned' + (state.groupFilter === CLONED_GROUP ? ' on' : '') +
          '" data-g="' + CLONED_GROUP + '" title="本账号在百炼已复刻的音色">🎭 复刻 (' + state.cloned.length + ')</button>');
      }
      if (groups.length) {
        parts.push('<button type="button" class="vgroup' + (state.groupFilter === '' ? ' on' : '') + '" data-g="">全部</button>');
        groups.forEach((g) => {
          parts.push('<button type="button" class="vgroup' + (state.groupFilter === g.group ? ' on' : '') + '" data-g="' + esc(g.group) + '">' + esc(g.group) + '</button>');
        });
      }
      box.innerHTML = parts.join('');
    }

    /** 复刻音色 ID 很长（形如 qwen-audio-3.0-tts-flash-xxx-xxxx），列表里缩短显示 */
    function shortId(id) {
      if (!id || id.length <= 26) return id;
      return id.slice(0, 14) + '…' + id.slice(-8);
    }

    /** list_voice 会返回账号下所有家族的复刻音色，实时语音的也要识别出来并置灰 */
    const EXTRA_CLONE_TARGETS = [
      'qwen-audio-3.1-realtime-plus', 'qwen-audio-3.1-realtime-flash',
      'qwen-audio-3.0-realtime-plus', 'qwen-audio-3.0-realtime-flash'
    ];

    /** 复刻音色的归属模型：优先用接口字段，缺失时按 voice_id 前缀反推 */
    function inferClonedTarget(v) {
      if (v && v.targetModel) return v.targetModel;
      const id = (v && v.voiceId) || '';
      const ids = MODELS.map((m) => m.id).concat(EXTRA_CLONE_TARGETS).sort((a, b) => b.length - a.length);
      return ids.find((m) => id === m || id.startsWith(m + '-')) || '';
    }

    function shortModelName(id) {
      return String(id || '').replace('qwen-audio-', 'q-a-').replace('cosyvoice-', 'cv-');
    }

    function renderVoiceList() {
      const groups = voiceGroups();
      const box = $('voiceList');
      const kw = state.search.trim().toLowerCase();
      const html = [];
      let total = 0;

      // 复刻音色被清空时（如重新拉取返回 0 条），自动退出复刻分组
      if (!state.cloned.length && state.groupFilter === CLONED_GROUP) state.groupFilter = '';

      // 复刻音色：未被过滤或正选中「复刻」分组时显示
      if (state.cloned.length && (!state.groupFilter || state.groupFilter === CLONED_GROUP)) {
        state.cloned
          .filter((v) => !kw || (v.voiceId + ' ' + (v.status || '')).toLowerCase().indexOf(kw) >= 0)
          .forEach((v) => {
            total += 1;
            const st = CLONED_STATUS[v.status] || { label: v.status || '未知', cls: '' };
            const tm = inferClonedTarget(v);
            const mismatch = !!tm && tm !== state.modelId;
            const unusable = v.status === 'UNDEPLOYED' || v.status === 'DEPLOYING' || mismatch;
            const on = v.voiceId === state.voice ? ' on' : '';
            const tip = v.voiceId
              + (v.gmtCreate ? ' · 创建于 ' + v.gmtCreate : '')
              + ' · ' + st.label
              + (mismatch ? ' · 属于 ' + tm + '，请先切换模型' : '');
            const meta = mismatch
              ? '归属 ' + shortModelName(tm)
              : ((v.gmtCreate || '').slice(0, 10) || '复刻音色');
            html.push(
              '<button type="button" class="voice-chip' + on + (unusable ? ' off' : '') + (mismatch ? ' incompat' : '') + '"' + (unusable ? ' disabled' : '') +
              ' data-id="' + esc(v.voiceId) + '" data-cloned="1" title="' + esc(tip) + '">' +
              '<span class="vc-name">' + esc(shortId(v.voiceId)) + ' <span class="vc-st ' + st.cls + '">' + esc(st.label) + '</span></span>' +
              '<span class="vc-meta">' + esc(meta) + '</span>' +
              '</button>'
            );
          });
      }

      // 内置系统音色
      if (groups.length && state.groupFilter !== CLONED_GROUP) {
        groups.forEach((g) => {
          if (state.groupFilter && g.group !== state.groupFilter) return;
          const hits = g.voices.filter((v) => {
            if (!kw) return true;
            return (v.id + ' ' + v.name + ' ' + v.note).toLowerCase().indexOf(kw) >= 0;
          });
          if (!hits.length) return;
          total += hits.length;
          hits.forEach((v) => {
            const on = v.id === state.voice ? ' on' : '';
            const genderMark = v.gender === '女' ? '♀' : (v.gender === '男' ? '♂' : '');
            html.push(
              '<button type="button" class="voice-chip' + on + '" data-id="' + esc(v.id) + '" title="' + esc(v.id + (v.note ? ' · ' + v.note : '')) + '">' +
              '<span class="vc-name">' + esc(v.name) + (genderMark ? ' ' + genderMark : '') + '</span>' +
              '<span class="vc-meta">' + esc(v.id) + '</span>' +
              '</button>'
            );
          });
        });
      }

      if (!groups.length && !state.cloned.length) {
        box.innerHTML = '<div class="voice-empty">该模型没有内置系统音色<br>点上方「⟳ 拉取复刻音色」，或在下方「声音复刻」创建 / 直接填 voice 参数</div>';
        $('voiceCount').textContent = '';
        return;
      }

      box.innerHTML = html.length ? html.join('') : '<div class="voice-empty">没有匹配「' + esc(state.search) + '」的音色</div>';
      $('voiceCount').textContent = '(' + total + ')';
    }

    /* ==================== 复刻音色（从百炼拉取） ==================== */
    function loadCloned() {
      try {
        const saved = JSON.parse(localStorage.getItem(LS_CLONED) || 'null');
        if (saved && Array.isArray(saved.voices)) {
          state.cloned = saved.voices.filter((v) => v && v.voiceId);
          state.clonedAt = saved.at || 0;
        }
      } catch (e) { /* 忽略损坏数据 */ }
    }

    function saveCloned() {
      try { localStorage.setItem(LS_CLONED, JSON.stringify({ at: state.clonedAt, voices: state.cloned })); } catch (e) { /* 忽略 */ }
    }

    async function fetchClonedVoices() {
      const apiKey = $('apiKey').value.trim();
      if (!apiKey) { showError('请先填写 API Key，再拉取复刻音色'); $('apiKey').focus(); return; }

      const btn = $('fetchClonedBtn');
      btn.disabled = true;
      btn.textContent = '⟳ 拉取中…';
      try {
        const res = await fetch('/api/tts/voices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: $('apiUrl').value.trim() || DEFAULT_URL,
            apiKey,
            family: state.family,
            pageSize: 100
          })
        });
        if (res.status === 404) {
          throw new Error('服务端还没有 /api/tts/voices 接口 —— 请重启服务：Ctrl+C 后重新执行 npm start');
        }
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.error) throw new Error((json && json.error) || ('HTTP ' + res.status));

        state.cloned = json.voices || [];
        state.clonedAt = Date.now();
        saveCloned();
        // 拉取成功后自动切到「复刻」分组，立刻能看到结果
        state.groupFilter = state.cloned.length ? CLONED_GROUP : '';
        state.search = '';
        $('voiceSearch').value = '';
        renderVoiceGroups();
        renderVoiceList();
        toast(state.cloned.length
          ? '已拉取 ' + state.cloned.length + ' 个复刻音色，点击可用音色即可选用'
          : '账号下还没有复刻音色 —— 可点下方「声音复刻 · 创建音色」直接创建', 3000);
      } catch (e) {
        showError('拉取复刻音色失败：' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '⟳ 拉取复刻音色';
      }
    }

    /* ==================== 声音复刻（创建音色） ==================== */

    /** 支持 create_voice 的家族：Qwen-Audio-TTS / CosyVoice；Qwen-TTS 只有 list，不支持创建 */
    function cloneTargets() {
      return MODELS.filter((m) => m.family === 'qwen-audio-tts' || m.family === 'cosyvoice');
    }

    function buildCloneTargets() {
      const sel = $('cloneTarget');
      const list = cloneTargets();
      sel.innerHTML = list.map((m) =>
        '<option value="' + esc(m.id) + '">' + esc(m.label) + (m.note ? ' · ' + esc(m.note) : '') + '</option>'
      ).join('');
      sel.value = list.some((m) => m.id === state.modelId) ? state.modelId : ((list[0] && list[0].id) || '');
    }

    function fmtBytes(n) {
      if (!n) return '0 B';
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
      return (n / 1024 / 1024).toFixed(2) + ' MB';
    }

    /** Float32 → 16bit PCM WAV（单声道） */
    function encodeWav16(samples, sampleRate) {
      const buf = new ArrayBuffer(44 + samples.length * 2);
      const v = new DataView(buf);
      const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
      str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
      str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
      v.setUint16(32, 2, true); v.setUint16(34, 16, true);
      str(36, 'data'); v.setUint32(40, samples.length * 2, true);
      let off = 44;
      for (let i = 0; i < samples.length; i++, off += 2) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      }
      return buf;
    }

    /** 任意浏览器可解码的音频 → 24kHz 单声道 WAV；失败时原样上传 */
    async function convertToWav(file) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC || !window.OfflineAudioContext) return { blob: file, duration: 0, converted: false };
      const ac = new AC();
      let decoded;
      try {
        decoded = await ac.decodeAudioData(await file.arrayBuffer());
      } catch (e) {
        return { blob: file, duration: 0, converted: false };
      } finally {
        try { await ac.close(); } catch (e) { /* 忽略 */ }
      }
      const targetRate = 24000;
      const frames = Math.max(1, Math.round(decoded.duration * targetRate));
      const offline = new OfflineAudioContext(1, frames, targetRate);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start();
      const rendered = await offline.startRendering();
      return {
        blob: new Blob([encodeWav16(rendered.getChannelData(0), targetRate)], { type: 'audio/wav' }),
        duration: decoded.duration,
        converted: true
      };
    }

    async function onCloneFileChange() {
      const f = $('cloneFile').files && $('cloneFile').files[0];
      cloneFileRaw = null;
      cloneFileBlob = null;
      cloneFileDuration = 0;
      const info = $('cloneFileInfo');
      if (!f) { info.textContent = '未选择文件'; return; }
      if (f.size > 20 * 1024 * 1024) {
        $('cloneFile').value = '';
        info.textContent = '文件超过 20MB，请截取 3–30 秒后再试';
        showError('参考音频不能超过 20MB');
        return;
      }
      info.textContent = f.name + ' · ' + fmtBytes(f.size) + ' · 解析中…';
      try {
        const out = await convertToWav(f);
        cloneFileRaw = f;
        cloneFileBlob = out.blob;
        cloneFileDuration = out.duration;
        const durTxt = out.duration ? out.duration.toFixed(1) + 's' : '时长未知';
        info.textContent = f.name + ' · ' + fmtBytes(f.size) + ' → ' + fmtBytes(out.blob.size)
          + ' · ' + durTxt + (out.converted ? ' · 已转 24kHz 单声道 WAV' : ' · 未转码，按原格式上传');
        if (out.duration && (out.duration < 3 || out.duration > 60)) {
          showError('参考音频建议 3–60 秒，当前 ' + out.duration.toFixed(1) + ' 秒；仍可尝试，但效果可能不佳');
        }
      } catch (e) {
        cloneFileRaw = f;
        cloneFileBlob = f;
        info.textContent = f.name + ' · ' + fmtBytes(f.size) + ' · 转码失败，按原格式上传';
      }
    }

    function showCloneResult(html, isErr) {
      const box = $('cloneResult');
      box.style.display = '';
      box.className = 'clone-result' + (isErr ? ' err' : '');
      box.innerHTML = html;
    }

    async function createCloneVoice() {
      const apiKey = $('apiKey').value.trim();
      if (!apiKey) { showError('请先填写 API Key'); $('apiKey').focus(); return; }
      const targetModel = $('cloneTarget').value;
      const prefix = $('clonePrefix').value.trim();
      if (!/^[A-Za-z0-9]{1,10}$/.test(prefix)) {
        showError('音色前缀只能是 1–10 位字母或数字');
        $('clonePrefix').focus();
        return;
      }
      if (!cloneFileBlob) { showError('请先选择参考音频'); $('cloneFile').focus(); return; }
      if (cloneFileDuration && (cloneFileDuration < 3 || cloneFileDuration > 60)) {
        showError('参考音频需在 3–60 秒之间（当前 ' + cloneFileDuration.toFixed(1) + ' 秒）');
        return;
      }

      const btn = $('cloneBtn');
      btn.disabled = true;
      btn.textContent = '⏳ 创建中…';
      $('cloneStatus').className = 'clone-status';
      $('cloneStatus').textContent = '上传参考音频并创建音色…';
      $('cloneResult').style.display = 'none';

      const qs = new URLSearchParams({
        base: $('apiUrl').value.trim() || DEFAULT_URL,
        targetModel,
        prefix,
        language: $('cloneLang').value,
        maxLen: $('cloneMaxLen').value,
        preprocess: $('clonePreprocess').checked ? '1' : '0',
        normalize: $('cloneNormalize').checked ? '1' : '0',
        mime: cloneFileBlob.type || 'audio/wav',
        filename: cloneFileRaw ? cloneFileRaw.name : 'sample.wav'
      });

      try {
        const res = await fetch('/api/tts/clone?' + qs.toString(), {
          method: 'POST',
          headers: { 'Content-Type': cloneFileBlob.type || 'audio/wav', 'X-API-Key': apiKey },
          body: cloneFileBlob
        });
        if (res.status === 404) {
          throw new Error('服务端还没有 /api/tts/clone 接口 —— 请重启服务（Ctrl+C 后重新 npm start）');
        }
        const json = await res.json().catch(() => null);
        if (!res.ok || !json || json.error) {
          const msg = (json && json.error) || ('HTTP ' + res.status);
          const hint = (json && json.hint) || '';
          let extra = '';
          if (/tts-plus/i.test(targetModel) && hint) {
            extra = '<div class="row"><button type="button" class="mini-btn" id="cloneFallbackBtn">改用 qwen-audio-3.1-tts-flash 创建</button></div>';
          }
          showCloneResult('❌ ' + esc(msg) + (hint ? '<div class="hint">' + esc(hint) + '</div>' : '') + extra, true);
          const fb = $('cloneFallbackBtn');
          if (fb) {
            fb.addEventListener('click', () => {
              $('cloneTarget').value = 'qwen-audio-3.1-tts-flash';
              $('cloneResult').style.display = 'none';
              $('cloneStatus').textContent = '已切到 flash，重新点「创建复刻音色」即可';
            });
          }
          throw new Error(msg);
        }

        const voiceId = json.voiceId;
        $('cloneStatus').className = 'clone-status ok';
        $('cloneStatus').textContent = '已提交（' + (json.ms / 1000).toFixed(1) + 's）';
        showCloneResult(
          '✅ 已创建复刻音色：<span class="vid">' + esc(voiceId) + '</span>'
          + '<div>目标模型 ' + esc(json.targetModel) + ' · 上游状态建议点「刷新列表」确认（审核中需稍等）</div>'
          + '<div class="row">'
          + '<button type="button" class="mini-btn" id="cloneUseBtn">填入该音色</button>'
          + '<button type="button" class="mini-btn" id="cloneCopyBtn">复制 ID</button>'
          + '</div>',
          false
        );
        $('cloneUseBtn').addEventListener('click', () => {
          if (json.targetModel !== state.modelId) {
            state.modelId = json.targetModel;
            $('modelSelect').value = json.targetModel;
            state.family = currentModel().family;
            state.groupFilter = CLONED_GROUP;
            applyFamilyFields();
            renderVoiceGroups();
            saveConfig();
          }
          selectVoice(voiceId);
          renderVoiceList();
          updateReqPreview();
          toast('已填入复刻音色，可直接合成试听');
        });
        $('cloneCopyBtn').addEventListener('click', () => {
          if (navigator.clipboard) {
            navigator.clipboard.writeText(voiceId)
              .then(() => toast('音色 ID 已复制'))
              .catch(() => toast('复制失败，请手动选中', true));
          } else {
            toast('当前浏览器不支持剪贴板，请手动选中 ID', true);
          }
        });

        await fetchClonedVoices();
        renderVoiceList();
      } catch (e) {
        $('cloneStatus').className = 'clone-status err';
        $('cloneStatus').textContent = e.message;
        if (!/创建复刻音色失败|服务端还没有/.test(e.message)) showError(e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '＋ 创建复刻音色';
      }
    }

    function selectVoice(id, silent) {
      const rec = state.cloned.find((v) => v.voiceId === id);
      if (rec) {
        const tm = inferClonedTarget(rec);
        if (tm && tm !== state.modelId) {
          showError('该复刻音色属于 ' + tm + '，请先把模型切到它再选用');
          return;
        }
      }
      state.voice = id;
      $('voiceInput').value = id;
      qsa('.voice-chip').forEach((c) => c.classList.toggle('on', c.dataset.id === id));
      if (!silent) saveConfig();
    }

    /* ==================== 参数适用性（按模型家族显示/隐藏）==================== */
    function applyFamilyFields() {
      qsa('[data-fam]').forEach((el) => {
        const fams = el.dataset.fam.split(/\s+/);
        el.classList.toggle('hidden', fams.indexOf(state.family) < 0);
      });
      const m = currentModel();
      $('familyHint').textContent = m.hint || FAMILY_HINT[state.family] || '';
      $('paramFamHint').textContent = state.family === 'qwen-tts' ? '该模型仅支持语种参数' : '';
      syncBitRate();
      syncSwitchUI();   // 家族变化会影响「边播」可用性，开关态需跟着刷新
    }

    function syncBitRate() {
      const isOpus = $('pFormat').value === 'opus';
      const inp = $('pBitRate');
      inp.disabled = !isOpus;
      $('bitRateGroup').style.opacity = isOpus ? '1' : '0.5';
    }

    function syncAigcFields() {
      $('aigcGrid').style.display = $('pAigcTag').checked ? '' : 'none';
    }

    function syncSwitchUI() {
      [['streamSwitch', 'streamOn'], ['livePlaySwitch', 'livePlayOn'], ['ssmlSwitch', 'pEnableSsml'], ['tsSwitch', 'pWordTs'], ['aigcSwitch', 'pAigcTag']].forEach(([sw, cb]) => {
        const on = $(cb).checked;
        $(sw).classList.toggle('on', on);
      });
      // 字级时间戳仅流式可用
      const canTs = $('streamOn').checked;
      $('tsSwitch').classList.toggle('disabled', !canTs);
      if (!canTs && $('pWordTs').checked) { $('pWordTs').checked = false; }
      // 边播要同时满足「流式」与「家族支持 format」（Qwen-TTS 拿不到裸 PCM）
      const canLive = $('streamOn').checked && state.family !== 'qwen-tts';
      $('livePlaySwitch').classList.toggle('disabled', !canLive);
      syncAigcFields();
      syncBitRate();
      syncFmtHint();
    }

    /* ==================== 参数收集 ==================== */
    function buildInput() {
      const input = {
        text: $('ttsText').value.trim(),
        voice: $('voiceInput').value.trim()
      };

      if (state.family === 'qwen-tts') {
        input.language_type = $('pLanguageType').value;
        return input;
      }

      // 边播只认裸 PCM：开启时按 pcm 下发（fmtHint 会明示，不做静默改写）
      input.format = wantLivePlay() ? 'pcm' : $('pFormat').value;
      input.sample_rate = Number($('pSampleRate').value);
      input.volume = Number($('pVolume').value);
      input.rate = Number($('pRate').value);
      input.pitch = Number($('pPitch').value);

      if (input.format === 'opus') {
        const br = Number($('pBitRate').value);
        if (isFinite(br) && br >= 6 && br <= 510) input.bit_rate = Math.round(br);
      }

      const seed = $('pSeed').value.trim();
      if (seed !== '') {
        const s = Number(seed);
        if (isFinite(s) && s >= 0 && s <= 65535) input.seed = Math.round(s);
      }

      const lh = $('pLangHints').value;
      if (lh) input.language_hints = [lh];

      const instr = $('pInstruction').value.trim();
      if (instr) input.instruction = instr;

      if ($('pEnableSsml').checked) input.enable_ssml = true;
      if ($('pWordTs').checked && $('streamOn').checked) input.word_timestamp_enabled = true;

      if ($('pAigcTag').checked) {
        input.enable_aigc_tag = true;
        const prop = $('pAigcPropagator').value.trim();
        const pid = $('pAigcPropagateId').value.trim();
        if (prop) input.aigc_propagator = prop;
        if (pid) input.aigc_propagate_id = pid;
      }

      const hot = $('pHotFix').value.trim();
      if (hot) {
        try {
          const parsed = JSON.parse(hot);
          if (parsed && typeof parsed === 'object') input.hot_fix = parsed;
        } catch (e) {
          throw new Error('hot_fix 不是合法的 JSON：' + e.message);
        }
      }

      return input;
    }

    function buildRequest() {
      const model = currentModel();
      const input = buildInput();
      const live = wantLivePlay();
      return {
        url: $('apiUrl').value.trim() || DEFAULT_URL,
        apiKey: $('apiKey').value.trim(),
        family: model.family,
        model: model.id,
        input: input,
        stream: $('streamOn').checked,
        live: true,
        // 音频分片要不要实时下发（关掉边播时明确传 false，省得白推流量）
        streamAudio: live,
        paramPlacement: $('pPlacement').value,
        timeoutSec: Number($('pTimeout').value) || 120
      };
    }

    /** 前端预览实际下发到上游的 body（与 server.js buildTtsBody 一致） */
    function upstreamBodyPreview() {
      let req;
      try { req = buildRequest(); } catch (e) { return '（参数有误：' + e.message + '）'; }
      let body;
      if (req.paramPlacement === 'parameters') {
        const { text, voice, ...rest } = req.input;
        body = { model: req.model, input: { text: text, voice: voice } };
        if (Object.keys(rest).length) body.parameters = rest;
      } else {
        body = { model: req.model, input: req.input };
      }
      return JSON.stringify(body, null, 2);
    }

    function updateReqPreview() {
      $('reqPreview').textContent = upstreamBodyPreview();
      const m = currentModel();
      let path = '/api/v1/services/audio/tts/SpeechSynthesizer';
      if (m.family === 'qwen-tts' || m.family === 'minimax') path = '/api/v1/services/aigc/multimodal-generation/generation';
      const base = ($('apiUrl').value.trim() || DEFAULT_URL).replace(/\/+$/, '');
      let full = base + path;
      if (/\/services\//i.test(base)) full = base;
      else if (/\/api\/v1$/i.test(base)) full = base + path.replace(/^\/api\/v1/, '');
      // 域名已在输入框里，这里只显示路径，避免长 URL 挤成一条看不清的小字
      $('endpointPreview').textContent = full.replace(/^https?:\/\/[^/]+/i, '') || full;
      $('endpointPreview').title = '完整端点：' + full;
      $('modelTag').textContent = m.id;
    }

    /* ==================== 本地存储 ==================== */
    function collectConfig() {
      return {
        apiUrl: $('apiUrl').value,
        apiKey: $('apiKey').value,
        modelId: state.modelId,
        voice: state.voice,
        text: $('ttsText').value,
        format: $('pFormat').value,
        sampleRate: $('pSampleRate').value,
        volume: $('pVolume').value,
        rate: $('pRate').value,
        pitch: $('pPitch').value,
        bitRate: $('pBitRate').value,
        seed: $('pSeed').value,
        langHints: $('pLangHints').value,
        languageType: $('pLanguageType').value,
        instruction: $('pInstruction').value,
        stream: $('streamOn').checked,
        livePlay: $('livePlayOn').checked,
        placement: $('pPlacement').value,
        enableSsml: $('pEnableSsml').checked,
        wordTs: $('pWordTs').checked,
        aigcTag: $('pAigcTag').checked,
        aigcPropagator: $('pAigcPropagator').value,
        aigcPropagateId: $('pAigcPropagateId').value,
        hotFix: $('pHotFix').value,
        timeout: $('pTimeout').value
      };
    }

    function saveConfig() {
      try { localStorage.setItem(LS_CONFIG, JSON.stringify(collectConfig())); } catch (e) { /* 隐私模式下忽略 */ }
    }

    function applyConfig(c) {
      // 注意：c 可能为 null（首次访问），不能提前 return ——
      // 否则默认音色不会回填到 voice 输入框
      c = c || {};
      if (c.apiUrl) $('apiUrl').value = c.apiUrl;
      if (c.apiKey) $('apiKey').value = c.apiKey;
      if (c.modelId && MODELS.some((m) => m.id === c.modelId)) state.modelId = c.modelId;
      $('modelSelect').value = state.modelId;
      state.family = currentModel().family;
      $('ttsText').value = c.text != null ? c.text : '';
      if (c.format) $('pFormat').value = c.format;
      if (c.sampleRate) $('pSampleRate').value = c.sampleRate;
      if (c.volume != null) $('pVolume').value = c.volume;
      if (c.rate != null) $('pRate').value = c.rate;
      if (c.pitch != null) $('pPitch').value = c.pitch;
      if (c.bitRate != null) $('pBitRate').value = c.bitRate;
      if (c.seed != null) $('pSeed').value = c.seed;
      if (c.langHints != null) $('pLangHints').value = c.langHints;
      if (c.languageType) $('pLanguageType').value = c.languageType;
      if (c.instruction != null) $('pInstruction').value = c.instruction;
      if (typeof c.stream === 'boolean') $('streamOn').checked = c.stream;
      if (typeof c.livePlay === 'boolean') $('livePlayOn').checked = c.livePlay;
      if (c.placement) $('pPlacement').value = c.placement;
      if (typeof c.enableSsml === 'boolean') $('pEnableSsml').checked = c.enableSsml;
      if (typeof c.wordTs === 'boolean') $('pWordTs').checked = c.wordTs;
      if (typeof c.aigcTag === 'boolean') $('pAigcTag').checked = c.aigcTag;
      if (c.aigcPropagator != null) $('pAigcPropagator').value = c.aigcPropagator;
      if (c.aigcPropagateId != null) $('pAigcPropagateId').value = c.aigcPropagateId;
      if (c.hotFix != null) $('pHotFix').value = c.hotFix;
      if (c.timeout != null) $('pTimeout').value = c.timeout;

      // 音色：优先用保存值，其次模型默认值
      const groups = lib[state.modelId] || [];
      const ids = [];
      groups.forEach((g) => g.voices.forEach((v) => ids.push(v.id)));
      state.cloned.forEach((v) => ids.push(v.voiceId));   // 复刻音色同样可作为保存值恢复
      const wanted = c.voice || currentModel().defaultVoice;
      state.voice = (wanted && ids.indexOf(wanted) >= 0) ? wanted : (ids[0] || wanted || '');
      $('voiceInput').value = state.voice;
    }

    function loadConfig() {
      let c = null;
      try { c = JSON.parse(localStorage.getItem(LS_CONFIG) || 'null'); } catch (e) { c = null; }
      applyConfig(c);
      if (!c) {
        $('apiUrl').value = DEFAULT_URL;
        $('ttsText').value = DEFAULT_TEXT;
      }
      syncSliderLabels();
      syncSwitchUI();
      applyFamilyFields();
    }

    /* ==================== 历史 ==================== */
    function loadHistory() {
      try { return JSON.parse(localStorage.getItem(LS_HISTORY) || '[]') || []; } catch (e) { return []; }
    }
    function saveHistory(list) {
      try { localStorage.setItem(LS_HISTORY, JSON.stringify(list.slice(0, 20))); } catch (e) { /* 忽略 */ }
    }
    function renderHistory() {
      const list = loadHistory();
      $('histCount').textContent = list.length + ' 条';
      const body = $('histBody');
      if (!list.length) {
        body.innerHTML = '<tr class="empty-row"><td colspan="6">暂无记录，合成一次试试</td></tr>';
        return;
      }
      body.innerHTML = list.map((h, i) =>
        '<tr>' +
        '<td class="mono">' + esc(fmtTime(h.ts)) + '</td>' +
        '<td title="' + esc(h.model + ' · ' + h.voice) + '">' + esc(h.voice || '—') + ' <span style="color:var(--text-muted)">' + esc((h.model || '').replace('qwen-audio-', 'q-a-')) + '</span></td>' +
        '<td class="mono ok">' + esc(fmtMs(h.ttfaMs)) + '</td>' +
        '<td class="mono">' + esc(fmtMs(h.totalMs)) + '</td>' +
        '<td class="mono">' + esc(fmtBytes(h.bytes)) + '</td>' +
        '<td><button type="button" class="play-mini" data-i="' + i + '">试听</button></td>' +
        '</tr>'
      ).join('');
    }
    function pushHistory(entry) {
      const list = loadHistory();
      list.unshift(entry);
      saveHistory(list);
      renderHistory();
    }

    /* ==================== 波形与播放 ==================== */
    const canvas = $('waveCanvas');
    const cctx = canvas.getContext('2d');

    function sizeCanvas() {
      const box = $('waveBox');
      const dpr = window.devicePixelRatio || 1;
      const w = box.clientWidth, h = box.clientHeight;
      if (!w || !h) return;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      cctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawWave(currentProgress());
    }

    function computePeaks(audioBuffer, buckets) {
      const data = audioBuffer.getChannelData(0);
      const step = Math.floor(data.length / buckets) || 1;
      const out = new Array(buckets);
      for (let i = 0; i < buckets; i++) {
        let max = 0;
        const start = i * step;
        const end = Math.min(start + step, data.length);
        for (let j = start; j < end; j++) {
          const v = Math.abs(data[j]);
          if (v > max) max = v;
        }
        out[i] = max;
      }
      // 归一化，避免过小看不清
      let peak = 0;
      for (let i = 0; i < out.length; i++) if (out[i] > peak) peak = out[i];
      if (peak > 0) for (let i = 0; i < out.length; i++) out[i] = Math.min(1, Math.pow(out[i] / peak, 0.75));
      return out;
    }

    function drawWave(progress) {
      const w = $('waveBox').clientWidth, h = $('waveBox').clientHeight;
      if (!w || !h) return;
      cctx.clearRect(0, 0, w, h);
      const n = peaks.length;
      if (!n) return;
      const barW = w / n;
      for (let i = 0; i < n; i++) {
        const bh = Math.max(1.5, peaks[i] * (h - 14));
        const played = (i / n) <= progress;
        cctx.fillStyle = played ? 'rgba(120, 226, 233, 0.95)' : 'rgba(255, 255, 255, 0.2)';
        cctx.fillRect(i * barW, (h - bh) / 2, Math.max(1, barW - 1), bh);
      }
    }

    function currentProgress() {
      const a = $('audioEl');
      if (!a.duration || !isFinite(a.duration)) return 0;
      return a.currentTime / a.duration;
    }

    function updateTimeLabel() {
      const a = $('audioEl');
      const dur = isFinite(a.duration) ? a.duration : 0;
      $('timeLabel').textContent = fmtClock(a.currentTime) + ' / ' + fmtClock(dur);
      $('seekFill').style.width = (dur ? (a.currentTime / dur) * 100 : 0) + '%';
    }

    function tick() {
      updateTimeLabel();
      drawWave(currentProgress());
      if (!$('audioEl').paused) rafId = requestAnimationFrame(tick);
    }

    async function loadAudioIntoPlayer(url, format) {
      const a = $('audioEl');
      a.src = url;
      a.load();
      $('playBtn').disabled = false;
      $('dlBtn').disabled = false;
      $('waveHint').classList.add('hide');
      $('waveHint').textContent = '';

      peaks = [];
      decodedBuffer = null;
      let durMs = null;

      // 1) 取音频字节（只有服务端缓存的同源 URL 才能读到）
      let raw = null;
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        raw = await r.arrayBuffer();
      } catch (e) {
        const gone = /404/.test(e.message);
        $('waveHint').classList.remove('hide');
        $('waveHint').textContent = gone
          ? '音频已失效（服务重启或缓存被淘汰），请重新合成'
          : '无法读取音频字节（上游直链跨域），不影响播放';
        if (gone) { $('playBtn').disabled = true; $('dlBtn').disabled = true; }
        sizeCanvas();
        return null;
      }

      // 2) 解码 → 波形 + 精确时长
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) {
          const ac = new AC();
          decodedBuffer = await ac.decodeAudioData(raw.slice(0));
          durMs = decodedBuffer.duration * 1000;
          const buckets = Math.max(60, Math.min(240, Math.round($('waveBox').clientWidth / 3)));
          peaks = computePeaks(decodedBuffer, buckets);
          ac.close();
        }
      } catch (e) {
        peaks = [];
        $('waveHint').classList.remove('hide');
        if (format === 'pcm') {
          $('waveHint').textContent = 'PCM 裸流浏览器无法解码播放，建议改用 mp3 / wav';
          $('playBtn').disabled = true;
        } else {
          $('waveHint').textContent = '该格式无法解析波形，但仍可播放';
        }
      }

      sizeCanvas();

      $('audioMeta').textContent = (format || '').toUpperCase() + (durMs ? ' · ' + (durMs / 1000).toFixed(2) + 's' : '');

      const meta = currentAudio || {};
      meta.durationMs = durMs;
      currentAudio = meta;

      // 音频时长与实时率
      if (durMs) {
        setMetric('mDuration', (durMs / 1000).toFixed(2), 's', '');
        if (meta.totalMs) {
          const rtf = meta.totalMs / durMs;
          setMetric('mRtf', rtf.toFixed(2), '×', rtf < 1 ? 'good' : (rtf < 3 ? '' : 'warn'));
        }
      } else {
        setMetric('mDuration', '—');
      }
      return durMs;
    }

    /* ==================== 边收边播（PCM 流式播放）==================== */

    /** base64 → 字节数组（音频分片必须各自解码，不能拼字符串） */
    function b64ToBytes(b64) {
      const bin = atob(b64);
      const n = bin.length;
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    /** 边播是否生效：需要「流式 + 边播开关 + 家族支持 format」三个条件 */
    function wantLivePlay() {
      if (!$('livePlayOn').checked || !$('streamOn').checked) return false;
      return state.family !== 'qwen-tts';   // 该家族不支持 format/sample_rate，拿不到裸 PCM
    }

    /**
     * PCM 裸流播放器：把服务端切好的 100ms 分片按时间轴排队。
     * 关键点是 nextTime 游标 —— 每片接在上片结束处开播，中间不留缝；
     * 一旦某片来晚了（游标已过去）就重新对齐到 now + lead，并记一次欠载。
     */
    function StreamPcmPlayer(sampleRate) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('浏览器不支持 Web Audio');
      this.ac = new AC();
      this.gain = this.ac.createGain();
      this.gain.gain.value = 1;
      this.gain.connect(this.ac.destination);
      this.sr = sampleRate || 22050;
      this.lead = 0.12;              // 首片预留 120ms，避免刚排上就欠载
      this.nextTime = 0;
      this.sources = new Set();
      this.firstAudibleAt = null;
      this.scheduledMs = 0;
      this.underruns = 0;
      this.ended = false;
      this.closed = false;
    }

    StreamPcmPlayer.prototype.resume = function () {
      if (this.ac.state === 'suspended') {
        return this.ac.resume().catch(() => { /* 手势外无法恢复 */ });
      }
      return Promise.resolve();
    };

    StreamPcmPlayer.prototype.setRate = function (sr) {
      if (sr && isFinite(sr) && sr >= 8000 && sr <= 48000) this.sr = sr;
    };

    /** 推入一段 PCM16LE 单声道字节 */
    StreamPcmPlayer.prototype.push = function (bytes) {
      if (!bytes || !bytes.length || this.closed) return;
      const n = Math.floor(bytes.length / 2);
      if (!n) return;
      const f32 = new Float32Array(n);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < n; i++) f32[i] = view.getInt16(i * 2, true) / 32768;
      let buf;
      try {
        buf = this.ac.createBuffer(1, n, this.sr);
      } catch (e) {
        return;   // 采样率非法时丢弃，别让整页崩掉
      }
      buf.copyToChannel(f32, 0);
      this._schedule(buf);
    };

    StreamPcmPlayer.prototype._schedule = function (buf) {
      const now = this.ac.currentTime;
      let startAt = this.nextTime;
      if (!startAt || startAt < now + 0.005) {
        if (this.nextTime > 0) this.underruns++;
        startAt = now + this.lead;
      }
      if (this.firstAudibleAt === null) {
        this.firstAudibleAt = performance.now() + (startAt - now) * 1000;
      }
      const src = this.ac.createBufferSource();
      src.buffer = buf;
      src.connect(this.gain);
      src.start(startAt);
      this.nextTime = startAt + buf.duration;
      this.scheduledMs += buf.duration * 1000;
      const self = this;
      this.sources.add(src);
      src.onended = function () {
        self.sources.delete(src);
        try { src.disconnect(); } catch (e) { /* 已断开 */ }
        if (self.ended && !self.sources.size) self.close();
      };
    };

    /** 剩余待播时长（毫秒） */
    StreamPcmPlayer.prototype.depthMs = function () {
      return this.nextTime ? Math.max(0, (this.nextTime - this.ac.currentTime) * 1000) : 0;
    };

    /** 上游已收完：标记结束后自然关闭（不打断正在播的队列） */
    StreamPcmPlayer.prototype.finish = function () {
      this.ended = true;
      if (!this.sources.size) this.close();
    };

    StreamPcmPlayer.prototype.stopAll = function () {
      this.sources.forEach((s) => { try { s.stop(); } catch (e) { /* 未开始 */ } });
      this.sources.clear();
      this.nextTime = 0;
    };

    StreamPcmPlayer.prototype.close = function () {
      if (this.closed) return;
      this.closed = true;
      this.stopAll();
      const ac = this.ac;
      setTimeout(() => { try { ac.close(); } catch (e) { /* 已关闭 */ } }, 80);
    };

    /** 格式提示：让「边播实际用了什么格式」一眼可见，不做静默改写 */
    function syncFmtHint() {
      const el = $('fmtHint');
      if (!el) return;
      if (state.family === 'qwen-tts') {
        el.textContent = '该家族不支持 pcm，边播不可用';
        return;
      }
      if (!wantLivePlay()) { el.textContent = ''; return; }
      const fmt = $('pFormat').value;
      el.textContent = fmt === 'pcm' ? '· 边播直通' : '· 边播改用 pcm 下发';
    }

    /* ==================== 运行状态 UI ==================== */
    function setRunning(on) {
      running = on;
      $('runBtn').disabled = on;
      $('stopBtn').disabled = !on;
      $('runStatus').classList.toggle('show', on);
    }

    function resetMetrics() {
      ['mTtfa', 'mTotal', 'mDuration', 'mRtf', 'mBytes', 'mChars'].forEach((id) => setMetric(id, '—'));
      $('extraChips').innerHTML = '';
    }

    /* ==================== 合成主流程 ==================== */
    async function runSynthesis() {
      if (running) return;

      let req;
      try {
        req = buildRequest();
      } catch (e) {
        return showError(e.message);
      }
      if (!req.apiKey) return showError('请先填写 API Key');
      if (!req.input.text) return showError('请先输入要合成的文本');
      if (!req.input.voice) return showError('请先选择或填写音色（voice）');

      $('errorBox').classList.remove('show');
      resetMetrics();
      setRunning(true);
      $('runText').textContent = '正在连接…';
      $('runDetail').textContent = '';
      updateReqPreview();

      controller = new AbortController();
      const t0 = performance.now();

      // 边播播放器必须在这里创建：仍在用户手势的同步段内，
      // 一旦等到 await 之后再 new AudioContext，浏览器会自动把它挂起
      firstAudibleMs = null;
      livePlayer = null;
      if (req.streamAudio) {
        try {
          livePlayer = new StreamPcmPlayer(req.input.sample_rate);
          livePlayer.resume();
          $('waveHint').classList.remove('hide');
          $('waveHint').textContent = '边收边播中…（完整音频落地后显示波形）';
          $('playBtn').disabled = true;
          $('dlBtn').disabled = true;
        } catch (e) {
          livePlayer = null;
          toast('浏览器不支持 Web Audio，已退回整段播放');
        }
      }

      try {
        const res = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(req),
          signal: controller.signal
        });

        if (res.status === 404) {
          throw new Error('服务端没有 /api/tts 接口 —— 请先重启服务：Ctrl+C 后重新执行 npm start');
        }
        const ctype = res.headers.get('content-type') || '';
        if (!res.ok && !/event-stream/i.test(ctype)) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || ('HTTP ' + res.status));
        }

        let donePayload = null;
        let receivedBytes = 0;

        if (/event-stream/i.test(ctype)) {
          // ---- 解析服务端 SSE：audio / progress / done / error ----
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';
            for (const line of lines) {
              const t = line.trim();
              if (!t.startsWith('data:')) continue;
              const payload = t.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              let json;
              try { json = JSON.parse(payload); } catch { continue; }

              if (json.type === 'start') {
                $('runText').textContent = '已连接，等待首包…';
              } else if (json.type === 'audio') {
                // 关键：收到分片就立刻排进播放队列，不等 done
                if (json.bytes) receivedBytes += json.bytes;
                if (livePlayer) {
                  if (json.sampleRate) livePlayer.setRate(json.sampleRate);
                  livePlayer.push(b64ToBytes(json.data));
                  if (firstAudibleMs === null && livePlayer.firstAudibleAt !== null) {
                    firstAudibleMs = Math.round(livePlayer.firstAudibleAt - t0);
                  }
                  $('runText').textContent = '边播中… 已收 ' +
                    Math.round(receivedBytes / 1024) + ' KB / 已播 ' +
                    (livePlayer.scheduledMs / 1000).toFixed(1) + 's';
                }
              } else if (json.type === 'progress') {
                const elapsed = (performance.now() - t0) / 1000;
                $('runText').textContent = (livePlayer ? '边播中… ' : '合成中… ') +
                  '已收 ' + json.chunks + ' 块 / ' + json.sentences + ' 句';
                $('runDetail').textContent = json.kb + ' KB · ' + elapsed.toFixed(1) + 's';
              } else if (json.type === 'warn') {
                toast(json.message, 3200);
              } else if (json.type === 'done') {
                donePayload = json;
              } else if (json.type === 'error') {
                throw new Error(json.error || '合成失败');
              }
            }
          }
        } else {
          // ---- 非 SSE 回退（live 关闭或代理异常）----
          donePayload = await res.json();
          if (donePayload && donePayload.type === 'error') throw new Error(donePayload.error);
        }

        if (!donePayload || !donePayload.metrics) throw new Error('服务端没有返回合成结果');

        const m = donePayload.metrics;
        const totalMs = m.totalMs != null ? m.totalMs : Math.round(performance.now() - t0);

        if (!donePayload.audioUrl && !donePayload.remoteUrl) throw new Error('上游没有返回音频数据');

        const playbackFmt = donePayload.audioFormat || m.format;

        currentAudio = {
          url: donePayload.audioUrl || donePayload.remoteUrl,
          bytes: m.bytes, format: playbackFmt, params: req.input,
          model: req.model, voice: req.input.voice, ts: Date.now(), totalMs: totalMs
        };

        // 指标
        $('mTtfa').innerHTML = Math.round(m.ttfaMs) + '<span class="unit">ms</span>';
        $('mTtfa').className = 'metric-value ' + (m.ttfaMs < 500 ? 'good' : m.ttfaMs < 1500 ? '' : 'warn');
        $('mTotal').innerHTML = Math.round(totalMs) + '<span class="unit">ms</span>';
        $('mBytes').textContent = fmtBytes(m.bytes);
        $('mChars').innerHTML = (m.chars != null ? m.chars : '—') + (m.chars != null ? '<span class="unit">字</span>' : '');

        const chips = [];
        chips.push('<span class="chip"><i>模式</i><b>' + (m.streamed ? '流式' : '非流式') + (m.liveAudio ? ' · 边播' : '') + '</b></span>');
        chips.push('<span class="chip"><i>分片</i><b>' + (m.chunks || 0) + '</b></span>');
        if (m.sentences) chips.push('<span class="chip"><i>句子</i><b>' + m.sentences + '</b></span>');
        chips.push('<span class="chip"><i>格式</i><b>' + esc(m.format) + ' / ' + m.sampleRate + 'Hz' + (m.playbackFormat && m.playbackFormat !== m.format ? ' → ' + esc(m.playbackFormat) : '') + '</b></span>');
        if (firstAudibleMs != null) chips.push('<span class="chip"><i>首音可听</i><b>' + firstAudibleMs + ' ms</b></span>');
        if (livePlayer && livePlayer.underruns) chips.push('<span class="chip warn"><i>欠载</i><b>' + livePlayer.underruns + ' 次</b></span>');
        if (m.requestId) chips.push('<span class="chip"><i>request_id</i><b>' + esc(String(m.requestId).slice(0, 18)) + '</b></span>');
        $('extraChips').innerHTML = chips.join('');

        $('runText').textContent = livePlayer ? '合成完成 · 边播中' : '合成完成';
        $('runDetail').textContent = totalMs + ' ms' + (firstAudibleMs != null ? ' · 首音 ' + firstAudibleMs + ' ms' : '');
        setRunning(false);

        const durMs = await loadAudioIntoPlayer(donePayload.audioUrl || donePayload.remoteUrl, playbackFmt);
        if (!donePayload.audioUrl) {
          toast('音频未缓存到本地，使用上游直链（24 小时后失效）', 3200);
        }

        pushHistory({
          ts: Date.now(),
          model: req.model,
          voice: req.input.voice,
          family: req.family,
          ttfaMs: m.ttfaMs,
          firstAudibleMs: firstAudibleMs,
          totalMs: totalMs,
          bytes: m.bytes,
          durationMs: durMs,
          format: playbackFmt,
          audioUrl: donePayload.audioUrl,
          params: req.input
        });

        saveConfig();
        if (livePlayer) {
          // 流播队列还在放：让它自然播完再关，避免尾音被掐；
          // audioEl 只作为「重播 / 拖动」的载体，不再自动二次播放
          livePlayer.finish();
        } else {
          $('audioEl').play().catch(() => { /* 自动播放被拦截时忽略 */ });
        }
      } catch (err) {
        setRunning(false);
        if (livePlayer) { livePlayer.close(); livePlayer = null; }
        if (err.name === 'AbortError') {
          $('runText').textContent = '已停止';
          toast('已停止合成');
        } else {
          showError(err.message || String(err));
          $('runText').textContent = '合成失败';
        }
      } finally {
        controller = null;
      }
    }

    /* ==================== 事件绑定 ==================== */
    function bindEvents() {
      // 连接与模型
      $('apiUrl').addEventListener('input', () => { updateReqPreview(); saveConfig(); });
      $('apiKey').addEventListener('input', saveConfig);
      $('keyToggle').addEventListener('click', () => {
        const el = $('apiKey');
        el.type = el.type === 'password' ? 'text' : 'password';
      });

      $('modelSelect').addEventListener('change', () => {
        state.modelId = $('modelSelect').value;
        state.family = currentModel().family;
        state.groupFilter = '';
        const groups = lib[state.modelId] || [];
        const ids = [];
        groups.forEach((g) => g.voices.forEach((v) => ids.push(v.id)));
        state.voice = currentModel().defaultVoice || ids[0] || '';
        $('voiceInput').value = state.voice;
        if (cloneTargets().some((m) => m.id === state.modelId)) $('cloneTarget').value = state.modelId;
        renderVoiceGroups();
        renderVoiceList();
        applyFamilyFields();
        updateReqPreview();
        saveConfig();
      });

      // 音色
      $('voiceSearch').addEventListener('input', () => {
        state.search = $('voiceSearch').value;
        renderVoiceList();
      });
      $('voiceGroups').addEventListener('click', (e) => {
        const btn = e.target.closest('.vgroup');
        if (!btn) return;
        state.groupFilter = btn.dataset.g || '';
        renderVoiceGroups();
        renderVoiceList();
      });
      $('voiceList').addEventListener('click', (e) => {
        const chip = e.target.closest('.voice-chip');
        if (!chip) return;
        selectVoice(chip.dataset.id);
        updateReqPreview();
      });
      $('voiceInput').addEventListener('input', () => {
        state.voice = $('voiceInput').value.trim();
        qsa('.voice-chip').forEach((c) => c.classList.toggle('on', c.dataset.id === state.voice));
        updateReqPreview();
      });
      $('voiceInput').addEventListener('change', saveConfig);
      $('voiceQuick').addEventListener('change', () => {
        const v = $('voiceQuick').value.trim();
        if (v) { selectVoice(v); updateReqPreview(); }
      });
      $('fetchClonedBtn').addEventListener('click', fetchClonedVoices);

      // 声音复刻（创建音色）
      $('cloneFile').addEventListener('change', onCloneFileChange);
      $('cloneBtn').addEventListener('click', createCloneVoice);
      $('cloneRefreshBtn').addEventListener('click', fetchClonedVoices);
      $('clonePrefix').addEventListener('input', () => {
        const v = $('clonePrefix').value.replace(/[^A-Za-z0-9]/g, '').slice(0, 10);
        if (v !== $('clonePrefix').value) $('clonePrefix').value = v;
      });
      [['clonePreprocessSwitch', 'clonePreprocess'], ['cloneNormalizeSwitch', 'cloneNormalize']].forEach(([sw, cb]) => {
        $(cb).addEventListener('change', () => $(sw).classList.toggle('on', $(cb).checked));
      });

      // 文本
      $('ttsText').addEventListener('input', () => {
        const n = $('ttsText').value.length;
        const cc = $('charCount');
        cc.textContent = n + ' 字';
        cc.classList.toggle('over', n > 2000);
      });
      $('ttsText').addEventListener('change', saveConfig);

      // 标签按钮：全部平铺显示（这些是高频调试入口，不做折叠以免多点一次）
      const tagRow = $('tagRow');
      const mkBtn = (tag) =>
        '<button type="button" class="tag-btn" data-tag="[' + tag + ']" title="插入 [' + tag + ']">[' + tag + ']</button>';
      tagRow.innerHTML =
        '<span class="tag-lab">情感</span>' + EMOTION_TAGS.map(mkBtn).join('') +
        '<span class="tag-lab" style="margin-left:6px">拟声</span>' + SOUND_TAGS.map(mkBtn).join('');

      tagRow.addEventListener('click', (e) => {
        const btn = e.target.closest('.tag-btn');
        if (!btn) return;
        const ta = $('ttsText');
        const ins = btn.dataset.tag;
        const s = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
        const en = ta.selectionEnd != null ? ta.selectionEnd : ta.value.length;
        ta.value = ta.value.slice(0, s) + ins + ta.value.slice(en);
        ta.selectionStart = ta.selectionEnd = s + ins.length;
        ta.focus();
        ta.dispatchEvent(new Event('input'));
        saveConfig();
      });

      // 参数控件
      [['pVolume', 'pVolumeVal', (v) => v], ['pRate', 'pRateVal', (v) => Number(v).toFixed(2)], ['pPitch', 'pPitchVal', (v) => Number(v).toFixed(2)]]
        .forEach(([id, out, fmt]) => {
          $(id).addEventListener('input', () => {
            $(out).textContent = fmt($(id).value);
            updateReqPreview();
          });
          $(id).addEventListener('change', saveConfig);
        });

      ['pFormat', 'pSampleRate', 'pLangHints', 'pLanguageType', 'pPlacement', 'pBitRate', 'pSeed', 'pInstruction', 'pTimeout', 'pAigcPropagator', 'pAigcPropagateId', 'pHotFix']
        .forEach((id) => {
          $(id).addEventListener('change', () => { updateReqPreview(); saveConfig(); });
          $(id).addEventListener('input', updateReqPreview);
        });
      $('pFormat').addEventListener('change', () => { syncBitRate(); syncFmtHint(); });

      // 开关
      // 注意：.switch 是 <label> 包裹 <input>，点击 label 会由浏览器默认行为切换 input
      // 并派发 change 事件。这里只需监听 change，绝不能再手动 toggle 一次（会互相抵消）。
      ['streamOn', 'livePlayOn', 'pEnableSsml', 'pWordTs', 'pAigcTag'].forEach((id) => {
        $(id).addEventListener('change', () => {
          syncSwitchUI();
          updateReqPreview();
          saveConfig();
        });
      });

      // 操作按钮
      $('runBtn').addEventListener('click', runSynthesis);
      $('stopBtn').addEventListener('click', () => {
        // 停止 = 立刻静音，不要把正在排队的 PCM 继续放完
        if (livePlayer) { livePlayer.close(); livePlayer = null; }
        if (controller) controller.abort();
      });

      $('curlBtn').addEventListener('click', () => {
        let req;
        try { req = buildRequest(); } catch (e) { return showError(e.message); }
        let body;
        if (req.paramPlacement === 'parameters') {
          const { text, voice, ...rest } = req.input;
          body = { model: req.model, input: { text: text, voice: voice } };
          if (Object.keys(rest).length) body.parameters = rest;
        } else {
          body = { model: req.model, input: req.input };
        }
        const m = currentModel();
        const path = (m.family === 'qwen-tts' || m.family === 'minimax')
          ? '/api/v1/services/aigc/multimodal-generation/generation'
          : '/api/v1/services/audio/tts/SpeechSynthesizer';
        let base = req.url.replace(/\/+$/, '');
        let url = base + path;
        if (/\/services\//i.test(base)) url = base;
        else if (/\/api\/v1$/i.test(base)) url = base + path.replace(/^\/api\/v1/, '');
        const head = req.stream ? " \\\n  -H 'X-DashScope-SSE: enable'" : '';
        const cmd = "curl -X POST '" + url + "' \\\n  -H 'Authorization: Bearer $DASHSCOPE_API_KEY' \\\n  -H 'Content-Type: application/json'" + head + " \\\n  -d '" + JSON.stringify(body) + "'";
        navigator.clipboard.writeText(cmd).then(
          () => toast('cURL 已复制到剪贴板'),
          () => showError('复制失败，请手动从「实际下发的请求体」复制')
        );
      });

      $('saveBtn').addEventListener('click', () => { saveConfig(); toast('配置已保存到本地'); });
      $('resetBtn').addEventListener('click', () => {
        try { localStorage.removeItem(LS_CONFIG); } catch (e) { /* 忽略 */ }
        location.reload();
      });
      $('clearHistBtn').addEventListener('click', () => {
        saveHistory([]);
        renderHistory();
        toast('历史已清空');
      });

      // 历史试听
      $('histBody').addEventListener('click', (e) => {
        const btn = e.target.closest('.play-mini');
        if (!btn) return;
        const list = loadHistory();
        const h = list[Number(btn.dataset.i)];
        if (!h) return;
        if (!h.audioUrl) return toast('该记录没有本地缓存音频');
        currentAudio = { url: h.audioUrl, bytes: h.bytes, format: h.format, totalMs: h.totalMs, model: h.model, voice: h.voice };
        loadAudioIntoPlayer(h.audioUrl, h.format).then(() => {
          $('mTtfa').innerHTML = Math.round(h.ttfaMs) + '<span class="unit">ms</span>';
          $('mTotal').innerHTML = Math.round(h.totalMs) + '<span class="unit">ms</span>';
          $('mBytes').textContent = fmtBytes(h.bytes);
          $('audioEl').play().catch(() => {});
        }).catch(() => toast('音频已失效（服务重启或缓存淘汰）'));
      });

      // 播放器
      $('playBtn').addEventListener('click', () => {
        // 边播队列还在放时点播放键 = 切到完整音频重播，先掐掉流播
        if (livePlayer) { livePlayer.stopAll(); livePlayer.finish(); livePlayer = null; }
        const a = $('audioEl');
        if (a.paused) a.play().catch(() => toast('播放失败，可能音频已失效')); else a.pause();
      });
      $('audioEl').addEventListener('play', () => { $('playBtn').textContent = '❚❚'; cancelAnimationFrame(rafId); tick(); });
      $('audioEl').addEventListener('pause', () => { $('playBtn').textContent = '▶'; cancelAnimationFrame(rafId); });
      $('audioEl').addEventListener('ended', () => { $('playBtn').textContent = '▶'; updateTimeLabel(); drawWave(0); });
      $('audioEl').addEventListener('loadedmetadata', updateTimeLabel);

      const seekTo = (clientX) => {
        const a = $('audioEl');
        if (!a.duration || !isFinite(a.duration)) return;
        const r = $('seek').getBoundingClientRect();
        const p = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
        a.currentTime = p * a.duration;
        updateTimeLabel();
        drawWave(p);
      };
      $('seek').addEventListener('click', (e) => seekTo(e.clientX));
      // 点波形区也可定位（按波形区自身坐标换算，不能复用 seek 的 rect）
      $('waveBox').addEventListener('click', (e) => {
        const a = $('audioEl');
        if (!peaks.length || !a.duration || !isFinite(a.duration)) return;
        const r = $('waveBox').getBoundingClientRect();
        const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
        a.currentTime = p * a.duration;
        updateTimeLabel();
        drawWave(p);
      });

      $('dlBtn').addEventListener('click', () => {
        if (!currentAudio || !currentAudio.url) return;
        const a = document.createElement('a');
        a.href = currentAudio.url;
        a.download = 'tts_' + Date.now() + '.' + (currentAudio.format || 'mp3');
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast('已开始下载');
      });

      // 尺寸变化重绘
      if (window.ResizeObserver) {
        new ResizeObserver(() => sizeCanvas()).observe($('waveBox'));
      } else {
        window.addEventListener('resize', sizeCanvas);
      }

      // 快捷键：Ctrl/Cmd + Enter 合成
      document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          runSynthesis();
        }
      });
    }

    function syncSliderLabels() {
      $('pVolumeVal').textContent = $('pVolume').value;
      $('pRateVal').textContent = Number($('pRate').value).toFixed(2);
      $('pPitchVal').textContent = Number($('pPitch').value).toFixed(2);
    }

    /* ==================== 初始化 ==================== */
    async function checkServer() {
      const banner = $('connBanner');
      let health = null;
      try {
        const r = await fetch('/api/health', { cache: 'no-store' });
        health = await r.json();
        if (!health || !health.ok) throw new Error('bad');
      } catch (e) {
        banner.style.display = '';
        banner.innerHTML = '⚠️ 未连接到本地服务。请通过 <b>http://localhost:3210/tts.html</b> 访问，或在项目目录执行 <code>npm start</code>';
        return;
      }
      // 旧版服务端没有 tts 能力，也没有 /api/tts、/api/tts/clone 接口
      const feats = Array.isArray(health.features) ? health.features : [];
      if (feats.indexOf('tts') < 0) {
        banner.style.display = '';
        banner.innerHTML = '⚠️ 当前服务端还是旧版本（没有 <code>/api/tts</code> 接口）。请重启服务：<b>Ctrl+C 后重新执行 npm start</b>';
      } else if (feats.indexOf('tts-clone') < 0) {
        banner.style.display = '';
        banner.innerHTML = '⚠️ 服务端还没有 <code>/api/tts/clone</code> 接口（声音复刻创建）。请重启服务：<b>Ctrl+C 后重新执行 npm start</b>';
      }
    }

    function init() {
      buildModelSelect();
      buildCloneTargets();
      loadCloned();
      loadConfig();
      renderVoiceGroups();
      renderVoiceList();
      bindEvents();
      syncSliderLabels();
      syncSwitchUI();
      applyFamilyFields();
      updateReqPreview();
      renderHistory();
      $('ttsText').dispatchEvent(new Event('input'));
      sizeCanvas();

      // 预填音频元信息
      const a = $('audioEl');
      a.addEventListener('error', () => {
        if (a.src && !currentAudio) return;
        $('waveHint').classList.remove('hide');
        $('waveHint').textContent = '音频加载失败（可能已被缓存淘汰），请重新合成';
      });

      checkServer();
    }

    init();
  })();
