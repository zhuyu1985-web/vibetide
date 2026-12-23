import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sealData } from "iron-session";
import { NextRequest } from "next/server";

const resolveSsoIdentityMock = vi.hoisted(() => vi.fn());
const findOrProvisionUserByPhoneMock = vi.hoisted(() => vi.fn());
const setSessionMock = vi.hoisted(() => vi.fn());

// 身份解析和账号查找换成 mock，免登路由、proxy（路由拦截器）和错误类都用真实实现。
// 这三处各自的单测都通过过，但"带免登 cookie 的浏览器最终停在哪个地址"取决于它们合起来的行为。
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
// proxy 对带着会话的请求会先查账号是否已停用；这里只看跳转，一律按启用处理
vi.mock("@/lib/auth/account-state", () => ({
  getAccountState: vi.fn().mockResolvedValue("active"),
}));

import { GET } from "@/app/auth/sso/route";
import {
  SsoAccountDisabledError,
  SsoIdentityError,
} from "@/lib/auth/cmc-sso";
import { proxy } from "@/proxy";

const SITE = "https://local.demo.chinamcloud.cn:3000";
const SESSION_SECRET = "sso-redirect-flow-test-secret-0123456789abcdef";
const SSO_COOKIE = `xn_userInfo=${encodeURIComponent(
  JSON.stringify({ account: "u", phone: "13800138000" }),
)}`;

type Visit = { url: string; location: string | null };

/** 模拟浏览器带指定 cookie 访问一个地址，依次跟随每次跳转，直到某个地址不再跳转。 */
async function browse(path: string, cookie: string): Promise<Visit[]> {
  const visits: Visit[] = [];
  let url = new URL(path, SITE);

  for (let hop = 0; hop < 8; hop++) {
    const request = new NextRequest(url, { headers: { cookie } });
    // /auth/* 会被 proxy 直接放行，交给路由处理；其余地址先经过 proxy。
    const response =
      url.pathname === "/auth/sso" ? await GET(request) : await proxy(request);
    const location = response.headers.get("location");
    visits.push({ url: `${url.pathname}${url.search}`, location });

    if (!location) return visits;
    url = new URL(location, url);
  }

  throw new Error(
    `跟随 8 次跳转仍未停下：${visits.map((visit) => visit.url).join(" → ")}`,
  );
}

/** 最后停下的地址，以及到达它之前经过的地址。 */
function trail(visits: Visit[]): string[] {
  return visits.map((visit) => visit.url);
}

describe("带免登 cookie 的浏览器走完免登流程后停在哪里", () => {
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
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("账号已停用时停在登录页，并带着 error=sso_disabled", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoAccountDisabledError("该账号已停用，请联系管理员"),
    );

    const visits = await browse("/home", SSO_COOKIE);

    expect(trail(visits)).toEqual([
      "/home",
      "/auth/sso?next=%2Fhome",
      "/login?error=sso_disabled",
    ]);
    expect(visits.at(-1)?.location).toBeNull();
  });

  it("账号已停用时保留原来的 next，供登录后回到原页面", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoAccountDisabledError("该账号已停用，请联系管理员"),
    );

    const visits = await browse("/workflows/123", SSO_COOKIE);

    expect(trail(visits)).toEqual([
      "/workflows/123",
      "/auth/sso?next=%2Fworkflows%2F123",
      "/login?error=sso_disabled&next=%2Fworkflows%2F123",
    ]);
    expect(visits.at(-1)?.location).toBeNull();
  });

  it("直接打开登录页、账号已停用时同样停在登录页", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoAccountDisabledError("该账号已停用，请联系管理员"),
    );

    const visits = await browse("/login", SSO_COOKIE);

    expect(trail(visits)).toEqual([
      "/login",
      "/auth/sso?next=%2Fhome",
      "/login?error=sso_disabled",
    ]);
  });

  it("其他免登失败也停在登录页", async () => {
    findOrProvisionUserByPhoneMock.mockRejectedValue(
      new SsoIdentityError("自动注册失败，请稍后重试"),
    );

    const visits = await browse("/home", SSO_COOKIE);

    expect(trail(visits)).toEqual([
      "/home",
      "/auth/sso?next=%2Fhome",
      "/login?error=sso_failed",
    ]);
  });

  it("没有免登 cookie 时直接看到登录页", async () => {
    const visits = await browse("/login?error=sso_disabled", "");

    expect(trail(visits)).toEqual(["/login?error=sso_disabled"]);
    expect(visits[0].location).toBeNull();
  });

  it("已登录的访问者打开登录页仍然跳到首页", async () => {
    vi.stubEnv("AUTH_SESSION_SECRET", SESSION_SECRET);
    const sealed = await sealData(
      { id: "u1", organizationId: "org-1", displayName: "u", isSuperAdmin: false },
      { password: SESSION_SECRET, ttl: 604800 },
    );

    const visits = await browse(
      "/login?error=sso_disabled",
      `vibetide-session=${encodeURIComponent(sealed)}; ${SSO_COOKIE}`,
    );

    expect(trail(visits)).toEqual(["/login?error=sso_disabled", "/home"]);
    expect(visits[0].location).toBe(`${SITE}/home`);
  });
});
