import { and, eq, isNull } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { missedTopics } from "@/db/schema";
import type * as schema from "@/db/schema";

/**
 * 按当前的指纹算法重算漏选题记录（missed_topics）的指纹。
 * 命令行入口是 scripts/migration-missed-topic-fingerprint-001.ts，只执行一次。
 *
 * 背景：2026-12-19 之前，normalizeTitle 去标点时不去中文引号，““梅花”来袭”和“梅花来袭”
 * 算出两个指纹，在 missed_topics 里是两条记录。修复之后两个标题算出同一个指纹。
 * 存量记录的指纹不跟着改的话，识别任务重跑时按新指纹找不到带引号的那条旧记录，
 * 会插入一条新记录：同一个话题在列表里出现两条，旧记录上的确认、排除结论留在不再更新的那条上。
 *
 * 这里只做判断和写入，不自己连接数据库：执行查询的对象由调用方传入（脚本传事务，测试传内存表）。
 * 不改表结构。
 */

export type MissedTopicFingerprintRow = typeof missedTopics.$inferSelect;

/** 算指纹的函数。脚本传 missed-topic-finder.ts 的 computeFingerprint，测试可以传修复之前的算法 */
export type FingerprintOf = (orgId: string, title: string) => string;

type FingerprintBackfillDb = Pick<PostgresJsDatabase<typeof schema>, "select" | "update" | "delete">;

export interface MissedTopicFingerprintMove {
  kind: "move";
  organizationId: string;
  /** 重算之后的指纹 */
  to: string;
  row: MissedTopicFingerprintRow;
}

/** 合并几条记录时为什么保留那一条 */
export type KeepReason = "decision" | "oldest" | "same-decision" | "specified";

export interface MissedTopicFingerprintMerge {
  kind: "merge";
  organizationId: string;
  /** 重算之后的指纹 */
  to: string;
  keep: MissedTopicFingerprintRow;
  remove: MissedTopicFingerprintRow[];
  keepReason: KeepReason;
}

export interface MissedTopicFingerprintConflict {
  organizationId: string;
  /** 重算之后的指纹 */
  to: string;
  rows: MissedTopicFingerprintRow[];
}

export interface MissedTopicFingerprintBlocked {
  organizationId: string;
  /** 这一组记录要移入的指纹 */
  fingerprint: string;
  /** 现在用着这个指纹的记录。它自己的标题算出来是另一个指纹，也要移走 */
  occupant: MissedTopicFingerprintRow;
}

export interface MissedTopicFingerprintBackfillPlan {
  scanned: number;
  /** 指纹已经与当前算法一致、不用改的记录数 */
  unchanged: number;
  moves: MissedTopicFingerprintMove[];
  merges: MissedTopicFingerprintMerge[];
  /** 几条记录的人工结论互不相同，脚本不决定保留哪一条 */
  conflicts: MissedTopicFingerprintConflict[];
  /** 要移入的指纹被别组里一条自己也要移走的记录占着，脚本不处理 */
  blocked: MissedTopicFingerprintBlocked[];
}

export interface MissedTopicFingerprintBackfillResult {
  moved: number;
  merged: number;
  deleted: number;
  skippedConflicts: number;
}

const keyOf = (organizationId: string, fingerprint: string): string => `${organizationId}|${fingerprint}`;

