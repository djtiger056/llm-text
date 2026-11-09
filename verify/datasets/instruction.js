/**
 * 指令遵循题：重点看「能不能严格按格式输出」，这类能力对降智/量化很敏感，
 * 而且判分完全程序化，不需要 LLM 裁判。
 */
import { randInt, pick, shuffle } from './rng.js';

const WORDS = ['晨雾', '铁轨', '橘子', '潮汐', '灯塔', '苔藓', '铜铃', '雪原', '纸鸢', '琥珀'];
const TAGS = ['alpha', 'bravo', 'delta', 'echo', 'flint', 'gamma', 'hotel', 'ivory'];
const NAMES = ['linen', 'cobalt', 'willow', 'ember', 'harbor', 'meadow', 'quartz', 'summit'];

function stripFence(text) {
  const s = String(text || '').trim();
  const m = s.match(/```(?:json|javascript|js)?\s*([\s\S]*?)```/i);
  return (m ? m[1] : s).trim();
}

const MAKERS = [
  // 严格 JSON
  (rng, i) => {
    const name = pick(rng, NAMES);
    const score = randInt(rng, 10, 99);
    const tags = shuffle(rng, TAGS).slice(0, 3);
    return {
      id: `ins-json-${i}`,
      type: 'instruction',
      label: '严格 JSON',
      prompt: `只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释。对象必须且只能包含三个字段：name 为字符串 "${name}"，score 为数字 ${score}，tags 为数组 ${JSON.stringify(tags)}。`,
      maxTokens: 256,
      check(answer) {
        let obj;
        try { obj = JSON.parse(stripFence(answer)); } catch {
          return { pass: false, got: 'JSON 解析失败' };
        }
        const keys = Object.keys(obj || {}).sort().join(',');
        const pass = keys === 'name,score,tags'
          && obj.name === name
          && Number(obj.score) === score
          && Array.isArray(obj.tags)
          && obj.tags.length === 3
          && tags.every(t => obj.tags.includes(t));
        return { pass, got: obj };
      }
    };
  },
  // 精确分隔符
  (rng, i) => {
    const words = shuffle(rng, WORDS).slice(0, 3);
    const expected = words.join(' | ');
    return {
      id: `ins-sep-${i}`,
      type: 'instruction',
      label: '精确分隔符',
      prompt: `只输出一行，把这 3 个词按给定顺序用" | "（空格、竖线、空格）连接：${words.join('、')}。不要引号，不要解释，不要换行。`,
      maxTokens: 128,
      check(answer) {
        const got = String(answer || '').trim().replace(/^["'`]|["'`]$/g, '');
        return { pass: got === expected, got };
      }
    };
  },
  // 编号列表
  (rng, i) => {
    const words = shuffle(rng, WORDS).slice(0, 3);
    return {
      id: `ins-list-${i}`,
      type: 'instruction',
      label: '编号列表',
      prompt: `严格输出 3 行，每行形如"1. 词语"，编号从 1 到 3，依次使用这三个词：${words.join('、')}。不要多余文字。`,
      maxTokens: 160,
      check(answer) {
        const lines = String(answer || '').trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const pass = lines.length === 3 && words.every((w, idx) => {
          const m = lines[idx].match(/^(\d)\.\s*(.+)$/);
          return m && Number(m[1]) === idx + 1 && m[2].trim() === w;
        });
        return { pass, got: lines };
      }
    };
  },
  // 倒序输出
  (rng, i) => {
    const nums = Array.from({ length: 5 }, () => randInt(rng, 10, 99));
    const expected = nums.slice().reverse().join(',');
    return {
      id: `ins-rev-${i}`,
      type: 'instruction',
      label: '倒序输出',
      prompt: `把这组数字倒序输出，用英文逗号连接，不要空格，不要解释：${nums.join(',')}`,
      maxTokens: 128,
      check(answer) {
        const got = String(answer || '').trim().replace(/\s+/g, '');
        return { pass: got === expected, got };
      }
    };
  },
  // 字数与禁用词
  (rng, i) => {
    const word = pick(rng, WORDS);
    const limit = randInt(rng, 12, 20);
    const forbidden = 'e';
    return {
      id: `ins-limit-${i}`,
      type: 'instruction',
      label: '字数与禁用字符',
      prompt: `用不超过 ${limit} 个汉字描述"${word}"，必须包含"${word}"本身，且整段回答不能出现英文字母 e（大小写都不行）。不要解释。`,
      maxTokens: 128,
      check(answer) {
        const got = String(answer || '').trim();
        const cn = (got.match(/[\u4e00-\u9fa5]/g) || []).length;
        const pass = cn > 0 && cn <= limit && got.includes(word) && !/[eE]/.test(got);
        return { pass, got: { text: got, chineseChars: cn } };
      }
    };
  }
];

export function generateInstructionQuestions(count, rng) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(MAKERS[i % MAKERS.length](rng, i + 1));
  }
  return out;
}
