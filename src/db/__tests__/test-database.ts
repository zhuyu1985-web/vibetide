import { describe } from "vitest";

/**
 * 包住整个需要数据库的测试文件。用法和 describe 相同，区别是：
 *   - 设置了 TEST_DATABASE_URL（从 .env.local 或进程环境读）时，就是 describe；
 *   - 没有设置时整个块被跳过，并写明原因。写在块里的 beforeAll、afterAll 这类顶层钩子一起跳过。
 *
 * 连库的测试文件要把文件顶层的钩子和全部 describe 一起放进这个块。只把 describe 换成它、
 * 钩子留在文件顶层的话，钩子仍然会执行并连库。
 */
export function describeWithTestDatabase(name: string, fn: () => void): void {
  // 在调用时读取而不是在模块加载时读取：测试启动文件（vitest.setup.ts）读完 .env.local 之后才轮到测试文件。
  if (process.env.TEST_DATABASE_URL) {
    describe(name, fn);
    return;
  }

  console.warn(`跳过 ${name}：没有配置测试库（在 .env.local 里设置 TEST_DATABASE_URL）`);
  describe.skip(name, fn);
}
