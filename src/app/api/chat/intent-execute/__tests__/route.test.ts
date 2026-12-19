/**
 * 对话接口收到审核人的回复时，在调用模型之前识别审核决定并回推作者。
 *
 * 登录信息、向即时通信平台发消息、模型调用替换成替身；审核记录、稿件、会话记录放在内存表里。
 * 按普通对话处理的用例走到“查数字员工”那一步就结束（库里没有这位员工，接口返回 404），
 * 用来证明这些回复没有走审核决定这条分支。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  sendChannelMessage: vi.fn(),
  streamText: vi.fn(),
  generateText: vi.fn(),
  generateObject: vi.fn(),
}));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});
vi.mock("@/lib/auth", () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText: mocks.streamText,
  generateText: mocks.generateText,
  generateObject: mocks.generateObject,
}));
vi.mock("@/lib/channels/outbound", () => ({ sendChannelMessage: mocks.sendChannelMessage }));

import { articles } from "@/db/schema/articles";
import { channelSessions } from "@/db/schema/channel-sessions";
import { reviewResults } from "@/db/schema/reviews";
import { POST } from "../route";
import {
  ARTICLE_ID,
  ARTICLE_TITLE,
  ORG_ID,
  REVIEWER_ID,
  seedReviewer,
  seedSubmittedReview,
} from "@/lib/channels/content-loop/__tests__/review-fixture";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

const modelCalls = () =>
  [mocks.streamText, mocks.generateText, mocks.generateObject].reduce(
    (total, mock) => total + mock.mock.calls.length,
    0,
  );

function reviewerSays(message: string) {
  return POST(
    new Request("http://localhost/api/chat/intent-execute", {
      method: "POST",
      body: JSON.stringify({
        message,
        intent: { intentType: "qa", steps: [{ employeeSlug: "xiaowen" }] },
        conversationId: "conv-reviewer",
      }),
    }),
  );
}

/** 把接口返回的事件流拆成一个个事件 */
async function readEvents(response: Response) {
  const body = await response.text();
  return body
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const [eventLine, dataLine] = block.split("\n");
      return { event: eventLine.replace(/^event: /, ""), data: JSON.parse(dataLine.replace(/^data: /, "")) };
    });
}

const reviewRow = (id: string) => current().rows(reviewResults).find((row) => row.id === id);
const articleRow = (id: string) => current().rows(articles).find((row) => row.id === id);

