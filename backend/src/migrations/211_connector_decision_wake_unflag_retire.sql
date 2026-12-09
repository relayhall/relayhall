-- 211_connector_decision_wake_unflag_retire.sql — E1112 follow-up on 209_decision_wake.sql.
-- Ensures a flagged Connector (services.decision_wake_enabled = TRUE) can ALWAYS be
-- unflagged and retired, even when its parent Account is inactive/legacy or its principal
-- is disabled/missing, and guarantees a retired service never retains decision_wake_enabled.
-- Replay-safe, idempotent, zero writes to grants, no explicit COMMIT.

-- 1. Backfill: clear any stray decision_wake_enabled flags on retired or non-connector services.
UPDATE services
   SET decision_wake_enabled = FALSE,
       decision_wake_account_principal_id = NULL
 WHERE (status = 'retired' OR kind <> 'connector' OR principal_id IS NULL)
   AND (decision_wake_enabled = TRUE OR decision_wake_account_principal_id IS NOT NULL);

-- 2. Restate sync_service_decision_wake_account() so:
--    (a) unflagging (decision_wake_enabled = FALSE) ALWAYS succeeds without parent-Account checks,
--    (b) transitioning status -> 'retired' ALWAYS auto-unflags decision_wake_enabled = FALSE and
--        clears decision_wake_account_principal_id = NULL without failing on an inactive Account,
--    (c) enabling decision_wake_enabled = TRUE on an already-retired service is refused.
CREATE OR REPLACE FUNCTION sync_service_decision_wake_account()
RETURNS TRIGGER AS $$
DECLARE
  v_parent_id UUID;
  v_parent_kind TEXT;
  v_parent_status TEXT;
  v_parent_parent UUID;
  v_parent_legacy BOOLEAN;
BEGIN
  IF NEW.decision_wake_enabled = FALSE THEN
    NEW.decision_wake_account_principal_id := NULL;
    RETURN NEW;
  END IF;

  IF NEW.status = 'retired' THEN
    IF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM 'retired' THEN
      NEW.decision_wake_enabled := FALSE;
      NEW.decision_wake_account_principal_id := NULL;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'decision_wake_enabled cannot be enabled on a retired service'
      USING ERRCODE = '23514', CONSTRAINT = 'chk_services_retired_decision_wake_off';
  END IF;

  IF NEW.kind <> 'connector' OR NEW.principal_id IS NULL THEN
    RAISE EXCEPTION 'decision_wake_enabled requires kind = connector with a principal_id';
  END IF;

  SELECT p.parent_principal_id INTO v_parent_id
    FROM principals p
   WHERE p.id = NEW.principal_id;

  IF v_parent_id IS NULL THEN
    RAISE EXCEPTION 'decision_wake_enabled requires a Connector parented to an Account';
  END IF;

  SELECT kind, status, parent_principal_id, legacy_identity
    INTO v_parent_kind, v_parent_status, v_parent_parent, v_parent_legacy
    FROM principals
   WHERE id = v_parent_id;

  IF v_parent_kind <> 'human' OR v_parent_status <> 'active' OR v_parent_parent IS NOT NULL OR v_parent_legacy THEN
    RAISE EXCEPTION 'decision_wake_enabled requires an active rootless non-legacy human parent Account';
  END IF;

  NEW.decision_wake_account_principal_id := v_parent_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_services_decision_wake_account ON services;
CREATE TRIGGER trg_services_decision_wake_account
  BEFORE INSERT OR UPDATE OF decision_wake_enabled, principal_id, kind, status ON services
  FOR EACH ROW EXECUTE FUNCTION sync_service_decision_wake_account();

-- 3. Structural CHECK: a retired service may never carry decision_wake_enabled = TRUE.
ALTER TABLE services DROP CONSTRAINT IF EXISTS chk_services_retired_decision_wake_off;
ALTER TABLE services ADD CONSTRAINT chk_services_retired_decision_wake_off
  CHECK (NOT (status = 'retired' AND decision_wake_enabled = TRUE));
