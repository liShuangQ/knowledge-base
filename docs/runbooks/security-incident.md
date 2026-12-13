# 安全事件应急处理 Runbook：越权 / 泄露 / 撤权（Step 8）

> 适用场景：发现或怀疑文档被越权访问、内容泄露、需要对某文档/某主体立即止血。
> 目标：**先阻断（同步），后清理（异步），再验证（零泄漏），最后复盘（审计）**。
> 全程不需要停机；所有阻断都是数据库内同步栅栏。

## 0. 一分钟止血（最快路径）

```bash
# 用管理员 token 立即阻断文档（同事务竖栅栏：manifest.blocked + fencing_token++）
python3 scripts/security_incident.py block \
  --doc-id "doc:被泄露的文档" \
  --api-url http://localhost:8080 \
  --token "$ADMIN_TOKEN" \
  --reason "incident IR-2026-11-17-01"
```

阻断生效的瞬间（响应 200 即已提交事务）：

- 所有查询/流式查询不再返回该文档的任何 chunk（检索 token + manifest 终审 + PDP 三重兜底）；
- 旧 evidence_id 立即 404（打开时逐条复核）；
- 普通用户列表/详情/预览立即 404；
- 安全查询缓存被租户级失效（且键含 authz_generation，代际已提升，机制上不可能命中旧值）；
- OpenSearch 物理删除由 apply_tombstone 任务异步执行（priority=1，先于一切摄入任务）。

## 1. 场景处置矩阵

| 场景 | 立即动作 | 验证 | 后续 |
|---|---|---|---|
| 单文档泄露 | `block`（§0） | `verify` 零命中 | 评估重发版或永久删除；导出审计 |
| 某主体不应再有权限（撤权） | 管理端 `PUT /documents/:id/acl` 移除对应 allow（或加 deny） | 该主体 verify 零命中 + 旧引用 404 | 检查其会话内历史引用是否被复制出系统 |
| 整租户事件 | 逐文档 block，或下线租户（`UPDATE tenant SET status='inactive' WHERE tenant_id='tenant:xx'` → PDP tenant_inactive 全拒；注意列名是 `status` 不是 `enabled`） | 跨租户探测零返回 | 法务保全：security_audit_log 只增不减；恢复用 `UPDATE tenant SET status='active'` |
| 注入内容试图操纵答案 | 无需应急动作（防线自动删 claim）；确认 `make test-injection` 绿 | 检查该文档证据是否仍按授权可见（可见是正确行为） | 若内容本身违规 → 走单文档泄露流程 block |
| tombstone 任务失败（清理卡死） | **不需要额外动作**：阻断来自同步栅栏，不依赖物理清理 | verify 仍零命中 | 管理端 `GET /admin/jobs?status=dead` → `POST /admin/jobs/:id/retry` |

## 2. 验证（必须做，不能"推定已阻断"）

```bash
# 用受影响主体的 token 验证零泄漏（期望：no_evidence / 无该文档证据 / 旧引用 404）
python3 scripts/security_incident.py verify \
  --doc-id "doc:被泄露的文档" \
  --question "与该文档内容相关的探针问题" \
  --api-url http://localhost:8080 \
  --token "$AFFECTED_USER_TOKEN"

# 证据级验证：取事件前记录的 evidence_id，期望 404
curl -s -o /dev/null -w "%{http_code}\n" \
  -H "Authorization: Bearer $AFFECTED_USER_TOKEN" \
  "http://localhost:8080/query/evidence/<evidence_id>"
```

判定标准（与 `make test-revocation` 相同）：

1. 响应全文不含该文档唯一敏感标记（零泄漏断言，见共享库注意事项）；
2. evidence 数组中该 doc_id 计数为 0；
3. 事件前的 evidence_id 打开返回 404。

## 3. 审计与复盘

```bash
# 拉取安全审计（追加-only；含 access.denied / acl.replaced / document.deleted / ...）
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://localhost:8080/admin/security-audit?limit=200"
```

- 审计行只含 tenant/principal/action/resource_id/decision/原因码/request_id——
  不含原文，可安全导出到事件报告；
- 保留期与防篡改导出属 Step 12 范围；当前为单表追加-only（应用层无 UPDATE/DELETE 路径）。

## 4. 直连数据库兜底（API 不可用时）

```sql
-- 阻断文档（等价 DELETE 路由的栅栏部分；物理清理需事后补跑任务）
UPDATE query_visibility_manifest
   SET blocked = true, fencing_token = fencing_token + 1, updated_at = now()
 WHERE tenant_id = 'tenant:a' AND doc_id = 'doc:被泄露的文档';

-- 提升租户授权代际（使所有安全缓存键失效）
UPDATE principal_authz_state
   SET authz_generation = authz_generation + 1, last_seen_at = now()
 WHERE tenant_id = 'tenant:a';
```

> 注：进程内安全查询缓存以代际为键成分，代际提升后旧键必然 miss；
> `invalidateTenant` 的显式失效只在 API 进程内发生——直连 DB 兜底时必须同步提升代际。

## 5. 红线

- 不得以删除日志/清理审计行的方式"消除影响"（审计表设计为追加-only）；
- 不得通过前端隐藏或通知模型"忽略该文档"来处置（授权只在服务端代码）；
- 事件期间的一切操作都要能在 security_audit_log 与 request_id 间对上。

## 6. 撤销生效窗口口径（组变更/停用，H2 固化）

组成员身份取自 access token 的 claims（`kb_worker`/`resolvePrincipal` 只落档不修正），
因此**撤销组/停用成员后，已签发的 access token 在剩余寿命内仍携带旧组**：

- access token 寿命 `accessTokenLifespan=900s`（15 分钟）→ 组撤销最长
  **15 分钟后**随 token 刷新自然生效；
- 会话层：SSO idle `ssoSessionIdleTimeout=1800s`、会话最长
  `ssoSessionMaxLifespan=28800s`（8h，与 Web BFF Cookie `MAX_AGE` 对齐）；
  Web BFF 到期自动以 refresh token 续期，续期时拿到新 claims。

处置要求：

1. **15 分钟内必须生效的撤销**：除移除组外，同步 bump 授权代际
   （`POST /admin/authz/bump`，按 principal 或组）——缓存以代际为键，
   提升后即使旧 token 仍在寿命内，查询结果也 miss 旧权限；
2. **立即生效**：走文档级手段（删除/撤版/ACL 替换 + bump），或 Keycloak
   侧 revoke 该用户会话——端点是 **`POST /admin/realms/kb-local/users/{id}/logout`**。
   必须用 POST：`DELETE` 形式返回 404，且不注销任何会话；
3. **优先走控制台**（产品化 P0-1，ADR-0006）：在「身份与权限」里改组成员、禁用、
   重置密码会自动落身份变更栅栏并注销会话，旧 access token 立即失效，不需要手工 bump。
   直接在 Keycloak 里改则没有栅栏，只有上面第 1–2 条的窗口口径；
4. 生产收紧建议：把 `accessTokenLifespan` 降到 300s 以内，或对关键资源
   走 token introspection（见 ADR-0005）。
