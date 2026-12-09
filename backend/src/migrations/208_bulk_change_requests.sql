-- 208_bulk_change_requests.sql — Bulk / Mass Change Requests (E1027 / E1030 / E1055 / E1083, design v1.3).
-- Note: slot 207 (207_tool_registry.sql) is reserved for F9 Slice 1; this migration uses 208 and touches
-- none of 207's constraints or tables. Replay-safe: IF NOT EXISTS, DROP/ADD named constraints, CREATE OR REPLACE FUNCTION.
-- One implicit transaction, no COMMIT. database/init.sql is untouched.

-- ── (1) approvals bulk columns ──────────────────────────────────────────────

ALTER TABLE approvals ADD COLUMN IF NOT EXISTS bulk_mode TEXT;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS bulk_selector JSONB;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS bulk_summary JSONB;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS bulk_target_count INTEGER;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS bulk_snapshot_hash TEXT;

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_bulk_mode_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_bulk_mode_check
  CHECK (bulk_mode IS NULL OR bulk_mode IN ('explicit', 'predicate'));

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_bulk_target_count_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_bulk_target_count_check
  CHECK (bulk_target_count IS NULL OR bulk_target_count > 0);

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_bulk_snapshot_hash_hex;
ALTER TABLE approvals ADD CONSTRAINT approvals_bulk_snapshot_hash_hex
  CHECK (bulk_snapshot_hash IS NULL OR bulk_snapshot_hash ~ '^[0-9a-f]{64}$');

-- Restate 158:113-119 adding the five bulk_* columns so non-change rows keep them NULL.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_change_columns_only;
ALTER TABLE approvals ADD CONSTRAINT approvals_change_columns_only CHECK (
  kind = 'change' OR (
    target_type IS NULL AND target_id IS NULL AND target_objects IS NULL AND change_spec IS NULL
    AND grantee_type IS NULL AND scope_project_ids IS NULL AND scope_report_ids IS NULL
    AND scope_group_ids IS NULL AND requested_lifetime IS NULL AND revert_at IS NULL
    AND reverted_at IS NULL AND applied_at IS NULL AND applied_effect IS NULL AND decider_standing IS NULL
    AND bulk_mode IS NULL AND bulk_selector IS NULL AND bulk_summary IS NULL
    AND bulk_target_count IS NULL AND bulk_snapshot_hash IS NULL)
);

-- ── (2) approval_bulk_items: frozen snapshot + apply outcome ────────────────

CREATE TABLE IF NOT EXISTS approval_bulk_items (
  approval_id UUID NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  object_type TEXT NOT NULL,
  object_id UUID NOT NULL,
  owner_ids UUID[] NOT NULL DEFAULT '{}',
  before_state JSONB NOT NULL,
  filing_eligibility TEXT NOT NULL,
  filing_code TEXT,
  apply_status TEXT NOT NULL DEFAULT 'pending',
  error_code TEXT,
  error_detail TEXT,
  applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (approval_id, ordinal),
  CONSTRAINT approval_bulk_items_unique_object UNIQUE (approval_id, object_type, object_id),
  CONSTRAINT approval_bulk_items_ordinal_check CHECK (ordinal >= 0),
  CONSTRAINT approval_bulk_items_object_type_check CHECK (object_type IN ('task', 'phase')),
  CONSTRAINT approval_bulk_items_before_state_object CHECK (jsonb_typeof(before_state) = 'object'),
  CONSTRAINT approval_bulk_items_filing_eligibility_check CHECK (
    filing_eligibility IN ('actionable', 'skipped_already_at_target', 'skipped_ineligible')
  ),
  CONSTRAINT approval_bulk_items_apply_status_check CHECK (
    apply_status IN ('pending', 'applied', 'skipped_already_at_target', 'skipped_ineligible', 'skipped_drifted', 'failed', 'cancelled')
  ),
  CONSTRAINT approval_bulk_items_non_actionable_terminal CHECK (
    filing_eligibility = 'actionable' OR apply_status = filing_eligibility
  )
);

