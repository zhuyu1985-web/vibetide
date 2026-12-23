import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const resolveSsoIdentityMock = vi.hoisted(() => vi.fn());
const findOrProvisionUserByPhoneMock = vi.hoisted(() => vi.fn());
const setSessionMock = vi.hoisted(() => vi.fn());

// 只替换身份解析和账号查找两步。错误类保留真实实现，
// 路由用 instanceof 区分"账号已停用"和其他错误。
vi.mock("@/lib/auth/cmc-sso", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/cmc-sso")>()),
  resolveSsoIdentity: resolveSsoIdentityMock,
  findOrProvisionUserByPhone: findOrProvisionUserByPhoneMock,
}));

vi.mock("@/lib/auth/session", () => ({ setSession: setSessionMock }));
vi.mock("@/lib/auth/cmc-console-client", () => ({
  fetchCmcGroupUser: vi.fn(),
}));
vi.mock("@/db", () => ({ db: {} }));

import { GET } from "@/app/auth/sso/route";
import {
  SsoAccountDisabledError,
  SsoIdentityError,
} from "@/lib/auth/cmc-sso";

const SITE = "https://local.demo.chinamcloud.cn:3000";
const session = {
  id: "u1",
  organizationId: "org-1",
  displayName: "u",
  isSuperAdmin: false,
};

/** 调一次路由，返回它跳转到的地址。 */
async function redirectTarget(query: string): Promise<URL> {
  const response = await GET(new NextRequest(`${SITE}/auth/sso${query}`));
  expect(response.status).toBe(307);
  return new URL(response.headers.get("location") ?? "");
}

describe("/auth/sso 路由", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
    resolveSsoIdentityMock.mockReset();
    findOrProvisionUserByPhoneMock.mockReset();
    setSessionMock.mockReset();
    resolveSsoIdentityMock.mockResolvedValue({
      displayName: "u",
      phone: "13800138000",
      source: "xn_userInfo",
    });
    findOrProvisionUserByPhoneMock.mockResolvedValue(session);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("免登成功时写入会话并跳到 next 指定的页面", async () => {
    const target = await redirectTarget("?next=/workflows/123");

    expect(target.pathname).toBe("/workflows/123");
    expect(setSessionMock).toHaveBeenCalledWith(session);
  });

  it("账号已停用时带 error=sso_disabled 回登录页，并保留 next", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoAccountDisabledError("该账号已停用，请联系管理员"),
    );

    const target = await redirectTarget("?next=/workflows/123");

    expect(target.pathname).toBe("/login");
    expect(target.searchParams.get("error")).toBe("sso_disabled");
    expect(target.searchParams.get("next")).toBe("/workflows/123");
    expect(setSessionMock).not.toHaveBeenCalled();
  });

  it("其他免登错误带 error=sso_failed 回登录页", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoIdentityError("自动注册失败，请稍后重试"),
    );

    const target = await redirectTarget("?next=/workflows/123");

    expect(target.searchParams.get("error")).toBe("sso_failed");
    expect(target.searchParams.get("next")).toBe("/workflows/123");
  });

  it("不是免登身份错误的异常（例如数据库连不上）也按 sso_failed 处理", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new Error("connect ECONNREFUSED"),
    );

    const target = await redirectTarget("?next=/workflows/123");

    expect(target.searchParams.get("error")).toBe("sso_failed");
  });

  it("next 是默认的 /home 时不带 next 参数", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoAccountDisabledError("该账号已停用，请联系管理员"),
    );

    const target = await redirectTarget("");

    expect([...target.searchParams.keys()]).toEqual(["error"]);
    expect(target.searchParams.get("error")).toBe("sso_disabled");
  });

  it("身份解析失败时不查找账号", async () => {
    resolveSsoIdentityMock.mockRejectedValue(
      new SsoIdentityError("缺少 SSO 身份 cookie"),
    );

    const target = await redirectTarget("");

    expect(target.searchParams.get("error")).toBe("sso_failed");
    expect(findOrProvisionUserByPhoneMock).not.toHaveBeenCalled();
  });
});
