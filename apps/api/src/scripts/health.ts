import { performance } from "node:perf_hooks";
import {
  checkClamav,
  checkKeycloak,
  checkOpensearch,
  checkPostgres,
  checkRustfs,
  keycloakDiscoveryUrlFromEnv,
} from "../lib/checks.js";
import { loadEnvFile, requiredEnv } from "../lib/env.js";

interface ServiceResult {
  name: string;
  healthy: boolean;
  detail: string;
  latency_ms?: number;
}

async function probeOnce(): Promise<ServiceResult[]> {
  const apiBase = `http://localhost:${process.env["API_PORT"] ?? "8080"}`;
  const pg = await checkPostgres(process.env["DATABASE_URL"] ?? "");
  const os = await checkOpensearch(
    process.env["OPENSEARCH_NODE"] ?? "http://localhost:19200",
  );
  const s3 = await checkRustfs(
    process.env["S3_ENDPOINT"] ?? "http://localhost:9000",
  );
  const kc = await checkKeycloak(keycloakDiscoveryUrlFromEnv());
  const avHost = process.env["CLAMAV_HOST"] ?? "localhost";
  const avPort = Number(process.env["CLAMAV_PORT"] ?? "3310");
  const av = await checkClamav(avHost, avPort);

  const t0 = performance.now();
  let api: ServiceResult;
  try {
    const res = await fetch(`${apiBase}/healthz`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    api = {
      name: "api",
      healthy: true,
      detail: "/healthz ok",
      latency_ms: Math.round(performance.now() - t0),
    };
  } catch (err) {
    api = {
      name: "api",
      healthy: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  return [
    {
      name: "postgres",
      healthy: pg.healthy,
      detail: pg.error ?? "SELECT 1 ok",
      latency_ms: pg.latency_ms,
    },
    {
      name: "opensearch",
      healthy: os.healthy,
      detail: os.error ?? "cluster health ok",
      latency_ms: os.latency_ms,
    },
    {
      name: "rustfs",
      healthy: s3.healthy,
      detail: s3.error ?? "/health ok",
      latency_ms: s3.latency_ms,
    },
    {
      name: "keycloak",
      healthy: kc.healthy,
      detail: kc.error ?? "OIDC discovery ok",
      latency_ms: kc.latency_ms,
    },
    {
      name: "clamav",
      healthy: av.healthy,
      detail: av.error ?? "clamd PING ok",
      latency_ms: av.latency_ms,
    },
    api,
  ];
}

/** 验证 OpenSearch 中文分析器（smartcn）真实可用，防止"容器起来了但分析器缺失" */
async function checkSmartcn(): Promise<ServiceResult> {
  const node = (
    process.env["OPENSEARCH_NODE"] ?? "http://localhost:19200"
  ).replace(/\/$/, "");
  try {
    const res = await fetch(`${node}/_analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        analyzer: "smartcn",
        text: "企业级知识库中文分析器验证",
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { tokens?: unknown[] };
    if (!Array.isArray(body.tokens) || body.tokens.length < 2) {
      throw new Error("smartcn 分词结果异常");
    }
    return {
      name: "opensearch-smartcn",
      healthy: true,
      detail: `分词 ${body.tokens.length} 段`,
    };
  } catch (err) {
    return {
      name: "opensearch-smartcn",
      healthy: false,
      detail: `中文分析器不可用: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function main(): Promise<void> {
  loadEnvFile();
  requiredEnv("DATABASE_URL");
  const timeoutMs = Number(process.env["HEALTH_TIMEOUT_SEC"] ?? 180) * 1000;
  const started = performance.now();

  let results = await probeOnce();
  for (;;) {
    if (results.every((r) => r.healthy)) break;
    if (performance.now() - started > timeoutMs) break;
    await new Promise((r) => setTimeout(r, 3000));
    results = await probeOnce();
  }

  const smartcn = await checkSmartcn();
  const all = [...results, smartcn];
  for (const r of all) {
    const tag = r.healthy ? "healthy" : "UNHEALTHY";
    const ms = r.latency_ms !== undefined ? ` (${r.latency_ms}ms)` : "";
    console.log(`${tag.padEnd(10)} ${r.name.padEnd(20)} ${r.detail}${ms}`);
  }

  const ok = all.every((r) => r.healthy);
  console.log(
    ok
      ? "health: PASS（PostgreSQL / OpenSearch / RustFS / Keycloak / API 均 healthy）"
      : "health: FAIL（存在不健康服务，详见上方输出）",
  );
  process.exit(ok ? 0 : 1);
}

await main();
