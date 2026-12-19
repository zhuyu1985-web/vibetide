/**
 * 内容生产流程里与审核相关的步骤：提交审核、改稿、转写、发布。
 *
 * 流程函数 runContentLoopStep 和它调用的数据访问函数按真实代码执行，表放在内存里。
 * 替换成固定返回的有：改稿和转写用的模型、写初稿用的两个工具、向栏目发稿的函数；
 * 向即时通信平台发消息替换成记录调用。退出流程、重新选题、选择发布渠道由编排函数处理，
 * 这里直接写入它处理之后的会话状态。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  invokeToolDirectly: vi.fn(),
  sendChannelMessage: vi.fn(),
  publishArticleToCms: vi.fn(),
}));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});
vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateText: mocks.generateText,
}));
vi.mock("@/lib/agent/model-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent/model-router")>()),
  getLanguageModel: () => ({ id: "fixed-model" }),
  getDefaultModel: () => "fixed-model",
}));
vi.mock("@/lib/agent/tool-registry", () => ({ invokeToolDirectly: mocks.invokeToolDirectly }));
vi.mock("@/lib/channels/session-webhook", () => ({ postToSessionWebhook: vi.fn() }));
vi.mock("@/lib/channels/outbound", () => ({ sendChannelMessage: mocks.sendChannelMessage }));
vi.mock("@/lib/cms", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cms")>()),
  publishArticleToCms: mocks.publishArticleToCms,
}));

import { articles } from "@/db/schema/articles";
import { articleVersions } from "@/db/schema/article-versions";
import { channelConfigs } from "@/db/schema/channels";
import { channelSessions } from "@/db/schema/channel-sessions";
import { conversationMessages, conversations } from "@/db/schema/conversations";
import { externalPublications } from "@/db/schema/external-publications";
import { reviewResults } from "@/db/schema/reviews";
import { userProfiles } from "@/db/schema/users";
import { updateSession } from "@/lib/dal/channel-sessions";
import { getPendingReviewForAssignee } from "@/lib/dal/review-results";
import { detectReviewDecision, resolveAndNotify } from "@/lib/channels/content-loop/review-followup";
import { runContentLoopStep } from "../content-loop-step";

type Step = Parameters<typeof runContentLoopStep>[0];
type SentMessage = { chatId: string; title: string; content: string };

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const ORG_ID = "org-a";
const SESSION_ID = "session-1";
const REVIEWER_ID = "user-reviewer";
const REVIEWER_NAME = "张编辑";
const ARTICLE_A = "article-a";
const ARTICLE_B = "article-b";
const TITLE_A = "我市新增三条公交专线";
const BODY_A = "我市今天起新增三条公交专线。";
const TITLE_A_REVISED = "我市新增三条公交专线（修订）";
const BODY_A_REVISED = "我市今天起新增三条公交专线，标题与正文的数字一致。";
const TITLE_B = "新增专线途经的三个地铁站";
const BODY_B = "三个地铁站的接驳方案。";
const ZH_ID = "article-zh";
const EN_TITLE = "Three New Bus Routes Launched in Our City";
const EN_TITLE_REVISED = "Three New Bus Routes Launched in Our City Today";
const EN_BODY = "The city launched three new bus routes today.";
const EN_BODY_REVISED = "The city has launched three new bus routes today.";

const channelCtx = {
  organizationId: ORG_ID,
  configId: "cfg-1",
  platform: "dingtalk" as const,
  chatId: "chat-1",
  externalUserId: "author-1",
};

const step = (name: Step["step"], extra: Partial<Step> = {}): Step => ({
  organizationId: ORG_ID,
  sessionId: SESSION_ID,
  step: name,
  channelCtx,
  ...extra,
});

/** 模型按固定文本返回：第一行是标题，空一行后是正文 */
const modelText = (title: string, body: string) => ({ text: `${title}\n\n${body}` });

