/**
 * 监控子系统的运行配置。
 *
 * 数据目录默认 data/monitor，可用 MONITOR_DATA_DIR 覆盖（Docker 里挂卷）。
 * 密钥优先取 MONITOR_SECRET；没有就生成一次落在数据目录，保证重启后 Key 还能解密。
 */
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { randomBytes } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const ROOT = join(__dirname, '..');
export const DATA_DIR = process.env.MONITOR_DATA_DIR
  ? resolve(process.env.MONITOR_DATA_DIR)
  : join(ROOT, 'data', 'monitor');

mkdirSync(DATA_DIR, { recursive: true });

function loadSecret() {
  if (process.env.MONITOR_SECRET) return process.env.MONITOR_SECRET;
  const file = join(DATA_DIR, '.secret');
  try {
    if (existsSync(file)) {
      const s = readFileSync(file, 'utf8').trim();
      if (s.length >= 32) return s;
    }
  } catch {
    /* 读取失败则重新生成 */
  }
  const secret = randomBytes(32).toString('hex');
  try {
    writeFileSync(file, secret, { mode: 0o600 });
  } catch {
    /* 只读文件系统下退化为进程内密钥，重启后旧 Key 需要重填 */
  }
  return secret;
}

export const SECRET = loadSecret();
export const DB_FILE = join(DATA_DIR, 'monitor.db');
/** 逐条探测的 JSONL 归档目录：SQLite 之外再留一份纯文本，便于长期留存与 grep */
export const LOG_DIR = join(DATA_DIR, 'logs');

/** 管理接口令牌，留空表示不鉴权（建议只在内网/反代后面暴露） */
export const AUTH_TOKEN = process.env.MONITOR_TOKEN || '';

/** 全局同时在飞的探测数上限 */
export const MAX_INFLIGHT = Math.max(1, Number(process.env.MONITOR_MAX_INFLIGHT) || 16);
/** 单个上游域名同时探测数上限，避免把同一中转站打爆 */
export const PER_HOST_INFLIGHT = Math.max(1, Number(process.env.MONITOR_PER_HOST) || 2);
export const TICK_MS = Math.max(250, Number(process.env.MONITOR_TICK_MS) || 1000);
/** 明细默认保留一年；老部署若显式设了 MONITOR_RETENTION_DAYS 仍以环境变量为准 */
export const RETENTION_DAYS = Math.max(1, Number(process.env.MONITOR_RETENTION_DAYS) || 365);
export const ROLLUP_RETENTION_DAYS = Math.max(30, Number(process.env.MONITOR_ROLLUP_DAYS) || 400);

/** 默认禁止探测私网地址，防 SSRF；监控本机 new-api 时置 1 */
export const ALLOW_PRIVATE = process.env.MONITOR_ALLOW_PRIVATE === '1';
