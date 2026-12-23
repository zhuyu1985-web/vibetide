/**
 * 在带人工标注的数据集上依次执行正向匹配、反向识别和漏选题扩展，把结果与人工标注逐条对照。
 *
 * 模型的返回是按稿件标题登记的固定结果（见 MODEL_JUDGMENTS）。下面的计数说明的是：
 * 检索词召回、时间窗、相似度阈值、标题指纹这些确定性环节在这份数据上各留下了什么结果。
 * 它们不是对真实模型判断准确率的测量。
 */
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

import { missedTopics } from "@/db/schema/topic-compare-v2";
import { expandMissedTopic } from "../expand-missed-topic";
import { findSameTopicMatches } from "../find-matches";
import { extractKeywords, recallCandidates } from "../keyword-recall";
import { detectMissedTopicsForOrg } from "../missed-topic-finder";
import {
  BP,
  hoursAgo,
  labeledBenchmarkPosts,
  labeledPost,
  MY_POST,
  MY_POST_TITLES,
  myPostHoursAgo,
  ORG_ID,
  OUT_OF_SCOPE_POSTS,
  seedLabeledDataset,
  type BenchmarkPostId,
  type MyPostId,
  type MyPostKey,
  type SameTopicLabel,
} from "./labeled-dataset";
import { scriptedModel, type ScriptedJudgments } from "./scripted-model";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const MY_POST_KEYS = Object.keys(MY_POST) as MyPostKey[];

/** 模型替身的登记表：键是送进模型的那一篇的标题 */
const MODEL_JUDGMENTS: ScriptedJudgments = {
  [MY_POST_TITLES[MY_POST.typhoon]]: {
    matched: [
      { candidateId: BP.typhoonCctv, similarityScore: 0.95, reason: "同一台风登陆事件" },
      { candidateId: BP.typhoonOwn, similarityScore: 0.9, reason: "同一登陆事件" },
      // 同一个台风，但稿件只有一句话，相似度不到 0.65
      { candidateId: BP.typhoonSummary, similarityScore: 0.6, reason: "只说了同一个台风" },
    ],
    overallTopic: "台风梅花登陆浙江",
  },
  [MY_POST_TITLES[MY_POST.c919]]: {
    matched: [{ candidateId: BP.c919, similarityScore: 0.98, reason: "同一条航线开通" }],
    overallTopic: "C919开通首条国际航线",
  },
  [MY_POST_TITLES[MY_POST.asianGames]]: {
    matched: [{ candidateId: BP.asianGames, similarityScore: 0.93, reason: "同一场馆开放" }],
    overallTopic: "亚运会场馆赛后开放",
  },
  // 漏选题扩展：锚点是“C919 商业运营满一周年”这篇
  [labeledPost(BP.c919Year).title]: {
    matched: [
      { candidateId: BP.c919Routes, similarityScore: 0.85, reason: "都是 C919 机队运营进展" },
      // 机型相同，事件不同，不到扩展用的阈值 0.7
      { candidateId: BP.c919, similarityScore: 0.5, reason: "只是同一个机型" },
    ],
    overallTopic: "C919商业运营进展",
  },
  // 漏选题扩展：锚点是““梅花”来袭：浙江沿海多条航线停航”这篇，标题带中文引号
  [labeledPost(BP.typhoonRewritten).title]: {
    matched: [
      { candidateId: BP.typhoonCctv, similarityScore: 0.9, reason: "同一台风登陆事件" },
      { candidateId: BP.typhoonOwn, similarityScore: 0.88, reason: "同一登陆事件" },
      { candidateId: BP.typhoonSummary, similarityScore: 0.8, reason: "同一登陆事件的一句话报道" },
      // 同一个台风，报的是预报技术，事件不同，不到扩展用的阈值 0.7
      { candidateId: BP.typhoonAi, similarityScore: 0.4, reason: "只是同一个台风" },
    ],
    overallTopic: "台风梅花登陆浙江",
  },
};

let base: number;

async function recallFor(myPost: MyPostId, timeWindowHours = 72) {
  const candidates = await recallCandidates({
    orgId: ORG_ID,
    title: MY_POST_TITLES[myPost],
    publishedAt: hoursAgo(myPostHoursAgo[myPost], base),
    topK: 30,
    timeWindowHours,
  });
  return candidates.map((candidate) => candidate.id);
}

async function matchAllMyPosts() {
  const matched = new Map<MyPostId, string[]>();
  for (const key of MY_POST_KEYS) {
    const result = await findSameTopicMatches({ orgId: ORG_ID, myPostId: MY_POST[key] });
    expect(result.cached).toBe(false);
    matched.set(MY_POST[key], result.matches.map((match) => match.benchmarkPostId).sort());
  }
  return matched;
}

