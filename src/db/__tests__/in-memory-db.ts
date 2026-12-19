/**
 * 不依赖 PostgreSQL 的内存表替身。测试里这样接入：
 *
 *   const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
 *   vi.mock("@/db", async () => {
 *     const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
 *     mem.current = createInMemoryDb();
 *     return { db: mem.current.db };
 *   });
 *
 * 被测代码照常使用 Drizzle 查询构造器，这里读取它生成的查询条件（SQL 对象的
 * 片段），对内存里的行求值，被测代码没有数据库也能跑完整的查询语句。
 *
 * 做到的：
 *   - 插入时按 Drizzle schema 里声明的唯一索引、唯一约束、主键拦截重复，
 *     抛出与线上相同的错误形状（DrizzleQueryError，PostgresError 在 .cause 上，
 *     code = 23505）。带 where 的部分索引按同样的条件判断是否参与约束。
 *   - insert / update / delete / select（innerJoin、where、orderBy、groupBy、limit）/
 *     onConflictDoUpdate / onConflictDoNothing / returning，以及
 *     db.query.<表>.findFirst / findMany。
 *
 * 没有做的（依赖这些语义的用例不能靠这个替身证明）：
 *   - 外键约束、事务与并发隔离；
 *   - 排序规则（字符串按 UTF-16 码元序，不是 PostgreSQL 的 collation）；
 *   - 比较 jsonb 列、SQL 片段作为列值写入、select 里 count(*) 以外的表达式。
 *   遇到这些情况会直接抛错，不会悄悄给出错误结果。
 *   唯一约束只在插入时检查，update 把某一行改成与别的行相同的键时不会报错，
 *   需要这种检查的用例自己在 update 之后断言键没有重复。
 */
import { randomUUID } from "node:crypto";
import {
  Column,
  DrizzleQueryError,
  Param,
  SQL,
  StringChunk,
  Table,
  getTableColumns,
  getTableName,
  is,
  isTable,
} from "drizzle-orm";
import {
  IndexBuilder,
  PrimaryKeyBuilder,
  UniqueConstraintBuilder,
} from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { PostgresError } from "postgres";
import * as schema from "@/db/schema";

type RealDb = PostgresJsDatabase<typeof schema>;

// drizzle 把表的两个内部槽位挂在 Symbol.for 的全局符号上，类型声明里没有公开
const EXTRA_CONFIG_COLUMNS = Symbol.for("drizzle:ExtraConfigColumns");
const EXTRA_CONFIG_BUILDER = Symbol.for("drizzle:ExtraConfigBuilder");

interface SlotHolder {
  [EXTRA_CONFIG_COLUMNS]: Record<string, Column>;
  [EXTRA_CONFIG_BUILDER]?: (self: Record<string, Column>) => unknown;
}

/** 这三个构造器的字段在类型声明里标了 @internal，运行时存在，这里按结构描述 */
interface UniqueIndexLike {
  config: { name: string; unique: boolean; columns: Array<{ name: string }>; where?: SQL };
}
interface ColumnsLike {
  name?: string;
  columns: Array<{ name: string }>;
}

type PostgresErrorFields = Record<string, string>;

type Row = Map<Column, unknown>;
type Ctx = ReadonlyMap<Column, unknown>;
type PlainRow = Record<string, unknown>;

type Atom =
  | { kind: "word"; value: string }
  | { kind: "op"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }
  | { kind: "col"; column: Column }
  | { kind: "val"; value: unknown };

interface UniqueRule {
  name: string;
  columns: Column[];
  /** 部分索引的 where；没有则所有行都参与约束 */
  where?: SQL;
}

interface JoinSpec {
  table: Table;
  on: SQL;
}

interface OnConflict {
  action: "update" | "nothing";
  target?: Column | Column[] | string;
  set?: PlainRow;
}

export interface InMemoryDb {
  /** 交给 vi.mock("@/db") 的对象，类型沿用真实的 Drizzle 客户端 */
  db: RealDb;
  /** 按插入语句写入初始数据，同样经过唯一约束检查 */
  seed: (table: Table, ...rows: PlainRow[]) => Promise<void>;
  /** 按写入顺序读出某张表的全部行，键是 schema 里的属性名 */
  rows: (table: Table) => PlainRow[];
  clear: () => void;
}

// ---------------------------------------------------------------------------
// 查询条件：SQL 对象 → 片段序列 → 求值
// ---------------------------------------------------------------------------

const OPERATORS = ["<=", ">=", "<>", "!=", "=", "<", ">"];

