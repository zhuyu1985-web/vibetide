/**
 * mission-source-dedup — 渠道消息启动任务时，同一条消息只对应一个任务。
 *
 * 即时通信平台的回调按"至少一次"投递。两个入口都把消息的 externalMessageId 写进
 * mission 的 source_entity_id，与租户、来源模块一起受 missions_source_dedup_uidx 约束。
 * 同一条消息两次投递并发到达、都通过会话状态检查时，后一次插入被这个索引拒绝，
 * 这里查出先建好的任务并返回它的标识。
 */
import { db } from "@/db";
import { missions } from "@/db/schema/missions";
import { and, eq } from "drizzle-orm";
import { isUniqueViolation } from "@/lib/db/pg-errors";

export interface ChannelMessageSource {
  /** 写进 missions.sourceModule 的来源模块名 */
  module: string;
  /** 写进 missions.sourceEntityId 的来源实体标识，这里是即时通信消息标识 */
  entityId: string;
}

export function channelMessageSource(
  platform: "dingtalk" | "wechat_work",
  externalMessageId: string,
): ChannelMessageSource {
  return { module: `channel:${platform}`, entityId: externalMessageId };
}

async function findExistingMissionId(
  orgId: string,
  source: ChannelMessageSource,
): Promise<string | null> {
  const existing = await db.query.missions.findFirst({
    where: and(
      eq(missions.organizationId, orgId),
      eq(missions.sourceModule, source.module),
      eq(missions.sourceEntityId, source.entityId),
    ),
    columns: { id: true },
  });
  return existing?.id ?? null;
}

export interface ChannelMissionStart {
  missionId: string;
  /** true 表示这次插入撞上了唯一索引，missionId 是先建好的那个任务 */
  reusedExisting: boolean;
}

/**
 * 为一条渠道消息启动任务。`start` 负责插入并返回新任务的标识。
 *
 * `start` 抛出唯一约束错误时，改成返回这个来源已有的任务；它之外的错误原样抛出。
 * reusedExisting 为 true 时调用方不要再触发执行：已有的任务由先到的那次启动在执行。
 */
export async function startMissionForChannelMessage(
  orgId: string,
  source: ChannelMessageSource,
  start: () => Promise<string>,
): Promise<ChannelMissionStart> {
  try {
    return { missionId: await start(), reusedExisting: false };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const existingId = await findExistingMissionId(orgId, source);
    // 唯一约束错误只说明这个来源上已经有任务；查不到时不猜，保留原错误
    if (!existingId) throw err;
    console.warn("[channel] 同一条消息重复到达，复用已有任务", {
      orgId,
      sourceModule: source.module,
      sourceEntityId: source.entityId,
      missionId: existingId,
    });
    return { missionId: existingId, reusedExisting: true };
  }
}
