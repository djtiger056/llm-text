/**
 * 小型纯工具：稳定序列化、哈希、种子随机、深冻结。
 * 不引入新依赖，也不读写磁盘。
 */
import { createHash, randomBytes } from 'node:crypto';

function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

/** 用于指纹：键顺序无关、去掉 undefined 字段。 */
export function stableStringify(value) {
  return canonical(value);
}

export function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export function shortHash(text, len = 16) {
  return sha256(text).slice(0, len);
}

/** 32 位字符串哈希（FNV-1a），用来把 hex 种子摊进 PRNG。 */
export function hashString(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 可复现 PRNG；同一种子返回同一序列。 */
export function mulberry32(seed) {
  let a = (typeof seed === 'number' ? seed : hashString(seed)) >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle(list, rng) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function newOpaqueId(prefix = '', bytes = 8) {
  return `${prefix}${randomBytes(bytes).toString('hex')}`;
}

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export function nowIso(ts = Date.now()) {
  return new Date(ts).toISOString();
}

export function clampInt(v, lo, hi) {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}
