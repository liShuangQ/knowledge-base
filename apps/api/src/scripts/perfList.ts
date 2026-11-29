/**
 * 文档列表的万级规模压测（产品化 P0-3 验收：万级文档列表 P95 达标）。
 *
 *   tsx src/scripts/perfList.ts seed --count 10000   # 在 tenant:b 里造 N 篇带规则的轻量文档
 *   tsx src/scripts/perfList.ts run                  # 经真实应用实例请求列表，打印 P50/P95，超阈值非零退出
 *   tsx src/scripts/perfList.ts cleanup              # 按精确前缀清掉上面造的文档
 *
 * 文档只落 PostgreSQL（文档行 + 版本行 + 规则），不进对象存储与检索索引——列表接口不依赖它们。
 * 全部写在 tenant:b、前缀 doc:perf-b-，与本机开发数据和 E2E 数据互不影响；清理只按这个前缀。
 */
import { Pool } from "pg";
import { loadEnvFile } from "../lib/env.js";
import { buildApp } from "../app.js";

loadEnvFile();

const TENANT = "tenant:b";
const PREFIX = "doc:perf-b-";
const PASSWORDS: Record<string, string> = {
  "admin-b": process.env["PERF_PASSWORD_ADMIN_B"] ?? "adminb-local-dev",
  erin: process.env["PERF_PASSWORD_ERIN"] ?? "erin-local-dev",
};
const THRESHOLDS_MS = { admin: 300, user: 500 };
const REQUESTS = 60;
const CONCURRENCY = 3;
/** 低于这个文档数就不算万级规模（真实造 10000 篇，erin 可见约一半） */
const MIN_TOTAL = 4000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function purge(pool: Pool): Promise<number> {
  await pool.query(
    `DELETE FROM source_version WHERE tenant_id = $1 AND doc_id LIKE $2`,
    [TENANT, `${PREFIX}%`],
  );
  await pool.query(
    `DELETE FROM source_acl WHERE tenant_id = $1 AND doc_id LIKE $2`,
    [TENANT, `${PREFIX}%`],
  );
  const r = await pool.query(
    `DELETE FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2`,
    [TENANT, `${PREFIX}%`],
  );
  await steadyState(pool);
  return r.rowCount ?? 0;
}

async function tokenFor(username: string): Promise<string> {
  const res = await fetch(
    `${process.env["KEYCLOAK_URL"] ?? "http://localhost:8081"}/realms/${
      process.env["KEYCLOAK_REALM"] ?? "kb-local"
    }/protocol/openid-connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "password",
        client_id: "kb-test",
        username,
        password: PASSWORDS[username] ?? "",
      }),
    },
  );
  if (!res.ok) throw new Error(`取 token 失败: ${username} HTTP ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/**
 * 测量前的稳态整理：种子 / 清理会一次性写删几万行，紧跟着测量会让 checkpoint、
 * 提示位与死元组的整理落在测量窗口里，出现秒级离群值（实测 P95 波动 200ms → 4.8s）。
 * 先 VACUUM ANALYZE 再 CHECKPOINT，让测量落在稳态上——这是测量方法的一部分，不是放宽阈值。
 */
async function steadyState(pool: Pool): Promise<void> {
  for (const table of [
    "source_document",
    "source_version",
    "source_acl",
    "space_acl",
  ]) {
    await pool.query(`VACUUM (ANALYZE) ${table}`);
  }
  await pool.query("CHECKPOINT");
}

function pct(sorted: number[], p: number): number {
  const i = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, i)]!;
}

