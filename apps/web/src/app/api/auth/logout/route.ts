/** 登出：服务端结束 Keycloak SSO 会话、清会话 Cookie，再回本地登录页 */
import { destroySession } from "@/lib/auth";
import { getSession } from "@/lib/session";

async function logout(): Promise<Response> {
  const session = await getSession();
  if (session) await destroySession(session);
  return new Response(null, {
    status: 303,
    headers: { location: "/login", "cache-control": "no-store" },
  });
}

export const GET = logout;
export const POST = logout;
