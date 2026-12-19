import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});

// 引入 @/db schema 之前先让上面 vi.mock 的工厂执行：被测模块引入 @/db 时工厂才会运行
import { benchmarkAccounts, benchmarkPosts, missedTopics } from "@/db/schema/topic-compare-v2";
import { computeFingerprint, detectMissedTopicsForOrg } from "../missed-topic-finder";
import {
  MISSED_TOPICS_BACKUP_SCRIPT,
  applyMissedTopicFingerprintBackfill,
  backupOf,
  fingerprintsQuotesAsPunctuation,
  parseMissedTopicsBackup,
  planMissedTopicFingerprintBackfill,
  restoreMissedTopics,
  type FingerprintOf,
  type MissedTopicFingerprintRow,
} from "../missed-topic-fingerprint-backfill";
import { hoursAgo, ORG_ID, OTHER_ORG_ID } from "./labeled-dataset";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

/** 修复之前的算法：去标点时不去中文引号 */
const legacyFingerprint: FingerprintOf = (orgId, title) => {
  const normalized = title
    .replace(/[\s　]+/g, "")
    .replace(/[，。、：；！？（）【】《》""''—\-,.!?()\[\]<>:"]/g, "")
    .slice(0, 40);
  return createHash("md5").update(`${orgId}:${normalized}`).digest("hex").slice(0, 24);
};

const QUOTED = "“梅花”来袭：浙江沿海多条航线停航";
const PLAIN = "梅花来袭：浙江沿海多条航线停航";
/** 修复之后，带引号和不带引号的标题算出同一个指纹 */
const NEW = computeFingerprint(ORG_ID, QUOTED);

const at = (day: number) => new Date(Date.UTC(2026, 11, 1 + day, 8, 0, 0));

const rows = () => current().rows(missedTopics) as unknown as MissedTopicFingerprintRow[];
const rowOf = (id: string) => rows().find((row) => row.id === id);
const planOf = (keepIds: string[] = []) =>
  planMissedTopicFingerprintBackfill(rows(), computeFingerprint, { keepIds: new Set(keepIds) });

/** 应用之后（租户, 指纹）不能有重复，这是表上唯一约束的要求 */
function expectNoDuplicateFingerprints() {
  const keys = rows().map((row) => `${row.organizationId}|${row.contentFingerprint}`);
  expect(new Set(keys).size, `指纹有重复：${keys.join(", ")}`).toBe(keys.length);
}

/** 一条修复之前识别任务写入的记录：标题带中文引号，指纹是旧算法算的 */
async function seedTopic(id: string, overrides: Record<string, unknown> = {}) {
  await current().seed(missedTopics, {
    id,
    organizationId: ORG_ID,
    primaryBenchmarkPostId: `bp-${id}`,
    title: QUOTED,
    contentFingerprint: legacyFingerprint(ORG_ID, QUOTED),
    createdAt: at(1),
    updatedAt: at(2),
    ...overrides,
  });
}

async function changeFingerprint(id: string, fingerprint: string) {
  await current().db.update(missedTopics).set({ contentFingerprint: fingerprint }).where(eq(missedTopics.id, id));
}

beforeEach(() => {
  current().clear();
});

describe("指纹算法自检", () => {
  it("当前的算法把中文引号当作标点，修复之前的算法不这样", () => {
    expect(fingerprintsQuotesAsPunctuation(computeFingerprint)).toBe(true);
    expect(fingerprintsQuotesAsPunctuation(legacyFingerprint)).toBe(false);
  });

  it("用例的前提：修复前后，带引号的标题算出的指纹确实不同", () => {
    expect(legacyFingerprint(ORG_ID, QUOTED)).not.toBe(NEW);
    expect(computeFingerprint(ORG_ID, PLAIN)).toBe(NEW);
    expect(legacyFingerprint(ORG_ID, PLAIN)).toBe(NEW);
  });

  it("只去掉双引号或只去掉单引号的算法，自检也不通过", () => {
    const strip = (characters: RegExp): FingerprintOf => (orgId, title) =>
      createHash("md5").update(`${orgId}:${title.replace(/[\s　]+/g, "").replace(characters, "")}`).digest("hex");
    expect(fingerprintsQuotesAsPunctuation(strip(/[“”]/g))).toBe(false);
    expect(fingerprintsQuotesAsPunctuation(strip(/[‘’]/g))).toBe(false);
  });
});

describe("planMissedTopicFingerprintBackfill：列出要做的改动，不写库", () => {
  it("指纹与当前算法一致的记录不动，也不出现在要做的改动里", async () => {
    const settled = "神舟二十号乘组圆满完成第三次出舱活动";
    await seedTopic("t-settled", { title: settled, contentFingerprint: computeFingerprint(ORG_ID, settled) });

    const plan = planOf();

    expect(plan).toEqual({ scanned: 1, unchanged: 1, moves: [], merges: [], conflicts: [], blocked: [] });
    expect(rows()).toHaveLength(1);
  });

  it("一条记录的指纹与当前算法不同，同一租户下没有别的记录用着新指纹：只改这一条的指纹", async () => {
    await seedTopic("t-quoted");

    const plan = planOf();

    expect(plan.unchanged).toBe(0);
    expect(plan.moves).toMatchObject([{ kind: "move", to: NEW, row: { id: "t-quoted" } }]);
    expect(plan.merges).toEqual([]);
    expect(rows()[0].contentFingerprint).toBe(legacyFingerprint(ORG_ID, QUOTED));
  });

  it("带引号的一条和不带引号的一条现在算出同一个指纹：合并成一条，都没有人工处置时保留先创建的那条", async () => {
    await seedTopic("t-quoted");
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: computeFingerprint(ORG_ID, PLAIN),
      createdAt: at(3),
      updatedAt: at(4),
    });

    const plan = planOf();

    expect(plan.moves).toEqual([]);
    expect(plan.merges).toMatchObject([
      { kind: "merge", to: NEW, keep: { id: "t-quoted" }, remove: [{ id: "t-plain" }], keepReason: "oldest" },
    ]);
    expect(rows()).toHaveLength(2);
  });

  it("不带引号的那条先创建、标题里也没有引号时它的指纹本来就对：合并后保留它，删除后创建的带引号那条", async () => {
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      primaryBenchmarkPostId: "bp-plain",
      relatedBenchmarkPostIds: [],
      heatScore: 8,
    });
    await seedTopic("t-quoted-later", {
      primaryBenchmarkPostId: "bp-quoted",
      heatScore: 3,
      createdAt: at(5),
      updatedAt: at(5),
    });

    const plan = planOf();
    const result = await applyMissedTopicFingerprintBackfill(current().db, plan, at(9));

    expect(plan.merges).toMatchObject([
      { keep: { id: "t-plain" }, remove: [{ id: "t-quoted-later" }], keepReason: "oldest" },
    ]);
    expect(result.deleted).toBe(1);
    expect(rows()).toHaveLength(1);
    // 两条的更新时间：t-plain 是 at(2)，t-quoted-later 是 at(5)，主帖取后创建的那条的
    expect(rowOf("t-plain")).toMatchObject({
      contentFingerprint: NEW,
      title: PLAIN,
      primaryBenchmarkPostId: "bp-quoted",
      relatedBenchmarkPostIds: ["bp-plain"],
      heatScore: 3,
    });
    expectNoDuplicateFingerprints();
  });

  it("创建时间相同时按标识排序决定保留哪一条，结果不随读取顺序变化", async () => {
    await seedTopic("t-b", { createdAt: at(1), updatedAt: at(1) });
    await seedTopic("t-a", { title: PLAIN, contentFingerprint: NEW, createdAt: at(1), updatedAt: at(1) });

    const keepIds = [rows(), [...rows()].reverse()].map(
      (source) => planMissedTopicFingerprintBackfill(source, computeFingerprint).merges[0].keep.id,
    );

    expect(keepIds).toEqual(["t-a", "t-a"]);
  });

  it("只有一条有人工结论时保留它，不论它是不是先创建的", async () => {
    await seedTopic("t-quoted");
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      createdAt: at(3),
      updatedAt: at(4),
    });

    const plan = planOf();

    expect(plan.merges).toMatchObject([
      { keep: { id: "t-plain" }, remove: [{ id: "t-quoted" }], keepReason: "decision" },
    ]);
    expect(plan.conflicts).toEqual([]);
  });

  it("推送失败过的记录也算有人处置过：另一条没有任何处置时保留推送失败的那条", async () => {
    await seedTopic("t-quoted");
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      pushStatus: "push_failed",
      pushErrorMessage: "网络错误",
      createdAt: at(3),
      updatedAt: at(4),
    });

    expect(planOf().merges).toMatchObject([
      { keep: { id: "t-plain" }, remove: [{ id: "t-quoted" }], keepReason: "decision" },
    ]);
  });

  it.each([
    ["判定是排除，没有填原因", { decision: "excluded" }],
    ["判定是已推送", { decision: "pushed" }],
    ["只有确认人", { confirmedBy: "editor-2" }],
    ["只有确认时间", { confirmedAt: at(4) }],
    ["只有排除的原因代码", { excludedReasonCode: "not_for_us" }],
    ["只有排除的原因说明", { excludedReasonText: "与本账号定位不符" }],
  ])("有人处置过的记录（%s）：保留它，不保留先创建的那条", async (_label, overrides) => {
    await seedTopic("t-quoted");
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      createdAt: at(3),
      updatedAt: at(4),
      ...overrides,
    });

    expect(planOf().merges).toMatchObject([
      { keep: { id: "t-plain" }, remove: [{ id: "t-quoted" }], keepReason: "decision" },
    ]);
  });

  it("两条都有结论而且相同时保留先创建的那条", async () => {
    await seedTopic("t-quoted", {
      decision: "confirmed",
      confirmedBy: "editor-1",
      confirmedAt: at(2),
    });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "confirmed",
      confirmedBy: "editor-2",
      confirmedAt: at(4),
      createdAt: at(3),
      updatedAt: at(4),
    });

    const plan = planOf();

    expect(plan.merges).toMatchObject([
      { keep: { id: "t-quoted" }, remove: [{ id: "t-plain" }], keepReason: "same-decision" },
    ]);
  });

  it("两条都有结论而且不同时列为冲突，这一组不做改动；别的组照常列出", async () => {
    await seedTopic("t-quoted", { decision: "excluded", excludedReasonCode: "not_for_us" });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "confirmed",
      confirmedBy: "editor-2",
      createdAt: at(3),
      updatedAt: at(4),
    });
    const otherTopic = "“神舟二十号”乘组圆满完成第三次出舱活动";
    await seedTopic("t-shenzhou", {
      title: otherTopic,
      contentFingerprint: legacyFingerprint(ORG_ID, otherTopic),
    });

    const plan = planOf();

    expect(plan.conflicts).toMatchObject([
      { to: NEW, rows: [{ id: "t-quoted" }, { id: "t-plain" }] },
    ]);
    expect(plan.merges).toEqual([]);
    expect(plan.moves).toMatchObject([{ row: { id: "t-shenzhou" } }]);
  });

  it("排除的原因代码不同也算冲突", async () => {
    await seedTopic("t-quoted", { decision: "excluded", excludedReasonCode: "not_for_us" });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "excluded",
      excludedReasonCode: "duplicate",
    });

    expect(planOf().conflicts).toHaveLength(1);
    expect(planOf().merges).toEqual([]);
  });

  it("用 --keep 指定保留哪一条后按指定的保留；指定了两条或指定的不是带结论的记录，仍然是冲突", async () => {
    await seedTopic("t-quoted", { decision: "excluded", excludedReasonCode: "not_for_us" });
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, decision: "confirmed" });
    await seedTopic("t-undecided", { title: ` ${QUOTED}！`, contentFingerprint: "legacy-other" });

    expect(planOf(["t-quoted"]).merges).toMatchObject([
      { keep: { id: "t-quoted" }, remove: [{ id: "t-plain" }, { id: "t-undecided" }], keepReason: "specified" },
    ]);
    expect(planOf(["t-plain"]).merges[0].keep.id).toBe("t-plain");
    expect(planOf(["t-quoted", "t-plain"]).conflicts).toHaveLength(1);
    expect(planOf(["t-undecided"]).conflicts).toHaveLength(1);
    expect(planOf(["not-in-this-group", "t-quoted"]).merges[0].keep.id).toBe("t-quoted");
  });

  it("不同租户的同名记录各算各的", async () => {
    await seedTopic("t-ours");
    await seedTopic("t-theirs", {
      organizationId: OTHER_ORG_ID,
      contentFingerprint: legacyFingerprint(OTHER_ORG_ID, QUOTED),
    });

    const plan = planOf();

    expect(plan.moves.map((move) => move.row.id)).toEqual(["t-ours", "t-theirs"]);
    expect(plan.moves[0].to).not.toBe(plan.moves[1].to);
    expect(plan.merges).toEqual([]);
  });

  it("别的组里有一条记录正占着这个组要移入的指纹、它自己也要移走时，标为无法处理", async () => {
    // t-quoted 要移到 NEW；t-occupant 现在的指纹正好是 NEW，但按它自己的标题应该移到别处
    await seedTopic("t-quoted");
    await seedTopic("t-occupant", { title: "另一个话题", contentFingerprint: NEW });

    const plan = planOf();

    expect(plan.blocked).toMatchObject([
      { organizationId: ORG_ID, fingerprint: NEW, occupant: { id: "t-occupant" } },
    ]);
  });
});

