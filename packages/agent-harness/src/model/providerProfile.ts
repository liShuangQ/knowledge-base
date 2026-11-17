/**
 * ProviderProfile（设计 §10.3）：部署配置声明 + 启动期校验。
 * 能力由配置声明、由契约测试确认（providers/contract.ts），不在请求中探测。
 * 对不支持 JSON Schema 的 provider，调用方必须走 Zod 校验 + 有限次纠错
 * （本 harness 对工具参数一律 Zod 严格校验，与 provider 能力声明解耦）。
 */

export type ProviderApiKind = "chat_completions" | "responses";

export interface ProviderCapabilities {
  streaming: boolean;
  toolCalling: boolean;
  parallelToolCalls: boolean;
  jsonSchema: boolean;
  vision: boolean;
  usage: boolean;
}

export interface ProviderProfile {
  provider: string;
  baseURL?: string;
  api: ProviderApiKind;
  model: string;
  capabilities: ProviderCapabilities;
  limits: { timeoutMs: number; maxOutputTokens: number };
}

export class ProviderProfileError extends Error {}

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  streaming: false,
  toolCalling: true,
  parallelToolCalls: false,
  jsonSchema: true,
  vision: false,
  usage: true,
};

export function profileFromConfig(cfg: {
  provider: string;
  baseURL?: string;
  api?: string;
  model: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
  capabilities?: Partial<ProviderCapabilities>;
}): ProviderProfile {
  const api: ProviderApiKind =
    cfg.api === "responses" ? "responses" : "chat_completions";
  return {
    provider: cfg.provider,
    baseURL: cfg.baseURL,
    api,
    model: cfg.model,
    capabilities: { ...DEFAULT_CAPABILITIES, ...cfg.capabilities },
    limits: {
      timeoutMs: cfg.timeoutMs ?? 45_000,
      maxOutputTokens: cfg.maxOutputTokens ?? 2_048,
    },
  };
}

/** 启动期/契约测试校验：字段非法即抛错（fail closed，不静默降级） */
export function validateProfile(profile: ProviderProfile): void {
  if (!profile.provider || typeof profile.provider !== "string") {
    throw new ProviderProfileError("provider 标识缺失");
  }
  if (!profile.model || typeof profile.model !== "string") {
    throw new ProviderProfileError("model 名称缺失");
  }
  if (profile.api !== "chat_completions" && profile.api !== "responses") {
    throw new ProviderProfileError(`未知 api 类型: ${profile.api}`);
  }
  if (
    !profile.limits ||
    !Number.isFinite(profile.limits.timeoutMs) ||
    profile.limits.timeoutMs <= 0
  ) {
    throw new ProviderProfileError("limits.timeoutMs 必须为正数");
  }
  if (
    !Number.isFinite(profile.limits.maxOutputTokens) ||
    profile.limits.maxOutputTokens <= 0
  ) {
    throw new ProviderProfileError("limits.maxOutputTokens 必须为正数");
  }
}