/** 先创建的排前面；创建时间相同时按标识排序，读取顺序不影响结果 */
function oldestFirst(rows: readonly MissedTopicFingerprintRow[]): MissedTopicFingerprintRow[] {
  return [...rows].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** 人在页面上做过的处置：确认、排除、推送（推送成功和推送失败都算） */
function hasEditorAction(row: MissedTopicFingerprintRow): boolean {
  return (
    row.decision === "confirmed" ||
    row.decision === "excluded" ||
    row.decision === "pushed" ||
    row.pushStatus === "pushed" ||
    row.pushStatus === "push_failed" ||
    row.confirmedBy !== null ||
    row.confirmedAt !== null ||
    row.excludedReasonCode !== null ||
    row.excludedReasonText !== null
  );
}

/** 人工结论相同与否的比较项：确认还是排除、排除的原因代码 */
function conclusionOf(row: MissedTopicFingerprintRow): string {
  return `${row.decision}|${row.excludedReasonCode ?? ""}`;
}

function chooseKeep(
  sorted: MissedTopicFingerprintRow[],
  handled: MissedTopicFingerprintRow[],
  keepIds: ReadonlySet<string>,
): { keep: MissedTopicFingerprintRow; reason: KeepReason } | null {
  if (handled.length === 0) return { keep: sorted[0], reason: "oldest" };
  if (handled.length === 1) return { keep: handled[0], reason: "decision" };
  if (handled.every((row) => conclusionOf(row) === conclusionOf(handled[0]))) {
    return { keep: handled[0], reason: "same-decision" };
  }
  // 结论互不相同时，只有调用方恰好指定了其中一条带结论的记录才继续
  const specified = handled.filter((row) => keepIds.has(row.id));
  if (specified.length === 1) return { keep: specified[0], reason: "specified" };
  return null;
}

/**
 * 按当前算法重算每条记录的指纹，列出要做的改动，不写库。
 *
 * 一条记录重算后的指纹与现在的不同时：
 *   - 同一租户下只有它一条记录用这个新指纹：只改它的指纹（moves）。
 *   - 同一租户下有几条记录的新指纹相同：合并成一条（merges）。保留哪一条：
 *     都没有人工处置时保留先创建的；只有一条有处置时保留它；都有处置而且结论相同时
 *     保留其中有处置的里面先创建的；结论互不相同时列为冲突（conflicts），
 *     keepIds 里恰好指定了其中一条时按指定的保留。
 *   - 新指纹正被别组里一条自己也要移走的记录用着：列为无法处理（blocked）。
 *
 * keepIds 只在结论冲突的组里起作用，值是记录的 id。
 */
export function planMissedTopicFingerprintBackfill(
  rows: readonly MissedTopicFingerprintRow[],
  fingerprintOf: FingerprintOf,
  options: { keepIds?: ReadonlySet<string> } = {},
): MissedTopicFingerprintBackfillPlan {
  const keepIds = options.keepIds ?? new Set<string>();

  // 现在各条记录用着的指纹，用来判断一个指纹是不是被别组里的记录占着
  const holderOf = new Map<string, MissedTopicFingerprintRow>();
  for (const row of rows) {
    if (row.contentFingerprint !== null) {
      holderOf.set(keyOf(row.organizationId, row.contentFingerprint), row);
    }
  }

  const groups = new Map<
    string,
    { organizationId: string; fingerprint: string; rows: MissedTopicFingerprintRow[] }
  >();
  for (const row of rows) {
    const fingerprint = fingerprintOf(row.organizationId, row.title);
    const key = keyOf(row.organizationId, fingerprint);
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { organizationId: row.organizationId, fingerprint, rows: [row] });
  }

  const plan: MissedTopicFingerprintBackfillPlan = {
    scanned: rows.length,
    unchanged: 0,
    moves: [],
    merges: [],
    conflicts: [],
    blocked: [],
  };

  for (const group of groups.values()) {
    if (group.rows.length === 1 && group.rows[0].contentFingerprint === group.fingerprint) {
      plan.unchanged += 1;
      continue;
    }

    const holder = holderOf.get(keyOf(group.organizationId, group.fingerprint));
    if (holder && !group.rows.includes(holder)) {
      plan.blocked.push({
        organizationId: group.organizationId,
        fingerprint: group.fingerprint,
        occupant: holder,
      });
      continue;
    }

    if (group.rows.length === 1) {
      plan.moves.push({
        kind: "move",
        organizationId: group.organizationId,
        to: group.fingerprint,
        row: group.rows[0],
      });
      continue;
    }

    const sorted = oldestFirst(group.rows);
    const chosen = chooseKeep(sorted, sorted.filter(hasEditorAction), keepIds);
    if (!chosen) {
      plan.conflicts.push({
        organizationId: group.organizationId,
        to: group.fingerprint,
        rows: sorted,
      });
      continue;
    }
    plan.merges.push({
      kind: "merge",
      organizationId: group.organizationId,
      to: group.fingerprint,
      keep: chosen.keep,
      remove: sorted.filter((row) => row !== chosen.keep),
      keepReason: chosen.reason,
    });
  }

  return plan;
}

/** 当前代码的算法是否已经把中文引号当作标点。没有的话重算出来的指纹仍是旧的，脚本不该继续 */
export function fingerprintsQuotesAsPunctuation(fingerprintOf: FingerprintOf): boolean {
  return (
    fingerprintOf("probe", "“梅花”来袭") === fingerprintOf("probe", "梅花来袭") &&
    fingerprintOf("probe", "‘梅花’来袭") === fingerprintOf("probe", "梅花来袭")
  );
}

/** 这条记录还是计划时的那条：标识相同，指纹也没有被改过 */
function stillAsPlanned(row: MissedTopicFingerprintRow): SQL {
  const sameFingerprint =
    row.contentFingerprint === null
      ? isNull(missedTopics.contentFingerprint)
      : eq(missedTopics.contentFingerprint, row.contentFingerprint);
  // 两个条件都有值，and 不会返回 undefined
  return and(eq(missedTopics.id, row.id), sameFingerprint) as SQL;
}

