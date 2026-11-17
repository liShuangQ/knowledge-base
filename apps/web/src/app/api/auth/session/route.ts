/** 会话探针：客户端启动时确认登录态与权限上下文（未登录返回 401） */
import { ensureSession } from "@/lib/auth";

export async function GET(): Promise<Response> {
  const session = await ensureSession();
  if (!session) {
    return Response.json({ authenticated: false }, { status: 401 });
  }
  return Response.json({
    authenticated: true,
    username: session.username,
    me: session.me,
  });
}
