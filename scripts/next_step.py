#!/usr/bin/env python3
"""只读解析实施计划 §1 进度表，输出当前应执行的 Step。不写入任何状态。

计划文档路径解析顺序：
1. 环境变量 KB_PLAN（若指定则必须存在）
2. 仓库根目录 doc/ 下的同名计划文件（本仓库实际位置）
3. 仓库根目录下的同名计划文件（计划文档假定的原始位置）

使用约定：
- action: execute → 执行该 Step；continue → 续做未完成部分；await_signoff → 停下等人工签收；
  blocked → 报告阻塞原因；drift → 输出漂移报告；done → 主计划完成；skip_optional → 可选 Step 未启用。
- 脚本只做判定，不做签收，也不能替代 §0.4 的证据检查；任何情况下不得改写 §1 表。
"""
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLAN_CANDIDATES = [
    ROOT / "doc" / "企业级知识库_可运行实施计划与AI任务包.md",
    ROOT / "企业级知识库_可运行实施计划与AI任务包.md",
]
ROW = re.compile(
    r"^\|\s*(\d{1,2})\s*\|([^|]*)\|([^|]*)\|"
    r"\s*`\[(.)\]`\s*\|\s*`\[(.)\]`\s*\|([^|]*)\|\s*([^|]*)\|"
)
ACTION = {" ": "execute", "~": "continue", "x": "await_signoff", "!": "blocked"}


def resolve_plan() -> Path:
    env = os.environ.get("KB_PLAN")
    if env:
        path = Path(env)
        if path.is_file():
            return path
        sys.exit(json.dumps({"error": f"KB_PLAN 指定的计划文件不存在: {env}"}, ensure_ascii=False))
    for path in PLAN_CANDIDATES:
        if path.is_file():
            return path
    sys.exit(json.dumps({"error": "未找到实施计划文档（doc/ 或仓库根目录）"}, ensure_ascii=False))


def load_rows(plan: Path):
    rows = []
    for line in plan.read_text(encoding="utf-8").splitlines():
        m = ROW.match(line.strip())
        if m:
            rows.append({
                "step": int(m.group(1)),
                "name": m.group(2).strip(),
                "ai": m.group(4),
                "human": m.group(5),
                "commit": m.group(6).strip(),
                "note": m.group(7).strip(),
            })
    if not rows:
        sys.exit(json.dumps({"error": "进度表解析失败：请检查 §1 表格式"}, ensure_ascii=False))
    return sorted(rows, key=lambda r: r["step"])


def main():
    rows = load_rows(resolve_plan())
    current = next((r for r in rows if r["human"] != "x"), None)
    if current is None:
        print(json.dumps({"step": None, "action": "done"}, ensure_ascii=False))
        return

    drift = []
    for r in rows:
        if r["step"] < current["step"] and (r["ai"] != "x" or r["human"] != "x"):
            drift.append(f"Step {r['step']} 出现在 Step {current['step']} 之前但未双签")
        if r["step"] > current["step"] and (r["ai"] == "x" or r["human"] == "x"):
            drift.append(f"Step {r['step']} 越级完成，而 Step {current['step']} 尚未签收")
    if drift:
        print(json.dumps({
            "step": current["step"],
            "action": "drift",
            "reason": "；".join(drift),
        }, ensure_ascii=False))
        return

    if current["step"] == 13 and "启用" not in current["note"]:
        print(json.dumps({"step": 13, "action": "skip_optional"}, ensure_ascii=False))
        return

    print(json.dumps({
        "step": current["step"],
        "name": current["name"],
        "ai_status": f"[{current['ai']}]",
        "human_signed": f"[{current['human']}]",
        "action": ACTION.get(current["ai"], "drift"),
        "note": current["note"],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
