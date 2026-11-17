/** 浏览器端 API 调用（统一走 /api/proxy；401 一律引导登录页） */

export interface ApiCallResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T;
}

export async function apiCall<T = unknown>(
  path: string,
  init?: RequestInit,
): Promise<ApiCallResult<T>> {
  const extra = new Headers(init?.headers);
  if (
    init?.body !== undefined &&
    !(init.body instanceof FormData) &&
    !extra.has("content-type")
  ) {
    extra.set("content-type", "application/json");
  }
  const res = await fetch(`/api/proxy/${path}`, { ...init, headers: extra });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("会话已过期，正在跳转登录");
  }
  const data = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, status: res.status, data };
}

export function jsonBody(payload: unknown): string {
  return JSON.stringify(payload);
}
