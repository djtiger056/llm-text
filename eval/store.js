/**
 * 评测数据持久化
 *
 * 目录（默认 data/eval，可用 EVAL_DIR 覆盖，测试指到临时目录）：
 *   runs/YYYY-MM-DD/<runId>.json   每次跑批的完整记录（含逐轮 transcript）
 *   human/<runId>.json             人工盲评标签
 *   baseline.json                  真人基线画像
 *
 * Key 只保留尾 4 位。跑批中途每完成一段对话就落盘一次，
 * 长任务被打断也不至于全丢；写入用 tmp + rename，避免半截 JSON。
 */
import { mkdir, writeFile, readFile, readdir, unlink, rename, stat } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const EVAL_DIR = process.env.EVAL_DIR
  ? resolve(process.env.EVAL_DIR)
  : join(__dirname, '..', 'data', 'eval');

const RUNS_DIR = join(EVAL_DIR, 'runs');
const HUMAN_DIR = join(EVAL_DIR, 'human');
const PAIR_DIR = join(EVAL_DIR, 'pairwise');
const HUMAN_PAIR_DIR = join(EVAL_DIR, 'human-pairs');
const BASELINE_FILE = join(EVAL_DIR, 'baseline.json');
const MAX_LIST = 50;

function dayOf(ts) {
  const d = new Date(ts || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9-]/g, '');
}

async function atomicWrite(file, content) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, file);
}

export async function saveRun(run) {
  if (!run || !run.id) throw new Error('saveRun 需要 run.id');
  const file = join(RUNS_DIR, dayOf(run.startedAt), `${safeId(run.id)}.json`);
  await atomicWrite(file, JSON.stringify(run, null, 2));
  return file;
}

export async function getRun(id) {
  const safe = safeId(id);
  if (!safe) return null;
  let days = [];
  try {
    days = (await readdir(RUNS_DIR, { withFileTypes: true }))
      .filter(d => d.isDirectory())
      .map(d => d.name)
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const day of days) {
    try {
      return JSON.parse(await readFile(join(RUNS_DIR, day, `${safe}.json`), 'utf8'));
    } catch { /* 继续找 */ }
  }
  return null;
}

export async function listRuns(limit = 20) {
  let days = [];
  try {
    days = (await readdir(RUNS_DIR, { withFileTypes: true }))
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
      files = (await readdir(join(RUNS_DIR, day))).filter(f => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const run = JSON.parse(await readFile(join(RUNS_DIR, day, f), 'utf8'));
        out.push(summaryOf(run));
      } catch { /* 单份损坏不影响列表 */ }
      if (out.length >= Math.min(MAX_LIST, Math.max(1, limit))) break;
    }
    if (out.length >= Math.min(MAX_LIST, Math.max(1, limit))) break;
  }
  return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export async function deleteRun(id) {
  const safe = safeId(id);
  if (!safe) return false;
  let days = [];
  try {
    days = (await readdir(RUNS_DIR, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name);
  } catch {
    return false;
  }
  let removed = false;
  for (const day of days) {
    try {
      await unlink(join(RUNS_DIR, day, `${safe}.json`));
      removed = true;
    } catch { /* 不在这一天 */ }
  }
  try { await unlink(join(HUMAN_DIR, `${safe}.json`)); } catch { /* 没有标签正常 */ }
  try { await unlink(join(PAIR_DIR, `${safe}.json`)); } catch { /* 没跑过成对比较 */ }
  try { await unlink(join(HUMAN_PAIR_DIR, `${safe}.json`)); } catch { /* 没有 A/B 票 */ }
  return removed;
}

export function summaryOf(run) {
  const models = (run.summary && run.summary.models) || [];
  return {
    id: run.id,
    startedAt: run.startedAt,
    elapsedMs: run.elapsedMs,
    status: run.status,
    personaName: run.config && run.config.personaName,
    scenarios: run.config ? run.config.scenarioIds : [],
    dialogues: run.dialogues ? run.dialogues.length : 0,
    models: models.map(m => ({
      label: m.label,
      model: m.model,
      total: m.total,
      totalCi: m.totalCi,
      coverage: m.coverage
    })),
    judged: !!(run.config && run.config.judgeCount),
    humanLabeled: (run.human && run.human.count) || 0
  };
}

export async function saveBaseline(baseline) {
  await atomicWrite(BASELINE_FILE, JSON.stringify(baseline, null, 2));
  return BASELINE_FILE;
}

export async function loadBaseline() {
  try {
    return JSON.parse(await readFile(BASELINE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export async function clearBaseline() {
  try { await unlink(BASELINE_FILE); return true; } catch { return false; }
}

export async function saveLabels(runId, doc) {
  const file = join(HUMAN_DIR, `${safeId(runId)}.json`);
  await atomicWrite(file, JSON.stringify(doc, null, 2));
  return file;
}

export async function loadLabels(runId) {
  try {
    return JSON.parse(await readFile(join(HUMAN_DIR, `${safeId(runId)}.json`), 'utf8'));
  } catch {
    return { runId, items: {}, reviewer: '' };
  }
}

/** 成对裁判结果（每 run 一份，重跑覆盖） */
export async function savePairwise(runId, doc) {
  await atomicWrite(join(PAIR_DIR, `${safeId(runId)}.json`), JSON.stringify(doc, null, 2));
  return true;
}

export async function loadPairwise(runId) {
  try {
    return JSON.parse(await readFile(join(PAIR_DIR, `${safeId(runId)}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/** 人工 A/B 票 */
export async function savePairVotes(runId, doc) {
  await atomicWrite(join(HUMAN_PAIR_DIR, `${safeId(runId)}.json`), JSON.stringify(doc, null, 2));
  return true;
}

export async function loadPairVotes(runId) {
  try {
    return JSON.parse(await readFile(join(HUMAN_PAIR_DIR, `${safeId(runId)}.json`), 'utf8'));
  } catch {
    return { runId, items: {}, reviewer: '' };
  }
}

/** 目录占用情况，页面顶部展示，免得跑几十次把盘塞满 */
export async function storageUsage() {
  let bytes = 0;
  let files = 0;
  async function walk(dir) {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else {
        files += 1;
        try { bytes += (await stat(full)).size; } catch { /* 忽略 */ }
      }
    }
  }
  await walk(EVAL_DIR);
  return { bytes, files };
}

export const storePaths = { EVAL_DIR, RUNS_DIR, HUMAN_DIR, PAIR_DIR, HUMAN_PAIR_DIR, BASELINE_FILE };
