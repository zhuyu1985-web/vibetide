import type { Sql } from "postgres";
import { isAccountActive } from "./password-hash";

/**
 * 账号当前的启用状态，proxy 用它判断已有会话是否还有效。
 *
 * - `active`：账号启用。password_hash 非空；免登账号的占位值也算。
 * - `inactive`：账号已停用，或者这一行已经不存在。
 * - `unknown`：这次没查出来，原因是数据库连不上、查询超时，或者没有配置连接地址。
 */
export type AccountState = "active" | "inactive" | "unknown";

/** 一次查询最多等多久。超过后不再等，按 unknown 处理。 */
export const ACCOUNT_STATE_TIMEOUT_MS = 3_000;

/** 查询失败或超时后，这段时间内的请求不再查库。 */
export const ACCOUNT_STATE_PAUSE_MS = 5_000;

/**
 * 最多同时开几条连接。每个带会话的请求都查一次库，同时到达的请求分到几条连接上，
 * 不在一条连接后面排队。排队的时间算在 ACCOUNT_STATE_TIMEOUT_MS 里：一条连接时
 * 排在前面的查询一慢，后面的查询就跟着超时，超时之后所有账号 5 秒内都不查。
 * 2026-12-22 用假服务端试过（每次往返 3 毫秒，单次查询约 8 毫秒）：一条连接时
 * 600 个账号同时到达有 255 到 259 个等到超时，5 条连接时没有超时的。
 */
const ACCOUNT_STATE_POOL_SIZE = 5;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PasswordHashRow = { hash: string | null };

const globalForState = globalThis as unknown as {
  __accountStateClient?: Promise<Sql>;
};

let clientPromise: Promise<Sql> | null = null;
let pauseUntil = 0;
const inFlight = new Map<string, Promise<AccountState>>();

function getClient(): Promise<Sql> | null {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  if (!clientPromise) {
    if (process.env.NODE_ENV === "production") {
      clientPromise = createClient(url);
    } else {
      // 开发模式下 proxy 文件一改动模块就会重新加载，客户端挂在 globalThis 上，避免重复创建
      clientPromise = (globalForState.__accountStateClient ??= createClient(url));
    }
  }
  return clientPromise;
}

function createClient(url: string): Promise<Sql> {
  // 处理带会话的请求时才加载驱动。
  return import("postgres").then(({ default: postgres }) =>
    postgres(url, {
      // PgBouncer 的 transaction 模式不支持 prepared statement，这里也用不到
      prepare: false,
      max: ACCOUNT_STATE_POOL_SIZE,
      // 和查询超时一致。超时后不留着还在握手的连接。
      connect_timeout: ACCOUNT_STATE_TIMEOUT_MS / 1000,
      // 驱动默认的重连等待一次比一次长，几次之后一次等待就超过上面的超时，
      // 那样每次连不上都要等满 3 秒。改成固定 50 毫秒，连不上就尽快报错。
      backoff: () => 0.05,
      // 查询不涉及数组类型的列，省掉连接后取类型的那一次往返
      fetch_types: false,
      idle_timeout: 300,
      max_lifetime: 900,
    }),
  );
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code);
  }
  return "没有错误码";
}

function pauseAfterFailure(reason: string): void {
  // 已经在暂停期里（例如同时到达的查询一起超时）就不再记，每个暂停期只记一条
  const alreadyPaused = Date.now() < pauseUntil;
  pauseUntil = Date.now() + ACCOUNT_STATE_PAUSE_MS;
  if (alreadyPaused) return;
  console.warn(
    `[auth] 账号状态查询失败（${reason}）。${ACCOUNT_STATE_PAUSE_MS / 1000} 秒内不再查询，` +
      "这段时间内已有会话按账号启用处理。",
  );
}

async function lookup(userId: string): Promise<AccountState> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const client = await getClient();
    if (!client) return "unknown";

    const query = client<PasswordHashRow[]>`
      select password_hash as hash
      from public.user_profiles
      where id = ${userId}
      limit 1
    `;
    // 超时后这个查询还会以失败结束，先接住，避免进程收到未处理的 promise 拒绝
    query.catch(() => {});

    const rows = await Promise.race([
      query,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ACCOUNT_STATE_TIMEOUT_MS);
      }),
    ]);

    if (rows === null) {
      // 驱动的类型声明里 cancel() 的返回值写成 void，实际返回的是 promise
      void Promise.resolve(query.cancel());
      pauseAfterFailure(`超过 ${ACCOUNT_STATE_TIMEOUT_MS / 1000} 秒没有结果`);
      return "unknown";
    }
    return isAccountActive({ passwordHash: rows[0]?.hash ?? null })
      ? "active"
      : "inactive";
  } catch (error) {
    pauseAfterFailure(errorCode(error));
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 查账号是否启用。每次调用查一次库，同一账号同时到达的调用合并成一次。
 * 查询失败或超时时返回 unknown，并在 ACCOUNT_STATE_PAUSE_MS 内直接返回 unknown。
 */
export async function getAccountState(userId: string): Promise<AccountState> {
  // cookie 里不是 UUID 的 id 不可能对应账号表里的行
  if (!UUID_PATTERN.test(userId)) return "inactive";
  if (Date.now() < pauseUntil) return "unknown";

  const running = inFlight.get(userId);
  if (running) return running;

  const task = lookup(userId).finally(() => {
    if (inFlight.get(userId) === task) inFlight.delete(userId);
  });
  inFlight.set(userId, task);
  return task;
}
