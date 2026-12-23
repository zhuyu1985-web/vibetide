// migration-sso-accounts-001.ts
//
// 把改动之前由免登建立的账号改成"只由免登管理"：
// password_hash 换成哨兵值，password_hash_algo 标成 sso。
//
// 背景：免登（/auth/sso）以前给新建账号写的是默认口令的 argon2id 哈希，默认口令写在源码里，
// 知道手机号的人可以用它登录这些账号。代码已改成新建的免登账号没有口令，这个脚本处理
// 改动之前建好的账号。转换后这些账号只能通过免登进入，用口令登录返回"账号或密码错误"。
//
// 会改哪些账号（同时满足）：
//   - email 为空：只有免登建号不写邮箱，管理员建号和自助注册都要求邮箱
//   - phone_hash 不为空：免登建号一定写手机号的查重哈希
//   - password_hash 不为空，并且口令登录会拿它当口令哈希校验（账号启用中，口令字段还是哈希）：
//     password_hash_algo 是 argon2id，或者是空。算法列为空的行按列默认值 argon2id 处理，
//     和口令登录取哈希的 getPasswordHashForLogin（src/lib/auth/password-hash.ts）相同
// 没有邮箱的账号没有别的途径设置口令（src/db/set-initial-password.ts 按邮箱查找账号），
// 所以这些账号的口令字段只可能是默认口令的哈希。
//
// 幂等：转换过的账号 password_hash_algo 是 sso，不再满足条件，重复跑显示 0 个。
// 更新语句用同一组条件：列出之后被改动过、不再满足条件的账号不会被覆盖。
//
// Usage:
//   npx tsx scripts/migration-sso-accounts-001.ts            # 只列出会改哪些账号，不写库
//   npx tsx scripts/migration-sso-accounts-001.ts --apply    # 执行更新

import path from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "dotenv";
import { asc, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";
import {
  ARGON2ID_ALGO,
  SSO_ALGO,
  SSO_PASSWORD_HASH,
} from "@/lib/auth/password-hash";

// Load env manually for standalone script (.env.local takes priority)
config({ path: ".env.local" });
config();

function createDb(client: postgres.Sql) {
  return drizzle(client, { schema });
}

type Db = Pick<ReturnType<typeof createDb>, "select" | "update">;

/**
 * 还需要转换的存量免登账号，条件见文件开头。
 * 算法列为空的行按 argon2id 处理：口令登录对这样的行会校验 password_hash，
 * 转换条件要和 getPasswordHashForLogin 的判断一致，否则这些账号转换之后仍然能用口令登录。
 */
export const LEGACY_SSO_ACCOUNTS: SQL = sql`
  ${schema.userProfiles.email} is null
  and ${schema.userProfiles.phoneHash} is not null
  and ${schema.userProfiles.passwordHash} is not null
  and coalesce(${schema.userProfiles.passwordHashAlgo}, ${ARGON2ID_ALGO}) = ${ARGON2ID_ALGO}
`;

export type SsoAccountMigrationResult = {
  /** 列出的待转换账号数 */
  listed: number;
  /** 已改成只由免登管理的账号数 */
  updated: number;
  /** 列出之后被改动过、这次没有覆盖的账号数 */
  skipped: number;
};

export type SsoAccountMigrationOptions = {
  /** false 时只列出账号，不写库 */
  apply: boolean;
  log?: (line: string) => void;
};

function formatTime(value: Date | null): string {
  if (!value) return "-";
  return value.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
}

export async function migrateLegacySsoAccounts(
  db: Db,
  { apply, log = console.log }: SsoAccountMigrationOptions,
): Promise<SsoAccountMigrationResult> {
  const candidates = await db
    .select({
      id: schema.userProfiles.id,
      displayName: schema.userProfiles.displayName,
      createdAt: schema.userProfiles.createdAt,
      lastLoginAt: schema.userProfiles.lastLoginAt,
    })
    .from(schema.userProfiles)
    .where(LEGACY_SSO_ACCOUNTS)
    .orderBy(asc(schema.userProfiles.createdAt));

  log(
    `${apply ? "[APPLY]" : "[DRY-RUN]"} 有 ${candidates.length} 个存量免登账号需要改成只由免登管理`,
  );
  for (const row of candidates) {
    log(
      `  ${row.id}  ${row.displayName}  创建于 ${formatTime(row.createdAt)}  最近登录 ${formatTime(row.lastLoginAt)}`,
    );
  }

  if (!apply) {
    log("\n(dry-run，未写库。确认无误后加 --apply 执行)");
    return { listed: candidates.length, updated: 0, skipped: 0 };
  }

  const changed = await db
    .update(schema.userProfiles)
    .set({
      passwordHash: SSO_PASSWORD_HASH,
      passwordHashAlgo: SSO_ALGO,
      updatedAt: new Date(),
    })
    .where(LEGACY_SSO_ACCOUNTS)
    .returning({ id: schema.userProfiles.id });

  const result = {
    listed: candidates.length,
    updated: changed.length,
    skipped: candidates.length - changed.length,
  };

  if (result.skipped > 0) {
    const changedIds = new Set(changed.map((row) => row.id));
    for (const row of candidates) {
      if (!changedIds.has(row.id)) {
        log(`  [跳过] ${row.id}：列出之后账号被改动过，这次不覆盖`);
      }
    }
  }
  log(
    `\nAPPLIED: ${result.updated} 个账号已改成只由免登管理，${result.skipped} 个跳过`,
  );
  return result;
}

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      "缺少 DATABASE_URL：写进 .env.local，或在命令前带上这个环境变量",
    );
  }

  const client = postgres(process.env.DATABASE_URL, { prepare: false });
  try {
    await migrateLegacySsoAccounts(createDb(client), {
      apply: process.argv.includes("--apply"),
    });
  } finally {
    await client.end();
  }
}

// 作为脚本直接运行时才执行；被测试导入时不执行。
const entryScript = process.argv[1];
const isEntryPoint =
  !!entryScript &&
  import.meta.url === pathToFileURL(path.resolve(entryScript)).href;

if (isEntryPoint) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
