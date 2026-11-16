import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Step 5 起索引/可见性测试共享全局索引代际与 OpenSearch 状态，必须串行执行
    fileParallelism: false,
  },
});
