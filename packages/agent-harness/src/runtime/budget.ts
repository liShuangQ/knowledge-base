/**
 * 有界执行预算（设计 §9.3 / §10.4）。
 * 核心不变式：
 * 1. 所有额度在**执行前**检查并预占（reserve），返回后按实际用量结算（settle）；
 *    结算只增不删——即使 provider 不回 usage 也用保守估算，绝不按零处理；
 * 2. 终局预算（finalReserveModelCalls，缺省 1）在循环开始前预留，只有
 *    finalizeOrDegrade 可消费——预算耗尽必须能降级，不允许「先超额再抛错」；
 * 3. 单轮工具提议上限（maxToolCallsPerRound）：模型一次返回再多提议也不超额执行；
 * 4. 循环检测：相同工具 + 相同规范化参数再次出现即判循环；
 * 5. 「连续两轮无新增有效证据」停止条件由 noteRoundEvidence 维护。
 */
import type { TokenUsage } from "../model/types.js";

export type BudgetStopReason =
  | "model_call_limit"
  | "tool_call_limit"
  | "round_limit"
  | "per_round_tool_limit"
  | "token_limit"
  | "cost_limit"
  | "deadline"
  | "loop_detected"
  | "no_new_evidence"
  | "cancelled";

export class BudgetStop extends Error {
  constructor(readonly reason: BudgetStopReason) {
    super(`budget stop: ${reason}`);
  }
}

export interface BudgetSpec {
  maxModelCalls: number;
  maxToolCalls: number;
  /** 检索轮数上限（一轮 = 一次模型调用 + 其工具执行） */
  maxRounds: number;
  /** 单轮可执行工具调用数上限（单次响应的工具提议再多也不超额执行） */
  maxToolCallsPerRound: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  /** 费用上限（美元）；单价按 spec.rates 每 1k token 计 */
  maxCostUsd: number;
  /** 每 1k token 单价（美元）；用于成本上限估算（保守：宁可高估） */
  rates: { inputPer1k: number; outputPer1k: number };
  deadlineMs: number;
  /** 终局预留模型调用数（finalizeOrDegrade 专用；>=1） */
  finalReserveModelCalls: number;
}

export function defaultBudgetSpec(): BudgetSpec {
  // 设计 §9.3 初始实验值：3 轮检索、8-12 次工具调用、秒级 deadline
  return {
    maxModelCalls: 8,
    maxToolCalls: 12,
    maxRounds: 4,
    maxToolCallsPerRound: 3,
    maxInputTokens: 60_000,
    maxOutputTokens: 8_000,
    maxCostUsd: 0.5,
    rates: { inputPer1k: 0.005, outputPer1k: 0.015 },
    deadlineMs: 90_000,
    finalReserveModelCalls: 1,
  };
}

export interface BudgetReport {
  model_calls: number;
  tool_calls: number;
  rounds: number;
  usage: TokenUsage;
  cost_estimate_usd: number;
  denied_tool_calls: number;
  /** 预占中的未结算额度（崩溃安全视图） */
  outstanding_reservations: number;
}

/** 规范化参数：键序无关的稳定序列化（循环检测的键成分） */
export function canonicalToolKey(name: string, args: unknown): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, val]) => val !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, val]) => [k, canon(val)]),
      );
    }
    return v;
  };
  return `${name}|${JSON.stringify(canon(args))}`;
}

export class Budget {
  private modelCalls = 0;
  private toolCalls = 0;
  private rounds = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private deniedToolCalls = 0;
  private reservations = 0;
  private reservedModelCalls = 0;
  private finalReserve: number;
  private readonly startedAt = Date.now();
  private readonly deadline = Date.now();
  private readonly seenCalls = new Map<string, number>();
  private consecutiveNoNewEvidence = 0;
  private externalSignal?: AbortSignal;

  constructor(readonly spec: BudgetSpec) {
    if (spec.finalReserveModelCalls < 1) {
      throw new Error("finalReserveModelCalls 必须 >= 1（终局降级预算）");
    }
    if (
      spec.maxModelCalls <= spec.finalReserveModelCalls ||
      spec.maxToolCalls < 1 ||
      spec.maxRounds < 1
    ) {
      throw new Error(
        "maxModelCalls 必须大于终局预留；maxToolCalls/maxRounds 至少为 1",
      );
    }
    this.finalReserve = spec.finalReserveModelCalls;
    this.deadline = this.startedAt + spec.deadlineMs;
  }

  /** 外部取消信号（用户断连/请求 abort） */
  attachSignal(signal: AbortSignal): void {
    this.externalSignal = signal;
  }

  remainingDeadlineMs(): number {
    return Math.max(0, this.deadline - Date.now());
  }

  /** 距 deadline 的截止时刻（工具执行入参） */
  deadlineAt(): Date {
    return new Date(this.deadline);
  }

  checkAlive(): void {
    if (this.externalSignal?.aborted) throw new BudgetStop("cancelled");
    if (Date.now() > this.deadline) throw new BudgetStop("deadline");
  }

  // ---------------- 模型调用：预占 + 结算 ----------------

