import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 时间安全字符串比对 (防时序攻击) */
export function timingSafeEqualString(a?: string, b?: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** 本地加密存储登录密码用的机器级密钥文件（首次使用时生成，权限 0600） */
const CREDENTIAL_KEY_FILE = 'credential.key';

/** 进程内缓存各 dataDir 对应的密钥，避免高频同步读盘 */
const credentialKeyCache = new Map<string, Buffer>();

/**
 * 读取或生成 data 目录下的本地凭证密钥（32 字节）
 * 用于 AES-256-GCM 加密保存登录密码，仅在自动重新登录时解密使用。
 *
 * 安全约束：仅在文件确实不存在 (ENOENT) 时才以排他方式 (wx) 创建新密钥；
 * 若已有密钥文件读取失败或长度损坏，必须抛出异常而非静默覆盖，防止永久损毁历史密文。
 */
export function getLocalCredentialKey(dataDir: string): Buffer {
  const keyPath = path.resolve(dataDir, CREDENTIAL_KEY_FILE);
  const cached = credentialKeyCache.get(keyPath);
  if (cached) return cached;

  try {
    const raw = fs.readFileSync(keyPath);
    if (raw.length !== 32) {
      throw new Error(`本地凭证密钥长度异常 (${raw.length} 字节，期望 32 字节)，拒绝覆盖以保护已保存密文`);
    }
    credentialKeyCache.set(keyPath, raw);
    return raw;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }

  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  try {
    fs.writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
    credentialKeyCache.set(keyPath, key);
    return key;
  } catch (err: any) {
    // 并发初始化竞争：另一个调用方刚创建完成，回读并校验
    if (err?.code === 'EEXIST') {
      const raw = fs.readFileSync(keyPath);
      if (raw.length !== 32) {
        throw new Error(`本地凭证密钥长度异常 (${raw.length} 字节，期望 32 字节)`);
      }
      credentialKeyCache.set(keyPath, raw);
      return raw;
    }
    throw err;
  }
}

/** 加密保存敏感字符串：返回 base64(iv|tag|ciphertext) */
export function encryptSecret(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

/** 解密 encryptSecret 生成的密文；失败返回空字符串 */
export function decryptSecret(payload: string | undefined, key: Buffer): string {
  if (!payload) return '';
  try {
    const buf = Buffer.from(payload, 'base64');
    if (buf.length < 12 + 16) return '';
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}
