#!/usr/bin/env bash
# Step 12 恢复演练（make backup-restore-check）。
# 证明链：备份产物 → 可恢复出等价的 PG（文档/ACL/Wiki 血缘/索引代际行）、
# RustFS（对象字节）与 OpenSearch（mapping 重放 + 从 PG 全量重建 chunk）。
# 任何一步校验失败即非零退出；演练全程不写生产卷/库（PG 用临时库、
# RustFS 用临时卷+临时容器、OS 用临时索引）。
set -euo pipefail
cd "$(dirname "$0")/.."

BACKUP_DIR="${1:-$(ls -dt backups/backup-* | head -1)}"
if [ -z "$BACKUP_DIR" ] || [ ! -f "$BACKUP_DIR/pg.dump" ]; then
  echo "找不到备份目录（${BACKUP_DIR}）；先运行 scripts/backup.sh" >&2
  exit 2
fi
echo "[drill] 使用备份：$BACKUP_DIR"
(cd "$BACKUP_DIR" && shasum -a 256 -c SHA256SUMS >/dev/null && echo "[drill] SHA256SUMS 校验通过")

# macOS bash 3.2 的 source <(...) 静默失效：显式逐键读取 .env
envval() { grep -m1 "^$1=" .env 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'"; }
PG_USER="${POSTGRES_USER:-$(envval POSTGRES_USER)}"
PG_DB="${POSTGRES_DB:-$(envval POSTGRES_DB)}"
RUSTFS_ACCESS_KEY="${RUSTFS_ACCESS_KEY:-$(envval RUSTFS_ACCESS_KEY)}"
RUSTFS_SECRET_KEY="${RUSTFS_SECRET_KEY:-$(envval RUSTFS_SECRET_KEY)}"
PG_USER="${PG_USER:-kb}"
PG_DB="${PG_DB:-knowledge_base}"
PG_CONTAINER="${PG_CONTAINER:-kb-postgres-1}"
DRILL_DB="kb_drill_$(date +%s)"
REPORT="$BACKUP_DIR/drill-report.md"
TMP_RUSTFS=""
# 演练库 DSN（TCP 直连，需要密码：与 .env 的 DATABASE_URL 同源，只换库名）
DB_URL=$(grep '^DATABASE_URL=' .env | cut -d= -f2- | tr -d '"' | tr -d "'")
DRILL_URL="${DB_URL%/*}/$DRILL_DB"
{
  echo "# 恢复演练报告（Step 12）"
  echo ""
  echo "- 时间：$(date -Iseconds)"
  echo "- 备份：${BACKUP_DIR}（SHA256SUMS 校验通过）"
  echo ""
} > "$REPORT"

cleanup() {
  docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d postgres -qc \
    "DROP DATABASE IF EXISTS $DRILL_DB" 2>/dev/null || true
  [ -n "${TMP_RUSTFS:-}" ] && rm -rf "$TMP_RUSTFS" || true
  docker rm -f kb-drill-rustfs >/dev/null 2>&1 || true
  docker volume rm kb_drill_rustfs >/dev/null 2>&1 || true
  rm -rf "$TMP_RUSTFS" || true
}
trap cleanup EXIT

# ---- 1. PostgreSQL：恢复到临时库并逐表对账 ----
echo "[drill] 1/3 PostgreSQL 恢复 → $DRILL_DB"
docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d postgres -qc \
  "CREATE DATABASE $DRILL_DB"
docker exec -i "$PG_CONTAINER" pg_restore -U "$PG_USER" --no-owner -d "$DRILL_DB" \
  < "$BACKUP_DIR/pg.dump"

# space / space_acl / source_acl_effective：产品化 P0-2 的空间模型（最后一个是视图——
# pg_dump 会连同定义一起备份，这里比对它的行数，确认恢复后空间继承仍然生效）
TABLES="tenant space source_document source_version source_acl space_acl document_ir raw_chunk \
query_visibility_manifest index_generation index_tombstone outbox job document_deletion revocation_journal \
wiki_page wiki_claim wiki_claim_source_ref wiki_dependency_edge wiki_review_decision \
security_audit_log query_run query_evidence source_acl_effective"
{
  echo "## PostgreSQL（恢复库 $DRILL_DB 逐表对账）"
  echo ""
  echo "| 表 | 生产 | 恢复 | 一致 |"
  echo "|---|---|---|---|"
} >> "$REPORT"
PG_FAIL=0
for t in $TABLES; do
  a=$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -t -A -c "SELECT count(*) FROM $t")
  b=$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$DRILL_DB" -t -A -c "SELECT count(*) FROM $t")
  if [ "$a" = "$b" ]; then mark="✓"; else mark="**✗**"; PG_FAIL=1; fi
  echo "| $t | $a | $b | $mark |" >> "$REPORT"
