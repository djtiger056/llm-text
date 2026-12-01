/* 工具调用探测页逻辑：从 tools.html 内联脚本抽出，保持原有全局作用域（无 IIFE / 非 module） */
    'use strict';

    const $ = (id) => document.getElementById(id);

    // 后端 /api/tool-probes 拿不到时的兜底清单（保证旧进程下页面仍可用）
    const FALLBACK_PROBES = [
      { id: 'tools_basic', label: 'tools 基础', format: 'OpenAI tools', desc: '只下发 tools 数组', advanced: false, defaultOn: true },
      { id: 'tool_choice_auto', label: 'tool_choice: auto', format: 'tools + tool_choice', desc: '显式 auto', advanced: false, defaultOn: true },
      { id: 'tool_choice_required', label: 'tool_choice: required', format: 'tools + tool_choice=required', desc: '强制调用', advanced: false, defaultOn: true },
      { id: 'tool_choice_named', label: 'tool_choice: 指定函数', format: 'tool_choice 对象形态', desc: '对象形态', advanced: false, defaultOn: true },
      { id: 'parallel', label: '并行调用', format: 'parallel_tool_calls', desc: '期望 2 个调用', advanced: false, defaultOn: true },
      { id: 'stream_delta', label: '流式增量', format: 'stream + delta.tool_calls', desc: '分片拼接', advanced: false, defaultOn: true },
      { id: 'legacy_functions', label: '旧版 functions', format: 'functions + function_call', desc: '2023 版格式', advanced: false, defaultOn: true },
      { id: 'roundtrip', label: '工具结果回填', format: 'role:tool 回填', desc: '两轮验证', advanced: false, defaultOn: true },
      { id: 'thinking_tools', label: '思考 + 工具', format: 'thinking + tools', desc: '思考模式下是否保留工具', advanced: true, defaultOn: false },
      { id: 'responses_api', label: 'Responses API', format: '/responses', desc: 'OpenAI 新端点', advanced: true, defaultOn: false },
      { id: 'anthropic_native', label: 'Anthropic Messages', format: '/messages + input_schema', desc: 'Claude 原生格式', advanced: true, defaultOn: false }
    ];

    const state = {
      probes: FALLBACK_PROBES,
      selected: new Set(FALLBACK_PROBES.filter((p) => p.defaultOn).map((p) => p.id)),
      cards: [],
      running: false,
      controller: null,
      seq: 0
    };

    let common = null;

    /* ---------------- 工具函数 ---------------- */
    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      ));
    }

    function truncate(s, n) {
      const t = String(s == null ? '' : s);
      return t.length > n ? t.slice(0, n) + '…' : t;
    }

    function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

    const STATUS_TEXT = {
      pass: '通过', partial: '待确认', reject: '被拒绝', error: '出错', skipped: '跳过', running: '探测中'
    };

    function badge(status, extra) {
      const cls = STATUS_TEXT[status] ? status : 'skipped';
      return '<span class="badge ' + cls + '">' + esc(STATUS_TEXT[status] || status) + (extra ? ' ' + esc(extra) : '') + '</span>';
    }

    /** 渠道级结论徽章：直接用「支持 / 待确认 / 不支持」，不叠「通过」二字 */
    function levelBadge(level) {
      if (level === 'yes') return '<span class="badge pass">支持</span>';
      if (level === 'maybe') return '<span class="badge partial">待确认</span>';
      return '<span class="badge reject">不支持</span>';
    }

    /** 探测多在百毫秒级，0.0s 看不出差别，小于 1 秒直接给毫秒 */
    function fmtMs(ms) {
      if (!ms) return '—';
      return ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(1) + 's';
    }

    /* ---------------- 探测项选择 ---------------- */
    function renderProbePicker() {
      const box = $('probePicker');
      const core = state.probes.filter((p) => !p.advanced);
      const adv = state.probes.filter((p) => p.advanced);
      const chip = (p) => (
        '<label class="probe-chip' + (state.selected.has(p.id) ? ' on' : '') + '" title="' + esc(p.desc || '') + '">' +
        '<input type="checkbox" data-pid="' + esc(p.id) + '"' + (state.selected.has(p.id) ? ' checked' : '') + '>' +
        '<span>' + esc(p.label) + '</span>' +
        '<span class="pc-fmt">' + esc(p.format || '') + '</span>' +
        '</label>'
      );
      box.innerHTML =
        '<div class="pp-head">' +
        '<span class="sc-label">探测项（已选 ' + state.selected.size + ' / ' + state.probes.length + '）</span>' +
        '<span class="pp-actions">' +
        '<button class="sc-btn" id="ppCore">选核心</button>' +
        '<button class="sc-btn" id="ppAll">全选</button>' +
        '<button class="sc-btn" id="ppNone">清空</button>' +
        '</span>' +
        '</div>' +
        '<div class="pp-group">' + core.map(chip).join('') + '</div>' +
        (adv.length ? '<div class="pp-group">' + adv.map(chip).join('') + '</div>' : '');

      box.querySelectorAll('input[data-pid]').forEach((el) => {
        el.addEventListener('change', () => {
          if (el.checked) state.selected.add(el.dataset.pid);
          else state.selected.delete(el.dataset.pid);
          renderProbePicker();
        });
      });
      if ($('ppCore')) $('ppCore').addEventListener('click', () => {
        state.selected = new Set(state.probes.filter((p) => p.defaultOn).map((p) => p.id));
        renderProbePicker();
      });
      if ($('ppAll')) $('ppAll').addEventListener('click', () => {
        state.selected = new Set(state.probes.map((p) => p.id));
        renderProbePicker();
      });
      if ($('ppNone')) $('ppNone').addEventListener('click', () => {
        state.selected = new Set();
        renderProbePicker();
      });
    }

    async function loadProbes() {
      try {
        const res = await fetch('/api/tool-probes');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        if (Array.isArray(data.probes) && data.probes.length) {
          state.probes = data.probes;
          state.selected = new Set(data.probes.filter((p) => p.defaultOn).map((p) => p.id));
        }
      } catch (e) {
        // 服务端是旧进程：保留兜底清单，并在顶部提示重启
        $('connBanner').style.display = 'block';
      }
      renderProbePicker();
    }

    /* ---------------- 批量目标 ---------------- */
    function readTargets() {
      // 渠道读写挂在全局 LLMCommon 上，init() 返回的实例只带页面级方法
      const list = (typeof LLMCommon !== 'undefined' ? LLMCommon.readChannels() : []) || [];
      return list.map((c) => ({ id: c.id, name: c.name, url: c.url, apiKey: c.apiKey || '', model: c.model }));
    }

    function renderTargets() {
      const wrap = $('targetsCard');
      const box = $('targetsList');
      const list = readTargets();
      if (!list.length) {
        wrap.style.display = 'none';
        return;
      }
      wrap.style.display = '';
      box.innerHTML = list.map((c, i) => (
        '<label class="target-item on" title="' + esc(c.url) + '">' +
        '<input type="checkbox" data-tid="' + esc(c.id) + '" checked>' +
        '<span>' + esc(c.name) + '</span>' +
        '<span class="ti-model">' + esc(c.model) + '</span>' +
        '</label>'
      )).join('');
      box.querySelectorAll('input[data-tid]').forEach((el) => {
        el.addEventListener('change', () => {
          el.parentElement.classList.toggle('on', el.checked);
          syncRunAll();
        });
      });
      syncRunAll();
    }

    function selectedTargets() {
      const list = readTargets();
      const box = $('targetsList');
      if (!box) return list;
      const ids = new Set(
        [...box.querySelectorAll('input[data-tid]')].filter((el) => el.checked).map((el) => el.dataset.tid)
      );
      return list.filter((c) => ids.has(c.id));
    }

    function syncRunAll() {
      const n = selectedTargets().length;
      const btn = $('runAllBtn');
      btn.textContent = '⧉ 探测全部渠道' + (n ? ' (' + n + ')' : '');
      btn.disabled = state.running || n === 0;
    }

    /* ---------------- 结果卡渲染 ---------------- */
    function capabilityRow(caps) {
      if (!caps) return '';
      return Object.values(caps).map((c) => {
        const mark = c.state === 'pass' ? '✓' : c.state === 'partial' ? '~' : c.state === 'fail' ? '✗' : '·';
        return '<span class="cap-chip ' + esc(c.state) + '" title="' + esc(c.verdict || '') + '">' +
          esc(c.label) + ' ' + mark + '</span>';
      }).join('');
    }

    function toolCallHtml(r) {
      if (!r.toolCalls || !r.toolCalls.length) return '';
      return r.toolCalls.map((c) => (
        '<div class="call-item">' +
        '<b>' + esc(c.name || '(匿名)') + '</b>(' + esc(truncate(c.arguments, 120)) + ')' +
        (c.argsValid ? '' : ' <span class="call-bad">arguments 非法</span>') +
        (c.argsValid && !c.argsMatched ? ' <span class="call-bad">缺少 city</span>' : '') +
        '</div>'
      )).join('');
    }

    function detailHtml(r) {
      const blocks = [];
      blocks.push(
        '<div class="detail-block"><div class="detail-title">判定</div>' +
        '<div class="detail-pre">' + esc(r.verdict || '') + '</div></div>'
      );
      if (r.error) {
        blocks.push('<div class="detail-block"><div class="detail-title">上游错误</div><div class="detail-pre">' + esc(r.error) + '</div></div>');
      }
      const calls = toolCallHtml(r);
      if (calls) {
        blocks.push('<div class="detail-block"><div class="detail-title">解析到的工具调用</div>' + calls + '</div>');
      }
      if (r.notes && r.notes.length) {
        blocks.push(
          '<div class="detail-block"><div class="detail-title">备注</div><ul class="detail-list">' +
          r.notes.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul></div>'
        );
      }
      if (r.requestPreview) {
        blocks.push('<div class="detail-block"><div class="detail-title">实际请求</div><div class="detail-pre">' + esc(r.requestPreview) + '</div></div>');
      }
      if (r.responseSnippet) {
        blocks.push('<div class="detail-block"><div class="detail-title">响应片段</div><div class="detail-pre">' + esc(r.responseSnippet) + '</div></div>');
      }
      return blocks.join('');
    }

    function cardHtml(rec) {
      const done = !rec.running && rec.summary;
      const level = rec.summary && rec.summary.conclusion ? rec.summary.conclusion.level : '';
      const headBadge = rec.running
        ? badge('running', ' ' + rec.results.length + '/' + (rec.probeCount || '?'))
        : rec.error
          ? badge('error')
          : levelBadge(level);

      const rows = rec.results.map((r) => {
        const open = rec.expanded && rec.expanded.has(r.id);
        const sum = r.toolCalls && r.toolCalls.length
          ? r.toolCalls.map((c) => c.name + '(' + truncate(c.arguments, 60) + ')').join(' · ')
          : (r.verdict || '');
        return (
          '<tr class="probe-row' + (open ? ' open' : '') + '" data-pid="' + esc(r.id) + '">' +
          '<td><div class="p-label">' + esc(r.label) + '</div><div class="p-fmt">' + esc(r.format) + '</div></td>' +
          '<td>' + badge(r.status) + '</td>' +
          '<td class="p-num">' + (r.httpStatus == null ? '—' : esc(r.httpStatus)) + '</td>' +
          '<td class="p-num">' + fmtMs(r.elapsed) + '</td>' +
          '<td class="p-sum">' + esc(truncate(sum, 110)) + '</td>' +
          '<td class="p-chev">›</td>' +
          '</tr>' +
          '<tr class="probe-detail"' + (open ? '' : ' hidden') + ' data-did="' + esc(r.id) + '">' +
          '<td colspan="6">' + detailHtml(r) + '</td></tr>'
        );
      }).join('');

      const verdictText = rec.error
        ? rec.error
        : rec.summary && rec.summary.conclusion
          ? rec.summary.conclusion.text
          : rec.running
            ? '正在逐项探测，结果会实时出现在下表…'
            : '';

      return (
        '<div class="result-card" data-key="' + esc(rec.key) + '">' +
        '<div class="rc-head">' +
        '<div class="rc-title">' +
        '<div class="rc-name">' + esc(rec.name || '未命名渠道') + '</div>' +
        '<div class="rc-sub">' + esc(rec.model) + (rec.endpoint ? ' · ' + esc(rec.endpoint) : '') + '</div>' +
        '</div>' +
        '<div class="rc-right">' +
        (rec.summary && rec.summary.elapsed ? '<span class="rc-elapsed">' + fmtMs(rec.summary.elapsed) + '</span>' : '') +
        headBadge +
        '</div></div>' +
        (verdictText ? '<div class="verdict-line' + (rec.error ? ' err' : '') + '">' + esc(verdictText) + '</div>' : '') +
        (rec.summary && rec.summary.capabilities ? '<div class="cap-row">' + capabilityRow(rec.summary.capabilities) + '</div>' : '') +
        (rec.results.length
          ? '<table class="probe-table"><thead><tr>' +
            '<th>探测项</th><th>结论</th><th>HTTP</th><th>耗时</th><th>返回</th><th></th>' +
            '</tr></thead><tbody>' + rows + '</tbody></table>'
          : '') +
        '</div>'
      );
    }

    function renderCard(rec) {
      const old = document.querySelector('.result-card[data-key="' + rec.key + '"]');
      if (old) {
        const tmp = document.createElement('div');
        tmp.innerHTML = cardHtml(rec);
        const fresh = tmp.firstElementChild;
        old.replaceWith(fresh);
        bindCard(fresh, rec);
        return;
      }
      const box = $('results');
      const hint = box.querySelector('.empty-hint');
      if (hint) hint.remove();
      const tmp = document.createElement('div');
      tmp.innerHTML = cardHtml(rec);
      const fresh = tmp.firstElementChild;
      box.appendChild(fresh);
      bindCard(fresh, rec);
    }

    function bindCard(el, rec) {
      el.querySelectorAll('tr.probe-row').forEach((row) => {
        row.addEventListener('click', () => {
          const pid = row.dataset.pid;
          const detail = el.querySelector('tr.probe-detail[data-did="' + pid + '"]');
          if (!detail) return;
          const open = detail.hasAttribute('hidden');
          if (open) detail.removeAttribute('hidden');
          else detail.setAttribute('hidden', '');
          row.classList.toggle('open', open);
          if (!rec.expanded) rec.expanded = new Set();
          if (open) rec.expanded.add(pid);
          else rec.expanded.delete(pid);
        });
      });
      updateSummary();
    }

    function renderAll() {
      const box = $('results');
      box.innerHTML = '';
      if (!state.cards.length) {
        box.innerHTML = '<div class="empty-hint">还没有探测结果。<br>填好 API 地址 / Key / 模型，点「探测当前渠道」即可逐项跑完核心探测。<br>' +
          '<button class="btn btn-primary" type="button" data-action="run">▶ 探测当前渠道</button></div>';
        updateSummary();
        return;
      }
      state.cards.forEach((rec) => renderCard(rec));
    }

    function updateButtons() {
      const has = state.cards.length > 0;
      $('exportBtn').disabled = state.running || !has;
      $('copyBtn').disabled = state.running || !has;
      $('runBtn').disabled = state.running;
      $('cancelBtn').style.display = state.running ? '' : 'none';
      syncRunAll();
      updateSummary();
    }

    /* ---------------- 本轮摘要条 ---------------- */
    function updateSummary() {
      let pass = 0;
      let partial = 0;
      let fail = 0;
      let elapsed = 0;
      for (const c of state.cards) {
        for (const r of (c.results || [])) {
          if (r.status === 'pass') pass += 1;
          else if (r.status === 'partial') partial += 1;
          else if (r.status === 'reject' || r.status === 'error') fail += 1;
        }
        if (c.summary && c.summary.elapsed) elapsed += c.summary.elapsed;
      }
      const set = (id, val, cls) => {
        const el = $(id);
        if (!el) return;
        el.textContent = val;
        el.classList.remove('ok', 'warn', 'bad');
        if (cls) el.classList.add(cls);
      };
      set('sumChannels', String(state.cards.length));
      set('sumPass', String(pass), pass ? 'ok' : '');
      set('sumPartial', String(partial), partial ? 'warn' : '');
      set('sumFail', String(fail), fail ? 'bad' : '');
      set('sumElapsed', state.cards.length ? fmtMs(elapsed) : '—');
    }

    function setStatus(text) { $('runStatus').textContent = text || ''; }

    /* ---------------- 核心：跑一个渠道 ---------------- */
    async function runOne(target) {
      const rec = {
        key: 'c' + (++state.seq) + '-' + Date.now().toString(36),
        name: target.name,
        model: target.model,
        url: target.url,
        endpoint: '',
        probeCount: state.selected.size,
        results: [],
        summary: null,
        error: '',
        running: true,
        expanded: new Set()
      };
      state.cards.push(rec);
      renderCard(rec);
      updateButtons();

      const payload = {
        url: target.url,
        apiKey: target.apiKey,
        model: target.model,
        probes: [...state.selected],
        timeoutSec: Number($('timeoutSec').value) || 60,
        maxTokens: Number($('maxTokens').value) || 1024,
        thinking: (typeof LLMCommon !== 'undefined' ? LLMCommon.readThinking() : null)
      };

      let resp;
      try {
        resp = await fetch('/api/tool-test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: state.controller ? state.controller.signal : undefined
        });
      } catch (err) {
        rec.running = false;
        rec.error = err.name === 'AbortError' ? '已停止' : ('请求失败：' + err.message);
        renderCard(rec);
        return rec;
      }

      if (!resp.ok) {
        let msg = 'HTTP ' + resp.status;
        try {
          const j = await resp.json();
          if (j && j.error) msg = j.error;
        } catch (e) { /* 非 JSON 错误体，保留状态码 */ }
        rec.running = false;
        rec.error = msg;
        renderCard(rec);
        return rec;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let evt;
            try { evt = JSON.parse(line); } catch (e) { continue; }

            if (evt.type === 'start') {
              rec.endpoint = evt.endpoint || '';
              rec.probeCount = evt.probeCount || rec.probeCount;
              renderCard(rec);
            } else if (evt.type === 'probe' && evt.result) {
              rec.results.push(evt.result);
              renderCard(rec);
            } else if (evt.type === 'summary') {
              rec.summary = {
                capabilities: evt.capabilities,
                conclusion: evt.conclusion,
                elapsed: evt.elapsed
              };
              renderCard(rec);
            } else if (evt.type === 'error') {
              rec.error = evt.error || '探测过程中出错';
              renderCard(rec);
            }
          }
        }
      } catch (err) {
        rec.error = err.name === 'AbortError' ? '已停止' : ('读取结果失败：' + err.message);
      }

      rec.running = false;
      renderCard(rec);
      return rec;
    }

    /* ---------------- 入口 ---------------- */
    function validate() {
      const url = $('apiUrl').value.trim();
      const key = $('apiKey').value.trim();
      const model = $('modelName').value.trim();
      if (!url || !key || !model) {
        if (common) common.toast('请先填写 API 地址、API Key 与模型名称', 'err');
        return null;
      }
      if (!state.selected.size) {
        if (common) common.toast('至少选一个探测项', 'err');
        return null;
      }
      return { name: (common && common.readConfig('tools').name) || url, url, apiKey: key, model };
    }

    async function startSingle() {
      const t = validate();
      if (!t) return;
      state.cards = [];
      renderAll();
      state.running = true;
      state.controller = new AbortController();
      updateButtons();
      setStatus('探测中…');
      const rec = await runOne(t);
      state.running = false;
      updateButtons();
      setStatus(rec.error ? '完成（有错误）' : '完成');
      // 这里刻意不弹「保存为渠道」浮层：结果表已占半屏，浮层会挡住右侧的返回列。
      // 想存渠道直接用顶部渠道条的「+ 保存当前」。
      if (!rec.error && common && rec.summary && rec.summary.conclusion) {
        common.toast('探测完成：' + rec.summary.conclusion.text, rec.summary.conclusion.level === 'yes' ? 'ok' : '');
      }
    }

    async function startAll() {
      const targets = selectedTargets();
      if (!targets.length) {
        if (common) common.toast('没有选中任何渠道', 'err');
        return;
      }
      state.cards = [];
      renderAll();
      state.running = true;
      state.controller = new AbortController();
      updateButtons();

      for (let i = 0; i < targets.length; i++) {
        if (!state.running) break;
        const t = targets[i];
        setStatus('正在探测 ' + (i + 1) + '/' + targets.length + '：' + t.name);
        // 渠道里没存 Key 时，用表单里的 Key 兜底（老数据常见）
        const apiKey = t.apiKey || $('apiKey').value.trim();
        await runOne({ ...t, apiKey });
        if (i < targets.length - 1) await sleep(300);
      }

      state.running = false;
      updateButtons();
      setStatus('全部完成');
    }

    /* ---------------- 导出 ---------------- */
    function buildReport() {
      return state.cards.map((c) => ({
        name: c.name,
        model: c.model,
        url: c.url,
        endpoint: c.endpoint,
        conclusion: c.summary ? c.summary.conclusion : null,
        capabilities: c.summary ? c.summary.capabilities : null,
        error: c.error || null,
        probes: c.results
      }));
    }

    function exportJson() {
      const data = { exportedAt: new Date().toISOString(), items: buildReport() };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'tool-probe-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      if (common) common.toast('已导出 JSON', 'ok');
    }

    function copyReport() {
      const lines = [];
      for (const c of state.cards) {
        lines.push('## ' + (c.name || '未命名') + '  ·  ' + c.model);
        if (c.summary && c.summary.conclusion) lines.push('结论：' + c.summary.conclusion.text);
        if (c.error) lines.push('错误：' + c.error);
        lines.push('');
        lines.push('| 探测项 | 格式 | 结论 | HTTP | 耗时 | 说明 |');
        lines.push('| --- | --- | --- | --- | --- | --- |');
        for (const r of c.results) {
          lines.push('| ' + r.label + ' | ' + r.format + ' | ' + (STATUS_TEXT[r.status] || r.status) +
            ' | ' + (r.httpStatus == null ? '—' : r.httpStatus) +
            ' | ' + fmtMs(r.elapsed) +
            ' | ' + String(r.verdict || '').replace(/\|/g, '\\|') + ' |');
        }
        lines.push('');
      }
      const text = lines.join('\n');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(
          () => common && common.toast('报告已复制到剪贴板', 'ok'),
          () => common && common.toast('复制失败，请手动选择', 'err')
        );
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        if (common) common.toast('报告已复制', 'ok');
      }
    }

    /* ---------------- 初始化 ---------------- */
    function boot() {
      if (typeof LLMCommon === 'undefined') {
        $('connBanner').style.display = 'block';
        return;
      }
      common = LLMCommon.init('tools', {
        onEvent: (type) => {
          if (type === 'changed' || type === 'saved') renderTargets();
        }
      });

      renderTargets();
      renderProbePicker();
      loadProbes();

      $('runBtn').addEventListener('click', startSingle);
      $('runAllBtn').addEventListener('click', startAll);
      // 空状态里的主操作按钮（结果区会整体重绘，用事件委托接住）
      $('results').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="run"]');
        if (btn && !state.running) startSingle();
      });
      $('cancelBtn').addEventListener('click', () => {
        state.running = false;
        if (state.controller) state.controller.abort();
        setStatus('已停止');
        updateButtons();
      });
      $('exportBtn').addEventListener('click', exportJson);
      $('copyBtn').addEventListener('click', copyReport);
      $('clearBtn').addEventListener('click', () => {
        state.cards = [];
        renderAll();
        updateButtons();
        setStatus('');
      });
      $('targetsAll').addEventListener('click', () => {
        $('targetsList').querySelectorAll('input[data-tid]').forEach((el) => {
          el.checked = true;
          el.parentElement.classList.add('on');
        });
        syncRunAll();
      });
      $('targetsNone').addEventListener('click', () => {
        $('targetsList').querySelectorAll('input[data-tid]').forEach((el) => {
          el.checked = false;
          el.parentElement.classList.remove('on');
        });
        syncRunAll();
      });
      $('targetsCore').addEventListener('click', () => {
        state.selected = new Set(state.probes.filter((p) => p.defaultOn).map((p) => p.id));
        renderProbePicker();
      });

      updateButtons();
    }

    boot();
