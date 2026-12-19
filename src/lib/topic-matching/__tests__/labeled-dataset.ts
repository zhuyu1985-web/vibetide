/**
 * 同题匹配与漏选题识别的测试数据：对标账号、对标稿件、本账号稿件，以及人工标注。
 *
 * 标注有两种：
 *   - sameTopicAs：对标稿件相对某一篇本账号稿件，是不是同一新闻事件（同题 / 非同题）。
 *     用于正向匹配（find-matches）。
 *   - missedTopic：对标稿件报道的话题，本账号有没有报道过（疑似漏选题 / 已覆盖）。
 *     用于反向识别（missed-topic-finder）。
 *
 * 数据按 2026-12 的几条新闻编排：台风梅花登陆、C919 开通国际航线、
 * 杭州亚运会场馆开放、神舟二十号出舱。标题里特意放了几种情况：
 * 同一事件但标题改写很大、只在摘要里出现关键词、关键词相同但事件不同、
 * 同一话题被多家对标账号报道、标题规范化后才能对上。
 */
import { benchmarkAccounts, benchmarkPosts, myPosts } from "@/db/schema/topic-compare-v2";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

export const ORG_ID = "org-a";
export const OTHER_ORG_ID = "org-b";

export const hoursAgo = (hours: number, base = Date.now()): Date =>
  new Date(base - hours * 3_600_000);

export const ACCOUNT = {
  cctv: "acc-cctv-news",
  scdaily: "acc-sichuan-daily",
  stdaily: "acc-science-daily",
  ownCity: "acc-own-city",
  otherOrg: "acc-other-org",
  disabled: "acc-disabled",
} as const;

export const accounts: Array<Record<string, unknown>> = [
  { id: ACCOUNT.cctv, organizationId: null, isPreset: true, platform: "weibo", level: "central", handle: "央视新闻", name: "央视新闻" },
  { id: ACCOUNT.scdaily, organizationId: null, isPreset: true, platform: "wechat", level: "provincial", handle: "四川日报", name: "四川日报" },
  { id: ACCOUNT.stdaily, organizationId: null, isPreset: true, platform: "website", level: "industry", handle: "科技日报", name: "科技日报" },
  { id: ACCOUNT.ownCity, organizationId: ORG_ID, isPreset: false, platform: "douyin", level: "city", handle: "chengdu-shangbao", name: "成都商报" },
  { id: ACCOUNT.otherOrg, organizationId: OTHER_ORG_ID, isPreset: false, platform: "weibo", level: "city", handle: "other-org-outlet", name: "别家媒体的对标号" },
  { id: ACCOUNT.disabled, organizationId: null, isPreset: true, platform: "weibo", level: "central", handle: "retired-account", name: "已停用的对标号", isEnabled: false },
];

export type SameTopicLabel = "同题" | "非同题";
export type MissedTopicLabel = "疑似漏选题" | "已覆盖";

export const MY_POST = {
  typhoon: "my-post-typhoon",
  c919: "my-post-c919",
  asianGames: "my-post-asian-games",
  shenzhou: "my-post-shenzhou",
} as const;
export type MyPostId = (typeof MY_POST)[keyof typeof MY_POST];
export type MyPostKey = keyof typeof MY_POST;

export const BP = {
  typhoonCctv: "bp-typhoon-cctv",
  typhoonRewritten: "bp-typhoon-rewritten",
  typhoonAi: "bp-typhoon-ai",
  typhoonOwn: "bp-typhoon-own",
  typhoonSummary: "bp-typhoon-summary",
  emergency: "bp-emergency",
  c919: "bp-c919",
  c919Year: "bp-c919-year",
  c919Routes: "bp-c919-routes",
  asianGames: "bp-asian-games",
  asianGamesLate: "bp-asian-games-late",
  shenzhouA: "bp-shenzhou-a",
  shenzhouB: "bp-shenzhou-b",
  flash: "bp-flash",
  otherOrg: "bp-other-org",
  disabled: "bp-disabled",
  tooOld: "bp-too-old",
} as const;
export type BenchmarkPostId = (typeof BP)[keyof typeof BP];

export const MY_POST_TITLES: Record<MyPostId, string> = {
  [MY_POST.typhoon]: "台风梅花登陆浙江沿海 多地停课",
  [MY_POST.c919]: "国产大飞机C919开通首条国际航线",
  [MY_POST.asianGames]: "杭州 亚运会场馆赛后向公众开放",
  [MY_POST.shenzhou]: "神舟二十号乘组圆满完成第三次出舱活动！",
};