CREATE INDEX IF NOT EXISTS ix_approval_bulk_items_pending
  ON approval_bulk_items (approval_id, object_id)
  WHERE apply_status = 'pending' AND filing_eligibility = 'actionable';

CREATE INDEX IF NOT EXISTS ix_approval_bulk_items_object_pending
  ON approval_bulk_items (object_type, object_id)
  WHERE apply_status = 'pending' AND filing_eligibility = 'actionable';

-- (C3) Immutability trigger on approval_bulk_items: reject mutations to ANY column
-- except the designated apply-outcome columns (apply_status, error_code, error_detail,
-- applied_at), and allow apply-outcome updates only when leaving 'pending'.
CREATE OR REPLACE FUNCTION enforce_approval_bulk_item_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.approval_id IS DISTINCT FROM OLD.approval_id
     OR NEW.ordinal IS DISTINCT FROM OLD.ordinal
     OR NEW.object_type IS DISTINCT FROM OLD.object_type
     OR NEW.object_id IS DISTINCT FROM OLD.object_id
     OR NEW.owner_ids IS DISTINCT FROM OLD.owner_ids
     OR NEW.before_state IS DISTINCT FROM OLD.before_state
     OR NEW.filing_eligibility IS DISTINCT FROM OLD.filing_eligibility
     OR NEW.filing_code IS DISTINCT FROM OLD.filing_code
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'bulk item %/%: frozen snapshot columns (object, owner_ids, before_state, filing_eligibility, ordinal) are immutable after filing (C3)',
      OLD.approval_id, OLD.ordinal
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.apply_status <> 'pending' AND (
       NEW.apply_status IS DISTINCT FROM OLD.apply_status
       OR NEW.error_code IS DISTINCT FROM OLD.error_code
       OR NEW.error_detail IS DISTINCT FROM OLD.error_detail
       OR NEW.applied_at IS DISTINCT FROM OLD.applied_at) THEN
    RAISE EXCEPTION 'bulk item %/%: apply outcome is terminal once status leaves pending (status=%)',
      OLD.approval_id, OLD.ordinal, OLD.apply_status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_approval_bulk_items_immutable ON approval_bulk_items;
CREATE TRIGGER trg_approval_bulk_items_immutable
  BEFORE UPDATE ON approval_bulk_items
  FOR EACH ROW EXECUTE FUNCTION enforce_approval_bulk_item_immutable();

-- (E1055 / E1083) Block INSERT and DELETE on approval_bulk_items after decide, locking the parent approvals row first.
CREATE OR REPLACE FUNCTION enforce_approval_bulk_item_insert_delete() RETURNS trigger AS $$
DECLARE
  v_approval_id UUID;
  v_status TEXT;
  v_decided_at TIMESTAMPTZ;
BEGIN
  v_approval_id := CASE WHEN TG_OP = 'INSERT' THEN NEW.approval_id ELSE OLD.approval_id END;
  SELECT status, decided_at INTO v_status, v_decided_at
    FROM approvals
   WHERE id = v_approval_id
   FOR UPDATE;
  IF FOUND AND (v_status <> 'pending' OR v_decided_at IS NOT NULL) THEN
    RAISE EXCEPTION 'bulk items for approval %: % blocked after decide (status=%, decided_at=%)',
      v_approval_id, TG_OP, v_status, v_decided_at
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'INSERT' THEN NEW ELSE OLD END;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_approval_bulk_items_no_insert_delete_after_decide ON approval_bulk_items;
CREATE TRIGGER trg_approval_bulk_items_no_insert_delete_after_decide
  BEFORE INSERT OR DELETE ON approval_bulk_items
  FOR EACH ROW EXECUTE FUNCTION enforce_approval_bulk_item_insert_delete();

