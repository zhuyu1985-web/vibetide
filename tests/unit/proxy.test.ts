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

  it.each([
    [
      "/help/getting-started/login-register",
      `${ORIGIN}/login?error=sso_disabled&next=%2Fhelp%2Fgetting-started%2Flogin-register`,
    ],
    // 只带回路径，不带查询串，和其他页面的跳转一致
    ["/help/search?q=%E7%99%BB%E5%BD%95", `${ORIGIN}/login?error=sso_disabled&next=%2Fhelp%2Fsearch`],
  ])("公共页面 %s 也跳到带提示的登录页", async (path, location) => {
    const response = await proxy(request(path, { session: true }));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(location);
    expectSessionCookieExpired(response);
    expect(mocks.getAccountState).toHaveBeenCalledWith(SESSION_ID);
  });

  it.each(["/", "/auth/sso?next=%2Fhome", "/auth/callback"])(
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

  it.each([
    ["/help/faq", "/login?error=sso_disabled&next=%2Fhelp%2Ffaq;replace"],
    ["/", "/login?error=sso_disabled;replace"],
    ["/auth/callback", "/login?error=sso_disabled;replace"],
  ])(
    "把 server action 提交到公共路径 %s 时返回 401，并带上跳转头",
    async (path, redirect) => {
      // Next 按 id 查找 server action，不校验 POST 的路径（2026-12-19 在 Next 16.1.6 上实测）
      const response = await proxy(
        request(path, {
          session: true,
          method: "POST",
          headers: { "next-action": "action-id" },
        }),
      );

      expect(response.status).toBe(401);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-action-redirect")).toBe(redirect);
      await expect(response.text()).resolves.toBe("该账号已停用，请联系管理员");
      expectSessionCookieExpired(response);
    },
  );

  it("提交 server action 时返回 401，并带上让浏览器整页跳到登录页的头", async () => {
    // 页面脚本发出的调用带这个 Accept 头
    const response = await proxy(
      request("/articles", {
        session: true,
        method: "POST",
        headers: { "next-action": "action-id", accept: "text/x-component" },
      }),
    );

    // 没有 HTTP 跳转：浏览器会把同一个 POST 重发到跳转目标，Next 在那里照常执行这个操作
    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-action-redirect")).toBe(
      "/login?error=sso_disabled&next=%2Farticles;replace",
    );
    // 浏览器端的 Next 只看跳转头，不读正文；正文留空，Next 转发这类请求时不会在服务端留下错误日志
    await expect(response.text()).resolves.toBe("");
    expect(response.headers.get("content-type")).toBeNull();
    expectSessionCookieExpired(response);
  });

  it("没有页面脚本的表单提交被拒时，正文里是提示文字", async () => {
    const response = await proxy(
      request("/articles", {
        session: true,
        method: "POST",
        headers: { "next-action": "action-id", accept: "text/html" },
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("x-action-redirect")).toBe(
      "/login?error=sso_disabled&next=%2Farticles;replace",
    );
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    await expect(response.text()).resolves.toBe("该账号已停用，请联系管理员");
    expectSessionCookieExpired(response);
  });

  it("带 Next-Action 头的 GET 同样按 server action 处理", async () => {
    const response = await proxy(
      request("/articles", {
        session: true,
        method: "GET",
        headers: { "next-action": "action-id" },
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-action-redirect")).toBe(
      "/login?error=sso_disabled&next=%2Farticles;replace",
    );
    expectSessionCookieExpired(response);
  });

  it("停用提示页的地址里有分号时，不会破坏跳转头", async () => {
    const response = await proxy(
      request("/reports/a;b", {
        session: true,
        method: "POST",
        headers: { "next-action": "action-id" },
      }),
    );

    // 浏览器端的 Next 按分号拆开这个头：分号前面是地址，后面是跳转方式
    expect(response.headers.get("x-action-redirect")).toBe(
      "/login?error=sso_disabled&next=%2Freports%2Fa%3Bb;replace",
    );
  });

  it("向登录页提交 server action 时返回 401，跳转头指向带提示的登录页", async () => {
    const response = await proxy(
      request("/login?error=sso_disabled&next=%2Fhome", {
        session: true,
        method: "POST",
        headers: { "next-action": "action-id" },
      }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-action-redirect")).toBe(
      "/login?error=sso_disabled;replace",
    );
    expectSessionCookieExpired(response);
  });

  it.each([
    ["POST", {}],
    ["DELETE", {}],
  ])(
    "%s 请求（头信息 %j）不是页面请求，也不是 server action：返回 401，不带跳转头",
    async (method, headers) => {
      const response = await proxy(
        request("/missions", { session: true, method, headers }),
      );

      expect(response.status).toBe(401);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-action-redirect")).toBeNull();
      await expect(response.json()).resolves.toEqual({ error: "未登录" });
      expectSessionCookieExpired(response);
    },
  );

  it.each([
    ["GET", "/api/employees"],
    ["POST", "/api/chat/stream"],
    ["GET", "/api/missions/1/progress"],
  ])("调用接口 %s %s 时返回 401，不跳转", async (method, path) => {
    const response = await proxy(request(path, { session: true, method }));

    expect(response.status).toBe(401);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-action-redirect")).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: "未登录" });
    expectSessionCookieExpired(response);
  });

  it("Next 客户端路由的请求（地址带 _rsc 参数）被拒时也跳到带提示的登录页", async () => {
    // 点击应用内链接的页面跳转、鼠标移到链接上的预取，Next 的客户端路由发出的请求都是
    // 地址上带 _rsc 参数。Next 在请求到达 proxy 之前去掉了 RSC、Next-Router-Prefetch
    // 这些请求头（node_modules/next/dist/server/web/adapter.js），proxy 里分不出两种请求。
    const response = await proxy(
      request("/articles?_rsc=abc123", { session: true }),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${ORIGIN}/login?error=sso_disabled&next=%2Farticles`,
    );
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

  it.each(["active", "unknown"] as const)(
    "账号状态是 %s 时访问公共页面照常放行",
    async (state) => {
      mocks.getAccountState.mockResolvedValue(state);

      const paths = ["/help/faq", "/help/search?q=x", "/", "/auth/callback"];
      for (const path of paths) {
        expectPassed(await proxy(request(path, { session: true })));
      }
      // 公共页面上带着会话的请求同样查一次账号状态
      expect(mocks.getAccountState).toHaveBeenCalledTimes(paths.length);
    },
  );

  it("账号启用、带着免登 cookie 时访问公共路径不会发起免登", async () => {
    mocks.getAccountState.mockResolvedValue("active");

    const response = await proxy(
      request("/help/faq", {
        session: true,
        headers: { cookie: "vibetide-session=sealed; xn_userInfo=external" },
      }),
    );

    expectPassed(response);
  });

  it.each([
    "/",
    "/help/faq",
    "/help/search?q=x",
    "/auth/callback",
  ])("没有会话、带着免登 cookie 访问公共路径 %s：原样放行，不发起免登，不查账号状态", async (path) => {
    const response = await proxy(
      request(path, { headers: { cookie: "xn_userInfo=external" } }),
    );

    expectPassed(response);
    expect(mocks.getAccountState).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("公共路径上 cookie 解不出会话时不查账号状态，也不跳转", async () => {
    mocks.unsealData.mockResolvedValue(null);

    expectPassed(await proxy(request("/help/faq", { session: true })));
    expect(mocks.getAccountState).not.toHaveBeenCalled();
  });

  describe("带着免登 cookie、没有会话时打开发起免登", () => {
    const sso = { headers: { cookie: "xn_userInfo=external" } };

    it.each([
      ["/login", `${ORIGIN}/auth/sso?next=%2Fhome`],
      ["/register?next=%2Farticles", `${ORIGIN}/auth/sso?next=%2Farticles`],
      ["/missions", `${ORIGIN}/auth/sso?next=%2Fmissions`],
    ])("访问 %s 时跳到 %s", async (path, location) => {
      const response = await proxy(request(path, sso));

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(location);
    });

    it.each([
      "/login?error=sso_disabled",
      "/login?error=sso_disabled&next=%2Fhome",
      "/login?error=sso_failed",
      "/login?error=anything_else",
      "/login?logged_out=1",
    ])("打开 %s 时停留在登录页", async (path) => {
      // 停用提示和免登失败提示都显示在登录页上，按“有没有 error 参数”判断，
      // 不逐个列举取值
      expectPassed(await proxy(request(path, sso)));
    });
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

  it.each(["/articles", "/admin/users"])(
    "没有会话的请求把 server action 提交到 %s：返回 401，并带上跳到登录页的头",
    async (path) => {
      // 停用账号的 cookie 被前一个响应删掉之后，这个人接着点按钮，到达的就是这种请求。
      // 返回 307 时浏览器把同一个 POST 重发到登录页，界面上是 Next 默认的错误页。
      const response = await proxy(
        request(path, {
          method: "POST",
          headers: { "next-action": "action-id", accept: "text/x-component" },
        }),
      );

      expect(response.status).toBe(401);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-action-redirect")).toBe(
        `/login?next=${encodeURIComponent(path)};replace`,
      );
      await expect(response.text()).resolves.toBe("");
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mocks.getAccountState).not.toHaveBeenCalled();
    },
  );

  it("没有会话的 POST 不带 Next-Action 头时仍然跳到登录页", async () => {
    const response = await proxy(request("/articles", { method: "POST" }));

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `${ORIGIN}/login?next=%2Farticles`,
    );
    expect(response.headers.get("x-action-redirect")).toBeNull();
  });

  it.each([
    "/login",
    "/register",
    "/",
    "/help/getting-started/login-register",
    "/auth/callback",
  ])(
    "没有会话的请求把 server action 提交到公共路径 %s：照常放行",
    async (path) => {
      // 登录、注册、帮助文档的反馈都允许没有登录的人提交
      const response = await proxy(
        request(path, {
          method: "POST",
          headers: { "next-action": "action-id", accept: "text/x-component" },
        }),
      );

      expectPassed(response);
      expect(mocks.getAccountState).not.toHaveBeenCalled();
    },
  );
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
