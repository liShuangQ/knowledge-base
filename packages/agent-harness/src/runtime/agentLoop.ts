/**
 * AgentLoop（设计 §9.2 状态机 + §10.4 工具循环自管）。
 * 顺序固定：reserve → model.complete → settle → transcript.appendAssistant →
 * （无工具提议 → 终局）→ 逐 call：[per-round 上限 → reserve → 授权管道 →
 * transcript.appendToolResult → ledger → settle] → assess（无新增证据停止）。
 * 任何 BudgetStop / 模型不可用 / 取消都进入 finalizeOrDegrade——用预留的
 * 一次有界终局预算收尾，或返回确定性降级（finalContent=null，由调用方
 * 基于账本渲染部分答案/拒答）。不允许先超额执行再抛错（§10.4）。
 * 模型只能「提议」工具调用；是否执行由本执行器决定。
 */
import type { ModelGateway } from "../model/modelGateway.js";
import { ModelTransportError } from "../model/modelGateway.js";
import type { ProtocolToolCall } from "../model/types.js";
import type { Budget } from "./budget.js";
import {
  BudgetStop,
  type BudgetReport,
  type BudgetStopReason,
} from "./budget.js";
import type { EvidenceLedger } from "./ledger.js";
import { type LedgerSnapshot } from "./ledger.js";
import type { ProtocolTranscript } from "./transcript.js";
import type { ProtocolMessage } from "../model/types.js";
import { executeToolCall, type ToolPolicy } from "../tools/policy.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { ToolExecutionContext } from "../tools/tool.js";

export type AgentStage =
  "planning" | "executing" | "assessing" | "synthesizing" | "degraded";

export type AgentStopReason =
  BudgetStopReason | "completed" | "model_unavailable";

export interface AgentLoopDeps {
  gateway: ModelGateway;
  registry: ToolRegistry;
  policy: ToolPolicy;
  budget: Budget;
  ledger: EvidenceLedger;
  transcript: ProtocolTranscript;
  principal: ToolExecutionContext["principal"];
  /** 每次模型调用的输出 token 上限（受 profile.limits 二次收紧） */
  perCallOutputTokens?: number;
  signal?: AbortSignal;
  onProgress?: (stage: AgentStage) => void;
  /** 降级收尾时追加的指令（默认中文：禁止再调用工具） */
  degradePrompt?: string;
  /** sleep 注入（测试 fake timers 用） */
  sleep?: (ms: number) => Promise<void>;
}

export interface AgentLoopResult {
  /** 模型终局正文；null = 确定性降级（无模型输出可用） */
  finalContent: string | null;
  outcome: "final" | "degraded";
  stopReason: AgentStopReason;
  budget: BudgetReport;
  ledger: LedgerSnapshot;
  transcript: readonly ProtocolMessage[];
}

/**
 * 模型调用统一包裹：任何非 ModelTransportError 的抛出（自定义 gateway 的
 * 原生异常等）统一归类为不可重试传输错误——循环层只面对
 * BudgetStop / ModelTransportError / 取消 三类受控失败。
 */
async function callModel(
  gateway: ModelGateway,
  req: Parameters<ModelGateway["complete"]>[0],
): Promise<
  ReturnType<ModelGateway["complete"]> extends Promise<infer R> ? R : never
> {
  try {
    return await gateway.complete(req);
  } catch (err) {
    if (err instanceof ModelTransportError) throw err;
    if (err instanceof Error && err.name === "AbortError") throw err;
    throw new ModelTransportError(
      `gateway 异常: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`,
      false,
    );
  }
}

const DEFAULT_DEGRADE_PROMPT =
  "预算已耗尽。不要再调用任何工具。请只基于以上已获取的工具结果，" +
  '输出最终答案的严格 JSON：{"claims":[{"text":"...","evidence_ids":["ev:..."]}],"gaps":["..."]}；' +
  "证据不足时 claims 留空并在 gaps 说明缺口。";

