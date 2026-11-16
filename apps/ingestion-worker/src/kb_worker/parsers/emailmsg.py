"""EML / MSG 邮件：信头、正文、附件血缘（设计 §4.1「邮件」行）。

- 信头（发件人/时间/主题/收件人）→ header 块；主题进 section_path 根。
- 正文 text/plain 优先；text/html 走 HTML 子解析（同一受控展开路径）。
- 附件：逐个 clamd 扫描（不可用即 fail closed 抛错），再按扩展名进注册表
  递归解析，块带 附件 血缘（section_path 前缀 + part:// 定位）。
  不支持的附件类型 → annotation 记录清单（父文档仍可解析成功，附件不伪造）。
- 邮件正文是不可信内容：块文本原样保留，不做任何「智能修补」。
"""
from __future__ import annotations

import email
import email.policy
import io
from email.message import EmailMessage

from ..irschema import Block, ParseOutput, QualityMetrics
from .common import BlockSeq, safe_stem

PARSER_NAME_EML = "eml-native"
PARSER_NAME_MSG = "msg-native"
PARSER_VERSION = "1.0.0"

HEADER_FIELDS = ("From", "To", "Cc", "Date", "Subject", "Message-ID")


def parse_eml(data: bytes, *, ctx) -> ParseOutput:
    try:
        msg = email.message_from_bytes(data, policy=email.policy.default)
    except Exception as err:
        raise ValueError(f"EML 解析失败: {err}") from err
    if not isinstance(msg, EmailMessage):
        msg = email.message_from_bytes(data, policy=email.policy.compat32)
    return _parse_message(
        headers=[(f, msg.get(f)) for f in HEADER_FIELDS if msg.get(f)],
        body_parts=_iter_body_parts(msg),
        attachments=_iter_attachments(msg),
        ctx=ctx, stem="eml",
    )


def parse_msg(data: bytes, *, ctx) -> ParseOutput:
    try:
        import extract_msg

        m = extract_msg.openMsg(io.BytesIO(data))
    except Exception as err:
        raise ValueError(f"MSG 解析失败（损坏或非 Outlook MSG）: {err}") from err
    try:
        headers = []
        if m.subject:
            headers.append(("Subject", m.subject))
        if m.sender:
            headers.append(("From", m.sender))
        if m.to:
            to_value = m.to if isinstance(m.to, str) else ", ".join(m.to)
            headers.append(("To", to_value))
        if m.date:
            headers.append(("Date", str(m.date)))

        body_parts = []
        body = (m.body or "").strip()
        if body:
            body_parts.append(("text/plain", body.encode("utf-8")))

        attachments = []
        for att in m.attachments:
            name = att.longFilename or att.shortFilename or "attachment.bin"
            try:
                attachment_bytes = att.data
            except Exception:
                continue
            mime = _guess_attachment_mime(name)
            attachments.append((name, mime, attachment_bytes))
        return _parse_message(headers=headers, body_parts=body_parts,
                              attachments=attachments, ctx=ctx, stem="msg")
    finally:
        close = getattr(m, "close", None)
        if close:
            close()


def _iter_body_parts(msg):
    for part in msg.walk():
        if part.is_multipart():
            continue
        disp = (part.get_content_disposition() or "").lower()
        if disp == "attachment":
            continue
        ctype = part.get_content_type()
        if ctype in ("text/plain", "text/html"):
            try:
                payload = part.get_content()
                if isinstance(payload, str):
                    yield ctype, payload.encode("utf-8", "replace")
                else:
                    yield ctype, payload
            except Exception:
                continue


def _iter_attachments(msg):
    for part in msg.walk():
        disp = (part.get_content_disposition() or "").lower()
        filename = part.get_filename()
        if disp == "attachment" or filename:
            try:
                payload = part.get_payload(decode=True)
            except Exception:
                payload = None
            if payload is None:
                try:
                    payload = part.get_content()
                    if isinstance(payload, str):
                        payload = payload.encode("utf-8", "replace")
                except Exception:
                    continue
            name = filename or "attachment.bin"
            yield name, part.get_content_type(), payload


