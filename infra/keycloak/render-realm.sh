#!/bin/sh
# 产品化 P0-1（ADR-0006）：Keycloak realm 首启导入前渲染模板（compose 一次性容器）。
# 身份管理服务账号的密钥不入库——模板里是占位符，由 KEYCLOAK_IDENTITY_CLIENT_SECRET 注入。
# 只接受小写十六进制：避免特殊字符破坏 sed 替换或 realm JSON。
set -eu

: "${KEYCLOAK_IDENTITY_CLIENT_SECRET:?KEYCLOAK_IDENTITY_CLIENT_SECRET 未设置——先运行 make env 生成根目录 .env}"
: "${WEB_PUBLIC_URL:?WEB_PUBLIC_URL 未设置——例如 http://localhost:3300}"
case "$KEYCLOAK_IDENTITY_CLIENT_SECRET" in
  *[!a-f0-9]*|'')
    echo 'KEYCLOAK_IDENTITY_CLIENT_SECRET 必须是小写十六进制串' >&2
    exit 1
    ;;
esac
case "$WEB_PUBLIC_URL" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *)
    echo 'WEB_PUBLIC_URL 仅允许本机 http 地址（如 http://localhost:3300）' >&2
    exit 1
    ;;
esac
case "$WEB_PUBLIC_URL" in
  *'&'*|*'|'*|*'\'*)
    echo 'WEB_PUBLIC_URL 含非法字符' >&2
    exit 1
    ;;
esac

out=/rendered/realm-kb-local.json
sed -e "s/__KB_IDENTITY_CLIENT_SECRET__/${KEYCLOAK_IDENTITY_CLIENT_SECRET}/g" \
    -e "s|__WEB_PUBLIC_URL__|${WEB_PUBLIC_URL}|g" \
  /template/realm.json.tpl > "$out"
chmod 644 "$out"
echo "realm template rendered"