interface LabeledBenchmarkPost {
  id: BenchmarkPostId;
  accountId: string;
  title: string;
  summary?: string;
  body?: string;
  /** 距离基准时间的小时数 */
  hoursAgo: number;
  views?: number;
  likes?: number;
  /** 相对各篇本账号稿件的人工标注 */
  sameTopicAs: Partial<Record<MyPostId, SameTopicLabel>>;
  /** 这篇对标稿件报道的话题，本账号有没有报道过 */
  missedTopic: MissedTopicLabel;
}

export const labeledBenchmarkPosts: LabeledBenchmarkPost[] = [
  // ── 台风梅花：四篇同题，标题差异逐篇变大 ──
  {
    id: BP.typhoonCctv,
    accountId: ACCOUNT.cctv,
    title: "台风梅花登陆浙江 沿海多地停课",
    hoursAgo: 0.5,
    sameTopicAs: { [MY_POST.typhoon]: "同题" },
    missedTopic: "已覆盖",
  },
  {
    // 同一事件，但标题里没有"台风梅花"四个字连写，检索词召回不到
    id: BP.typhoonRewritten,
    accountId: ACCOUNT.scdaily,
    title: "“梅花”来袭：浙江沿海多条航线停航",
    hoursAgo: 0.33,
    views: 99999,
    likes: 5000,
    sameTopicAs: { [MY_POST.typhoon]: "同题" },
    missedTopic: "已覆盖",
  },
  {
    // 同一个台风，报的是预报技术，事件不同
    id: BP.typhoonAi,
    accountId: ACCOUNT.stdaily,
    title: "台风梅花路径预报：AI 模型提升预报精度",
    hoursAgo: 0.66,
    views: 1500,
    likes: 99,
    sameTopicAs: { [MY_POST.typhoon]: "非同题" },
    missedTopic: "疑似漏选题",
  },
  {
    id: BP.typhoonOwn,
    accountId: ACCOUNT.ownCity,
    title: "台风梅花登陆浙江 多地停课一天",
    hoursAgo: 0.17,
    sameTopicAs: { [MY_POST.typhoon]: "同题" },
    missedTopic: "已覆盖",
  },
  {
    // 标题里没有关键词，关键词只在摘要里
    id: BP.typhoonSummary,
    accountId: ACCOUNT.cctv,
    title: "台风来了",
    summary: "台风梅花登陆后，浙江多地停课",
    hoursAgo: 1,
    sameTopicAs: { [MY_POST.typhoon]: "同题" },
    missedTopic: "已覆盖",
  },
  {
    // 关键词相同（多地停课），但不是同一个事件
    id: BP.emergency,
    accountId: ACCOUNT.scdaily,
    title: "多地停课背后的应急响应机制",
    hoursAgo: 5,
    sameTopicAs: { [MY_POST.typhoon]: "非同题" },
    missedTopic: "疑似漏选题",
  },

  // ── C919：标题与本账号完全相同 ──
  {
    id: BP.c919,
    accountId: ACCOUNT.cctv,
    title: "国产大飞机C919开通首条国际航线",
    hoursAgo: 5,
    sameTopicAs: { [MY_POST.c919]: "同题" },
    missedTopic: "已覆盖",
  },

  // ── C919 商业运营周年：本账号没有报道，两家对标账号的标题不同 ──
  {
    // 与本账号 C919 稿件的关键词相同，报道的是另一件事
    id: BP.c919Year,
    accountId: ACCOUNT.cctv,
    title: "国产大飞机C919累计商业运营满一周年",
    hoursAgo: 30,
    sameTopicAs: { [MY_POST.c919]: "非同题" },
    missedTopic: "疑似漏选题",
  },
  {
    // 与上一篇是同一话题，标题不同：扩展漏选题时应并入同一条
    id: BP.c919Routes,
    accountId: ACCOUNT.scdaily,
    title: "国产大飞机C919执飞航线突破100条",
    hoursAgo: 30.5,
    sameTopicAs: { [MY_POST.c919]: "非同题" },
    missedTopic: "疑似漏选题",
  },

  // ── 杭州亚运会场馆 ──
  {
    id: BP.asianGames,
    accountId: ACCOUNT.stdaily,
    title: "杭州亚运会场馆赛后向公众开放",
    hoursAgo: 4,
    sameTopicAs: { [MY_POST.asianGames]: "同题" },
    missedTopic: "已覆盖",
  },
  {
    // 同一件事，发布时间与本账号稿件相差 97 小时，超出正向匹配的 72 小时时间窗；
    // 本账号标题里有一个空格，要规范化之后才能对上
    id: BP.asianGamesLate,
    accountId: ACCOUNT.ownCity,
    title: "杭州亚运会场馆赛后向公众开放",
    hoursAgo: 100,
    sameTopicAs: { [MY_POST.asianGames]: "同题" },
    missedTopic: "已覆盖",
  },

  // ── 神舟二十号出舱：两家对标账号报道，本账号 10 天前报道过 ──
  {
    id: BP.shenzhouA,
    accountId: ACCOUNT.cctv,
    title: "神舟二十号乘组圆满完成第三次出舱活动",
    hoursAgo: 6,
    views: 50000,
    likes: 3000,
    sameTopicAs: { [MY_POST.shenzhou]: "同题" },
    missedTopic: "已覆盖",
  },
  {
    id: BP.shenzhouB,
    accountId: ACCOUNT.scdaily,
    title: "神舟二十号乘组圆满完成第三次出舱活动！",
    hoursAgo: 5.5,
    views: 12000,
    likes: 800,
    sameTopicAs: { [MY_POST.shenzhou]: "同题" },
    missedTopic: "已覆盖",
  },

  // ── 标题只有两个字：无法凭标题判断本账号是否报道过 ──
  {
    id: BP.flash,
    accountId: ACCOUNT.cctv,
    title: "快讯",
    hoursAgo: 7,
    views: 200,
    sameTopicAs: {},
    missedTopic: "疑似漏选题",
  },

  // ── 以下三篇用来验证范围：不属于本账号的检索范围 ──
  {
    id: BP.otherOrg,
    accountId: ACCOUNT.otherOrg,
    title: "神舟二十号乘组圆满完成第三次出舱活动",
    hoursAgo: 6,
    sameTopicAs: {},
    missedTopic: "疑似漏选题",
  },
  {
    id: BP.disabled,
    accountId: ACCOUNT.disabled,
    title: "神舟二十号乘组圆满完成第三次出舱活动",
    hoursAgo: 6,
    sameTopicAs: {},
    missedTopic: "疑似漏选题",
  },
  {
    id: BP.tooOld,
    accountId: ACCOUNT.cctv,
    title: "二十天前的旧稿",
    hoursAgo: 20 * 24,
    sameTopicAs: {},
    missedTopic: "疑似漏选题",
  },
];

