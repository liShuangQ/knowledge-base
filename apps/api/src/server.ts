import { buildApp } from "./app.js";
import { startJobRunner, type Runner } from "./services/runner.js";

const port = Number(process.env["API_PORT"] ?? 8080);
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
  await app.listen({ port, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
