import { describe, it, expect, vi, beforeEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});

// 显式引入 @/db，让上面 vi.mock 的工厂在这里就执行
import { db } from "@/db";
import { benchmarkAccounts, benchmarkPosts } from "@/db/schema/topic-compare-v2";
import { extractKeywords, recallCandidates } from "../keyword-recall";
import { hoursAgo, ORG_ID, OTHER_ORG_ID } from "./labeled-dataset";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const BASE = new Date("2026-12-19T08:00:00.000Z");

async function seedAccount(id: string, overrides: Record<string, unknown> = {}) {
  await current().seed(benchmarkAccounts, {
    id,
    platform: "weibo",
    level: "central",
    handle: `handle-${id}`,
    name: `账号${id}`,
    ...overrides,
  });
}

async function seedPost(id: string, accountId: string, overrides: Record<string, unknown> = {}) {
  await current().seed(benchmarkPosts, {
    id,
    benchmarkAccountId: accountId,
    title: `标题${id}`,
    sourceUrl: `https://example.com/${accountId}/${id}`,
    ...overrides,
  });
}

beforeEach(() => {
  current().clear();
});

describe("extractKeywords：从本账号稿件标题提取检索词", () => {
  it("按标点切分，保留长度不小于 2 的词", () => {
    expect(extractKeywords("台风来了！杭州，亚运会。")).toEqual(["台风来了", "杭州", "亚运会"]);
  });

  it("长度不小于 4 的词再取前 4 个字，不小于 6 个的再取前 6 个字", () => {
    expect(extractKeywords("神舟二十号乘组圆满完成出舱任务")).toEqual([
      "神舟二十号乘组圆满完成出舱任务",
      "神舟二十",
      "神舟二十号乘",
    ]);
  });

  it("整词排在前面，前缀排在后面；重复的只留一个", () => {
    expect(extractKeywords("台风梅花登陆浙江沿海 多地停课")).toEqual([
      "台风梅花登陆浙江沿海",
      "多地停课",
      "台风梅花",
      "台风梅花登陆",
    ]);
  });

  it("单字词被丢弃；全是单字时返回空", () => {
    expect(extractKeywords("快 讯")).toEqual([]);
    expect(extractKeywords("AI 芯片")).toEqual(["AI", "芯片"]);
  });

  it("去重后最多取前 8 个", () => {
    const title = "甲一 乙二 丙三 丁四 戊五 己六 庚七 辛八 壬九 癸十";
    expect(extractKeywords(title)).toEqual(["甲一", "乙二", "丙三", "丁四", "戊五", "己六", "庚七", "辛八"]);
  });

  it("空标题返回空", () => {
    expect(extractKeywords("")).toEqual([]);
  });

  it("中文引号当作标点：引号去掉后，两侧的字分开成词", () => {
    expect(extractKeywords("“梅花”来袭：浙江沿海多条航线停航")).toEqual([
      "梅花",
      "来袭",
      "浙江沿海多条航线停航",
      "浙江沿海",
      "浙江沿海多条",
    ]);
    expect(extractKeywords("‘梅花’来袭 多地停课")).toEqual(["梅花", "来袭", "多地停课"]);
    expect(extractKeywords("他说‘台风’来了")).toEqual(["他说", "台风", "来了"]);
  });
});

