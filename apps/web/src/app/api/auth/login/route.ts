/** 登录入口：生成 state + PKCE verifier，302 到 Keycloak 授权端点 */
import { cookies } from "next/headers";
import {
  beginOidcLogin,
  flowCookieOptions,
  OIDC_FLOW_COOKIE,
} from "@/lib/oidc";

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const start = beginOidcLogin(url.searchParams.get("next"));
  const jar = await cookies();
  jar.set(OIDC_FLOW_COOKIE, start.cookieValue, flowCookieOptions());
  return new Response(null, {
    status: 302,
    headers: {
      location: start.authorizeUrl,
      "cache-control": "no-store",
    },
  });
}
