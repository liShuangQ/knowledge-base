// @kb/contracts — 类型声明（与 index.js 常量一一对应）
export declare const API_VERSION: string;
export declare const API_SERVICE_NAME: "api";
export declare const DOCUMENT_IR_SCHEMA_VERSION: 1;

export declare const DOCUMENT_VERSION_STATUSES: readonly [
  "uploaded",
  "quarantined",
  "scanning",
  "rejected",
  "parsing",
  "quality_review",
  "quality_checked",
  "indexing",
  "published",
  "superseded",
  "blocked",
  "tombstoned",
  "failed",
];
export type DocumentVersionStatus = (typeof DOCUMENT_VERSION_STATUSES)[number];

export declare const JOB_STATUSES: readonly [
  "pending",
  "running",
  "succeeded",
  "failed",
  "dead",
];
export type JobStatus = (typeof JOB_STATUSES)[number];

export type DependencyName =
  "postgres" | "opensearch" | "rustfs" | "keycloak" | "clamav";
export declare const DEPENDENCY_NAMES: readonly DependencyName[];

/** 隔离扫描裁决（source_version.scan_verdict；unavailable 一律 fail closed） */
export declare const SCAN_VERDICTS: readonly [
  "pending",
  "clean",
  "infected",
  "unavailable",
];
export type ScanVerdict = (typeof SCAN_VERDICTS)[number];

/** 解析管线版本（Step 4；与 kb_worker.pipeline_version 保持一致，pytest 守卫） */
export declare const PARSE_PIPELINE_VERSION: string;

export interface HealthzResponse {
  status: "ok";
  service: "api";
  version: string;
  request_id: string;
}

export interface DependencyHealth {
  name: DependencyName;
  status: "healthy" | "unhealthy";
  latency_ms?: number;
  /** 未认证出口只回分类码（timeout/connection/http_error/unknown），
   *  原文进服务端日志（N3 加固：不向未认证调用者暴露内部拓扑） */
  error?: string;
}

export interface ReadyzResponse {
  status: "ok" | "degraded";
  request_id: string;
  dependencies: DependencyHealth[];
}

/** 统一错误结构（所有非 2xx 响应） */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    request_id: string;
    details?: unknown;
  };
}
