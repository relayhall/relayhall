-- 250_model_pricing_and_usage_attribution.sql
-- Card de79d9cd (subtasks 2087765-2087770): Statistics — Model usage, inference time
-- and historical cost by Project and Group, plus administrator-managed Price Catalogue.
--
-- Design invariants:
--   1. Event-time attribution (`telemetry_usage_attributions`) captures account,
--      connector, agent, session_ref, task_ids, primary_task_id, project_id, and
--      home/single group_id AT EVENT TIME so moved Tasks or later Group changes
--      never rewrite historical billing slices. Duplicate imports share
--      `idempotency_key` and never double-count.
--   2. Token classes distinguish missing usage (NULL) from zero (0). Cache reads
--      inside input vs additive buckets are tracked explicitly so total_tokens and
--      standard_input_tokens never double-count.
--   3. Model price versions (`model_price_versions`) enforce non-overlapping
--      half-open [effective_from, effective_to) UTC intervals per entry and freeze
--      historical rates once recorded.
--   4. Event price estimates (`telemetry_event_price_estimates`) store immutable
--      calculation snapshots (price_version_id, inputs, base/discount/final
--      amount, currency, pricing_status). Unpriced usage stays NULL with
--      pricing_status = 'missing_rate' (never $0 free). Audited recalculations
--      append a new estimation version while preserving prior estimates.
--   5. Replay-safe: all DDL uses IF NOT EXISTS / DROP TRIGGER IF EXISTS and seeds
--      use ON CONFLICT DO NOTHING. No COMMIT statement.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Organization billing settings (billing timezone & currency separation)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS organization_billing_settings (
  organization_key TEXT PRIMARY KEY DEFAULT 'default',
  billing_timezone TEXT NOT NULL DEFAULT 'UTC',
  default_currency TEXT NOT NULL DEFAULT 'USD',
  fx_conversion_mode TEXT NOT NULL DEFAULT 'separate',
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT organization_billing_currency_iso CHECK (default_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT organization_billing_fx_mode CHECK (fx_conversion_mode IN ('separate', 'explicit_dated_fx'))
);

INSERT INTO organization_billing_settings (organization_key, billing_timezone, default_currency, fx_conversion_mode)
VALUES ('default', 'UTC', 'USD', 'separate')
ON CONFLICT (organization_key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Model Price Catalogue Entries (reference, organization overrides, group overrides)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_price_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL DEFAULT 'default',
  provider TEXT NOT NULL,
  api TEXT NOT NULL DEFAULT '*',
  model_pattern TEXT NOT NULL,
  model_version TEXT NOT NULL DEFAULT '',
  is_custom_or_local BOOLEAN NOT NULL DEFAULT FALSE,
  display_name TEXT NOT NULL DEFAULT '',
  provenance_source TEXT,
  provenance_url TEXT,
  source_date DATE,
  created_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT model_price_entries_scope_kind CHECK (scope_kind IN ('reference', 'organization', 'group')),
  CONSTRAINT model_price_entries_provider_nonempty CHECK (btrim(provider) <> ''),
  CONSTRAINT model_price_entries_api_nonempty CHECK (btrim(api) <> ''),
  CONSTRAINT model_price_entries_model_nonempty CHECK (btrim(model_pattern) <> ''),
  CONSTRAINT model_price_entries_scope_id_rule CHECK (
    (scope_kind IN ('reference', 'organization') AND scope_id = 'default')
    OR (scope_kind = 'group' AND scope_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_model_price_entries_identity
  ON model_price_entries (
    scope_kind,
    scope_id,
    lower(provider),
    lower(api),
    lower(model_pattern),
    lower(model_version)
  );

CREATE INDEX IF NOT EXISTS idx_model_price_entries_lookup
  ON model_price_entries (lower(provider), lower(model_pattern), scope_kind, scope_id);

-- ---------------------------------------------------------------------------
-- 3. Immutable, Non-Overlapping Effective-Dated Price Versions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_price_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_id UUID NOT NULL REFERENCES model_price_entries(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  recorded_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  recorded_by_handle TEXT,
  currency TEXT NOT NULL,
  per_unit_tokens BIGINT NOT NULL DEFAULT 1000000 CHECK (per_unit_tokens > 0),
  input_rate NUMERIC(18, 8) NOT NULL CHECK (input_rate >= 0),
  cached_read_rate NUMERIC(18, 8) CHECK (cached_read_rate IS NULL OR cached_read_rate >= 0),
  cached_write_rate NUMERIC(18, 8) CHECK (cached_write_rate IS NULL OR cached_write_rate >= 0),
  output_rate NUMERIC(18, 8) NOT NULL CHECK (output_rate >= 0),
  reasoning_rate NUMERIC(18, 8) CHECK (reasoning_rate IS NULL OR reasoning_rate >= 0),
  tool_rate NUMERIC(18, 8) CHECK (tool_rate IS NULL OR tool_rate >= 0),
  cached_reads_included_in_input BOOLEAN NOT NULL DEFAULT FALSE,
  fixed_per_call_rate NUMERIC(18, 8) NOT NULL DEFAULT 0 CHECK (fixed_per_call_rate >= 0),
  per_second_rate NUMERIC(18, 8) NOT NULL DEFAULT 0 CHECK (per_second_rate >= 0),
  discount_percent NUMERIC(7, 4) NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100),
  tier_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT NOT NULL DEFAULT '',
  supersedes_version_id UUID REFERENCES model_price_versions(id) ON DELETE RESTRICT,
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT model_price_versions_currency_iso CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT model_price_versions_window_order CHECK (effective_to IS NULL OR effective_to > effective_from),
  CONSTRAINT model_price_versions_entry_version_unique UNIQUE (entry_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_model_price_versions_entry_window
  ON model_price_versions (entry_id, effective_from, effective_to)
  WHERE is_archived = FALSE;

CREATE OR REPLACE FUNCTION enforce_model_price_version_integrity() RETURNS trigger AS $$
DECLARE
  v_overlap_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.entry_id IS DISTINCT FROM OLD.entry_id
      OR NEW.version_number IS DISTINCT FROM OLD.version_number
      OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
      OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at
      OR NEW.currency IS DISTINCT FROM OLD.currency
      OR NEW.per_unit_tokens IS DISTINCT FROM OLD.per_unit_tokens
      OR NEW.input_rate IS DISTINCT FROM OLD.input_rate
      OR NEW.cached_read_rate IS DISTINCT FROM OLD.cached_read_rate
      OR NEW.cached_write_rate IS DISTINCT FROM OLD.cached_write_rate
      OR NEW.output_rate IS DISTINCT FROM OLD.output_rate
      OR NEW.reasoning_rate IS DISTINCT FROM OLD.reasoning_rate
      OR NEW.tool_rate IS DISTINCT FROM OLD.tool_rate
      OR NEW.cached_reads_included_in_input IS DISTINCT FROM OLD.cached_reads_included_in_input
      OR NEW.fixed_per_call_rate IS DISTINCT FROM OLD.fixed_per_call_rate
      OR NEW.per_second_rate IS DISTINCT FROM OLD.per_second_rate
      OR NEW.discount_percent IS DISTINCT FROM OLD.discount_percent
      OR NEW.tier_rules IS DISTINCT FROM OLD.tier_rules
    THEN
      RAISE EXCEPTION 'IMMUTABLE_PRICE_VERSION: historical rate fields cannot be altered after recording; create a new version instead'
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.effective_to IS NOT NULL AND NEW.effective_to IS DISTINCT FROM OLD.effective_to THEN
      RAISE EXCEPTION 'IMMUTABLE_PRICE_VERSION: closed effective_to boundary cannot be changed'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.is_archived = FALSE THEN
    PERFORM 1 FROM model_price_entries WHERE id = NEW.entry_id FOR UPDATE;
    SELECT v.id
      INTO v_overlap_id
      FROM model_price_versions v
     WHERE v.entry_id = NEW.entry_id
       AND v.id <> NEW.id
       AND v.is_archived = FALSE
       AND tstzrange(v.effective_from, COALESCE(v.effective_to, 'infinity'::timestamptz), '[)')
           && tstzrange(NEW.effective_from, COALESCE(NEW.effective_to, 'infinity'::timestamptz), '[)')
     LIMIT 1;
    IF v_overlap_id IS NOT NULL THEN
      RAISE EXCEPTION 'PRICE_INTERVAL_OVERLAP: effective window overlaps existing active price version %', v_overlap_id
        USING ERRCODE = 'exclusion_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_model_price_versions_integrity ON model_price_versions;
CREATE TRIGGER trg_model_price_versions_integrity
  BEFORE INSERT OR UPDATE ON model_price_versions
  FOR EACH ROW EXECUTE FUNCTION enforce_model_price_version_integrity();

-- ---------------------------------------------------------------------------
-- 4. Audited Recalculation Runs
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_price_recalculation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  requested_by_handle TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  scope_filter JSONB NOT NULL DEFAULT '{}'::jsonb,
  events_evaluated INTEGER NOT NULL DEFAULT 0 CHECK (events_evaluated >= 0),
  events_repriced INTEGER NOT NULL DEFAULT 0 CHECK (events_repriced >= 0),
  events_unpriced INTEGER NOT NULL DEFAULT 0 CHECK (events_unpriced >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- 5. Event-Time Usage & Attribution Snapshot (1 row per unique session_event)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_usage_attributions (
  event_id UUID PRIMARY KEY REFERENCES session_events(event_id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  account_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  agent_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  source_product TEXT NOT NULL,
  source_adapter TEXT NOT NULL,
  session_ref TEXT,
  primary_task_id UUID,
  task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  project_id UUID,
  group_id UUID,
  shared_group_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  attribution_status TEXT NOT NULL,
  attribution_notes TEXT,
  provider TEXT,
  api TEXT,
  model_requested TEXT,
  model_resolved TEXT,
  model_version TEXT,
  calls INTEGER NOT NULL DEFAULT 1 CHECK (calls >= 0),
  input_tokens BIGINT CHECK (input_tokens IS NULL OR input_tokens >= 0),
  standard_input_tokens BIGINT CHECK (standard_input_tokens IS NULL OR standard_input_tokens >= 0),
  output_tokens BIGINT CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cached_read_tokens BIGINT CHECK (cached_read_tokens IS NULL OR cached_read_tokens >= 0),
  cached_write_tokens BIGINT CHECK (cached_write_tokens IS NULL OR cached_write_tokens >= 0),
  reasoning_tokens BIGINT CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
  tool_tokens BIGINT CHECK (tool_tokens IS NULL OR tool_tokens >= 0),
  total_tokens BIGINT CHECK (total_tokens IS NULL OR total_tokens >= 0),
  cache_included_in_input BOOLEAN,
  duration_ms BIGINT CHECK (duration_ms IS NULL OR duration_ms >= 0),
  usage_present BOOLEAN NOT NULL DEFAULT FALSE,
  duration_present BOOLEAN NOT NULL DEFAULT FALSE,
  provider_actual_amount NUMERIC(18, 8) CHECK (provider_actual_amount IS NULL OR provider_actual_amount >= 0),
  provider_actual_currency TEXT,
  provider_actual_basis TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT telemetry_usage_attributions_status_check
    CHECK (attribution_status IN ('attributed', 'partial', 'unattributed', 'external_connector')),
  CONSTRAINT telemetry_usage_attributions_currency_iso
    CHECK (provider_actual_currency IS NULL OR provider_actual_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT telemetry_usage_attributions_basis_check
    CHECK (provider_actual_basis IS NULL OR provider_actual_basis IN ('provider', 'reconciled', 'estimated'))
);

CREATE INDEX IF NOT EXISTS idx_tua_occurred
  ON telemetry_usage_attributions (occurred_at DESC, event_id DESC);

CREATE INDEX IF NOT EXISTS idx_tua_project_occurred
  ON telemetry_usage_attributions (project_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_tua_group_occurred
  ON telemetry_usage_attributions (group_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_tua_account_occurred
  ON telemetry_usage_attributions (account_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_tua_model_occurred
  ON telemetry_usage_attributions (lower(COALESCE(provider, '')), lower(COALESCE(api, '')), lower(COALESCE(model_resolved, '')), occurred_at DESC);

-- ---------------------------------------------------------------------------
-- 6. Immutable Historical Event Price Estimates Ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_event_price_estimates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES telemetry_usage_attributions(event_id) ON DELETE CASCADE,
  price_version_id UUID REFERENCES model_price_versions(id) ON DELETE RESTRICT,
  price_entry_id UUID REFERENCES model_price_entries(id) ON DELETE RESTRICT,
  recalculation_run_id UUID REFERENCES model_price_recalculation_runs(id) ON DELETE RESTRICT,
  estimation_version INTEGER NOT NULL DEFAULT 1 CHECK (estimation_version >= 1),
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  pricing_status TEXT NOT NULL,
  currency TEXT,
  base_amount NUMERIC(18, 8),
  discount_amount NUMERIC(18, 8),
  estimated_amount NUMERIC(18, 8),
  applied_inputs JSONB NOT NULL,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  calculated_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  superseded_at TIMESTAMPTZ,
  CONSTRAINT telemetry_price_estimates_status_check
    CHECK (pricing_status IN ('priced', 'missing_rate', 'missing_usage', 'unapplicable_unit')),
  CONSTRAINT telemetry_price_estimates_currency_iso
    CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  CONSTRAINT telemetry_price_estimates_unpriced_null_amount CHECK (
    (pricing_status = 'priced' AND estimated_amount IS NOT NULL AND currency IS NOT NULL)
    OR (pricing_status <> 'priced' AND estimated_amount IS NULL)
  ),
  CONSTRAINT telemetry_price_estimates_event_version_unique UNIQUE (event_id, estimation_version)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_telemetry_price_est_current
  ON telemetry_event_price_estimates (event_id)
  WHERE is_current = TRUE;

CREATE INDEX IF NOT EXISTS idx_telemetry_price_est_version
  ON telemetry_event_price_estimates (price_version_id, is_current);

CREATE INDEX IF NOT EXISTS idx_telemetry_price_est_run
  ON telemetry_event_price_estimates (recalculation_run_id)
  WHERE recalculation_run_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_telemetry_price_estimate_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.event_id IS DISTINCT FROM OLD.event_id
    OR NEW.price_version_id IS DISTINCT FROM OLD.price_version_id
    OR NEW.price_entry_id IS DISTINCT FROM OLD.price_entry_id
    OR NEW.recalculation_run_id IS DISTINCT FROM OLD.recalculation_run_id
    OR NEW.estimation_version IS DISTINCT FROM OLD.estimation_version
    OR NEW.pricing_status IS DISTINCT FROM OLD.pricing_status
    OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.base_amount IS DISTINCT FROM OLD.base_amount
    OR NEW.discount_amount IS DISTINCT FROM OLD.discount_amount
    OR NEW.estimated_amount IS DISTINCT FROM OLD.estimated_amount
    OR NEW.applied_inputs IS DISTINCT FROM OLD.applied_inputs
    OR NEW.calculated_at IS DISTINCT FROM OLD.calculated_at
    OR NEW.calculated_by_principal_id IS DISTINCT FROM OLD.calculated_by_principal_id
  THEN
    RAISE EXCEPTION 'IMMUTABLE_PRICE_ESTIMATE: prior estimate rows cannot be mutated; insert a new estimation_version instead'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_telemetry_price_estimates_immutable ON telemetry_event_price_estimates;
CREATE TRIGGER trg_telemetry_price_estimates_immutable
  BEFORE UPDATE ON telemetry_event_price_estimates
  FOR EACH ROW EXECUTE FUNCTION enforce_telemetry_price_estimate_immutable();

-- ---------------------------------------------------------------------------
-- 7. Explicit Dated FX Rates (currency conversion only when requested & dated)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS model_fx_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  from_currency TEXT NOT NULL CHECK (from_currency ~ '^[A-Z]{3}$'),
  to_currency TEXT NOT NULL CHECK (to_currency ~ '^[A-Z]{3}$'),
  rate NUMERIC(18, 8) NOT NULL CHECK (rate > 0),
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ,
  source TEXT NOT NULL DEFAULT 'manual',
  recorded_by_principal_id UUID REFERENCES principals(id) ON DELETE RESTRICT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT model_fx_rates_distinct_currencies CHECK (from_currency <> to_currency),
  CONSTRAINT model_fx_rates_window_order CHECK (effective_to IS NULL OR effective_to > effective_from)
);

CREATE OR REPLACE FUNCTION enforce_model_fx_rate_non_overlap() RETURNS trigger AS $$
DECLARE
  v_overlap_id UUID;
BEGIN
  SELECT r.id
    INTO v_overlap_id
    FROM model_fx_rates r
   WHERE r.from_currency = NEW.from_currency
     AND r.to_currency = NEW.to_currency
     AND r.id <> NEW.id
     AND tstzrange(r.effective_from, COALESCE(r.effective_to, 'infinity'::timestamptz), '[)')
         && tstzrange(NEW.effective_from, COALESCE(NEW.effective_to, 'infinity'::timestamptz), '[)')
   LIMIT 1;
  IF v_overlap_id IS NOT NULL THEN
    RAISE EXCEPTION 'FX_INTERVAL_OVERLAP: FX rate window overlaps existing rate %', v_overlap_id
      USING ERRCODE = 'exclusion_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_model_fx_rates_non_overlap ON model_fx_rates;
CREATE TRIGGER trg_model_fx_rates_non_overlap
  BEFORE INSERT OR UPDATE ON model_fx_rates
  FOR EACH ROW EXECUTE FUNCTION enforce_model_fx_rate_non_overlap();

-- ---------------------------------------------------------------------------
-- 8. Seed Maintained Reference Price Catalogue Entries (replay-safe)
-- ---------------------------------------------------------------------------
INSERT INTO model_price_entries (
  id, scope_kind, scope_id, provider, api, model_pattern, model_version,
  is_custom_or_local, display_name, provenance_source, provenance_url, source_date
) VALUES
  (
    'a0000245-0001-4000-8000-000000000001',
    'reference', 'default', 'openai', 'responses', 'gpt-4o', '2024-11-20',
    FALSE, 'OpenAI GPT-4o (Reference)', 'openai-published-pricing', 'https://openai.com/api/pricing/', DATE '2026-12-01'
  ),
  (
    'a0000245-0001-4000-8000-000000000002',
    'reference', 'default', 'openai', 'responses', 'gpt-5', '2025-08-07',
    FALSE, 'OpenAI GPT-5 (Reference)', 'openai-published-pricing', 'https://openai.com/api/pricing/', DATE '2026-12-01'
  ),
  (
    'a0000245-0001-4000-8000-000000000003',
    'reference', 'default', 'anthropic', 'messages', 'claude-sonnet-4-5', '20250929',
    FALSE, 'Anthropic Claude Sonnet 4.5 (Reference)', 'anthropic-published-pricing', 'https://www.anthropic.com/pricing', DATE '2026-12-01'
  ),
  (
    'a0000245-0001-4000-8000-000000000004',
    'reference', 'default', 'anthropic', 'messages', 'claude-opus-4-1', '20250805',
    FALSE, 'Anthropic Claude Opus 4.1 (Reference)', 'anthropic-published-pricing', 'https://www.anthropic.com/pricing', DATE '2026-12-01'
  ),
  (
    'a0000245-0001-4000-8000-000000000005',
    'reference', 'default', 'google', 'generateContent', 'gemini-2.5-pro', '001',
    FALSE, 'Google Gemini 2.5 Pro (Reference)', 'google-gemini-pricing', 'https://ai.google.dev/gemini-api/docs/pricing', DATE '2026-12-01'
  ),
  (
    'a0000245-0001-4000-8000-000000000006',
    'reference', 'default', 'google', 'generateContent', 'gemini-2.5-flash', '001',
    FALSE, 'Google Gemini 2.5 Flash (Reference)', 'google-gemini-pricing', 'https://ai.google.dev/gemini-api/docs/pricing', DATE '2026-12-01'
  )
ON CONFLICT DO NOTHING;

INSERT INTO model_price_versions (
  id, entry_id, version_number, effective_from, effective_to, currency, per_unit_tokens,
  input_rate, cached_read_rate, cached_write_rate, output_rate, reasoning_rate, tool_rate,
  cached_reads_included_in_input, fixed_per_call_rate, per_second_rate, discount_percent,
  tier_rules, notes
) VALUES
  (
    'b0000245-0001-4000-8000-000000000001',
    'a0000245-0001-4000-8000-000000000001',
    1, TIMESTAMPTZ '2026-01-01T00:00:00Z', NULL, 'USD', 1000000,
    2.50000000, 1.25000000, NULL, 10.00000000, NULL, NULL,
    TRUE, 0, 0, 0, '[]'::jsonb, 'Reference OpenAI GPT-4o list pricing'
  ),
  (
    'b0000245-0001-4000-8000-000000000002',
    'a0000245-0001-4000-8000-000000000002',
    1, TIMESTAMPTZ '2026-01-01T00:00:00Z', NULL, 'USD', 1000000,
    1.25000000, 0.12500000, NULL, 10.00000000, 10.00000000, NULL,
    TRUE, 0, 0, 0, '[]'::jsonb, 'Reference OpenAI GPT-5 list pricing'
  ),
  (
    'b0000245-0001-4000-8000-000000000003',
    'a0000245-0001-4000-8000-000000000003',
    1, TIMESTAMPTZ '2026-01-01T00:00:00Z', NULL, 'USD', 1000000,
    3.00000000, 0.30000000, 3.75000000, 15.00000000, NULL, NULL,
    FALSE, 0, 0, 0, '[]'::jsonb, 'Reference Anthropic Claude Sonnet 4.5 list pricing (additive cache buckets)'
  ),
  (
    'b0000245-0001-4000-8000-000000000004',
    'a0000245-0001-4000-8000-000000000004',
    1, TIMESTAMPTZ '2026-01-01T00:00:00Z', NULL, 'USD', 1000000,
    15.00000000, 1.50000000, 18.75000000, 75.00000000, NULL, NULL,
    FALSE, 0, 0, 0, '[]'::jsonb, 'Reference Anthropic Claude Opus 4.1 list pricing (additive cache buckets)'
  ),
  (
    'b0000245-0001-4000-8000-000000000005',
    'a0000245-0001-4000-8000-000000000005',
    1, TIMESTAMPTZ '2026-01-01T00:00:00Z', NULL, 'USD', 1000000,
    1.25000000, 0.31000000, NULL, 10.00000000, 10.00000000, NULL,
    TRUE, 0, 0, 0, '[]'::jsonb, 'Reference Google Gemini 2.5 Pro list pricing'
  ),
  (
    'b0000245-0001-4000-8000-000000000006',
    'a0000245-0001-4000-8000-000000000006',
    1, TIMESTAMPTZ '2026-01-01T00:00:00Z', NULL, 'USD', 1000000,
    0.30000000, 0.07500000, NULL, 2.50000000, 2.50000000, NULL,
    TRUE, 0, 0, 0, '[]'::jsonb, 'Reference Google Gemini 2.5 Flash list pricing'
  )
ON CONFLICT DO NOTHING;
