import { db } from "@/db";
import { myPosts, topicMatches } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { recallCandidates } from "./keyword-recall";
import { matchSameTopicViaLLM } from "./llm-matcher";

/**
 * 对一条 my_post 执行同题匹配：
 *   1. 关键词召回候选（benchmark_posts）
 *   2. LLM 判定同题
 *   3. upsert 到 topic_matches
 *
 * 缓存：topic_matches.expiresAt（默认 2h）；forceRefresh 可强制重跑。
 */

export interface FindMatchesResult {
  myPostId: string;
  matchCount: number;
  matches: Array<{
    benchmarkPostId: string;
    similarityScore: number;
    reason: string;
  }>;
  overallTopic: string;
  cached: boolean;
}

/**
 * ai_analysis 这一列还放着对比分析页（/api/topic-compare/analyze）保存的多维度分析，
 * 所以只替换其中的主题概括，其余内容原样保留。
 */
function withOverallTopic(existing: unknown, overallTopic: string): Record<string, unknown> {
  const kept =
    existing !== null &&
    typeof existing === "object" &&
    !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return { ...kept, overallTopic };
}

export async function findSameTopicMatches(params: {
  orgId: string;
  myPostId: string;
  forceRefresh?: boolean;
}): Promise<FindMatchesResult> {
  const { orgId, myPostId, forceRefresh = false } = params;

  // 读 my_post
  const [post] = await db
    .select()
    .from(myPosts)
    .where(and(eq(myPosts.id, myPostId), eq(myPosts.organizationId, orgId)))
    .limit(1);
  if (!post) throw new Error("作品不存在或无权访问");

  // 已有的匹配记录：有效期内直接返回；重新匹配时保留其中除主题概括以外的分析内容
  const [existing] = await db
    .select()
    .from(topicMatches)
    .where(eq(topicMatches.myPostId, myPostId))
    .limit(1);

  // 命中缓存短路
  if (
    !forceRefresh &&
    existing &&
    existing.expiresAt &&
    existing.expiresAt.getTime() > Date.now()
  ) {
    const ids = (existing.benchmarkPostIds as string[]) ?? [];
    const reasons = (existing.matchedReasons as Array<{
      benchmarkPostId: string;
      similarityScore: number;
      reason: string;
    }>) ?? [];
    return {
      myPostId,
      matchCount: ids.length,
      matches: reasons,
      overallTopic: (existing.aiAnalysis as { overallTopic?: string } | null)?.overallTopic ?? "",
      cached: true,
    };
  }

  // 召回候选
  const candidates = await recallCandidates({
    orgId,
    title: post.title,
    publishedAt: post.publishedAt,
    topK: 30,
    timeWindowHours: 72,
  });

  // LLM 判定
  let matchedFromLLM: Awaited<ReturnType<typeof matchSameTopicViaLLM>> = {
    matched: [],
    overallTopic: "",
  };
  if (candidates.length > 0) {
    try {
      matchedFromLLM = await matchSameTopicViaLLM({
        myPostTitle: post.title,
        myPostBody: post.body ?? post.summary ?? "",
        candidates,
      });
    } catch (err) {
      console.error("[topic-matching] LLM 判定失败，回退到关键词 Top-5:", err);
      // Fallback：关键词 Top-5 作为匹配结果，分数统一给 0.5
      matchedFromLLM = {
        matched: candidates.slice(0, 5).map((c) => ({
          candidateId: c.id,
          similarityScore: 0.5,
          reason: "关键词召回（LLM 降级）",
        })),
        overallTopic: post.topic ?? post.title,
      };
    }
  }

  const matchedIds = matchedFromLLM.matched.map((m) => m.candidateId);
  const matchedReasons = matchedFromLLM.matched.map((m) => ({
    benchmarkPostId: m.candidateId,
    similarityScore: m.similarityScore,
    reason: m.reason,
  }));

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 2 * 3600 * 1000); // 2h

  // 由这次匹配决定的各列，首次写入和重新匹配写同一份取值
  const matchedValues = {
    benchmarkPostIds: matchedIds,
    matchCount: matchedIds.length,
    similarityScore: matchedFromLLM.matched.length
      ? matchedFromLLM.matched.reduce((s, m) => s + m.similarityScore, 0) /
        matchedFromLLM.matched.length
      : 0,
    matchedBy: "llm",
    matchedReasons,
    aiAnalysis: withOverallTopic(existing?.aiAnalysis, matchedFromLLM.overallTopic),
    aiAnalysisSource: "benchmark_posts",
    aiAnalysisAt: now,
    expiresAt,
  };

  // upsert topic_matches
  await db
    .insert(topicMatches)
    .values({ organizationId: orgId, myPostId, ...matchedValues })
    .onConflictDoUpdate({
      target: topicMatches.myPostId,
      set: { ...matchedValues, updatedAt: now },
    });

  return {
    myPostId,
    matchCount: matchedIds.length,
    matches: matchedReasons,
    overallTopic: matchedFromLLM.overallTopic,
    cached: false,
  };
}
