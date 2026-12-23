import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyMock = vi.fn();
const roleAssignmentsMock = vi.fn();

vi.mock("@/db", () => {
  // db.select(...).from(...).innerJoin(...)[.where(...)] 和 drizzle 一样，最后一步可以直接 await
  const makeChain = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      then: (
        resolve: (value: unknown) => void,
        reject: (reason: unknown) => void,
      ) => Promise.resolve(roleAssignmentsMock()).then(resolve, reject),
    };
    return chain;
  };
  return {
    db: {
      query: {
        userProfiles: {
          findMany: (...args: unknown[]) => findManyMock(...args),
        },
      },
      select: () => makeChain(),
    },
  };
});

import { getAllUsers, getOrgMembers } from "@/lib/dal/admin";

const baseUser = {
  role: "editor",
  isSuperAdmin: false,
  avatarUrl: null,
  createdAt: new Date("2026-01-02T03:04:05.000Z"),
};

const users = [
  {
    ...baseUser,
    id: "u1",
    displayName: "有邮箱的成员",
    email: "member@example.com",
    organizationId: "org-1",
    organization: { name: "组织一" },
  },
  {
    ...baseUser,
    id: "u2",
    displayName: "没有邮箱的成员",
    email: null,
    organizationId: "org-1",
    organization: { name: "组织一" },
  },
];

beforeEach(() => {
  findManyMock.mockReset().mockResolvedValue(users);
  roleAssignmentsMock.mockReset().mockResolvedValue([]);
});

describe("管理员用户列表的 email 字段", () => {
  it("getOrgMembers 返回 user_profiles.email，没有邮箱时是 null", async () => {
    const result = await getOrgMembers("org-1");
    expect(result.map((u) => u.email)).toEqual(["member@example.com", null]);
  });

  it("getAllUsers 返回 user_profiles.email，没有邮箱时是 null", async () => {
    const result = await getAllUsers();
    expect(result.map((u) => u.email)).toEqual(["member@example.com", null]);
  });
});
