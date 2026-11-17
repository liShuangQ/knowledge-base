/** 登出：尽力吊销 refresh token 并清除会话 Cookie */
import { destroySession } from "@/lib/auth";
import { getSession } from "@/lib/session";

export async function POST(): Promise<Response> {
  const session = await getSession();
  if (session) await destroySession(session);
  return Response.json({ ok: true });
}
