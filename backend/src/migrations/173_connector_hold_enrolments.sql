-- 173_connector_hold_enrolments.sql — the per-Account hold Connector and the
-- quota history it reads (the Budgets design, ratified by owner ruling E492,
-- sections 3.2, 3.3 and 9, slice H2). Reserved in
-- backend/src/migrations/RESERVED in the same commit.
--
-- Two tables, one implicit transaction, no COMMIT. Every statement is
-- replay-safe: re-running this file against a database that already has it
-- changes nothing (CREATE ... IF NOT EXISTS, constraints named inline).
-- database/init.sql is untouched, and so are migration 132's snapshot table
-- and migration 171's three hold tables.
--
-- ── 1. connector_hold_enrolments (design 3.2, C4) ──
--
-- One row per enrolment of an Account in Budgets. Enrolling (the Account's own
-- login session with a step-up) creates a Connector of that Account whose one
-- credential carries exactly `holds:write`; this row names it. At most one
-- LIVE enrolment (left_at IS NULL) per Account. Leaving revokes the credential
-- and closes that holder's open holds; the row stays as history, so a
-- Connector that was ever a hold Connector is still known as one (it stays out
-- of My connections and is never held).
CREATE TABLE IF NOT EXISTS connector_hold_enrolments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  connector_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  enrolled_by UUID REFERENCES principals(id) ON DELETE SET NULL,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at TIMESTAMPTZ,
  left_by UUID REFERENCES principals(id) ON DELETE SET NULL,
  CONSTRAINT connector_hold_enrolments_connector_unique UNIQUE (connector_id),
  CONSTRAINT connector_hold_enrolments_not_self CHECK (connector_id <> account_id),
  CONSTRAINT connector_hold_enrolments_left_after CHECK (left_at IS NULL OR left_at >= enrolled_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS connector_hold_enrolments_one_live
  ON connector_hold_enrolments (account_id) WHERE left_at IS NULL;

-- ── 2. usage_quota_observations (design 3.3, F15 Slice A's table) ──
--
-- Append-only history of each reported quota window (the snapshot table of
-- migration 132 keeps only the latest row per key). One row per window of an
-- accepted `reported` snapshot, written in the same transaction as the
-- snapshot upsert; the UNIQUE index serves the writer's ON CONFLICT DO NOTHING
-- (a re-posted unchanged snapshot adds nothing) and the range reads. Freshness
-- is always `observed_at`. `duration_minutes` is the window's own length when
-- the source reports it (the optional `durationMinutes` of the snapshot window
-- shape), so a reader can select a weekly window by duration instead of by
-- label or slot. Rows older than the configured retention (default 40 days)
-- are pruned by the core's hourly retention tick.
CREATE TABLE IF NOT EXISTS usage_quota_observations (
  account_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  connector_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  used DOUBLE PRECISION NOT NULL CONSTRAINT usage_quota_observations_used CHECK (used >= 0),
  "limit" DOUBLE PRECISION NOT NULL CONSTRAINT usage_quota_observations_limit CHECK ("limit" > 0),
  unit TEXT NOT NULL
    CONSTRAINT usage_quota_observations_unit CHECK (unit IN ('percent', 'requests', 'tokens', 'credits')),
  duration_minutes INTEGER
    CONSTRAINT usage_quota_observations_duration CHECK (duration_minutes IS NULL OR (duration_minutes > 0 AND duration_minutes <= 527040)),
  resets_at TIMESTAMPTZ,
  observed_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS usage_quota_observations_key
  ON usage_quota_observations (connector_id, provider, provider_account_id, window_id, observed_at);
CREATE INDEX IF NOT EXISTS usage_quota_observations_account_observed
  ON usage_quota_observations (account_id, observed_at);
CREATE INDEX IF NOT EXISTS usage_quota_observations_observed
  ON usage_quota_observations (observed_at);
