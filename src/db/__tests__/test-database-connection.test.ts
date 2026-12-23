import { afterEach, describe, expect, it, vi } from "vitest";

// 连接模块（src/db/index.ts）在加载时就决定交给驱动的连接串，还会在加载时预热一次连接。
// 这里只替换系统的边界——postgres 驱动，记录它收到的连接串和收到的调用；其余模块都是真的。
const driver = vi.hoisted(() => {
  // postgres(url, options) 返回的客户端。预热时连接模块把它当作标签模板调用（client`SELECT 1`），
  // 并对返回值调用 .catch，所以返回值带一个空的 catch。
  const client = Object.assign(
    vi.fn((): { catch: () => void } => ({ catch: () => {} })),
    // drizzle 初始化时会往真实客户端的 options.parsers / options.serializers 里写类型解析器，假客户端也要有这两张表。
    { options: { parsers: {}, serializers: {} } },
  );
  const postgres = vi.fn(() => client);
  return { postgres, client };
});

const TEST_URL = "postgres://test-user@test-db.example:5432/vibetide_test";
const APP_URL = "postgres://app-user@app-db.example:5432/vibetide";

/**
 * 清掉模块缓存后重新加载连接模块。
 * 连接模块为了在 Next.js 热更新之间复用，把客户端挂在 globalThis 上，加载前要先清掉，否则不会重新创建。
 */
async function loadConnectionModule() {
  const g = globalThis as Record<string, unknown>;
  delete g.__db_client;
  delete g.__db_instance;
  delete g.__db_warmed;
  vi.resetModules();
  return import("@/db");
}

describe("数据库连接模块在测试进程里用哪个连接串", () => {
  afterEach(() => {
    vi.doUnmock("postgres");
    vi.unstubAllEnvs();
  });

  it("设置了 TEST_DATABASE_URL 时交给驱动的是它，不是 DATABASE_URL", async () => {
    vi.stubEnv("DATABASE_URL", APP_URL);
    vi.stubEnv("TEST_DATABASE_URL", TEST_URL);
    vi.doMock("postgres", () => ({ default: driver.postgres }));
    driver.postgres.mockClear();

    await loadConnectionModule();

    expect(driver.postgres).toHaveBeenCalledExactlyOnceWith(
      TEST_URL,
      expect.anything(),
    );
  });

  it("没有设置 TEST_DATABASE_URL 时不取 DATABASE_URL：交给驱动的是空串，也不发起预热查询", async () => {
    vi.stubEnv("DATABASE_URL", APP_URL);
    vi.stubEnv("TEST_DATABASE_URL", undefined);
    vi.doMock("postgres", () => ({ default: driver.postgres }));
    driver.postgres.mockClear();
    driver.client.mockClear();

    await loadConnectionModule();

    expect(driver.postgres).toHaveBeenCalledExactlyOnceWith(
      "",
      expect.anything(),
    );
    expect(driver.client).not.toHaveBeenCalled();
  });

  it("两个变量都没有设置时，用真实的驱动也能导入，导入时不抛出错误", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    vi.stubEnv("TEST_DATABASE_URL", undefined);
    vi.doUnmock("postgres");

    const mod = await loadConnectionModule();

    expect(mod.db).toBeDefined();
  });

  it("不是测试进程时照旧用 DATABASE_URL 并预热，不读 TEST_DATABASE_URL", async () => {
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("DATABASE_URL", APP_URL);
    vi.stubEnv("TEST_DATABASE_URL", TEST_URL);
    vi.doMock("postgres", () => ({ default: driver.postgres }));
    driver.postgres.mockClear();
    driver.client.mockClear();

    await loadConnectionModule();

    expect(driver.postgres).toHaveBeenCalledExactlyOnceWith(
      APP_URL,
      expect.anything(),
    );
    expect(driver.client).toHaveBeenCalledTimes(1);
  });
});
