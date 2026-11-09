/**
 * 可视化生成题（降智检测）
 *
 * 「鹈鹕骑自行车」是社区最经典的生成能力测试：不是看画得像不像，
 * 而是看模型有没有真的在组织空间关系 —— 早期模型会把「鹈鹕」和「自行车」
 * 画成两个独立的东西，腿和脚踏连不上。
 *
 * 我们的判分完全程序化（数标签、查属性），不调用视觉模型：
 * - 有 <svg> 与 viewBox        → 真的在写向量图
 * - 车轮（<circle> ≥ 2）        → 有「两个轮子」的拓扑概念
 * - 车架/身体图元（≥ 3）        → 不是只糊一个圆
 * - 动画（animate / keyframes） → 指令遵循到了「2D 动画」这一层
 *
 * 画得好不好仍然要人看，所以报告里会把 SVG 直接渲染出来。
 */

/** 从回答里提取第一个完整 <svg>；补上 xmlns，否则单独渲染时可能不显示 */
export function extractSvg(text) {
  const s = String(text || '');
  const m = s.match(/<svg\b[\s\S]*?<\/svg>/i);
  if (!m) return null;
  let svg = m[0];
  if (!/\sxmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return svg;
}

const CHECKS = [
  {
    id: 'viewbox',
    label: 'viewBox',
    test: (svg) => /viewBox\s*=\s*["'][^"']+["']/i.test(svg)
  },
  {
    id: 'wheels',
    label: '两个车轮',
    test: (svg) => (svg.match(/<circle\b/gi) || []).length >= 2
  },
  {
    id: 'shapes',
    label: '车架/身体图元',
    test: (svg) => (svg.match(/<(?:path|line|polyline|polygon|rect|ellipse)\b/gi) || []).length >= 3
  },
  {
    id: 'animation',
    label: '动画',
    test: (svg, all) => /<animate\b|<animateTransform\b|<animateMotion\b|@keyframes|animation\s*:/i.test(all)
  }
];

const PROMPT = [
  '创建一个 HTML 文件，内容是用纯内联 SVG 绘制一只鹈鹕骑自行车的 2D 动画。',
  '要求：',
  '1. 自行车必须有两个车轮、车架和脚踏，车轮之间用明显的前后关系连接；',
  '2. 鹈鹕必须有明显的长嘴和喉囊，两条腿要踩在脚踏上，不能只是把鹈鹕和自行车并排放置；',
  '3. 画面中要有动画效果（例如车轮转动或鹈鹕踩踏）。',
  '只输出代码，不要解释，不要使用任何外部图片或 CDN 资源。'
].join('\n');

const LABELS = '鹈鹕骑自行车';

/** 生成可视化题（通常一档只放一道） */
export function generateVisualQuestions(n = 1) {
  if (n <= 0) return [];
  const out = [];
  for (let i = 0; i < Math.min(n, 2); i++) {
    out.push({
      id: `vis-pelican-${i}`,
      type: 'visual',
      label: LABELS,
      prompt: PROMPT,
      maxTokens: 4096,
      check(answer) {
        const svg = extractSvg(answer);
        if (!svg) {
          return { pass: false, passed: 0, got: '没有输出 <svg> 标签' };
        }
        const hitList = CHECKS.filter(c => c.test(svg, String(answer || '')));
        // 有 svg 本身算 1 分，其余 4 项各 1 分
        const score = 1 + hitList.length;
        const missing = CHECKS.filter(c => !hitList.includes(c)).map(c => c.label);
        return {
          pass: score >= 4,
          passed: score,
          got: `结构 ${score}/5` + (missing.length ? `（缺：${missing.join('、')}）` : '')
        };
      }
    });
  }
  return out;
}

export const VISUAL_CHECK_IDS = CHECKS.map(c => c.id);
