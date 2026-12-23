import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";

import {
  migrateLegacySsoAccounts,
} from "../../../scripts/migration-sso-accounts-001";
import * as schema from "@/db/schema";
import { SSO_ALGO, SSO_PASSWORD_HASH } from "@/lib/auth/password-hash";

const LEGACY_CONDITION =
  '"user_profiles"."email" is null and "user_profiles"."phone_hash" is not null and "user_profiles"."password_hash" is not null and "user_profiles"."password_hash_algo" = $1';

/** select 按 id、display_name、created_at、last_login_at 的顺序取列 */
const SELECT_ROWS = [
  ["u1", "甲", "2026-06-01T00:00:00.000Z", null],
  ["u2", "乙", "2026-06-02T00:00:00.000Z", "2026-06-03T00:00:00.000Z"],
];

/**
 * 真实的 Drizzle 查询构造器 + 一个不连库的客户端：记下发给数据库的 SQL 和参数，
 * 按语句类型返回指定的行（postgres-js 给 Drizzle 的行是按列顺序排的数组）。
 */
function stubDb(rows: { select?: unknown[][]; update?: unknown[][] }) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe: (queryText: string, params: unknown[]) => ({
      values: async () => {
        const sql = queryText.replace(/\s+/g, " ").trim();
        calls.push({ sql, params });
        return sql.startsWith("update") ? (rows.update ?? []) : (rows.select ?? []);
      },
    }),
  };
  const db = drizzle(client as unknown as Sql, { schema });
  return { db, calls };
}

describe("存量免登账号转换脚本", () => {
  it("默认只列出账号，不写库", async () => {
    const log = vi.fn();
    const { db, calls } = stubDb({ select: SELECT_ROWS });

    const result = await migrateLegacySsoAccounts(db, { apply: false, log });

    expect(result).toEqual({ listed: 2, updated: 0, skipped: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      sql:
        'select "id", "display_name", "created_at", "last_login_at" from "user_profiles" ' +
        `where ${LEGACY_CONDITION} order by "user_profiles"."created_at" asc`,
      params: ["argon2id"],
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("[DRY-RUN] 有 2 个"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("u1"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("甲"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("u2"));
  });

  it("--apply 时一条更新语句改掉列出的账号：口令字段换成哨兵值、算法标成 sso", async () => {
    const { db, calls } = stubDb({
      select: SELECT_ROWS,
      update: [["u1"], ["u2"]],
    });

    const result = await migrateLegacySsoAccounts(db, { apply: true, log: () => {} });

    expect(result).toEqual({ listed: 2, updated: 2, skipped: 0 });
    expect(calls).toHaveLength(2);
    expect(calls[1].sql).toBe(
      'update "user_profiles" set "password_hash" = $1, "password_hash_algo" = $2, "updated_at" = $3 ' +
        'where "user_profiles"."email" is null and "user_profiles"."phone_hash" is not null ' +
        'and "user_profiles"."password_hash" is not null and "user_profiles"."password_hash_algo" = $4 ' +
        'returning "id"',
    );
    const params = calls[1].params;
    expect(params[0]).toBe(SSO_PASSWORD_HASH);
    expect(params[1]).toBe(SSO_ALGO);
    // updated_at 由 Drizzle 转成 ISO 字符串传给数据库
    expect(Date.now() - new Date(params[2] as string).getTime()).toBeLessThan(60_000);
    expect(params[3]).toBe("argon2id");
  });

  it("列出之后被改动过的账号不计入已更新", async () => {
    const log = vi.fn();
    const { db } = stubDb({ select: SELECT_ROWS, update: [["u1"]] });

    const result = await migrateLegacySsoAccounts(db, { apply: true, log });

    expect(result).toEqual({ listed: 2, updated: 1, skipped: 1 });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("[跳过] u2"));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("[跳过] u1"));
  });
});
