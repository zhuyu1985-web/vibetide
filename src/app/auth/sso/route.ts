import { NextRequest, NextResponse } from "next/server";
import { setSession } from "@/lib/auth/session";
import { absoluteUrl } from "@/lib/auth/request-origin";
import {
  findOrProvisionUserByPhone,
  resolveSsoIdentity,
  safeNextPath,
  SsoAccountDisabledError,
  SsoIdentityError,
} from "@/lib/auth/cmc-sso";

export async function GET(request: NextRequest) {
  const next = safeNextPath(request.nextUrl.searchParams.get("next"));

  try {
    const identity = await resolveSsoIdentity({
      xnUserInfo: request.cookies.get("xn_userInfo")?.value,
      loginCmcId: request.cookies.get("login_cmc_id")?.value,
      loginCmcTid: request.cookies.get("login_cmc_tid")?.value,
    });

    const session = await findOrProvisionUserByPhone(identity);
    await setSession(session);

    return NextResponse.redirect(absoluteUrl(request, next));
  } catch (err) {
    if (process.env.NODE_ENV === "development") {
      console.error(
        "[auth/sso]",
        err instanceof SsoIdentityError ? err.message : err,
      );
    }

    const loginUrl = absoluteUrl(request, "/login");
    // 账号已停用时带 sso_disabled，登录页据此显示具体原因；其余情况都按免登失败处理。
    loginUrl.searchParams.set(
      "error",
      err instanceof SsoAccountDisabledError ? "sso_disabled" : "sso_failed",
    );
    if (next !== "/home") {
      loginUrl.searchParams.set("next", next);
    }
    return NextResponse.redirect(loginUrl);
  }
}
