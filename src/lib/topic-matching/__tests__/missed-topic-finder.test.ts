import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});

// 引入 @/db schema 之前先让上面 vi.mock 的工厂执行：被测模块引入 @/db 时工厂才会运行
import {
  benchmarkAccounts,
  benchmarkPosts,
  missedTopics,
  myPosts,
  topicMatches,
} from "@/db/schema/topic-compare-v2";
import { computeFingerprint, detectMissedTopicsForOrg, normalizeTitle } from "../missed-topic-finder";
import { hoursAgo, ORG_ID, OTHER_ORG_ID } from "./labeled-dataset";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const SHENZHOU = "神舟二十号乘组圆满完成第三次出舱活动";

async function seedAccounts() {
  await current().seed(
    benchmarkAccounts,
    { id: "acc-preset", organizationId: null, isPreset: true, platform: "weibo", level: "central", handle: "cctv-news", name: "央视新闻" },
    { id: "acc-preset-2", organizationId: null, isPreset: true, platform: "wechat", level: "provincial", handle: "scdaily", name: "四川日报" },
    { id: "acc-own", organizationId: ORG_ID, platform: "douyin", level: "city", handle: "own", name: "本单位的对标号" },
    { id: "acc-other", organizationId: OTHER_ORG_ID, platform: "weibo", level: "city", handle: "other", name: "别家组织的对标号" },
    { id: "acc-off", organizationId: null, isPreset: true, platform: "weibo", level: "central", handle: "off", name: "停用的对标号", isEnabled: false },
  );
}

function seedPost(id: string, overrides: Record<string, unknown> = {}) {
  return current().seed(benchmarkPosts, {
    id,
    benchmarkAccountId: "acc-preset",
    title: `标题${id}`,
    sourceUrl: `https://example.com/${id}`,
    publishedAt: hoursAgo(6),
    ...overrides,
  });
}

function seedMyPost(id: string, title: string, organizationId: string = ORG_ID) {
  return current().seed(myPosts, { id, organizationId, title, publishedAt: hoursAgo(48) });
}

/** 登记一条正向匹配结果：这些对标稿件算本账号已经报道过 */
function seedMatch(...benchmarkPostIds: string[]) {
  return current().seed(topicMatches, {
    organizationId: ORG_ID,
    myPostId: "my-post-linked",
    benchmarkPostIds: benchmarkPostIds,
    matchCount: benchmarkPostIds.length,
  });
}

const rowOf = (title: string) =>
  current().rows(missedTopics).find((row) => row.contentFingerprint === computeFingerprint(ORG_ID, title));

beforeEach(() => {
  current().clear();
  return seedAccounts();
});

describe("normalizeTitle：标题规范化", () => {
  it("去掉空白（含全角空格）和中英文标点", () => {
    expect(normalizeTitle("神舟二十号乘组圆满完成第三次出舱活动！")).toBe(
      "神舟二十号乘组圆满完成第三次出舱活动",
    );
    expect(normalizeTitle("杭州　亚运会，场馆赛后 向公众开放.")).toBe(
      "杭州亚运会场馆赛后向公众开放",
    );
  });

  it("只取前 40 个字", () => {
    const title = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
    expect(normalizeTitle(title)).toBe(title.slice(0, 40));
  });

  it("中文引号当作标点去掉", () => {
    expect(normalizeTitle("“梅花”来袭：浙江沿海多条航线停航")).toBe("梅花来袭浙江沿海多条航线停航");
    expect(normalizeTitle("他说‘台风’来了")).toBe("他说台风来了");
  });
});

