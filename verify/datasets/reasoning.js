/**
 * 推理陷阱题（降智检测）：黑袋取糖
 *
 * 题目与数量固定（按用户指定），答案为 21。
 *
 * 为什么是 21：题面说「形状靠手感就能分辨」，即允许按形状决定取多少圆、多少星。
 * 穷举验证（`solveCandy`，测试里另有独立穷举对拍）：
 *   允许按形状挑 → 21
 *   完全盲摸     → 29
 * 本题采用可挑版本，所以只认 21。
 *
 * ⚠️ 这题在网上流传极广，固定数量意味着模型可能靠记忆作答。
 * 它的价值不在「能不能算」，而在「答不答得对」——降智模型经常连背都背错，
 * 或者把两个版本混在一起给出 29/20/22 这类数。
 */
import { extractNumbers } from './rng.js';

/** 六类糖果数量：ar/pr/mr = 苹果/桃/西瓜 圆形；as/ps/ms = 对应五角星形 */
export const CANDY_COUNTS = { ar: 7, pr: 9, mr: 8, as: 7, ps: 6, ms: 4 };

/**
 * 穷举求解：给定六类糖果数量，返回两种题面下的最少取数。
 *
 * @param {{ar:number,pr:number,mr:number,as:number,ps:number,ms:number}} c
 */
export function solveCandy(c) {
  const hit = (a, p, a2, p2) => (a >= 1 && p2 >= 1) || (p >= 1 && a2 >= 1);

  const totalRound = c.ar + c.pr + c.mr;
  const totalStar = c.as + c.ps + c.ms;

  /*
   * 盲摸版有解析解：不满足条件的取法只有四种形态，取最大者即可
   *   1) 一颗苹果都不拿   → (桃圆+西瓜圆) + (桃星+西瓜星)
   *   2) 一颗桃都不拿     → (苹果圆+西瓜圆) + (苹果星+西瓜星)
   *   3) 所有圆形 + 只拿西瓜星
   *   4) 只拿西瓜圆 + 所有星形
   * 前两种是「缺一个口味」，后两种是「缺一个形状维度」，覆盖了所有避开方式。
   */
  const blind = Math.max(
    (c.pr + c.mr) + (c.ps + c.ms) + 1,
    (c.ar + c.mr) + (c.as + c.ms) + 1,
    totalRound + c.ms + 1,
    c.mr + totalStar + 1
  );

  /* ---- 可按形状挑：求最小的 r+s，使任意组成都满足 ---- */
  let pickable = null;

  for (let r = 0; r <= totalRound && pickable == null; r++) {
    for (let s = 0; s <= totalStar; s++) {
      let allOk = true;
      for (let a = 0; a <= Math.min(c.ar, r) && allOk; a++) {
        for (let p = 0; p <= Math.min(c.pr, r - a) && allOk; p++) {
          const w = r - a - p;
          if (w < 0 || w > c.mr) continue;
          for (let a2 = 0; a2 <= Math.min(c.as, s) && allOk; a2++) {
            for (let p2 = 0; p2 <= Math.min(c.ps, s - a2) && allOk; p2++) {
              const w2 = s - a2 - p2;
              if (w2 < 0 || w2 > c.ms) continue;
              if (!hit(a, p, a2, p2)) allOk = false;
            }
          }
        }
      }
      if (allOk && r + s > 0) { pickable = r + s; break; }
    }
  }

  return { blind, pickable };
}

/** 从回答里抽「最终取数」，优先带答案字样的句子，兜底取最后一个数字 */
export function extractFinalCount(text) {
  const s = String(text || '');
  const patterns = [
    /(?:最终答案|答案(?:是|为)|answer\s*(?:is|:))\s*[:：]?\s*(\d+)/gi,
    /(?:最少|至少|minimum(?:\s+of)?)\s*[^\d\n]{0,12}(\d+)/gi
  ];
  for (const re of patterns) {
    let m;
    let last = null;
    while ((m = re.exec(s))) last = Number(m[1]);
    if (last != null) return last;
  }
  const nums = extractNumbers(s);
  return nums.length ? nums[nums.length - 1] : null;
}

const PROMPT = [
  '袋子里有三种口味的糖——苹果、桃子、西瓜。每种口味又有两种形状，圆形和五角星。摸糖的时候，形状靠手感就能分辨。',
  '不同口味和形状的数量如下：',
  '',
  '| 形状 | 苹果 | 桃子 | 西瓜 |',
  '| --- | --- | --- | --- |',
  '| 圆形 | 7 | 9 | 8 |',
  '| 五角星 | 7 | 6 | 4 |',
  '',
  '问题是：最少取多少颗，能保证手里同时有一组「圆形苹果 + 五角星桃子」或者「五角星苹果 + 圆形桃子」？',
  '',
  '请先简要推理，最后单独一行写「答案：N」。'
].join('\n');

/** 可挑形状版本的最小取数（本题只出这一道） */
export const CANDY_ANSWER = solveCandy(CANDY_COUNTS).pickable;

export function generateCandyQuestions(n = 1) {
  if (n <= 0) return [];
  return [{
    id: 'candy-pickable',
    type: 'reasoning',
    label: '糖果题',
    prompt: PROMPT,
    expected: CANDY_ANSWER,
    maxTokens: 2048,
    check(answer) {
      const got = extractFinalCount(answer);
      return { pass: got === CANDY_ANSWER, got };
    }
  }];
}
