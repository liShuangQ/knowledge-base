/**
 * ModelGateway（设计 §10.1）：模型访问的唯一入口。
 * - 超时：每次调用叠加 profile.timeoutMs 与外部 signal；
 * - 限流/重试：仅对可重试错误做有限次指数退避 + 抖动（§10.5），
 *   4xx 语义错误一律立即失败（fail closed）；
 * - usage：provider 不返回时由 Budget 保守估算，本层只透传。
 */
import type { ModelCallRequest, ModelCallResponse } from "./types.js";
import type { ProviderProfile } from "./providerProfile.js";

export class ModelTransportError extends Error {
  constructor(
    message: string,
    /** 是否可重试（网络/超时/429/5xx） */
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface ModelGateway {
  readonly profile: ProviderProfile;
  complete(req: ModelCallRequest): Promise<ModelCallResponse>;
}

/** 有限重试：指数退避 + 全抖动（§10.5）。仅 ModelTransportError.retryable 才重试 */
export async function withRetries<T>(
  op: () => Promise<T>,
  opts: {
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
  } = {},
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const base = opts.baseDelayMs ?? 200;
  const max = opts.maxDelayMs ?? 2_000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await op();
    } catch (err) {
      if (!(err instanceof ModelTransportError) || !err.retryable) throw err;
      lastErr = err;
      if (attempt === maxAttempts) break;
      const jitter = Math.random() * Math.min(max, base * 2 ** (attempt - 1));
      await sleep(Math.round(jitter));
    }
  }
  throw lastErr;
}

/** 合并外部 signal 与超时 signal（任一触发即取消） */
export function deadlineSignal(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const onExternal = () => ctrl.abort();
  external?.addEventListener("abort", onExternal, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternal);
    },
  };
}
