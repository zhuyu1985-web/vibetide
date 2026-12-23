import { describe, it, expect, vi, beforeEach } from "vitest";
import { and, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { InMemoryDb } from "./in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("./in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});

// 显式引入 @/db，让上面 vi.mock 的工厂在这里就执行，mem.current 才会有值
import { db } from "@/db";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import {
  benchmarkAccounts,
  benchmarkPosts,
  myPosts,
  topicMatches,
} from "@/db/schema/topic-compare-v2";
import { missions } from "@/db/schema/missions";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const day = (offset: number) =>
  new Date(Date.UTC(2026, 11, 10, 8, 0, 0) + offset * 24 * 3600 * 1000);

type MissionInsert = typeof missions.$inferInsert;

const mission = (overrides: Partial<MissionInsert> & Pick<MissionInsert, "organizationId">): MissionInsert => ({
  title: "任务",
  scenario: "custom",
  userInstruction: "写一篇",
  leaderEmployeeId: "leader-1",
  status: "queued",
  ...overrides,
});

beforeEach(() => {
  current().clear();
});

describe("内存表替身：按 schema 里的唯一索引拦截", () => {
  it("第二行命中 missions_source_dedup_uidx 时，抛出的错误与真实驱动的形状一致", async () => {
    await current().seed(
      missions,
      mission({ organizationId: "org1", sourceModule: "channel:dingtalk", sourceEntityId: "msg-1" }),
    );

    let caught: unknown;
    try {
      await current()
        .db.insert(missions)
        .values(
          mission({
            organizationId: "org1",
            sourceModule: "channel:dingtalk",
            sourceEntityId: "msg-1",
          }),
        );
    } catch (err) {
      caught = err;
    }

    const error = caught as { message: string; code?: unknown; cause?: Record<string, unknown> };
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^Failed query: insert into "missions"/);
    // Drizzle 0.45 把数据库错误包在外层，SQLSTATE 只在 cause 上
    expect(error.code).toBeUndefined();
    expect(error.cause?.code).toBe("23505");
    expect(error.cause?.constraint_name).toBe("missions_source_dedup_uidx");
    expect(isUniqueViolation(caught)).toBe(true);
    expect(current().rows(missions)).toHaveLength(1);
  });

  it("索引带 where 条件：来源实体标识为空的行不参与约束", async () => {
    await current().seed(
      missions,
      mission({ organizationId: "org1", sourceModule: "channel:dingtalk" }),
      mission({ organizationId: "org1", sourceModule: "channel:dingtalk" }),
    );
    expect(current().rows(missions)).toHaveLength(2);
  });

  it("索引的三列里有一列不同就不算重复", async () => {
    await current().seed(
      missions,
      mission({ organizationId: "org1", sourceModule: "channel:dingtalk", sourceEntityId: "msg-1" }),
      mission({ organizationId: "org1", sourceModule: "channel:wechat_work", sourceEntityId: "msg-1" }),
      mission({ organizationId: "org2", sourceModule: "channel:dingtalk", sourceEntityId: "msg-1" }),
    );
    expect(current().rows(missions)).toHaveLength(3);
  });

  it("主键默认值自动生成，各行不相同", async () => {
    await current().seed(
      missions,
      mission({ organizationId: "org1", title: "一", userInstruction: "一" }),
      mission({ organizationId: "org1", title: "二", userInstruction: "二" }),
    );
    const ids = current().rows(missions).map((row) => row.id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(String(id)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("内存表替身：查询条件求值", () => {
  const account = (id: string, overrides: Record<string, unknown>) => ({
    id,
    platform: "douyin",
    level: "provincial",
    handle: `handle-${id}`,
    name: `账号${id}`,
    ...overrides,
  });
  const post = (id: string, accountId: string, overrides: Record<string, unknown>) => ({
    id,
    benchmarkAccountId: accountId,
    title: `标题${id}`,
    sourceUrl: `https://example.com/${accountId}/${id}`,
    ...overrides,
  });

  async function seedPosts() {
    await current().seed(
      benchmarkAccounts,
      account("preset", { organizationId: null, isPreset: true }),
      account("own", { organizationId: "org1", isPreset: false }),
      account("other", { organizationId: "org2", isPreset: false }),
      account("disabled", { organizationId: null, isEnabled: false }),
    );
    await current().seed(
      benchmarkPosts,
      post("a", "preset", { title: "台风梅花登陆浙江", publishedAt: day(0), summary: "摘要" }),
      post("b", "preset", { title: "带来强降雨", summary: "台风梅花影响浙江", publishedAt: day(1) }),
      post("c", "own", { title: "梅花开遍杭城", publishedAt: day(-2) }),
      post("d", "other", { title: "台风梅花", publishedAt: day(0) }),
      post("e", "preset", { title: "台风梅花", publishedAt: day(9) }),
      post("f", "preset", { title: "UNRELATED English Title", publishedAt: day(0) }),
      post("g", "disabled", { title: "台风梅花", publishedAt: day(0) }),
      post("h", "preset", { title: "台风梅花", publishedAt: null }),
      post("i", "preset", { title: "赏花去处", body: "正文提到梅花", publishedAt: day(2) }),
    );
  }

  it("多表查询：账号范围、启用状态、时间窗、ILIKE、按时间倒序、取前 N 条都按条件生效", async () => {
    await seedPosts();
    const rows = await db
      .select({
        id: benchmarkPosts.id,
        title: benchmarkPosts.title,
        accountName: benchmarkAccounts.name,
        accountOrgId: benchmarkAccounts.organizationId,
      })
      .from(benchmarkPosts)
      .innerJoin(benchmarkAccounts, eq(benchmarkPosts.benchmarkAccountId, benchmarkAccounts.id))
      .where(
        and(
          or(
            isNull(benchmarkAccounts.organizationId),
            eq(benchmarkAccounts.organizationId, "org1"),
          ),
          eq(benchmarkAccounts.isEnabled, true),
          gte(benchmarkPosts.publishedAt, day(-3)),
          lte(benchmarkPosts.publishedAt, day(3)),
          or(
            sql`${benchmarkPosts.title} ILIKE ${"%梅花%"}`,
            sql`${benchmarkPosts.summary} ILIKE ${"%梅花%"}`,
            sql`${benchmarkPosts.body} ILIKE ${"%梅花%"}`,
          ),
        ),
      )
      .orderBy(sql`${benchmarkPosts.publishedAt} desc`)
      .limit(3);

    // i 只在正文命中，b 只在摘要命中；d 属于别的组织，g 的账号停用，
    // e 超出时间窗，f 不含关键词，h 没有发布时间
    expect(rows.map((row) => row.id)).toEqual(["i", "b", "a"]);
    expect(rows[1].accountName).toBe("账号preset");
    expect(rows[2].accountOrgId).toBeNull();
  });

  it("ILIKE 不区分大小写，% 匹配任意长度，_ 只匹配一个字符，空值不命中", async () => {
    await seedPosts();
    const idsOf = async (condition: ReturnType<typeof sql>) =>
      (
        await db
          .select({ id: benchmarkPosts.id })
          .from(benchmarkPosts)
          .where(condition)
          .orderBy(sql`${benchmarkPosts.id} asc`)
          .limit(20)
      ).map((row) => row.id);

    expect(await idsOf(sql`${benchmarkPosts.title} ILIKE ${"%english%"}`)).toEqual(["f"]);
    expect(await idsOf(sql`${benchmarkPosts.title} ILIKE ${"unrelated _nglish title"}`)).toEqual(["f"]);
    expect(await idsOf(sql`${benchmarkPosts.title} ILIKE ${"unrelated __nglish title"}`)).toEqual([]);
    // 只有 a、b 有摘要，空值不匹配任何模式
    expect(await idsOf(sql`${benchmarkPosts.summary} ILIKE ${"%%"}`)).toEqual(["a", "b"]);
    expect(await idsOf(eq(benchmarkPosts.title, "台风梅花"))).toEqual(["d", "e", "g", "h"]);
    expect(await idsOf(eq(benchmarkPosts.title, "台风梅花，"))).toEqual([]);
  });

  it("时间窗的边界包含端点", async () => {
    await seedPosts();
    const rows = await db
      .select({ id: benchmarkPosts.id })
      .from(benchmarkPosts)
      .where(and(gte(benchmarkPosts.publishedAt, day(0)), lte(benchmarkPosts.publishedAt, day(0))))
      .limit(20);
    expect(rows.map((row) => row.id).sort()).toEqual(["a", "d", "f", "g"]);
  });
});

describe("内存表替身：写入与读取", () => {
  it("onConflictDoUpdate 更新已有行，不新增", async () => {
    await current().seed(
      myPosts,
      { organizationId: "org1", title: "我方稿件", publishedAt: day(0) },
      { organizationId: "org1", title: "另一篇", publishedAt: day(0) },
    );
    const [first, second] = current().rows(myPosts);

    const inserted = await db
      .insert(topicMatches)
      .values({
        organizationId: "org1",
        myPostId: first.id as string,
        benchmarkPostIds: ["b1"],
        matchCount: 1,
      })
      .returning({ id: topicMatches.id });
    const updated = await db
      .insert(topicMatches)
      .values({
        organizationId: "org1",
        myPostId: first.id as string,
        benchmarkPostIds: ["b1", "b2"],
        matchCount: 2,
      })
      .onConflictDoUpdate({
        target: topicMatches.myPostId,
        set: { benchmarkPostIds: ["b1", "b2"], matchCount: 2 },
      })
      .returning({ id: topicMatches.id });

    expect(updated[0].id).toBe(inserted[0].id);
    const matches = current().rows(topicMatches);
    expect(matches).toHaveLength(1);
    expect(matches[0].matchCount).toBe(2);

    await db.insert(topicMatches).values({
      organizationId: "org1",
      myPostId: second.id as string,
      benchmarkPostIds: [],
      matchCount: 0,
    });
    expect(current().rows(topicMatches)).toHaveLength(2);
  });

  it("onConflict 的 target 对不上任何唯一约束时报错", async () => {
    await current().seed(myPosts, { organizationId: "org1", title: "我方稿件" });
    await db.insert(topicMatches).values({
      organizationId: "org1",
      myPostId: current().rows(myPosts)[0].id as string,
      benchmarkPostIds: [],
      matchCount: 0,
    });
    expect(current().rows(topicMatches)).toHaveLength(1);
    let caught: unknown;
    try {
      await db
        .insert(topicMatches)
        .values({ organizationId: "org1", myPostId: "x", benchmarkPostIds: [], matchCount: 0 })
        .onConflictDoUpdate({ target: topicMatches.matchCount, set: { matchCount: 9 } });
    } catch (err) {
      caught = err;
    }
    expect((caught as { cause?: { code?: string; message?: string } }).cause).toMatchObject({
      code: "42P10",
      message: expect.stringContaining("no unique or exclusion constraint matching the ON CONFLICT"),
    });
  });

  it("groupBy 配合 count(*) 返回字符串，与 postgres-js 返回 bigint 的方式一致", async () => {
    await current().seed(
      myPosts,
      { organizationId: "org1", title: "一" },
      { organizationId: "org1", title: "二" },
      { organizationId: "org2", title: "三" },
    );
    const rows = await db
      .select({ uid: myPosts.organizationId, c: sql`count(*)` })
      .from(myPosts)
      .groupBy(myPosts.organizationId);
    expect(rows).toEqual([
      { uid: "org1", c: "2" },
      { uid: "org2", c: "1" },
    ]);
  });

  it("update 只改满足条件的行；findFirst 按条件、排序和字段清单返回", async () => {
    await current().seed(
      myPosts,
      { organizationId: "org1", title: "一", publishedAt: day(0) },
      { organizationId: "org1", title: "二", publishedAt: day(1) },
    );
    await db.update(myPosts).set({ title: "改过的" }).where(eq(myPosts.title, "二"));

    expect(current().rows(myPosts).map((row) => row.title)).toEqual(["一", "改过的"]);

    const first = await db.query.myPosts.findFirst({
      where: eq(myPosts.organizationId, "org1"),
      columns: { title: true },
    });
    expect(first).toEqual({ title: "一" });
    const latest = await db.query.myPosts.findFirst({
      where: eq(myPosts.organizationId, "org1"),
      orderBy: [sql`${myPosts.publishedAt} desc`],
    });
    expect(latest?.title).toBe("改过的");
    expect(await db.query.myPosts.findFirst({ where: eq(myPosts.id, "missing") })).toBeUndefined();
  });

  it("delete 只删满足条件的行，returning 返回删掉的行", async () => {
    await current().seed(
      myPosts,
      { id: "p-1", organizationId: "org1", title: "一", publishedAt: day(0) },
      { id: "p-2", organizationId: "org1", title: "二", publishedAt: day(1) },
      { id: "p-3", organizationId: "org2", title: "二", publishedAt: day(1) },
    );

    const removed = await db
      .delete(myPosts)
      .where(and(eq(myPosts.organizationId, "org1"), eq(myPosts.title, "二")))
      .returning({ id: myPosts.id, title: myPosts.title });

    expect(removed).toEqual([{ id: "p-2", title: "二" }]);
    expect(current().rows(myPosts).map((row) => row.id)).toEqual(["p-1", "p-3"]);
  });

  it("delete 没有符合条件的行时返回空数组；不带 where 时删掉全部行", async () => {
    await current().seed(
      myPosts,
      { id: "p-1", organizationId: "org1", title: "一" },
      { id: "p-2", organizationId: "org1", title: "二" },
    );

    const missed = await db.delete(myPosts).where(eq(myPosts.id, "missing")).returning({ id: myPosts.id });
    expect(missed).toEqual([]);
    expect(current().rows(myPosts)).toHaveLength(2);

    await db.delete(myPosts);
    expect(current().rows(myPosts)).toEqual([]);
  });
});
