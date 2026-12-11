/* 渠道管理：资产与处置工作台。从 monitor.html 内联脚本抽出，逻辑与接口保持不变。 */
  const $ = (id) => document.getElementById(id);
  /* token 来源：URL 显式携带 > 上次记住的。这样从测速页的导航直接进来也能用，不用每次贴 token */
  const TOKEN = new URLSearchParams(location.search).get('token') || (() => {
    try { return localStorage.getItem('llm-monitor-token-v1') || ''; } catch { return ''; }
  })();
  const API = '/api/monitor';

  /* 本端浏览器缓存；跨端口的测速渠道通过 /api/channels 读取。 */
  const SPEED_KEY = 'llm-channels-v1';
  const TOKEN_KEY = 'llm-monitor-token-v1';

  if (TOKEN) {
    try { localStorage.setItem(TOKEN_KEY, TOKEN); } catch { /* 隐私模式忽略 */ }
  }
  if (location.protocol === 'file:') $('fileWarn').hidden = false;

  /* 从哪来回哪去：referrer 同源时优先用它，其次 ?back= 指定的站内路径，最后才是根路径。
     这样即使服务挂在子路径下（/llm/monitor.html），返回也不会掉到站点根。 */
  (function fixBackLink() {
    const link = $('backLink');
    if (!link) return;
    const q = new URLSearchParams(location.search);
    const back = q.get('back');
    if (back && /^\/(?![\\/\\\\])/.test(back)) {
      link.href = back.replace(/^\/(?=[?#]|$)/, '/index.html');
      link.textContent = '← 返回测速';
      return;
    }
    try {
      const ref = document.referrer ? new URL(document.referrer) : null;
      if (!ref || ref.origin !== location.origin) return;
      if (/\/(monitor|wall)\.html$/.test(ref.pathname)) return; // 监控内部互跳不算来路
      link.href = (ref.pathname === '/' ? '/index.html' : ref.pathname) + ref.search;
      link.textContent = /^\/(index\.html)?$/.test(ref.pathname) ? '← 返回测速' : '← 返回上一页';
    } catch { /* referrer 不可解析时保持默认根路径 */ }
  })();

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ago = (ts) => {
    if (!ts) return '—';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's 前';
    if (s < 3600) return Math.round(s / 60) + 'm 前';
    return Math.round(s / 3600) + 'h 前';
  };
  const timeText = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return d.getMonth() + 1 + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  };
  const stateCls = (s) => s === 'up' ? 'ok' : (s === 'degraded' ? 'warn' : (s === 'down' ? 'bad' : 'mute'));
  const fullTime = (ts) => {
    if (!ts) return '—';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };
  const fmtBytes = (n) => {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1073741824) return (v / 1048576).toFixed(1) + ' MB';
    return (v / 1073741824).toFixed(2) + ' GB';
  };

  /* ---------- 探测结果渲染：接口有驼峰 / 下划线两种返回，这里统一 ---------- */
  function normalizeProbe(r) {
    r = r || {};
    const pick = (a, b) => (r[a] !== undefined && r[a] !== null ? r[a] : r[b]);
    return {
      ts: r.ts || null,
      level: r.level || '',
      state: r.state || 'unknown',
      http: pick('http_status', 'httpStatus'),
      ttft: pick('ttft_ms', 'ttft'),
      total: pick('total_ms', 'total'),
      tokensOut: pick('tokens_out', 'tokensOut'),
      errorKind: pick('error_kind', 'errorKind'),
      errorLabel: r.errorLabel || '',
      errorMsg: pick('error_msg', 'errorMsg'),
      sample: r.sample || '',
      raw: r.raw || ''
    };
  }

  function rawBlock(raw, open) {
    if (!raw) return '<div class="raw-empty">上游没有返回内容（连接层失败，或已关闭「保存原始返回」）</div>';
    return '<details class="raw-box"' + (open ? ' open' : '') + '>' +
      '<summary>原始返回 · ' + raw.length + ' 字符</summary>' +
      '<pre class="raw-pre">' + esc(raw) + '</pre></details>';
  }

  function probeHtml(r, openRaw) {
    const p = normalizeProbe(r);
    return '<div class="probe-lines">' + [
      'level=' + (p.level || '—') + '  state=' + (p.state || '—') + '  http=' + (p.http ?? '—'),
      'ttft=' + (p.ttft ?? '—') + 'ms  total=' + (p.total ?? '—') + 'ms  tokens=' + (p.tokensOut ?? '—'),
      p.errorKind ? ('error=' + p.errorKind + (p.errorLabel ? ' (' + p.errorLabel + ')' : '') + (p.errorMsg ? '  ' + p.errorMsg : '')) : ''
    ].filter(Boolean).map(esc).join('<br>') + '</div>' +
      (p.sample ? '<div class="hist-sample">sample：' + esc(p.sample) + '</div>' : '') +
      rawBlock(p.raw, openRaw);
  }

  /* ---------- 弹窗 ---------- */
  function openModal(title, html) {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = html;
    $('modal').hidden = false;
    document.body.classList.add('modal-open');
  }
  function closeModal() {
    $('modal').hidden = true;
    $('modalBody').innerHTML = '';
    document.body.classList.remove('modal-open');
  }
  $('modalClose').addEventListener('click', closeModal);
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modal').hidden) closeModal();
  });

  function probeRowHtml(row, open) {
    const p = normalizeProbe(row);
    return '<details class="hist-row"' + (open ? ' open' : '') + '>' +
      '<summary>' +
        '<span class="hist-time">' + fullTime(p.ts) + '</span>' +
        '<span class="m-badge ' + stateCls(p.state) + '">' + esc(p.state || '—') + '</span>' +
        '<span class="hist-meta">http ' + (p.http ?? '—') + '</span>' +
        '<span class="hist-meta">ttft ' + (p.ttft ?? '—') + 'ms</span>' +
        '<span class="hist-meta">' + (p.tokensOut ?? '—') + ' tok</span>' +
        (p.errorKind ? '<span class="hist-err">' + esc(p.errorLabel || p.errorKind) +
          (p.errorMsg ? ' · ' + esc(p.errorMsg) : '') + '</span>' : '') +
      '</summary>' +
      '<div class="hist-body">' + probeHtml(row, open) + '</div>' +
    '</details>';
  }

  /** 探测历史：默认最近 7 天，最多 300 条，最新一条自动展开 */
  async function openHistory(targetId, label) {
    openModal('探测历史 · ' + label,
      '<div class="hist-toolbar">' +
        '<select class="m-input" id="histRange">' +
          '<option value="24">最近 24 小时</option>' +
          '<option value="168" selected>最近 7 天</option>' +
          '<option value="720">最近 30 天</option>' +
          '<option value="0">全部（按保留期）</option>' +
        '</select>' +
        '<span class="m-hint" id="histHint">加载中…</span>' +
      '</div>' +
      '<div id="histList" class="hist-list"><div class="m-hint">加载中…</div></div>');

    const load = async () => {
      const sel = $('histRange');
      if (!sel) return;
      const hours = sel.value;
      $('histHint').textContent = '加载中…';
      try {
        const d = await api('/probes?targetId=' + encodeURIComponent(targetId) +
          '&level=l3&hours=' + hours + '&limit=300');
        const rows = d.probes || [];
        $('histHint').textContent = rows.length + ' 条 · 明细保留 ' + d.retentionDays + ' 天';
        $('histList').innerHTML = rows.length
          ? rows.slice().reverse().map((r, i) => probeRowHtml(r, i === 0)).join('')
          : '<div class="m-hint" style="padding:12px 0;">这个时间范围内没有 L3 记录</div>';
      } catch (err) {
        $('histHint').textContent = '';
        $('histList').innerHTML = '<div class="m-hint" style="padding:12px 0;">加载失败：' + esc(err.message) + '</div>';
      }
    };
    $('histRange').addEventListener('change', load);
    await load();
  }

  let channels = [];
  let incidents = [];
  let notify = [];
  let qqGateways = [];
  let settings = {};
  let storage = {};
  let editing = null;
  let editingProbeBaseline = {};
  let editingNotify = null;
  let currentTab = 'channels';

  function targetInfo(id) {
    for (const c of channels) {
      const t = (c.targets || []).find((x) => x.id === id);
      if (t) return { ...t, channelName: c.name };
    }
    return null;
  }

  async function api(path, opts = {}) {
    const headers = { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) };
    if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
    const res = await fetch(API + path, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const base = data.error || ('HTTP ' + res.status);
      throw new Error(res.status === 401
        ? (base + ' · token 可能已更换，请用 /monitor.html?token=xxx 重新打开')
        : base);
    }
    return data;
  }

  let toastTimer;
  function toast(msg, type = '') {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast show ' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast ' + type; }, 3200);
  }

  function readForm() {
    const levels = ['l1', 'l2', 'l3', 'l4'].filter((l) => $('lv-' + l).checked).join(',') || 'l1';
    return {
      name: $('f-name').value.trim(),
      baseUrl: $('f-url').value.trim(),
      apiKey: $('f-key').value,
      provider: $('f-provider').value,
      group: $('f-group').value.trim() || '默认',
      models: $('f-models').value.trim(),
      intervalSec: Number($('f-interval').value) || 300,
      timeoutMs: Number($('f-timeout').value) || 30000,
      maxTokens: Number($('f-max').value) || 512,
      levels
    };
  }

  function resetForm() {
    editing = null;
    $('formTitle').textContent = '新增渠道';
    $('formHint').textContent = 'Base URL 只填域名或 /v1 都可以，阿里云会自动补 /compatible-mode/v1';
    $('f-name').value = '';
    $('f-url').value = '';
    $('f-key').value = '';
    $('f-provider').value = 'auto';
    $('f-group').value = '';
    $('f-models').value = '';
    $('f-models').disabled = false;
    editingProbeBaseline = {};
    $('f-interval').value = 300;
    $('f-timeout').value = 30000;
    $('f-max').value = 512;
    ['l1', 'l2', 'l3'].forEach((l) => { $('lv-' + l).checked = true; });
    $('lv-l4').checked = false;
    $('cancelEdit').hidden = true;
    $('testResult').className = 'result-box';
    $('testResult').textContent = '';
    closeDrawer();
  }

  function fillForm(id) {
    const c = channels.find((x) => x.id === id);
    if (!c) return;
    editing = id;
    $('formTitle').textContent = '编辑渠道';
    $('formHint').textContent = '模型列表在下方单独管理；Key 留空表示不修改';
    $('f-name').value = c.name;
    $('f-url').value = c.baseUrl;
    $('f-key').value = '';
    $('f-provider').value = c.provider || 'auto';
    $('f-group').value = c.group || '';
    $('f-models').value = c.targets.map((t) => t.model).join(', ');
    $('f-models').disabled = true;
    for (const [field, prop] of [['f-interval', 'intervalSec'], ['f-timeout', 'timeoutMs'], ['f-max', 'maxTokens']]) {
      const current = c.targets.map((t) => t[prop]);
      const mixed = current.some((v) => v !== current[0]);
      $(field).value = current.length && !mixed ? current[0] : '';
      $(field).placeholder = mixed ? '各模型不同；留空保留' : '留空保留';
    }
    const currentLevels = c.targets[0] ? c.targets[0].levels : 'l1,l2,l3';
    ['l1', 'l2', 'l3', 'l4'].forEach((l) => { $('lv-' + l).checked = String(currentLevels).split(',').includes(l); });
    editingProbeBaseline = {
      intervalSec: $('f-interval').value,
      timeoutMs: $('f-timeout').value,
      maxTokens: $('f-max').value,
      levels: ['l1', 'l2', 'l3', 'l4'].filter((l) => $('lv-' + l).checked).join(',')
    };
    $('cancelEdit').hidden = false;
    openDrawer();
    const body = document.querySelector('#channelDrawer .mon-drawer-body');
    if (body) body.scrollTop = 0;
  }

  /* ---------- 状态、筛选与排序 ---------- */
  const STATE_ORDER = { down: 0, degraded: 1, recovering: 2, unknown: 3, up: 4 };
  const STATE_LABEL = { up: '正常', degraded: '降级', down: '故障', recovering: '恢复中', unknown: '未探测' };
  let stateFilter = 'all';
  let searchTerm = '';
  let onlyIssues = false;
  let groupFilter = '';

  const stateClsOf = (s) => s === 'up' ? 'ok' : s === 'degraded' ? 'warn' : s === 'down' ? 'bad' : s === 'recovering' ? 'info' : 'mute';

  function channelStats(c) {
    const s = { total: (c.targets || []).length, up: 0, degraded: 0, down: 0, unknown: 0, recovering: 0 };
    (c.targets || []).forEach((t) => { if (s[t.state] != null) s[t.state]++; });
    return s;
  }
  function channelWorst(st) {
    return st.down ? 'down' : st.degraded ? 'degraded' : st.recovering ? 'recovering' : st.unknown ? 'unknown' : 'up';
  }
  function matchesFilter(c) {
    if (groupFilter && (c.group || '默认') !== groupFilter) return false;
    const st = channelStats(c);
    const issues = st.down + st.degraded + st.recovering;
    if (onlyIssues && !issues) return false;
    if (stateFilter === 'issue' && !issues) return false;
    if (stateFilter !== 'all' && stateFilter !== 'issue' && !st[stateFilter]) return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return [c.name, c.group, c.baseUrl, c.provider, ...(c.targets || []).map((t) => t.model)]
      .join(' ').toLowerCase().includes(q);
  }

  function renderHealth() {
    const el = $('healthStrip');
    if (!el) return;
    const n = { up: 0, degraded: 0, down: 0, unknown: 0, recovering: 0 };
    let models = 0;
    let disabled = 0;
    channels.forEach((c) => {
      if (!c.enabled) disabled++;
      (c.targets || []).forEach((t) => { models++; if (n[t.state] != null) n[t.state]++; });
    });
    const tiles = [
      ['down', '故障', '需要立即处置'],
      ['degraded', '降级', '慢于阈值或在上游重试'],
      ['recovering', '恢复中', '等待确认恢复'],
      ['unknown', '未探测', '还没有探测结果'],
      ['up', '正常', '最近一次探测通过']
    ];
    el.innerHTML = tiles.map(([k, label, hint]) =>
      '<button class="mon-tile ' + k + (n[k] === 0 ? ' zero' : '') + (stateFilter === k ? ' active' : '') + '" type="button" data-filter="' + k + '">' +
        '<span class="mon-tile-label">' + label + '</span>' +
        '<span class="mon-tile-value">' + n[k] + '</span>' +
        '<span class="mon-tile-hint">' + hint + '</span>' +
      '</button>').join('') +
      '<div class="mon-tile meta">' +
        '<span class="mon-tile-label">渠道 / 模型</span>' +
        '<span class="mon-tile-value">' + channels.length + ' / ' + models + '</span>' +
        '<span class="mon-tile-hint">' + (disabled ? disabled + ' 个渠道已停用' : '全部渠道已启用') + ' · 默认按异常优先排序</span>' +
      '</div>';
  }

  function renderChips() {
    const el = $('stateChips');
    if (!el) return;
    const opts = [['all', '全部'], ['issue', '仅异常'], ['down', '故障'], ['degraded', '降级'], ['recovering', '恢复中'], ['unknown', '未探测'], ['up', '正常']];
    el.innerHTML = opts.map(([k, l]) => '<button class="mon-chip' + (stateFilter === k ? ' on' : '') + '" type="button" data-filter="' + k + '">' + l + '</button>').join('');
  }

  function renderGroups() {
    const sel = $('groupFilter');
    if (!sel) return;
    const groups = [...new Set(channels.map((c) => c.group || '默认'))].sort();
    const keep = groups.includes(groupFilter) ? groupFilter : '';
    if (keep !== groupFilter) groupFilter = keep;
    sel.innerHTML = '<option value="">全部分组</option>' + groups.map((g) => '<option value="' + esc(g) + '">' + esc(g) + '</option>').join('');
    sel.value = groupFilter;
  }

  function targetRow(c, t) {
    const err = t.lastErrorKind ? ((t.lastErrorLabel || t.lastErrorKind) + (t.lastErrorMsg ? ' · ' + t.lastErrorMsg : '')) : '';
    const p95 = t.p95Ms || t.p95;
    const metric = p95 ? ('P95 ' + Math.round(p95) + 'ms') : ('分数 ' + Math.round(t.score || 0));
    return '<div class="mon-target state-' + esc(t.state || 'unknown') + '">' +
      '<span class="mon-dot ' + stateClsOf(t.state) + '"></span>' +
      '<span class="mon-target-model" title="' + esc(t.model) + '">' + esc(t.model) + '</span>' +
      '<span class="mon-badge ' + stateClsOf(t.state) + '">' + esc(t.stateLabel || STATE_LABEL[t.state] || t.state) + '</span>' +
      '<span class="mon-target-metric">' + esc(metric) + '</span>' +
      '<span class="mon-target-metric">' + (t.lastProbeAt ? ago(t.lastProbeAt) + '前探测' : '未探测') + '</span>' +
      '<span class="mon-target-err" title="' + esc(err) + '">' + esc(err || (t.enabled ? '' : '已停用')) + '</span>' +
      '<span class="mon-grow"></span>' +
      '<button class="mon-btn sm" data-act="test" data-id="' + esc(t.id) + '">复测</button>' +
      '<button class="mon-btn sm" data-act="history" data-id="' + esc(t.id) + '">历史</button>' +
      '<div class="mon-menu-wrap">' +
        '<button class="mon-icon-btn" type="button" data-menu-toggle aria-label="更多操作" aria-haspopup="true" aria-expanded="false">⋯</button>' +
        '<div class="mon-menu" hidden>' +
          '<button type="button" data-act="edit-target" data-id="' + esc(t.id) + '">探测间隔 / 超时</button>' +
          '<button type="button" data-act="toggle-target" data-id="' + esc(t.id) + '" data-enabled="' + (t.enabled ? 1 : 0) + '">' + (t.enabled ? '停用这个模型' : '启用这个模型') + '</button>' +
          '<button type="button" class="danger" data-act="del-target" data-id="' + esc(t.id) + '">删除模型</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function channelHtml(c) {
    const st = channelStats(c);
    const issues = st.down + st.degraded + st.recovering;
    const worst = channelWorst(st);
    const inner = st.total
      ? c.targets.slice().sort((a, b) => (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9)).map((t) => targetRow(c, t)).join('')
      : '<div class="mon-empty-inline">这个渠道还没有模型，在下面输入模型名即可开始探测。</div>';
    return '<article class="mon-channel' + (picked.has(c.id) ? ' is-picked' : '') + '" data-channel="' + esc(c.id) + '">' +
      '<div class="mon-channel-head">' +
        '<label class="mon-pick" title="选择该渠道"><input type="checkbox" data-pick="' + esc(c.id) + '"' + (picked.has(c.id) ? ' checked' : '') + '></label>' +
        '<span class="mon-dot ' + stateClsOf(worst) + '"></span>' +
        '<div class="mon-channel-id">' +
          '<div class="mon-channel-title"><b>' + esc(c.name) + '</b>' +
            '<span class="mon-badge ' + (c.enabled ? 'ok' : 'mute') + '">' + (c.enabled ? '启用' : '停用') + '</span>' +
            '<span class="mon-badge mute">' + esc(c.provider || 'auto') + '</span>' +
            (issues ? '<span class="mon-badge ' + stateClsOf(worst) + '">' + issues + ' 个待处理</span>' : '') +
          '</div>' +
          '<div class="mon-channel-sub">' +
            '<code title="' + esc(c.baseUrl) + '">' + esc(c.baseUrl) + '</code>' +
            '<span>' + esc(c.group || '默认') + '</span>' +
            '<span>Key ' + esc(c.keyMasked || '未设置') + '</span>' +
          '</div>' +
        '</div>' +
        '<span class="mon-grow"></span>' +
        '<div class="mon-channel-actions">' +
          '<button class="mon-btn sm" data-act="toggle" data-id="' + esc(c.id) + '">' + (c.enabled ? '停用' : '启用') + '</button>' +
          '<button class="mon-btn sm" data-act="edit" data-id="' + esc(c.id) + '">编辑</button>' +
          '<div class="mon-menu-wrap">' +
            '<button class="mon-icon-btn" type="button" data-menu-toggle aria-label="更多操作" aria-haspopup="true" aria-expanded="false">⋯</button>' +
            '<div class="mon-menu" hidden>' +
              '<button type="button" data-act="to-speed" data-id="' + esc(c.id) + '">导到测速…</button>' +
              '<button type="button" class="danger" data-act="del" data-id="' + esc(c.id) + '">删除渠道</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="mon-targets">' + inner + '</div>' +
      '<div class="mon-addmodel">' +
        '<input class="mon-input" data-model-input="' + esc(c.id) + '" placeholder="添加模型，如 gpt-5.5" aria-label="添加模型">' +
        '<button class="mon-btn sm" data-act="add-model" data-id="' + esc(c.id) + '">添加模型</button>' +
      '</div>' +
    '</article>';
  }

  function renderChannels() {
    prunePicked();
    renderHealth();
    renderChips();
    renderGroups();
    const list = channels.filter(matchesFilter).sort((a, b) => {
      const wa = STATE_ORDER[channelWorst(channelStats(a))] ?? 9;
      const wb = STATE_ORDER[channelWorst(channelStats(b))] ?? 9;
      if (wa !== wb) return wa - wb;
      return String(a.name).localeCompare(String(b.name), 'zh');
    });
    if (!channels.length) {
      $('chList').innerHTML = '<div class="mon-empty">' +
        '<h3>还没有接入任何渠道</h3>' +
        '<p>填一个 Base URL 和 Key，系统会按 L1 连通 → L2 模型 → L3 生成 逐层探测，并把证据写进中控台。</p>' +
        '<div class="mon-empty-actions">' +
          '<button class="mon-btn primary" type="button" data-empty="create">＋ 新增渠道</button>' +
          '<button class="mon-btn" type="button" data-empty="import">从本机导入</button>' +
          '<a class="mon-btn" href="/wall.html">先看中控台</a>' +
        '</div></div>';
    } else if (!list.length) {
      $('chList').innerHTML = '<div class="mon-empty slim"><h3>没有匹配的渠道</h3>' +
        '<p>换个关键词，或者清除当前筛选。</p>' +
        '<div class="mon-empty-actions"><button class="mon-btn" type="button" data-empty="reset">清除筛选</button></div></div>';
    } else {
      $('chList').innerHTML = list.map(channelHtml).join('');
    }
    const targets = channels.reduce((n, c) => n + c.targets.length, 0);
    $('chSummary').textContent = channels.length
      ? ('显示 ' + list.length + ' / ' + channels.length + ' 个渠道 · ' + targets + ' 个模型')
      : '还没有渠道';
    updateBulkBar();
  }

  /* ---------- 渠道勾选与批量操作 ---------- */
  const picked = new Set();

  function prunePicked() {
    const ids = new Set(channels.map((c) => c.id));
    for (const id of Array.from(picked)) {
      if (!ids.has(id)) picked.delete(id);
    }
  }

  function updateBulkBar() {
    prunePicked();
    const n = picked.size;
    $('chSelCount').textContent = n;
    $('chBulk').hidden = n === 0;
    const all = $('chAll');
    all.checked = n > 0 && n === channels.length;
    all.indeterminate = n > 0 && n < channels.length;
  }

  function setPicked(ids, on) {
    (ids || []).forEach((id) => { if (on) picked.add(id); else picked.delete(id); });
    renderChannels();
  }

  function renderIncidents() {
    const rows = incidents.slice(0, 200);
    $('incBody').innerHTML = rows.length ? rows.map((i) => {
      const open = !i.endedAt;
      const dur = Math.max(1, Math.round(((i.endedAt || Date.now()) - i.startedAt) / 60000));
      return '<tr>' +
        '<td class="t">' + timeText(i.startedAt) + '</td>' +
        '<td>' + esc(i.channel) + ' / <span class="mono">' + esc(i.model) + '</span></td>' +
        '<td><span class="m-badge ' + (i.severity === 'critical' ? 'bad' : 'warn') + '">' + (i.severity === 'critical' ? '故障' : '降级') + '</span></td>' +
        '<td title="' + esc(i.detail || '') + '">' + esc(i.causeLabel || i.cause) + (i.detail ? ' · ' + esc(i.detail) : '') + '</td>' +
        '<td class="t">' + dur + ' 分钟' + (open ? '' : '（已恢复）') + '</td>' +
        '<td>' + (open && !i.ackedAt ? '<button class="m-btn sm" data-act="ack" data-id="' + i.id + '">确认</button>' : (i.ackedAt ? '<span class="dim">已确认</span>' : '')) + '</td>' +
      '</tr>';
    }).join('') : '<tr><td colspan="6" class="dim" style="padding:16px;">还没有事件。</td></tr>';
  }

  const EVENT_LABELS = { down: '故障', degraded: '降级', recover: '恢复' };

  function notifyEvents(n) {
    return String((n && n.events) || 'down,recover').split(',').filter(Boolean);
  }

  function renderNotify() {
    $('notifyList').innerHTML = notify.length ? notify.map((n) => {
      const evs = notifyEvents(n)
        .map((e) => '<span class="m-badge mute">' + esc(EVENT_LABELS[e] || e) + '</span>')
        .join(' ');
      const last = n.last_sent_at
        ? (n.last_ok
          ? '<span class="notify-last ok">最近发送 ' + ago(n.last_sent_at) + ' · 成功</span>'
          : '<span class="notify-last bad" title="' + esc(n.last_error || '') + '">最近发送 ' +
            ago(n.last_sent_at) + ' · 失败' + (n.last_error ? '：' + esc(n.last_error) : '') + '</span>')
        : '<span class="notify-last">还没发送过</span>';
      const cfg = n.config || {};
      let targetLine = '';
      if (n.type === 'qq' && cfg.targetId) {
        targetLine = '<div class="notify-target">' + (cfg.targetType === 'private' ? '私聊 ' : '群 ') + esc(cfg.targetId) + '</div>';
      } else if (n.type === 'qq-official') {
        const gw = gatewayOf(cfg);
        const gwText = gw && gw.online
          ? '<span class="notify-gw ok">网关在线</span>'
          : '<span class="notify-gw">网关' + esc(gatewayStateText(gw)) + '</span>';
        targetLine = '<div class="notify-target">' +
          (cfg.targetType === 'c2c' ? '单聊 ' : '群 ') + esc(cfg.targetId || '—') +
          ' · AppID ' + esc(cfg.appId || '—') + (cfg.sandbox ? ' · 沙箱' : '') + ' ' + gwText + '</div>';
      }
      const typeLabel = n.type === 'qq-official' ? 'QQ 官方' : (n.type === 'qq' ? 'QQ（OneBot）' : n.type);
      return '<div class="m-card notify-item">' +
        '<span class="m-badge ' + (n.enabled ? 'ok' : 'mute') + '">' + (n.enabled ? '启用' : '停用') + '</span>' +
        '<span class="m-badge mute">' + esc(typeLabel) + '</span>' +
        evs +
        '<div style="min-width:0;"><div style="font-size:0.84rem;">' + esc(n.name) + '</div>' +
          '<div class="url" title="' + esc(n.url) + '">' + esc(n.url) + '</div>' + targetLine + last + '</div>' +
        '<span class="spacer"></span>' +
        '<button class="m-btn sm" data-act="test-notify" data-id="' + esc(n.id) + '">发测试</button>' +
        '<button class="m-btn sm ghost" data-act="edit-notify" data-id="' + esc(n.id) + '">编辑</button>' +
        '<button class="m-btn sm ghost" data-act="toggle-notify" data-id="' + esc(n.id) + '" data-enabled="' + (n.enabled ? 1 : 0) + '">' +
          (n.enabled ? '停用' : '启用') + '</button>' +
        '<button class="m-btn sm danger" data-act="del-notify" data-id="' + esc(n.id) + '">删除</button>' +
      '</div>';
    }).join('') : '<div class="m-card" style="padding:16px;color:#94a3b8;font-size:0.84rem;">还没有通知出口。不配也能用，只是不会主动告警。</div>';
  }

  function renderStorage() {
    const s = storage || {};
    if (!$('storageBox')) return;
    const span = s.oldestTs
      ? (fullTime(s.oldestTs) + ' → ' + fullTime(s.newestTs) + '（' + (s.probes || 0) + ' 条明细）')
      : '还没有探测记录';
    const logSpan = s.logFiles
      ? (s.logFiles + ' 个文件 / ' + fmtBytes(s.logBytes) + (s.logOldest ? ' · ' + s.logOldest + ' → ' + s.logNewest : ''))
      : '还没有归档文件（开启后每条探测写一行）';
    $('storageBox').innerHTML =
      '<div class="storage-line"><span class="storage-k">数据库</span>' +
        '<code>' + esc(s.dbFile || '—') + '</code>' +
        '<span class="storage-v">' + fmtBytes(s.dbBytes) + '</span></div>' +
      '<div class="storage-line"><span class="storage-k">时间跨度</span>' +
        '<span class="storage-v" style="margin-left:0;">' + esc(span) + '</span></div>' +
      '<div class="storage-line"><span class="storage-k">JSONL 归档</span>' +
        '<code>' + esc(s.logDir || '—') + '</code>' +
        '<span class="storage-v">' + esc(logSpan) + '</span></div>';
  }

  function renderSettings() {
    $('s-fail').value = settings.consecutiveFail ?? 3;
    $('s-recover').value = settings.recoverSuccess ?? 2;
    $('s-slow').value = settings.slowTtftMs ?? 8000;
    $('s-silence').value = settings.silenceSec ?? 1800;
    $('s-timeout').value = settings.probeTimeoutMs ?? 30000;
    $('s-stall').value = settings.probeStallFallbackMs ?? 20000;
    $('s-rawlimit').value = settings.rawLimit ?? 4000;
    $('s-interval').value = settings.defaultIntervalSec ?? 300;
    $('s-downinterval').value = settings.downIntervalSec ?? 60;
    $('s-retention').value = settings.retentionDays ?? 365;
    $('s-rollup').value = settings.rollupRetentionDays ?? 400;
    $('s-prompt').value = settings.probePrompt || '只回复 OK';
    $('s-raw').checked = settings.saveRaw !== false;
    $('s-archive').checked = settings.archiveLogs !== false;
    $('s-paused').checked = !!settings.paused;
    $('s-alert').checked = !!settings.alertEnabled;
    $('s-alertdegraded').checked = settings.alertDegraded !== false;
    $('s-private').checked = !!settings.allowPrivate;
    renderStorage();
    const iv = settings.defaultIntervalSec ?? 300;
    const fail = settings.consecutiveFail ?? 3;
    const okN = settings.recoverSuccess ?? 2;
    const down = settings.downIntervalSec ?? 60;
    $('autoHint').textContent =
      '自动化策略：正常每 ' + iv + ' 秒探测一次（只影响新渠道；已有模型按各自间隔，可点模型行的数值修改）；' +
      '连续失败 ' + fail + ' 次判故障，之后每 ' + down + ' 秒复探；连续成功 ' + okN + ' 次恢复。' +
      (settings.alertEnabled
        ? ('告警发到已启用的通知出口' + (settings.alertDegraded === false ? '（只发故障与恢复）' : '（含降级）') + '。')
        : '当前未启用告警通知。');
    $('tokenHint').textContent = TOKEN ? '已使用 token 访问（来自 URL 或上次记住的）' : '若服务端设了 MONITOR_TOKEN，请用 /monitor.html?token=xxx 打开';
  }

  async function loadChannels() {
    const d = await api('/channels');
    channels = d.channels || [];
    renderChannels();
  }
  async function loadIncidents() {
    const d = await api('/incidents?limit=200');
    incidents = d.incidents || [];
    renderIncidents();
  }
  async function loadNotify() {
    const d = await api('/notify-targets');
    notify = d.targets || [];
    renderNotify();
    await loadQQStatus();
  }

  /* ---------- 官方 QQ 机器人：网关状态与 openid 采集 ---------- */

  async function loadQQStatus() {
    try {
      const d = await api('/qq/status');
      qqGateways = d.gateways || [];
    } catch {
      qqGateways = [];
    }
    renderQQGateway();
  }

  function gatewayOf(cfg) {
    if (!cfg || !cfg.appId) return null;
    const key = cfg.appId + ':' + (cfg.sandbox ? 'sandbox' : 'prod');
    return qqGateways.find((g) => g.appId + ':' + (g.sandbox ? 'sandbox' : 'prod') === key) || null;
  }

  function gatewayStateText(g) {
    if (!g) return '未连接';
    if (g.online) return '在线';
    if (g.state === 'connecting') return '连接中';
    if (g.state === 'reconnecting') return '重连中';
    if (g.state === 'disabled') return '已停止';
    if (g.state === 'error') return '连接失败';
    return '离线';
  }

  function renderQQGateway() {
    const box = $('qqGatewayBox');
    if (!box) return;
    if (!qqGateways.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<div class="qq-gw-title">官方 QQ 网关 <span class="m-hint">发消息要求机器人保持在线，断线会自动重连</span>' +
      '<button class="m-btn sm ghost" data-act="qq-reconnect">重连</button></div>' +
      qqGateways.map((g) => {
        const cls = g.online ? 'ok' : (g.state === 'disabled' || g.state === 'error' ? 'bad' : 'warn');
        return '<div class="qq-gw-row">' +
          '<span class="m-badge ' + cls + '">' + esc(gatewayStateText(g)) + '</span>' +
          '<code>' + esc(g.appId) + (g.sandbox ? ' · 沙箱' : '') + '</code>' +
          (g.since && g.online ? '<span class="m-hint">已连接 ' + ago(g.since) + '</span>' : '') +
          (g.error ? '<span class="qq-gw-err" title="' + esc(g.error) + '">' + esc(g.error) + '</span>' : '') +
        '</div>';
      }).join('');
  }

  async function loadQQChats(appId) {
    const list = $('qqChatList');
    if (!list) return;
    if (!appId) { list.innerHTML = ''; return; }
    try {
      const d = await api('/qq/chats?appId=' + encodeURIComponent(appId));
      const chats = d.chats || [];
      list.innerHTML = chats.map((c) => {
        const label = (c.kind === 'c2c' ? '单聊 ' : '群 ') + (c.title || c.openid) +
          (c.last_msg_at ? ' · ' + ago(c.last_msg_at) : '');
        return '<option value="' + esc(c.openid) + '">' + esc(label) + '</option>';
      }).join('');
      // 只采集到一个会话时直接填上，少点一次
      if (chats.length === 1 && !$('n-qqo-id').value.trim()) {
        $('n-qqo-id').value = chats[0].openid;
        if (chats[0].kind === 'c2c') $('n-qqo-type').value = 'c2c';
      }
    } catch {
      list.innerHTML = '';
    }
  }
  async function loadSettings() {
    const d = await api('/settings');
    settings = d.settings || {};
    storage = d.storage || {};
    renderSettings();
  }

  async function refreshAll() {
    try {
      await Promise.all([loadChannels(), loadIncidents(), loadNotify(), loadSettings()]);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  /* ---------- 导出到测速页（写 localStorage 的 llm-channels-v1） ---------- */
  const speedUrlKey = (raw) => {
    const text = String(raw || '').trim();
    if (!text) return '';
    try {
      const u = new URL(text);
      let path = u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|completions|messages)$/i, '');
      if (path === '/v1') path = '';
      return (u.origin + path).toLowerCase();
    } catch {
      return text.replace(/\/+$/, '').toLowerCase();
    }
  };
  const speedKey = (url, model, apiKey) => [
    speedUrlKey(url),
    String(model || '').trim(),
    String(apiKey || '')
  ].join('|');

  function writeToSpeedPage(chans) {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(SPEED_KEY) || '[]'); } catch { list = []; }
    if (!Array.isArray(list)) list = [];
    let synced = {};
    try { synced = JSON.parse(localStorage.getItem('llm-monitor-synced-v1') || '{}') || {}; } catch { synced = {}; }
    const seen = new Set(list.map((c) => speedKey(c.url, c.model, c.apiKey)));
    const now = Date.now();
    let added = 0;
    let skipped = 0;
    (chans || []).forEach((c) => {
      (c.targets || []).forEach((t) => {
        if (!t || !t.model) return;
        const k = speedKey(c.baseUrl, t.model, c.apiKey);
        if (seen.has(k)) { skipped++; return; }
        seen.add(k);
        const id = 'm' + (now + added).toString(36) + Math.random().toString(36).slice(2, 6);
        list.unshift({
          id,
          name: c.name || '监控渠道',
          url: c.baseUrl,
          apiKey: c.apiKey || '',
          model: t.model,
          maxTokens: t.maxTokens ? String(t.maxTokens) : '',
          temperature: '',
          extras: {},
          thinking: { enabled: false, style: 'auto', effort: 'medium', budget: '' },
          createdAt: now,
          updatedAt: now
        });
        synced[id] = now;
        added++;
      });
    });
    if (added) {
      try {
        localStorage.setItem(SPEED_KEY, JSON.stringify(list));
        localStorage.setItem('llm-monitor-synced-v1', JSON.stringify(synced));
      } catch {
        throw new Error('写入本机 localStorage 失败（空间已满或隐私模式）');
      }
    }
    return { added, skipped };
  }

  function toastExported(r) {
    if (!r.added) return toast(r.skipped ? ('测速页里已经有这 ' + r.skipped + ' 个渠道了') : '没有可导出的模型', '');
    toast('已写入测速页：' + r.added + ' 个渠道' + (r.skipped ? '（' + r.skipped + ' 个已有）' : '') +
      '，回到测速页即可看到', 'ok');
  }

  /** 测速页现有渠道的身份集合，用来在选择器里标「已存在」 */
  function speedExisting() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(SPEED_KEY) || '[]'); } catch { list = []; }
    return new Set((Array.isArray(list) ? list : []).map((c) => speedKey(c.url, c.model, c.apiKey)));
  }

  /**
   * 打开导入选择器。
   * ids 为要导出的渠道 id 数组（null 表示全部）；preselect=true 时默认勾上「还没导入过」的模型。
   * 必须走 /export 取数据 —— 列表接口只回 Key 掩码，直接拿列表会导出没有 Key 的渠道。
   */
  function openImportPicker(ids, opts = {}) {
    return loadImportPicker(ids, opts).catch((err) => toast(err.message || '导出失败', 'err'));
  }

  async function loadImportPicker(ids, opts = {}) {
    let all = [];
    try {
      const d = await api('/export');
      all = d.channels || [];
    } catch (err) {
      return toast(err.message, 'err');
    }
    const wanted = ids ? new Set(ids) : null;
    const list = all
      .filter((c) => !wanted || wanted.has(c.id))
      .filter((c) => c && c.targets && c.targets.length);
    if (!list.length) return toast('这些渠道还没有模型，先加模型再导出', 'err');
    if (!window.LLMCommon || typeof LLMCommon.openChannelPicker !== 'function') {
      return toast('选择器脚本没加载出来，刷新页面再试', 'err');
    }

    const exist = speedExisting();
    const items = [];
    const lookup = new Map();
    list.forEach((c) => {
      (c.targets || []).forEach((t) => {
        if (!t || !t.model) return;
        const key = c.id + '::' + t.model;
        items.push({
          key,
          group: c.name,
          label: t.model,
          url: c.baseUrl,
          existing: exist.has(speedKey(c.baseUrl, t.model, c.apiKey))
        });
        lookup.set(key, { c, t });
      });
    });
    if (!items.length) return toast('这些渠道还没有模型', 'err');

    const preselected = opts.preselect
      ? items.filter((it) => !it.existing).map((it) => it.key)
      : [];

    LLMCommon.openChannelPicker({
      title: opts.title || '导到测速页',
      hint: list.length + ' 个渠道 / ' + items.length + ' 个模型',
      items,
      preselected,
      confirmText: '导入所选',
      onConfirm(keys) {
        const groups = new Map();
        keys.forEach((k) => {
          const hit = lookup.get(k);
          if (!hit) return;
          if (!groups.has(hit.c.id)) groups.set(hit.c.id, { ...hit.c, targets: [] });
          groups.get(hit.c.id).targets.push(hit.t);
        });
        try {
          toastExported(writeToSpeedPage(Array.from(groups.values())));
        } catch (err) {
          toast(err.message, 'err');
        }
      }
    });
  }

  $('toSpeedAll').addEventListener('click', () => {
    openImportPicker(null, { title: '导到测速页' });
  });

  /* ---------- 从本机浏览器导入（同样是选择器，且导入后默认停用） ---------- */
  async function readImportRecords() {
    let local = [];
    try { local = JSON.parse(localStorage.getItem(SPEED_KEY) || '[]'); } catch { /* 缓存不可用 */ }
    const records = new Map();
    const add = (list) => {
      if (!Array.isArray(list)) return;
      for (const record of list) {
        if (!record || !record.url || !record.model) continue;
        const key = speedKey(record.url, record.model, record.apiKey);
        if (!records.has(key)) records.set(key, record);
      }
    };
    add(local);

    // 不同端口的浏览器缓存独立，共用服务端的测速渠道档案。
    try {
      const res = await fetch('/api/channels', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!Array.isArray(data.records)) throw new Error('渠道档案格式错误');
      add(data.records);
    } catch (err) {
      const message = '读取服务端渠道档案失败：' + err.message;
      if (!records.size) throw new Error(message);
      toast(message + '，目前显示本端缓存', 'err');
    }
    return Array.from(records.values());
  }

  function openLocalImportPicker() {
    return loadLocalImportPicker().catch((err) => toast(err.message || '导入失败', 'err'));
  }

  async function loadLocalImportPicker() {
    const records = await readImportRecords();
    if (!records.length) return toast('没有已保存的测速渠道', 'err');
    if (!window.LLMCommon || typeof LLMCommon.openChannelPicker !== 'function') {
      return toast('选择器脚本没加载出来，刷新页面再试', 'err');
    }

    // /export 才有明文 Key，用它判断「是否已经在监控里」
    let monitorChans = [];
    try {
      monitorChans = (await api('/export')).channels || [];
    } catch (err) {
      return toast(err.message, 'err');
    }
    const exist = new Set();
    monitorChans.forEach((c) => {
      (c.targets || []).forEach((t) => {
        exist.add([speedUrlKey(c.baseUrl), String(t.model || '').trim(), c.apiKey || ''].join('|'));
      });
    });

    const items = records.map((r, i) => ({
      key: 'l' + i,
      group: r.name || '未命名渠道',
      label: r.model,
      url: r.url,
      existing: exist.has([speedUrlKey(r.url), String(r.model).trim(), r.apiKey || ''].join('|'))
    }));
    const preselected = items.filter((it) => !it.existing).map((it) => it.key);

    LLMCommon.openChannelPicker({
      title: '从本机导入到监控',
      hint: new Set(records.map((r) => r.name || '未命名渠道')).size + ' 个渠道 / ' + records.length + ' 个模型',
      items,
      preselected,
      existingLabel: '已在监控',
      confirmText: '导入所选',
      onConfirm(keys) {
        const set = new Set(keys);
        const pickedRecords = records.filter((r, i) => set.has('l' + i));
        api('/import', { method: 'POST', body: JSON.stringify({ records: pickedRecords }) })
          .then(async (d) => {
            const createdIds = d.createdChannelIds || [];
            if (!d.channels && !d.targets) {
              toast('这些渠道监控里都已经有了', '');
            } else {
              const parts = [];
              if (d.channels) parts.push('新渠道 ' + d.channels + ' 个（默认停用）');
              if (d.targets) parts.push('新模型 ' + d.targets + ' 个');
              toast('已导入到监控：' + parts.join(' / ') +
                (d.channels ? '；已自动勾选，点「批量启用」开始探测' : ''), 'ok');
            }
            await loadChannels();
            if (createdIds.length) {
              picked.clear();
              createdIds.forEach((id) => picked.add(id));
              renderChannels();
            }
          })
          .catch((err) => toast(err.message, 'err'));
      }
    });
  }

  $('chAll').addEventListener('change', () => {
    setPicked(channels.map((c) => c.id), $('chAll').checked);
  });
  $('chInvert').addEventListener('click', () => {
    const next = channels.filter((c) => !picked.has(c.id)).map((c) => c.id);
    picked.clear();
    next.forEach((id) => picked.add(id));
    renderChannels();
  });
  $('chClear').addEventListener('click', () => {
    picked.clear();
    renderChannels();
  });
  $('chList').addEventListener('change', (e) => {
    const el = e.target.closest('[data-pick]');
    if (!el) return;
    if (el.checked) picked.add(el.dataset.pick);
    else picked.delete(el.dataset.pick);
    updateBulkBar();
    const card = el.closest('.mon-channel') || el.closest('.ch-item');
    if (card) card.classList.toggle('is-picked', el.checked);
  });

  function switchTab(tab) {
    const btn = document.querySelector('.mon-tab[data-tab="' + tab + '"]');
    if (!btn) return;
    document.querySelectorAll('.mon-tab').forEach((b) => b.classList.toggle('on', b === btn));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('on', p.id === 'p-' + tab));
    currentTab = tab;
    // 页签写进地址栏，便于从侧栏「系统」分组直接深链过来，也方便分享
    try {
      const u = new URL(location.href);
      if (tab === 'channels') u.searchParams.delete('tab');
      else u.searchParams.set('tab', tab);
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch { /* 忽略 */ }
    if (tab === 'incidents') loadIncidents().catch((e) => toast(e.message, 'err'));
    if (tab === 'notify') loadNotify().catch((e) => toast(e.message, 'err'));
    if (tab === 'settings') loadSettings().catch((e) => toast(e.message, 'err'));
  }

  document.querySelectorAll('.mon-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('saveChannel').addEventListener('click', async () => {
    try {
      const p = readForm();
      if (!p.name) return toast('请填写渠道名称', 'err');
      if (!p.baseUrl) return toast('请填写 Base URL', 'err');
      if (editing) {
        const body = { name: p.name, baseUrl: p.baseUrl, provider: p.provider, group: p.group };
        if (p.apiKey.trim()) body.apiKey = p.apiKey;
        const currentProbe = {
          intervalSec: $('f-interval').value,
          timeoutMs: $('f-timeout').value,
          maxTokens: $('f-max').value,
          levels: ['l1', 'l2', 'l3', 'l4'].filter((l) => $('lv-' + l).checked).join(',')
        };
        for (const key of Object.keys(currentProbe)) {
          if (currentProbe[key] === editingProbeBaseline[key] || currentProbe[key] === '') continue;
          body[key] = key === 'levels' ? currentProbe[key] : Number(currentProbe[key]);
        }
        await api('/channels/' + editing, { method: 'PATCH', body: JSON.stringify(body) });
        toast('渠道已更新', 'ok');
      } else {
        if (!p.models) return toast('请至少填一个模型', 'err');
        await api('/channels', { method: 'POST', body: JSON.stringify(p) });
        toast('渠道已创建，首次探测会在一分钟内开始', 'ok');
      }
      resetForm();
      await loadChannels();
    } catch (err) { toast(err.message, 'err'); }
  });

  $('testChannel').addEventListener('click', async () => {
    const p = readForm();
    const model = String(p.models || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)[0];
    if (!p.baseUrl || !model) return toast('先填 Base URL 和至少一个模型', 'err');
    const btn = $('testChannel');
    btn.disabled = true;
    btn.textContent = '测试中…';
    try {
      const d = await api('/probe-temp', {
        method: 'POST',
        body: JSON.stringify({ baseUrl: p.baseUrl, apiKey: p.apiKey, provider: p.provider, model, level: 'l3', timeoutMs: p.timeoutMs, maxTokens: p.maxTokens })
      });
      const r = d.result || {};
      const box = $('testResult');
      box.className = 'result-box show';
      box.innerHTML = probeHtml(r, false);
      toast(r.state === 'up' ? '连通性正常' : ('探测结果：' + (r.errorLabel || r.error_kind || r.state)), r.state === 'up' ? 'ok' : 'err');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '测试连接';
    }
  });

  $('cancelEdit').addEventListener('click', resetForm);

  $('importLocal').addEventListener('click', () => openLocalImportPicker());

  /* ---------- 渠道抽屉与筛选 ---------- */
  function openDrawer() {
    $('channelDrawer').hidden = false;
    document.body.classList.add('mon-drawer-open');
    const panel = document.querySelector('#channelDrawer .mon-drawer-panel');
    if (panel) panel.focus({ preventScroll: true });
  }
  function closeDrawer() {
    const el = $('channelDrawer');
    if (!el) return;
    el.hidden = true;
    document.body.classList.remove('mon-drawer-open');
  }

  const openCreate = $('openCreate');
  if (openCreate) openCreate.addEventListener('click', () => { resetForm(); openDrawer(); $('f-name').focus(); });
  document.querySelectorAll('[data-drawer-close]').forEach((el) => {
    el.addEventListener('click', () => { closeDrawer(); resetForm(); });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('channelDrawer').hidden) { closeDrawer(); resetForm(); return; }
    document.querySelectorAll('.mon-menu').forEach((m) => { m.hidden = true; });
  });

  document.addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-menu-toggle]');
    document.querySelectorAll('.mon-menu').forEach((m) => {
      if (!toggle || m !== toggle.parentElement.querySelector('.mon-menu')) m.hidden = true;
    });
    if (toggle) {
      const menu = toggle.parentElement.querySelector('.mon-menu');
      if (menu) {
        menu.hidden = !menu.hidden;
        toggle.setAttribute('aria-expanded', String(!menu.hidden));
      }
      return;
    }
    const chip = e.target.closest('[data-filter]');
    if (chip) {
      stateFilter = chip.dataset.filter;
      renderChannels();
      return;
    }
    const empty = e.target.closest('[data-empty]');
    if (empty) {
      const kind = empty.dataset.empty;
      if (kind === 'create') { resetForm(); openDrawer(); $('f-name').focus(); }
      else if (kind === 'import') openLocalImportPicker();
      else {
        stateFilter = 'all';
        onlyIssues = false;
        searchTerm = '';
        groupFilter = '';
        $('chSearch').value = '';
        $('onlyIssues').checked = false;
        renderChannels();
      }
    }
  });

  $('chSearch').addEventListener('input', (e) => {
    searchTerm = e.target.value;
    renderChannels();
  });
  $('onlyIssues').addEventListener('change', (e) => {
    onlyIssues = e.target.checked;
    renderChannels();
  });
  $('groupFilter').addEventListener('change', (e) => {
    groupFilter = e.target.value;
    renderChannels();
  });

  function syncNotifyTypeFields() {
    const type = $('n-type').value;
    const isOneBot = type === 'qq';
    const isOfficial = type === 'qq-official';
    document.querySelectorAll('.qq-only').forEach((el) => { el.hidden = !isOneBot; });
    document.querySelectorAll('.qqo-only').forEach((el) => { el.hidden = !isOfficial; });
    // 官方机器人的地址由服务端按沙箱/正式环境决定，不需要用户填
    $('n-url-field').hidden = isOfficial;
    $('n-url-label').textContent = isOneBot ? 'OneBot HTTP 地址' : 'Webhook 地址';
    $('n-url').placeholder = isOneBot
      ? 'http://127.0.0.1:3000'
      : 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...';
    if (isOfficial) loadQQChats($('n-qqo-appid').value.trim());
  }

  function readNotifyForm() {
    const events = [...document.querySelectorAll('.n-event')]
      .filter((x) => x.checked)
      .map((x) => x.value);
    const type = $('n-type').value;
    let config = {};
    if (type === 'qq') {
      config = {
        accessToken: $('n-qq-token').value.trim(),
        targetType: $('n-qq-type').value,
        targetId: $('n-qq-id').value.trim()
      };
    } else if (type === 'qq-official') {
      config = {
        appId: $('n-qqo-appid').value.trim(),
        appSecret: $('n-qqo-secret').value.trim(),
        targetType: $('n-qqo-type').value,
        targetId: $('n-qqo-id').value.trim(),
        sandbox: $('n-qqo-sandbox').checked,
        usePassive: $('n-qqo-passive').checked
      };
    }
    return {
      name: $('n-name').value.trim(),
      type,
      url: type === 'qq-official' ? '' : $('n-url').value.trim(),
      events,
      config
    };
  }

  function resetNotifyForm() {
    editingNotify = null;
    $('notifyFormTitle').textContent = '新增通知出口';
    $('saveNotify').textContent = '添加通知';
    $('cancelNotifyEdit').hidden = true;
    $('n-name').value = '';
    $('n-url').value = '';
    $('n-type').value = 'wecom';
    $('n-qq-token').value = '';
    $('n-qq-type').value = 'group';
    $('n-qq-id').value = '';
    $('n-qqo-appid').value = '';
    $('n-qqo-secret').value = '';
    $('n-qqo-secret').placeholder = '留空表示沿用已保存的密钥';
    $('n-qqo-type').value = 'group';
    $('n-qqo-id').value = '';
    $('n-qqo-sandbox').checked = false;
    $('n-qqo-passive').checked = true;
    $('qqChatList').innerHTML = '';
    document.querySelectorAll('.n-event').forEach((x) => { x.checked = x.value !== 'degraded'; });
    syncNotifyTypeFields();
  }

  $('n-type').addEventListener('change', syncNotifyTypeFields);
  $('n-qqo-appid').addEventListener('change', () => loadQQChats($('n-qqo-appid').value.trim()));
  syncNotifyTypeFields();

  // 保存前先把网关连上，才能在群里 @ 一次后读到 group_openid
  $('n-qqo-connect').addEventListener('click', async () => {
    const btn = $('n-qqo-connect');
    const appId = $('n-qqo-appid').value.trim();
    const appSecret = $('n-qqo-secret').value.trim();
    if (!appId) return toast('先填 AppID', 'err');
    if (!appSecret && !editingNotify) return toast('先填 AppSecret（编辑时留空表示用已保存的）', 'err');
    btn.disabled = true;
    btn.textContent = '连接中…';
    try {
      const d = await api('/qq/connect', {
        method: 'POST',
        body: JSON.stringify({ appId, appSecret, sandbox: $('n-qqo-sandbox').checked })
      });
      await loadQQStatus();
      if (!d.ok) {
        toast('没连上：' + (d.error || '检查 IP 白名单与 AppID / AppSecret'), 'err');
      } else {
        await loadQQChats(appId);
        // 刚 READY 时消息事件可能还没到，稍等一下再读一次
        if (!$('qqChatList').children.length) {
          await new Promise((r) => setTimeout(r, 1200));
          await loadQQChats(appId);
        }
        const n = $('qqChatList').children.length;
        toast(n
          ? ('网关在线，已读到 ' + n + ' 个会话，选一个即可')
          : '网关在线。现在去群里 @ 一次机器人（或发条私聊），再点一次这个按钮', 'ok');
      }
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '连接 / 刷新会话';
    }
  });

  $('saveNotify').addEventListener('click', async () => {
    const b = readNotifyForm();
    if (!b.name) return toast('给这个通知出口起个名字', 'err');
    if (b.type === 'qq' && !b.url) return toast('OneBot 地址要填', 'err');
    if (b.type === 'qq' && !b.config.targetId) return toast('QQ 通知要填群号或 QQ 号', 'err');
    if (b.type === 'qq-official') {
      if (!b.config.appId) return toast('官方 QQ 机器人要填 AppID', 'err');
      if (!b.config.appSecret && !editingNotify) return toast('官方 QQ 机器人要填 AppSecret', 'err');
      if (!b.config.targetId) return toast('要填 group_openid 或 user_openid', 'err');
    }
    if (b.type !== 'qq-official' && !b.url) return toast('Webhook 地址要填', 'err');
    if (!b.events.length) return toast('至少选一个接收事件', 'err');
    try {
      if (editingNotify) {
        await api('/notify-targets/' + editingNotify, { method: 'PATCH', body: JSON.stringify(b) });
        toast('通知出口已更新', 'ok');
      } else {
        await api('/notify-targets', { method: 'POST', body: JSON.stringify(b) });
        toast('通知出口已添加', 'ok');
      }
      resetNotifyForm();
      await loadNotify();
    } catch (err) { toast(err.message, 'err'); }
  });

  $('cancelNotifyEdit').addEventListener('click', resetNotifyForm);

  $('saveSettings').addEventListener('click', async () => {
    try {
      const body = {
        consecutiveFail: Number($('s-fail').value),
        recoverSuccess: Number($('s-recover').value),
        slowTtftMs: Number($('s-slow').value),
        silenceSec: Number($('s-silence').value),
        probeTimeoutMs: Number($('s-timeout').value),
        probeStallFallbackMs: Number($('s-stall').value),
        rawLimit: Number($('s-rawlimit').value),
        defaultIntervalSec: Number($('s-interval').value),
        downIntervalSec: Number($('s-downinterval').value),
        retentionDays: Number($('s-retention').value),
        rollupRetentionDays: Number($('s-rollup').value),
        saveRaw: $('s-raw').checked,
        archiveLogs: $('s-archive').checked,
        probePrompt: $('s-prompt').value.trim() || '只回复 OK',
        paused: $('s-paused').checked,
        alertEnabled: $('s-alert').checked,
        alertDegraded: $('s-alertdegraded').checked,
        allowPrivate: $('s-private').checked
      };
      const d = await api('/settings', { method: 'PUT', body: JSON.stringify(body) });
      settings = d.settings || settings;
      toast('设置已保存，下个探测周期生效', 'ok');
      await loadSettings();
    } catch (err) { toast(err.message, 'err'); }
  });

  $('pruneNow').addEventListener('click', async () => {
    if (!confirm('按当前保留期清理一次过期明细与归档？保留期内的数据不受影响。')) return;
    const btn = $('pruneNow');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '清理中…';
    try {
      const d = await api('/settings/prune', { method: 'POST', body: '{}' });
      storage = d.storage || storage;
      renderStorage();
      const c = d.cleaned || {};
      toast('清理完成：明细 ' + (c.probes || 0) + ' 条 / 聚合 ' + (c.rollups || 0) +
        ' 行 / 事件 ' + (c.incidents || 0) + ' 条' +
        (c.logs && c.logs.files ? ' / 归档 ' + c.logs.files + ' 个文件' : ''), 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  document.addEventListener('click', async (e) => {
    const bulkBtn = e.target.closest('[data-bulk]');
    if (bulkBtn) {
      const bulkAct = bulkBtn.dataset.bulk;
      if (bulkAct === 'bulk-clear') {
        picked.clear();
        renderChannels();
        return;
      }
      const ids = Array.from(picked);
      if (!ids.length) return;

      if (bulkAct === 'bulk-export') {
        openImportPicker(Array.from(picked), { preselect: true, title: '批量导到测速页' });
        return;
      }

      if (bulkAct === 'bulk-enable' || bulkAct === 'bulk-disable') {
        const enabled = bulkAct === 'bulk-enable';
        bulkBtn.disabled = true;
        let ok = 0;
        let fail = 0;
        for (const channelId of ids) {
          try {
            await api('/channels/' + channelId, { method: 'PATCH', body: JSON.stringify({ enabled }) });
            ok++;
          } catch { fail++; }
        }
        bulkBtn.disabled = false;
        toast('已' + (enabled ? '启用' : '停用') + ' ' + ok + ' 个渠道' + (fail ? '（' + fail + ' 个失败）' : ''), fail ? 'err' : 'ok');
        await loadChannels();
        return;
      }

      if (bulkAct === 'bulk-delete') {
        if (!confirm('删除选中的 ' + ids.length + ' 个渠道及其全部模型、历史与事件？此操作不可恢复。')) return;
        bulkBtn.disabled = true;
        let ok = 0;
        let fail = 0;
        for (const channelId of ids) {
          try {
            await api('/channels/' + channelId, { method: 'DELETE' });
            ok++;
          } catch { fail++; }
        }
        bulkBtn.disabled = false;
        picked.clear();
        toast('已删除 ' + ok + ' 个渠道' + (fail ? '（' + fail + ' 个失败）' : ''), fail ? 'err' : 'ok');
        await loadChannels();
        return;
      }
      return;
    }

    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    try {
      if (act === 'edit') return fillForm(id);

      if (act === 'qq-reconnect') {
        btn.disabled = true;
        try {
          await api('/qq/reconnect', { method: 'POST', body: '{}' });
          await loadQQStatus();
          renderNotify();
          toast('已触发重连，几秒后看状态', '');
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (act === 'to-speed') {
        const c = channels.find((x) => x.id === id);
        if (!c) return;
        openImportPicker([id], { preselect: true, title: '导出「' + c.name + '」' });
        return;
      }

      if (act === 'toggle') {
        const c = channels.find((x) => x.id === id);
        if (!c) return;
        await api('/channels/' + id, { method: 'PATCH', body: JSON.stringify({ enabled: !c.enabled }) });
        return loadChannels();
      }

      if (act === 'del') {
        const c = channels.find((x) => x.id === id);
        if (!c) return;
        if (!confirm('删除渠道「' + c.name + '」及其全部模型、历史与事件？此操作不可恢复。')) return;
        await api('/channels/' + id, { method: 'DELETE' });
        toast('已删除', 'ok');
        return loadChannels();
      }

      if (act === 'add-model') {
        const input = document.querySelector('[data-model-input="' + CSS.escape(id) + '"]');
        const model = input ? input.value.trim() : '';
        if (!model) return toast('先填模型名', 'err');
        await api('/channels/' + id + '/targets', { method: 'POST', body: JSON.stringify({ models: model }) });
        toast('已添加模型，首次探测会在一分钟内开始', 'ok');
        return loadChannels();
      }

      if (act === 'test') {
        const t = targetInfo(id);
        const label = t ? (t.channelName + ' / ' + t.model) : id;
        btn.disabled = true;
        const old = btn.textContent;
        btn.textContent = '测试中…';
        try {
          const d = await api('/targets/' + id + '/probe', { method: 'POST', body: JSON.stringify({ level: 'l3' }) });
          openModal('L3 测试 · ' + label,
            '<div class="probe-card">' + probeHtml(d.result, true) + '</div>' +
            '<div class="m-hint" style="margin-top:8px;">state=' + esc(d.state || '—') +
            ' · 分数 ' + (d.score ?? '—') + ' · 这次结果已写入历史</div>');
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          btn.disabled = false;
          btn.textContent = old;
        }
        return loadChannels();
      }

      if (act === 'history') {
        const t = targetInfo(id);
        return openHistory(id, t ? (t.channelName + ' / ' + t.model) : id);
      }

      if (act === 'edit-target') {
        const t = targetInfo(id);
        if (!t) return;
        const iv = prompt('探测间隔（秒，30–86400）', String(t.intervalSec));
        if (iv == null) return;
        const to = prompt('单次探测超时（毫秒，1000–180000）', String(t.timeoutMs || 30000));
        if (to == null) return;
        await api('/targets/' + id, {
          method: 'PATCH',
          body: JSON.stringify({ intervalSec: Number(iv), timeoutMs: Number(to) })
        });
        toast('已更新探测间隔与超时', 'ok');
        return loadChannels();
      }

      if (act === 'toggle-target') {
        const enabled = btn.dataset.enabled === '1';
        await api('/targets/' + id, { method: 'PATCH', body: JSON.stringify({ enabled: !enabled }) });
        return loadChannels();
      }

      if (act === 'del-target') {
        if (!confirm('删除这个模型目标及其历史？')) return;
        await api('/targets/' + id, { method: 'DELETE' });
        return loadChannels();
      }

      if (act === 'ack') {
        await api('/incidents/' + id + '/ack', { method: 'POST', body: JSON.stringify({ by: 'admin' }) });
        return loadIncidents();
      }

      if (act === 'edit-notify') {
        const n = notify.find((x) => x.id === id);
        if (!n) return;
        editingNotify = n.id;
        $('notifyFormTitle').textContent = '编辑通知出口';
        $('saveNotify').textContent = '保存修改';
        $('cancelNotifyEdit').hidden = false;
        $('n-name').value = n.name;
        $('n-type').value = n.type;
        $('n-url').value = n.url;
        const cfg = n.config || {};
        $('n-qq-token').value = cfg.accessToken || '';
        $('n-qq-type').value = cfg.targetType === 'private' ? 'private' : 'group';
        $('n-qq-id').value = cfg.targetId || '';
        $('n-qqo-appid').value = cfg.appId || '';
        $('n-qqo-secret').value = '';
        $('n-qqo-secret').placeholder = cfg.hasSecret
          ? ('已保存 ' + cfg.appSecretMasked + '，留空不修改')
          : '开放平台 → 开发管理';
        $('n-qqo-type').value = cfg.targetType === 'c2c' ? 'c2c' : 'group';
        $('n-qqo-id').value = cfg.targetId || '';
        $('n-qqo-sandbox').checked = !!cfg.sandbox;
        $('n-qqo-passive').checked = cfg.usePassive !== false;
        syncNotifyTypeFields();
        const evs = notifyEvents(n);
        document.querySelectorAll('.n-event').forEach((x) => { x.checked = evs.includes(x.value); });
        $('n-name').focus();
        return;
      }

      if (act === 'toggle-notify') {
        await api('/notify-targets/' + id, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: btn.dataset.enabled !== '1' })
        });
        return loadNotify();
      }

      if (act === 'test-notify') {
        btn.disabled = true;
        btn.textContent = '发送中…';
        try {
          const d = await api('/notify-targets/' + id + '/test', { method: 'POST', body: '{}' });
          toast(d.ok ? '测试消息已发出' : ('发送失败：' + (d.result && d.result.error)), d.ok ? 'ok' : 'err');
          await loadNotify();
        } finally {
          btn.disabled = false;
          btn.textContent = '发测试';
        }
        return;
      }

      if (act === 'del-notify') {
        if (!confirm('删除这个通知出口？')) return;
        await api('/notify-targets/' + id, { method: 'DELETE' });
        if (editingNotify === id) resetNotifyForm();
        return loadNotify();
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  refreshAll();
  /* 侧栏「系统」分组深链：?tab=notify / settings / incidents */
  {
    const initTab = new URLSearchParams(location.search).get('tab');
    if (initTab === 'incidents' || initTab === 'notify' || initTab === 'settings') switchTab(initTab);
  }
  /* 带 ?new=1 直达新增抽屉（中控台空状态的「添加渠道」用它少跳一步） */
  if (new URLSearchParams(location.search).get('new') === '1') {
    resetForm();
    openDrawer();
    const f = $('f-name');
    if (f) f.focus();
  }
  setInterval(() => {
    const el = document.activeElement;
    if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return; // 正在输入时不要重绘，避免清空
    if (currentTab === 'channels' && !editing) loadChannels().catch(() => {});
  }, 20000);
