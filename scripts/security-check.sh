#!/usr/bin/env bash
# Step 12 安全检查：依赖审计（pnpm audit）+ 镜像清单与 digest 固定 +
# 容器/Dockerfile 配置扫描（trivy；数据库不可达时降级为非致命提示）。
# 退出码：依赖存在高危（high/critical）→ 1；其余问题以警告呈现。
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== 1/3 依赖审计（pnpm audit --prod） =="
# R10 fail-closed：此前 '|| true' 把一切失败吞成空 JSON（0 漏洞假象）。
# pnpm audit 退出码语义：0 = 无发现；1 = 有发现（含低于 audit-level 的）；
# >1 = 命令/网络级失败。现在 0/1 都走正常解析（发现由 METADATA 判定），
# 仅 >1 视为审计不可用——fail closed 拒绝放行。
set +e
AUDIT=$(pnpm audit --prod --json 2>/tmp/kb-audit-err.log)
AUDIT_EXIT=$?
set -e
if [ "$AUDIT_EXIT" -gt 1 ]; then
  echo "pnpm audit 命令失败（exit=$AUDIT_EXIT，网络或 registry 不可达）——fail-closed：" >&2
  tail -5 /tmp/kb-audit-err.log >&2 || true
  rm -f /tmp/kb-audit-err.log
  exit 1
fi
rm -f /tmp/kb-audit-err.log
METADATA=$(printf '%s' "$AUDIT" | python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
    v = d.get('metadata', {}).get('vulnerabilities', {})
    print(json.dumps({k: v.get(k, 0) for k in ['info','low','moderate','high','critical']}))
except Exception:
    print('{}')
")
echo "漏洞计数：$METADATA"
HIGH=$(printf '%s' "$METADATA" | python3 -c "
import json, sys
v = json.load(sys.stdin)
print(v.get('high', 0) + v.get('critical', 0))
")
if [ "$HIGH" != "0" ]; then
  echo "存在 high/critical 依赖漏洞（--prod 范围）：" >&2
  printf '%s' "$AUDIT" | python3 -c "
import json, sys
d = json.load(sys.stdin)
for name, adv in (d.get('advisories') or {}).items():
    sev = adv.get('severity')
    if sev in ('high', 'critical'):
        print(f\"  {adv.get('module_name')} [{sev}] {adv.get('title')} (via {adv.get('url')})\")
" >&2 || true
  exit 1
fi

echo "== 2/3 镜像清单与 digest 固定 =="
docker compose --env-file .env -f infra/compose/docker-compose.yml images \
  --format "{{.Repository}}:{{.Tag}} {{.ID}}" 2>/dev/null | sort | uniq || \
  docker images --format "{{.Repository}}:{{.Tag}} {{.ID}}" | grep -E "kb-|opensearch|postgres|rustfs|keycloak|clamav|node|python" | sort | uniq
echo "（compose 以 tag 固定版本；digest 级固定属生产发布基线，见 runbook）"

echo "== 3/3 配置扫描（trivy config；漏洞库仅镜像扫描需要） =="
if command -v trivy >/dev/null 2>&1; then
  trivy config --severity HIGH,CRITICAL --skip-dirs node_modules,apps/web/.next,packages/*/dist,apps/api/dist . 2>&1 | tail -20 || true
else
  echo "trivy 未安装：跳过配置扫描（非致命）"
fi
echo "== security-check 完成 =="
