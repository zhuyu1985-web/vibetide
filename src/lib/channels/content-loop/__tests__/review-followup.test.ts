/**
 * 审核结果回传：识别审核人的回复 → 保存决定 → 把结果推回作者的即时通信会话并推进会话阶段。
 *
 * 向即时通信平台发消息的这一步替换成了记录调用的替身；其余（审核记录、稿件、会话记录）
 * 走不依赖 PostgreSQL 的内存表。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
const mocks = vi.hoisted(() => ({ sendChannelMessage: vi.fn() }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});
vi.mock("@/lib/channels/outbound", () => ({ sendChannelMessage: mocks.sendChannelMessage }));

import { articles } from "@/db/schema/articles";
import { channelSessions } from "@/db/schema/channel-sessions";
import { reviewResults } from "@/db/schema/reviews";
import { CONTENT_LOOP_TTL_MS } from "@/lib/dal/channel-sessions";
import { detectReviewDecision, resolveAndNotify } from "../review-followup";
import {
  ARTICLE_ID,
  ARTICLE_TITLE,
  OLD_EXPIRY,
  ORG_ID,
  OTHER_ARTICLE_ID,
  OTHER_ARTICLE_TITLE,
  REVIEW_ID,
  SELECTED_TOPIC,
  seedSubmittedReview,
} from "./review-fixture";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const sessionRow = () => current().rows(channelSessions)[0];
const reviewRow = () => current().rows(reviewResults)[0];
const articleRow = (id: string) => current().rows(articles).find((row) => row.id === id);
const sentToAuthor = () => mocks.sendChannelMessage.mock.calls.map(([call]) => call);
const expectExpiryExtended = (before: number, after: number) => {
  const expiresAt = (sessionRow().expiresAt as Date).getTime();
  expect(expiresAt).toBeGreaterThanOrEqual(before + CONTENT_LOOP_TTL_MS);
  expect(expiresAt).toBeLessThanOrEqual(after + CONTENT_LOOP_TTL_MS);
};

beforeEach(() => {
  current().clear();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.sendChannelMessage.mockResolvedValue({ success: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("detectReviewDecision：识别审核人的回复", () => {
  it("“通过”判为通过", () => {
    expect(detectReviewDecision("通过")).toEqual({ decision: "approved" });
    for (const text of ["同意", "批准", "可以发", "没问题，过了", "  放行  "]) {
      expect(detectReviewDecision(text), text).toEqual({ decision: "approved" });
    }
  });

  it("“驳回”后面的文字作为理由", () => {
    expect(detectReviewDecision("驳回，第二段的数据来源没有标注")).toEqual({
      decision: "rejected",
      reason: "第二段的数据来源没有标注",
    });
    expect(detectReviewDecision("打回：第三段的时态有错误")).toEqual({
      decision: "rejected",
      reason: "第三段的时态有错误",
    });
    expect(detectReviewDecision("退回 标题太长")).toEqual({ decision: "rejected", reason: "标题太长" });
  });

  it("“不通过”判为驳回：驳回类词语先于通过类词语检查", () => {
    expect(detectReviewDecision("不通过")).toEqual({ decision: "rejected" });
    expect(detectReviewDecision("不予通过")).toEqual({ decision: "rejected" });
    expect(detectReviewDecision("需修改")).toEqual({ decision: "rejected" });
    expect(detectReviewDecision("要修改")).toEqual({ decision: "rejected" });
  });

  it("只说了驳回、没有说理由时，理由为空", () => {
    expect(detectReviewDecision("驳回")).toEqual({ decision: "rejected" });
    expect(detectReviewDecision("打回")).toEqual({ decision: "rejected" });
  });

  it("既没有驳回类词语也没有通过类词语时，不识别为审核决定", () => {
    expect(detectReviewDecision("这篇的导语写得怎么样")).toBeNull();
    expect(detectReviewDecision("你好")).toBeNull();
    expect(detectReviewDecision("")).toBeNull();
  });

  it("识别只看词语本身（现状）：“通过率大概多少”也会被当成通过", () => {
    expect(detectReviewDecision("通过率大概多少")).toEqual({ decision: "approved" });
  });
});

describe("resolveAndNotify：审核人回复“通过”", () => {
  it("审核记录和稿件改为通过，作者收到可以发布的消息，会话阶段置为已通过", async () => {
    await seedSubmittedReview(current());
    const before = Date.now();

    const outcome = await resolveAndNotify(REVIEW_ID, "approved", undefined, "通过");

    expect(outcome).toEqual({ ok: true, articleTitle: ARTICLE_TITLE, decision: "approved", reason: undefined });
    expect(reviewRow()).toMatchObject({ status: "approved", decision: "approved", decisionReason: null });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "approved" });
    expect(sentToAuthor()).toEqual([
      {
        config: expect.objectContaining({ id: "cfg-1", platform: "dingtalk", organizationId: ORG_ID }),
        chatId: "chat-1",
        type: "markdown",
        title: "审核结果",
        content: `✅ 你的稿件《${ARTICLE_TITLE}》已通过审核，可以发布了。说「发到X渠道」开始（发布功能即将上线）。`,
      },
    ]);
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "approved",
      lastArticleId: ARTICLE_ID,
      loopContext: { reviewId: undefined, selectedTopic: SELECTED_TOPIC },
    });
    expectExpiryExtended(before, Date.now());
  });

  it("作者会话里已经是另一篇稿件时被通过：会话阶段置为已通过，当前稿件和中文母稿改回被审稿件，另一篇不受影响", async () => {
    await current().seed(articles, {
      id: OTHER_ARTICLE_ID,
      organizationId: ORG_ID,
      title: OTHER_ARTICLE_TITLE,
      body: "三个地铁站的接驳方案。",
      status: "draft",
      version: 1,
    });
    // 作者在等待审核期间退出流程、另起了一篇
    await seedSubmittedReview(current(), {
      session: {
        scenarioPhase: "drafting",
        lastArticleId: OTHER_ARTICLE_ID,
        loopContext: {
          reviewId: undefined,
          selectedTopic: { topicId: "topic-2", title: "另一条新闻" },
          draftArticleId: OTHER_ARTICLE_ID,
        },
      },
    });

    await resolveAndNotify(REVIEW_ID, "approved", undefined, "通过");

    // 发布步骤先读上下文里的中文母稿，再读会话的当前稿件。两处都是被审稿件，发布的才是它
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "approved",
      lastArticleId: ARTICLE_ID,
      loopContext: {
        reviewId: undefined,
        selectedTopic: { topicId: "topic-2", title: "另一条新闻" },
        draftArticleId: ARTICLE_ID,
      },
    });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "approved" });
    expect(articleRow(OTHER_ARTICLE_ID)).toMatchObject({
      title: OTHER_ARTICLE_TITLE,
      status: "draft",
      version: 1,
    });
    expect(sentToAuthor()[0].content).toContain(`你的稿件《${ARTICLE_TITLE}》已通过审核`);
  });
});

describe("resolveAndNotify：中文母稿取哪一篇", () => {
  const MASTER_ID = "article-zh-master";
  const onOtherArticle = {
    scenarioPhase: "drafting",
    lastArticleId: OTHER_ARTICLE_ID,
    loopContext: { draftArticleId: OTHER_ARTICLE_ID },
  };

  it.each([
    ["通过", "approved", "approved"],
    ["驳回", "rejected", "drafting"],
  ] as const)("被审稿件是译稿，审核人回复“%s”：当前稿件是译稿，中文母稿是译稿记录的母稿", async (text, decision, phase) => {
    await current().seed(articles, {
      id: MASTER_ID,
      organizationId: ORG_ID,
      title: ARTICLE_TITLE,
      status: "draft",
      language: "zh",
    });
    await seedSubmittedReview(current(), {
      article: { language: "en", translatedFromArticleId: MASTER_ID },
      session: onOtherArticle,
    });

    const outcome = await resolveAndNotify(REVIEW_ID, decision, undefined, text);

    expect(outcome).toMatchObject({ ok: true, decision });
    // 之后说转写时，转写步骤从中文母稿转写，不是把英文稿再翻译一遍
    expect(sessionRow()).toMatchObject({
      scenarioPhase: phase,
      lastArticleId: ARTICLE_ID,
      loopContext: { reviewId: undefined, draftArticleId: MASTER_ID },
    });
  });

});

describe("resolveAndNotify：被审稿件已经不在稿库里", () => {
  const NOTICE = "⚠️ 你提交审核的稿件已经不在稿件库里，无法按审核结果发布或修改。";

  // 会话的当前稿件这一列有外键，指向稿件表，稿件删除时自动置空。写入一个已经不存在的稿件，
  // 在 PostgreSQL 上会让这次更新失败。内存表不检查外键，下面的用例靠断言“没有写入这个标识”来保证。
  // 内存表里也不会自动置空，所以用例里直接把当前稿件写成 null。
  const sessionSnapshot = () => JSON.stringify(sessionRow());

  it.each([
    ["通过", "approved"],
    ["驳回", "rejected"],
  ] as const)("会话还在等这次审核，审核人回复“%s”：回到写稿阶段，当前稿件保持为空，作者收到说明", async (text, decision) => {
    await seedSubmittedReview(current(), {
      article: null,
      session: { lastArticleId: null, loopContext: { reviewId: REVIEW_ID, selectedTopic: SELECTED_TOPIC } },
    });
    const before = Date.now();

    const outcome = await resolveAndNotify(REVIEW_ID, decision, undefined, text);

    expect(outcome).toMatchObject({ ok: true, decision, articleTitle: "稿件" });
    expect(reviewRow()).toMatchObject({ status: decision, decision });
    expect(sentToAuthor()).toEqual([
      expect.objectContaining({ chatId: "chat-1", title: "审核结果", content: NOTICE }),
    ]);
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "drafting",
      lastArticleId: null,
      loopContext: { reviewId: undefined, selectedTopic: SELECTED_TOPIC },
    });
    expect((sessionRow().loopContext as { draftArticleId?: string }).draftArticleId).toBeUndefined();
    expectExpiryExtended(before, Date.now());
  });

  it("作者已经另起了一篇：会话完全不变，只给作者发说明", async () => {
    await current().seed(articles, {
      id: OTHER_ARTICLE_ID,
      organizationId: ORG_ID,
      title: OTHER_ARTICLE_TITLE,
      status: "draft",
    });
    await seedSubmittedReview(current(), {
      article: null,
      session: {
        scenarioPhase: "drafting",
        lastArticleId: OTHER_ARTICLE_ID,
        loopContext: { draftArticleId: OTHER_ARTICLE_ID },
      },
    });
    const before = sessionSnapshot();

    await resolveAndNotify(REVIEW_ID, "approved", undefined, "通过");

    expect(sessionSnapshot()).toBe(before);
    expect(sentToAuthor()).toEqual([expect.objectContaining({ title: "审核结果", content: NOTICE })]);
    expect(articleRow(OTHER_ARTICLE_ID)).toMatchObject({ status: "draft" });
  });

  it("会话在等的是另一篇稿件的审核：会话完全不变", async () => {
    await seedSubmittedReview(current(), {
      article: null,
      session: {
        lastArticleId: OTHER_ARTICLE_ID,
        loopContext: { reviewId: "review-other", selectedTopic: SELECTED_TOPIC },
      },
    });
    const before = sessionSnapshot();

    await resolveAndNotify(REVIEW_ID, "rejected", "标题太长", "驳回，标题太长");

    expect(sessionSnapshot()).toBe(before);
  });

  it("会话已经不在等待审核的阶段，上下文里还留着这次审核的记录标识：会话完全不变", async () => {
    await seedSubmittedReview(current(), {
      article: null,
      session: { scenarioPhase: "idle", loopContext: { reviewId: REVIEW_ID } },
    });
    const before = sessionSnapshot();

    await resolveAndNotify(REVIEW_ID, "approved", undefined, "通过");

    expect(sessionSnapshot()).toBe(before);
  });
});

describe("resolveAndNotify：审核人回复“驳回”", () => {
  it("审核记录记下驳回和理由，稿件退回草稿，作者收到带理由的消息，会话回到写稿阶段", async () => {
    await seedSubmittedReview(current());
    const before = Date.now();
    const reason = "第二段的数据来源没有标注";

    const outcome = await resolveAndNotify(REVIEW_ID, "rejected", reason, `驳回，${reason}`);

    expect(outcome).toEqual({ ok: true, articleTitle: ARTICLE_TITLE, decision: "rejected", reason });
    expect(reviewRow()).toMatchObject({
      status: "rejected",
      decision: "rejected",
      decisionReason: reason,
      decisionTurns: [{ role: "reviewer", content: `驳回，${reason}` }],
    });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "draft" });
    expect(sentToAuthor()).toEqual([
      expect.objectContaining({
        chatId: "chat-1",
        title: "审核结果",
        content: `❌ 审核驳回《${ARTICLE_TITLE}》：${reason}。已放回草稿，直接说怎么改，比如「第二段补一下数据来源」。`,
      }),
    ]);
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "drafting",
      lastArticleId: ARTICLE_ID,
      loopContext: { reviewId: undefined, selectedTopic: SELECTED_TOPIC },
    });
    expectExpiryExtended(before, Date.now());
  });

  it("作者会话里已经是另一篇稿件时被驳回：会话的当前稿件和中文母稿改回被审稿件，另一篇不受影响", async () => {
    await current().seed(articles, {
      id: OTHER_ARTICLE_ID,
      organizationId: ORG_ID,
      title: OTHER_ARTICLE_TITLE,
      body: "三个地铁站的接驳方案。",
      status: "draft",
      version: 1,
    });
    // 作者在等待审核期间退出流程、另起了一篇：会话在写稿阶段，当前稿件和中文母稿都是另一篇
    await seedSubmittedReview(current(), {
      session: {
        scenarioPhase: "drafting",
        lastArticleId: OTHER_ARTICLE_ID,
        loopContext: {
          reviewId: undefined,
          selectedTopic: { topicId: "topic-2", title: "另一条新闻" },
          draftArticleId: OTHER_ARTICLE_ID,
        },
      },
    });

    const outcome = await resolveAndNotify(REVIEW_ID, "rejected", "标题里的数字与正文不一致", "驳回，标题里的数字与正文不一致");

    expect(outcome).toMatchObject({ ok: true, decision: "rejected" });
    // 之后作者提修改要求时，改稿步骤读取会话的当前稿件；说转写时，转写步骤读取上下文里的中文母稿
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "drafting",
      lastArticleId: ARTICLE_ID,
      loopContext: {
        reviewId: undefined,
        selectedTopic: { topicId: "topic-2", title: "另一条新闻" },
        draftArticleId: ARTICLE_ID,
      },
    });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "draft" });
    expect(articleRow(OTHER_ARTICLE_ID)).toMatchObject({
      title: OTHER_ARTICLE_TITLE,
      body: "三个地铁站的接驳方案。",
      status: "draft",
      version: 1,
    });
    expect(sentToAuthor()[0].content).toContain(`审核驳回《${ARTICLE_TITLE}》：标题里的数字与正文不一致`);
  });
});

describe("resolveAndNotify：审核人回复“不通过”", () => {
  it("识别为驳回，理由为空；审核记录、稿件、作者会话的变化与驳回相同", async () => {
    await seedSubmittedReview(current());

    const decision = detectReviewDecision("不通过");
    expect(decision).toEqual({ decision: "rejected" });
    const outcome = await resolveAndNotify(REVIEW_ID, decision!.decision, decision!.reason, "不通过");

    expect(outcome).toEqual({ ok: true, articleTitle: ARTICLE_TITLE, decision: "rejected", reason: undefined });
    expect(reviewRow()).toMatchObject({
      status: "rejected",
      decision: "rejected",
      decisionReason: null,
      decisionTurns: [{ role: "reviewer", content: "不通过" }],
    });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "draft" });
    // 没有理由时，消息里不带理由那一段
    expect(sentToAuthor()[0].content).toBe(
      `❌ 审核驳回《${ARTICLE_TITLE}》。已放回草稿，直接说怎么改，比如「第二段补一下数据来源」。`,
    );
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: ARTICLE_ID });
  });
});

describe("resolveAndNotify：回推作者受阻时", () => {
  it("审核记录里没有作者端定位时只落库决定，不发消息，也不改会话", async () => {
    await seedSubmittedReview(current(), { review: { imThread: null } });

    const outcome = await resolveAndNotify(REVIEW_ID, "approved", undefined, "通过");

    expect(outcome).toMatchObject({ ok: true, decision: "approved" });
    expect(reviewRow()).toMatchObject({ status: "approved" });
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    expect(sessionRow()).toMatchObject({ scenarioPhase: "review_pending", lastArticleId: ARTICLE_ID, expiresAt: OLD_EXPIRY });
  });

  it("作者的渠道配置已经删除时不发消息，会话照常推进", async () => {
    await seedSubmittedReview(current(), { withConfig: false });

    await resolveAndNotify(REVIEW_ID, "rejected", "标题里的数字与正文不一致", "驳回，标题里的数字与正文不一致");

    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: ARTICLE_ID });
    expect(console.error).not.toHaveBeenCalled();
  });

  it("发消息出错时记录错误日志，会话照常推进", async () => {
    await seedSubmittedReview(current());
    mocks.sendChannelMessage.mockRejectedValue(new Error("钉钉接口超时"));

    const outcome = await resolveAndNotify(REVIEW_ID, "rejected", "标题里的数字与正文不一致", "驳回，标题里的数字与正文不一致");

    expect(outcome).toMatchObject({ ok: true, decision: "rejected" });
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls[0][0]).toBe("[review] 回链作者 IM 失败:");
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: ARTICLE_ID });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "draft" });
  });

  it("作者的会话记录已经不存在时消息照发，不报错", async () => {
    await seedSubmittedReview(current(), { session: null });

    const outcome = await resolveAndNotify(REVIEW_ID, "approved", undefined, "通过");

    expect(outcome).toMatchObject({ ok: true });
    expect(mocks.sendChannelMessage).toHaveBeenCalledTimes(1);
  });

  it("审核记录不存在时返回 ok 为 false，不发消息，也不改会话", async () => {
    await seedSubmittedReview(current());

    const outcome = await resolveAndNotify("review-missing", "approved", undefined, "通过");

    expect(outcome).toEqual({ ok: false, articleTitle: "", decision: "approved", reason: undefined });
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    expect(sessionRow()).toMatchObject({ scenarioPhase: "review_pending" });
    expect(articleRow(ARTICLE_ID)).toMatchObject({ status: "reviewing" });
  });
});
