/**
 * 服务端渠道仓库：测速 / 聊天 / 工具探测 / 验真 / 并发页共用的渠道配置档案。
 *
 * 为什么要有它：渠道配置（地址 / Key / 模型 / 思考设置）以前只存在浏览器
 * localStorage，换台机器或换个浏览器就全没了，服务端只剩脱敏的测速记录。
 * 这里把渠道落到服务端文件，页面打开即可拉回，保存即上传。
 *
 * 落盘：LOG_DIR/channels.json，原子写（tmp + rename），与 speed-history.js 同款。
 * 加密：API Key 用 AES-256-GCM 落盘，密钥优先 MONITOR_SECRET，否则生成一次
 *      写到数据目录 .channels-secret（mode 0600），重启后仍可解密。
 *      密文格式与 monitor/crypto.js 兼容（v1:iv:tag:body），以后要合并也方便。
 *
 * 注意：读取接口会返回明文 Key（新浏览器要能直接测），按用户决策不做鉴权，
 *      请只部署在可信网络或反代后面。
 */
import { mkdir, readFile, writeFile, rename } from 'fs/promises';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import { dirname, join } from 'path';

export const CHANNELS_MAX = 500;

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const THINKING_STYLES = new Set(['auto', 'aliyun', 'deepseek', 'openai', 'anthropic', 'anthropic-adaptive', 'anthropic-adaptive-effort', 'thinking', 'none', 'qwen']);
const THINKING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

function str(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/* ---------- 密钥管理 ---------- */
function loadSecret(secretFile) {
  if (process.env.MONITOR_SECRET) return process.env.MONITOR_SECRET;
  try {
    if (existsSync(secretFile)) {
      const s = readFileSync(secretFile, 'utf8').trim();
      if (s.length >= 32) return s;
    }
  } catch {
    /* 读失败则重新生成 */
  }
  const secret = randomBytes(32).toString('hex');
  try {
    mkdirSync(dirname(secretFile), { recursive: true });
    writeFileSync(secretFile, secret, { mode: 0o600 });
  } catch {
    /* 只读文件系统下退化为进程内密钥：重启后旧 Key 解不开，需要重填 */
  }
  return secret;
}

/** 与 monitor/crypto.js 同格式，便于以后互通 */
export function createCipher(secret) {
  const KEY = createHash('sha256').update(String(secret)).digest();
  return {
    encrypt(plain) {
      const text = String(plain == null ? '' : plain);
      if (!text) return '';
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', KEY, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${body.toString('base64')}`;
    },
    decrypt(payload) {
      const text = String(payload == null ? '' : payload);
      if (!text) return '';
      if (!text.startsWith('v1:')) return text; // 兼容早期明文
      const parts = text.split(':');
      if (parts.length !== 4) return '';
      try {
        const decipher = createDecipheriv('aes-256-gcm', KEY, Buffer.from(parts[1], 'base64'));
        decipher.setAuthTag(Buffer.from(parts[2], 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]).toString('utf8');
      } catch {
        return '';
      }
    }
  };
}

/* ---------- 字段清洗 ---------- */
function sanitizeThinking(raw) {
  const t = raw && typeof raw === 'object' ? raw : {};
  const style = THINKING_STYLES.has(String(t.style)) ? String(t.style) : 'auto';
  const effort = THINKING_EFFORTS.has(String(t.effort)) ? String(t.effort) : 'medium';
  return {
    enabled: t.enabled === true || t.enabled === 'true',
    style,
    effort,
    budget: str(t.budget, 16)
  };
}

function sanitizeExtras(raw) {
  const out = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (!/^[a-z]{1,20}$/i.test(k)) continue;
      out[k] = str(v, 4000);
    }
  }
  return out;
}

/**
 * 清洗单条渠道。返回 null 表示不合法（缺地址或模型）。
 * apiKeyEnc 传入表示从磁盘读取的已加密值；apiKey 传入表示新写入的明文。
 */
function sanitize(raw, cipher, fromDisk) {
  if (!raw || typeof raw !== 'object') return null;
  const url = str(raw.url, 2000);
  const model = str(raw.model, 200);
  if (!url || !model) return null;

  const ts = Number(raw.createdAt);
  const createdAt = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
  const ut = Number(raw.updatedAt);
  const updatedAt = Number.isFinite(ut) && ut > 0 ? ut : createdAt;

  let apiKeyEnc = '';
  if (fromDisk) {
    apiKeyEnc = str(raw.apiKeyEnc, 4000);
  } else {
    const plain = str(raw.apiKey, 4000);
    apiKeyEnc = plain ? cipher.encrypt(plain) : '';
  }

  return {
    id: ID_RE.test(String(raw.id || '')) ? String(raw.id) : 'ch-' + randomUUID().slice(0, 8),
    name: str(raw.name, 120),
    url,
    apiKeyEnc,
    model,
    maxTokens: str(raw.maxTokens, 16),
    temperature: str(raw.temperature, 16),
    extras: sanitizeExtras(raw.extras),
    thinking: sanitizeThinking(raw.thinking),
    createdAt,
    updatedAt
  };
}