describe("computeFingerprint：标题指纹", () => {
  it("等于 md5(租户标识:规范化标题) 的前 24 位", () => {
    const digest = createHash("md5").update(`${ORG_ID}:${SHENZHOU}`).digest("hex");
    expect(computeFingerprint(ORG_ID, SHENZHOU)).toBe(digest.slice(0, 24));
    expect(computeFingerprint(ORG_ID, SHENZHOU)).toMatch(/^[0-9a-f]{24}$/);
  });

  it("同一租户下，只有空白和标点不同的标题指纹相同", () => {
    expect(computeFingerprint(ORG_ID, `${SHENZHOU}！`)).toBe(computeFingerprint(ORG_ID, SHENZHOU));
  });

  it("不同租户的同一标题指纹不同", () => {
    expect(computeFingerprint(ORG_ID, SHENZHOU)).not.toBe(computeFingerprint(OTHER_ORG_ID, SHENZHOU));
  });

  it("只有前 40 个字参与计算", () => {
    const head = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
    expect(head).toHaveLength(40);
    expect(computeFingerprint(ORG_ID, head + "第一次出舱")).toBe(computeFingerprint(ORG_ID, head + "第二次出舱"));
  });

  it("标题里的中文引号不影响指纹", () => {
    expect(computeFingerprint(ORG_ID, "“梅花”来袭：浙江沿海多条航线停航")).toBe(
      computeFingerprint(ORG_ID, "梅花来袭浙江沿海多条航线停航"),
    );
    expect(computeFingerprint(ORG_ID, "‘梅花’来袭")).toBe(computeFingerprint(ORG_ID, "梅花来袭"));
  });
});

describe("detectMissedTopicsForOrg：哪些对标稿件进入识别", () => {
  it("近 14 天内、平台预置或属于本组织、已启用的对标稿件", async () => {
    await seedPost("bp-preset");
    await seedPost("bp-own", { benchmarkAccountId: "acc-own" });
    await seedPost("bp-other-org", { benchmarkAccountId: "acc-other" });
    await seedPost("bp-disabled", { benchmarkAccountId: "acc-off" });
    await seedPost("bp-fifteen-days-ago", { publishedAt: hoursAgo(15 * 24) });
    await seedPost("bp-no-date", { publishedAt: null });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result).toEqual({ scanned: 2, created: 2, covered: 0 });
    expect(current().rows(missedTopics).map((row) => row.primaryBenchmarkPostId).sort()).toEqual([
      "bp-own",
      "bp-preset",
    ]);
  });

  it("时间范围可以调整", async () => {
    await seedPost("bp-preset");
    await seedPost("bp-fifteen-days-ago", { publishedAt: hoursAgo(15 * 24) });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID, sinceDays: 20 });

    expect(result.scanned).toBe(2);
  });

  it("已经被正向匹配关联的对标稿件不进入漏选题", async () => {
    await seedPost("bp-linked", { title: SHENZHOU });
    await seedPost("bp-not-linked", { title: "另一条没人报道的新闻" });
    await seedMatch("bp-linked");

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.scanned).toBe(2);
    expect(current().rows(missedTopics).map((row) => row.primaryBenchmarkPostId)).toEqual(["bp-not-linked"]);
  });
});

