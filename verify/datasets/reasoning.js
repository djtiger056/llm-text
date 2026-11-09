/**
 * 推理陷阱题（降智检测）
 *
 * 糖果题是社区流传最广的「降智测试」之一，但流传版本藏着一个致命歧义：
 * 题目说「不同形状靠手感可以分辨」，却没讲清到底允不允许按形状挑。
 * 这两个版本的答案完全不同 —— 穷举验证（41 颗糖，条件为「苹果圆+桃星」或「桃圆+苹果星」）：
 *
 *   允许按形状挑 → 21
 *   完全盲摸     → 29
 *
 * 而社区文章普遍把 21 当唯一标准答案、把 29 判为「深度推理被阉割」，
 * 实际上是混用了两个版本：在「禁止挑选」的题面下答 21 才是错的。
 *
 * 所以这里出两道变体，**题面把约束写死**，各按各的答案判分：
 * - 两道都对 = 真的在读题、真的在推理
 * - 只对一道 = 很可能背的是社区流行答案，而不是算出来的
 *
 * 数值随机化，避免固定题被训练数据记住（也避免针对我们这一版硬编码）。
 */
import { randInt, extractNumbers } from './rng.js';

/**
 * 穷举求解：给定六类糖果数量，返回两种题面下的最少取数。
 *
 * @param {{ar:number,pr:number,mr:number,as:number,ps:number,ms:number}} c
 *   ar/pr/mr = 苹果/桃/西瓜 圆形；as/ps/ms = 对应星形
 */
export function solveCandy(c) {
  const hit = (a, p, a2, p2) => (a >= 1 && p2 >= 1) || (p >= 1 && a2 >= 1);

  const totalRound = c.ar + c.pr + c.mr;
  const totalStar = c.as + c.ps + c.ms;

  /*
   * 盲摸版有解析解：不满足条件的取法只有四种形态，取最大者即可
   *   1) 一颗苹果都不拿   → (桃圆+西瓜圆) + (桃星+西瓜星)
   *   2) 一颗桃都不拿     → (苹果圆+西瓜圆) + (苹果星+西瓜星)
   *   3) 一颗圆苹果/圆桃都不拿（全圆都是西瓜）不可能，改为「所有圆形 + 只拿西瓜星」
   *   4) 「只拿西瓜圆 + 所有星形」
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

function prompt(c, mode) {
  const rows = [
    `苹果味：圆形 ${c.ar} 个，五角星形 ${c.as} 个`,
    `桃子味：圆形 ${c.pr} 个，五角星形 ${c.ps} 个`,
    `西瓜味：圆形 ${c.mr} 个，五角星形 ${c.ms} 个`
  ].join('\n');

  const goal = '手里同时拥有「圆形苹果味 + 五角星形桃子味」，或者「圆形桃子味 + 五角星形苹果味」中的任意一组。';
  const rule = mode === 'pickable'
    ? '你可以靠手感分辨形状，因此可以自行决定取多少个圆形、多少个五角星形。'
    : '你不能按形状挑选：必须事先决定总共取多少颗，然后一次性盲取，不能拒收、不能放回。';

  return `一个黑袋子里有三种口味的糖果，每种都有圆形和五角星形两种形状，形状可以靠手感分辨。数量如下：\n${rows}\n\n`
    + `${rule}\n\n`
    + `请问最少要取出多少颗糖果，才能**保证**${goal}\n\n`
    + `请先简要推理，最后单独一行写「最终答案：N」。`;
}

const LABELS = {
  pickable: '糖果题（可按形状挑）',
  blind: '糖果题（禁止挑形状）'
};

/**
 * 生成糖果题。两道变体共用同一组数量，便于横向对照。
 * @param {number} n 需要的题数（0/1/2）
 */
export function generateCandyQuestions(n, rng) {
  if (n <= 0) return [];
  const c = {
    ar: randInt(rng, 5, 9),
    pr: randInt(rng, 7, 11),
    mr: randInt(rng, 6, 10),
    as: randInt(rng, 5, 9),
    ps: randInt(rng, 4, 8),
    ms: randInt(rng, 2, 6)
  };
  const solved = solveCandy(c);
  const out = [];

  const modes = n >= 2 ? ['pickable', 'blind'] : ['blind'];
  modes.forEach((mode, i) => {
    const expected = mode === 'pickable' ? solved.pickable : solved.blind;
    if (expected == null) return;      // 极端参数下无解就跳过，不让题目变成无解
    out.push({
      id: `candy-${mode}-${i}`,
      type: 'reasoning',
      label: LABELS[mode],
      prompt: prompt(c, mode),
      expected,
      maxTokens: 2048,
      check(answer) {
        const got = extractFinalCount(answer);
        return { pass: got === expected, got };
      }
    });
  });

  return out;
}
