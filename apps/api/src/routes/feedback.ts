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
  FEEDBACK_STATUSES,
  FeedbackValidationError,
  listFeedbackForReview,
  submitFeedback,
  triageFeedback,
  type FeedbackStatus,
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
    Querystring: { limit?: unknown; status?: unknown };
  }>(
    "/admin/feedback",
    {
      preHandler: [app.authenticate, app.requireAdmin],
      schema: {
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 200 },
            status: { type: "string", enum: [...FEEDBACK_STATUSES] },
          },
          additionalProperties: false,
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const limit = typeof req.query.limit === "number" ? req.query.limit : 50;
      const status =
        typeof req.query.status === "string" &&
        (FEEDBACK_STATUSES as readonly string[]).includes(req.query.status)
          ? (req.query.status as FeedbackStatus)
          : undefined;
      const items = await listFeedbackForReview(
        pool,
        store,
        principal.tenant_id,
        limit,
        status,
      );
      return { items, request_id: req.id };
    },
  );

  const triageBodySchema = {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["resolve", "dismiss", "promote_to_eval"],
      },
      note: { type: "string", maxLength: 500 },
      case: {
        type: "object",
        required: ["question"],
        properties: {
          case_id: { type: "string", minLength: 2, maxLength: 128 },
          question: { type: "string", minLength: 2, maxLength: 500 },
          facts: {
            type: "array",
            maxItems: 30,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          must_not: {
            type: "array",
            maxItems: 30,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          gold_evidence: {
            type: "array",
            maxItems: 20,
            items: {
              type: "object",
              required: ["doc_id", "version_id", "block_id"],
              properties: {
                doc_id: { type: "string", minLength: 3, maxLength: 255 },
                version_id: { type: "string", minLength: 3, maxLength: 255 },
                block_id: { type: "string", minLength: 3, maxLength: 255 },
              },
              additionalProperties: false,
            },
          },
          tags: {
            type: "array",
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 64 },
          },
          expect_mode: {
            type: "string",
            enum: ["answer", "refusal", "any"],
          },
          answerability: {
            type: "string",
            enum: ["answerable", "unanswerable", "injection_probe"],
          },
          as_of: {
            type: ["string", "null"],
            pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          },
          leak_markers: {
            type: "array",
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 200 },
          },
          filters: {
            type: "object",
            properties: {
              space_id: { type: "string", minLength: 1, maxLength: 64 },
              domain: { type: "string", minLength: 1, maxLength: 255 },
              tags: {
                type: "array",
                maxItems: 20,
                items: { type: "string", minLength: 1, maxLength: 64 },
              },
              source_type: { type: "string", minLength: 1, maxLength: 64 },
              authority_level: {
                type: "string",
                enum: ["normal", "official", "authoritative"],
              },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  } as const;

  app.post<{
    Params: { id: string };
    Body: {
      action: "resolve" | "dismiss" | "promote_to_eval";
      note?: string;
      case?: {
        case_id?: string;
        question: string;
        facts?: string[];
        must_not?: string[];
        gold_evidence?: {
          doc_id: string;
          version_id: string;
          block_id: string;
        }[];
        tags?: string[];
        expect_mode?: "answer" | "refusal" | "any";
        answerability?: "answerable" | "unanswerable" | "injection_probe";
        as_of?: string | null;
        leak_markers?: string[];
        filters?: {
          space_id?: string;
          domain?: string;
          tags?: string[];
          source_type?: string;
          authority_level?: string;
        };
      };
    };
  }>(
    "/admin/feedback/:id/triage",
    {
      preHandler: [app.authenticate, app.requireAdmin],
      schema: {
        description:
          "反馈分诊：resolve/dismiss 关闭反馈；promote_to_eval 将确认有误的反馈转为评测用例（可复用反馈证据或手动指定 gold）",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", minLength: 3, maxLength: 80 } },
        },
        body: triageBodySchema,
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      const rawCase = req.body.case;
      try {
        const result = await triageFeedback(
          pool,
          principal,
          req.params.id,
          {
            action: req.body.action,
            ...(req.body.note !== undefined ? { note: req.body.note } : {}),
            ...(rawCase
              ? {
                  case: {
                    ...rawCase,
                    ...(rawCase.filters
                      ? {
                          filters: {
                            ...(rawCase.filters.space_id
                              ? { space_id: rawCase.filters.space_id }
                              : {}),
                            ...(rawCase.filters.domain
                              ? { domain: rawCase.filters.domain }
                              : {}),
                            ...(rawCase.filters.tags
                              ? { tags: rawCase.filters.tags }
                              : {}),
                            ...(rawCase.filters.source_type
                              ? { source_type: rawCase.filters.source_type }
                              : {}),
                            ...(rawCase.filters.authority_level
                              ? {
                                  authority_level:
                                    rawCase.filters.authority_level,
                                }
                              : {}),
                          },
                        }
                      : {}),
                  },
                }
              : {}),
          },
          { requestId: req.id },
        );
        req.log.info(
          {
            feedback_id: result.feedback_id,
            action: req.body.action,
            status: result.status,
            case_set_id: result.case_set_id,
            case_id: result.case_id,
          },
          "feedback triaged",
        );
        return reply.send({ ...result, request_id: req.id });
      } catch (err) {
        if (err instanceof FeedbackValidationError) {
          throw new AuthError(
            err.statusCode,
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
};
