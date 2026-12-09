-- 209_decision_wake.sql — Decision Wake Kind v1.1 (E1049, E1058, E1085).
-- Replay-safe, idempotent, zero writes to grants, no explicit COMMIT.
-- Coordinates feed_events_object_type_check with F9 v1.5 (E1053) so both
-- 'service' and 'approval' survive regardless of integration order.

ALTER TABLE feed_events DROP CONSTRAINT IF EXISTS feed_events_object_type_check;
ALTER TABLE feed_events ADD CONSTRAINT feed_events_object_type_check
  CHECK (object_type IN ('task', 'phase', 'project', 'report', 'skill', 'personality', 'service', 'approval'));

ALTER TABLE services ADD COLUMN IF NOT EXISTS decision_wake_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE services ADD COLUMN IF NOT EXISTS decision_wake_account_principal_id UUID REFERENCES principals(id);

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

CREATE UNIQUE INDEX IF NOT EXISTS uq_services_decision_wake_account
  ON services (decision_wake_account_principal_id)
  WHERE decision_wake_enabled = TRUE AND decision_wake_account_principal_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS decision_wake_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_id UUID NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  recipient_service_id UUID NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  recipient_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  deciding_account_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  wake_id UUID NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'acknowledged', 'unanswered', 'offline', 'superseded')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  sends INTEGER NOT NULL DEFAULT 0 CHECK (sends >= 0),
  first_sent_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_decision_wake_approval_recipient UNIQUE (approval_id, recipient_principal_id)
);

CREATE INDEX IF NOT EXISTS ix_decision_wake_deliveries_status
  ON decision_wake_deliveries (status, updated_at DESC);

COMMENT ON COLUMN services.decision_wake_enabled IS
  'E1058/E1085: strictly owner-plane (root login session + step-up) toggle authorizing this published Connector to receive kind:decision wakes for its deciding parent Account. At most one per Account.';
COMMENT ON TABLE decision_wake_deliveries IS
  'E1085: durable server-side deduplication ledger for kind:decision wakes so a server restart never rings the same pending approval again for the same recipient Connector.';