/** 不属于本账号检索范围的三篇：账号属于别的组织、账号已停用、发布时间超出范围 */
export const OUT_OF_SCOPE_POSTS: ReadonlySet<BenchmarkPostId> = new Set([
  BP.otherOrg,
  BP.disabled,
  BP.tooOld,
]);

export const myPostHoursAgo: Record<MyPostId, number> = {
  [MY_POST.typhoon]: 1,
  [MY_POST.c919]: 2,
  [MY_POST.asianGames]: 3,
  [MY_POST.shenzhou]: 10 * 24,
};

/** 写入全部账号、对标稿件和本账号稿件。返回这次写入用的基准时间 */
export async function seedLabeledDataset(mem: InMemoryDb, base = Date.now()): Promise<number> {
  await mem.seed(benchmarkAccounts, ...accounts);
  await mem.seed(
    benchmarkPosts,
    ...labeledBenchmarkPosts.map((post) => ({
      id: post.id,
      benchmarkAccountId: post.accountId,
      title: post.title,
      summary: post.summary ?? null,
      body: post.body ?? null,
      sourceUrl: `https://example.com/${post.accountId}/${post.id}`,
      publishedAt: hoursAgo(post.hoursAgo, base),
      views: post.views ?? 0,
      likes: post.likes ?? 0,
    })),
  );
  await mem.seed(
    myPosts,
    ...(Object.keys(MY_POST) as MyPostKey[]).map((key) => ({
      id: MY_POST[key],
      organizationId: ORG_ID,
      title: MY_POST_TITLES[MY_POST[key]],
      body: `${MY_POST_TITLES[MY_POST[key]]}。本账号记者报道。`,
      publishedAt: hoursAgo(myPostHoursAgo[MY_POST[key]], base),
    })),
  );
  return base;
}

export const labeledPost = (id: BenchmarkPostId): LabeledBenchmarkPost => {
  const post = labeledBenchmarkPosts.find((item) => item.id === id);
  if (!post) throw new Error(`测试数据里没有对标稿件 ${id}`);
  return post;
};
