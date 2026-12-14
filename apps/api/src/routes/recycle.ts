/**
 * 回收站 API（产品化 P0-3 / ADR-0008）。
 *
 * - GET /admin/recycle：删除登记列表（含已恢复/已清除的历史，状态徽标区分）
 * - POST /admin/recycle/:docId/restore：恢复 = 取回原文件落一个新版本，重新走发布管线；
 *   旧引用与已失效反馈不复活
 * - POST /admin/recycle/:docId/purge：手动立即清除（批次4 / ADR-0008 §4）——
 *   物理删除原文件与账本行，不可恢复；kb-admin 显式处置，豁免保留期
 *
 * 全部 kb-admin；到期自动清除由 runner 时钟投递（app.ts purge_due job）。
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
import { PurgeError, purgeDocument } from "../services/purgeService.js";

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
          "回收站列表：被删除（软删除）与已恢复/已清除的历史登记。到期条目由调度器自动清除（每小时）",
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
                    status: {
                      type: "string",
                      enum: ["deleted", "restored", "purged"],
                    },
                    restored_at: nullableString,
                    restored_by: nullableString,
                    purged_at: nullableString,
                    purged_by: nullableString,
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

  app.post<{ Params: { docId: string } }>(
    "/admin/recycle/:docId/purge",
    {
      ...guard,
      schema: {
        description:
          "手动立即清除（ADR-0008 §4）：物理删除原文件与账本行，不可恢复。" +
          "管理员显式处置敏感文档用，豁免保留期；要求文档处于删除状态。" +
          "审计与撤销台账（防备份恢复复活）留痕",
        params: docIdParam,
        response: {
          200: {
            type: "object",
            required: ["doc_id", "objects_deleted", "ledger_rows_cleared"],
            properties: {
              doc_id: { type: "string" },
              objects_deleted: { type: "integer" },
              ledger_rows_cleared: { type: "integer" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      assertOwnTenant(req, req.principal!.tenant_id);
      const principal = req.principal!;
      try {
        return {
          ...(await purgeDocument(opts, {
            tenantId: principal.tenant_id,
            docId: req.params.docId,
            actor: principal.principal_id,
            requestId: req.id,
            requireRetentionElapsed: false,
          })),
          request_id: req.id,
        };
      } catch (err) {
        if (err instanceof PurgeError) {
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