beforeEach(() => {
  current().clear();
  vi.clearAllMocks();
  mocks.getCurrentUser.mockResolvedValue({ id: REVIEWER_ID });
  mocks.sendChannelMessage.mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/chat/intent-execute：审核人的回复", () => {
  it("未登录时返回 401", async () => {
    mocks.getCurrentUser.mockResolvedValue(null);

    const response = await reviewerSays("通过");

    expect(response.status).toBe(401);
  });

  it("回复“不通过”：调用模型之前识别为驳回，落库并回推作者，流式回复一句确认", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current());

    const response = await reviewerSays("不通过");

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(await readEvents(response)).toEqual([
      { event: "text-delta", data: { text: `已驳回《${ARTICLE_TITLE}》，已退回作者修改。` } },
      { event: "done", data: { sources: [], referenceCount: 0, skillsUsed: [], finishReason: "stop" } },
    ]);
    expect(reviewRow("review-1")).toMatchObject({
      status: "rejected",
      decision: "rejected",
      decisionReason: null,
      decisionTurns: [{ role: "reviewer", content: "不通过" }],
    });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "draft" });
    expect(current().rows(channelSessions)[0]).toMatchObject({
      scenarioPhase: "drafting",
      lastArticleId: ARTICLE_ID,
    });
    expect(mocks.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(mocks.sendChannelMessage.mock.calls[0][0]).toMatchObject({ chatId: "chat-1", title: "审核结果" });
    expect(modelCalls()).toBe(0);
  });

  it("回复“驳回，理由”：确认信息和回推给作者的消息里都带着理由", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current());

    const response = await reviewerSays("驳回，第二段的数据来源没有标注");

    expect((await readEvents(response))[0]).toEqual({
      event: "text-delta",
      data: { text: `已驳回《${ARTICLE_TITLE}》：第二段的数据来源没有标注，已退回作者修改。` },
    });
    expect(reviewRow("review-1")).toMatchObject({
      status: "rejected",
      decisionReason: "第二段的数据来源没有标注",
    });
    expect(mocks.sendChannelMessage.mock.calls[0][0].content).toBe(
      `❌ 审核驳回《${ARTICLE_TITLE}》：第二段的数据来源没有标注。已放回草稿，直接说怎么改，比如「第二段补一下数据来源」。`,
    );
    expect(modelCalls()).toBe(0);
  });

  it("回复“通过”：调用模型之前识别为通过，稿件置为已通过，作者的会话进入已通过阶段", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current());

    const response = await reviewerSays("通过");

    expect((await readEvents(response))[0]).toEqual({
      event: "text-delta",
      data: { text: `✅ 已通过《${ARTICLE_TITLE}》，已通知作者可以发布。` },
    });
    expect(reviewRow("review-1")).toMatchObject({ status: "approved", decision: "approved" });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "approved" });
    expect(current().rows(channelSessions)[0]).toMatchObject({
      scenarioPhase: "approved",
      lastArticleId: ARTICLE_ID,
    });
    expect(mocks.sendChannelMessage.mock.calls[0][0].content).toContain(`你的稿件《${ARTICLE_TITLE}》已通过审核`);
    expect(modelCalls()).toBe(0);
  });

  it("审核人有多条待审记录时，处理最新创建的那一条", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current(), { review: { createdAt: hoursAgo(3) } });
    await current().seed(articles, {
      id: "article-newer",
      organizationId: ORG_ID,
      title: "新增专线途经的三个地铁站",
      status: "reviewing",
    });
    await current().seed(reviewResults, {
      id: "review-newer",
      organizationId: ORG_ID,
      contentId: "article-newer",
      assigneeUserId: REVIEWER_ID,
      status: "pending",
      createdAt: hoursAgo(0.5),
    });

    const response = await reviewerSays("通过");

    expect((await readEvents(response))[0].data.text).toBe("✅ 已通过《新增专线途经的三个地铁站》，已通知作者可以发布。");
    expect(reviewRow("review-newer")).toMatchObject({ status: "approved" });
    expect(articleRow("article-newer")).toMatchObject({ status: "approved" });
    // 较早的那条还是待审，它的稿件和作者的会话都没有动
    expect(reviewRow("review-1")).toMatchObject({ status: "pending" });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "reviewing" });
    expect(current().rows(channelSessions)[0]).toMatchObject({ scenarioPhase: "review_pending" });
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    expect(modelCalls()).toBe(0);
  });

  it("审核人没有待审记录时，“通过”按普通对话处理", async () => {
    await seedReviewer(current());

    const response = await reviewerSays("通过");

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("员工 xiaowen 不存在");
    expect(current().rows(reviewResults)).toHaveLength(0);
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
  });

  it("回复里没有审核决定时按普通对话处理，待审记录不变", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current());

    const response = await reviewerSays("这篇的导语写得怎么样");

    expect(response.status).toBe(404);
    expect(reviewRow("review-1")).toMatchObject({ status: "pending" });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "reviewing" });
    expect(current().rows(channelSessions)[0]).toMatchObject({ scenarioPhase: "review_pending" });
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
  });

  it("别的审核人的待审记录不会被用到", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current(), { review: { assigneeUserId: "user-other-reviewer" } });

    const response = await reviewerSays("不通过");

    expect(response.status).toBe(404);
    expect(reviewRow("review-1")).toMatchObject({ status: "pending" });
  });

  it("审核决定没有绑定到审核卡所在的对话（现状）：在别的对话里说“通过”，也会处理最新的待审记录", async () => {
    await seedReviewer(current());
    await seedSubmittedReview(current());

    const response = await POST(
      new Request("http://localhost/api/chat/intent-execute", {
        method: "POST",
        body: JSON.stringify({
          message: "通过",
          intent: { intentType: "qa", steps: [{ employeeSlug: "xiaowen" }] },
          // 审核卡投递在 conv-1，这句话是在另一个对话里说的
          conversationId: "conv-somewhere-else",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(reviewRow("review-1")).toMatchObject({ status: "approved" });
  });
});
