"""ZIP 受控展开（设计 §4.1「压缩包」行；ADR-0004 完整版）。

- 深度：上传门禁已拒绝嵌套压缩包；worker 侧再限 depth ≤ max_zip_depth（纵深防御）。
- 限额：条目数 / 展开总量 / 压缩比 / 穿越路径名 —— 与上传门禁同参数复验。
- 逐条目 clamd 扫描（fail closed）后按扩展名递归解析；不支持条目只登记清单。
- 清单（manifest）本身是一个块：证据定位可回到 zip://idx/name。
"""
from __future__ import annotations

import io
import zipfile

from ..irschema import Block, ParseOutput, QualityMetrics
from .common import BlockSeq, safe_stem
from .emailmsg import _embed_block

PARSER_NAME = "zip-controlled"
PARSER_VERSION = "1.0.0"

MANIFEST_LIMIT = 200


def parse_zip(data: bytes, *, ctx) -> ParseOutput:
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, Exception) as err:
        raise ValueError(f"ZIP 损坏或无法打开: {err}") from err

    seq = BlockSeq("zip")
    blocks: list[Block] = []
    review_reasons: list[dict[str, str]] = []
    warnings: list[str] = []

    with zf:
        infos = [i for i in zf.infolist() if not i.is_dir()]
        _validate_entries(infos, ctx)

        manifest_lines = [
            f"{i.filename} ({i.file_size} bytes)" for i in infos[:MANIFEST_LIMIT]
        ]
        if len(infos) > MANIFEST_LIMIT:
            manifest_lines.append(f"… 共 {len(infos)} 条（清单截断至 {MANIFEST_LIMIT}）")
        blocks.append(seq.make(
            "ann", "压缩包条目清单:\n" + "\n".join(manifest_lines),
            section_path=["压缩包"],
            source_object="zip://manifest",
        ))

        total_read = 0
        for idx, info in enumerate(infos, start=1):
            entry_bytes = zf.read(info.filename)
            total_read += len(entry_bytes)
            if total_read > ctx.config.max_zip_total_uncompressed:
                raise ValueError("ZIP 实际展开总量超限（疑似炸弹）")

            # 逐条目安全扫描（clamd 不可用抛错 → 任务重试，fail closed）
            signature = ctx.clamd_scan(entry_bytes)
            if signature:
                raise ValueError(f"ZIP 条目检出恶意内容（{signature}）——整包 fail closed")

            ext = info.filename.rsplit(".", 1)[-1].lower() if "." in info.filename else ""
            from ..detect import ARCHIVE_ENTRY_EXTS, EXTENSION_FAMILY

            if ext in ARCHIVE_ENTRY_EXTS:
                raise ValueError(f"ZIP 内嵌套压缩包（受控展开不允许）: 条目 {idx}")
            stem = safe_stem(f"e{idx}-{info.filename}")
            blocks.append(seq.make(
                "ann", f"条目 {idx}: {info.filename} ({len(entry_bytes)} bytes)",
                section_path=["压缩包"],
                source_object=f"zip://{idx}",
            ))
            if ext in EXTENSION_FAMILY:
                if ctx.depth >= ctx.config.max_zip_depth + 1:
                    raise ValueError("受控展开深度超限")
                from . import parse_bytes

                sub = parse_bytes(entry_bytes, ext, ctx.child())
                for j, blk in enumerate(sub.blocks, start=1):
                    blocks.append(_embed_block(
                        blk, f"zip-{stem}-{j:04d}",
                        ["压缩包", info.filename], f"zip://{idx}",
                    ))
                review_reasons.extend(sub.review_reasons)
            else:
                warnings.append(f"条目[{info.filename}] 扩展名 {ext!r} 不在支持矩阵，仅登记清单")

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
    )
    return ParseOutput(blocks=blocks, metrics=metrics,
                       engine_notes={"warnings": "; ".join(warnings[:20])},
                       review_reasons=review_reasons)


def _validate_entries(infos: list[zipfile.ZipInfo], ctx) -> None:
    cfg = ctx.config
    if len(infos) > cfg.max_zip_entries:
        raise ValueError(f"ZIP 条目数超限: {len(infos)} > {cfg.max_zip_entries}")
    total = 0
    for info in infos:
        total += info.file_size
        if total > cfg.max_zip_total_uncompressed:
            raise ValueError(f"ZIP 展开总量超限（>{cfg.max_zip_total_uncompressed} 字节）")
        if info.compress_size > 0 and (
            info.file_size / info.compress_size > cfg.max_zip_compression_ratio
        ):
            raise ValueError(f"ZIP 条目压缩比异常（疑似炸弹）: 条目 {info.filename!r}")
        name = info.filename
        if (
            ".." in name
            or name.startswith("/")
            or "\\" in name
            or "\x00" in name
            or len(name) >= 2 and name[1] == ":"
        ):
            raise ValueError(f"ZIP 条目名疑似路径穿越: 条目 {name!r}")
        if info.flag_bits & 0x1:
            raise ValueError(f"ZIP 含加密条目（fail closed）: 条目 {name!r}")