-- (E1055) Mark pending actionable items cancelled when parent request is denied, lapsed, or withdrawn.
CREATE OR REPLACE FUNCTION cancel_approval_bulk_items_on_terminal() RETURNS trigger AS $$
BEGIN
  IF NEW.kind = 'change'
     AND NEW.bulk_mode IS NOT NULL
     AND NEW.status IN ('denied', 'lapsed')
     AND OLD.status IN ('pending', 'approved') THEN
    UPDATE approval_bulk_items
       SET apply_status = 'cancelled',
           error_code = COALESCE(
             NEW.lapse_reason,
             CASE WHEN NEW.status = 'denied' THEN 'APPROVAL_DENIED' ELSE 'APPROVAL_LAPSED' END
           ),
           applied_at = COALESCE(applied_at, NOW())
     WHERE approval_id = NEW.id
       AND apply_status = 'pending'
       AND filing_eligibility = 'actionable';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_approvals_bulk_items_cancel_terminal ON approvals;
CREATE TRIGGER trg_approvals_bulk_items_cancel_terminal
  AFTER UPDATE OF status ON approvals
  FOR EACH ROW EXECUTE FUNCTION cancel_approval_bulk_items_on_terminal();

-- ── (3) approval_bulk_runs: chunked async execution state (> 100 items) ─────

CREATE TABLE IF NOT EXISTS approval_bulk_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id UUID NOT NULL UNIQUE REFERENCES approvals(id) ON DELETE CASCADE,
  requester_account_id UUID NOT NULL REFERENCES principals(id),
  status TEXT NOT NULL DEFAULT 'queued',
  total_items INTEGER NOT NULL,
  applied_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decider_context JSONB NOT NULL,
  worker_lease_id UUID,
  worker_lease_until TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT approval_bulk_runs_status_check CHECK (
    status IN ('queued', 'running', 'completed', 'completed_with_errors', 'failed')
  ),
  CONSTRAINT approval_bulk_runs_counts_check CHECK (
    total_items > 0 AND applied_count >= 0 AND skipped_count >= 0 AND failed_count >= 0 AND attempt_count >= 0
  ),
  CONSTRAINT approval_bulk_runs_decider_context_object CHECK (jsonb_typeof(decider_context) = 'object'),
  CONSTRAINT approval_bulk_runs_decider_stored_session CHECK (
    decider_context->>'authMethod' IN ('session', 'cli_session')
  )
);

ALTER TABLE approval_bulk_runs DROP CONSTRAINT IF EXISTS approval_bulk_runs_decider_stored_session;
ALTER TABLE approval_bulk_runs ADD CONSTRAINT approval_bulk_runs_decider_stored_session
  CHECK (decider_context->>'authMethod' IN ('session', 'cli_session'));

CREATE INDEX IF NOT EXISTS ix_approval_bulk_runs_claimable
  ON approval_bulk_runs (next_attempt_at, created_at)
  WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS ix_approval_bulk_runs_running
  ON approval_bulk_runs (created_at)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS ix_approval_bulk_runs_account_running
  ON approval_bulk_runs (requester_account_id, created_at)
  WHERE status = 'running';

-- ── (4) Restated constraints & triggers from 158 and 177 ────────────────────

