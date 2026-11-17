/**
 * API 代理（BFF 核心）：浏览器只与本服务通信，token 不出服务端。
 * - 透传方法/路径/查询/JSON 或 multipart 体，附加 Bearer
 * - API 返回 401 时用 refresh token 静默重试一次；仍失败则清会话并回 401，
 *   客户端统一跳转 /login（token 过期/刷新处理与统一 401 引导）
 */
import type { NextRequest } from "next/server";
import { API_BASE_URL } from "@/lib/env";
import { tryRefresh } from "@/lib/auth";
import { clearSession, getSession } from "@/lib/session";

function unauthorized(): Response {
  return Response.json(
    { error: { code: "unauthorized", message: "会话已过期，请重新登录" } },
    { status: 401 },
  );
}

async function proxy(
  req: NextRequest,
  _ctx: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const session = await getSession();
  if (!session) return unauthorized();

  // 用原始 URL 透传：浏览器侧已 encodeURIComponent 一次，App Router 的 params
  // 段是未解码原文——若再编码会变成 %253A 双重编码（实测踩坑）
  const url = new URL(req.url);
  const rawPath = url.pathname.replace(/^\/api\/proxy\/?/, "");
  const target = `${API_BASE_URL}/${rawPath}${url.search}`;

  const buildInit = async (token: string): Promise<RequestInit> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    };
    const init: RequestInit = {
      method: req.method,
      headers,
      signal: AbortSignal.timeout(180_000),
    };
    if (req.method !== "GET" && req.method !== "HEAD") {
      const ctype = req.headers.get("content-type");
      if (ctype?.includes("multipart/form-data")) {
        // multipart 重新编码（undici 自带 boundary；不手工设 content-type）
        init.body = await req.formData();
      } else if (ctype) {
        headers["content-type"] = ctype;
        init.body = await req.text();
      }
    }
    return init;
  };

  let res = await fetch(target, await buildInit(session.access_token));
  if (res.status === 401) {
    const refreshed = await tryRefresh(session);
    if (!refreshed) {
      await clearSession();
      return unauthorized();
    }
    res = await fetch(target, await buildInit(refreshed.access_token));
  }

  const body = await res.arrayBuffer();
  const outHeaders = new Headers();
  const contentType = res.headers.get("content-type");
  if (contentType) outHeaders.set("content-type", contentType);
  outHeaders.set("cache-control", "no-store");
  return new Response(body, { status: res.status, headers: outHeaders });
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
