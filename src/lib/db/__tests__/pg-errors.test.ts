import { describe, it, expect } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import { PostgresError } from "postgres";
import { isUniqueViolation } from "../pg-errors";
import { missions } from "@/db/schema/missions";

/** 服务端返回的唯一约束错误，字段与 PostgreSQL 的错误包一致 */
type PostgresErrorFields = Record<string, string>;

// 驱动的构造函数接收整个错误包（见 postgres/src/errors.js），类型声明里只写了 message
const PostgresErrorOf = PostgresError as unknown as new (fields: PostgresErrorFields) => PostgresError;

function serverError(code: string, message: string, fields: Record<string, string> = {}) {
  return new PostgresErrorOf({
    severity_local: "ERROR",
    severity: "ERROR",
    code,
    message,
    ...fields,
  });
}

/**
 * 让真实的 Drizzle postgres-js 驱动执行一条插入，底层的 postgres 客户端在收到语句后
 * 直接抛出服务端错误。返回值就是业务代码在 await db.insert(...) 处拿到的错误。
 */
async function errorThrownByDrizzleInsert(cause: PostgresError): Promise<unknown> {
  const client = Object.assign(
    () => {
      throw cause;
    },
    {
      options: { parsers: {}, serializers: {} },
      unsafe: () => {
        throw cause;
      },
    },
  );
  const db = drizzle({ client: client as never });
  try {
    await db
      .insert(missions)
      .values({
        organizationId: "org1",
        title: "任务",
        scenario: "custom",
        userInstruction: "写一篇",
        leaderEmployeeId: "leader-1",
        status: "queued",
        sourceModule: "channel:dingtalk",
        sourceEntityId: "msg-1",
      })
      .returning({ id: missions.id });
  } catch (err) {
    return err;
  }
  throw new Error("预期这条插入抛出错误");
}

describe("isUniqueViolation", () => {
  it("Drizzle 0.45 包了一层的唯一约束错误能被认出来", async () => {
    const err = await errorThrownByDrizzleInsert(
      serverError(
        "23505",
        'duplicate key value violates unique constraint "missions_source_dedup_uidx"',
        {
          detail:
            'Key (organization_id, source_module, source_entity_id)=(org1, channel:dingtalk, msg-1) already exists.',
          schema_name: "public",
          table_name: "missions",
          constraint_name: "missions_source_dedup_uidx",
        },
      ),
    );

    // 业务代码拿到的错误：外层没有 code，SQLSTATE 在 cause 上
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^Failed query: /);
    expect("code" in (err as object)).toBe(false);
    expect(((err as { cause?: unknown }).cause as PostgresError).code).toBe("23505");

    expect(isUniqueViolation(err)).toBe(true);
  });

  it("同样包了一层的外键错误、连接错误不算唯一约束错误", async () => {
    const foreignKey = await errorThrownByDrizzleInsert(
      serverError("23503", 'insert or update on table "mission_tasks" violates foreign key constraint'),
    );
    const connectionRefused = await errorThrownByDrizzleInsert(
      new PostgresErrorOf({
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1:5432",
      }),
    );
    expect(isUniqueViolation(foreignKey)).toBe(false);
    expect(isUniqueViolation(connectionRefused)).toBe(false);
  });

  it("没有包一层的 postgres 错误、cause 链更长的错误也能认出来", () => {
    const raw = serverError("23505", "duplicate key value violates unique constraint");
    expect(isUniqueViolation(raw)).toBe(true);

    const wrappedTwice = new Error("启动失败", { cause: new Error("外层", { cause: raw }) });
    expect(isUniqueViolation(wrappedTwice)).toBe(true);
  });

  it("普通错误、非对象、循环引用的 cause 链都返回 false", () => {
    expect(isUniqueViolation(new Error("duplicate key value violates unique constraint"))).toBe(false);
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
    expect(isUniqueViolation({ code: "23505x" })).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);

    const first: { cause?: unknown } = {};
    const second = { cause: first };
    first.cause = second;
    expect(isUniqueViolation(first)).toBe(false);
  });
});