-- Restate 158:230-314 approvals_kind_shape with 3-way target exclusivity on 'change'.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_kind_shape;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_shape CHECK (
  CASE kind
    WHEN 'agent-mint' THEN
      grantee_principal_id IS NULL AND reason IS NULL
      AND requested_expires_at IS NULL AND approved_expires_at IS NULL
      AND related_task_id IS NULL AND related_phase_id IS NULL
      AND created_grant_ids IS NULL AND issued_credential_id IS NULL
      AND requested_transport IS NULL AND approved_transport IS NULL AND credential_label IS NULL
      AND edit_object_type IS NULL AND edit_object_id IS NULL AND edit_before IS NULL
      AND edit_requested IS NULL AND edit_approved IS NULL
      AND edit_lifetime IS NULL AND edit_revert_at IS NULL AND edit_reverted_at IS NULL
    WHEN 'authority-edit' THEN
      edit_object_type IS NOT NULL AND edit_object_id IS NOT NULL
      AND edit_before IS NOT NULL AND edit_requested IS NOT NULL
      AND jsonb_typeof(edit_before) = 'object' AND jsonb_typeof(edit_requested) = 'object'
      AND (edit_approved IS NULL OR jsonb_typeof(edit_approved) = 'object')
      AND ((requesting_credential_id IS NOT NULL) <> (session_evidence IS NOT NULL))
      AND requested_scopes = '[]'::jsonb AND requested_rules = '[]'::jsonb
      AND requested_expires_at IS NULL AND approved_expires_at IS NULL
      AND target_task_id IS NULL AND created_grant_ids IS NULL
      AND issued_credential_id IS NULL AND minted_principal_id IS NULL
      AND requested_transport IS NULL AND approved_transport IS NULL AND credential_label IS NULL
      AND (CASE WHEN requesting_credential_id IS NOT NULL OR status = 'pending'
             THEN reason IS NOT NULL AND char_length(reason) BETWEEN 20 AND 2000
             ELSE reason IS NULL OR char_length(reason) BETWEEN 20 AND 2000 END)
      AND (edit_revert_at IS NULL OR edit_lifetime = 'until-task')
      AND (edit_reverted_at IS NULL OR (status = 'approved' AND edit_lifetime = 'until-task'))
    WHEN 'change' THEN
      target_type IS NOT NULL AND change_spec IS NOT NULL
      AND jsonb_typeof(change_spec) = 'object'
      AND ((target_id IS NOT NULL)::int + (target_objects IS NOT NULL)::int + (bulk_mode IS NOT NULL)::int) = 1
      AND (target_objects IS NULL OR (jsonb_typeof(target_objects) = 'array' AND jsonb_array_length(target_objects) > 0))
      AND (bulk_mode IS NOT NULL OR (
        bulk_selector IS NULL AND bulk_summary IS NULL AND bulk_target_count IS NULL AND bulk_snapshot_hash IS NULL
      ))
      AND (bulk_mode IS NULL OR (
        bulk_mode IN ('explicit', 'predicate')
        AND bulk_summary IS NOT NULL AND jsonb_typeof(bulk_summary) = 'object'
        AND bulk_target_count IS NOT NULL AND bulk_target_count > 0
        AND bulk_snapshot_hash IS NOT NULL AND bulk_snapshot_hash ~ '^[0-9a-f]{64}$'
        AND ((bulk_mode = 'predicate') = (bulk_selector IS NOT NULL AND jsonb_typeof(bulk_selector) = 'object'))
      ))
      AND ((requesting_credential_id IS NOT NULL) <> (session_evidence IS NOT NULL))
      AND reason IS NOT NULL AND char_length(reason) BETWEEN 20 AND 2000
      AND ((grantee_principal_id IS NULL) = (grantee_type IS NULL))
      AND requested_scopes = '[]'::jsonb AND requested_rules = '[]'::jsonb
      AND approved_scopes IS NULL AND approved_rules IS NULL
      AND requested_expires_at IS NULL AND approved_expires_at IS NULL
      AND target_task_id IS NULL AND created_grant_ids IS NULL AND issued_credential_id IS NULL
      AND requested_transport IS NULL AND approved_transport IS NULL AND credential_label IS NULL
      AND edit_object_type IS NULL AND edit_object_id IS NULL AND edit_before IS NULL
      AND edit_requested IS NULL AND edit_approved IS NULL
      AND edit_lifetime IS NULL AND edit_revert_at IS NULL AND edit_reverted_at IS NULL
      AND (requested_lifetime IS NULL OR jsonb_typeof(requested_lifetime) = 'object')
      AND (applied_effect IS NULL OR jsonb_typeof(applied_effect) = 'object')
      AND (reverted_at IS NULL OR status = 'approved')
    ELSE
      grantee_principal_id IS NOT NULL
      AND requesting_credential_id IS NOT NULL AND session_evidence IS NULL
      AND reason IS NOT NULL AND char_length(reason) BETWEEN 20 AND 2000
      AND requested_expires_at IS NOT NULL
      AND requested_expires_at > requested_at
      AND requested_expires_at <= requested_at + INTERVAL '90 days'
      AND (approved_expires_at IS NULL OR approved_expires_at <= requested_expires_at)
      AND target_task_id IS NULL
      AND (kind <> 'grant' OR (
        jsonb_typeof(requested_rules) = 'array' AND jsonb_array_length(requested_rules) > 0
        AND requested_scopes = '[]'::jsonb
        AND issued_credential_id IS NULL AND minted_principal_id IS NULL
        AND requested_transport IS NULL AND approved_transport IS NULL AND credential_label IS NULL))
      AND (kind <> 'credential' OR (
        jsonb_typeof(requested_scopes) = 'array' AND jsonb_array_length(requested_scopes) > 0
        AND NOT jsonb_path_exists(requested_scopes, '$[*] ? (@ == "root" || @ like_regex ":admin$")')
        AND (approved_scopes IS NULL OR (
          jsonb_typeof(approved_scopes) = 'array' AND jsonb_array_length(approved_scopes) > 0
          AND requested_scopes @> approved_scopes
          AND NOT jsonb_path_exists(approved_scopes, '$[*] ? (@ == "root" || @ like_regex ":admin$")')))
        AND requested_transport IN ('any', 'mcp', 'api')
        AND (approved_transport IS NULL OR approved_transport = requested_transport
             OR (requested_transport = 'any' AND approved_transport IN ('mcp', 'api')))
        AND requested_rules = '[]'::jsonb AND created_grant_ids IS NULL
        AND (issued_credential_id IS NULL OR status = 'collected')
        AND (credential_label IS NULL OR char_length(credential_label) BETWEEN 1 AND 100)
        AND (minted_principal_id IS NULL OR minted_principal_id = requester_principal_id)))
      AND (edit_object_type IS NULL AND edit_object_id IS NULL AND edit_before IS NULL
        AND edit_requested IS NULL AND edit_approved IS NULL
        AND edit_lifetime IS NULL AND edit_revert_at IS NULL AND edit_reverted_at IS NULL)
  END
);

