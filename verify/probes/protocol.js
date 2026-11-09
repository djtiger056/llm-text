/**
 * L0 协议取证
 *
 * 这些证据都能被中转站伪造或改写，所以只用来发现「明显不对劲」，
 * 不能单独作为替换/降智的结论。每项都标 pass / warn / fail / info / skipped。
 */
import { callJson, callStream } from '../upstream.js';

function check(id, label, verdict, detail, data) {
  return { id, label, verdict, detail, data: data || null };
}

function echoMatches(declared, actual) {
  if (!declared || !actual) return false;
  const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = norm(declared);
  const b = norm(actual);
  return a === b || b.startsWith(a) || a.startsWith(b);
}

/** 从非流式响应里取正文 */
function messageContent(json) {
  try {
    const m = json.choices[0].message;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map(p => (typeof p === 'string' ? p : p.text || '')).join('');
    }
  } catch { /* 结构不标准 */ }
  return '';
}

export async function runProtocol(ctx, onCheck) {
  const checks = [];
  const push = (c) => {
    checks.push(c);
    if (typeof onCheck === 'function') onCheck(c);
    return c;
  };

  // 协议探针强制关思考：max_tokens 很小，思考会把正文吃光
  const probeThinking = { style: 'none' };

  /* 1. 基础连通 + 非流式结构 */
  const base = await callJson({
    url: ctx.url,
    apiKey: ctx.apiKey,
    model: ctx.model,
    messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
    maxTokens: 32,
    temperature: 0,
    thinking: probeThinking,
    timeoutMs: Math.min(ctx.timeoutMs || 60000, 60000)
  });

  push(check(
    'connect',
    '连通性',
    base.ok && !!messageContent(base.json) ? 'pass' : 'fail',
    base.ok
      ? (messageContent(base.json) ? `HTTP ${base.status}，${base.elapsed}ms` : 'HTTP 200，但响应里没有正文')
      : (base.error || '请求失败'),
    { endpoint: base.endpoint, status: base.status, elapsed: base.elapsed }
  ));

  if (!base.ok) {
    push(check('structure', '响应结构', 'skipped', '连通失败，后续结构检查跳过'));
    push(check('stream', '流式协议', 'skipped', '连通失败，跳过'));
    push(check('error-shape', '错误结构', 'skipped', '连通失败，跳过'));
    return { checks };
  }

  /* 2. model / id / usage / finish_reason */
  const json = base.json || {};
  push(check(
    'model-echo',
    'model 回显',
    echoMatches(ctx.model, json.model) ? 'pass' : (json.model ? 'warn' : 'warn'),
    json.model
      ? (echoMatches(ctx.model, json.model) ? `回显 ${json.model}` : `回显 ${json.model}，与申报 ${ctx.model} 不一致`)
      : '响应里没有 model 字段',
    { actual: json.model || null }
  ));

  const id = json.id ? String(json.id) : '';
  let idVerdict = 'warn';
  let idDetail = '响应里没有 id 字段';
  if (id) {
    if (/^chatcmpl[-_]/i.test(id)) { idVerdict = 'pass'; idDetail = `OpenAI 风格 id（${id.slice(0, 24)}）`; }
    else if (/^msg[-_]/i.test(id)) { idVerdict = 'info'; idDetail = `Anthropic 风格 id（${id.slice(0, 24)}）`; }
    else { idVerdict = 'info'; idDetail = `非标准 id 前缀（${id.slice(0, 24)}），中转站常见，不单独定罪`; }
  }
  push(check('id-format', 'id 格式', idVerdict, idDetail, { id: id || null }));

  const u = json.usage;
  const usageFields = u ? ['prompt_tokens', 'completion_tokens', 'total_tokens'].filter(k => typeof u[k] === 'number') : [];
  push(check(
    'usage',
    'usage 统计',
    usageFields.length === 3 ? 'pass' : (usageFields.length ? 'warn' : 'fail'),
    u ? `字段：${usageFields.join(', ') || '无'}` : '没有 usage 字段',
    u || null
  ));

  const finish = json.choices && json.choices[0] ? json.choices[0].finish_reason : null;
  push(check(
    'finish-reason',
    '结束原因',
    finish ? 'pass' : 'warn',
    finish ? `finish_reason=${finish}` : '缺少 finish_reason',
    { finish_reason: finish || null }
  ));

  /* 3. 流式协议 */
  const stream = await callStream({
    url: ctx.url,
    apiKey: ctx.apiKey,
    model: ctx.model,
    messages: [{ role: 'user', content: 'Count from 1 to 5, comma separated. No explanation.' }],
    maxTokens: 64,
    temperature: 0,
    thinking: probeThinking,
    timeoutMs: Math.min(ctx.timeoutMs || 60000, 90000)
  });

  let streamVerdict = 'pass';
  const streamNotes = [];
  if (!stream.ok) { streamVerdict = 'fail'; streamNotes.push(stream.error || '流式请求失败'); }
  else {
    if (!stream.content) { streamVerdict = 'fail'; streamNotes.push('没有正文'); }
    if (!stream.roleSeen) { streamVerdict = streamVerdict === 'fail' ? 'fail' : 'warn'; streamNotes.push('首包没有 delta.role'); }
    if (!stream.hasDone) { streamVerdict = streamVerdict === 'fail' ? 'fail' : 'warn'; streamNotes.push('没有收到 [DONE]'); }
    if (!stream.hasUsage) { streamVerdict = streamVerdict === 'fail' ? 'fail' : 'warn'; streamNotes.push('末包没有 usage'); }
    if (stream.parseErrors > 0) { streamVerdict = streamVerdict === 'fail' ? 'fail' : 'warn'; streamNotes.push(`${stream.parseErrors} 个分片 JSON 解析失败`); }
    if (!streamNotes.length) streamNotes.push(`${stream.eventCount} 个事件，首字节 ${stream.firstByteMs}ms`);
  }
  push(check('stream', '流式协议', streamVerdict, streamNotes.join('；'), {
    events: stream.eventCount,
    firstByteMs: stream.firstByteMs,
    hasDone: stream.hasDone,
    hasUsage: stream.hasUsage
  }));

  /* 4. 错误结构：故意传非法 temperature */
  const bad = await callJson({
    url: ctx.url,
    apiKey: ctx.apiKey,
    model: ctx.model,
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 8,
    temperature: 99,
    thinking: probeThinking,
    timeoutMs: Math.min(ctx.timeoutMs || 60000, 30000)
  });

  let errVerdict;
  let errDetail;
  if (bad.ok) {
    errVerdict = 'warn';
    errDetail = '非法 temperature 仍返回 200，参数校验被忽略';
  } else if (bad.json && bad.json.error) {
    errVerdict = 'pass';
    errDetail = `返回标准错误对象：${String(bad.json.error.message || bad.json.error.type || '').slice(0, 120)}`;
  } else if (bad.status >= 400) {
    errVerdict = 'warn';
    errDetail = `HTTP ${bad.status}，但不是标准 OpenAI 错误对象`;
  } else {
    errVerdict = 'skipped';
    errDetail = bad.error || '无法判断';
  }
  push(check('error-shape', '错误结构', errVerdict, errDetail, { status: bad.status }));

  /* 5. 元数据一致性（复用上面的响应，不额外发请求） */

  push(check(
    'system-fingerprint',
    'system_fingerprint',
    json.system_fingerprint ? 'pass' : 'info',
    json.system_fingerprint
      ? `存在：${String(json.system_fingerprint).slice(0, 32)}`
      : '响应没有 system_fingerprint（中转站常见，不单独定罪）',
    { value: json.system_fingerprint || null }
  ));

  const created = Number(json.created);
  let createdVerdict = 'info';
  let createdDetail = '响应没有 created 时间戳';
  if (Number.isFinite(created) && created > 0) {
    const deltaSec = Math.round(Date.now() / 1000 - created);
    if (Math.abs(deltaSec) > 3600) {
      createdVerdict = 'warn';
      createdDetail = `created 与本地时间相差 ${Math.round(deltaSec / 60)} 分钟（可能是缓存或伪造）`;
    } else {
      createdVerdict = 'pass';
      createdDetail = `created 与本地时间相差 ${Math.abs(deltaSec)} 秒`;
    }
  }
  push(check('created-time', '响应时间', createdVerdict, createdDetail, { created: Number.isFinite(created) ? created : null }));

  // usage 与实际正文的粗一致性：有正文却 0 completion_tokens，或 token 数离谱
  const sUsage = stream.usage;
  const sLen = String(stream.content || '').length;
  let usageSanity = 'skipped';
  let usageSanityDetail = '没有足够的 usage 或正文数据';
  if (sUsage && typeof sUsage.completion_tokens === 'number' && sLen > 0) {
    if (sUsage.completion_tokens === 0) {
      usageSanity = 'fail';
      usageSanityDetail = `有 ${sLen} 字正文，但 completion_tokens=0`;
    } else if (sUsage.completion_tokens > Math.max(20, sLen * 8)) {
      usageSanity = 'warn';
      usageSanityDetail = `正文 ${sLen} 字却上报 ${sUsage.completion_tokens} completion_tokens，比例异常`;
    } else {
      usageSanity = 'pass';
      usageSanityDetail = `正文 ${sLen} 字 / ${sUsage.completion_tokens} completion_tokens`;
    }
  }
  push(check('usage-sanity', 'usage 合理性', usageSanity, usageSanityDetail, {
    chars: sLen,
    completionTokens: sUsage ? sUsage.completion_tokens : null
  }));

  // 两次不同请求的 id 完全相同 → 可能命中缓存或伪造
  const idA = json.id ? String(json.id) : '';
  const idB = stream.responseId ? String(stream.responseId) : '';
  let idUnique = 'info';
  let idUniqueDetail = '缺少 id，无法比较';
  if (idA && idB) {
    if (idA === idB) {
      idUnique = 'warn';
      idUniqueDetail = '两次不同请求返回了相同 id（可能命中缓存或伪造）';
    } else {
      idUnique = 'pass';
      idUniqueDetail = '两次请求 id 不同';
    }
  }
  push(check('id-uniqueness', 'id 唯一性', idUnique, idUniqueDetail, { first: idA || null, second: idB || null }));

  return { checks };
}
