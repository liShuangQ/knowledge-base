import { NextResponse, type NextRequest } from "next/server";

/**
 * 把当前路径放进请求头 x-pathname。
 *
 * server component 里拿不到当前 URL；登录凭证失效时页面要重定向到续期入口
 * （/api/auth/renew，见 lib/auth.ts 的 requireSession），续期完得知道回到哪一页。
 * 这里只做这一件事——不在 middleware 里做任何鉴权，权限始终由服务端 PDP 裁决。
 * 值由本函数覆盖写入，客户端自带的同名请求头不会生效。
 */
export function middleware(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(
    "x-pathname",
    request.nextUrl.pathname + request.nextUrl.search,
  );
  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  // 静态资源与健康检查不需要这个头
  matcher: ["/((?!_next/static|_next/image|favicon.ico|healthz).*)"],
};
