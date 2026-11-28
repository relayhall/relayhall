-- Migration 181: principal_credentials.narrowed_scopes (F2 · MAIN S2 resolver, card 338ba77d; E689, E701, E721).
-- Stores per-credential scope exclusions subtracted from a deriving Main Connector's
-- Account-role scope set (or from a non-deriving credential's stored scope set).

ALTER TABLE principal_credentials
  ADD COLUMN IF NOT EXISTS narrowed_scopes JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE principal_credentials
  DROP CONSTRAINT IF EXISTS pcred_narrowed_scopes_array;

ALTER TABLE principal_credentials
  ADD CONSTRAINT pcred_narrowed_scopes_array CHECK (jsonb_typeof(narrowed_scopes) = 'array');

COMMENT ON COLUMN principal_credentials.narrowed_scopes IS
  'JSONB array of scope strings subtracted from the credential''s derived or stored scope set (F2-MAIN S2, card 338ba77d).';
