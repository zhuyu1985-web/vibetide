import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasSsoCookies,
  parseXnUserInfo,
  resolveSsoIdentity,
  safeNextPath,
  findOrProvisionUserByPhone,
  SsoAccountDisabledError,
  SsoIdentityError,
} from "@/lib/auth/cmc-sso";
import { fetchCmcGroupUser } from "@/lib/auth/cmc-console-client";
import { hashPassword } from "@/lib/auth/hash";
import { SSO_ALGO, SSO_PASSWORD_HASH } from "@/lib/auth/password-hash";

vi.mock("@/lib/auth/cmc-console-client", () => ({
  fetchCmcGroupUser: vi.fn(),
}));

// 免登建号不应该再计算口令哈希。保留这个 mock，下面的用例用它断言 hashPassword 没有被调用。
vi.mock("@/lib/auth/hash", () => ({
  hashPassword: vi.fn(async (p: string) => `hashed:${p}`),
}));

const findFirstMock = vi.fn();
const updateMock = vi.fn();
const insertMock = vi.fn();

vi.mock("@/db", () => ({
  db: {
    query: {
      userProfiles: { findFirst: (...args: unknown[]) => findFirstMock(...args) },
      organizations: {
        findFirst: vi.fn(async () => ({ id: "org-1" })),
      },
    },
    update: (...args: unknown[]) => updateMock(...args),
    insert: (...args: unknown[]) => insertMock(...args),
  },
}));

describe("safeNextPath", () => {
  it("returns /home for empty or unsafe paths", () => {
    expect(safeNextPath(null)).toBe("/home");
    expect(safeNextPath("//evil.com")).toBe("/home");
    expect(safeNextPath("http://evil.com")).toBe("/home");
  });

  it("allows internal relative paths", () => {
    expect(safeNextPath("/workflows/123")).toBe("/workflows/123");
    expect(safeNextPath("/workflows/123?tab=1")).toBe("/workflows/123?tab=1");
  });
});

describe("parseXnUserInfo", () => {
  it("parses valid JSON", () => {
    const result = parseXnUserInfo(
      JSON.stringify({ account: "chongjing", phone: "15198287686" }),
    );
    expect(result).toEqual({
      displayName: "chongjing",
      phone: "15198287686",
      source: "xn_userInfo",
    });
  });

  it("rejects missing fields", () => {
    expect(() => parseXnUserInfo(JSON.stringify({ account: "a" }))).toThrow(
      SsoIdentityError,
    );
  });

  it("rejects invalid phone", () => {
    expect(() =>
      parseXnUserInfo(JSON.stringify({ account: "a", phone: "123" })),
    ).toThrow(SsoIdentityError);
  });
});

describe("resolveSsoIdentity", () => {
  beforeEach(() => {
    vi.stubEnv("CMC_CONSOLE", "https://console.demo.chinamcloud.cn");
    vi.mocked(fetchCmcGroupUser).mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers xn_userInfo over CMC API", async () => {
    const result = await resolveSsoIdentity({
      xnUserInfo: JSON.stringify({ account: "user1", phone: "13800138000" }),
      loginCmcId: "id",
      loginCmcTid: "tid",
    });
    expect(result.source).toBe("xn_userInfo");
    expect(fetchCmcGroupUser).not.toHaveBeenCalled();
  });

  it("falls back to CMC API when xn_userInfo absent", async () => {
    vi.mocked(fetchCmcGroupUser).mockResolvedValue({
      login_name: "cmc_user",
      user_mobile: "13900139000",
    });

    const result = await resolveSsoIdentity({
      loginCmcId: "id",
      loginCmcTid: "tid",
    });

    expect(result).toEqual({
      displayName: "cmc_user",
      phone: "13900139000",
      source: "cmc_api",
    });
    expect(fetchCmcGroupUser).toHaveBeenCalledWith("id", "tid");
  });

  it("throws when no SSO cookies", async () => {
    await expect(resolveSsoIdentity({})).rejects.toThrow(SsoIdentityError);
  });
});

describe("hasSsoCookies", () => {
  it("detects xn_userInfo", () => {
    expect(hasSsoCookies({ xnUserInfo: '{"a":1}' })).toBe(true);
  });

  it("requires both CMC cookies", () => {
    expect(hasSsoCookies({ loginCmcId: "a" })).toBe(false);
    expect(hasSsoCookies({ loginCmcId: "a", loginCmcTid: "b" })).toBe(true);
  });
});

