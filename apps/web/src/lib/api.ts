/** 服务端 API 客户端（server components / route handlers 用；带 Bearer） */
import { API_BASE_URL } from "./env";
import type { ApiErrorBody } from "./types";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId?: string,
  ) {
    super(message);
  }
}

export interface ApiInit {
  method?: string;
  body?: unknown;
  token: string;
}

export async function apiJson<T>(path: string, init: ApiInit): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${init.token}`,
  };
  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: init.method ?? "GET",
    headers,
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as ApiErrorBody | null;
    throw new ApiError(
      res.status,
      err?.error?.code ?? "unknown",
      err?.error?.message ?? `API HTTP ${res.status}`,
      err?.error?.request_id,
    );
  }
  return (await res.json()) as T;
}
