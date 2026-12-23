/**
 * /wiki 路由（Step 9，ADR-0004 完整管理 UI 的 API 面）：
 * - 用户侧：GET /wiki/pages（投影列表）、GET /wiki/pages/:pageId（投影详情）
 *   —— claim 级权限 + 标题/摘要交集投影在服务端代码执行；
 * - 管理侧（kb-admin）：GET /wiki/review 审核队列、POST /wiki/review/:claimId
 *   审核决策、GET /wiki/invalidated 失效视图、GET /wiki/pages/:pageId/lineage
 *   血缘视图、POST /wiki/recompile 影响范围重编、GET /wiki/admin/pages 全量清单。
 * 响应不设 response schema（Fastify 占位 schema 会剥字段——Step 1 踩坑记录）。
 * 日志只记 id/状态/计数（硬规则 8）。
 */
import type { FastifyInstance } from "fastify";
import { AuthError } from "../plugins/auth.js";
import type { PgPolicyStore } from "@kb/policy";
import {
  decideClaimReview,
  enqueueWikiRecompile,
  getPageLineage,
  getPageProjection,
  getWikiGraphForUser,
  getWikiKnowledgeGraphForUser,
  listInvalidatedClaims,
  listPagesForUser,
  listReviewQueue,
  listWikiPages,
  WikiNotFoundError,
  WikiReviewError,
  type WikiServiceDeps,
} from "../services/wikiService.js";

export interface WikiRouteOptions {
  deps: WikiServiceDeps;
  store: PgPolicyStore;
}

