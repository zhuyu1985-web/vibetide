import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { organizations, userProfiles } from "@/db/schema";
import type { SessionPayload } from "@/lib/auth/session";
import {
  isAccountActive,
  SSO_ALGO,
  SSO_PASSWORD_HASH,
} from "@/lib/auth/password-hash";
import {
  fetchCmcGroupUser,
} from "@/lib/auth/cmc-console-client";
import {
  hashPhone,
  isValidPhone,
  normalizePhone,
  preparePhoneForStorage,
} from "@/lib/phone-crypto";

export type SsoIdentity = {
  displayName: string;
  phone: string;
  source: "xn_userInfo" | "cmc_api";
};

export type SsoCookieInput = {
  xnUserInfo?: string | null;
  loginCmcId?: string | null;
  loginCmcTid?: string | null;
};

const XnUserInfoSchema = z.object({
  account: z.string().min(1),
  phone: z.string().min(1),
});

export class SsoIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsoIdentityError";
  }
}

/** 免登对应的账号已停用。路由按它给出比“免登失败”更具体的提示。 */
export class SsoAccountDisabledError extends SsoIdentityError {
  constructor(message: string) {
    super(message);
    this.name = "SsoAccountDisabledError";
  }
}

export function safeNextPath(next: string | null | undefined): string {
  if (!next) return "/home";
  const trimmed = next.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/home";
  }
  return trimmed;
}

export function parseXnUserInfo(raw: string | null | undefined): SsoIdentity {
  if (!raw?.trim()) {
    throw new SsoIdentityError("xn_userInfo 为空");
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    try {
      json = JSON.parse(decodeURIComponent(raw));
    } catch {
      throw new SsoIdentityError("xn_userInfo 不是有效 JSON");
    }
  }

  const parsed = XnUserInfoSchema.safeParse(json);
  if (!parsed.success) {
    throw new SsoIdentityError("xn_userInfo 缺少 account 或 phone");
  }

  const phone = normalizePhone(parsed.data.phone);
  if (!isValidPhone(phone)) {
    throw new SsoIdentityError("xn_userInfo.phone 不是有效手机号");
  }

  return {
    displayName: parsed.data.account.trim(),
    phone,
    source: "xn_userInfo",
  };
}

export async function resolveSsoIdentity(
  cookies: SsoCookieInput,
): Promise<SsoIdentity> {
  if (cookies.xnUserInfo?.trim()) {
    return parseXnUserInfo(cookies.xnUserInfo);
  }

  const loginCmcId = cookies.loginCmcId?.trim();
  const loginCmcTid = cookies.loginCmcTid?.trim();
  if (!loginCmcId || !loginCmcTid) {
    throw new SsoIdentityError("缺少 SSO 身份 cookie");
  }

  let userInfo;
  try {
    userInfo = await fetchCmcGroupUser(loginCmcId, loginCmcTid);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "CMC 用户信息获取失败";
    throw new SsoIdentityError(message);
  }

  const phone = normalizePhone(userInfo.user_mobile);
  if (!isValidPhone(phone)) {
    throw new SsoIdentityError("CMC user_mobile 不是有效手机号");
  }

  return {
    displayName: userInfo.login_name.trim(),
    phone,
    source: "cmc_api",
  };
}

async function getDefaultOrganizationId(): Promise<string> {
  const defaultOrg = await db.query.organizations.findFirst({
    orderBy: (o, { asc }) => [asc(o.createdAt)],
  });
  if (!defaultOrg) {
    throw new SsoIdentityError("系统未初始化默认组织，请联系管理员");
  }
  return defaultOrg.id;
}

async function findUserByPhoneHash(phoneHash: string) {
  return db.query.userProfiles.findFirst({
    where: eq(userProfiles.phoneHash, phoneHash),
  });
}

type ExistingUserProfile = NonNullable<
  Awaited<ReturnType<typeof findUserByPhoneHash>>
>;

/**
 * 已有账号能否免登进入。停用账号和没有关联组织的账号都拒绝，其余账号返回会话。
 */
function sessionForExistingUser(user: ExistingUserProfile): SessionPayload {
  if (!isAccountActive(user)) {
    throw new SsoAccountDisabledError("该账号已停用，请联系管理员");
  }
  if (!user.organizationId) {
    throw new SsoIdentityError("账号未关联组织，请联系管理员");
  }

  return {
    id: user.id,
    organizationId: user.organizationId,
    displayName: user.displayName,
    isSuperAdmin: user.isSuperAdmin,
  };
}

/** 已有账号免登进入：记录登录时间后返回会话。 */
async function loginExistingUser(
  user: ExistingUserProfile,
): Promise<SessionPayload> {
  const session = sessionForExistingUser(user);
  await db
    .update(userProfiles)
    .set({ lastLoginAt: new Date(), updatedAt: new Date() })
    .where(eq(userProfiles.id, user.id));

  return session;
}

/**
 * 按手机号查重哈希找到已有账号并进入；找不到时在默认组织里新建一个免登账号。
 * 已有账号停用（password_hash 为 NULL）或没有关联组织时抛错，不会新建账号。
 */
export async function findOrProvisionUserByPhone(
  identity: Pick<SsoIdentity, "displayName" | "phone">,
): Promise<SessionPayload> {
  const phoneHash = hashPhone(identity.phone);
  const existing = await findUserByPhoneHash(phoneHash);
  if (existing) {
    return loginExistingUser(existing);
  }

  const organizationId = await getDefaultOrganizationId();
  const userId = randomUUID();
  const storedPhone = preparePhoneForStorage(identity.phone);

  try {
    await db.insert(userProfiles).values({
      id: userId,
      organizationId,
      displayName: identity.displayName,
      email: null,
      phone: storedPhone.phone,
      phoneHash: storedPhone.phoneHash,
      // 免登账号没有口令：口令字段写哨兵值、算法标记为 sso，口令登录会被拒绝。
      passwordHash: SSO_PASSWORD_HASH,
      passwordHashAlgo: SSO_ALGO,
    });
  } catch {
    // 同一个手机号并发免登时，后到的插入会撞上 phone_hash 唯一约束，改用先建好的账号。
    const raced = await findUserByPhoneHash(phoneHash);
    if (raced) {
      return loginExistingUser(raced);
    }

    throw new SsoIdentityError("自动注册失败，请稍后重试");
  }

  return {
    id: userId,
    organizationId,
    displayName: identity.displayName,
    isSuperAdmin: false,
  };
}

export function hasSsoCookies(input: SsoCookieInput): boolean {
  if (input.xnUserInfo?.trim()) return true;
  return !!(input.loginCmcId?.trim() && input.loginCmcTid?.trim());
}

export function isCmcConsoleError(err: unknown): boolean {
  return err instanceof Error && err.name === "CmcConsoleError";
}
