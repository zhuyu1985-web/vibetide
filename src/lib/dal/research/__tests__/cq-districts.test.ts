// src/lib/dal/research/__tests__/cq-districts.test.ts
import { it, expect } from "vitest";
import { listCqDistricts } from "../cq-districts";

import { describeWithTestDatabase } from "@/db/__tests__/test-database";

describeWithTestDatabase("listCqDistricts", () => {
  it("returns at least the 39 seeded Chongqing districts in sortOrder", async () => {
    const result = await listCqDistricts();
    expect(result.length).toBeGreaterThanOrEqual(39);
    for (let i = 1; i < result.length; i++) {
      expect(result[i].sortOrder).toBeGreaterThanOrEqual(result[i - 1].sortOrder);
    }
    const names = result.map((r) => r.name);
    expect(names).toContain("两江新区");
    expect(names).toContain("北碚区");
    expect(names).toContain("巫溪县");
  });
});
