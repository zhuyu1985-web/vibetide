import net from "node:net";

/**
 * 假的 PostgreSQL 服务端，只实现账号状态查询用得到的那一小段协议（第 3 版）。
 *
 * 用途：让 account-state 模块对着真实的 postgres 驱动跑一遍，测试环境里不需要数据库。
 * 它接受连接、完成启动握手，并按调用方给好的脚本回复查询。
 */

export type FakeReply =
  /** 返回若干行，每行只有一个 hash 列 */
  | { kind: "rows"; hashes: Array<string | null> }
  /** 返回一个错误 */
  | { kind: "error"; code: string }
  /** 不回复，用来模拟查询卡住 */
  | { kind: "hang" };

export type FakeQuery = {
  /** Parse 消息里的 SQL 文本 */
  sql: string;
  /** Bind 消息里的参数，按文本解码 */
  params: string[];
};

export type FakePostgres = {
  port: number;
  /** 收到的每一个查询 */
  queries: FakeQuery[];
  /** 收到的取消请求个数（驱动取消查询时会另开一条连接发取消请求） */
  cancelRequests: () => number;
  close: () => Promise<void>;
};

const SSL_REQUEST = 80877103;
const CANCEL_REQUEST = 80877102;
const TEXT_OID = 25;

function i16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
}

function i32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

/** 以 NUL 结尾的字符串 */
function z(s: string): Buffer {
  return Buffer.concat([Buffer.from(s, "utf8"), Buffer.from([0])]);
}

function message(type: string, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  return Buffer.concat([Buffer.from(type, "latin1"), i32(payload.length + 4), payload]);
}

function rowDescription(): Buffer {
  return message(
    "T",
    i16(1),
    z("hash"),
    i32(0), // 表的 oid
    i16(1), // 列序号
    i32(TEXT_OID),
    i16(-1), // 变长类型
    i32(-1),
    i16(0), // 文本格式
  );
}

function dataRow(hash: string | null): Buffer {
  if (hash === null) return message("D", i16(1), i32(-1));
  const value = Buffer.from(hash, "utf8");
  return message("D", i16(1), i32(value.length), value);
}

function errorResponse(code: string): Buffer {
  return message(
    "E",
    Buffer.from("S"),
    z("ERROR"),
    Buffer.from("V"),
    z("ERROR"),
    Buffer.from("C"),
    z(code),
    Buffer.from("M"),
    z("fake postgres error"),
    Buffer.from([0]),
  );
}

function readZ(buffer: Buffer, offset: number): [string, number] {
  const end = buffer.indexOf(0, offset);
  return [buffer.toString("utf8", offset, end), end + 1];
}

/** 拆出缓冲区里完整的消息；没有 type 字节的启动包单独处理 */
function splitMessages(
  buffer: Buffer,
): Array<{ type: string; body: Buffer }> | "incomplete" {
  const messages: Array<{ type: string; body: Buffer }> = [];
  let offset = 0;
  while (offset + 5 <= buffer.length) {
    const length = buffer.readUInt32BE(offset + 1);
    if (offset + 1 + length > buffer.length) return "incomplete";
    messages.push({
      type: buffer.toString("latin1", offset, offset + 1),
      body: buffer.subarray(offset + 5, offset + 1 + length),
    });
    offset += 1 + length;
  }
  if (offset !== buffer.length) return "incomplete";
  return messages;
}

function parseBind(body: Buffer): string[] {
  let offset = readZ(body, 0)[1]; // portal 名
  offset = readZ(body, offset)[1]; // statement 名
  const formatCount = body.readInt16BE(offset);
  offset += 2 + formatCount * 2;
  const paramCount = body.readInt16BE(offset);
  offset += 2;
  const params: string[] = [];
  for (let i = 0; i < paramCount; i += 1) {
    const length = body.readInt32BE(offset);
    offset += 4;
    if (length === -1) {
      params.push("<null>");
    } else {
      params.push(body.toString("utf8", offset, offset + length));
      offset += length;
    }
  }
  return params;
}

export function startFakePostgres(script: FakeReply[]): Promise<FakePostgres> {
  const sockets = new Set<net.Socket>();
  const queries: FakeQuery[] = [];
  // 正在等回复的那个连接：收到取消请求时让它手里的查询结束
  let hanging: net.Socket | null = null;
  let cancels = 0;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let started = false;
    let pending = Buffer.alloc(0);
    let current: FakeQuery | null = null;

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);

      if (!started) {
        if (pending.length < 8) return;
        const code = pending.readUInt32BE(4);
        if (code === SSL_REQUEST) {
          pending = pending.subarray(8);
          socket.write("N");
          return;
        }
        if (code === CANCEL_REQUEST) {
          cancels += 1;
          if (hanging) {
            hanging.write(
              Buffer.concat([errorResponse("57014"), message("Z", Buffer.from("I"))]),
            );
            hanging = null;
          }
          socket.destroy();
          return;
        }
        const length = pending.readUInt32BE(0);
        if (pending.length < length) return;
        pending = pending.subarray(length);
        started = true;
        socket.write(
          Buffer.concat([
            message("R", i32(0)), // AuthenticationOk
            message("K", i32(4242), i32(1313)), // BackendKeyData
            message("S", z("server_version"), z("16.0")),
            message("Z", Buffer.from("I")),
          ]),
        );
      }

      const messages = splitMessages(pending);
      if (messages === "incomplete") return;
      pending = Buffer.alloc(0);

      // 驱动带参数的查询分两步发：先发 Parse 和 Describe 等回执，再发 Bind、Execute、Sync。
      // 所以按收到的每一条消息逐条回复，不能等 Sync 到了再一起回。
      for (const { type, body } of messages) {
        if (type === "X") {
          socket.end();
          return;
        }
        if (type === "P") {
          const [, nameEnd] = readZ(body, 0);
          const [sql, sqlEnd] = readZ(body, nameEnd);
          const paramCount = body.readInt16BE(sqlEnd);
          current = { sql, params: [] };
          socket.write(
            Buffer.concat([
              message("1"), // ParseComplete
              message(
                "t", // ParameterDescription
                i16(paramCount),
                ...Array.from({ length: paramCount }, () => i32(TEXT_OID)),
              ),
            ]),
          );
        } else if (type === "D") {
          socket.write(rowDescription());
        } else if (type === "B") {
          if (current) current.params = parseBind(body);
          socket.write(message("2")); // BindComplete
        } else if (type === "E") {
          const query = current ?? { sql: "", params: [] };
          queries.push(query);
          const reply: FakeReply = script[queries.length - 1] ?? {
            kind: "rows",
            hashes: [],
          };
          if (reply.kind === "hang") {
            hanging = socket;
            return;
          }
          if (reply.kind === "error") {
            socket.write(errorResponse(reply.code));
          } else {
            socket.write(
              Buffer.concat([
                ...reply.hashes.map(dataRow),
                message("C", z(`SELECT ${reply.hashes.length}`)),
              ]),
            );
          }
        } else if (type === "S") {
          socket.write(message("Z", Buffer.from("I"))); // ReadyForQuery
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("假的 PostgreSQL 服务端没有拿到端口"));
        return;
      }
      resolve({
        port: address.port,
        queries,
        cancelRequests: () => cancels,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}
