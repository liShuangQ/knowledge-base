/**
 * 展示层常量（镜像 @kb/contracts 的 DOCUMENT_VERSION_STATUSES 等，仅用于 UI 文案与配色；
 * 权威状态机在 API 侧，前端不做任何状态/权限判断）。
 */
import type { RetrievalStrategyKey } from "./types";

export const RETRIEVAL_STRATEGY_LABELS: Record<RetrievalStrategyKey, string> = {
  auto: "自动（混合）",
  keyword: "关键词",
  semantic: "语义",
};

export const STATUS_LABELS: Record<string, string> = {
  uploaded: "已上传",
  quarantined: "隔离中",
  scanning: "病毒扫描",
  rejected: "已拒收",
  parsing: "解析中",
  quality_review: "质量复核",
  quality_checked: "质检通过",
  indexing: "索引中",
  published: "已发布",
  superseded: "已被取代",
  blocked: "已阻断",
  tombstoned: "已删除",
  failed: "失败",
};

/** 主链路进度（状态机可视化主轴）；分叉/终态以徽标呈现 */
export const STATUS_MAIN_PATH = [
  "uploaded",
  "quarantined",
  "scanning",
  "parsing",
  "quality_checked",
  "indexing",
  "published",
] as const;

export const TERMINAL_STATUSES = [
  "rejected",
  "superseded",
  "tombstoned",
] as const;

export const STATUS_TONES: Record<string, string> = {
  uploaded: "muted",
  quarantined: "warn",
  scanning: "info",
  rejected: "danger",
  parsing: "info",
  quality_review: "warn",
  quality_checked: "info",
  indexing: "info",
  published: "ok",
  superseded: "muted",
  blocked: "danger",
  tombstoned: "danger",
  failed: "danger",
};

export const SCAN_VERDICT_LABELS: Record<string, string> = {
  pending: "待扫描",
  clean: "干净",
  infected: "检出威胁",
  unavailable: "扫描不可用",
};

export const AUTHORITY_LABELS: Record<string, string> = {
  normal: "普通",
  official: "正式",
  authoritative: "权威",
};

export const FEEDBACK_TYPE_LABELS: Record<string, string> = {
  helpful: "有帮助",
  not_helpful: "没帮助",
  outdated: "答案过时",
};

export const INVALIDATED_REASON_LABELS: Record<string, string> = {
  evidence_missing: "证据已移除",
  document_missing: "文档已缺失",
  document_blocked: "文档已删除/阻断",
  version_retired: "版本已撤销",
  access_revoked: "权限已收回",
};

export const WIKI_PAGE_STATUS_LABELS: Record<string, string> = {
  draft: "草稿（含待审 claim）",
  published: "已发布",
  stale: "来源已更新",
  conflict: "存在冲突",
  deprecated: "已废弃",
};

export const WIKI_CLAIM_STATE_LABELS: Record<string, string> = {
  draft: "待审核",
  active: "生效",
  stale: "已过期",
  conflict: "冲突中",
  deprecated: "已废弃",
};

export const WIKI_INVALID_REASON_LABELS: Record<string, string> = {
  source_version_superseded: "来源发布了新版本",
  source_deleted: "来源文档已删除",
  source_retired: "来源版本已撤销",
  conflicting_sources: "多来源数值冲突",
  review_rejected: "人工审核驳回",
};

export function wikiInvalidReasonLabel(reason: string | null): string {
  if (!reason) return "—";
  const prefix = reason.split(":")[0] ?? reason;
  return (
    WIKI_INVALID_REASON_LABELS[prefix] ??
    WIKI_INVALID_REASON_LABELS[reason] ??
    reason
  );
}

export const REFUSAL_LABELS: Record<string, string> = {
  no_evidence: "未找到满足当前权限与时效约束的证据",
  unanswerable: "证据不足以支撑可验证结论",
  generation_unavailable: "生成服务暂不可用（fail closed）",
};

export function statusLabel(s: string): string {
  return STATUS_LABELS[s] ?? s;
}
