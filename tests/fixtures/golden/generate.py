#!/usr/bin/env python3
"""生成 Step 4 golden fixtures（确定性产物，二进制也提交入库）。

运行：在 apps/ingestion-worker venv 中
  .venv/bin/python tests/fixtures/golden/generate.py

- 文本类 fixtures 内容固定（手工文本）；
- Office/PDF/图片 fixtures 用库生成后注入固定内容；
- scanned.pdf 通过「文本 PDF → 200dpi 栅格化 → 贴回空白 PDF」构造，
  保证是无文本层的纯扫描件；
- message.msg 若第三方样例缺失则跳过（解析测试对缺失样例显式 skip）。
"""
from __future__ import annotations

import io
import json
import os
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))

TXT = """企业差旅管理制度（试行）

第一章 总则

第一条 为规范员工差旅行为，控制差旅成本，制定本制度。
本制度适用于公司全体正式员工。

第二条 差旅申请须提前三个工作日在 OA 系统提交。

第二章 住宿标准

第三条 一线城市住宿标准为每晚 500 元，二线城市为每晚 400 元。
"""

MD = """# 差旅报销制度

## 住宿标准

一线城市住宿标准为每晚 500 元。

- 发票必须为增值税专用发票
- 超标部分需部门负责人审批

## 交通标准

| 城市 | 交通上限（元/天） | 备注 |
| --- | --- | --- |
| 北京 | 200 | 含市内交通 |
| 杭州 | 150 | 不含机场大巴 |

### 报销时限

费用发生后 30 日内提交报销单。
"""

HTML = """<!DOCTYPE html>
<html>
<head>
  <title>员工手册</title>
  <style>body { font-size: 14px; }</style>
  <script>var hiddenPayload = "secret-token-should-not-appear";</script>
</head>
<body>
  <h1>员工手册</h1>
  <p>欢迎加入公司。本手册描述基本行为规范。</p>
  <div hidden>隐藏内容不应被抽取 HIDDEN-CONTENT-XYZ</div>
  <div style="display:none">样式隐藏内容 DISPLAY-NONE-XYZ</div>
  <h2>考勤</h2>
  <p>工作时间为 9:00 至 18:00。</p>
  <ul>
    <li>迟到三次扣除全勤奖</li>
    <li>请假需提前一天申请</li>
  </ul>
  <table>
    <tr><th>级别</th><th>年假（天）</th></tr>
    <tr><td>P5</td><td>10</td></tr>
    <tr><td>P6</td><td>15</td></tr>
  </table>
  <pre><code>git clone https://example.internal/repo.git</code></pre>
</body>
</html>
"""

JSON_OBJ_ARRAY = json.dumps(
    [
        {"city": "北京", "hotel_cap": 500, "traffic_cap": 200},
        {"city": "杭州", "hotel_cap": 400, "traffic_cap": 150},
        {"city": "成都", "hotel_cap": 350, "traffic_cap": 120},
    ],
    ensure_ascii=False,
    indent=2,
)

XML = """<?xml version="1.0" encoding="UTF-8"?>
<policy>
  <meta>
    <version>2026-11</version>
    <owner>财务部</owner>
  </meta>
  <rules>
    <rule id="r1">
      <name>住宿上限</name>
      <limit currency="CNY">500</limit>
    </rule>
    <rule id="r2">
      <name>交通上限</name>
      <limit currency="CNY">200</limit>
    </rule>
  </rules>
</policy>
"""

CSV = "城市,住宿上限（元/晚）,交通上限（元/天）\n北京,500,200\n杭州,400,150\n成都,350,120\n"

TSV = "城市\t住宿上限\t交通上限\n北京\t500\t200\n杭州\t400\t150\n"

EICAR = (
    "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"
)


def write_text(name: str, content: str) -> None:
    with open(os.path.join(HERE, name), "w", encoding="utf-8") as fh:
        fh.write(content)


