import { createHmac } from "node:crypto";
import { decrypt, encrypt, resolveSecretKey } from "@/lib/crypto";

/**
 * 手机号查重哈希（user_profiles.phone_hash）的 HMAC 密钥。
 * PHONE_HASH_KEY 优先，没配时沿用 PLUGIN_ENCRYPTION_KEY；开发环境的兜底值也与它相同。
 * 生产环境两个都没配时模块加载就抛错——这时 @/lib/crypto 会先因为缺 PLUGIN_ENCRYPTION_KEY 抛错。
 * 换密钥以后已有账号的 phone_hash 对不上，手机号登录和免登都会找不到账号。
 */
const PHONE_HASH_KEY = resolveSecretKey(
  ["PHONE_HASH_KEY", "PLUGIN_ENCRYPTION_KEY"],
  "它用来计算手机号的查重哈希",
);

/** iv:ciphertext hex — 与 crypto.ts encrypt 输出一致 */
const ENCRYPTED_PHONE_PATTERN = /^[0-9a-f]{32}:[0-9a-f]+$/i;

export function normalizePhone(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\D/g, "");
}

export function isValidPhone(phone: string): boolean {
  return /^1[3-9]\d{9}$/.test(phone);
}

export function hashPhone(phone: string): string {
  return createHmac("sha256", PHONE_HASH_KEY).update(phone).digest("hex");
}

export function encryptPhone(phone: string): string {
  return encrypt(phone);
}

/** 兼容未加密的旧明文数据 */
export function decryptPhone(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!ENCRYPTED_PHONE_PATTERN.test(stored)) {
    return stored;
  }
  return decrypt(stored);
}

export function maskPhone(phone: string): string {
  if (phone.length === 11) {
    return `${phone.slice(0, 3)}****${phone.slice(7)}`;
  }
  return "****";
}

export function maskStoredPhone(stored: string | null | undefined): string | null {
  const plain = decryptPhone(stored);
  if (!plain) return null;
  return maskPhone(plain);
}

export function isEncryptedPhone(stored: string | null | undefined): boolean {
  return !!stored && ENCRYPTED_PHONE_PATTERN.test(stored);
}

/** 写入 DB 前的标准形态：密文 + 查重 hash */
export function preparePhoneForStorage(plainPhone: string): {
  phone: string;
  phoneHash: string;
} {
  return {
    phone: encryptPhone(plainPhone),
    phoneHash: hashPhone(plainPhone),
  };
}
