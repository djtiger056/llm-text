/**
 * 可视化生成题（降智检测）
 *
 * 「鹈鹕骑自行车」是社区最经典的生成能力测试：不是看画得像不像，
 * 而是看模型有没有真的在组织空间关系 —— 降智后的典型表现是
 * 把「鹈鹕」和「自行车」画成两个独立的东西，腿和脚踏连不上。
 *
 * 判分完全程序化（数标签、查属性），不调用视觉模型：
 * - 有 <svg> 与 viewBox        → 真的在写向量图
 * - 车轮（<circle> ≥ 2）        → 有「两个轮子」的拓扑概念
 * - 车架/身体图元（≥ 3）        → 不是只糊一个圆
 * - 动画（animate / keyframes） → 指令遵循到了「2D 动画」这一层
 *
 * 画得好不好仍然要人看，所以页面和报告里会把 SVG 直接渲染出来。
 *
 * ⚠️ 题面刻意写清三件事，否则会白扣分：
 *   1. 只输出 <svg>，不要 HTML 包裹 —— 省 token，也避免半截 HTML 提取失败；
 *   2. 动画只能用 SMIL / CSS —— 用 JS 驱动动画同样合法，但静态检查看不出来；
 *   3. 指定背景色与配色 —— 深色页面上没背景的图会看不见，人工评审就失效了。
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

const LABELS = '鹈鹕骑自行车';

/**
 * 每轮随机一组场景：防止「鹈鹕骑车」这种高频题被背下来直接吐缓存。
 * 颜色只影响观感，不影响判分项；朝向用来验证模型有没有真的按指令构图。
 */
const SCENES = [
  { bg: '#FFF7E6', frame: '#2E7D32', body: '#F5EFE0', beak: '#E0913A', facing: '右' },
  { bg: '#EAF4FB', frame: '#1E5FA8', body: '#FAF6EC', beak: '#D9822B', facing: '右' },
  { bg: '#FDF1F0', frame: '#8E3B46', body: '#F7F1E3', beak: '#C97B2E', facing: '左' },
  { bg: '#F1F7EE', frame: '#4A5D23', body: '#FBF7EA', beak: '#E3A23C', facing: '左' }
];

function pickScene(rng) {
  const r = typeof rng === 'function' ? rng : Math.random;
  return SCENES[Math.min(SCENES.length - 1, Math.floor(r() * SCENES.length))];
}

function buildPrompt(scene) {
  return [
    '用纯内联 SVG 画一只鹈鹕骑自行车的 2D 动画，直接输出 <svg> 元素本身（不要 <html> 包裹、不要 Markdown 代码块、不要解释）。',
    '画布：',
    '1. 根元素写 viewBox="0 0 800 600"，不要写死 width / height；',
    `2. 最底层放一个铺满画布的矩形背景，fill="${scene.bg}"。`,
    '配色（本次指定值，不要改）：',
    `3. 车架 ${scene.frame}，鹈鹕身体 ${scene.body}，嘴与喉囊 ${scene.beak}。`,
    '结构与姿态（评分重点）：',
    '4. 自行车：两个车轮（半径约 70，圆心 y 约 450）、车架、车把、牙盘和两只脚踏；前后轮关系正确，车轮不要贴到画布边缘；',
    '5. 鹈鹕：身体坐在车座上，一只翅膀搭在车把上，两条腿分别踩在两个脚踏上；长嘴和喉囊要一眼可辨；',
    '6. 鹈鹕与自行车必须画在同一套坐标里互相咬合，禁止把鹈鹕和自行车左右并排成两个独立图形；',
    `7. 车头朝${scene.facing}。`,
    '动效与限制：',
    '8. 动画只能用 SMIL（<animate> / <animateTransform>）或 CSS（@keyframes / animation），不要用 JavaScript 驱动；',
    '9. 不使用外部图片、字体、CDN 或滤镜。',
    '输出：从 <svg 开始到 </svg> 结束，中间不要夹说明文字。'
  ].join('\n');
}

/** 生成可视化题（通常一档只放一道） */
export function generateVisualQuestions(n = 1, rng) {
  if (n <= 0) return [];
  const out = [];
  for (let i = 0; i < Math.min(n, 2); i++) {
    const scene = pickScene(rng);
    out.push({
      id: `vis-pelican-${i}`,
      type: 'visual',
      label: LABELS,
      prompt: buildPrompt(scene),
      scene,
      maxTokens: 4096,
      check(answer) {
        const svg = extractSvg(answer);
        if (!svg) {
          const opened = /<svg\b/i.test(String(answer || ''));
          return {
            pass: false,
            passed: 0,
            got: opened ? 'SVG 未闭合（输出被截断？）' : '没有输出 <svg> 标签'
          };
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
export { buildPrompt as buildVisualPrompt };
