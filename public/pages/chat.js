/* 聊天测试页逻辑：从 chat.html 内联脚本抽出，保持原有全局作用域（无 IIFE / 非 module） */
    const $ = (id) => document.getElementById(id);
    const messagesEl = $('messages');
    const userInput = $('userInput');
    const sendBtn = $('sendBtn');
    const statusText = $('statusText');
    const perfPanel = $('perfPanel');
    const perfBody = $('perfBody');
    const perfQuick = $('perfQuick');
    const perfFoot = $('perfFoot');

    // 面板折叠状态由用户控制，不被每轮渲染覆盖
    if (perfPanel && $('perfHead')) {
      $('perfHead').addEventListener('click', () => {
        perfPanel.classList.toggle('open');
        perfPanel.dataset.touched = '1';
      });
    }

    let conversation = [];
    let conversationId = '';
    let abortController = null;
    let chatConfigConfirmed = false;

    function ensureConversationId() {
      if (!conversationId) {
        const rand = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
          ? crypto.randomUUID()
          : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        conversationId = 'chat-' + rand;
      }
      return conversationId;
    }

    // ========== 本地持久化 ==========
    const STORAGE_KEY = 'llm-chat-state-v1';

    function saveState() {
      try {
        const state = {
          config: {
            url: $('url').value,
            apiKey: $('apiKey').value,
            model: $('model').value,
            maxTokens: $('maxTokens').value,
            temperature: $('temperature').value,
            systemPrompt: $('systemPrompt').value,
            thinking: LLMCommon.readThinking()
          },
          conversation,
          conversationId: ensureConversationId()
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch (e) {
        // localStorage 不可用（隐私模式/空间满）时静默降级，不影响使用
      }
    }

    const EMPTY_STATE_HTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <path d="M12 20.25c4.97 0 9-3.694 9-8.25S16.97 3.75 12 3.75 3 7.444 3 12s4.03 8.25 9 8.25z" />
          <path d="M9.879 11.121l2.122 2.122m0 0l2.121-2.122m-2.121 2.122V8.25" />
        </svg>
        <p>开始与 AI 对话</p>
        <p style="font-size: 13px; margin-top: 8px;">输入下方消息，按 Ctrl+Enter 或点击发送</p>
      </div>`;

    function restoreState() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const state = JSON.parse(raw);
        const c = state.config || {};
        if (state.config) {
          if (c.url) $('url').value = c.url;
          if (c.apiKey) $('apiKey').value = c.apiKey;
          if (c.model) $('model').value = c.model;
          if (c.maxTokens) $('maxTokens').value = c.maxTokens;
          if (c.temperature) $('temperature').value = c.temperature;
          if (c.systemPrompt) $('systemPrompt').value = c.systemPrompt;
        }
        if (c.thinking) LLMCommon.applyThinking(c.thinking);
        if (state.conversationId) conversationId = String(state.conversationId);
        ensureConversationId();
        if (Array.isArray(state.conversation) && state.conversation.length) {
          conversation = state.conversation.filter(m => m.role === 'user' || m.role === 'assistant');
          messagesEl.innerHTML = '';
          conversation.forEach(m => addMessage(m.role, m.content));
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
      } catch (e) {
        // 数据损坏时忽略，回退到默认状态
      }
    }

    // 配置字段变更即保存（思考控件由 shared.js 自行触发 onEvent）
    ['url', 'apiKey', 'model', 'maxTokens', 'temperature', 'systemPrompt'].forEach(id => {
      $(id).addEventListener('input', saveState);
      $(id).addEventListener('change', saveState);
    });

    // 自动调整 textarea 高度
    userInput.addEventListener('input', function () {
      this.style.height = 'auto';
      this.style.height = Math.min(this.scrollHeight, 200) + 'px';
    });

    function escapeHtml(str) {
      return str.replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[m]);
    }

    // ========== URL 校验与友好错误提示 ==========
    // 只校验格式与协议；路径不做拦截——
    // base URL（如 https://api.xxx.com 或 .../v1）与完整端点均可，服务端会自动补全 /chat/completions
    function validateApiUrl(url) {
      let u;
      try { u = new URL(url); } catch { return 'URL 格式无效，应以 http:// 或 https:// 开头'; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'URL 协议不支持，仅支持 http:// 或 https://';
      return null;
    }

    // 将接口返回的 HTTP 错误转成可读提示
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
        404: '接口地址错误：确认 URL 完整且以 /chat/completions 结尾',
        405: '接口地址不正确（不支持该方法），请检查 URL',
        413: '请求体过大：请减少对话轮数或降低 maxTokens',
        429: '触发限流：请求过于频繁，请稍等片刻再试',
        500: '目标服务器内部错误（服务商侧问题，可稍后重试）',
        502: '目标服务器网关错误（服务商侧问题，可稍后重试）',
        503: '目标服务器暂不可用（可能维护中，可稍后重试）'
      };
      const tip = map[code] || `目标服务器返回错误（HTTP ${code}）`;
      return detail ? `${tip}\n详情：${detail}` : tip;
    }

    function simpleMarkdown(text) {
      // 转义 HTML
      let html = escapeHtml(text);

      // 先提取代码块到占位符，避免后续逐行处理破坏内部格式
      const codeBlocks = [];
      html = html.replace(/```([\s\S]*?)```/g, (m, code) => {
        codeBlocks.push(`<pre><code>${escapeHtml(code.trim())}</code></pre>`);
        return `\u0000CODE${codeBlocks.length - 1}\u0000`;
      });

      // 行内代码
      html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
      // 粗体
      html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

      // 逐行处理：连续的 - / * 列表合并为 <ul>，其余非空行包 <p>
      let inList = false;
      const lines = [];
      for (const rawLine of html.split('\n')) {
        const listMatch = rawLine.match(/^[ \t]*[-*][ \t]+(.+)$/);
        if (listMatch) {
          if (!inList) { lines.push('<ul>'); inList = true; }
          lines.push(`<li>${listMatch[1]}</li>`);
          continue;
        }
        if (inList) { lines.push('</ul>'); inList = false; }
        const t = rawLine.trim();
        if (!t) { lines.push(''); continue; }
        // 代码块占位符或已有块级标签的行不再包 <p>（<p> 不能嵌套 <pre>）
        if (t.includes('\u0000CODE') || /^<(?:pre|ul|ol|li)\b/.test(t)) { lines.push(t); continue; }
        lines.push(`<p>${t}</p>`);
      }
      if (inList) lines.push('</ul>');
      html = lines.join('\n');

      // 还原代码块
      html = html.replace(/\u0000CODE(\d+)\u0000/g, (m, i) => codeBlocks[+i]);
      return html;
    }

    // 消息渲染：assistant 消息用 .msg-body 纵排「思考过程 / 正文 / 本轮指标折叠框」
    function addMessage(role, content, isStreaming = false) {
      // system 消息只用于展示，不加入 conversation
      const msgEl = document.createElement('div');
      msgEl.className = `message ${role}`;

      const avatar = document.createElement('div');
      avatar.className = 'avatar';
      avatar.textContent = role === 'user' ? '我' : role === 'assistant' ? 'AI' : 'ℹ';

      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.innerHTML = role === 'user' ? escapeHtml(content) : simpleMarkdown(content) + (isStreaming ? '<span class="typing-cursor"></span>' : '');

      msgEl.appendChild(avatar);

      // 用户消息保持原结构：头像 + 气泡，直接并排
      if (role !== 'assistant') {
        msgEl.appendChild(bubble);
        messagesEl.appendChild(msgEl);
        messagesEl.scrollTop = messagesEl.scrollHeight;
        return { msgEl, bubble, reasoningEl: null, metrics: null };
      }

      const body = document.createElement('div');
      body.className = 'msg-body';

      // 推理模型的思考过程：默认折叠，只在模型真的返回 reasoning_content 时展示
      const reasoningEl = document.createElement('details');
      reasoningEl.className = 'bubble reasoning';
      reasoningEl.style.display = 'none';
      const sum = document.createElement('summary');
      sum.textContent = '🧠 思考过程';
      const pre = document.createElement('pre');
      pre.className = 'reasoning-text';
      reasoningEl.appendChild(sum);
      reasoningEl.appendChild(pre);
      body.appendChild(reasoningEl);

      body.appendChild(bubble);

      // 本轮测试数据：回复下方的可点击折叠框（流式期间摘要行实时刷新）
      const metricsEl = document.createElement('details');
      metricsEl.className = 'round-metrics';
      metricsEl.style.display = 'none';
      const mHead = document.createElement('summary');
      mHead.className = 'round-head';
      mHead.innerHTML = '<svg class="round-caret" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg><span class="rm-title">本轮测试数据</span>';
      const mQuick = document.createElement('span');
      mQuick.className = 'rm-quick';
      mHead.appendChild(mQuick);
      const mBody = document.createElement('div');
      mBody.className = 'round-body';
      metricsEl.appendChild(mHead);
      metricsEl.appendChild(mBody);
      body.appendChild(metricsEl);

      msgEl.appendChild(body);
      messagesEl.appendChild(msgEl);
      messagesEl.scrollTop = messagesEl.scrollHeight;

      return { msgEl, bubble, reasoningEl, metrics: { el: metricsEl, body: mBody, quick: mQuick } };
    }

    function updateReasoningBubble(reasoningEl, content, isStreaming) {
      if (!reasoningEl) return;
      reasoningEl.style.display = 'block';
      const pre = reasoningEl.querySelector('.reasoning-text');
      pre.textContent = content;
      if (isStreaming) reasoningEl.open = true;
    }

    function updateStreamingBubble(bubble, content) {
      bubble.innerHTML = simpleMarkdown(content) + '<span class="typing-cursor"></span>';
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function setLoading(isLoading) {
      sendBtn.disabled = isLoading;
      statusText.textContent = isLoading ? 'AI 正在思考...' : '就绪';
      userInput.disabled = isLoading;
    }

    // ===== 指标渲染：每轮挂在回复下方，顶部只累计会话平均值 =====
    // 服务端在流结束时回传 __metrics__；流式过程中的实时估算写在该轮自己的折叠框里
    const perfHistory = [];
    let liveTicker = null;

    function ms(v) { return v == null ? '-' : Math.round(v); }

    /** 按数值给出健康度配色：延迟越低越好、速度越高越好 */
    function latencyClass(v, good, ok) {
      if (v == null) return '';
      if (v < good) return 'perf-good';
      if (v < ok) return 'perf-warn';
      return 'perf-bad';
    }
    function speedClass(v) {
      if (!v) return '';
      if (v >= 50) return 'perf-good';
      if (v >= 20) return 'perf-warn';
      return 'perf-bad';
    }

    /** 速度展示值：不可信时只给保守下限（≥），不摆假高分 */
    function tpsDisplay(m) {
      const v = m && m.tokensPerSecond;
      if (!v) return '-';
      return (m.tpsBasis === 'floor' ? '≥' : '') + v;
    }
    function tpsClass(m) {
      if (!m) return '';
      return m.tpsReliable === false ? 'perf-bad' : speedClass(m.tokensPerSecond);
    }
    function tpsTip(m) {
      if (!m) return '';
      if (m.tpsReliable === false && m.tpsReason) return m.tpsReason;
      if (m.tpsNote) return m.tpsNote;
      return '输出 token 数 ÷（总耗时 − 首字延迟）';
    }

    function cell(value, unit, label, cls, tip) {
      return `<div class="perf-cell"${tip ? ` title="${escapeHtml(tip)}"` : ''}>
        <div class="v ${cls || ''}">${value}${unit ? `<span class="u">${unit}</span>` : ''}</div>
        <div class="k">${escapeHtml(label)}</div>
      </div>`;
    }

    /** 是否思考轮（含思考阶段且正文延迟更有意义） */
    function thinkingRound(m) {
      if (!m) return false;
      return m.reasoningTokens > 0 || (m.answerTtft != null && (m.ttft == null || m.answerTtft > m.ttft));
    }

    /** 体感首字延迟：思考轮取正文首字，普通轮取 TTFT */
    function headlineOf(m) {
      if (!m) return null;
      return thinkingRound(m) && m.answerTtft != null ? m.answerTtft : m.ttft;
    }

    /** 把一轮最终指标填充到该回复下方的折叠框，并刷新顶部会话平均 */
    function renderRoundMetrics(m, refs) {
      if (!m || !refs || !refs.el) return;
      const isThinking = thinkingRound(m);
      const headline = headlineOf(m);

      const cells = [];
      const cacheReported = m.cacheReported === true;
      const cacheRate = typeof m.cacheHitRate === 'number' ? Math.round(m.cacheHitRate * 1000) / 10 : null;
      const cacheValue = cacheReported ? (cacheRate == null ? '-' : cacheRate + '%') : '未上报';
      const cacheCls = cacheReported ? (m.cachedTokens > 0 ? 'perf-good' : 'perf-warn') : '';
      const prefixTokens = Number.isFinite(Number(m.prefixTokens)) ? Number(m.prefixTokens) : 0;
      const cacheMin = Number.isFinite(Number(m.cacheMinPrefixTokens)) ? Number(m.cacheMinPrefixTokens) : 1024;
      const belowCacheThreshold = prefixTokens > 0 && prefixTokens < cacheMin;
      cells.push(cell(ms(headline), 'ms',
        isThinking ? '首字延迟(正文)' : '首字延迟 (TTFT)',
        latencyClass(headline, 500, 1500),
        '从发出请求到收到第一个正文字符的时间'));
      cells.push(cell(ms(m.totalTime), 'ms', '完整耗时', '', '从发出请求到流结束的总耗时'));
      cells.push(cell(tpsDisplay(m), 't/s', '输出速度', tpsClass(m), tpsTip(m)));
      cells.push(cell(m.outputTokens || '-', '', '输出 Tokens',
        '', m.estimated ? '上游未返回 usage，此值按字符数估算' : '来自上游 usage 字段'));
      cells.push(cell(m.inputTokens || '-', '', '输入 Tokens', '', '来自上游 usage 字段'));
      cells.push(cell(cacheValue, '', '缓存命中', cacheCls,
        cacheReported
          ? `命中 ${m.cachedTokens || 0} tok / 输入 ${m.inputTokens || 0} tok；前缀约 ${prefixTokens} tok（阈值约 ${cacheMin} tok）`
          : '上游未返回缓存字段：中转站可能没透传 prompt_cache_hit_tokens / cached_tokens'));
      cells.push(cell(m.chunkCount || '-', '', '内容 Chunks', '', '本次返回的增量内容块数量'));

      if (isThinking) {
        cells.push(cell(ms(m.thinkingTtft), 'ms', '思考耗时', latencyClass(m.thinkingTtft, 2000, 8000),
          '从请求发出到第一个思考 token 到达'));
        cells.push(cell(m.reasoningTokens || '-', '', '思考 Tokens', '', 'reasoning_content 消耗的 token'));
      }

      cells.push(cell(ms(m.firstChunk), 'ms', '首 Chunk', '', '收到第一个 SSE 行的时间（可能内容为空）'));
      cells.push(cell(m.interChunkAvg == null ? '-' : m.interChunkAvg, 'ms', 'Chunk 平均间隔', '',
        '相邻增量块之间的时间均值，反映流式是否均匀'));
      cells.push(cell(m.interChunkMax == null ? '-' : m.interChunkMax, 'ms', '最大抖动', '',
        '相邻增量块之间最长的间隔'));
      refs.body.innerHTML = cells.join('');

      // 折叠态的摘要行
      refs.quick.innerHTML =
        `<span>首字 <b>${ms(headline)}ms</b></span>` +
        `<span${m.tpsReliable === false ? ` title="${escapeHtml(m.tpsReason || '速度不可信')}"` : ''}>速度 <b>${tpsDisplay(m)} t/s</b>${m.tpsReliable === false ? ' ⚠' : ''}</span>` +
        `<span>耗时 <b>${(m.totalTime / 1000).toFixed(2)}s</b></span>` +
        `<span>Tokens <b>${m.outputTokens || '-'}</b></span>` +
        (cacheReported
          ? `<span>缓存 <b>${m.cachedTokens || 0}</b>${cacheRate == null ? '' : ` (${cacheRate}%)`}</span>`
          : '<span style="color:var(--warning)">缓存未上报</span>') +
        (cacheReported && !m.cachedTokens && belowCacheThreshold
          ? `<span style="color:var(--warning)">前缀约 ${prefixTokens} tok &lt; ${cacheMin}</span>`
          : '') +
        (m.estimated ? '<span style="color:var(--warning)">⚠ 估算值</span>' : '');

      refs.el.style.display = 'block';
      refs.el.dataset.finalized = '1';

      // 本轮入册，顶部平均值随之刷新
      perfHistory.push(m);
      if (perfHistory.length > 60) perfHistory.shift();
      renderAverages();
    }

    /** 顶部「会话平均指标」：只展示平均值，明细在各条回复下方 */
    function renderAverages() {
      if (!perfHistory.length) return;
      perfPanel.classList.add('visible');

      const avg = (pick) => {
        const vals = perfHistory.map(pick).filter(v => typeof v === 'number' && v > 0);
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      };
      const avgHeadline = avg(headlineOf);
      const avgTotal = avg(m => m.totalTime);
      // 平均速度只算可信轮次：整段返回那几轮会把均值抬到几百
      const avgSpeed = (() => {
        const vals = perfHistory
          .filter(m => m.tpsReliable !== false)
          .map(m => m.tokensPerSecond)
          .filter(v => typeof v === 'number' && v > 0);
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      })();
      const unreliableSpeedRounds = perfHistory.filter(m => m.tpsReliable === false).length;
      const avgOut = avg(m => m.outputTokens);
      const avgIn = avg(m => m.inputTokens);
      const avgFirstChunk = avg(m => m.firstChunk);
      const avgThink = avg(m => m.thinkingTtft);
      const avgThinkTok = avg(m => m.reasoningTokens);
      const avgGap = avg(m => m.interChunkAvg);
      const avgJitter = avg(m => m.interChunkMax);
      const cacheRounds = perfHistory.filter(m => m.cacheReported);
      const cacheRateRounds = cacheRounds.filter(m => typeof m.cacheHitRate === 'number');
      const avgCacheRate = cacheRateRounds.length
        ? cacheRateRounds.reduce((sum, m) => sum + m.cacheHitRate, 0) / cacheRateRounds.length
        : null;
      const avgCached = cacheRounds.length
        ? cacheRounds.reduce((sum, m) => sum + (Number(m.cachedTokens) || 0), 0) / cacheRounds.length
        : null;
      const speedText = v => v == null ? '-' : Math.round(v * 10) / 10;
      const pctText = v => v == null ? '-' : Math.round(v * 1000) / 10 + '%';

      const cells = [];
      cells.push(cell(ms(avgHeadline), 'ms', '平均首字延迟', latencyClass(avgHeadline, 500, 1500)));
      cells.push(cell(ms(avgTotal), 'ms', '平均完整耗时', ''));
      cells.push(cell(speedText(avgSpeed), 't/s', '平均输出速度', speedClass(avgSpeed),
        unreliableSpeedRounds ? `已排除 ${unreliableSpeedRounds} 轮不可信速度（整段返回 / 超常识上限）` : ''));
      cells.push(cell(ms(avgOut), '', '平均输出 Tokens', ''));
      if (avgIn != null) cells.push(cell(ms(avgIn), '', '平均输入 Tokens', ''));
      if (avgCacheRate != null) {
        cells.push(cell(pctText(avgCacheRate), '', '平均缓存命中',
          avgCacheRate > 0 ? 'perf-good' : 'perf-warn'));
        cells.push(cell(ms(avgCached), '', '平均命中 Tokens', ''));
      }
      if (avgThink != null) cells.push(cell(ms(avgThink), 'ms', '平均思考耗时', latencyClass(avgThink, 2000, 8000)));
      if (avgThinkTok != null) cells.push(cell(ms(avgThinkTok), '', '平均思考 Tokens', ''));
      if (avgFirstChunk != null) cells.push(cell(ms(avgFirstChunk), 'ms', '平均首 Chunk', ''));
      if (avgGap != null) cells.push(cell(ms(avgGap), 'ms', '平均 Chunk 间隔', ''));
      if (avgJitter != null) cells.push(cell(ms(avgJitter), 'ms', '平均抖动峰值', ''));
      perfBody.innerHTML = cells.join('');

      perfQuick.innerHTML =
        `<span>平均首字 <b>${ms(avgHeadline)}ms</b></span>` +
        `<span>平均速度 <b>${speedText(avgSpeed)} t/s</b></span>` +
        `<span>平均耗时 <b>${ms(avgTotal)}ms</b></span>` +
        `<span>平均输出 <b>${ms(avgOut)} tok</b></span>` +
        (avgCacheRate == null ? '' : `<span>平均缓存 <b>${pctText(avgCacheRate)}</b></span>`);

      const est = perfHistory.filter(x => x.estimated).length;
      const cacheZero = cacheRounds.filter(x => !x.cachedTokens).length;
      const prefixRounds = perfHistory.filter(x => Number(x.prefixTokens) > 0);
      const avgPrefix = prefixRounds.length
        ? Math.round(prefixRounds.reduce((sum, x) => sum + Number(x.prefixTokens), 0) / prefixRounds.length)
        : null;
      const allCacheMiss = cacheZero === cacheRounds.length;
      perfFoot.innerHTML =
        `<span>本会话已测 <b style="color:var(--text-secondary)">${perfHistory.length}</b> 轮 · 均值随每轮实时累计</span>` +
        (cacheRounds.length
          ? `<span>缓存字段已上报 <b style="color:var(--text-secondary)">${cacheRounds.length}</b> 轮${cacheZero ? ` · ${cacheZero} 轮 0 命中` : ''}</span>`
            + (allCacheMiss
              ? (avgPrefix != null && avgPrefix < 1024
                  ? `<span style="color:var(--warning)">均为 0 命中：前缀约 ${avgPrefix} tok，低于建议的 1024 tok（且需跨轮稳定）</span>`
                  : '<span style="color:var(--warning)">均为 0 命中：前缀长度已够，检查中转站是否支持并透传缓存</span>')
              : '')
          : '<span style="color:var(--warning)">上游未透传缓存字段（部分中转站会丢弃 usage），无法判断是否命中</span>') +
        (est ? `<span style="color:var(--warning)">⚠ ${est} 轮上游未返回 usage，token 数为估算值</span>` : '');

      // 首次出现时自动展开，之后保持用户的折叠选择
      if (!perfPanel.dataset.touched) perfPanel.classList.add('open');
    }

    /** 流式过程中在该回复的折叠框里滚动显示实时估算（前端自测时间戳） */
    function startLiveMetrics(refs) {
      const t0 = performance.now();
      const LIVE_MAX_TPS = 500;   // 超出就不显示，等最终统计判定
      let chars = 0;
      let chunks = 0;
      let firstAt = null;
      liveTicker = setInterval(() => {
        const now = performance.now();
        if (!refs || !refs.el) return;
        if (refs.el.dataset.finalized === '1') return; // 最终指标已渲染，不再覆盖
        let speed = null;
        // 只有确实多块增量、且窗口够长时才估：单块整段返回会除出一个几千 t/s 的假值
        if (chars > 0 && firstAt != null && chunks >= 2) {
          const sec = (now - firstAt) / 1000;
          if (sec > 0.3) {
            const est = (chars / 1.5) / sec;
            if (est <= LIVE_MAX_TPS) speed = est;
          }
        }
        refs.el.style.display = 'block';
        refs.quick.innerHTML =
          `<span>${firstAt ? '首字 ' + ms(firstAt - t0) + 'ms' : '等待首字…'}</span>` +
          `<span>${speed == null ? '—' : '~' + speed.toFixed(1) + ' t/s'}</span>` +
          `<span>已收 ${chars} 字</span>`;
        refs.body.innerHTML =
          cell(firstAt ? ms(firstAt - t0) : null, 'ms', '首字延迟(实时)', latencyClass(firstAt ? firstAt - t0 : null, 500, 1500)) +
          cell(ms(now - t0), 'ms', '已耗时') +
          cell(speed == null ? '-' : speed.toFixed(1), 't/s', '输出速度(实时)', speedClass(speed)) +
          cell(chars, '', '已收字符');
      }, 150);
      return {
        addChars(n) {
          if (firstAt === null) firstAt = performance.now();
          chars += n;
          chunks++;
        },
        stop() { if (liveTicker) { clearInterval(liveTicker); liveTicker = null; } }
      };
    }

    async function sendMessage() {
      const content = userInput.value.trim();
      if (!content) return;

      const url = $('url').value.trim();
      const apiKey = $('apiKey').value.trim();
      const model = $('model').value.trim();
      const maxTokens = parseInt($('maxTokens').value) || 2048;
      const temperature = parseFloat($('temperature').value) ?? 0.7;
      const systemPrompt = $('systemPrompt').value.trim();
      const thinking = LLMCommon.readThinking();

      if (!url || !apiKey || !model) {
        alert('请填写 API URL、API Key 和 Model');
        return;
      }

      const urlErr = validateApiUrl(url);
      if (urlErr) {
        alert('URL 检查未通过：\n' + urlErr);
        return;
      }

      // 清空欢迎提示
      if (conversation.length === 0) messagesEl.innerHTML = '';

      // 添加用户消息
      addMessage('user', content);
      conversation.push({ role: 'user', content });
      saveState();

      // 构建 messages 数组（含 system prompt）
      const messages = [];
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      messages.push(...conversation);

      userInput.value = '';
      userInput.style.height = 'auto';
      userInput.focus();
      setLoading(true);

      // 创建空的 assistant 消息（含回复下方的本轮指标折叠框）
      let assistantContent = '';
      let reasoningContent = '';
      const { bubble, reasoningEl, metrics } = addMessage('assistant', '', true);

      abortController = new AbortController();
      const live = startLiveMetrics(metrics);

      try {
        const response = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, apiKey, model, messages, maxTokens, temperature, thinking, conversationId: ensureConversationId() }),
          signal: abortController.signal
        });

        // 非 2xx：读取错误信息并展示（缺参 400 / body 超限 413 / 服务器 5xx）
        if (!response.ok) {
          let errMsg = `HTTP ${response.status}`;
          try {
            const errJson = await response.json();
            if (errJson.error) errMsg = errJson.error;
          } catch { /* 响应体非 JSON，保留状态码信息 */ }
          // 静态预览服务对 /api/* 统一返回 403 Forbidden，属于使用方式错误
          if (response.status === 403 && /forbidden/i.test(errMsg)) {
            bubble.innerHTML = `<span style="color:var(--warning);white-space:pre-wrap">当前页面来自静态预览，没有后端接口。\n请先运行 <b>npm start</b>，再访问 <b>http://localhost:3210/chat.html</b></span>`;
            return;
          }
          bubble.innerHTML = `<span style="color:var(--danger);white-space:pre-wrap">请求失败：\n${escapeHtml(friendlyHttpError(errMsg))}</span>`;
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let streamErrorShown = false;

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

            try {
              const json = JSON.parse(data);
              if (json.error) {
                bubble.innerHTML = `<span style="color:var(--danger);white-space:pre-wrap">错误：\n${escapeHtml(friendlyHttpError(json.error))}</span>`;
                streamErrorShown = true;
                continue;
              }
              // 服务端在本轮流结束后追加的指标事件
              if (json.__metrics__) {
                // 本轮结束：停掉实时估算，改用服务端最终指标渲染
                live.stop();
                renderRoundMetrics(json.__metrics__, metrics);
                continue;
              }
              const delta = json.choices?.[0]?.delta;
              if (delta?.content) {
                assistantContent += delta.content;
                live.addChars(delta.content.length);
                updateStreamingBubble(bubble, assistantContent);
                // 思考已开始出正文，说明思考阶段结束
                if (reasoningContent && reasoningEl) {
                  reasoningEl.open = false;
                  statusText.textContent = 'AI 正在输出...';
                }
              } else if (delta?.reasoning_content || delta?.reasoning || delta?.thinking) {
                // 推理模型的思考内容：实时展示，便于对比不同思考强度
                reasoningContent += delta.reasoning_content || delta.reasoning || delta.thinking || '';
                updateReasoningBubble(reasoningEl, reasoningContent, true);
                statusText.textContent = 'AI 正在思考...';
              }
            } catch {
              // 忽略解析失败的行
            }
          }
        }

        // 流中已报错时不覆盖错误提示
        if (streamErrorShown) return;

        // 上游 200 但没吐出任何内容时给出提示，而不是留一个空白气泡
        if (!assistantContent) {
          bubble.innerHTML = `<span style="color:var(--warning);white-space:pre-wrap">上游未返回任何内容：请检查模型名称是否正确、该 Key 是否有权限访问此模型，或用「速度测试」页查看上游原始响应。</span>`;
          return;
        }

        // 最终渲染（去掉光标）
        bubble.innerHTML = simpleMarkdown(assistantContent);
        conversation.push({ role: 'assistant', content: assistantContent });
        saveState();

        // 首次成功对话后开放「保存为渠道」
        if (!chatConfigConfirmed) {
          chatConfigConfirmed = true;
          common.markPassed('对话成功，可存为渠道供下次直接测试');
        }

      } catch (err) {
        if (err.name === 'AbortError') {
          bubble.innerHTML = `<span style="color:var(--text-muted)">已取消</span>`;
        } else {
          // 浏览器 fetch 层失败（network error 等），通常是页面没走本服务端口
          const raw = String(err.message || '');
          const netFail = /fetch failed|network error|networkerror|failed to fetch|load failed|net::/i.test(raw);
          const hint = netFail
            ? '无法连接到后端服务：请确认已运行 <b>npm start</b>，并通过 <b>http://localhost:3210/chat.html</b> 访问本页面（静态预览地址没有接口）'
            : raw;
          bubble.innerHTML = `<span style="color:var(--danger);white-space:pre-wrap">请求失败：${escapeHtml(hint)}</span>`;
        }
      } finally {
        live.stop();
        // 出错/取消/空回复时收起本轮折叠框，避免留下「实时估算」的残留数字
        if (metrics && metrics.el && !metrics.el.dataset.finalized) {
          metrics.el.style.display = 'none';
        }
        setLoading(false);
        abortController = null;
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    }

    sendBtn.addEventListener('click', sendMessage);
    userInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.ctrlKey) {
        e.preventDefault();
        sendMessage();
      }
    });

    // 新建聊天 / 清空对话：清除当前对话记录并同步本地存储
    function clearConversation(confirmMsg) {
      if (conversation.length > 0 && !confirm(confirmMsg)) return;
      conversation = [];
      conversationId = '';
      ensureConversationId();
      messagesEl.innerHTML = EMPTY_STATE_HTML;
      saveState();
      userInput.focus();
    }

    $('newChat').addEventListener('click', () => clearConversation('新建聊天将清除当前对话记录，确定继续？'));
    $('clearChat').addEventListener('click', () => clearConversation('确定要清空当前对话吗？'));

    // 配置侧栏折叠：默认桌面展开、窄屏收起，点「配置」切换
    (function setupSidebarToggle() {
      const app = document.querySelector('.app');
      const toggle = $('sideToggle');
      if (!app || !toggle) return;
      if (window.matchMedia && window.matchMedia('(max-width: 900px)').matches) {
        app.classList.add('side-collapsed');
      }
      toggle.addEventListener('click', () => {
        app.classList.toggle('side-collapsed');
      });
    })();

    // 页面加载时恢复上次的配置与对话
    // 渠道管理 + 思考控制（两页共用 shared.js）
    // 顺序：注入控件 → 恢复本地配置/对话 → 自动套用上次渠道（渠道优先级最高）
    const common = LLMCommon.init('chat', {
      restore: () => {
        ['url', 'apiKey', 'model', 'maxTokens', 'temperature', 'systemPrompt'].forEach(id => {
          $(id).addEventListener('input', saveState);
          $(id).addEventListener('change', saveState);
        });
        restoreState();
      },
      onEvent: (type) => {
        if (type === 'config' || type === 'saved' || type === 'changed') saveState();
      }
    });

    // 探测后端服务是否在线：用于区分本服务页面与静态预览（预览地址没有 /api/health）
    fetch('/api/health', { method: 'GET', cache: 'no-store' })
      .then(r => { if (!r.ok) throw new Error('not ok'); })
      .catch(() => { const b = $('connBanner'); if (b) b.style.display = 'block'; });
