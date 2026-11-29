/**
 * 回收站 API（产品化 P0-3 / ADR-0008）。
 *
 * - GET /admin/recycle：删除登记列表（含已恢复的历史，状态徽标区分）
 * - POST /admin/recycle/:docId/restore：恢复 = 取回原文件落一个新版本，重新走发布管线；
 *   旧引用与已失效反馈不复活
 *
 * 全部 kb-admin；到期清除（硬删除）第一版未实现，原文件照旧保留。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import { assertOwnTenant, AuthError } from "../plugins/auth.js";
import type { S3ObjectStore } from "../lib/objectStore.js";
import {
  RecycleError,
  listRecycleBin,
  restoreDocument,
} from "../services/recycleService.js";

export interface RecycleRoutesOptions {
  pool: Pool;
  objectStore: S3ObjectStore;
}

const docIdParam = {
  type: "object",
  required: ["docId"],
  properties: {
    docId: { type: "string", minLength: 3, maxLength: 255 },
  },
} as const;

const dateField = { type: "string" } as const;
const nullableString = { type: ["string", "null"] } as const;

export const recycleRoutes: FastifyPluginAsync<RecycleRoutesOptions> = async (
  app,
  opts,
) => {
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  app.get<{
    Querystring: { q?: string; limit?: number; offset?: number };
  }>(
    "/admin/recycle",
    {
      ...guard,
      schema: {
        description:
          "回收站列表：被删除（软删除）与已恢复的文档登记。到期清除第一版未实现，到期只作提示",
        querystring: {
          type: "object",
          properties: {
            q: { type: "string", maxLength: 255 },
            limit: { type: "integer", minimum: 1, maximum: 200 },
            offset: { type: "integer", minimum: 0 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["items", "total"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["doc_id", "deleted_at", "due_at", "status"],
                  properties: {
                    doc_id: { type: "string" },
                    original_filename: nullableString,
                    space_name: nullableString,
                    deleted_by: { type: "string" },
                    reason: nullableString,
                    deleted_at: dateField,
                    due_at: dateField,
                    overdue: { type: "boolean" },
                    status: { type: "string", enum: ["deleted", "restored"] },
                    restored_at: nullableString,
                    restored_by: nullableString,
                  },
                },
              },
              total: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.principal!.tenant_id);
      const [items, total] = await listRecycleBin(
        opts.pool,
        req.principal!.tenant_id,
        {
          q: req.query.q?.trim() || undefined,
          limit: req.query.limit ?? 20,
          offset: req.query.offset ?? 0,
        },
      );
      return { items, total, request_id: req.id };
    },
  );

  app.post<{ Params: { docId: string } }>(
    "/admin/recycle/:docId/restore",
    {
      ...guard,
      schema: {
        description:
          "恢复回收站里的文档：取回原文件落一个新版本，重新走扫描 → 解析 → 质检 → 索引 → 发布。" +
          "授权规则沿用删除时保留的规则；旧引用与已失效反馈不复活",
        params: docIdParam,
      },
    },
    async (req) => {
      assertOwnTenant(req, req.principal!.tenant_id);
      const principal = req.principal!;
      try {
        return {
          ...(await restoreDocument(opts, {
            tenantId: principal.tenant_id,
            docId: req.params.docId,
            actor: principal.principal_id,
            requestId: req.id,
          })),
          request_id: req.id,
        };
      } catch (err) {
        if (err instanceof RecycleError) {
          const code =
            err.statusCode === 404
              ? "not_found"
              : err.statusCode === 409
                ? "conflict"
                : "invalid_request";
          throw new AuthError(err.statusCode, code, err.message);
        }
        throw err;
      }
    },
  );
};
