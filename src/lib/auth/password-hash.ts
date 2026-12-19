/**
 * `user_profiles.password_hash` 有两种来源，由 `user_profiles.password_hash_algo` 区分：
 *
 * - `argon2id`：口令登录用的哈希，账号可以用口令登录。
 * - `sso`：账号只通过 CMC 免登进入。password_hash 写固定的哨兵值，任何口令都校验不过。
 *
 * 停用账号的约定不变：password_hash 为 NULL（见 `src/app/actions/admin.ts` 的
 * `deactivateUser`）。哨兵值不为空，所以免登账号不会被当成停用账号。
 */

export const ARGON2ID_ALGO = "argon2id";

export const SSO_ALGO = "sso";

/**
 * 免登账号写进 password_hash 的哨兵值。它不是 argon2 编码的哈希，
 * `verifyPassword` 对它始终返回 false。
 */
export const SSO_PASSWORD_HASH = "!sso-managed";

/** 账号是否启用。停用账号的 password_hash 为 NULL。 */
export function isAccountActive(profile: {
  passwordHash: string | null;
}): boolean {
  return Boolean(profile.passwordHash);
}

/**
 * 账号能用口令登录时，返回用来校验口令的 argon2id 哈希。
 * 停用账号和免登账号没有可用的口令，返回 null。
 * password_hash_algo 为 NULL 的历史行按列默认值 argon2id 处理，只拒绝明确标成其他算法的账号。
 */
export function getPasswordHashForLogin(profile: {
  passwordHash: string | null;
  passwordHashAlgo: string | null;
}): string | null {
  if (!isAccountActive(profile)) return null;

  const isPasswordHash =
    (profile.passwordHashAlgo ?? ARGON2ID_ALGO) === ARGON2ID_ALGO;
  return isPasswordHash ? profile.passwordHash : null;
}