-- Restate 177:25-52 approvals_lifecycle_stamps admitting async bulk 'approved' while applied_at IS NULL.
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_lifecycle_stamps;
ALTER TABLE approvals ADD CONSTRAINT approvals_lifecycle_stamps CHECK (
  (kind IN ('grant', 'authority-edit', 'change') OR status NOT IN ('approved', 'collected')
    OR (decided_at IS NOT NULL AND approved_scopes IS NOT NULL AND collect_expires_at IS NOT NULL))
  AND (kind <> 'grant' OR status <> 'approved'
    OR (decided_at IS NOT NULL AND decided_by_principal_id IS NOT NULL
        AND approved_rules IS NOT NULL AND approved_expires_at IS NOT NULL
        AND created_grant_ids IS NOT NULL AND cardinality(created_grant_ids) > 0))
  AND (kind <> 'grant' OR status <> 'collected')
  AND (kind <> 'credential' OR status NOT IN ('approved', 'collected')
    OR (decided_by_principal_id IS NOT NULL AND approved_expires_at IS NOT NULL AND approved_transport IS NOT NULL))
  AND (kind <> 'credential' OR status <> 'collected' OR issued_credential_id IS NOT NULL)
  AND (kind <> 'authority-edit' OR status <> 'approved'
    OR (decided_at IS NOT NULL AND decided_by_principal_id IS NOT NULL
        AND edit_approved IS NOT NULL AND edit_lifetime IS NOT NULL))
  AND (kind <> 'authority-edit' OR status <> 'collected')
  AND (kind <> 'change' OR status <> 'approved'
    OR (decided_at IS NOT NULL AND decided_by_principal_id IS NOT NULL
        AND (applied_at IS NOT NULL OR collect_expires_at IS NOT NULL OR bulk_mode IS NOT NULL)))
  AND (kind <> 'change' OR status <> 'collected' OR applied_at IS NOT NULL)
  AND (status <> 'denied' OR decided_at IS NOT NULL)
  AND (status <> 'collected' OR (collected_at IS NOT NULL AND minted_principal_id IS NOT NULL))
  AND (status <> 'lapsed' OR lapse_reason IS NOT NULL)
  AND (status <> 'fulfilled'
    OR (kind = 'change' AND target_type = 'knowledge.source_register'
        AND decided_at IS NOT NULL AND decided_by_principal_id IS NOT NULL
        AND applied_at IS NULL AND applied_effect IS NOT NULL))
);