function lex(text: string, out: Atom[]): void {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === "(") {
      out.push({ kind: "lparen" });
      i += 1;
    } else if (ch === ")") {
      out.push({ kind: "rparen" });
      i += 1;
    } else if (ch === ",") {
      out.push({ kind: "comma" });
      i += 1;
    } else if (OPERATORS.includes(text.slice(i, i + 2))) {
      out.push({ kind: "op", value: text.slice(i, i + 2) });
      i += 2;
    } else if (OPERATORS.includes(ch)) {
      out.push({ kind: "op", value: ch });
      i += 1;
    } else {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i))?.[0];
      if (!word) {
        throw new Error(
          `[in-memory-db] 查询文本里有无法识别的字符：${JSON.stringify(text.slice(i, i + 20))}（完整片段：${text}）`,
        );
      }
      out.push({ kind: "word", value: word.toLowerCase() });
      i += word.length;
    }
  }
}

function describeChunk(chunk: unknown): string {
  if (chunk === null) return "null";
  return typeof chunk === "object" ? (chunk as object).constructor.name : typeof chunk;
}

/**
 * SQL 对象由片段组成：StringChunk 是语句文字，Column 是列，Param 和直接写在
 * sql`` 里的字符串、数字、日期是参数值。这里拆成"文字"和"带类型的片段"两类。
 */
function collectPieces(node: SQL, out: Array<string | Atom>): void {
  const push = (chunk: unknown): void => {
    if (chunk === null || chunk === undefined) return;
    if (Array.isArray(chunk)) {
      for (const item of chunk) push(item);
      return;
    }
    if (is(chunk, StringChunk)) {
      out.push(chunk.value.join(""));
      return;
    }
    if (is(chunk, Column)) {
      out.push({ kind: "col", column: chunk });
      return;
    }
    if (is(chunk, Param)) {
      out.push({ kind: "val", value: chunk.value });
      return;
    }
    if (is(chunk, SQL)) {
      collectPieces(chunk, out);
      return;
    }
    if (typeof chunk === "string" || typeof chunk === "number" || chunk instanceof Date) {
      out.push({ kind: "val", value: chunk });
      return;
    }
    throw new Error(`[in-memory-db] 查询里有不支持的片段类型：${describeChunk(chunk)}`);
  };
  for (const chunk of node.queryChunks as unknown[]) push(chunk);
}

function toAtoms(node: SQL): Atom[] {
  const pieces: Array<string | Atom> = [];
  collectPieces(node, pieces);
  const atoms: Atom[] = [];
  let text = "";
  for (const piece of pieces) {
    if (typeof piece === "string") {
      text += piece;
      continue;
    }
    lex(text, atoms);
    text = "";
    atoms.push(piece);
  }
  lex(text, atoms);
  return atoms;
}

/** SQL 片段，或任何能编译成 SQL 的对象（列、子查询、查询构造器） */
function isSQLLike(value: unknown): boolean {
  return is(value, SQL) || (typeof value === "object" && value !== null && "getSQL" in value);
}

function isNull(value: unknown): boolean {
  return value === null || value === undefined;
}

function toBool(value: unknown): boolean | null {
  if (isNull(value)) return null;
  return value === true ? true : value === false ? false : Boolean(value);
}

function and3(a: unknown, b: unknown): boolean | null {
  const x = toBool(a);
  const y = toBool(b);
  if (x === false || y === false) return false;
  if (x === null || y === null) return null;
  return true;
}

function or3(a: unknown, b: unknown): boolean | null {
  const x = toBool(a);
  const y = toBool(b);
  if (x === true || y === true) return true;
  if (x === null || y === null) return null;
  return false;
}

function not3(a: unknown): boolean | null {
  const x = toBool(a);
  return x === null ? null : !x;
}

function sameValue(a: unknown, b: unknown): boolean {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  return x === y;
}

/** 返回 -1 / 0 / 1；类型无法比较时抛错 */
function orderValues(left: unknown, right: unknown): number {
  const a = left instanceof Date ? left.getTime() : left;
  const b = right instanceof Date ? right.getTime() : right;
  if (typeof a === "number" && typeof b === "number") {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Number(a) - Number(b);
  }
  throw new Error(
    `[in-memory-db] 无法比较这两个值：${JSON.stringify(a)} 与 ${JSON.stringify(b)}`,
  );
}

function compare(op: string, left: unknown, right: unknown): boolean | null {
  if (isNull(left) || isNull(right)) return null;
  const a = left instanceof Date ? left.getTime() : left;
  const b = right instanceof Date ? right.getTime() : right;
  switch (op) {
    case "=":
      return a === b;
    case "<>":
    case "!=":
      return a !== b;
    case "<":
      return orderValues(a, b) < 0;
    case "<=":
      return orderValues(a, b) <= 0;
    case ">":
      return orderValues(a, b) > 0;
    case ">=":
      return orderValues(a, b) >= 0;
    default:
      throw new Error(`[in-memory-db] 不支持的比较运算符 ${op}`);
  }
}

