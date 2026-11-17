/**
 * ScriptedModelProvider：确定性脚本化模型（测试与 mock 模式缺省）。
 * 按「第 N 次调用的响应脚本」顺序返回；脚本耗尽后终局（无工具调用）。
 * - 完全确定性：不依赖真实网络，同脚本同 transcript 行为可复现；
 * - 它只负责「模型会怎么提议」，授权/预算/校验全部由被测的 harness 执行。
 */
import type { ProviderProfile } from "./providerProfile.js";
import { profileFromConfig } from "./providerProfile.js";
import type { ModelGateway } from "./modelGateway.js";
import type {
  ModelCallRequest,
  ModelCallResponse,
  ProtocolToolCall,
} from "./types.js";

export interface ScriptedResponse {
  content?: string | null;
  toolCalls?: { id: string; name: string; arguments: string | object }[];
  finishReason?: ModelCallResponse["finishReason"];
  usage?: { inputTokens: number; outputTokens: number } | null;
  /** 模拟 provider 不回 usage（Budget 必须保守估算而非按零处理） */
  omitUsage?: boolean;
}

function normalizeCalls(
  calls: ScriptedResponse["toolCalls"],
): ProtocolToolCall[] {
  return (calls ?? []).map((c) => ({
    id: c.id,
    type: "function" as const,
    function: {
      name: c.name,
      arguments:
        typeof c.arguments === "string"
          ? c.arguments
          : JSON.stringify(c.arguments),
    },
  }));
}

export class ScriptedModelProvider implements ModelGateway {
  readonly profile: ProviderProfile;
  private calls = 0;
  /** 每次请求收到的 transcript 快照（断言「下一轮可正确复用」用） */
  readonly receivedTranscripts: ModelCallRequest["transcript"][] = [];
  readonly receivedTools: ModelCallRequest["tools"][] = [];

  constructor(
    private readonly script: ScriptedResponse[],
    profile?: ProviderProfile,
  ) {
    this.profile =
      profile ??
      profileFromConfig({
        provider: "scripted-mock",
        model: "scripted-mock-v1",
      });
  }

  /** 已消费的脚本步数 */
  get consumed(): number {
    return this.calls;
  }

  async complete(req: ModelCallRequest): Promise<ModelCallResponse> {
    this.receivedTranscripts.push(req.transcript.map((m) => ({ ...m })));
    this.receivedTools.push(req.tools);
    const step = this.script[this.calls];
    this.calls += 1;
    if (!step) {
      return {
        content: null,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    }
    return {
      content: step.content ?? null,
      toolCalls: normalizeCalls(step.toolCalls),
      finishReason:
        step.finishReason ?? (step.toolCalls?.length ? "tool_calls" : "stop"),
      usage: step.omitUsage
        ? null
        : (step.usage ?? {
            inputTokens: Math.ceil(
              req.transcript.reduce((n, m) => n + JSON.stringify(m).length, 0) /
                4,
            ),
            outputTokens: 16,
          }),
    };
  }
}
