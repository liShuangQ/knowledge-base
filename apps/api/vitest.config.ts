import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Step 5 起索引/可见性测试共享全局索引代际与 OpenSearch 状态，必须串行执行
    fileParallelism: false,
    // Step 10 真实 provider 接入后：测试一律离线确定性 mock（部分测试文件
    // 自带 loadEnvFile 而不经 helpers 钉死）。vitest env 在进程启动时注入，
    // loadEnvFile「已存在键不覆盖」→ 此处注入对全部测试文件稳定生效；
    // 嵌入 provider 还决定管线指纹，mock 钉死同时保证测试代际指纹稳定
    env: {
      EMBEDDING_PROVIDER: "mock",
      GENERATION_PROVIDER: "mock",
      AGENT_PROVIDER: "mock",
      WIKI_COMPILER_MODE: "mock",
    },
  },
});
