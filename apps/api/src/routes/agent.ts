/**
 * /agent 路由（Step 10）：有界 Agentic RAG 查询。
 * POST /agent/query（同步）+ POST /agent/query/stream（SSE 安全进度）。
 * - 入口授权：authenticate（Bearer → PrincipalContext，服务端解析）；
 * - SSE 终局验证前只发阶段枚举（planning/executing/assessing/synthesizing/
 *   verifying/degraded），无任何内容；答案正文只在终局 result 事件出现，
 *   与 POST /agent/query 走同一 runAgentQuery 实现，不存在绕过校验的通道；
 * - 问题走 POST body（不进 URL/访问日志）。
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
  AgentInputError,
  runAgentQuery,
  type AgentServiceDeps,
} from "../services/agentService.js";

export interface AgentRouteOptions {
  deps: AgentServiceDeps;
}

const BODY_SCHEMA = {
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
} as const;

function parseStrategy(value: unknown): RetrievalStrategy | undefined {
  return typeof value === "string" &&
    (RETRIEVAL_STRATEGIES as readonly string[]).includes(value)
    ? (value as RetrievalStrategy)
    : undefined;
}

export async function agentRoutes(
  app: FastifyInstance,
  opts: AgentRouteOptions,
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
    "/agent/query",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "有界 Agentic 查询：预算内多步补证；工具默认只读；终局答案只含通过校验的 claims",
        body: BODY_SCHEMA,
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
          "http.agent_query",
          {
            route: "/agent/query",
            has_as_of: Boolean(asOf),
            has_domain: Boolean(domain),
          },
          () =>
            runAgentQuery(deps, principal, {
              question,
              asOf,
              domain,
              ...(filters ? { filters } : {}),
              strategy,
              includeWiki,
            }),
        );
        // 日志只记 id/计数/停止原因（硬规则 8：问题/证据/答案不落日志）
        req.log.info(
          {
            query_id: resp.query_id,
            mode: resp.mode,
            stop_reason: resp.meta.agent.stop_reason,
            degraded: resp.meta.agent.degraded,
            strategy: resp.meta.strategy,
            wiki_enabled: resp.meta.wiki_enabled,
            tool_calls: resp.meta.agent.tool_calls,
            denied_tool_calls: resp.meta.agent.denied_tool_calls,
            claims: resp.claims.length,
          },
          "agent query completed",
        );
        return reply.status(200).send(resp);
      } catch (err) {
        if (err instanceof AgentInputError) {
          throw new AuthError(400, "invalid_request", err.message);
        }
        throw err;
      }
    },
  );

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
    "/agent/query/stream",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "流式 Agent 查询（SSE）：progress 只含阶段枚举；答案仅在终局校验后以 result 事件下发",
        body: BODY_SCHEMA,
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
      // 用户断连 → AbortSignal 取消（预算立即停止，不留无主循环）。
      // 监听 res 而非 req：req 的 'close' 在请求体消费完即触发一次（非断连），
      // Fastify 解析完 body 才进 handler，req close 在注册前可能已错过；
      // res 的 'close' 才是连接终断信号（R8 同一修复）
      const abort = new AbortController();
      reply.raw.on("close", () => abort.abort());
      try {
        const resp = await runAgentQuery(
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
          {
            signal: abort.signal,
            onProgress: (stage) => send("progress", { stage }),
          },
        );
        send("result", resp);
        req.log.info(
          {
            query_id: resp.query_id,
            mode: resp.mode,
            stop_reason: resp.meta.agent.stop_reason,
            degraded: resp.meta.agent.degraded,
            strategy: resp.meta.strategy,
            wiki_enabled: resp.meta.wiki_enabled,
          },
          "agent stream completed",
        );
      } catch (err) {
        const status =
          typeof (err as { statusCode?: number }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        const message =
          err instanceof AgentInputError
            ? err.message
            : status >= 500
              ? "Internal Server Error"
              : err instanceof Error
                ? err.message
                : "agent query failed";
        send("error", {
          code: status >= 500 ? "internal_error" : "invalid_request",
          message,
        });
        if (status >= 500) req.log.error({ err }, "agent stream failed");
      } finally {
        reply.raw.end();
      }
    },
  );
}
