import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decryptPhone,
  encryptPhone,
  hashPhone,
  isEncryptedPhone,
  maskPhone,
  maskStoredPhone,
  normalizePhone,
  preparePhoneForStorage,
} from "@/lib/phone-crypto";

describe("phone-crypto", () => {
  it("normalizePhone strips non-digits", () => {
    expect(normalizePhone("151 9828-7686")).toBe("15198287686");
  });

  it("encrypt/decrypt round-trip", () => {
    const plain = "15198287686";
    const enc = encryptPhone(plain);
    expect(enc).not.toContain(plain);
    expect(decryptPhone(enc)).toBe(plain);
  });

  it("hashPhone is deterministic", () => {
    expect(hashPhone("15198287686")).toBe(hashPhone("15198287686"));
    expect(hashPhone("15198287686")).not.toBe(hashPhone("13800138000"));
  });

  it("preparePhoneForStorage returns ciphertext + hash", () => {
    const { phone, phoneHash } = preparePhoneForStorage("15198287686");
    expect(isEncryptedPhone(phone)).toBe(true);
    expect(phoneHash).toBe(hashPhone("15198287686"));
    expect(decryptPhone(phone)).toBe("15198287686");
  });

  it("decryptPhone returns legacy plaintext as-is", () => {
    expect(decryptPhone("15198287686")).toBe("15198287686");
  });

  it("maskPhone masks middle digits", () => {
    expect(maskPhone("15198287686")).toBe("151****7686");
  });

  it("maskStoredPhone works on encrypted value", () => {
    const enc = encryptPhone("15198287686");
    expect(maskStoredPhone(enc)).toBe("151****7686");
  });
});

describe("phone-crypto 密钥来源", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** 密钥在模块加载时读取环境变量决定，所以每个用例都重新加载模块。 */
  async function load() {
    vi.resetModules();
    return import("@/lib/phone-crypto");
  }

  function setEnv(values: {
    nodeEnv: "production" | "development";
    pluginKey?: string;
    phoneKey?: string;
  }) {
    vi.stubEnv("NODE_ENV", values.nodeEnv);
    vi.stubEnv("NEXT_PHASE", "");
    vi.stubEnv("PLUGIN_ENCRYPTION_KEY", values.pluginKey ?? "");
    vi.stubEnv("PHONE_HASH_KEY", values.phoneKey ?? "");
  }

  it("生产环境两个密钥都没配时，模块加载就抛错", async () => {
    setEnv({ nodeEnv: "production" });
    await expect(load()).rejects.toThrow(/PLUGIN_ENCRYPTION_KEY/);
  });

  it("生产环境只配 PLUGIN_ENCRYPTION_KEY 时，手机号哈希沿用它", async () => {
    setEnv({ nodeEnv: "production", pluginKey: "k".repeat(32) });
    const withK = (await load()).hashPhone("13800138000");

    vi.stubEnv("PLUGIN_ENCRYPTION_KEY", "j".repeat(32));
    const withJ = (await load()).hashPhone("13800138000");
    expect(withK).not.toBe(withJ);
  });

  it("配了 PHONE_HASH_KEY 时，手机号哈希只由它决定", async () => {
    setEnv({ nodeEnv: "production", pluginKey: "k".repeat(32), phoneKey: "p" });
    const withP = (await load()).hashPhone("13800138000");

    vi.stubEnv("PLUGIN_ENCRYPTION_KEY", "j".repeat(32));
    expect((await load()).hashPhone("13800138000")).toBe(withP);

    vi.stubEnv("PHONE_HASH_KEY", "q");
    expect((await load()).hashPhone("13800138000")).not.toBe(withP);
  });

  it("开发环境两个密钥都没配时不抛错", async () => {
    setEnv({ nodeEnv: "development" });
    const { hashPhone } = await load();
    expect(hashPhone("13800138000")).toMatch(/^[0-9a-f]{64}$/);
  });
});
