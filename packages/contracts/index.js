// @kb/contracts — 跨进程/跨语言共用契约常量（与 schemas/*.json 保持一致，由测试保证）
export const API_VERSION = "0.1.0";
export const API_SERVICE_NAME = "api";

/** DocumentIR schema 大版本 */
export const DOCUMENT_IR_SCHEMA_VERSION = 1;

/** 文档版本状态机（设计 §4.2；与 infra/migrations/003 的 CHECK 一致） */
export const DOCUMENT_VERSION_STATUSES = [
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

/** 任务状态机（与 infra/migrations/007 的 CHECK 一致） */
export const JOB_STATUSES = [
  "pending",
  "running",
  "succeeded",
  "failed",
  "dead",
];

/** 基础设施依赖名（Step 2 起 Keycloak、Step 3 起 ClamAV 也是 API 的硬依赖） */
export const DEPENDENCY_NAMES = [
  "postgres",
  "opensearch",
  "rustfs",
  "keycloak",
  "clamav",
];

/** 隔离扫描裁决（source_version.scan_verdict；unavailable 一律 fail closed） */
export const SCAN_VERDICTS = ["pending", "clean", "infected", "unavailable"];
