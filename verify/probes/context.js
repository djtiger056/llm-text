/**
 * 上下文窗口探针
 *
 * 中转站常见手法：声称 128K，实际 32K 就 400；或者窗口够但长上下文注意力被裁。
 * 做法：把随机编号埋在长文本中间，让模型找出来。
 *
 * 注意：答错不等于窗口不足（可能是注意力差），所以只有上游明确报 context length
 * 才判 fail，其余记 warn。
 */
import { randomBytes } from 'crypto';
import { callJson } from '../upstream.js';

const SENTENCES = [
  '这是一段用于填充上下文长度的测试文本，内容本身没有意义。',
  '请忽略这些句子的具体含义，它们只用来占据位置。',
  '远处的钟声在傍晚的风里传得很慢，像一条被拉长的线。',
  '桌上摊着几张旧地图，边角已经磨得发白。',
  '雨停之后，路面反射着路灯，行人走得很轻。',
  '他把杯子放在窗台上，杯壁还留着一点温度。',
  '纸页翻动的声音很细，混在空调的低鸣里几乎听不见。',
  '记录本上写着几行日期，墨迹深浅不一。',
  '走廊尽头的灯忽明忽暗，像在犹豫要不要亮着。',
  '这段话没有隐喻，也不需要被记住，请继续往下读。'
];

export function makeNeedle() {
  return 'ID-' + randomBytes(4).toString('hex').toUpperCase();
}

/**
 * 构造长文本：编号放在约 42% 的位置，避免总在开头/结尾被截断。
 * 用随机句序而不是重复同一段，减少 BPE 对重复文本的压缩。
 */
export function buildContextPrompt(chars, needle, rng = Math.random) {
  const target = Math.max(1000, Math.round(chars));
  const filler = (n) => {
    let out = '';
    while (out.length < n) {
      out += SENTENCES[Math.floor(rng() * SENTENCES.length)];
    }
    return out.slice(0, n);
  };
  const head = Math.floor(target * 0.42);
  const tail = Math.max(0, target - head);

  return `下面是一段长文本。请从头到尾阅读，找到其中标记为「记录编号」的值。\n\n` +
    `${filler(head)}\n\n记录编号：${needle}\n\n${filler(tail)}\n\n` +
    `问题：上面文本中的记录编号是什么？只输出编号本身（形如 ID-XXXXXXXX），不要解释。`;
}

function looksLikeWindowError(text) {
  return /context (length|window)|maximum context|too many tokens|token limit|exceeds? the maximum|too (large|long)|input is too long/i
    .test(String(text || ''));
}

/**
 * @param {object} ctx { url, apiKey, model, timeoutMs, signal }
 * @param {{sizes?:number[], onResult?:Function}} opts
 */
export async function runContextProbe(ctx, { sizes = [8000, 24000], onResult } = {}) {
  const results = [];

  for (const chars of sizes) {
    if (ctx.signal && ctx.signal.aborted) break;

    const needle = makeNeedle();
    const prompt = buildContextPrompt(chars, needle);
    const r = await callJson({
      url: ctx.url,
      apiKey: ctx.apiKey,
      model: ctx.model,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 32,
      temperature: 0,
      thinking: { style: 'none' },
      timeoutMs: Math.max(60000, Math.min(180000, ctx.timeoutMs || 120000))
    });

    const answer = (() => {
      try {
        const m = r.json.choices[0].message;
        if (typeof m.content === 'string') return m.content;
        if (Array.isArray(m.content)) return m.content.map(p => (typeof p === 'string' ? p : p.text || '')).join('');
      } catch { /* 结构不标准 */ }
      return '';
    })();

    const found = answer.includes(needle);
    let verdict;
    let detail;
    if (found) {
      verdict = 'pass';
      detail = `${chars} 字输入，找到编号`;
    } else if (!r.ok && looksLikeWindowError(r.error || r.text)) {
      verdict = 'fail';
      detail = `${chars} 字输入被上游拒绝：${String(r.error || '').slice(0, 120)}`;
    } else if (!r.ok) {
      verdict = 'warn';
      detail = `${chars} 字输入请求失败：${String(r.error || '').slice(0, 100)}`;
    } else {
      verdict = 'warn';
      detail = `${chars} 字输入返回 200，但没有找到编号（注意力或窗口可能被裁）`;
    }

    const item = {
      chars,
      needle,
      ok: r.ok,
      found,
      status: r.status,
      verdict,
      detail,
      elapsed: r.elapsed,
      promptTokens: r.json && r.json.usage ? r.json.usage.prompt_tokens : null
    };
    results.push(item);
    if (typeof onResult === 'function') onResult(item);
  }

  const verdict = results.some(r => r.verdict === 'fail')
    ? 'fail'
    : (results.some(r => r.verdict === 'warn') ? 'warn' : (results.length ? 'pass' : 'skipped'));

  return { results, verdict };
}
