-- Migration 256: Server-side persisted ConnectorHealthNotice dismissals
-- (Task 1f50a257: acknowledge / ignore connector health notices per viewer).

CREATE TABLE IF NOT EXISTS connector_health_notice_dismissals (
  viewer_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (
    category IN ('version_drift', 'binding_blocker', 'connectivity', 'manual_mode', 'config_error')
  ),
  mode TEXT NOT NULL CHECK (mode IN ('acknowledged', 'ignored')),
  signature TEXT NOT NULL,
  connector_name TEXT NOT NULL DEFAULT '',
  headline TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (viewer_principal_id, connector_principal_id, category)
);

CREATE INDEX IF NOT EXISTS idx_connector_health_notice_dismissals_viewer
  ON connector_health_notice_dismissals (viewer_principal_id, updated_at DESC);
