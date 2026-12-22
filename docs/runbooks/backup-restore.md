# Runbook：备份与恢复（Step 12）

> 事实基线：**PG 是唯一权威存储**（文档元数据/版本/ACL/DocumentIR/raw_chunk
> 含向量/Wiki 血缘/索引代际/审计/**撤销台账**），**RustFS 存不可变原文**，
> **OpenSearch 是可从 PG 全量重建的派生索引**。因此恢复优先级：
> PG → **撤销回放（ADR-0010）** → RustFS → OpenSearch（重建）。
>
> **恢复语义（ADR-0010，2026-12-13）**：恢复以「当前撤销状态」为准——备份时刻
> 之后发生的删除/禁用（记录在 `revocation_journal`，随备份带走）在 PG 恢复后
> **必须重放**：已删文档保持不可见、被禁用用户的旧 token 仍被拒。不回放就放流量
> 等于让撤销被快照回滚。回放幂等（栅栏只升不降、阻断标记重复无害）。

## 1. 备份

```bash
make backup        # = scripts/backup.sh
```

产物（`backups/backup-<ts>/`）：

| 文件 | 内容 | 恢复语义 |
|---|---|---|
| `pg.dump` | pg_dump -Fc 全库 | 文档/ACL/Wiki 血缘/索引代际/审计 |
| `rustfs.tgz` | RustFS 数据卷 tar | 原始文件对象（字节级） |
| `os-mappings.json` | kb-chunks-*/kb-wiki-claims 的 mapping+settings | 索引结构重放（数据从 PG 重建） |
| `os-indices.json` | 索引清单 | 环境对账 |
| `backup-meta.txt` | 行数基线 | 恢复后对账锚点 |
| `SHA256SUMS` | 全部产物 sha256 | 传输/保留完整性 |

建议节奏（试点）：每日一次 + 大批量摄入/代际切换前一次；异地保存至少一份。

## 2. 恢复演练（自动化）

```bash
make backup-restore-check   # = 备份 → scripts/restore-drill.sh 对账
```

演练内容（全程不写生产卷/库）：

1. **PG**：`pg_restore` 到临时库 `kb_drill_<ts>`，对 22 个对象逐个行数对账
   （空间模型加入之前是 19 张表；现在多了 `space`、`space_acl` 两张表与视图 `source_acl_effective`——
   视图也进清单，恢复后它的行数不一致就说明文档的空间归属或空间规则有缺失），
   并执行 claim→source_ref→page 三表 Join 验证血缘可读；
2. **RustFS**：解包到临时卷、起一次性 RustFS 容器（49090），对象数与
   生产一致、抽样对象 sha256 字节一致；
3. **OpenSearch**：按备份 mapping 重放临时索引 `kb-drill-<ts>`，从恢复库
   raw_chunk 全量重建 chunk 文档，核对数量与抽样 chunk_hash，验证
   smartcn 分词可用，随后清理临时索引。

任何一步失败脚本非零退出；报告写入备份目录 `drill-report.md`。

## 3. 真实灾难恢复（整机丢失后）

```bash
# 前置：新机器装好 docker/pnpm，clone 仓库，恢复 .env（凭据）
make up                                        # 起基础设施（数据卷为空）
docker compose --env-file .env -f infra/compose/docker-compose.yml stop api ingestion-worker web

# 1) PG
docker exec -i kb-postgres-1 pg_restore -U kb --no-owner -d kb < backups/<ts>/pg.dump

# 2) 撤销回放（ADR-0010）：备份时刻之后的删除/禁用重放，防止快照复活已删内容与已失效凭证
cd apps/api && DATABASE_URL=<恢复库> pnpm exec tsx src/scripts/restoreReplay.ts \
  --backup-ts "<备份目录 backup-meta.txt 的 date= 值>"

# 3) RustFS（停容器 → 换卷内容 → 起容器）
docker compose --env-file .env -f infra/compose/docker-compose.yml stop rustfs
docker run --rm -v kb_rustfs_data:/data -v "$PWD/backups/<ts>":/backup node:26-alpine \
  sh -c "rm -rf /data/* && tar xzf /backup/rustfs.tgz -C /data"
docker compose --env-file .env -f infra/compose/docker-compose.yml start rustfs

# 4) OpenSearch：从 PG 全量重建（蓝绿重建即恢复路径）
pnpm --filter @kb/api run reindex:env --force   # 或 make 后按 bluegreen-rollback.md §1

# 5) 验证
make migrate && make reconcile && make eval-ci && make eval-security
```

恢复验证清单：
- [ ] `make reconcile` 5 项检查通过（文档数/chunk 数/ACL 抽样/当前版本数）；
- [ ] **撤销回放已执行**（ADR-0010）：`revocation_replay` 最新一行的 `backup_meta_ts`
      与本次备份一致；抽查「备份后删除的文档」在恢复库中 `blocked=true`；
- [ ] `make eval-ci` / `make eval-security` 全门禁 PASS；
- [ ] Web 登录后历史文档可检索、引用可打开（抽样）；
- [ ] Wiki 页面与血缘视图可读（若此前有 Wiki）；
- [ ] 审计表行数与备份元数据一致（追加-only 表只增不减）。

## 4. 保留与安全

- 备份含全部原文与 ACL：按最高密级保管，传输走加密通道；
- 建议保留 7×每日 + 4×每周 + 3×每月；销毁需登记；
- Keycloak realm（测试身份）不随业务备份走：卷丢失后由模板
  `infra/keycloak/realm-kb-local.json.tpl` 在首次启动时重新导入（ADR-0006 §6）。
  **边界**：模板只含固定测试身份——在控制台或 Keycloak 管理台新建的用户/组只存在于
  卷 `kb_keycloak_data`，不在备份范围内，丢失后须重建；生产 IdP 替换后由其自身备份承接。

## 5. 已知边界（试点）

- 演练对账为「行数 + 抽样字节/hash」级，不是全量逐行 diff（PG dump 本身
  保证逻辑一致性，抽样用于快速发现方向性错误）；
- OpenSearch 快照仓库（snapshot API）未启用：单机试点下「PG 重建」即
  恢复路径；跨集群迁移再评估 snapshot 方案；
- 备份期间不停写入：pg_dump 取事务一致快照；RustFS 卷 tar 与 PG 快照
  之间可能存在极小时间窗差异（原文对象晚于元数据到达时，重新上传即自愈）。
