-- Migration 259: Automatic GitHub/Forge Security & Dependency Alert Intake (Task 3112669b)
--
-- Stores per-repository Forge alert intake sources (with least-privilege
-- read-only credentials encrypted via credentialCrypto and optional inbound
-- HMAC-SHA256 webhook secrets encrypted separately) and idempotently
-- deduplicated security alerts keyed by (forge, owner, repo, alert_kind, alert_id).

CREATE TABLE IF NOT EXISTS forge_alert_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  forge TEXT NOT NULL DEFAULT 'github' CHECK (forge IN ('github', 'forgejo', 'gitea')),
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  api_base_url TEXT NOT NULL DEFAULT 'https://api.github.com',
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  account_owner_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  alert_kinds JSONB NOT NULL DEFAULT '["dependabot","code_scanning","secret_scanning"]'::jsonb,
  poll_enabled BOOLEAN NOT NULL DEFAULT true,
  poll_interval_seconds INTEGER NOT NULL DEFAULT 300 CHECK (poll_interval_seconds >= 60 AND poll_interval_seconds <= 86400),
  token_ciphertext TEXT,
  token_key_id TEXT,
  token_fingerprint TEXT,
  token_read_only_attested BOOLEAN NOT NULL DEFAULT false,
  token_scope_label TEXT,
  webhook_enabled BOOLEAN NOT NULL DEFAULT false,
  webhook_secret_ciphertext TEXT,
  webhook_secret_key_id TEXT,
  last_polled_at TIMESTAMPTZ,
  last_poll_status TEXT CHECK (last_poll_status IS NULL OR last_poll_status IN ('ok', 'partial', 'error')),
  last_poll_error_code TEXT,
  last_webhook_at TIMESTAMPTZ,
  created_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT forge_alert_sources_repo_unique UNIQUE (forge, owner, repo),
  CONSTRAINT forge_alert_sources_token_pair CHECK ((token_ciphertext IS NULL) = (token_key_id IS NULL)),
  CONSTRAINT forge_alert_sources_poll_requires_ro_token CHECK (
    NOT (poll_enabled = true AND (token_ciphertext IS NULL OR token_read_only_attested = false))
  ),
  CONSTRAINT forge_alert_sources_webhook_pair CHECK (
    (webhook_secret_ciphertext IS NULL) = (webhook_secret_key_id IS NULL)
  ),
  CONSTRAINT forge_alert_sources_webhook_requires_secret CHECK (
    NOT (webhook_enabled = true AND webhook_secret_ciphertext IS NULL)
  ),
  CONSTRAINT forge_alert_sources_alert_kinds_array CHECK (
    jsonb_typeof(alert_kinds) = 'array' AND jsonb_array_length(alert_kinds) > 0
  )
);

CREATE INDEX IF NOT EXISTS idx_forge_alert_sources_poll_due
  ON forge_alert_sources (poll_enabled, last_polled_at);

CREATE TABLE IF NOT EXISTS forge_security_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES forge_alert_sources(id) ON DELETE CASCADE,
  forge TEXT NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  alert_kind TEXT NOT NULL CHECK (alert_kind IN ('dependabot', 'code_scanning', 'secret_scanning')),
  alert_id TEXT NOT NULL,
  upstream_state TEXT NOT NULL CHECK (upstream_state IN ('open', 'fixed', 'dismissed', 'resolved', 'auto_dismissed')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (
    severity IN ('critical', 'high', 'medium', 'low', 'warning', 'note', 'info', 'unknown')
  ),
  mapped_priority TEXT NOT NULL CHECK (mapped_priority IN ('low', 'normal', 'high', 'urgent')),
  secret_type TEXT,
  title TEXT NOT NULL,
  html_url TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  last_event_source TEXT NOT NULL CHECK (last_event_source IN ('poll', 'webhook')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT forge_security_alerts_dedup_unique UNIQUE (forge, owner, repo, alert_kind, alert_id)
);

CREATE INDEX IF NOT EXISTS idx_forge_security_alerts_source_state
  ON forge_security_alerts (source_id, alert_kind, upstream_state);

CREATE INDEX IF NOT EXISTS idx_forge_security_alerts_task_id
  ON forge_security_alerts (task_id)
  WHERE task_id IS NOT NULL;
