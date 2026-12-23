import { describe, it, expect, vi, beforeEach } from "vitest";
import type { InMemoryDb } from "@/db/__tests__/in-memory-db";

const mem = vi.hoisted(() => ({ current: undefined as InMemoryDb | undefined }));
const mocks = vi.hoisted(() => ({
  materializeAdHocMission: vi.fn(),
  executeMissionDirect: vi.fn(),
  sendChannelFailure: vi.fn(),
}));

vi.mock("@/db", async () => {
  const { createInMemoryDb } = await import("@/db/__tests__/in-memory-db");
  mem.current = createInMemoryDb();
  return { db: mem.current.db };
});
vi.mock("@/lib/missions/materialize-ad-hoc", () => ({
  materializeAdHocMission: mocks.materializeAdHocMission,
}));
vi.mock("@/lib/mission-executor", () => ({
  executeMissionDirect: mocks.executeMissionDirect,
}));
vi.mock("@/lib/channels/channel-result-notify", () => ({
  sendChannelFailure: mocks.sendChannelFailure,
}));

// 显式引入 @/db，让上面 vi.mock 的工厂在这里就执行
import { db } from "@/db";
import { missions } from "@/db/schema/missions";
import { uniqueViolationError } from "@/db/__tests__/in-memory-db";
import {
  startChannelMission,
  type StartChannelMissionInput,
} from "../start-channel-mission";

const current = (): InMemoryDb => {
  if (!mem.current) throw new Error("内存表替身没有初始化");
  return mem.current;
};

const channelCtx = {
  organizationId: "org1",
  configId: "cfg1",
  platform: "dingtalk" as const,
  chatId: "c1",
  externalUserId: "u1",
};

const input: StartChannelMissionInput = {
  message: "抓今天的热点",
  steps: [
    {
      employeeSlug: "xiaolei",
      employeeName: "小蕾",
      skills: ["trending_topics"],
      taskDescription: "抓热点",
    },
  ],
  summary: "抓今天的热点",
  externalMessageId: "msg-1",
  channelCtx,
};

