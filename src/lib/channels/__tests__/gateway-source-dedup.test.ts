import { describe, it, expect, vi, beforeEach } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
const mocks = vi.hoisted(() => ({
  recordInboundMessage: vi.fn(),
  recordOutboundMessage: vi.fn(),
  findTemplateByNameOrSlug: vi.fn(),
  executeMissionDirect: vi.fn(),
  executeAllTasksDirect: vi.fn(),
  loadAvailableEmployees: vi.fn(),
  buildAdHocTasks: vi.fn(),
  revalidatePath: vi.fn(),
  inngestSend: vi.fn(),
  getOrCreateSession: vi.fn(),
  updateSession: vi.fn(),
  resetSession: vi.fn(),
  session: { row: {} as Record<string, unknown> },
}));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});
vi.mock("@/app/actions/channels", () => ({
  recordInboundMessage: mocks.recordInboundMessage,
  recordOutboundMessage: mocks.recordOutboundMessage,
}));
vi.mock("@/lib/dal/workflow-templates-listing", () => ({
  findTemplateByNameOrSlug: mocks.findTemplateByNameOrSlug,
}));
vi.mock("@/lib/mission-executor", () => ({
  executeMissionDirect: mocks.executeMissionDirect,
  executeAllTasksDirect: mocks.executeAllTasksDirect,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/inngest/client", () => ({ inngest: { send: mocks.inngestSend } }));
vi.mock("@/lib/mission-core", () => ({
  loadAvailableEmployees: mocks.loadAvailableEmployees,
}));
vi.mock("@/lib/agent/intent-to-tasks", () => ({
  buildAdHocTasks: mocks.buildAdHocTasks,
}));
vi.mock("@/lib/dal/channel-sessions", () => ({
  CONTENT_LOOP_TTL_MS: 604800000,
  getOrCreateSession: mocks.getOrCreateSession,
  updateSession: mocks.updateSession,
  resetSession: mocks.resetSession,
}));

// 显式引入 @/db，让上面 vi.mock 的工厂在这里就执行
import { db } from "@/db";
import { aiEmployees, missionTasks, missions } from "@/db/schema";
import { handleInboundMessage, type StandardizedMessage } from "../gateway";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const DELIVERIES = 10;

const quickCommand = (externalMessageId: string): StandardizedMessage => ({
  platform: "dingtalk",
  configId: "cfg1",
  organizationId: "org1",
  externalMessageId,
  externalUserId: "u1",
  chatId: "c1",
  textContent: "#热点日报 topic:AI",
  rawMessage: {},
});

const confirmReply = (externalMessageId: string): StandardizedMessage => ({
  ...quickCommand(externalMessageId),
  textContent: "确认",
});

const plan = {
  summary: "抓今天的热点",
  steps: [
    {
      employeeSlug: "xiaolei" as const,
      employeeName: "小蕾",
      skills: ["trending_topics"],
      taskDescription: "抓热点",
    },
  ],
};

/** 默认的会话读取：返回当前会话行（与线上一致，每次读到的都是最新状态） */
function readCurrentSession() {
  mocks.getOrCreateSession.mockImplementation(async () => ({ ...mocks.session.row }));
}

async function seedLeader() {
  await current().seed(aiEmployees, {
    organizationId: "org1",
    slug: "leader",
    name: "任务总监",
    nickname: "小领",
    title: "智能项目管理与任务调度",
    roleType: "manager",
    authorityLevel: "coordinator",
    status: "idle",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  current().clear();
  // 重复投递会打告警日志，数据库错误会打错误日志；这里只关心断言
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  mocks.recordInboundMessage.mockResolvedValue({ messageId: "in-1" });
  mocks.recordOutboundMessage.mockResolvedValue({ messageId: "out-1" });
  mocks.findTemplateByNameOrSlug.mockResolvedValue({
    id: "tpl-1",
    organizationId: "org1",
    name: "热点日报",
    legacyScenarioKey: "daily_hot",
  });
  // 任务一直在执行：下面的断言都在"任务未结束"的状态下做
  mocks.executeMissionDirect.mockReturnValue(new Promise(() => {}));
  mocks.loadAvailableEmployees.mockResolvedValue([]);
  mocks.buildAdHocTasks.mockImplementation(
    (steps: typeof plan.steps, _employees: unknown[], leaderId: string) => ({
      tasks: steps.map((step, index) => ({
        title: step.taskDescription,
        description: step.taskDescription,
        assignedEmployeeId: leaderId,
        assignedRole: step.skills[0] ?? null,
        dependsOnIndices: [],
        priority: index + 1,
      })),
      teamMemberIds: [leaderId],
    }),
  );

  mocks.session.row = {
    id: "s1",
    status: "confirming",
    contextTurns: [],
    clarifyRounds: 0,
    pendingPlan: plan,
  };
  readCurrentSession();
  mocks.updateSession.mockImplementation(async (_id: string, patch: Record<string, unknown>) => {
    Object.assign(mocks.session.row, patch);
  });

  return seedLeader();
});

describe("快捷指令入口：同一条消息被平台并发投递 10 次", () => {
  it("只建一个任务，10 条回复带同一个任务标识，只触发一次执行", async () => {
    const deliveries = Array.from({ length: DELIVERIES }, () =>
      handleInboundMessage(quickCommand("cmd-1")),
    );
    const results = await Promise.all(deliveries);

    const missionRows = current().rows(missions);
    expect(missionRows).toHaveLength(1);
    expect(missionRows[0]).toMatchObject({
      organizationId: "org1",
      title: "热点日报",
      scenario: "daily_hot",
      workflowTemplateId: "tpl-1",
      status: "queued",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "cmd-1",
      sourceEntityType: "channel_message",
    });

    const missionId = missionRows[0].id;
    expect(new Set(results.map((result) => result.missionId))).toEqual(new Set([missionId]));
    for (const result of results) {
      expect(result.reply).toBe(`已启动 热点日报，任务ID: ${missionId}`);
    }
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(1);
    expect(mocks.executeMissionDirect).toHaveBeenCalledWith(missionId, "org1");

    const acknowledged = mocks.recordOutboundMessage.mock.calls.map(([entry]) => entry.missionId);
    expect(acknowledged).toEqual(Array.from({ length: DELIVERIES }, () => missionId));
  });

  it("先到的投递处理完之后同一条消息再次到达：仍回同一个任务标识，不新建、不再执行", async () => {
    const first = await handleInboundMessage(quickCommand("cmd-1"));
    const redelivered = await handleInboundMessage(quickCommand("cmd-1"));

    expect(redelivered).toEqual(first);
    expect(current().rows(missions)).toHaveLength(1);
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(1);
  });

  it("用户确实发了两次（消息标识不同）：两个任务，各执行一次", async () => {
    const [first, second] = await Promise.all([
      handleInboundMessage(quickCommand("cmd-1")),
      handleInboundMessage(quickCommand("cmd-2")),
    ]);

    expect(first.missionId).not.toBe(second.missionId);
    expect(current().rows(missions).map((row) => row.sourceEntityId).sort()).toEqual([
      "cmd-1",
      "cmd-2",
    ]);
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(2);
  });

  it("已有任务失败时再次投递同一条消息：返回该任务的标识，不另建任务", async () => {
    await current().seed(missions, {
      organizationId: "org1",
      title: "热点日报",
      scenario: "daily_hot",
      userInstruction: "来自渠道消息的任务请求。",
      leaderEmployeeId: current().rows(aiEmployees)[0].id,
      status: "failed",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "cmd-1",
    });
    const failedId = current().rows(missions)[0].id;

    const result = await handleInboundMessage(quickCommand("cmd-1"));

    expect(result.missionId).toBe(failedId);
    expect(current().rows(missions)).toHaveLength(1);
    expect(mocks.executeMissionDirect).not.toHaveBeenCalled();
  });

  it("数据库连接失败这类非唯一约束错误：仍回复启动失败，不带任务标识", async () => {
    const connectionError = new DrizzleQueryError(
      'insert into "missions"',
      [],
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
    );
    vi.spyOn(db, "insert").mockImplementationOnce(() => {
      throw connectionError;
    });

    const result = await handleInboundMessage(quickCommand("cmd-1"));

    expect(result).toEqual({ reply: "启动场景「热点日报」失败，请稍后重试。" });
    expect(current().rows(missions)).toHaveLength(0);
    expect(mocks.executeMissionDirect).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
  });
});

describe("待确认入口：同一条确认消息被平台并发投递 10 次", () => {
  async function deliverConcurrently() {
    // 让 10 次投递都停在"读会话状态"这一步，再一起放行：
    // 模拟的是 10 次投递全部读到待确认状态、都通过状态检查的情形
    const arrivals: Array<(row: Record<string, unknown>) => void> = [];
    mocks.getOrCreateSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          arrivals.push(resolve);
        }),
    );
    const deliveries = Array.from({ length: DELIVERIES }, () =>
      handleInboundMessage(confirmReply("confirm-1")),
    );
    await vi.waitFor(() => expect(arrivals).toHaveLength(DELIVERIES));
    const confirming = { ...mocks.session.row };
    for (const resolve of arrivals) resolve({ ...confirming });
    const results = await Promise.all(deliveries);
    // 这之后的投递恢复成"读到最新会话状态"
    readCurrentSession();
    return results;
  }

  it("10 次都读到待确认状态：只建一个任务和一套步骤，会话指向这个任务，只触发一次执行", async () => {
    const results = await deliverConcurrently();

    const missionRows = current().rows(missions);
    expect(missionRows).toHaveLength(1);
    expect(missionRows[0]).toMatchObject({
      scenario: "custom",
      status: "queued",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "confirm-1",
    });
    expect(current().rows(missionTasks)).toHaveLength(plan.steps.length);
    expect(current().rows(missionTasks)[0]).toMatchObject({
      missionId: missionRows[0].id,
      title: "抓热点",
      assignedRole: "trending_topics",
    });

    const missionId = missionRows[0].id;
    expect(new Set(results.map((result) => result.missionId))).toEqual(new Set([missionId]));
    for (const result of results) {
      expect(result.reply).toContain("收到");
    }
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(1);
    expect(mocks.executeMissionDirect).toHaveBeenCalledWith(missionId, "org1");
    expect(mocks.session.row).toMatchObject({
      status: "running",
      activeMissionId: missionId,
      pendingPlan: null,
    });
  });

  it("任务执行期间同一条消息再次到达：按会话状态拦下，不再进入启动", async () => {
    await deliverConcurrently();

    const redelivered = await handleInboundMessage(confirmReply("confirm-1"));

    expect(redelivered.reply).toContain("处理中");
    expect(redelivered.missionId).toBeUndefined();
    expect(current().rows(missions)).toHaveLength(1);
    expect(current().rows(missionTasks)).toHaveLength(plan.steps.length);
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(1);
  });
});
