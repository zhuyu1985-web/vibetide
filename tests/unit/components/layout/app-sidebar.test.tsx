// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/home",
}));

import { AppSidebar } from "@/components/layout/app-sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ALL_PERMISSIONS } from "@/lib/rbac-constants";

// 侧边栏里没有配菜单权限的入口
const NO_PERMISSION_HREFS = [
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
  "/notifications",
];

// 侧边栏里配了菜单权限的入口
const GUARDED_HREFS = [
  "/ai-employees",
  "/workflows",
  "/missions",
  "/inspiration",
  "/topic-compare",
  "/missing-topics",
  "/case-library",
  "/articles",
  "/media-assets",
];

/** 展开状态下渲染侧边栏，返回页面上所有链接的地址 */
function renderSidebar(permissions?: string[]): Array<string | null> {
  const { container } = render(
    <AppSidebar permissions={permissions} expanded />,
  );
  return Array.from(container.querySelectorAll("a[href]")).map((link) =>
    link.getAttribute("href"),
  );
}

describe("AppSidebar", () => {
  it("权限列表为空时只渲染不要求权限的入口，没有“设置”按钮", () => {
    const hrefs = renderSidebar([]);

    expect(hrefs).toEqual(expect.arrayContaining(NO_PERMISSION_HREFS));
    expect(hrefs).toEqual(expect.not.arrayContaining(GUARDED_HREFS));
    expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
    expect(screen.getByRole("button", { name: "更多" })).toBeTruthy();
  });

  it("没有传入权限列表时同样只渲染不要求权限的入口", () => {
    const hrefs = renderSidebar();

    expect(hrefs).toEqual(expect.arrayContaining(NO_PERMISSION_HREFS));
    expect(hrefs).toEqual(expect.not.arrayContaining(GUARDED_HREFS));
    expect(screen.queryByRole("button", { name: "设置" })).toBeNull();
  });

  it("有全部权限时渲染全部入口和“设置”按钮", () => {
    const hrefs = renderSidebar([...ALL_PERMISSIONS]);

    expect(hrefs).toEqual(
      expect.arrayContaining([...NO_PERMISSION_HREFS, ...GUARDED_HREFS]),
    );
    expect(screen.getByRole("button", { name: "设置" })).toBeTruthy();
  });

  it("只有任务中心菜单权限时，智能体分组里只有任务一个入口", () => {
    const hrefs = renderSidebar(["menu:missions"]);

    expect(hrefs).toContain("/missions");
    expect(hrefs).toEqual(
      expect.not.arrayContaining(["/ai-employees", "/workflows"]),
    );
  });

  it("折叠状态下渲染出的入口和展开状态一致", () => {
    // 折叠状态下分组入口在悬浮菜单里，页面上只有顶层的链接。
    // 应用在根布局里包了 TooltipProvider，这里照做。
    const { container } = render(
      <TooltipProvider>
        <AppSidebar permissions={[]} />
      </TooltipProvider>,
    );
    const hrefs = Array.from(container.querySelectorAll("a[href]")).map((link) =>
      link.getAttribute("href"),
    );

    expect(hrefs).toEqual(
      expect.arrayContaining([
        "/home",
        "/audit-center",
        "/settings/channels",
        "/analytics",
        "/notifications",
      ]),
    );
    expect(hrefs).toEqual(expect.not.arrayContaining(["/articles"]));
  });
});
