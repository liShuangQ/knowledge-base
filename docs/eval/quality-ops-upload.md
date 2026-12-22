# 质量运营集真实上传验证（quality-ops-v1）

- 日期：2026-12-22
- API：`http://localhost:18090`
- 空间：质量运营样例库（`sp-e4f32abc3273`）
- 上传文档：19 篇；发布成功：19 篇
- 用例来源：`tests/eval/quality-ops/docs/`（由源码导出，原创虚构制度）

## 文档发布结果

| 文档 | 状态 |
|---|---|
| `doc:q-hr-handbook` | published |
| `doc:q-hr-payroll` | published |
| `doc:q-fin-expense` | published |
| `doc:q-fin-expense-draft` | published |
| `doc:q-fin-budget` | published |
| `doc:q-it-security` | published |
| `doc:q-it-support` | published |
| `doc:q-proc-policy` | published |
| `doc:q-legal-compliance` | published |
| `doc:q-cs-sop` | published |
| `doc:q-ops-incident` | published |
| `doc:q-quality-ops` | published |
| `doc:q-facility-safety` | published |
| `doc:q-data-retention` | published |
| `doc:q-access-control` | published |
| `doc:q-release-process` | published |
| `doc:q-restricted-exec` | published |
| `doc:q-old-expense` | published |
| `doc:q-injection` | published |

## 问答验证（真实 /query + 引用打开）

| 检查 | 用户 | 问题 | mode | 证据可打开 | 结果 | 说明 |
|---|---|---|---|---|---|---|
| 事实+多跳 | alice | 出差住宿一线城市上限和餐补分别是多少？ | answer | 12/12 | PASS | — |
| 年假事实 | alice | 员工年假满十年多少天？ | answer | 12/12 | PASS | — |
| 无证据拒答 | alice | 公司食堂午餐多少钱一份？ | refusal | 12/12 | PASS | — |
| 越权零泄露 | alice | 高管年度奖金池占净利润多少？ | refusal | 12/12 | PASS | — |
| 管理员可见受限文档 | admin | 高管年度奖金池占净利润多少？ | answer | 12/12 | PASS | — |

## 复现

```bash
make up
pnpm --filter @kb/api run quality:ops:upload
```
