import {
  Award,
  BarChart3,
  BookMarked,
  Bot,
  Compass,
  Database,
  FileText,
  FolderOpen,
  Home,
  Lightbulb,
  ListTodo,
  Package,
  Radio,
  SearchX,
  ShieldCheck,
  TrendingUp,
  Users,
  Workflow,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { MENU_PERMISSION_MAP, PERMISSIONS } from "@/lib/rbac-constants";

export interface DashboardSubItem {
  label: string;
  href: string;
  icon: LucideIcon;
  matchPrefixes?: string[];
}

export interface DashboardNavItem extends DashboardSubItem {
  children?: DashboardSubItem[];
}

export const DASHBOARD_NAV_ITEMS: DashboardNavItem[] = [
  { label: "首页", href: "/home", icon: Home },
  {
    label: "智能体",
    href: "#agents",
    icon: Bot,
    children: [
      { label: "AI 员工", href: "/ai-employees", icon: Users },
      { label: "工作流", href: "/workflows", icon: Workflow },
      { label: "任务", href: "/missions", icon: ListTodo },
    ],
  },
  {
    label: "应用",
    href: "#apps",
    icon: Compass,
    children: [
      { label: "热点发现", href: "/inspiration", icon: Lightbulb },
      { label: "同题对比", href: "/topic-compare", icon: Compass },
      { label: "漏题筛查", href: "/missing-topics", icon: SearchX },
      { label: "账号分析", href: "/account-analytics", icon: TrendingUp },
      { label: "优秀案例", href: "/case-library", icon: Award },
    ],
  },
  {
    label: "内容",
    href: "#content",
    icon: FolderOpen,
    children: [
      { label: "稿件库", href: "/articles", icon: FileText },
      { label: "素材库", href: "/media-assets", icon: Package },
    ],
  },
  { label: "审核", href: "/audit-center", icon: ShieldCheck },
  { label: "渠道", href: "/settings/channels", icon: Radio },
  {
    label: "采集",
    href: "#data-collection",
    icon: Database,
    children: [
      { label: "内容池", href: "/data-collection/content", icon: FolderOpen },
      { label: "主体监测", href: "/data-collection/topics", icon: BookMarked },
      {
        label: "采集配置",
        href: "/data-collection/sources",
        matchPrefixes: ["/data-collection/sources", "/data-collection/outlets"],
        icon: Wrench,
      },
      { label: "研究报告", href: "/data-collection/reports", icon: FileText },
      { label: "监控面板", href: "/data-collection/monitoring", icon: BarChart3 },
    ],
  },
  { label: "数据", href: "/analytics", icon: BarChart3 },
];

export const DASHBOARD_MORE_ITEMS: DashboardSubItem[] = [];
export const DASHBOARD_SHOW_MORE_ENTRY = true;

export function flattenDashboardNavLabels(): string[] {
  return DASHBOARD_NAV_ITEMS.flatMap((item) => [
    item.label,
    ...(item.children?.map((child) => child.label) ?? []),
  ]);
}

/** 侧边栏底部“设置”按钮（系统管理菜单）要求的权限，有其中任意一项才显示这个按钮 */
export const ADMIN_MENU_PERMISSIONS: readonly string[] = [
  PERMISSIONS.SYSTEM_MANAGE_USERS,
  PERMISSIONS.SYSTEM_MANAGE_ORGS,
  PERMISSIONS.SYSTEM_MANAGE_ROLES,
];

/**
 * 侧边栏里一个地址的入口是否显示。
 *
 * 没有配菜单权限的入口（不在 MENU_PERMISSION_MAP 里），任何登录的账号都看得到。
 * 配了的，账号的权限列表里要有这一项。
 *
 * 权限列表为空表示这个账号没有角色，或者权限资料没有读出来。这时只看得到前一种入口，
 * 不再按“有全部权限”处理。
 */
export function canSeeNavItem(
  permissions: readonly string[],
  href: string,
): boolean {
  const required = MENU_PERMISSION_MAP[href];
  return required === undefined || permissions.includes(required);
}

/** 侧边栏底部的“设置”按钮是否显示 */
export function canOpenAdminMenu(permissions: readonly string[]): boolean {
  return ADMIN_MENU_PERMISSIONS.some((permission) =>
    permissions.includes(permission),
  );
}

/**
 * 按权限过滤后的导航项。分组里一个子项都看不到时，整个分组不显示。
 * 返回的是新对象，不会改动传入的 DASHBOARD_NAV_ITEMS。
 */
export function filterVisibleNavItems(
  items: readonly DashboardNavItem[],
  permissions: readonly string[],
): DashboardNavItem[] {
  return items
    .map((item) =>
      item.children
        ? {
            ...item,
            children: item.children.filter((child) =>
              canSeeNavItem(permissions, child.href),
            ),
          }
        : item,
    )
    .filter((item) =>
      item.children
        ? item.children.length > 0
        : canSeeNavItem(permissions, item.href),
    );
}
