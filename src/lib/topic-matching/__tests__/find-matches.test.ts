import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
const mocks = vi.hoisted(() => ({
  generateObject: vi.fn(),
  resolveModelConfig: vi.fn(),
  getLanguageModel: vi.fn(),
}));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});
vi.mock("ai", () => ({ generateObject: mocks.generateObject }));
vi.mock("@/lib/agent/model-router", () => ({
  resolveModelConfig: mocks.resolveModelConfig,
  getLanguageModel: mocks.getLanguageModel,
}));

// 显式引入 @/db，让上面 vi.mock 的工厂在这里就执行
import { db } from "@/db";
import { benchmarkAccounts, benchmarkPosts, myPosts, topicMatches } from "@/db/schema/topic-compare-v2";
import { findSameTopicMatches } from "../find-matches";
import { hoursAgo, ORG_ID, OTHER_ORG_ID } from "./labeled-dataset";
import { scriptedModel } from "./scripted-model";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const MY_POST_ID = "my-post-typhoon";
const MY_TITLE = "台风梅花登陆浙江沿海 多地停课";

async function seedMyPost(overrides: Record<string, unknown> = {}) {
  await current().seed(myPosts, {
    id: MY_POST_ID,
    organizationId: ORG_ID,
    title: MY_TITLE,
    topic: "台风梅花",
    body: "台风梅花今天凌晨在浙江沿海登陆，多地停课。",
    publishedAt: new Date(),
    ...overrides,
  });
}

async function seedBenchmarkPosts(titles: string[]) {
  await current().seed(benchmarkAccounts, {
    id: "acc-preset",
    organizationId: null,
    platform: "weibo",
    level: "central",
    handle: "cctv-news",
    name: "央视新闻",
  });
  await current().seed(
    benchmarkPosts,
    ...titles.map((title, index) => ({
      id: `bp-${index}`,
      benchmarkAccountId: "acc-preset",
      title,
      summary: `摘要${index}`,
      sourceUrl: `https://example.com/bp-${index}`,
      // 越靠前越新
      publishedAt: hoursAgo(index + 1),
    })),
  );
}

beforeEach(() => {
  current().clear();
  vi.clearAllMocks();
  // 模型降级时会打错误日志；这里只关心断言
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.resolveModelConfig.mockReturnValue({ provider: "fixed", modelId: "fixed-model" });
  mocks.getLanguageModel.mockReturnValue({ id: "fixed-model" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("findSameTopicMatches：对一条本账号稿件执行同题匹配", () => {
  it("作品不存在或不属于本组织时抛错", async () => {
    await seedMyPost();

    await expect(findSameTopicMatches({ orgId: ORG_ID, myPostId: "missing" })).rejects.toThrow(
      "作品不存在或无权访问",
    );
    await expect(
      findSameTopicMatches({ orgId: OTHER_ORG_ID, myPostId: MY_POST_ID }),
    ).rejects.toThrow("作品不存在或无权访问");
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });

  it("召回候选、交给模型判定，把结果连同 2 小时有效期写入匹配记录", async () => {
    await seedMyPost();
    await seedBenchmarkPosts([
      "台风梅花登陆浙江 沿海多地停课",
      "台风梅花路径预报：AI 模型提升预报精度",
      "多地停课背后的应急响应机制",
    ]);
    const before = Date.now();
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: {
          matched: [
            { candidateId: "bp-0", similarityScore: 0.9, reason: "同一登陆事件" },
            { candidateId: "bp-2", similarityScore: 0.8, reason: "停课措施的后续报道" },
            { candidateId: "bp-1", similarityScore: 0.55, reason: "只是同一个台风" },
          ],
          overallTopic: "台风梅花登陆浙江",
        },
      }),
    );

    const result = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(result).toEqual({
      myPostId: MY_POST_ID,
      matchCount: 2,
      matches: [
        { benchmarkPostId: "bp-0", similarityScore: 0.9, reason: "同一登陆事件" },
        { benchmarkPostId: "bp-2", similarityScore: 0.8, reason: "停课措施的后续报道" },
      ],
      overallTopic: "台风梅花登陆浙江",
      cached: false,
    });
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);

    const [row] = current().rows(topicMatches);
    expect(row).toMatchObject({
      organizationId: ORG_ID,
      myPostId: MY_POST_ID,
      benchmarkPostIds: ["bp-0", "bp-2"],
      matchCount: 2,
      matchedBy: "llm",
      matchedReasons: result.matches,
      aiAnalysis: { overallTopic: "台风梅花登陆浙江" },
      aiAnalysisSource: "benchmark_posts",
    });
    // 平均相似度 0.9 与 0.8 的和除以 2，浮点计算后与 0.85 相差不到 1e-9
    expect(Math.abs((row.similarityScore as number) - 0.85)).toBeLessThan(1e-9);
    const expiresAt = (row.expiresAt as Date).getTime();
    expect(expiresAt - before).toBeGreaterThanOrEqual(2 * 3_600_000 - 1_000);
    expect(expiresAt - before).toBeLessThanOrEqual(2 * 3_600_000 + 5_000);
  });

  it("没有候选时不调用模型，写入 0 条匹配", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["股市今日收盘点评", "新赛季赛程公布"]);

    const result = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(result).toEqual({ myPostId: MY_POST_ID, matchCount: 0, matches: [], overallTopic: "", cached: false });
    expect(mocks.generateObject).not.toHaveBeenCalled();
    expect(current().rows(topicMatches)).toMatchObject([
      { myPostId: MY_POST_ID, benchmarkPostIds: [], matchCount: 0, similarityScore: 0, matchedBy: "llm" },
    ]);
  });

  it("模型调用失败时降级：取召回结果的前 5 条，相似度统一记为 0.5", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(
      Array.from({ length: 7 }, (_, index) => `台风梅花滚动播报${index + 1}`),
    );
    mocks.generateObject.mockRejectedValue(new Error("模型服务超时"));

    const result = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(result.cached).toBe(false);
    expect(result.overallTopic).toBe("台风梅花");
    expect(result.matches).toEqual([
      { benchmarkPostId: "bp-0", similarityScore: 0.5, reason: "关键词召回（LLM 降级）" },
      { benchmarkPostId: "bp-1", similarityScore: 0.5, reason: "关键词召回（LLM 降级）" },
      { benchmarkPostId: "bp-2", similarityScore: 0.5, reason: "关键词召回（LLM 降级）" },
      { benchmarkPostId: "bp-3", similarityScore: 0.5, reason: "关键词召回（LLM 降级）" },
      { benchmarkPostId: "bp-4", similarityScore: 0.5, reason: "关键词召回（LLM 降级）" },
    ]);
    expect(result.matchCount).toBe(5);
    expect(current().rows(topicMatches)[0]).toMatchObject({
      benchmarkPostIds: ["bp-0", "bp-1", "bp-2", "bp-3", "bp-4"],
      matchCount: 5,
      similarityScore: 0.5,
      aiAnalysis: { overallTopic: "台风梅花" },
    });
  });

  it("本账号稿件没有话题字段时，降级的主题概括用标题", async () => {
    await seedMyPost({ topic: null });
    await seedBenchmarkPosts(["台风梅花滚动播报"]);
    mocks.generateObject.mockRejectedValue(new Error("模型服务超时"));

    const result = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(result.overallTopic).toBe(MY_TITLE);
  });
});

