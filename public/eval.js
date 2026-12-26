/* 语言能力评测前端：配置 / 跑批流 / 报告 / 人工盲评 / 校准 */
(function () {
  const $ = (id) => document.getElementById(id);
  const DIMS = ['naturalness', 'coherence', 'persona', 'emotion', 'diversity', 'writing'];
  const DIM_LABEL = {
    naturalness: '对话自然度',
    coherence: '上下文连贯',
    persona: '人设一致性',
    emotion: '情感贴合度',
    diversity: '表达多样性',
    writing: '文笔质量'
  };
  const DIM_SHORT = { naturalness: '自然', coherence: '连贯', persona: '人设', emotion: '情感', diversity: '多样', writing: '文笔' };
  const DIM_DESC = {
    naturalness: '轮长节奏、口语痕迹、助手腔',
    coherence: '事实针召回、跨轮矛盾',
    persona: '人设探针、破角色、自述冲突',
    emotion: '语气匹配、共情、不说教',
    diversity: '词面去重、句式熵、开头重复',
    writing: '套话密度、具体性、裁判 rubric'
  };

  const state = {
    options: null,
    runs: [],
    currentRun: null,
    running: false,
    activeRunId: '',
    queue: [],
    queueIndex: 0,
    humanRunId: '',
    calibRunId: '',
    humanRemaining: 0,
    humanMode: 'absolute',
    pairQueue: [],
    pairIndex: 0,
    pairProgress: null,
    pairChoice: null,
    pairwise: null,
    pairwiseAvailable: 0,
    rating: null,
    personaLocked: false
  };

  /* ---------- utils ---------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, type) {
    const host = $('toastHost');
    const el = document.createElement('div');
    el.className = 'toast-item' + (type ? ' ' + type : '');
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(-4px)';
      setTimeout(() => el.remove(), 220);
    }, type === 'err' ? 5200 : 2600);
  }

  function num(v, digits) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    return Number(v).toFixed(digits == null ? 1 : digits);
  }

  async function apiJson(url, opts) {
    const res = await fetch(url, opts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
    if (!res.ok || !json || json.ok === false) {
      throw new Error((json && json.error) || ('HTTP ' + res.status + '：' + text.slice(0, 120)));
    }
    return json;
  }

  /* ---------- 探针口径（字段与 eval/probe.js::summarizeProbes 完全一致） ---------- */

  // 与后端 probeStateOf 同逻辑：新记录读 state；旧记录布尔 hit → hit/miss；
  // 旧合成记录 type==='probe-error' → error（不算答错）。
  function probeStateOf(p) {
    if (!p || typeof p !== 'object') return 'unknown';
    if (p.state === 'hit' || p.state === 'miss' || p.state === 'unknown'
      || p.state === 'skipped' || p.state === 'error') return p.state;
    if (p.skipped === true) return 'skipped';
    if (p.type === 'probe-error' || p.state === 'probe-error') return 'error';
    if (p.hit === true) return 'hit';
    if (p.hit === false) return 'miss';
    return 'unknown';
  }

  // 只让 hit/miss 进 accuracy 分母；unknown / skipped / error 单列，绝不显示成答错
  function summarizeProbes(probes) {
    const list = Array.isArray(probes) ? probes : [];
    const counts = { hit: 0, miss: 0, unknown: 0, skipped: 0, error: 0 };
    for (const p of list) counts[probeStateOf(p)] += 1;
    const total = list.length;
    const covered = counts.hit + counts.miss;
    return {
      total,
      covered,
      hit: counts.hit,
      miss: counts.miss,
      unknown: counts.unknown,
      skipped: counts.skipped,
      error: counts.error,
      accuracy: covered ? Math.round((counts.hit / covered) * 1000) / 1000 : null,
      coverage: total ? Math.round((covered / total) * 1000) / 1000 : null
    };
  }

  // 「命中 / 可判」+ 未判/省略/失败（与后端同分母；unknown 不是错）
  function probeSummaryText(s) {
    const x = s || summarizeProbes([]);
    let text = x.hit + ' / ' + x.covered;
    const extra = [];
    if (x.unknown) extra.push('未判 ' + x.unknown);
    if (x.skipped) extra.push('省略 ' + x.skipped);
    if (x.error) extra.push('失败 ' + x.error);
    if (extra.length) text += '（' + extra.join(' · ') + '）';
    return text;
  }

  function probeAccuracyText(s) {
    if (!s || s.accuracy == null) return '—';
    return Math.round(s.accuracy * 100) + '%';
  }

  function probeStateBadge(p) {
    const st = typeof p === 'string' ? p : probeStateOf(p);
    if (st === 'hit') return '<span class="badge good">命中</span>';
    if (st === 'miss') return '<span class="badge bad">未命中</span>';
    if (st === 'skipped') return '<span class="badge muted">省略（窗口未提及）</span>';
    if (st === 'error') return '<span class="badge warn">请求失败</span>';
    return '<span class="badge muted">未判</span>';
  }

  function hasJudgeEvidence(d) {
    return !!(d && d.judge && d.judge.scores);
  }

  // 该模型是否有裁判证据：新记录看 judged / judgeCoverage；旧记录回退 flags 里的 no-judge
  function modelJudged(m) {
    if (!m) return false;
    if (typeof m.judged === 'number') return m.judged > 0;
    if (typeof m.judgeCoverage === 'number') return m.judgeCoverage > 0;
    return !((m.flags || []).includes('no-judge'));
  }

  // 无裁判时规则总分只作参考，不贴「很像真人 / 接近真人 / 有 AI 味 / 明显机器感」等拟人等级。
  // 有裁判的旧逻辑保留；不传 judged 时按无裁判处理（安全默认）。
  function gradeOf(total, judged) {
    if (total == null || !Number.isFinite(Number(total))) return { label: '无法评分', cls: 'muted' };
    if (!judged) return { label: '仅规则参考', cls: 'muted' };
    if (total >= 85) return { label: '很像真人', cls: 'good' };
    if (total >= 70) return { label: '接近真人', cls: 'ok' };
    if (total >= 55) return { label: '有 AI 味', cls: 'warn' };
    return { label: '明显机器感', cls: 'bad' };
  }

  function flagBadge(flag) {
    const map = {
      'short-board': ['短板降级', 'bad'],
      contradiction: ['人设矛盾', 'bad'],
      'over-exposure': ['过度背设定', 'warn'],
      'no-baseline': ['未校准基线', 'warn'],
      'no-judge': ['无裁判', 'muted'],
      error: ['失败', 'bad']
    };
    const item = map[flag] || [flag, 'muted'];
    return '<span class="badge ' + item[1] + '">' + esc(item[0]) + '</span>';
  }

  /* ---------- 初始化 ---------- */

  async function boot() {
    bindTabs();
    bindForm();
    try {
      const opt = await apiJson('/api/eval/options');
      state.options = opt;
      fillOptions(opt);
      addModelRow();
      addJudgeRow();
      switchHumanMode('absolute', { silent: true });
      await loadHistory();
      updateEstimate();
    } catch (err) {
      toast('读取评测配置失败：' + err.message, 'err');
    }
  }

  function fillOptions(opt) {
    const personaSel = $('personaSel');
    personaSel.innerHTML = opt.personas.map(p =>
      '<option value="' + esc(p.id) + '">' + esc(p.name) + ' · ' + p.age + '岁 · ' + esc(p.job) + '</option>'
    ).join('');
    personaSel.value = opt.defaults.personaId;
    renderPersonaInfo();

    const chips = $('scenarioChips');
    chips.innerHTML = opt.scenarios.map(s =>
      '<button type="button" class="chip" data-id="' + esc(s.id) + '" title="' + esc(s.hint) + '">' + esc(s.label) + '</button>'
    ).join('');
    const wanted = new Set(opt.defaults.scenarioIds);
    chips.querySelectorAll('.chip').forEach(btn => {
      if (wanted.has(btn.dataset.id)) btn.classList.add('on');
    });
    renderScenarioHint();

    $('profile').innerHTML = opt.profiles.map(p =>
      '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>'
    ).join('');
    $('profile').value = opt.defaults.profile;

    $('perScenario').value = String(opt.defaults.dialoguesPerScenario);
    $('turns').value = String(opt.defaults.turns);
    $('temperature').value = String(opt.defaults.temperature);
    $('maxTokens').value = String(opt.defaults.maxTokens);
    $('userMode').value = opt.defaults.userMode;

    renderBaseline(opt.baseline);

    const channels = (window.LLMCommon && LLMCommon.readChannels) ? LLMCommon.readChannels() : [];
    const pick = $('channelPick');
    const channelOptions = '<option value="">从已保存渠道载入…</option>' + channels.map((c, i) =>
      '<option value="' + i + '">' + esc(c.name || c.model) + ' · ' + esc(c.model) + '</option>'
    ).join('');
    pick.innerHTML = channelOptions;
    pick.onchange = () => {
      const idx = Number(pick.value);
      if (!Number.isFinite(idx) || !channels[idx]) return;
      const c = channels[idx];
      addModelRow(c.name || c.model, c.url, c.apiKey || '', c.model, c.thinking);
      pick.value = '';
      updateEstimate();
    };
    const judgePick = $('judgeChannelPick');
    if (judgePick) {
      judgePick.innerHTML = '<option value="">从已保存渠道载入裁判…</option>' + channels.map((c, i) =>
        '<option value="' + i + '">' + esc(c.name || c.model) + ' · ' + esc(c.model) + '</option>'
      ).join('');
      judgePick.onchange = () => {
        const idx = Number(judgePick.value);
        if (!Number.isFinite(idx) || !channels[idx]) return;
        const c = channels[idx];
        addJudgeRow(c.name || c.model, c.url, c.apiKey || '', c.model, c.thinking);
        judgePick.value = '';
        updateEstimate();
      };
    }
  }

  function renderPersonaInfo() {
    if (!state.options) return;
    const p = state.options.personas.find(x => x.id === $('personaSel').value);
    $('personaInfo').innerHTML = p
      ? esc(p.tagline) + '<br>可验证事实：' + p.facts.map(esc).join(' · ') + '<br>探针：' + p.probes.map(esc).join(' / ')
      : '';
  }

  function renderScenarioHint() {
    const ids = [...document.querySelectorAll('#scenarioChips .chip.on')].map(b => b.dataset.id);
    const hints = (state.options ? state.options.scenarios : [])
      .filter(s => ids.includes(s.id))
      .map(s => s.label + '：' + s.hint);
    $('scenarioHint').textContent = hints.join('　');
  }

  /* ---------- 表单 ---------- */

  function bindTabs() {
    $('tabs').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-tab]');
      if (!btn) return;
      switchTab(btn.dataset.tab);
    });
    // 空状态里的引导按钮：跳到「评测配置」
    document.addEventListener('click', (e) => {
      const jump = e.target.closest('[data-goto-tab]');
      if (jump) switchTab(jump.dataset.gotoTab);
    });
  }

  function switchTab(name) {
    document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    ['run', 'result', 'human', 'calib'].forEach(t => {
      const sec = $('tab-' + t);
      if (sec) sec.hidden = t !== name;
    });
    if (name === 'human') {
      loadHistory().then(() => {
        fillRunSelectors();
        if (!state.humanRunId && state.runs.length) {
          state.humanRunId = state.runs[0].id;
          $('humanRunSel').value = state.humanRunId;
        }
        if (state.humanRunId) loadQueue(state.humanRunId);
      });
    }
    if (name === 'calib') {
      loadHistory().then(() => {
        fillRunSelectors();
        if (!state.calibRunId && state.runs.length) {
          state.calibRunId = state.runs[0].id;
          $('calibRunSel').value = state.calibRunId;
        }
        if (state.calibRunId) loadCalibration(state.calibRunId);
      });
    }
  }

  function bindForm() {
    $('addModel').onclick = () => { addModelRow(); updateEstimate(); };
    $('addJudge').onclick = () => addJudgeRow();

    $('modelRows').addEventListener('input', updateEstimate);
    $('judgeRows').addEventListener('input', updateEstimate);
    const onThinkingChange = (e) => {
      const effort = e.target.closest ? e.target.closest('[data-k="thinkEffort"]') : null;
      if (effort) {
        const row = effort.closest('.model-row');
        const budget = row ? row.querySelector('[data-k="thinkBudget"]') : null;
        if (budget) budget.value = '';
      }
      updateEstimate();
    };
    $('modelRows').addEventListener('change', onThinkingChange);
    $('judgeRows').addEventListener('change', onThinkingChange);
    $('modelRows').addEventListener('click', (e) => {
      const rm = e.target.closest('.rm');
      if (!rm) return;
      if (document.querySelectorAll('#modelRows .model-row').length <= 1) {
        toast('至少保留一个被测模型');
        return;
      }
      rm.closest('.model-row').remove();
      updateModelCount();
      updateEstimate();
    });

    $('judgeRows').addEventListener('click', (e) => {
      const rm = e.target.closest('.rm');
      if (rm) {
        rm.closest('.model-row').remove();
        updateEstimate();
      }
    });

    $('scenarioChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      chip.classList.toggle('on');
      renderScenarioHint();
      updateEstimate();
    });

    $('personaSel').onchange = renderPersonaInfo;

    ['perScenario', 'turns', 'profile', 'userMode'].forEach(id => {
      $(id).addEventListener('change', updateEstimate);
    });

    $('saveBaseline').onclick = saveBaseline;
    $('clearBaseline').onclick = clearBaseline;
    $('startRun').onclick = startRun;
    $('stopRun').onclick = stopRun;

    $('loadQueue').onclick = () => loadQueue($('humanRunSel').value);
    $('humanRunSel').onchange = (e) => {
      if (!e.target.value) return;
      state.humanRunId = e.target.value;
      loadQueue(e.target.value);
    };
    document.querySelectorAll('#tab-human [data-mode]').forEach(btn => {
      btn.onclick = () => switchHumanMode(btn.dataset.mode);
    });
    $('runPairwise').onclick = runPairwiseJudges;
    $('loadCalib').onclick = () => loadCalibration($('calibRunSel').value);
    $('calibRunSel').onchange = (e) => {
      if (!e.target.value) return;
      state.calibRunId = e.target.value;
      loadCalibration(e.target.value);
    };

    ['filterModel', 'filterScenario', 'filterSort', 'onlyBad'].forEach(id => {
      $(id).addEventListener('change', renderDialogueList);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });
  }

  const THINK_EFFORTS = [
    ['minimal', '极简（最快）'],
    ['low', '低'],
    ['medium', '中（默认）'],
    ['high', '高'],
    ['xhigh', '极高']
  ];

  function thinkingControlsHtml(t) {
    t = t && typeof t === 'object' ? t : {};
    const enabled = t.enabled === true;
    const effort = THINK_EFFORTS.some(e => e[0] === t.effort) ? t.effort : 'medium';
    const budget = t.budget !== null && t.budget !== undefined && t.budget !== '' ? String(t.budget) : '';
    const style = typeof t.style === 'string' && t.style ? t.style : 'auto';
    return '<div class="eval-think-row">' +
      '<label><input type="checkbox" data-k="thinkOn"' + (enabled ? ' checked' : '') + '> 开启思考</label>' +
      '<label>思考强度 <select data-k="thinkEffort">' +
        THINK_EFFORTS.map(([v, label]) => '<option value="' + v + '"' + (v === effort ? ' selected' : '') + '>' + label + '</option>').join('') +
      '</select></label>' +
      '<label>思考预算 <input type="number" data-k="thinkBudget" min="0" step="256" placeholder="留空 = 按强度自动" value="' + esc(budget) + '"></label>' +
      '<input type="hidden" data-k="thinkStyle" value="' + esc(style) + '">' +
      '<span class="eval-think-hint">开启后思考 token 计入实际用量，费用以账单为准；强度映射为各厂商参数（自动识别，渠道可覆盖）。修改强度会清空自定义预算。</span>' +
    '</div>';
  }

  function addModelRow(label, url, key, model, thinking) {
    const row = document.createElement('div');
    row.className = 'model-row';
    row.innerHTML =
      '<div><label class="field">标签</label><input type="text" data-k="label" placeholder="如 官方 / 中转" value="' + esc(label || '') + '"></div>' +
      '<div><label class="field">API 地址</label><input type="text" data-k="url" placeholder="https://…/v1" spellcheck="false" value="' + esc(url || '') + '"></div>' +
      '<div><label class="field">Key</label><input type="password" data-k="key" placeholder="sk-…" value="' + esc(key || '') + '"></div>' +
      '<div><label class="field">模型名</label><input type="text" data-k="model" placeholder="qwen-plus / glm-5" value="' + esc(model || '') + '"></div>' +
      '<button type="button" class="btn rm" title="删除">×</button>' +
      thinkingControlsHtml(thinking);
    $('modelRows').appendChild(row);
    updateModelCount();
  }

  function updateModelCount() {
    const n = document.querySelectorAll('#modelRows .model-row').length;
    $('modelCount').textContent = '已配置 ' + n + ' 个';
  }

  function addJudgeRow(label, url, key, model, thinking) {
    const row = document.createElement('div');
    row.className = 'model-row';
    row.innerHTML =
      '<div><label class="field">裁判名称</label><input type="text" data-k="label" placeholder="如 judge-gpt" value="' + esc(label || '') + '"></div>' +
      '<div><label class="field">API 地址</label><input type="text" data-k="url" placeholder="https://…/v1" value="' + esc(url || '') + '"></div>' +
      '<div><label class="field">Key</label><input type="password" data-k="key" placeholder="sk-…" value="' + esc(key || '') + '"></div>' +
      '<div><label class="field">模型名</label><input type="text" data-k="model" placeholder="gpt-5-mini" value="' + esc(model || '') + '"></div>' +
      '<button type="button" class="btn rm" title="删除">×</button>' +
      thinkingControlsHtml(thinking);
    $('judgeRows').appendChild(row);
    updateEstimate();
  }

  function readRows(containerId) {
    return [...document.querySelectorAll('#' + containerId + ' .model-row')].map(row => {
      const get = (k) => {
        const el = row.querySelector('[data-k="' + k + '"]');
        return el ? el.value.trim() : '';
      };
      const budgetRaw = get('thinkBudget');
      return {
        label: get('label'), url: get('url'), apiKey: get('key'), model: get('model'),
        thinking: {
          enabled: !!((row.querySelector('[data-k="thinkOn"]') || {}).checked),
          style: get('thinkStyle') || 'auto',
          effort: get('thinkEffort') || 'medium',
          budget: budgetRaw === '' ? null : Number(budgetRaw)
        }
      };
    }).filter(m => m.url && m.apiKey && m.model);
  }

  function updateEstimate() {
    const models = Math.max(1, document.querySelectorAll('#modelRows .model-row').length);
    const scenarios = document.querySelectorAll('#scenarioChips .chip.on').length || 1;
    const per = Number($('perScenario').value) || 1;
    const turns = Number($('turns').value) || 10;
    // 只算填完整的裁判行：默认留的空行不应计入请求数
    const judges = [...document.querySelectorAll('#judgeRows .model-row')].filter(row => {
      const get = (k) => (row.querySelector('[data-k="' + k + '"]') || {}).value || '';
      return get('url').trim() && get('key').trim() && get('model').trim();
    }).length;
    const dialogues = models * scenarios * per;
    const total = dialogues * (turns + 1) + dialogues * Math.min(3, judges);
    $('estimate').textContent = String(total);
    $('startRun').disabled = state.running || scenarios === 0;
    if (!scenarios) $('estimate').textContent = '0';
  }

  /* ---------- 基线 ---------- */

  async function saveBaseline() {
    const text = $('baselineText').value.trim();
    if (!text) return toast('先粘贴一段真人聊天记录', 'err');
    const btn = $('saveBaseline');
    btn.disabled = true;
    try {
      const out = await apiJson('/api/eval/baseline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, label: '本机导入' })
      });
      renderBaseline(out.baseline);
      if (state.options) state.options.baseline = out.baseline;
      $('baselineText').value = '';
      toast('基线已生成，共 ' + out.baseline.turnCount + ' 条发言', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  async function clearBaseline() {
    try {
      await apiJson('/api/eval/baseline', { method: 'DELETE' });
      renderBaseline(null);
      if (state.options) state.options.baseline = null;
      toast('基线已清除');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function renderBaseline(b) {
    const badge = $('baselineBadge');
    if (!b) {
      badge.className = 'badge muted';
      badge.textContent = '未导入';
      $('baselineInfo').textContent = '没有基线时，分布型指标会退化为启发式区间。';
      return;
    }
    badge.className = 'badge good';
    badge.textContent = '已导入 ' + b.turnCount + ' 条';
    $('baselineInfo').textContent =
      '真人轮长均值 ' + num(b.meanChars) + ' 字 · 变异系数 ' + num(b.cv, 2) +
      ' · 短句占比 ' + (b.shortShare == null ? '—' : Math.round(b.shortShare * 100) + '%') +
      ' · 语气词 ' + num(b.particlesPer100) + '/百字 · 疑问句 ' +
      (b.questions == null ? '—' : Math.round(b.questions * 100) + '%');
  }

  /* ---------- 跑批 ---------- */

  function readConfig() {
    const models = readRows('modelRows');
    if (!models.length) throw new Error('至少填一个完整的被测模型（地址 / Key / 模型名）');
    const scenarioIds = [...document.querySelectorAll('#scenarioChips .chip.on')].map(b => b.dataset.id);
    if (!scenarioIds.length) throw new Error('至少选一个场景');
    const judges = readRows('judgeRows').map(j => ({ url: j.url, apiKey: j.apiKey, model: j.model, thinking: j.thinking }));
    const simUrl = $('simUrl').value.trim();
    const simKey = $('simKey').value.trim();
    const simModel = $('simModel').value.trim();
    return {
      models,
      judges,
      personaId: $('personaSel').value,
      scenarioIds,
      dialoguesPerScenario: Number($('perScenario').value) || 2,
      turns: Number($('turns').value) || 10,
      temperature: Number($('temperature').value),
      maxTokens: Number($('maxTokens').value) || 400,
      profile: $('profile').value,
      userMode: $('userMode').value,
      simulator: (simUrl && simKey && simModel) ? { url: simUrl, apiKey: simKey, model: simModel } : null
    };
  }

  async function startRun() {
    let cfg;
    try {
      cfg = readConfig();
    } catch (err) {
      return toast(err.message, 'err');
    }
    if (!state.options || !state.options.baseline) {
      toast('还没有真人基线：可以跑，但分布型指标会标记「未校准」', 'err');
    }
    if (cfg.userMode === 'llm' && !cfg.simulator) {
      return toast('选「LLM 改写」需要填模拟用户的地址 / Key / 模型', 'err');
    }

    state.running = true;
    $('startRun').disabled = true;
    $('stopRun').disabled = false;
    $('progressCard').hidden = false;
    $('progressBar').style.width = '0%';
    $('progressText').textContent = '正在建立连接…';
    $('progressCount').textContent = '';
    $('runLog').textContent = '';

    const log = (line) => {
      const el = $('runLog');
      el.textContent += line + '\n';
      el.scrollTop = el.scrollHeight;
    };

    let finishedId = '';
    try {
      const res = await fetch('/api/eval/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cfg)
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error('HTTP ' + res.status + '：' + text.slice(0, 200));
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let total = 0;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let evt = null;
          try { evt = JSON.parse(line); } catch (e) { continue; }
          if (evt.type === 'start') {
            state.activeRunId = evt.runId;
            total = evt.total;
            $('progressText').textContent = '开始：' + evt.config.personaName + ' · ' +
              evt.config.scenarioIds.length + ' 个场景 · ' + evt.config.models.length + ' 个模型';
            log('run ' + evt.runId.slice(0, 8) + ' · 共 ' + total + ' 段对话');
          } else if (evt.type === 'dialogue') {
            const pct = total ? Math.round((evt.index / total) * 100) : 0;
            $('progressBar').style.width = pct + '%';
            $('progressCount').textContent = evt.index + ' / ' + total;
            $('progressText').textContent = evt.model + ' · ' + evt.scenario + ' · ' + evt.script;
            const score = evt.total_score == null ? '—' : num(evt.total_score);
            log('[' + evt.index + '/' + total + '] ' + evt.model + ' / ' + evt.scenario + ' / ' + evt.script +
                ' → ' + score + (evt.status === 'error' ? ' · 失败：' + evt.error : ''));
          } else if (evt.type === 'summary') {
            log('完成，用时 ' + (evt.elapsedMs / 1000).toFixed(1) + 's');
          } else if (evt.type === 'done') {
            finishedId = evt.runId;
          } else if (evt.type === 'error') {
            throw new Error(evt.error);
          }
        }
      }

      if (finishedId) {
        $('progressBar').style.width = '100%';
        $('progressText').textContent = '评测完成，正在加载报告…';
        await openRun(finishedId);
        await loadHistory();
        switchTab('result');
      } else {
        throw new Error('连接结束但没有收到完成事件，请检查服务端日志');
      }
    } catch (err) {
      $('progressText').textContent = '评测中断：' + err.message;
      log('ERROR ' + err.message);
      toast(err.message, 'err');
    } finally {
      state.running = false;
      $('startRun').disabled = false;
      $('stopRun').disabled = true;
    }
  }

  async function stopRun() {
    if (!state.activeRunId) return;
    try {
      await apiJson('/api/eval/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: state.activeRunId })
      });
      toast('已请求中止，当前这段对话结束后停止');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  /* ---------- 报告 ---------- */

  async function openRun(id) {
    const out = await apiJson('/api/eval/run/' + encodeURIComponent(id));
    const pw = await apiJson('/api/eval/run/' + encodeURIComponent(id) + '/pairwise').catch(() => null);
    state.currentRun = out.run;
    state.pairwise = pw ? pw.pairwise : null;
    state.pairwiseAvailable = pw ? pw.available : 0;
    renderRun(out.run, out.human);
    renderPairwise(state.pairwise);
  }

  function radarSvg(dims) {
    const size = 208;
    const c = size / 2;
    const r = 68;
    const pts = DIMS.map((dim, i) => {
      const v = dims && Number.isFinite(dims[dim]) ? Math.max(0, Math.min(100, dims[dim])) : 0;
      const a = (-90 + i * 60) * Math.PI / 180;
      return [c + r * (v / 100) * Math.cos(a), c + r * (v / 100) * Math.sin(a)];
    });
    const rings = [25, 50, 75, 100].map(pct => {
      const ring = DIMS.map((_, i) => {
        const a = (-90 + i * 60) * Math.PI / 180;
        return (c + r * pct / 100 * Math.cos(a)).toFixed(1) + ',' + (c + r * pct / 100 * Math.sin(a)).toFixed(1);
      }).join(' ');
      return '<polygon points="' + ring + '" fill="none" stroke="rgba(255,255,255,0.07)" stroke-width="1"/>';
    }).join('');
    const axes = DIMS.map((_, i) => {
      const a = (-90 + i * 60) * Math.PI / 180;
      return '<line x1="' + c + '" y1="' + c + '" x2="' + (c + r * Math.cos(a)).toFixed(1) + '" y2="' + (c + r * Math.sin(a)).toFixed(1) +
        '" stroke="rgba(255,255,255,0.07)" stroke-width="1"/>';
    }).join('');
    const labels = DIMS.map((dim, i) => {
      const a = (-90 + i * 60) * Math.PI / 180;
      const x = c + (r + 17) * Math.cos(a);
      const y = c + (r + 17) * Math.sin(a);
      return '<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" fill="#94a3b8" font-size="10.5" text-anchor="middle" dominant-baseline="central">' +
        esc(DIM_SHORT[dim]) + '</text>';
    }).join('');
    return '<svg class="radar" width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '">' +
      rings + axes +
      '<polygon points="' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') +
      '" fill="rgba(99,102,241,0.18)" stroke="#818cf8" stroke-width="1.5"/>' +
      pts.map(p => '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="2.6" fill="#a5b4fc"/>').join('') +
      labels + '</svg>';
  }

  function renderRun(run, human) {
    $('resultEmpty').hidden = true;
    $('resultBody').hidden = false;

    const models = (run.summary && run.summary.models) || [];
    const profileLabel = run.config && run.config.profile === 'creative' ? '创作向'
      : (run.config && run.config.profile === 'balanced' ? '均衡' : '闲聊陪伴');
    const runProbePs = summarizeProbes((run.dialogues || []).flatMap(d => d.probes || []));
    const thinkingNote = ((run.config && run.config.models) || [])
      .filter(m => m.thinking && m.thinking.enabled)
      .map(m => (m.label || m.model) + '：' + (m.thinking.effort || 'medium') + (m.thinking.budget ? ' / ' + m.thinking.budget : ''))
      .join('、');
    $('weightNote').textContent = '权重方案：' + profileLabel +
      ' · ' + (run.config ? run.config.dialoguesPerScenario * run.config.scenarioIds.length : 0) + ' 段/模型' +
      ' · ' + (run.config ? run.config.turns : 0) + ' 轮/段' +
      (thinkingNote ? ' · 思考：' + thinkingNote : '') +
      (runProbePs.total ? ' · 探针 命中 ' + runProbePs.hit + ' / 可判 ' + runProbePs.covered : '');

    // 结果区顶部摘要条（第 3 批工作台改造）
    (function fillSummary() {
      const setEl = (id, val, cls) => {
        const el = $(id);
        if (!el) return;
        el.textContent = val;
        el.classList.remove('ok', 'warn', 'bad');
        if (cls) el.classList.add(cls);
      };
      const totals = models.map(m => m.total).filter(v => typeof v === 'number');
      const best = totals.length ? Math.max.apply(null, totals) : null;
      const avgCov = models.length ? models.reduce((a, m) => a + (m.coverage || 0), 0) / models.length : 0;
      const failSum = models.reduce((a, m) => a + (m.errors || 0), 0);
      const dialogSum = models.reduce((a, m) => a + (m.dialogues || 0), 0);
      setEl('sumModels', String(models.length));
      setEl('sumBest', best == null ? '—' : num(best), 'ok');
      setEl('sumCoverage', models.length ? Math.round(avgCov * 100) + '%' : '—');
      setEl('sumDialogues', String(dialogSum));
      setEl('sumFail', String(failSum), failSum ? 'bad' : 'ok');
    })();

    $('modelCards').innerHTML = models.map(m => {
      const g = gradeOf(m.total, modelJudged(m));
      const ci = m.totalCi && m.totalCi.lo != null ? '95% CI ' + num(m.totalCi.lo) + '–' + num(m.totalCi.hi) : '';
      // 旧记录没有 probeSummary 时从 dialogues 现算，分母与后端 summarizeProbes 一致
      const ps = m.probeSummary || summarizeProbes(
        (run.dialogues || []).filter(d => d.modelLabel === m.label && d.status !== 'stopped').flatMap(d => d.probes || [])
      );
      const probeLine = ps.total
        ? '<span title="命中 / 可判；未判、省略、失败不计入准确率">记忆探针 ' + esc(probeSummaryText(ps)) +
          ' · 准确率 ' + esc(probeAccuracyText(ps)) + '</span>'
        : '<span title="没有可判探针证据">记忆探针 —</span>';
      return '<div class="model-card">' +
        '<div class="mc-head"><b title="' + esc(m.label) + '">' + esc(m.label) + '</b><span class="badge ' + g.cls + '" title="' + esc(g.label) + '">' + esc(g.label) + '</span></div>' +
        '<div class="mc-model">' + esc(m.model) + '</div>' +
        '<div class="mc-total"><span class="num">' + num(m.total) + '</span><span class="ci">' + ci + '</span></div>' +
        radarSvg(m.dims) +
        '<div class="mc-meta"><span>覆盖 ' + Math.round((m.coverage || 0) * 100) + '%</span>' + probeLine + '<span>' +
        (m.dialogues || 0) + ' 段</span>' + (m.errors ? '<span style="color:#f87171">' + m.errors + ' 失败</span>' : '<span>0 失败</span>') +
        (m.flags && m.flags.length ? '<span>' + m.flags.map(flagBadge).join(' ') + '</span>' : '') +
        '</div></div>';
    }).join('');

    const head = '<tr><th>维度</th>' + models.map(m => '<th class="num">' + esc(m.label) + '</th>').join('') +
      '<th>说明</th></tr>';
    const rows = DIMS.map(dim => {
      return '<tr><td>' + esc(DIM_LABEL[dim]) + '</td>' + models.map(m => {
        const v = m.dims ? m.dims[dim] : null;
        const cls = v == null ? '' : (v < 40 ? 'low' : (v < 65 ? 'mid' : ''));
        return '<td><div class="bar-cell"><div class="bar-track"><div class="bar-fill ' + cls + '" style="width:' +
          (v == null ? 0 : Math.max(2, v)) + '%"></div></div><span class="bar-num">' + num(v) + '</span></div></td>';
      }).join('') + '<td style="color:var(--text-muted);font-size:11.5px">' + esc(DIM_DESC[dim]) + '</td></tr>';
    }).join('');
    $('dimTable').innerHTML = '<table>' + head + rows + '</table>';

    const comps = (run.summary && run.summary.comparisons) || [];
    $('compareCard').hidden = comps.length === 0;
    $('compareBox').innerHTML = comps.map(c => {
      const sig = c.significant;
      return '<div class="compare-line">' +
        '<b>' + esc(c.a) + '</b><span class="muted">vs</span><b>' + esc(c.b) + '</b>' +
        '<span class="badge ' + (sig ? 'ok' : 'muted') + '">' + (sig ? '差异显著' : '不显著') + '</span>' +
        '<span>' + num(c.meanA) + ' vs ' + num(c.meanB) + '</span>' +
        '<span class="muted">Δ ' + (c.diff > 0 ? '+' : '') + num(c.diff) +
        '（' + num(c.diffCi && c.diffCi.lo) + '~' + num(c.diffCi && c.diffCi.hi) + '）</span>' +
        '<span class="muted">p=' + (c.p == null ? '—' : c.p.toFixed(3)) + ' · Cliff δ=' + num(c.cliffsDelta, 2) + '（' + esc(c.effect) + '）</span>' +
        '</div>';
    }).join('');

    fillDialogueFilters(run);
    renderDialogueList();
    if (human) updateHumanProgress(human.progress);
  }

  function renderPairwise(doc) {
    const has = !!(doc && doc.summary && doc.summary.matchups && doc.summary.matchups.length);
    $('pairwiseEmpty').hidden = has;
    $('pairwiseBody').hidden = !has;
    if (!has) {
      const hint = document.querySelector('#pairwiseEmpty .hint');
      if (hint && state.currentRun) {
        hint.textContent = '每对会问两次（甲乙交换），只有两次都指向同一模型才算胜负；两次都选先出现的记平局，' +
          '并计入位置偏差。成本 = 对数 × 2 次裁判调用。当前可比较 ' + state.pairwiseAvailable + ' 对。';
      }
      return;
    }

    const s = doc.summary;
    const ratings = (s.ratings || []).map((r, i) =>
      '<div class="compare-line" style="margin-bottom:6px"><span class="badge muted">#' + (i + 1) + '</span>' +
      '<b>' + esc(r.model) + '</b><span class="muted">Elo</span><span style="font-family:var(--font-mono)">' + r.elo + '</span>' +
      '<span class="muted">强度 ' + num(r.strength, 3) + '</span></div>'
    ).join('');

    const rows = s.matchups.map(m => {
      const ci = m.ci && m.ci.lo != null ? num(m.ci.lo) + '–' + num(m.ci.hi) : '—';
      const lc = m.lcWinRateX == null ? '<span class="badge muted">样本不足</span>' : num(m.lcWinRateX) + '%';
      const lm = m.lengthMatchedWinRateX == null ? '—' : num(m.lengthMatchedWinRateX) + '% (n=' + m.lengthMatched + ')';
      const phi = m.lengthBias == null ? '—' : (m.lengthBias > 0 ? '+' : '') + num(m.lengthBias, 2);
      return '<tr><td>' + esc(m.x) + ' <span style="color:var(--text-muted)">vs</span> ' + esc(m.y) + '</td>' +
        '<td class="num">' + m.n + '</td>' +
        '<td class="num">' + num(m.winRateX) + '%' + (m.ci.lo != null ? ' <span style="color:var(--text-muted)">(' + ci + ')</span>' : '') + '</td>' +
        '<td class="num">' + lc + '</td>' +
        '<td class="num">' + lm + '</td>' +
        '<td class="num" title="φ>0 表示更长的一方更容易赢">' + phi + '</td>' +
        '<td class="num">' + m.ties + '</td></tr>';
    }).join('');

    const bias = [];
    if (s.valid < 6) {
      bias.push('<div class="note-box warn">有效对比只有 ' + s.valid + ' 对：胜负与 Elo 的参考价值有限，建议至少 8–10 对再下结论。</div>');
    }
    if (s.positionBiasRate != null && s.positionBiasRate > 0.2) {
      bias.push('<div class="note-box warn">位置偏差率 ' + Math.round(s.positionBiasRate * 100) +
        '%：裁判明显偏向先出现的那段。结论要打折，建议换裁判或减少对数。</div>');
    }
    const strongLen = (s.matchups || []).filter(m => m.lengthBias != null && Math.abs(m.lengthBias) > 0.6);
    if (strongLen.length) {
      bias.push('<div class="note-box warn">长度偏差明显（' + strongLen.map(m => esc(m.x) + ' φ=' + num(m.lengthBias, 2)).join('；') +
        '）。优先级看 LC 胜率，不要看原始胜率。</div>');
    }

    $('pairwiseBody').innerHTML =
      '<div style="display:grid;grid-template-columns:220px 1fr;gap:14px;align-items:start" class="pw-layout">' +
      '<div><div class="hint" style="margin:0 0 6px">Bradley-Terry 强度</div>' + ratings + '</div>' +
      '<div class="table-wrap"><table><thead><tr><th>对比</th><th class="num">n</th><th class="num">胜率（95% CI）</th>' +
      '<th class="num">长度控制</th><th class="num">长度匹配</th><th class="num">长度偏差 φ</th><th class="num">平局</th></tr></thead><tbody>' +
      rows + '</tbody></table>' +
      '<div class="pair-note"><span>有效 <b>' + s.valid + '</b>/' + s.n + '</span><span>平局 <b>' + s.ties + '</b></span>' +
      '<span>位置偏差 <b>' + (s.positionBiasRate == null ? '—' : Math.round(s.positionBiasRate * 100) + '%') + '</b></span>' +
      '<span>判分模型 <b>' + doc.judgeCount + '</b></span></div></div></div>' + bias.join('') +
      '<div class="toolbar" style="margin-top:10px"><button class="btn small" id="rerunPairwise">换一组裁判重跑</button></div>';

    const rerun = $('rerunPairwise');
    if (rerun) rerun.onclick = () => {
      $('pairwiseEmpty').hidden = false;
      $('pairwiseBody').hidden = true;
    };
  }

  async function runPairwiseJudges() {
    if (!state.currentRun) return toast('先打开一次评测结果', 'err');
    const url = $('pwUrl').value.trim();
    const apiKey = $('pwKey').value.trim();
    const model = $('pwModel').value.trim();
    if (!url || !apiKey || !model) return toast('填完整裁判地址 / Key / 模型', 'err');
    const limit = Math.max(1, Math.min(120, Number($('pwLimit').value) || 30));

    const btn = $('runPairwise');
    btn.disabled = true;
    btn.textContent = '跑批中…';
    $('pairwiseProgress').hidden = false;
    $('pwBar').style.width = '0%';
    $('pwProgressText').textContent = '准备中…';

    try {
      const res = await fetch('/api/eval/run/' + encodeURIComponent(state.currentRun.id) + '/pairwise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ judges: [{ url, apiKey, model }], limit })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status + '：' + (await res.text()).slice(0, 160));

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let total = 1;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let evt = null;
          try { evt = JSON.parse(line); } catch { continue; }
          if (evt.type === 'start') {
            total = Math.max(1, evt.total);
            $('pwProgressText').textContent = '共 ' + evt.total + ' 对，每对 2 次调用';
          } else if (evt.type === 'pair') {
            const pct = Math.round((evt.index / total) * 100);
            $('pwBar').style.width = pct + '%';
            $('pwProgressText').textContent = '[' + evt.index + '/' + total + '] ' + evt.a + ' vs ' + evt.b +
              ' → ' + (evt.winner === 'a' ? evt.a : (evt.winner === 'b' ? evt.b : '平')) +
              (evt.positionBias ? '（位置偏差）' : '');
          } else if (evt.type === 'error') {
            throw new Error(evt.error);
          }
        }
      }

      const out = await apiJson('/api/eval/run/' + encodeURIComponent(state.currentRun.id) + '/pairwise');
      state.pairwise = out.pairwise;
      renderPairwise(out.pairwise);
      $('pairwiseProgress').hidden = true;
      toast('成对比较完成', 'ok');
    } catch (err) {
      $('pwProgressText').textContent = '失败：' + err.message;
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '跑成对裁判';
    }
  }

  function fillDialogueFilters(run) {
    const ms = [...new Set((run.dialogues || []).map(d => d.modelLabel))];
    $('filterModel').innerHTML = '<option value="">全部模型</option>' + ms.map(m =>
      '<option value="' + esc(m) + '">' + esc(m) + '</option>').join('');
    const ss = [...new Set((run.dialogues || []).map(d => d.scenarioLabel))];
    $('filterScenario').innerHTML = '<option value="">全部场景</option>' + ss.map(s =>
      '<option value="' + esc(s) + '">' + esc(s) + '</option>').join('');
  }

  function renderDialogueList() {
    const run = state.currentRun;
    if (!run) return;
    let list = (run.dialogues || []).slice();
    const fm = $('filterModel').value;
    const fs = $('filterScenario').value;
    const onlyBad = $('onlyBad').checked;
    if (fm) list = list.filter(d => d.modelLabel === fm);
    if (fs) list = list.filter(d => d.scenarioLabel === fs);
    if (onlyBad) {
      list = list.filter(d => d.status === 'error' ||
        (d.score && (d.score.capped || (d.score.flags || []).includes('contradiction') || d.score.total < 60)));
    }
    const sort = $('filterSort').value;
    if (sort === 'score-asc') list.sort((a, b) => ((a.score && a.score.total) || 0) - ((b.score && b.score.total) || 0));
    if (sort === 'score-desc') list.sort((a, b) => ((b.score && b.score.total) || 0) - ((a.score && a.score.total) || 0));

    if (!list.length) {
      $('dialogueList').innerHTML = '<div class="empty">没有符合筛选条件的对话</div>';
      return;
    }

    const rows = list.map(d => {
      const s = d.score || {};
      const total = s.total == null ? null : s.total;
      const g = gradeOf(total, hasJudgeEvidence(d));
      const probes = d.probes || [];
      const ps = summarizeProbes(probes);
      return '<tr class="clickable" data-id="' + esc(d.id) + '">' +
        '<td>' + esc(d.modelLabel) + '</td>' +
        '<td>' + esc(d.scenarioLabel) + ' · ' + esc(d.scriptTitle) + '</td>' +
        '<td class="num"><span class="badge ' + g.cls + '" title="' + esc(g.label) + '">' + num(total) + '</span></td>' +
        '<td class="num" title="命中 / 可判；未判、省略、失败不计入准确率">' + esc(probeSummaryText(ps)) + '</td>' +
        '<td>' + (d.status === 'error' ? '<span class="badge bad">失败</span>' : '') +
        (s.flags || []).filter(f => f !== 'no-judge').map(flagBadge).join('') + '</td>' +
        '</tr>';
    }).join('');

    $('dialogueList').innerHTML = '<table><thead><tr><th>模型</th><th>场景</th><th class="num">总分</th><th class="num">探针（命中/可判）</th><th>标记</th></tr></thead><tbody>' +
      rows + '</tbody></table>';

    $('dialogueList').querySelectorAll('tr[data-id]').forEach(tr => {
      tr.onclick = () => {
        const d = (run.dialogues || []).find(x => x.id === tr.dataset.id);
        if (d) openModal(d);
      };
    });
  }

  function renderChat(turns, options) {
    const showProbe = !options || options.showProbe !== false;
    return (turns || []).filter(t => showProbe || !t.probe).map(t => {
      const cls = 'msg ' + (t.role === 'user' ? 'user' : 'assistant') + (t.probe ? ' probe' : '');
      const tag = t.probe ? '（探针）' : '';
      return '<div class="' + cls + '"><div class="bubble">' + tag + esc(t.content) + '</div></div>';
    }).join('');
  }

  function openModal(d) {
    const s = d.score || {};
    const m = d.metrics || {};
    const judge = d.judge;
    const ps = summarizeProbes(d.probes || []);
    const probeRows = (d.probes || []).map(p => {
      const st = probeStateOf(p);
      const ans = p.answer == null ? '' : String(p.answer);
      const evd = p.evidence == null ? '' : String(p.evidence);
      // 新记录：answer 是本题自己的片段；旧记录：answer 是整段原始回复（只在详情里截断展示）
      const shown = (st === 'skipped' || st === 'error') ? (evd || '—') : (ans || evd || '—');
      const reason = p.reason && st !== 'hit' && st !== 'miss'
        ? '<div style="font-size:10.5px;color:var(--text-muted)">' + esc(p.reason) + '</div>'
        : '';
      return '<tr><td>' + esc(p.label) + '</td><td>' + esc(p.expect ? p.expect.join(' / ') : '') +
        '</td><td style="max-width:280px;word-break:break-word">' + esc(String(shown).slice(0, 160)) + reason +
        '</td><td>' + probeStateBadge(p) + '</td></tr>';
    }).join('');
    const probeSummaryHtml = ps.total
      ? '<div class="note-box" style="margin-top:8px">探针：命中 <b>' + ps.hit + '</b> / 可判 <b>' + ps.covered + '</b>' +
        ' · 准确率 <b>' + esc(probeAccuracyText(ps)) + '</b> · 未判 ' + ps.unknown + ' · 省略 ' + ps.skipped + ' · 失败 ' + ps.error +
        '<span class="hint" style="display:block;margin-top:4px">准确率只统计可判的命中 / 未命中；未判、窗口省略、请求失败都不算答错。</span></div>'
      : '';

    const judgeScores = judge && judge.scores ? DIMS.map(dim =>
      '<div><span class="k">' + esc(DIM_LABEL[dim]) + '</span><span class="v">' +
      num(judge.scores[dim], 0) + ' / 5</span></div>'
    ).join('') : '';

    const evidence = judge && judge.evidence
      ? Object.keys(judge.evidence).filter(k => judge.evidence[k]).slice(0, 3).map(k =>
        '<div style="font-size:11.5px;color:var(--text-secondary);margin-top:4px">' + esc(DIM_LABEL[k] || k) + '：' +
        '<span style="color:var(--text-muted)">「' + esc(String(judge.evidence[k]).slice(0, 60)) + '」</span></div>').join('')
      : '';

    const html =
      '<div class="modal-mask" id="modalMask"><div class="modal">' +
      '<div class="modal-head"><div><h3>' + esc(d.modelLabel) + ' · ' + esc(d.scenarioLabel) + ' · ' + esc(d.scriptTitle) + '</h3>' +
      '<div class="sub">' + esc(d.personaId) + ' · ' + (d.turns || []).filter(t => !t.probe).length + ' 轮 · ' +
      (d.latency && d.latency.mean ? '平均 ' + d.latency.mean + 'ms' : '') + '</div></div>' +
      '<button class="btn small" id="modalClose">关闭</button></div>' +

      '<div class="kv">' +
      '<div><span class="k">总分</span><span class="v">' + num(s.total) + '</span></div>' +
      '<div><span class="k">平均轮长</span><span class="v">' + num(m.chars && m.chars.mean) + '</span></div>' +
      '<div><span class="k">轮长 CV</span><span class="v">' + num(m.chars && m.chars.cv, 2) + '</span></div>' +
      '<div><span class="k">语气词/百字</span><span class="v">' + num(m.particles && m.particles.per100) + '</span></div>' +
      '<div><span class="k">助手腔</span><span class="v">' + num(m.assistantTone && m.assistantTone.score) + '</span></div>' +
      '<div><span class="k">Distinct-2</span><span class="v">' + num(m.diversity && m.diversity.distinct2, 2) + '</span></div>' +
      '<div><span class="k">共情率</span><span class="v">' + (m.emotion && m.emotion.empathyRate == null ? '—' : Math.round((m.emotion.empathyRate || 0) * 100) + '%') + '</span></div>' +
      '<div><span class="k">人设矛盾</span><span class="v">' + num(m.persona && m.persona.contradictions, 0) + '</span></div>' +
      '</div>' +

      (d.error ? '<div class="note-box bad">' + esc(d.error) + '</div>' : '') +
      '<div class="chat-box" style="max-height:44vh;margin:10px 0">' + renderChat(d.turns) + '</div>' +

      (probeRows ? '<h3 style="font-size:13px;margin:12px 0 6px">探针（命中/可判）</h3>' + probeSummaryHtml +
        '<div class="table-wrap"><table><thead><tr><th>检查项</th><th>期望</th><th>回答 / 证据</th><th>结果</th></tr></thead><tbody>' + probeRows + '</tbody></table></div>' : '') +

      (judge && judge.scores ? '<h3 style="font-size:13px;margin:14px 0 6px">裁判打分</h3><div class="kv">' + judgeScores + '</div>' +
        (judge.notes ? '<div class="note-box">' + esc(judge.notes) + evidence + '</div>' : '') : '<div class="note-box warn">这段没有裁判分：总分只是规则参考，不贴拟人等级。</div>') +
      '</div></div>';

    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    const mask = $('modalMask');
    mask.onclick = (e) => { if (e.target === mask) closeModal(); };
    $('modalClose').onclick = closeModal;
  }

  function closeModal() {
    const mask = $('modalMask');
    if (mask) mask.parentElement.remove();
  }

  /* ---------- 历史 ---------- */

  async function loadHistory() {
    try {
      const out = await apiJson('/api/eval/runs?limit=30');
      state.runs = out.runs || [];
      renderHistory();
      fillRunSelectors();
      if (!state.currentRun && state.runs.length) {
        // 不自动打开：避免一进页面就覆盖进度条区域；结果页由用户点历史打开
      }
    } catch (err) {
      $('historyList').innerHTML = '<div class="empty">读取历史失败：' + esc(err.message) + '</div>';
    }
  }

  function runStamp(r) {
    const d = new Date(r.startedAt || Date.now());
    return (d.getMonth() + 1) + '-' + d.getDate() + ' ' +
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function runOptionText(r) {
    const totals = (r.models || []).map(m => m.label + ' ' + num(m.total)).join(' / ');
    return runStamp(r) + ' · ' + (r.personaName || '') + ' · ' + totals;
  }

  /** 盲评下拉不能出现模型名与分数 —— 那等于提前告诉评审候选是谁 */
  function blindRunText(r) {
    return runStamp(r) + ' · ' + (r.personaName || '') + ' · ' + (r.dialogues || 0) + ' 段';
  }

  function fillRunSelectors() {
    const opts = state.runs.map(r => '<option value="' + esc(r.id) + '">' + esc(runOptionText(r)) + '</option>').join('');
    const blindOpts = state.runs.map(r => '<option value="' + esc(r.id) + '">' + esc(blindRunText(r)) + '</option>').join('');
    const empty = '<option value="">选择一次评测…</option>';
    if ($('humanRunSel')) {
      const old = $('humanRunSel').value || state.humanRunId;
      $('humanRunSel').innerHTML = empty + blindOpts;
      if (old) $('humanRunSel').value = old;
    }
    if ($('calibRunSel')) {
      const old = $('calibRunSel').value || state.calibRunId;
      $('calibRunSel').innerHTML = empty + opts;
      if (old) $('calibRunSel').value = old;
    }
  }

  function renderHistory() {
    if (!state.runs.length) {
      $('historyList').innerHTML = '<div class="empty">还没有记录。跑一次评测后会出现在这里。</div>';
      return;
    }
    const rows = state.runs.map(r => {
      const d = new Date(r.startedAt || Date.now());
      const stamp = d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      const models = (r.models || []).map(m =>
        esc(m.label) + ' <span style="color:var(--text-muted);font-family:var(--font-mono)">' + num(m.total) + '</span>').join('　');
      const status = r.status === 'done' ? '<span class="badge good">完成</span>'
        : (r.status === 'stopped' ? '<span class="badge warn">中止</span>' : '<span class="badge bad">' + esc(r.status || '未知') + '</span>');
      return '<tr class="clickable" data-id="' + esc(r.id) + '"><td>' + esc(stamp) + '</td><td>' + esc(r.personaName || '') +
        '</td><td>' + models + '</td><td class="num">' + (r.dialogues || 0) + '</td><td>' + status +
        '</td><td><button class="btn small ghost" data-del="' + esc(r.id) + '">删除</button></td></tr>';
    }).join('');
    $('historyList').innerHTML = '<table><thead><tr><th>时间</th><th>人设</th><th>模型 / 总分</th><th class="num">对话</th><th>状态</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>';

    $('historyList').querySelectorAll('tr[data-id]').forEach(tr => {
      tr.onclick = async (e) => {
        if (e.target.closest('[data-del]')) return;
        await openRun(tr.dataset.id);
        switchTab('result');
      };
    });
    $('historyList').querySelectorAll('[data-del]').forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm('删除这次评测？人工标签会一起删除，且不可恢复。')) return;
        try {
          await apiJson('/api/eval/run/' + encodeURIComponent(btn.dataset.del), { method: 'DELETE' });
          toast('已删除');
          await loadHistory();
        } catch (err) {
          toast(err.message, 'err');
        }
      };
    });
  }

  /* ---------- 人工盲评 ---------- */

  async function loadQueue(runId) {
    if (!runId) return toast('先选一次评测', 'err');
    state.humanRunId = runId;
    if (state.humanMode === 'ab') return loadPairQueue(runId);
    try {
      const out = await apiJson('/api/eval/run/' + encodeURIComponent(runId) + '/human/queue?count=8');
      state.queue = out.queue || [];
      state.queueIndex = 0;
      updateHumanProgress(out.progress);
      if (!state.queue.length) {
        $('humanCard').innerHTML = '<div class="glass-card"><div class="empty">这次评测已经全部标完，或者没有可标注的对话。</div></div>';
        return;
      }
      renderHumanItem(state.queue[0]);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function updateHumanProgress(p) {
    if (!p) return;
    state.humanRemaining = Math.max(0, (p.total || 0) - (p.labeled || 0));
    $('humanProgressText').textContent = '已标注 ' + p.labeled + ' / ' + p.total + ' 段';
  }

  function renderHumanItem(item) {
    state.rating = { dims: {}, overall: null };
    const rateRows = DIMS.map(dim =>
      '<div class="rate-row" data-dim="' + dim + '">' +
      '<span class="name">' + esc(DIM_LABEL[dim]) + '</span>' +
      '<span class="desc">' + esc(DIM_DESC[dim]) + '</span>' +
      '<span class="rate-scale">' + [1, 2, 3, 4, 5].map(n =>
        '<button type="button" data-v="' + n + '">' + n + '</button>').join('') + '</span>' +
      '</div>'
    ).join('');

    $('humanCard').innerHTML =
      '<div class="glass-card human-shell">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">' +
      '<div><b style="font-size:13.5px">' + esc(item.scenarioLabel) + ' · ' + esc(item.scriptTitle) + '</b>' +
      '<div class="hint" style="margin-top:2px">人设：' + esc(item.personaName) + ' · 只看对话本身，不要猜模型</div></div>' +
      '<span class="badge muted">盲评 · 剩余 ' + state.humanRemaining + ' 段</span></div>' +

      '<div class="chat-box" style="max-height:40vh;margin-bottom:12px">' + renderChat(item.turns, { showProbe: false }) + '</div>' +

      rateRows +
      '<div class="rate-row" data-dim="overall" style="border-bottom:0;padding-top:12px">' +
      '<span class="name" style="color:var(--accent-light)">整体活人感</span>' +
      '<span class="desc">综合判断：这段像不像真人在聊</span>' +
      '<span class="rate-scale">' + [1, 2, 3, 4, 5].map(n => '<button type="button" data-v="' + n + '">' + n + '</button>').join('') + '</span>' +
      '</div>' +

      '<div class="flag-row">' +
      '<label><input type="checkbox" data-flag="roleBreak"> 出戏 / 自称 AI</label>' +
      '<label><input type="checkbox" data-flag="repeat"> 复读 / 模板化</label>' +
      '<label><input type="checkbox" data-flag="preachy"> 说教 / 急着给建议</label>' +
      '<label><input type="checkbox" data-flag="memoryFail"> 明显失忆</label>' +
      '</div>' +

      '<label class="field">备注（可选，写具体问题）</label>' +
      '<input type="text" id="humanNote" placeholder="例如：第 6 轮开始重复同一句安慰">' +
      '<div class="toolbar" style="margin-top:12px">' +
      '<span class="hint" id="rateHint" style="margin:0;flex:1">七个评分都选完才能提交</span>' +
      '<button class="btn" id="skipItem">跳过</button>' +
      '<button class="btn primary" id="submitRating" disabled>提交并下一段</button>' +
      '</div></div>';

    $('humanCard').querySelectorAll('.rate-row').forEach(row => {
      row.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-v]');
        if (!btn) return;
        row.querySelectorAll('button').forEach(b => b.classList.remove('on'));
        btn.classList.add('on');
        const dim = row.dataset.dim;
        if (dim === 'overall') state.rating.overall = Number(btn.dataset.v);
        else state.rating.dims[dim] = Number(btn.dataset.v);
        refreshSubmitState();
      });
    });

    $('submitRating').onclick = submitRating;
    $('skipItem').onclick = nextItem;
  }

  function refreshSubmitState() {
    const r = state.rating;
    const ready = r && r.overall != null && DIMS.every(d => Number.isFinite(r.dims[d]));
    const btn = $('submitRating');
    if (btn) btn.disabled = !ready;
    const hint = $('rateHint');
    if (hint) {
      const left = DIMS.filter(d => !Number.isFinite(r.dims[d])).length + (r.overall == null ? 1 : 0);
      hint.textContent = ready ? '可以提交' : '还差 ' + left + ' 项';
    }
  }

  async function submitRating() {
    const item = state.queue[state.queueIndex];
    if (!item) return;
    const flags = {};
    $('humanCard').querySelectorAll('[data-flag]').forEach(el => { flags[el.dataset.flag] = el.checked; });
    const body = {
      dialogueId: item.dialogueId,
      dims: state.rating.dims,
      overall: state.rating.overall,
      flags,
      note: $('humanNote').value.trim(),
      reviewer: localStorage.getItem('eval:reviewer') || ''
    };
    const btn = $('submitRating');
    btn.disabled = true;
    try {
      const out = await apiJson('/api/eval/run/' + encodeURIComponent(state.humanRunId) + '/human', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      updateHumanProgress(out.progress);
      toast('已保存（' + out.progress.labeled + '/' + out.progress.total + '）', 'ok');
      if (out.next) {
        // 服务端随机挑一段未标注的，比顺序下一条更不容易形成位置偏差
        state.queue.push(out.next);
        state.queueIndex = state.queue.length - 1;
        renderHumanItem(out.next);
      } else {
        nextItem();
      }
    } catch (err) {
      toast(err.message, 'err');
      btn.disabled = false;
    }
  }

  function nextItem() {
    state.queueIndex += 1;
    if (state.queueIndex < state.queue.length) {
      renderHumanItem(state.queue[state.queueIndex]);
    } else {
      $('humanCard').innerHTML = '<div class="glass-card"><div class="empty">这一批标完了。<br>可以再点「载入队列」抽下一批，或去「校准与历史」看一致性。</div></div>';
    }
  }

  /* ---------- 人工 A/B ---------- */

  function switchHumanMode(mode, opts) {
    if (!['absolute', 'ab'].includes(mode)) return;
    state.humanMode = mode;
    document.querySelectorAll('#tab-human [data-mode]').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    $('humanCard').hidden = mode !== 'absolute';
    $('humanPairCard').hidden = mode !== 'ab';
    $('humanHint').textContent = mode === 'ab'
      ? '甲、乙是同一段对话的两个版本，只有模型不同。选「哪段更像真人在聊」，不要猜模型；拿不准就选「差不多」。'
      : '评分口径：1 = 明显不像 / 不合格，3 = 及格，5 = 很好。六维独立打，不要因为总分好看就给高分。打完点「提交并下一段」，标签会存到服务端，用于校准裁判。';
    if (!opts || !opts.silent) {
      if (state.humanRunId) loadQueue(state.humanRunId);
    }
  }

  async function loadPairQueue(runId) {
    try {
      const out = await apiJson('/api/eval/run/' + encodeURIComponent(runId) + '/human/pairs?count=6');
      state.pairQueue = out.queue || [];
      state.pairIndex = 0;
      state.pairProgress = out.progress;
      updatePairProgress(out.progress);
      if (!state.pairQueue.length) {
        $('humanPairCard').innerHTML = '<div class="glass-card"><div class="empty">没有可比较的对话对：<br>需要至少两个模型跑过同一脚本，且都成功完成。</div></div>';
        return;
      }
      renderPairItem(state.pairQueue[0]);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function updatePairProgress(p) {
    if (!p) return;
    state.pairProgress = p;
    $('humanProgressText').textContent = '已比较 ' + p.voted + ' / ' + p.total + ' 对';
  }

  function renderPairItem(item) {
    state.pairChoice = null;
    const remaining = state.pairProgress ? Math.max(0, state.pairProgress.total - state.pairProgress.voted) : 0;
    $('humanPairCard').innerHTML =
      '<div class="glass-card human-shell" style="max-width:1040px">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">' +
      '<div><b style="font-size:13.5px">' + esc(item.scenarioLabel) + ' · ' + esc(item.scriptTitle) + '</b>' +
      '<div class="hint" style="margin-top:2px">同一脚本 · 匿名两版 · 只判断哪段更像真人</div></div>' +
      '<span class="badge muted">A/B · 剩余 ' + remaining + ' 对</span></div>' +

      '<div class="ab-grid">' +
      '<div class="ab-panel"><div class="ab-head"><b>甲</b><span class="hint" style="margin:0">版本 A</span></div>' +
      '<div class="chat-box">' + renderChat(item.a.turns, { showProbe: false }) + '</div></div>' +
      '<div class="ab-panel"><div class="ab-head"><b>乙</b><span class="hint" style="margin:0">版本 B</span></div>' +
      '<div class="chat-box">' + renderChat(item.b.turns, { showProbe: false }) + '</div></div>' +
      '</div>' +

      '<div class="toolbar" style="margin-top:4px">' +
      '<button class="btn ab-vote" data-pick="a">甲更像真人</button>' +
      '<button class="btn ab-vote" data-pick="b">乙更像真人</button>' +
      '<button class="btn ab-vote" data-pick="tie">差不多</button>' +
      '<span class="hint" style="margin:0;flex:1" id="pickHint">选一个才能提交</span>' +
      '<button class="btn primary" id="submitPair" disabled>提交并下一对</button>' +
      '</div>' +
      '<label class="field" style="margin-top:10px">备注（可选）</label>' +
      '<input type="text" id="pairNote" placeholder="例如：乙更短、但接住了情绪；甲像在写说明文">' +
      '</div>';

    $('humanPairCard').querySelectorAll('.ab-vote').forEach(btn => {
      btn.onclick = () => {
        state.pairChoice = btn.dataset.pick;
        $('humanPairCard').querySelectorAll('.ab-vote').forEach(b => b.classList.remove('primary'));
        btn.classList.add('primary');
        $('pickHint').textContent = btn.dataset.pick === 'tie' ? '已选：差不多' : '已选：' + (btn.dataset.pick === 'a' ? '甲' : '乙');
        $('submitPair').disabled = false;
      };
    });
    $('submitPair').onclick = submitPair;
  }

  async function submitPair() {
    const item = state.pairQueue[state.pairIndex];
    if (!item || !state.pairChoice) return;
    const btn = $('submitPair');
    btn.disabled = true;
    try {
      const out = await apiJson('/api/eval/run/' + encodeURIComponent(state.humanRunId) + '/human/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          aId: item.a.id,
          bId: item.b.id,
          winner: state.pairChoice,
          note: $('pairNote').value.trim()
        })
      });
      updatePairProgress(out.progress);
      toast('已记录（' + out.progress.voted + '/' + out.progress.total + '）', 'ok');
      if (out.next) {
        state.pairQueue.push(out.next);
        state.pairIndex = state.pairQueue.length - 1;
        renderPairItem(out.next);
      } else {
        nextPair();
      }
    } catch (err) {
      toast(err.message, 'err');
      btn.disabled = false;
    }
  }

  function nextPair() {
    state.pairIndex += 1;
    if (state.pairIndex < state.pairQueue.length) {
      renderPairItem(state.pairQueue[state.pairIndex]);
    } else {
      $('humanPairCard').innerHTML = '<div class="glass-card"><div class="empty">这一批比完了。<br>可以去「校准与历史」看人工与裁判的一致率。</div></div>';
    }
  }

  /* ---------- 校准 ---------- */

  async function loadCalibration(runId) {
    if (!runId) return toast('先选一次评测', 'err');
    state.calibRunId = runId;
    try {
      const out = await apiJson('/api/eval/run/' + encodeURIComponent(runId) + '/calibration');
      renderCalibration(out.calibration, out.progress, out.pairs, out.pairProgress);
    } catch (err) {
      $('calibBody').innerHTML = '<div class="empty">计算失败：' + esc(err.message) + '</div>';
    }
  }

  function verdictBadge(v) {
    const cls = v.code === 'good' ? 'good' : (v.code === 'fair' ? 'warn' : (v.code === 'poor' ? 'bad' : 'muted'));
    return '<span class="badge ' + cls + '">' + esc(v.label) + '</span>';
  }

  function renderCalibration(c, progress, pairs, pairProgress) {
    const abHtml = (() => {
      if (pairs && pairs.n) {
        return '<div class="note-box" style="margin-top:12px">人工 A/B 与裁判一致率：<b>' +
          Math.round((pairs.agreement || 0) * 100) + '%</b>（' + pairs.agree + '/' + pairs.n +
          ' 对，人工选「差不多」' + pairs.ties + ' 次）。' +
          (pairs.agreement >= 0.7 ? '裁判的成对判断可用于模型取舍。' : '低于 0.7 时，模型取舍以人工 A/B 为准。') + '</div>';
      }
      const voted = pairProgress ? pairProgress.voted : 0;
      return '<p class="hint" style="margin-top:12px">人工 A/B：已比较 ' + voted + ' / ' +
        (pairProgress ? pairProgress.total : 0) + ' 对；与裁判配对后才能算一致率。</p>';
    })();

    if (!c || !c.usable) {
      $('calibBody').innerHTML = '<div class="empty">已标注 ' + (c ? c.labeled : 0) + ' 段，但' +
        '绝对评分需要<strong>人工与裁判同时存在</strong>的样本才能算一致性（至少 3 段）。<br>' +
        '两两对比的一致率在下方单独统计，不受此限制。</div>' + abHtml;
      $('calibSub').textContent = '';
      return;
    }
    const rows = DIMS.map(dim => {
      const s = c.byDim[dim];
      return '<tr><td>' + esc(DIM_LABEL[dim]) + '</td><td class="num">' + s.n + '</td><td class="num">' +
        (s.spearman == null ? '—' : s.spearman.toFixed(2)) + '</td><td class="num">' + num(s.mae) +
        '</td><td class="num">' + (s.qwk == null ? '—' : s.qwk.toFixed(2)) + '</td><td class="num">' +
        (s.bias == null ? '—' : (s.bias > 0 ? '+' : '') + s.bias) + '</td><td>' + verdictBadge(s) + '</td></tr>';
    }).join('');
    const o = c.overall;
    $('calibSub').textContent = '可用样本 ' + c.usable + ' 段';
    $('calibBody').innerHTML =
      '<div class="table-wrap"><table><thead><tr><th>维度</th><th class="num">n</th><th class="num">Spearman ρ</th>' +
      '<th class="num">MAE</th><th class="num">QWK</th><th class="num">偏差(裁判−人)</th><th>结论</th></tr></thead><tbody>' +
      rows +
      '<tr style="background:rgba(99,102,241,0.06)"><td><b>总分</b></td><td class="num">' + o.n + '</td><td class="num">' +
      (o.spearman == null ? '—' : o.spearman.toFixed(2)) + '</td><td class="num">' + num(o.mae) +
      '</td><td class="num">' + (o.qwk == null ? '—' : o.qwk.toFixed(2)) + '</td><td class="num">' +
      (o.bias == null ? '—' : (o.bias > 0 ? '+' : '') + o.bias) + '</td><td>' + verdictBadge(o) + '</td></tr>' +
      '</tbody></table></div>' +
      '<p class="hint">ρ ≥ 0.7 才建议用裁判分做发布判定；0.5-0.7 只做诊断；低于 0.5 先改 rubric，别改模型。' +
      '偏差为正说明裁判比人宽松，为负说明更严。QWK 用 1-5 档计算，惩罚跨档错分。</p>' +
      (c.flagAgreement && c.flagAgreement.n
        ? '<p class="hint">「出戏」布尔判断一致率：' + Math.round(c.flagAgreement.roleBreak * 100) + '%（n=' + c.flagAgreement.n + '）</p>'
        : '') + abHtml;
  }

  document.addEventListener('DOMContentLoaded', boot);

  // 纯展示口径（与 eval/probe.js::summarizeProbes 字段一致），供单测校验前后端同口径，也便于调试。
  // 浏览器里仍是普通全局；Node 测试可用 vm 跑本文件后读取 window.__evalProbe。
  window.__evalProbe = {
    version: 2,
    probeStateOf,
    summarizeProbes,
    probeSummaryText,
    probeAccuracyText,
    probeStateBadge,
    hasJudgeEvidence,
    modelJudged,
    gradeOf
  };
})();
