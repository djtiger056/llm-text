/**
 * 基线存储
 *
 * 基线 = 用官方直连（或可信渠道）跑同一套题得到的能力水位。
 * 没有基线时，能力题只能靠绝对阈值（不同模型差异很大，容易误判）；
 * 有基线后，同一模型、同一套题、同一思考配置下的通过率对比才是可信证据。
 *
 * 目录：{VERIFY_DATA_DIR 或 data}/verify-baselines/<id>.json
 * 不保存 API Key。
 */
import { mkdir, writeFile, readFile, readdir, unlink } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { modelMatches } from './score.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.VERIFY_DATA_DIR
  ? resolve(process.env.VERIFY_DATA_DIR)
  : join(__dirname, '..', 'data');
const BASE_DIR = join(DATA_DIR, 'verify-baselines');

function summaryOf(b) {
  const cap = b.capability && b.capability.summary ? b.capability.summary : null;
  return {
    id: b.id,
    name: b.name,
    createdAt: b.createdAt,
    host: b.host || '',
    model: b.model,
    declaredModel: b.declaredModel || b.model,
    seed: b.seed,
    capabilityCount: b.capabilityCount,
    extras: b.extras || null,
    thinking: b.thinking || null,
    passed: cap ? cap.passed : null,
    total: cap ? cap.total : null,
    passRate: cap ? cap.passRate : null,
    fingerprintTop: b.fingerprint && b.fingerprint.summary ? b.fingerprint.summary.dominant : null
  };
}

export async function saveBaseline(baseline) {
  const b = { ...baseline };
  b.id = b.id || `bl-${randomUUID().slice(0, 8)}`;
  b.createdAt = b.createdAt || Date.now();
  await mkdir(BASE_DIR, { recursive: true });
  await writeFile(join(BASE_DIR, `${b.id}.json`), JSON.stringify(b, null, 2), 'utf8');
  return summaryOf(b);
}

export async function listBaselines() {
  let files = [];
  try {
    files = (await readdir(BASE_DIR)).filter(f => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    try {
      const b = JSON.parse(await readFile(join(BASE_DIR, f), 'utf8'));
      out.push(summaryOf(b));
    } catch { /* 单份损坏跳过 */ }
  }
  return out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export async function getBaseline(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!safe) return null;
  try {
    return JSON.parse(await readFile(join(BASE_DIR, `${safe}.json`), 'utf8'));
  } catch {
    return null;
  }
}

export async function deleteBaseline(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!safe) return false;
  try {
    await unlink(join(BASE_DIR, `${safe}.json`));
    return true;
  } catch {
    return false;
  }
}

/**
 * 给一个待测模型自动挑基线：同模型优先，其次同 host；取最新一份。
 * @param {Array} list listBaselines() 的结果
 */
export function pickBaseline(list, { model, host }) {
  const same = (list || []).filter(b => modelMatches(model, b.declaredModel || b.model));
  if (!same.length) return null;
  const sameHost = same.filter(b => host && b.host === host);
  return sameHost[0] || same[0];
}

export const baselinePaths = { BASE_DIR, DATA_DIR };