describe("findSameTopicMatches：匹配结果的缓存", () => {
  it("有效期内再查直接返回缓存，不召回候选，也不调用模型", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: {
          matched: [{ candidateId: "bp-0", similarityScore: 0.9, reason: "同一登陆事件" }],
          overallTopic: "台风梅花登陆浙江",
        },
      }),
    );
    await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });
    const select = vi.spyOn(db, "select");

    const cached = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(cached).toEqual({
      myPostId: MY_POST_ID,
      matchCount: 1,
      matches: [{ benchmarkPostId: "bp-0", similarityScore: 0.9, reason: "同一登陆事件" }],
      overallTopic: "台风梅花登陆浙江",
      cached: true,
    });
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
    // 只读了本账号稿件和已有匹配记录这两次，没有第三次去召回候选
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("缓存过期后重新匹配", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
    await current().seed(topicMatches, {
      organizationId: ORG_ID,
      myPostId: MY_POST_ID,
      benchmarkPostIds: ["bp-old"],
      matchCount: 1,
      similarityScore: 0.9,
      matchedBy: "llm",
      matchedReasons: [{ benchmarkPostId: "bp-old", similarityScore: 0.9, reason: "过期缓存里的理由" }],
      aiAnalysis: { overallTopic: "过期的主题" },
      expiresAt: new Date(Date.now() - 3_600_000),
    });
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: {
          matched: [{ candidateId: "bp-0", similarityScore: 0.9, reason: "重新判定" }],
          overallTopic: "台风梅花登陆浙江",
        },
      }),
    );

    const result = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(result.cached).toBe(false);
    expect(result.matches).toEqual([{ benchmarkPostId: "bp-0", similarityScore: 0.9, reason: "重新判定" }]);
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
  });

  it("缓存过期后重新匹配：主题概括、匹配方式、分析来源写成这一次的取值，再查命中缓存读到的也是新的", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
    await current().seed(topicMatches, {
      organizationId: ORG_ID,
      myPostId: MY_POST_ID,
      benchmarkPostIds: ["bp-old"],
      matchCount: 1,
      similarityScore: 0.9,
      // 演示数据脚本写进来的记录，这两个字段不是模型匹配的取值
      matchedBy: "manual",
      aiAnalysisSource: "manual_seed",
      matchedReasons: [{ benchmarkPostId: "bp-old", similarityScore: 0.9, reason: "过期缓存里的理由" }],
      aiAnalysis: { overallTopic: "过期的主题" },
      expiresAt: new Date(Date.now() - 3_600_000),
    });
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: {
          matched: [{ candidateId: "bp-0", similarityScore: 0.9, reason: "重新判定" }],
          overallTopic: "台风梅花登陆浙江",
        },
      }),
    );

    const refreshed = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(refreshed).toMatchObject({ cached: false, overallTopic: "台风梅花登陆浙江" });
    expect(current().rows(topicMatches)[0]).toMatchObject({
      benchmarkPostIds: ["bp-0"],
      matchedBy: "llm",
      aiAnalysisSource: "benchmark_posts",
      aiAnalysis: { overallTopic: "台风梅花登陆浙江" },
    });

    const cached = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(cached).toMatchObject({ cached: true, overallTopic: "台风梅花登陆浙江" });
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
  });

  it("强制刷新后再查命中缓存，读到的主题概括是刷新之后的", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: { matched: [], overallTopic: "第一次的主题概括" },
      }),
    );
    await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: { matched: [], overallTopic: "第二次的主题概括" },
      }),
    );
    await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID, forceRefresh: true });

    const cached = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

    expect(cached).toMatchObject({ cached: true, overallTopic: "第二次的主题概括" });
    expect(mocks.generateObject).toHaveBeenCalledTimes(2);
  });

  it("重新匹配只替换主题概括，同一列里已经保存的多维度分析保持不变", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
    // 对比分析页把多维度分析写进 aiAnalysis 这一列，和主题概括共用
    const dimensions = {
      overallScore: 82,
      overallVerdict: "选题及时，细节充分",
      topicDimension: { score: 80, summary: "紧扣事件", strengths: ["时效快"], weaknesses: [], suggestions: [] },
      keyInsights: ["洞察一"],
    };
    const radarData = [{ dimension: "选题", score: 80 }];
    await current().seed(topicMatches, {
      organizationId: ORG_ID,
      myPostId: MY_POST_ID,
      benchmarkPostIds: [],
      matchCount: 0,
      aiAnalysis: { ...dimensions, overallTopic: "第一次的主题概括" },
      radarData,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: { matched: [], overallTopic: "第二次的主题概括" },
      }),
    );

    await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID, forceRefresh: true });

    const [row] = current().rows(topicMatches);
    // 严格相等：多维度分析各字段原样保留，主题概括换成这一次的
    expect(row.aiAnalysis).toEqual({ ...dimensions, overallTopic: "第二次的主题概括" });
    expect(row.radarData).toEqual(radarData);
  });

  it("已有记录的分析为空或者不是一个对象时，重新匹配写入的分析只有主题概括一项", async () => {
    for (const stored of [null, ["不是对象"], "一段文字"]) {
      current().clear();
      await seedMyPost();
      await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
      await current().seed(topicMatches, {
        organizationId: ORG_ID,
        myPostId: MY_POST_ID,
        benchmarkPostIds: [],
        matchCount: 0,
        aiAnalysis: stored,
        expiresAt: new Date(Date.now() - 3_600_000),
      });
      mocks.generateObject.mockImplementation(
        scriptedModel({
          [MY_TITLE]: { matched: [], overallTopic: "台风梅花登陆浙江" },
        }),
      );

      await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });

      // 严格相等：数组或字符串里的内容不能被当成字段带进分析里
      expect(
        current().rows(topicMatches)[0]?.aiAnalysis,
        `已有的分析是 ${JSON.stringify(stored)} 时`,
      ).toEqual({ overallTopic: "台风梅花登陆浙江" });
    }
  });

  it("强制刷新时忽略还没过期的缓存，并更新同一条记录而不是新增一条", async () => {
    await seedMyPost();
    await seedBenchmarkPosts(["台风梅花登陆浙江 沿海多地停课"]);
    const judgments = {
      [MY_TITLE]: {
        matched: [{ candidateId: "bp-0", similarityScore: 0.9, reason: "第一次判定" }],
        overallTopic: "第一次的主题概括",
      },
    };
    mocks.generateObject.mockImplementation(scriptedModel(judgments));
    await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID });
    const [firstRow] = current().rows(topicMatches);

    mocks.generateObject.mockImplementation(
      scriptedModel({
        [MY_TITLE]: {
          matched: [],
          overallTopic: "第二次的主题概括",
        },
      }),
    );
    const refreshed = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST_ID, forceRefresh: true });

    expect(refreshed).toMatchObject({ cached: false, matchCount: 0, overallTopic: "第二次的主题概括" });
    expect(mocks.generateObject).toHaveBeenCalledTimes(2);
    const rows = current().rows(topicMatches);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: firstRow.id,
      createdAt: firstRow.createdAt,
      benchmarkPostIds: [],
      matchCount: 0,
      matchedReasons: [],
      aiAnalysis: { overallTopic: "第二次的主题概括" },
      aiAnalysisAt: expect.any(Date),
    });
    expect((rows[0].updatedAt as Date).getTime()).toBeGreaterThanOrEqual((firstRow.updatedAt as Date).getTime());
  });
});
