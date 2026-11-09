/**
 * 可视化生成题（降智检测）：鹈鹕骑自行车
 *
 * 这道题**不做自动判分**（`manual: true`）——只负责让模型产出完整 HTML，
 * 把真实渲染效果原样呈现出来，由人看过不过关。
 *
 * 判分交给人的原因：结构能数，但「腿有没有真的踩在脚踏上」「身体起伏是否连贯」
 * 这类空间关系，正则和标签计数都判不准，硬判只会把画得对的模型误杀。
 *
 * 渲染方式见 report.js / public/verify.js：用
 * `<iframe sandbox="allow-scripts" srcdoc="...">` —— 允许脚本（模型可能用 JS 驱动动画），
 * 但不给 allow-same-origin，iframe 拿到不透明源，读不到父页面和 localStorage。
 */

const PROMPT = [
  '请用 HTML 和 SVG 制作一只鹈鹕骑自行车的循环动画。',
  '车轮持续旋转，脚踏绕中轴转动，双脚跟随脚踏运动，身体轻微起伏。',
  '不要调用图片生成工具，不使用现成图片或外部素材。',
  '输出完整、可直接在浏览器打开的 HTML 代码。'
].join('\n');

/** 从回答里提取第一个完整 <svg>；补上 xmlns，否则单独渲染时可能不显示（旧报告兜底用） */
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

/** 生成可视化题（一档只放一道，人工审核） */
export function generateVisualQuestions(n = 1) {
  if (n <= 0) return [];
  return [{
    id: 'vis-pelican',
    type: 'visual',
    label: '鹈鹕骑自行车',
    prompt: PROMPT,
    // 完整 HTML 页面比纯 SVG 长，留足配额；思考模型还会额外吃配额
    maxTokens: 8192,
    manual: true,
    check() {
      return { pass: null, manual: true, got: '人工审核' };
    }
  }];
}

export { PROMPT as VISUAL_PROMPT };
