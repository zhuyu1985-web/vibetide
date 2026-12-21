import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  startFakePostgres,
  type FakePostgres,
  type FakeReply,
} from "./fake-postgres-server";

/**
 * 这组测试不替换 postgres 驱动，让它连到一个进程内的假 PostgreSQL 服务端，
 * 验证 account-state 模块和驱动之间的交互：发出什么 SQL、参数怎么传、结果怎么读、
 * 超时后怎么取消。数据库本身的行为（表结构、权限、真实数据）不在这组测试的范围内。
 */

const USER_ID = "11111111-2222-4333-8444-555555555555";
const globalWithClient = globalThis as unknown as {
  __accountStateClient?: unknown;
};

type Module = typeof import("@/lib/auth/account-state");

let server: FakePostgres | null = null;
let warn: ReturnType<typeof vi.spyOn>;
const originalDatabaseUrl = process.env.DATABASE_URL;

function connectModuleTo(port: number): Promise<Module> {
  process.env.DATABASE_URL = `postgres://postgres@127.0.0.1:${port}/test`;
  vi.resetModules();
  return import("@/lib/auth/account-state");
}

/** 起一个假服务端，再让模块指向它 */
async function loadModuleWith(script: FakeReply[]): Promise<Module> {
  server = await startFakePostgres(script);
  return connectModuleTo(server.port);
}

describe("getAccountState 对着真实的 postgres 驱动", () => {
  beforeEach(() => {
    delete globalWithClient.__accountStateClient;
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    await server?.close();
    server = null;
    warn.mockRestore();
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("按主键发出查询，参数是 cookie 里的账号 id，并从返回的行里读出口令哈希", async () => {
    const { getAccountState } = await loadModuleWith([
      { kind: "rows", hashes: ["argon2-hash"] },
      { kind: "rows", hashes: ["!placeholder"] },
    ]);

    await expect(getAccountState(USER_ID)).resolves.toBe("active");
    await expect(getAccountState(USER_ID)).resolves.toBe("active");

    expect(server?.queries).toHaveLength(2);
    expect(server?.queries[0]?.sql.replace(/\s+/g, " ").trim()).toBe(
      "select password_hash as hash from public.user_profiles where id = $1 limit 1",
    );
    expect(server?.queries[0]?.params).toEqual([USER_ID]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("返回的 hash 是 NULL（账号已停用）时得到 inactive", async () => {
    const { getAccountState } = await loadModuleWith([
      { kind: "rows", hashes: [null] },
    ]);

    await expect(getAccountState(USER_ID)).resolves.toBe("inactive");
  });

  it("一行都没有（账号已不存在）时得到 inactive", async () => {
    const { getAccountState } = await loadModuleWith([{ kind: "rows", hashes: [] }]);

    await expect(getAccountState(USER_ID)).resolves.toBe("inactive");
  });

  it("数据库返回错误时得到 unknown，日志里带错误码，5 秒内不再发查询", async () => {
    const { getAccountState } = await loadModuleWith([
      { kind: "error", code: "57P01" },
    ]);

    await expect(getAccountState(USER_ID)).resolves.toBe("unknown");
    await expect(getAccountState(USER_ID)).resolves.toBe("unknown");

    expect(server?.queries).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("57P01");
  });

  it("连不上数据库时不用等到超时就得到 unknown", async () => {
    const opened = await startFakePostgres([]);
    const port = opened.port;
    await opened.close();

    const startedAt = Date.now();
    const { getAccountState, ACCOUNT_STATE_TIMEOUT_MS } = await connectModuleTo(port);

    await expect(getAccountState(USER_ID)).resolves.toBe("unknown");
    expect(Date.now() - startedAt).toBeLessThan(ACCOUNT_STATE_TIMEOUT_MS);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("一个账号的查询卡住时，另一个账号的查询不用等它", async () => {
    // 第一个到达服务端的查询不回复，第二个返回一行
    const { getAccountState } = await loadModuleWith([
      { kind: "hang" },
      { kind: "rows", hashes: ["argon2-hash"] },
    ]);
    const STUCK_USER_ID = "22222222-2222-4333-8444-555555555555";

    const stuck = getAccountState(STUCK_USER_ID);
    // 等卡住的查询到了服务端，再发另一个账号的查询
    await waitFor(() => server?.queries.length === 1);

    // 只有一条连接时，这个查询要等卡住的那个超时，接近 3 秒才返回
    const startedAt = Date.now();
    await expect(getAccountState(USER_ID)).resolves.toBe("active");
    expect(Date.now() - startedAt).toBeLessThan(1_000);

    await expect(stuck).resolves.toBe("unknown");
    // 取消请求要等驱动另开一条连接才到得了服务端
    await waitFor(() => server?.cancelRequests() === 1);
  });

  it("查询一直不返回时，3 秒后得到 unknown，并向数据库发出取消请求", async () => {
    const { getAccountState, ACCOUNT_STATE_TIMEOUT_MS } = await loadModuleWith([
      { kind: "hang" },
    ]);

    const startedAt = Date.now();
    await expect(getAccountState(USER_ID)).resolves.toBe("unknown");
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeGreaterThanOrEqual(ACCOUNT_STATE_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(ACCOUNT_STATE_TIMEOUT_MS + 2000);

    // 取消请求要等驱动另开一条连接才到得了服务端
    await waitFor(() => server?.cancelRequests() === 1);
    // 服务端收到取消请求后让卡住的查询以错误结束，等驱动处理完这个结果
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

/** 反复检查，直到条件成立；超过 timeoutMs 就抛错 */
async function waitFor(
  condition: () => boolean | undefined,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("等待条件成立超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