  /** 循环内预占一次模型调用（不含终局预留；预占中未结算的也计入上限） */
  reserveModelCall(maxOutputTokens: number): void {
    this.checkAlive();
    if (this.rounds >= this.spec.maxRounds) throw new BudgetStop("round_limit");
    if (
      this.modelCalls + this.reservedModelCalls + this.finalReserve >=
      this.spec.maxModelCalls
    ) {
      throw new BudgetStop("model_call_limit");
    }
    if (this.inputTokens >= this.spec.maxInputTokens) {
      throw new BudgetStop("token_limit");
    }
    if (this.costEstimate() >= this.spec.maxCostUsd) {
      throw new BudgetStop("cost_limit");
    }
    // 输出 token 预占按本请求上限（保守）；结算时回填实际值
    if (this.outputTokens + maxOutputTokens > this.spec.maxOutputTokens) {
      throw new BudgetStop("token_limit");
    }
    this.reservations += 1;
    this.reservedModelCalls += 1;
  }

  /**
   * 结算模型用量：无 usage 时保守估算（CJK 按字计、拉丁按词 ×1.3，向上取整），
   * 绝不按零处理（§10.4）。
   */
  settleModelUsage(
    reservedMaxOutputTokens: number,
    usage: TokenUsage | null,
    fallbackInputText: string,
    fallbackOutputText: string,
  ): TokenUsage {
    const actual = usage ?? {
      inputTokens: estimateTokens(fallbackInputText),
      outputTokens: Math.max(
        estimateTokens(fallbackOutputText),
        Math.ceil(reservedMaxOutputTokens / 8),
      ),
    };
    this.inputTokens += actual.inputTokens;
    this.outputTokens += actual.outputTokens;
    this.reservations = Math.max(0, this.reservations - 1);
    this.reservedModelCalls = Math.max(0, this.reservedModelCalls - 1);
    this.modelCalls += 1;
    this.rounds += 1;
    if (this.inputTokens > this.spec.maxInputTokens) {
      // 已发生超额：记账后由下一轮 reserve 拦截（本轮结果不丢弃）
    }
    return actual;
  }

  /** 终局预留调用（finalizeOrDegrade 专用） */
  consumeFinalReserve(maxOutputTokens: number): void {
    this.checkAlive();
    if (this.finalReserve <= 0) throw new BudgetStop("model_call_limit");
    if (this.outputTokens + maxOutputTokens > this.spec.maxOutputTokens) {
      throw new BudgetStop("token_limit");
    }
    this.finalReserve -= 1;
    this.reservations += 1;
  }

  // ---------------- 工具调用：预占 + 结算 ----------------

  canReserveToolCall(): boolean {
    return this.toolCalls < this.spec.maxToolCalls;
  }

  reserveToolCall(): void {
    this.checkAlive();
    if (!this.canReserveToolCall()) throw new BudgetStop("tool_call_limit");
    this.reservations += 1;
  }

  settleToolCall(): void {
    this.toolCalls += 1;
    this.reservations = Math.max(0, this.reservations - 1);
  }

  countDeniedToolCall(): void {
    this.deniedToolCalls += 1;
  }

  // ---------------- 循环检测 / 停止条件 ----------------

  /** 记录一次（工具, 规范化参数）执行；再次出现即返回 true（loop_detected） */
  recordAndDetectLoop(name: string, args: unknown): boolean {
    const key = canonicalToolKey(name, args);
    const seen = this.seenCalls.get(key) ?? 0;
    this.seenCalls.set(key, seen + 1);
    return seen >= 1; // 第二次出现即循环
  }

  /** 本轮新增有效证据数；连续 2 轮为 0 → true（no_new_evidence 停止条件） */
  noteRoundEvidence(newEvidenceCount: number): boolean {
    if (newEvidenceCount > 0) {
      this.consecutiveNoNewEvidence = 0;
      return false;
    }
    this.consecutiveNoNewEvidence += 1;
    return this.consecutiveNoNewEvidence >= 2;
  }

  costEstimate(): number {
    return (
      (this.inputTokens / 1000) * this.spec.rates.inputPer1k +
      (this.outputTokens / 1000) * this.spec.rates.outputPer1k
    );
  }

  report(): BudgetReport {
    return {
      model_calls: this.modelCalls,
      tool_calls: this.toolCalls,
      rounds: this.rounds,
      usage: { inputTokens: this.inputTokens, outputTokens: this.outputTokens },
      cost_estimate_usd: Number(this.costEstimate().toFixed(6)),
      denied_tool_calls: this.deniedToolCalls,
      outstanding_reservations: this.reservations,
    };
  }
}

/** 保守 token 估算：CJK 每字 1 token；拉丁词 ×1.3 向上取整（宁可高估） */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk += 1;
    else if (/[A-Za-z0-9]/.test(ch)) latin += 1;
  }
  const latinWords = (text.match(/[A-Za-z0-9]+/g) ?? []).length;
  return cjk + Math.ceil(Math.max(latin * 1.3, latinWords * 1.3));
}