function likeToRegExp(pattern: string, insensitive: boolean): RegExp {
  const escape = (ch: string): string => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let source = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      i += 1;
      source += escape(pattern[i]);
    } else if (ch === "%") {
      source += "[\\s\\S]*";
    } else if (ch === "_") {
      source += "[\\s\\S]";
    } else {
      source += escape(ch);
    }
  }
  return new RegExp(`${source}$`, insensitive ? "i" : "");
}

function likeMatch(value: unknown, pattern: unknown, insensitive: boolean): boolean | null {
  if (isNull(value) || isNull(pattern)) return null;
  return likeToRegExp(String(pattern), insensitive).test(String(value));
}

/** 在一行数据上求值一个 SQL 条件，返回该条件的布尔结果（或 null） */
class ExprReader {
  private pos = 0;

  constructor(
    private readonly atoms: Atom[],
    private readonly ctx: Ctx,
  ) {}

  private peek(): Atom | undefined {
    return this.atoms[this.pos];
  }

  private take(): Atom | undefined {
    return this.atoms[this.pos++];
  }

  private peekWord(word: string): boolean {
    const next = this.peek();
    return next?.kind === "word" && next.value === word;
  }

  private expectKind(kind: "rparen" | "lparen" | "comma"): void {
    const next = this.take();
    if (next?.kind !== kind) {
      throw new Error(`[in-memory-db] 查询条件语法不对，缺少 ${kind}`);
    }
  }

  private expectWord(word: string): void {
    if (!this.peekWord(word)) {
      throw new Error(`[in-memory-db] 查询条件语法不对，缺少 ${word}`);
    }
    this.take();
  }

  /** 读取一个表达式后必须到达片段末尾 */
  evaluate(): unknown {
    const value = this.orExpr();
    const rest = this.peek();
    if (rest) {
      throw new Error(`[in-memory-db] 查询条件末尾有多余的片段 ${JSON.stringify(rest)}`);
    }
    return value;
  }

  private orExpr(): unknown {
    let left = this.andExpr();
    while (this.peekWord("or")) {
      this.take();
      left = or3(left, this.andExpr());
    }
    return left;
  }

  private andExpr(): unknown {
    let left = this.notExpr();
    while (this.peekWord("and")) {
      this.take();
      left = and3(left, this.notExpr());
    }
    return left;
  }

  private notExpr(): unknown {
    if (this.peekWord("not")) {
      this.take();
      return not3(this.notExpr());
    }
    return this.predicate();
  }

  private operand(): unknown {
    const next = this.take();
    if (next?.kind === "col") {
      const value = this.ctx.get(next.column);
      return value === undefined ? null : value;
    }
    if (next?.kind === "val") return next.value;
    throw new Error(`[in-memory-db] 条件里出现了不支持的操作数 ${JSON.stringify(next)}`);
  }

  private predicate(): unknown {
    let left: unknown;
    if (this.peek()?.kind === "lparen") {
      this.take();
      left = this.orExpr();
      this.expectKind("rparen");
    } else {
      left = this.operand();
    }
    for (;;) {
      const next = this.peek();
      if (!next) return left;
      if (next.kind === "op") {
        this.take();
        return compare(next.value, left, this.operand());
      }
      if (next.kind === "word" && next.value === "is") {
        this.take();
        const negated = this.peekWord("not");
        if (negated) this.take();
        this.expectWord("null");
        return negated ? !isNull(left) : isNull(left);
      }
      if (next.kind === "word" && (next.value === "like" || next.value === "ilike")) {
        this.take();
        return likeMatch(left, this.operand(), next.value === "ilike");
      }
      if (next.kind === "word" && next.value === "not") {
        this.take();
        const operator = this.take();
        if (operator?.kind !== "word" || (operator.value !== "like" && operator.value !== "ilike")) {
          throw new Error("[in-memory-db] 只支持 NOT LIKE / NOT ILIKE / NOT IN");
        }
        return not3(likeMatch(left, this.operand(), operator.value === "ilike"));
      }
      if (next.kind === "word" && next.value === "in") {
        this.take();
        this.expectKind("lparen");
        const values: unknown[] = [];
        if (this.peek()?.kind !== "rparen") {
          values.push(this.operand());
          while (this.peek()?.kind === "comma") {
            this.take();
            values.push(this.operand());
          }
        }
        this.expectKind("rparen");
        if (isNull(left)) return null;
        return values.some((value) => compare("=", left, value) === true);
      }
      return left;
    }
  }
}

function evaluate(node: SQL, ctx: Ctx): unknown {
  return new ExprReader(toAtoms(node), ctx).evaluate();
}

