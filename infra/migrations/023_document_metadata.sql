-- 产品化 P0-3：文档标签与自定义元数据（最小集）。
-- tags：标签集合（去重后的字符串数组）；meta：自定义键值（对象，值一律是字符串）。
-- 两列都带缺省值，存量文档自动是「没有标签、没有元数据」，不需要回填。
ALTER TABLE source_document
  ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS meta jsonb  NOT NULL DEFAULT '{}';

-- 按标签筛选：GIN 索引支持 tags @> ARRAY[...]（包含某个标签）
CREATE INDEX IF NOT EXISTS idx_source_document_tags
  ON source_document USING gin (tags);
