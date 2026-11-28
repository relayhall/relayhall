-- Migration 188: oauth_main_transitions (F2 · MAIN S5 OAuth transition, card 1f091ec8; E199, E200, E714, E721).
-- Records the human Account's reviewed transition of an OAuth-provisioned Connector
-- to a deriving Main Connector, keeping at most one live receipt per Connector while
-- preserving withdrawn receipts as history.

CREATE TABLE IF NOT EXISTS oauth_main_transitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  account_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  consent_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  credential_ids_at_approval JSONB NOT NULL DEFAULT '[]'::jsonb,
  narrowed_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  approved_by UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  step_up_token_id UUID NOT NULL REFERENCES step_up_tokens(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  withdrawn_at TIMESTAMPTZ,
  withdrawn_reason TEXT
);

ALTER TABLE oauth_main_transitions
  DROP CONSTRAINT IF EXISTS oauth_main_transitions_client_id_nonempty;
ALTER TABLE oauth_main_transitions
  ADD CONSTRAINT oauth_main_transitions_client_id_nonempty
  CHECK (length(btrim(client_id)) > 0);

ALTER TABLE oauth_main_transitions
  DROP CONSTRAINT IF EXISTS oauth_main_transitions_consent_snapshot_array;
ALTER TABLE oauth_main_transitions
  ADD CONSTRAINT oauth_main_transitions_consent_snapshot_array
  CHECK (jsonb_typeof(consent_snapshot) = 'array');

ALTER TABLE oauth_main_transitions
  DROP CONSTRAINT IF EXISTS oauth_main_transitions_credential_ids_array;
ALTER TABLE oauth_main_transitions
  ADD CONSTRAINT oauth_main_transitions_credential_ids_array
  CHECK (jsonb_typeof(credential_ids_at_approval) = 'array');

ALTER TABLE oauth_main_transitions
  DROP CONSTRAINT IF EXISTS oauth_main_transitions_narrowed_scopes_array;
ALTER TABLE oauth_main_transitions
  ADD CONSTRAINT oauth_main_transitions_narrowed_scopes_array
  CHECK (jsonb_typeof(narrowed_scopes) = 'array');

ALTER TABLE oauth_main_transitions
  DROP CONSTRAINT IF EXISTS oauth_main_transitions_withdrawn_shape;
ALTER TABLE oauth_main_transitions
  ADD CONSTRAINT oauth_main_transitions_withdrawn_shape
  CHECK ((withdrawn_at IS NULL) = (withdrawn_reason IS NULL));

CREATE UNIQUE INDEX IF NOT EXISTS ux_oauth_main_transitions_live_connector
  ON oauth_main_transitions (connector_principal_id)
  WHERE withdrawn_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_oauth_main_transitions_account
  ON oauth_main_transitions (account_principal_id, approved_at DESC);

DROP TRIGGER IF EXISTS trg_oauth_main_transitions_not_group ON oauth_main_transitions;
CREATE TRIGGER trg_oauth_main_transitions_not_group
  BEFORE INSERT OR UPDATE OF connector_principal_id, account_principal_id, approved_by ON oauth_main_transitions
  FOR EACH ROW EXECUTE FUNCTION refuse_group_principal_actor(
    'connector_principal_id', 'account_principal_id', 'approved_by'
  );

COMMENT ON TABLE oauth_main_transitions IS
  'Reviewed OAuth Main Connector transition receipts (F2-MAIN S5, card 1f091ec8; E199, E200, E714, E721). At most one live row (withdrawn_at IS NULL) per Connector.';
