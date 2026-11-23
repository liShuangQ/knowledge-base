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
PARSER_VERSION = "1.1.0"

MANIFEST_LIMIT = 200
_READ_CHUNK = 1024 * 1024


def _read_entry_capped(
    zf: zipfile.ZipFile, info: zipfile.ZipInfo, hard_cap: int
) -> bytes:
    """分块读取单个条目并做增量限额（H2 炸弹防护）。

    此前 zf.read() 把条目全量解进内存后才检查总量——中央目录声明的
    file_size 可被伪造（压缩流实际可产出远超声明的数据），声明校验
    形同虚设。现在：
    - 实际读出量超过声明 file_size 的 150%（+1KB 容差）即中断——
      元数据欺骗的可靠信号；
    - 累计超过绝对上限 hard_cap（总量余量）即中断。
    断流即停止消费压缩流，不再继续解压。
    """
    declared_cap = int(info.file_size * 1.5) + 1024
    chunks: list[bytes] = []
    got = 0
    with zf.open(info) as fp:
        while True:
            chunk = fp.read(_READ_CHUNK)
            if not chunk:
                break
            chunks.append(chunk)
            got += len(chunk)
            if got > declared_cap:
                raise ValueError(
                    f"ZIP 条目实际展开超过声明大小（疑似炸弹）: 条目 {info.filename!r}"
                )
            if got > hard_cap:
                raise ValueError("ZIP 实际展开总量超限（疑似炸弹）")
    return b"".join(chunks)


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
            # H2：分块增量读——超限在解压过程中即中断，不再全量进内存后才发现
            entry_bytes = _read_entry_capped(
                zf, info, ctx.config.max_zip_total_uncompressed - total_read
            )
            total_read += len(entry_bytes)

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
