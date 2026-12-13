/* 高可用中控台：服务链路矩阵、就绪度、可用率热力、切换趋势、诊断与演练。 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN = new URLSearchParams(location.search).get('token') || (() => {
    try { return localStorage.getItem('llm-monitor-token-v1') || ''; } catch { return ''; }
  })();
  const TOKEN_KEY = 'llm-monitor-token-v1';
  if (TOKEN) {
    try { localStorage.setItem(TOKEN_KEY, TOKEN); } catch { /* 隐私模式忽略 */ }
  }

  const API = '/api/monitor/ha';
  const state = {
    services: [],
    targets: [],
    summary: {},
    series: [],
    suggestions: [],
    recentEvents: [],
    events: [],
    chain: [],
    draft: [],
    editing: null,
    testing: null,
    diagService: null,
    diagData: null,
    activeTab: 'chain',
    filter: 'all',
    search: '',
    token: '',
    live: false,
    updatedAt: 0,
    refreshing: false
  };

  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const SERVICE_STATUS = {
    healthy: ['ok', '健康'],
    degraded: ['warn', '降级'],
    down: ['bad', '中断'],
    paused: ['mute', '已停用'],
    empty: ['mute', '无成员'],
    unknown: ['mute', '未探测']
  };
  const MEMBER_STATE = {
    up: ['ok', '正常'],
    degraded: ['warn', '降级'],
    down: ['bad', '故障'],
    cooldown: ['cool', '熔断'],
    recovering: ['cool', '恢复中'],
    unknown: ['mute', '未探测'],
    disabled: ['mute', '停用']
  };
  const STATE_LABEL = {
    up: '正常', degraded: '降级', down: '故障',
    recovering: '恢复中', unknown: '未探测', cooldown: '熔断', disabled: '停用'
  };
  const STRATEGY = {
    ordered: '按顺序（主备）',
    round_robin: '轮询',
    weighted: '按权重',
    fastest: '最快优先'
  };
  const EVENT_META = {
    failover: ['failover', '失败转移'],
    member_down: ['down', '判定故障'],
    member_probe_fail: ['down', '探测熔断'],
    runtime_eject: ['down', '运行时熔断'],
    member_recover: ['recover', '恢复'],
    all_failed: ['allfail', '全部失败']
  };
  const MODE_LABEL = {
    probe_down: '探测故障跳过',
    cooldown: '熔断冷却',
    simulated: '手动模拟',
    client_aborted: '客户端断开',
    stream_interrupted: '流式中断',
    first_packet_timeout: '等不到首包',
    no_members: '无可用成员'
  };
  // 请求的三种终态：ok 跑完；interrupted 出了首包但没跑完（算不可用）；aborted 客户端自己取消
  const REQUEST_STATUS = {
    ok: ['ok', '成功'],
    interrupted: ['bad', '中断'],
    aborted: ['mute', '已取消'],
    failed: ['bad', '失败'],
    running: ['mute', '进行中']
  };
  // 调用链的 hop：中断用 ✕ 之外的符号，避免和「压根没连上」混在一起
  const HOP_ICON = { ok: '✓', interrupted: '⚠', skipped: '−', failed: '✕' };
  const FILTERS = [
    { key: 'all', label: '全部' },
    { key: 'healthy', label: '健康' },
    { key: 'degraded', label: '降级' },
    { key: 'down', label: '中断' },
    { key: 'paused', label: '停用' }
  ];

  /* ---------------- 工具 ---------------- */

  function dur(ms) {
    const n = Math.max(0, Number(ms) || 0);
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = Math.round(n / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m${sec % 60 ? ` ${sec % 60}s` : ''}`;
    const hour = Math.floor(min / 60);
    return `${hour}h${min % 60 ? ` ${min % 60}m` : ''}`;
  }
  function fmtMs(ms) {
    if (ms == null || !Number.isFinite(Number(ms))) return '—';
    const n = Number(ms);
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = n / 1000;
    return sec < 10 ? `${sec.toFixed(2)}s` : `${Math.round(sec)}s`;
  }
  function fmtNum(n) {
    const value = Number(n) || 0;
    return value.toLocaleString('zh-CN');
  }
  function pct(n) {
    return n == null ? '—' : `${n}%`;
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function fmtTime(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts));
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function fmtDateTime(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts));
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function fmtMinute(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts));
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function ago(ts) {
    if (!ts) return '—';
    const diff = Date.now() - Number(ts);
    if (diff < 15_000) return '刚刚';
    if (diff < 60_000) return `${Math.round(diff / 1000)} 秒前`;
    if (diff < 3600_000) return `${Math.round(diff / 60_000)} 分钟前`;
    if (diff < 86400_000) return `${Math.round(diff / 3600_000)} 小时前`;
    return `${Math.round(diff / 86400_000)} 天前`;
  }
  // rated 是后端给的「可用率分母」：扣掉客户端主动取消（aborted），
  // interrupted（首包后断流）照样留在分母里，所以半截回答会真的把可用率拉下来。
  function bucketRate(b) {
    const rated = b.rated == null ? (Number(b.total) || 0) : Number(b.rated);
    if (!rated) return null;
    return Math.round(((Number(b.ok) || 0) / rated) * 1000) / 10;
  }
  function hourTitle(b) {
    const d = new Date(Number(b.ts));
    const range = `${pad(d.getHours())}:00-${pad(d.getHours())}:59`;
    if (!b.total) return `${range} · 无请求`;
    const rate = bucketRate(b);
    // 失败与中断分开写：和顶部「失败 N / 中断 N」是同一口径
    const parts = [`成功 ${b.ok}`, `失败 ${b.failed}`];
    if (Number(b.interrupted)) parts.push(`中断 ${b.interrupted}`);
    if (Number(b.aborted)) parts.push(`取消 ${b.aborted}`);
    return `${range} · ${b.total} 次 · ${parts.join(' · ')}${rate != null ? ` · 可用 ${rate}%` : ''}`;
  }
  function heatClass(b) {
    const rate = bucketRate(b);
    if (rate == null) return 'none';
    return rate >= 99 ? 'ok' : rate >= 90 ? 'warn' : 'bad';
  }
  function availabilityClass(value) {
    if (value == null) return 'mute';
    return value >= 99 ? 'ok' : value >= 90 ? 'warn' : 'bad';
  }

  let toastTimer;
  function toast(message, type = '') {
    const el = $('toast');
    el.textContent = message;
    el.className = 'toast show ' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast ' + type; }, 3200);
  }

  async function api(path, opts = {}) {
    const headers = { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) };
    if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
    const res = await fetch(API + path, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const base = (data.error && data.error.message) || data.error || ('HTTP ' + res.status);
      throw new Error(res.status === 401
        ? `${base} · token 可能已更换，请用 /ha.html?token=xxx 打开`
        : base);
    }
    return data;
  }

  function copyText(text) {
    const value = String(text || '');
    if (!value) return;
    const done = () => toast('已复制', 'ok');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(done).catch(() => fallbackCopy(value, done));
    } else {
      fallbackCopy(value, done);
    }
  }
  function fallbackCopy(value, done) {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch { toast('复制失败，请手动选择', 'err'); }
    ta.remove();
  }

  /** 上游错误经常是整段 JSON，列表里只展示人能读的那一句 */
  function prettyError(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    let text = raw;
    const brace = raw.indexOf('{');
    if (brace >= 0) {
      try {
        const json = JSON.parse(raw.slice(brace));
        const readable = (json.error && (json.error.message || json.error.type)) || json.message;
        if (readable) text = `${raw.slice(0, brace)}${readable}`;
      } catch { /* 不是合法 JSON 就按原文展示 */ }
    }
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > 140 ? `${text.slice(0, 137)}…` : text;
  }

  function memberStateText(member) {
    if (member.state === 'cooldown' && member.cooldownLeftMs > 0) {
      return `熔断 ${Math.ceil(member.cooldownLeftMs / 1000)}s`;
    }
    if (member.state === 'down' && member.downSince) {
      return `故障 ${dur(Date.now() - member.downSince)}`;
    }
    return STATE_LABEL[member.state] || '未探测';
  }
  function stateBadge(member) {
    const [cls, label] = MEMBER_STATE[member.state] || MEMBER_STATE.unknown;
    return `<span class="ha-badge ${cls}">${esc(memberStateText(member) || label)}</span>`;
  }

  /* ---------------- 顶部状态条 ---------------- */

  function renderStatus() {
    const s = state.summary || {};
    const cooling = (Number(s.membersCooling) || 0) + (Number(s.membersDown) || 0);
    const successCls = s.successRate == null ? 'mute' : s.successRate >= 99 ? 'ok' : s.successRate >= 90 ? 'warn' : 'bad';
    const kpis = [
      {
        k: '对外服务', v: s.services || 0,
        hint: `${s.healthy || 0} 健康 · ${s.degraded || 0} 降级`,
        cls: s.down ? 'bad' : (s.degraded ? 'warn' : (s.services ? 'ok' : 'mute'))
      },
      {
        k: '服务健康', v: s.healthy || 0,
        hint: `${s.down || 0} 中断 · ${s.empty || 0} 无成员`,
        cls: s.healthy ? 'ok' : 'mute'
      },
      {
        k: '成员异常', v: cooling,
        hint: `${s.membersDown || 0} 故障 · ${s.membersCooling || 0} 冷却`,
        cls: cooling ? 'bad' : 'ok'
      },
      {
        k: '24h 可用率', v: pct(s.successRate),
        hint: `${fmtNum(s.ok)} / ${fmtNum(s.total)} 次`,
        cls: successCls
      },
      {
        k: '24h 切换', v: s.failover || 0,
        hint: `恢复 ${s.recover24h || 0} 次`,
        cls: s.failover ? 'warn' : 'mute'
      },
      {
        k: '平均首包', v: fmtMs(s.avgTtft),
        hint: `总耗时 ${fmtMs(s.avgMs)}`,
        cls: 'mute'
      },
      {
        k: '平均就绪', v: s.readinessAvg == null ? '—' : s.readinessAvg,
        hint: `${s.drillOk || 0} 个服务已演练`,
        cls: s.readinessAvg == null ? 'mute' : s.readinessAvg >= 85 ? 'ok' : s.readinessAvg >= 70 ? 'warn' : 'bad'
      }
    ];
    $('kpis').innerHTML = kpis.map((item) => `
      <div class="ha-kpi" title="${esc(item.hint)}">
        <span class="ha-kpi-k">${esc(item.k)}</span>
        <span class="ha-kpi-v ${item.cls}">${esc(item.v)}</span>
      </div>`).join('');

    let cls = 'warn';
    let text = '未配置对外服务';
    if (s.services) {
      if (s.down) { cls = 'bad'; text = `${s.down} 个服务中断`; }
      else if (s.degraded) { cls = 'warn'; text = `${s.degraded} 个服务降级`; }
      else if (s.healthy) { cls = 'ok'; text = `全部服务可用 · ${s.healthy}`; }
      else { cls = 'warn'; text = '服务未启用'; }
    }
    const badge = $('sysBadge');
    badge.className = 'ha-sysbadge ' + cls;
    badge.textContent = text;

    $('updatedAt').textContent = state.updatedAt ? ago(state.updatedAt) : '—';
    $('liveDot').className = 'ha-live-dot ' + (state.live ? (s.down ? 'bad' : s.degraded ? 'warn' : 'on') : 'warn');
    $('liveText').textContent = state.live ? (s.down ? '实时 · 有中断' : '实时连接') : '已断开';
  }

  /* ---------------- 筛选 ---------------- */

  function renderFilters() {
    const counts = { all: state.services.length };
    for (const f of FILTERS) {
      if (f.key === 'all') continue;
      counts[f.key] = state.services.filter((s) => s.status === f.key).length;
    }
    $('stateFilters').innerHTML = FILTERS.map((f) => `
      <button class="ha-chip ${state.filter === f.key ? 'on' : ''}" type="button" data-filter="${f.key}">
        ${esc(f.label)}<b>${counts[f.key] || 0}</b>
      </button>`).join('');
  }

  function visibleServices() {
    let list = state.services.slice();
    if (state.filter !== 'all') list = list.filter((s) => s.status === state.filter);
    const q = state.search.trim().toLowerCase();
    if (q) {
      list = list.filter((s) => {
        const hay = [s.name, s.publicModel, ...(s.members || []).map((m) => `${m.channel} ${m.model}`)]
          .join(' ').toLowerCase();
        return hay.includes(q);
      });
    }
    return list;
  }

  /* ---------------- 服务矩阵 ---------------- */

  function primaryMember(service) {
    if (service.strategy !== 'ordered') return null;
    return (service.members || []).find((m) =>
      m.enabled && m.targetEnabled && m.channelEnabled && m.state !== 'down' && m.state !== 'cooldown') || null;
  }

  function hopChip(member, index, primaryId) {
    const stat = member.stats24h || {};
    const latency = stat.avgTtft != null ? fmtMs(stat.avgTtft)
      : (member.lastLatencyMs != null ? fmtMs(member.lastLatencyMs)
        : (member.lastTtft != null ? fmtMs(member.lastTtft) : ''));
    const sub = [member.model, memberStateText(member), latency].filter(Boolean).join(' · ');
    const flag = primaryId && member.id === primaryId ? '<span class="ha-hop-flag">主用</span>' : '';
    const title = [
      `${member.channel} · ${member.model}`,
      `状态：${STATE_LABEL[member.state] || member.state}`,
      member.lastErrorMsg ? `错误：${prettyError(member.lastErrorMsg)}` : '',
      member.lastOkAt ? `上次成功：${fmtDateTime(member.lastOkAt)}` : '尚无成功记录'
    ].filter(Boolean).join('\n');
    return `<button class="ha-hop ${esc(member.state)}" type="button" data-member="${esc(member.id)}" title="${esc(title)}">
      <span class="ha-hop-seq">${pad(index + 1)}</span>
      <span class="ha-hop-main">
        <span class="ha-hop-name">${esc(member.channel)}</span>
        <span class="ha-hop-sub">${esc(sub)}</span>
      </span>
      ${flag}
    </button>`;
  }

  function sparkline(series) {
    return (series || []).map((b) => {
      const cls = heatClass(b);
      return `<i class="${cls}" title="${esc(hourTitle(b))}"></i>`;
    }).join('');
  }

  function serviceRow(service) {
    const [statusCls, statusLabel] = SERVICE_STATUS[service.status] || SERVICE_STATUS.empty;
    const primary = primaryMember(service);
    const hops = (service.members || []).map((m, i) => hopChip(m, i, primary && primary.id)).join('<span class="ha-hop-arrow">›</span>');
    const readiness = service.readiness || { score: 0, grade: 'D', gaps: [] };
    const gradeCls = String(readiness.grade || 'd').toLowerCase();
    const stats = service.stats || {};
    const availability = service.availability;
    const availCls = availabilityClass(availability);
    const gaps = (readiness.gaps || []).slice(0, 2);
    const gapHtml = gaps.length
      ? gaps.map((g) => `<span class="ha-gap">${esc(g.need)}</span>`).join('')
        + (readiness.gaps.length > 2 ? `<span class="ha-gap">+${readiness.gaps.length - 2}</span>` : '')
      : '<span class="ha-gap ok">就绪度检查全部通过</span>';
    const tags = [
      STRATEGY[service.strategy] || service.strategy,
      `超时 ${fmtMs(service.timeoutMs)}`,
      service.cooldownSec ? `熔断 ${service.cooldownSec}s` : '熔断关闭',
      service.requireToken ? 'Key 校验' : '免 Key',
      service.skipDown ? '跳过故障成员' : '故障成员也尝试'
    ];
    const drill = service.drill;
    const drillText = drill && drill.lastOkAt ? `${ago(drill.lastOkAt)}通过`
      : (drill && drill.lastAt ? '演练失败' : '未演练');
    const drillCls = drill && drill.lastOkAt ? 'ok' : (drill && drill.lastAt ? 'bad' : '');
    const recentFails = (service.counts24h && service.counts24h.down) || 0;

    return `<article class="ha-row s-${esc(service.status)}" data-id="${esc(service.id)}" data-status="${esc(service.status)}">
      <div class="ha-row-head">
        <div class="ha-row-title">
          <span class="ha-dot ${esc(service.members.some((m) => m.state === 'up') ? 'up' : service.status === 'down' ? 'down' : service.status === 'degraded' ? 'degraded' : 'unknown')}"></span>
          <div style="min-width:0;">
            <div class="ha-row-name">${esc(service.name)} <span class="ha-badge ${statusCls}">${esc(statusLabel)}</span></div>
            <div class="ha-row-model">
              <code>${esc(service.publicModel)}</code>
              <button class="ha-copy-mini" type="button" data-copy="${esc(service.publicModel)}">复制</button>
            </div>
          </div>
        </div>
        <div class="ha-row-tags">${tags.map((t) => `<span class="ha-tag">${esc(t)}</span>`).join('')}</div>
        <div class="ha-ready" title="高可用就绪度 ${readiness.score}/100">
          <span class="ha-ready-grade ${gradeCls}">${esc(readiness.grade)}</span>
          <span class="ha-ready-copy">就绪<b>${readiness.score}</b></span>
        </div>
        <div class="ha-row-actions">
          <button class="mon-btn sm" type="button" data-act="test">自测</button>
          <button class="mon-btn sm" type="button" data-act="edit">编辑</button>
        </div>
      </div>

      <div class="ha-row-body">
        <div class="ha-chain">
          <div class="ha-chain-label">路由链路 <b>${(service.members || []).length}</b> 个成员 · ${esc(STRATEGY[service.strategy] || service.strategy)}</div>
          <div class="ha-hops">${hops || '<span class="ha-gap">还没有成员，点「编辑」把渠道模型加进来</span>'}</div>
          <div class="ha-gaps">${gapHtml}</div>
        </div>
        <div class="ha-row-stats">
          <div class="ha-stat">
            <span class="ha-stat-k">24h 可用率</span>
            <b class="ha-stat-v ${availCls}">${esc(pct(availability))}</b>
            <div class="ha-spark">${sparkline(service.series)}</div>
          </div>
          <div class="ha-stat">
            <span class="ha-stat-k">真实请求</span>
            <b class="ha-stat-v">${fmtNum(stats.total)}</b>
            <span class="ha-stat-sub">成功 ${fmtNum(stats.ok)}</span>
            <span class="ha-stat-sub">失败 ${fmtNum(stats.failed)}</span>
            ${stats.interrupted ? `<span class="ha-stat-sub" style="color:var(--ui-warn);">中断 ${fmtNum(stats.interrupted)}</span>` : ''}
          </div>
          <div class="ha-stat">
            <span class="ha-stat-k">切换 / 恢复</span>
            <b class="ha-stat-v ${stats.failover ? 'warn' : ''}">${stats.failover || 0}<span style="color:var(--ui-text-muted);font-size:10px;"> / ${(service.counts24h && service.counts24h.recover) || 0}</span></b>
            <span class="ha-stat-sub">平均 ${fmtMs(stats.avgTtft)}</span>
          </div>
        </div>
      </div>

      <footer class="ha-row-foot">
        <span class="ha-foot-item">最近切换 <b>${(service.recent || {}).failoverAt ? ago(service.recent.failoverAt) : '—'}</b></span>
        <span class="ha-foot-item">最近恢复 <b>${(service.recent || {}).recoverAt ? ago(service.recent.recoverAt) : '—'}</b></span>
        <span class="ha-foot-item ${drillCls}">演练 <b>${esc(drillText)}</b></span>
        <span class="ha-foot-item ${recentFails ? 'bad' : ''}">24h 故障 <b>${recentFails}</b></span>
        <span class="ha-foot-item">成员 <b>${service.usableMembers}/${service.liveMembers} 可用</b></span>
        <span class="ha-foot-item">${esc(service.channels)} 渠道 · ${esc(service.providers)} 服务商</span>
      </footer>
    </article>`;
  }

  function renderServices() {
    const list = visibleServices();
    $('svcCount').textContent = `${list.length} / ${state.services.length}`;
    $('serviceList').innerHTML = list.map(serviceRow).join('');
    const box = $('serviceEmpty');
    if (!state.services.length) {
      box.innerHTML = `<h3>还没有对外服务</h3>
        <p>新建一个虚拟模型，把多个渠道的同名模型按优先级接进来。对外只暴露一个 <code>model</code>，内部自动逐级兜底。</p>
        <div class="ha-empty-actions">
          <button class="mon-btn primary" type="button" id="emptyCreate">＋ 新建高可用服务</button>
          <a class="mon-btn" href="/monitor.html">去接入渠道</a>
        </div>`;
      box.hidden = false;
    } else if (!list.length) {
      box.innerHTML = '<h3>没有匹配的服务</h3><p>调整状态筛选或清空搜索关键词后再看。</p>';
      box.hidden = false;
    } else {
      box.hidden = true;
    }
  }

  /* ---------------- 待处理队列 ---------------- */

  function renderQueue() {
    const items = [];
    for (const svc of state.services) {
      const recent = svc.recent || {};
      if (svc.status === 'down') {
        const bad = (svc.members || []).find((m) => m.state === 'down' || m.state === 'cooldown');
        items.push({
          sev: 'bad', svc,
          title: `服务中断 · ${svc.name}`,
          why: bad ? `${bad.channel} · ${prettyError(bad.lastErrorMsg) || memberStateText(bad)}` : '所有成员都不可用',
          ts: recent.failAt || svc.updatedAt
        });
        continue;
      }
      if (svc.status === 'empty') {
        items.push({ sev: 'warn', svc, title: `未配置成员 · ${svc.name}`, why: '对外模型已创建，但没有可路由的渠道', ts: svc.createdAt });
        continue;
      }
      if (svc.status === 'degraded') {
        items.push({
          sev: 'warn', svc,
          title: `服务降级 · ${svc.name}`,
          why: `${svc.usableMembers}/${svc.liveMembers} 个成员可用，备用正在承接 · ${svc.publicModel}`,
          ts: recent.failoverAt || recent.failAt || svc.updatedAt
        });
      }
      for (const m of svc.members || []) {
        if (m.state !== 'down' && m.state !== 'cooldown') continue;
        items.push({
          sev: m.state === 'cooldown' ? 'cool' : 'bad',
          svc,
          title: `${m.state === 'down' ? '成员故障' : '成员熔断'} · ${m.channel}`,
          why: `${m.model} · ${prettyError(m.lastErrorMsg) || memberStateText(m)}`,
          ts: m.lastFailAt || m.ejectedUntil || m.lastProbeAt || svc.updatedAt
        });
      }
    }
    items.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
    $('queueCount').textContent = items.length;
    const shown = items.slice(0, 8);
    $('queueList').innerHTML = shown.length
      ? shown.map((item) => `
        <button class="ha-q ${item.sev}" type="button" data-svc="${esc(item.svc.id)}">
          <span class="ha-q-dot"></span>
          <span class="ha-q-main">
            <span class="ha-q-title">${esc(item.title)}</span>
            <span class="ha-q-why" title="${esc(item.why)}">${esc(item.why)}</span>
          </span>
          <span class="ha-q-time">${esc(ago(item.ts))}</span>
        </button>`).join('')
      : `<div class="ha-q-empty"><b>没有待处理事项</b><span>所有服务与成员都按预期运行</span></div>`;
  }

  /* ---------------- 可组合建议 ---------------- */

  function renderSuggestions() {
    const list = state.suggestions || [];
    $('sugCount').textContent = list.length;
    $('sugList').innerHTML = list.length
      ? list.map((sug) => `
        <div class="ha-sug">
          <div class="ha-sug-head">
            <b title="${esc(sug.model)}">${esc(sug.model)}</b>
            <span class="ha-sug-score">可组网 ${sug.score}</span>
          </div>
          <div class="ha-sug-meta">${sug.count} 个渠道模型 · ${sug.channels} 个渠道 · ${sug.providers} 个服务商 · 当前 ${sug.up} 个可用</div>
          <div class="ha-sug-track">${(sug.targets || []).slice(0, 4).map((t) =>
            `<span class="ha-sug-node ${t.state === 'down' ? 'down' : t.state === 'up' ? 'up' : ''}" title="${esc(t.channel)} · ${esc(t.model)}">${esc(t.channel)}</span>`).join('')}
            ${sug.targets.length > 4 ? `<span class="ha-sug-node">+${sug.targets.length - 4}</span>` : ''}
          </div>
          <button class="ha-sug-btn" type="button" data-compose="${esc(sug.model)}">用它组建高可用链路 →</button>
        </div>`).join('')
      : '<div class="ha-sug-empty">监控里还没有「同名模型出现在多个渠道」的组合。<br>先在渠道监控里接入至少两个渠道的同一个模型。</div>';
  }

  /* ---------------- 最近事件 ---------------- */

  function renderFeed() {
    const rows = (state.recentEvents || []).slice(0, 5);
    $('feedCount').textContent = (state.recentEvents || []).length;
    $('feedList').innerHTML = rows.length
      ? rows.map((e) => {
        const [cls, label] = EVENT_META[e.type] || ['failover', e.type];
        return `<button class="ha-feed-item" type="button" data-svc="${esc(e.serviceId || '')}" ${e.requestId ? `data-req="${esc(e.requestId)}"` : ''}>
          <span class="ha-feed-dot ${cls}"></span>
          <span class="ha-feed-main">
            <span class="ha-feed-title">${esc(label)}${e.channel ? ` · ${esc(e.channel)}` : ''}</span>
            <span class="ha-feed-sub" title="${esc(prettyError(e.detail))}">${esc(prettyError(e.detail) || '—')}</span>
          </span>
          <time>${fmtMinute(e.ts)}</time>
        </button>`;
      }).join('')
      : '<div class="ha-q-empty"><b>暂无事件</b><span>故障、切换与恢复会实时出现在这里</span></div>';
  }

  /* ---------------- 热力图 / 趋势 ---------------- */

  function renderHeat() {
    const panel = $('heatPanel');
    const head = `<div class="ha-panel-head"><h2>24 小时可用率</h2><span class="ha-count">按小时 · 真实流量</span></div>`;
    if (!state.services.length) {
      panel.innerHTML = head + '<div class="ha-empty slim"><p>有对外服务并产生流量后，这里会显示逐小时可用率。</p></div>';
      return;
    }
    const series = state.services[0].series || [];
    const ticks = series.map((b, i) =>
      `<span class="ha-heat-tick">${i % 3 === 0 ? pad(new Date(b.ts).getHours()) : ''}</span>`).join('');
    const rows = state.services.map((svc) => {
      const cells = (svc.series || []).map((b) =>
        `<i class="ha-heat-cell ${heatClass(b)}" title="${esc(svc.name)} · ${esc(hourTitle(b))}"></i>`).join('');
      return `<span class="ha-heat-lab" data-svc="${esc(svc.id)}" title="${esc(svc.name)}">${esc(svc.name)}<small>${esc(pct(svc.availability))}</small></span>${cells}`;
    }).join('');
    const totals = (state.series || []).reduce((acc, b) => {
      acc.total += Number(b.total) || 0;
      acc.failed += Number(b.failed) || 0;
      acc.interrupted += Number(b.interrupted) || 0;
      const rate = bucketRate(b);
      if (rate != null && (acc.worst == null || rate < acc.worst)) acc.worst = rate;
      return acc;
    }, { total: 0, failed: 0, interrupted: 0, worst: null });
    panel.innerHTML = head
      + `<div class="ha-heat-body"><div class="ha-heat-grid"><span class="ha-heat-tick"></span>${ticks}${rows}</div></div>`
      + `<div class="ha-heat-foot">
          <span><i class="ok"></i>≥99%</span>
          <span><i class="warn"></i>90-99%</span>
          <span><i class="bad"></i>&lt;90%</span>
          <span><i class="none"></i>无请求</span>
          <span class="ha-heat-sum">24h ${fmtNum(totals.total)} 次 · 失败 ${fmtNum(totals.failed)}${totals.interrupted ? ` · 中断 ${fmtNum(totals.interrupted)}` : ''}${totals.worst != null ? ` · 最低 ${totals.worst}%` : ''}</span>
        </div>`;
  }

  function trendBuckets() {
    if (state.series && state.series.length) return state.series;
    const length = Math.max(0, ...state.services.map((s) => (s.series || []).length));
    return Array.from({ length }, (_, i) => {
      let ts = 0;
      let failover = 0;
      for (const svc of state.services) {
        const b = (svc.series || [])[i] || {};
        ts = ts || b.ts || 0;
        failover += Number(b.failover) || 0;
      }
      return { ts, failover, recover: 0 };
    });
  }

  function renderTrend() {
    const panel = $('trendPanel');
    const buckets = trendBuckets();
    const totalFo = buckets.reduce((n, b) => n + (Number(b.failover) || 0), 0);
    const totalRc = buckets.reduce((n, b) => n + (Number(b.recover) || 0), 0);
    const head = `<div class="ha-panel-head"><h2>切换与恢复</h2><span class="ha-count">24h · 切换 ${totalFo} · 恢复 ${totalRc}</span></div>`;
    if (!buckets.length) {
      panel.innerHTML = head + '<div class="ha-empty slim"><p>有流量后这里会显示每小时的失败转移与恢复次数。</p></div>';
      return;
    }
    const max = Math.max(1, ...buckets.map((b) => Math.max(Number(b.failover) || 0, Number(b.recover) || 0)));
    const chart = buckets.map((b, i) => {
      const fo = Number(b.failover) || 0;
      const rc = Number(b.recover) || 0;
      const d = new Date(b.ts);
      const label = i % 3 === 0 ? pad(d.getHours()) : '';
      return `<div class="ha-col" title="${pad(d.getHours())}:00 · 切换 ${fo} · 恢复 ${rc}">
        <div class="ha-col-bars">
          <i class="ha-col-bar fo" style="height:${fo ? Math.max(4, (fo / max) * 100) : 0}%"></i>
          <i class="ha-col-bar rc" style="height:${rc ? Math.max(4, (rc / max) * 100) : 0}%"></i>
        </div>
        <span class="ha-col-lab">${label}</span>
      </div>`;
    }).join('');
    panel.innerHTML = head
      + (totalFo || totalRc
        ? `<div class="ha-trend-body"><div class="ha-trend-chart">${chart}</div></div>`
        : '<div class="ha-trend-empty">24 小时内没有发生切换或恢复</div>')
      + `<div class="ha-trend-foot">
          <span><i style="background:rgba(243,189,91,.75);"></i>失败转移</span>
          <span><i style="background:rgba(85,214,160,.65);"></i>成员恢复</span>
          <span style="margin-left:auto;">峰值 ${max} 次/小时</span>
        </div>`;
  }

  /* ---------------- 日志 ---------------- */

  function chainHop(status, channel, title) {
    // 首包后断流的 hop 要单独可见：它既不是「成功」，也不是「没连上」
    const icon = HOP_ICON[status] || '−';
    return `<span class="ha-chain-hop ${esc(status)}" title="${esc(title || channel)}"><span>${esc(channel)}</span><i>${icon}</i></span>`;
  }
  function chainMini(request) {
    const chain = request.chain || [];
    if (!chain.length) return '<span class="ha-chain-more">无尝试记录</span>';
    const shown = chain.slice(0, 4);
    return `<div class="ha-chain-mini">${shown.map((a, i) =>
      `${i ? '<span class="ha-chain-arrow">→</span>' : ''}${chainHop(a.status, a.channel, `${a.channel || ''} · ${a.model || ''}${a.reason ? ` · ${MODE_LABEL[a.reason] || a.reason}` : ''}`)}`
    ).join('')}${chain.length > shown.length ? `<span class="ha-chain-more">+${chain.length - shown.length}</span>` : ''}</div>`;
  }

  function renderChain() {
    const rows = state.chain || [];
    $('chainEmpty').hidden = rows.length > 0;
    $('chainBody').innerHTML = rows.map((r) => {
      const ok = r.status === 'ok';
      // 首包后断流曾经被记成「成功·中断」，现在有独立终态，直接在列表上显示清楚：
      // 用户只收到半截回答，这一行不该看起来像成功。
      const [badge, label] = REQUEST_STATUS[r.status] || ['bad', r.status || '失败'];
      return `<tr class="${ok ? 'ha-row-ok' : 'ha-row-failed'}" data-request="${esc(r.id)}">
        <td class="t">${fmtTime(r.ts)}</td>
        <td class="model" title="${esc(r.serviceName)}">${esc(r.serviceName)}<small>${esc(r.publicModel)}</small></td>
        <td><span class="ha-badge ${badge}">${esc(label)}</span></td>
        <td>${chainMini(r)}</td>
        <td class="num">${fmtMs(r.totalMs)}${r.ttftMs != null ? `<br><span style="color:var(--ui-text-muted);font-size:9.5px;">首包 ${fmtMs(r.ttftMs)}</span>` : ''}</td>
        <td><span class="ha-badge mute">${r.source === 'test' ? '自测' : '代理'}</span></td>
        <td class="actions"><button class="ha-mini-btn" type="button" data-open="${esc(r.id)}" title="查看详情">›</button></td>
      </tr>`;
    }).join('');
  }

  function renderEvents() {
    const rows = state.events || [];
    $('eventEmpty').hidden = rows.length > 0;
    $('eventList').innerHTML = rows.map((e) => {
      const [cls, label] = EVENT_META[e.type] || ['failover', e.type];
      return `<div class="ha-event ${cls}">
        <div class="ha-event-time">${fmtDateTime(e.ts)}</div>
        <div class="ha-event-main">
          <div class="ha-event-title">
            <b>${esc(label)}</b>
            ${e.channel ? `<span class="ha-event-meta">${esc(e.channel)} · ${esc(e.model)}</span>` : ''}
            ${e.requestId ? `<button class="ha-copy-mini" type="button" data-open-request="${esc(e.requestId)}">查看请求</button>` : ''}
          </div>
          <div class="ha-event-detail">${esc(e.detail || '—')}</div>
          ${e.fromState || e.toState ? `<div class="ha-event-meta">${esc(STATE_LABEL[e.fromState] || e.fromState || '—')} → ${esc(STATE_LABEL[e.toState] || e.toState || '—')}</div>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  /* ---------------- 调用详情 ---------------- */

  function renderSteps(attempts) {
    if (!attempts || !attempts.length) return '<p class="mon-empty-inline">没有尝试记录</p>';
    return attempts.map((a) => {
      // interrupted 是第三态：首包已经写出去了，但整条流没跑完 —— 显示成「中断」而不是
      // 「成功」（用户只拿到半截）也不是「失败」（毕竟连上了、也出了字）。
      const status = ['ok', 'skipped', 'interrupted'].includes(a.status) ? a.status : 'failed';
      const badge = status === 'ok' ? 'ok' : status === 'skipped' ? 'mute' : (status === 'interrupted' ? 'warn' : 'bad');
      const label = status === 'ok' ? '成功' : status === 'skipped' ? '跳过' : (status === 'interrupted' ? '中断' : '失败');
      const reason = a.reason && MODE_LABEL[a.reason] ? MODE_LABEL[a.reason] : a.reason;
      return `<div class="ha-step ${status}">
        <span class="ha-step-seq">${a.seq}</span>
        <div class="ha-step-main">
          <div class="ha-step-title">
            <b>${esc(a.channel || '未命名渠道')}</b>
            <span class="ha-badge ${badge}">${label}</span>
            ${a.simulated ? '<span class="ha-badge mute">手动模拟</span>' : ''}
          </div>
          <div class="ha-step-sub">${esc(a.model || '')}${a.httpStatus ? ` · HTTP ${a.httpStatus}` : ''}${reason ? ` · ${esc(reason)}` : ''}</div>
          ${a.errorMsg ? `<div class="ha-step-err">${esc(a.errorMsg)}</div>` : ''}
        </div>
        <div class="ha-step-time">
          <b>${a.totalMs != null ? fmtMs(a.totalMs) : '—'}</b>
          ${a.ttftMs != null ? `首包 ${fmtMs(a.ttftMs)}` : ''}
        </div>
      </div>`;
    }).join('');
  }

  async function openDetail(id) {
    try {
      const data = await api('/requests/' + encodeURIComponent(id));
      const r = data.request;
      const meta = [
        ['时间', fmtDateTime(r.ts)],
        ['服务', r.serviceName],
        ['对外模型', r.publicModel],
        ['来源', r.source === 'test' ? '高可用自测' : '外部代理'],
        ['结果', (REQUEST_STATUS[r.status] || ['bad', '失败'])[1] + (r.errorKind ? `（${MODE_LABEL[r.errorKind] || r.errorKind}）` : '')],
        // 历史上（修复前）断流被写成 status='ok' + error_kind='stream_interrupted'，
        // 这次不做数据迁移（那是当时的事实）。上面这行会把原因显式标出来，
        // 用户看到的是「成功（流式中断）」而不是一个无法解释的绿点。
        ['调用次数', `${r.attempts} 次（失败 ${r.failures} · 跳过 ${r.skipped}）`],
        ['首包 / 总耗时', `${fmtMs(r.ttftMs)} / ${fmtMs(r.totalMs)}`],
        ['客户端', r.clientIp || '—']
      ];
      $('detailBody').innerHTML = `
        <div class="ha-detail-grid">${meta.map(([k, v]) =>
          `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>
        ${r.preview ? `<p class="ha-preview">用户输入：${esc(r.preview)}</p>` : ''}
        ${r.errorMsg ? `<p class="ha-preview" style="border-color:rgba(255,124,115,.35);color:var(--ui-bad);">${esc(r.errorMsg)}</p>` : ''}
        <div class="ha-chain">${renderSteps(r.chain)}</div>
        <p class="mon-hint" style="margin-top:12px;">请求 ID <code>${esc(r.id)}</code>　获胜成员 <code>${esc(r.winner || '—')}</code></p>`;
      $('detailModal').hidden = false;
    } catch (err) {
      toast(err.message || '读取调用详情失败', 'err');
    }
  }

  /* ---------------- 服务诊断 ---------------- */

  function drawerOpen(id) { return !$(id).hidden; }

  function openDrawer(id) {
    for (const other of ['editor', 'testDrawer', 'diagDrawer']) {
      if (other !== id) $(other).hidden = true;
    }
    $(id).hidden = false;
  }
  function closeDrawer(id) { $(id).hidden = true; }

  function renderDiag(service, detail) {
    if (!service) return;
    const r = service.readiness || { score: 0, grade: 'D', checks: [] };
    const [statusCls, statusLabel] = SERVICE_STATUS[service.status] || SERVICE_STATUS.empty;
    const gradeCls = String(r.grade || 'd').toLowerCase();
    $('diagTitle').textContent = `服务诊断 · ${service.name}`;
    $('diagSub').innerHTML = `<code>${esc(service.publicModel)}</code> · ${esc(STRATEGY[service.strategy] || service.strategy)} · 更新于 ${fmtDateTime(service.updatedAt)}`;

    const checks = (r.checks || []).map((c) => `
      <li class="ha-check ${c.ok ? 'ok' : 'bad'}">
        <span class="ha-check-ico">${c.ok ? '✓' : '✕'}</span>
        <span class="ha-check-main">
          <span class="ha-check-label">${esc(c.label)}</span>
          ${c.ok ? '' : `<span class="ha-check-need">${esc(c.need)}</span>`}
        </span>
        <span class="ha-check-w">+${c.weight}</span>
      </li>`).join('');

    const members = (service.members || []).map((m) => {
      const stat = m.stats24h || {};
      // 分子分母同口径（memberStatsAll 已排除 skipped 与客户端取消）；
      // 中断单独挂在 title 上，避免 ok/total 看起来比实际更好
      const rate = stat.total ? `${stat.ok}/${stat.total}` : '无流量';
      const rateTitle = stat.total
        ? `${m.channel} 24h 承接：成功 ${stat.ok} · 失败 ${stat.failed}${stat.interrupted ? ` · 中断 ${stat.interrupted}` : ''}（共 ${stat.total}）`
        : `${m.channel} 24h 没有承接真实流量`;
      return `<div class="ha-diag-member">
        <span class="ha-dot ${esc(m.state)}"></span>
        <div class="ha-diag-member-main">
          <b>${esc(m.channel)} <span class="ha-badge ${(MEMBER_STATE[m.state] || MEMBER_STATE.unknown)[0]}">${esc(memberStateText(m))}</span></b>
          <small title="${esc(prettyError(m.lastErrorMsg))}">${esc(m.model)} · ${esc(m.baseUrl || '')}${m.lastErrorMsg ? ` · ${esc(prettyError(m.lastErrorMsg))}` : ''}</small>
        </div>
        <div class="ha-diag-member-stat" title="${esc(rateTitle)}">
          <b>${esc(rate)}</b>
          ${m.lastLatencyMs != null ? fmtMs(m.lastLatencyMs) : (m.lastTtft != null ? fmtMs(m.lastTtft) : '—')}
        </div>
      </div>`;
    }).join('');

    const events = detail && detail.events && detail.events.length
      ? detail.events.slice(0, 12).map((e) => {
        const [cls, label] = EVENT_META[e.type] || ['failover', e.type];
        return `<div class="ha-event ${cls}">
          <div class="ha-event-time">${fmtDateTime(e.ts)}</div>
          <div class="ha-event-main">
            <div class="ha-event-title"><b>${esc(label)}</b>${e.channel ? `<span class="ha-event-meta">${esc(e.channel)}</span>` : ''}</div>
            <div class="ha-event-detail">${esc(e.detail || '—')}</div>
          </div>
        </div>`;
      }).join('')
      : '<p class="ha-diag-empty">近 7 天没有故障与恢复事件。</p>';

    const requests = detail && detail.requests && detail.requests.length
      ? detail.requests.map((req) => {
        const [stCls, stLabel] = REQUEST_STATUS[req.status] || ['bad', '失败'];
        const hops = (req.chain || []).map((a) => `${a.channel}${HOP_ICON[a.status] || '−'}`).join(' → ');
        return `<div class="ha-diag-req">
          <time>${fmtMinute(req.ts)}</time>
          <span class="st ${stCls === 'ok' ? 'ok' : (stCls === 'mute' ? 'mute' : 'bad')}">${esc(stLabel)}</span>
          <span class="cn" title="${esc((req.chain || []).map((a) => a.channel).join(' → '))}">${esc(hops || '—')}</span>
        </div>`;
      }).join('')
      : '<p class="ha-diag-empty">近 7 天没有调用记录。</p>';

    $('diagBody').innerHTML = `
      <div class="ha-diag-head">
        <div class="ha-diag-head-main">
          <div class="ha-row-name">${esc(service.name)} <span class="ha-badge ${statusCls}">${esc(statusLabel)}</span></div>
          <div class="ha-diag-model">
            <code>${esc(service.publicModel)}</code>
            <button class="ha-copy-mini" type="button" data-copy="${esc(service.publicModel)}">复制模型</button>
          </div>
          <div class="ha-row-tags" style="justify-content:flex-start;margin-top:6px;">
            <span class="ha-tag">${esc(STRATEGY[service.strategy] || service.strategy)}</span>
            <span class="ha-tag">超时 ${fmtMs(service.timeoutMs)}</span>
            <span class="ha-tag">熔断 ${service.cooldownSec ? service.cooldownSec + 's' : '关闭'}</span>
            <span class="ha-tag">${service.requireToken ? 'Key 校验' : '免 Key'}</span>
            <span class="ha-tag">${service.skipDown ? '跳过故障成员' : '故障成员也尝试'}</span>
          </div>
        </div>
        <div class="ha-diag-ready">
          <span class="ha-ready-grade ${gradeCls}">${esc(r.grade)}</span>
          <div class="ha-diag-score"><b>${r.score}</b><span>就绪度 / 100</span></div>
        </div>
      </div>

      <section class="ha-diag-sec">
        <h4>就绪度检查</h4>
        <ul class="ha-checks">${checks || '<li class="ha-check bad"><span class="ha-check-ico">✕</span><span class="ha-check-main"><span class="ha-check-label">还没有成员</span></span></li>'}</ul>
      </section>

      <section class="ha-diag-sec">
        <h4>路由成员 · ${(service.members || []).length}</h4>
        <div class="ha-diag-members">${members || '<p class="ha-diag-empty">还没有成员。</p>'}</div>
      </section>

      <section class="ha-diag-sec">
        <h4>24h 承接与可用率</h4>
        <div class="ha-detail-grid" style="margin-bottom:0;">
          <div><span>可用率</span><b>${esc(pct(service.availability))}</b></div>
          <div><span>真实请求</span><b>${fmtNum((service.stats || {}).total)}</b></div>
          <div><span>切换 / 恢复</span><b>${(service.stats || {}).failover || 0} / ${(service.counts24h || {}).recover || 0}</b></div>
          <div><span>最近演练</span><b>${service.drill && service.drill.lastOkAt ? ago(service.drill.lastOkAt) : '未演练'}</b></div>
        </div>
      </section>

      <section class="ha-diag-sec">
        <h4>最近事件</h4>
        <div class="ha-timeline" style="padding:0;">${events}</div>
      </section>

      <section class="ha-diag-sec">
        <h4>最近调用</h4>
        <div>${requests}</div>
      </section>`;

    $('diagTest').dataset.id = service.id;
    $('diagEdit').dataset.id = service.id;
    $('diagToggle').textContent = service.enabled ? '停用服务' : '启用服务';
    $('diagToggle').dataset.id = service.id;
    $('diagDelete').dataset.id = service.id;
  }

  async function openDiagnostics(serviceId) {
    const local = state.services.find((s) => s.id === serviceId);
    if (!local) return;
    state.diagService = local;
    state.diagData = null;
    renderDiag(local, null);
    openDrawer('diagDrawer');
    try {
      const data = await api('/services/' + encodeURIComponent(serviceId) + '/detail');
      if (!drawerOpen('diagDrawer')) return;
      state.diagService = data.service;
      state.diagData = data;
      renderDiag(data.service, data);
    } catch (err) {
      toast(err.message || '读取服务诊断失败', 'err');
    }
  }

  async function refreshDiag() {
    if (!drawerOpen('diagDrawer') || !state.diagService) return;
    try {
      const data = await api('/services/' + encodeURIComponent(state.diagService.id) + '/detail');
      state.diagService = data.service;
      state.diagData = data;
      renderDiag(data.service, data);
    } catch { /* 保持上一次渲染 */ }
  }

  /* ---------------- 编辑器 ---------------- */

  function resetEditorFields(service) {
    $('f-name').value = service ? service.name : '';
    $('f-model').value = service ? service.publicModel : '';
    $('f-strategy').value = service ? service.strategy : 'ordered';
    $('f-timeout').value = service ? service.timeoutMs : 120000;
    $('f-cooldown').value = service ? service.cooldownSec : 60;
    $('f-notes').value = service ? service.notes : '';
    $('f-enabled').checked = service ? service.enabled : true;
    $('f-token').checked = service ? service.requireToken : true;
    $('f-skipdown').checked = service ? service.skipDown : true;
    $('tokenHint').innerHTML = service && service.tokenMasked
      ? `当前密钥 <code>${esc(service.tokenMasked)}</code>；重置后旧 Key 立即失效。`
      : '创建后会生成一把 <code>sk-ha-</code> 密钥，只在这里展示一次。';
    $('rotateToken').hidden = !(service && service.id);
    $('saveHint').textContent = '';
  }

  function openEditor(service, suggestion = null) {
    state.editing = service || null;
    if (service) {
      state.draft = (service.members || []).map((m) => ({
        targetId: m.targetId,
        channel: m.channel,
        model: m.model,
        baseUrl: m.baseUrl,
        weight: m.weight,
        enabled: m.enabled
      }));
      $('editorTitle').textContent = '编辑高可用服务';
      $('editorHint').textContent = '修改成员顺序或权重后保存；调用历史与已积累的熔断状态会保留。';
      resetEditorFields(service);
    } else if (suggestion) {
      state.draft = (suggestion.targets || []).map((t) => {
        const target = state.targets.find((x) => x.id === t.id);
        return {
          targetId: t.id,
          channel: t.channel,
          model: t.model,
          baseUrl: target ? target.baseUrl : '',
          weight: 1,
          enabled: true
        };
      });
      $('editorTitle').textContent = '新建高可用服务';
      $('editorHint').textContent = `已按「${suggestion.model}」的监控结果预填 ${state.draft.length} 个渠道成员，确认后保存。`;
      resetEditorFields({
        name: `${suggestion.model} 高可用`,
        publicModel: suggestion.model,
        strategy: 'ordered',
        timeoutMs: 120000,
        cooldownSec: 60,
        notes: '',
        enabled: true,
        requireToken: true,
        skipDown: true,
        tokenMasked: ''
      });
    } else {
      state.draft = [];
      $('editorTitle').textContent = '新建高可用服务';
      $('editorHint').textContent = '对外模型名必须是客户端请求里填的 model；成员按优先级从上到下尝试。';
      resetEditorFields(null);
    }
    renderMemberEditor();
    renderTargetPicker();
    openDrawer('editor');
    setTimeout(() => $('f-name').focus(), 30);
  }

  function renderMemberEditor() {
    const list = $('memberList');
    $('memberCount').textContent = state.draft.length;
    $('memberEmptyHint').hidden = state.draft.length > 0;
    if (!state.draft.length) {
      list.innerHTML = '<p class="mon-empty-inline">还没有成员。</p>';
      return;
    }
    list.innerHTML = state.draft.map((m, i) => `
      <div class="ha-edit-member" data-idx="${i}">
        <span class="ha-order">${i + 1}</span>
        <div class="ha-edit-member-main">
          <b title="${esc(m.channel)}">${esc(m.channel)}</b>
          <small>${esc(m.model)}${m.baseUrl ? ` · ${esc(m.baseUrl)}` : ''}</small>
        </div>
        <label class="ha-weight-label">权重
          <input class="m-input ha-weight" type="number" min="1" max="100" value="${Number(m.weight) || 1}" data-weight="${i}">
        </label>
        <label class="mon-check"><input type="checkbox" ${m.enabled ? 'checked' : ''} data-enable="${i}"> 启用</label>
        <button class="ha-mini-btn" type="button" data-move="-1" data-idx="${i}" ${i === 0 ? 'disabled' : ''} title="上移">↑</button>
        <button class="ha-mini-btn" type="button" data-move="1" data-idx="${i}" ${i === state.draft.length - 1 ? 'disabled' : ''} title="下移">↓</button>
        <button class="ha-mini-btn danger" type="button" data-remove="${i}" title="移除">×</button>
      </div>`).join('');
  }

  function renderTargetPicker() {
    const used = new Set(state.draft.map((m) => m.targetId));
    const available = state.targets.filter((t) => !used.has(t.id));
    const select = $('targetPick');
    if (!available.length) {
      select.innerHTML = '<option value="">没有可添加的模型目标</option>';
      return;
    }
    const groups = new Map();
    for (const t of available) {
      if (!groups.has(t.channel)) groups.set(t.channel, []);
      groups.get(t.channel).push(t);
    }
    let html = '<option value="">选择渠道模型…</option>';
    for (const [channel, list] of groups) {
      html += `<optgroup label="${esc(channel)}">` + list.map((t) => {
        const label = `${t.model}${t.state && t.state !== 'up' ? ` · ${t.state}` : ''}${t.enabled ? '' : ' · 已停用'}`;
        return `<option value="${esc(t.id)}">${esc(label)}</option>`;
      }).join('') + '</optgroup>';
    }
    select.innerHTML = html;
  }

  function addDraftMember(targetId) {
    const target = state.targets.find((t) => t.id === targetId);
    if (!target) return;
    if (state.draft.some((m) => m.targetId === targetId)) return toast('这个模型已经在成员里了', 'err');
    state.draft.push({
      targetId: target.id,
      channel: target.channel,
      model: target.model,
      baseUrl: target.baseUrl,
      weight: 1,
      enabled: true
    });
    renderMemberEditor();
    renderTargetPicker();
  }

  async function saveService() {
    const btn = $('saveService');
    const hint = $('saveHint');
    const name = $('f-name').value.trim();
    const publicModel = $('f-model').value.trim();
    if (!publicModel) { hint.textContent = '对外模型名不能为空'; $('f-model').focus(); return; }
    if (!name) { hint.textContent = '服务名称不能为空'; $('f-name').focus(); return; }
    if (!state.draft.length && !confirm('还没有路由成员，保存后这个服务会处于「未配置成员」状态。继续？')) return;

    const payload = {
      name,
      publicModel,
      strategy: $('f-strategy').value,
      timeoutMs: Number($('f-timeout').value) || 120000,
      cooldownSec: Number($('f-cooldown').value) || 0,
      requireToken: $('f-token').checked,
      enabled: $('f-enabled').checked,
      skipDown: $('f-skipdown').checked,
      notes: $('f-notes').value.trim(),
      members: state.draft.map((m) => ({ targetId: m.targetId, weight: m.weight, enabled: m.enabled }))
    };

    btn.disabled = true;
    btn.textContent = '保存中…';
    hint.textContent = '';
    try {
      const res = state.editing
        ? await api('/services/' + encodeURIComponent(state.editing.id), { method: 'PUT', body: JSON.stringify(payload) })
        : await api('/services', { method: 'POST', body: JSON.stringify(payload) });
      closeDrawer('editor');
      if (res.token) showToken(res.token, publicModel);
      toast(state.editing ? '服务已更新' : '服务已创建', 'ok');
      await refreshAll(false);
    } catch (err) {
      hint.textContent = err.message || '保存失败';
    } finally {
      btn.disabled = false;
      btn.textContent = '保存服务';
    }
  }

  /* ---------------- 密钥 ---------------- */

  function showToken(token, model) {
    state.token = token;
    $('tokenValue').value = token;
    $('tokenTitle').textContent = model ? `服务密钥 · ${model}` : '服务密钥';
    $('tokenModal').hidden = false;
    setTimeout(() => { const input = $('tokenValue'); input.focus(); input.select(); }, 30);
  }

  async function rotateToken() {
    if (!state.editing) return;
    if (!confirm(`重置「${state.editing.name}」的 API Key？旧 Key 会立即失效。`)) return;
    try {
      const res = await api('/services/' + encodeURIComponent(state.editing.id) + '/token', { method: 'POST' });
      showToken(res.token, state.editing.publicModel);
      $('tokenHint').innerHTML = `当前密钥 <code>${esc(res.service.tokenMasked || '')}</code>；重置后旧 Key 立即失效。`;
      toast('密钥已重置', 'ok');
      await refreshAll(false);
      refreshDiag();
    } catch (err) {
      toast(err.message || '重置失败', 'err');
    }
  }

  /* ---------------- 自测 ---------------- */

  function openTest(service) {
    state.testing = service;
    $('testTitle').textContent = `高可用自测 · ${service.name}`;
    $('testHint').textContent = `用对外模型 ${service.publicModel} 发一次真实的小请求；勾选成员可以模拟它故障，不会请求该上游。`;
    $('t-prompt').value = '只回复 OK';
    $('t-max').value = '64';
    $('testResult').hidden = true;
    $('testSummary').innerHTML = '';
    $('testChain').innerHTML = '';
    $('testOutput').textContent = '';
    const members = service.members || [];
    $('simList').innerHTML = members.length
      ? members.map((m) => `<div class="ha-sim-row">
          <label><input type="checkbox" value="${esc(m.id)}"> <span>${esc(m.channel)}</span><span class="ha-member-sub">${esc(m.model)}</span></label>
          ${stateBadge(m)}
        </div>`).join('')
      : '<p class="mon-empty-inline">服务还没有成员，无法测试。</p>';
    openDrawer('testDrawer');
  }

  async function runTest() {
    if (!state.testing) return;
    const btn = $('runTest');
    btn.disabled = true;
    btn.textContent = '测试中…';
    const simulateFail = [...$('simList').querySelectorAll('input[type="checkbox"]:checked')].map((el) => el.value);
    try {
      const res = await api('/services/' + encodeURIComponent(state.testing.id) + '/test', {
        method: 'POST',
        body: JSON.stringify({
          prompt: $('t-prompt').value.trim() || '只回复 OK',
          maxTokens: Number($('t-max').value) || 64,
          simulateFail
        })
      });
      const test = res.test;
      const ok = test.ok;
      $('testSummary').innerHTML = `
        <span class="ha-badge ${ok ? 'ok' : 'bad'}">${ok ? '转移链成功' : '全部候选失败'}</span>
        <span class="ha-kv">总耗时 <b>${fmtMs(test.totalMs)}</b></span>
        ${test.winner ? `<span class="ha-kv">最终 <b>${esc(test.winner.channel)} / ${esc(test.winner.model)}</b></span>` : ''}
        <span class="ha-kv">调用 <b>${test.attempts.length}</b> 次</span>
        <span class="ha-kv">请求 <b>${esc(test.requestId)}</b></span>`;
      $('testChain').innerHTML = renderSteps(test.attempts);
      $('testOutput').textContent = test.text
        || (test.ok
          ? '（上游返回成功，但正文为空：思考模型可能把 max_tokens 用完了，可调大后重试）'
          : (test.error && test.error.message) || '');
      $('testResult').hidden = false;
      toast(ok ? '自测通过：转移链返回成功' : '自测失败：所有渠道均不可用', ok ? 'ok' : 'err');
      await refreshAll(false);
      refreshDiag();
    } catch (err) {
      toast(err.message || '测试失败', 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '开始测试';
    }
  }

  /* ---------------- 数据加载 ---------------- */

  function renderServiceOptions() {
    const options = '<option value="">全部服务</option>' + state.services.map((s) =>
      `<option value="${esc(s.id)}">${esc(s.name)} · ${esc(s.publicModel)}</option>`).join('');
    for (const id of ['chainService', 'eventService']) {
      const el = $(id);
      const old = el.value;
      el.innerHTML = options;
      if (state.services.some((s) => s.id === old)) el.value = old;
    }
  }

  async function loadOverview() {
    const data = await api('/overview');
    state.services = data.services || [];
    state.targets = data.targets || [];
    state.summary = data.summary || {};
    state.series = data.series || [];
    state.suggestions = data.suggestions || [];
    state.recentEvents = data.events || [];
    state.updatedAt = data.generatedAt || Date.now();
    renderStatus();
    renderFilters();
    renderServices();
    renderServiceOptions();
    renderQueue();
    renderSuggestions();
    renderFeed();
    renderHeat();
    renderTrend();
  }

  async function loadChain() {
    const params = new URLSearchParams();
    params.set('hours', $('chainHours').value || '24');
    params.set('limit', '80');
    if ($('chainService').value) params.set('serviceId', $('chainService').value);
    if ($('chainStatus').value) params.set('status', $('chainStatus').value);
    const data = await api('/requests?' + params.toString());
    state.chain = data.requests || [];
    renderChain();
  }

  async function loadEvents() {
    const params = new URLSearchParams();
    params.set('hours', $('eventHours').value || '72');
    params.set('limit', '120');
    if ($('eventService').value) params.set('serviceId', $('eventService').value);
    if ($('eventType').value) params.set('type', $('eventType').value);
    const data = await api('/events?' + params.toString());
    state.events = data.events || [];
    renderEvents();
  }

  async function refreshAll(quiet = true) {
    if (state.refreshing) return;
    state.refreshing = true;
    try {
      await loadOverview();
      if (state.activeTab === 'chain') await loadChain();
      else await loadEvents();
      refreshDiag();
    } catch (err) {
      if (!quiet) toast(err.message || '刷新失败', 'err');
    } finally {
      state.refreshing = false;
    }
  }

  /* ---------------- 服务操作 ---------------- */

  async function toggleService(service) {
    try {
      await api('/services/' + encodeURIComponent(service.id), {
        method: 'PUT',
        body: JSON.stringify({ enabled: !service.enabled })
      });
      toast(service.enabled ? '服务已停用' : '服务已启用', 'ok');
      await refreshAll(false);
      refreshDiag();
    } catch (err) { toast(err.message || '操作失败', 'err'); }
  }

  async function deleteService(service) {
    if (!confirm(`删除高可用服务「${service.name}」？历史调用链与事件会保留，但对外模型会立即消失。`)) return;
    try {
      await api('/services/' + encodeURIComponent(service.id), { method: 'DELETE' });
      closeDrawer('diagDrawer');
      toast('服务已删除', 'ok');
      await refreshAll(false);
    } catch (err) { toast(err.message || '删除失败', 'err'); }
  }

  /* ---------------- 交互绑定 ---------------- */

  $('endpointText').textContent = location.origin + '/v1';
  if (location.protocol === 'file:') $('fileWarn').hidden = false;

  $('openCreate').addEventListener('click', () => openEditor(null));
  $('refreshBtn').addEventListener('click', () => refreshAll(false));
  $('copyEndpoint').addEventListener('click', () => copyText(location.origin + '/v1'));

  $('stateFilters').addEventListener('click', (event) => {
    const chip = event.target.closest('[data-filter]');
    if (!chip) return;
    state.filter = chip.dataset.filter;
    renderFilters();
    renderServices();
  });

  $('svcSearch').addEventListener('input', () => {
    state.search = $('svcSearch').value;
    renderServices();
  });

  $('serviceList').addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy]');
    if (copy) { event.stopPropagation(); copyText(copy.dataset.copy); return; }
    const act = event.target.closest('[data-act]');
    const row = event.target.closest('.ha-row');
    if (!row) return;
    const service = state.services.find((s) => s.id === row.dataset.id);
    if (!service) return;
    if (act) {
      event.stopPropagation();
      if (act.dataset.act === 'test') openTest(service);
      else if (act.dataset.act === 'edit') openEditor(service);
      return;
    }
    openDiagnostics(service.id);
  });

  $('serviceEmpty').addEventListener('click', (event) => {
    if (event.target.closest('#emptyCreate')) openEditor(null);
  });

  $('queueList').addEventListener('click', (event) => {
    const item = event.target.closest('[data-svc]');
    if (item) openDiagnostics(item.dataset.svc);
  });

  $('sugList').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-compose]');
    if (!btn) return;
    const sug = state.suggestions.find((s) => s.model === btn.dataset.compose);
    if (sug) openEditor(null, sug);
  });

  $('heatPanel').addEventListener('click', (event) => {
    const lab = event.target.closest('[data-svc]');
    if (lab) openDiagnostics(lab.dataset.svc);
  });

  $('feedList').addEventListener('click', (event) => {
    const item = event.target.closest('[data-svc]');
    if (!item) return;
    if (item.dataset.req) openDetail(item.dataset.req);
    else if (item.dataset.svc) openDiagnostics(item.dataset.svc);
  });

  $('diagDrawer').addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) closeDrawer('diagDrawer');
    if (event.target.closest('[data-copy]')) copyText(event.target.closest('[data-copy]').dataset.copy);
  });

  $('diagTest').addEventListener('click', () => {
    const service = state.services.find((s) => s.id === $('diagTest').dataset.id);
    if (service) openTest(service);
  });
  $('diagEdit').addEventListener('click', () => {
    const service = state.diagService || state.services.find((s) => s.id === $('diagEdit').dataset.id);
    if (service) openEditor(service);
  });
  $('diagToggle').addEventListener('click', () => {
    const service = state.diagService;
    if (service) toggleService(service);
  });
  $('diagDelete').addEventListener('click', () => {
    const service = state.diagService;
    if (service) deleteService(service);
  });

  $('editor').addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) closeDrawer('editor');
  });
  $('testDrawer').addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) closeDrawer('testDrawer');
  });

  $('memberList').addEventListener('click', (event) => {
    const move = event.target.closest('[data-move]');
    if (move) {
      const index = Number(move.dataset.idx);
      const target = index + Number(move.dataset.move);
      if (target < 0 || target >= state.draft.length) return;
      const [item] = state.draft.splice(index, 1);
      state.draft.splice(target, 0, item);
      renderMemberEditor();
      renderTargetPicker();
      return;
    }
    const remove = event.target.closest('[data-remove]');
    if (remove) {
      state.draft.splice(Number(remove.dataset.remove), 1);
      renderMemberEditor();
      renderTargetPicker();
    }
  });

  $('memberList').addEventListener('input', (event) => {
    const weight = event.target.closest('[data-weight]');
    if (weight) {
      const index = Number(weight.dataset.weight);
      const value = Math.min(100, Math.max(1, Number(weight.value) || 1));
      state.draft[index].weight = value;
      return;
    }
    const enable = event.target.closest('[data-enable]');
    if (enable) state.draft[Number(enable.dataset.enable)].enabled = enable.checked;
  });
  $('memberList').addEventListener('change', (event) => {
    const enable = event.target.closest('[data-enable]');
    if (enable) state.draft[Number(enable.dataset.enable)].enabled = enable.checked;
  });

  $('addMember').addEventListener('click', () => {
    const targetId = $('targetPick').value;
    if (!targetId) return toast('先选一个渠道模型', 'err');
    addDraftMember(targetId);
    $('targetPick').value = '';
  });

  $('saveService').addEventListener('click', saveService);
  $('rotateToken').addEventListener('click', rotateToken);
  $('runTest').addEventListener('click', runTest);

  $('chainRefresh').addEventListener('click', () => loadChain().catch((err) => toast(err.message, 'err')));
  $('eventRefresh').addEventListener('click', () => loadEvents().catch((err) => toast(err.message, 'err')));
  $('chainService').addEventListener('change', () => loadChain().catch(() => {}));
  $('chainStatus').addEventListener('change', () => loadChain().catch(() => {}));
  $('chainHours').addEventListener('change', () => loadChain().catch(() => {}));
  $('eventService').addEventListener('change', () => loadEvents().catch(() => {}));
  $('eventType').addEventListener('change', () => loadEvents().catch(() => {}));
  $('eventHours').addEventListener('change', () => loadEvents().catch(() => {}));

  $('chainBody').addEventListener('click', (event) => {
    const row = event.target.closest('tr[data-request]');
    if (row) openDetail(row.dataset.request);
  });

  $('eventList').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-open-request]');
    if (btn) openDetail(btn.dataset.openRequest);
  });

  document.querySelectorAll('.ha-panel-head [data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll('.ha-panel-head [data-tab]').forEach((b) => {
        const on = b === btn;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', String(on));
      });
      $('chainPane').hidden = state.activeTab !== 'chain';
      $('eventsPane').hidden = state.activeTab !== 'events';
      $('chainFilters').hidden = state.activeTab !== 'chain';
      $('eventFilters').hidden = state.activeTab !== 'events';
      if (state.activeTab === 'chain') loadChain().catch(() => {});
      else loadEvents().catch(() => {});
    });
  });

  $('copyToken').addEventListener('click', () => copyText($('tokenValue').value));
  $('tokenClose').addEventListener('click', () => { $('tokenModal').hidden = true; });
  $('tokenModal').addEventListener('click', (event) => {
    if (event.target === $('tokenModal')) $('tokenModal').hidden = true;
  });
  $('detailClose').addEventListener('click', () => { $('detailModal').hidden = true; });
  $('detailModal').addEventListener('click', (event) => {
    if (event.target === $('detailModal')) $('detailModal').hidden = true;
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!$('tokenModal').hidden) { $('tokenModal').hidden = true; return; }
    if (!$('detailModal').hidden) { $('detailModal').hidden = true; return; }
    if (!$('editor').hidden) { closeDrawer('editor'); return; }
    if (!$('testDrawer').hidden) { closeDrawer('testDrawer'); return; }
    if (!$('diagDrawer').hidden) closeDrawer('diagDrawer');
  });

  /* ---------------- 实时刷新 ---------------- */

  let sseTimer = null;
  function scheduleRefresh(delay = 800) {
    if (sseTimer) return;
    sseTimer = setTimeout(() => {
      sseTimer = null;
      refreshAll(true).catch(() => {});
    }, delay);
  }

  function connectSSE() {
    if (location.protocol === 'file:' || typeof EventSource === 'undefined') return;
    const url = '/api/monitor/stream' + (TOKEN ? '?token=' + encodeURIComponent(TOKEN) : '');
    let source;
    try { source = new EventSource(url); } catch { return; }
    source.addEventListener('open', () => { state.live = true; renderStatus(); });
    source.addEventListener('error', () => { state.live = false; renderStatus(); });
    source.addEventListener('ha', () => scheduleRefresh());
    source.addEventListener('state', () => scheduleRefresh());
  }

  function tickClock() {
    const now = new Date();
    $('clock').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  }

  /* ---------------- 启动 ---------------- */

  tickClock();
  setInterval(tickClock, 1000);
  renderStatus();
  renderFilters();
  renderServices();
  renderQueue();
  renderSuggestions();
  renderFeed();
  renderHeat();
  renderTrend();
  connectSSE();
  refreshAll(false).catch((err) => toast(err.message || '加载失败', 'err'));
  setInterval(() => {
    if (!document.hidden) refreshAll(true).catch(() => {});
  }, 20_000);
})();
