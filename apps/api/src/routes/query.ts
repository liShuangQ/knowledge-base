/**
 * /query 路由（Step 6）：POST /query（直接 RAG 默认路径）+ GET /query/evidence/:id。
 * - 入口授权（§6.2 第 1 道）：authenticate（Bearer → PrincipalContext）
 * - 请求 schema 只约束形状；权限/版本/引用校验全部在服务端代码（queryService）
 * - 响应不设 response schema（Fastify 占位 schema 会剥字段——Step 1 踩坑记录）
 */
import type { FastifyInstance } from "fastify";
import { AuthError } from "../plugins/auth.js";
import {
  EvidenceNotFoundError,
  QueryInputError,
  openEvidence,
  runQuery,
  type QueryServiceDeps,
} from "../services/queryService.js";

export interface QueryRouteOptions {
  deps: QueryServiceDeps;
}

export async function queryRoutes(
  app: FastifyInstance,
  opts: QueryRouteOptions,
): Promise<void> {
  const { deps } = opts;

  app.post<{
    Body: { question?: unknown; as_of?: unknown; domain?: unknown };
  }>(
    "/query",
    {
      preHandler: app.authenticate,
      schema: {
        body: {
          type: "object",
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 2, maxLength: 500 },
            as_of: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            domain: { type: "string", minLength: 1, maxLength: 255 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      const question = String(req.body.question);
      const asOf =
        typeof req.body.as_of === "string" ? req.body.as_of : undefined;
      const domain =
        typeof req.body.domain === "string" && req.body.domain.trim()
          ? req.body.domain.trim()
          : undefined;
      try {
        const resp = await runQuery(deps, principal, {
          question,
          asOf,
          domain,
        });
        // 日志不落问题/答案/证据内容（硬规则 8）；只记模式与计数
        req.log.info(
          {
            query_id: resp.query_id,
            mode: resp.mode,
            route: resp.meta.route,
            evidence: resp.evidence.length,
            claims: resp.claims.length,
          },
          "query completed",
        );
        return reply.status(200).send(resp);
      } catch (err) {
        if (err instanceof QueryInputError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { evidenceId: string } }>(
    "/query/evidence/:evidenceId",
    {
      preHandler: app.authenticate,
      schema: {
        params: {
          type: "object",
          required: ["evidenceId"],
          properties: {
            evidenceId: { type: "string", minLength: 3, maxLength: 80 },
          },
        },
      },
    },
    async (req, reply) => {
      try {
        const evidence = await openEvidence(
          deps,
          req.principal!,
          req.params.evidenceId,
        );
        return reply.status(200).send(evidence);
      } catch (err) {
        if (err instanceof EvidenceNotFoundError) {
          // 统一 404：不区分不存在/他人证据/已撤权（避免探测泄露）
          throw new AuthError(404, "not_found", "证据不存在或不可访问");
        }
        throw err;
      }
    },
  );
}
