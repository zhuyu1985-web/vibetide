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

import { benchmarkAccounts, benchmarkPosts, missedTopics } from "@/db/schema/topic-compare-v2";
import { expandMissedTopic, extractKeywords as extractKeywordsForExpand } from "../expand-missed-topic";
import { extractKeywords as extractKeywordsForRecall } from "../keyword-recall";
import { BP, hoursAgo, labeledBenchmarkPosts, labeledPost, MY_POST_TITLES, ORG_ID, OTHER_ORG_ID } from "./labeled-dataset";
import { scriptedModel } from "./scripted-model";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const TOPIC_ID = "topic-1";
const PRIMARY_ID = "bp-primary";
const PRIMARY_TITLE = "台风梅花登陆浙江 沿海多地停课";
const PRIMARY_BODY = "台风梅花今天凌晨在浙江沿海登陆，多地停课。";
const ACCOUNT = { preset: "acc-preset", own: "acc-own", other: "acc-other", off: "acc-off" } as const;

let base: number;

async function seedAccounts() {
  await current().seed(
    benchmarkAccounts,
    { id: ACCOUNT.preset, organizationId: null, isPreset: true, platform: "weibo", level: "central", handle: "cctv-news", name: "央视新闻" },
    { id: ACCOUNT.own, organizationId: ORG_ID, isPreset: false, platform: "douyin", level: "city", handle: "own", name: "本单位的对标号" },
    { id: ACCOUNT.other, organizationId: OTHER_ORG_ID, isPreset: false, platform: "weibo", level: "city", handle: "other", name: "别家组织的对标号" },
    { id: ACCOUNT.off, organizationId: null, isPreset: true, platform: "weibo", level: "central", handle: "off", name: "停用的对标号", isEnabled: false },
  );
}

function seedPost(id: string, overrides: Record<string, unknown> = {}) {
  return current().seed(benchmarkPosts, {
    id,
    benchmarkAccountId: ACCOUNT.preset,
    title: `标题${id}`,
    sourceUrl: `https://example.com/${id}`,
    publishedAt: hoursAgo(10, base),
    ...overrides,
  });
}

function seedTopic(overrides: Record<string, unknown> = {}) {
  return current().seed(missedTopics, {
    id: TOPIC_ID,
    organizationId: ORG_ID,
    primaryBenchmarkPostId: PRIMARY_ID,
    relatedBenchmarkPostIds: ["bp-already-related"],
    title: PRIMARY_TITLE,
    ...overrides,
  });
}

/** 主帖发布在 10 小时前；各候选稿件相对时间窗两端的位置见各自的 id */
async function seedPrimary(overrides: Record<string, unknown> = {}) {
  await seedPost(PRIMARY_ID, { title: PRIMARY_TITLE, body: PRIMARY_BODY, ...overrides });
}

async function seedWindowScene() {
  await seedPrimary();
  await seedPost("bp-in-window-title", {
    title: "“梅花”来袭：浙江沿海多条航线停航",
    summary: "台风梅花登陆后浙江沿海多条航线停航",
    publishedAt: hoursAgo(12, base),
  });
  await seedPost("bp-in-window-body", {
    title: "台风来了",
    body: "记者了解到，沿海多地停课一天。",
    publishedAt: hoursAgo(9, base),
  });
  await seedPost("bp-already-related", {
    title: "台风梅花登陆浙江 各地转移群众",
    publishedAt: hoursAgo(8, base),
  });
  // 时间窗两端正好落在 96 小时上的两篇
  await seedPost("bp-edge-older", { title: "台风梅花登陆前的准备", publishedAt: hoursAgo(106, base) });
  await seedPost("bp-edge-newer", { title: "台风梅花登陆后的恢复", publishedAt: hoursAgo(10 - 96, base) });
  // 超出时间窗 1 秒的两篇
  await seedPost("bp-too-old", {
    title: "台风梅花登陆前的准备",
    publishedAt: new Date(hoursAgo(106, base).getTime() - 1000),
  });
  await seedPost("bp-too-new", {
    title: "台风梅花登陆后的恢复",
    publishedAt: new Date(hoursAgo(10 - 96, base).getTime() + 1000),
  });
  await seedPost("bp-no-date", { title: "台风梅花登陆浙江", publishedAt: null });
  await seedPost("bp-other-org", { benchmarkAccountId: ACCOUNT.other, title: "台风梅花登陆浙江" });
  await seedPost("bp-disabled", { benchmarkAccountId: ACCOUNT.off, title: "台风梅花登陆浙江" });
  await seedPost("bp-unrelated", { title: "今日股市收盘上涨", publishedAt: hoursAgo(11, base) });
}

