# Pre-baseline 检索回归（Step 6）

> **声明**：本基线使用确定性 mock embedding（deterministic-mock-v1/256）与确定性重排，
> **仅验证检索链路与防退化，不代表真实语义质量**。真实质量基线（真实模型 + 真实 embedding）
> 在 Step 11 建立（`make eval-baseline`），不得用本文件数字替代。

- 日期：2026-11-16
- 数据：`tests/eval/pre-baseline.queries.jsonl`（sha256 `3f3e3fec127e1153348444ed13e0924e630e4706622155193fda0095c3e77c98`，12 条）
- 语料指纹：`14f4815eddb54dd0`（6 篇文档；gold 标注 annotated_from=corpus，人工从语料内容固定，禁止从检索结果反推）
- 检索管线：retrieval `6.0.0`；重排 `deterministic-v1(1.0.0)`（rerank pipeline `1.0.0`）
- embedding：`deterministic-mock-v1`（维度 256，确定性 mock）
- 指标口径：hybridSearch（BM25+向量同构前置过滤）→ manifest 版本终审 → 确定性重排 → top-10 chunk 的 block_ids

## 指标

| 指标 | 值 | 防退化门禁 |
|---|---|---|
| Recall@5 | 1.000 | ≥ 0.92 |
| Recall@10 | 1.000 | ≥ 1 |
| MRR@10 | 1.000 | ≥ 0.85 |
| 过期文档泄漏（doc:eval-old-expired） | 无 | 必须无 |

## 逐查询结果（gold 首次命中排名）

| 查询 | gold 命中排名 | top1 文档 |
|---|---|---|
| q01 | 1 | doc:eval-travel |
| q02 | 1 | doc:eval-travel |
| q03 | 1 | doc:eval-travel |
| q04 | 1 | doc:eval-leave |
| q05 | 1 | doc:eval-leave |
| q06 | 1 | doc:eval-device |
| q07 | 1 | doc:eval-device |
| q08 | 1 | doc:eval-device |
| q09 | 1 | doc:eval-onboard |
| q10 | 1 | doc:eval-onboard |
| q11 | 1 | doc:eval-budget |
| q12 | 1 | doc:eval-budget |

## 复现

```bash
make up
pnpm --filter @kb/api run pre-baseline   # 重新计算并回写本文件
make test-retrieval                      # 断言指标不低于门禁（含本文件 sha256 同步检查）
```
