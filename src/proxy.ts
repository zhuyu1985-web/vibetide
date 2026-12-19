import { NextResponse, type NextRequest } from "next/server";
import { unsealData } from "iron-session";
import type { SessionPayload } from "@/lib/auth";
import { getAccountState } from "@/lib/auth/account-state";
import { getHostCookieBaseOptions } from "@/lib/auth/cookie-options";
import { absoluteUrl } from "@/lib/auth/request-origin";

const COOKIE_NAME = "vibetide-session";
const DEFAULT_TTL = 604800; // 7d
// 登录页按这个 error 参数显示“该账号已停用”，取值要和 src/app/(auth)/login/page.tsx 一致
const ACCOUNT_DISABLED = "sso_disabled";

function hasSsoCookies(request: NextRequest): boolean {
  if (request.cookies.get("xn_userInfo")?.value) return true;
  return !!(
    request.cookies.get("login_cmc_id")?.value &&
    request.cookies.get("login_cmc_tid")?.value
  );
}

function shouldAttemptSso(pathname: string): boolean {
  return (
    !isPublic(pathname) ||
    pathname.startsWith("/login") ||
    pathname.startsWith("/register")
  );
}

function getSsoNextPath(request: NextRequest): string {
  const { pathname, searchParams } = request.nextUrl;
  if (pathname.startsWith("/login") || pathname.startsWith("/register")) {
    const next = searchParams.get("next");
    if (next?.startsWith("/") && !next.startsWith("//")) {
      return next;
    }
    return "/home";
  }
  return `${pathname}${request.nextUrl.search}`;
}

export function isPublic(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname.startsWith("/login") ||
    pathname.startsWith("/register") ||
    pathname.startsWith("/auth") ||
    pathname.startsWith("/help")
  );
}

async function readSession(
  request: NextRequest
): Promise<Partial<SessionPayload> | null> {
  const cookieValue = request.cookies.get(COOKIE_NAME)?.value;
  if (!cookieValue) return null;

  const password = process.env.AUTH_SESSION_SECRET;
  if (!password || password.length < 32) return null;

  try {
    const data = await unsealData<Partial<SessionPayload>>(cookieValue, {
      password,
      ttl: Number(process.env.AUTH_SESSION_TTL_SECONDS ?? DEFAULT_TTL),
    });
    return data && data.id ? data : null;
  } catch {
    return null;
  }
}

/**
 * 让浏览器删掉会话 cookie。
 * 浏览器按名称、域名、路径识别 cookie，Secure 不参与识别，所以一条就够。
 */
function expireSessionCookie(response: NextResponse): void {
  response.cookies.set(COOKIE_NAME, "", {
    ...getHostCookieBaseOptions(),
    httpOnly: true,
    maxAge: 0,
    expires: new Date(0),
  });
}

/**
 * 账号已停用，带着旧会话发来的请求从这里开始被拒绝，并让旧 cookie 过期。
 *
 * 页面请求（不是接口，GET 或 HEAD，不带 Next-Action 头）跳到登录页并带上提示。
 * 其余请求返回 401，不跳转。接口请求拿到的应该是数据，不是登录页的 HTML；
 * 对带 Next-Action 头的 POST 跳转也没有用，浏览器会把同一个 POST 重发到跳转目标，
 * Next 在那里照常执行这个操作（2026-12-19 在 Next 16.1.6 上实测）。
 */
function rejectInactiveSession(
  request: NextRequest,
  isAuthPage: boolean,
  isApiRequest: boolean,
): NextResponse {
  const { pathname, searchParams } = request.nextUrl;
  const isPageRequest =
    !isApiRequest &&
    (request.method === "GET" || request.method === "HEAD") &&
    !request.headers.has("next-action");

  let response: NextResponse;
  if (!isPageRequest) {
    response = NextResponse.json({ error: "未登录" }, { status: 401 });
  } else {
    // 浏览器如果没删掉 cookie，这个人已经停在带提示的登录页上，直接放行，不再跳转
    const alreadyOnLoginPage =
      pathname.startsWith("/login") &&
      searchParams.get("error") === ACCOUNT_DISABLED;

    if (alreadyOnLoginPage) {
      response = NextResponse.next();
    } else {
      const url = absoluteUrl(request, "/login");
      url.searchParams.set("error", ACCOUNT_DISABLED);
      // 从登录页、注册页来的请求不带 next，否则登录后会跳回登录页
      if (!isAuthPage) url.searchParams.set("next", pathname);
      response = NextResponse.redirect(url);
    }
  }

  expireSessionCookie(response);
  return response;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const isAuthPage =
    pathname.startsWith("/login") || pathname.startsWith("/register");
  const isApiRequest = pathname.startsWith("/api/");

  // 完全公共路径（不需要 user 信息）— 直接放行
  if (isPublic(pathname) && !isAuthPage) {
    return NextResponse.next();
  }

  const session = await readSession(request);
  const isAuthed = !!session?.id;

  // cookie 有效但账号已停用（或者账号已经不存在）：旧会话失效
  if (session?.id && (await getAccountState(session.id)) === "inactive") {
    return rejectInactiveSession(request, isAuthPage, isApiRequest);
  }

  // 接口请求只为上面这项检查经过这里，其余情况原样放行：不跳转，也不发起免登。
  // 外部服务的回调和前端的 fetch 都没有页面会话，跳转会让它们拿到登录页的 HTML。
  if (isApiRequest) {
    return NextResponse.next();
  }

  if (isAuthed && isAuthPage) {
    return NextResponse.redirect(absoluteUrl(request, "/home"));
  }

  if (!isAuthed && hasSsoCookies(request) && shouldAttemptSso(pathname)) {
    // 刚退出或 SSO 已失败时停留在登录页，避免立刻再次免登
    if (
      pathname.startsWith("/login") &&
      (request.nextUrl.searchParams.get("error") === "sso_failed" ||
        request.nextUrl.searchParams.get("logged_out") === "1")
    ) {
      return NextResponse.next();
    }

    const url = absoluteUrl(request, "/auth/sso");
    url.searchParams.set("next", getSsoNextPath(request));
    return NextResponse.redirect(url);
  }

  if (!isAuthed && !isPublic(pathname)) {
    const url = absoluteUrl(request, "/login");
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  // 排除静态资源。
  // pagefind: 帮助中心搜索 wasm/index 资源在 public/pagefind/* — proxy 拦截会重定向到 /login 让搜索 broken
  // /api/* 不排除：proxy 要在这里拦下已停用账号的请求。没有会话的接口请求原样放行，
  // 不会像页面那样被重定向（见 proxy 函数里对 /api/ 的判断）。
  matcher: [
    "/((?!_next/static|_next/image|pagefind|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml)$).*)",
  ],
};