/**
 * 合并后写在保留的那条记录上的取值。
 * 不动的字段：标题、话题、发现时间、创建时间、人工结论（判定、原因、确认人和时间）、
 * 对上的本账号稿件。这些是第一次识别或人工处置时写入的。
 */
function mergedValues(
  merge: MissedTopicFingerprintMerge,
  now: Date,
): Partial<typeof missedTopics.$inferInsert> {
  const rows = [merge.keep, ...merge.remove];

  // 主帖、相关帖、热度分取更新时间最新的那条记录。更新时间相同时保留记录自己的取值
  let newest = merge.keep;
  for (const row of merge.remove) {
    if (row.updatedAt > newest.updatedAt) newest = row;
  }

  // 相关帖是各条记录的相关帖，加上除主帖所在那条以外各条记录的主帖，去重后不含主帖
  const relatedIds: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    relatedIds.push(id);
  };
  for (const row of rows) {
    for (const id of row.relatedBenchmarkPostIds ?? []) add(id);
  }
  for (const row of rows) {
    if (row !== newest) add(row.primaryBenchmarkPostId);
  }

  const values: Partial<typeof missedTopics.$inferInsert> = {
    contentFingerprint: merge.to,
    primaryBenchmarkPostId: newest.primaryBenchmarkPostId,
    relatedBenchmarkPostIds: relatedIds.filter((id) => id !== newest.primaryBenchmarkPostId),
    heatScore: newest.heatScore,
    updatedAt: now,
  };

  // 话题推送过就保持推送过：保留的那条没有推送成功、别的记录推送成功时，把推送结果带过来
  if (merge.keep.pushStatus !== "pushed") {
    const pushed = rows.find((row) => row.pushStatus === "pushed");
    if (pushed) {
      values.pushStatus = "pushed";
      values.pushedAt = pushed.pushedAt;
      values.pushErrorMessage = null;
      values.pushPayload = pushed.pushPayload;
    }
  }

  // 对比分析是人在详情页上触发生成的，保留的那条没有时带上别的那份
  if (!merge.keep.aiSummary) {
    const summary = rows.find((row) => row.aiSummary)?.aiSummary;
    if (summary) values.aiSummary = summary;
  }

  return values;
}

/**
 * 按计划写入。有无法处理（blocked）的组时直接报错，一条记录都不改。
 * conflicts 里的组不动，其余照常写入。
 *
 * 每条写入语句都带着“记录还是计划时的那条”的条件，改动的行数不是 1 就报错。
 * 调用方如果是在事务里执行，报错后回滚，之前已执行的语句一起撤销；
 * 没有事务时，报错之前执行的语句已经生效。脚本在事务里执行，并先锁住 missed_topics。
 */
export async function applyMissedTopicFingerprintBackfill(
  db: FingerprintBackfillDb,
  plan: MissedTopicFingerprintBackfillPlan,
  now: Date = new Date(),
): Promise<MissedTopicFingerprintBackfillResult> {
  if (plan.blocked.length > 0) {
    throw new Error(
      `有 ${plan.blocked.length} 个指纹被别组里一条自己也要移走的记录占着（无法处理的顺序），这次执行没有改动任何记录`,
    );
  }

  // 先删除要合并掉的记录，再改指纹：被删的记录里有的正用着保留的记录要移入的指纹，
  // 顺序反过来会违反 (organization_id, content_fingerprint) 的唯一约束
  for (const merge of plan.merges) {
    for (const row of merge.remove) {
      const removed = await db
        .delete(missedTopics)
        .where(stillAsPlanned(row))
        .returning({ id: missedTopics.id });
      if (removed.length !== 1) {
        throw new Error(`要删除的记录 ${row.id}（“${row.title}”）在计划生成之后被改动过，停止执行`);
      }
    }
  }

  for (const merge of plan.merges) {
    const updated = await db
      .update(missedTopics)
      .set(mergedValues(merge, now))
      .where(stillAsPlanned(merge.keep))
      .returning({ id: missedTopics.id });
    if (updated.length !== 1) {
      throw new Error(
        `要保留的记录 ${merge.keep.id}（“${merge.keep.title}”）在计划生成之后被改动过，停止执行`,
      );
    }
  }

  for (const move of plan.moves) {
    const updated = await db
      .update(missedTopics)
      .set({ contentFingerprint: move.to })
      .where(stillAsPlanned(move.row))
      .returning({ id: missedTopics.id });
    if (updated.length !== 1) {
      throw new Error(`记录 ${move.row.id}（“${move.row.title}”）在计划生成之后被改动过，停止执行`);
    }
  }

  return {
    moved: plan.moves.length,
    merged: plan.merges.length,
    deleted: plan.merges.reduce((sum, merge) => sum + merge.remove.length, 0),
    skippedConflicts: plan.conflicts.length,
  };
}