def make_text_pdf(lines_by_page: list[list[str]]) -> bytes:
    """生成文本型 PDF（reportlab + UnicodeCIDFont STSong-Light）。"""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    from reportlab.pdfgen import canvas

    try:
        pdfmetrics.getFont("STSong-Light")
    except KeyError:
        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))

    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    for lines in lines_by_page:
        y = 72.0
        for line in lines:
            has_cjk = any(ord(ch) > 127 for ch in line)
            c.setFont("STSong-Light" if has_cjk else "Helvetica", 12)
            c.drawString(72, A4[1] - y, line)
            y += 24
        c.showPage()
    c.save()
    return buf.getvalue()


def rasterize_pages_to_images(pdf_bytes: bytes, dpi: int = 200) -> list[bytes]:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf_bytes)
    pngs = []
    try:
        for page in doc:
            bitmap = page.render(scale=dpi / 72.0)
            try:
                buf = io.BytesIO()
                bitmap.to_pil().save(buf, format="PNG")
                pngs.append(buf.getvalue())
            finally:
                bitmap.close()
    finally:
        doc.close()
    return pngs


def rasterize_pages_to_jpegs(pdf_bytes: bytes, dpi: int = 200) -> list[bytes]:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(pdf_bytes)
    jpegs = []
    try:
        for page in doc:
            bitmap = page.render(scale=dpi / 72.0)
            try:
                buf = io.BytesIO()
                bitmap.to_pil().save(buf, format="JPEG")
                jpegs.append(buf.getvalue())
            finally:
                bitmap.close()
    finally:
        doc.close()
    return jpegs


def make_scanned_pdf(text_pages: list[list[str]]) -> bytes:
    """文本 PDF → 每页栅格化（JPEG，模拟扫描件）→ 图片贴回新 PDF（无文本层）。"""
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas

    jpegs = rasterize_pages_to_jpegs(make_text_pdf(text_pages))
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=A4)
    for jpg in jpegs:
        c.drawImage(ImageReader(io.BytesIO(jpg)), 0, 0, width=A4[0], height=A4[1])
        c.showPage()
    c.save()
    return buf.getvalue()


def make_docx() -> bytes:
    import docx

    doc = docx.Document()
    doc.add_heading("产品验收标准", level=1)
    doc.add_paragraph("本文档定义核心模块的验收标准与流程。")
    doc.add_heading("功能验收", level=2)
    doc.add_paragraph("所有功能必须有对应的自动化测试。")
    table = doc.add_table(rows=3, cols=2)
    table.style = "Table Grid"
    table.cell(0, 0).text = "模块"
    table.cell(0, 1).text = "用例数"
    table.cell(1, 0).text = "上传"
    table.cell(1, 1).text = "22"
    table.cell(2, 0).text = "解析"
    table.cell(2, 1).text = "18"
    section = doc.sections[0]
    section.header.paragraphs[0].text = "内部资料"
    section.footer.paragraphs[0].text = "第 1 页"
    buf = io.BytesIO()
    doc.save(buf)
    # 注入批注部件（解析器读 word/comments.xml；锚点非必需）
    base = buf.getvalue()
    comments_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:comments xmlns:w="http://schemas.openxmlformats.org/'
        'wordprocessingml/2006/main">'
        '<w:comment w:id="1" w:author="reviewer" w:date="2026-11-01T00:00:00Z">'
        "<w:p><w:r><w:t>此处需要补充性能验收门槛。</w:t></w:r></w:p>"
        "</w:comment></w:comments>"
    )
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(base)) as zin, zipfile.ZipFile(
        out, "w", zipfile.ZIP_DEFLATED
    ) as zout:
        for item in zin.infolist():
            zout.writestr(item, zin.read(item.filename))
        zout.writestr("word/comments.xml", comments_xml)
    return out.getvalue()


