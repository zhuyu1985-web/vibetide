/**
 * 审核结果回传测试用的数据：审核人、渠道配置、稿件、作者的会话记录和一条待审的审核记录。
 *
 * 写入不依赖 PostgreSQL 的内存表，由调用方通过 vi.mock("@/db") 接入被测代码。
 */
import { articles } from "@/db/schema/articles";
import { channelConfigs } from "@/db/schema/channels";
import { channelSessions } from "@/db/schema/channel-sessions";
import { reviewResults } from "@/db/schema/reviews";
import { userProfiles } from "@/db/schema/users";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

export const ORG_ID = "org-a";
export const REVIEWER_ID = "user-reviewer";
export const ARTICLE_ID = "article-a";
export const ARTICLE_TITLE = "我市新增三条公交专线";
export const OTHER_ARTICLE_ID = "article-b";
export const OTHER_ARTICLE_TITLE = "新增专线途经的三个地铁站";
export const REVIEW_ID = "review-1";
export const SESSION_ID = "session-1";
/** 提交审核时留下的旧有效期，用来检验回推之后有没有延长 */
export const OLD_EXPIRY = new Date("2026-12-12T00:00:00.000Z");
export const SELECTED_TOPIC = { topicId: "topic-1", title: "我市新增三条公交专线" };

export const AUTHOR_THREAD = {
  platform: "dingtalk" as const,
  configId: "cfg-1",
  chatId: "chat-1",
  externalUserId: "author-1",
  channelSessionId: SESSION_ID,
};

export async function seedReviewer(mem: InMemoryDb) {
  await mem.seed(userProfiles, {
    id: REVIEWER_ID,
    organizationId: ORG_ID,
    displayName: "审核人",
    role: "editor",
    // 测试用的占位值，不是真实的密码哈希
    passwordHash: "argon2id$placeholder",
  });
}

/**
 * 作者已经把稿件提交给审核人，正在等结果。
 *   article 传对象时覆盖被审稿件的字段，传 null 表示被审稿件在稿库里已经不存在；
 *   session 传 null 表示作者的会话记录不存在；
 *   withConfig 传 false 表示作者的渠道配置已经删除。
 */
export async function seedSubmittedReview(
  mem: InMemoryDb,
  overrides: {
    article?: Record<string, unknown> | null;
    session?: Record<string, unknown> | null;
    review?: Record<string, unknown>;
    withConfig?: boolean;
  } = {},
) {
  if (overrides.withConfig !== false) {
    await mem.seed(channelConfigs, {
      id: "cfg-1",
      organizationId: ORG_ID,
      platform: "dingtalk",
      name: "钉钉机器人",
    });
  }
  if (overrides.article !== null) {
    await mem.seed(articles, {
      id: ARTICLE_ID,
      organizationId: ORG_ID,
      title: ARTICLE_TITLE,
      body: "我市今天起新增三条公交专线。",
      status: "reviewing",
      ...overrides.article,
    });
  }
  if (overrides.session !== null) {
    await mem.seed(channelSessions, {
      id: SESSION_ID,
      organizationId: ORG_ID,
      configId: "cfg-1",
      platform: "dingtalk",
      chatId: "chat-1",
      externalUserId: "author-1",
      status: "running",
      scenarioPhase: "review_pending",
      lastArticleId: ARTICLE_ID,
      loopContext: { reviewId: REVIEW_ID, selectedTopic: SELECTED_TOPIC },
      expiresAt: OLD_EXPIRY,
      ...overrides.session,
    });
  }
  await mem.seed(reviewResults, {
    id: REVIEW_ID,
    organizationId: ORG_ID,
    contentId: ARTICLE_ID,
    assigneeUserId: REVIEWER_ID,
    status: "pending",
    imThread: {
      author: AUTHOR_THREAD,
      reviewer: { kind: "cowork", userId: REVIEWER_ID, conversationId: "conv-1" },
    },
    ...overrides.review,
  });
}
