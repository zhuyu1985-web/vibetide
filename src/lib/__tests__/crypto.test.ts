import { afterEach, describe, expect, it, vi } from "vitest";

/** 每个用例都重新加载模块：密钥是在模块加载时读取环境变量决定的。 */
async function loadCrypto() {
  vi.resetModules();
  return import("@/lib/crypto");
}

function setEnv(values: {
  nodeEnv: "production" | "development";
  nextPhase?: string;
  pluginKey?: string;
}) {
  vi.stubEnv("NODE_ENV", values.nodeEnv);
  vi.stubEnv("NEXT_PHASE", values.nextPhase ?? "");
  vi.stubEnv("PLUGIN_ENCRYPTION_KEY", values.pluginKey ?? "");
}

describe("crypto 密钥来源", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("生产环境没有 PLUGIN_ENCRYPTION_KEY 时，模块加载就抛错并写明变量名", async () => {
    setEnv({ nodeEnv: "production" });
    await expect(loadCrypto()).rejects.toThrow(/PLUGIN_ENCRYPTION_KEY/);
  });

  it("生产环境启动后（NEXT_PHASE 不是构建阶段）同样抛错", async () => {
    setEnv({ nodeEnv: "production", nextPhase: "phase-production-server" });
    await expect(loadCrypto()).rejects.toThrow(/PLUGIN_ENCRYPTION_KEY/);
  });

  it("next build 阶段（NEXT_PHASE=phase-production-build）不抛错，构建能完成", async () => {
    setEnv({ nodeEnv: "production", nextPhase: "phase-production-build" });
    const { encrypt, decrypt } = await loadCrypto();
    expect(decrypt(encrypt("hello"))).toBe("hello");
  });

  it("生产环境配置了 PLUGIN_ENCRYPTION_KEY 时，加解密用的是这个值", async () => {
    setEnv({ nodeEnv: "production", pluginKey: "k".repeat(32) });
    const first = await loadCrypto();
    const cipher = first.encrypt("hello");
    expect(first.decrypt(cipher)).toBe("hello");

    // 换一个密钥就解不开（解密失败时原样返回），说明上面用的确实是环境变量里的值
    vi.stubEnv("PLUGIN_ENCRYPTION_KEY", "j".repeat(32));
    const second = await loadCrypto();
    expect(second.decrypt(cipher)).toBe(cipher);
  });

  it("开发环境没有配置时不抛错", async () => {
    setEnv({ nodeEnv: "development", nextPhase: "phase-development-server" });
    const { encrypt, decrypt } = await loadCrypto();
    expect(decrypt(encrypt("hello"))).toBe("hello");
  });
});