function truthy(node: SQL, ctx: Ctx): boolean {
  return evaluate(node, ctx) === true;
}

/** 读取一个排序项：表达式后面可以跟 asc / desc */
function readOrderSpec(expr: SQL): { atoms: Atom[]; direction: "asc" | "desc" } {
  const atoms = toAtoms(expr);
  const direction = atoms.at(-1);
  if (direction?.kind === "word" && direction.value === "desc") {
    return { atoms: atoms.slice(0, -1), direction: "desc" };
  }
  if (direction?.kind === "word" && direction.value === "asc") {
    return { atoms: atoms.slice(0, -1), direction: "asc" };
  }
  return { atoms, direction: "asc" };
}

function sortContexts(ctxs: Ctx[], specs: SQL[]): void {
  if (!specs.length) return;
  const prepared = specs.map(readOrderSpec);
  const preparedWithValue = prepared.map((spec) => ({
    direction: spec.direction,
    value: (ctx: Ctx): unknown => new ExprReader(spec.atoms, ctx).evaluate(),
  }));
  ctxs.sort((x, y) => {
    for (const spec of preparedWithValue) {
      const a = spec.value(x);
      const b = spec.value(y);
      let result: number;
      if (isNull(a) || isNull(b)) {
        if (isNull(a) && isNull(b)) {
          result = 0;
        } else if (spec.direction === "desc") {
          result = isNull(a) ? -1 : 1;
        } else {
          result = isNull(a) ? 1 : -1;
        }
      } else {
        result = orderValues(a, b);
        if (spec.direction === "desc") result = -result;
      }
      if (result !== 0) return result;
    }
    return 0;
  });
}

// ---------------------------------------------------------------------------
// 表结构：唯一约束与列默认值，都从 Drizzle schema 里读，不在这里另行维护
// ---------------------------------------------------------------------------

const ruleCache = new WeakMap<Table, UniqueRule[]>();

/** Drizzle 把索引里引用的列复制成只带列名的对象，这里按数据库列名换回表上的真实列 */
function uniqueRules(table: Table): UniqueRule[] {
  const cached = ruleCache.get(table);
  if (cached) return cached;

  const realColumns = getTableColumns(table);
  const realByName = new Map<string, Column>();
  for (const column of Object.values(realColumns)) realByName.set(column.name, column);
  const realOf = (name: string): Column => {
    const column = realByName.get(name);
    if (!column) throw new Error(`[in-memory-db] 索引引用了表上不存在的列 ${name}`);
    return column;
  };

  const rules: UniqueRule[] = [];
  const slots = table as unknown as SlotHolder;
  const configs = slots[EXTRA_CONFIG_BUILDER]?.(slots[EXTRA_CONFIG_COLUMNS]);
  const items = Array.isArray(configs)
    ? (configs as unknown[])
    : Object.values((configs ?? {}) as Record<string, unknown>);
  for (const item of items) {
    if (is(item, IndexBuilder)) {
      const { config } = item as unknown as UniqueIndexLike;
      if (config.unique) {
        rules.push({
          name: config.name,
          columns: config.columns.map((column) => realOf(column.name)),
          where: config.where,
        });
      }
    } else if (is(item, UniqueConstraintBuilder)) {
      const { name, columns } = item as unknown as ColumnsLike & { name?: string };
      const real = columns.map((column) => realOf(column.name));
      rules.push({
        name: name ?? `${getTableName(table)}_${real.map((column) => column.name).join("_")}_key`,
        columns: real,
      });
    } else if (is(item, PrimaryKeyBuilder)) {
      rules.push({
        name: `${getTableName(table)}_pkey`,
        columns: (item as unknown as ColumnsLike).columns.map((column) => realOf(column.name)),
      });
    }
  }
  const primaryKey = Object.values(realColumns).filter((column) => column.primary);
  const primaryKeyRule = rules.find((rule) => rule.name === `${getTableName(table)}_pkey`);
  if (primaryKey.length && !primaryKeyRule) {
    rules.push({ name: `${getTableName(table)}_pkey`, columns: primaryKey });
  }

  ruleCache.set(table, rules);
  return rules;
}

/** SQL 对象里的语句文字，列和参数跳过，用来认出 gen_random_uuid() / now() / count(*) 这类写法 */
function plainText(node: SQL): string {
  let text = "";
  const walk = (current: SQL): void => {
    for (const chunk of current.queryChunks as unknown[]) {
      if (is(chunk, StringChunk)) {
        text += chunk.value.join("");
      } else if (is(chunk, SQL)) {
        walk(chunk);
      } else if (Array.isArray(chunk)) {
        for (const item of chunk) {
          if (is(item, SQL)) walk(item);
          else if (is(item, StringChunk)) text += item.value.join("");
        }
      }
    }
  };
  walk(node);
  return text.replace(/\s+/g, " ").trim();
}

