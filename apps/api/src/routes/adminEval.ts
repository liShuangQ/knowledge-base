/**
 * 评测中心 API（产品化，全部 kb-admin + 租户绑定）：
 * - 用例集：列表（含内置集自动就位）/详情/创建/编辑/删除（内置集只读）
 * - 运行：触发（mock 默认 / real 需真实 provider env）、列表、详情
 * - 能力：real 模式可用性（前端据此禁用选项，不冒充）
 * 权限纪律：每条路由挂 authenticate+requireAdmin；所有数据访问以
 * principal.tenant_id 过滤（租户绑定），跨租户资源一律 404（不解释存在性）。
 * 红线：运行明细不回模型回答与证据原文（落库时已裁剪）。
 * 错误协议：复用根错误处理器——EvalAdminError 自带 statusCode；
 * 逐行校验错误走 validation → details 通道（telemetry 同款约定）。
 */
import type { FastifyPluginAsync } from "fastify";
import type { Pool } from "pg";
import {
  createCaseSet,
  deleteCaseSet,
  getCaseSet,
  getRun,
  listCaseSets,
  listRuns,
  realProviderConfigured,
  startRun,
  updateCaseSet,
} from "../services/evalAdminService.js";

export interface AdminEvalRoutesOptions {
  pool: Pool;
}

const caseSetBodySchema = {
  type: "object",
  required: ["name", "cases_jsonl"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 128 },
    description: { type: "string", maxLength: 2000 },
    cases_jsonl: { type: "string", minLength: 1, maxLength: 1_000_000 },
  },
  additionalProperties: false,
} as const;

const caseSetUpdateSchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 128 },
    description: { type: "string", maxLength: 2000 },
    cases_jsonl: { type: "string", minLength: 1, maxLength: 1_000_000 },
  },
  additionalProperties: false,
} as const;

const startRunSchema = {
  type: "object",
  required: ["case_set_id", "provider"],
  properties: {
    case_set_id: { type: "string", minLength: 1, maxLength: 128 },
    provider: { type: "string", enum: ["mock", "real"] },
    use_rerank: { type: "boolean" },
    limit: { type: "integer", minimum: 0, maximum: 1000 },
  },
  additionalProperties: false,
} as const;

export const adminEvalRoutes: FastifyPluginAsync<
  AdminEvalRoutesOptions
> = async (app, opts) => {
  const { pool } = opts;
  const guard = { preHandler: [app.authenticate, app.requireAdmin] };

  app.get(
    "/admin/eval/capabilities",
    { ...guard, schema: { hide: true } },
    async () => ({ realProviderAvailable: realProviderConfigured() }),
  );

  app.get("/admin/eval/case-sets", guard, async (req) => {
    const principal = req.principal!;
    const items = await listCaseSets(pool, principal.tenant_id);
    return {
      items: items.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        source: s.source,
        case_count: s.cases.length,
        cases_sha256: s.cases_sha256,
        created_by: s.created_by,
        created_at: s.created_at,
        updated_at: s.updated_at,
      })),
    };
  });

  app.get<{ Params: { id: string } }>(
    "/admin/eval/case-sets/:id",
    guard,
    async (req, reply) => {
      const principal = req.principal!;
      const set = await getCaseSet(pool, principal.tenant_id, req.params.id);
      return reply.send(set);
    },
  );

  app.post<{
    Body: { name: string; description?: string; cases_jsonl: string };
  }>(
    "/admin/eval/case-sets",
    { ...guard, schema: { body: caseSetBodySchema } },
    async (req, reply) => {
      const principal = req.principal!;
      const { row, warnings } = await createCaseSet(
        pool,
        principal.tenant_id,
        principal.principal_id,
        req.body,
        { requestId: req.id },
      );
      return reply.code(201).send({
        id: row.id,
        name: row.name,
        warnings,
      });
    },
  );

  app.put<{
    Params: { id: string };
    Body: { name?: string; description?: string; cases_jsonl?: string };
  }>(
    "/admin/eval/case-sets/:id",
    { ...guard, schema: { body: caseSetUpdateSchema } },
    async (req, reply) => {
      const principal = req.principal!;
      const { row, warnings } = await updateCaseSet(
        pool,
        principal.tenant_id,
        req.params.id,
        principal.principal_id,
        req.body,
        { requestId: req.id },
      );
      return reply.send({ id: row.id, name: row.name, warnings });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/admin/eval/case-sets/:id",
    guard,
    async (req) => {
      const principal = req.principal!;
      await deleteCaseSet(
        pool,
        principal.tenant_id,
        req.params.id,
        principal.principal_id,
        { requestId: req.id },
      );
      return { deleted: true };
    },
  );

  app.post<{
    Body: {
      case_set_id: string;
      provider: "mock" | "real";
      use_rerank?: boolean;
      limit?: number;
    };
  }>(
    "/admin/eval/runs",
    { ...guard, schema: { body: startRunSchema } },
    async (req, reply) => {
      const principal = req.principal!;
      const run = await startRun(
        pool,
        principal,
        req.body.case_set_id,
        {
          provider: req.body.provider,
          useRerank: req.body.use_rerank ?? true,
          limit: req.body.limit ?? 0,
        },
        { requestId: req.id },
      );
      return reply.code(202).send({ run_id: run.id, status: run.status });
    },
  );

  app.get<{ Querystring: { limit?: number } }>(
    "/admin/eval/runs",
    guard,
    async (req) => {
      const principal = req.principal!;
      const items = await listRuns(
        pool,
        principal.tenant_id,
        req.query.limit ?? 50,
      );
      return { items };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/admin/eval/runs/:id",
    guard,
    async (req) => {
      const principal = req.principal!;
      return getRun(pool, principal.tenant_id, req.params.id);
    },
  );
};
