import { randomUUID } from "node:crypto";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import swagger from "@fastify/swagger";
import multipart from "@fastify/multipart";
import { API_VERSION } from "@kb/contracts";
import { PgPolicyStore } from "@kb/policy";
import { closePool, getPool } from "./lib/db.js";
import { loadEnvFile } from "./lib/env.js";
import { keycloakConfigFromEnv, type KeycloakConfig } from "./lib/keycloak.js";
import { clamdConfigFromEnv, type ClamdConfig } from "./lib/clamd.js";
import {
  S3ObjectStore,
  objectStoreConfigFromEnv,
  type ObjectStoreConfig,
} from "./lib/objectStore.js";
import { uploadLimitsFromEnv, type UploadLimits } from "./lib/fileGuards.js";
import { secureCacheFromEnv } from "./lib/secureCache.js";
import {
  telemetryConfigFromEnv,
  tracer,
  metrics as tm,
} from "./lib/telemetry.js";
import { runScanJob, recordScanUnavailable } from "./services/scanService.js";
import { findDuePurges, purgeDocument } from "./services/purgeService.js";
import {
  buildIndexServiceDeps,
  handleAclReplaced,
  handleQualityReviewDecided,
  handleVersionParsed,
  runApplyTombstoneJob,
  runIndexVersionJobSafe,
  runRebuildIndexJob,
  runReindexDocAclJob,
} from "./services/indexService.js";
import type { RunnerDeps } from "./services/runner.js";
import { registerAuth } from "./plugins/auth.js";
import { healthRoutes, type Checkers } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { notificationRoutes } from "./routes/notification.js";
import { adminRoutes } from "./routes/admin.js";
import { adminIdentityRoutes } from "./routes/adminIdentity.js";
import { spaceRoutes } from "./routes/spaces.js";
import {
  identityChannelFromEnv,
  type IdentityChannel,
  type KeycloakAdminClient,
} from "./lib/keycloakAdmin.js";
import { accessRoutes } from "./routes/access.js";
import { documentsRoutes } from "./routes/documents.js";
import { recycleRoutes } from "./routes/recycle.js";
import { governanceRoutes } from "./routes/governance.js";
import { queryRoutes } from "./routes/query.js";
import { agentRoutes } from "./routes/agent.js";
import { feedbackRoutes } from "./routes/feedback.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { metricsRoutes } from "./routes/metrics.js";
import { qualityRoutes } from "./routes/quality.js";
import { wikiRoutes } from "./routes/wiki.js";
import { adminEvalRoutes } from "./routes/adminEval.js";
import {
  buildWikiCompilerFromEnv,
  compileWikiDoc,
  handleAclReplacedForWiki,
  handleDocumentTombstonedForWiki,
  handleVersionPublishedForWiki,
  handleVersionRetiredForWiki,
  invalidateWikiForDoc,
  invalidateWikiForVersion,
  recheckWikiAclForDoc,
  type WikiServiceDeps,
} from "./services/wikiService.js";
import {
  handleQualityReviewRequiredForNotify,
  handleVersionParseFailedForNotify,
  handleVersionPublishedForNotify,
} from "./services/notificationService.js";
import {
  buildRerankerFromEnv,
  type QueryServiceDeps,
} from "./services/queryService.js";
import {
  buildGenerator,
  generationConfigFromEnv,
} from "./services/generationService.js";
import {
  agentBudgetSpecFromEnv,
  buildAgentGatewayFromEnv,
  businessApiFromEnv,
  type AgentServiceDeps,
} from "./services/agentService.js";

export interface BuildAppOptions {
  /** 依赖检查器（测试注入用） */
  checkers?: Checkers;
  /** PDP/ACL 存取层（测试注入用；缺省基于 DATABASE_URL 连接池） */
  store?: PgPolicyStore;
  /** Keycloak 验证配置（测试注入用；缺省读环境变量） */
  keycloak?: KeycloakConfig;
  /** ClamAV/clamd 配置（测试注入用；缺省读环境变量） */
  clamav?: ClamdConfig;
  /** 对象存储（测试注入用；缺省按环境变量构造 RustFS S3 客户端） */
  objectStore?: S3ObjectStore;
  /** 上传限制（测试注入用；缺省读环境变量） */
  limits?: UploadLimits;
  /** 查询链路依赖注入（测试注入生成器/重排器用；缺省按环境变量装配） */
  queryDeps?: Partial<QueryServiceDeps>;
  /** Step 10 Agent 依赖注入（测试注入脚本化网关/预算用；缺省按环境变量装配） */
  agentDeps?: Partial<AgentServiceDeps>;
  /** 产品化 P0-1：身份管理通道（测试注入用；缺省读环境变量；null = 强制关闭，端点 503） */
  identityAdmin?: KeycloakAdminClient | null;
}