/** 人工标注为同一事件的本账号稿件与对标稿件组合 */
function labeledSameTopicPairs() {
  return labeledBenchmarkPosts.flatMap((post) =>
    (Object.entries(post.sameTopicAs) as Array<[MyPostId, SameTopicLabel]>)
      .filter(([, label]) => label === "同题")
      .map(([myPost]) => ({ myPost, benchmarkPost: post.id })),
  );
}

const postsMentionedIn = (row: Record<string, unknown>): string[] => [
  row.primaryBenchmarkPostId as string,
  ...((row.relatedBenchmarkPostIds as string[]) ?? []),
];

const textOf = (post: { title: string; summary?: string; body?: string }) =>
  [post.title, post.summary ?? "", post.body ?? ""].join("\n").toLowerCase();

beforeEach(() => {
  current().clear();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.resolveModelConfig.mockReturnValue({ provider: "fixed", modelId: "fixed-model" });
  mocks.getLanguageModel.mockReturnValue({ id: "fixed-model" });
  mocks.generateObject.mockImplementation(scriptedModel(MODEL_JUDGMENTS));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("带人工标注的数据集：数据本身", () => {
  it("覆盖同题、非同题、疑似漏选题三种标注，检索范围内有 14 篇对标稿件和 4 篇本账号稿件", async () => {
    base = Date.now();
    await seedLabeledDataset(current(), base);

    const inScope = labeledBenchmarkPosts.filter((post) => !OUT_OF_SCOPE_POSTS.has(post.id));
    const sameTopicPairs = labeledSameTopicPairs();
    const differentTopicPairs = labeledBenchmarkPosts.flatMap((post) =>
      Object.entries(post.sameTopicAs).filter(([, label]) => label === "非同题"),
    );
    const suspected = labeledBenchmarkPosts.filter(
      (post) => post.missedTopic === "疑似漏选题" && !OUT_OF_SCOPE_POSTS.has(post.id),
    );

    expect(inScope).toHaveLength(14);
    expect(MY_POST_KEYS).toHaveLength(4);
    expect(sameTopicPairs).toHaveLength(9);
    expect(differentTopicPairs).toHaveLength(4);
    expect(suspected.map((post) => post.id)).toEqual([
      BP.typhoonAi,
      BP.emergency,
      BP.c919Year,
      BP.c919Routes,
      BP.flash,
    ]);
    expect(current().rows(missedTopics)).toHaveLength(0);
  });
});

describe("带人工标注的数据集：正向匹配", () => {
  beforeEach(async () => {
    base = Date.now();
    await seedLabeledDataset(current(), base);
  });

  it("对本账号 4 篇稿件各执行一次匹配：匹配到的 4 组都与人工标注的“同题”一致", async () => {
    const matched = await matchAllMyPosts();

    expect(Object.fromEntries(matched)).toEqual({
      [MY_POST.typhoon]: [BP.typhoonCctv, BP.typhoonOwn].sort(),
      [MY_POST.c919]: [BP.c919],
      [MY_POST.asianGames]: [BP.asianGames],
      [MY_POST.shenzhou]: [],
    });

    const pairs = labeledSameTopicPairs();
    for (const [myPost, benchmarkPosts] of matched) {
      for (const benchmarkPost of benchmarkPosts) {
        const label = labeledPost(benchmarkPost as BenchmarkPostId).sameTopicAs[myPost];
        expect(label, `${myPost} × ${benchmarkPost}`).toBe("同题");
      }
    }
    expect(pairs).toHaveLength(9);
  });

  it("标注为“非同题”的 4 篇都没有进入匹配结果", async () => {
    const matched = await matchAllMyPosts();
    const matchedPosts = new Set([...matched.values()].flat());

    const differentTopic = labeledBenchmarkPosts.flatMap((post) =>
      (Object.entries(post.sameTopicAs) as Array<[MyPostId, SameTopicLabel]>)
        .filter(([, label]) => label === "非同题")
        .map(([myPost]) => ({ myPost, benchmarkPost: post.id })),
    );

    expect(differentTopic).toHaveLength(4);
    for (const { myPost, benchmarkPost } of differentTopic) {
      expect(matched.get(myPost), `${myPost} × ${benchmarkPost}`).not.toContain(benchmarkPost);
    }
    expect(matchedPosts).toEqual(new Set([BP.typhoonCctv, BP.typhoonOwn, BP.c919, BP.asianGames]));
  });

  it("标注为同题的 9 组里匹配到 4 组：1 组召回后被相似度阈值丢弃，4 组没有被召回", async () => {
    const matched = await matchAllMyPosts();
    const missed = labeledSameTopicPairs().filter(
      (pair) => !matched.get(pair.myPost)!.includes(pair.benchmarkPost),
    );
    const missedByMyPost = Object.fromEntries(
      MY_POST_KEYS.map((key) => [
        MY_POST[key],
        missed.filter((pair) => pair.myPost === MY_POST[key]).map((pair) => pair.benchmarkPost),
      ]),
    );

    expect(missedByMyPost).toEqual({
      [MY_POST.typhoon]: [BP.typhoonRewritten, BP.typhoonSummary],
      [MY_POST.c919]: [],
      [MY_POST.asianGames]: [BP.asianGamesLate],
      [MY_POST.shenzhou]: [BP.shenzhouA, BP.shenzhouB],
    });

    const droppedByThreshold: BenchmarkPostId[] = [];
    const notRecalled: BenchmarkPostId[] = [];
    for (const pair of missed) {
      if ((await recallFor(pair.myPost)).includes(pair.benchmarkPost)) {
        droppedByThreshold.push(pair.benchmarkPost);
      } else {
        notRecalled.push(pair.benchmarkPost);
      }
    }
    expect(droppedByThreshold).toEqual([BP.typhoonSummary]);
    expect(notRecalled.sort()).toEqual([BP.asianGamesLate, BP.shenzhouA, BP.shenzhouB, BP.typhoonRewritten].sort());
  });

  it("没有被召回的 4 组：1 组是标题、摘要、正文里没有检索词，3 组是发布时间相差超过 72 小时", async () => {
    // “梅花”来袭这一篇与本账号的台风稿件是同一事件，但找不到任何一个检索词
    const typhoonKeywords = extractKeywords(MY_POST_TITLES[MY_POST.typhoon]);
    const rewritten = labeledPost(BP.typhoonRewritten);
    expect(typhoonKeywords.length).toBeGreaterThan(0);
    expect(typhoonKeywords.filter((keyword) => textOf(rewritten).includes(keyword.toLowerCase()))).toEqual([]);

    // 把时间窗放宽到刚好覆盖发布时间差，这 3 篇就能召回
    const gapHours = (benchmarkPost: BenchmarkPostId, myPost: MyPostId) =>
      Math.abs(labeledPost(benchmarkPost).hoursAgo - myPostHoursAgo[myPost]);
    expect(gapHours(BP.asianGamesLate, MY_POST.asianGames)).toBe(97);
    expect(gapHours(BP.shenzhouA, MY_POST.shenzhou)).toBe(234);
    expect(gapHours(BP.shenzhouB, MY_POST.shenzhou)).toBe(234.5);

    expect(await recallFor(MY_POST.asianGames, 72)).not.toContain(BP.asianGamesLate);
    expect(await recallFor(MY_POST.asianGames, 97)).toContain(BP.asianGamesLate);
    expect(await recallFor(MY_POST.shenzhou, 72)).toEqual([]);
    expect(await recallFor(MY_POST.shenzhou, 235)).toEqual(
      expect.arrayContaining([BP.shenzhouA, BP.shenzhouB]),
    );
  });
});

describe("带人工标注的数据集：反向识别", () => {
  beforeEach(async () => {
    base = Date.now();
    await seedLabeledDataset(current(), base);
    await matchAllMyPosts();
  });

  it("正向匹配完成后识别漏选题：扫描 14 篇对标稿件，写入 9 条，其中 2 条判为本账号已报道", async () => {
    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result).toEqual({ scanned: 14, created: 9, covered: 2 });
    expect(current().rows(missedTopics)).toHaveLength(9);
  });

  it("标注为疑似漏选题的 5 篇都记为待人工确认", async () => {
    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    const rows = current().rows(missedTopics);
    const suspected = labeledBenchmarkPosts.filter(
      (post) => post.missedTopic === "疑似漏选题" && !OUT_OF_SCOPE_POSTS.has(post.id),
    );
    expect(suspected).toHaveLength(5);
    for (const post of suspected) {
      const row = rows.find((item) => postsMentionedIn(item).includes(post.id));
      expect(row, post.id).toBeDefined();
      expect(row?.decision, post.id).toBe("suspected");
    }
  });

  it("标注为已覆盖的 9 篇：4 篇已被正向匹配关联，不进入漏选题；3 篇由标题比对判为已覆盖；2 篇被误判为疑似", async () => {
    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    const rows = current().rows(missedTopics);
    const rowMentioning = (id: BenchmarkPostId) => rows.find((item) => postsMentionedIn(item).includes(id));
    const coveredPosts = labeledSameTopicPairs().map((pair) => pair.benchmarkPost);
    expect(new Set(coveredPosts).size).toBe(9);

    const linkedByMatch = [BP.typhoonCctv, BP.typhoonOwn, BP.c919, BP.asianGames];
    for (const id of linkedByMatch) {
      expect(rowMentioning(id), id).toBeUndefined();
    }

    const shenzhou = rowMentioning(BP.shenzhouA);
    expect(shenzhou).toMatchObject({
      primaryBenchmarkPostId: BP.shenzhouB,
      relatedBenchmarkPostIds: [BP.shenzhouA],
      decision: "covered",
      matchedMyPostId: MY_POST.shenzhou,
    });
    expect(rowMentioning(BP.asianGamesLate)).toMatchObject({
      decision: "covered",
      matchedMyPostId: MY_POST.asianGames,
    });

    // 这两篇在正向匹配里漏掉，反向识别只凭标题也对不上，所以被记为疑似
    for (const id of [BP.typhoonRewritten, BP.typhoonSummary]) {
      expect(rowMentioning(id), id).toMatchObject({ decision: "suspected", matchedMyPostId: null });
    }
  });
});

describe("带人工标注的数据集：漏选题扩展", () => {
  beforeEach(async () => {
    base = Date.now();
    await seedLabeledDataset(current(), base);
    await matchAllMyPosts();
    await detectMissedTopicsForOrg({ orgId: ORG_ID });
  });

  const rowOfPrimary = (id: BenchmarkPostId) => {
    const row = current().rows(missedTopics).find((item) => item.primaryBenchmarkPostId === id);
    if (!row) throw new Error(`没有以 ${id} 为主帖的漏选题`);
    return row;
  };

  it("C919 运营周年这条疑似漏选题扩展后并入另一家账号的同题报道；机型相同的其他稿件不并入", async () => {
    const topic = rowOfPrimary(BP.c919Year);
    expect(topic.relatedBenchmarkPostIds).toEqual([]);
    // 正向匹配阶段模型已经被调用过，这里只数扩展这一步
    mocks.generateObject.mockClear();

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: topic.id as string });

    expect(result).toEqual({ expanded: 1, totalRelated: 1 });
    expect(rowOfPrimary(BP.c919Year).relatedBenchmarkPostIds).toEqual([BP.c919Routes]);
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
    // 候选是 C919 航线突破 100 条这一篇，和已经与本账号稿件匹配上的首条国际航线那一篇
    const content = mocks.generateObject.mock.calls[0][0].messages[1].content as string;
    expect(content).toContain(`id=${BP.c919Routes}`);
    expect(content).toContain(`id=${BP.c919}`);
  });

  it("“梅花”来袭这一条：中文引号当标点之后，召回提到梅花的 4 篇报道，并入同题的 3 篇，结论仍是待人工确认", async () => {
    const topic = rowOfPrimary(BP.typhoonRewritten);
    expect(topic.relatedBenchmarkPostIds).toEqual([]);
    // 正向匹配阶段模型已经被调用过，这里只数扩展这一步
    mocks.generateObject.mockClear();

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: topic.id as string });

    expect(result).toEqual({ expanded: 3, totalRelated: 3 });
    expect(rowOfPrimary(BP.typhoonRewritten).relatedBenchmarkPostIds).toEqual([
      BP.typhoonCctv,
      BP.typhoonOwn,
      BP.typhoonSummary,
    ]);
    expect(mocks.generateObject).toHaveBeenCalledTimes(1);
    // 候选是标题或摘要里含“梅花”的 4 篇；报预报技术的那一篇相似度不到 0.7，没有并入
    const content = mocks.generateObject.mock.calls[0][0].messages[1].content as string;
    expect(content.match(/id=(bp-[a-z0-9-]+)/g)).toHaveLength(4);
    expect(content).toContain(`id=${BP.typhoonAi}`);
    expect(rowOfPrimary(BP.typhoonRewritten)).toMatchObject({ decision: "suspected" });
  });

  it("与其他稿件没有共同检索词的疑似漏选题扩展不到任何稿件，继续留待人工确认", async () => {
    // “快讯”：检索词只有标题自己，检索范围内没有哪篇稿件含它
    const post = labeledPost(BP.flash);
    const keywords = extractKeywords(post.title);
    expect(keywords.length).toBeGreaterThan(0);
    const others = labeledBenchmarkPosts.filter(
      (item) => item.id !== post.id && !OUT_OF_SCOPE_POSTS.has(item.id),
    );
    for (const other of others) {
      const shared = keywords.filter((keyword) => textOf(other).includes(keyword.toLowerCase()));
      expect(shared, other.id).toEqual([]);
    }

    const topic = rowOfPrimary(BP.flash);
    // 正向匹配阶段模型已经被调用过，这里只数扩展这一步
    mocks.generateObject.mockClear();

    const result = await expandMissedTopic({ orgId: ORG_ID, topicId: topic.id as string });

    expect(result).toEqual({ expanded: 0, totalRelated: 0 });
    expect(mocks.generateObject).not.toHaveBeenCalled();
    expect(rowOfPrimary(BP.flash)).toMatchObject({
      decision: "suspected",
      relatedBenchmarkPostIds: [],
    });
  });
});
