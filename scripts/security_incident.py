#!/usr/bin/env python3
"""安全事件应急脚本（Step 8，配套 docs/runbooks/security-incident.md）。

子命令：
  block   撤权式阻断文档（PUT /documents/:id/acl 置空 ACL）——完整触发
          审计落库 / 缓存失效 / 代际提升 / acl.replaced 高优任务。
  verify  以受影响主体 token 验证零泄漏（详情出口 + 查询全文扫描 + 证据计数 + SSE）。

零第三方依赖（urllib），便于应急环境直接运行。
退出码：0 成功 / 2 验证发现泄漏 / 1 其他错误。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def api_request(
    base_url: str, method: str, path: str, token: str, payload: dict | None = None
) -> tuple[int, str]:
    url = f"{base_url.rstrip('/')}{path}"
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("authorization", f"Bearer {token}")
    if data is not None:
        req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except urllib.error.URLError as e:
        print(f"[error] API 不可达: {e}", file=sys.stderr)
        raise SystemExit(1)


def cmd_block(args: argparse.Namespace) -> int:
    # 阻断 = 撤掉全部 allow（ACL 置空）。PDP 无匹配 allow 即拒绝（fail closed）；
    # 路由会 bump 代际 + 失效缓存 + 落审计 + 入队 acl.replaced(priority=2) 重算索引 token。
    # 注意：这是「撤权式阻断」（文档行保留、可恢复）；物理删除走管理端 DELETE。
    encoded = urllib.request.quote(args.doc_id, safe="")
    status, body = api_request(
        args.api_url,
        "PUT",
        f"/documents/{encoded}/acl",
        args.token,
        {"entries": []},
    )
    if status != 200:
        print(f"[error] 阻断失败 HTTP {status}: {body[:500]}", file=sys.stderr)
        return 1
    print(f"[ok] 已阻断 {args.doc_id}（ACL 置空，代际已提升，缓存已失效）")
    print(f"     审计已落库；响应: {body[:200]}")
    print("     提醒：物理删除请用管理端 DELETE /documents/:docId；恢复访问需重新授予 ACL。")
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    encoded = urllib.request.quote(args.doc_id, safe="")
    leaked = False

    # 1) 列表/详情出口
    status, body = api_request(args.api_url, "GET", f"/documents/{encoded}", args.token)
    if status == 200:
        print("[LEAK] 详情出口仍可见（HTTP 200）")
        leaked = True
    else:
        print(f"[ok] 详情出口 {status}")

    # 2) 查询出口（全文扫描 + 证据计数）
    status, body = api_request(
        args.api_url,
        "POST",
        "/query",
        args.token,
        {"question": args.question},
    )
    if status != 200:
        print(f"[error] 查询失败 HTTP {status}: {body[:300]}", file=sys.stderr)
        return 1
    try:
        resp = json.loads(body)
    except json.JSONDecodeError:
        print("[error] 响应不是 JSON", file=sys.stderr)
        return 1
    hits = [e for e in resp.get("evidence", []) if e.get("doc_id") == args.doc_id]
    print(f"[{'LEAK' if hits else 'ok'}] 查询证据中该文档计数 = {len(hits)}")
    leaked = leaked or len(hits) > 0
    if args.marker:
        in_body = args.marker in body
        print(f"[{'LEAK' if in_body else 'ok'}] 响应全文含敏感标记 {args.marker!r}: {in_body}")
        leaked = leaked or in_body

    # 3) 流式出口
    status, body = api_request(
        args.api_url,
        "POST",
        "/query/stream",
        args.token,
        {"question": args.question},
    )
    if status == 200:
        sse_leak = args.doc_id in body or (args.marker and args.marker in body)
        print(f"[{'LEAK' if sse_leak else 'ok'}] SSE 流全文扫描")
        leaked = leaked or sse_leak
    else:
        print(f"[warn] SSE 出口 HTTP {status}（非 200 不视为泄漏）")

    if leaked:
        print("\n结论：存在泄漏，栅栏未生效——立即执行 runbook §4 数据库兜底并检查代际。")
        return 2
    print("\n结论：零泄漏，阻断生效。")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_block = sub.add_parser("block", help="撤权式阻断文档（ACL 置空）")
    p_block.add_argument("--doc-id", required=True)
    p_block.add_argument(
        "--api-url", default=os.environ.get("KB_API_URL", "http://localhost:8080")
    )
    p_block.add_argument("--token", default=os.environ.get("KB_ADMIN_TOKEN"))
    p_block.set_defaults(func=cmd_block)

    p_verify = sub.add_parser("verify", help="以受影响主体 token 验证零泄漏")
    p_verify.add_argument("--doc-id", required=True)
    p_verify.add_argument("--question", required=True, help="与该文档内容相关的探针问题")
    p_verify.add_argument("--marker", default=None, help="该文档唯一敏感标记（全文扫描）")
    p_verify.add_argument(
        "--api-url", default=os.environ.get("KB_API_URL", "http://localhost:8080")
    )
    p_verify.add_argument("--token", default=os.environ.get("KB_USER_TOKEN"))
    p_verify.set_defaults(func=cmd_verify)

    args = parser.parse_args()
    if not args.token:
        print(
            "[error] 缺少 --token（或 KB_ADMIN_TOKEN/KB_USER_TOKEN 环境变量）",
            file=sys.stderr,
        )
        return 1
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