describe("applyMissedTopicFingerprintBackfill：按计划写入", () => {
  it("只改指纹的记录：指纹换成新值，其余字段和更新时间都不变", async () => {
    await seedTopic("t-quoted", { heatScore: 7, decision: "confirmed", confirmedBy: "editor-1" });
    const before = { ...rowOf("t-quoted") };

    const result = await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(result).toEqual({ moved: 1, merged: 0, deleted: 0, skippedConflicts: 0 });
    expect(rowOf("t-quoted")).toEqual({ ...before, contentFingerprint: NEW });
    expectNoDuplicateFingerprints();
  });

  it("合并：删除另一条；保留的那条换上新指纹，主帖、相关帖、热度分取更新时间较新的那条，标题、话题、发现时间和创建时间不变", async () => {
    await seedTopic("t-quoted", {
      topic: "带引号那一条的话题",
      discoveredAt: at(0),
      heatScore: 5,
      createdAt: at(1),
      updatedAt: at(2),
    });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      topic: "不带引号那一条的话题",
      primaryBenchmarkPostId: "bp-plain-new",
      relatedBenchmarkPostIds: ["bp-plain-old"],
      heatScore: 20,
      discoveredAt: at(3),
      createdAt: at(3),
      updatedAt: at(4),
    });

    const result = await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(result).toEqual({ moved: 0, merged: 1, deleted: 1, skippedConflicts: 0 });
    expect(rows()).toHaveLength(1);
    expect(rowOf("t-quoted")).toMatchObject({
      contentFingerprint: NEW,
      // 主帖和相关帖取更新时间较新的 t-plain
      primaryBenchmarkPostId: "bp-plain-new",
      // t-plain 的相关帖在前，再加上 t-quoted 自己的主帖
      relatedBenchmarkPostIds: ["bp-plain-old", "bp-t-quoted"],
      heatScore: 20,
      // 这几项是第一次识别时写入的，不跟着变
      title: QUOTED,
      topic: "带引号那一条的话题",
      discoveredAt: at(0),
      createdAt: at(1),
      updatedAt: at(9),
    });
    expectNoDuplicateFingerprints();
  });

  it("保留的那条自己就是更新时间较新的那条时，主帖不变，另一条提到的稿件并进相关帖", async () => {
    await seedTopic("t-quoted", { decision: "excluded", excludedReasonCode: "not_for_us" });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      primaryBenchmarkPostId: "bp-plain",
      relatedBenchmarkPostIds: ["bp-quoted"],
      createdAt: at(3),
      updatedAt: at(1),
    });

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(rowOf("t-quoted")).toMatchObject({
      primaryBenchmarkPostId: "bp-t-quoted",
      relatedBenchmarkPostIds: ["bp-quoted", "bp-plain"],
    });
  });

  it("合并时人工结论相关的字段都留在保留的那条上", async () => {
    await seedTopic("t-quoted");
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      excludedReasonText: "与本账号定位不符",
      confirmedBy: "editor-2",
      confirmedAt: at(4),
      matchedMyPostId: "my-post-1",
    });

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(rows()).toHaveLength(1);
    expect(rowOf("t-plain")).toMatchObject({
      contentFingerprint: NEW,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      excludedReasonText: "与本账号定位不符",
      confirmedBy: "editor-2",
      confirmedAt: at(4),
      // 这两项和判定结论是一起的，不从别的记录带过来
      matchedMyPostId: "my-post-1",
      matchedMyPostTitleSnapshot: null,
    });
    expectNoDuplicateFingerprints();
  });

  it("结论相同、只有一条推送过：不算冲突，推送状态、时间和内容带到现在保留的那条上", async () => {
    const payload = { title: QUOTED, heatScore: 5 };
    await seedTopic("t-quoted", { decision: "confirmed", pushStatus: "push_failed", pushErrorMessage: "网络错误" });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "confirmed",
      pushStatus: "pushed",
      pushedAt: at(4),
      pushPayload: payload,
      createdAt: at(3),
      updatedAt: at(4),
    });

    const plan = planOf();
    await applyMissedTopicFingerprintBackfill(current().db, plan, at(9));

    expect(plan.merges[0].keepReason).toBe("same-decision");
    expect(rowOf("t-quoted")).toMatchObject({
      decision: "confirmed",
      pushStatus: "pushed",
      pushedAt: at(4),
      pushErrorMessage: null,
      pushPayload: payload,
    });
  });

  it("自己已经推送成功的记录不会被另一条的推送状态覆盖", async () => {
    const payload = { title: QUOTED, heatScore: 5 };
    await seedTopic("t-quoted", { pushStatus: "pushed", pushedAt: at(2), pushPayload: payload });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      pushStatus: "push_failed",
      pushErrorMessage: "网络错误",
      createdAt: at(3),
      updatedAt: at(4),
    });

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(rowOf("t-quoted")).toMatchObject({ pushStatus: "pushed", pushedAt: at(2), pushPayload: payload });
    expect(rowOf("t-quoted")?.pushErrorMessage).toBeNull();
  });

  it("两条更新时间相同时，主帖和热度分取保留的那条自己的", async () => {
    await seedTopic("t-quoted", {
      decision: "confirmed",
      primaryBenchmarkPostId: "bp-q",
      heatScore: 5,
      updatedAt: at(4),
    });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      primaryBenchmarkPostId: "bp-plain",
      heatScore: 20,
      createdAt: at(3),
      updatedAt: at(4),
    });

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(rowOf("t-quoted")).toMatchObject({
      primaryBenchmarkPostId: "bp-q",
      relatedBenchmarkPostIds: ["bp-plain"],
      heatScore: 5,
    });
  });

  it("另一条记录的相关帖里有现在的主帖所在的稿件时，它不进最后的相关帖", async () => {
    await seedTopic("t-quoted", {
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      primaryBenchmarkPostId: "bp-q",
      updatedAt: at(4),
    });
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      primaryBenchmarkPostId: "bp-plain",
      relatedBenchmarkPostIds: ["bp-q", "bp-x"],
      createdAt: at(3),
      updatedAt: at(2),
    });

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(rowOf("t-quoted")).toMatchObject({
      primaryBenchmarkPostId: "bp-q",
      relatedBenchmarkPostIds: ["bp-x", "bp-plain"],
    });
  });

  it("先删除要合并掉的记录，再改保留记录的指纹：被删的记录正用着保留的记录要移入的指纹，顺序反过来会违反唯一约束", async () => {
    await seedTopic("t-quoted", { decision: "confirmed" });
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, createdAt: at(3), updatedAt: at(4) });
    const update = vi.spyOn(current().db, "update");
    const remove = vi.spyOn(current().db, "delete");

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(remove).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(remove.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]);
  });

  it("对比分析：保留的那条有时用自己的，没有时带上另一条的", async () => {
    const summaryOf = (text: string) => ({ summary: text, mediaPerspectives: [] });
    await seedTopic("t-quoted-a", { primaryBenchmarkPostId: "bp-a" });
    await seedTopic("t-plain-a", {
      title: PLAIN,
      contentFingerprint: NEW,
      primaryBenchmarkPostId: "bp-plain-a",
      aiSummary: summaryOf("另一条的分析"),
      createdAt: at(3),
      updatedAt: at(4),
    });
    await seedTopic("t-quoted-b", {
      organizationId: OTHER_ORG_ID,
      title: "“梅花”登陆浙江",
      contentFingerprint: legacyFingerprint(OTHER_ORG_ID, "“梅花”登陆浙江"),
      primaryBenchmarkPostId: "bp-b",
      aiSummary: summaryOf("自己的分析"),
    });
    await seedTopic("t-plain-b", {
      organizationId: OTHER_ORG_ID,
      title: "梅花登陆浙江",
      contentFingerprint: computeFingerprint(OTHER_ORG_ID, "梅花登陆浙江"),
      primaryBenchmarkPostId: "bp-plain-b",
      aiSummary: summaryOf("另一条的分析"),
      createdAt: at(3),
      updatedAt: at(4),
    });

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(rows()).toHaveLength(2);
    expect(rowOf("t-quoted-a")).toMatchObject({ contentFingerprint: NEW, aiSummary: summaryOf("另一条的分析") });
    expect(rowOf("t-quoted-b")).toMatchObject({ aiSummary: summaryOf("自己的分析") });
  });

  it("冲突的那一组不改，其余照常写入，并返回跳过的组数", async () => {
    await seedTopic("t-quoted", { decision: "excluded", excludedReasonCode: "not_for_us" });
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, decision: "confirmed" });
    await seedTopic("t-shenzhou", {
      title: "神舟二十号乘组圆满完成第三次出舱活动",
      contentFingerprint: "legacy",
    });

    const result = await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(result).toEqual({ moved: 1, merged: 0, deleted: 0, skippedConflicts: 1 });
    expect(rows().map((row) => row.id)).toEqual(["t-quoted", "t-plain", "t-shenzhou"]);
    expect(rowOf("t-quoted")?.contentFingerprint).toBe(legacyFingerprint(ORG_ID, QUOTED));
    expect(rowOf("t-shenzhou")?.contentFingerprint).toBe(
      computeFingerprint(ORG_ID, "神舟二十号乘组圆满完成第三次出舱活动"),
    );
  });

  it("有无法处理的顺序时拒绝执行，什么都不改", async () => {
    await seedTopic("t-quoted");
    await seedTopic("t-occupant", { title: "另一个话题", contentFingerprint: NEW });
    const before = rows().map((row) => ({ ...row }));

    await expect(applyMissedTopicFingerprintBackfill(current().db, planOf())).rejects.toThrow(/无法处理/);

    expect(rows()).toEqual(before);
  });

  it("计划生成之后要删除的那条记录的指纹被改过：停止并报错", async () => {
    await seedTopic("t-quoted", { decision: "confirmed" });
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, createdAt: at(3), updatedAt: at(4) });
    const plan = planOf();
    await changeFingerprint("t-plain", "changed-by-someone-else");

    await expect(applyMissedTopicFingerprintBackfill(current().db, plan)).rejects.toThrow(/t-plain/);
  });

  it("计划生成之后要保留的那条记录的指纹被改过：停止并报错", async () => {
    await seedTopic("t-quoted", { decision: "confirmed" });
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, createdAt: at(3), updatedAt: at(4) });
    const plan = planOf();
    await changeFingerprint("t-quoted", "changed-by-someone-else");

    await expect(applyMissedTopicFingerprintBackfill(current().db, plan)).rejects.toThrow(/t-quoted/);
  });

  it("计划生成之后只改指纹的那条记录被改过：停止并报错", async () => {
    await seedTopic("t-quoted");
    const plan = planOf();
    await changeFingerprint("t-quoted", "changed-by-someone-else");

    await expect(applyMissedTopicFingerprintBackfill(current().db, plan)).rejects.toThrow(/t-quoted/);
  });

  it("执行过一次之后再列计划，没有任何要做的改动", async () => {
    await seedTopic("t-quoted");
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, createdAt: at(3), updatedAt: at(4) });
    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(planOf()).toMatchObject({ unchanged: 1, moves: [], merges: [], conflicts: [], blocked: [] });
  });

  it("指纹为空的记录：补上按当前算法算出的指纹，更新时间不变", async () => {
    await seedTopic("t-null", { contentFingerprint: null, createdAt: at(5), updatedAt: at(5) });

    const result = await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(result).toEqual({ moved: 1, merged: 0, deleted: 0, skippedConflicts: 0 });
    expect(rowOf("t-null")).toMatchObject({ contentFingerprint: NEW, updatedAt: at(5) });
    expectNoDuplicateFingerprints();
  });

  it("三条记录合并成一条：保留有结论的那条，主帖取更新时间最新的，相关帖是三条提到的稿件去掉主帖", async () => {
    await seedTopic("t-plain", {
      title: PLAIN,
      contentFingerprint: NEW,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      primaryBenchmarkPostId: "bp-plain",
      relatedBenchmarkPostIds: ["bp-shared"],
      heatScore: 30,
      updatedAt: at(3),
    });
    await seedTopic("t-quoted", { primaryBenchmarkPostId: "bp-quoted", heatScore: 5 });
    // 单引号的变体：修复之前算出第三个指纹，修复之后与上面两条相同
    const SINGLE_QUOTED = "‘梅花’来袭：浙江沿海多条航线停航";
    await seedTopic("t-quoted-later", {
      title: SINGLE_QUOTED,
      contentFingerprint: legacyFingerprint(ORG_ID, SINGLE_QUOTED),
      primaryBenchmarkPostId: "bp-quoted-later",
      relatedBenchmarkPostIds: ["bp-shared", "bp-later-extra"],
      heatScore: 90,
      createdAt: at(6),
      updatedAt: at(7),
    });

    const result = await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(result).toEqual({ moved: 0, merged: 1, deleted: 2, skippedConflicts: 0 });
    expect(rows()).toHaveLength(1);
    expect(rowOf("t-plain")).toMatchObject({
      contentFingerprint: NEW,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      primaryBenchmarkPostId: "bp-quoted-later",
      relatedBenchmarkPostIds: ["bp-shared", "bp-later-extra", "bp-plain", "bp-quoted"],
      heatScore: 90,
    });
    expectNoDuplicateFingerprints();
  });
});