function articleRow(id: string) {
  const row = current().rows(articles).find((item) => item.id === id);
  if (!row) throw new Error(`稿件 ${id} 不存在`);
  return row;
}

function versionChain(articleId: string) {
  return current()
    .rows(articleVersions)
    .filter((row) => row.articleId === articleId)
    .sort((x, y) => Number(x.versionNo) - Number(y.versionNo));
}

const sessionRow = () => current().rows(channelSessions)[0];

/** 发到作者会话里的消息，按发送顺序 */
const authorMessages = (): SentMessage[] =>
  mocks.sendChannelMessage.mock.calls.map(([message]) => message as SentMessage);

/** 审核人的工作台对话里的消息，按追加顺序 */
const reviewerMessages = (): Array<{ role: string; content: string }> =>
  current()
    .rows(conversationMessages)
    .filter((message) =>
      current().rows(conversations).some((convo) => convo.id === message.conversationId),
    )
    .map((message) => ({ role: message.role as string, content: message.content as string }));

/** 写初稿的两个工具：生成稿件返回固定文本，存入稿库返回指定的稿件标识 */
function draftToolReturns(articleId: string, title: string, body: string) {
  mocks.invokeToolDirectly.mockImplementation(async (tool: string) => {
    if (tool === "content_generate") {
      return { ok: true, result: { content: `${title}\n${body}`, wordCount: body.length } };
    }
    if (tool === "archive_to_drafts") {
      return { ok: true, result: { firstArticleId: articleId } };
    }
    throw new Error(`没有登记的工具 ${tool}`);
  });
}

async function seedChannelAndReviewer() {
  await current().seed(channelConfigs, { id: "cfg-1", organizationId: ORG_ID, platform: "dingtalk", name: "钉钉机器人" });
  await current().seed(userProfiles, {
    id: REVIEWER_ID,
    organizationId: ORG_ID,
    displayName: REVIEWER_NAME,
    role: "editor",
    // 测试用的占位值，不是真实的密码哈希
    passwordHash: "argon2id$placeholder",
  });
}

/** draftArticleId 是上下文里记下的中文母稿，转写始终从它进行 */
async function seedDraftingSession(
  selectedTopic: { title: string },
  lastArticleId: string | null,
  draftArticleId?: string,
) {
  await current().seed(channelSessions, {
    id: SESSION_ID,
    organizationId: ORG_ID,
    configId: "cfg-1",
    platform: "dingtalk",
    chatId: "chat-1",
    externalUserId: "author-1",
    status: "running",
    scenarioPhase: "drafting",
    lastArticleId,
    loopContext: {
      selectedTopic: { topicId: "topic-1", ...selectedTopic },
      selectedAngle: { idx: 1, label: "民生影响" },
      ...(draftArticleId ? { draftArticleId } : {}),
    },
  });
}

/** 审核人回复一句话：识别决定，取他最新的待审记录，落库并回推作者 */
async function reviewerReplies(text: string) {
  const decision = detectReviewDecision(text);
  if (!decision) throw new Error(`这句话没有识别出审核决定：${text}`);
  const pending = await getPendingReviewForAssignee(REVIEWER_ID, ORG_ID);
  if (!pending) throw new Error("审核人没有待审记录");
  return resolveAndNotify(pending.id, decision.decision, decision.reason, text);
}

/**
 * 稿件 A 已提交审核；作者在等待期间退出流程、另起了稿件 B。
 * 返回 A 的审核记录标识。
 */
