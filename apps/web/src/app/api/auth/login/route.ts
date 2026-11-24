/** 登录：用户名/密码 → Keycloak password grant（kb-test 公共客户端）→ 签发会话 Cookie */
import { verifyFreshToken } from "@/lib/auth";
import { passwordGrant } from "@/lib/keycloak";
import { writeSession } from "@/lib/session";

export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    username?: unknown;
    password?: unknown;
  } | null;
  const username =
    typeof body?.username === "string" ? body.username.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!username || !password) {
    return Response.json(
      { error: { code: "invalid_request", message: "请输入用户名和密码" } },
      { status: 400 },
    );
  }
  try {
    const tokens = await passwordGrant(username, password);
    // 取 /me 确认 API 接受这个 token（刚被改组的人登录会落在栅栏的那一秒里，这里会跨过去）
    const verified = await verifyFreshToken(
      tokens.access_token,
      tokens.refresh_token ?? null,
    );
    if (!verified) {
      return Response.json(
        {
          error: {
            code: "forbidden",
            message: "所属租户不可用，请联系管理员",
          },
        },
        { status: 403 },
      );
    }
    await writeSession({
      access_token: verified.access_token,
      refresh_token: verified.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + tokens.expires_in - 30,
      username,
      me: verified.me,
    });
    return Response.json({ ok: true, me: verified.me });
  } catch {
    return Response.json(
      {
        error: {
          code: "unauthorized",
          message: "登录失败：用户名或密码错误",
        },
      },
      { status: 401 },
    );
  }
}
