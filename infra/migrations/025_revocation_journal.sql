-- ADR-0010：撤销台账（revocation journal）——备份恢复后重放撤销，防止快照复活已删内容/已失效凭证。
-- 三类事件：document.deleted / document.purged / identity.fenced。
-- 追加-only（触发器拒绝 UPDATE/DELETE）；回放语义幂等（栅栏取 max、阻断/栅栏标记重复执行无害）。
-- 只记 id、时间戳、内容哈希与栅栏值，不含原文——与安全审计同边界（硬规则 8）。
CREATE TABLE IF NOT EXISTS revocation_journal (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type     TEXT NOT NULL CHECK (event_type IN ('document.deleted','document.purged','identity.fenced')),
  tenant_id      TEXT NOT NULL,
  -- document.*：doc 定位与登记内容；identity.fenced：principal_id + token_not_before
  doc_id         TEXT,
  version_id     TEXT,
  content_hash   TEXT,
  principal_id   TEXT,
  token_not_before BIGINT,
  actor          TEXT NOT NULL,
  event_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_revocation_journal_event
  ON revocation_journal (event_type, tenant_id, event_at DESC);
CREATE INDEX IF NOT EXISTS idx_revocation_journal_fence
  ON revocation_journal (tenant_id, principal_id, token_not_before DESC)
  WHERE event_type = 'identity.fenced';

-- 追加-only：与 security_audit_log 同机制（批次 3 会给审计表补同款触发器，本表先行落地）
CREATE OR REPLACE FUNCTION kb_journal_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'revocation_journal 追加-only：禁止 %', TG_OP;
END $$;

DROP TRIGGER IF EXISTS trg_journal_append_only ON revocation_journal;
CREATE TRIGGER trg_journal_append_only
  BEFORE UPDATE OR DELETE ON revocation_journal
  FOR EACH ROW EXECUTE FUNCTION kb_journal_append_only();

-- 回放流水：一次恢复回放动作本身留痕（who/when/how far）
CREATE TABLE IF NOT EXISTS revocation_replay (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  backup_meta_ts TIMESTAMPTZ NOT NULL,
  replayed_until TIMESTAMPTZ NOT NULL,
  replayed_events INT NOT NULL,
  restored_by    TEXT NOT NULL,
  replayed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
