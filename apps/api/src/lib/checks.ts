import { Client } from "pg";

export interface CheckResult {
  healthy: boolean;
  latency_ms: number;
  error?: string;
}

async function timed(
  label: string,
  fn: () => Promise<void>,
  timeoutMs: number,
): Promise<CheckResult> {
  const started = performance.now();
  try {
    await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error(`${label} 超时（${timeoutMs}ms）`)),
          timeoutMs,
        );
      }),
    ]);
    return {
      healthy: true,
      latency_ms: Math.round(performance.now() - started),
    };
  } catch (err) {
    return {
      healthy: false,
      latency_ms: Math.round(performance.now() - started),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function checkPostgres(connectionString: string): Promise<CheckResult> {
  return timed(
    "postgres",
    async () => {
      const client = new Client({
        connectionString,
        connectionTimeoutMillis: 2000,
      });
      await client.connect();
      try {
        await client.query("SELECT 1");
      } finally {
        await client.end();
      }
    },
    3000,
  );
}

export function checkHttp(label: string, url: string): Promise<CheckResult> {
  return timed(
    label,
    async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) throw new Error(`${label} 返回 HTTP ${res.status}`);
    },
    3000,
  );
}

export function checkOpensearch(node: string): Promise<CheckResult> {
  return checkHttp("opensearch", `${node.replace(/\/$/, "")}/_cluster/health`);
}

export function checkRustfs(endpoint: string): Promise<CheckResult> {
  // RustFS（ADR-0002）健康端点：S3 端口 GET /health（官方 compose 同款探针）
  return checkHttp("rustfs", `${endpoint.replace(/\/$/, "")}/health`);
}

/** Keycloak 健康检查：realm 的 OIDC 发现端点可访问即视为就绪（Step 2 起为硬依赖） */
export function checkKeycloak(discoveryUrl: string): Promise<CheckResult> {
  return checkHttp("keycloak", discoveryUrl);
}

/** ClamAV 健康检查：clamd PING/PONG（Step 3 起上传路径硬依赖，fail closed） */
export function checkClamav(host: string, port: number): Promise<CheckResult> {
  return timed(
    "clamav",
    async () => {
      const { clamdPing } = await import("./clamd.js");
      await clamdPing({ host, port, timeoutMs: 5000 });
    },
    6000,
  );
}

/** 从环境推导 clamd 地址（容器内注入 CLAMAV_HOST；本地直跑走 .env，默认本机） */
export function clamavAddressFromEnv(): { host: string; port: number } {
  return {
    host: process.env["CLAMAV_HOST"] ?? "localhost",
    port: Number(process.env["CLAMAV_PORT"] ?? "3310"),
  };
}

/** 从环境推导 Keycloak 发现端点（容器内注入 KEYCLOAK_DISCOVERY_URL，本地走 KEYCLOAK_URL） */
export function keycloakDiscoveryUrlFromEnv(): string {
  const realm = process.env["KEYCLOAK_REALM"] ?? "kb-local";
  return (
    process.env["KEYCLOAK_DISCOVERY_URL"] ??
    `${(process.env["KEYCLOAK_URL"] ?? "http://localhost:8081").replace(/\/$/, "")}/realms/${realm}/.well-known/openid-configuration`
  );
}
