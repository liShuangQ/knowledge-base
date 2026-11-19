-- Step 13（可选实验）：GraphRAG 对照实验的图表（设计 §9.3 可选层）。
-- 原则（与 wiki_* 一致）：
-- - 图是可重建的派生视图：删表不丢原文知识；重建 = 从 document_ir 重新抽取；
-- - 边是图的最小权限单元：每条边携带唯一来源 (doc,version,block)——
--   查询期 ACL 继承 = 该来源过 PDP + manifest 终审（任一必需来源不可见则整条缺席）；
-- - 实体只经可见边出场：实体身份（名称/别名）本身可能泄露受限文档的存在，
--   因此「实体可见 = 至少一条可见边提到它」，绝不单独投影实体；
-- - 不做全局摘要/社区结构：只有受控 Local Search（k 跳上限），无跨安全域聚合。
CREATE TABLE IF NOT EXISTS graph_entity (
  tenant_id       text NOT NULL,
  entity_id       text NOT NULL,
  canonical_name  text NOT NULL,
  entity_type     text NOT NULL DEFAULT 'concept',   -- document|code|concept
  aliases         text[] NOT NULL DEFAULT '{}',
  extractor       text NOT NULL,                     -- deterministic-graph-v1 | provider 模型名
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_id)
);

CREATE TABLE IF NOT EXISTS graph_edge (
  tenant_id   text NOT NULL,
  edge_hash   text NOT NULL,       -- sha256(tenant|src|dst|relation|doc|version|block)：重放幂等键
  src_entity  text NOT NULL,
  dst_entity  text NOT NULL,
  relation    text NOT NULL,       -- mentions | co_occurs_with | ...
  confidence  double precision NOT NULL DEFAULT 1,
  doc_id      text NOT NULL,       -- 来源血缘（证据定位）
  version_id  text NOT NULL,
  block_id    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, edge_hash)
);

CREATE INDEX IF NOT EXISTS graph_edge_src_idx ON graph_edge (tenant_id, src_entity);
CREATE INDEX IF NOT EXISTS graph_edge_dst_idx ON graph_edge (tenant_id, dst_entity);
CREATE INDEX IF NOT EXISTS graph_edge_doc_idx ON graph_edge (tenant_id, doc_id, version_id);
