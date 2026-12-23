import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/db";
import { collectionSources, organizations } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import {
  ensureHotTopicSystemSource,
  SYSTEM_HOT_TOPIC_SOURCE_NAME,
} from "../seed-system-sources";

import { describeWithTestDatabase } from "@/db/__tests__/test-database";

describeWithTestDatabase("seed-system-sources", () => {
  const touchedOrgIds: string[] = [];
  let orgId: string;
  let sourceId: string;

  // DB 写入放 beforeAll：没有配置测试库时整个文件被 describeWithTestDatabase 跳过，
  // 这里的钩子不会执行(与 collection.test.ts 等兄弟集成测试一致),不会因为连不上库而失败。
  beforeAll(async () => {
    const now = Date.now();
    const [org] = await db
      .insert(organizations)
      .values({ name: "seed-system-paused", slug: `seed-system-paused-${now}` })
      .returning();
    touchedOrgIds.push(org.id);
    orgId = org.id;

    const [source] = await db
      .insert(collectionSources)
      .values({
        organizationId: org.id,
        name: SYSTEM_HOT_TOPIC_SOURCE_NAME,
        sourceType: "tophub",
        config: { platforms: ["weibo"] },
        targetModules: ["hot_topics"],
        enabled: false,
        scheduleCron: "0 * * * *",
      })
      .returning();
    sourceId = source.id;
  });

  afterAll(async () => {
    for (const id of touchedOrgIds) {
      await db.delete(collectionSources).where(eq(collectionSources.organizationId, id));
      await db.delete(organizations).where(eq(organizations.id, id));
    }
  });

  describe("ensureHotTopicSystemSource", () => {
    it("does not re-enable a paused system TopHub source", async () => {
      const ensured = await ensureHotTopicSystemSource(orgId);

      const [row] = await db
        .select({
          id: collectionSources.id,
          enabled: collectionSources.enabled,
          deletedAt: collectionSources.deletedAt,
        })
        .from(collectionSources)
        .where(
          and(
            eq(collectionSources.organizationId, orgId),
            eq(collectionSources.name, SYSTEM_HOT_TOPIC_SOURCE_NAME),
          ),
        )
        .limit(1);

      expect(ensured).toEqual({ sourceId, enabled: false });
      expect(row).toMatchObject({
        id: sourceId,
        enabled: false,
        deletedAt: null,
      });
    });
  });
});