done
# Wiki 血缘可读性抽查：claim → 来源 ref → 页面 Join 在恢复库上可查
LIN=$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$DRILL_DB" -t -A -c \
  "SELECT count(*) FROM wiki_claim c JOIN wiki_claim_source_ref r ON r.claim_id=c.claim_id JOIN wiki_page p ON p.page_id=c.page_id")
echo "" >> "$REPORT"
echo "Wiki 血缘 Join（claim→source_ref→page）恢复库可查行数：$LIN" >> "$REPORT"
if [ "$PG_FAIL" = "1" ]; then echo "[drill] PG 对账失败"; exit 1; fi
echo "[drill] PG 对账通过（含 Wiki 血缘 Join=${LIN}）"

# ---- 1.5 撤销回放演练（ADR-0010）：在演练库上验证「恢复不复活已撤销状态」 ----
# 演练内容（不写生产库）：
#   a. 在演练库注入一条假撤销 journal（tenant:a、专用 doc_id、未来时间）；
#   b. 模拟快照回滚：manifest 解除阻断、登记删除；
#   c. 执行回放（restoreReplay.ts 指向演练库）；
#   d. 断言：manifest 重新 blocked=true、登记补回。
echo "[drill] 1.5 撤销回放（ADR-0010）→ $DRILL_DB"
DRILL_DOC="doc:drill-revoke-$$"
docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$DRILL_DB" -qc "
  INSERT INTO source_document(tenant_id, doc_id, authority_level, space_id)
  VALUES ('tenant:a', '$DRILL_DOC', 'normal', 'default')
  ON CONFLICT (tenant_id, doc_id) DO NOTHING;
  INSERT INTO source_version(tenant_id, doc_id, version_id, content_hash, storage_key, status)
  VALUES ('tenant:a', '$DRILL_DOC', 'ver:drill', 'sha256:drill', 'drill/x', 'tombstoned')
  ON CONFLICT (tenant_id, doc_id, version_id) DO NOTHING;
  INSERT INTO revocation_journal(event_type, tenant_id, doc_id, version_id, content_hash, actor)
  VALUES ('document.deleted', 'tenant:a', '$DRILL_DOC', 'ver:drill', 'sha256:drill', 'drill');
  INSERT INTO query_visibility_manifest(tenant_id, doc_id, blocked)
  VALUES ('tenant:a', '$DRILL_DOC', true)
  ON CONFLICT (tenant_id, doc_id) DO UPDATE SET blocked = true;
  UPDATE query_visibility_manifest SET blocked = false WHERE tenant_id = 'tenant:a' AND doc_id = '$DRILL_DOC';
"
REPLAY_OUT=$(cd apps/api && DATABASE_URL="$DRILL_URL" \
  pnpm exec tsx src/scripts/restoreReplay.ts --backup-ts "2000-01-01T00:00:00+08:00" 2>&1)
