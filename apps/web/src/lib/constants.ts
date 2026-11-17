/**
 * 展示层常量（镜像 @kb/contracts 的 DOCUMENT_VERSION_STATUSES 等，仅用于 UI 文案与配色；
 * 权威状态机在 API 侧，前端不做任何状态/权限判断）。
 */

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

export const REFUSAL_LABELS: Record<string, string> = {
  no_evidence: "未找到满足当前权限与时效约束的证据",
  unanswerable: "证据不足以支撑可验证结论",
  generation_unavailable: "生成服务暂不可用（fail closed）",
};

export function statusLabel(s: string): string {
  return STATUS_LABELS[s] ?? s;
}
