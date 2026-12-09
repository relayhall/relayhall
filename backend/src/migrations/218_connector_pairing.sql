-- 218_connector_pairing.sql — Server-side Connector pairing reservations and
-- device-confirmation policy (E1324 §3.2, §13, §14, E1306, E1307; slice LC-L3).
-- Additive & replay-safe (IF NOT EXISTS / ON CONFLICT DO NOTHING).

CREATE TABLE IF NOT EXISTS connector_pairing_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  confirm_new_device BOOLEAN NOT NULL DEFAULT TRUE,
  code_ttl_minutes INTEGER NOT NULL DEFAULT 10
    CONSTRAINT connector_pairing_ttl_bounds CHECK (code_ttl_minutes >= 5 AND code_ttl_minutes <= 15),
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO connector_pairing_settings (id, confirm_new_device, code_ttl_minutes)
VALUES (TRUE, TRUE, 10)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS connector_pairing_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  account_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES auth_sessions(id) ON DELETE CASCADE,
  code_salt TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  reserved_scopes TEXT[] NOT NULL CHECK (cardinality(reserved_scopes) > 0),
  token_ttl_seconds INTEGER CHECK (token_ttl_seconds IS NULL OR token_ttl_seconds > 0),
  transport TEXT NOT NULL DEFAULT 'any'
    CONSTRAINT connector_pairing_transport_check CHECK (transport IN ('any', 'mcp', 'api')),
  credential_label TEXT CHECK (credential_label IS NULL OR char_length(credential_label) <= 128),
  state TEXT NOT NULL DEFAULT 'pending'
    CONSTRAINT connector_pairing_state_check CHECK (state IN ('pending', 'awaiting_approval', 'approved', 'used', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ,
  claim_device_name TEXT CHECK (claim_device_name IS NULL OR char_length(claim_device_name) <= 128),
  claim_device_os TEXT CHECK (claim_device_os IS NULL OR char_length(claim_device_os) <= 64),
  claim_client_version TEXT CHECK (claim_client_version IS NULL OR char_length(claim_client_version) <= 64),
  claim_phrase TEXT CHECK (claim_phrase IS NULL OR char_length(claim_phrase) <= 64),
  claim_secret_hash TEXT,
  approved_at TIMESTAMPTZ,
  approved_by_session_id UUID REFERENCES auth_sessions(id) ON DELETE SET NULL,
  used_at TIMESTAMPTZ,
  used_by_device TEXT CHECK (used_by_device IS NULL OR char_length(used_by_device) <= 256),
  issued_credential_id UUID REFERENCES principal_credentials(id) ON DELETE SET NULL,
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 64)
);

CREATE INDEX IF NOT EXISTS ix_connector_pairing_open_account
  ON connector_pairing_reservations (account_principal_id, expires_at)
  WHERE state IN ('pending', 'awaiting_approval', 'approved') AND cancelled_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_connector_pairing_connector
  ON connector_pairing_reservations (connector_principal_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_connector_pairing_session
  ON connector_pairing_reservations (session_id)
  WHERE cancelled_at IS NULL AND used_at IS NULL;

-- Record migration checksum/application cleanly; never mutates existing tables.