async function main(): Promise<void> {
  const dsn = process.env["DATABASE_URL"];
  if (!dsn) throw new Error("缺 DATABASE_URL");
  const pool = new Pool({ connectionString: dsn });
  const mode = process.argv[2];

  if (mode === "cleanup") {
    console.log(`[perf-list] 已清理 ${await purge(pool)} 篇`);
    await pool.end();
    return;
  }

  if (mode === "seed") {
    const count = Number(arg("count") ?? 10000);
    if (!Number.isInteger(count) || count <= 0)
      throw new Error("--count 须为正整数");
    await purge(pool);
    // erin 的主体 ID 从她自己的 token 里取（sub），不猜
    const payload = JSON.parse(
      Buffer.from(
        (await tokenFor("erin")).split(".")[1]!,
        "base64url",
      ).toString("utf8"),
    ) as { sub: string };
    const erinPid = `user:${payload.sub}`;
    const uploader = "user:perf-uploader";
    const t0 = Date.now();
    await pool.query("BEGIN");
    await pool.query(
      `INSERT INTO source_document (tenant_id, doc_id, source_type, owner, domain, space_id)
       SELECT $1, $2 || lpad(g::text, 6, '0'), 'upload', 'perf', 'perf', 'default'
       FROM generate_series(1, $3::int) AS g`,
      [TENANT, PREFIX, count],
    );
    await pool.query(
      `INSERT INTO source_version (tenant_id, doc_id, version_id, content_hash, storage_key,
          status, original_filename, size_bytes, declared_mime, extension, detected_family,
          parser_name, parser_version, ir_hash, recorded_at)
       SELECT tenant_id, doc_id, 'ver:' || doc_id, 'sha256:' || doc_id, 'perf/' || doc_id,
              'published', '压测文档-' || substr(doc_id, 12) || '.md', 1024, 'text/markdown',
              'md', 'text', 'test', '1.0.0', 'sha256:x',
              now() - (row_number() OVER (ORDER BY doc_id)) * interval '1 second'
       FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2`,
      [TENANT, `${PREFIX}%`],
    );
    // 规则分布贴近真实：每篇都有上传者自己的一条文档级允许；erin 经三种方式获得访问——
    // 直接给她的文档级允许（1/3）、租户级允许（1/5），以及少量对她的文档级拒绝（盖过任何允许）。
    // 同一主体在同一篇文档上只能有一条规则（唯一约束不含 effect），所以她不能同时是上传者
    const mods = `FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2
                  AND substr(doc_id, 12, 6)::int % $3 = 0`;
    await pool.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
       SELECT tenant_id, doc_id, 'user', $3, 'allow', 'upload-owner'
       FROM source_document WHERE tenant_id = $1 AND doc_id LIKE $2`,
      [TENANT, `${PREFIX}%`, uploader],
    );
    await pool.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
       SELECT tenant_id, doc_id, 'tenant', $4, 'allow', 'local-admin-api' ${mods}`,
      [TENANT, `${PREFIX}%`, 5, TENANT],
    );
    await pool.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
       SELECT tenant_id, doc_id, 'user', $4, 'allow', 'local-admin-api' ${mods}`,
      [TENANT, `${PREFIX}%`, 3, erinPid],
    );
    await pool.query(
      `INSERT INTO source_acl (tenant_id, doc_id, principal_type, principal_id, effect, acl_source)
       SELECT tenant_id, doc_id, 'user', $4, 'deny', 'local-admin-api' ${mods}
         AND substr(doc_id, 12, 6)::int % 3 <> 0`,
      [TENANT, `${PREFIX}%`, 50, erinPid],
    );
    await pool.query("COMMIT");
    const seeded = Date.now() - t0;
    await steadyState(pool);
    console.log(
      `[perf-list] 已在 ${TENANT} 造 ${count} 篇（${PREFIX}*），耗时 ${seeded}ms（含稳态整理）`,
    );
    await pool.end();
    return;
  }

  if (mode !== "run") {
    throw new Error("用法: perfList.ts seed --count N | run | cleanup");
  }

  // run 也可能单独执行：先做一次稳态整理，保证与「seed → run」连跑时同一测量前提
  await steadyState(pool);
  const app = await buildApp();
  let failed = false;
  try {
    const cases: { label: "admin" | "user"; user: string; query: string }[] = [
      { label: "admin", user: "admin-b", query: "/documents?limit=20" },
      {
        label: "admin",
        user: "admin-b",
        query: "/documents?limit=20&offset=9980",
      },
      {
        label: "admin",
        user: "admin-b",
        query: "/documents?limit=20&sort=filename&order=asc",
      },
      { label: "user", user: "erin", query: "/documents?limit=20" },
      { label: "user", user: "erin", query: "/documents?limit=20&offset=9800" },
      {
        label: "user",
        user: "erin",
        query: "/documents?limit=20&sort=filename&order=asc",
      },
      {
        label: "user",
        user: "erin",
        query: "/documents?limit=20&space_id=default",
      },
    ];
    for (const c of cases) {
      const token = await tokenFor(c.user);
      const one = async () => {
        const t = Date.now();
        const res = await app.inject({
          method: "GET",
          url: c.query,
          headers: { authorization: `Bearer ${token}` },
        });
        const ms = Date.now() - t;
        if (res.statusCode !== 200)
          throw new Error(`HTTP ${res.statusCode} ${c.query}`);
        return { ms, total: (res.json() as { total: number }).total };
      };
      let warm: { total: number } | undefined;
      for (let i = 0; i < 6; i++) warm = await one(); // 预热
      if (!warm || warm.total < MIN_TOTAL) {
        // 没有万级数据时的「达标」没有意义
        console.log(
          `[perf-list] FAIL ${c.label.padEnd(5)} ${c.query.padEnd(52)} total=${warm?.total}，不足 ${MIN_TOTAL} 篇：先执行 seed --count 10000`,
        );
        failed = true;
        continue;
      }
      const samples: number[] = [];
      let total = 0;
      let next = 0;
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          while (next < REQUESTS) {
            next += 1;
            const r = await one();
            samples.push(r.ms);
            total = r.total;
          }
        }),
      );
      samples.sort((a, b) => a - b);
      const p50 = pct(samples, 50);
      const p95 = pct(samples, 95);
      const limit = THRESHOLDS_MS[c.label];
      const ok = p95 < limit;
      if (!ok) failed = true;
      console.log(
        `[perf-list] ${ok ? "PASS" : "FAIL"} ${c.label.padEnd(5)} ${c.query.padEnd(52)} total=${String(total).padStart(5)} P50=${p50}ms P95=${p95}ms max=${samples[samples.length - 1]}ms（阈值 P95<${limit}ms，${REQUESTS} 次 / ${CONCURRENCY} 并发）`,
      );
    }
  } finally {
    await app.close();
    await pool.end();
  }
  if (failed) {
    console.log("[perf-list] 未达标");
    process.exit(1);
  }
  console.log("[perf-list] 全部达标");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
