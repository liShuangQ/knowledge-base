/**
 * ADR-0010：备份恢复后的撤销回放（灾难恢复流程 §3 的插入步骤）。
 *
 * 用法（restore 完成后、OpenSearch 重建前执行）：
 *   DATABASE_URL=<恢复库> tsx src/scripts/restore-replay.ts --backup-ts "<备份 meta 的 date>"
 *
 * 重放「备份时刻之后」的撤销事件（幂等）：
 * - document.deleted → manifest 阻断 + fencing_token+1、回收站登记补齐；
 * - document.purged → 物理清除重放（账本行清掉、登记置 purged，不随快照复活）；
 * - identity.fenced → 栅栏取 max 只升不降。
 *
 * 回放失败非零退出：恢复流程必须停在回放步骤，不得带病放流量。
 */
import type { Pool } from "pg";
import { replayRevocations } from "../services/revocationJournal.js";
import { loadEnvFile, requiredEnv } from "../lib/env.js";

loadEnvFile();

function argValue(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

const dsn = requiredEnv("DATABASE_URL");
const backupTsRaw = argValue("--backup-ts");
if (!backupTsRaw) {
  console.error("缺少 --backup-ts（备份目录 backup-meta.txt 的 date= 值）");
  process.exit(2);
}
const backupTs = new Date(backupTsRaw);
if (Number.isNaN(backupTs.getTime())) {
  console.error(`--backup-ts 不是合法时间: ${backupTsRaw}`);
  process.exit(2);
}

const { Pool: PgPool } = await import("pg");
const pool: Pool = new PgPool({ connectionString: dsn });
try {
  const result = await replayRevocations(
    pool,
    backupTs,
    "restore-replay-script",
  );
  console.log(
    `replay: events=${result.replayed_events} purged=${result.purged_replayed} until=${result.replayed_until ?? backupTs.toISOString()}（backup_ts=${backupTs.toISOString()}）`,
  );
  if (result.replayed_events > 0) {
    console.log(
      "replay: 撤销已重放——备份后删除的文档保持不可见、禁用/改组用户的旧 token 仍被拒" +
        (result.purged_replayed > 0
          ? `；${result.purged_replayed} 篇已清除文档的账本行同样清掉（不随快照复活）`
          : ""),
    );
  } else {
    console.log("replay: 备份时刻之后无撤销事件（快照即现状，空转确认）");
  }
} finally {
  await pool.end();
}
