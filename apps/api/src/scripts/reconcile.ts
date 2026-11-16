/**
 * 索引对账脚本（make reconcile）：PG 账本 ↔ OpenSearch ↔ manifest 三方核对。
 * ok=false 时以非零码退出（可作运维/CI 门禁）。输出不含任何块文本或原文。
 */
import { getPool, closePool } from "../lib/db.js";
import { loadEnvFile } from "../lib/env.js";
import { buildOsClientFromEnv } from "../services/indexService.js";
import { reconcileIndex } from "@kb/retrieval";

async function main(): Promise<number> {
  loadEnvFile();
  const pool = getPool();
  const os = buildOsClientFromEnv();
  const report = await reconcileIndex(pool, os);
  console.log(
    JSON.stringify(
      {
        ok: report.ok,
        generation: report.generation,
        stats: report.stats,
        failures: report.items.filter((i) => !i.ok),
        checks_passed: report.items.filter((i) => i.ok).length,
      },
      null,
      2,
    ),
  );
  await closePool();
  return report.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(String(err));
    process.exit(2);
  });
