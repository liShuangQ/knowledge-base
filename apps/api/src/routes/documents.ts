/**
 * 文档 API（Step 3）：multipart 上传（门禁+配额+隔离区+入队）、文档/版本查询、
 * 状态机只读视图。租户固定取自 PrincipalContext；普通用户列表逐文档过 PDP；
 * 上传内容只进隔离区，绝不直接进入解析或浏览器预览。
 */
import type { FastifyPluginAsync } from "fastify";
import { decide } from "@kb/policy";
import type { PgPolicyStore, PrincipalContext } from "@kb/policy";
import type { Pool } from "pg";
import { AuthError } from "../plugins/auth.js";
import {
  FileGuardError,
  uploadLimitsFromEnv,
  type UploadLimits,
} from "../lib/fileGuards.js";
import type { S3ObjectStore } from "../lib/objectStore.js";
import type { ClamdConfig } from "../lib/clamd.js";
import {
  DocNotVisibleError,
  ingestUpload,
  QuotaExceededError,
  UploadConflictError,
} from "../services/uploadService.js";
import { SpaceError } from "../services/spaceService.js";
import {
  DocumentSearchError,
  SEARCH_MAX_DOCS,
  searchDocuments,
} from "../services/documentSearchService.js";
import type { OpenSearchClient } from "@kb/retrieval";
import {
  documentExists,
  getDocument,
  getVersion,
  listDocuments,
} from "../services/governanceService.js";

export interface DocumentRoutesOptions {
  store: PgPolicyStore;
  pool: Pool;
  objectStore: S3ObjectStore;
  /** 全文检索用的检索客户端（产品化 P0-3）；缺省时该端点 503 */
  os?: OpenSearchClient;
  clamav: ClamdConfig;
  limits?: UploadLimits;
}

const docIdParam = {
  type: "object",
  required: ["docId"],
  properties: {
    docId: { type: "string", minLength: 3, maxLength: 255 },
  },
} as const;

function status4xx(err: unknown): never | void {
  if (err instanceof FileGuardError) {
    throw new AuthError(
      400,
      "invalid_request",
      `[${err.reason}] ${err.message}`,
    );
  }
  if (err instanceof QuotaExceededError) {
    throw new AuthError(
      413,
      "invalid_request",
      `[quota_exceeded] ${err.message}`,
    );
  }
  if (err instanceof UploadConflictError) {
    throw new AuthError(409, "conflict", err.message);
  }
  if (err instanceof DocNotVisibleError) {
    // H1 加固：事务内 PDP 终审不过（无可见权追加他人文档）→ 与详情页同款 404 化
    throw new AuthError(404, "not_found", "文档不存在");
  }
  if (err instanceof SpaceError) {
    // 产品化 P0-2：空间不存在/不属于本租户 → 404；没有写权限 → 403；格式问题 → 400
    const code =
      err.statusCode === 403
        ? "forbidden"
        : err.statusCode === 404
          ? "not_found"
          : err.statusCode === 409
            ? "conflict"
            : "invalid_request";
    throw new AuthError(err.statusCode, code, err.message);
  }
}

export const documentsRoutes: FastifyPluginAsync<
  DocumentRoutesOptions
