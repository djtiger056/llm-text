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

/**
 * 抽出模型输出里的 HTML 文档本体，去掉前置说明和 Markdown 代码围栏。
 *
 * 模型经常先写一段「这是一个使用 SVG 制作的动画……」，再 ```html 包裹正文。
 * 直接塞进 iframe 会把这段说明也渲染出来，页面顶部多一行字，看起来像渲染出错。
 * 这里从 <!DOCTYPE> / <html> 开始截，并去掉结尾的 ``` —— 判分和渲染都不受说明文字干扰。
 */
export function extractHtmlDocument(text) {
  let s = String(text || '');
  if (!s.trim()) return '';

  // 优先取 ```html 围栏里的内容；没闭合（被截断）就取到末尾
  const fence = s.match(/```(?:html)?[ \t]*\r?\n([\s\S]*)$/i);
  if (fence) s = fence[1];

  const start = s.search(/<!DOCTYPE\s+html|<html[\s>]/i);
  if (start > 0) s = s.slice(start);

  // 去掉结尾的围栏与说明文字（只在文档已经闭合时才截，避免误删被截断的正文）
  if (/<\/html>/i.test(s)) {
    const end = s.search(/<\/html>/i);
    s = s.slice(0, end + '</html>'.length);
  }
  return s.trim();
}

/** 输出是不是被截断了（配额不够 / 上游限流） */
export function looksTruncated(text, finishReason) {
  if (finishReason === 'length') return true;
  const s = String(text || '');
  if (!s) return false;
  // 要求输出完整 HTML：有开标签没闭标签，基本就是被切断
  if (/<html[\s>]/i.test(s) && !/<\/html>/i.test(s)) return true;
  if (/<svg[\s>]/i.test(s) && !/<\/svg>/i.test(s)) return true;
  return false;
}

/** 生成可视化题（一档只放一道，人工审核） */
export function generateVisualQuestions(n = 1) {
  if (n <= 0) return [];
  return [{
    id: 'vis-pelican',
    type: 'visual',
    label: '鹈鹕骑自行车',
    prompt: PROMPT,
    // 完整 HTML 页面比纯 SVG 长，留足配额；截断时探针会自动翻倍重试一次
    maxTokens: 8192,
    retryOnTruncate: true,
    manual: true,
    check() {
      return { pass: null, manual: true, got: '人工审核' };
    }
  }];
}

export { PROMPT as VISUAL_PROMPT };