function modelMessages(call = 0) {
  const request = mocks.generateObject.mock.calls[call]?.[0] as
    | { messages: Array<{ role: string; content: string }> }
    | undefined;
  if (!request) throw new Error("模型没有被调用");
  return request.messages;
}

const candidateIdsInPrompt = (content: string) =>
  Array.from(content.matchAll(/id=(bp-[a-z0-9-]+)/g), (match) => match[1]);

const topicRow = () => {
  const row = current().rows(missedTopics)[0];
  if (!row) throw new Error("漏选题记录不存在");
  return row;
};

const anchorOutput = { matched: [], overallTopic: "" };

beforeEach(() => {
  current().clear();
  vi.clearAllMocks();
  // 模型降级时会打错误日志；这里只关心断言
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.resolveModelConfig.mockReturnValue({ provider: "fixed", modelId: "fixed-model" });
  mocks.getLanguageModel.mockReturnValue({ id: "fixed-model" });
  base = Date.now();
  return seedAccounts();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("expandMissedTopic：执行前的检查", () => {
  it("漏选题不存在或不属于本组织时抛错", async () => {
    await seedTopic();
    mocks.generateObject.mockImplementation(scriptedModel({}));

    await expect(expandMissedTopic({ orgId: ORG_ID, topicId: "missing-topic" })).rejects.toThrow("漏题不存在");
    await expect(expandMissedTopic({ orgId: OTHER_ORG_ID, topicId: TOPIC_ID })).rejects.toThrow("漏题不存在");
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });

  it("漏选题指向的主帖不存在时抛错", async () => {
    await seedTopic();

    await expect(expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID })).rejects.toThrow("主 benchmark_post 不存在");
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });

  it("主帖标题提不出检索词时不调用模型，相关帖保持不变", async () => {
    await seedTopic();
    await seedPrimary({ title: "快", body: null });
    mocks.generateObject.mockImplementation(scriptedModel({}));

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    expect(result).toEqual({ expanded: 0, totalRelated: 1 });
    expect(mocks.generateObject).not.toHaveBeenCalled();
    expect(topicRow().relatedBenchmarkPostIds).toEqual(["bp-already-related"]);
  });
});

