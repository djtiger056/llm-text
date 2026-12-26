/**
 * 伴侣选型 v1 的隔离存储。
 *
 * 只从 ../store.js 导入 EVAL_DIR，然后把新版数据放在 EVAL_DIR/companion-v1/ 下，
 * 避免旧的 /runs、/export 把未揭榜的新记录当成经典结果读出去。
 *   companion-v1/runs/<runId>.json
 *   companion-v1/checks/<checkId>.json   仅裁判自检摘要
 *
 * runId 必须是服务端生成的 UUID，或测试传入的等价严格格式；非法 ID 直接拒绝，不做删字符修复。
 */
import { mkdir, writeFile, readFile, readdir, unlink, rename, stat } from 'fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { EVAL_DIR } from '../store.js';
import { sha256, stableStringify } from './util.js';

export const COMPANION_ROOT = join(EVAL_DIR, 'companion-v1');
export const RUNS_DIR = join(COMPANION_ROOT, 'runs');
export const CHECKS_DIR = join(COMPANION_ROOT, 'checks');

const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHECK_ID_RE = /^[a-f0-9]{24,64}$/;

export function isValidRunId(id) {
  return typeof id === 'string' && RUN_ID_RE.test(id);
}

export function isValidCheckId(id) {
  return typeof id === 'string' && CHECK_ID_RE.test(id);
}

export function runFilePath(runId) {
  if (!isValidRunId(runId)) throw new Error('非法 runId');
  return join(RUNS_DIR, `${runId}.json`);
}

export function checkFilePath(checkId) {
  if (!isValidCheckId(checkId)) throw new Error('非法 checkId');
  return join(CHECKS_DIR, `${checkId}.json`);
}

function tmpPathFor(file) {
  return `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

export async function atomicWriteJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = tmpPathFor(file);
  try {
    await writeFile(tmp, JSON.stringify(value), 'utf8');
    await rename(tmp, file);
  } catch (err) {
    try { await unlink(tmp); } catch { /* 没有临时文件 */ }
    throw err;
  }
}

export async function saveRun(run) {
  if (!run || !isValidRunId(run.runId)) throw new Error('saveRun 需要合法的 runId');
  const file = runFilePath(run.runId);
  await atomicWriteJson(file, run);
  return file;
}

/** @returns {Promise<{status:'ok'|'missing'|'corrupt', run?:object}>} */
export async function loadRunDetailed(runId) {
  if (!isValidRunId(runId)) return { status: 'missing' };
  let raw;
  try {
    raw = await readFile(runFilePath(runId), 'utf8');
  } catch {
    return { status: 'missing' };
  }
  try {
    const run = JSON.parse(raw);
    if (!run || typeof run !== 'object' || run.runId !== runId) return { status: 'corrupt' };
    return { status: 'ok', run };
  } catch {
    return { status: 'corrupt' };
  }
}

export async function loadRun(runId) {
  const out = await loadRunDetailed(runId);
  return out.status === 'ok' ? out.run : null;
}

/**
 * 列出全部可读运行记录（时间倒序、游标分页）。单份损坏跳过，不阻塞其他记录。
 * @param {{limit?:number, cursor?:string|null, requestId?:string|null}} opts
 */
export async function listRuns({ limit = 20, cursor = null, requestId = null } = {}) {
  let entries = [];
  try {
    entries = await readdir(RUNS_DIR, { withFileTypes: true });
  } catch {
    return { runs: [], nextCursor: null, corrupt: 0, total: 0 };
  }
  let corrupt = 0;
  const runs = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const runId = e.name.slice(0, -5);
    if (!isValidRunId(runId)) continue;
    try {
      const run = JSON.parse(await readFile(join(RUNS_DIR, e.name), 'utf8'));
      if (!run || run.runId !== runId) { corrupt += 1; continue; }
      runs.push(run);
    } catch {
      corrupt += 1;
    }
  }
  runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || String(b.runId).localeCompare(String(a.runId)));
  if (requestId) {
    const hit = runs.find(r => r.requestId === requestId) || null;
    return { runs: hit ? [hit] : [], nextCursor: null, corrupt, total: hit ? 1 : 0 };
  }
  let offset = 0;
  if (cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
      const idx = runs.findIndex(r => r.startedAt === decoded.startedAt && r.runId === decoded.runId);
      offset = idx >= 0 ? idx + 1 : runs.length;
    } catch {
      offset = runs.length;
    }
  }
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const page = runs.slice(offset, offset + lim);
  let nextCursor = null;
  if (offset + lim < runs.length && page.length) {
    const last = page[page.length - 1];
    nextCursor = Buffer.from(JSON.stringify({ startedAt: last.startedAt, runId: last.runId }), 'utf8').toString('base64url');
  }
  return { runs: page, nextCursor, corrupt, total: runs.length };
}

export async function deleteRun(runId) {
  if (!isValidRunId(runId)) return false;
  try {
    await unlink(runFilePath(runId));
    return true;
  } catch {
    return false;
  }
}

export async function findByRequestId(requestId) {
  if (!requestId || typeof requestId !== 'string') return null;
  const { runs } = await listRuns({ limit: 100, requestId });
  return runs[0] || null;
}

export async function runStorageInfo(runId) {
  if (!isValidRunId(runId)) return null;
  try {
    const s = await stat(runFilePath(runId));
    return { bytes: s.size };
  } catch {
    return null;
  }
}

/* ------------------------------- 自检摘要 ------------------------------- */

export function checkIdFor(descriptor) {
  return sha256(stableStringify(descriptor)).slice(0, 32);
}

export async function saveCheck(check) {
  if (!check || !isValidCheckId(check.checkId)) throw new Error('saveCheck 需要合法的 checkId');
  const file = checkFilePath(check.checkId);
  await atomicWriteJson(file, check);
  return file;
}

export async function loadCheck(checkId) {
  if (!isValidCheckId(checkId)) return null;
  try {
    const raw = await readFile(checkFilePath(checkId), 'utf8');
    const doc = JSON.parse(raw);
    return doc && doc.checkId === checkId ? doc : null;
  } catch {
    return null;
  }
}

/**
 * 自检缓存是否仍可用：同一指纹（裁判路由/模型 + rubric/control/prompt 版本）且未过 7 天。
 * 不包含 Key、对话或题包内容。
 */
export function isCheckValid(check, { checkId, fingerprint, now = Date.now() } = {}) {
  if (!check || check.status !== 'passed') return false;
  if (checkId && check.checkId !== checkId) return false;
  if (fingerprint && check.fingerprint !== fingerprint) return false;
  if (!Number.isFinite(check.expiresAt) || check.expiresAt <= now) return false;
  return true;
}

export async function loadValidCheck({ checkId, fingerprint, now = Date.now() }) {
  const check = await loadCheck(checkId);
  if (!isCheckValid(check, { checkId, fingerprint, now })) return null;
  return check;
}

export const companionStore = {
  saveRun, loadRun, loadRunDetailed, listRuns, deleteRun, findByRequestId,
  saveCheck, loadCheck, loadValidCheck, checkIdFor, runStorageInfo
};

export const companionPaths = { EVAL_DIR, COMPANION_ROOT, RUNS_DIR, CHECKS_DIR };
