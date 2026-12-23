import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.{ts,tsx}"],
    setupFiles: ["./vitest.setup.ts"],
    // 连数据库的集成测试冷启动 / 连接池压力下 5s 不够。这些测试只连 TEST_DATABASE_URL 指向的测试库，
    // 没有设置时整个文件被跳过并写明原因（见 src/db/__tests__/test-database.ts）
    testTimeout: 30000,
    hookTimeout: 30000,
    coverage: {
      provider: "v8",
      include: ["src/lib/knowledge/**"],
      reporter: ["text", "text-summary"],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // server-only 包默认 entry 在非 RSC 环境会主动抛错;
      // vitest 跑在 node 普通环境,需 alias 到包内的空实现,避免 import 即崩
      "server-only": path.resolve(__dirname, "./node_modules/server-only/empty.js"),
    },
  },
});
