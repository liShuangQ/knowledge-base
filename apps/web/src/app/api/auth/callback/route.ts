/** 授权码回调：校验 state、PKCE 换 token、确认 API 接受后签发 BFF 会话 Cookie */
import { cookies } from "next/headers";
import { verifyFreshToken } from "@/lib/auth";
import { authorizationCodeGrant } from "@/lib/keycloak";
import {
  decodeFlow,
  flowCookieOptions,
  OIDC_FLOW_COOKIE,
  preferredUsername,
  stateMatches,
} from "@/lib/oidc";
import { writeSession } from "@/lib/session";

function redirect(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location, "cache-control": "no-store" },
  });
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const jar = await cookies();
  const flow = decodeFlow(jar.get(OIDC_FLOW_COOKIE)?.value);
  jar.set(OIDC_FLOW_COOKIE, "", flowCookieOptions(0));

  const code = url.searchParams.get("code") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (url.searchParams.get("error") || !code || !state) {
    return redirect("/login?error=auth");
  }
  if (
    !flow ||
    flow.expiresAt < Date.now() ||
    !stateMatches(flow.state, state)
  ) {
    return redirect("/login?error=state");
  }
  try {
    const tokens = await authorizationCodeGrant(code, flow.verifier);
    const verified = await verifyFreshToken(
      tokens.access_token,
      tokens.refresh_token ?? null,
    );
    if (!verified) {
      return redirect("/login?error=forbidden");
    }
    await writeSession({
      access_token: verified.access_token,
      refresh_token: verified.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + tokens.expires_in - 30,
      username: preferredUsername(tokens.id_token) ?? verified.me.principal_id,
      me: verified.me,
    });
    return redirect(flow.next);
  } catch {
    return redirect("/login?error=auth");
  }
}