export async function runAgentLoop(
  deps: AgentLoopDeps,
): Promise<AgentLoopResult> {
  const { gateway, registry, policy, budget, ledger, transcript, principal } =
    deps;
  const perCall = Math.min(
    deps.perCallOutputTokens ?? gateway.profile.limits.maxOutputTokens,
    gateway.profile.limits.maxOutputTokens,
  );
  const signal = deps.signal;
  if (signal) budget.attachSignal(signal);
  const progress = deps.onProgress ?? (() => undefined);
  let stop: AgentStopReason | null = null;

  try {
    while (true) {
      progress("planning");
      budget.reserveModelCall(perCall);
      const declarations = await registry.declarations(principal);
      const response = await callModel(gateway, {
        transcript: transcript.messages_(),
        tools: declarations,
        maxOutputTokens: perCall,
        signal,
      });
      transcript.appendAssistant(response.content, response.toolCalls);
      budget.settleModelUsage(
        perCall,
        response.usage,
        transcript.approxChars() + JSON.stringify(declarations),
        response.content ?? "",
      );

      if (response.toolCalls.length === 0) {
        // 无工具提议 → 终局（length 截断的正文不可信，转降级收尾）
        if (response.finishReason === "length") {
          return await finalizeOrDegrade(deps, perCall, "token_limit");
        }
        progress("synthesizing");
        ledger.setStopReason("completed");
        return {
          finalContent: response.content,
          outcome: "final",
          stopReason: "completed",
          budget: budget.report(),
          ledger: ledger.snapshot(budget.report()),
          transcript: transcript.messages_(),
        };
      }

      // ---- 工具轮：单响应重复 call_id 去重（保留首个；重复者不进协议）----
      progress("executing");
      const seenIds = new Set<string>();
      const uniqueCalls: ProtocolToolCall[] = [];
      let droppedDuplicates = 0;
      for (const c of response.toolCalls) {
        if (seenIds.has(c.id)) {
          droppedDuplicates += 1;
          continue;
        }
        seenIds.add(c.id);
        uniqueCalls.push(c);
      }
      if (droppedDuplicates > 0) {
        ledger.recordToolCall({
          tool: "(duplicate)",
          status: "denied",
          new_evidence: 0,
          reason: "duplicate_tool_call_id",
        });
        budget.countDeniedToolCall();
      }

      let executedThisRound = 0;
      let newEvidenceThisRound = 0;
      let loopDetected = false;

      for (const call of uniqueCalls) {
        // 单轮工具提议上限：超出部分不执行，回写结构化拒绝（协议完整性）
        if (executedThisRound >= budget.spec.maxToolCallsPerRound) {
          transcript.appendToolResult(call.id, {
            ok: false,
            error: "per_round_limit",
            message: "本轮工具调用数已达上限，该提议未执行。",
          });
          ledger.recordToolCall({
            tool: call.function.name,
            status: "denied",
            new_evidence: 0,
            reason: "per_round_limit",
          });
          budget.countDeniedToolCall();
          continue;
        }

        budget.reserveToolCall();
        executedThisRound += 1;
        const result = await executeToolCall({ registry, policy }, call, {
          principal,
          signal,
          deadline: budget.deadlineAt(),
        });
        transcript.appendToolResult(call.id, result);

        let loopKey = "";
        try {
          loopKey = JSON.stringify(JSON.parse(call.function.arguments || "{}"));
        } catch {
          loopKey = call.function.arguments;
        }

        if (result.ok) {
          const fresh = ledger.appendEvidence(result.evidence ?? []);
          newEvidenceThisRound += fresh.length;
          ledger.recordToolCall({
            tool: call.function.name,
            status: "succeeded",
            new_evidence: fresh.length,
          });
          budget.settleToolCall();
          if (budget.recordAndDetectLoop(call.function.name, loopKey)) {
            loopDetected = true;
          }
        } else {
          budget.settleToolCall();
          budget.countDeniedToolCall();
          ledger.recordToolCall({
            tool: call.function.name,
            status: "denied",
            new_evidence: 0,
            reason: result.error,
          });
        }
      }

      // ---- assess：循环 / 无新增证据 / 存活检查 ----
      progress("assessing");
      if (loopDetected) {
        return await finalizeOrDegrade(deps, perCall, "loop_detected");
      }
      if (budget.noteRoundEvidence(newEvidenceThisRound)) {
        return await finalizeOrDegrade(deps, perCall, "no_new_evidence");
      }
      budget.checkAlive();
    }
  } catch (stopErr) {
    if (stopErr instanceof BudgetStop) {
      stop = stopErr.reason;
    } else if (stopErr instanceof ModelTransportError) {
      stop = "model_unavailable";
    } else if (
      stopErr instanceof Error &&
      (stopErr.name === "AbortError" || stopErr.name === "Error") &&
      signal?.aborted
    ) {
      stop = "cancelled";
    } else {
      throw stopErr;
    }
    return await finalizeOrDegrade(deps, perCall, stop);
  }
}

/**
 * finalizeOrDegrade（设计 §10.4）：预算耗尽不允许「先超额再抛错」。
 * 1) 消费预留的终局预算，追加「禁止再调工具」指令，让模型基于已有工具
 *    结果收尾（一次有界调用）；2) 预算/模型不可用 → 确定性降级
 *    （finalContent=null），由调用方基于账本渲染部分答案/拒答。
 */
export async function finalizeOrDegrade(
  deps: AgentLoopDeps,
  perCallOutputTokens: number,
  stopReason: AgentStopReason,
): Promise<AgentLoopResult> {
  const { gateway, budget, ledger, transcript, signal } = deps;
  const progress = deps.onProgress ?? (() => undefined);
  progress("degraded");
  ledger.setStopReason(stopReason);
  try {
    budget.consumeFinalReserve(perCallOutputTokens);
    transcript.appendUser(deps.degradePrompt ?? DEFAULT_DEGRADE_PROMPT);
    const response = await callModel(gateway, {
      transcript: transcript.messages_(),
      tools: [], // 终局不允许再提议工具
      maxOutputTokens: perCallOutputTokens,
      signal,
    });
    budget.settleModelUsage(
      perCallOutputTokens,
      response.usage,
      String(transcript.approxChars()),
      response.content ?? "",
    );
    // 降级路径不信任工具调用提议：即使模型仍提议工具也忽略（tools=[] 已禁）
    const report = budget.report();
    return {
      finalContent: response.content,
      outcome: "degraded",
      stopReason,
      budget: report,
      ledger: ledger.snapshot(report),
      transcript: transcript.messages_(),
    };
  } catch {
    // 终局预算不可用或模型不可达 → 确定性降级（无模型输出）
    const report = budget.report();
    return {
      finalContent: null,
      outcome: "degraded",
      stopReason,
      budget: report,
      ledger: ledger.snapshot(report),
      transcript: transcript.messages_(),
    };
  }
}