async function submittedAThenDraftedB() {
  await seedChannelAndReviewer();
  await current().seed(articles, { id: ARTICLE_A, organizationId: ORG_ID, title: TITLE_A, body: BODY_A, status: "draft" });
  await current().seed(articles, { id: ARTICLE_B, organizationId: ORG_ID, title: TITLE_B, body: BODY_B, status: "draft" });
  await seedDraftingSession({ title: "我市新增三条公交专线" }, null);

  draftToolReturns(ARTICLE_A, TITLE_A, BODY_A);
  await runContentLoopStep(step("gen_draft"));
  await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));

  // 退出后重新选题：编排函数清掉上一轮的上下文和当前稿件，再写新的一篇
  await updateSession(SESSION_ID, {
    scenarioPhase: "drafting",
    lastArticleId: null,
    loopContext: { selectedTopic: { topicId: "topic-2", title: "地铁接驳" }, selectedAngle: { idx: 2, label: "出行提示" } },
  });
  draftToolReturns(ARTICLE_B, TITLE_B, BODY_B);
  await runContentLoopStep(step("gen_draft"));
  mocks.sendChannelMessage.mockClear();

  const review = current().rows(reviewResults)[0];
  return review.id as string;
}

const DOMESTIC = [{ idx: 1, catalogId: 11, appId: 2, siteId: 3, name: "要闻" }];
const OVERSEAS = [{ idx: 2, platform: "tiktok", name: "TikTok" }];

/** 作者选了发布渠道：编排函数把会话推进到发布阶段，渠道候选写进上下文 */
async function selectedDistribution(distribution: {
  domestic: typeof DOMESTIC;
  overseas: typeof OVERSEAS;
}) {
  await updateSession(SESSION_ID, {
    scenarioPhase: "publishing",
    loopContext: { ...(sessionRow().loopContext as object), pendingDistribution: distribution },
  });
}

beforeEach(() => {
  current().clear();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.sendChannelMessage.mockResolvedValue({ success: true });
  mocks.publishArticleToCms.mockResolvedValue({ publishedUrl: "https://cms.example.com/article" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("提交审核步骤", () => {
  it("取出会话的当前稿件建审核记录，作者端定位带着这条会话的标识；稿件置为审核中；任务卡追加到审核人的对话", async () => {
    await seedChannelAndReviewer();
    await current().seed(articles, {
      id: ARTICLE_A,
      organizationId: ORG_ID,
      title: TITLE_A,
      body: BODY_A,
      status: "draft",
      language: "zh",
    });
    await seedDraftingSession({ title: "我市新增三条公交专线" }, ARTICLE_A);

    await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));

    const review = current().rows(reviewResults)[0];
    expect(review).toMatchObject({
      organizationId: ORG_ID,
      contentId: ARTICLE_A,
      contentType: "article",
      assigneeUserId: REVIEWER_ID,
      status: "pending",
      imThread: {
        author: {
          platform: "dingtalk",
          configId: "cfg-1",
          chatId: "chat-1",
          externalUserId: "author-1",
          channelSessionId: SESSION_ID,
        },
        reviewer: { kind: "cowork", userId: REVIEWER_ID, conversationId: expect.any(String) },
      },
    });
    expect(articleRow(ARTICLE_A)).toMatchObject({ status: "reviewing" });
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "drafting",
      lastArticleId: ARTICLE_A,
      loopContext: expect.objectContaining({ reviewId: review.id }),
    });
    expect(reviewerMessages()).toHaveLength(1);
    expect(reviewerMessages()[0]).toMatchObject({ role: "assistant" });
    expect(reviewerMessages()[0].content).toContain(`**标题** ${TITLE_A}`);
    expect(reviewerMessages()[0].content).toContain("来自 author-1");
    expect(authorMessages()).toEqual([
      expect.objectContaining({
        chatId: "chat-1",
        title: "提交审核",
        content: `✅ 已提交给「${REVIEWER_NAME}」审核，结果出来第一时间通知你。`,
      }),
    ]);
  });

  it("会话里没有当前稿件，或者作者没有选定审核人时，不建审核记录", async () => {
    await seedChannelAndReviewer();
    await seedDraftingSession({ title: "我市新增三条公交专线" }, null);

    await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));
    await updateSession(SESSION_ID, { lastArticleId: ARTICLE_A });
    await runContentLoopStep(step("submit_review"));

    expect(current().rows(reviewResults)).toHaveLength(0);
    expect(authorMessages().map((message) => [message.title, message.content])).toEqual([
      ["提交审核", "提交失败，缺少稿件或审核人，请重试。"],
      ["提交审核", "提交失败，缺少稿件或审核人，请重试。"],
    ]);
  });

  it("当前稿件在稿库里找不到时不建审核记录", async () => {
    await seedChannelAndReviewer();
    await seedDraftingSession({ title: "我市新增三条公交专线" }, "article-missing");

    await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));

    expect(current().rows(reviewResults)).toHaveLength(0);
    expect(authorMessages()[0]).toMatchObject({ title: "提交审核", content: "找不到稿件，请重新发起。" });
  });
});

