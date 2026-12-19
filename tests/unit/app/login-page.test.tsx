// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => navigation.searchParams,
}));

// 登录动作会连数据库，这个测试只看页面上的提示文案。
vi.mock("@/app/actions/auth", () => ({
  signIn: vi.fn(),
}));

import LoginPage from "@/app/(auth)/login/page";

describe("登录页的免登结果提示", () => {
  beforeEach(() => {
    navigation.searchParams = new URLSearchParams();
  });

  afterEach(cleanup);

  it("账号已停用时提示联系管理员", () => {
    navigation.searchParams = new URLSearchParams("error=sso_disabled");

    render(<LoginPage />);

    expect(screen.getByText("该账号已停用，请联系管理员")).toBeTruthy();
    expect(screen.queryByText(/免登失败/)).toBeNull();
  });

  it("其他免登失败时提示改用手机号或邮箱密码登录", () => {
    navigation.searchParams = new URLSearchParams("error=sso_failed");

    render(<LoginPage />);

    expect(
      screen.getByText("免登失败，请使用手机号或邮箱密码登录"),
    ).toBeTruthy();
  });

  it("没有出错参数时不显示提示", () => {
    render(<LoginPage />);

    expect(screen.queryByText(/免登失败|已停用/)).toBeNull();
  });
});
