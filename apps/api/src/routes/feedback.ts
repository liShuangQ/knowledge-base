/**
 * 反馈路由（Step 7）：POST /feedback（用户提交）+ GET /admin/feedback（待审核队列）。
 * - 提交只收骨架字段；answer_hash/evidence_ids 归属在服务端校验，防伪造挂靠。
 * - 待审核队列仅 kb-admin、仅本租户；失效反馈不回显摘要（级联失效见 feedbackService）。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import type { PgPolicyStore } from "@kb/policy";
import { AuthError } from "../plugins/auth.js";
import {
  FeedbackValidationError,
  listFeedbackForReview,
  submitFeedback,
} from "../services/feedbackService.js";

export interface FeedbackRoutesOptions {
  store: PgPolicyStore;
  pool: Pool;
}

export const feedbackRoutes: FastifyPluginAsync<FeedbackRoutesOptions> = async (
  app,
  opts,
) => {
  const { store, pool } = opts;

  app.post<{
    Body: {
      query_id?: unknown;
      answer_hash?: unknown;
      evidence_ids?: unknown;
      feedback_type?: unknown;
      question_summary?: unknown;
    };
  }>(
    "/feedback",
    {
      preHandler: app.authenticate,
      schema: {
        body: {
          type: "object",
          required: ["query_id", "answer_hash", "feedback_type"],
          properties: {
            query_id: { type: "string", minLength: 3, maxLength: 80 },
            answer_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
            evidence_ids: {
              type: "array",
              maxItems: 20,
              items: { type: "string", minLength: 3, maxLength: 80 },
            },
            feedback_type: {
              type: "string",
              enum: ["helpful", "not_helpful", "outdated"],
            },
            question_summary: { type: "string", maxLength: 200 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      try {
        const result = await submitFeedback(pool, req.principal!, {
          query_id: String(req.body.query_id),
          answer_hash: String(req.body.answer_hash),
          evidence_ids: (req.body.evidence_ids ?? []) as string[],
          feedback_type: req.body.feedback_type as "helpful",
          question_summary:
            typeof req.body.question_summary === "string"
              ? req.body.question_summary
              : undefined,
        });
        // 日志只记 id 与类型（不落摘要/问题内容）
        req.log.info(
          { feedback_id: result.feedback_id, duplicate: result.duplicate },
          "feedback submitted",
        );
        reply.status(201);
        return { ...result, request_id: req.id };
      } catch (err) {
        if (err instanceof FeedbackValidationError) {
          throw new AuthError(
            err.statusCode === 409 ? 409 : err.statusCode === 404 ? 404 : 400,
            err.statusCode === 409
              ? "conflict"
              : err.statusCode === 404
                ? "not_found"
                : "invalid_request",
            err.message,
          );
        }
        throw err;
      }
    },
  );

  app.get<{
    Querystring: { limit?: unknown };
  }>(
    "/admin/feedback",
    {
      preHandler: [app.authenticate, app.requireAdmin],
      schema: {
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const limit = typeof req.query.limit === "number" ? req.query.limit : 50;
      const items = await listFeedbackForReview(
        pool,
        store,
        principal.tenant_id,
        limit,
      );
      return { items, request_id: req.id };
    },
  );
};