function defaultValueOf(column: Column): unknown {
  if (column.defaultFn) return column.defaultFn();
  if (!column.hasDefault) return null;
  const fallback = column.default;
  if (is(fallback, SQL)) {
    const text = plainText(fallback);
    if (text === "gen_random_uuid()" || text === "uuid_generate_v4()") return randomUUID();
    if (text === "now()" || text === "current_timestamp") return new Date();
    if (/^'\[\]'::jsonb?$/i.test(text)) return [];
    if (/^'\{\}'::jsonb?$/i.test(text)) return {};
    throw new Error(`[in-memory-db] 没有登记的列默认值表达式 ${text}（列 ${column.name}）`);
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// 可等待的执行对象：查询构造器在 await 时才执行
// ---------------------------------------------------------------------------

class Executable<T> {
  constructor(private readonly run: () => T) {}

  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve()
      .then(this.run)
      .then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<T | TResult> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.then(
      (value) => {
        onfinally?.();
        return value;
      },
      (reason) => {
        onfinally?.();
        throw reason;
      },
    );
  }
}

type Awaitable<T> = T & Pick<Executable<PlainRow[]>, "then" | "catch" | "finally">;

/** 让链式构造器可以 await：链到哪一步就按当时的配置执行 */
function awaitable<T extends object>(builder: T, run: () => PlainRow[]): Awaitable<T> {
  const executable = new Executable(run);
  return Object.assign(builder, {
    then: executable.then.bind(executable),
    catch: executable.catch.bind(executable),
    finally: executable.finally.bind(executable),
  });
}

interface SelectState {
  projection?: PlainRow;
  table?: Table;
  joins: JoinSpec[];
  where?: SQL;
  orderBy: SQL[];
  groupBy: unknown[];
  limit?: number;
  offset?: number;
}

interface InsertState {
  rows: PlainRow[];
  onConflict?: OnConflict;
  returning?: unknown;
}

interface UpdateState {
  patch?: PlainRow;
  where?: SQL;
  returning?: unknown;
}

interface DeleteState {
  where?: SQL;
  returning?: unknown;
}

interface RqbConfig {
  where?: SQL;
  columns?: PlainRow;
  orderBy?: SQL[];
  limit?: number;
  offset?: number;
  with?: unknown;
}

function unsupported(what: string): never {
  throw new Error(`[in-memory-db] 不支持 ${what}`);
}

function missing(step: string, query: string): never {
  throw new Error(`[in-memory-db] ${query} 查询缺少 ${step}`);
}

/** 与驱动抛出时形状相同的唯一约束错误：DrizzleQueryError 包着带 SQLSTATE 的 PostgresError */
export function uniqueViolationError(constraintName: string, detail: string): DrizzleQueryError {
  return new DrizzleQueryError(
    'insert into "missions"',
    [],
    new (PostgresError as unknown as new (fields: Record<string, string>) => PostgresError)({
      severity_local: "ERROR",
      severity: "ERROR",
      code: "23505",
      message: `duplicate key value violates unique constraint "${constraintName}"`,
      detail,
      constraint_name: constraintName,
    }),
  );
}

export function createInMemoryDb(): InMemoryDb {
  const stores = new Map<Table, Row[]>();

  const rowsOf = (table: Table): Row[] => {
    let rows = stores.get(table);
    if (!rows) {
      rows = [];
      stores.set(table, rows);
    }
    return rows;
  };

  // 写入前深拷贝，相当于一次数据库往返：之后调用方改动原对象，不影响已经写入的行
  const clone = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value;
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  };

  // 部分索引的 where 引用的是 schema 回调里的附加配置列，与表上的真实列按属性名对应
  const ctxOf = (table: Table, row: Row): Ctx => {
    const ctx = new Map<Column, unknown>(row);
    const realColumns = getTableColumns(table);
    const extraColumns = (table as unknown as SlotHolder)[EXTRA_CONFIG_COLUMNS];
    for (const [key, extra] of Object.entries(extraColumns)) {
      const column = realColumns[key];
      if (column) ctx.set(extra, row.get(column));
    }
    return ctx;
  };

  /** postgres-js 用服务端错误包的各字段构造 PostgresError（见驱动 src/errors.js） */
  const pgError = (code: string, message: string, fields: Record<string, string>): PostgresError =>
    new (PostgresError as unknown as new (fields: PostgresErrorFields) => PostgresError)({
      severity: "ERROR",
      code,
      message,
      ...fields,
    });

  const ruleKey = (row: Row, rule: UniqueRule): unknown[] | null => {
    const key = rule.columns.map((column) => row.get(column));
    return key.some(isNull) ? null : key;
  };

  const sameKey = (a: unknown[], b: unknown[]): boolean =>
    a.length === b.length && a.every((value, index) => sameValue(value, b[index]));

  const ruleApplies = (table: Table, rule: UniqueRule, row: Row): boolean =>
    !rule.where || truthy(rule.where, ctxOf(table, row));

  const findConflict = (table: Table, rule: UniqueRule, row: Row): Row | undefined => {
    const key = ruleKey(row, rule);
    if (!key) return undefined;
    return rowsOf(table).find((existing) => {
      const existingKey = ruleKey(existing, rule);
      return (
        existingKey !== null &&
        ruleApplies(table, rule, existing) &&
        sameKey(existingKey, key)
      );
    });
  };

  const uniqueViolation = (
    table: Table,
    rule: UniqueRule,
    row: Row,
    query: string,
    params: unknown[],
  ): DrizzleQueryError => {
    const columnNames = rule.columns.map((column) => column.name).join(", ");
    const values = rule.columns
      .map((column) => {
        const value = row.get(column);
        return value instanceof Date ? value.toISOString() : String(value);
      })
      .join(", ");
    return new DrizzleQueryError(
      query,
      params,
      pgError(
        "23505",
        `duplicate key value violates unique constraint "${rule.name}"`,
        {
          detail: `Key (${columnNames})=(${values}) already exists.`,
          schema_name: "public",
          table_name: getTableName(table),
          constraint_name: rule.name,
        },
      ),
    );
  };

  const buildRow = (table: Table, input: PlainRow, query: string, params: unknown[]): Row => {
    const row: Row = new Map();
    for (const [key, column] of Object.entries(getTableColumns(table))) {
      const supplied = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined;
      let value: unknown;
      if (supplied !== undefined) {
        if (isSQLLike(supplied)) {
          unsupported(`用 SQL 片段作为列值写入（${getTableName(table)}.${key}）`);
        }
        value = clone(supplied);
      } else if (column.defaultFn) {
        value = column.defaultFn();
      } else if (column.hasDefault) {
        value = defaultValueOf(column);
      } else {
        value = null;
      }
      if (value === null && column.notNull) {
        throw new DrizzleQueryError(
          query,
          params,
          pgError(
            "23502",
            `null value in column "${column.name}" of relation "${getTableName(table)}" violates not-null constraint`,
            { column_name: column.name, table_name: getTableName(table) },
          ),
        );
      }
      row.set(column, value);
    }
    return row;
  };

  const toPlainRow = (table: Table, ctx: Ctx): PlainRow => {
    const out: PlainRow = {};
    for (const [key, column] of Object.entries(getTableColumns(table))) {
      out[key] = clone(ctx.get(column) ?? null);
    }
    return out;
  };

  const project = (projection: PlainRow, ctx: Ctx): PlainRow => {
    const out: PlainRow = {};
    for (const [key, expr] of Object.entries(projection)) {
      if (!is(expr, Column)) {
        unsupported(`select 里除列以外的表达式（${key}）`);
      }
      out[key] = clone(ctx.get(expr) ?? null);
    }
    return out;
  };

  const returningRows = (table: Table, rows: Row[], returning: unknown): PlainRow[] => {
    if (returning === undefined) {
      return rows.map((row) => toPlainRow(table, ctxOf(table, row)));
    }
    if (is(returning, Column) || Array.isArray(returning)) {
      const columns = (Array.isArray(returning) ? returning : [returning]) as Column[];
      const entries = Object.entries(getTableColumns(table));
      return rows.map((row) => {
        const out: PlainRow = {};
        for (const column of columns) {
          const key = entries.find(([, tableColumn]) => tableColumn === column)?.[0] ?? column.name;
          out[key] = clone(row.get(column) ?? null);
        }
        return out;
      });
    }
    return rows.map((row) => project(returning as PlainRow, ctxOf(table, row)));
  };

  const runSelect = (state: SelectState): PlainRow[] => {
    const table = state.table;
    if (!table) missing("from", "select");
    const source = table as Table;
    let ctxs: Ctx[] = rowsOf(source).map((row) => ctxOf(source, row));
    for (const join of state.joins) {
      const joined: Ctx[] = [];
      for (const ctx of ctxs) {
        for (const joinRow of rowsOf(join.table)) {
          const merged = new Map<Column, unknown>([...ctx, ...joinRow]);
          if (truthy(join.on, merged)) joined.push(merged);
        }
      }
      ctxs = joined;
    }
    if (state.where) ctxs = ctxs.filter((ctx) => truthy(state.where as SQL, ctx));

    if (state.groupBy.length) {
      const [groupColumn] = state.groupBy;
      if (state.groupBy.length !== 1 || state.orderBy.length || !is(groupColumn, Column)) {
        unsupported("按多列 groupBy，或 groupBy 之后 orderBy");
      }
      const groups = new Map<unknown, Ctx[]>();
      for (const ctx of ctxs) {
        const key = ctx.get(groupColumn) ?? null;
        const bucket = groups.get(key);
        if (bucket) {
          bucket.push(ctx);
        } else {
          groups.set(key, [ctx]);
        }
      }
      const projection = state.projection ?? {};
      return [...groups.entries()].map(([key, group]) => {
        const out: PlainRow = {};
        for (const [outKey, expr] of Object.entries(projection)) {
          if (is(expr, Column) && expr === groupColumn) {
            out[outKey] = key;
          } else if (is(expr, SQL) && plainText(expr).replace(/\s+/g, "") === "count(*)") {
            out[outKey] = String(group.length);
          } else {
            unsupported(`groupBy 查询里 ${outKey} 这个表达式`);
          }
        }
        return out;
      });
    }

    sortContexts(ctxs, state.orderBy);
    const offset = state.offset ?? 0;
    ctxs =
      state.limit !== undefined ? ctxs.slice(offset, offset + state.limit) : ctxs.slice(offset);
    if (state.projection) return ctxs.map((ctx) => project(state.projection as PlainRow, ctx));
    if (state.joins.length) unsupported("多表查询不带字段清单");
    return ctxs.map((ctx) => toPlainRow(source, ctx));
  };

  const runInsert = (state: InsertState, table: Table): PlainRow[] => {
    const rules = uniqueRules(table);
    const query = `insert into "${getTableName(table)}"`;
    const params = state.rows;

    // PostgreSQL 在语句开始执行时就要求 onConflict 的 target 对应一个唯一约束（42P10），
    // 与这一行最终有没有冲突无关
    let arbiter: UniqueRule | undefined;
    if (state.onConflict?.target) {
      const target = state.onConflict.target;
      const names = (Array.isArray(target) ? target : [target]).map((item) =>
        typeof item === "string" ? item : item.name,
      );
      arbiter = rules.find(
        (rule) =>
          rule.columns.length === names.length &&
          rule.columns.every((column) => names.includes(column.name)),
      );
      if (!arbiter) {
        throw new DrizzleQueryError(
          query,
          params,
          pgError(
            "42P10",
            "there is no unique or exclusion constraint matching the ON CONFLICT specification",
            { table_name: getTableName(table) },
          ),
        );
      }
    }

    const written: Row[] = [];
    for (const input of state.rows) {
      const row = buildRow(table, input, query, [input]);
      const violated = rules.filter((rule) => findConflict(table, rule, row));
      if (violated.length) {
        if (!state.onConflict) throw uniqueViolation(table, violated[0], row, query, [input]);

        if (state.onConflict.action === "nothing") {
          if (arbiter && !violated.includes(arbiter)) {
            throw uniqueViolation(table, violated[0], row, query, [input]);
          }
          continue;
        }
        if (!arbiter || !violated.includes(arbiter)) {
          throw uniqueViolation(table, violated[0], row, query, [input]);
        }
        const existing = findConflict(table, arbiter, row);
        if (!existing) continue;
        for (const [key, value] of Object.entries(state.onConflict.set ?? {})) {
          if (is(value, SQL)) unsupported("onConflictDoUpdate 的 set 里用 SQL 片段");
          const column = getTableColumns(table)[key];
          if (!column) unsupported(`onConflictDoUpdate 写入不存在的列 ${key}`);
          existing.set(column, clone(value));
        }
        written.push(existing);
        continue;
      }
      rowsOf(table).push(row);
      written.push(row);
    }
    return returningRows(table, written, state.returning);
  };

  const runUpdate = (state: UpdateState, table: Table): PlainRow[] => {
    if (!state.patch) missing("set", "update");
    const columns = getTableColumns(table);
    const patch = new Map<Column, unknown>();
    for (const [key, value] of Object.entries(state.patch)) {
      const column = columns[key];
      if (!column) unsupported(`update 写入不存在的列 ${key}`);
      if (isSQLLike(value)) {
        unsupported(`update 的 set 里用 SQL 片段（${key}）`);
      }
      patch.set(column, clone(value));
    }
    for (const column of Object.values(columns)) {
      if (column.onUpdateFn && !patch.has(column)) patch.set(column, column.onUpdateFn());
    }
    const matched: Row[] = [];
    for (const row of rowsOf(table)) {
      if (state.where && !truthy(state.where, ctxOf(table, row))) continue;
      for (const [column, value] of patch) row.set(column, value);
      matched.push(row);
    }
    return returningRows(table, matched, state.returning);
  };

  const runDelete = (state: DeleteState, table: Table): PlainRow[] => {
    const store = rowsOf(table);
    const removed: Row[] = [];
    for (let index = store.length - 1; index >= 0; index -= 1) {
      const row = store[index];
      if (state.where && !truthy(state.where, ctxOf(table, row))) continue;
      store.splice(index, 1);
      removed.unshift(row);
    }
    return returningRows(table, removed, state.returning);
  };

  const rqbRows = (table: Table, config: RqbConfig): PlainRow[] => {
    if (config.with) unsupported("关系查询里的 with");
    let ctxs = rowsOf(table).map((row) => ctxOf(table, row));
    if (config.where) ctxs = ctxs.filter((ctx) => truthy(config.where as SQL, ctx));
    sortContexts(ctxs, config.orderBy ?? []);
    const offset = config.offset ?? 0;
    ctxs =
      config.limit !== undefined ? ctxs.slice(offset, offset + config.limit) : ctxs.slice(offset);
    const columns = getTableColumns(table);
    return ctxs.map((ctx) => {
      if (!config.columns) return toPlainRow(table, ctx);
      const out: PlainRow = {};
      for (const [key, enabled] of Object.entries(config.columns)) {
        if (enabled === false || !columns[key]) continue;
        out[key] = clone(ctx.get(columns[key]) ?? null);
      }
      return out;
    });
  };

  const queryApi = new Proxy(
    {},
    {
      get(_target, propertyName: string) {
        const table = (schema as unknown as Record<string, unknown>)[propertyName];
        if (!isTable(table)) {
          throw new Error(`[in-memory-db] schema 里没有表 ${String(propertyName)}`);
        }
        return {
          findFirst: (config: RqbConfig = {}) => rqbRows(table, config)[0],
          findMany: (config: RqbConfig = {}) => rqbRows(table, config),
        };
      },
    },
  );

  const db = {
    select: (projection?: PlainRow) => {
      const state: SelectState = { projection, joins: [], orderBy: [], groupBy: [] };
      const builder = {
        from: (table: Table) => {
          state.table = table;
          return builder;
        },
        innerJoin: (table: Table, on: SQL) => {
          state.joins.push({ table, on });
          return builder;
        },
        where: (condition: SQL) => {
          state.where = condition;
          return builder;
        },
        orderBy: (...specs: SQL[]) => {
          state.orderBy.push(...specs);
          return builder;
        },
        groupBy: (...columns: unknown[]) => {
          state.groupBy.push(...columns);
          return builder;
        },
        limit: (count: number) => {
          state.limit = count;
          return builder;
        },
        offset: (count: number) => {
          state.offset = count;
          return builder;
        },
      };
      return awaitable(builder, () => runSelect(state));
    },
    insert: (table: Table) => {
      const state: InsertState = { rows: [] };
      const builder = {
        values: (values: PlainRow | PlainRow[]) => {
          state.rows = Array.isArray(values) ? values : [values];
          return builder;
        },
        onConflictDoUpdate: (config: {
          target: Column | Column[] | string;
          set: PlainRow;
        }) => {
          state.onConflict = { action: "update", ...config };
          return builder;
        },
        onConflictDoNothing: (config: { target?: Column | Column[] | string } = {}) => {
          state.onConflict = { action: "nothing", ...config };
          return builder;
        },
        returning: (projection?: unknown) => {
          state.returning = projection;
          return builder;
        },
      };
      return awaitable(builder, () => runInsert(state, table));
    },
    update: (table: Table) => {
      const state: UpdateState = {};
      const builder = {
        set: (patch: PlainRow) => {
          state.patch = patch;
          return builder;
        },
        where: (condition: SQL) => {
          state.where = condition;
          return builder;
        },
        returning: (projection?: unknown) => {
          state.returning = projection;
          return builder;
        },
      };
      return awaitable(builder, () => runUpdate(state, table));
    },
    delete: (table: Table) => {
      const state: DeleteState = {};
      const builder = {
        where: (condition: SQL) => {
          state.where = condition;
          return builder;
        },
        returning: (projection?: unknown) => {
          state.returning = projection;
          return builder;
        },
      };
      return awaitable(builder, () => runDelete(state, table));
    },
    query: queryApi,
  };

  return {
    db: db as unknown as RealDb,
    seed: async (table: Table, ...rows: PlainRow[]) => {
      await db.insert(table).values(rows);
    },
    rows: (table: Table) => rowsOf(table).map((row) => toPlainRow(table, ctxOf(table, row))),
    clear: () => {
      stores.clear();
    },
  };
}
