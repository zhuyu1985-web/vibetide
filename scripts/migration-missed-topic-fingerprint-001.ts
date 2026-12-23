// migration-missed-topic-fingerprint-001.ts
//
// 一次性数据迁移：按当前的指纹算法重算 missed_topics.content_fingerprint。不改表结构。
//
// 背景：2026-12-19 之前，normalizeTitle 去标点时不去中文引号，““梅花”来袭”和“梅花来袭”
// 算出两个指纹，在 missed_topics 里是两条记录。修复之后两个标题算出同一个指纹。
// 存量记录的指纹不改的话，识别任务重跑时按新指纹找不到带引号的那条旧记录，会插入一条新记录：
// 同一个话题在列表里出现两条，旧记录上的确认、排除结论留在不再更新的那条上。
//
// 脚本做的事：
//   1. 读出 missed_topics 的记录（--org 可以只看一个租户），用当前代码的 computeFingerprint
//      按每条记录的标题重算指纹。新旧指纹相同的记录不动。
//   2. 新旧指纹不同、同一租户下没有别的记录用这个新指纹：只把这条记录的指纹改成新值。
//   3. 同一租户下有几条记录的新指纹相同：合并成一条。保留哪一条：
//        - 只有一条有人处置过（确认、排除、推送成功或推送失败）时保留它；
//        - 都没有处置过时保留先创建的；
//        - 都有处置而且结论相同时，保留其中有处置的里面先创建的；
//        - 结论不同时不处理这一组，列出来，等人工用 --keep 指定保留哪一条。
//      保留的那条换上新指纹，主帖、相关帖、热度分取更新时间最新的那条记录的取值
//      （更新时间相同时取它自己的），相关帖再加上其余各条记录的主帖。
//      话题推送过就保持推送过；对比分析保留的那条没有时，带上其余记录里的那一份。
//      标题、话题、发现时间、判定结论、排除原因、确认人和确认时间、对上的本账号稿件
//      都用保留的那条自己的取值。其余记录删除。
//   4. 写入之前，把要改动和要删除的记录完整地写到一个 JSON 文件里（--backup 指定路径，
//      默认在 backups/ 下，文件已存在时不覆盖）。
//
// 写入在一个事务里进行，事务开始时锁住 missed_topics：识别任务和页面上的确认、排除、推送
// 会等到脚本结束，页面读取不受影响。中途出错时事务回滚，记录保持脚本运行之前的状态。
//
// 备份文件是 JSON：{ script, createdAt, modified: [...], deleted: [...] }，每条记录的全部字段都在，
// 字段名是代码里的属性名（organizationId、contentFingerprint……），时间是 UTC、精确到毫秒的字符串。
// 撤销（--restore）把 modified 的记录改回文件里的取值，把 deleted 的记录按原来的 id 插回。
// 撤销有一个差别：时间按毫秒写回。由数据库默认值写入的时间（创建时间、更新时间）原来精确到微秒，
// 撤销后微秒部分去掉，相差不到 1 毫秒；代码写入的时间本来就是毫秒精度，没有差别。
//
// 运行时机：修复已经合并进运行的代码之后（脚本用的是同一份 computeFingerprint，运行前会自检）。
// 识别任务已经按新算法重跑过再运行也可以：新插入的那条会被并回带人工结论的旧记录。
//
// Usage:
//   npx tsx scripts/migration-missed-topic-fingerprint-001.ts                    # 只检查：列出会怎么做，不写库
//   npx tsx scripts/migration-missed-topic-fingerprint-001.ts --org <租户标识>    # 只处理一个租户
//   npx tsx scripts/migration-missed-topic-fingerprint-001.ts --apply            # 写入
//   npx tsx scripts/migration-missed-topic-fingerprint-001.ts --apply --keep <记录标识>   # 结论冲突的组里保留哪一条，可以写多次
//   npx tsx scripts/migration-missed-topic-fingerprint-001.ts --apply --backup <文件路径>
//   npx tsx scripts/migration-missed-topic-fingerprint-001.ts --restore <备份文件>       # 按备份文件撤销一次执行
//
// 退出码：0 完成（包括没有要改的记录）；2 有结论冲突的组没有处理，或者有无法处理的顺序、
// 这次没有改动任何记录；1 出错，出错时的事务已经回滚。
// 冲突的组用 --keep 指定后可以重复运行，已经处理过的记录第二次不会再改。

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "dotenv";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "../src/db/schema";
import { computeFingerprint } from "@/lib/topic-matching/missed-topic-finder";
import {
  MISSED_TOPICS_BACKUP_SCRIPT,
  applyMissedTopicFingerprintBackfill,
  backupOf,
  fingerprintsQuotesAsPunctuation,
  parseMissedTopicsBackup,
  planMissedTopicFingerprintBackfill,
  restoreMissedTopics,
  type KeepReason,
  type MissedTopicFingerprintBackfillPlan,
  type MissedTopicFingerprintRow,
  type MissedTopicsBackup,
} from "@/lib/topic-matching/missed-topic-fingerprint-backfill";

config({ path: ".env.local" });
config();

