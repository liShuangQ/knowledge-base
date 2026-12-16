import { buildApp } from "./app.js";
import { startJobRunner, type Runner } from "./services/runner.js";

const port = Number(process.env["API_PORT"] ?? 8080);
// N4 加固：绑定地址可配。本地直跑缺省只绑回环（此前硬编码 0.0.0.0，
// 办公网内 API 整面暴露且无网络层防护）；容器/生产经 compose 显式
// 注入 API_HOST=0.0.0.0（compose 网内互通依赖全网卡监听）。
const host = process.env["API_HOST"] ?? "127.0.0.1";
const app = await buildApp();

// Step 3：进程内任务执行器（scan_version 等）；JOB_RUNNER_ENABLED=false 可关（测试用）
let runner: Runner | undefined;
if (process.env["JOB_RUNNER_ENABLED"] !== "false") {
  runner = startJobRunner(app.jobDeps);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void runner
      ?.stop()
      .catch(() => undefined)
      .finally(() => app.close())
      .finally(() => process.exit(0));
  });
}

try {
  await app.listen({ port, host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