function errorCodeFor(status: number): string {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 503) return "service_unavailable";
  if (status >= 500) return "internal_error";
  return "invalid_request";
}

export async function buildApp(
  opts: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env["LOG_LEVEL"] ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie"],
    },
    genReqId: () => randomUUID(),
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Knowledge API",
        version: API_VERSION,
        description:
          "企业级知识库 API（Step 2：健康检查 + 认证/PrincipalContext + ACL/PDP 管理）",
      },
    },
  });

  // 每个响应带 request_id 头，与错误体中的 request_id 一致，便于 trace
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  // Step 12 HTTP 指标：按路由模式（非原始路径，避免查询串进标签）统计
  // 请求数/延迟/错误类。仅计数与耗时，无内容。
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url ?? "unmatched";
    const statusClass = `${Math.floor(reply.statusCode / 100)}xx`;
    tm.httpRequests.inc({ route, status_class: statusClass });
    tm.httpDuration.observe(
      { route, status_class: statusClass },
      reply.elapsedTime / 1000,
    );
  });

  // 错误/404 处理器必须在路由插件注册之前挂载：Fastify 在插件封装上下文构建时
  // 绑定 errorHandler，后挂载对已注册的子插件不生效（Step 2 修复的骨架隐患）
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: {
        code: "not_found",
        message: `路由不存在: ${req.method} ${req.url}`,
        request_id: req.id,
      },
    });
  });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const status =
      typeof err.statusCode === "number" && err.statusCode >= 400
        ? err.statusCode
        : 500;
    const isValidation =
      status === 400 &&
      Array.isArray((err as { validation?: unknown }).validation);
    const code = isValidation ? "invalid_request" : errorCodeFor(status);
    if (status >= 500) {
      req.log.error({ err }, "request failed");
    } else {
      req.log.warn({ err: err.message }, "request rejected");
    }
    reply.status(status).send({
      error: {
        code,
        message: status >= 500 ? "Internal Server Error" : err.message,
        request_id: req.id,
        ...(isValidation
          ? { details: (err as { validation: unknown }).validation }
          : {}),
      },
    });
  });

  // 本地直跑时从仓库根 .env 补环境变量（容器内已注入、且无 .env 文件，为 no-op）
  loadEnvFile();
  await app.register(multipart, {
    // 硬上限在路由内按 UploadLimits 再收紧行为（此处防 multipart 层滥发）
    limits: { files: 1, fields: 10, fieldSize: 4096 },
  });
  const pool = getPool();
  const store = opts.store ?? new PgPolicyStore(pool);
  if (!opts.store) {
    // 使用默认连接池时随 app 关闭；外部注入的 store 由注入方负责生命周期
    app.addHook("onClose", async () => {
      await closePool();
    });
  }
  await registerAuth(app, {
    store,
    keycloak: opts.keycloak ?? keycloakConfigFromEnv(),
  });

  // Step 3 依赖：隔离区对象存储 + ClamAV 扫描 + 任务执行器
  const objectStoreConfig: ObjectStoreConfig = {
    ...objectStoreConfigFromEnv(),
    region: process.env["S3_REGION"] ?? "us-east-1",
  };
  const objectStore = opts.objectStore ?? new S3ObjectStore(objectStoreConfig);
  const clamav = opts.clamav ?? clamdConfigFromEnv();
  const limits = opts.limits ?? uploadLimitsFromEnv();
  const scanDeps = { pool, objectStore, clamav };
  // Step 5：索引任务与事务事件消费（outbox → index_version 等任务 → 索引器）
  const indexDeps = buildIndexServiceDeps(pool);
  // Step 8：安全查询缓存（§6.5 键成分；治理路由与 Wiki 失效共享同一实例）
  const secureCache = secureCacheFromEnv();
  // Step 9：Wiki 编译/失效依赖（编译器按 env 装配；off 模式任务 no-op）
  const wikiCompiler = buildWikiCompilerFromEnv();
  const wikiDeps: WikiServiceDeps = {
    pool,
    os: indexDeps.os,
    store,
    compiler: wikiCompiler.compiler,
    cache: secureCache,
  };
  const wikiEnabled = wikiCompiler.mode !== "off";
  const jobDeps: RunnerDeps = {
    pool,
    handlers: {
      scan_version: (job) => runScanJob(scanDeps, job),
      index_version: (job) => runIndexVersionJobSafe(indexDeps, job),
      apply_tombstone: (job) => runApplyTombstoneJob(indexDeps, job),
      reindex_doc_acl: (job) => runReindexDocAclJob(indexDeps, job),
      rebuild_index: (job) => runRebuildIndexJob(indexDeps, job),
      // 批次4（ADR-0008 §4）：到期清除——时钟投递的 job 扫当期到期登记逐篇物理清除。
      // 单轮上限 50 篇（防过载）；单篇失败不终止整轮（登记仍 deleted，下轮重扫）
      purge_due: async () => {
        const due = await findDuePurges(pool, 50);
        let purged = 0;
        for (const d of due) {
          try {
            const r = await purgeDocument(
              { pool, objectStore },
              {
                tenantId: d.tenant_id,
                docId: d.doc_id,
                actor: "system:purge-scheduler",
                requestId: `purge-due-${Date.now()}`,
                requireRetentionElapsed: true,
              },
            );
            if (r.objects_deleted + r.ledger_rows_cleared > 0) purged++;
          } catch (err) {
            app.log.warn(
              { err, tenant: d.tenant_id, doc: d.doc_id },
              "到期清除单篇失败（下轮重试）",
            );
          }
        }
        if (purged > 0) {
          app.log.info(`到期清除完成：${purged} 篇`);
        }
      },
      wiki_compile_doc: async (job) => {
        if (!wikiEnabled) return; // WIKI_COMPILER_MODE=off：显式关闭，不编译
        const p = (job.payload ?? {}) as Record<string, string | undefined>;
        if (!p["tenant_id"] || !p["doc_id"] || !p["version_id"]) {
          throw new Error("wiki_compile_doc payload 缺少定位字段");
        }
        await compileWikiDoc(wikiDeps, {
          tenantId: p["tenant_id"],
          docId: p["doc_id"],
          versionId: p["version_id"],
        });
      },
      wiki_invalidate_doc: async (job) => {
        const p = (job.payload ?? {}) as Record<string, string | undefined>;
        if (!p["tenant_id"] || !p["doc_id"]) {
          throw new Error("wiki_invalidate_doc payload 缺少定位字段");
        }
        await invalidateWikiForDoc(wikiDeps, {
          tenantId: p["tenant_id"],
          docId: p["doc_id"],
          reason: p["reason"] ?? "document_deleted",
        });
      },
      wiki_invalidate_version: async (job) => {
        const p = (job.payload ?? {}) as Record<string, string | undefined>;
        if (!p["tenant_id"] || !p["doc_id"] || !p["version_id"]) {
          throw new Error("wiki_invalidate_version payload 缺少定位字段");
        }
        await invalidateWikiForVersion(wikiDeps, {
          tenantId: p["tenant_id"],
          docId: p["doc_id"],
          versionId: p["version_id"],
          reason: p["reason"] ?? "version_retired",
        });
      },
      wiki_recheck_acl: async (job) => {
        const p = (job.payload ?? {}) as Record<string, string | undefined>;
        if (!p["tenant_id"] || !p["doc_id"]) {
          throw new Error("wiki_recheck_acl payload 缺少定位字段");
        }
        await recheckWikiAclForDoc(wikiDeps, {
          tenantId: p["tenant_id"],
          docId: p["doc_id"],
        });
      },
    },
    outboxHandlers: {
      "version.parsed": (event) => handleVersionParsed(indexDeps, event),
      "version.quality_review_decided": (event) =>
        handleQualityReviewDecided(indexDeps, event),
      // acl.replaced：raw 索引 token 重算 + wiki claim token 重算（同一事件双消费）
      "acl.replaced": async (event) => {
        await handleAclReplaced(indexDeps, event);
        await handleAclReplacedForWiki(wikiDeps, event);
      },
      // Step 9：DocumentPublished → 异步编译（§8.2）+ P0-5 通知（上传者定向）
      "version.published": async (event) => {
        await handleVersionPublishedForWiki(wikiDeps, event);
        await handleVersionPublishedForNotify(pool, event).catch(
          () => undefined,
        );
      },
      // 删除/撤版 → Wiki 立即失效（priority=1，先于普通摄入）
      "document.tombstoned": (event) =>
        handleDocumentTombstonedForWiki(wikiDeps, event),
      "version.retired": (event) =>
        handleVersionRetiredForWiki(wikiDeps, event),
      // P0-5 通知中心（事件 → 站内通知；失败不阻塞既有消费链）
      "version.quality_review_required": (event) =>
        handleQualityReviewRequiredForNotify(pool, event).catch(
          () => undefined,
        ),
      "version.parse_failed": (event) =>
        handleVersionParseFailedForNotify(pool, event).catch(() => undefined),
    },
    onClamdUnavailable: async (job, err) => {
      const p = (job.payload ?? {}) as Record<string, string | undefined>;
      if (p["tenant_id"] && p["doc_id"] && p["version_id"]) {
        await recordScanUnavailable(scanDeps, {
          tenant_id: p["tenant_id"],
          doc_id: p["doc_id"],
          version_id: p["version_id"],
          detail: err.message,
        });
      }
    },
  };
  app.decorate("jobDeps", jobDeps);

  await app.register(healthRoutes, { prefix: "/", checkers: opts.checkers });
  await app.register(meRoutes);
  // 产品化 P0-5：站内通知（收件箱/未读数/已读）
  await app.register(notificationRoutes, { pool });
  await app.register(accessRoutes, { store, pool });
  await app.register(documentsRoutes, {
    store,
    pool,
    os: indexDeps.os,
    objectStore,
    clamav,
    limits,
  });
  // 产品化 P0-3 / ADR-0008：回收站（kb-admin）；恢复要读原文件，装配与 documents 同一个对象存储客户端
  await app.register(recycleRoutes, { pool, objectStore });
  // Step 8：安全查询缓存已在上方构造（治理/Wiki/查询共享同一实例做租户级失效）
  await app.register(governanceRoutes, {
    store,
    pool,
    indexDeps,
    cache: secureCache,
  });
  // 产品化 P0-1（ADR-0007 §8）：管理端 ACL 写入与文档级入口共用统一路径，同样需要缓存实例
  await app.register(adminRoutes, { store, pool, cache: secureCache });
  // 产品化 P0-1（ADR-0006）：身份与组管理。通道未配置/出网被拒时整体 503，不影响其它链路
  const identityChannel: IdentityChannel =
    opts.identityAdmin === undefined
      ? identityChannelFromEnv()
      : opts.identityAdmin === null
        ? { error: "身份管理通道被显式关闭（测试注入）" }
        : { client: opts.identityAdmin };
  if (identityChannel.error) {
    app.log.warn(
      `身份管理通道不可用：${identityChannel.error}（身份管理端点将返回 503）`,
    );
  }
  await app.register(adminIdentityRoutes, {
    store,
    pool,
    admin: identityChannel.client ?? null,
  });
  // 产品化 P0-2（ADR-0007）：空间与空间级授权；规则变更时与治理路由共用同一个缓存实例做失效
  await app.register(spaceRoutes, { store, pool, cache: secureCache });
  // Step 6：混合检索/重排/证据与引用（生成缺省确定性 mock；真实 provider 经 env 接入）
  const reranker = buildRerankerFromEnv();
  const queryDeps: QueryServiceDeps = {
    pool,
    search: { pool, os: indexDeps.os, embedder: indexDeps.embedder },
    store,
    generator: buildGenerator(generationConfigFromEnv()),
    reranker,
    cache: secureCache,
    tracer,
    // Step 9：Wiki claim 召回 + 回查 raw（off 模式不接入，查询行为与 Step 8 一致）
    ...(wikiEnabled ? { wiki: wikiDeps } : {}),
    ...opts.queryDeps,
  };
  await app.register(queryRoutes, { deps: queryDeps });
  // Step 10：有界 Agentic RAG（mock 网关缺省；真实 provider 经 AGENT_* env 装配）
  const agentDeps: AgentServiceDeps = {
    pool,
    search: { pool, os: indexDeps.os, embedder: indexDeps.embedder },
    store,
    gateway: buildAgentGatewayFromEnv(),
    reranker,
    tracer,
    budgetSpec: agentBudgetSpecFromEnv(),
    businessApi: businessApiFromEnv(),
    ...(wikiEnabled ? { wiki: wikiDeps } : {}),
    ...opts.agentDeps,
  };
  await app.register(agentRoutes, { deps: agentDeps });
  // Step 7：用户反馈（POST /feedback）与管理端待审核队列（级联失效读取时复核）
  await app.register(feedbackRoutes, { store, pool });
  // Step 9：Wiki 派生知识层（用户投影 + 管理审核/失效/血缘）
  await app.register(wikiRoutes, { deps: wikiDeps, store });
  // 产品化：评测中心（管理员用例集/运行/记录；子进程执行，见 evalAdminService）
  await app.register(adminEvalRoutes, { pool });
  await app.register(metricsRoutes, { pool });
  await app.register(qualityRoutes, { pool });
  // Step 12：可观测出口（/metrics + 管理端 trace/看板；脱敏由构造保证）
  await app.register(telemetryRoutes, {
    metricsToken: telemetryConfigFromEnv().metricsToken,
  });

  // Step 8：调试出口门控——OpenAPI 蓝图默认关闭（fail closed），
  // 显式 ENABLE_OPENAPI=1（本地/开发 compose）才暴露，避免生产面泄露路由拓扑
  app.get("/openapi.json", { schema: { hide: true } }, async (req, reply) => {
    if (process.env["ENABLE_OPENAPI"] !== "1") {
      return reply.status(404).send({
        error: {
          code: "not_found",
          message: `路由不存在: ${req.method} ${req.url}`,
          request_id: req.id,
        },
      });
    }
    return app.swagger();
  });

  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Step 3 任务执行器依赖（server.ts 启动周期执行；测试直接调 runJobBatch） */
    jobDeps: RunnerDeps;
  }
}
