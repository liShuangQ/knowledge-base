/**
 * /query 路由（Step 6 建立，Step 8 加固）：
 * POST /query（直接 RAG 默认路径）+ POST /query/stream（SSE 安全进度）+
 * GET /query/evidence/:id。
 * - 入口授权（§6.2 第 1 道）：authenticate（Bearer → PrincipalContext）
 * - 请求 schema 只约束形状；权限/版本/引用校验全部在服务端代码（queryService）
 * - 响应不设 response schema（Fastify 占位 schema 会剥字段——Step 1 踩坑记录）
 * - SSE（Step 8）：终局验证前只发送阶段枚举进度（无问题/证据/答案内容），
 *   答案正文只以最终 result 事件出现，且与 POST /query 走完全相同的校验路径
 *   （runQuery 同一实现），不存在绕过第 5 道的通道。
 */
import type { FastifyInstance } from "fastify";
import { RETRIEVAL_STRATEGIES, type RetrievalStrategy } from "@kb/retrieval";
import { AuthError } from "../plugins/auth.js";
import { tracer } from "../lib/telemetry.js";
import {
  parseQueryFilterBody,
  QUERY_FILTER_BODY_PROPS,
} from "../lib/queryFilters.js";
import {
  EvidenceNotFoundError,
  QueryAbortedError,
  QueryInputError,
  openEvidence,
  runQuery,
  type QueryServiceDeps,
} from "../services/queryService.js";

export interface QueryRouteOptions {
  deps: QueryServiceDeps;
}

function parseStrategy(value: unknown): RetrievalStrategy | undefined {
  return typeof value === "string" &&
    (RETRIEVAL_STRATEGIES as readonly string[]).includes(value)
    ? (value as RetrievalStrategy)
    : undefined;
}

export async function queryRoutes(
  app: FastifyInstance,
  opts: QueryRouteOptions,
): Promise<void> {
  const { deps } = opts;

  app.post<{
    Body: {
      question?: unknown;
      as_of?: unknown;
      domain?: unknown;
      space_id?: unknown;
      tags?: unknown;
      source_type?: unknown;
      authority_level?: unknown;
      strategy?: unknown;
      include_wiki?: unknown;
    };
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
            ...QUERY_FILTER_BODY_PROPS,
            strategy: { type: "string", enum: [...RETRIEVAL_STRATEGIES] },
            include_wiki: { type: "boolean" },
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
      const filters = parseQueryFilterBody(req.body);
      const strategy = parseStrategy(req.body.strategy);
      const includeWiki = req.body.include_wiki !== false;
      try {
        const resp = await tracer.withSpan(
          "http.query",
          {
            route: "/query",
            has_as_of: Boolean(asOf),
            has_domain: Boolean(domain),
          },
          () =>
            runQuery(deps, principal, {
              question,
              asOf,
              domain,
              ...(filters ? { filters } : {}),
              strategy,
              includeWiki,
            }),
        );
        // 日志不落问题/答案/证据内容（硬规则 8）；只记模式与计数
        req.log.info(
          {
            query_id: resp.query_id,
            mode: resp.mode,
            route: resp.meta.route,
            strategy: resp.meta.strategy,
            wiki_enabled: resp.meta.wiki_enabled,
            evidence: resp.evidence.length,
            claims: resp.claims.length,
            cache_hit: resp.meta.cache_hit === true,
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

  // Step 8：SSE 流式查询。问题走 POST body（不进 URL/访问日志）；
  // 终局验证前只有 progress 阶段事件（枚举值）；result 与 POST /query 同源同校验。
  app.post<{
    Body: {
      question?: unknown;
      as_of?: unknown;
      domain?: unknown;
      space_id?: unknown;
      tags?: unknown;
      source_type?: unknown;
      authority_level?: unknown;
      strategy?: unknown;
      include_wiki?: unknown;
    };
  }>(
    "/query/stream",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "流式查询（SSE）：progress 事件只含阶段枚举；答案仅在终局校验后以 result 事件下发",
        body: {
          type: "object",
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 2, maxLength: 500 },
            as_of: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            domain: { type: "string", minLength: 1, maxLength: 255 },
            ...QUERY_FILTER_BODY_PROPS,
            strategy: { type: "string", enum: [...RETRIEVAL_STRATEGIES] },
            include_wiki: { type: "boolean" },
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
      const filters = parseQueryFilterBody(req.body);
      const strategy = parseStrategy(req.body.strategy);
      const includeWiki = req.body.include_wiki !== false;
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        "x-request-id": req.id,
      });
      const send = (event: string, data: unknown): void => {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      // R8：用户断连 → AbortSignal 取消（阶段边界停止昂贵阶段；
      // 与 Agent 流同模式——预算即停，不留无主循环）。
      // 注意监听的是 res（连接终断信号）：req 的 'close' 在请求体
      // 消费完即触发（不代表断连——POST body 收完它就响一次），res 的
      // 'close' 才是「这条连接没了」；Fastify 解析完 body 才进 handler，
      // req 的 close 事件在注册前可能已错过。
      const abort = new AbortController();
      reply.raw.on("close", () => abort.abort());
      try {
        const resp = await runQuery(
          deps,
          principal,
          {
            question,
            asOf,
            domain,
            ...(filters ? { filters } : {}),
            strategy,
            includeWiki,
          },
          // SSE 安全进度：只发阶段枚举（QueryStage），内容一律不进中间事件
          {
            onProgress: (stage) => send("progress", { stage }),
            signal: abort.signal,
          },
        );
        send("result", resp);
        req.log.info(
          {
            query_id: resp.query_id,
            mode: resp.mode,
            route: resp.meta.route,
            strategy: resp.meta.strategy,
            wiki_enabled: resp.meta.wiki_enabled,
            evidence: resp.evidence.length,
            claims: resp.claims.length,
            cache_hit: resp.meta.cache_hit === true,
          },
          "query stream completed",
        );
      } catch (err) {
        // R8：客户端断连取消——收尾即可，不发事件（写失败无妨）不算错误
        if (err instanceof QueryAbortedError) {
          req.log.info("query stream aborted (client disconnected)");
        } else {
          // 安全错误体：4xx 用业务消息，5xx 一律内部错误（不泄露细节）
          const status =
            typeof (err as { statusCode?: number }).statusCode === "number"
              ? (err as { statusCode: number }).statusCode
              : 500;
          const message =
            err instanceof QueryInputError
              ? err.message
              : status >= 500
                ? "Internal Server Error"
                : err instanceof Error
                  ? err.message
                  : "query failed";
          send("error", {
            code: status >= 500 ? "internal_error" : "invalid_request",
            message,
          });
          if (status >= 500) req.log.error({ err }, "query stream failed");
        }
      } finally {
        reply.raw.end();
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