describe("findOrProvisionUserByPhone", () => {
  const valuesMock = vi.fn();

  /** 一条 user_profiles 行，默认是启用的口令账号。 */
  function profile(overrides: Record<string, unknown> = {}) {
    return {
      id: "u1",
      organizationId: "org-1",
      displayName: "existing",
      isSuperAdmin: false,
      passwordHash: "argon2id-hash",
      passwordHashAlgo: "argon2id",
      ...overrides,
    };
  }

  /** 调用失败时返回抛出的错误，方便断言错误类型和文案。 */
  function catchError(promise: Promise<unknown>): Promise<unknown> {
    return promise.catch((err: unknown) => err);
  }

  beforeEach(() => {
    findFirstMock.mockReset();
    updateMock.mockReset();
    insertMock.mockReset();
    valuesMock.mockReset();
    valuesMock.mockResolvedValue(undefined);
    updateMock.mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    });
    insertMock.mockReturnValue({ values: valuesMock });
  });

  it("logs in existing user by phone hash", async () => {
    findFirstMock.mockResolvedValueOnce(profile());

    const session = await findOrProvisionUserByPhone({
      displayName: "ignored",
      phone: "15198287686",
    });

    expect(session.id).toBe("u1");
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalled();
  });

  it("免登账号（口令字段是哨兵值）再次免登时直接进入", async () => {
    findFirstMock.mockResolvedValueOnce(
      profile({ passwordHash: SSO_PASSWORD_HASH, passwordHashAlgo: SSO_ALGO }),
    );

    const session = await findOrProvisionUserByPhone({
      displayName: "ignored",
      phone: "13800138000",
    });

    expect(session.id).toBe("u1");
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("已停用的账号不能免登进入，也不会重新建号", async () => {
    findFirstMock.mockResolvedValueOnce(profile({ passwordHash: null }));

    const err = await catchError(
      findOrProvisionUserByPhone({ displayName: "x", phone: "13800138000" }),
    );

    expect(err).toBeInstanceOf(SsoAccountDisabledError);
    expect((err as Error).message).toContain("已停用");
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("没有关联组织的账号被拒绝", async () => {
    findFirstMock.mockResolvedValueOnce(profile({ organizationId: null }));

    const err = await catchError(
      findOrProvisionUserByPhone({ displayName: "x", phone: "13800138000" }),
    );

    expect(err).toBeInstanceOf(SsoIdentityError);
    expect(err).not.toBeInstanceOf(SsoAccountDisabledError);
    expect((err as Error).message).toContain("未关联组织");
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("registers new user when phone not found", async () => {
    findFirstMock.mockResolvedValueOnce(undefined);

    const session = await findOrProvisionUserByPhone({
      displayName: "newuser",
      phone: "15198287686",
    });

    expect(session.displayName).toBe("newuser");
    expect(session.organizationId).toBe("org-1");
    expect(session.isSuperAdmin).toBe(false);
  });

  it("新建的免登账号没有口令：口令字段写哨兵值、算法标记为 sso", async () => {
    findFirstMock.mockResolvedValueOnce(undefined);

    await findOrProvisionUserByPhone({
      displayName: "newuser",
      phone: "13800138000",
    });

    expect(valuesMock).toHaveBeenCalledTimes(1);
    const values = valuesMock.mock.calls[0][0] as Record<string, unknown>;
    expect(values).toMatchObject({
      organizationId: "org-1",
      displayName: "newuser",
      email: null,
      passwordHash: SSO_PASSWORD_HASH,
      passwordHashAlgo: SSO_ALGO,
    });
    expect(hashPassword).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("并发免登撞上先建好的账号时，用那个账号进入", async () => {
    findFirstMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(
        profile({
          id: "u2",
          displayName: "winner",
          passwordHash: SSO_PASSWORD_HASH,
          passwordHashAlgo: SSO_ALGO,
        }),
      );
    valuesMock.mockRejectedValueOnce(
      new Error("duplicate key value violates unique constraint"),
    );

    const session = await findOrProvisionUserByPhone({
      displayName: "late",
      phone: "13800138000",
    });

    expect(session.id).toBe("u2");
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("并发免登撞上的是已停用账号时拒绝进入", async () => {
    findFirstMock
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(profile({ id: "u2", passwordHash: null }));
    valuesMock.mockRejectedValueOnce(
      new Error("duplicate key value violates unique constraint"),
    );

    const err = await catchError(
      findOrProvisionUserByPhone({ displayName: "late", phone: "13800138000" }),
    );

    expect(err).toBeInstanceOf(SsoAccountDisabledError);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("并发免登后仍查不到账号时提示稍后重试", async () => {
    findFirstMock.mockResolvedValue(undefined);
    valuesMock.mockRejectedValueOnce(new Error("connection lost"));

    const err = await catchError(
      findOrProvisionUserByPhone({ displayName: "late", phone: "13800138000" }),
    );

    expect(err).toBeInstanceOf(SsoIdentityError);
    expect(err).not.toBeInstanceOf(SsoAccountDisabledError);
    expect((err as Error).message).toBe("自动注册失败，请稍后重试");
  });
});
