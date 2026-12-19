import { describe, it, expect } from "vitest";
import { PgDialect, IndexBuilder } from "drizzle-orm/pg-core";
import { getTableColumns, is } from "drizzle-orm";
import { missions } from "../missions";

// drizzle 把表的两个内部槽位挂在 Symbol.for 的全局符号上，类型声明里没有公开
const EXTRA_CONFIG_COLUMNS = Symbol.for("drizzle:ExtraConfigColumns");
const EXTRA_CONFIG_BUILDER = Symbol.for("drizzle:ExtraConfigBuilder");
const INDEX_NAME = "missions_source_dedup_uidx";

interface IndexConfig {
  name: string;
  unique: boolean;
  columns: Array<{ name: string }>;
  where?: unknown;
}

/** 调用 missions 表在 schema 里登记的索引构造器，取出指定名字的索引配置 */
function indexConfig(name: string): IndexConfig {
  const slots = missions as unknown as Record<symbol, unknown>;
  const builder = slots[EXTRA_CONFIG_BUILDER] as (self: unknown) => Record<string, unknown>;
  const configs = builder(slots[EXTRA_CONFIG_COLUMNS]);
  const found = Object.values(configs).find(
    (item) => is(item, IndexBuilder) && (item as unknown as { config: IndexConfig }).config.name === name,
  );
  if (!found) throw new Error(`missions 表的 schema 里没有名为 ${name} 的索引`);
  return (found as unknown as { config: IndexConfig }).config;
}

describe("missions 来源去重索引 missions_source_dedup_uidx", () => {
  it("是唯一索引，建在（租户, 来源模块, 来源实体标识）三列上，列顺序固定", () => {
    const config = indexConfig(INDEX_NAME);
    expect(config.unique).toBe(true);
    expect(config.columns.map((column) => column.name)).toEqual([
      "organization_id",
      "source_module",
      "source_entity_id",
    ]);
  });

  it("索引的三列就是代码写入来源时用的三个字段", () => {
    const config = indexConfig(INDEX_NAME);
    const propertyOf = new Map(
      Object.entries(getTableColumns(missions)).map(([property, column]) => [column.name, property]),
    );
    expect(config.columns.map((column) => propertyOf.get(column.name))).toEqual([
      "organizationId",
      "sourceModule",
      "sourceEntityId",
    ]);
  });

  it("只对来源实体标识非空的行生效，手工启动等不带来源的任务不受约束", () => {
    const config = indexConfig(INDEX_NAME);
    const rendered = new PgDialect().sqlToQuery(config.where as never);
    // 与迁移 supabase/migrations/0026_low_prism.sql 里的 WHERE 子句一致
    expect(rendered.sql).toBe('"missions"."source_entity_id" IS NOT NULL');
    expect(rendered.params).toEqual([]);
  });
});
