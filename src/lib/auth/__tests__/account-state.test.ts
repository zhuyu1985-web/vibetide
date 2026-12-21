import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  connect: vi.fn(),
  run: vi.fn(),
  cancel: vi.fn(),
}));

// 替身驱动：client`...` 调用 run(...)，返回的 promise 上带 cancel()
vi.mock("postgres", () => ({
  default: (url: string, options: Record<string, unknown>) => {
    db.connect(url, options);
    const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const promise = db.run(strings.join("?"), ...values);
      return Object.assign(promise, { cancel: db.cancel });
    };
    return sql;
  },
}));

const USER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER_ID = "99999999-8888-4777-8666-555555555555";
const THIRD_USER_ID = "77777777-6666-4555-8444-555555555555";
const globalWithClient = globalThis as unknown as {
  __accountStateClient?: unknown;
};

type Module = typeof import("@/lib/auth/account-state");

let warn: ReturnType<typeof vi.spyOn>;

async function loadModule(): Promise<Module> {
  vi.resetModules();
  return import("@/lib/auth/account-state");
}

/** 等已经排队的 promise 回调执行完，再推进假时钟 */
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

describe("getAccountState", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeEach(() => {
    vi.useFakeTimers();
    db.connect.mockReset();
    db.run.mockReset();
    db.cancel.mockReset();
    db.cancel.mockResolvedValue(undefined);
    delete globalWithClient.__accountStateClient;
    process.env.DATABASE_URL = "postgres://127.0.0.1:1/test";
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it.each([
    ["有口令哈希的账号", { hash: "argon2-hash" }],
    ["免登建立的账号（password_hash 是占位值）", { hash: "!placeholder" }],
  ])("查到 %s 时返回 active", async (_name, row) => {
    db.run.mockResolvedValue([row]);
    const { getAccountState } = await loadModule();

    await expect(getAccountState(USER_ID)).resolves.toBe("active");
    expect(warn).not.toHaveBeenCalled();
  });

  it("按主键只查 password_hash 一行", async () => {
    db.run.mockResolvedValue([{ hash: "argon2-hash" }]);
    const { getAccountState } = await loadModule();

    await getAccountState(USER_ID);

    expect(db.run).toHaveBeenCalledTimes(1);
    const [sql, parameter] = db.run.mock.calls[0] as [string, unknown];
    expect(sql).toMatch(/select password_hash as hash/);
    expect(sql).toMatch(/from public\.user_profiles/);
    expect(sql).toMatch(/where id = \?\s+limit 1/);
    expect(parameter).toBe(USER_ID);
  });

  // 这里写具体的数：要改连接数时改这一行，是有意改的。
  it("连接池最多开 5 条连接，不用 prepared statement", async () => {
    db.run.mockResolvedValue([{ hash: "argon2-hash" }]);
    const { getAccountState, ACCOUNT_STATE_TIMEOUT_MS } = await loadModule();

    await getAccountState(USER_ID);

    const options = db.connect.mock.calls[0]?.[1] ?? {};
    expect(options).toMatchObject({
      max: 5,
      prepare: false,
      connect_timeout: ACCOUNT_STATE_TIMEOUT_MS / 1000,
    });
  });

  it("口令哈希为空（账号已停用）时返回 inactive", async () => {
    db.run.mockResolvedValue([{ hash: null }]);
    const { getAccountState } = await loadModule();

    await expect(getAccountState(USER_ID)).resolves.toBe("inactive");
    expect(warn).not.toHaveBeenCalled();
  });

  it("账号行已经不存在时返回 inactive", async () => {
    db.run.mockResolvedValue([]);
    const { getAccountState } = await loadModule();

    await expect(getAccountState(USER_ID)).resolves.toBe("inactive");
  });

  it("每次调用都查一次库，不缓存上一次的结果", async () => {
    // 管理员在两次调用之间停用了这个账号，第二次调用要能反映出来
    db.run.mockResolvedValueOnce([{ hash: "argon2-hash" }]);
    db.run.mockResolvedValueOnce([{ hash: null }]);
    const { getAccountState } = await loadModule();

    await expect(getAccountState(USER_ID)).resolves.toBe("active");
    await expect(getAccountState(USER_ID)).resolves.toBe("inactive");
  });

  it("查询出错时返回 unknown，5 秒内不再查库，之后恢复查询", async () => {
    db.run.mockResolvedValue([{ hash: "argon2-hash" }]);
    db.run.mockRejectedValueOnce(
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    );
    const { getAccountState, ACCOUNT_STATE_PAUSE_MS } = await loadModule();

    await expect(getAccountState(USER_ID)).resolves.toBe("unknown");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("ECONNREFUSED");

    await tick(ACCOUNT_STATE_PAUSE_MS - 1);
    await expect(getAccountState(OTHER_USER_ID)).resolves.toBe("unknown");
    expect(db.run).toHaveBeenCalledTimes(1);

    await tick(1);
    await expect(getAccountState(OTHER_USER_ID)).resolves.toBe("active");
    expect(db.run).toHaveBeenCalledTimes(2);
  });

  it("查询超过 3 秒没有结果时返回 unknown，并取消这个查询", async () => {
    db.run.mockReturnValue(new Promise(() => {}));
    const { getAccountState, ACCOUNT_STATE_TIMEOUT_MS } = await loadModule();

    const pending = getAccountState(USER_ID);
    await tick(ACCOUNT_STATE_TIMEOUT_MS - 1);
    expect(db.cancel).not.toHaveBeenCalled();

    await tick(1);
    await expect(pending).resolves.toBe("unknown");
    expect(db.cancel).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("3 秒没有结果");
  });

  it("同时到达的查询一起超时，每个暂停期只记一条警告", async () => {
    db.run.mockReturnValue(new Promise(() => {}));
    const { getAccountState, ACCOUNT_STATE_TIMEOUT_MS } = await loadModule();

    const pending = [
      getAccountState(USER_ID),
      getAccountState(OTHER_USER_ID),
      getAccountState(THIRD_USER_ID),
    ];
    await tick(ACCOUNT_STATE_TIMEOUT_MS);

    await expect(Promise.all(pending)).resolves.toEqual([
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(db.cancel).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("同一账号同时到达的调用合并成一次查询", async () => {
    let finishQuery: ((rows: { hash: string }[]) => void) | undefined;
    db.run.mockReturnValue(
      new Promise((resolve) => {
        finishQuery = resolve;
      }),
    );
    const { getAccountState } = await loadModule();

    const first = getAccountState(USER_ID);
    const second = getAccountState(USER_ID);
    await tick();
    expect(db.run).toHaveBeenCalledTimes(1);

    finishQuery?.([{ hash: "argon2-hash" }]);
    await expect(first).resolves.toBe("active");
    await expect(second).resolves.toBe("active");

    // 查询结束后下一次调用重新查库
    db.run.mockResolvedValue([{ hash: null }]);
    await expect(getAccountState(USER_ID)).resolves.toBe("inactive");
    expect(db.run).toHaveBeenCalledTimes(2);
  });

  it("不同账号同时到达时各查各的", async () => {
    db.run.mockResolvedValue([{ hash: "argon2-hash" }]);
    const { getAccountState } = await loadModule();

    await expect(
      Promise.all([getAccountState(USER_ID), getAccountState(OTHER_USER_ID)]),
    ).resolves.toEqual(["active", "active"]);
    expect(db.run).toHaveBeenCalledTimes(2);
  });

  it.each(["", "not-a-uuid", "1' OR '1'='1"])(
    "id 不是 UUID（%s）时返回 inactive，不查库",
    async (userId) => {
      const { getAccountState } = await loadModule();

      await expect(getAccountState(userId)).resolves.toBe("inactive");
      expect(db.connect).not.toHaveBeenCalled();
      expect(db.run).not.toHaveBeenCalled();
    },
  );

  it("没有配置数据库连接地址时返回 unknown，不创建客户端", async () => {
    delete process.env.DATABASE_URL;
    const { getAccountState } = await loadModule();

    await expect(getAccountState(USER_ID)).resolves.toBe("unknown");
    expect(db.connect).not.toHaveBeenCalled();
    expect(db.run).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
