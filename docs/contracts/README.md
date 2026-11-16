# 契约目录（Contract-First）

## 原则

1. **契约先行**：跨进程 / 跨语言边界（API ↔ Worker ↔ Web ↔ 检索）的数据结构先定义契约，再写实现。
2. **单一事实源**：契约以本目录为源头；生成物（OpenAPI 文档、TypeScript / Python 类型）进入
   `packages/contracts/`，生成物不手改。
3. **版本化**：契约变更必须递增版本；parser / chunker / embedding 相关变更必须新建索引代际
   （设计 §4.5、§4.6），不得在原索引上静默混写。
4. **兼容性**：只做加性变更；破坏性变更新建版本号并保留旧版本读取能力，直到旧索引代际退役。

## 当前契约

| 契约 | 位置 | 版本 | 状态 |
|---|---|---|---|
| DocumentIR | [`document-ir.schema.json`](document-ir.schema.json) | v1（`ir_version=1`） | 初始版（Step 0）；Step 4 解析器落地时启用并冻结字段语义 |
| OpenAPI / 健康 / 错误 / Job 状态 | 待定 | — | 计划于 Step 1 落地 |

## DocumentIR v1 要点

- 顶层必填：`ir_version`、`doc_id`、`version_id`、`parser`、`content_hash`、`language`、`blocks`、`quality`。
- `blocks[]` 是唯一正文载体：block 类型、章节路径、页码、bbox、表格定位、语言、置信度、来源对象。
- `provenance` 区分 `extracted` / `ocr` / `vision_model`：「看到的内容」与「推测的内容」分开保存（设计 §4.4）。
- `confidence` 用于质量路由，不作为答案正确性的概率。
- 原文、DocumentIR、chunk、Wiki、Graph 使用同一证据定位体系（页码 / bbox / 表格单元格 / 文本偏移）。
