import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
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
import { runScanJob, recordScanUnavailable } from "./services/scanService.js";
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
import { adminRoutes } from "./routes/admin.js";
import { accessRoutes } from "./routes/access.js";
import { documentsRoutes } from "./routes/documents.js";
import { governanceRoutes } from "./routes/governance.js";
import { queryRoutes } from "./routes/query.js";
import { feedbackRoutes } from "./routes/feedback.js";
import {
  buildRerankerFromEnv,
  type QueryServiceDeps,
} from "./services/queryService.js";
import {
  buildGenerator,
  generationConfigFromEnv,
} from "./services/generationService.js";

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

  app.setErrorHandler((err, req, reply) => {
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
  const jobDeps: RunnerDeps = {
    pool,
    handlers: {
      scan_version: (job) => runScanJob(scanDeps, job),
      index_version: (job) => runIndexVersionJobSafe(indexDeps, job),
      apply_tombstone: (job) => runApplyTombstoneJob(indexDeps, job),
      reindex_doc_acl: (job) => runReindexDocAclJob(indexDeps, job),
      rebuild_index: (job) => runRebuildIndexJob(indexDeps, job),
    },
    outboxHandlers: {
      "version.parsed": (event) => handleVersionParsed(indexDeps, event),
      "version.quality_review_decided": (event) =>
        handleQualityReviewDecided(indexDeps, event),
      "acl.replaced": (event) => handleAclReplaced(indexDeps, event),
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
  await app.register(accessRoutes, { store, pool });
  await app.register(adminRoutes, { store });
  await app.register(documentsRoutes, {
    store,
    pool,
    objectStore,
    clamav,
    limits,
  });
  // Step 8：安全查询缓存（§6.5 键成分；治理路由共享同一实例做租户级失效）
  const secureCache = secureCacheFromEnv();
  await app.register(governanceRoutes, {
    store,
    pool,
    indexDeps,
    cache: secureCache,
  });
  // Step 6：混合检索/重排/证据与引用（生成缺省确定性 mock；真实 provider 经 env 接入）
  const queryDeps: QueryServiceDeps = {
    pool,
    search: { pool, os: indexDeps.os, embedder: indexDeps.embedder },
    store,
    generator: buildGenerator(generationConfigFromEnv()),
    reranker: buildRerankerFromEnv(),
    cache: secureCache,
    ...opts.queryDeps,
  };
  await app.register(queryRoutes, { deps: queryDeps });
  // Step 7：用户反馈（POST /feedback）与管理端待审核队列（级联失效读取时复核）
  await app.register(feedbackRoutes, { store, pool });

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