> = async (app, opts) => {
  const { store, pool, objectStore } = opts;
  const limits = opts.limits ?? uploadLimitsFromEnv();

  const listQueryProps = {
    status: { type: "string", maxLength: 32 },
    domain: { type: "string", maxLength: 255 },
    space_id: { type: "string", maxLength: 64 },
    tag: { type: "string", maxLength: 32 },
    family: { type: "string", maxLength: 32 },
    updated_from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    updated_to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  } as const;
  const listItemProps = {
    type: "object",
    required: ["doc_id", "version_count", "updated_at"],
    properties: {
      doc_id: { type: "string" },
      domain: { type: ["string", "null"] },
      authority_level: { type: "string" },
      owner: { type: ["string", "null"] },
      version_count: { type: "integer" },
      latest_version_id: { type: ["string", "null"] },
      latest_status: { type: ["string", "null"] },
      latest_filename: { type: ["string", "null"] },
      space_id: { type: "string" },
      space_name: { type: "string" },
      latest_family: { type: ["string", "null"] },
      latest_size: { type: ["integer", "null"] },
      updated_at: { type: "string" },
    },
  } as const;

  // 全文检索（产品化 P0-3）。路径是静态段，优先于下面的 /documents/:docId
  app.get<{
    Querystring: {
      q: string;
      status?: string;
      domain?: string;
      space_id?: string;
      tag?: string;
      family?: string;
      updated_from?: string;
      updated_to?: string;
      limit?: number;
      offset?: number;
    };
  }>(
    "/documents/search",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "全文检索（本租户）：按内容关键词找文档，按相关度返回。与问答链路同一套安全结构——检索前置过滤（租户 / " +
          "调用方的 ACL token / 只查可见 chunk）、manifest 终审、逐篇 PDP 复核；管理员没有例外。" +
          `按相关度最多取前 ${SEARCH_MAX_DOCS} 篇文档，在这之内套用筛选并分页。` +
          "全部关键词没有命中时自动放宽为任一关键词（响应里 relaxed=true）",
        querystring: {
          type: "object",
          required: ["q"],
          properties: {
            q: { type: "string", minLength: 2, maxLength: 255 },
            ...listQueryProps,
            limit: { type: "integer", minimum: 1, maximum: 200 },
            offset: { type: "integer", minimum: 0 },
          },
          additionalProperties: false,
        },
        response: {
          200: {
            type: "object",
            required: ["items", "total", "relaxed"],
            properties: {
              items: { type: "array", items: listItemProps },
              total: { type: "integer" },
              relaxed: { type: "boolean" },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req) => {
      if (!opts.os) {
        throw new DocumentSearchError(503, "检索服务暂时不可用，请稍后重试");
      }
      // DocumentSearchError 自带 400 / 503 状态码，由全局错误处理器映射成错误信封
      return {
        ...(await searchDocuments(
          { pool, os: opts.os, store },
          req.principal!,
          {
            q: req.query.q,
            filter: {
              status: req.query.status,
              domain: req.query.domain,
              spaceId: req.query.space_id?.trim() || undefined,
              tag: req.query.tag?.trim() || undefined,
              family: req.query.family,
              updatedFrom: req.query.updated_from,
              updatedTo: req.query.updated_to,
            },
            limit: req.query.limit ?? 20,
            offset: req.query.offset ?? 0,
          },
        )),
        request_id: req.id,
      };
    },
  );

  /** PDP 逐文档裁决（deny 一律 404 化，不泄露存在性）。
   *  kb-admin 豁免：与列表级豁免一致（Step 3 起 admin 全量可见本租户文档元数据，
   *  用于治理操作：无 ACL 的新文档也要能被管理；跨租户由租户作用域查询天然 404）。
   *  原文/证据等内容出口（检索、/query、evidence）不在此列，仍逐条 PDP。 */
  const requireDocVisible = async (
    principal: PrincipalContext,
    docId: string,
  ): Promise<void> => {
    if (principal.roles.includes("kb-admin")) return;
    const facts = await store.resourceFacts(principal.tenant_id, docId);
    const d = decide(
      principal,
      { tenant_id: principal.tenant_id, doc_id: docId },
      facts,
    );
    if (d.decision === "deny") {
      throw new AuthError(404, "not_found", "文档不存在");
    }
  };

  // H1 加固：可见性裁决注入服务层——上传事务内对已存在文档做 PDP 终审，
  // 关闭「路由期检查 → 事务期提交」窗口间被他人抢先建档后自动获得 co-owner 的竞态
  const deps = { pool, objectStore, limits, authorizeDoc: requireDocVisible };

  app.post(
    "/documents",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "上传文档（multipart/form-data：file 必填、doc_id 可选、space_id 可选——目标空间，留空落默认空间，只对本次新建的文档生效）。文件先进隔离区，扫描通过才可能进入解析；同内容重传幂等返回既有版本",
        response: {
          201: {
            type: "object",
            required: [
              "tenant_id",
              "doc_id",
              "version_id",
              "status",
              "duplicate",
            ],
            properties: {
              tenant_id: { type: "string" },
              doc_id: { type: "string" },
              version_id: { type: "string" },
              content_hash: { type: "string" },
              status: { type: "string" },
              duplicate: { type: "boolean" },
              job_id: { type: "integer" },
              space_id: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
              meta: {
                type: "object",
                additionalProperties: { type: "string" },
              },
              request_id: { type: "string" },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      let file: { buffer: Buffer; filename: string; mime: string } | undefined;
      let docId: string | undefined;
      let spaceId: string | undefined;
      try {
        const parts = req.parts({
          limits: {
            fileSize: limits.maxUploadBytes,
            files: 1,
            fields: 5,
            fieldSize: 1024,
          },
        });
        for await (const part of parts) {
          if (part.type === "field") {
            if (
              part.fieldname === "space_id" &&
              typeof part.value === "string"
            ) {
              spaceId = part.value;
            }
            if (part.fieldname === "doc_id" && typeof part.value === "string") {
              docId = part.value;
              // 对既有文档追加版本前先过 PDP（上传者不可见即 404，fail closed）
              if (await documentExists(pool, principal.tenant_id, docId)) {
                await requireDocVisible(principal, docId);
              }
            }
          } else {
            if (file) {
              throw new AuthError(400, "invalid_request", "仅允许上传一个文件");
            }
            const buffer = await part.toBuffer();
            if (buffer.length === 0) {
              throw new AuthError(400, "invalid_request", "文件为空");
            }
            file = {
              buffer,
              filename: part.filename ?? "unnamed",
              mime: part.mimetype ?? "application/octet-stream",
            };
          }
        }
        if (!file) {
          throw new AuthError(
            400,
            "invalid_request",
            "缺少 multipart file 字段",
          );
        }
      } catch (err) {
        if (err instanceof AuthError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/file size limit|too large/i.test(msg)) {
          throw new AuthError(
            413,
            "invalid_request",
            `[quota_exceeded] ${msg}`,
          );
        }
        throw new AuthError(
          400,
          "invalid_request",
          `multipart 解析失败: ${msg}`,
        );
      }
      try {
        const result = await ingestUpload(deps, principal, {
          filename: file.filename,
          declaredMime: file.mime,
          bytes: file.buffer,
          docId,
          spaceId,
        });
        reply.code(201);
        return { ...result, request_id: req.id };
      } catch (err) {
        status4xx(err);
        throw err;
      }
    },
  );

  app.get<{
    Querystring: {
      status?: string;
      domain?: string;
      q?: string;
      space_id?: string;
      tag?: string;
      family?: string;
      updated_from?: string;
      updated_to?: string;
      sort?: "updated_at" | "filename";
      order?: "asc" | "desc";
      limit?: number;
      offset?: number;
    };
  }>(
    "/documents",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "文档列表（本租户）。kb-admin 全量（含已阻断的文档）；普通用户只看到对其可见的文档，deny 的文档不进入结果。" +
          "q=按 doc_id/文件名搜索（内容检索用 GET /documents/search）；筛选：status / domain / space_id / family（文件家族）/ updated_from..updated_to（更新日期，含两端）；" +
          "sort=updated_at（缺省，新的在前）或 filename，order=asc|desc。分页对管理员与普通用户一致",
        querystring: {
          type: "object",
          properties: {
            status: { type: "string", maxLength: 32 },
            domain: { type: "string", maxLength: 255 },
            q: { type: "string", maxLength: 255 },
            space_id: { type: "string", maxLength: 64 },
            tag: { type: "string", maxLength: 32 },
            family: { type: "string", maxLength: 32 },
            updated_from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            updated_to: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
            sort: { type: "string", enum: ["updated_at", "filename"] },
            order: { type: "string", enum: ["asc", "desc"] },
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
                  required: ["doc_id", "version_count", "updated_at"],
                  properties: {
                    doc_id: { type: "string" },
                    domain: { type: ["string", "null"] },
                    authority_level: { type: "string" },
                    owner: { type: ["string", "null"] },
                    version_count: { type: "integer" },
                    latest_version_id: { type: ["string", "null"] },
                    latest_status: { type: ["string", "null"] },
                    latest_filename: { type: ["string", "null"] },
                    space_id: { type: "string" },
                    tags: { type: "array", items: { type: "string" } },
                    meta: {
                      type: "object",
                      additionalProperties: { type: "string" },
                    },
                    space_name: { type: "string" },
                    latest_family: { type: ["string", "null"] },
                    latest_size: { type: ["integer", "null"] },
                    updated_at: { type: "string" },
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
      const principal = req.principal!;
      const spaceId = req.query.space_id?.trim() || undefined;
      const filter = {
        status: req.query.status,
        domain: req.query.domain,
        q: req.query.q,
        spaceId,
        tag: req.query.tag?.trim() || undefined,
        family: req.query.family,
        updatedFrom: req.query.updated_from,
        updatedTo: req.query.updated_to,
        sort: req.query.sort,
        order: req.query.order,
        limit: req.query.limit ?? 20,
        offset: req.query.offset ?? 0,
      };
      if (principal.roles.includes("kb-admin")) {
        const [items, total] = await listDocuments(
          pool,
          principal.tenant_id,
          filter,
        );
        return { items, total, request_id: req.id };
      }
      // 普通用户（产品化 P0-3）：此前是「取最多 2000 篇候选再逐篇 PDP 过滤」——
      // 候选超过 2000 之后第 2001 篇起永远看不到，而且每翻一页都要把全部候选裁决一遍。
      // 现在 SQL 先按有效规则把候选缩到「有一条适用的允许、且没有适用的拒绝」的文档并分页，
      // 这里再对当前页逐行过 PDP。裁决权仍在 PDP：SQL 那一步只是缩小范围（纵深防御）
      const [items, total] = await listDocuments(pool, principal.tenant_id, {
        ...filter,
        viewer: {
          principal_id: principal.principal_id,
          group_ids: principal.group_ids,
        },
      });
      const facts = await store.resourceFactsBatch(
        principal.tenant_id,
        items.map((i) => i.doc_id),
      );
      const visible = items.filter((i) => {
        const d = decide(
          principal,
          { tenant_id: principal.tenant_id, doc_id: i.doc_id },
          facts.get(i.doc_id) ?? {
            exists: true,
            tenant_active: true,
            rules: [],
          },
        );
        return d.decision === "allow";
      });
      return { items: visible, total, request_id: req.id };
    },
  );

  app.get<{ Params: { docId: string } }>(
    "/documents/:docId",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "文档详情：治理字段、版本列表（含扫描裁决与状态机视图）、可见性栅栏摘要",
        params: docIdParam,
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      const { docId } = req.params;
      await requireDocVisible(principal, docId);
      const detail = await getDocument(pool, principal.tenant_id, docId);
      if (!detail) {
        throw new AuthError(404, "not_found", "文档不存在");
      }
      reply.header("cache-control", "no-store");
      return { ...detail, request_id: req.id };
    },
  );

  app.get<{ Params: { docId: string; versionId: string } }>(
    "/documents/:docId/versions/:versionId",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "版本状态视图：当前状态、合法后继状态、扫描信息、血缘与时间窗",
        params: {
          type: "object",
          required: ["docId", "versionId"],
          properties: {
            docId: { type: "string", minLength: 3, maxLength: 255 },
            versionId: { type: "string", minLength: 3, maxLength: 255 },
          },
        },
      },
    },
    async (req) => {
      const principal = req.principal!;
      const { docId, versionId } = req.params;
      await requireDocVisible(principal, docId);
      const version = await getVersion(
        pool,
        principal.tenant_id,
        docId,
        versionId,
      );
      if (!version) {
        throw new AuthError(404, "not_found", "版本不存在");
      }
      return { ...version, request_id: req.id };
    },
  );

  // Step 7 复核反馈：解析内容预览（DocumentIR 文本块，非原始文件回传）。
  // 内容出口门控：PDP（deny/缺失一律 404）+ manifest 版本终审——普通用户仅可预览
  // current/fallback 版本；kb-admin（治理需要）可显式指定任意版本复核解析结果。
  app.get<{
    Params: { docId: string };
    Querystring: { version_id?: string };
  }>(
    "/documents/:docId/preview",
    {
      preHandler: app.authenticate,
      schema: {
        description:
          "解析内容预览：返回该版本 DocumentIR 的文本块（含章节路径/页码/置信度）。默认 manifest 当前版本",
        params: docIdParam,
        querystring: {
          type: "object",
          properties: {
            version_id: { type: "string", minLength: 3, maxLength: 255 },
          },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const principal = req.principal!;
      const { docId } = req.params;
      await requireDocVisible(principal, docId);
      const { rows: mRows } = await pool.query<{
        current_version_id: string | null;
        fallback_version_id: string | null;
        blocked: boolean;
      }>(
        `SELECT current_version_id, fallback_version_id, blocked
           FROM query_visibility_manifest
          WHERE tenant_id = $1 AND doc_id = $2`,
        [principal.tenant_id, docId],
      );
      const manifest = mRows[0];
      const visibleSet = new Set(
        manifest
          ? [manifest.current_version_id, manifest.fallback_version_id].filter(
              (v): v is string => Boolean(v),
            )
          : [],
      );
      const isAdmin = principal.roles.includes("kb-admin");
      const versionId =
        req.query.version_id ?? manifest?.current_version_id ?? undefined;
      if (!manifest || manifest.blocked || !versionId) {
        throw new AuthError(404, "not_found", "文档无可预览的已发布版本");
      }
      if (!isAdmin && !visibleSet.has(versionId)) {
        throw new AuthError(
          404,
          "not_found",
          "版本不在当前可见范围内，无法预览",
        );
      }
      const { rows } = await pool.query<{
        original_filename: string | null;
        parser_name: string | null;
        parser_version: string | null;
        quality_status: string | null;
        blocks:
          | {
              block_id: string;
              type: string;
              text: string;
              section_path?: string[] | null;
              page?: number | null;
              confidence?: number;
              provenance?: string;
            }[]
          | null;
      }>(
        `SELECT v.original_filename, v.parser_name, v.parser_version,
                r.quality_status, r.ir->'blocks' AS blocks
           FROM source_version v
           LEFT JOIN LATERAL (
             SELECT quality_status, ir FROM document_ir r2
              WHERE r2.tenant_id = v.tenant_id AND r2.doc_id = v.doc_id
                AND r2.version_id = v.version_id
              ORDER BY r2.created_at DESC, r2.id DESC LIMIT 1
           ) r ON true
          WHERE v.tenant_id = $1 AND v.doc_id = $2 AND v.version_id = $3`,
        [principal.tenant_id, docId, versionId],
      );
      const row = rows[0];
      if (!row || !row.blocks) {
        throw new AuthError(404, "not_found", "该版本尚无解析结果");
      }
      reply.header("cache-control", "no-store");
      return {
        doc_id: docId,
        version_id: versionId,
        is_current: versionId === manifest.current_version_id,
        original_filename: row.original_filename,
        parser: row.parser_name
          ? `${row.parser_name} ${row.parser_version ?? ""}`.trim()
          : null,
        quality_status: row.quality_status,
        blocks: row.blocks,
        request_id: req.id,
      };
    },
  );
};
