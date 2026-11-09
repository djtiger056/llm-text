/**
 * 验真报告持久化
 *
 * 目录：{LOG_DIR}/verify/YYYY-MM-DD/<runId>.json
 * 与语音日志共用 LOG_DIR（测试可用 LOG_DIR 指到临时目录），但单独放在 verify/ 下，
 * 不参与语音日志的 400 份轮转。
 *
 * 安全：报告只保留 Key 尾 4 位，不写完整 Key。
 */
import { mkdir, writeFile, readFile, readdir, unlink } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_DIR = process.env.LOG_DIR ? resolve(process.env.LOG_DIR) : join(__dirname, '..', 'logs');
const VERIFY_DIR = join(LOG_DIR, 'verify');

const MAX_LIST = 100;

function dayOf(ts) {
  const d = new Date(ts || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export async function saveRun(run) {
  const dir = join(VERIFY_DIR, dayOf(run.startedAt));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${run.id}.json`);
  await writeFile(file, JSON.stringify(run, null, 2), 'utf8');
  return file;
}

function summaryOf(run) {
  const fp = run.fingerprint && run.fingerprint.summary;
  const dist = (fp && Array.isArray(fp.distribution)) ? fp.distribution : [];
  const top = dist[0] || null;
  // 上游响应体里回显的 model，可被中转站伪造，单独列出便于和指纹结论对照
  const echoCheck = (run.protocol && Array.isArray(run.protocol.checks))
    ? run.protocol.checks.find(c => c.id === 'model-echo')
    : null;

  return {
    id: run.id,
    startedAt: run.startedAt,
    elapsedMs: run.elapsedMs,
    host: run.host,
    model: run.model,
    declaredModel: run.declaredModel,
    tier: run.tier,
    verdict: run.result ? run.result.verdict : null,
    verdictLabel: run.result ? run.result.label : null,
    confidence: run.result ? run.result.confidence : null,
    requests: run.requests,
    tokens: run.tokens,
    // 指纹认定「最像」的模型 —— 列表里作为「真实回复模型」展示
    topCandidate: fp && fp.dominant ? fp.dominant : null,
    topCandidateName: top ? (top.name || top.model) : null,
    topCandidateShare: top ? top.share : null,
    echoModel: echoCheck && echoCheck.data ? echoCheck.data.actual : null,
    mixed: fp ? !!fp.mixed : false,
    driftChanged: run.drift ? !!run.drift.changed : false
  };
}

export async function listRuns(limit = 30) {
  let days = [];
  try {
    days = (await readdir(VERIFY_DIR, { withFileTypes: true }))
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }

  const out = [];
  for (const day of days) {
    let files = [];
    try {
      files = (await readdir(join(VERIFY_DIR, day))).filter(f => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const raw = await readFile(join(VERIFY_DIR, day, f), 'utf8');
        const run = JSON.parse(raw);
        out.push(summaryOf(run));
      } catch { /* 单份损坏不影响列表 */ }
      if (out.length >= Math.min(MAX_LIST, Math.max(1, limit))) break;
    }
    if (out.length >= Math.min(MAX_LIST, Math.max(1, limit))) break;
  }

  return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export async function getRun(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!safe) return null;
  let days = [];
  try {
    days = (await readdir(VERIFY_DIR, { withFileTypes: true }))
      .filter(d => d.isDirectory())
      .map(d => d.name);
  } catch {
    return null;
  }
  for (const day of days) {
    try {
      const raw = await readFile(join(VERIFY_DIR, day, `${safe}.json`), 'utf8');
      return JSON.parse(raw);
    } catch { /* 继续找 */ }
  }
  return null;
}

export async function deleteRun(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!safe) return false;
  let days = [];
  try {
    days = (await readdir(VERIFY_DIR, { withFileTypes: true }))
      .filter(d => d.isDirectory())
      .map(d => d.name);
  } catch {
    return false;
  }
  for (const day of days) {
    try {
      await unlink(join(VERIFY_DIR, day, `${safe}.json`));
      return true;
    } catch { /* 继续找 */ }
  }
  return false;
}

export const storePaths = { VERIFY_DIR, LOG_DIR };