/** 对外输出：把密文解回明文 Key，字段名与前端 localStorage 记录保持一致 */
function toClient(rec, cipher) {
  return {
    id: rec.id,
    name: rec.name,
    url: rec.url,
    apiKey: cipher.decrypt(rec.apiKeyEnc),
    model: rec.model,
    maxTokens: rec.maxTokens,
    temperature: rec.temperature,
    extras: rec.extras,
    thinking: rec.thinking,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt
  };
}

export class ChannelStore {
  /**
   * @param {object} opts
   * @param {string} opts.file       落盘文件路径（必填）
   * @param {object} [opts.cipher]  { encrypt, decrypt }，默认用 MONITOR_SECRET / .channels-secret
   * @param {number} [opts.max]     最多保留条数
   * @param {object} [opts.logger]
   */
  constructor({ file, cipher, max = CHANNELS_MAX, logger = console } = {}) {
    if (!file) throw new Error('channels file is required');
    this.file = file;
    this.max = Math.max(1, Number(max) || CHANNELS_MAX);
    this.logger = logger;
    this.cipher = cipher || createCipher(loadSecret(join(dirname(file), '.channels-secret')));
    this.records = [];
    this.loaded = false;
    this.loading = null;
    this.writeChain = Promise.resolve();
  }

  async _ensure() {
    if (this.loaded) return;
    if (!this.loading) this.loading = this._load();
    await this.loading;
  }

  async _load() {
    try {
      const raw = await readFile(this.file, 'utf8');
      const list = JSON.parse(raw);
      this.records = Array.isArray(list)
        ? list.map((r) => sanitize(r, this.cipher, true)).filter(Boolean)
        : [];
      this.records.sort((a, b) => b.updatedAt - a.updatedAt);
      if (this.records.length > this.max) this.records.length = this.max;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        this.logger.error('[channels] 读取失败:', err.message);
      }
      this.records = [];
    } finally {
      this.loaded = true;
    }
  }

  _persist() {
    const task = async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      await writeFile(tmp, JSON.stringify(this.records, null, 2), 'utf8');
      await rename(tmp, this.file);
    };
    this.writeChain = this.writeChain.then(task, task);
    return this.writeChain;
  }

  /** 全部渠道（明文 Key），按 updatedAt 倒序 */
  async list() {
    await this._ensure();
    return this.records.map((r) => toClient(r, this.cipher));
  }

  /** 按 id 取单条（明文 Key），不存在返回 null */
  async get(id) {
    await this._ensure();
    const rec = this.records.find((r) => r.id === id);
    return rec ? toClient(rec, this.cipher) : null;
  }

  /**
   * 新增或覆盖一条。
   * 已存在同 id → 保留 createdAt，其余字段整体覆盖。
   */
  async upsert(input) {
    await this._ensure();
    const rec = sanitize(input, this.cipher, false);
    if (!rec) throw new Error('url 与 model 必填');

    const idx = this.records.findIndex((r) => r.id === rec.id);
    if (idx >= 0) {
      rec.createdAt = this.records[idx].createdAt || rec.createdAt;
      this.records[idx] = rec;
    } else {
      this.records.unshift(rec);
      if (this.records.length > this.max) this.records.length = this.max;
    }
    await this._persistSafe();
    return toClient(rec, this.cipher);
  }

  /**
   * 批量合并：按 id 匹配，updatedAt 更新者胜；没有的新增。
   * 返回 { added, updated, skipped }
   */
  async merge(list) {
    await this._ensure();
    if (!Array.isArray(list)) throw new Error('records must be an array');
    let added = 0;
    let updated = 0;
    let skipped = 0;

    for (const raw of list.slice(0, this.max)) {
      const rec = sanitize(raw, this.cipher, false);
      if (!rec) { skipped++; continue; }
      const idx = this.records.findIndex((r) => r.id === rec.id);
      if (idx < 0) {
        this.records.unshift(rec);
        added++;
      } else if (rec.updatedAt >= this.records[idx].updatedAt) {
        rec.createdAt = this.records[idx].createdAt || rec.createdAt;
        this.records[idx] = rec;
        updated++;
      } else {
        skipped++;
      }
    }
    if (this.records.length > this.max) this.records.length = this.max;
    if (added || updated) await this._persistSafe();
    return { added, updated, skipped };
  }

  /** 删除一条，返回是否删到 */
  async remove(id) {
    await this._ensure();
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    const removed = this.records.length < before;
    if (removed) await this._persistSafe();
    return removed;
  }

  /** 全量覆盖：传入的列表成为服务端唯一真相（手动「上传覆盖」用） */
  async replaceAll(list) {
    await this._ensure();
    if (!Array.isArray(list)) throw new Error('records must be an array');
    const snapshot = this.records;
    this.records = list
      .slice(0, this.max)
      .map((r) => sanitize(r, this.cipher, false))
      .filter(Boolean);
    try {
      await this._persist();
    } catch (err) {
      this.records = snapshot;
      throw err;
    }
    return { total: this.records.length };
  }

  /** 清空 */
  async clear() {
    await this._ensure();
    const snapshot = this.records;
    const deleted = this.records.length;
    this.records = [];
    try {
      await this._persist();
    } catch (err) {
      this.records = snapshot;
      throw err;
    }
    return { deleted, total: 0 };
  }

  async _persistSafe() {
    try {
      await this._persist();
    } catch (err) {
      this.logger.error('[channels] 写入失败:', err.message);
    }
  }
}
