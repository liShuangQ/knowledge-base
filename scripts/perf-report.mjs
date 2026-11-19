/**
 * Step 12 压测报告生成：读取 k6 summary JSON + docker stats 快照，
 * 渲染 docs/perf/perf-smoke.md（真实数据，不用「本地很快」代替）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const summaryPath = process.argv[2];
const outDir = process.argv[3] ?? "docs/perf";
if (!summaryPath) {
  console.error(
    "用法: node scripts/perf-report.mjs <k6-summary.json> [outDir]",
  );
  process.exit(2);
}

const data = JSON.parse(readFileSync(summaryPath, "utf8"));
mkdirSync(outDir, { recursive: true });

// k6 v2 summary JSON：指标值在 values 下，时长单位为 ms
const vals = (name) => data.metrics[name]?.values ?? {};
const dur = vals("http_req_duration");
const failed = vals("http_req_failed");
const reqs = vals("http_reqs");
const checks = vals("checks");
const refused = vals("kb_refused_total");

function dockerStats() {
  try {
    const out = execFileSync(
      "docker",
      [
        "stats",
        "--no-stream",
        "--format",
        "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}",
      ],
      { timeout: 15_000, encoding: "utf8" },
    );
    return out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("kb-"))
      .map((l) => {
        const [name, cpu, mem] = l.split("\t");
        return `| ${name.replace(/^kb-/, "")} | ${cpu} | ${mem} |`;
      })
      .join("\n");
  } catch {
    return "|（docker stats 不可用）| - | - |";
  }
}

const byteMb = (n) => (n / 1048576).toFixed(1) + "MiB";
const scenarios = [
  `- data_received: ${byteMb(vals("data_received").count ?? 0)}`,
  `- data_sent: ${byteMb(vals("data_sent").count ?? 0)}`,
  `- 峰值并发 VU: ${vals("vus_max").max ?? "-"}`,
];
const date = new Date().toISOString().slice(0, 19).replace("T", " ");

const md = `# k6 压测冒烟报告（Step 12）

> 数据来源：\`make perf-smoke\`（k6 ${data.state?.testRunDurationMs ? "真实运行" : ""}，
> 场景=query_cache/query_unique/upload/mixed）。数字全部来自 k6 summary
> 与 docker stats 快照；本机为 Apple Silicon 开发机（非生产容量结论），
> 用途是给出各路径延迟分布与错误率的**真实基线**，并暴露明显瓶颈。

- 时间：${date}
- 环境：本地 docker compose（PG/OpenSearch/RustFS/Keycloak/ClamAV/Worker/API/Web 全量）
- 生成 provider：.env 当前配置（真实 Qwen 网关时 query_unique 的延迟以模型为主导）

## 核心指标（http_req_duration，全部场景合并）

| 指标 | 值 |
|---|---|
| avg | ${dur.avg != null ? dur.avg.toFixed(1) + "ms" : "-"} |
| med (P50) | ${dur.med != null ? dur.med.toFixed(1) + "ms" : "-"} |
| p(90) | ${dur["p(90)"] != null ? dur["p(90)"].toFixed(1) + "ms" : "-"} |
| p(95) | ${dur["p(95)"] != null ? dur["p(95)"].toFixed(1) + "ms" : "-"} |
| p(99) | ${dur["p(99)"] != null ? dur["p(99)"].toFixed(1) + "ms" : "-"} |
| max | ${dur.max != null ? dur.max.toFixed(1) + "ms" : "-"} |

## 请求与错误

| 指标 | 值 |
|---|---|
| 总请求数 | ${reqs.count ?? "-"} |
| 吞吐 | ${reqs.rate != null ? reqs.rate.toFixed(2) + " req/s" : "-"} |
| 失败率（4xx/5xx） | ${failed.rate != null ? (failed.rate * 100).toFixed(2) + "%" : "-"} |
| checks 通过率 | ${checks.rate != null ? (checks.rate * 100).toFixed(2) + "%" : "-"} |
| 拒答次数（200 refusal，非错误） | ${refused.count ?? 0} |

## 场景迭代数

${scenarios.join("\n") || "-（无）"}

## 资源快照（docker stats，压测后采样）

| 容器 | CPU | 内存 |
|---|---|---|
${dockerStats()}

## 复现

\`\`\`bash
make up
make perf-smoke    # 重新生成本文件与 k6-summary.json
\`\`\`
`;
const out = path.join(outDir, "perf-smoke.md");
writeFileSync(out, md);
console.log(`perf report written: ${out}`);