describe("recallCandidates：在对标稿件里召回候选", () => {
  const typhoon = "台风梅花登陆浙江沿海 多地停课";

  async function seedTyphoonPosts() {
    await seedAccount("acc-preset");
    await seedPost("bp-title", "acc-preset", { title: "台风梅花登陆浙江 多地停课", publishedAt: hoursAgo(1, BASE.getTime()) });
    await seedPost("bp-summary", "acc-preset", { title: "台风来了", summary: "台风梅花登陆后，浙江多地停课", publishedAt: hoursAgo(1, BASE.getTime()) });
    await seedPost("bp-body", "acc-preset", { title: "浙江天气", body: "受台风影响，多地停课一天。", publishedAt: hoursAgo(1, BASE.getTime()) });
    await seedPost("bp-unrelated", "acc-preset", { title: "“梅花”来袭：浙江沿海多条航线停航", publishedAt: hoursAgo(1, BASE.getTime()) });
  }

  it("标题、摘要、正文任一字段包含任一检索词就命中；都不包含的不召回", async () => {
    await seedTyphoonPosts();

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    expect(rows.map((row) => row.id).sort()).toEqual(["bp-body", "bp-summary", "bp-title"]);
  });

  it("返回候选的标识、标题、摘要和来源账号，供模型判定", async () => {
    await seedAccount("acc-preset", { platform: "wechat", level: "provincial", name: "四川日报", handle: "scdaily" });
    await seedPost("bp-title", "acc-preset", { title: "台风梅花登陆浙江", summary: "摘要", topic: "台风", publishedAt: hoursAgo(1, BASE.getTime()) });

    const [row] = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    expect(row).toMatchObject({
      id: "bp-title",
      title: "台风梅花登陆浙江",
      summary: "摘要",
      topic: "台风",
      sourceUrl: "https://example.com/acc-preset/bp-title",
      accountId: "acc-preset",
      accountName: "四川日报",
      accountHandle: "scdaily",
      accountLevel: "provincial",
      accountPlatform: "wechat",
    });
    expect(row.publishedAt?.getTime()).toBe(hoursAgo(1, BASE.getTime()).getTime());
  });

  it("发布时间限定在本账号稿件前后 72 小时之内，端点包含在内", async () => {
    await seedAccount("acc-preset");
    const t = BASE.getTime();
    await seedPost("bp-outside-before", "acc-preset", { title: "台风梅花逼近", publishedAt: hoursAgo(73, t) });
    await seedPost("bp-edge-before", "acc-preset", { title: "台风梅花生成", publishedAt: new Date(t - 72 * 3_600_000) });
    await seedPost("bp-inside", "acc-preset", { title: "台风梅花登陆", publishedAt: hoursAgo(2, t) });
    await seedPost("bp-edge-after", "acc-preset", { title: "台风梅花离境", publishedAt: new Date(t + 72 * 3_600_000) });
    await seedPost("bp-outside-after", "acc-preset", { title: "台风梅花复盘", publishedAt: new Date(t + 72 * 3_600_000 + 60_000) });

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    // 73 小时前、72 小时零 1 分钟之后的都不在窗内
    expect(rows.map((row) => row.id).sort()).toEqual(["bp-edge-after", "bp-edge-before", "bp-inside"]);
  });

  it("没有发布时间的对标稿件不落在时间窗内", async () => {
    await seedAccount("acc-preset");
    await seedPost("bp-no-date", "acc-preset", { title: "台风梅花登陆", publishedAt: null });

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    expect(rows).toEqual([]);
  });

  it("时间窗可以调整：扩展漏选题时用 96 小时", async () => {
    await seedAccount("acc-preset");
    await seedPost("bp-80h", "acc-preset", { title: "台风梅花外围影响", publishedAt: hoursAgo(80, BASE.getTime()) });

    const narrow = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });
    const wide = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE, timeWindowHours: 96 });

    expect(narrow).toEqual([]);
    expect(wide.map((row) => row.id)).toEqual(["bp-80h"]);
  });

  it("本账号稿件没有发布时间时，以当前时间为基准计算时间窗", async () => {
    await seedAccount("acc-preset");
    await seedPost("bp-now", "acc-preset", { title: "台风梅花最新消息", publishedAt: new Date() });
    await seedPost("bp-ten-days-ago", "acc-preset", { title: "台风梅花十天前", publishedAt: hoursAgo(240) });

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: null });

    expect(rows.map((row) => row.id)).toEqual(["bp-now"]);
  });

  it("对标账号是平台预置的或属于本组织的；其他组织的不召回", async () => {
    await seedAccount("acc-preset", { organizationId: null });
    await seedAccount("acc-own", { organizationId: ORG_ID });
    await seedAccount("acc-other", { organizationId: OTHER_ORG_ID });
    for (const account of ["acc-preset", "acc-own", "acc-other"]) {
      await seedPost(`bp-${account}`, account, { title: "台风梅花登陆", publishedAt: BASE });
    }

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    expect(rows.map((row) => row.id).sort()).toEqual(["bp-acc-own", "bp-acc-preset"]);
  });

  it("停用的对标账号不召回", async () => {
    await seedAccount("acc-on", { isEnabled: true });
    await seedAccount("acc-off", { isEnabled: false });
    await seedPost("bp-on", "acc-on", { title: "台风梅花登陆", publishedAt: BASE });
    await seedPost("bp-off", "acc-off", { title: "台风梅花登陆", publishedAt: BASE });

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    expect(rows.map((row) => row.id)).toEqual(["bp-on"]);
  });

  it("按发布时间从新到旧排列，默认取前 30 条", async () => {
    await seedAccount("acc-preset");
    await Promise.all(
      Array.from({ length: 35 }, (_, index) =>
        seedPost(`bp-${String(index).padStart(2, "0")}`, "acc-preset", {
          title: "台风梅花滚动播报",
          publishedAt: hoursAgo(index, BASE.getTime()),
        }),
      ),
    );

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE });

    expect(rows).toHaveLength(30);
    expect(rows[0].id).toBe("bp-00");
    expect(rows[29].id).toBe("bp-29");
  });

  it("候选数量上限可以调小", async () => {
    await seedAccount("acc-preset");
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        seedPost(`bp-${index}`, "acc-preset", { title: "台风梅花滚动播报", publishedAt: hoursAgo(index, BASE.getTime()) }),
      ),
    );

    const rows = await recallCandidates({ orgId: ORG_ID, title: typhoon, publishedAt: BASE, topK: 5 });

    expect(rows.map((row) => row.id)).toEqual(["bp-0", "bp-1", "bp-2", "bp-3", "bp-4"]);
  });

  it("检索词的匹配不区分大小写", async () => {
    await seedAccount("acc-preset");
    await seedPost("bp-lower", "acc-preset", { title: "ai 芯片迎来新突破", publishedAt: BASE });

    const rows = await recallCandidates({
      orgId: ORG_ID,
      title: "AI 芯片新突破",
      publishedAt: BASE,
    });

    expect(rows.map((row) => row.id)).toEqual(["bp-lower"]);
  });

  it("本账号稿件标题带中文引号时，引号两侧的字分开当检索词，能召回只含其中一个词的对标稿件", async () => {
    await seedAccount("acc-preset");
    await seedPost("bp-plum-only", "acc-preset", { title: "台风梅花登陆浙江", publishedAt: BASE });
    await seedPost("bp-quoted", "acc-preset", { title: "“梅花”来袭 沿海停航", publishedAt: BASE });

    const rows = await recallCandidates({
      orgId: ORG_ID,
      title: "“梅花”来袭：浙江沿海多条航线停航",
      publishedAt: BASE,
    });

    expect(rows.map((row) => row.id).sort()).toEqual(["bp-plum-only", "bp-quoted"]);
  });

  it("标题提取不出检索词时不查询，直接返回空", async () => {
    const select = vi.spyOn(db, "select");

    const rows = await recallCandidates({ orgId: ORG_ID, title: "快 讯", publishedAt: BASE });

    expect(rows).toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });
});