describe("备份与撤销", () => {
  it("备份里有要改动的记录和要删除的记录在写入之前的全部字段；撤销后与写入之前完全相同", async () => {
    await seedTopic("t-quoted", {
      decision: "confirmed",
      confirmedBy: "editor-1",
      confirmedAt: at(2),
      aiSummary: { summary: "已有的分析" },
    });
    await seedTopic("t-plain", { title: PLAIN, contentFingerprint: NEW, createdAt: at(3), updatedAt: at(4) });
    await seedTopic("t-untouched", { title: "“神舟二十号”出舱", contentFingerprint: null });
    const before = rows().map((row) => ({ ...row }));

    const backup = backupOf(planOf(), at(9));
    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));
    expect(rows()).toHaveLength(2);

    // 备份文件是 JSON：读回来时日期是字符串
    const restored = await restoreMissedTopics(current().db, parseMissedTopicsBackup(JSON.stringify(backup)));

    expect(restored).toEqual({ reverted: 2, restored: 1 });
    expect(backup.modified.map((row) => row.id).sort()).toEqual(["t-quoted", "t-untouched"]);
    expect(backup.deleted.map((row) => row.id)).toEqual(["t-plain"]);
    for (const saved of [...backup.modified, ...backup.deleted]) {
      expect(saved).toEqual(before.find((row) => row.id === saved.id));
    }
    const byId = (a: MissedTopicFingerprintRow, b: MissedTopicFingerprintRow) => (a.id < b.id ? -1 : 1);
    expect([...rows()].sort(byId)).toEqual([...before].sort(byId));
    // 日期读回来还是 Date 对象，不是字符串
    expect(rowOf("t-quoted")?.confirmedAt).toBeInstanceOf(Date);
    expect(rowOf("t-quoted")?.confirmedAt).toEqual(at(2));
    expectNoDuplicateFingerprints();
  });

  it("没有要删除的记录时备份里 deleted 是空的；没有任何改动时两份清单都是空的", async () => {
    await seedTopic("t-quoted");
    expect(backupOf(planOf()).deleted).toEqual([]);

    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));
    expect(backupOf(planOf())).toMatchObject({ modified: [], deleted: [] });
  });

  it("不是这个脚本写出的文件、或者不是 JSON 时，读取备份报错", () => {
    expect(() => parseMissedTopicsBackup("not json")).toThrow(/JSON/);
    expect(() => parseMissedTopicsBackup(JSON.stringify({ hello: 1 }))).toThrow(/格式/);
    const asScript = (fields: Record<string, unknown>) =>
      JSON.stringify({ script: MISSED_TOPICS_BACKUP_SCRIPT, ...fields });
    expect(() => parseMissedTopicsBackup(asScript({ modified: [{ id: 1 }], deleted: [] }))).toThrow(
      /记录/,
    );
    // 结构相同但不是这个脚本写出的
    expect(() =>
      parseMissedTopicsBackup(JSON.stringify({ script: "another-script", modified: [], deleted: [] })),
    ).toThrow(/格式/);
    // 脚本名对，但缺少记录清单
    expect(() => parseMissedTopicsBackup(asScript({}))).toThrow(/格式/);
    expect(() => parseMissedTopicsBackup(asScript({ modified: [], deleted: "not-a-list" }))).toThrow(/格式/);
  });
});