// ---------------------------------------------------------------------------
// 备份与撤销
// ---------------------------------------------------------------------------

export const MISSED_TOPICS_BACKUP_SCRIPT = "migration-missed-topic-fingerprint-001";

/** 写入之前存下来的记录，JSON 文件的内容 */
export interface MissedTopicsBackup {
  script: typeof MISSED_TOPICS_BACKUP_SCRIPT;
  createdAt: string;
  /** 给打开文件看的人的说明：文件里是什么、怎么撤销 */
  note: string;
  /** 要改动的记录：只改指纹的，和合并后保留的 */
  modified: MissedTopicFingerprintRow[];
  /** 要删除的记录 */
  deleted: MissedTopicFingerprintRow[];
}

/** 计划会改动和删除的记录，写入之前的内容 */
export function backupOf(
  plan: MissedTopicFingerprintBackfillPlan,
  createdAt = new Date(),
): MissedTopicsBackup {
  return {
    script: MISSED_TOPICS_BACKUP_SCRIPT,
    createdAt: createdAt.toISOString(),
    note:
      `这是 ${MISSED_TOPICS_BACKUP_SCRIPT} 写入之前的记录，每条记录的全部字段都在；` +
      "字段名是代码里的属性名，时间是 UTC、精确到毫秒。" +
      `撤销这次执行：npx tsx scripts/${MISSED_TOPICS_BACKUP_SCRIPT}.ts --restore <这个文件>`,
    modified: [...plan.moves.map((move) => move.row), ...plan.merges.map((merge) => merge.keep)],
    deleted: plan.merges.flatMap((merge) => merge.remove),
  };
}

const TIMESTAMP_COLUMNS = ["discoveredAt", "confirmedAt", "pushedAt", "createdAt", "updatedAt"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 备份文件是 JSON，日期字段读回来是字符串，这里换回 Date */
function readSavedRow(value: unknown): MissedTopicFingerprintRow {
  const row = asRecord(value);
  if (!row || typeof row.id !== "string" || typeof row.organizationId !== "string") {
    throw new Error("备份文件里有一条记录缺少 id 或 organizationId，无法撤销");
  }
  const saved: Record<string, unknown> = { ...row };
  for (const column of TIMESTAMP_COLUMNS) {
    const savedValue = saved[column];
    if (typeof savedValue === "string") saved[column] = new Date(savedValue);
  }
  return saved as unknown as MissedTopicFingerprintRow;
}

export function parseMissedTopicsBackup(text: string): MissedTopicsBackup {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("备份文件的内容不是 JSON");
  }
  const record = asRecord(parsed);
  if (
    !record ||
    record.script !== MISSED_TOPICS_BACKUP_SCRIPT ||
    !Array.isArray(record.modified) ||
    !Array.isArray(record.deleted)
  ) {
    throw new Error(
      `备份文件不是 ${MISSED_TOPICS_BACKUP_SCRIPT} 写出的格式（要有 script、modified、deleted 三个字段）`,
    );
  }
  return {
    script: MISSED_TOPICS_BACKUP_SCRIPT,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
    note: typeof record.note === "string" ? record.note : "",
    modified: record.modified.map(readSavedRow),
    deleted: record.deleted.map(readSavedRow),
  };
}

async function writeBack(
  db: Pick<PostgresJsDatabase<typeof schema>, "insert">,
  row: MissedTopicFingerprintRow,
): Promise<void> {
  const { id, ...values } = row;
  await db
    .insert(missedTopics)
    .values(row as typeof missedTopics.$inferInsert)
    .onConflictDoUpdate({ target: missedTopics.id, set: values });
}

/**
 * 按备份撤销一次执行：改过的记录改回写入之前的取值，删掉的记录按原样插回（标识不变）。
 * 先改回、后插回：被删的记录要回到的指纹，可能正被一条改过的记录用着。
 * 执行之后如果有新写入的记录占了备份里的指纹，插回时违反唯一约束，
 * 调用方的事务回滚，所有记录保持撤销之前的状态。
 */
export async function restoreMissedTopics(
  db: Pick<PostgresJsDatabase<typeof schema>, "insert">,
  backup: MissedTopicsBackup,
): Promise<{ reverted: number; restored: number }> {
  for (const row of backup.modified) await writeBack(db, row);
  for (const row of backup.deleted) await writeBack(db, row);
  return { reverted: backup.modified.length, restored: backup.deleted.length };
}
