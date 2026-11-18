/**
 * Wiki 测试清理（Step 9 修复：范围从「整租户清空」收窄为「只清测试产物」）。
 *
 * 背景：开发库与真实上传共用 tenant:a。原清理按租户 DELETE 全部 wiki_*，
 * 会把真实文档（provider 编译）的 Wiki 一并抹掉；且 version.published 事件
 * 已消费不重放，真实 Wiki 只能手动重编恢复——2026-11-18 实际踩坑。
 *
 * 判别式（三重，互为兜底）：
 * 1. 页面：compiler 前缀 deterministic-mock（测试经 helpers 强制 mock；
 *    真实页面的 compiler 是 provider 模型名，如 Qwen3.8-Max）；
 * 2. claim：必需来源指向本套件文档（测试 claim 只引用测试种子文档；
 *    防止实体名撞上真实页面时测试 claim 混入）；
 * 3. 任务/事件：payload doc_id 限本套件文档（真实文档的 wiki 任务与
 *    未处理触发事件保留，容器 runner 恢复后继续消费）。
 * OS：按 claim_id 精确删除，不再 recreate 整个索引（真实 claim 保留）。
 */
import type { Pool } from "pg";
import { deleteWikiClaims, type OpenSearchClient } from "@kb/retrieval";

export async function cleanTestWiki(
  pool: Pool,
  os: OpenSearchClient,
  tenantId: string,
  suiteDocIds: string[],
): Promise<void> {
  // 1. 本套件文档直接关联的 claim（含挂在真实页面上的混合场景）
  const claimIds = new Set<string>();
  if (suiteDocIds.length > 0) {
    const viaRefs = await pool.query<{ claim_id: string }>(
      `SELECT DISTINCT r.claim_id FROM wiki_claim_source_ref r
       WHERE r.tenant_id = $1 AND r.doc_id = ANY($2)`,
      [tenantId, suiteDocIds],
    );
    for (const r of viaRefs.rows) claimIds.add(r.claim_id);
  }
  // 2. mock 页面及其全部 claim（历史套件残留；真实 provider 页面保留）
  const pages = await pool.query<{ page_id: string }>(
    `SELECT page_id FROM wiki_page
     WHERE tenant_id = $1 AND compiler LIKE 'deterministic-mock%'`,
    [tenantId],
  );
  const pageIds = pages.rows.map((r) => r.page_id);
  if (pageIds.length > 0) {
    const claims = await pool.query<{ claim_id: string }>(
      `SELECT claim_id FROM wiki_claim WHERE tenant_id = $1 AND page_id = ANY($2)`,
      [tenantId, pageIds],
    );
    for (const r of claims.rows) claimIds.add(r.claim_id);
  }

  const ids = [...claimIds];
  if (ids.length > 0) {
    await pool.query(
      `DELETE FROM wiki_review_decision WHERE tenant_id = $1 AND claim_id = ANY($2)`,
      [tenantId, ids],
    );
    await pool.query(
      `DELETE FROM wiki_claim_source_ref WHERE tenant_id = $1 AND claim_id = ANY($2)`,
      [tenantId, ids],
    );
    await pool.query(
      `DELETE FROM wiki_claim WHERE tenant_id = $1 AND claim_id = ANY($2)`,
      [tenantId, ids],
    );
    await deleteWikiClaims(os, ids).catch(() => undefined); // 索引不存在为 no-op
  }
  if (pageIds.length > 0) {
    await pool.query(
      `DELETE FROM wiki_dependency_edge
       WHERE tenant_id = $1 AND ((target_type = 'page' AND target_id = ANY($2))
          OR (target_type = 'claim' AND target_id = ANY($3)))`,
      [tenantId, pageIds, ids],
    );
    await pool.query(
      `DELETE FROM wiki_page WHERE tenant_id = $1 AND page_id = ANY($2)`,
      [tenantId, pageIds],
    );
  }
  if (suiteDocIds.length > 0) {
    // 本套件文档的依赖边 / wiki 任务 / 未处理触发事件（真实文档的保留）
    await pool.query(
      `DELETE FROM wiki_dependency_edge
       WHERE tenant_id = $1 AND source_doc_id = ANY($2)`,
      [tenantId, suiteDocIds],
    );
    await pool.query(
      `DELETE FROM job WHERE job_type LIKE 'wiki_%' AND payload->>'doc_id' = ANY($1)`,
      [suiteDocIds],
    );
    await pool.query(
      `DELETE FROM outbox
       WHERE processed_at IS NULL
         AND event_type IN ('version.published','document.tombstoned',
                            'version.retired','acl.replaced')
         AND payload->>'doc_id' = ANY($1)`,
      [suiteDocIds],
    );
  }
  // 3. 孤儿页面收敛（claim 清光后留下的空壳，含真实页面被清空的边缘情况）
  await pool.query(
    `DELETE FROM wiki_page p
     WHERE p.tenant_id = $1 AND NOT EXISTS (
       SELECT 1 FROM wiki_claim c WHERE c.tenant_id = p.tenant_id AND c.page_id = p.page_id)`,
    [tenantId],
  );
}
