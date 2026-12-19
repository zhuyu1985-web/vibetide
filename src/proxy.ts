import { NextResponse, type NextRequest } from "next/server";
import { unsealData } from "iron-session";
import type { SessionPayload } from "@/lib/auth";
import { absoluteUrl } from "@/lib/auth/request-origin";

const COOKIE_NAME = "vibetide-session";
const DEFAULT_TTL = 604800; // 7d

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

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const isAuthPage =
    pathname.startsWith("/login") || pathname.startsWith("/register");

  // 完全公共路径（不需要 user 信息）— 直接放行
  if (isPublic(pathname) && !isAuthPage) {
    return NextResponse.next();
  }

  const session = await readSession(request);
  const isAuthed = !!session?.id;

  if (isAuthed && isAuthPage) {
    return NextResponse.redirect(absoluteUrl(request, "/home"));
  }

  if (!isAuthed && hasSsoCookies(request) && shouldAttemptSso(pathname)) {
    // 刚退出，或者免登刚失败跳回登录页时，停留在登录页，不再发起免登。
    // 免登失败时 /auth/sso 会在 /login 上带 error 参数（见 src/app/auth/sso/route.ts）。
    // 这里按"有没有 error 参数"判断，不逐个列举取值：漏掉一个取值，浏览器就会在
    // /login 和 /auth/sso 之间来回跳转。
    if (
      pathname.startsWith("/login") &&
      (request.nextUrl.searchParams.has("error") ||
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
  // 排除 API（路由自带 requireAuth 鉴权；302 会破坏前端 fetch）与静态资源
  // pagefind: 帮助中心搜索 wasm/index 资源在 public/pagefind/* — proxy 拦截会重定向到 /login 让搜索 broken
  matcher: [
    "/((?!api|_next/static|_next/image|pagefind|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml)$).*)",
  ],
};
