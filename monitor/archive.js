/**
 * 探测日志的纯文本归档。
 *
 * SQLite 负责查询与统计，JSONL 负责「长期留档」：一行一条探测，含上游原始返回。
 * 即使数据库被清理或迁移，文本日志仍可用 grep / jq 直接排查。
 */
import { appendFile, mkdir, readdir, stat, unlink } from 'fs/promises';
import { join } from 'path';

const FILE_RE = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/;

function pad(n) {
  return String(n).padStart(2, '0');
}

/** 本地时区的 YYYY-MM-DD，和运维看日志的直觉一致 */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function appendProbeLog(record, dir) {
  if (!dir) return false;
  try {
    await mkdir(dir, { recursive: true });
    const line = JSON.stringify(record) + '\n';
    await appendFile(join(dir, dayKey(record.ts) + '.jsonl'), line, 'utf8');
    return true;
  } catch {
    // 归档失败不能影响探测主流程：数据库里仍有一条完整记录
    return false;
  }
}

/** 删除早于保留期的归档文件，返回 { files, bytes } */
export async function pruneLogs(dir, days, now = Date.now()) {
  const out = { files: 0, bytes: 0 };
  if (!dir || !Number.isFinite(days) || days <= 0) return out;
  const cutoff = now - days * 86400_000;
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (!m) continue;
    // 当天文件在保留期最后一天仍算有效，用文件名日期 23:59 比较
    const fileEnd = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
    if (fileEnd >= cutoff) continue;
    const file = join(dir, name);
    try {
      const st = await stat(file);
      await unlink(file);
      out.files++;
      out.bytes += Number(st.size) || 0;
    } catch {
      /* 被占用或已删除，跳过 */
    }
  }
  return out;
}

export async function logStats(dir) {
  const out = { dir, files: 0, bytes: 0, oldest: null, newest: null };
  if (!dir) return out;
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!FILE_RE.test(name)) continue;
    out.files++;
    if (!out.oldest || name < out.oldest) out.oldest = name.slice(0, 10);
    if (!out.newest || name > out.newest) out.newest = name.slice(0, 10);
    try {
      out.bytes += Number((await stat(join(dir, name))).size) || 0;
    } catch {
      /* 统计期间被清理，忽略 */
    }
  }
  return out;
}
