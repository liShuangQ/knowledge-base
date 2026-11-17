/**
 * EvidenceLedger（设计 §9.4）：Agent 的企业证据状态（与协议 transcript 分离）。
 * 只记录 evidence_id / 工具摘要 / 计数 / 缺口——内容正文留在工具结果里随
 * transcript 流转，不复制进账本（硬规则 8：内容不进日志/trace/账本转储）。
 * 职责：
 * - 证据去重（同 evidence_id 只记一次；新增计数喂给「连续两轮无新增」停止条件）；
 * - 工具调用摘要（succeeded / denied / failed + new_evidence 计数）；
 * - 终局状态快照（§9.4 的 state 结构）。
 */
import type { BudgetReport } from "./budget.js";

export interface LedgerEvidence {
  evidence_id: string;
  /** 证据来源工具（search_raw / fetch_evidence / …） */
  source: string;
  doc_id?: string;
  version_id?: string;
}

export interface LedgerToolCall {
  tool: string;
  status: "succeeded" | "denied" | "failed";
  /** 本调用新增证据数（去重后） */
  new_evidence: number;
  /** 拒绝原因码（denied 时）：schema_rejected / policy_denied / unknown_tool / principal_injection / illegal_json */
  reason?: string;
}

export interface LedgerSnapshot {
  run_id: string;
  evidence_ids: string[];
  evidence: LedgerEvidence[];
  tool_calls: LedgerToolCall[];
  gaps: string[];
  budget: BudgetReport;
  stop_reason: string | null;
}

export class EvidenceLedger {
  private readonly evidenceById = new Map<string, LedgerEvidence>();
  private readonly toolCalls: LedgerToolCall[] = [];
  private readonly gaps: string[] = [];
  private stopReason: string | null = null;

  constructor(readonly runId: string) {}

  /**
   * 记录一批证据（去重）。返回**新增**条目（供停止条件计数与终局引用校验）。
   */
  appendEvidence(entries: LedgerEvidence[]): LedgerEvidence[] {
    const fresh: LedgerEvidence[] = [];
    for (const e of entries) {
      if (!e.evidence_id) continue;
      if (this.evidenceById.has(e.evidence_id)) continue;
      this.evidenceById.set(e.evidence_id, e);
      fresh.push(e);
    }
    return fresh;
  }

  has(evidenceId: string): boolean {
    return this.evidenceById.has(evidenceId);
  }

  recordToolCall(call: LedgerToolCall): void {
    this.toolCalls.push(call);
  }

  addGap(gap: string): void {
    if (this.gaps.length < 20) this.gaps.push(gap);
  }

  setStopReason(reason: string): void {
    this.stopReason = reason;
  }

  get evidenceCount(): number {
    return this.evidenceById.size;
  }

  get deniedCount(): number {
    return this.toolCalls.filter((c) => c.status === "denied").length;
  }

  snapshot(budget: BudgetReport): LedgerSnapshot {
    return {
      run_id: this.runId,
      evidence_ids: [...this.evidenceById.keys()],
      evidence: [...this.evidenceById.values()],
      tool_calls: this.toolCalls,
      gaps: this.gaps,
      budget,
      stop_reason: this.stopReason,
    };
  }
}
