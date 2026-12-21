import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "@/lib/auth/hash";
import {
  ARGON2ID_ALGO,
  SSO_ALGO,
  SSO_PASSWORD_HASH,
  getPasswordHashForLogin,
  isAccountActive,
} from "@/lib/auth/password-hash";

describe("SSO_PASSWORD_HASH", () => {
  it("不是 argon2 哈希，任何口令都校验不过", async () => {
    expect(SSO_PASSWORD_HASH.startsWith("$argon2")).toBe(false);

    await expect(verifyPassword("", SSO_PASSWORD_HASH)).resolves.toBe(false);
    await expect(verifyPassword("anything", SSO_PASSWORD_HASH)).resolves.toBe(
      false,
    );

    // 同一个口令，真实的 argon2id 哈希可以校验通过，哨兵值不能。
    const realHash = await hashPassword("anything");
    expect(realHash).not.toBe(SSO_PASSWORD_HASH);
    await expect(verifyPassword("anything", realHash)).resolves.toBe(true);
  });
});

describe("isAccountActive", () => {
  it("password_hash 非空即启用，为 NULL 即停用", () => {
    expect(isAccountActive({ passwordHash: "argon2id-hash" })).toBe(true);
    expect(isAccountActive({ passwordHash: SSO_PASSWORD_HASH })).toBe(true);
    expect(isAccountActive({ passwordHash: null })).toBe(false);
  });
});

describe("getPasswordHashForLogin", () => {
  it("argon2id 账号返回它的口令哈希", () => {
    expect(
      getPasswordHashForLogin({
        passwordHash: "argon2id-hash",
        passwordHashAlgo: ARGON2ID_ALGO,
      }),
    ).toBe("argon2id-hash");
  });

  it("算法标记为空的历史行按列默认值 argon2id 处理", () => {
    expect(
      getPasswordHashForLogin({ passwordHash: "argon2id-hash", passwordHashAlgo: null }),
    ).toBe("argon2id-hash");
  });

  it("免登账号（算法标记为 sso）没有可用于登录的口令", () => {
    expect(
      getPasswordHashForLogin({
        passwordHash: SSO_PASSWORD_HASH,
        passwordHashAlgo: SSO_ALGO,
      }),
    ).toBeNull();
  });

  it("标成其他算法的账号不能登录", () => {
    expect(
      getPasswordHashForLogin({ passwordHash: "bcrypt-hash", passwordHashAlgo: "bcrypt" }),
    ).toBeNull();
  });

  it("停用账号不能登录", () => {
    expect(
      getPasswordHashForLogin({ passwordHash: null, passwordHashAlgo: ARGON2ID_ALGO }),
    ).toBeNull();
  });
});
