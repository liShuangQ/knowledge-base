/**
 * 索引对账（设计 §4.6/§5.1）：PG 账本 ↔ OpenSearch ↔ manifest 三方核对。
 * 检查项：代际与别名路由、文档数、chunk 数（按 current/fallback 版本）、
 * 当前版本状态、阻断文档残留、ACL 抽样、卡死 staged。
 * 输出结构化报告；ok=false 时以非零退出码结束（CI/运维门禁用）。
 */
import type { Pool } from "pg";
import type { AclRule } from "@kb/policy";
import { allowTokens } from "./acl.js";
import { ALIAS_READ, getActiveGeneration } from "./generations.js";
import type { OpenSearchClient } from "./opensearch.js";

export interface ReconcileItem {
  check: string;
  subject: string;
  detail: string;
  ok: boolean;
}

export interface ReconcileReport {
  ok: boolean;
  generation: string | null;
  stats: {
    docs: number;
    chunksPg: number;
    chunksOs: number;
    aclSampled: number;
  };
  items: ReconcileItem[];
}

export async function reconcileIndex(
  pool: Pool,
  os: OpenSearchClient,
  opts: { aclSampleEvery?: number } = {},
): Promise<ReconcileReport> {
  const items: ReconcileItem[] = [];
  const add = (ok: boolean, check: string, subject: string, detail: string) =>
    items.push({ ok, check, subject, detail });

  const generation = await getActiveGeneration(pool);
  if (!generation) {
    return {
      ok: false,
      generation: null,
      stats: { docs: 0, chunksPg: 0, chunksOs: 0, aclSampled: 0 },
      items: [
        {
          check: "generation",
          subject: "-",
          detail: "无 active 索引代际",
          ok: false,
        },
      ],
    };
  }
  const physical = generation.physical_index;

  // 1) 物理索引与读别名路由
  if (!(await os.indexExists(physical))) {
    add(false, "index_exists", physical, "active 代际的物理索引不存在");
  } else {
    add(true, "index_exists", physical, "存在");
    const aliases = await os.aliasIndices(ALIAS_READ);
    if (!aliases.includes(physical)) {
      add(
        false,
        "alias",
        ALIAS_READ,
        `读别名未指向 active 物理索引（当前: ${aliases.join(",") || "无"}）`,
      );
    } else if (aliases.length > 1) {
      add(
        false,
        "alias",
        ALIAS_READ,
        `读别名挂载多个索引（${aliases.join(",")}）——旧代际未摘除`,
      );
    } else {
      add(true, "alias", ALIAS_READ, `→ ${physical}`);
    }
  }

  // 2) 每文档：manifest current/fallback ↔ OS active chunk
  const manifests = await pool.query<{
    tenant_id: string;
    doc_id: string;
    current_version_id: string | null;
    fallback_version_id: string | null;
    blocked: boolean;
  }>(
    `SELECT tenant_id, doc_id, current_version_id, fallback_version_id, blocked
     FROM query_visibility_manifest`,
  );
  const versionStatus = await pool.query<{
    tenant_id: string;
    doc_id: string;
    version_id: string;
    status: string;
  }>(
    `SELECT tenant_id, doc_id, version_id, status FROM source_version
     WHERE (tenant_id, doc_id, version_id) IN (
       SELECT tenant_id, doc_id, current_version_id FROM query_visibility_manifest
       WHERE current_version_id IS NOT NULL)`,
  );
  const statusMap = new Map(
    versionStatus.rows.map((r) => [
      `${r.tenant_id}/${r.doc_id}/${r.version_id}`,
      r.status,
    ]),
  );

  let docs = 0;
  const every = Math.max(1, opts.aclSampleEvery ?? 10);
  let aclSampled = 0;
  for (const m of manifests.rows) {
    const key = `${m.tenant_id}/${m.doc_id}`;
    const osActive = await os.count(physical, {
      bool: {
        filter: [
          { term: { tenant_id: m.tenant_id } },
          { term: { doc_id: m.doc_id } },
          { term: { state: "active" } },
        ],
      },
    });
    if (m.blocked) {
      if (osActive > 0) {
        add(
          false,
          "blocked_residue",
          key,
          `已阻断但仍有 ${osActive} 个 active chunk`,
        );
      }
      continue;
    }
    if (!m.current_version_id) {
      if (osActive > 0) {
        add(
          false,
          "no_current",
          key,
          `无 current 版本但仍有 ${osActive} 个 active chunk`,
        );
      }
      continue;
    }
    docs += 1;
    // current（或过渡期 fallback）版本的 OS 可见 chunk 必须 > 0
    const visibleVersions = [m.current_version_id];
    if (m.fallback_version_id) visibleVersions.push(m.fallback_version_id);
    const osCurrent = await os.count(physical, {
      bool: {
        filter: [
          { term: { tenant_id: m.tenant_id } },
          { term: { doc_id: m.doc_id } },
          { terms: { version_id: visibleVersions } },
          { term: { state: "active" } },
        ],
      },
    });
    if (osCurrent === 0) {
      add(
        false,
        "current_visible",
        `${key}/${m.current_version_id}`,
        "current/fallback 版本在索引中无 active chunk（空窗）",
      );
    }
    // 非可见版本的 chunk 不得处于 active
    const osStale = osActive - osCurrent;
    if (osStale > 0) {
      add(
        false,
        "stale_active",
        key,
        `${osStale} 个非 current/fallback 的 chunk 仍为 active（旧版本复活风险）`,
      );
    }
    const st = statusMap.get(
      `${m.tenant_id}/${m.doc_id}/${m.current_version_id}`,
    );
    if (st !== "published") {
      add(
        false,
        "current_status",
        `${key}/${m.current_version_id}`,
        `current 版本状态为 ${st ?? "缺失"}（应为 published）`,
      );
    }
    // ACL 抽样：source_acl 与 OS 文档 token 一致（小库至少抽 1 个）
    if (docs % every === 0 || docs === 1) {
      aclSampled += 1;
      const { rows: acl } = await pool.query(
        `SELECT principal_type, principal_id, effect, security_domain
         FROM source_acl WHERE tenant_id = $1 AND doc_id = $2`,
        [m.tenant_id, m.doc_id],
      );
      const expect = allowTokens(acl as AclRule[]);
      const hits = await os.search(physical, {
        size: 1,
        query: {
          bool: {
            filter: [
              { term: { tenant_id: m.tenant_id } },
              { term: { doc_id: m.doc_id } },
              { term: { state: "active" } },
            ],
          },
        },
        _source: ["acl_tokens"],
      });
      const gotRaw = hits.hits[0]?._source["acl_tokens"];
      const got = Array.isArray(gotRaw) ? [...(gotRaw as string[])].sort() : [];
      if (JSON.stringify(expect) !== JSON.stringify(got)) {
        add(
          false,
          "acl_sample",
          key,
          `ACL token 不一致（期望 ${expect.length} 个，索引 ${got.length} 个）`,
        );
      }
    }
  }

  // 3) 总量：PG active chunk vs OS active chunk
  const pgChunks = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM raw_chunk
     WHERE generation_id = $1 AND state = 'active'`,
    [generation.generation_id],
  );
  const osChunks = await os.count(physical, {
    bool: { filter: [{ term: { state: "active" } }] },
  });
  const chunksPg = Number(pgChunks.rows[0]!.n);
  add(
    chunksPg === osChunks,
    "chunk_total",
    generation.generation_id,
    `PG active=${chunksPg}，OS active=${osChunks}`,
  );

  // 4) 卡死 staged（超过 15 分钟仍 staged 的 chunk）
  const stuck = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM raw_chunk
     WHERE state = 'staged' AND created_at < now() - interval '15 minutes'`,
  );
  const stuckN = Number(stuck.rows[0]!.n);
  add(
    stuckN === 0,
    "stuck_staged",
    "-",
    stuckN === 0 ? "无" : `${stuckN} 个 chunk 卡在 staged`,
  );

  // 5) 未应用 tombstone
  const pending = await pool.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM index_tombstone WHERE applied_at IS NULL`,
  );
  const pendingN = Number(pending.rows[0]!.n);
  add(
    pendingN === 0,
    "pending_tombstone",
    "-",
    pendingN === 0 ? "无" : `${pendingN} 个 tombstone 未应用`,
  );

  return {
    ok: items.every((i) => i.ok),
    generation: generation.generation_id,
    stats: { docs, chunksPg, chunksOs: osChunks, aclSampled },
    items,
  };
}
