/**
 * 验真报告渲染（单文件 HTML）
 *
 * 为什么放服务端渲染而不是前端拼：
 * - 生成的文件自带全部样式，脱离服务也能打开、能发给人、能打印成 PDF；
 * - 不依赖 /api 可用性，历史报告长期存档后仍可读。
 *
 * 约定：不引任何外部资源（字体 / CDN / 图片），国内网络与离线环境都不会白屏。
 */

const VERDICT_TONE = {
  consistent: 'ok',
  suspect_swap: 'bad',
  suspect_downgrade: 'warn',
  suspect_mixed: 'bad',
  unknown_model: 'info',
  insufficient: 'muted'
};

const DIM_TONE = {
  pass: 'ok',
  warn: 'warn',
  fail: 'bad',
  skipped: 'muted',
  info: 'info'
};

const TIER_LABEL = { quick: '快检', standard: '标准', deep: '深度' };

/**
 * 把 SDK 的英文原文翻成人话。
 *
 * 老报告（2026-11-09 之前）把 `Received 0/3 valid samples...` 原样存进了 error，
 * 存档再翻出来还是看不懂。新报告在探针里就翻译过了，这里只是给旧数据兜底。
 */
function humanize(text) {
  const s = String(text == null ? '' : text);
  if (!/valid samples/i.test(s)) return s;
  return s.replace(
    /Received\s+\d+\/\d+\s+valid samples\.?\s*(Three valid samples are required\.?)?/i,
    '三个样本都没达到可归因的长度（输出被截断或没按要求生成）'
  );
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pct(n, digits = 0) {
  return Number.isFinite(n) ? `${(n * 100).toFixed(digits)}%` : '—';
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1000) return `${n}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const m = Math.floor(n / 60000);
  const s = Math.round((n % 60000) / 1000);
  return `${m}m${s}s`;
}

function fmtNum(n) {
  return Number.isFinite(n) ? Number(n).toLocaleString('zh-CN') : '—';
}

/** 报告里最受关注的三方对照：申报 / 下发 / 回显 / 指纹判定 */

/**
 * 模型名归一化比较。
 *
 * 同一模型在不同渠道的写法不一致：`claude-sonnet-5-5` / `claude-sonnet-5.5`、
 * `gpt-6` / `gpt-6-2026-01-01`。直接字符串相等会把它们判成不同模型，
 * 让人误以为被换了。这里去掉非字母数字再比，允许纯数字的日期快照后缀。
 */
function sameModel(a, b) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return long.startsWith(short) && /^\d+$/.test(long.slice(short.length));
}

function identityRows(run) {
  const fp = (run.fingerprint && run.fingerprint.summary) || {};
  const dist = Array.isArray(fp.distribution) ? fp.distribution : [];
  const top = dist[0] || null;
  const echo = (run.protocol && run.protocol.checks || [])
    .find(c => c.id === 'model-echo');

  // protocol 的检查项把附加信息放在 data 里（不是 evidence）
  const echoModel = echo && echo.data ? echo.data.actual : null;

  return [
    {
      label: '申报模型',
      hint: '你在页面上填的、用来做能力对比的模型名',
      value: run.declaredModel || run.model || '—',
      tone: ''
    },
    {
      label: '下发 model 字段',
      hint: '实际写进请求体的值',
      value: run.model || '—',
      tone: ''
    },
    {
      label: '上游回显 model',
      hint: '响应体里的 model，可被中转站伪造',
      value: echoModel || '未回显',
      tone: echoModel && run.model ? (sameModel(echoModel, run.model) ? '' : 'warn') : ''
    },
    {
      label: '指纹判定（真实最像）',
      hint: fp.validRounds
        ? `${fp.validRounds}/${fp.rounds} 轮有效归因，平均概率 ${pct(top ? top.avgProbability : 0)}`
        : '指纹未跑出有效样本',
      value: top ? top.name || top.model : '—',
      tone: top
        ? (sameModel(top.model, run.declaredModel || run.model) ? 'ok' : 'warn')
        : 'muted',
      extra: top ? pct(top.share) + ' 轮次占比' : ''
    }
  ];
}

function renderDimensions(result) {
  const dims = (result && result.dimensions) || [];
  if (!dims.length) return '';
  return `
  <section class="card">
    <h2>各维度判定</h2>
    <table class="tbl">
      <thead><tr><th style="width:110px">维度</th><th style="width:70px">结论</th><th>证据</th></tr></thead>
      <tbody>
        ${dims.map(d => `
        <tr>
          <td>${esc(d.label || d.id)}</td>
          <td><span class="tag ${DIM_TONE[d.verdict] || 'muted'}">${esc(d.verdictLabel || d.verdict || '—')}</span></td>
          <td class="dim-detail">${esc(humanize(d.detail || ''))}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>`;
}

function renderDistribution(fp) {
  const dist = (fp && Array.isArray(fp.distribution)) ? fp.distribution : [];
  if (!dist.length) return '';
  const max = Math.max(...dist.map(d => d.share), 0.0001);
  return `
  <section class="card">
    <h2>指纹候选分布</h2>
    <p class="note">参考库是闭集归因：即使模型不在库里，也会被归到「最像」的候选，概率不代表身份证明。</p>
    <div class="bars">
      ${dist.map(d => `
      <div class="bar-row">
        <span class="bar-name">${esc(d.name || d.model)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${Math.max(2, (d.share / max) * 100).toFixed(1)}%"></span></span>
        <span class="bar-val">${d.count} 次 / ${pct(d.share)}</span>
      </div>`).join('')}
    </div>
    ${fp.mixed ? '<p class="note bad">多轮出现第二候选且通过二项检验，疑似混流路由。</p>' : ''}
  </section>`;
}

/**
 * 指纹样本明细。
 *
 * 这一段是排障用的：失败时最想知道「模型到底输出了什么、被截断还是拒答、试了几次」，
 * 只给一句「没有有效样本」等于什么都没说。
 */
/**
 * 老报告里存的是 SDK 的英文原文（`Received 0/3 valid samples...`）。
 * 渲染时兜底翻译一次，免得存档翻出来还是看不懂。
 */
function readableRoundError(text) {
  const s = String(text || '');
  if (!s) return '无有效归因';
  if (/valid samples/i.test(s)) {
    return '三个样本都没达到可归因的长度（输出被截断或没按要求生成），看下方样本明细';
  }
  return s;
}

function renderFingerprintSamples(fp) {
  const rounds = (fp && Array.isArray(fp.rounds)) ? fp.rounds : [];
  if (!rounds.length) return '';

  const tokenOf = (s) => {
    if (s.state === 'complete') return ['ok', '完整'];
    if (s.state === 'truncated') return ['warn', '被截断'];
    return ['bad', '失败'];
  };

  return `
  <section class="card">
    <h2>指纹样本明细 <span class="sub">每轮 3 个挑战</span></h2>
    ${rounds.map(r => `
      <div class="round-block">
        <div class="round-head">
          <strong>第 ${r.index} 轮</strong>
          ${r.analysis
            ? `<span class="tag ok">最像 ${esc(r.analysis.predictionName || r.analysis.prediction)}</span>`
            : `<span class="tag muted">${esc(readableRoundError(r.error))}</span>`}
        </div>
        <table class="tbl compact">
          <thead>
            <tr>
              <th style="width:52px">#</th>
              <th style="width:78px">状态</th>
              <th style="width:118px">有效 / 要求</th>
              <th style="width:92px">max_tokens</th>
              <th style="width:66px">尝试</th>
              <th>输出预览</th>
            </tr>
          </thead>
          <tbody>
            ${(r.samples || []).map((s, i) => {
              const [tone, label] = tokenOf(s);
              return `
              <tr>
                <td class="mono">${i + 1}</td>
                <td><span class="tag ${tone}">${label}</span></td>
                <td class="mono">${s.valid_numbers != null ? s.valid_numbers : '—'} / ${s.expected_count != null ? s.expected_count : '—'}</td>
                <td class="mono">${s.max_tokens != null ? s.max_tokens : '—'}${s.attempts > 1 ? ' ↑' : ''}</td>
                <td class="mono">${s.attempts != null ? s.attempts : '—'}</td>
                <td class="q-cell"><span class="preview">${esc(
                  s.preview
                  || (s.numbers != null
                    ? `共 ${s.numbers} 个数字（旧版报告未保存原文预览）`
                    : (s.error || '（无内容）'))
                )}</span></td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`).join('')}
  </section>`;
}

/**
 * 把模型生成的 SVG 渲染成图。
 *
 * 用 <img src="data:image/svg+xml;base64,..."> 而不是内联注入：
 * 在 img 上下文里 SVG 不会执行脚本，模型输出里带 <script> 也伤不到打开报告的人。
 */
function renderSvgFigure(svg, label) {
  if (!svg) return '';
  try {
    const b64 = Buffer.from(String(svg), 'utf8').toString('base64');
    // 不加 loading="lazy"：报告常被整页打印成 PDF 或直接截图存档，
    // 懒加载在离屏/无头场景下不会触发，会留下一片白框。
    return `
      <div class="svg-box">
        <img src="data:image/svg+xml;base64,${b64}" alt="${esc(label || '模型生成的 SVG')}">
      </div>`;
  } catch {
    return '';
  }
}

/**
 * 把模型生成的完整 HTML 原样跑起来。
 *
 * sandbox="allow-scripts" 但**不给 allow-same-origin**：
 * 脚本可以跑（模型常用 JS 驱动动画），但 iframe 拿到的是不透明源，
 * 读不到父页面、cookie 和 localStorage，也改不了报告本身。
 */
function renderHtmlFrame(html, label) {
  if (!html) return '';
  return `
      <div class="svg-box">
        <iframe sandbox="allow-scripts" title="${esc(label || '模型生成的动画')}" srcdoc="${esc(html)}"></iframe>
      </div>`;
}

function renderCapability(cap) {
  const results = (cap && Array.isArray(cap.results)) ? cap.results : [];
  if (!results.length) return '';
  const scored = results.filter(r => !r.manual);
  const passed = scored.filter(r => r.pass).length;
  const manualCount = results.length - scored.length;
  const truncatedCount = results.filter(r => r.truncated).length;
  const sub = `${passed}/${scored.length} 通过`
    + (manualCount ? ` · ${manualCount} 张图人工审核` : '')
    + (truncatedCount ? ` · ${truncatedCount} 题输出被截断` : '');
  return `
  <section class="card">
    <h2>能力抽检 <span class="sub">${sub}</span></h2>
    <table class="tbl compact">
      <thead><tr><th style="width:34px">#</th><th style="width:88px">类型</th><th>题目</th><th style="width:72px">结果</th><th style="width:72px">耗时</th></tr></thead>
      <tbody>
        ${results.map((r, i) => `
        <tr class="${r.manual ? '' : (r.pass ? '' : 'row-fail')}">
          <td class="mono">${i + 1}</td>
          <td>${esc(r.label || r.type || '')}</td>
          <td class="q-cell">
            <details${r.type === 'visual' ? ' open' : ''}>
              <summary>${esc(String(r.prompt || '').slice(0, 90))}${String(r.prompt || '').length > 90 ? '…' : ''}</summary>
              <div class="detail-block">
                <div class="detail-label">完整题面</div>
                <pre>${esc(r.prompt || '')}</pre>
                ${r.html
                  ? `<div class="detail-label">真实渲染效果（模型生成的 HTML，沙箱运行）</div>${renderHtmlFrame(r.html, r.label)}`
                  : (r.svg ? `<div class="detail-label">渲染效果（模型生成的 SVG）</div>${renderSvgFigure(r.svg, r.label)}` : '')}
                ${r.truncated
                  ? `<div class="detail-label">输出完整性</div><pre class="err">输出被截断，渲染不完整 —— 已尝试 ${r.attempts || 1} 次（最后一次 max_tokens=${r.maxTokens || '?'}）。通常是上游限制输出长度或思考吃了配额，不是模型画错。</pre>`
                  : ''}
                <div class="detail-label">模型回答${String(r.answer || '').length >= 1200 ? '（预览，仅前 1200 字）' : ''}</div>
                <pre>${esc(r.answer || '（空）')}</pre>
                ${r.error ? `<div class="detail-label">判分说明</div><pre class="err">${esc(r.error)}</pre>` : ''}
                ${r.finishReason ? `<div class="detail-label">finish_reason</div><pre>${esc(r.finishReason)}</pre>` : ''}
              </div>
            </details>
          </td>
          <td>${r.truncated
            ? '<span class="tag warn" title="输出被截断，渲染不完整">截断</span>'
            : (r.manual
              ? '<span class="tag info">人工审核</span>'
              : `<span class="tag ${r.pass ? 'ok' : 'bad'}">${r.pass ? '通过' : '未过'}</span>`)}</td>
          <td class="mono">${fmtMs(r.elapsed)}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>`;
}

function renderProtocol(proto) {
  const checks = (proto && Array.isArray(proto.checks)) ? proto.checks : [];
  if (!checks.length) return '';
  return `
  <section class="card">
    <h2>协议取证</h2>
    <table class="tbl compact">
      <thead><tr><th style="width:130px">检查项</th><th style="width:62px">结论</th><th>说明</th></tr></thead>
      <tbody>
        ${checks.map(c => `
        <tr>
          <td>${esc(c.label || c.id)}</td>
          <td><span class="tag ${c.verdict === 'pass' ? 'ok' : (c.verdict === 'warn' ? 'warn' : 'bad')}">${c.verdict === 'pass' ? '通过' : (c.verdict === 'warn' ? '注意' : '异常')}</span></td>
          <td class="dim-detail">${esc(c.detail || '')}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>`;
}

function renderContext(ctx) {
  const results = (ctx && Array.isArray(ctx.results)) ? ctx.results : [];
  if (!results.length) return '';
  return `
  <section class="card">
    <h2>上下文窗口探针</h2>
    <table class="tbl compact">
      <thead><tr><th style="width:100px">长度</th><th style="width:62px">结论</th><th>说明</th></tr></thead>
      <tbody>
        ${results.map(r => `
        <tr>
          <td class="mono">${fmtNum(r.chars)} 字</td>
          <td><span class="tag ${r.verdict === 'pass' ? 'ok' : (r.verdict === 'warn' ? 'warn' : 'bad')}">${r.verdict === 'pass' ? '通过' : (r.verdict === 'warn' ? '注意' : '异常')}</span></td>
          <td class="dim-detail">${esc(r.detail || '')}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>`;
}

function renderSuggestions(result) {
  const list = (result && Array.isArray(result.suggestions)) ? result.suggestions : [];
  if (!list.length) return '';
  return `
  <section class="card">
    <h2>下一步建议</h2>
    <ul class="sugg">${list.map(s => `<li>${esc(s)}</li>`).join('')}</ul>
  </section>`;
}

/**
 * 渲染完整报告
 * @param {object} run 报告对象（logs/verify/*.json 的原样内容）
 * @returns {string} 完整 HTML 文档
 */
export function renderReportHtml(run) {
  const result = run.result || {};
  const fp = (run.fingerprint && run.fingerprint.summary) || {};
  const cap = run.capability || {};
  const tone = VERDICT_TONE[result.verdict] || 'muted';

  const title = `${run.declaredModel || run.model || '未知模型'} · 模型验真报告`;
  const rows = identityRows(run);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root {
    --bg: #0d1117; --panel: #161b22; --border: #2b333d; --text: #e6edf3;
    --muted: #8b949e; --ok: #3fb950; --warn: #d29922; --bad: #f85149;
    --info: #58a6ff; --mono: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 32px 20px; background: var(--bg); color: var(--text);
    font: 14px/1.65 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  .wrap { max-width: 980px; margin: 0 auto; }
  header { border-bottom: 1px solid var(--border); padding-bottom: 18px; margin-bottom: 22px; }
  h1 { font-size: 1.5rem; margin: 0 0 10px; letter-spacing: -0.01em; }
  h2 { font-size: 1rem; margin: 0 0 12px; font-weight: 600; }
  .meta { color: var(--muted); font-size: 0.82rem; font-family: var(--mono); display: flex; flex-wrap: wrap; gap: 6px 16px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 18px 20px; margin-bottom: 16px; }
  .hero { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 6px; }
  .badge { font-size: 0.95rem; font-weight: 700; padding: 5px 14px; border-radius: 999px; border: 1px solid currentColor; }
  .badge.ok { color: var(--ok); } .badge.warn { color: var(--warn); }
  .badge.bad { color: var(--bad); } .badge.info { color: var(--info); }
  .badge.muted { color: var(--muted); }
  .desc { color: var(--muted); font-size: 0.9rem; flex: 1 1 320px; min-width: 0; }
  .conf { font-family: var(--mono); font-size: 0.78rem; color: var(--muted); }
  .tbl { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
  .tbl th { text-align: left; color: var(--muted); font-weight: 500; font-size: 0.76rem; padding: 0 10px 8px 0; border-bottom: 1px solid var(--border); }
  .tbl td { padding: 9px 10px 9px 0; border-bottom: 1px solid rgba(255,255,255,0.05); vertical-align: top; }
  .tbl.compact td { padding: 7px 10px 7px 0; }
  .tbl tr:last-child td { border-bottom: none; }
  .row-fail td { background: rgba(248,81,73,0.06); }
  .dim-detail { color: #c9d1d9; }
  .mono { font-family: var(--mono); font-size: 0.8rem; color: var(--muted); }
  .tag { font-size: 0.72rem; padding: 2px 8px; border-radius: 5px; white-space: nowrap; font-weight: 600; }
  .tag.ok { color: var(--ok); background: rgba(63,185,80,0.14); }
  .tag.warn { color: var(--warn); background: rgba(210,153,34,0.16); }
  .tag.bad { color: var(--bad); background: rgba(248,81,73,0.14); }
  .tag.info { color: var(--info); background: rgba(88,166,255,0.14); }
  .tag.muted { color: var(--muted); background: rgba(139,148,158,0.14); }
  .id-tbl td { padding: 10px 12px 10px 0; }
  .id-label { font-weight: 600; }
  .id-hint { color: var(--muted); font-size: 0.76rem; }
  .id-value { font-family: var(--mono); font-size: 0.88rem; word-break: break-all; }
  .id-value.ok { color: var(--ok); } .id-value.warn { color: var(--warn); }
  .id-value.bad { color: var(--bad); } .id-value.muted { color: var(--muted); }
  .bars { display: flex; flex-direction: column; gap: 8px; }
  .bar-row { display: flex; align-items: center; gap: 10px; font-size: 0.84rem; }
  .bar-name { width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-track { flex: 1; height: 8px; background: rgba(255,255,255,0.07); border-radius: 4px; overflow: hidden; }
  .bar-fill { display: block; height: 100%; background: linear-gradient(90deg, #2f81f7, #58a6ff); border-radius: 4px; }
  .bar-val { width: 110px; text-align: right; font-family: var(--mono); font-size: 0.76rem; color: var(--muted); }
  .note { color: var(--muted); font-size: 0.8rem; margin: 0 0 12px; }
  .note.bad { color: var(--bad); margin: 12px 0 0; }
  .sub { color: var(--muted); font-weight: 400; font-size: 0.82rem; margin-left: 6px; }
  .sugg { margin: 0; padding-left: 20px; font-size: 0.88rem; }
  .sugg li { margin-bottom: 6px; }
  details summary { cursor: pointer; color: #c9d1d9; }
  details summary:hover { color: #fff; }
  .detail-block { margin-top: 8px; }
  .detail-label { color: var(--muted); font-size: 0.72rem; margin: 10px 0 4px; text-transform: uppercase; letter-spacing: 0.04em; }
  pre { margin: 0; padding: 10px 12px; background: rgba(0,0,0,0.35); border: 1px solid var(--border);
        border-radius: 6px; font-family: var(--mono); font-size: 0.76rem; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow: auto; }
  pre.err { color: var(--bad); }
  .q-cell { max-width: 520px; }
  .round-block { margin-bottom: 20px; }
  .round-block:last-child { margin-bottom: 0; }
  .round-head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; font-size: 0.88rem; }
  .preview { color: #c9d1d9; font-size: 0.78rem; word-break: break-word; }
  .svg-box {
    margin: 8px 0 4px; padding: 12px; background: #fff; border: 1px solid var(--border);
    border-radius: 8px; text-align: center;
  }
  .svg-box img { max-width: 100%; max-height: 420px; height: auto; display: inline-block; }
  .svg-box iframe { width: 100%; height: 420px; border: 0; display: block; background: #fff; border-radius: 6px; }
  footer { color: var(--muted); font-size: 0.76rem; text-align: center; margin-top: 26px; line-height: 1.8; }
  @media print {
    :root { --bg: #fff; --panel: #fff; --border: #ddd; --text: #111; --muted: #666; }
    body { padding: 0; }
    .card { break-inside: avoid; page-break-inside: avoid; }
    details { open: true; }
    details[open] summary { display: none; }
    .bar-track { background: #eee; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>模型验真报告</h1>
    <div class="meta">
      <span>${esc(fmtTime(run.startedAt))}</span>
      <span>耗时 ${fmtMs(run.elapsedMs)}</span>
      <span>档位 ${esc(TIER_LABEL[run.tier] || run.tier || '—')}</span>
      <span>${fmtNum(run.requests)} 请求 / ${fmtNum(run.tokens)} tokens</span>
      <span>Key …${esc(run.apiKeyTail || '****')}</span>
    </div>
  </header>

  <section class="card">
    <div class="hero">
      <span class="badge ${tone}">${esc(result.label || '未知结论')}</span>
      <span class="desc">${esc(result.desc || '')}</span>
      <span class="conf">置信度 ${esc(result.confidence || '—')}</span>
    </div>
  </section>

  <section class="card">
    <h2>模型对照</h2>
    <p class="note">中转站来源 <strong>${esc(run.host || '—')}</strong>　·　端点 <span class="mono">${esc(run.endpoint || '—')}</span></p>
    <table class="tbl id-tbl">
      <tbody>
        ${rows.map(r => `
        <tr>
          <td style="width:150px">
            <div class="id-label">${esc(r.label)}</div>
            <div class="id-hint">${esc(r.hint || '')}</div>
          </td>
          <td>
            <div class="id-value ${r.tone || ''}">${esc(r.value)}</div>
            ${r.extra ? `<div class="id-hint">${esc(r.extra)}</div>` : ''}
          </td>
        </tr>`).join('')}
      </tbody>
    </table>
  </section>

  ${renderDimensions(result)}
  ${renderDistribution(fp)}
  ${renderFingerprintSamples(run.fingerprint)}
  ${renderCapability(cap)}
  ${renderProtocol(run.protocol)}
  ${renderContext(run.context)}
  ${renderSuggestions(result)}

  <footer>
    报告 ID ${esc(run.id || '—')}<br>
    结果是指纹与行为证据，不是身份认证；单次不一致不等于服务商故意替换，请结合官方直连基线与多轮复测。
  </footer>
</div>
</body>
</html>`;
}

/** 建议的文件名（下载时用） */
export function reportFileName(run) {
  const model = String(run.declaredModel || run.model || 'model').replace(/[^\w.-]+/g, '_');
  const host = String(run.host || '').replace(/[^\w.-]+/g, '_');
  const d = new Date(run.startedAt || Date.now());
  const p = (x) => String(x).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return `verify-${model}${host ? '@' + host : ''}-${stamp}.html`;
}