type Options = {
  apply: boolean;
  org: string | undefined;
  keep: string[];
  backup: string;
  restore: string | undefined;
  help: boolean;
};

type Db = PostgresJsDatabase<typeof schema>;
type DbForReading = Pick<Db, "select">;

const USAGE = `用法：
  npx tsx scripts/${MISSED_TOPICS_BACKUP_SCRIPT}.ts                          只检查，不写库
  npx tsx scripts/${MISSED_TOPICS_BACKUP_SCRIPT}.ts --apply                  写入
可选参数：
  --org <租户标识>      只处理一个租户
  --keep <记录标识>     结论冲突的组里保留哪一条，可以写多次
  --backup <文件路径>   备份文件的位置，默认 backups/missed-topics-fingerprint-<时间>.json
  --restore <备份文件>  按备份文件撤销一次执行，不能和别的参数一起用
  --help                显示这段说明`;

/** 参数写错时抛出：只打印用法，不打印堆栈 */
class UsageError extends Error {}

/** 需要人工处理的情况：其余记录已经处理，或者这次没有改动任何记录 */
class NeedsAttention extends Error {}

const nowStamp = (): string => {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
};

function parseArguments(argv: readonly string[]): Options {
  const options: Options = {
    apply: false,
    org: undefined,
    keep: [],
    backup: path.join("backups", `missed-topics-fingerprint-${nowStamp()}.json`),
    restore: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`参数 ${arg} 后面要跟一个值`);
      }
      index += 1;
      return next;
    };
    switch (arg) {
      case "--apply":
        options.apply = true;
        break;
      case "--org":
        options.org = value();
        break;
      case "--keep":
        options.keep.push(value());
        break;
      case "--backup":
        options.backup = value();
        break;
      case "--restore":
        options.restore = value();
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new UsageError(`不认识的参数：${arg}`);
    }
  }
  if (options.restore && (options.apply || options.org || options.keep.length > 0)) {
    throw new UsageError("--restore 只能单独使用");
  }
  return options;
}

async function readRows(db: DbForReading, org: string | undefined): Promise<MissedTopicFingerprintRow[]> {
  return db
    .select()
    .from(schema.missedTopics)
    .where(org === undefined ? undefined : eq(schema.missedTopics.organizationId, org))
    .orderBy(asc(schema.missedTopics.createdAt), asc(schema.missedTopics.id));
}

const KEEP_REASON_TEXT: Record<KeepReason, string> = {
  decision: "只有这一条有人处置过",
  oldest: "都没有人工处置，保留先创建的",
  "same-decision": "人工结论相同，保留先创建的",
  specified: "--keep 指定保留",
};

function describe(row: MissedTopicFingerprintRow): string {
  const parts = [`判定=${row.decision}`];
  if (row.excludedReasonCode) parts.push(`排除原因=${row.excludedReasonCode}`);
  if (row.pushStatus !== "not_pushed") parts.push(`推送=${row.pushStatus}`);
  return `租户 ${row.organizationId} 记录 ${row.id} “${row.title}”  ${parts.join(" ")}`;
}

function report(plan: MissedTopicFingerprintBackfillPlan, mode: string, keepIds: readonly string[]): void {
  const deleted = plan.merges.reduce((sum, merge) => sum + merge.remove.length, 0);
  console.log(`missed_topics 指纹重算（${mode}）`);
  console.log(
    `共 ${plan.scanned} 条记录：不用改 ${plan.unchanged}，只改指纹 ${plan.moves.length} 条，` +
      `合并 ${plan.merges.length} 组（删除 ${deleted} 条），结论冲突 ${plan.conflicts.length} 组，` +
      `无法处理 ${plan.blocked.length} 组\n`,
  );
  for (const move of plan.moves) {
    console.log(`[改指纹] ${describe(move.row)}`);
    console.log(`         指纹 ${move.row.contentFingerprint ?? "（空）"} → ${move.to}`);
  }
  for (const merge of plan.merges) {
    console.log(`[合并] 指纹 → ${merge.to}`);
    console.log(`    保留  ${describe(merge.keep)}  （${KEEP_REASON_TEXT[merge.keepReason]}）`);
    for (const row of merge.remove) console.log(`    删除  ${describe(row)}`);
  }
  for (const conflict of plan.conflicts) {
    console.log(`[冲突] 指纹 → ${conflict.to}：这几条的结论不同，这一组没有处理`);
    for (const row of conflict.rows) console.log(`    ${describe(row)}`);
    console.log("    确认保留哪一条之后，加 --keep <那条记录的 id> 重新运行");
  }
  for (const blocked of plan.blocked) {
    console.log(`[无法处理] 指纹 ${blocked.fingerprint} 被下面这条记录用着，它自己也要移到别的指纹`);
    console.log(`    ${describe(blocked.occupant)}`);
  }
  const used = new Set(
    plan.merges.filter((merge) => merge.keepReason === "specified").map((merge) => merge.keep.id),
  );
  for (const id of keepIds) {
    if (!used.has(id)) console.log(`注意：--keep ${id} 没有起作用（它不是任何一个结论冲突的组里有人处置过的记录）`);
  }
  console.log("");
}

