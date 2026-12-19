import { describe, expect, it } from "vitest";

import {
  ADMIN_MENU_PERMISSIONS,
  DASHBOARD_NAV_ITEMS,
  DASHBOARD_MORE_ITEMS,
  DASHBOARD_SHOW_MORE_ENTRY,
  canOpenAdminMenu,
  canSeeNavItem,
  filterVisibleNavItems,
  flattenDashboardNavLabels,
} from "@/lib/dashboard-navigation";
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLES,
  PERMISSIONS,
} from "@/lib/rbac-constants";

/** 过滤后每个分组的名称，分组下有子项时用“分组：子项、子项”表示 */
function outlineOf(permissions: readonly string[]): string[] {
  return filterVisibleNavItems(DASHBOARD_NAV_ITEMS, permissions).map((item) =>
    item.children
      ? `${item.label}：${item.children.map((child) => child.label).join("、")}`
      : item.label,
  );
}

describe("dashboard navigation", () => {
  it("exposes only the requested top-level menu groups in order", () => {
    expect(DASHBOARD_NAV_ITEMS.map((item) => item.label)).toEqual([
      "首页",
      "智能体",
      "应用",
      "内容",
      "审核",
      "渠道",
      "采集",
      "数据",
    ]);
  });

  it("moves skills out of the main sidebar and keeps AI items under 智能体", () => {
    const agents = DASHBOARD_NAV_ITEMS.find((item) => item.label === "智能体");

    expect(agents?.children?.map((child) => child.label)).toEqual([
      "AI 员工",
      "工作流",
      "任务",
    ]);
    expect(flattenDashboardNavLabels()).not.toContain("技能管理");
    expect(DASHBOARD_SHOW_MORE_ENTRY).toBe(true);
    expect(DASHBOARD_MORE_ITEMS).toEqual([]);
  });

  it("keeps the requested application, content, and collection submenus", () => {
    const labelsOf = (label: string) =>
      DASHBOARD_NAV_ITEMS.find((item) => item.label === label)?.children?.map(
        (child) => child.label,
      );

    expect(labelsOf("应用")).toEqual([
      "热点发现",
      "同题对比",
      "漏题筛查",
      "账号分析",
      "优秀案例",
    ]);
    expect(labelsOf("内容")).toEqual(["稿件库", "素材库"]);
    expect(labelsOf("采集")).toEqual([
      "内容池",
      "主体监测",
      "采集配置",
      "研究报告",
      "监控面板",
    ]);
  });
});

describe("侧边栏入口的显示规则", () => {
  it("不要求权限的入口，权限列表为空时也显示", () => {
    const noPermissionEntries = [
      "/home",
      "/account-analytics",
      "/audit-center",
      "/settings/channels",
      "/data-collection/content",
      "/data-collection/topics",
      "/data-collection/sources",
      "/data-collection/reports",
      "/data-collection/monitoring",
      "/analytics",
    ];

    for (const href of noPermissionEntries) {
      expect(canSeeNavItem([], href), href).toBe(true);
    }
  });

  it("要求权限的入口，权限列表里没有对应项时不显示", () => {
    const guardedEntries: Array<[string, string]> = [
      ["/ai-employees", PERMISSIONS.MENU_EMPLOYEES],
      ["/workflows", PERMISSIONS.MENU_MISSIONS],
      ["/missions", PERMISSIONS.MENU_MISSIONS],
      ["/inspiration", PERMISSIONS.MENU_INSPIRATION],
      ["/topic-compare", PERMISSIONS.MENU_BENCHMARKING],
      ["/missing-topics", PERMISSIONS.MENU_BENCHMARKING],
      ["/case-library", PERMISSIONS.MENU_CASE_LIBRARY],
      ["/articles", PERMISSIONS.MENU_ARTICLES],
      ["/media-assets", PERMISSIONS.MENU_MEDIA_ASSETS],
    ];

    for (const [href, permission] of guardedEntries) {
      expect(canSeeNavItem([], href), href).toBe(false);
      expect(canSeeNavItem([permission], href), href).toBe(true);
    }
  });

  it("权限列表为空（账号没有角色，或者权限资料没有读出来）时只显示不要求权限的入口", () => {
    expect(outlineOf([])).toEqual([
      "首页",
      "应用：账号分析",
      "审核",
      "渠道",
      "采集：内容池、主体监测、采集配置、研究报告、监控面板",
      "数据",
    ]);
    expect(canOpenAdminMenu([])).toBe(false);
  });

  it("访客在智能体分组里只看得到工作流和任务，看不到 AI 员工", () => {
    const outline = outlineOf(DEFAULT_ROLES.viewer.permissions);

    expect(outline).toContain("智能体：工作流、任务");
    expect(outline).toContain("应用：账号分析");
    expect(outline).toContain("内容：稿件库、素材库");
    expect(outline).toContain("审核");
    expect(outline).toContain("数据");
    expect(outline.join("\n")).not.toContain("AI 员工");
    expect(outline.join("\n")).not.toContain("热点发现");
    expect(canOpenAdminMenu(DEFAULT_ROLES.viewer.permissions)).toBe(false);
  });

  it("编辑看得到全部入口，但没有“设置”按钮", () => {
    const { permissions } = DEFAULT_ROLES.editor;

    expect(filterVisibleNavItems(DASHBOARD_NAV_ITEMS, permissions)).toEqual(
      DASHBOARD_NAV_ITEMS,
    );
    expect(canOpenAdminMenu(permissions)).toBe(false);
  });

  it("管理员看得到全部入口和“设置”按钮", () => {
    const { permissions } = DEFAULT_ROLES.admin;

    expect(filterVisibleNavItems(DASHBOARD_NAV_ITEMS, permissions)).toEqual(
      DASHBOARD_NAV_ITEMS,
    );
    expect(canOpenAdminMenu(permissions)).toBe(true);
    expect(canOpenAdminMenu(ALL_PERMISSIONS)).toBe(true);
  });

  it("“设置”按钮只跟三项系统管理权限有关", () => {
    expect(canOpenAdminMenu([PERMISSIONS.SYSTEM_MANAGE_USERS])).toBe(true);
    expect(canOpenAdminMenu([PERMISSIONS.SYSTEM_MANAGE_ORGS])).toBe(true);
    expect(canOpenAdminMenu([PERMISSIONS.SYSTEM_MANAGE_ROLES])).toBe(true);
    expect(canOpenAdminMenu([PERMISSIONS.MENU_MISSIONS])).toBe(false);
    expect(canOpenAdminMenu([PERMISSIONS.CONTENT_READ])).toBe(false);
    expect([...ADMIN_MENU_PERMISSIONS].sort()).toEqual(
      [
        PERMISSIONS.SYSTEM_MANAGE_USERS,
        PERMISSIONS.SYSTEM_MANAGE_ORGS,
        PERMISSIONS.SYSTEM_MANAGE_ROLES,
      ].sort(),
    );
  });

  it("过滤不改动原有的导航定义", () => {
    const before = JSON.stringify(DASHBOARD_NAV_ITEMS);

    filterVisibleNavItems(DASHBOARD_NAV_ITEMS, []);

    expect(JSON.stringify(DASHBOARD_NAV_ITEMS)).toBe(before);
  });
});
