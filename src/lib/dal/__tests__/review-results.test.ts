import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});

import { articles } from "@/db/schema/articles";
import { conversationMessages, conversations } from "@/db/schema/conversations";
import { reviewResults, type ReviewImThread } from "@/db/schema/reviews";
import { userProfiles } from "@/db/schema/users";
import * as cowork from "@/lib/dal/cowork-conversations";
import {
  createReviewForArticle,
  deliverReviewToReviewerCowork,
  getPendingReviewForAssignee,
  listReviewerCandidates,
  resolveReviewCore,
} from "../review-results";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const ORG_ID = "org-a";
const OTHER_ORG_ID = "org-b";
const REVIEWER = "user-reviewer";
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);
const rows = (table: Parameters<InMemoryDb["rows"]>[0]) => current().rows(table);
const byId = <T>(table: Parameters<InMemoryDb["rows"]>[0], id: string): T =>
  rows(table).find((row) => row.id === id) as T;

const AUTHOR_THREAD: ReviewImThread = {
  author: { platform: "dingtalk", configId: "cfg-1", chatId: "chat-1", externalUserId: "author-1" },
};

function seedUser(id: string, overrides: Record<string, unknown> = {}) {
  return current().seed(userProfiles, {
    id,
    organizationId: ORG_ID,
    displayName: `用户${id}`,
    role: "editor",
    // 测试用的占位值，不是真实的密码哈希
    passwordHash: "argon2id$placeholder",
    ...overrides,
  });
}

function seedArticle(id: string, overrides: Record<string, unknown> = {}) {
  return current().seed(articles, {
    id,
    organizationId: ORG_ID,
    title: `稿件${id}`,
    body: "正文",
    status: "draft",
    ...overrides,
  });
}

function seedReview(id: string, overrides: Record<string, unknown> = {}) {
  return current().seed(reviewResults, {
    id,
    organizationId: ORG_ID,
    contentId: "article-1",
    assigneeUserId: REVIEWER,
    status: "pending",
    ...overrides,
  });
}

function seedConversation(id: string, overrides: Record<string, unknown> = {}) {
  return current().seed(conversations, {
    id,
    organizationId: ORG_ID,
    userId: REVIEWER,
    title: `对话${id}`,
    lastMessageAt: hoursAgo(10),
    ...overrides,
  });
}