describe("驳回之后，修改落到被审稿件上", () => {
  it("作者另起一篇之后稿件 A 被驳回：会话的当前稿件改回 A，作者接着提的修改要求改的是 A，B 不变", async () => {
    await submittedAThenDraftedB();
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: ARTICLE_B });
    expect(versionChain(ARTICLE_A)).toHaveLength(1);
    mocks.generateText.mockResolvedValueOnce(modelText(TITLE_A_REVISED, BODY_A_REVISED));

    await reviewerReplies("驳回，标题里的数字与正文不一致");
    await runContentLoopStep(step("revise", { instruction: "把标题里的数字改成和正文一样" }));

    // 送给模型的是 A 的标题和正文，以及作者的修改要求
    const prompt = mocks.generateText.mock.calls[0][0].prompt as string;
    expect(prompt).toContain(`【当前标题】${TITLE_A}`);
    expect(prompt).toContain(`【当前正文】\n${BODY_A}`);
    expect(prompt).toContain("【修改要求】把标题里的数字改成和正文一样");
    expect(prompt).not.toContain(TITLE_B);

    expect(articleRow(ARTICLE_A)).toMatchObject({
      title: TITLE_A_REVISED,
      body: BODY_A_REVISED,
      wordCount: BODY_A_REVISED.length,
      version: 2,
      status: "draft",
    });
    expect(articleRow(ARTICLE_B)).toMatchObject({ title: TITLE_B, body: BODY_B, status: "draft", version: 1 });

    // 初稿那一版的正文是模型的完整产出，带着标题行；改稿那一版只有正文
    expect(versionChain(ARTICLE_A).map((v) => [v.versionNo, v.changeKind, v.changeInstruction, v.body])).toEqual([
      [1, "initial", null, `${TITLE_A}\n${BODY_A}`],
      [2, "rewrite", "把标题里的数字改成和正文一样", BODY_A_REVISED],
    ]);
    expect(versionChain(ARTICLE_B).map((v) => [v.versionNo, v.changeKind])).toEqual([[1, "initial"]]);

    expect(authorMessages().map((message) => message.title)).toEqual(["审核结果", "改稿"]);
    expect(authorMessages()[0].content).toContain(`审核驳回《${TITLE_A}》：标题里的数字与正文不一致`);
    expect(authorMessages()[1]).toMatchObject({ title: "改稿", content: expect.stringContaining(TITLE_A_REVISED) });
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: ARTICLE_A });
  });

  it("作者另起一篇之后稿件 A 被驳回，接着说转写：从 A 转写，新建的英文稿记录的母稿是 A，B 不变", async () => {
    await submittedAThenDraftedB();
    mocks.generateText.mockResolvedValueOnce(modelText(EN_TITLE, EN_BODY));

    await reviewerReplies("驳回，标题里的数字与正文不一致");
    await runContentLoopStep(step("translate", { targetLang: "en", targetLangLabel: "英文" }));

    // 转写步骤先读上下文里的中文母稿，再读会话的当前稿件
    const prompt = mocks.generateText.mock.calls[0][0].prompt as string;
    expect(prompt).toContain(`【中文标题】${TITLE_A}\n【中文正文】\n${BODY_A}`);
    expect(prompt).not.toContain(TITLE_B);
    const en = current().rows(articles).find((row) => row.language === "en") as { id: string };
    expect(articleRow(en.id)).toMatchObject({
      title: EN_TITLE,
      body: EN_BODY,
      language: "en",
      translatedFromArticleId: ARTICLE_A,
      status: "draft",
    });
    expect(versionChain(en.id).map((v) => [v.language, v.changeKind])).toEqual([["en", "translate"]]);
    expect(articleRow(ARTICLE_A)).toMatchObject({ title: TITLE_A, body: BODY_A, status: "draft" });
    expect(articleRow(ARTICLE_B)).toMatchObject({ title: TITLE_B, body: BODY_B, status: "draft" });
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "translating",
      lastArticleId: en.id,
      loopContext: expect.objectContaining({ draftArticleId: ARTICLE_A }),
    });
    expect(authorMessages().map((message) => message.title)).toEqual(["审核结果", "英文版"]);
  });

  it("改完的 A 再次提交后被通过：处理的是第二次建的审核记录，A 置为已通过，会话阶段置为已通过", async () => {
    await submittedAThenDraftedB();
    mocks.generateText.mockResolvedValueOnce(modelText(TITLE_A_REVISED, BODY_A_REVISED));
    await reviewerReplies("驳回，标题里的数字与正文不一致");
    await runContentLoopStep(step("revise", { instruction: "把标题里的数字改成和正文一样" }));
    mocks.sendChannelMessage.mockClear();

    await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));
    await reviewerReplies("通过");

    const reviews = current().rows(reviewResults);
    expect(reviews.map((review) => [review.contentId, review.status, review.decision])).toEqual([
      [ARTICLE_A, "rejected", "rejected"],
      [ARTICLE_A, "approved", "approved"],
    ]);
    expect(reviews[1].decisionTurns).toEqual([expect.objectContaining({ role: "reviewer", content: "通过" })]);
    expect(articleRow(ARTICLE_A)).toMatchObject({ status: "approved", title: TITLE_A_REVISED });
    expect(articleRow(ARTICLE_B)).toMatchObject({ status: "draft" });

    // 两次提交的任务卡都追加到审核人的同一个对话，第二张的标题是改后的
    expect(reviewerMessages().map((message) => message.content)).toEqual([
      expect.stringContaining(`**标题** ${TITLE_A}`),
      expect.stringContaining(`**标题** ${TITLE_A_REVISED}`),
    ]);
    expect(authorMessages().map((message) => [message.title, message.content])).toEqual([
      ["提交审核", `✅ 已提交给「${REVIEWER_NAME}」审核，结果出来第一时间通知你。`],
      ["审核结果", `✅ 你的稿件《${TITLE_A_REVISED}》已通过审核，可以发布了。说「发到X渠道」开始（发布功能即将上线）。`],
    ]);
    expect(sessionRow()).toMatchObject({ scenarioPhase: "approved", lastArticleId: ARTICLE_A });
    expect((sessionRow().loopContext as { reviewId?: string }).reviewId).toBeUndefined();
  });

  it("会话里没有当前稿件、稿件找不到、改稿失败时，各自回一张说明卡，不追加版本记录", async () => {
    await seedChannelAndReviewer();
    await seedDraftingSession({ title: "我市新增三条公交专线" }, null);

    await runContentLoopStep(step("revise", { instruction: "改短一点" }));
    expect(authorMessages().at(-1)).toMatchObject({ title: "改稿", content: "没有可改的稿件，请先生成初稿。" });

    await updateSession(SESSION_ID, { lastArticleId: "article-missing" });
    await runContentLoopStep(step("revise", { instruction: "改短一点" }));
    expect(authorMessages().at(-1)).toMatchObject({ title: "改稿", content: "找不到稿件，请重新发起。" });

    await current().seed(articles, { id: ARTICLE_A, organizationId: ORG_ID, title: TITLE_A, body: BODY_A, status: "draft" });
    await updateSession(SESSION_ID, { lastArticleId: ARTICLE_A });
    mocks.generateText.mockRejectedValueOnce(new Error("模型服务超时"));
    await runContentLoopStep(step("revise", { instruction: "改短一点" }));
    expect(authorMessages().at(-1)).toMatchObject({ title: "改稿", content: "改稿失败，请重说一次修改要求。" });

    expect(mocks.generateText).toHaveBeenCalledTimes(1);
    expect(articleRow(ARTICLE_A)).toMatchObject({ title: TITLE_A, body: BODY_A });
    expect(current().rows(articleVersions)).toHaveLength(0);
  });
});

