import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// describeWithTestDatabase 改变的是 vitest 收集和运行用例的方式，只有从外面启动一次 vitest 才观察得到。
// 这里对 fixtures/wrapped-file.spec.ts 启动一个子进程，用它的退出码、输出和 JSON 报告判断行为。
const fixturesDir = path.join(import.meta.dirname, "fixtures");
const vitestCli = path.join(
  path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

interface FixtureRun {
  /** 子进程的退出码；被信号终止时是 null */
  status: number | null;
  /** 子进程的标准输出和标准错误合在一起 */
  output: string;
  /** vitest JSON 报告器的结果；没有生成报告时是 undefined */
  report: Record<string, unknown> | undefined;
  /** 钩子写进标记文件的各行 */
  hooks: string[];
}

function runFixture(env: Record<string, string | undefined>): FixtureRun {
  const dir = mkdtempSync(path.join(tmpdir(), "vibetide-test-database-"));
  const markerFile = path.join(dir, "hooks.txt");
  const reportFile = path.join(dir, "report.json");

  // 子进程要像在终端里直接运行 vitest 一样：去掉当前测试进程里 vitest 自己注入的变量。
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("VITEST") || key === "TEST" || key === "FORCE_TTY") {
      delete childEnv[key];
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  childEnv.NO_COLOR = "1";
  childEnv.TEST_HOOK_MARKER = markerFile;

  const result = spawnSync(
    process.execPath,
    [
      vitestCli,
      "run",
      "--root",
      fixturesDir,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportFile}`,
    ],
    { env: childEnv, encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );

  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const report = existsSync(reportFile)
    ? (JSON.parse(readFileSync(reportFile, "utf8")) as Record<string, unknown>)
    : undefined;
  const hooks = existsSync(markerFile)
    ? readFileSync(markerFile, "utf8").trim().split("\n")
    : [];
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status, output, report, hooks };
}

// 示例文件里有 2 条用例
const TEST_COUNT = 2;

describe("describeWithTestDatabase", () => {
  it("没有设置 TEST_DATABASE_URL 时整个文件被跳过并写明原因，顶层的钩子不执行", () => {
    // 同时给出 DATABASE_URL：设置了这个变量也不能让文件照常运行
    const run = runFixture({
      TEST_DATABASE_URL: undefined,
      DATABASE_URL: "postgres://app-db.example:5432/vibetide",
    });

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("没有配置测试库");
    expect(run.report).toMatchObject({
      numTotalTests: TEST_COUNT,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: TEST_COUNT,
    });
    expect(run.hooks).toEqual([]);
  });

  it("设置了 TEST_DATABASE_URL 时用例照常注册并运行，顶层的钩子照常执行", () => {
    const run = runFixture({
      TEST_DATABASE_URL: "postgres://test-db.example:5432/vibetide_test",
    });

    expect(run.status, run.output).toBe(0);
    expect(run.output).not.toContain("没有配置测试库");
    expect(run.report).toMatchObject({
      numTotalTests: TEST_COUNT,
      numPassedTests: TEST_COUNT,
      numFailedTests: 0,
      numPendingTests: 0,
    });
    expect(run.hooks).toEqual(["beforeAll", "afterAll"]);
  });

  it("TEST_DATABASE_URL 是空串时按没有配置处理（空串交给驱动会连到本机默认地址）", () => {
    const run = runFixture({ TEST_DATABASE_URL: "" });

    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("没有配置测试库");
    expect(run.report).toMatchObject({
      numTotalTests: TEST_COUNT,
      numPassedTests: 0,
      numPendingTests: TEST_COUNT,
    });
    expect(run.hooks).toEqual([]);
  });
});