beforeEach(() => {
  current().clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("listReviewerCandidates：审核人候选", () => {
  it("列出本组织启用的真人账号，附待审条数，待审少的排前", async () => {
    await seedUser("user-busy");
    await seedUser("user-free");
    await seedUser("user-one");
    // 停用账号的密码哈希为空
    await seedUser("user-disabled", { passwordHash: null });
    await seedUser("user-other-org", { organizationId: OTHER_ORG_ID });
    await seedReview("review-busy-1", { assigneeUserId: "user-busy" });
    await seedReview("review-busy-2", { assigneeUserId: "user-busy" });
    await seedReview("review-one", { assigneeUserId: "user-one" });
    // 已处理的不计入待审
    await seedReview("review-decided", { assigneeUserId: "user-busy", status: "approved", decision: "approved" });
    // 别的组织的待审任务不计入
    await seedReview("review-other-org", { assigneeUserId: "user-other-org", organizationId: OTHER_ORG_ID });
    await seedReview("review-unassigned", { assigneeUserId: null });

    const candidates = await listReviewerCandidates(ORG_ID);

    expect(candidates.map((candidate) => [candidate.userId, candidate.pendingCount])).toEqual([
      ["user-free", 0],
      ["user-one", 1],
      ["user-busy", 2],
    ]);
    expect(candidates[0]).toMatchObject({ displayName: "用户user-free", role: "editor" });
  });
});

describe("createReviewForArticle：创建审核记录", () => {
  it("建一条待审记录，保存被审稿件、审核人和作者端定位，并把稿件状态改成 reviewing", async () => {
    await seedArticle("article-1", { status: "draft" });
    const issues = [
      { type: "factual", severity: "high" as const, location: "第二段", description: "数据没有来源", suggestion: "补充来源", resolved: false },
    ];
    const before = Date.now();

    const row = await createReviewForArticle({
      orgId: ORG_ID,
      articleId: "article-1",
      assigneeUserId: REVIEWER,
      imThread: AUTHOR_THREAD,
      issues,
      score: 72,
    });

    expect(row).toMatchObject({
      organizationId: ORG_ID,
      contentId: "article-1",
      contentType: "article",
      assigneeUserId: REVIEWER,
      imThread: AUTHOR_THREAD,
      status: "pending",
      issues,
      score: 72,
      decision: null,
      decidedAt: null,
      decisionTurns: [],
    });
    expect((row.createdAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(rows(reviewResults)).toHaveLength(1);
    expect(byId(articles, "article-1")).toMatchObject({ status: "reviewing" });
  });

  it("不传作者端定位时记为空，不影响建记录", async () => {
    await seedArticle("article-1");

    const row = await createReviewForArticle({ orgId: ORG_ID, articleId: "article-1", assigneeUserId: REVIEWER });

    expect(row).toMatchObject({ status: "pending", imThread: null, issues: [] });
  });
});

describe("getPendingReviewForAssignee：取审核人最新的待审记录", () => {
  it("取这位审核人在本组织最新创建的待审记录", async () => {
    await seedReview("review-older", { createdAt: hoursAgo(3) });
    await seedReview("review-newer", { createdAt: hoursAgo(1) });

    const pending = await getPendingReviewForAssignee(REVIEWER, ORG_ID);

    expect(pending?.id).toBe("review-newer");
  });

  it("已处理的、分给别人的、别的组织的待审记录都不算", async () => {
    await seedReview("review-older", { createdAt: hoursAgo(3) });
    await seedReview("review-decided", { createdAt: hoursAgo(1), status: "rejected", decision: "rejected" });
    await seedReview("review-other-reviewer", { assigneeUserId: "user-chief", createdAt: hoursAgo(0.8) });
    await seedReview("review-other-org", { organizationId: OTHER_ORG_ID, createdAt: hoursAgo(0.7) });

    expect((await getPendingReviewForAssignee(REVIEWER, ORG_ID))?.id).toBe("review-older");
    expect(await getPendingReviewForAssignee("user-nobody", ORG_ID)).toBeNull();
  });
});

describe("resolveReviewCore：审核决定落库", () => {
  const reviewerThread: ReviewImThread = {
    ...AUTHOR_THREAD,
    reviewer: { kind: "cowork", userId: REVIEWER, conversationId: "conv-1" },
  };

  it("通过：记下决定和时间，把审核人的这句话追加到对话轮次，稿件状态改为 approved，返回作者端定位", async () => {
    await seedArticle("article-1", { status: "reviewing" });
    await seedReview("review-1", {
      imThread: reviewerThread,
      decisionTurns: [{ role: "author", content: "请审核", at: "2026-12-19T01:00:00.000Z" }],
    });
    const before = Date.now();

    const result = await resolveReviewCore("review-1", "approved", undefined, "通过");

    expect(result).toEqual({
      reviewId: "review-1",
      articleId: "article-1",
      decision: "approved",
      reason: undefined,
      imThread: reviewerThread,
    });
    const review = byId<{ status: string; decision: string; decisionReason: string | null; decidedAt: Date; decisionTurns: unknown[] }>(
      reviewResults,
      "review-1",
    );
    expect(review).toMatchObject({ status: "approved", decision: "approved", decisionReason: null });
    expect(review.decidedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(review.decisionTurns).toHaveLength(2);
    expect(review.decisionTurns[1]).toMatchObject({ role: "reviewer", content: "通过" });
    expect(byId(articles, "article-1")).toMatchObject({ status: "approved" });
  });

  it("驳回：记下驳回和理由，稿件状态改回 draft", async () => {
    await seedArticle("article-1", { status: "reviewing" });
    await seedReview("review-1", { imThread: reviewerThread });

    const result = await resolveReviewCore("review-1", "rejected", "第二段的数据来源没有标注", "驳回，第二段的数据来源没有标注");

    expect(result).toMatchObject({ decision: "rejected", reason: "第二段的数据来源没有标注" });
    expect(byId(reviewResults, "review-1")).toMatchObject({
      status: "rejected",
      decision: "rejected",
      decisionReason: "第二段的数据来源没有标注",
      decisionTurns: [{ role: "reviewer", content: "驳回，第二段的数据来源没有标注" }],
    });
    expect(byId(articles, "article-1")).toMatchObject({ status: "draft" });
  });

  it("没有留痕文本时，原有的对话轮次不变", async () => {
    const turns = [{ role: "author", content: "请审核", at: "2026-12-19T01:00:00.000Z" }];
    await seedArticle("article-1", { status: "reviewing" });
    await seedReview("review-1", { decisionTurns: turns });

    await resolveReviewCore("review-1", "approved");

    expect(byId<{ decisionTurns: unknown[] }>(reviewResults, "review-1").decisionTurns).toEqual(turns);
  });

  it("审核记录不存在时返回 null，不改动任何数据", async () => {
    await seedArticle("article-1", { status: "reviewing" });

    expect(await resolveReviewCore("review-missing", "approved", undefined, "通过")).toBeNull();
    expect(byId(articles, "article-1")).toMatchObject({ status: "reviewing" });
  });
});

describe("deliverReviewToReviewerCowork：投递审核卡", () => {
  const CARD = "【审核任务】《我市新增三条公交专线》\n请回复“通过”或“驳回：理由”";

  it("审核人有活跃对话时，卡片追加到最近一次有消息的对话，并把审核端定位写回审核记录", async () => {
    await seedReview("review-1", { imThread: AUTHOR_THREAD });
    await seedConversation("conv-old", { lastMessageAt: hoursAgo(5) });
    await seedConversation("conv-recent", { lastMessageAt: hoursAgo(1) });
    // 别的组织里同一个人的对话不会被用到
    await seedConversation("conv-other-org", { organizationId: OTHER_ORG_ID, lastMessageAt: hoursAgo(0.1) });
    const before = Date.now();

    const conversationId = await deliverReviewToReviewerCowork(ORG_ID, REVIEWER, "review-1", CARD);

    expect(conversationId).toBe("conv-recent");
    expect(rows(conversationMessages)).toHaveLength(1);
    expect(rows(conversationMessages)[0]).toMatchObject({
      conversationId: "conv-recent",
      role: "assistant",
      kind: "text",
      content: CARD,
    });
    expect(byId<{ imThread: unknown }>(reviewResults, "review-1").imThread).toEqual({
      ...AUTHOR_THREAD,
      reviewer: { kind: "cowork", userId: REVIEWER, conversationId: "conv-recent" },
    });
    // 这次追加把该对话的最近消息时间顶到当前
    const recent = byId<{ lastMessageAt: Date }>(conversations, "conv-recent");
    expect(recent.lastMessageAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("置顶的对话排在普通对话前面，即使普通对话的消息更新", async () => {
    await seedReview("review-1");
    await seedConversation("conv-pinned", { pinnedAt: hoursAgo(50), lastMessageAt: hoursAgo(40) });
    await seedConversation("conv-recent", { lastMessageAt: hoursAgo(1) });

    const conversationId = await deliverReviewToReviewerCowork(ORG_ID, REVIEWER, "review-1", CARD);

    expect(conversationId).toBe("conv-pinned");
  });

  it("已归档的对话不参与选择", async () => {
    await seedReview("review-1");
    await seedConversation("conv-archived", { status: "archived", lastMessageAt: hoursAgo(1) });
    await seedConversation("conv-active", { lastMessageAt: hoursAgo(9) });

    expect(await deliverReviewToReviewerCowork(ORG_ID, REVIEWER, "review-1", CARD)).toBe("conv-active");
  });

  it("审核人没有活跃对话时新建一个，标题是“审核任务”", async () => {
    await seedReview("review-1");

    const conversationId = await deliverReviewToReviewerCowork(ORG_ID, REVIEWER, "review-1", CARD);

    const created = rows(conversations);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      id: conversationId,
      organizationId: ORG_ID,
      userId: REVIEWER,
      title: "审核任务",
      status: "active",
    });
    expect(rows(conversationMessages)[0]).toMatchObject({ conversationId, role: "assistant", content: CARD });
    expect(byId<{ imThread: unknown }>(reviewResults, "review-1").imThread).toEqual({
      reviewer: { kind: "cowork", userId: REVIEWER, conversationId },
    });
  });

  it("投递过程出错时返回 null 并记录错误日志，不抛出", async () => {
    await seedReview("review-1");
    await seedConversation("conv-1");
    vi.spyOn(cowork, "appendMessage").mockRejectedValue(new Error("数据库连接断开"));

    const conversationId = await deliverReviewToReviewerCowork(ORG_ID, REVIEWER, "review-1", CARD);

    expect(conversationId).toBeNull();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.error).mock.calls[0][0]).toBe("[review] 投递审核卡到 cowork 失败:");
    expect(byId<{ imThread: unknown }>(reviewResults, "review-1").imThread).toBeNull();
  });
});
