import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  unsealData: vi.fn(),
  getAccountState: vi.fn(),
}));

vi.mock("iron-session", () => ({ unsealData: mocks.unsealData }));
vi.mock("@/lib/auth/account-state", () => ({
  getAccountState: mocks.getAccountState,
}));

import { config, isPublic, proxy } from "@/proxy";
import type { AccountState } from "@/lib/auth/account-state";

const ORIGIN = "http://localhost:3000";
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
// 只在这组测试里用的临时值，readSession 要求长度不少于 32 个字符
const TEST_SECRET = "proxy-test-secret-longer-than-32-chars";

type RequestInit = {
  /** 带上一个能解出会话的 cookie */
  session?: boolean;
  method?: string;
  headers?: Record<string, string>;
};

function request(path: string, init: RequestInit = {}): NextRequest {
  return new NextRequest(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers: {
      host: "localhost:3000",
      ...(init.session ? { cookie: "vibetide-session=sealed" } : {}),
      ...init.headers,
    },
  });
}

/** proxy 放行时的响应 */
function expectPassed(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.headers.get("location")).toBeNull();
}

function expectSessionCookieExpired(response: Response) {
  const setCookie = response.headers.getSetCookie();
  expect(setCookie).toHaveLength(1);
  expect(setCookie[0]).toMatch(/^vibetide-session=;/);
  expect(setCookie[0]).toMatch(/Max-Age=0/);
  expect(setCookie[0]).toMatch(/Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
}

describe("isPublic", () => {
  it.each([
    ["/", true],
    ["/login", true],
    ["/help", true],
    ["/help/workflows/start", true],
    ["/help/faq#wf-001", true],
    ["/home", false],
    ["/missions", false],
  ])("isPublic(%s) === %s", (p, expected) => {
    expect(isPublic(p)).toBe(expected);
  });
});

describe("proxy：已停用账号带着旧会话", () => {
  beforeEach(() => {
    process.env.AUTH_SESSION_SECRET = TEST_SECRET;
    mocks.unsealData.mockResolvedValue({
      id: SESSION_ID,
      organizationId: "org-1",
    });
    mocks.getAccountState.mockResolvedValue("inactive" satisfies AccountState);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("访问页面时跳到带提示的登录页，并让会话 cookie 过期", async () => {
    const response = await proxy(request("/workflows/123", { session: true }));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${ORIGIN}/login?error=sso_disabled&next=%2Fworkflows%2F123`,
    );
    expectSessionCookieExpired(response);
    expect(mocks.getAccountState).toHaveBeenCalledTimes(1);
    expect(mocks.getAccountState).toHaveBeenCalledWith(SESSION_ID);
  });

  it("HEAD 请求和 GET 一样跳转", async () => {
    const response = await proxy(
      request("/articles", { session: true, method: "HEAD" }),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${ORIGIN}/login?error=sso_disabled&next=%2Farticles`,
    );
    expectSessionCookieExpired(response);
  });

  it.each(["/login", "/login?next=%2Fhome", "/register"])(
    "访问 %s 时跳到带提示的登录页，不带 next",
    async (path) => {
      const response = await proxy(request(path, { session: true }));

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        `${ORIGIN}/login?error=sso_disabled`,
      );
      expectSessionCookieExpired(response);
    },
  );

  it("已经停在带提示的登录页时放行，不再跳转", async () => {
    const response = await proxy(
      request("/login?error=sso_disabled", { session: true }),
    );

    expectPassed(response);
    expectSessionCookieExpired(response);
  });

  it("提交 server action 时返回 401，不跳转", async () => {
    const response = await proxy(
      request("/articles", {
        session: true,
        method: "POST",
        headers: { "next-action": "action-id" },
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: "未登录" });
    expectSessionCookieExpired(response);
  });

  it.each([
    ["GET", { "next-action": "action-id" }],
    ["POST", {}],
    ["DELETE", {}],
  ])("%s 请求（头信息 %j）不是页面请求，返回 401", async (method, headers) => {
    const response = await proxy(
      request("/missions", { session: true, method, headers }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expectSessionCookieExpired(response);
  });

  it.each([
    ["GET", "/api/employees"],
    ["POST", "/api/chat/stream"],
    ["GET", "/api/missions/1/progress"],
  ])("调用接口 %s %s 时返回 401，不跳转", async (method, path) => {
    const response = await proxy(request(path, { session: true, method }));

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: "未登录" });
    expectSessionCookieExpired(response);
  });
});

describe("proxy：账号启用，或者这次没查出来", () => {
  beforeEach(() => {
    process.env.AUTH_SESSION_SECRET = TEST_SECRET;
    mocks.unsealData.mockResolvedValue({
      id: SESSION_ID,
      organizationId: "org-1",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each(["active", "unknown"] as const)(
    "账号状态是 %s 时照常放行页面请求",
    async (state) => {
      mocks.getAccountState.mockResolvedValue(state);

      expectPassed(await proxy(request("/workflows/123", { session: true })));
      expect(mocks.getAccountState).toHaveBeenCalledWith(SESSION_ID);
    },
  );

  it("账号启用时访问接口，照常放行", async () => {
    mocks.getAccountState.mockResolvedValue("active");

    expectPassed(await proxy(request("/api/employees", { session: true })));
  });

  it("账号启用时访问登录页仍然跳到首页", async () => {
    mocks.getAccountState.mockResolvedValue("active");

    const response = await proxy(request("/login", { session: true }));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/home`);
  });

  it("没有会话的接口请求原样放行：不跳转，不发起免登，不查账号状态", async () => {
    // 外部服务的回调带着自己的 cookie，没有 vibetide-session
    const response = await proxy(
      request("/api/inngest", {
        method: "PUT",
        headers: { cookie: "xn_userInfo=external" },
      }),
    );

    expectPassed(response);
    expect(mocks.getAccountState).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("没有会话的页面请求仍然跳到登录页，不查账号状态", async () => {
    const response = await proxy(request("/home"));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Fhome`);
    expect(mocks.getAccountState).not.toHaveBeenCalled();
  });

  it("cookie 解不出会话时不查账号状态", async () => {
    mocks.unsealData.mockResolvedValue(null);

    expectPassed(await proxy(request("/api/employees", { session: true })));
    expect(mocks.getAccountState).not.toHaveBeenCalled();
  });
});

describe("matcher", () => {
  // Next 把这个字符串当正则用，路径匹配上才会经过 proxy
  const matcher = new RegExp(`^${config.matcher[0]}`);

  it.each([
    ["/api/ping", true],
    ["/api/chat/stream", true],
    ["/workflows/123", true],
    ["/home", true],
    ["/_next/static/chunks/main.js", false],
    ["/_next/image", false],
    ["/pagefind/pagefind.js", false],
    ["/favicon.ico", false],
    ["/logo.svg", false],
  ])("路径 %s 经过 proxy：%s", (path, expected) => {
    expect(matcher.test(path)).toBe(expected);
  });
});