describe("expandMissedTopic：召回候选", () => {
  it("主帖前后 96 小时内、标题或摘要或正文含检索词的对标稿件进入候选；主帖自身和范围外的不进入", async () => {
    await seedTopic();
    await seedWindowScene();
    mocks.generateObject.mockImplementation(scriptedModel({ [PRIMARY_TITLE]: anchorOutput }));

    await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    const content = modelMessages()[1].content;
    // 按发布时间从新到旧
    expect(candidateIdsInPrompt(content)).toEqual([
      "bp-edge-newer",
      "bp-already-related",
      "bp-in-window-body",
      "bp-in-window-title",
      "bp-edge-older",
    ]);
    expect(content).toContain(`候选外部报道（共 5 条）`);
  });

  it("候选最多取 30 条，按发布时间从新到旧", async () => {
    await seedTopic({ relatedBenchmarkPostIds: [] });
    await seedPrimary();
    for (let index = 0; index < 35; index += 1) {
      // 序号越大发布时间越早
      await seedPost(`bp-post-${index}`, { title: `台风梅花登陆浙江 第${index}篇`, publishedAt: hoursAgo(index / 10, base) });
    }
    mocks.generateObject.mockImplementation(scriptedModel({ [PRIMARY_TITLE]: anchorOutput }));

    await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    const ids = candidateIdsInPrompt(modelMessages()[1].content);
    expect(ids).toHaveLength(30);
    expect(ids[0]).toBe("bp-post-0");
    expect(ids[29]).toBe("bp-post-29");
    expect(ids).not.toContain("bp-post-30");
    expect(ids).not.toContain("bp-post-34");
  });

  it("锚点取主帖的标题和正文；没有正文时用摘要；都没有时正文为空", async () => {
    await seedPost("bp-with-body", { title: PRIMARY_TITLE, body: "正文内容" });
    await seedPost("bp-with-summary", { title: PRIMARY_TITLE, body: null, summary: "摘要内容" });
    await seedPost("bp-bare", { title: PRIMARY_TITLE, body: null, summary: null });
    mocks.generateObject.mockImplementation(scriptedModel({ [PRIMARY_TITLE]: anchorOutput }));

    for (const [index, primaryId] of ["bp-with-body", "bp-with-summary", "bp-bare"].entries()) {
      await current().seed(missedTopics, {
        id: `topic-${index}`,
        organizationId: ORG_ID,
        primaryBenchmarkPostId: primaryId,
        title: PRIMARY_TITLE,
      });
      await expandMissedTopic({ orgId: ORG_ID, topicId: `topic-${index}` });
    }

    const anchors = [0, 1, 2].map((index) => modelMessages(index)[1].content.split("\n").slice(0, 3).join("\n"));
    expect(anchors[0]).toBe(`我方稿件：\n标题：${PRIMARY_TITLE}\n正文（前 500 字）：正文内容`);
    expect(anchors[1]).toBe(`我方稿件：\n标题：${PRIMARY_TITLE}\n正文（前 500 字）：摘要内容`);
    expect(anchors[2]).toBe(`我方稿件：\n标题：${PRIMARY_TITLE}\n正文（前 500 字）：`);
  });

  it("没有候选时不调用模型，相关帖保持不变", async () => {
    await seedTopic();
    await seedPrimary();
    mocks.generateObject.mockImplementation(scriptedModel({ [PRIMARY_TITLE]: anchorOutput }));

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    expect(result).toEqual({ expanded: 0, totalRelated: 1 });
    expect(mocks.generateObject).not.toHaveBeenCalled();
    expect(topicRow().relatedBenchmarkPostIds).toEqual(["bp-already-related"]);
  });

  it("主帖标题带中文引号时，引号当作标点，能召回标题里只含引号内那几个字的候选", async () => {
    const quotedTitle = "“梅花”来袭：浙江沿海多地停课";
    await seedTopic({ title: quotedTitle });
    await seedPrimary({ title: quotedTitle, body: null });
    await seedPost("bp-plum-only", { title: "台风梅花登陆浙江", publishedAt: hoursAgo(12, base) });
    mocks.generateObject.mockImplementation(scriptedModel({ [quotedTitle]: anchorOutput }));

    await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    expect(candidateIdsInPrompt(modelMessages()[1].content)).toEqual(["bp-plum-only"]);
  });
});