echo "$REPLAY_OUT"
{
  echo ""
  echo "## 撤销回放（ADR-0010）"
  echo ""
  echo '```'
  echo "$REPLAY_OUT"
  echo '```'
} >> "$REPORT"
BLOCKED=$(docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$DRILL_DB" -t -A -c \
  "SELECT blocked FROM query_visibility_manifest WHERE tenant_id = 'tenant:a' AND doc_id = '$DRILL_DOC'")
if [ "$BLOCKED" != "t" ]; then
  echo "[drill] 撤销回放失败：文档未重新阻断"
  exit 1
fi
echo "[drill] 撤销回放通过（$DRILL_DOC 重新 blocked）"

# ---- 2. RustFS：备份恢复到临时卷 + 一次性容器，对象数与字节对账 ----
echo "[drill] 2/3 RustFS 对象恢复"
TMP_RUSTFS=$(mktemp -d)
tar xzf "$BACKUP_DIR/rustfs.tgz" -C "$TMP_RUSTFS"
docker volume create kb_drill_rustfs >/dev/null
docker run --rm -v kb_drill_rustfs:/data -v "$TMP_RUSTFS":/src node:26-alpine \
  sh -c "cp -a /src/. /data/"
# RustFS 以非 root(10001:10001) 运行：与 compose 的 rustfs-perm 同款属主修正
docker run --rm -v kb_drill_rustfs:/data postgres:16.16-alpine \
  sh -c "chown -R 10001:10001 /data"
RUSTFS_IMAGE=$(docker inspect kb-rustfs-1 --format '{{.Config.Image}}')
docker run -d --name kb-drill-rustfs \
  -p 49090:9000 -p 49091:9001 \
  -e RUSTFS_VOLUMES=/data \
  -e RUSTFS_ADDRESS=0.0.0.0:9000 \
  -e RUSTFS_CONSOLE_ADDRESS=0.0.0.0:9001 \
  -e RUSTFS_CONSOLE_ENABLE=false \
  -e RUSTFS_ACCESS_KEY="${RUSTFS_ACCESS_KEY:-kb-rustfs}" \
  -e RUSTFS_SECRET_KEY="${RUSTFS_SECRET_KEY:-kb-local-dev-rustfs}" \
  -v kb_drill_rustfs:/data "$RUSTFS_IMAGE" >/dev/null
for i in $(seq 1 30); do
  if curl -sf http://localhost:49090/health >/dev/null 2>&1; then break; fi
  sleep 1
done
S3_OUT=$(cd apps/api && pnpm exec tsx src/scripts/drillS3Verify.ts \
  --prod "${S3_PROD_ENDPOINT:-http://localhost:9000}" --drill http://localhost:49090 2>&1)
echo "$S3_OUT"
{
  echo ""
  echo "## RustFS（一次性容器 49090 + 临时卷恢复）"
  echo ""
  echo '```'
  echo "$S3_OUT"
  echo '```'
} >> "$REPORT"
echo "$S3_OUT" | grep -q "抽样字节一致" || { echo "[drill] RustFS 对账失败"; exit 1; }
docker rm -f kb-drill-rustfs >/dev/null
docker volume rm kb_drill_rustfs >/dev/null

# ---- 3. OpenSearch：mapping 重放 + 从恢复库全量重建 chunk ----
echo "[drill] 3/3 OpenSearch 重建（mapping + chunk）"
# DRILL_URL 已在文件头推导（ADR-0010 撤销回放也用它）
OS_OUT=$(cd apps/api && pnpm exec tsx src/scripts/drillOsRebuild.ts \
  --database "$DRILL_URL" \
  --mappings "../../$BACKUP_DIR/os-mappings.json" 2>&1)
echo "$OS_OUT"
{
  echo ""
  echo "## OpenSearch（临时索引重建）"
  echo ""
  echo '```'
  echo "$OS_OUT"
  echo '```'
} >> "$REPORT"
echo "$OS_OUT" | grep -q "smartcn" || { echo "[drill] OS 重建失败"; exit 1; }

{
  echo ""
  echo "## 结论"
  echo ""
  echo "- PostgreSQL 文档/ACL/Wiki 血缘/索引代际：逐表一致 ✓"
  echo "- RustFS 对象：数量一致 + 抽样字节一致 ✓"
  echo "- OpenSearch：mapping 重放 + 从恢复库全量重建（chunk 数与 hash 一致）+ smartcn 可用 ✓"
  echo "- 演练未写入任何生产卷/库（临时库/卷/容器/索引均已清理）"
} >> "$REPORT"
echo "[drill] 全部通过；报告：$REPORT"