def _guess_attachment_mime(name: str) -> str:
    from ..detect import EXTENSION_FAMILY

    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    family = EXTENSION_FAMILY.get(ext)
    if family == "pdf":
        return "application/pdf"
    if family == "image":
        return "image/" + ("jpeg" if ext in ("jpg", "jpeg") else ext)
    if family == "zip":
        return "application/zip"
    if family == "text":
        return "text/plain"
    return "application/octet-stream"


def _parse_message(*, headers, body_parts, attachments, ctx, stem: str) -> ParseOutput:
    seq = BlockSeq(stem)
    blocks: list[Block] = []
    warnings: list[str] = []
    review_reasons: list[dict[str, str]] = []

    subject = next((v for k, v in headers if k == "Subject"), None)
    root_section = [subject] if subject else []

    for field, value in headers:
        value = str(value).strip()
        if value:
            blocks.append(seq.make("hdr", f"{field}: {value}",
                                   section_path=list(root_section)))
    for ctype, payload in body_parts:
        if ctype == "text/plain":
            try:
                text = payload.decode("utf-8")
            except UnicodeDecodeError:
                warnings.append("邮件正文存在非 UTF-8 片段，已按替换字符保留")
                text = payload.decode("utf-8", "replace")
            for para in text.strip().splitlines():
                para = para.strip()
                if para:
                    blocks.append(seq.make("p", para, section_path=list(root_section)))
        elif ctype == "text/html":
            from . import parse_bytes

            sub = parse_bytes(payload, "html", ctx.child())
            for i, blk in enumerate(sub.blocks, start=1):
                blocks.append(_embed_block(blk, f"{stem}-html-{i:04d}",
                                           ["正文(HTML)"], f"{stem}://body"))
            review_reasons.extend(sub.review_reasons)

    # 附件血缘：扫描 → 解析（或登记为不可解析附件）
    for idx, (name, mime, payload) in enumerate(attachments, start=1):
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
        # 逐附件安全扫描（fail closed：clamd 不可用抛 ClamdUnavailableError）
        signature = ctx.clamd_scan(payload)
        if signature:
            raise ValueError(
                f"附件检出恶意内容（{signature}）——整封邮件 fail closed"
            )
        stem_part = safe_stem(f"att{idx}-{name}")
        blocks.append(seq.make(
            "ann",
            f"附件 {idx}: name={name} mime={mime} bytes={len(payload)}",
            section_path=list(root_section) + ["附件"],
            source_object=f"{stem}://attachments/{idx}",
            provenance="extracted",
        ))
        from ..detect import EXTENSION_FAMILY

        if ext in EXTENSION_FAMILY:
            from . import parse_bytes

            sub = parse_bytes(payload, ext, ctx.child())
            for j, blk in enumerate(sub.blocks, start=1):
                blocks.append(_embed_block(
                    blk, f"{stem}-{stem_part}-{j:04d}",
                    ["附件", name], f"{stem}://attachments/{idx}",
                ))
            review_reasons.extend(sub.review_reasons)
            warnings.extend(
                f"附件[{name}] {r['code']}" for r in sub.review_reasons
            )
        else:
            review_reasons.append({
                "code": "attachment_unsupported",
                "detail": f"附件 {name}（{mime}）不在支持矩阵内，仅登记清单不解析",
            })

    metrics = QualityMetrics(
        text_char_count=sum(len(b.text) for b in blocks),
        block_count=len(blocks),
    )
    return ParseOutput(blocks=blocks, metrics=metrics,
                       engine_notes={"warnings": "; ".join(warnings)},
                       review_reasons=review_reasons)


def _embed_block(blk: Block, block_id: str, section_prefix: list[str],
                 source_object: str) -> Block:
    """把子解析块并入父文档：重打 block_id、前缀 section、指向来源部件；
    子块的 text_offset 属于子文本流，对父文档无意义，去掉。"""
    return Block(
        block_id=f"blk:{block_id}",
        type=blk.type,
        text=blk.text,
        provenance=blk.provenance,
        confidence=blk.confidence,
        section_path=[*section_prefix, *(blk.section_path or [])],
        heading_level=blk.heading_level,
        page=blk.page,
        bbox=blk.bbox,
        table_ref=blk.table_ref,
        image_ref=blk.image_ref,
        language=blk.language,
        source_object=source_object,
    )
