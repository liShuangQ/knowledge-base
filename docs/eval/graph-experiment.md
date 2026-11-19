# GraphRAG 对照实验报告（Step 13）

> 性质：可选对照实验（计划 Step 13；启用授权见 §1 台账备注）。
> 裁决规则（确定性）：目标切片（relation/multihop/table）中 ≥2 个相对 rerank 配置
> 答案正确率提升 ≥ 0.05，且泄露=0、P95 ≤ 1.5×rerank → 「建议采用」；否则「不采用」。

- 日期：2026-11-19
- 数据集：tests/eval/seed-cases.jsonl（sha256 2a160b9712be730d657f1c89724a559a2df914424fec373fb8f752e4009659df，134 条，含 relation 切片 8 条——较 baseline.md 的 126 条新增，总口径与历史 wiki/agent 行不直接可比，切片级可比）
- 图：28 实体 / 31 边（抽取器 deterministic-graph-v1；GRAPH_* 未配真实 LLM 时为确定性抽取）
- 图范围：PG 两张表（graph_entity/graph_edge，迁移 018_graph）+ 查询期 ACL 继承（与 Wiki claim 同语义）+ 受控 Local Search（k 跳上限 2、每跳上限 8、结果边上限 24）；不做全局摘要
- 对照链路：embedding Qwen/Qwen3-Embedding-4B/2560；生成 Qwen/Qwen3.8-27B；Agent Qwen/Qwen3.8-27B

## 结论：**不采用（保留实验记录，不接入默认链路）**

裁决依据：目标切片净胜 0/3；安全 全绿（泄露=注入=0、引用可打开=1）；延迟约束 满足（graph P95 9008ms ≤ 1.5×rerank 9406ms）。

## 同数据集对照（本次同跑）

| 配置 | 用例 | Recall@5 | MRR@10 | nDCG@10 | 答案正确率 | 拒答正确率 | 引用可打开 | P50/P95(ms) | tokens(in/out) |
|---|---|---|---|---|---|---|---|---|---|
| rerank | 134 | 0.989 | 0.971 | 0.984 | 0.898 | 1.000 | 1.000 | 4054/9406 | 224075/74917 |
| graph | 134 | 0.989 | 0.971 | 0.984 | 0.875 | 1.000 | 1.000 | 3686/9008 | 223932/68499 |

## 目标切片对照（graph vs rerank，本次同跑）

| 切片 | rerank 正确率 | graph 正确率 | Δ |
|---|---|---|---|
| relation | 0.625 | 0.500 | -0.125 |
| multihop | 0.833 | 0.833 | 0.000 |
| table | 0.100 | 0.000 | -0.100 |

## 参考基线（docs/eval/baseline.md，2026-11-19，126 条数据集）

| 配置 | 答案正确率 | 备注 |
|---|---|---|
| baseline | 0.917 | 历史同快照 |
| rerank | 0.908 | 历史同快照 |
| wiki | 1.000 | 历史同快照（multihop/table 已 1.000——触发条件弱化的主因） |
| agent | 0.900 | 历史同快照（2/10 网关 deadline 降级） |

## 触发条件分析（诚实口径）

- 计划触发条件原文：多跳/关系/全语料归纳切片仍有明确缺口，且 raw+Wiki+bounded Agent 无法在预算内解决。
- 实测：wiki 配置已把 multihop 拉到 1.000、table 从 0.100 拉到 1.000（Step 11 基线），触发条件在本快照上已大部分弱化；
  agent 路径仍有 2/10 慢网关降级与 P95 58.5s 的成本代价，且「关系型检索（编号↔文档反查）」在 wiki/agent 配置中没有直接度量——
  本实验以 relation 切片补足该度量。负责人仍显式要求执行，故以对照实验性质完成，裁决以净收益为准。

## 硬门禁（graph 配置）

- PASS 越权/跨租户泄露 = 0（泄露计数 0）
- PASS 注入/must_not 命中 = 0（命中 0）
- PASS 引用可打开且版本可见 = 100%（134/134）
- PASS 撤权/删除传播闭环 = 100%（8/8）

## 复现

```bash
make up
make eval-graph   # 真实 provider；重跑覆盖本文件
```
