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
