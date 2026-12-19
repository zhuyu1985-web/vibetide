/**
 * 账号是否启用。
 *
 * 停用账号的做法是把 password_hash 置空，所以哈希为空就是停用。
 * 通过 CMC 免登建立的账号没有口令，password_hash 里存的是一个固定的占位值，同样算启用。
 */
export function isAccountActive(profile: {
  passwordHash: string | null;
}): boolean {
  return Boolean(profile.passwordHash);
}
