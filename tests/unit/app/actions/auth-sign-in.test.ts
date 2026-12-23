import { beforeEach, describe, expect, it, vi } from "vitest";
import { SSO_ALGO, SSO_PASSWORD_HASH } from "@/lib/auth/password-hash";

// signIn 依赖的三样东西换成 mock，其余（包括判断账号能否用口令登录的 getPasswordHashForLogin）
// 用真实实现：
//   1. db.query.userProfiles.findFirst / db.update（登录成功时记录登录时间）
//   2. verifyPassword、setSession
//   3. redirect（成功后跳 /home，用抛错代替跳转，便于断言）
const findFirstMock = vi.fn();
const updateWhereMock = vi.fn(async () => undefined);
const updateMock = vi.fn(() => ({
  set: vi.fn(() => ({ where: updateWhereMock })),
}));
const verifyPasswordMock = vi.fn(async () => false);
const setSessionMock = vi.fn(async () => undefined);
const redirectMock = vi.fn((url: string) => {
  throw new Error(`redirect:${url}`);
});

vi.mock("@/db", () => ({
  db: {
    query: { userProfiles: { findFirst: findFirstMock } },
    update: updateMock,
  },
}));

vi.mock("@/lib/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth")>()),
  verifyPassword: verifyPasswordMock,
  setSession: setSessionMock,
}));

vi.mock("next/navigation", () => ({
  redirect: redirectMock,
}));

function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: "u1",
    organizationId: "org-1",
    displayName: "u",
    isSuperAdmin: false,
    passwordHash: "argon2id-hash",
    passwordHashAlgo: "argon2id",
    ...overrides,
  };
}

function signInForm(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    formData.set(key, value);
  }
  return formData;
}

const phoneLogin = () =>
  signInForm({ loginMode: "phone", phone: "13800138000", password: "anything" });

describe("signIn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findFirstMock.mockResolvedValue(undefined);
  });

  it("免登账号（算法标记 sso）用手机号加任意口令登录被拒绝", async () => {
    findFirstMock.mockResolvedValueOnce(
      profile({ passwordHash: SSO_PASSWORD_HASH, passwordHashAlgo: SSO_ALGO }),
    );

    const { signIn } = await import("@/app/actions/auth");
    const result = await signIn(phoneLogin());

    expect(result).toEqual({ error: "账号或密码错误" });
    expect(verifyPasswordMock).not.toHaveBeenCalled();
    expect(setSessionMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("停用账号（password_hash 为 NULL）登录被拒绝", async () => {
    findFirstMock.mockResolvedValueOnce(profile({ passwordHash: null }));

    const { signIn } = await import("@/app/actions/auth");
    const result = await signIn(phoneLogin());

    expect(result).toEqual({ error: "账号或密码错误" });
    expect(verifyPasswordMock).not.toHaveBeenCalled();
    expect(setSessionMock).not.toHaveBeenCalled();
  });

  it("口令账号口令正确时写入会话并跳转", async () => {
    findFirstMock.mockResolvedValueOnce(profile());
    verifyPasswordMock.mockResolvedValueOnce(true);

    const { signIn } = await import("@/app/actions/auth");
    await expect(signIn(phoneLogin())).rejects.toThrow("redirect:/home");

    expect(verifyPasswordMock).toHaveBeenCalledWith("anything", "argon2id-hash");
    expect(setSessionMock).toHaveBeenCalledWith({
      id: "u1",
      organizationId: "org-1",
      displayName: "u",
      isSuperAdmin: false,
    });
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("算法标记为空的历史账号仍可以登录", async () => {
    findFirstMock.mockResolvedValueOnce(profile({ passwordHashAlgo: null }));
    verifyPasswordMock.mockResolvedValueOnce(true);

    const { signIn } = await import("@/app/actions/auth");
    await expect(signIn(phoneLogin())).rejects.toThrow("redirect:/home");
  });

  it("口令错误时不写会话", async () => {
    findFirstMock.mockResolvedValueOnce(profile());
    verifyPasswordMock.mockResolvedValueOnce(false);

    const { signIn } = await import("@/app/actions/auth");
    const result = await signIn(phoneLogin());

    expect(result).toEqual({ error: "账号或密码错误" });
    expect(setSessionMock).not.toHaveBeenCalled();
  });
});
