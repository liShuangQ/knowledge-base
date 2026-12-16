/**
 * 查询阶段枚举与用户语言标签（P1-9）。
 * - QUERY_STAGES：直接查询（services/queryService.ts QueryStage 契约）
 * - AGENT_STAGES：Agent 深度回答（agent-harness AgentStage + verifying）
 * - 标签是用户语言：不说内部术语（gating→授权校验，不叫"门控"）
 */

export const QUERY_STAGES = [
  "retrieving",
  "gating",
  "reranking",
  "evidence",
  "generating",
  "verifying",
] as const;

export const AGENT_STAGES = [
  "planning",
  "executing",
  "assessing",
  "synthesizing",
  "degraded",
  "verifying",
] as const;

export type QueryStageKind = (typeof QUERY_STAGES)[number];
export type AgentStageKind = (typeof AGENT_STAGES)[number];
export type StageKind = QueryStageKind | AgentStageKind;

export const STAGE_LABELS: Record<StageKind, string> = {
  retrieving: "检索文档",
  gating: "授权校验",
  reranking: "智能排序",
  evidence: "组装证据",
  generating: "生成回答",
  verifying: "逐条验证",
  planning: "规划步骤",
  executing: "多步检索",
  assessing: "评估证据",
  synthesizing: "综合答案",
  degraded: "降级兜底",
};
