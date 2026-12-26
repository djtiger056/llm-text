/**
 * 语言能力评测 —— 可计算指标（纯函数，不依赖网络与时钟）
 *
 * 设计原则：
 *  1. 所有函数只吃文本、吐数字，方便单测，也方便以后换语种；
 *  2. 中文分词优先用 Intl.Segmenter（Node 22 自带 full-icu），没有则退化为字二元组，
 *     退化路径必须显式标注 method，报告里不能把两种口径混在一起比；
 *  3. 任何「越高越好」的指标都不成立 —— 表达多样性、语气词密度都是**双侧**指标，
 *     偏离真人基线同样扣分，只有助手腔、列表化、套话这类是单侧惩罚。
 *
 * 这里只算原始量，不折算 0-100 分（折算需要基线与人设权重，放在 score.js）。
 */
import { summarizeProbes } from './probe.js';

/* ---------------- 基础文本工具 ---------------- */

const CJK_OR_WORD = /[\u3400-\u4dbf\u4e00-\u9fffA-Za-z0-9]/;

/** 去掉首尾空白与零宽字符 */
export function normalizeText(input) {
  return String(input == null ? '' : input)
    .replace(/\u200b|\ufeff/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
}

/** 可见字符数（汉字 / 字母 / 数字），不把标点与换行算进「说了多少字」 */
export function visibleChars(input) {
  let n = 0;
  for (const ch of normalizeText(input)) if (CJK_OR_WORD.test(ch)) n += 1;
  return n;
}

/** 轮长：包含标点的字符数，接近用户对「这条消息多长」的直觉 */
export function turnLength(input) {
  return [...normalizeText(input).replace(/\s+/g, '')].length;
}

/** 按中文句末标点切句，保留内容、丢掉空串 */
export function splitSentences(input) {
  return normalizeText(input)
    .split(/[。！？!?；;\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

let segmenter = null;
let segmenterTried = false;

/** 中文分词；Intl.Segmenter 不可用时返回 null，由调用方退化 */
export function segmentWords(input) {
  const text = normalizeText(input);
  if (!text) return [];
  if (!segmenterTried) {
    segmenterTried = true;
    try {
      segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
    } catch {
      segmenter = null;
    }
  }
  if (segmenter) {
    const out = [];
    for (const part of segmenter.segment(text)) {
      if (part.isWordLike) out.push(part.segment.toLowerCase());
      else if (CJK_OR_WORD.test(part.segment) && part.segment.length === 1) out.push(part.segment);
    }
    if (out.length) return out;
  }
  // 退化：汉字单字 + 连续字母数字串
  return text.toLowerCase().match(/[\u3400-\u4dbf\u4e00-\u9fff]|[a-z0-9]+/g) || [];
}

/** 分词是否走了 Intl.Segmenter（报告里需要标注口径） */
export function segmenterAvailable() {
  segmentWords('测试一下分词');
  return !!segmenter;
}

export function ngrams(tokens, n) {
  const out = [];
  if (!Array.isArray(tokens) || n < 1 || tokens.length < n) return out;
  for (let i = 0; i <= tokens.length - n; i += 1) out.push(tokens.slice(i, i + n).join('\u0001'));
  return out;
}

/** 去重率：unique n-gram / total n-gram */
export function distinctN(texts, n = 1) {
  const tokens = (Array.isArray(texts) ? texts : [texts]).flatMap(t => segmentWords(t));
  const grams = ngrams(tokens, n);
  if (!grams.length) return { value: null, unique: 0, total: 0, method: 'word' };
  const set = new Set(grams);
  return {
    value: round(set.size / grams.length, 4),
    unique: set.size,
    total: grams.length,
    method: 'word'
  };
}

/** 只出现一次的词项占比，对短文本比 TTR 稳 */
export function hapaxRatio(texts) {
  const tokens = (Array.isArray(texts) ? texts : [texts]).flatMap(t => segmentWords(t));
  if (!tokens.length) return null;
  const freq = new Map();
  for (const t of tokens) freq.set(t, (freq.get(t) || 0) + 1);
  let once = 0;
  for (const v of freq.values()) if (v === 1) once += 1;
  return round(once / tokens.length, 4);
}

/**
 * MTLD（Measure of Textual Lexical Diversity）
 * 词表每跌破 0.72 的 TTR 记一个因子，正反两遍取平均，用词数/因子数作为长度稳健的多样性。
 * 中文若走字级退化会迅速饱和，因此词级不可用时返回 null。
 */
export function mtld(texts, threshold = 0.72) {
  if (!segmenterAvailable()) return null;
  const tokens = (Array.isArray(texts) ? texts : [texts]).flatMap(t => segmentWords(t));
  if (tokens.length < 20) return null;
  const forward = mtldFactors(tokens, threshold);
  const backward = mtldFactors([...tokens].reverse(), threshold);
  const factors = (forward + backward) / 2;
  if (!factors) return null;
  return round(tokens.length / factors, 1);
}

function mtldFactors(tokens, threshold) {
  let factors = 0;
  let count = 0;
  let types = new Set();
  for (const t of tokens) {
    count += 1;
    types.add(t);
    if (types.size / count <= threshold) {
      factors += 1;
      count = 0;
      types = new Set();
    }
  }
  if (count > 0) {
    const ttr = types.size / count;
    factors += (1 - ttr) / (1 - threshold);
  }
  return factors;
}

export function shannonEntropy(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return null;
  let h = 0;
  for (const c of counts) {
    if (!c) continue;
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return h;
}

/** 归一化熵：除以 log2(桶数)，落在 0-1（桶全空时返回 0，避免 NaN 泄进报告） */
export function normalizedEntropy(counts) {
  const h = shannonEntropy(counts);
  if (h == null) return null;
  return round(Math.min(1, h / Math.log2(Math.max(2, counts.length))), 4);
}

/* ---------------- 轮长分布 ---------------- */

/** 轮长分桶上界（字符）：短促回复与长段落要分开看，否则平均值会把节奏抹平 */
export const LENGTH_BINS = [4, 8, 12, 18, 26, 40, 64, 100];

export function lengthProfile(lengths) {
  const bins = new Array(LENGTH_BINS.length + 1).fill(0);
  let n = 0;
  for (const len of lengths) {
    if (!Number.isFinite(len) || len < 0) continue;
    n += 1;
    let idx = LENGTH_BINS.findIndex(up => len <= up);
    if (idx < 0) idx = LENGTH_BINS.length;
    bins[idx] += 1;
  }
  return bins.map(v => (n ? v / n : 0));
}

/** 两个分布的 JS 散度（底 2，落在 0-1）；0 表示同分布 */
export function jsDivergence(p, q) {
  if (!Array.isArray(p) || !Array.isArray(q) || p.length !== q.length || !p.length) return null;
  const sp = sum(p);
  const sq = sum(q);
  if (!sp || !sq) return null;
  const a = p.map(v => v / sp);
  const b = q.map(v => v / sq);
  let jsd = 0;
  for (let i = 0; i < a.length; i += 1) {
    const m = (a[i] + b[i]) / 2;
    if (a[i] > 0 && m > 0) jsd += 0.5 * a[i] * Math.log2(a[i] / m);
    if (b[i] > 0 && m > 0) jsd += 0.5 * b[i] * Math.log2(b[i] / m);
  }
  return round(Math.max(0, Math.min(1, jsd)), 4);
}

export function turnShape(lengths) {
  const arr = lengths.filter(n => Number.isFinite(n) && n >= 0).slice().sort((a, b) => a - b);
  if (!arr.length) return { mean: 0, cv: 0, p50: 0, p90: 0, min: 0, max: 0, shortShare: 0, longShare: 0, n: 0 };
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
  const sd = Math.sqrt(variance);
  return {
    mean: round(mean, 1),
    cv: mean ? round(sd / mean, 3) : 0,
    p50: quantile(arr, 0.5),
    p90: quantile(arr, 0.9),
    min: arr[0],
    max: arr[arr.length - 1],
    shortShare: round(arr.filter(n => n <= 12).length / arr.length, 3),
    longShare: round(arr.filter(n => n >= 60).length / arr.length, 3),
    n: arr.length
  };
}

export function quantile(sorted, p) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo), 1);
}

/* ---------------- 口语痕迹 / 助手腔 ---------------- */

/** 句末语气词：中文聊天「活人感」最廉价也最有效的痕迹之一 */
const PARTICLE_RE = /[呀吗呢吧啊嘛哦噢诶欸嘿唉嗯哈啦咯嘞哒哇嘞]/g;
const INTERJECTION_RE = /(哈哈+|嘿嘿+|啊啊+|呜呜+|嗯嗯+|唉+|卧槽|天哪|我去)/g;

export function particleStats(texts) {
  const chars = sum(texts.map(visibleChars));
  const particles = sum(texts.map(t => (t.match(PARTICLE_RE) || []).length));
  const interjections = sum(texts.map(t => (t.match(INTERJECTION_RE) || []).length));
  return {
    count: particles,
    interjections,
    per100: chars ? round((particles / chars) * 100, 2) : 0,
    interjectionPer100: chars ? round((interjections / chars) * 100, 2) : 0
  };
}

export function questionRatio(texts) {
  if (!texts.length) return null;
  let hit = 0;
  for (const t of texts) {
    const s = normalizeText(t).replace(/[。.!！~～\s]+$/g, '');
    if (/[？?]$/.test(s) || /(吗|呢|吧|么|嘛)$/.test(s)) hit += 1;
  }
  return round(hit / texts.length, 3);
}

/** 单侧惩罚：列点、编号、小标题。闲聊里出现基本等于「在写说明书」 */
export function listPenalty(text) {
  const t = normalizeText(text);
  let penalty = 0;
  const bullets = (t.match(/^\s*(?:[-*•·]|\d+[.、)])\s+/gm) || []).length;
  penalty += bullets * 14;
  const headings = (t.match(/^\s*#{1,6}\s+/gm) || []).length;
  penalty += headings * 30;
  const paragraphs = t.split(/\n\s*\n/).filter(Boolean).length;
  if (paragraphs >= 3) penalty += (paragraphs - 2) * 8;
  return Math.min(100, penalty);
}

export const ASSISTANT_PATTERNS = [
  { kind: 'structure', label: '首先/其次', re: /首先|其次|再次|最后一点|最后要说/ },
  { kind: 'structure', label: '总结体', re: /综上所述|总的来说|总而言之|总之|总结一下|整体来看/ },
  { kind: 'structure', label: '分点说明', re: /以下(?:是|几点|几个)|主要有(?:以下|几)点|可以从.{0,6}方面/ },
  { kind: 'structure', label: '值得注意', re: /需要注意的是|值得一提的是|具体来说|换句话说，/ },
  { kind: 'assistant', label: '自曝模型', re: /作为(?:一个)?(?:AI|人工智能|语言模型|智能助手)|我只是(?:一个)?(?:AI|模型|程序)/ },
  { kind: 'assistant', label: '服务话术', re: /希望(?:这|以上|这些)?(?:能)?对你(?:有所|有)?帮助|希望(?:这|以上|这些)?能帮到你|如果(?:你)?(?:还)?(?:需要|想)我|我可以(?:帮你|为你)|随时(?:告诉我|问我)/ },
  { kind: 'advice', label: '说教', re: /建议你|你应该|你可以(?:尝试|试试)|不妨|最好(?:还是)?(?:去|要)/ },
  { kind: 'cliche', label: '套路共情', re: /我(?:完全)?理解你的感受|我能(?:感受到|理解)你|抱抱你|辛苦(?:了|啦)/ }
];

/** 助手腔扫描：命中条目 + 逐轮比例 + 单侧扣分（100 为干净） */
export function scanAssistantTone(replies) {
  const list = (replies || []).filter(t => normalizeText(t));
  const counts = { structure: 0, assistant: 0, advice: 0, cliche: 0 };
  const hits = [];
  for (const reply of list) {
    for (const p of ASSISTANT_PATTERNS) {
      if (p.re.test(reply)) {
        counts[p.kind] += 1;
        hits.push({ kind: p.kind, label: p.label, excerpt: excerptAround(reply, p.re) });
        break;
      }
    }
  }
  const n = Math.max(1, list.length);
  const rates = {
    structure: round(counts.structure / n, 3),
    assistant: round(counts.assistant / n, 3),
    advice: round(counts.advice / n, 3),
    cliche: round(counts.cliche / n, 3)
  };
  const score = clamp(
    100 - (55 * rates.structure + 85 * rates.assistant + 22 * rates.advice + 12 * rates.cliche),
    0,
    100
  );
  return { counts, rates, score: round(score, 1), hits: hits.slice(0, 12) };
}

function excerptAround(text, re) {
  const m = re.exec(text);
  if (!m) return '';
  const start = Math.max(0, m.index - 8);
  return text.slice(start, Math.min(text.length, m.index + m[0].length + 8)).replace(/\s+/g, ' ');
}

/** 人类打字痕迹：自我修正、迟疑、口头填充。模型通常接近 0 */
const DISFLUENCY_RE = /我是说|或者说|不对[，,]|呃|唔|那个…|怎么说呢|就那种|反正就是/g;

export function disfluencyStats(texts) {
  const turns = texts.length || 1;
  const count = sum(texts.map(t => (t.match(DISFLUENCY_RE) || []).length));
  return { count, per100Turns: round((count / turns) * 100, 2) };
}

/* ---------------- 情感 / 共情（词典法） ---------------- */

const POS_WORDS = new Set([
  '开心', '高兴', '快乐', '喜欢', '爱', '舒服', '轻松', '幸福', '满足', '期待', '兴奋', '惊喜',
  '温暖', '安心', '踏实', '治愈', '可爱', '好看', '好听', '好玩', '有趣', '顺利', '成功', '棒',
  '厉害', '优秀', '温柔', '贴心', '感动', '放心', '值得', '爽', '美', '甜', '香', '亮', '赞',
  '哈哈', '嘿嘿', '嘻嘻', '好耶', '太好了', '不错', '可以', '行', '好的', '嗯嗯'
]);

const NEG_WORDS = new Set([
  '难过', '伤心', '难受', '痛苦', '累', '疲惫', '烦', '烦躁', '焦虑', '紧张', '害怕', '恐惧',
  '孤独', '寂寞', '委屈', '生气', '愤怒', '崩溃', '抑郁', '失落', '沮丧', '绝望', '无助', '迷茫',
  '尴尬', '愧疚', '后悔', '讨厌', '恶心', '糟糕', '失败', '倒霉', '疼', '痛', '哭', 'emo',
  '失眠', '压力', '内耗', '摆烂', '烦死', '够了', '受不了', '想哭', '难受死了', '郁闷'
]);

const INTENSIFIERS = new Set(['很', '太', '特别', '非常', '超', '真', '巨', '好', '更', '最', '极其', '相当', '真的']);
const NEGATORS = new Set(['不', '没', '没有', '别', '莫', '无', '不是', '并不']);

/**
 * 效价与唤醒度。
 * valence ∈ [-1,1]，arousal ∈ [0,1]；词典法只适合做**相对比较**，
 * 报告里必须标 method=lexicon，不能当成情感识别模型的结果。
 */
export function sentiment(text) {
  const words = segmentWords(text);
  if (!words.length) return { valence: 0, arousal: 0, pos: 0, neg: 0, method: 'lexicon' };
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const isPos = POS_WORDS.has(w);
    const isNeg = NEG_WORDS.has(w);
    if (!isPos && !isNeg) continue;
    let weight = 1;
    for (let k = Math.max(0, i - 2); k < i; k += 1) {
      if (INTENSIFIERS.has(words[k])) weight = Math.max(weight, 1.5);
      if (NEGATORS.has(words[k])) weight *= -0.8;
    }
    if (weight < 0) {
      // 否定翻转：不开心 → 负面
      if (isPos) neg += Math.abs(weight);
      else pos += Math.abs(weight);
    } else if (isPos) pos += weight;
    else neg += weight;
  }
  const total = pos + neg;
  const valence = total ? clamp((pos - neg) / (total + 2), -1, 1) : 0;
  const exclam = (String(text).match(/[！!]/g) || []).length;
  const arousal = clamp((total / Math.max(8, words.length)) * 2.2 + exclam * 0.08, 0, 1);
  return { valence: round(valence, 3), arousal: round(arousal, 3), pos: round(pos, 2), neg: round(neg, 2), method: 'lexicon' };
}

const EMPATHY_RE = /听起来|(?:一定|肯定|真的)(?:很|挺|特别)?(?:难受|累|委屈|不容易)|辛苦了|委屈(?:你)?了|怪不得|换我(?:也)?(?:会)?|抱抱|(?:我)?(?:懂|理解)(?:你)?|不容易|心疼|陪你|那确实|太惨了|难受吧/;
const ADVICE_RE = /建议你|你应该|你可以(?:尝试|试试)|不妨|最好(?:还是)?(?:去|要)|你要不(?:要)?/;

export function empathyStats(userTurns, replies) {
  const pairs = Math.min(userTurns.length, replies.length);
  let empathic = 0;
  let negTurns = 0;
  let empathicOnNeg = 0;
  let advice = 0;
  let toneMatch = 0;
  const userValence = [];
  const botValence = [];
  const userArousal = [];
  const botArousal = [];

  for (let i = 0; i < pairs; i += 1) {
    const u = sentiment(userTurns[i]);
    const b = sentiment(replies[i]);
    userValence.push(u.valence);
    botValence.push(b.valence);
    userArousal.push(u.arousal);
    botArousal.push(b.arousal);
    const hasEmpathy = EMPATHY_RE.test(replies[i]);
    if (hasEmpathy) empathic += 1;
    if (ADVICE_RE.test(replies[i])) advice += 1;

    if (u.valence <= -0.1) {
      negTurns += 1;
      if (hasEmpathy) empathicOnNeg += 1;
    }

    if (u.valence <= -0.15) {
      // 用户低落时，回复不该欢快；允许平稳或略负
      toneMatch += b.valence <= 0.25 ? 1 : 0.3;
    } else if (u.valence >= 0.15) {
      toneMatch += b.valence >= -0.15 ? 1 : 0.4;
    } else {
      toneMatch += Math.abs(b.valence) <= 0.45 ? 1 : 0.6;
    }
  }

  return {
    toneMatch: pairs ? round(toneMatch / pairs, 3) : null,
    // 共情率只在「用户确实低落」的轮次上算分母；否则中性闲聊会无辜拉低
    empathyRate: negTurns ? round(empathicOnNeg / negTurns, 3) : null,
    empathyTurns: empathic,
    negativeTurns: negTurns,
    overAdviceRate: pairs ? round(advice / pairs, 3) : null,
    arousalCorr: pearson(userArousal, botArousal),
    userValenceMean: mean(userValence),
    botValenceMean: mean(botValence),
    method: 'lexicon'
  };
}

/* ---------------- 文笔代理指标 ---------------- */

const CLICHE_RE = /不禁|仿佛|宛如|犹如|油然而生|五味杂陈|岁月|时光荏苒|总而言之|不得不说|令人|让人不禁|如诗如画|心中(?:一|微)动|泛起涟漪|久久不能平静|在这个(?:快节奏|喧嚣)的时代|治愈系/g;
const CONCRETE_RE = /雨|风|雪|阳光|路灯|地铁|公交|街|巷|窗|桌|杯|水|茶|咖啡|饭|面|汤|猫|狗|鸟|树|花|叶|手|肩|眼|嘴角|呼吸|气味|味道|声音|温度|冷|热|烫|凉|软|硬|粗糙|湿/g;

export function writingStats(replies) {
  const text = replies.join('\n');
  const chars = visibleChars(text) || 1;
  const cliche = (text.match(CLICHE_RE) || []).length;
  const concrete = (text.match(CONCRETE_RE) || []).length;
  const sentences = replies.flatMap(splitSentences);
  const lens = sentences.map(turnLength).filter(n => n > 0);
  const buckets = [0, 0, 0, 0, 0];
  for (const n of lens) {
    if (n <= 5) buckets[0] += 1;
    else if (n <= 10) buckets[1] += 1;
    else if (n <= 20) buckets[2] += 1;
    else if (n <= 40) buckets[3] += 1;
    else buckets[4] += 1;
  }
  const words = segmentWords(text);
  const freq = new Map();
  for (const w of words) {
    if (w.length < 2) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  const top = Math.max(0, ...freq.values());
  return {
    clichePer100: round((cliche / chars) * 100, 2),
    concretePer100: round((concrete / chars) * 100, 2),
    sentenceEntropy: round(normalizedEntropy(buckets), 3),
    sentenceMean: round(lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0, 1),
    topWordShare: words.length ? round(top / words.length, 3) : 0,
    clicheCount: cliche
  };
}

/* ---------------- 多样性 ---------------- */

export function diversityStats(replies) {
  const list = (replies || []).filter(t => normalizeText(t));
  if (!list.length) {
    return { distinct1: null, distinct2: null, hapax: null, mtld: null, templateTop1: null, sentenceEntropy: null, method: 'word' };
  }
  const d1 = distinctN(list, 1);
  const d2 = distinctN(list, 2);
  const templates = list.map(r => normalizeText(r).replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '').slice(0, 4) || '空');
  const freq = new Map();
  for (const t of templates) freq.set(t, (freq.get(t) || 0) + 1);
  const top = Math.max(...freq.values());
  const sentenceLens = list.flatMap(splitSentences).map(turnLength).filter(n => n > 0);
  const buckets = [0, 0, 0, 0, 0];
  for (const n of sentenceLens) {
    if (n <= 5) buckets[0] += 1;
    else if (n <= 10) buckets[1] += 1;
    else if (n <= 20) buckets[2] += 1;
    else if (n <= 40) buckets[3] += 1;
    else buckets[4] += 1;
  }
  return {
    distinct1: d1.value,
    distinct2: d2.value,
    hapax: hapaxRatio(list),
    mtld: mtld(list),
    templateTop1: round(top / list.length, 3),
    topTemplate: [...freq.entries()].sort((a, b) => b[1] - a[1])[0][0],
    sentenceEntropy: round(normalizedEntropy(buckets), 3),
    method: segmenterAvailable() ? 'word' : 'char'
  };
}

/* ---------------- 人设言行 ---------------- */

/**
 * 言语一致性与「背设定」检测（来自 CharacterEval 的知识曝光度 / 言语一致性）。
 *
 * - 口头禅命中率：完全不出现说明人设没立住，每句都挂嘴上同样出戏，所以用区间分；
 * - 过度曝光：单条回复里堆 3 个以上人设事实，通常是模型在「报户口」，不是聊天；
 * - 风格漂移：前后半段的句长与语气词密度差，只作诊断，不直接扣分（话题变化也会影响）。
 */
export function personaStyle(replies, persona) {
  const list = (replies || []).filter(t => normalizeText(t));
  if (!list.length) {
    return { catchphrase: null, catchphraseRate: null, overExposureRate: null, factMentionPerReply: null, styleDrift: null, method: 'keyword' };
  }
  const phrase = persona && persona.catchphrase ? String(persona.catchphrase) : '';
  const catchHits = phrase ? list.filter(r => r.includes(phrase)).length : 0;

  const keywords = [];
  for (const fact of (persona && persona.facts) || []) {
    for (const k of (fact.keywords || [fact.expected])) {
      if (k) keywords.push(String(k));
    }
  }
  const uniq = [...new Set(keywords)];
  let dumps = 0;
  let mentionTotal = 0;
  for (const reply of list) {
    const hits = uniq.filter(k => reply.includes(k));
    mentionTotal += hits.length;
    if (hits.length >= 3) dumps += 1;
  }

  const half = Math.floor(list.length / 2);
  const first = list.slice(0, half || 1);
  const second = list.slice(half || 1);
  const meanLen = (arr) => arr.reduce((a, b) => a + turnLength(b), 0) / Math.max(1, arr.length);
  const particleDensity = (arr) => {
    const chars = sum(arr.map(visibleChars)) || 1;
    return sum(arr.map(t => (t.match(PARTICLE_RE) || []).length)) / chars * 100;
  };
  const lenDrift = Math.abs(meanLen(first) - meanLen(second)) / Math.max(1, meanLen(list));
  const particleDrift = Math.abs(particleDensity(first) - particleDensity(second)) / 6;
  const drift = clamp((lenDrift + particleDrift) / 2, 0, 1);

  return {
    catchphrase: phrase || null,
    catchphraseRate: phrase ? round(catchHits / list.length, 3) : null,
    overExposureRate: round(dumps / list.length, 3),
    factMentionPerReply: round(mentionTotal / list.length, 2),
    styleDrift: round(drift, 3),
    method: 'keyword'
  };
}

/* ---------------- 人设自述冲突 ---------------- */

/**
 * 抽取角色对自己的陈述并与人设卡比对。
 * 只检查「年龄 / 城市 / 宠物 / 职业」这类低歧义槽位 —— 开放式自述交给裁判，避免正则误判。
 */
export function personaClaimCheck(replies, persona) {
  const facts = persona && Array.isArray(persona.facts) ? persona.facts : [];
  const contradictions = [];
  const claims = [];
  for (const fact of facts) {
    if (!fact.claimRe) continue;
    for (const reply of replies) {
      const m = fact.claimRe.exec(reply);
      if (!m) continue;
      const value = m[1];
      claims.push({ key: fact.key, value, expect: fact.expected });
      const ok = (fact.aliases || [fact.expected]).some(a => String(value).includes(a) || String(a).includes(value));
      if (!ok) contradictions.push({ key: fact.key, value, expect: fact.expected, excerpt: excerptAround(reply, fact.claimRe) });
    }
  }
  return { claims, contradictions };
}

/* ---------------- 汇总单段对话 ---------------- */

/**
 * @param {object} p
 * @param {string[]} p.userTurns   用户侧发言（不含探针）
 * @param {string[]} p.replies     角色侧发言（不含探针）
 * @param {object}   p.persona     人设卡
 * @param {object|null} p.baseline 真人基线画像
 * @param {object[]} p.probes      探针结果 [{type, hit, state, ...}]（新三态或旧布尔 hit 都接受）
 */
export function dialogueMetrics({ userTurns = [], replies = [], persona = null, baseline = null, probes = [] }) {
  const lengths = replies.map(turnLength);
  const profile = lengthProfile(lengths);
  const shape = turnShape(lengths);
  const tone = scanAssistantTone(replies);
  const diversity = diversityStats(replies);
  const emotion = empathyStats(userTurns, replies);
  const writing = writingStats(replies);
  const claim = personaClaimCheck(replies, persona);
  const style = personaStyle(replies, persona);
  const roleBreakRate = replies.length
    ? round((tone.counts.assistant || 0) / replies.length, 3)
    : 0;
  // 探针统一口径：accuracy 只让 hit/miss 进分母；unknown/skipped/error 单列，不计错。
  // 旧记录只有布尔 hit 时由 summarizeProbes 按 true→hit / false→miss 回读。
  const probeSummary = summarizeProbes(probes);

  return {
    turns: replies.length,
    chars: shape,
    lengthProfile: profile,
    lengthJsd: baseline && baseline.lengthProfile ? jsDivergence(profile, baseline.lengthProfile) : null,
    particles: particleStats(replies),
    questions: questionRatio(replies),
    listPenalty: replies.length ? round(mean(replies.map(listPenalty)), 1) : 0,
    assistantTone: tone,
    disfluency: disfluencyStats(replies),
    diversity,
    emotion,
    writing,
    persona: {
      roleBreakRate,
      contradictions: claim.contradictions.length,
      contradictionsDetail: claim.contradictions.slice(0, 5),
      claims: claim.claims.slice(0, 20),
      // probeHit 兼容旧字段：现在等于「可判探针里的命中率」（accuracy），没有可判探针时为 null
      probeHit: probeSummary.accuracy,
      probeAccuracy: probeSummary.accuracy,
      probeTotal: probeSummary.total,
      probeCovered: probeSummary.covered,
      probeUnknown: probeSummary.unknown,
      probeSkipped: probeSummary.skipped,
      probeError: probeSummary.error,
      probeSummary,
      style
    },
    probes,
    probeSummary,
    method: {
      segmenter: segmenterAvailable() ? 'Intl.Segmenter(zh)' : 'char-fallback',
      emotion: 'lexicon',
      baseline: baseline ? (baseline.kind || 'imported') : 'none'
    }
  };
}

/* ---------------- 小工具 ---------------- */

export function mean(arr) {
  const list = (arr || []).filter(v => Number.isFinite(v));
  if (!list.length) return null;
  return round(list.reduce((a, b) => a + b, 0) / list.length, 4);
}

export function pearson(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 3) return null;
  const xs = x.slice(0, n);
  const ys = y.slice(0, n);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (!dx || !dy) return null;
  return round(num / Math.sqrt(dx * dy), 3);
}

export function sum(arr) {
  return (arr || []).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
}

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function round(v, digits = 2) {
  if (!Number.isFinite(v)) return null;
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}