describe("处理存量记录前后，识别任务重跑的结果", () => {
  /** 修复之前：标题带引号的那条记录被编辑排除过，不带引号的记录没有 */
  async function seedScene() {
    await current().seed(benchmarkAccounts, {
      id: "acc-preset",
      organizationId: null,
      isPreset: true,
      platform: "weibo",
      level: "central",
      handle: "cctv-news",
      name: "央视新闻",
    });
    await current().seed(
      benchmarkPosts,
      {
        id: "bp-quoted",
        benchmarkAccountId: "acc-preset",
        title: QUOTED,
        sourceUrl: "https://example.com/quoted",
        views: 1000,
        publishedAt: hoursAgo(30),
      },
      {
        id: "bp-plain",
        benchmarkAccountId: "acc-preset",
        title: PLAIN,
        sourceUrl: "https://example.com/plain",
        views: 60000,
        likes: 2000,
        publishedAt: hoursAgo(3),
      },
    );
    await seedTopic("t-quoted", {
      primaryBenchmarkPostId: "bp-quoted",
      heatScore: 1,
      decision: "excluded",
      excludedReasonCode: "not_for_us",
      excludedReasonText: "与本账号定位不符",
      confirmedBy: "editor-1",
      confirmedAt: at(2),
    });
  }

  const EXCLUSION_KEPT = {
    id: "t-quoted",
    contentFingerprint: NEW,
    decision: "excluded",
    excludedReasonCode: "not_for_us",
    excludedReasonText: "与本账号定位不符",
    confirmedBy: "editor-1",
  };

  it("不处理存量记录：重跑之后同一个话题多出一条新记录，旧记录上的排除结论留在不再更新的那条上", async () => {
    await seedScene();

    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(rows()).toHaveLength(2);
    // 旧记录的指纹还是旧算法的值，识别任务没有再更新它
    expect(rowOf("t-quoted")).toMatchObject({
      contentFingerprint: legacyFingerprint(ORG_ID, QUOTED),
      primaryBenchmarkPostId: "bp-quoted",
      heatScore: 1,
    });
    // 新插入的那条是“疑似漏选题”，编辑排除过的同一个话题又出现在待处理列表里
    expect(rows().find((row) => row.id !== "t-quoted")).toMatchObject({
      contentFingerprint: NEW,
      decision: "suspected",
      primaryBenchmarkPostId: "bp-plain",
    });
  });

  it("先处理存量记录再重跑：仍是原来那一条，排除结论和原因都在，主帖和相关帖更新成这一次的分组", async () => {
    await seedScene();
    await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    const result = await detectMissedTopicsForOrg({ orgId: ORG_ID });

    expect(result).toMatchObject({ scanned: 2, created: 1 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      ...EXCLUSION_KEPT,
      primaryBenchmarkPostId: "bp-plain",
      relatedBenchmarkPostIds: ["bp-quoted"],
      heatScore: 80,
    });
  });

  it("重跑之后才处理存量记录：两条合并回一条，排除结论保留，主帖和相关帖是重跑时的分组", async () => {
    await seedScene();
    await detectMissedTopicsForOrg({ orgId: ORG_ID });

    const result = await applyMissedTopicFingerprintBackfill(current().db, planOf(), at(9));

    expect(result).toEqual({ moved: 0, merged: 1, deleted: 1, skippedConflicts: 0 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      ...EXCLUSION_KEPT,
      primaryBenchmarkPostId: "bp-plain",
      relatedBenchmarkPostIds: ["bp-quoted"],
      heatScore: 80,
    });
  });
});
