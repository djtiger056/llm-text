/**
 * L2 能力抽检
 *
 * 题目全部参数化生成，判分完全程序化（数值匹配 / JSON 校验 / vm 跑断言），
 * 不调用 LLM 裁判 —— 既便宜，也避免「用被检测的模型给它自己判卷」。
 */
import { callJson } from '../upstream.js';
import { summarizeCapability } from '../stats.js';
import { looksLikeThinkingModel } from '../../llm-endpoint.js';
import { extractSvg, extractHtmlDocument, looksTruncated } from '../datasets/visual.js';

function contentOf(json) {
  if (!json) return '';
  const m = json.choices && json.choices[0] ? json.choices[0].message : null;
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).join('');
  }
  return '';
}

function reasoningTokensOf(json) {
  const d = json && json.usage && json.usage.completion_tokens_details;
  const n = d && Number(d.reasoning_tokens);
  return Number.isFinite(n) ? n : null;
}

/**
 * @param {object} ctx  { url, apiKey, model, thinking, timeoutMs }
 * @param {Array} questions  generateQuestionSet() 的结果
 * @param {Function} [onResult]
 */
export async function runCapability(ctx, questions, onResult) {
  const results = [];
  let useTemperature = true;

  let completionTokens = 0;
  let reasoningTokens = 0;
  let reasoningReported = false;
  let reasoningChars = 0;
  let samples = 0;
  let lengthCount = 0;
  let calls = 0;

  for (const q of questions) {
    if (ctx.signal && ctx.signal.aborted) break;

    const baseMax = Number(q.maxTokens) || 512;
    const baseBudget = ctx.thinking && ctx.thinking.enabled ? baseMax + 1024 : baseMax;
    let budget = baseBudget;
    const budgets = [];

    const makeCall = (temperature, maxTokens) => {
      const mt = maxTokens || budget;
      calls++;
      budgets.push(mt);
      return callJson({
        url: ctx.url,
        apiKey: ctx.apiKey,
        model: ctx.model,
        messages: [{ role: 'user', content: q.prompt }],
        maxTokens: mt,
        temperature,
        thinking: ctx.thinking,
        timeoutMs: ctx.timeoutMs || 90000
      });
    };

    let r = await makeCall(useTemperature ? 0 : undefined);

    // o 系列 / 部分新模型不接受 temperature=0，会直接 400；
    // 识别到就关掉温度重试一次，不浪费整道题。
    if (!r.ok && r.status === 400 && /temperature/i.test(r.text || '') && useTemperature) {
      useTemperature = false;
      r = await makeCall(undefined);
    }

    /*
     * 长输出题（可视化）被截断：加倍配额重试一次。
     * 实测 gemini-3.8-flash 写「鹈鹕骑车」时 8008 字被切断，正好停在鹈鹕尾羽的 path 中间，
     * 渲染出来只有一辆自行车 —— 看着像模型不会画，其实是输出配额不够。
     */
    if (q.retryOnTruncate && r.ok) {
      const firstText = contentOf(r.json);
      if (looksTruncated(firstText, r.finishReason) && budget < 24576) {
        const bigger = Math.min(24576, budget * 2);
        const r2 = await makeCall(useTemperature ? 0 : undefined, bigger);
        if (r2.ok && contentOf(r2.json).length > firstText.length) {
          r = r2;
          budget = bigger;
        }
      }
    }

    const answer = contentOf(r.json);
    const isManual = q.manual === true;
    const truncated = looksTruncated(answer, r.finishReason);

    // 人工审核题（鹈鹕图）不判分：pass 保持 null，既不进通过率也不进分母
    let checkRes = isManual
      ? { pass: null, manual: true, got: '人工审核' }
      : { pass: false, got: null };
    if (!isManual && r.ok && answer) {
      try {
        checkRes = q.check(answer) || checkRes;
      } catch (err) {
        checkRes = { pass: false, got: `判分异常：${err.message}` };
      }
    }

    const partial = !isManual && !checkRes.pass
      && (q.type === 'code' || q.type === 'visual')
      && Number(checkRes.passed) > 0;
    const score = isManual ? 0 : (checkRes.pass ? 1 : (partial ? 0.5 : 0));

    /*
     * 可视化题的正文是整段 HTML（可能带 <style> / <script>），answer 只留 1200 字就渲染不了。
     * 所以单独存一份完整 HTML，报告里用沙箱 iframe 原样跑；同时留一份提取后的 SVG 作为旧报告兜底。
     * 限制 240KB，防止畸形输出撑爆报告。
     */
    let svg = null;
    let html = null;
    if (q.type === 'visual') {
      // 去掉前置说明与 Markdown 围栏，只留 HTML 文档本体（否则 iframe 顶部会多一段解释）
      const doc = extractHtmlDocument(answer);
      if (doc && doc.length <= 240_000) html = doc;
      try {
        const raw = extractSvg(answer);
        if (raw) svg = raw.length > 240_000 ? null : raw;
      } catch { svg = null; }
    }

    if (answer) {
      samples++;
      // finish_reason=length 或结构上缺闭合标签，都算截断
      if (r.finishReason === 'length' || truncated) lengthCount++;
      const rt = reasoningTokensOf(r.json);
      if (rt != null) {
        reasoningReported = true;
        reasoningTokens += rt;
      }
      if (r.reasoning) reasoningChars += r.reasoning.length;
      const ct = r.json && r.json.usage ? Number(r.json.usage.completion_tokens) : 0;
      if (Number.isFinite(ct)) completionTokens += ct;
    }

    const item = {
      id: q.id,
      type: q.type,
      label: q.label,
      // 糖果题这类题面带表格，300 字会被截断，放宽到 1200
      prompt: q.prompt.slice(0, 1200),
      answer: answer.slice(0, 1200),
      // 可视化题：完整 HTML（沙箱渲染）与提取后的 SVG（旧报告兜底）
      html: html || undefined,
      svg: svg || undefined,
      manual: isManual || undefined,
      truncated: truncated || undefined,
      // 诊断用：试了几次、最后一次的配额（可视化题截断会翻倍重试）
      attempts: budgets.length,
      maxTokens: budgets[budgets.length - 1] || budget,
      pass: isManual ? null : !!checkRes.pass,
      partial: !!partial,
      score,
      got: checkRes.got == null ? null : checkRes.got,
      error: r.error || checkRes.error || null,
      elapsed: r.elapsed,
      finishReason: r.finishReason || null,
      expected: q.expected == null ? undefined : q.expected
    };
    results.push(item);
    if (typeof onResult === 'function') onResult(item);
  }

  // usage 没上报 reasoning_tokens 时，用思考文本长度粗估（约 3 字符/token）
  if (!reasoningReported && reasoningChars > 0) {
    reasoningTokens = Math.round(reasoningChars / 3);
  }
  const denom = completionTokens || (reasoningTokens + results.reduce((n, r) => n + Math.round((r.answer || '').length / 3), 0));

  const summary = summarizeCapability(results);
  return {
    results,
    summary,
    // 实际发出的请求数（可视化题截断会翻倍重试，不能按题数算）
    requests: calls,
    thinking: {
      requested: !!(ctx.thinking && ctx.thinking.enabled),
      reported: reasoningReported || reasoningChars > 0,
      ratio: denom > 0 ? reasoningTokens / denom : null,
      reasoningTokens,
      completionTokens: denom || null,
      looksLikeThinkingModel: looksLikeThinkingModel(ctx.model)
    },
    truncation: {
      samples,
      lengthCount,
      ratio: samples ? lengthCount / samples : 0
    }
  };
}
