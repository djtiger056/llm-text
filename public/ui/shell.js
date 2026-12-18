(function () {
  'use strict';
  const query = new URLSearchParams(location.search);
  // /legacy/*.html 是重构前的静态备份，本身就不该套外壳
  if (location.pathname.indexOf('/legacy/') === 0) return;
  const file = location.pathname.split('/').pop() || 'index.html';
  const page = file.replace('.html', '') || 'index';
  // ?legacy=1 直接跳到真正的旧版文件；只取消外壳会得到一个没有导航的新版页面，容易误解。
  if (query.get('legacy') === '1') {
    const legacyPages = ['index', 'concurrency', 'tools', 'verify', 'eval', 'chat', 'tts', 'pipeline', 'voice', 'monitor', 'wall'];
    if (legacyPages.indexOf(page) >= 0) {
      const target = new URL(location.href);
      target.pathname = '/legacy/' + page + '.html';
      target.searchParams.delete('legacy');
      location.replace(target.pathname + target.search + target.hash);
    }
    return;
  }
  if (page.startsWith('legacy')) return;
  const pages = [
    { group: '观测', items: [
      { id: 'wall', href: '/wall.html', label: '中控台', icon: 'grid', title: '实时运行中控台', eyebrow: 'OBSERVE / OVERVIEW' },
      { id: 'monitor', href: '/monitor.html', label: '渠道监控', icon: 'channel', title: '渠道资产与事件', eyebrow: 'OBSERVE / CHANNELS' },
      { id: 'costs', href: '/monitor.html?tab=costs', label: '探测费用', icon: 'activity', title: '探测费用', eyebrow: 'OBSERVE / COSTS' },
      { id: 'ha', href: '/ha.html', label: '高可用路由', icon: 'pipeline', title: '高可用路由中控台', eyebrow: 'OBSERVE / HA ROUTING' }
    ] },
    { group: '诊断', items: [
      { id: 'index', href: '/index.html', label: '速度测试', icon: 'speed', title: '模型速度测试', eyebrow: 'DIAGNOSE / LATENCY' },
      { id: 'concurrency', href: '/concurrency.html', label: '并发压测', icon: 'concurrency', title: '并发压测工作台', eyebrow: 'DIAGNOSE / LOAD' },
      { id: 'tools', href: '/tools.html', label: '工具调用', icon: 'tools', title: '工具调用诊断', eyebrow: 'DIAGNOSE / TOOLS' },
      { id: 'verify', href: '/verify.html', label: '模型验真', icon: 'verify', title: '模型验真工作台', eyebrow: 'DIAGNOSE / IDENTITY' },
      { id: 'eval', href: '/eval.html', label: '语言评估', icon: 'eval', title: '语言质量评估', eyebrow: 'DIAGNOSE / QUALITY' }
    ] },
    { group: '体验', items: [
      { id: 'chat', href: '/chat.html', label: '聊天测试', icon: 'chat', title: '聊天体验工作台', eyebrow: 'EXPERIENCE / CHAT' },
      { id: 'tts', href: '/tts.html', label: '语音合成', icon: 'audio', title: '语音合成工作台', eyebrow: 'EXPERIENCE / TTS' },
      { id: 'pipeline', href: '/pipeline.html', label: '链路联调', icon: 'pipeline', title: '语音链路联调', eyebrow: 'EXPERIENCE / PIPELINE' },
      { id: 'voice', href: '/voice.html', label: '语音对话', icon: 'voice', title: '实时语音对话', eyebrow: 'EXPERIENCE / VOICE' },
      { id: 'pipecat-voice', href: '/pipecat-voice.html', label: 'Pipecat 实时语音', icon: 'voice', title: 'Pipecat 实时语音验证', eyebrow: 'EXPERIENCE / PIPECAT' }
    ] },
    { group: '系统', items: [
      { id: 'notify', href: '/monitor.html?tab=notify', label: '通知出口', icon: 'alert', title: '通知出口', eyebrow: 'SYSTEM / NOTIFY' },
      { id: 'settings', href: '/monitor.html?tab=settings', label: '存储与设置', icon: 'settings', title: '存储与设置', eyebrow: 'SYSTEM / SETTINGS' }
    ] }
  ];
  const flat = pages.flatMap(g => g.items);
  const tab = query.get('tab');
  const current = (tab && flat.find(p => p.id === tab))
    || flat.find(p => p.id === page)
    || { id: page, label: page, title: document.title, eyebrow: 'LLM OPS' };
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ico = name => window.LLMUI && LLMUI.icon ? LLMUI.icon(name) : '';
  document.body.classList.add('ui-shell', 'ui-page-' + page);
  document.body.dataset.page = page;
  const sharedStyles = ['tokens.css', 'components.css', 'shell.css'];
  if (page !== 'monitor' && page !== 'wall') sharedStyles.push('workbench.css');
  sharedStyles.forEach(name => {
    if (document.querySelector('link[data-ui-style="' + name + '"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/ui/' + name;
    link.dataset.uiStyle = name;
    document.head.appendChild(link);
  });
  const aside = document.createElement('aside');
  aside.className = 'ui-sidebar';
  aside.setAttribute('aria-label', '主导航');
  aside.innerHTML = '<a class="ui-brand" href="/wall.html"><span class="ui-brand-mark">' + ico('activity') + '</span><span class="ui-brand-copy"><b>LLM OPS</b><span>CONTROL WORKBENCH</span></span></a>' +
    '<nav class="ui-nav">' + pages.map(group => '<section class="ui-nav-group"><div class="ui-nav-title">' + group.group + '</div>' + group.items.map(item => '<a class="ui-nav-link' + (item.id === current.id ? ' active' : '') + '" href="' + item.href + '"' + (item.id === current.id ? ' aria-current="page"' : '') + '>' + ico(item.icon) + '<span>' + item.label + '</span></a>').join('') + '</section>').join('') + '</nav>' +
    '<div class="ui-sidebar-foot"><button class="ui-nav-link" type="button" id="uiLegacy" style="width:100%;border:0;background:transparent;cursor:pointer">' + ico('history') + '<span>返回原版页面</span></button></div>';
  const top = document.createElement('header');
  top.className = 'ui-topbar';
  top.innerHTML = '<button class="ui-icon-btn ui-menu-toggle" id="uiMenu" type="button" aria-label="打开导航" aria-expanded="false">' + ico('menu') + '</button>';
  if (page === 'wall') {
    top.appendChild($('wallHeader'));
    aside.querySelector('.ui-sidebar-foot').prepend($('backLink'));
    aside.id = 'wallNav';
    top.querySelector('#uiMenu').setAttribute('aria-controls', aside.id);
  } else {
    top.insertAdjacentHTML('beforeend',
    '<div class="ui-page-id"><div class="eyebrow">' + esc(current.eyebrow) + '</div><h1>' + esc(current.title) + '</h1></div><div class="ui-topbar-spacer"></div>' +
    '<div class="ui-context"><label for="uiChannel">当前渠道</label><select class="ui-channel-select" id="uiChannel" aria-label="全局渠道上下文"><option value="">未选择渠道</option></select></div>' +
    '<button class="ui-btn ghost ui-command-open" id="uiCommandOpen" type="button" aria-label="打开命令面板">' + ico('search') + '<span>搜索与跳转</span><kbd>⌘ K</kbd></button>' +
    '<a class="ui-icon-btn ui-legacy-link" id="uiLegacyTop" href="?legacy=1" title="打开原版页面" aria-label="打开原版页面">' + ico('external') + '</a>');
    top.querySelector('#uiLegacyTop').href = legacyUrl();
  }
  const backdrop = document.createElement('div');
  backdrop.className = 'ui-mobile-backdrop';
  document.body.prepend(top);
  document.body.prepend(aside);
  document.body.appendChild(backdrop);
  // 每个页面都有重构前的静态备份，统一指向 /legacy/<page>.html
  function legacyUrl() { return '/legacy/' + page + '.html'; }
  $('uiLegacy').addEventListener('click', () => { location.href = legacyUrl(); });
  function setMenu(open) {
    document.body.classList.toggle('ui-nav-open', open);
    $('uiMenu').setAttribute('aria-expanded', String(open));
    if (page === 'wall') {
      if (open) aside.querySelector('[aria-current]')?.focus();
      else if (aside.contains(document.activeElement)) $('uiMenu').focus();
    }
  }
  $('uiMenu').addEventListener('click', () => setMenu(!document.body.classList.contains('ui-nav-open')));
  backdrop.addEventListener('click', () => setMenu(false));

  function $(id) { return document.getElementById(id); }
  function localChannels() {
    if (page === 'wall') return [];
    try { const list = JSON.parse(localStorage.getItem('llm-channels-v1') || '[]'); return Array.isArray(list) ? list : []; } catch { return []; }
  }
  let contextChannels = localChannels();
  const select = $('uiChannel');
  function renderContext() {
    const old = select.value;
    select.innerHTML = '<option value="">未选择渠道</option>' + contextChannels.map(c => '<option value="' + esc(c.id) + '">' + esc(c.name || c.url || '未命名') + ' · ' + esc(c.model || '') + '</option>').join('');
    let last = '';
    try { last = localStorage.getItem('llm-last-channel-v1') || ''; } catch {}
    select.value = contextChannels.some(c => c.id === old) ? old : (contextChannels.some(c => c.id === last) ? last : '');
  }
  if (select) renderContext();
  select?.addEventListener('change', () => {
    const cfg = contextChannels.find(c => c.id === select.value);
    if (!cfg || !window.LLMCommon) return;
    const mapPage = page === 'index' ? 'index' : page;
    if (LLMCommon.applyConfig) LLMCommon.applyConfig(mapPage, cfg);
    if (LLMCommon.setLastId) LLMCommon.setLastId(cfg.id);
    document.dispatchEvent(new CustomEvent('llm:channel-change', { detail: cfg }));
    if (LLMCommon.toast) LLMCommon.toast('已切换到 ' + (cfg.name || cfg.model), 'ok');
  });

  const mask = document.createElement('div');
  mask.className = 'ui-command-mask';
  mask.hidden = true;
  mask.innerHTML = '<section class="ui-command" role="dialog" aria-modal="true" aria-label="命令面板"><div class="ui-command-search">' + ico('search') + '<input id="uiCommandInput" type="search" placeholder="搜索页面、渠道或模型…" autocomplete="off" aria-label="搜索命令"><kbd>Esc</kbd></div><div class="ui-command-list" id="uiCommandList"></div><div class="ui-command-foot"><span>↑↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span></div></section>';
  document.body.appendChild(mask);
  const input = $('uiCommandInput');
  const list = $('uiCommandList');
  let commands = [], filtered = [], selected = 0, previousFocus = null;
  function rebuildCommands() {
    contextChannels = localChannels();
    commands = flat.map(p => ({ type: '页面', label: p.label, hint: p.eyebrow, icon: p.icon, run: () => { location.href = p.href; } })).concat(contextChannels.map(c => ({ type: '渠道', label: c.name || c.url, hint: c.model, icon: 'channel', run: () => { select.value = c.id; select.dispatchEvent(new Event('change')); } })));
    commands.push({ type: '操作', label: '打开原版页面', hint: '回退当前页面', icon: 'history', run: () => { location.href = legacyUrl(); } });
  }
  function renderCommands() {
    const q = input.value.trim().toLowerCase();
    filtered = commands.filter(c => (c.label + ' ' + c.hint + ' ' + c.type).toLowerCase().includes(q)).slice(0, 14);
    selected = Math.min(selected, Math.max(0, filtered.length - 1));
    if (!filtered.length) { list.innerHTML = '<div class="ui-command-empty">没有匹配结果</div>'; return; }
    let html = '';
    let lastType = '';
    filtered.forEach((c, i) => {
      if (c.type !== lastType) { html += '<div class="ui-command-section">' + esc(c.type) + '</div>'; lastType = c.type; }
      html += '<button class="ui-command-item' + (i === selected ? ' selected' : '') + '" type="button" data-command="' + i + '">' + ico(c.icon) + '<span>' + esc(c.label) + '</span><small>' + esc(c.hint) + '</small></button>';
    });
    list.innerHTML = html || '<div class="ui-command-empty">没有匹配结果</div>';
  }
  function openCommand() { rebuildCommands(); previousFocus = document.activeElement; mask.hidden = false; input.value = ''; selected = 0; renderCommands(); input.focus(); }
  function closeCommand() { mask.hidden = true; if (previousFocus && previousFocus.focus) previousFocus.focus(); }
  $('uiCommandOpen').addEventListener('click', openCommand);
  mask.addEventListener('click', e => { if (e.target === mask) closeCommand(); const btn = e.target.closest('[data-command]'); if (btn) { const command = filtered[Number(btn.dataset.command)]; closeCommand(); if (command) command.run(); } });
  input.addEventListener('input', () => { selected = 0; renderCommands(); });
  document.addEventListener('keydown', e => {
    if (page === 'wall' && document.body.classList.contains('kiosk')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); mask.hidden ? openCommand() : closeCommand(); return; }
    if (e.key === 'Escape') { if (!mask.hidden) closeCommand(); setMenu(false); }
    if (mask.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + filtered.length) % Math.max(1, filtered.length); renderCommands(); }
    if (e.key === 'Enter' && filtered[selected]) { e.preventDefault(); const command = filtered[selected]; closeCommand(); command.run(); }
  });
  window.addEventListener('storage', e => { if (select && e.key === 'llm-channels-v1') { contextChannels = localChannels(); renderContext(); } });
  window.LLMUI = Object.assign(window.LLMUI || {}, { openCommand, currentPage: page, navigate: href => { location.href = href; } });
})();
