import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CandidatePost } from "../keyword-recall";

const mocks = vi.hoisted(() => ({
  generateObject: vi.fn(),
  resolveModelConfig: vi.fn(),
  getLanguageModel: vi.fn(),
}));

vi.mock("ai", () => ({ generateObject: mocks.generateObject }));
vi.mock("@/lib/agent/model-router", () => ({
  resolveModelConfig: mocks.resolveModelConfig,
  getLanguageModel: mocks.getLanguageModel,
}));

import { matchSameTopicViaLLM } from "../llm-matcher";

const candidate = (id: string, overrides: Partial<CandidatePost> = {}): CandidatePost => ({
  id,
  title: `标题${id}`,
  summary: `摘要${id}`,
  body: null,
  topic: null,
  publishedAt: null,
  sourceUrl: null,
  accountId: `acc-${id}`,
  accountName: `账号${id}`,
  accountHandle: `handle-${id}`,
  accountLevel: "central",
  accountPlatform: "weibo",
  ...overrides,
});

const candidates = [candidate("c1"), candidate("c2"), candidate("c3")];

const modelOutput = (matched: Array<{ candidateId: string; similarityScore: number; reason: string }>) => {
  mocks.generateObject.mockResolvedValue({
    object: { matched, overallTopic: "台风梅花登陆浙江" },
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveModelConfig.mockReturnValue({ provider: "fixed", modelId: "fixed-model" });
  mocks.getLanguageModel.mockReturnValue({ id: "fixed-model" });
});

describe("matchSameTopicViaLLM：模型判定与服务端过滤", () => {
  it("没有候选时不调用模型，返回空结果", async () => {
    const result = await matchSameTopicViaLLM({ myPostTitle: "台风梅花登陆", myPostBody: "正文", candidates: [] });

    expect(result).toEqual({ matched: [], overallTopic: "" });
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });

  it("每篇稿件只调用一次模型：全部候选放在同一次调用里判定", async () => {
    modelOutput([{ candidateId: "c1", similarityScore: 0.9, reason: "同一事件" }]);
    const many = Array.from({ length: 30 }, (_, index) => candidate(`c${index}`));

    await matchSameTopicViaLLM({ myPostTitle: "台风梅花登陆", myPostBody: "正文", candidates: many });

    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
    const userMessage = mocks.generateObject.mock.calls[0][0].messages[1].content as string;
    expect(userMessage).toContain(`候选外部报道（共 30 条）`);
    for (const item of many) {
      expect(userMessage).toContain(`id=${item.id}`);
    }
  });

  it("送给模型的是候选的标识、标题、来源和摘要", async () => {
    modelOutput([]);
    const source = candidate("c1", {
      title: "台风梅花登陆浙江 沿海多地停课",
      accountName: "央视新闻",
      accountLevel: "central",
      summary: "摘要内容",
      body: "正文内容",
    });

    await matchSameTopicViaLLM({ myPostTitle: "台风梅花登陆", myPostBody: "正文", candidates: [source] });

    const userMessage = mocks.generateObject.mock.calls[0][0].messages[1].content as string;
    expect(userMessage).toContain("我方稿件：\n标题：台风梅花登陆\n正文（前 500 字）：正文");
    expect(userMessage).toContain("[0] id=c1");
    expect(userMessage).toContain("标题：台风梅花登陆浙江 沿海多地停课");
    expect(userMessage).toContain("来源：央视新闻（central）");
    expect(userMessage).toContain("摘要：摘要内容");
  });

  it("候选没有摘要时用正文的前 150 字代替", async () => {
    modelOutput([]);
    const withBody = candidate("c1", { summary: null, body: "正".repeat(400) });

    await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "正文", candidates: [withBody] });

    const userMessage = mocks.generateObject.mock.calls[0][0].messages[1].content as string;
    const summaryLine = userMessage.split("\n").find((line) => line.includes("摘要：")) ?? "";
    expect(summaryLine).toBe(`  摘要：${"正".repeat(150)}`);
  });

  it("我方稿件正文只取前 500 字", async () => {
    modelOutput([]);

    await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "文".repeat(800), candidates });

    const userMessage = mocks.generateObject.mock.calls[0][0].messages[1].content as string;
    const bodyLine = userMessage.split("\n").find((line) => line.includes("正文（前 500 字）")) ?? "";
    expect(bodyLine).toBe(`正文（前 500 字）：${"文".repeat(500)}`);
  });

  it("提示词里写明最多返回 15 条和当前的相似度阈值", async () => {
    modelOutput([]);

    await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "正文", candidates, minScore: 0.7 });

    const systemMessage = mocks.generateObject.mock.calls[0][0].messages[0].content as string;
    expect(systemMessage).toContain("只保留 similarityScore ≥ 0.7 的候选，最多 15 条");
  });

  it("模型配置用内容分析这一类，温度 0.2，输出上限 2000", async () => {
    modelOutput([]);

    await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "正文", candidates });

    expect(mocks.resolveModelConfig).toHaveBeenCalledWith(
      ["content_analysis"],
      expect.objectContaining({ temperature: 0.2, maxTokens: 2000 }),
    );
    expect(mocks.getLanguageModel).toHaveBeenCalledWith({ provider: "fixed", modelId: "fixed-model" });
    expect(mocks.generateObject).toHaveBeenCalledWith(
      expect.objectContaining({ maxOutputTokens: 2000, model: { id: "fixed-model" } }),
    );
  });

  it("相似度低于 0.65 的丢弃，正好 0.65 的保留", async () => {
    modelOutput([
      { candidateId: "c1", similarityScore: 0.6499, reason: "偏低的" },
      { candidateId: "c2", similarityScore: 0.65, reason: "压线的" },
      { candidateId: "c3", similarityScore: 0.9, reason: "确定的" },
    ]);

    const result = await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "正文", candidates });

    expect(result.matched.map((item) => item.candidateId)).toEqual(["c2", "c3"]);
  });

  it("模型返回的候选标识不在候选集合里时丢弃", async () => {
    modelOutput([
      { candidateId: "c1", similarityScore: 0.9, reason: "真实候选" },
      { candidateId: "post-does-not-exist", similarityScore: 0.95, reason: "模型编出来的编号" },
      { candidateId: "c9", similarityScore: 0.8, reason: "编号写错" },
    ]);

    const result = await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "正文", candidates });

    expect(result.matched).toEqual([{ candidateId: "c1", similarityScore: 0.9, reason: "真实候选" }]);
  });

  it("阈值可以调高：扩展漏选题时用 0.7", async () => {
    modelOutput([
      { candidateId: "c1", similarityScore: 0.68, reason: "0.65 能过、0.7 不能过" },
      { candidateId: "c2", similarityScore: 0.7, reason: "压线" },
    ]);

    const result = await matchSameTopicViaLLM({
      myPostTitle: "标题",
      myPostBody: "正文",
      candidates,
      minScore: 0.7,
    });

    expect(result.matched.map((item) => item.candidateId)).toEqual(["c2"]);
  });

  it("过滤后保持模型给出的顺序，理由原样保留，主题概括取模型的输出", async () => {
    modelOutput([
      { candidateId: "c3", similarityScore: 0.95, reason: "同一登陆事件" },
      { candidateId: "c1", similarityScore: 0.7, reason: "同一事件的衍生报道" },
    ]);

    const result = await matchSameTopicViaLLM({ myPostTitle: "标题", myPostBody: "正文", candidates });

    expect(result).toEqual({
      matched: [
        { candidateId: "c3", similarityScore: 0.95, reason: "同一登陆事件" },
        { candidateId: "c1", similarityScore: 0.7, reason: "同一事件的衍生报道" },
      ],
      overallTopic: "台风梅花登陆浙江",
    });
  });
});
