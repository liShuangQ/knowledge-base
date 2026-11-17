/**
 * Harness 版本与运行摘要（设计 §10.5：prompt/模型/provider/工具/参数进 trace 与评测版本）。
 * 摘要只含 id/名称/计数——不含问题、证据、答案原文（硬规则 8）。
 */
import type { AgentLoopResult } from "../runtime/agentLoop.js";
import type { ProviderProfile } from "../model/providerProfile.js";

export const AGENT_HARNESS_VERSION = "0.1.0";

export interface HarnessRunSummary {
  harness_version: string;
  provider: string;
  model: string;
  tools: string[];
  outcome: AgentLoopResult["outcome"];
  stop_reason: AgentLoopResult["stopReason"];
  rounds: number;
  model_calls: number;
  tool_calls: number;
  denied_tool_calls: number;
  evidence_count: number;
  usage: { inputTokens: number; outputTokens: number };
  cost_estimate_usd: number;
}

export function summarizeRun(
  result: AgentLoopResult,
  profile: ProviderProfile,
  tools: string[],
): HarnessRunSummary {
  return {
    harness_version: AGENT_HARNESS_VERSION,
    provider: profile.provider,
    model: profile.model,
    tools,
    outcome: result.outcome,
    stop_reason: result.stopReason,
    rounds: result.budget.rounds,
    model_calls: result.budget.model_calls,
    tool_calls: result.budget.tool_calls,
    denied_tool_calls: result.budget.denied_tool_calls,
    evidence_count: result.ledger.evidence_ids.length,
    usage: result.budget.usage,
    cost_estimate_usd: result.budget.cost_estimate_usd,
  };
}