describe("译稿被驳回", () => {
  const enArticleId = () => (current().rows(articles).find((row) => row.language === "en") as { id: string }).id;

  /** 中文稿写完，转写成英文，提交审核 */
  async function translatedAndSubmitted() {
    await seedChannelAndReviewer();
    await current().seed(articles, {
      id: ZH_ID,
      organizationId: ORG_ID,
      title: TITLE_A,
      body: BODY_A,
      status: "draft",
      language: "zh",
      version: 1,
    });
    await current().seed(articleVersions, {
      organizationId: ORG_ID,
      articleId: ZH_ID,
      versionNo: 1,
      language: "zh",
      title: TITLE_A,
      body: BODY_A,
      wordCount: BODY_A.length,
      changeKind: "initial",
    });
    await seedDraftingSession({ title: "我市新增三条公交专线" }, ZH_ID, ZH_ID);

    mocks.generateText.mockResolvedValueOnce(modelText(EN_TITLE, EN_BODY));
    await runContentLoopStep(step("translate", { targetLang: "en", targetLangLabel: "英文" }));
    await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));
    mocks.sendChannelMessage.mockClear();
  }

  it("转写从中文母稿进行：新建语言为英文的稿件并记录母稿标识，会话的当前稿件改为英文稿", async () => {
    await seedChannelAndReviewer();
    await current().seed(articles, { id: ZH_ID, organizationId: ORG_ID, title: TITLE_A, body: BODY_A, status: "draft", language: "zh" });
    await seedDraftingSession({ title: "我市新增三条公交专线" }, ZH_ID, ZH_ID);

    mocks.generateText.mockResolvedValueOnce(modelText(EN_TITLE, EN_BODY));
    await runContentLoopStep(step("translate", { targetLang: "en", targetLangLabel: "英文" }));

    expect(mocks.generateText.mock.calls[0][0].prompt).toContain(`【中文标题】${TITLE_A}\n【中文正文】\n${BODY_A}`);
    expect(articleRow(enArticleId())).toMatchObject({
      organizationId: ORG_ID,
      title: EN_TITLE,
      body: EN_BODY,
      wordCount: EN_BODY.length,
      language: "en",
      status: "draft",
      version: 1,
      translatedFromArticleId: ZH_ID,
    });
    expect(versionChain(enArticleId())).toEqual([
      expect.objectContaining({ versionNo: 1, language: "en", changeKind: "translate", title: EN_TITLE, body: EN_BODY }),
    ]);
    expect(articleRow(ZH_ID)).toMatchObject({ title: TITLE_A, body: BODY_A, language: "zh" });
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "translating",
      lastArticleId: enArticleId(),
      loopContext: expect.objectContaining({
        draftArticleId: ZH_ID,
        targetLanguage: { code: "en", label: "英文" },
      }),
    });
    expect(authorMessages()).toEqual([expect.objectContaining({ title: "英文版", content: expect.stringContaining(EN_TITLE) })]);
  });

  it("当前稿件已经是英文稿时再转写，仍然从中文母稿转写", async () => {
    await translatedAndSubmitted();
    const enId = enArticleId();
    // 前面那次转写也调用过模型，这里只看再转写这一次送去的内容
    mocks.generateText.mockClear();

    mocks.generateText.mockResolvedValueOnce(modelText(EN_TITLE, EN_BODY));
    await runContentLoopStep(step("translate", { targetLang: "en", targetLangLabel: "英文" }));

    expect(mocks.generateText.mock.calls[0][0].prompt).toContain(`【中文标题】${TITLE_A}`);
    expect(mocks.generateText.mock.calls[0][0].prompt).not.toContain(EN_BODY);
    expect(current().rows(articles).filter((row) => row.language === "en")).toHaveLength(2);
    expect(articleRow(enId)).toMatchObject({ body: EN_BODY });
  });

  it("英文稿被驳回后回到写稿阶段，当前稿件仍是英文稿；作者的修改落在英文稿上，中文母稿不变", async () => {
    await translatedAndSubmitted();
    const enId = enArticleId();
    expect(current().rows(reviewResults)[0]).toMatchObject({ contentId: enId, status: "pending" });
    expect(reviewerMessages()[0].content).toContain(`**标题** ${EN_TITLE}（en）`);

    // 作者此时又回到了中文稿上：会话的当前稿件是中文母稿
    await updateSession(SESSION_ID, { scenarioPhase: "drafting", lastArticleId: ZH_ID });
    mocks.generateText.mockResolvedValueOnce(modelText(EN_TITLE_REVISED, EN_BODY_REVISED));

    await reviewerReplies("打回，第三段的时态有错误");
    await runContentLoopStep(step("revise", { instruction: "修正第三段的时态" }));

    expect(articleRow(enId)).toMatchObject({
      title: EN_TITLE_REVISED,
      body: EN_BODY_REVISED,
      status: "draft",
      version: 2,
      translatedFromArticleId: ZH_ID,
    });
    expect(versionChain(enId).map((v) => [v.versionNo, v.changeKind, v.changeInstruction])).toEqual([
      [1, "translate", null],
      [2, "rewrite", "修正第三段的时态"],
    ]);
    expect(articleRow(ZH_ID)).toMatchObject({ title: TITLE_A, body: BODY_A, status: "draft", version: 1 });
    expect(versionChain(ZH_ID).map((v) => [v.versionNo, v.changeKind])).toEqual([[1, "initial"]]);

    expect(authorMessages().map((message) => message.title)).toEqual(["审核结果", "改稿（en）"]);
    expect(authorMessages()[0].content).toContain(`审核驳回《${EN_TITLE}》：第三段的时态有错误`);
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: enId });
  });

  it("转写失败时回一张说明卡，不新建稿件，会话不变", async () => {
    await seedChannelAndReviewer();
    await current().seed(articles, { id: ZH_ID, organizationId: ORG_ID, title: TITLE_A, body: BODY_A, status: "draft", language: "zh" });
    await seedDraftingSession({ title: "我市新增三条公交专线" }, ZH_ID, ZH_ID);
    mocks.generateText.mockRejectedValueOnce(new Error("模型服务超时"));

    await runContentLoopStep(step("translate", { targetLang: "en", targetLangLabel: "英文" }));

    expect(authorMessages()).toEqual([
      expect.objectContaining({ title: "转写", content: "转写失败，请说「重新翻译」重试。" }),
    ]);
    expect(current().rows(articles)).toHaveLength(1);
    expect(current().rows(articleVersions)).toHaveLength(0);
    expect(sessionRow()).toMatchObject({ scenarioPhase: "drafting", lastArticleId: ZH_ID });
  });
});