def make_xlsx() -> bytes:
    import openpyxl

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "住宿标准"
    ws.append(["城市", "上限（元/晚）"])
    ws.append(["北京", 500])
    ws.append(["杭州", 400])
    ws2 = wb.create_sheet("汇总")
    ws2.append(["指标", "数值"])
    ws2.append(["城市数", "=COUNTA(住宿标准!A2:A3)"])
    ws2.append(["合计", "=SUM(住宿标准!B2:B3)"])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def make_pptx() -> bytes:
    from pptx import Presentation

    prs = Presentation()
    slide1 = prs.slides.add_slide(prs.slide_layouts[0])
    slide1.shapes.title.text = "季度经营汇报"
    slide1.placeholders[1].text = "收入同比增长 12%\n成本下降 3%"
    slide1.notes_slide.notes_text_frame.text = "本页强调增长质量，非规模。"
    layout_blank = prs.slide_layouts[5]
    slide2 = prs.slides.add_slide(layout_blank)
    slide2.shapes.title.text = "分区域数据"
    table_shape = slide2.shapes.add_table(3, 2, 100, 100, 400, 150)
    table = table_shape.table
    table.cell(0, 0).text = "区域"
    table.cell(0, 1).text = "收入（万元）"
    table.cell(1, 0).text = "华东"
    table.cell(1, 1).text = "1200"
    table.cell(2, 0).text = "华南"
    table.cell(2, 1).text = "800"
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


def make_image_png(text_lines: list[str]) -> bytes:
    """文本渲染成 PNG（经 pypdfium2 栅格化，保证字形清晰可 OCR）。"""
    pngs = rasterize_pages_to_images(make_text_pdf([text_lines]), dpi=200)
    return pngs[0]


def make_eml() -> bytes:
    from email.message import EmailMessage

    msg = EmailMessage()
    msg["From"] = "finance@example-corp.com"
    msg["To"] = "staff@example-corp.com"
    msg["Subject"] = "11 月差旅报销截止通知"
    msg["Date"] = "Mon, 02 Nov 2026 09:30:00 +0800"
    msg.set_content("各位同事：\n11 月差旅报销请于 11 月 25 日前提交。\n逾期转入下月处理。")
    msg.add_attachment(
        b"\xe4\xbd\x8f\xe5\xae\xbf\xe6\xa0\x87\xe5\x87\x86\xe8\xa1\xa8.xlsx placeholder",
        maintype="application",
        subtype="octet-stream",
        filename="notice.txt",
    )
    # 第二个附件：真实可解析的 markdown
    md_attachment = "# 附件说明\n\n报销单模板见附件。\n"
    msg.add_attachment(
        md_attachment.encode("utf-8"),
        maintype="text",
        subtype="markdown",
        filename="attachment.md",
    )
    return msg.as_bytes()


def make_zips() -> None:
    with zipfile.ZipFile(os.path.join(HERE, "archive.zip"), "w") as zf:
        zf.writestr("policy.md", MD)
        zf.writestr("cities.csv", CSV)
        zf.writestr("meta.json", JSON_OBJ_ARRAY)
        zf.writestr("notes.txt", TXT)
    # 嵌套 zip（上传门禁与 worker 都必须拒绝）
    inner = io.BytesIO()
    with zipfile.ZipFile(inner, "w") as zf:
        zf.writestr("inner.txt", "inner")
    with zipfile.ZipFile(os.path.join(HERE, "nested.zip"), "w") as zf:
        zf.writestr("inner.zip", inner.getvalue())
        zf.writestr("outer.txt", "outer")
    # EICAR 条目（worker 逐条目扫描必须检出并 fail closed）
    with zipfile.ZipFile(os.path.join(HERE, "eicar.zip"), "w") as zf:
        zf.writestr("clean.txt", "正常条目")
        zf.writestr("eicar.txt", EICAR)


