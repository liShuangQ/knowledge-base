# k6 压测冒烟报告（Step 12）

> 数据来源：`make perf-smoke`（k6 真实运行，
> 场景=query_cache/query_unique/upload/mixed）。数字全部来自 k6 summary
> 与 docker stats 快照；本机为 Apple Silicon 开发机（非生产容量结论），
> 用途是给出各路径延迟分布与错误率的**真实基线**，并暴露明显瓶颈。

- 时间：2026-11-19 10:32:58
- 环境：本地 docker compose（PG/OpenSearch/RustFS/Keycloak/ClamAV/Worker/API/Web 全量）
- 生成 provider：.env 当前配置（真实 Qwen 网关时 query_unique 的延迟以模型为主导）

## 核心指标（http_req_duration，全部场景合并）

| 指标 | 值 |
|---|---|
| avg | 398.8ms |
| med (P50) | 14.8ms |
| p(90) | 36.4ms |
| p(95) | 338.3ms |
| p(99) | 14587.7ms |
| max | 22635.6ms |

## 请求与错误

| 指标 | 值 |
|---|---|
| 总请求数 | 591 |
| 吞吐 | 3.48 req/s |
| 失败率（4xx/5xx） | 0.00% |
| checks 通过率 | 100.00% |
| 拒答次数（200 refusal，非错误） | 0 |

## 场景迭代数

- data_received: 4.4MiB
- data_sent: 0.8MiB
- 峰值并发 VU: 5

## 资源快照（docker stats，压测后采样）

| 容器 | CPU | 内存 |
|---|---|---|
| clamav-1 | 6.48% | 1.006GB / 3.787GB |
| postgres-1 | 1.39% | 158.2MB / 3.787GB |
| keycloak-1 | 0.84% | 578.3MB / 3.787GB |
| rustfs-1 | 1.37% | 26.02MB / 3.787GB |
| web-1 | 0.35% | 56.35MB / 3.787GB |
| ingestion-worker-1 | 3.10% | 66.84MB / 3.787GB |
| api-1 | 0.43% | 60.85MB / 3.787GB |
| opensearch-1 | 12.15% | 1.198GB / 3.787GB |

## 复现

```bash
make up
make perf-smoke    # 重新生成本文件与 k6-summary.json
```
