-- 177_knowledge_source_request_notice.sql — a bundle-less "request a new
-- source" (KA-4 part C; owner rulings E622, E629, E630, E631) is a NOTICE: a
-- knowledge.source_register change with an empty change. Approving it writes
-- nothing; it closes as FULFILLED when a person registers a source citing it.
-- This file adds that one terminal state and its ledger row, restating by name
-- the four objects that name approval states: 098's inline status CHECK, and
-- 158's approvals_lifecycle_stamps, enforce_approval_one_way and
-- approval_events_action_check. 098 and 158 are never reworded. Reserved in
-- backend/src/migrations/RESERVED in the same commit.
--
-- Only pending -> fulfilled is reachable: an approved change goes only to
-- collected or lapsed (158's one-way rule, kept below), and denied, collected,
-- lapsed and fulfilled are terminal. One implicit transaction, no COMMIT.
-- Replay-safe: named DROP/ADD and CREATE OR REPLACE only; every row the
-- earlier text admitted is admitted here. database/init.sql is untouched (it
-- ends at 042).

ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_status_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_check
  CHECK (status IN ('pending', 'approved', 'denied', 'collected', 'lapsed', 'fulfilled'));

-- 158's stamps, unchanged, plus one conjunct: a FULFILLED row is a decided
-- knowledge.source_register change whose link to the real filing is in
-- applied_effect; it applied nothing itself (applied_at stays NULL).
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
        AND (applied_at IS NOT NULL OR collect_expires_at IS NOT NULL)))
  AND (kind <> 'change' OR status <> 'collected' OR applied_at IS NOT NULL)
  AND (status <> 'denied' OR decided_at IS NOT NULL)
  AND (status <> 'collected' OR (collected_at IS NOT NULL AND minted_principal_id IS NOT NULL))
  AND (status <> 'lapsed' OR lapse_reason IS NOT NULL)
  AND (status <> 'fulfilled'
    OR (kind = 'change' AND target_type = 'knowledge.source_register'
        AND decided_at IS NOT NULL AND decided_by_principal_id IS NOT NULL
        AND applied_at IS NULL AND applied_effect IS NOT NULL))
);

-- 158's one-way rule, unchanged, with fulfilled terminal.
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
     AND (OLD.applied_at IS NOT NULL OR NEW.status NOT IN ('collected', 'lapsed')) THEN
    RAISE EXCEPTION 'approval % is single-use (design section 2.3 g): an applied change is terminal, and an approved two-step change is only collected or lapsed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 158's ledger vocabulary, unchanged, plus the fulfilment row.
ALTER TABLE approval_events DROP CONSTRAINT IF EXISTS approval_events_action_check;
ALTER TABLE approval_events ADD CONSTRAINT approval_events_action_check CHECK (action IN
  ('approval.requested', 'approval.approved', 'approval.denied',
   'approval.collected', 'approval.lapsed', 'approval.revoked',
   'approval.applied', 'approval.export_stalled', 'approval.reverted',
   'approval.fulfilled'));
