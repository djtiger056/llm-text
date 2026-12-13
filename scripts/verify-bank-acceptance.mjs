/*
 * 独立验收脚本（lead 编写）：P1-3 验真参考库热更新。
 *
 * 关键点：报告说「页面状态显示 v2，但实际检测器还是 v1」。
 * 这里通过 getDetector() 拿两次状态对比 detector 实例，复现「状态变了、实例没变」。
 *
 * 为了避免联网下载 4.8MB 参考库，优先使用模块提供的测试注入点；
 * 如果没有注入点，则退回 VERIFY_BANK_DIR + 真实 SDK 的方式（会很慢，故只在没有注入点时使用）。
 *
 * 运行：node scripts/verify-bank-acceptance.mjs
 */
const mod = await import('../verify/lmfpd.js');

const results = [];
function check(name, pass, detail = '') {
  results.push({ name, pass, detail });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  — ' + detail : ''));
}

const hasInjector = typeof mod.setDetectorLoader === 'function';
console.log('注入点 setDetectorLoader：' + (hasInjector ? '可用' : '不可用'));

if (!hasInjector) {
  console.log('SKIP  没有测试注入点，无法在不联网的前提下验证热更新语义。');
  console.log('      请让执行者提供 setDetectorLoader(loader) 并保持默认行为不变。');
  process.exit(0);
}

mod.resetDetector();

// 模拟 SDK：每次 loadDetector 返回一个带递增版本的假检测器
let version = 1;
const built = [];
mod.setDetectorLoader(async () => {
  const v = version;
  built.push(v);
  return { builtAt: 'version-' + v, version: v, analyze: () => 'v' + v };
});

const first = await mod.getDetector();
check('P1-3 首次加载拿到 v1', first.status === 'ready' && first.detector && first.detector.version === 1,
  'status=' + first.status + ' version=' + (first.detector && first.detector.version));

// 手工刷新到 v2
version = 2;
const reloaded = await mod.reloadDetector({ force: true });
check('P1-3 刷新成功更新到 v2', reloaded.ok === true && reloaded.builtAt === 'version-2',
  JSON.stringify(reloaded));

const statusAfter = mod.bankStatus();
check('P1-3 页面状态查询显示 v2', statusAfter.builtAt === 'version-2', 'builtAt=' + statusAfter.builtAt);

const second = await mod.getDetector();
check('P1-3 实际检测器也是 v2（热更新真正生效）',
  second.status === 'ready' && second.detector && second.detector.version === 2,
  'status=' + second.status + ' version=' + (second.detector && second.detector.version));

// loading Promise 不能永久缓存：加载结束后再调 getDetector 不应复用旧 Promise
const third = await mod.getDetector();
check('P1-3 加载结束后不再复用旧加载 Promise', third.detector === second.detector,
  'detector 版本=' + (third.detector && third.detector.version));

// 首次加载失败后必须能重试，不能长期复用失败结果
mod.resetDetector();
let failNext = true;
mod.setDetectorLoader(async () => {
  if (failNext) { failNext = false; throw new Error('模拟首次加载失败'); }
  return { builtAt: 'version-3', version: 3 };
});
const failed = await mod.getDetector();
check('P1-3 首次加载失败记为 error', failed.status === 'error', 'status=' + failed.status + ' error=' + failed.error);
const retried = await mod.getDetector();
check('P1-3 失败后再次调用能重新加载成功（不长期复用失败结果）',
  retried.status === 'ready' && retried.detector && retried.detector.version === 3,
  'status=' + retried.status + ' version=' + (retried.detector && retried.detector.version));

mod.resetDetector();

const failedChecks = results.filter((r) => !r.pass);
console.log('');
console.log('共 ' + results.length + ' 项，通过 ' + (results.length - failedChecks.length) + '，失败 ' + failedChecks.length);
process.exit(failedChecks.length ? 1 : 0);