-- Restate 158:367-441 enforce_approval_request_immutable() freezing bulk_* columns.
CREATE OR REPLACE FUNCTION enforce_approval_request_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.grantee_principal_id IS DISTINCT FROM OLD.grantee_principal_id
     OR NEW.requested_rules IS DISTINCT FROM OLD.requested_rules
     OR NEW.requested_expires_at IS DISTINCT FROM OLD.requested_expires_at THEN
    RAISE EXCEPTION 'approval %: the kind, grantee and requested authority never change after filing (AZ-A9 clause 8)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind <> 'agent-mint' AND (
       NEW.requested_scopes IS DISTINCT FROM OLD.requested_scopes
       OR NEW.requested_transport IS DISTINCT FROM OLD.requested_transport
       OR NEW.credential_label IS DISTINCT FROM OLD.credential_label) THEN
    RAISE EXCEPTION 'approval %: the requested scopes, transport pin and label never change after filing (AZ-A9 clauses 8 and 13)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'authority-edit' AND (
       NEW.edit_object_type IS DISTINCT FROM OLD.edit_object_type
       OR NEW.edit_object_id IS DISTINCT FROM OLD.edit_object_id
       OR NEW.edit_before IS DISTINCT FROM OLD.edit_before
       OR NEW.edit_requested IS DISTINCT FROM OLD.edit_requested) THEN
    RAISE EXCEPTION 'approval %: the edited object, its state before and the requested state never change after filing (AZ-A13 clause 6)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'authority-edit' AND OLD.status = 'approved' AND (
       NEW.edit_approved IS DISTINCT FROM OLD.edit_approved
       OR NEW.edit_lifetime IS DISTINCT FROM OLD.edit_lifetime
       OR NEW.edit_revert_at IS DISTINCT FROM OLD.edit_revert_at
       OR (OLD.edit_reverted_at IS NOT NULL AND NEW.edit_reverted_at IS DISTINCT FROM OLD.edit_reverted_at)
       OR (OLD.edit_reverted_at IS NULL AND NEW.edit_reverted_at IS NOT NULL AND OLD.edit_lifetime <> 'until-task')) THEN
    RAISE EXCEPTION 'approval %: an approved edit never changes; only its revert is stamped, once (AZ-A13 clauses 6j and 16)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'authority-edit' AND OLD.status <> 'approved'
     AND NEW.edit_reverted_at IS DISTINCT FROM OLD.edit_reverted_at THEN
    RAISE EXCEPTION 'approval %: only an approved edit is reverted (AZ-A13 clause 16)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'change' AND (
       NEW.target_type IS DISTINCT FROM OLD.target_type
       OR NEW.target_id IS DISTINCT FROM OLD.target_id
       OR NEW.target_objects IS DISTINCT FROM OLD.target_objects
       OR NEW.bulk_mode IS DISTINCT FROM OLD.bulk_mode
       OR NEW.bulk_selector IS DISTINCT FROM OLD.bulk_selector
       OR NEW.bulk_summary IS DISTINCT FROM OLD.bulk_summary
       OR NEW.bulk_target_count IS DISTINCT FROM OLD.bulk_target_count
       OR NEW.bulk_snapshot_hash IS DISTINCT FROM OLD.bulk_snapshot_hash
       OR NEW.grantee_type IS DISTINCT FROM OLD.grantee_type
       OR NEW.change_spec->'type' IS DISTINCT FROM OLD.change_spec->'type'
       OR NEW.change_spec->'before' IS DISTINCT FROM OLD.change_spec->'before'
       OR NEW.change_spec->'requested' IS DISTINCT FROM OLD.change_spec->'requested') THEN
    RAISE EXCEPTION 'approval %: the change target, the grantee, the bulk snapshot and the requested change never change after filing (design section 2.3 f)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'change' AND OLD.status <> 'pending' AND (
       NEW.change_spec IS DISTINCT FROM OLD.change_spec
       OR NEW.decider_standing IS DISTINCT FROM OLD.decider_standing
       OR NEW.revert_at IS DISTINCT FROM OLD.revert_at
       OR (OLD.reverted_at IS NOT NULL AND NEW.reverted_at IS DISTINCT FROM OLD.reverted_at)) THEN
    RAISE EXCEPTION 'approval %: a decided change never changes; only its export generation and its revert are stamped (design section 2.3 f)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'change' AND OLD.status <> 'approved'
     AND NEW.reverted_at IS DISTINCT FROM OLD.reverted_at THEN
    RAISE EXCEPTION 'approval %: only an approved change is reverted (design section 2.3 f)', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_approvals_request_immutable ON approvals;
