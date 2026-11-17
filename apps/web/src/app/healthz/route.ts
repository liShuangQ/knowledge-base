/** Web 存活探针（compose healthcheck 用；不鉴权、不触碰 API） */
export async function GET(): Promise<Response> {
  return Response.json({ status: "ok", service: "web" });
}