/** 用内存表替身真实走一遍插入：第一次成功，来源三元组相同的第二次被唯一索引拒绝 */
function materializeThroughInMemoryTable() {
  mocks.materializeAdHocMission.mockImplementation(
    async (orgId: string, params: { sourceModule: string; sourceEntityId: string }) => {
      const [row] = await db
        .insert(missions)
        .values({
          organizationId: orgId,
          title: "抓今天的热点",
          scenario: "custom",
          userInstruction: "抓今天的热点",
          leaderEmployeeId: "leader-1",
          status: "queued",
          sourceModule: params.sourceModule,
          sourceEntityId: params.sourceEntityId,
        })
        .returning({ id: missions.id });
      return { missionId: row.id };
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  current().clear();
  // 任务一直在执行：startChannelMission 不等它，下面的断言都在这个状态下做
  mocks.executeMissionDirect.mockReturnValue(new Promise(() => {}));
  mocks.materializeAdHocMission.mockReset();
  mocks.materializeAdHocMission.mockResolvedValue({ missionId: "m1" });
});

describe("startChannelMission：无登录态启动任务", () => {
  it("把用户原话、步骤、摘要交给物化函数，来源写成 渠道模块名 + 消息标识", async () => {
    const result = await startChannelMission("org1", input);

    expect(mocks.materializeAdHocMission).toHaveBeenCalledWith("org1", {
      message: "抓今天的热点",
      steps: input.steps,
      summary: "抓今天的热点",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "msg-1",
    });
    expect(result).toEqual({ missionId: "m1" });
  });

  it("物化完成后立即返回任务标识并启动一次执行，不等执行结束", async () => {
    const result = await startChannelMission("org1", input);

    expect(result).toEqual({ missionId: "m1" });
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(1);
    expect(mocks.executeMissionDirect).toHaveBeenCalledWith("m1", "org1");
    expect(mocks.sendChannelFailure).not.toHaveBeenCalled();
  });

  it("执行在写入终态前抛错时，把错误和渠道上下文交给失败通知", async () => {
    const boom = new Error("leader 规划失败");
    mocks.executeMissionDirect.mockReturnValueOnce(Promise.reject(boom));

    await startChannelMission("org1", input);

    await vi.waitFor(() => {
      expect(mocks.sendChannelFailure).toHaveBeenCalledWith(channelCtx, "m1", boom);
    });
  });

  it("企业微信会话的来源模块名是 channel:wechat_work", async () => {
    await startChannelMission("org1", {
      ...input,
      channelCtx: { ...channelCtx, platform: "wechat_work" },
    });

    expect(mocks.materializeAdHocMission).toHaveBeenCalledWith(
      "org1",
      expect.objectContaining({
        sourceModule: "channel:wechat_work",
        sourceEntityId: "msg-1",
      }),
    );
  });
});

describe("startChannelMission：同一条确认消息被平台重复投递", () => {
  it("插入撞上 missions_source_dedup_uidx 时返回已有任务的标识，不再启动执行", async () => {
    await current().seed(missions, {
      organizationId: "org1",
      title: "抓今天的热点",
      scenario: "custom",
      userInstruction: "抓今天的热点",
      leaderEmployeeId: "leader-1",
      status: "queued",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "msg-1",
    });
    const existingId = current().rows(missions)[0].id;
    materializeThroughInMemoryTable();

    const result = await startChannelMission("org1", input);

    expect(result).toEqual({ missionId: existingId });
    expect(current().rows(missions)).toHaveLength(1);
    expect(mocks.executeMissionDirect).not.toHaveBeenCalled();
    expect(mocks.sendChannelFailure).not.toHaveBeenCalled();
  });

  it("已有任务失败时也返回它的标识，不另建任务、不再执行", async () => {
    await current().seed(missions, {
      organizationId: "org1",
      title: "抓今天的热点",
      scenario: "custom",
      userInstruction: "抓今天的热点",
      leaderEmployeeId: "leader-1",
      status: "failed",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "msg-1",
    });
    const failedId = current().rows(missions)[0].id;
    materializeThroughInMemoryTable();

    const result = await startChannelMission("org1", input);

    expect(result).toEqual({ missionId: failedId });
    expect(current().rows(missions)).toHaveLength(1);
    expect(mocks.executeMissionDirect).not.toHaveBeenCalled();
  });

  it("消息标识相同但平台不同，是另一个来源，照常新建并执行", async () => {
    await current().seed(missions, {
      organizationId: "org1",
      title: "抓今天的热点",
      scenario: "custom",
      userInstruction: "抓今天的热点",
      leaderEmployeeId: "leader-1",
      status: "queued",
      sourceModule: "channel:dingtalk",
      sourceEntityId: "msg-1",
    });
    materializeThroughInMemoryTable();

    const result = await startChannelMission("org1", {
      ...input,
      channelCtx: { ...channelCtx, platform: "wechat_work" },
    });

    expect(current().rows(missions).map((row) => row.sourceModule)).toEqual([
      "channel:dingtalk",
      "channel:wechat_work",
    ]);
    expect(result.missionId).toBe(current().rows(missions)[1].id);
    expect(mocks.executeMissionDirect).toHaveBeenCalledTimes(1);
  });

  it("唯一约束错误对不上已有任务时保留原错误，不猜测", async () => {
    const original = uniqueViolationError(
      "missions_some_other_uidx",
      "Key (title)=(抓今天的热点) already exists.",
    );
    mocks.materializeAdHocMission.mockRejectedValue(original);

    await expect(startChannelMission("org1", input)).rejects.toBe(original);
    expect(mocks.executeMissionDirect).not.toHaveBeenCalled();
    expect(mocks.sendChannelFailure).not.toHaveBeenCalled();
  });

  it("物化时的其他错误原样抛出：不启动执行，也不发失败通知", async () => {
    const boom = new Error("任务总监创建失败");
    mocks.materializeAdHocMission.mockRejectedValue(boom);

    await expect(startChannelMission("org1", input)).rejects.toBe(boom);
    expect(mocks.executeMissionDirect).not.toHaveBeenCalled();
    expect(mocks.sendChannelFailure).not.toHaveBeenCalled();
  });
});