CREATE TRIGGER trg_approvals_request_immutable
  BEFORE UPDATE OF kind, grantee_principal_id, requested_rules, requested_expires_at,
                   requested_scopes, requested_transport, credential_label,
                   edit_object_type, edit_object_id, edit_before, edit_requested,
                   edit_approved, edit_lifetime, edit_revert_at, edit_reverted_at,
                   target_type, target_id, target_objects,
                   bulk_mode, bulk_selector, bulk_summary, bulk_target_count, bulk_snapshot_hash,
                   grantee_type, change_spec,
                   decider_standing, revert_at, reverted_at ON approvals
  FOR EACH ROW EXECUTE FUNCTION enforce_approval_request_immutable();

-- Restate 177:55-76 enforce_approval_one_way() so bulk_mode IS NOT NULL is always terminal once 'approved'.
CREATE OR REPLACE FUNCTION enforce_approval_one_way() RETURNS trigger AS $$
BEGIN
  IF OLD.status IN ('denied', 'collected', 'lapsed', 'fulfilled') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'approval % is single-use (A17.11): % is terminal', OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'grant' AND OLD.status = 'approved' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'approval % is single-use (AZ-A9 clause 1): an approved grant request is terminal', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'authority-edit' AND OLD.status = 'approved' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'approval % is single-use (AZ-A13 clause 6f): an approved authority edit is terminal', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.kind = 'change' AND OLD.status = 'approved' AND NEW.status <> OLD.status
     AND (OLD.applied_at IS NOT NULL OR OLD.bulk_mode IS NOT NULL OR NEW.status NOT IN ('collected', 'lapsed')) THEN
    RAISE EXCEPTION 'approval % is single-use (design section 2.3 g): an applied or bulk change is terminal, and an approved two-step change is only collected or lapsed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Restate 177:79-85 approval_events_action_check adding bulk lifecycle events.
ALTER TABLE approval_events DROP CONSTRAINT IF EXISTS approval_events_action_check;
ALTER TABLE approval_events ADD CONSTRAINT approval_events_action_check CHECK (action IN
  ('approval.requested', 'approval.approved', 'approval.denied',
   'approval.collected', 'approval.lapsed', 'approval.revoked',
   'approval.applied', 'approval.export_stalled', 'approval.reverted',
   'approval.fulfilled',
   'approval.bulk_queued', 'approval.bulk_completed_with_errors', 'approval.bulk_failed'));
