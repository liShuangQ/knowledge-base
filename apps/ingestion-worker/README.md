# ingestion-worker（Step 4：混合解析与 DocumentIR）

Python 解析 Worker：消费 PostgreSQL `job` 表的 `parse_version` 任务（与 TS API
执行器共用同一张表、同一套 `FOR UPDATE SKIP LOCKED` 认领协议，按 `job_type`
分工互不争抢），把扫描通过的原文解析为 DocumentIR v1 并推进版本状态机
（`parsing → quality_checked | quality_review | failed`）。发布与索引属 Step 5。

## 格式矩阵（设计 §4.1，ADR-0004 完整版；音视频除外）

| 家族   | 扩展名                                   | 解析要点                                                              |
| ------ | ---------------------------------------- | --------------------------------------------------------------------- |
| 文本   | txt / md / html / json / xml / csv / tsv | UTF-8 强制、标题层级、表格、HTML 剔除不可见内容                       |
| Office | docx / xlsx / pptx                       | 标题/段落/表格保序、页眉页脚、批注、公式显示值、演讲者备注、幻灯片=页 |
| PDF    | pdf（文本/扫描/混合）                    | 阅读顺序 + 页码 + bbox；扫描页 200dpi → tesseract OCR（词级置信度）   |
| 图片   | png / jpg / webp / tif / tiff            | OCR + 像素 bbox + image_ref 尺寸                                      |
| 邮件   | eml / msg                                | 信头、正文、附件逐个 clamd 扫描后递归解析（附件血缘 part://）         |
| 压缩包 | zip                                      | 受控展开：条目数/总量/压缩比/穿越/加密复验 + 逐条目扫描 + manifest    |

不支持的格式与伪装文件 fail closed（`failed`），绝不「解析为空但状态成功」。

## 质量门禁与复核

- 空文档（引擎在场仍零文本）→ `failed`
- OCR 均值置信度 < 0.80 → `quality_review`；< 0.35 → `failed`
- 空白页占比 > 0.5、表格行列一致率 < 0.90 → `quality_review`
- OCR 引擎不可用 → 扫描页零文本 + 阻断发布进复核队列（绝不伪造内容）
- 复核队列：`quality_review_item` 表 + `GET/POST /admin/quality-review*`（kb-admin）

## 本地开发

```bash
uv venv --python 3.13 .venv && uv pip install -r requirements.txt
DATABASE_URL= OCR_ENGINE=disabled .venv/bin/python -m pytest tests/ -q   # 单元层
make test-parse    # 容器内全格式解析回归（与生产引擎版本一致）
make test-quality  # 容器内质量门禁 + 真实 PG/S3/clamd 端到端
```

- 引擎指纹（`requirements.txt` 精确锁定 + tesseract apt 版本）属解析语义：
  任何升级必须递增 `PARSE_PIPELINE_VERSION`（与 `packages/contracts/index.js`
  两侧同步，pytest 守卫防漂移）。
- 日志只输出 id / 状态 / 原因码 / 指标，原文与块文本不得进入日志。
