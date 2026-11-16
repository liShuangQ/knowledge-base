#!/usr/bin/env python3
"""Step 0 验收脚本：检查工程骨架关键文件与目录是否存在、DocumentIR schema 是否合法 JSON、
AGENTS.md 是否包含执行协议关键规则。

只读检查，不写入任何状态；进度台账以实施计划 §1 进度总表为准。
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

REQUIRED_DIRS = [
    "docs/adr",
    "docs/contracts",
    "docs/runbooks",
    "apps/api",
    "apps/web",
    "apps/ingestion-worker",
    "packages/contracts",
    "packages/retrieval",
    "packages/agent-harness",
    "packages/policy",
    "packages/telemetry",
    "infra/compose",
    "infra/opensearch",
    "infra/keycloak",
    "infra/migrations",
    "tests/fixtures",
    "tests/security",
    "tests/e2e",
    "tests/eval",
    "scripts",
]

REQUIRED_FILES = [
    "AGENTS.md",
    "README.md",
    "Makefile",
    ".gitignore",
    ".env.example",
    "package.json",
    "pnpm-workspace.yaml",
    "docs/adr/0001-stack-and-scope.md",
    "docs/contracts/README.md",
    "docs/contracts/document-ir.schema.json",
    "scripts/verify_step0.py",
    "scripts/next_step.py",
]

# AGENTS.md 必须包含的执行协议关键规则（Step 0 验收要求）
AGENTS_REQUIRED_RULES = [
    "不可绕过权限",
    "一次一个 Step",
    "§0.3 判定",
]


def check() -> int:
    failures = []

    for d in REQUIRED_DIRS:
        if not (ROOT / d).is_dir():
            failures.append(f"缺少目录: {d}")

    for f in REQUIRED_FILES:
        if not (ROOT / f).is_file():
            failures.append(f"缺少文件: {f}")

    agents_path = ROOT / "AGENTS.md"
    if agents_path.is_file():
        agents_text = agents_path.read_text(encoding="utf-8")
        for rule in AGENTS_REQUIRED_RULES:
            if rule not in agents_text:
                failures.append(f"AGENTS.md 缺少执行协议规则关键词: {rule}")

    schema_path = ROOT / "docs" / "contracts" / "document-ir.schema.json"
    if schema_path.is_file():
        try:
            schema = json.loads(schema_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            failures.append(f"document-ir.schema.json 不是合法 JSON: {exc}")
        else:
            if not isinstance(schema, dict):
                failures.append("document-ir.schema.json 顶层必须是 JSON 对象")
            else:
                for key in ("$schema", "title", "type", "properties"):
                    if key not in schema:
                        failures.append(f"document-ir.schema.json 缺少顶层字段: {key}")
                props = schema.get("properties", {})
                for key in ("doc_id", "version_id", "parser", "content_hash", "blocks", "quality"):
                    if key not in props:
                        failures.append(f"document-ir.schema.json 缺少属性定义: {key}")

    if failures:
        print("verify_step0: FAIL")
        for item in failures:
            print(f"  [FAIL] {item}")
        return 1

    print("verify_step0: PASS")
    print(f"  目录 {len(REQUIRED_DIRS)} 项、文件 {len(REQUIRED_FILES)} 项均存在")
    print("  document-ir.schema.json 为合法 JSON 且含 DocumentIR 核心字段")
    print(
        f"  AGENTS.md 包含全部 {len(AGENTS_REQUIRED_RULES)} 条执行协议关键词: "
        + "、".join(AGENTS_REQUIRED_RULES)
    )
    return 0


if __name__ == "__main__":
    sys.exit(check())
