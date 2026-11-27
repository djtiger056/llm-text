/**
 * 渠道 API Key 的落盘加密。
 *
 * 格式 v1:<iv>:<tag>:<ciphertext>（各段 base64）。
 * 不用 AES-256-CBC 是因为 GCM 自带完整性校验，密文被改动会直接解密失败而不是解出乱码。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { SECRET } from './config.js';

const KEY = createHash('sha256').update(String(SECRET)).digest();

export function encrypt(plain) {
  const text = String(plain == null ? '' : plain);
  if (!text) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${body.toString('base64')}`;
}

export function decrypt(payload) {
  const text = String(payload == null ? '' : payload);
  if (!text) return '';
  if (!text.startsWith('v1:')) return text; // 兼容早期明文记录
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

export function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}
