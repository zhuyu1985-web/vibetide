import { defineConfig } from "vitest/config";

// 这个目录里的示例文件只由 ../test-database.test.ts 启动的子进程运行。单独给一份配置，
// 子进程才不会沿用仓库根目录的 include（那里只收 *.test.ts，收不到 *.spec.ts）和启动文件
// （启动文件会把工作目录的 .env.local 读进来，干扰外层测试指定的环境变量）。
export default defineConfig({
  test: {
    include: ["*.spec.ts"],
    environment: "node",
    // vitest 默认把运行结果缓存在根目录下的 node_modules/.vite；这里的根目录是本目录，
    // 仓库的 .gitignore 只忽略根目录的 node_modules，缓存文件会变成未跟踪文件。子进程不需要缓存。
    cache: false,
  },
});