describe("expandMissedTopic：模型判定与回写", () => {
  const judgments = {
    [PRIMARY_TITLE]: {
      matched: [
        { candidateId: "bp-in-window-title", similarityScore: 0.9, reason: "同一台风登陆事件" },
        { candidateId: "bp-in-window-body", similarityScore: 0.72, reason: "停课措施的报道" },
        // 低于扩展用的阈值 0.7，丢弃
        { candidateId: "bp-edge-newer", similarityScore: 0.69, reason: "灾后恢复" },
        // 正好 0.7，保留
        { candidateId: "bp-edge-older", similarityScore: 0.7, reason: "登陆前的准备" },
        // 已经在相关帖里，不重复计入
        { candidateId: "bp-already-related", similarityScore: 0.95, reason: "同一事件" },
        // 不在候选里，丢弃
        { candidateId: "bp-ghost", similarityScore: 0.95, reason: "不存在的稿件" },
      ],
      overallTopic: "台风梅花登陆浙江",
    },
  };

  it("相似度达到 0.7 的候选并入相关帖：返回新增数和总数，主帖自身不写入相关帖", async () => {
    await seedTopic();
    await seedWindowScene();
    mocks.generateObject.mockImplementation(scriptedModel(judgments));
    const before = Date.now();

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    expect(result).toEqual({ expanded: 3, totalRelated: 4 });
    expect(topicRow().relatedBenchmarkPostIds).toEqual([
      "bp-already-related",
      "bp-in-window-title",
      "bp-in-window-body",
      "bp-edge-older",
    ]);
    expect((topicRow().updatedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(modelMessages()[0].content).toContain("similarityScore ≥ 0.7");
  });

  it("重复执行时已经扩展过的稿件不重复计入", async () => {
    await seedTopic();
    await seedWindowScene();
    mocks.generateObject.mockImplementation(scriptedModel(judgments));

    const first = await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });
    const second = await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    expect(first).toEqual({ expanded: 3, totalRelated: 4 });
    expect(second).toEqual({ expanded: 0, totalRelated: 4 });
    expect(topicRow().relatedBenchmarkPostIds).toHaveLength(4);
  });

  // 降级时函数内部给每条候选的相似度记为 0.6，这个值只用于返回新增数，不写入任何表，
  // 所以这里只验证并入了哪些稿件
  it("模型调用失败时降级：把召回结果的前 5 条并入相关帖，并记录错误日志", async () => {
    await seedTopic({ relatedBenchmarkPostIds: [] });
    await seedPrimary();
    for (let index = 0; index < 7; index += 1) {
      await seedPost(`bp-post-${index}`, { title: `台风梅花登陆浙江 第${index}篇`, publishedAt: hoursAgo(1 + index, base) });
    }
    mocks.generateObject.mockRejectedValue(new Error("模型服务超时"));

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: TOPIC_ID });

    expect(result).toEqual({ expanded: 5, totalRelated: 5 });
    expect(topicRow().relatedBenchmarkPostIds).toEqual([
      "bp-post-0",
      "bp-post-1",
      "bp-post-2",
      "bp-post-3",
      "bp-post-4",
    ]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls[0][0]).toBe("[expand-missed-topic] LLM 降级为关键词 Top-5:");
  });
});

describe("两处检索词提取的结果一致", () => {
  it("对标稿件和本账号稿件的标题，在正向匹配和漏选题扩展里提取出相同的检索词", () => {
    const titles = [
      ...labeledBenchmarkPosts.map((post) => post.title),
      ...Object.values(MY_POST_TITLES),
      "",
      "快讯",
      "C919 开通首条国际航线",
      // 标题带中文引号：双引号、单引号各一个
      "‘梅花’来袭 多地停课",
      "他说‘台风’来了",
    ];

    for (const title of titles) {
      expect(extractKeywordsForExpand(title), title).toEqual(extractKeywordsForRecall(title));
    }
    expect(extractKeywordsForExpand(PRIMARY_TITLE)).not.toEqual([]);
    // 标题带中文引号的那一篇：两处都是引号两侧的字分开成词
    expect(extractKeywordsForExpand(labeledPost(BP.typhoonRewritten).title)).toEqual([
      "梅花",
      "来袭",
      "浙江沿海多条航线停航",
      "浙江沿海",
      "浙江沿海多条",
    ]);
  });
});
