// 这个文件由 ../test-database.test.ts 启动一个子进程的 vitest 来运行，用来检验 describeWithTestDatabase 的行为，
// 主测试运行不会执行它：仓库的 vitest.config.ts 只收 *.test.ts，这里的文件名用的是 .spec.ts。
//
// 结构照抄连库的测试文件的常见形态：变量声明在文件顶层，beforeAll 在第一个 describe 之前，
// afterAll 夹在两个 describe 之间。钩子执行过就往标记文件里写一行，外层测试据此判断钩子有没有跑。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendFileSync } from "node:fs";
import { describeWithTestDatabase } from "../test-database";

const markerFile = process.env.TEST_HOOK_MARKER;

function mark(text: string) {
  if (markerFile) appendFileSync(markerFile, `${text}\n`);
}

let hookRan = false;

describeWithTestDatabase("需要测试库的示例文件", () => {
  beforeAll(() => {
    mark("beforeAll");
    hookRan = true;
  });

  describe("第一组", () => {
    it("在 beforeAll 之后运行", () => {
      expect(hookRan).toBe(true);
    });
  });

  afterAll(() => {
    mark("afterAll");
  });

  describe("第二组", () => {
    it("第二条用例", () => {
      expect(1 + 1).toBe(2);
    });
  });
});
