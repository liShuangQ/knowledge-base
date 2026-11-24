/**
 * 登录态续期（GET）：页面发现登录凭证失效后重定向到这里。
 *
 * 为什么需要它：Next 15 只允许在 Route Handler / Server Action 里写 Cookie，
 * 服务端组件渲染期间不能续期、也不能清登录态。所以页面（requireSession）只做判定，
 * 把「续期 / 登出」交给本路由，完成后回到原来的页面（next 参数，站内路径）。
 */
import { renewSession } from "@/lib/auth";

/** 只接受站内路径，防开放重定向 */
function safeNext(raw: string | null): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const next = safeNext(url.searchParams.get("next"));
  const outcome = await renewSession();
  // 用相对地址跳转：req.url 的 origin 是容器内部看到的地址（端口/主机名与浏览器不同），
  // 拼成绝对 URL 浏览器会打不开
  if (outcome.ok) return redirect(next);
  if (outcome.reason === "unreachable") {
    // 身份服务连不上：登录态保留。不能跳回原页面——页面会再次判定失效、循环重定向
    const retry = `/api/auth/renew?next=${encodeURIComponent(next)}`;
    return new Response(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>登录服务暂时不可用</title></head>` +
        `<body style="font-family:system-ui,sans-serif;padding:48px;color:#0a2540">` +
        `<h1>登录服务暂时不可用</h1>` +
        `<p>身份服务没有响应，你的登录态已保留。请稍后重试。</p>` +
        `<p><a href="${retry}">重试</a></p></body></html>`,
      {
        status: 503,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  }
  // 会话已注销 / 租户不可用 / 本来就没有登录态：登录态已清，回登录页
  return redirect("/login");
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location } });
}
