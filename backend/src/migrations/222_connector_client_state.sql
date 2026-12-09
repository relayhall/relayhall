-- 222_connector_client_state.sql — Server-side store for §7.1 connector
-- client-state reports (E1324 §4, §7.1, §14; slice LC-L5).
-- Additive & replay-safe (IF NOT EXISTS). Advisory only: identity & authority
-- stay solely in principals / principal_credentials / grants.

CREATE TABLE IF NOT EXISTS connector_client_components (
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  component TEXT NOT NULL
    CONSTRAINT connector_client_component_check CHECK (
      component IN (
        'mcpProxy',
        'harnessMcpEntry',
        'connectionSkill',
        'sessionHook',
        'collector',
        'otlpRelay',
        'wakeRing'
      )
    ),
  harness TEXT CHECK (harness IS NULL OR char_length(harness) <= 64),
  installed_version TEXT NOT NULL CHECK (char_length(installed_version) <= 128),
  source_digest TEXT CHECK (source_digest IS NULL OR source_digest ~ '^[0-9a-f]{64}$'),
  runtime_name TEXT NOT NULL CHECK (char_length(runtime_name) <= 64),
  runtime_version TEXT CHECK (runtime_version IS NULL OR char_length(runtime_version) <= 64),
  runtime_digest TEXT CHECK (runtime_digest IS NULL OR runtime_digest ~ '^[0-9a-f]{64}$'),
  platform TEXT NOT NULL CHECK (char_length(platform) <= 64),
  architecture TEXT NOT NULL CHECK (char_length(architecture) <= 64),
  state TEXT NOT NULL
    CONSTRAINT connector_client_state_check CHECK (state IN ('on', 'off', 'not_supported')),
  reason TEXT CHECK (reason IS NULL OR char_length(reason) <= 128),
  skill_version TEXT CHECK (skill_version IS NULL OR char_length(skill_version) <= 64),
  skill_digest TEXT CHECK (skill_digest IS NULL OR skill_digest ~ '^[0-9a-f]{64}$'),
  trust_root TEXT CHECK (trust_root IS NULL OR trust_root IN ('publisher', 'instance')),
  board_id TEXT CHECK (board_id IS NULL OR char_length(board_id) <= 64),
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (connector_principal_id, component)
);

CREATE INDEX IF NOT EXISTS ix_connector_client_components_reported
  ON connector_client_components (connector_principal_id, reported_at DESC);
