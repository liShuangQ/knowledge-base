import { Client } from "pg";
import { loadEnvFile, requiredEnv } from "../lib/env.js";
import { runMigrations } from "./migrate-lib.js";

loadEnvFile();
const dsn = requiredEnv("DATABASE_URL");

// 生产入口与测试侧（helpers.migrateWithLock）共用同一把咨询锁 727002：
// 多副本部署并发执行 migrate 时，第二个进程会阻塞等待而不是竞态重复跑
// （每个迁移文件本身是事务+幂等记录，锁只消除并发窗口，不改变迁移语义）
const lockClient = new Client({ connectionString: dsn });
await lockClient.connect();
try {
  await lockClient.query("SELECT pg_advisory_lock(727002)");
  const result = await runMigrations(dsn);
  if (result.applied.length === 0) {
    console.log(`无待执行迁移（已应用 ${result.skipped} 个）`);
  } else {
    console.log(
      `已应用 ${result.applied.length} 个迁移（此前已应用 ${result.skipped} 个）`,
    );
  }
} finally {
  await lockClient.query("SELECT pg_advisory_unlock(727002)");
  await lockClient.end();
}
