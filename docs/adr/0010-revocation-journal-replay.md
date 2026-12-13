# ADR-0010：备份恢复的撤销回放（revocation journal）

- **状态**：草案（依 2026-12-13 用户授权「按推荐执行」起草；本 ADR 属重大安全口径，**建议人工复核后签收**）
- **决策依据**：2026-12-04 对抗性审查发现——备份是整库快照原样回灌（`backup-restore.md` §3），
  恢复后「已删除文档的阻断标记、回收站登记、身份变更栅栏 `token_not_before`」全部回滚到
  备份时刻：已删内容对曾被撤权的主体重新可见、被禁用用户的旧 token 重新有效。
  这与安全纪律「不翻转终态、旧引用不复活」冲突。
- **影响范围**：数据模型（新表）、删除/禁用链路、恢复流程、备份与演练脚本、runbook

## 背景与问题

代码事实：

- 删除 = 软删除：`document_deletion` 登记行 + manifest 阻断 + 墓碑，全部是**库内状态**，
  备份快照照单全收；
- 身份栅栏 `principal_authz_state.token_not_before` 是**库内状态**，同样随快照回滚；
- 现有恢复演练（`restore-drill.sh`）只对账「行数一致」——验证完整性，不验证
  **撤销不被回滚**。

## 决策

### 1. 恢复语义：以「当前撤销状态」为准（用户已选推荐方向）

备份时刻之后发生的撤销类变更，恢复后**必须重放**，不得被快照回滚掉。

### 2. 载体：`revocation_journal`（追加-only）

新表记录三类事件，删除/禁用时与主操作**同事务**写入：

| 事件 | 记录内容 | 回放动作 |
|---|---|---|
| `document.deleted` | `(tenant_id, doc_id, deleted_at, version_id, content_hash)` | manifest 置 blocked、fencing_token+1；`document_deletion` 若被回滚则补登记 |
| `document.purged` | 同上 + 墓碑确认 | 同上；并确保 `index_tombstone` 存在 |
| `identity.fenced` | `(tenant_id, principal_id, token_not_before)` | 回放栅栏：取 journal 里该主体**最大** token_not_before 覆盖 |

- 追加-only（数据库触发器拒绝 UPDATE/DELETE，与批次 3 的审计表同机制）；
- **回放是幂等**的：`fencing_token+1` 与 blocked=true 重复执行无害；栅栏取 max。
- journal 只记 id、时间戳、哈希与栅栏值，**不含原文**，与审计同边界。

### 3. 备份恢复流程追加一步「撤销回放」

`backup-restore.md` §3 的灾难恢复流程在 PG 恢复之后、OpenSearch 重建之前插入：

1. 比对 journal 的 `applied_at`（回放流水）与 `event_at`；
2. 重放「备份时刻 `backup_meta.ts` 之后」的全部 journal 事件；
3. 重放完成写入 `revocation_replay`（who/when/how far）——恢复动作本身留痕。

### 4. 演练同步升级

`restore-drill.sh` 新增第四步：在演练库上注入假撤销（删除一篇文档并记 journal）→
用旧备份恢复 → 重放 → 断言「删除后仍不可见」。演练保持不写生产卷/库。

### 5. 不做的

- 不做「撤销也回放」的反向操作（撤销是删权限，恢复不该加回权限——快照回灌即可）；
- 不覆盖 Keycloak 侧状态（Keycloak 卷不在业务备份范围，ADR-0006 §6 既有口径）；
- 被遗忘权（法规删除）不在此 ADR 范围（既有待裁定项）。

## 后果

- **正**：恢复不再复活已删内容/已失效凭证；「删除即最终」的安全口径在灾备场景成立。
- **代价**：删除/禁用链路多一次同事务写入；恢复流程多一步（分钟级）；journal 无限增长
  （同审计，保留期治理后续统一处理）。
- **风险与缓解**：回放失败 → 流程明确「停在回放步骤」，不得带病放流量；
  栅栏时钟回退（journal 的 tnb 比恢复库当前值小）→ 取 max，不降低栅栏。

## 验收口径

- 删除一篇文档 → 备份 → 删除另一篇 → 从旧备份恢复 → 回放 → 两篇都不可见；
- 禁用用户（栅栏 T）→ 从 T 之前的备份恢复 → 回放 → 旧 token（iat < T）仍被拒；
- `make backup-restore-check` 全绿（含新增第四步）。
