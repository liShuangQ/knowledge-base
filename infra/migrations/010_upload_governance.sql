-- Step 3：上传治理 —— 租户配额、上传/扫描元数据、版本状态机触发器
-- 状态机转换集与设计 §4.2 一致；TS 侧 lib/stateMachine.ts 维护同一映射，
-- 由 test/state-machine.test.ts 对本文件做一致性断言（防止两侧漂移）。

ALTER TABLE tenant
  ADD COLUMN quota_total_bytes BIGINT NOT NULL DEFAULT 2147483648,
  ADD COLUMN quota_max_files   INT    NOT NULL DEFAULT 1000;

ALTER TABLE source_version
  ADD COLUMN original_filename TEXT,
  ADD COLUMN size_bytes        BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN declared_mime     TEXT,
  ADD COLUMN detected_family   TEXT,
  ADD COLUMN extension         TEXT,
  ADD COLUMN uploaded_by       TEXT,
  ADD COLUMN scan_engine       TEXT,
  ADD COLUMN scan_verdict      TEXT NOT NULL DEFAULT 'pending'
    CHECK (scan_verdict IN ('pending','clean','infected','unavailable')),
  ADD COLUMN scan_detail       TEXT;

-- 配额用量聚合（按租户 SUM(size_bytes) / COUNT(*)）的热路径
CREATE INDEX idx_source_version_tenant_size ON source_version(tenant_id);

-- 版本状态机触发器：任何代码路径（含手工 SQL）都不得绕过设计 §4.2 的转换集；
-- 纵深防御：TS 服务层先校验，数据库兜底拒绝。
CREATE OR REPLACE FUNCTION enforce_version_status_transition() RETURNS trigger
AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.status = 'uploaded'         AND NEW.status = 'quarantined')
    OR (OLD.status = 'quarantined'      AND NEW.status = 'scanning')
    OR (OLD.status = 'scanning'         AND NEW.status IN ('rejected', 'parsing'))
    OR (OLD.status = 'parsing'          AND NEW.status IN ('quality_review', 'quality_checked', 'failed'))
    OR (OLD.status = 'quality_review'   AND NEW.status IN ('quality_checked', 'failed'))
    OR (OLD.status = 'quality_checked'  AND NEW.status = 'indexing')
    OR (OLD.status = 'indexing'         AND NEW.status IN ('published', 'failed'))
    OR (OLD.status = 'published'        AND NEW.status IN ('superseded', 'blocked'))
    OR (OLD.status = 'blocked'          AND NEW.status IN ('indexing', 'tombstoned'))
    OR (OLD.status = 'failed'           AND NEW.status = 'parsing')
  ) THEN
    RAISE EXCEPTION '非法状态转换: % -> %（设计 §4.2）', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_version_status ON source_version;
CREATE TRIGGER trg_version_status
  BEFORE UPDATE OF status ON source_version
  FOR EACH ROW
  EXECUTE FUNCTION enforce_version_status_transition();