export async function wikiRoutes(
  app: FastifyInstance,
  opts: WikiRouteOptions,
): Promise<void> {
  const { deps } = opts;
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  // ---- 用户侧：投影页面列表（零可见 claim 的页面不出现在列表） ----
  app.get<{
    Querystring: { q?: unknown; limit?: unknown };
  }>(
    "/wiki/pages",
    {
      preHandler: app.authenticate,
      schema: {
        description: "Wiki 页面投影列表（claim 级权限；标题交集投影）",
        querystring: {
          type: "object",
          properties: {
            q: { type: "string", minLength: 1, maxLength: 200 },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const q =
        typeof req.query.q === "string" ? req.query.q.trim() : undefined;
      const limit =
        typeof req.query.limit === "number" ? req.query.limit : undefined;
      return {
        pages: await listPagesForUser(deps, principal, {
          q: q || undefined,
          limit,
        }),
      };
    },
  );

  // ---- 用户侧：页面投影详情（可见 claim 组装正文；标题/摘要交集投影） ----
  app.get<{ Params: { pageId: string } }>(
    "/wiki/pages/:pageId",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "Wiki 页面投影（按当前 principal 过滤 claim 动态组装；非全文返回）",
      },
    },
    async (req, _reply) => {
      const projection = await getPageProjection(
        deps,
        req.principal!,
        req.params.pageId,
      );
      if (!projection || projection.claims.length === 0) {
        // 零可见 claim = 页面对该主体不存在（404，不区分存在性与权限）
        throw new AuthError(404, "not_found", "Wiki 页面不存在或不可访问");
      }
      return projection;
    },
  );

  // ---- 用户侧：文档 ↔ Wiki 关系图（P1-10 ③，节点/边逐条 PDP 过滤） ----
  app.get<{
    Querystring: { maxDocs?: unknown; maxPages?: unknown };
  }>(
    "/wiki/graph",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "文档 ↔ Wiki 页面二部图（用户侧只读聚合；不可见文档整节点不出图，" +
          "页面标题交集投影）",
        querystring: {
          type: "object",
          properties: {
            maxDocs: { type: "integer", minimum: 1, maximum: 100 },
            maxPages: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const maxDocs =
        typeof req.query.maxDocs === "number" ? req.query.maxDocs : undefined;
      const maxPages =
        typeof req.query.maxPages === "number" ? req.query.maxPages : undefined;
      return {
        ...(await getWikiGraphForUser(deps, req.principal!, {
          maxDocs,
          maxPages,
        })),
        request_id: req.id,
      };
    },
  );

  // ---- 用户侧：Wiki 知识关系图（页面 ↔ 页面关系，节点/边逐条 PDP 过滤） ----
  app.get<{
    Querystring: { maxPages?: unknown };
  }>(
    "/wiki/knowledge-graph",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "Wiki 知识关系图（页面间提及/共享编号关系；仅在完全可见的页面间推导，" +
          "页面标题交集投影，响应不含 claim 文本）",
        querystring: {
          type: "object",
          properties: {
            maxPages: { type: "integer", minimum: 1, maximum: 100 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const maxPages =
        typeof req.query.maxPages === "number" ? req.query.maxPages : undefined;
      return {
        ...(await getWikiKnowledgeGraphForUser(deps, req.principal!, {
          maxPages,
        })),
        request_id: req.id,
      };
    },
  );

  // ---- 管理侧：审核队列（高风险/冲突待审 claim） ----
  app.get<{ Querystring: { state?: unknown; limit?: unknown } }>(
    "/wiki/review",
    {
      ...guard,
      schema: {
        description: "Wiki 审核队列（kb-admin）：待人工审核的 claim",
      },
    },
    async (req) => {
      const state =
        typeof req.query.state === "string" ? req.query.state : undefined;
      const limit =
        typeof req.query.limit === "number" ? req.query.limit : undefined;
      return {
        queue: await listReviewQueue(deps, req.principal!.tenant_id, {
          state,
          limit,
        }),
      };
    },
  );

  // ---- 管理侧：审核决策（approve → active；reject → deprecated） ----
  app.post<{
    Params: { claimId: string };
    Body: { decision?: unknown; note?: unknown };
  }>(
    "/wiki/review/:claimId",
    {
      ...guard,
      schema: {
        description: "Wiki claim 审核决策（kb-admin）；决策落审计与审核记录",
        body: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["approve", "reject"] },
            note: { type: "string", maxLength: 500 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const decision = req.body.decision as "approve" | "reject";
      try {
        const result = await decideClaimReview(deps, {
          tenantId: req.principal!.tenant_id,
          claimId: req.params.claimId,
          decision,
          reviewer: req.principal!.principal_id,
          note: typeof req.body.note === "string" ? req.body.note : undefined,
        });
        req.log.info(
          {
            claim_id: req.params.claimId,
            decision,
            page_status: result.page_status,
          },
          "wiki review decided",
        );
        return reply.status(200).send(result);
      } catch (err) {
        if (err instanceof WikiReviewError) {
          throw new AuthError(409, "conflict", err.message);
        }
        throw err;
      }
    },
  );

  // ---- 管理侧：失效视图（stale/conflict/deprecated claim 与原因） ----
  app.get<{ Querystring: { state?: unknown; limit?: unknown } }>(
    "/wiki/invalidated",
    {
      ...guard,
      schema: {
        description: "Wiki 失效视图（kb-admin）：已失效 claim 与原因码",
      },
    },
    async (req) => {
      const state =
        typeof req.query.state === "string" ? req.query.state : undefined;
      const limit =
        typeof req.query.limit === "number" ? req.query.limit : undefined;
      return {
        claims: await listInvalidatedClaims(deps, req.principal!.tenant_id, {
          state,
          limit,
        }),
      };
    },
  );

  // ---- 管理侧：血缘视图（claim ← 来源版本/block ← 依赖边） ----
  app.get<{ Params: { pageId: string } }>(
    "/wiki/pages/:pageId/lineage",
    {
      ...guard,
      schema: {
        description:
          "Wiki 页面血缘（kb-admin）：claim → 必需/支撑来源（版本/block/chunk）与依赖边",
      },
    },
    async (req, _reply) => {
      const lineage = await getPageLineage(
        deps,
        req.principal!.tenant_id,
        req.params.pageId,
      );
      if (!lineage) {
        throw new AuthError(404, "not_found", "Wiki 页面不存在");
      }
      return lineage;
    },
  );

  // ---- 管理侧：全量页面清单（含非投影状态与 claim 计数） ----
  app.get<{ Querystring: { status?: unknown; q?: unknown; limit?: unknown } }>(
    "/wiki/admin/pages",
    {
      ...guard,
      schema: {
        description: "Wiki 页面管理清单（kb-admin）：全状态、计数与编译器",
      },
    },
    async (req) => {
      const status =
        typeof req.query.status === "string" ? req.query.status : undefined;
      const q =
        typeof req.query.q === "string" ? req.query.q.trim() : undefined;
      const limit =
        typeof req.query.limit === "number" ? req.query.limit : undefined;
      return {
        pages: await listWikiPages(deps, req.principal!.tenant_id, {
          status,
          q: q || undefined,
          limit,
        }),
      };
    },
  );

  // ---- 管理侧：影响范围重编（指定文档或全量已发布版本） ----
  app.post<{ Body: { doc_id?: unknown } }>(
    "/wiki/recompile",
    {
      ...guard,
      schema: {
        description:
          "触发 Wiki 重编（kb-admin）：指定 doc_id 或全量已发布版本；异步任务执行",
        body: {
          type: "object",
          properties: {
            doc_id: { type: "string", minLength: 3, maxLength: 255 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const docId =
        typeof req.body.doc_id === "string" && req.body.doc_id.trim()
          ? req.body.doc_id.trim()
          : undefined;
      const enqueued = await enqueueWikiRecompile(
        deps,
        req.principal!.tenant_id,
        docId,
      );
      return { enqueued };
    },
  );

  void WikiNotFoundError;
}
