/**
 * 出网主机白名单（H2 加固：企业原文多路出网的统一边界）。
 *
 * 威胁模型是「数据出境」而非「一切外呼」：嵌入/重排/生成/Wiki 编译/
 * 图抽取/视觉复核六个 provider 端点都会携带企业原文（chunk 全文、prompt）。
 * 此前 URL 完全由 env 配置且 .env.example 示例直指公网第三方——
 * 运营者照抄即整块原文出境。
 *
 * 策略（fail closed）：
 * - 私有地址段（10/8、172.16/12、192.168/16、127/8）与无点主机名
 *   （容器内网服务名：postgres/opensearch/keycloak/…）默认放行——内网网关
 *   是企业自管边界；
 * - IPv6 字面量（R5 修复）：仅回环 ::1 放行；其余（含 ::ffff:a.b.c.d
 *   IPv4 映射形式——按映射后的 IPv4 段判定）一律走白名单判定。
 *   此前「无点即放行」会放行 [2606:4700::…] 等公网 IPv6 字面量；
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

function isPrivateIPv4Value(value: bigint): boolean {
  return PRIVATE_V4_SEGMENTS.some(([lo, hi]) => value >= lo && value <= hi);
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) {
    return false;
  }
  if (parts.some((p) => Number(p) > 255)) return false;
  const value = parts.reduce((acc, p) => (acc << 8n) | BigInt(Number(p)), 0n);
  return isPrivateIPv4Value(value);
}

/**
 * IPv6 字面量裁决（R5 修复）。
 * Node URL 对 IPv6 字面量的 hostname 保留方括号（如 [2606:4700::1111]），
 * 且会把 IPv4 映射形式规范化为十六进制组（[::ffff:10.1.2.3] →
 * [::ffff:a01:203]）——两种形式都要处理。
 * - ::1 回环放行；
 * - ::ffff:a.b.c.d 与 ::ffff:aabb:ccdd（IPv4 映射的两种书写）解包成
 *   IPv4 值按私有段判定；
 * - 其余 IPv6（含 fe80:: 链路本地、fc00::/7 ULA 等私有段——容器内网
 *   场景用服务名不走字面量，公网 IPv6 才是本闸要拦的）一律**不放行**，
 *   只能靠 EGRESS_ALLOWED_HOSTS 显式授权（fail closed：私有 IPv6 段
 *   未列入即拒，宁可误拒不可误放——内网 IPv6 网关属罕见部署，显式
 *   列入白名单即可）。
 * 返回 null 表示不是 IPv6 字面量（按其它路径裁决）。
 */
function ipv6Verdict(host: string): boolean | null {
  // URL hostname 对 IPv6 字面量带方括号；剥掉后统一裁决
  const bare = host.startsWith("[") && host.endsWith("]")
    ? host.slice(1, -1)
    : host;
  if (!bare.includes(":")) return null;
  const groups = bare.split(":");
  if (groups.length < 3) return null; // 少于 3 段不是 IPv6 字面量（服务名不含冒号）
  if (bare === "::1") return true; // 回环放行
  // IPv4 映射形式一：::ffff:a.b.c.d（点分十进制书写）
  const v4dot = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4dot) {
    const ip = v4dot[1]!;
    return isPrivateIPv4(ip) || ip.startsWith("127.");
  }
  // IPv4 映射形式二：::ffff:aabb:ccdd（十六进制组书写，URL 规范化后的形态）。
  // aabb:ccdd → (aa<<8|bb) . (cc<<8|dd)，高字节在前。
  const v4hex = bare.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (v4hex) {
    const hi = parseInt(v4hex[1]!, 16);
    const lo = parseInt(v4hex[2]!, 16);
    const octets = [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
    const value =
      (BigInt(octets[0]!) << 24n) |
      (BigInt(octets[1]!) << 16n) |
      (BigInt(octets[2]!) << 8n) |
      BigInt(octets[3]!);
    return isPrivateIPv4Value(value);
  }
  // 公网/私有 IPv6 一律不放行（fail closed；显式授权走 allowlist 比对，
  // 比对用的 host 形式与 URL hostname 一致——带方括号）
  return false;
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
  const ipv6 = ipv6Verdict(host);
  if (ipv6 !== null) {
    if (ipv6) return; // ::1 回环 / ::ffff:私有IPv4
    // 其余 IPv6：仅显式白名单放行（R5：不再落入「无点放行」分支）
    if (
      allowlist().includes(host) ||
      allowlist().includes(`${host}:${url.port}`)
    ) {
      return;
    }
    throw new EgressDeniedError(
      host,
      "IPv6 主机未列入 EGRESS_ALLOWED_HOSTS（数据出境需显式授权）",
    );
  }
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
