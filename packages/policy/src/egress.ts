/**
 * 出网主机白名单（H2 加固：企业原文多路出网的统一边界）。
 *
 * 威胁模型是「数据出境」而非「一切外呼」：嵌入/重排/生成/Wiki 编译/
 * 图抽取/视觉复核六个 provider 端点都会携带企业原文（chunk 全文、prompt）。
 * 此前 URL 完全由 env 配置且 .env.example 示例直指公网第三方——
 * 运营者照抄即整块原文出境。
 *
 * 策略（fail closed）：
 * - 私有地址段（10/8、172.16/12、192.168/16、127/8、::1）与无点主机名
 *   （容器内网服务名：postgres/opensearch/keycloak/…）默认放行——内网网关
 *   是企业自管边界；
 * - 公网域名/IP 必须显式列入 EGRESS_ALLOWED_HOSTS（逗号分隔，可含端口），
 *   未列入即抛 EgressDeniedError；
 * - 解析不了的主机名一律拒绝。
 */
export class EgressDeniedError extends Error {
  constructor(
    public readonly host: string,
    public readonly reason: string,
  ) {
    super(`出网被拒绝：${host}（${reason}）`);
    this.name = "EgressDeniedError";
  }
}

const PRIVATE_V4_SEGMENTS: Array<[bigint, bigint]> = [
  // prettier-ignore
  [10n << 24n, 10n << 24n | 0xffffffn], // 10.0.0.0/8
  [(172n << 24n) | (16n << 16n), (172n << 24n) | (31n << 16n) | 0xffffn], // 172.16.0.0/12
  [(192n << 24n) | (168n << 16n), (192n << 24n) | (168n << 16n) | 0xffffn], // 192.168.0.0/16
  [127n << 24n, (127n << 24n) | 0xffffffn], // 127.0.0.0/8
];

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) {
    return false;
  }
  const value = parts.reduce((acc, p) => (acc << 8n) | BigInt(Number(p)), 0n);
  return PRIVATE_V4_SEGMENTS.some(([lo, hi]) => value >= lo && value <= hi);
}

/** 解析当前进程的白名单（启动后缓存；测试可用 resetEgressAllowlist 重置） */
let allowlistCache: string[] | null = null;
export function resetEgressAllowlist(): void {
  allowlistCache = null;
}

function allowlist(): string[] {
  if (allowlistCache) return allowlistCache;
  const raw = process.env["EGRESS_ALLOWED_HOSTS"] ?? "";
  allowlistCache = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return allowlistCache;
}

/** 断言 URL 可出网；拒绝时抛 EgressDeniedError（fail closed，不降级放行）。 */
export function assertEgressAllowed(target: string | URL): void {
  let url: URL;
  try {
    url = typeof target === "string" ? new URL(target) : target;
  } catch {
    throw new EgressDeniedError(String(target), "URL 无法解析");
  }
  const host = url.hostname.toLowerCase();
  if (host === "::1" || host === "[::1]") return; // IPv6 回环
  if (isPrivateIPv4(host)) return; // 企业内网段
  if (!host.includes(".")) return; // 容器内网服务名（keycloak/opensearch/…）
  if (
    allowlist().includes(host) ||
    allowlist().includes(`${host}:${url.port}`)
  ) {
    return; // 显式白名单（可带端口粒度）
  }
  throw new EgressDeniedError(
    host,
    "公网主机未列入 EGRESS_ALLOWED_HOSTS（数据出境需显式授权）",
  );
}