describe("detectMissedTopicsForOrg：按标题指纹归并", () => {
  it("多家对标账号报道同一话题只产生一条漏选题：最新的一篇是主帖，其余记为相关帖", async () => {
    const olderAt = hoursAgo(6);
    const newerAt = hoursAgo(5.5);
    await seedPost("bp-cctv", { title: SHENZHOU, publishedAt: olderAt });
    await seedPost("bp-scdaily", { benchmarkAccountId: "acc-preset-2", title: `${SHENZHOU}！`, publishedAt: newerAt });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.created).toBe(1);
    expect(rowOf(SHENZHOU)).toMatchObject({
      organizationId: ORG_ID,
      primaryBenchmarkPostId: "bp-scdaily",
      relatedBenchmarkPostIds: ["bp-cctv"],
      title: `${SHENZHOU}！`,
      contentFingerprint: computeFingerprint(ORG_ID, SHENZHOU),
      discoveredAt: newerAt,
    });
  });

  it("同一话题有三篇时，相关帖按发布时间从新到旧排列", async () => {
    await seedPost("bp-oldest", { title: SHENZHOU, publishedAt: hoursAgo(9) });
    await seedPost("bp-newest", { title: SHENZHOU, publishedAt: hoursAgo(3) });
    await seedPost("bp-middle", { title: ` ${SHENZHOU}，`, publishedAt: hoursAgo(6) });

    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(rowOf(SHENZHOU)).toMatchObject({
      primaryBenchmarkPostId: "bp-newest",
      relatedBenchmarkPostIds: ["bp-middle", "bp-oldest"],
    });
  });

  it("标题只差中文引号的两篇稿件归入同一条漏选题", async () => {
    await seedPost("bp-unquoted", { title: "梅花来袭：浙江沿海多条航线停航", publishedAt: hoursAgo(6) });
    await seedPost("bp-quoted", {
      benchmarkAccountId: "acc-preset-2",
      title: "“梅花”来袭：浙江沿海多条航线停航",
      publishedAt: hoursAgo(5.5),
    });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.created).toBe(1);
    expect(rowOf("梅花来袭：浙江沿海多条航线停航")).toMatchObject({
      primaryBenchmarkPostId: "bp-quoted",
      relatedBenchmarkPostIds: ["bp-unquoted"],
    });
  });

  it("标题不同的话题各自成条", async () => {
    await seedPost("bp-a", { title: SHENZHOU });
    await seedPost("bp-b", { title: "国产大飞机C919开通首条国际航线" });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.created).toBe(2);
    expect(current().rows(missedTopics)).toHaveLength(2);
  });

  it("话题一栏取主帖摘要的前 80 个字，没有摘要时为空", async () => {
    const summary = "摘".repeat(120);
    await seedPost("bp-with-summary", { title: SHENZHOU, summary });
    await seedPost("bp-without-summary", { title: "国产大飞机C919开通首条国际航线", summary: null });

    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(rowOf(SHENZHOU)?.topic).toBe("摘".repeat(80));
    expect(rowOf("国产大飞机C919开通首条国际航线")?.topic).toBeNull();
  });
});

describe("detectMissedTopicsForOrg：判断本账号是否已经报道过", () => {
  it("本账号稿件的原始标题包含主帖标题规范化后的前 10 个字：已覆盖，记下对应的稿件", async () => {
    await seedMyPost("my-1", `${SHENZHOU}！`);
    await seedPost("bp-1", { title: SHENZHOU });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(1);
    expect(rowOf(SHENZHOU)).toMatchObject({
      decision: "covered",
      matchedMyPostId: "my-1",
      matchedMyPostTitleSnapshot: `${SHENZHOU}！`,
    });
  });

  it("本账号稿件规范化后的前 10 个字与主帖的相同：已覆盖（原始标题里有空格也能对上）", async () => {
    await seedMyPost("my-1", "杭州 亚运会场馆赛后向公众开放");
    await seedPost("bp-1", { title: "杭州亚运会场馆赛后向公众开放" });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(1);
    expect(rowOf("杭州亚运会场馆赛后向公众开放")).toMatchObject({
      decision: "covered",
      matchedMyPostId: "my-1",
    });
  });

  it("本账号稿件和主帖的标题里都有中文引号，规范化后前 10 个字相同：已覆盖", async () => {
    await seedMyPost("my-1", "“梅花”来袭！浙江沿海多地停课");
    await seedPost("bp-1", { title: "‘梅花’来袭：浙江沿海多地停课" });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(1);
    expect(rowOf("梅花来袭浙江沿海多地停课")).toMatchObject({
      decision: "covered",
      matchedMyPostId: "my-1",
    });
  });

  it("前 9 个字相同、第 10 个字不同：不算覆盖", async () => {
    await seedMyPost("my-1", "神舟二十号乘组圆满");
    await seedPost("bp-1", { title: SHENZHOU });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(0);
    expect(rowOf(SHENZHOU)).toMatchObject({ decision: "suspected", matchedMyPostId: null, matchedMyPostTitleSnapshot: null });
  });

  it("对不上的记为疑似漏选题", async () => {
    await seedMyPost("my-1", "台风梅花登陆浙江沿海");
    await seedPost("bp-1", { title: SHENZHOU });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(0);
    expect(rowOf(SHENZHOU)).toMatchObject({ decision: "suspected", matchedMyPostId: null });
  });

  it("规范化后不足 4 个字的主帖一律记为疑似漏选题，即使本账号有同名稿件", async () => {
    await seedMyPost("my-flash", "快讯");
    await seedPost("bp-flash", { title: "快讯！" });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(0);
    expect(rowOf("快讯")).toMatchObject({ decision: "suspected", matchedMyPostId: null });
  });

  it("别的组织的同题稿件不会让本组织的对标稿件判为已覆盖", async () => {
    await seedMyPost("other-org-my-post", SHENZHOU, OTHER_ORG_ID);
    await seedPost("bp-1", { title: SHENZHOU });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result.covered).toBe(0);
    expect(rowOf(SHENZHOU)).toMatchObject({ decision: "suspected", matchedMyPostId: null });
  });
});

