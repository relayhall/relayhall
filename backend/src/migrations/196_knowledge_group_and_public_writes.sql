-- 196_knowledge_group_and_public_writes.sql
-- Group knowledge writer delegation (GQ2), Group public/shared writer grants (GQ3),
-- and proposal target binding for 0s revocation across all write paths (GQ5 / R2-B1).

-- ── 1. Per-Group Knowledge Writers (GQ2 ★ A) ──
CREATE TABLE IF NOT EXISTS group_knowledge_writers (
  group_id     UUID        NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  account_id   UUID        NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  granted_by   UUID        REFERENCES principals(id) ON DELETE SET NULL,
  reason       TEXT        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 2000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ,
  PRIMARY KEY (group_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_group_knowledge_writers_account
  ON group_knowledge_writers (account_id);

CREATE INDEX IF NOT EXISTS idx_group_knowledge_writers_expires
  ON group_knowledge_writers (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_group_knowledge_writer_is_account()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_kind   TEXT;
  v_parent UUID;
  v_group  TEXT;
BEGIN
  SELECT kind, parent_principal_id INTO v_kind, v_parent
    FROM principals WHERE id = NEW.account_id;
  IF v_kind IS DISTINCT FROM 'human' OR v_parent IS NOT NULL THEN
    RAISE EXCEPTION 'group_knowledge_writers.account_id (%) must be a parentless human Account', NEW.account_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT kind INTO v_group
    FROM principals WHERE id = NEW.group_id;
  IF v_group IS DISTINCT FROM 'group' THEN
    RAISE EXCEPTION 'group_knowledge_writers.group_id (%) must be a Group principal', NEW.group_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_group_knowledge_writer_is_account ON group_knowledge_writers;
CREATE TRIGGER trg_group_knowledge_writer_is_account
  BEFORE INSERT OR UPDATE ON group_knowledge_writers
  FOR EACH ROW EXECUTE FUNCTION enforce_group_knowledge_writer_is_account();


-- ── 2. Group-Level Public / Shared Area Writers (GQ3 ★ A) ──
CREATE TABLE IF NOT EXISTS knowledge_public_group_writers (
  source_id    UUID        NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  scope        TEXT        NOT NULL DEFAULT 'organisation' CHECK (scope IN ('organisation')),
  group_id     UUID        NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  added_by     UUID        REFERENCES principals(id) ON DELETE SET NULL,
  reason       TEXT        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 20 AND 2000),
  approval_id  UUID        REFERENCES approvals(id) ON DELETE SET NULL,
  added_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ,
  PRIMARY KEY (source_id, scope, group_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_public_group_writers_group
  ON knowledge_public_group_writers (group_id);

CREATE INDEX IF NOT EXISTS idx_knowledge_public_group_writers_expires
  ON knowledge_public_group_writers (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_knowledge_public_group_writer_is_group()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_kind   TEXT;
  v_status TEXT;
BEGIN
  SELECT kind, status INTO v_kind, v_status
    FROM principals WHERE id = NEW.group_id;
  IF v_kind IS DISTINCT FROM 'group' THEN
    RAISE EXCEPTION 'knowledge_public_group_writers.group_id (%) must be a Group principal (kind = group)', NEW.group_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'knowledge_public_group_writers.group_id (%) must be an active Group principal', NEW.group_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_knowledge_public_group_writer_is_group ON knowledge_public_group_writers;
CREATE TRIGGER trg_knowledge_public_group_writer_is_group
  BEFORE INSERT OR UPDATE ON knowledge_public_group_writers
  FOR EACH ROW EXECUTE FUNCTION enforce_knowledge_public_group_writer_is_group();


-- ── 3. Proposal Target Binding for 0s Revocation on Preview & Commit (R2-B1) ──
CREATE TABLE IF NOT EXISTS knowledge_write_proposal_targets (
  proposal_id         UUID         PRIMARY KEY,
  source_id           UUID         NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  acting_principal_id UUID         NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  resolved_kind       TEXT         NOT NULL CHECK (resolved_kind IN ('personal', 'project', 'group', 'base', 'public')),
  resolved_stable_id  UUID,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT knowledge_write_proposal_targets_shape CHECK (
    (resolved_kind IN ('group', 'project') AND resolved_stable_id IS NOT NULL)
    OR (resolved_kind IN ('personal', 'base', 'public') AND resolved_stable_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_knowledge_write_proposal_targets_source
  ON knowledge_write_proposal_targets (source_id, created_at);
