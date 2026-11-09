/**
 * lmfpd-sdk 适配层
 *
 * 只做四件事：懒加载、本地缓存、失败降级、参考库热更新。
 * 参考库默认走 jsDelivr 国内镜像（SDK 自带的 DEFAULT_DATA_URLS 已按镜像优先排序），
 * 首次约 4.8MB，之后走 data/lmfpd/data.bin，离线也能用。
 *
 * 需要用离线包时设 VERIFY_BANK_DIR 指向包含 unified_bank.json + shared_detector.bin 的目录。
 *
 * ⚠️ 为什么要自己管热更新：`loadDetector()` 的结果被本模块做成了单例，服务常驻时
 * 参考库会永远停在首次加载的版本 —— 上游加了新模型我们也看不到。所以这里额外提供
 * `reloadDetector()` + `startBankAutoRefresh()`，让数据层能自己跟上，而不是靠改代码。
 */
import { mkdir, rm } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.VERIFY_DATA_DIR || join(__dirname, '..', 'data', 'lmfpd');
const CACHE_FILE = join(DATA_DIR, 'data.bin');

/** 自动刷新间隔（小时）：上游参考库通常数周才更新一次，6 小时足够且几乎无开销 */
const REFRESH_HOURS = Math.max(1, Number(process.env.VERIFY_BANK_REFRESH_HOURS) || 6);

let loading = null;
let refreshing = null;
let timer = null;

let state = {
  status: 'idle',       // idle | loading | ready | error
  detector: null,
  error: null,          // 首次加载失败的原因
  builtAt: null,        // 参考库构建时间，用于判断是否更新
  source: null,
  checkedAt: null,      // 最近一次「检查更新」的时间
  previousBuiltAt: null,// 上一次的 builtAt（刷新后能看出变没变）
  refreshing: false,
  lastRefreshError: null
};

async function buildOptions(sdk, { force = false } = {}) {
  const localBank = process.env.VERIFY_BANK_DIR;
  if (localBank) return { source: localBank };

  await mkdir(dirname(CACHE_FILE), { recursive: true }).catch(() => {});
  // force：先删缓存，逼 SDK 真的去下载，而不是「先用旧缓存 + 后台慢慢刷新」
  if (force) await rm(CACHE_FILE, { force: true }).catch(() => {});
  return { cache: CACHE_FILE, ttl: 86400, source: sdk.DEFAULT_DATA_URLS };
}

export async function getDetector() {
  if (loading) return loading;

  loading = (async () => {
    state = { ...state, status: 'loading', error: null };
    try {
      const sdk = await import('lmfpd-sdk');
      const detector = await sdk.loadDetector(await buildOptions(sdk));
      state = {
        ...state,
        status: 'ready',
        detector,
        error: null,
        builtAt: detector.builtAt || null,
        source: process.env.VERIFY_BANK_DIR || sdk.DEFAULT_DATA_URLS[0],
        checkedAt: Date.now()
      };
      return state;
    } catch (err) {
      state = {
        ...state,
        status: 'error',
        detector: null,
        error: err && err.message ? err.message : String(err),
        builtAt: null,
        source: null,
        checkedAt: Date.now()
      };
      return state;
    }
  })();

  return loading;
}

/**
 * 重新加载参考库。
 *
 * 成功才替换实例 —— 刷新失败时旧库继续可用，检测能力不因此中断。
 * @param {{force?: boolean}} opts force=true 会丢弃磁盘缓存强制重新下载（手动刷新用）
 * @returns {Promise<{ok:boolean, builtAt:string|null, previous:string|null, changed:boolean, error?:string}>}
 */
export async function reloadDetector({ force = false } = {}) {
  if (refreshing) return refreshing;

  refreshing = (async () => {
    const previous = state.builtAt;
    state = { ...state, refreshing: true, lastRefreshError: null };

    try {
      const sdk = await import('lmfpd-sdk');
      const detector = await sdk.loadDetector(await buildOptions(sdk, { force }));
      const builtAt = detector.builtAt || null;

      state = {
        ...state,
        status: 'ready',
        detector,
        error: null,
        builtAt,
        source: process.env.VERIFY_BANK_DIR || sdk.DEFAULT_DATA_URLS[0],
        checkedAt: Date.now(),
        previousBuiltAt: previous,
        refreshing: false,
        lastRefreshError: null
      };
      return { ok: true, builtAt, previous, changed: !!previous && previous !== builtAt };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      state = { ...state, refreshing: false, checkedAt: Date.now(), lastRefreshError: message };
      return { ok: false, builtAt: previous, previous, changed: false, error: message };
    } finally {
      refreshing = null;
    }
  })();

  return refreshing;
}

/**
 * 启动后台定时刷新（幂等）。
 *
 * 定时器 unref()，不会拦住进程退出。参考库尚未加载成功时它会顺手补一次加载。
 */
export function startBankAutoRefresh(hours = REFRESH_HOURS) {
  if (timer) return timer;
  const interval = Math.max(3600_000, Number(hours) * 3600_000);

  timer = setInterval(() => {
    if (state.status === 'ready') {
      // 非 force：SDK 缓存过期会「先给旧数据 + 后台下载」，下一次检查就能拿到新的
      reloadDetector().catch(() => {});
    } else if (state.status !== 'loading') {
      getDetector().catch(() => {});
    }
  }, interval);

  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

export function stopBankAutoRefresh() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** 给前端展示的参考库状态（不含 detector 实例） */
export function bankStatus() {
  // 状态被查询说明有人在等 —— idle 时顺手踢一次加载，避免页面一直停在「正在加载」
  if (state.status === 'idle') getDetector().catch(() => {});
  return {
    status: state.status,
    builtAt: state.builtAt,
    previousBuiltAt: state.previousBuiltAt,
    checkedAt: state.checkedAt,
    refreshing: state.refreshing,
    lastRefreshError: state.lastRefreshError,
    source: state.source,
    error: state.error
  };
}

export async function makeChallenges(count = 3) {
  const sdk = await import('lmfpd-sdk');
  return sdk.generateChallenges(count);
}

/**
 * 按 SDK 的规则解析数字（只取 1-355 范围内最长的一段连续 run）。
 *
 * 用它而不是自己正则数数字：模型可能输出 300 个超出范围的数，
 * 自己数会得到「够了」，SDK 却认为一个都不可用，导致「明明有输出却归因失败」。
 */
export async function parseNumbers(text) {
  const sdk = await import('lmfpd-sdk');
  return sdk.parseNumbers(String(text || ''));
}

/** 测试用：清掉单例，下一次重新加载 */
export function resetDetector() {
  stopBankAutoRefresh();
  loading = null;
  refreshing = null;
  state = {
    status: 'idle',
    detector: null,
    error: null,
    builtAt: null,
    source: null,
    checkedAt: null,
    previousBuiltAt: null,
    refreshing: false,
    lastRefreshError: null
  };
}