describe("detectMissedTopicsForOrg：热度分与写入", () => {
  it("热度分取主帖的阅读量和点赞量：min(100, 向下取整((阅读量 + 点赞量 × 10) / 1000))", async () => {
    await seedPost("bp-80", { title: "八十分的话题", views: 50000, likes: 3000 });
    await seedPost("bp-12", { title: "十二分的话题", views: 12000, likes: 80 });
    await seedPost("bp-0", { title: "零分的话题", views: 999, likes: 0 });
    await seedPost("bp-100", { title: "满分的话题", views: 999999, likes: 0 });
    await seedPost("bp-newer-low-heat", {
      title: SHENZHOU,
      views: 9,
      likes: 0,
      publishedAt: hoursAgo(4),
    });
    await seedPost("bp-older-high-heat", {
      title: `${SHENZHOU}！`,
      views: 45000,
      likes: 500,
      publishedAt: hoursAgo(6),
    });

    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(rowOf("八十分的话题")?.heatScore).toBe(80);
    expect(rowOf("十二分的话题")?.heatScore).toBe(12);
    expect(rowOf("零分的话题")?.heatScore).toBe(0);
    expect(rowOf("满分的话题")?.heatScore).toBe(100);
    // 归并后主帖是较新的 bp-newer-low-heat，热度按它的数据算
    expect(rowOf(SHENZHOU)).toMatchObject({ primaryBenchmarkPostId: "bp-newer-low-heat", heatScore: 0 });
  });

  it("重跑时来了更新的同题稿件：主帖换成最新的一篇，原来的主帖记为相关帖", async () => {
    await seedPost("bp-first", { title: SHENZHOU, publishedAt: hoursAgo(8) });
    await detectMissedTopicsForOrg({ orgId: ORG_ID });
    const [firstRow] = current().rows(missedTopics);
    expect(firstRow).toMatchObject({ primaryBenchmarkPostId: "bp-first", relatedBenchmarkPostIds: [] });

    await seedPost("bp-second", {
      benchmarkAccountId: "acc-preset-2",
      title: `${SHENZHOU}！`,
      publishedAt: hoursAgo(2),
    });
    await seedPost("bp-third", { benchmarkAccountId: "acc-preset-2", title: ` ${SHENZHOU}`, publishedAt: hoursAgo(1) });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result).toEqual({ scanned: 3, created: 1, covered: 0 });
    const rows = current().rows(missedTopics);
    expect(rows).toHaveLength(1);
    // 主帖和相关帖是同一次分组的全部成员：主帖不在相关帖里，三篇都被记录
    expect(rows[0]).toMatchObject({
      id: firstRow.id,
      primaryBenchmarkPostId: "bp-third",
      relatedBenchmarkPostIds: ["bp-second", "bp-first"],
    });
  });

  it("编辑确认并推送过的记录重跑后，结论、确认人、确认时间和推送状态都不变", async () => {
    const decidedAt = new Date("2026-12-18T03:00:00.000Z");
    const pushedAt = new Date("2026-12-18T04:00:00.000Z");
    await seedPost("bp-first", { title: SHENZHOU, publishedAt: hoursAgo(8) });
    await current().seed(missedTopics, {
      organizationId: ORG_ID,
      primaryBenchmarkPostId: "bp-first",
      title: SHENZHOU,
      contentFingerprint: computeFingerprint(ORG_ID, SHENZHOU),
      decision: "confirmed",
      confirmedBy: "editor-2",
      confirmedAt: decidedAt,
      pushStatus: "pushed",
      pushedAt,
    });
    await seedPost("bp-second", { title: `${SHENZHOU}！`, publishedAt: hoursAgo(2) });

    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(current().rows(missedTopics)[0]).toMatchObject({
      primaryBenchmarkPostId: "bp-second",
      relatedBenchmarkPostIds: ["bp-first"],
      decision: "confirmed",
      confirmedBy: "editor-2",
      confirmedAt: decidedAt,
      pushStatus: "pushed",
      pushedAt,
    });
  });

  it("重跑时主帖和相关帖按这一次的分组更新，不改动人工处置的结论", async () => {
    const fingerprint = computeFingerprint(ORG_ID, SHENZHOU);
    const decidedAt = new Date("2026-12-18T02:00:00.000Z");
    await seedPost("bp-first", { title: SHENZHOU, views: 3000, likes: 10, publishedAt: hoursAgo(8) });
    await current().seed(missedTopics, {
      organizationId: ORG_ID,
      primaryBenchmarkPostId: "bp-first",
      title: SHENZHOU,
      contentFingerprint: fingerprint,
      heatScore: 3,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      excludedReasonText: "与本账号定位不符",
      confirmedBy: "editor-1",
      confirmedAt: decidedAt,
    });
    // 之后另一家账号也报道了，而且阅读量更高
    await seedPost("bp-second", {
      benchmarkAccountId: "acc-preset-2",
      title: `${SHENZHOU}！`,
      views: 60000,
      likes: 2000,
      publishedAt: hoursAgo(2),
    });

    const before = Date.now();
    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    const rows = current().rows(missedTopics);
    expect(result).toEqual({ scanned: 2, created: 1, covered: 0 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: expect.any(String),
      // 主帖换成这次分组里最新的 bp-second，热度分也按它重新计算
      primaryBenchmarkPostId: "bp-second",
      // 标题不跟随主帖更新，仍是第一次识别时那一篇的标题
      title: SHENZHOU,
      heatScore: 80,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      excludedReasonText: "与本账号定位不符",
      confirmedBy: "editor-1",
      confirmedAt: decidedAt,
    });
    expect((rows[0].updatedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    // 原来的主帖记为相关帖；排除的原因、确认人、确认时间都没有被重跑改动
    expect(rows[0].relatedBenchmarkPostIds).toEqual(["bp-first"]);
  });

  it("返回扫描的对标稿件数、写入的漏选题数和判为已覆盖的数", async () => {
    await seedMyPost("my-1", SHENZHOU);
    await seedPost("bp-covered", { title: SHENZHOU });
    await seedPost("bp-suspected-1", { title: "第一条没报道的话题" });
    await seedPost("bp-suspected-2", { title: "第二条没报道的话题" });
    await seedPost("bp-suspected-3", {
      title: "第二条没报道的话题！",
      benchmarkAccountId: "acc-preset-2",
      publishedAt: hoursAgo(1),
    });

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result).toEqual({ scanned: 4, created: 3, covered: 1 });
    expect(current().rows(missedTopics).map((row) => row.decision).sort()).toEqual([
      "covered",
      "suspected",
      "suspected",
    ]);
  });
});