async function writeBackup(file: string, backup: MissedTopicsBackup): Promise<void> {
  await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  // wx：文件已经存在时报错，不覆盖之前的备份
  await writeFile(file, `${JSON.stringify(backup, null, 2)}\n`, { flag: "wx" });
}

const LOCK_TABLE = sql`LOCK TABLE missed_topics IN SHARE ROW EXCLUSIVE MODE`;

function buildPlan(rows: MissedTopicFingerprintRow[], options: Options): MissedTopicFingerprintBackfillPlan {
  return planMissedTopicFingerprintBackfill(rows, computeFingerprint, { keepIds: new Set(options.keep) });
}

async function check(db: Db, options: Options): Promise<number> {
  const plan = buildPlan(await readRows(db, options.org), options);
  report(plan, "只检查，没有写库", options.keep);
  console.log("确认上面的内容之后，加 --apply 写入。");
  return plan.conflicts.length + plan.blocked.length > 0 ? 2 : 0;
}

async function apply(db: Db, options: Options): Promise<number> {
  return db.transaction(async (tx) => {
    // 识别任务和页面上的确认、排除、推送写 missed_topics 时要等这个事务结束；页面读取不受影响
    await tx.execute(LOCK_TABLE);
    const plan = buildPlan(await readRows(tx, options.org), options);
    report(plan, "写入", options.keep);
    if (plan.blocked.length > 0) {
      throw new NeedsAttention("有无法处理的顺序，这次执行没有改动任何记录");
    }
    if (plan.moves.length + plan.merges.length === 0) {
      console.log(plan.conflicts.length > 0 ? "除了结论冲突的组，没有要改动的记录。" : "没有要改动的记录。");
      return plan.conflicts.length > 0 ? 2 : 0;
    }

    const backup = backupOf(plan);
    await writeBackup(options.backup, backup);
    const result = await applyMissedTopicFingerprintBackfill(tx, plan);
    console.log(
      `已写入：只改指纹 ${result.moved} 条，合并 ${result.merged} 组、删除 ${result.deleted} 条，` +
        `结论冲突没有处理 ${result.skippedConflicts} 组。`,
    );
    console.log(
      `写入之前的记录保存在 ${options.backup}。撤销这次执行：` +
        `npx tsx scripts/${MISSED_TOPICS_BACKUP_SCRIPT}.ts --restore ${options.backup}`,
    );
    return result.skippedConflicts > 0 ? 2 : 0;
  });
}

async function readBackup(file: string): Promise<MissedTopicsBackup> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    throw new Error(`读不到备份文件 ${file}：${err instanceof Error ? err.message : err}`);
  }
  return parseMissedTopicsBackup(text);
}

async function restore(db: Db, backup: MissedTopicsBackup, file: string): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(LOCK_TABLE);
    const result = await restoreMissedTopics(tx, backup);
    console.log(
      `已按 ${file} 撤销（备份时间 ${backup.createdAt}）：改回 ${result.reverted} 条，` +
        `插回 ${result.restored} 条。`,
    );
    return 0;
  });
}

/** 是否已经连上数据库。没有连上时出错不会涉及数据库，不用提示事务回滚 */
let connected = false;

async function main(): Promise<number> {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!process.env.DATABASE_URL) {
    throw new Error("没有 DATABASE_URL：在 .env.local 或环境变量里设置数据库连接地址后重试");
  }
  if (!fingerprintsQuotesAsPunctuation(computeFingerprint)) {
    throw new Error(
      "当前代码的指纹算法没有把中文引号当作标点，重算出来的指纹与现在的相同。" +
        "确认修复已经合并到这份代码之后再运行。",
    );
  }

  // 备份文件在读库之前读出来：文件有问题时直接报错，不去连接数据库
  const backup = options.restore === undefined ? undefined : await readBackup(options.restore);

  const client = postgres(process.env.DATABASE_URL, { prepare: false, connect_timeout: 15 });
  try {
    try {
      await client`select 1`;
    } catch (err) {
      throw new Error(
        `连不上数据库：${describeError(err)}。确认 DATABASE_URL 指向的数据库可以从这台机器访问。`,
      );
    }
    connected = true;
    const db = drizzle(client, { schema });
    if (backup) return await restore(db, backup, options.restore ?? "");
    return options.apply ? await apply(db, options) : await check(db, options);
  } finally {
    await client.end();
  }
}

/** 数据库返回的原因在 err.cause 上；Drizzle 的消息里带着整条查询语句，只留第一行的开头 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { message?: string } }).cause;
  const firstLine = err.message.split("\n")[0].slice(0, 200);
  return cause?.message ? `${cause.message}（${firstLine}）` : firstLine;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(err.message);
      console.error(USAGE);
      process.exit(1);
    }
    if (err instanceof NeedsAttention) {
      console.error(err.message);
      process.exit(2);
    }
    console.error("执行失败：", describeError(err));
    if (connected) {
      console.error("出错时的事务已经回滚，或者还没有开始写入；数据库里的记录没有改动。");
    }
    process.exit(1);
  },
);