describe("作者另起一篇之后稿件 A 被通过", () => {
  /** 中文稿转写成英文并提交审核；作者在等待期间退出流程、另起了稿件 B。返回英文稿的标识 */
  async function translatedSubmittedThenDraftedB() {
    await seedChannelAndReviewer();
    await current().seed(articles, {
      id: ZH_ID,
      organizationId: ORG_ID,
      title: TITLE_A,
      body: BODY_A,
      status: "draft",
      language: "zh",
      version: 1,
    });
    await current().seed(articles, {
      id: ARTICLE_B,
      organizationId: ORG_ID,
      title: TITLE_B,
      body: BODY_B,
      status: "draft",
    });
    await seedDraftingSession({ title: "我市新增三条公交专线" }, ZH_ID, ZH_ID);
    mocks.generateText.mockResolvedValueOnce(modelText(EN_TITLE, EN_BODY));
    await runContentLoopStep(step("translate", { targetLang: "en", targetLangLabel: "英文" }));
    await runContentLoopStep(step("submit_review", { assigneeUserId: REVIEWER_ID, assigneeName: REVIEWER_NAME }));

    await updateSession(SESSION_ID, {
      scenarioPhase: "drafting",
      lastArticleId: null,
      loopContext: {
        selectedTopic: { topicId: "topic-2", title: "地铁接驳" },
        selectedAngle: { idx: 2, label: "出行提示" },
      },
    });
    draftToolReturns(ARTICLE_B, TITLE_B, BODY_B);
    await runContentLoopStep(step("gen_draft"));
    mocks.sendChannelMessage.mockClear();

    const en = current().rows(articles).find((row) => row.language === "en") as { id: string };
    return en.id;
  }

  it("作者说发布：发到栏目的是 A，B 没有经过审核，还是草稿；会话的当前稿件是 A", async () => {
    await submittedAThenDraftedB();
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "drafting",
      lastArticleId: ARTICLE_B,
      loopContext: expect.objectContaining({ draftArticleId: ARTICLE_B }),
    });

    await reviewerReplies("通过");
    await selectedDistribution({ domestic: DOMESTIC, overseas: [] });

    await runContentLoopStep(step("publish", { selectedIdx: [1] }));

    // 发布步骤先读上下文里的中文母稿，再读会话的当前稿件
    expect(mocks.publishArticleToCms).toHaveBeenCalledTimes(1);
    expect(mocks.publishArticleToCms.mock.calls[0][0]).toMatchObject({
      articleId: ARTICLE_A,
      target: { catalogId: 11, appId: 2, siteId: 3 },
    });
    expect(articleRow(ARTICLE_A)).toMatchObject({ status: "approved", title: TITLE_A, body: BODY_A });
    expect(articleRow(ARTICLE_B)).toMatchObject({ title: TITLE_B, body: BODY_B, status: "draft" });
    expect(current().rows(externalPublications)).toHaveLength(0);
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "analytics",
      lastArticleId: ARTICLE_A,
      loopContext: expect.objectContaining({ draftArticleId: ARTICLE_A }),
    });
    expect(authorMessages().map((message) => message.title)).toEqual(["审核结果", "发布"]);
  });

  it("提交的是英文译稿：国内栏目发中文母稿，海外平台标记英文译稿，B 还是草稿", async () => {
    const enId = await translatedSubmittedThenDraftedB();
    expect(current().rows(reviewResults)[0]).toMatchObject({ contentId: enId, status: "pending" });

    await reviewerReplies("通过");
    await selectedDistribution({ domestic: DOMESTIC, overseas: OVERSEAS });

    await runContentLoopStep(step("publish", { selectedIdx: [1, 2] }));

    expect(mocks.publishArticleToCms.mock.calls.map(([call]) => call.articleId)).toEqual([ZH_ID]);
    expect(articleRow(ZH_ID)).toMatchObject({ status: "approved" });
    expect(articleRow(enId)).toMatchObject({ status: "approved", externalPublishStatus: "pending_overseas" });
    expect(current().rows(externalPublications)).toEqual([
      expect.objectContaining({ articleId: enId, platform: "tiktok", status: "pending_overseas" }),
    ]);
    expect(articleRow(ARTICLE_B)).toMatchObject({ title: TITLE_B, body: BODY_B, status: "draft" });
    expect(sessionRow()).toMatchObject({
      scenarioPhase: "analytics",
      lastArticleId: enId,
      loopContext: expect.objectContaining({ draftArticleId: ZH_ID }),
    });
  });
});