def main() -> int:
    write_text("sample.txt", TXT)
    write_text("sample.md", MD)
    write_text("sample.html", HTML)
    write_text("sample.json", JSON_OBJ_ARRAY)
    write_text("sample.xml", XML)
    write_text("sample.csv", CSV)
    write_text("sample.tsv", TSV)
    write_text("eicar.txt", EICAR)

    _write_bytes("sample.docx", make_docx())
    _write_bytes("sample.xlsx", make_xlsx())
    _write_bytes("sample.pptx", make_pptx())

    _write_bytes(
        "text.pdf",
        make_text_pdf(
            [
                [
                    "差旅管理制度",
                    "",
                    "第一章 总则",
                    "第一条 为规范员工差旅行为、控制差旅成本，制定本制度。",
                    "本制度适用于公司全体正式员工与试用期员工。",
                    "第二条 差旅申请须提前三个工作日在 OA 系统提交，",
                    "经部门负责人与分管副总裁审批后生效。",
                ],
                [
                    "第二章 住宿标准",
                    "第三条 一线城市住宿标准为每晚 500 元，二线城市为每晚 400 元。",
                    "超标部分原则上由个人承担，特殊情况需事前书面审批。",
                    "第四条 交通费用实报实销，单程超过四小时可乘坐一等座。",
                ],
            ]
        ),
    )
    _write_bytes(
        "scanned.pdf",
        make_scanned_pdf(
            [
                ["Scanned Policy Page", "Hotel cap 500 CNY per night"],
                ["Traffic cap 200 CNY per day"],
            ]
        ),
    )
    from pypdf import PdfReader, PdfWriter

    # 混合型：第 1 页文本层，第 2 页扫描图
    writer = PdfWriter()
    for pdf_bytes in (
        make_text_pdf([[
            "Hybrid Document Page One",
            "This page carries a real text layer for extraction.",
            "The second page of this document is a scanned image",
            "without any text layer, so it must be routed to OCR.",
        ]]),
        make_scanned_pdf([["Hybrid Page Two Scanned"]]),
    ):
        for page in PdfReader(io.BytesIO(pdf_bytes)).pages:
            writer.add_page(page)
    hybrid_buf = io.BytesIO()
    writer.write(hybrid_buf)
    _write_bytes("hybrid.pdf", hybrid_buf.getvalue())

    _write_bytes("corrupt.pdf", b"%PDF-1.4\n\x00\x01broken-not-a-pdf")
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas

    blank_buf = io.BytesIO()
    blank_canvas = canvas.Canvas(blank_buf, pagesize=A4)
    blank_canvas.showPage()
    blank_canvas.save()
    _write_bytes("blank.pdf", blank_buf.getvalue())
    _write_bytes("empty.txt", b"")

    # 图片 fixtures（PNG 为主，其余格式从 PNG 转换）
    png = make_image_png(["INVOICE TOTAL 1250.00", "Vendor ACME Corp Ltd"])
    _write_bytes("img_text.png", png)
    from PIL import Image

    image = Image.open(io.BytesIO(png))
    for fmt, name, kw in (
        ("JPEG", "img_text.jpg", {}),
        ("WEBP", "img_text.webp", {"quality": 90}),
        ("TIFF", "img_text.tiff", {"compression": "tiff_jpeg"}),
    ):
        buf = io.BytesIO()
        image.convert("RGB").save(buf, format=fmt, **kw)
        _write_bytes(name, buf.getvalue())
    blank_img = Image.new("RGB", (400, 300), (255, 255, 255))
    buf = io.BytesIO()
    blank_img.save(buf, format="PNG")
    _write_bytes("img_blank.png", buf.getvalue())

    _write_bytes("email.eml", make_eml())
    make_zips()

    print("fixtures generated at", HERE)
    for f in sorted(os.listdir(HERE)):
        if not f.endswith(".py"):
            print(" -", f, os.path.getsize(os.path.join(HERE, f)))
    return 0


def _write_bytes(name: str, data: bytes) -> None:
    with open(os.path.join(HERE, name), "wb") as fh:
        fh.write(data)


if __name__ == "__main__":
    sys.exit(main())
