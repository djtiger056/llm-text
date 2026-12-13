/**
 * 参考库热更新真的生效（P1-3 回归）。
 *
 * 现场：getDetector() 里 `if (loading) return loading;` 把首次加载的 Promise 永久缓存，
 * reloadDetector() 换了模块级 state，但所有调用方（指纹探针、/api/verify/bank）
 * 拿到的还是那根旧 Promise 里的旧 detector —— 界面显示新版本，实际归因用旧参考库。
 *
 * 这里用 setDetectorLoader() 注入假 SDK，全程不联网（真实参考库约 4.8MB）：
 *   - 不注入时 loader 仍走 import("lmfpd-sdk")，默认行为不变；
 *   - 加载结束后不再缓存 Promise，getDetector 始终返回「当前有效实例」；
 *   - 首次加载失败后能重试，不长期复用失败的 Promise；
 *   - refresh 失败保留旧库；refresh 与 load 并发时不重复加载、不抛错。
 *
 * 换版本只改注入函数内部的开关，不重新 setDetectorLoader —— 后者按约定会清空状态。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as lmfpd from '../verify/lmfpd.js';

const delay = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

/** 每个用例都从干净单例开始；顺手装上假 loader，避免任何用例触发真实下载 */
function fresh(loader = async () => ({ builtAt: 'idle-stub' })) {
  lmfpd.resetDetector();
  lmfpd.setDetectorLoader(loader);
}

test('导出 setDetectorLoader / resetDetector，且 reset 会清掉注入的 loader 与状态', async () => {
  assert.equal(typeof lmfpd.setDetectorLoader, 'function');
  assert.equal(typeof lmfpd.resetDetector, 'function');

  lmfpd.setDetectorLoader(async () => ({ builtAt: 'injected-1' }));
  const first = await lmfpd.getDetector();
  assert.equal(first.builtAt, 'injected-1');

  lmfpd.resetDetector();
  // reset 后立刻换回假 loader：既验证状态被清空，又不让默认实现去联网
  // （bankStatus() 在 idle 时会顺手踢一次加载，所以这里只用 getDetector 观察）
  lmfpd.setDetectorLoader(async () => ({ builtAt: 'injected-2' }));

  // reset 清掉旧实例后必须重新走 loader，而不是把上一次的结果留在缓存里
  const second = await lmfpd.getDetector();
  assert.equal(second.builtAt, 'injected-2', 'reset 之后必须重新加载，不能复用旧实例');
  assert.equal(lmfpd.bankStatus().status, 'ready');
  assert.equal(lmfpd.bankStatus().builtAt, 'injected-2');
});

test('注入 loader 时 getDetector 返回注入的实例（不联网）', async () => {
  fresh(async () => ({ builtAt: 'version-1', version: 1 }));
  const a = await lmfpd.getDetector();
  assert.equal(a.status, 'ready');
  assert.equal(a.detector.version, 1);
  assert.equal(a.builtAt, 'version-1');
});

test('刷新后状态与检测器一致：state 是 v2，getDetector 也必须给 v2', async () => {
  let version = 1;
  const made = {};
  fresh(async () => {
    const detector = { builtAt: `version-${version}`, version };
    made[version] = detector;
    return detector;
  });

  const a = await lmfpd.getDetector();
  assert.equal(a.detector, made[1]);

  version = 2;
  const r = await lmfpd.reloadDetector({ force: true });
  assert.equal(r.ok, true);
  assert.equal(r.builtAt, 'version-2');
  assert.equal(r.previous, 'version-1');
  assert.equal(lmfpd.bankStatus().builtAt, 'version-2');

  const b = await lmfpd.getDetector();
  assert.equal(b.detector, made[2], '刷新后 getDetector 必须返回新实例，而不是首次加载的旧 Promise');
  assert.equal(b.builtAt, 'version-2');
  assert.equal(b.status, 'ready');
});

test('并发 getDetector 只加载一次（加载中缓存 Promise，结束后释放）', async () => {
  let calls = 0;
  fresh(async () => {
    calls++;
    await delay(30);
    return { builtAt: 'version-1', version: 1 };
  });

  const [a, b, c] = await Promise.all([lmfpd.getDetector(), lmfpd.getDetector(), lmfpd.getDetector()]);
  assert.equal(calls, 1, '并发首次加载只应调用一次 loader');
  assert.equal(a.detector, b.detector);
  assert.equal(b.detector, c.detector);

  // 已就绪后再调用：直接返回当前实例，不该重复加载
  await lmfpd.getDetector();
  assert.equal(calls, 1, '已就绪时不该重复加载');
});

test('首次加载失败后能重试成功，失败结果不被永久缓存', async () => {
  let attempt = 0;
  fresh(async () => {
    attempt++;
    if (attempt === 1) throw new Error('网络不可用');
    return { builtAt: 'version-2', version: 2 };
  });

  const first = await lmfpd.getDetector();
  assert.equal(first.status, 'error');
  assert.match(first.error, /网络不可用/);
  assert.equal(first.detector, null);

  const second = await lmfpd.getDetector();
  assert.equal(attempt, 2, '失败后再调 getDetector 必须重试 loader');
  assert.equal(second.status, 'ready');
  assert.equal(second.detector.version, 2);
  assert.equal(second.error, null);
});

test('刷新失败时保留旧的有效实例，getDetector 仍可用', async () => {
  let broken = false;
  fresh(async () => {
    if (broken) throw new Error('镜像站 502');
    return { builtAt: 'version-1', version: 1 };
  });
  await lmfpd.getDetector();

  broken = true;
  const r = await lmfpd.reloadDetector({ force: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /镜像站 502/);
  assert.equal(lmfpd.bankStatus().status, 'ready', '刷新失败不能把已经可用的库打回 error');
  assert.equal(lmfpd.bankStatus().builtAt, 'version-1');

  const again = await lmfpd.getDetector();
  assert.equal(again.detector.version, 1, '刷新失败后旧库继续可用');
});

test('刷新进行中再 getDetector：返回旧的有效实例，不重复加载也不抛错', async () => {
  let version = 1;
  let refreshCalls = 0;
  fresh(async () => {
    if (version === 2) {
      refreshCalls++;
      await delay(60);
    }
    return { builtAt: `version-${version}`, version };
  });
  await lmfpd.getDetector();

  version = 2;
  const refreshing = lmfpd.reloadDetector({ force: true });
  const during = await lmfpd.getDetector();
  assert.equal(during.status, 'ready');
  assert.equal(during.detector.version, 1, '刷新中应先用旧库，不能让请求挂住');

  await refreshing;
  assert.equal(refreshCalls, 1);

  const after = await lmfpd.getDetector();
  assert.equal(after.detector.version, 2);
});

test('两次刷新共用同一个 in-flight Promise，不会重复下载', async () => {
  let calls = 0;
  fresh(async () => {
    calls++;
    await delay(50);
    return { builtAt: `version-${calls}`, version: calls };
  });
  await lmfpd.getDetector();
  assert.equal(calls, 1);

  const [r1, r2] = await Promise.all([
    lmfpd.reloadDetector({ force: true }),
    lmfpd.reloadDetector({ force: true })
  ]);
  assert.equal(calls, 2, '并发刷新只应下载一次');
  assert.equal(r1.builtAt, r2.builtAt);
  assert.equal(r1.ok, true);
});
