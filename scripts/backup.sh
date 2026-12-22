#!/usr/bin/env bash
# Step 12 备份：PostgreSQL（pg_dump -Fc）+ RustFS 数据卷（tar）+ OpenSearch
# mapping/settings（JSON）。产物目录含 SHA256SUMS（恢复演练与保留策略锚点）。
# 用法：scripts/backup.sh [输出目录（缺省 backups/backup-<ts>）]
set -euo pipefail
cd "$(dirname "$0")/.."

OUT="${1:-backups/backup-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT"

PG_CONTAINER="${PG_CONTAINER:-kb-postgres-1}"
PG_USER="${POSTGRES_USER:-kb}"
PG_DB="${POSTGRES_DB:-kb}"
# 本地 compose 的 OS 未开启安全插件（无鉴权）；生产开启后在此处注入凭据。
# 注：macOS bash 3.2 的 source <(...) 进程替换静默失效，故显式逐键读取。
envval() { grep -m1 "^$1=" .env 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'"; }
[ -f .env ] && PG_USER="$(envval POSTGRES_USER || true)${POSTGRES_USER:+$POSTGRES_USER}"
if [ -f .env ]; then
  PG_USER="$(envval POSTGRES_USER)"
  PG_DB="$(envval POSTGRES_DB)"
  OS_NODE="$(envval OPENSEARCH_NODE)"
fi
PG_USER="${PG_USER:-kb}"
PG_DB="${PG_DB:-knowledge_base}"
OS_NODE="${OS_NODE:-http://localhost:19200}"
OS_AUTH=()
if [ -n "${OPENSEARCH_USER:-}" ]; then
  OS_AUTH=(-u "$OPENSEARCH_USER:${OPENSEARCH_PASSWORD:-}")
fi

echo "[backup] PostgreSQL → $OUT/pg.dump"
docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -d "$PG_DB" -Fc > "$OUT/pg.dump"

echo "[backup] RustFS 数据卷 → $OUT/rustfs.tgz"
docker run --rm -v kb_rustfs_data:/data:ro -v "$(cd "$OUT" && pwd)":/backup \
  node:26-alpine tar czf /backup/rustfs.tgz -C /data .

echo "[backup] OpenSearch mappings/settings → $OUT/os-mappings.json"
curl -sS ${OS_AUTH[@]+"${OS_AUTH[@]}"} "$OS_NODE/kb-chunks-*/_mapping" -o "$OUT/.tmp-map.json"
curl -sS ${OS_AUTH[@]+"${OS_AUTH[@]}"} "$OS_NODE/kb-chunks-*/_settings" -o "$OUT/.tmp-set.json"
python3 - "$OUT" << 'PYEOF'
import json, sys, glob, os
out = sys.argv[1]
maps = json.load(open(os.path.join(out, ".tmp-map.json")))
sets = json.load(open(os.path.join(out, ".tmp-set.json")))
merged = {}
for idx, m in maps.items():
    merged.setdefault(idx, {})["mappings"] = m.get("mappings", m)
for idx, st in sets.items():
    merged.setdefault(idx, {})["settings"] = st.get("settings", st)
json.dump(merged, open(os.path.join(out, "os-mappings.json"), "w"), ensure_ascii=False, indent=1)
os.remove(os.path.join(out, ".tmp-map.json"))
os.remove(os.path.join(out, ".tmp-set.json"))
PYEOF

echo "[backup] 索引清单 → $OUT/os-indices.json"
curl -sS ${OS_AUTH[@]+"${OS_AUTH[@]}"} "$OS_NODE/_cat/indices?format=json" \
  -o "$OUT/os-indices.json"

echo "[backup] 元数据清单 → $OUT/backup-meta.txt"
{
  echo "date=$(date -Iseconds)"
  echo "pg_container=$PG_CONTAINER"
  echo "pg_db=$PG_DB"
  echo "pg_dump_bytes=$(wc -c < "$OUT/pg.dump" | tr -d ' ')"
  echo "rustfs_tgz_bytes=$(wc -c < "$OUT/rustfs.tgz" | tr -d ' ')"
  docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -t -c \
    "SELECT 'source_version=' || count(*) FROM source_version;
     SELECT 'raw_chunk_active=' || count(*) FROM raw_chunk WHERE state='active';
     SELECT 'wiki_claim=' || count(*) FROM wiki_claim;
     SELECT 'revocation_journal=' || count(*) FROM revocation_journal;"
} > "$OUT/backup-meta.txt"

(cd "$OUT" && shasum -a 256 pg.dump rustfs.tgz os-mappings.json os-indices.json backup-meta.txt > SHA256SUMS)
echo "[backup] 完成：$OUT"
cat "$OUT/backup-meta.txt"
