    'use strict';

    // ========== 模型建议（输入联想用，不再渲染预设按钮） ==========
    const PRESETS = [
      { name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
      { name: 'DeepSeek-R1', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-reasoner' },
      { name: 'Qwen-Max', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-max' },
      { name: 'Qwen-Plus', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-plus' },
      { name: 'Qwen-Turbo', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', model: 'qwen-turbo' },
      { name: '豆包', url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', model: 'doubao-seed-2-1-pro' },
      { name: '月之暗面', url: 'https://api.moonshot.cn/v1/chat/completions', model: 'moonshot-v1-8k' },
      { name: '智谱 GLM', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', model: 'glm-4-flash' },
      { name: '硅基流动', url: 'https://api.siliconflow.cn/v1/chat/completions', model: 'Qwen/Qwen2.5-72B-Instruct' },
      { name: '零一万物', url: 'https://api.lingyiwanwu.com/v1/chat/completions', model: 'yi-lightning' },
      { name: '百度文心', url: 'https://qianfan.baidubce.com/v2/chat/completions', model: 'ernie-4.0-turbo-8k' },
      { name: 'MiniMax', url: 'https://api.minimaxi.com/v1/chat/completions', model: 'MiniMax-M3' },
    ];

    const $ = id => document.getElementById(id);
    const PLAY_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
    const STOP_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>';
    const LEGACY_HISTORY_KEY = 'llm-speed-history-v1';
    const HISTORY_MIGRATED_KEY = 'llm-speed-history-migrated-v1';
    const HISTORY_MAX = 1000;
    const HISTORY_INLINE_MAX = 20;
    const SPEED_SESSION_KEY = 'llm-speed-session-v1';

    let history = [];          // 服务端测速记录（内存副本）
    let historyLoading = false;
    let historyError = '';
    let historyModalOpen = false;
    let historyLastFocus = null;
    let historyRefreshTimer = null;
    const historyView = { channel: 'all', range: 'all', q: '', mode: 'time' };

    let lastRun = null;        // 上一次完整结果 { metrics, model, content, reasoning }
    let running = false;       // 是否有测试正在跑
    let stopRequested = false; // 用户点了停止
    let activeAbort = null;    // 当前 fetch 的 AbortController
    let liveState = null;      // 实时流状态
    let speedSessionId = '';   // 测速页稳定会话 ID：让同渠道/同前缀的多次测试命中缓存
    let common = null;         // shared.js 实例，初始化时赋值（先声明，避免 TDZ 引用报错）

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
    function fmtSec(ms) { return (ms / 1000).toFixed(2); }

    // ========== URL 校验与友好错误提示 ==========
    // 只校验格式与协议；路径不做拦截——
    // base URL（如 https://api.xxx.com 或 .../v1）与完整端点均可，服务端会自动补全 /chat/completions
    function validateApiUrl(url) {
      let u;
      try { u = new URL(url); } catch { return 'URL 格式无效，应以 http:// 或 https:// 开头'; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'URL 协议不支持，仅支持 http:// 或 https://';
      return null;
    }

    function friendlyHttpError(msg) {
      const text = String(msg || '');
      const m = text.match(/^HTTP (\d{3})/);
      if (!m) return text;
      const code = +m[1];
      const detail = text.slice(m[0].length).trim();
      const map = {
        400: '请求参数有误：模型名可能不存在，或参数不合法',
        401: 'API Key 无效或未授权，请检查 Key 是否正确、是否已开通该模型',
        403: '无权访问：Key 权限不足、已过期或被禁用',
        404: '接口地址错误：该路径不存在。注意有些中转站"主站域名"只用于网页访问，API 需要用文档里标注的专用接口域名；可点「诊断地址」自动探测可用端点',
        405: '接口地址不正确（不支持该方法），请检查 URL',
        413: '请求体过大：请减少 prompt 长度或降低 maxTokens',
        429: '触发限流：请求过于频繁，请稍等片刻再试',
        500: '目标服务器内部错误（服务商侧问题，可稍后重试）',
        502: '目标服务器网关错误（服务商侧问题，可稍后重试）',
        503: '目标服务器暂不可用（可能维护中，可稍后重试）'
      };
      const tip = map[code] || `目标服务器返回错误（HTTP ${code}）`;
      return detail ? `${tip}\n详情：${detail}` : tip;
    }

    // 浏览器 fetch 层失败的统一提示（network error 等，通常是页面没走本服务端口）
    function netErrorHint(err) {
      const raw = String((err && err.message) || '');
      return /fetch failed|network error|networkerror|failed to fetch|load failed|net::/i.test(raw)
        ? '无法连接到后端服务：请确认已运行 npm start，并通过 http://localhost:3210 访问本页面（静态预览地址没有接口）'
        : raw;
    }

    function escapeHtml(str) {
      return String(str == null ? '' : str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
    }

    // ========== 本地持久化（配置） ==========
    // 基础字段自动保存；思考开关与渠道列表由 shared.js 统一管理
    const CONFIG_KEY = 'llm-speed-config-v1';
    const CONFIG_FIELDS = ['apiUrl', 'apiKey', 'modelName', 'testPrompt', 'maxTokens', 'temperature'];

    function saveConfig() {
      try {
        const cfg = {};
        CONFIG_FIELDS.forEach(id => { cfg[id] = $(id).value; });
        cfg.thinking = LLMCommon.readThinking();
        localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
      } catch (e) { /* localStorage 不可用时静默降级 */ }
    }

    function loadConfig() {
      try {
        const raw = localStorage.getItem(CONFIG_KEY);
        if (!raw) return;
        const cfg = JSON.parse(raw);
        CONFIG_FIELDS.forEach(id => {
          if (cfg[id] != null) $(id).value = cfg[id];
        });
        if (cfg.thinking) LLMCommon.applyThinking(cfg.thinking);
      } catch (e) { /* 数据损坏时忽略 */ }
    }

    /* 从监控抽屉的「速度测试」跳转过来时带 ?model=，优先级高于本地存档 */
    function applyModelFromUrl() {
      const m = new URLSearchParams(location.search).get('model');
      if (!m) return;
      const el = $('modelName');
      if (!el) return;
      el.value = m;
      saveConfig();
      refreshSuggestions();
    }

    // ========== 输入建议（模型名 / 地址） ==========
    // 来源：预设 + 已保存渠道 —— 换模型测试时不用手打全名
    function refreshSuggestions() {
      const models = new Set(PRESETS.map(p => p.model));
      const urls = new Set();
      try {
        LLMCommon.readChannels().forEach(c => {
          if (c.model) models.add(c.model);
          if (c.url) urls.add(c.url);
        });
      } catch (e) { /* 渠道不可读时只用预设 */ }
      $('modelOptions').innerHTML = [...models].map(m => `<option value="${escapeHtml(m)}"></option>`).join('');
      $('urlOptions').innerHTML = [...urls].map(u => `<option value="${escapeHtml(u)}"></option>`).join('');
    }

    // ========== 参数收集 ==========
    function ensureSpeedSessionId() {
      if (speedSessionId) return speedSessionId;
      try {
        const saved = localStorage.getItem(SPEED_SESSION_KEY);
        if (saved && /^[A-Za-z0-9_-]{4,64}$/.test(saved)) {
          speedSessionId = saved;
          return speedSessionId;
        }
      } catch (e) { /* localStorage 不可用时退回临时 ID */ }
      const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      speedSessionId = 'st-' + rand;
      try { localStorage.setItem(SPEED_SESSION_KEY, speedSessionId); } catch (e) { /* 忽略 */ }
      return speedSessionId;
    }

    function collectParams() {
      return {
        url: $('apiUrl').value.trim(),
        apiKey: $('apiKey').value.trim(),
        model: $('modelName').value.trim(),
        prompt: $('testPrompt').value.trim(),
        maxTokens: parseInt($('maxTokens').value) || 512,
        temperature: parseFloat($('temperature').value) || 0.7,
        thinking: LLMCommon.readThinking(),
        sessionId: ensureSpeedSessionId()
      };
    }

    // ========== 运行状态 ==========
    function setRunStatus(text) {
      const el = $('liveStatus');
      if (el) el.textContent = text || '';
    }

    function setRunning(on) {
      running = on;
      document.body.classList.toggle('testing', on);
      const btn = $('startBtn');
      btn.classList.toggle('btn-stop', on);
      btn.innerHTML = on ? STOP_SVG + ' 停止' : PLAY_SVG + ' 开始测试';
      ['multiBtn', 'diagBtn', 'clearBtn'].forEach(id => { const b = $(id); if (b) b.disabled = on; });
      $('progressBar').classList.toggle('active', on);
      if (!on) { stopRequested = false; setRunStatus(''); }
    }

    function requestStop() {
      stopRequested = true;
      if (activeAbort) activeAbort.abort();
      setRunStatus('正在停止…');
    }

    // ========== 实时指标（流式过程中滚动更新） ==========
    function ttftClass(v) {
      return v == null ? null : v < 500 ? 'color-success' : v < 1500 ? 'color-warning' : 'color-danger';
    }
    function speedClass(v) {
      if (!v) return null;
      return v >= 50 ? 'color-success' : v >= 20 ? 'color-warning' : 'color-danger';
    }

    /** 速度卡片文案：不可信时只给保守下限（≥），不摆一个假高分 */
    function tpsDisplay(m) {
      const v = m && m.tokensPerSecond;
      if (!v) return '—';
      return (m.tpsBasis === 'floor' ? '≥' : '') + v;
    }
    function tpsMetricClass(m) {
      if (!m) return null;
      return m.tpsReliable === false ? 'color-danger' : speedClass(m.tokensPerSecond);
    }

    // 实时估算的速度上限：超过就不显示数字（等最终统计来判定），
    // 避免整段返回时实时面板先闪一个 3000 t/s 出去
    const LIVE_MAX_TPS = 500;

    function liveCardSkeletonHTML() {
      const card = (id, label, unit) => `
        <div class="metric-card">
          <div class="metric-value waiting" id="${id}">—${unit ? `<span class="metric-unit">${unit}</span>` : ''}</div>
          <div class="metric-label">${label}</div>
        </div>`;
      return card('mv-ttft', '首包延迟 (TTFT)', 'ms')
        + card('mv-total', '完整耗时', 's')
        + card('mv-tps', '生成速度', 't/s')
        + card('mv-tokens', '输出 Tokens', '')
        + card('mv-chunks', 'SSE Chunks', '')
        + card('mv-firstchunk', '首 Chunk', 'ms');
    }

    function setLiveValue(id, text, cls) {
      const el = document.getElementById(id);
      if (!el) return;
      const first = el.firstChild;
      if (first && first.nodeType === 3) first.nodeValue = String(text);
      el.className = 'metric-value' + (cls ? ' ' + cls : ' waiting');
    }

    // 顶部摘要条：把指标网格里的 4 个关键值镜像到等宽数字条，随网格同步显示/隐藏。
    // 纯展示逻辑，不改动任何业务数据（只读取 mv-* 卡片上已渲染的文本与配色）。
    function syncSummary() {
      const bar = $('summaryBar');
      if (!bar) return;
      const grid = $('metricsGrid');
      const visible = !!grid && grid.style.display !== 'none';
      bar.style.display = visible ? 'flex' : 'none';
      if (!visible) return;
      const pairs = [['sum-ttft', 'mv-ttft'], ['sum-total', 'mv-total'], ['sum-tps', 'mv-tps'], ['sum-tokens', 'mv-tokens']];
      pairs.forEach(pair => {
        const src = document.getElementById(pair[1]);
        const dst = document.getElementById(pair[0]);
        if (!src || !dst) return;
        const first = src.firstChild;
        dst.textContent = (first && first.nodeType === 3) ? first.nodeValue : src.textContent;
        const cls = src.classList.contains('color-danger') ? ' bad'
          : src.classList.contains('color-warning') ? ' warn'
            : src.classList.contains('color-success') ? ' ok' : '';
        dst.className = 'ui-summary-val' + cls;
      });
    }

    function beginLive(label) {
      document.body.classList.add('testing');
      $('emptyHint').style.display = 'none';
      const grid = $('metricsGrid');
      grid.style.display = 'grid';
      grid.innerHTML = liveCardSkeletonHTML();
      $('metricsFoot').style.display = 'none';
      $('metricsFoot').innerHTML = '';
      ['contentText', 'reasoningText'].forEach(id => { $(id).textContent = ''; $(id).classList.remove('streaming'); });
      $('contentPreview').style.display = 'none';
      $('reasoningPreview').style.display = 'none';
      $('contentLen').textContent = '';
      $('reasoningLen').textContent = '';
      liveState = { label: label || '', t0: performance.now(), firstAt: null, chars: 0, rchars: 0, chunks: 0, rchunks: 0, ticker: null };
      liveState.ticker = setInterval(tickLive, 120);
      tickLive();
    }

    function tickLive() {
      const t = liveState;
      if (!t) return;
      const now = performance.now();
      const elapsed = now - t.t0;
      const totalChars = t.chars + t.rchars;

      // 首包：未到达前用「已耗时」滚动展示（它至少这么久了），到达后定格
      const ttftNow = t.firstAt == null ? Math.round(elapsed) : Math.round(t.firstAt - t.t0);
      setLiveValue('mv-ttft', ttftNow, t.firstAt == null ? null : ttftClass(ttftNow));
      setLiveValue('mv-total', (elapsed / 1000).toFixed(2), 'color-accent');

      let tps = null;
      const liveChunks = (t.chunks || 0) + (t.rchunks || 0);
      if (t.firstAt != null && totalChars > 0 && liveChunks >= 2) {
        const sec = (now - t.firstAt) / 1000;
        // 只有多块增量、且窗口够长时才估：单块整段返回时窗口≈0，除出来会夸张到几千
        if (sec > 0.3) {
          const est = totalChars / 1.5 / sec;
          if (est <= LIVE_MAX_TPS) tps = Math.round(est * 10) / 10;
        }
      }
      setLiveValue('mv-tps', tps == null ? '—' : '~' + tps, speedClass(tps));
      setLiveValue('mv-tokens', totalChars ? '~' + Math.round(totalChars / 1.5) : '—', totalChars ? 'color-accent' : null);
      setLiveValue('mv-chunks', liveChunks || '—', null);

      // 单块就把正文全吐出来 —— 大概率上游没真流式，先提示，最终结果会给出保守下限
      const burstHint = t.chunks === 1 && t.chars > 60 ? ' · 内容整段到达（非真流式）' : '';
      const status = (t.label ? t.label + ' · ' : '')
        + (t.firstAt == null
          ? '等待首包… ' + (elapsed / 1000).toFixed(1) + 's'
          : `已收 ${totalChars} 字 · ${(elapsed / 1000).toFixed(1)}s` + (tps != null ? ` · ~${tps} t/s` : '') + burstHint);
      setRunStatus(status);
      syncSummary();
    }

    function endLive() {
      // 注意：不在这里摘 body.testing —— 一次测试结束但「连续 N 次」可能还有下一轮，
      // 由 setRunning(false) 统一收尾，避免轮次间隔里状态行/停止按钮闪烁
      if (liveState && liveState.ticker) clearInterval(liveState.ticker);
      liveState = null;
      $('contentText').classList.remove('streaming');
      $('reasoningText').classList.remove('streaming');
    }

    function appendLiveContent(text) {
      const t = liveState;
      if (!t) return;
      if (t.firstAt == null) t.firstAt = performance.now();
      t.chars += text.length;
      t.chunks++;
      const box = $('contentPreview');
      box.style.display = 'block';
      if (!box.dataset.closed) box.open = true;
      const pre = $('contentText');
      pre.textContent += text;
      pre.classList.add('streaming');
      pre.scrollTop = pre.scrollHeight;
      $('contentLen').textContent = t.chars + ' 字';
    }

    function appendLiveReasoning(text) {
      const t = liveState;
      if (!t) return;
      if (t.firstAt == null) t.firstAt = performance.now();
      t.rchars += text.length;
      t.rchunks++;
      const box = $('reasoningPreview');
      box.style.display = 'block';
      if (!box.dataset.closed) box.open = true;
      const pre = $('reasoningText');
      pre.textContent += text;
      pre.classList.add('streaming');
      pre.scrollTop = pre.scrollHeight;
      $('reasoningLen').textContent = t.rchars + ' 字';
    }

    // ========== 单次测试（live 流式） ==========
    // 返回值：成功 → { metrics, model, content, reasoning }；用户停止 → { aborted: true }；失败 → null
    async function runSingleTest(label) {
      const { url, apiKey, model, prompt, maxTokens, temperature, thinking, sessionId } = collectParams();

      if (!url || !apiKey || !model) {
        showError('请填写 API 地址、API Key 和模型名称');
        return null;
      }
      const urlErr = validateApiUrl(url);
      if (urlErr) {
        showError('URL 检查未通过：\n' + urlErr);
        return null;
      }

      const channelInfo = (LLMCommon && typeof LLMCommon.resolveChannel === 'function')
        ? LLMCommon.resolveChannel(url, model, apiKey)
        : { id: '', name: url };

      hideError();
      beginLive(label);

      activeAbort = new AbortController();
      let finalMetrics = null;
      let streamError = false;
      let content = '';
      let reasoning = '';

      try {
        const res = await fetch('/api/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url, apiKey, model, prompt, maxTokens, temperature, thinking, live: true,
            sessionId,
            channelId: channelInfo.id,
            channelName: channelInfo.name
          }),
          signal: activeAbort.signal
        });

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          showError(friendlyHttpError(errJson.error || `HTTP ${res.status}`));
          restoreAfterFail();
          return null;
        }

        // 兼容旧版服务端（尚未支持 live 模式）：此时返回的是等整包结束后的一次性 JSON，
        // 直接当作最终结果处理，页面照常可用（只是没有实时流式展示）
        const contentType = res.headers.get('content-type') || '';
        if (/application\/json/i.test(contentType)) {
          const data = await res.json();
          if (data.error) {
            showError(friendlyHttpError(data.error));
            restoreAfterFail();
            return null;
          }
          return { metrics: data, model, content: data.content || '', reasoning: data.reasoningContent || '' };
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) continue;
            const data = trimmed.slice(5).trim();
            if (data === '[DONE]') continue;

            let json;
            try { json = JSON.parse(data); } catch { continue; }

            if (json.error) { showError(friendlyHttpError(json.error)); streamError = true; continue; }
            if (json.__metrics__) { finalMetrics = json.__metrics__; continue; }

            const delta = json.choices && json.choices[0] && json.choices[0].delta;
            if (!delta) continue;
            if (delta.content) { content += delta.content; appendLiveContent(delta.content); }
            else if (delta.reasoning_content || delta.reasoning || delta.thinking) {
              const r = delta.reasoning_content || delta.reasoning || delta.thinking;
              reasoning += r;
              appendLiveReasoning(r);
            }
          }
        }

        if (finalMetrics) return { metrics: finalMetrics, model, content, reasoning };
        if (!streamError) {
          showError('上游未返回任何有效数据：可点「诊断地址」检查接口，或确认模型名 / Key 是否正确');
        }
        restoreAfterFail();
        return null;

      } catch (err) {
        if (err.name === 'AbortError') {
          if (stopRequested) {
            stopRequested = false;
            noteStopped();
            return { aborted: true };
          }
          showError('请求已取消');
          restoreAfterFail();
          return null;
        }
        showError(netErrorHint(err));
        restoreAfterFail();
        return null;
      } finally {
        endLive();
        activeAbort = null;
      }
    }

    // 用户停止：保留半程数据，但明确标出不完整
    function noteStopped() {
      const foot = $('metricsFoot');
      foot.innerHTML = '<span class="chip warn">测试已停止 —— 上方为不完整数据</span>';
      foot.style.display = 'flex';
      if (common && common.toast) common.toast('已停止本次测试');
    }

    // 失败回滚：有上次结果就还原上次，否则回到空状态
    function restoreAfterFail() {
      if (lastRun) {
        renderFinal(lastRun.metrics, { noDelta: true });
        fillPreviews(lastRun.content, lastRun.reasoning);
      } else {
        $('metricsGrid').style.display = 'none';
        $('metricsGrid').innerHTML = '';
        $('metricsFoot').style.display = 'none';
        $('metricsFoot').innerHTML = '';
        $('emptyHint').style.display = 'block';
        $('contentPreview').style.display = 'none';
        $('reasoningPreview').style.display = 'none';
      }
      syncSummary();
    }

    function fillPreviews(content, reasoning) {
      const cp = $('contentPreview');
      const rp = $('reasoningPreview');
      if (content) {
        cp.style.display = 'block';
        $('contentText').textContent = content;
        $('contentLen').textContent = content.length + ' 字';
      } else {
        cp.style.display = 'none';
      }
      if (reasoning) {
        rp.style.display = 'block';
        $('reasoningText').textContent = reasoning;
        $('reasoningLen').textContent = reasoning.length + ' 字';
      } else {
        rp.style.display = 'none';
      }
    }

    // ========== 结果渲染 ==========
    // 与上一次测试对比的增量标记（lowerBetter：数值越低越好，如延迟）
    function deltaBadge(cur, prev, lowerBetter, unit, scale, digits) {
      if (cur == null || prev == null || !prev || !cur) return '';
      const d = (cur - prev) / (scale || 1);
      if (Math.abs(d) < Math.pow(10, -(digits || 0)) / 2) return '';
      const better = lowerBetter ? d < 0 : d > 0;
      const arrow = d > 0 ? '↑' : '↓';
      const num = Math.abs(d).toFixed(digits || 0);
      return `<span class="delta ${better ? 'good' : 'bad'}" title="对比上一次测试">${arrow}${num}${unit || ''}</span>`;
    }

    function finalCard(id, label, value, unit, cls, deltaHtml) {
      return `<div class="metric-card">
        <div class="metric-value ${cls || ''}" id="${id}">${value}${unit ? `<span class="metric-unit">${unit}</span>` : ''}${deltaHtml || ''}</div>
        <div class="metric-label">${label}</div>
      </div>`;
    }

    function chip(label, value) {
      return `<span class="chip"><i>${label}</i><b>${value}</b></span>`;
    }

    function renderFinal(m, opts) {
      opts = opts || {};
      $('emptyHint').style.display = 'none';
      const grid = $('metricsGrid');
      grid.style.display = 'grid';

      const prev = (!opts.noDelta && lastRun) ? lastRun.metrics : null;
      const thinking = m.appliedThinking && Object.keys(m.appliedThinking).length ? m.appliedThinking : null;

      grid.innerHTML =
        finalCard('mv-ttft', '首包延迟 (TTFT)',
          m.ttft == null ? '—' : m.ttft, 'ms', ttftClass(m.ttft),
          deltaBadge(m.ttft, prev && prev.ttft, true, 'ms', 1, 0))
        + finalCard('mv-total', '完整耗时',
          fmtSec(m.totalTime), 's', 'color-accent',
          deltaBadge(m.totalTime, prev && prev.totalTime, true, 's', 1000, 2))
        + finalCard('mv-tps', '生成速度',
          tpsDisplay(m), 't/s', tpsMetricClass(m),
          // 任一轮速度不可信就不做增量对比（下限 vs 实测没有可比性）
          (m.tpsReliable === false || (prev && prev.tpsReliable === false))
            ? ''
            : deltaBadge(m.tokensPerSecond, prev && prev.tokensPerSecond, false, '', 1, 1))
        + finalCard('mv-tokens', '输出 Tokens', m.outputTokens || '—', '', '', '')
        + finalCard('mv-chunks', 'SSE Chunks', m.chunkCount || '—', '', '', '')
        + finalCard('mv-firstchunk', '首 Chunk', m.firstChunk == null ? '—' : m.firstChunk, 'ms', '', '');

      // 扩展指标 chips + 实际下发的思考参数
      const chips = [];
      if (m.inputTokens) chips.push(chip('输入 Tokens', m.inputTokens));
      if (m.cacheReported) {
        const rate = typeof m.cacheHitRate === 'number' ? Math.round(m.cacheHitRate * 1000) / 10 : null;
        chips.push(chip('缓存命中', `${m.cachedTokens || 0} tok${rate == null ? '' : ` (${rate}%)`}`));
        if (m.cacheMissTokens) chips.push(chip('缓存未命中', m.cacheMissTokens + ' tok'));
      } else {
        chips.push('<span class="chip warn">上游未上报缓存字段</span>');
      }
      if (m.prefixTokens) chips.push(chip('前缀约', m.prefixTokens + ' tok'));
      if (m.cacheReported && !m.cachedTokens && m.prefixTokens && m.prefixTokens < (m.cacheMinPrefixTokens || 1024)) {
        chips.push(`<span class="chip warn">前缀低于缓存阈值（约 ${m.cacheMinPrefixTokens || 1024} tok）</span>`);
      }
      if (m.reasoningTokens) chips.push(chip('思考 Tokens', m.reasoningTokens));
      if (m.answerTtft != null && m.reasoningTokens > 0) chips.push(chip('正文首字', m.answerTtft + 'ms'));
      if (m.thinkingTtft != null && m.reasoningTokens > 0) chips.push(chip('思考耗时', m.thinkingTtft + 'ms'));
      if (m.interChunkAvg != null) chips.push(chip('Chunk 间隔', m.interChunkAvg + 'ms'));
      if (m.interChunkMax != null) chips.push(chip('抖动峰值', m.interChunkMax + 'ms'));
      if (m.streamWindow != null && m.deliveryMode) chips.push(chip('内容窗口', m.streamWindow + 'ms'));
      if (m.contentChars) chips.push(chip('内容字符', m.contentChars));
      // 速度可信度：整段返回 / 思考内容被吞 / 超出常识上限都会在这里说明
      if (m.tpsReliable === false && m.tpsReason) {
        chips.push(`<span class="chip warn">⚠ ${escapeHtml(m.tpsReason)}</span>`);
      }
      if (m.tpsNote) chips.push(`<span class="chip warn">${escapeHtml(m.tpsNote)}</span>`);

      const foot = $('metricsFoot');
      let footHtml = '';
      if (thinking) {
        footHtml += `<span class="applied-line" title="${escapeHtml(JSON.stringify(thinking))}">🧠 实际下发：<code>${escapeHtml(JSON.stringify(thinking))}</code></span>`;
      }
      if (m.estimated) chips.push('<span class="chip warn">⚠ 上游未回传 usage，Tokens 为估算值</span>');
      footHtml += chips.join('');
      foot.style.display = footHtml ? 'flex' : 'none';
      foot.innerHTML = footHtml;
      syncSummary();
    }

    // 完成一次测试后的收尾（单次与多次共用）
    function finalizeRun(run) {
      renderFinal(run.metrics);
      fillPreviews(run.content, run.reasoning);
      addHistory(run.metrics);
      lastRun = run;
    }

    // ========== 入口：单次 / 连续 N 次 ==========
    async function runTest() {
      if (running) return;
      setRunning(true);
      const r = await runSingleTest('');
      if (r && !r.aborted) {
        finalizeRun(r);
        if (common) common.markPassed('测试通过，可存为渠道供下次直接测试');
      }
      setRunning(false);
    }

    async function runMultiTest(count) {
      if (running) return;
      setRunning(true);
      const results = [];

      for (let i = 0; i < count; i++) {
        if (stopRequested) break;
        const r = await runSingleTest(`第 ${i + 1}/${count} 次`);
        if (!r || r.aborted) break;
        results.push(r.metrics);
        finalizeRun(r);
        if (i < count - 1 && !stopRequested) {
          setRunStatus(`第 ${i + 1}/${count} 次完成 · 准备下一次…`);
          await sleep(400);
        }
      }

      if (results.length > 1) {
        showStats(results);
        if (common) common.markPassed(results.length + ' 次测试均通过，可存为渠道供下次直接测试');
      } else if (results.length === 1) {
        if (common) common.markPassed('测试通过，可存为渠道供下次直接测试');
      }
      setRunning(false);
    }

    // ========== 端点诊断：自动探测常见 API 路径 ==========
    async function runDiagnose() {
      const url = $('apiUrl').value.trim();
      const apiKey = $('apiKey').value.trim();
      const model = $('modelName').value.trim();

      if (!url || !apiKey || !model) {
        showError('请先填写 API 地址、API Key 和模型名称，再进行诊断');
        return;
      }
      const urlErr = validateApiUrl(url);
      if (urlErr) {
        showError('URL 检查未通过：\n' + urlErr);
        return;
      }

      hideError();
      const btn = $('diagBtn');
      btn.disabled = true;
      btn.textContent = '诊断中...';
      $('progressBar').classList.add('active');

      try {
        const res = await fetch('/api/diagnose', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, apiKey, model })
        });
        const data = await res.json();
        if (data.error) {
          showError(data.error);
          return;
        }

        const lines = data.results.map(r => {
          const mark = r.ok ? '[可用]' : `[${r.status ?? '失败'}]`;
          return `${mark} ${r.endpoint}  (${r.elapsed}ms)\n      ${r.snippet || '(无响应体)'}`;
        });
        const found = data.results.find(r => r.ok);
        const summary = found
          ? `找到可用端点！请把 API 地址改为：\n${found.endpoint}\n\n探测结果：\n`
          : `所有常见路径均不可用。请核对该中转站文档里的接口地址（注意主站域名与 API 域名可能不同），或确认 Key/模型名是否有效。\n\n探测结果：\n`;
        showError(summary + lines.join('\n'));
      } catch (err) {
        showError(netErrorHint(err));
      } finally {
        btn.disabled = false;
        btn.textContent = '诊断地址';
        $('progressBar').classList.remove('active');
      }
    }

    // ========== 多次测试统计 ==========
    function showStats(results) {
      const grid = $('metricsGrid');
      const ttfts = results.map(r => r.ttft).filter(Boolean);
      const totals = results.map(r => r.totalTime).filter(Boolean);
      // 速度只统计可信的轮次：整段返回 / 超常识上限的那几次会把均值拉飞
      const reliableResults = results.filter(r => r.tpsReliable !== false);
      const speeds = reliableResults.map(r => r.tokensPerSecond).filter(Boolean);
      const tpsDropped = results.length - reliableResults.length;

      const avg = arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
      const min = arr => arr.length ? Math.round(Math.min(...arr)) : 0;
      const max = arr => arr.length ? Math.round(Math.max(...arr)) : 0;

      const statsCard = document.createElement('div');
      statsCard.className = 'metric-card';
      statsCard.style.gridColumn = '1 / -1';
      statsCard.style.textAlign = 'left';
      statsCard.style.animationDelay = '0.28s';
      const cacheRuns = results.filter(r => r.cacheReported === true);
      const cacheRateRuns = cacheRuns.filter(r => typeof r.cacheHitRate === 'number');
      const avgCacheRate = cacheRateRuns.length
        ? avgOf(cacheRateRuns.map(r => r.cacheHitRate))
        : null;
      const cacheRateText = avgCacheRate == null
        ? '命中率：上游未给出分母'
        : `平均命中率 <b style="color:${avgCacheRate > 0 ? 'var(--success)' : 'var(--warning)'}">${(avgCacheRate * 100).toFixed(1)}%</b>`;
      const cacheText = cacheRuns.length
        ? `缓存字段 ${cacheRuns.length}/${results.length} 次上报 · ${cacheRateText} · 前缀约 ${Math.round(avgOf(results.map(r => Number(r.prefixTokens) || 0)) || 0)} tok`
        : '缓存字段：上游未上报（中转站可能没透传 prompt_cache_hit_tokens / cached_tokens）';
      statsCard.innerHTML = `
        <div class="metric-label" style="margin-bottom:8px;font-size:0.84rem;color:var(--text-primary)">
          ${results.length} 次测试统计
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:16px;font-size:0.8rem;color:var(--text-secondary)">
          <div>
            <div style="color:var(--text-muted);margin-bottom:4px">首包延迟</div>
            <div>平均 <b style="color:var(--accent-light)">${avg(ttfts)}ms</b></div>
            <div>最快 ${min(ttfts)}ms / 最慢 ${max(ttfts)}ms</div>
          </div>
          <div>
            <div style="color:var(--text-muted);margin-bottom:4px">总耗时</div>
            <div>平均 <b style="color:var(--accent-light)">${(avg(totals) / 1000).toFixed(2)}s</b></div>
            <div>最快 ${(min(totals) / 1000).toFixed(2)}s / 最慢 ${(max(totals) / 1000).toFixed(2)}s</div>
          </div>
          <div>
            <div style="color:var(--text-muted);margin-bottom:4px">生成速度</div>
            <div>平均 <b style="color:var(--success)">${speeds.length ? avg(speeds) + ' t/s' : '—'}</b></div>
            <div>${speeds.length ? `最快 ${max(speeds)} / 最慢 ${min(speeds)} t/s` : '没有可信的速度样本'}</div>
            ${tpsDropped ? `<div style="color:var(--warning)">${tpsDropped} 次不可信已排除</div>` : ''}
          </div>
        </div>
        <div style="margin-top:10px;font-size:0.78rem;color:var(--text-secondary)">${cacheText}</div>
      `;
      grid.appendChild(statsCard);
    }

    // ========== 测速历史（服务端文件持久化 + 全量弹层） ==========
    function fmtShortDate(ts) {
      if (!ts) return '—';
      const d = new Date(ts);
      const p = n => String(n).padStart(2, '0');
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    function fmtFullDate(ts) {
      if (!ts) return '—';
      const d = new Date(ts);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    function dayKey(ts) {
      const d = new Date(ts);
      const p = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }

    function channelNameOf(r) { return (r && r.channelName) ? r.channelName : '未记录'; }
    function numOrNull(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
    function avgOf(values) { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; }
    function fmtTps(v) { return v == null ? '—' : (Number.isInteger(v) ? String(v) : v.toFixed(1)); }
    function classForTps(v) { return v == null ? '' : v >= 50 ? 'c-good' : v >= 20 ? 'c-warn' : 'c-bad'; }
    /**
     * 历史里的速度单元格：整段返回的记录加 ≥ 前缀（保守下限），
     * 不可信的加 ⚠ 并在 title 里说明原因 —— 避免 1000+ 的假高分混进榜单
     */
    function tpsCellHtml(h, best) {
      const tps = numOrNull(h.tps);
      if (tps == null) return '<td>—</td>';
      const prefix = h.tpsBasis === 'floor' ? '≥' : '';
      const warn = h.tpsReliable === false
        ? ` <span class="c-warn" title="${escapeHtml(h.tpsReason || '速度不可信')}">⚠</span>`
        : '';
      const trophy = best ? ' <span class="hist-best" title="历史最快">🏆</span>' : '';
      return `<td class="${classForTps(tps)}">${prefix}${fmtTps(tps)} t/s${trophy}${warn}</td>`;
    }
    function classForTtft(v) { return v == null ? '' : v < 500 ? 'c-good' : v < 1500 ? 'c-warn' : 'c-bad'; }
    function cacheBadgeHtml(r) {
      if (!r || r.cacheReported !== true) return '';
      const cached = numOrNull(r.cachedTokens) || 0;
      const rate = numOrNull(r.cacheHitRate);
      const pct = rate == null ? '' : ` (${Math.round(rate * 1000) / 10}%)`;
      return ` <span class="${cached > 0 ? 'c-good' : 'c-warn'}" title="缓存命中 ${cached} tok${pct}">缓存 ${cached}</span>`;
    }

    async function fetchHistory() {
      historyLoading = true;
      historyError = '';
      renderHistory();
      if (historyModalOpen) renderHistoryModal();
      let ok = false;
      try {
        const res = await fetch('/api/speed-history', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (!data || data.ok !== true || !Array.isArray(data.records)) throw new Error('返回格式不正确');
        history = data.records.filter(h => h && h.model).slice(0, HISTORY_MAX);
        ok = true;
      } catch (err) {
        historyError = (err && err.message) ? err.message : '读取失败';
      } finally {
        historyLoading = false;
        renderHistory();
        if (historyModalOpen) {
          refreshHistoryChannelOptions();
          renderHistoryModal();
        }
      }
      return ok;
    }

    function refreshHistorySoon() {
      clearTimeout(historyRefreshTimer);
      historyRefreshTimer = setTimeout(() => { fetchHistory(); }, 300);
    }

    function addHistory(m) {
      const rec = m && m.historyRecord;
      if (rec && rec.id) {
        history = [rec, ...history.filter(h => h.id !== rec.id)].slice(0, HISTORY_MAX);
        historyError = '';
        renderHistory();
        if (historyModalOpen) {
          refreshHistoryChannelOptions();
          renderHistoryModal();
        }
        return;
      }
      // 兼容未返回 historyRecord 的旧服务端：稍后从服务端重新拉取
      refreshHistorySoon();
    }

    function renderHistory() {
      const body = $('historyBody');
      const meta = $('histMeta');
      if (historyLoading && !history.length) meta.textContent = '加载中…';
      else if (historyError) meta.textContent = '读取失败';
      else meta.textContent = history.length
        ? `共 ${history.length} 条 · 服务端保存 · 最多 ${HISTORY_MAX} 条`
        : `服务端保存 · 最多 ${HISTORY_MAX} 条`;

      if (historyLoading && !history.length) {
        body.innerHTML = '<tr><td colspan="7" class="hist-empty">正在读取测试记录…</td></tr>';
        return;
      }
      if (historyError && !history.length) {
        body.innerHTML = `<tr><td colspan="7" class="hist-empty">历史记录读取失败：${escapeHtml(historyError)} · <span class="hist-retry" id="histRetry">点击重试</span></td></tr>`;
        return;
      }
      if (!history.length) {
        body.innerHTML = '<tr><td colspan="7" class="hist-empty">暂无测试记录 —— 发起测试后自动记录在这里</td></tr>';
        return;
      }

      const bestTps = history.reduce((best, h) => {
        if (h.tpsReliable === false) return best;   // 不可信的成绩不参与「最快」
        const v = numOrNull(h.tps);
        return v != null && v > best ? v : best;
      }, -Infinity);

      body.innerHTML = history.slice(0, HISTORY_INLINE_MAX).map(h => {
        const ttft = numOrNull(h.ttft);
        const tps = numOrNull(h.tps);
        const total = numOrNull(h.totalTime);
        const best = tps != null && tps === bestTps && h.tpsReliable !== false;
        const ttftCell = ttft == null ? '<td>—</td>'
          : `<td class="${classForTtft(ttft)}">${Math.round(ttft)}ms</td>`;
        const tpsCell = tpsCellHtml(h, best);
        return `<tr${best ? ' class="best"' : ''}>
          <td style="color:var(--text-primary)">${escapeHtml(h.model)}</td>
          <td class="hist-channel" title="${escapeHtml(h.url || '')}"><span class="hist-channel-name">${escapeHtml(channelNameOf(h))}</span></td>
          ${ttftCell}
          <td>${total == null ? '—' : fmtSec(total) + 's'}</td>
          ${tpsCell}
          <td>${h.tokens == null ? '—' : h.tokens}${cacheBadgeHtml(h)}</td>
          <td class="hist-time" style="color:var(--text-muted)">${fmtShortDate(h.ts)}</td>
        </tr>`;
      }).join('');
    }

    async function migrateLegacyHistory() {
      try {
        if (localStorage.getItem(HISTORY_MIGRATED_KEY)) return 0;
        const raw = localStorage.getItem(LEGACY_HISTORY_KEY);
        if (!raw) {
          localStorage.setItem(HISTORY_MIGRATED_KEY, '1');
          return 0;
        }
        let list;
        try { list = JSON.parse(raw); } catch { list = null; }
        if (!Array.isArray(list) || !list.length) {
          localStorage.setItem(HISTORY_MIGRATED_KEY, '1');
          return 0;
        }
        const records = list.filter(h => h && h.model).slice(0, HISTORY_MAX).map(h => ({
          ts: h.ts,
          model: h.model,
          ttft: h.ttft,
          totalTime: h.totalTime,
          tps: h.tps,
          tokens: h.tokens,
          channelId: '',
          channelName: '未记录',
          url: '',
          endpoint: ''
        }));
        if (!records.length) {
          localStorage.setItem(HISTORY_MIGRATED_KEY, '1');
          return 0;
        }
        const res = await fetch('/api/speed-history/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ records })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) return 0;
        localStorage.removeItem(LEGACY_HISTORY_KEY);
        localStorage.setItem(HISTORY_MIGRATED_KEY, '1');
        return data.imported || 0;
      } catch (e) {
        return 0;
      }
    }

    async function initHistory() {
      const ok = await fetchHistory();
      if (!ok) return;
      try {
        const imported = await migrateLegacyHistory();
        if (imported) await fetchHistory();
      } catch (e) { /* 迁移失败时保留旧数据，下次打开重试 */ }
    }

    function historyRangeStart(range) {
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      if (range === 'today') return today;
      if (range === '7d') return today - 6 * 86400000;
      if (range === '30d') return today - 29 * 86400000;
      return 0;
    }

    function filterHistory() {
      const start = historyRangeStart(historyView.range);
      const q = historyView.q.trim().toLowerCase();
      return history.filter(r => {
        if (start && Number(r.ts) < start) return false;
        if (historyView.channel !== 'all' && channelNameOf(r) !== historyView.channel) return false;
        if (q) {
          const hay = `${r.model || ''}\n${channelNameOf(r)}\n${r.url || ''}\n${r.endpoint || ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }).sort((a, b) => (b.ts || 0) - (a.ts || 0));
    }

    function groupHistory(list) {
      if (historyView.mode === 'flat') return [{ key: '', records: list }];
      const map = new Map();
      list.forEach(r => {
        const key = historyView.mode === 'time' ? dayKey(r.ts) : channelNameOf(r);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(r);
      });
      const groups = [...map.entries()].map(([key, records]) => ({ key, records }));
      if (historyView.mode === 'time') {
        groups.sort((a, b) => b.key.localeCompare(a.key));
      } else {
        groups.sort((a, b) => Math.max(...b.records.map(r => r.ts || 0)) - Math.max(...a.records.map(r => r.ts || 0)));
      }
      return groups;
    }

    function historyGroupStats(records) {
      // 平均值只算可信轮次，避免一次整段返回把渠道均值抬到几百
      const reliable = records.filter(r => r.tpsReliable !== false);
      const tps = reliable.map(r => numOrNull(r.tps)).filter(v => v != null);
      const ttft = records.map(r => numOrNull(r.ttft)).filter(v => v != null);
      return {
        count: records.length,
        unreliable: records.length - reliable.length,
        avgTps: avgOf(tps),
        bestTps: tps.length ? Math.max(...tps) : null,
        avgTtft: avgOf(ttft),
        lastTs: records.reduce((m, r) => Math.max(m, r.ts || 0), 0)
      };
    }

    function historyRowHtml(r) {
      const ttft = numOrNull(r.ttft);
      const total = numOrNull(r.totalTime);
      return `<tr>
        <td class="hist-time" style="color:var(--text-muted)">${fmtFullDate(r.ts)}</td>
        <td class="hist-channel" title="${escapeHtml(r.url || '')}"><span class="hist-channel-name">${escapeHtml(channelNameOf(r))}</span></td>
        <td style="color:var(--text-primary)">${escapeHtml(r.model)}</td>
        <td class="${classForTtft(ttft)}">${ttft == null ? '—' : Math.round(ttft) + 'ms'}</td>
        <td>${total == null ? '—' : fmtSec(total) + 's'}</td>
        ${tpsCellHtml(r, false)}
        <td>${r.tokens == null ? '—' : r.tokens}${cacheBadgeHtml(r)}</td>
      </tr>`;
    }

    function refreshHistoryChannelOptions() {
      const sel = $('histChannelFilter');
      if (!sel) return;
      const counts = new Map();
      history.forEach(r => {
        const name = channelNameOf(r);
        counts.set(name, (counts.get(name) || 0) + 1);
      });
      const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'));
      const current = historyView.channel;
      sel.innerHTML = '<option value="all">全部渠道</option>' + entries.map(([name, count]) =>
        `<option value="${escapeHtml(name)}">${escapeHtml(name)}（${count}）</option>`
      ).join('');
      if (current !== 'all' && entries.some(([name]) => name === current)) {
        sel.value = current;
      } else {
        sel.value = 'all';
        historyView.channel = 'all';
      }
    }

    function renderHistoryModal() {
      if (!historyModalOpen) return;
      const list = filterHistory();
      const groups = groupHistory(list);
      const body = $('histModalBody');
      const foot = $('histModalFoot');
      $('histModalMeta').textContent = `共 ${history.length} 条 · 筛选后 ${list.length} 条 · 最多保留 ${HISTORY_MAX} 条`;

      if (historyLoading && !history.length) {
        body.innerHTML = '<div class="hist-empty">正在读取测试记录…</div>';
        foot.textContent = '';
        return;
      }
      if (historyError && !history.length) {
        body.innerHTML = `<div class="hist-empty">历史记录读取失败：${escapeHtml(historyError)} · <span class="hist-retry" data-hist-retry>点击重试</span></div>`;
        foot.textContent = '';
        return;
      }
      if (!list.length) {
        body.innerHTML = '<div class="hist-empty">没有符合条件的记录</div>';
        foot.textContent = `显示 0 / 共 ${history.length} 条 · 最多保留 ${HISTORY_MAX} 条`;
        return;
      }

      let rows = '';
      groups.forEach(g => {
        if (historyView.mode !== 'flat') {
          const s = historyGroupStats(g.records);
          const avgTtft = s.avgTtft == null ? '—' : Math.round(s.avgTtft) + 'ms';
          const speedPart = s.avgTps == null
            ? (s.count ? '速度 —（全部不可信）' : '速度 —')
            : `平均 ${fmtTps(s.avgTps)} t/s · 最快 ${fmtTps(s.bestTps)} t/s${s.unreliable ? ` · ${s.unreliable} 条不可信` : ''}`;
          if (historyView.mode === 'channel') {
            const firstUrl = g.records.find(r => r.url);
            rows += `<tr class="hist-group-row"><td colspan="7" title="${escapeHtml(firstUrl ? firstUrl.url : '')}"><b>${escapeHtml(g.key)}</b><span class="hist-group-stats">${s.count} 条 · ${speedPart} · 平均首包 ${avgTtft} · 最近 ${fmtShortDate(s.lastTs)}</span></td></tr>`;
          } else {
            rows += `<tr class="hist-group-row"><td colspan="7"><b>${escapeHtml(g.key)}</b><span class="hist-group-stats">${s.count} 条 · ${speedPart} · 平均首包 ${avgTtft}</span></td></tr>`;
          }
        }
        g.records.forEach(r => { rows += historyRowHtml(r); });
      });

      body.innerHTML = `<table class="history-table hist-modal-table">
        <thead><tr><th>时间</th><th>渠道</th><th>模型</th><th>首包延迟</th><th>总耗时</th><th>速度</th><th>Tokens</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
      foot.textContent = `显示 ${list.length} / 共 ${history.length} 条 · 最多保留 ${HISTORY_MAX} 条`;
    }

    function openHistoryModal() {
      historyLastFocus = document.activeElement;
      historyModalOpen = true;
      const modal = $('histModal');
      modal.hidden = false;
      document.body.classList.add('hist-modal-open');
      refreshHistoryChannelOptions();
      renderHistoryModal();
      const close = modal.querySelector('.hist-close');
      if (close) close.focus();
    }

    function closeHistoryModal() {
      if (!historyModalOpen) return;
      historyModalOpen = false;
      $('histModal').hidden = true;
      document.body.classList.remove('hist-modal-open');
      if (historyLastFocus && typeof historyLastFocus.focus === 'function') historyLastFocus.focus();
      historyLastFocus = null;
    }

    async function clearHistory() {
      if (!history.length && !historyError) {
        if (common && common.toast) common.toast('暂无测试记录');
        return;
      }
      if (!confirm('清空全部测试记录？此操作会删除服务器上的历史文件内容，不可恢复。')) return;
      try {
        const res = await fetch('/api/speed-history', { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        history = [];
        historyError = '';
        try {
          localStorage.removeItem(LEGACY_HISTORY_KEY);
          localStorage.setItem(HISTORY_MIGRATED_KEY, '1');
        } catch (e) { /* localStorage 不可用时忽略 */ }
        renderHistory();
        if (historyModalOpen) {
          refreshHistoryChannelOptions();
          renderHistoryModal();
        }
        if (common && common.toast) common.toast('已清空测试记录');
      } catch (err) {
        showError('清空测试记录失败：' + ((err && err.message) ? err.message : err));
      }
    }

    // ========== 错误提示 ==========
    function showError(msg) {
      const box = $('errorBox');
      box.textContent = msg;
      box.classList.add('visible');
    }
    function hideError() {
      $('errorBox').classList.remove('visible');
    }

    // ========== 事件绑定 & 初始化 ==========
    $('startBtn').addEventListener('click', () => { running ? requestStop() : runTest(); });
    $('multiBtn').addEventListener('click', () => runMultiTest(3));
    $('diagBtn').addEventListener('click', runDiagnose);
    $('clearBtn').addEventListener('click', clearHistory);

    // 全量历史弹层
    $('histOpenBtn').addEventListener('click', openHistoryModal);
    $('histModal').addEventListener('click', e => {
      if (e.target.closest('[data-hist-close]')) closeHistoryModal();
    });
    $('histModalBody').addEventListener('click', e => {
      if (e.target.closest('[data-hist-retry]')) fetchHistory();
    });
    $('historyBody').addEventListener('click', e => {
      if (e.target.closest('#histRetry')) fetchHistory();
    });
    $('histChannelFilter').addEventListener('change', e => {
      historyView.channel = e.target.value;
      renderHistoryModal();
    });
    $('histRangeFilter').addEventListener('change', e => {
      historyView.range = e.target.value;
      renderHistoryModal();
    });
    $('histSearch').addEventListener('input', e => {
      historyView.q = e.target.value;
      renderHistoryModal();
    });
    $('histViewToggle').addEventListener('click', e => {
      const btn = e.target.closest('[data-hist-view]');
      if (!btn) return;
      historyView.mode = btn.dataset.histView;
      $('histViewToggle').querySelectorAll('[data-hist-view]').forEach(b => {
        b.classList.toggle('on', b === btn);
      });
      renderHistoryModal();
    });

    // API Key 显示 / 隐藏
    $('keyToggle').addEventListener('click', () => {
      const input = $('apiKey');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      $('keyToggle').classList.toggle('on', show);
      $('keyToggle').textContent = show ? '🙈' : '👁';
    });

    // 预览折叠状态记忆：用户手动收起后，测试时不再自动展开
    ['contentPreview', 'reasoningPreview'].forEach(id => {
      const el = $(id);
      el.addEventListener('toggle', () => { el.dataset.closed = el.open ? '' : '1'; });
    });

    // 快捷键 Ctrl+Enter 开始测试
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && historyModalOpen) {
        closeHistoryModal();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !historyModalOpen) {
        e.preventDefault();
        if (!running) runTest();
      }
    });

    // 初始化
    // 顺序：注入渠道/思考控件 → 恢复本地配置 → 自动套用上次渠道（渠道优先级最高）
    common = LLMCommon.init('index', {
      restore: () => {
        CONFIG_FIELDS.forEach(id => {
          const el = $(id);
          el.addEventListener('input', saveConfig);
          el.addEventListener('change', saveConfig);
        });
        loadConfig();
        applyModelFromUrl();
      },
      onEvent: (type) => {
        if (type === 'config' || type === 'saved' || type === 'changed') saveConfig();
        if (type === 'saved' || type === 'changed') refreshSuggestions();
      }
    });
    initHistory();
    refreshSuggestions();

    // 探测后端服务是否在线：用于区分本服务页面与静态预览（预览地址没有 /api/health）
    fetch('/api/health', { method: 'GET', cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error('not ok'); })
      .catch(() => { const b = $('connBanner'); if (b) b.style.display = 'block'; });
