import { loadEnvFile, requiredEnv } from "../lib/env.js";
import { runMigrations } from "./migrate-lib.js";

loadEnvFile();
const dsn = requiredEnv("DATABASE_URL");

const result = await runMigrations(dsn);
if (result.applied.length === 0) {
  console.log(`无待执行迁移（已应用 ${result.skipped} 个）`);
} else {
  console.log(
    `已应用 ${result.applied.length} 个迁移（此前已应用 ${result.skipped} 个）`,
  );
}
