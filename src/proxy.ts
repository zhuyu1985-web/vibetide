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
// 和登录页上的文案相同。server action 被拒时放在响应正文里，给脚本没有运行的浏览器看
const ACCOUNT_DISABLED_MESSAGE = "该账号已停用，请联系管理员";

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
 * 给登录页的地址加上停用提示，必要时带上 next。
 * next 是这个人停用前所在的页面，免登进入后回到这一页。登录页、注册页不带 next，
 * 否则登录后会跳回登录页；首页登录后本来就去 /home；/auth/* 不带，否则免登进入后会再走一次免登。
 */
function setDisabledLoginParams(
  params: URLSearchParams,
  pathname: string,
  isAuthPage: boolean,
): void {
  params.set("error", ACCOUNT_DISABLED);
  if (!isAuthPage && pathname !== "/" && !pathname.startsWith("/auth")) {
    params.set("next", pathname);
  }
}

/**
 * 账号已停用，带着旧会话发来的请求从这里开始被拒绝，并让旧 cookie 过期。
 * 应用内的页面、公共页面（/、/help/*、/auth/*）、接口和 server action 都走这里。
 *
 * 页面请求（不是接口，GET 或 HEAD，不带 Next-Action 头）跳到登录页并带上提示。
 * server action 返回 401，操作不会执行，同时带上 x-action-redirect 头：浏览器里的 Next
 * 收到这个头会整页跳到给出的地址，这个人点按钮之后直接看到带提示的登录页
 * （node_modules/next/dist/client/components/router-reducer/reducers/server-action-reducer.js，
 * 2026-12-19 在 Next 16.1.6 的构建产物上用浏览器确认过）。不能用 HTTP 跳转：
 * 浏览器会把同一个 POST 重发到跳转目标，Next 在那里照常执行这个操作（同一天实测）。
 * 接口请求和其余请求只返回 401：接口请求拿到的应该是数据，不是登录页的 HTML。
 *
 * 每一种响应都让旧 cookie 过期。cookie 删掉之后，这个页面接着发出的请求就没有会话了，
 * 按“没有会话”的规则处理（见 proxy 函数里对 Next-Action 头的判断）。
 *
 * 提交到别的路径也拦得住：操作没有被打包进被提交的页面时（例如提交到 /x.txt），
 * Next 把请求转发到操作所在的页面，转发的那一次请求同样经过这里（2026-12-20 实测）。
 *
 * 停用提示要能看得到，还依赖 proxy 函数里的一个判断：登录页带着 error 参数时不再发起免登。
 * 否则带着免登 cookie 的人刚到登录页就又被带去 /auth/sso，看不到这条提示。
 */
function rejectInactiveSession(
  request: NextRequest,
  isAuthPage: boolean,
  isApiRequest: boolean,
): NextResponse {
  const { pathname, searchParams } = request.nextUrl;
  const isServerAction = request.headers.has("next-action");
  const isPageRequest =
    !isApiRequest &&
    (request.method === "GET" || request.method === "HEAD") &&
    !isServerAction;
  // 这个人已经停在带提示的登录页上
  const alreadyOnLoginPage =
    pathname.startsWith("/login") &&
    searchParams.get("error") === ACCOUNT_DISABLED;

  let response: NextResponse;
  if (isServerAction && !isApiRequest) {
    const params = new URLSearchParams();
    setDisabledLoginParams(params, pathname, isAuthPage);
    const headers = new Headers({
      // replace：登录页替换掉当前这一页，按返回键不会回到停用前的页面
      "x-action-redirect": `/login?${params};replace`,
    });
    // 页面脚本发出的调用带 Accept: text/x-component。浏览器端的 Next 只看 x-action-redirect 头，
    // 不读正文，所以正文留空：提交的路径不是操作所在的页面时，Next 会把请求转发到那个页面，
    // 转发的响应不是 RSC 就取消读取，正文有内容时服务端会记一条 “Error: aborted”
    // （2026-12-20 在 Next 16.1.6 的构建产物上实测）。
    // 不带这个 Accept 头的是没有页面脚本的表单提交，正文里放一句提示。
    const fromPageScript =
      request.headers.get("accept")?.includes("text/x-component") ?? false;
    if (fromPageScript) {
      response = new NextResponse(null, { status: 401, headers });
    } else {
      headers.set("Content-Type", "text/plain; charset=utf-8");
      response = new NextResponse(ACCOUNT_DISABLED_MESSAGE, {
        status: 401,
        headers,
      });
    }
  } else if (!isPageRequest) {
    response = NextResponse.json({ error: "未登录" }, { status: 401 });
  } else {
    // 已经在带提示的登录页上就不再跳转
    if (alreadyOnLoginPage) {
      response = NextResponse.next();
    } else {
      const url = absoluteUrl(request, "/login");
      setDisabledLoginParams(url.searchParams, pathname, isAuthPage);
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

  const session = await readSession(request);
  const isAuthed = !!session?.id;

  // cookie 有效但账号已停用（或者账号已经不存在）：旧会话失效。
  // 公共路径（/、/help/*、/auth/*）也要查：Next 按 id 查找 server action，不校验 POST 的路径，
  // 停用账号可以把操作提交到公共路径。公共路径上没有会话的请求不会查库，走到最后原样放行。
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

    // 没有会话的请求把 server action 提交到需要登录的页面时，返回 401 并带上让浏览器
    // 整页跳转的头，不返回 307。返回 307 时浏览器会把同一个 POST 重发到登录页，
    // Next 在登录页找不到这个操作，返回空对象，界面上是 Next 默认的错误页
    // （2026-12-20 在浏览器里看过）。停用账号的 cookie 被前一个请求删掉之后
    // （接口调用、链接预取都会删），这个人接着点按钮就是这种情况。
    if (request.headers.has("next-action")) {
      return new NextResponse(null, {
        status: 401,
        headers: {
          "x-action-redirect": `${url.pathname}${url.search};replace`,
        },
      });
    }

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
