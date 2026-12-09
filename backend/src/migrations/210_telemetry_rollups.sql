-- 210_telemetry_rollups.sql
-- E1114: Telemetry Rollup v1.1 (ratified draft sha256: 036ed79b5f67bd40189498b8ea8eb630456e37d1e3882cc1b45c95be86b27afb).
--
-- Builds:
--   1. Targeted composite indexes on session_events for bounded account/window/presence/grouping reads.
--   2. Compact hourly session summary table (telemetry_session_account_hourly_buckets) supporting exact
--      [windowStart, inf) clipping via telemetry_ceil_utc_hour + cross-account root merge.
--   3. Hourly and daily (TS-9) usage rollup tables (telemetry_usage_rollups_hourly, telemetry_usage_rollups_daily).
--   4. Operational rollup state table (telemetry_rollup_state):
--        - Fresh install (no existing envelope rows in session_events): starts ON.
--        - Upgrade (existing envelope rows present): starts OFF with backfill_status = 'pending'
--          until chunked backfill completes.
--   5. Incremental INSERT trigger (idempotent under ON CONFLICT DO NOTHING replay), immutability guard,
--      and statement-level AFTER DELETE retention trigger (leaves daily rollups intact per TS-9).
--   6. Idempotent recompute_telemetry_rollups(p_from, p_to) that NEVER deletes or reduces daily totals.
--
-- Idempotent and replay-safe within one implicit transaction (no BEGIN/COMMIT).

-- ---------------------------------------------------------------------------
-- 1. Targeted Composite Indexes on session_events
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_session_events_account_observed_at
  ON session_events (account_id, observed_at DESC)
  WHERE schema_version IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_events_observed_at
  ON session_events (observed_at DESC)
  WHERE schema_version IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_events_envelope_grouping_account
  ON session_events (account_id, connector_id, source_product, session_ref, observed_at DESC, event_id DESC)
  WHERE schema_version IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_session_events_envelope_presence_account
  ON session_events (account_id, connector_id, source_product, observed_at DESC, event_id DESC)
  WHERE schema_version IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Shared SQL Helpers (S-D3 allTokens, jsonNumber, ceil_utc_hour, models cap64)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION telemetry_event_all_tokens(
  p_adapter TEXT,
  p_provider TEXT,
  p_input NUMERIC,
  p_output NUMERIC,
  p_cached_read NUMERIC,
  p_cached_write NUMERIC
) RETURNS TABLE (all_tokens NUMERIC, all_tokens_unknown NUMERIC)
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT
    CASE
      WHEN p_adapter IN ('otlp.openinference', 'otlp.genai')
        THEN COALESCE(p_input, 0) + COALESCE(p_output, 0)
      WHEN p_provider = 'anthropic' OR p_adapter IN ('antigravity-transcript')
        THEN COALESCE(p_input, 0) + COALESCE(p_output, 0) + COALESCE(p_cached_read, 0) + COALESCE(p_cached_write, 0)
      ELSE COALESCE(p_input, 0) + COALESCE(p_output, 0)
    END AS all_tokens,
    CASE
      WHEN p_adapter IN ('otlp.openinference', 'otlp.genai', 'antigravity-transcript')
        OR p_provider IN ('anthropic', 'openai', 'google')
        THEN 0::numeric
      ELSE COALESCE(p_input, 0) + COALESCE(p_output, 0)
    END AS all_tokens_unknown;
$fn$;

CREATE OR REPLACE FUNCTION telemetry_safe_numeric(p_val TEXT) RETURNS NUMERIC
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN p_val ~ '^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$' THEN p_val::numeric
    ELSE NULL
  END;
$fn$;

CREATE OR REPLACE FUNCTION telemetry_ceil_utc_hour(p_ts TIMESTAMPTZ) RETURNS TIMESTAMPTZ
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE
    WHEN p_ts = date_trunc('hour', p_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
      THEN p_ts
    ELSE date_trunc('hour', p_ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + INTERVAL '1 hour'
  END;
$fn$;

CREATE OR REPLACE FUNCTION telemetry_merge_models_cap64(p_existing TEXT[], p_add TEXT) RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT COALESCE(
    ARRAY(
      SELECT u.m
        FROM (
          SELECT unnest(COALESCE(p_existing, '{}'::text[])) AS m
          UNION
          SELECT p_add AS m WHERE p_add IS NOT NULL AND p_add <> ''
        ) u
       WHERE u.m IS NOT NULL AND u.m <> ''
       ORDER BY u.m COLLATE "C" ASC
       LIMIT 64
    ),
    '{}'::text[]
  );
$fn$;

-- ---------------------------------------------------------------------------
-- 3. Hourly Per-Session Summary Table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_session_account_hourly_buckets (
  bucket_hour                   TIMESTAMPTZ NOT NULL,
  account_id                    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id                  UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  source_product                TEXT NOT NULL,
  session_ref                   TEXT NOT NULL,
  started_at                    TIMESTAMPTZ NOT NULL,
  last_seen_at                  TIMESTAMPTZ NOT NULL,
  last_event_id                 UUID NOT NULL,
  last_phase                    TEXT,
  event_count                   BIGINT NOT NULL DEFAULT 0 CHECK (event_count >= 0),
  error_count                   BIGINT NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  requests                      NUMERIC NOT NULL DEFAULT 0 CHECK (requests >= 0),
  input_tokens                  NUMERIC NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens                 NUMERIC NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cached_read_tokens            NUMERIC NOT NULL DEFAULT 0 CHECK (cached_read_tokens >= 0),
  cached_write_tokens           NUMERIC NOT NULL DEFAULT 0 CHECK (cached_write_tokens >= 0),
  reasoning_tokens              NUMERIC NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  tool_tokens                   NUMERIC NOT NULL DEFAULT 0 CHECK (tool_tokens >= 0),
  all_tokens                    NUMERIC NOT NULL DEFAULT 0 CHECK (all_tokens >= 0),
  all_tokens_unknown_convention NUMERIC NOT NULL DEFAULT 0 CHECK (all_tokens_unknown_convention >= 0),
  has_model                     BOOLEAN NOT NULL DEFAULT FALSE,
  effort_mask                   INTEGER NOT NULL DEFAULT 0 CHECK (effort_mask >= 0 AND effort_mask <= 127),
  models                        TEXT[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(models) <= 64),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bucket_hour, account_id, connector_id, source_product, session_ref)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_session_hourly_account_hour
  ON telemetry_session_account_hourly_buckets (account_id, bucket_hour DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_session_hourly_hour
  ON telemetry_session_account_hourly_buckets (bucket_hour DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_session_hourly_session
  ON telemetry_session_account_hourly_buckets (account_id, connector_id, source_product, session_ref, bucket_hour DESC);

-- ---------------------------------------------------------------------------
-- 4. Hourly & Daily (TS-9) Usage Rollup Tables
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_usage_rollups_hourly (
  rollup_id                     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket_hour                   TIMESTAMPTZ NOT NULL,
  account_id                    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id                  UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  source_product                TEXT NOT NULL,
  model_provider                TEXT,
  model_resolved                TEXT,
  cost_currency                 TEXT,
  cost_basis                    TEXT,
  first_seen_at                 TIMESTAMPTZ NOT NULL,
  last_seen_at                  TIMESTAMPTZ NOT NULL,
  events                        BIGINT NOT NULL DEFAULT 0 CHECK (events >= 0),
  errors                        BIGINT NOT NULL DEFAULT 0 CHECK (errors >= 0),
  requests                      NUMERIC NOT NULL DEFAULT 0 CHECK (requests >= 0),
  input_tokens                  NUMERIC NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens                 NUMERIC NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cached_read_tokens            NUMERIC NOT NULL DEFAULT 0 CHECK (cached_read_tokens >= 0),
  cached_write_tokens           NUMERIC NOT NULL DEFAULT 0 CHECK (cached_write_tokens >= 0),
  reasoning_tokens              NUMERIC NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  tool_tokens                   NUMERIC NOT NULL DEFAULT 0 CHECK (tool_tokens >= 0),
  all_tokens                    NUMERIC NOT NULL DEFAULT 0 CHECK (all_tokens >= 0),
  all_tokens_unknown_convention NUMERIC NOT NULL DEFAULT 0 CHECK (all_tokens_unknown_convention >= 0),
  cost_amount                   NUMERIC NOT NULL DEFAULT 0,
  duration_ms                   NUMERIC NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  CONSTRAINT uq_telemetry_usage_rollups_hourly_grain UNIQUE NULLS NOT DISTINCT (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis
  )
);

CREATE INDEX IF NOT EXISTS idx_telemetry_usage_rollups_hourly_account_hour
  ON telemetry_usage_rollups_hourly (account_id, bucket_hour DESC);

CREATE INDEX IF NOT EXISTS idx_telemetry_usage_rollups_hourly_hour
  ON telemetry_usage_rollups_hourly (bucket_hour DESC);

CREATE TABLE IF NOT EXISTS telemetry_usage_rollups_daily (
  rollup_id                     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  usage_day                     DATE NOT NULL,
  account_id                    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id                  UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  source_product                TEXT NOT NULL,
  model_provider                TEXT,
  model_resolved                TEXT,
  cost_currency                 TEXT,
  cost_basis                    TEXT,
  events                        BIGINT NOT NULL DEFAULT 0 CHECK (events >= 0),
  errors                        BIGINT NOT NULL DEFAULT 0 CHECK (errors >= 0),
  requests                      NUMERIC NOT NULL DEFAULT 0 CHECK (requests >= 0),
  input_tokens                  NUMERIC NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens                 NUMERIC NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cached_read_tokens            NUMERIC NOT NULL DEFAULT 0 CHECK (cached_read_tokens >= 0),
  cached_write_tokens           NUMERIC NOT NULL DEFAULT 0 CHECK (cached_write_tokens >= 0),
  reasoning_tokens              NUMERIC NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  tool_tokens                   NUMERIC NOT NULL DEFAULT 0 CHECK (tool_tokens >= 0),
  all_tokens                    NUMERIC NOT NULL DEFAULT 0 CHECK (all_tokens >= 0),
  all_tokens_unknown_convention NUMERIC NOT NULL DEFAULT 0 CHECK (all_tokens_unknown_convention >= 0),
  cost_amount                   NUMERIC NOT NULL DEFAULT 0,
  duration_ms                   NUMERIC NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  CONSTRAINT uq_telemetry_usage_rollups_daily_grain UNIQUE NULLS NOT DISTINCT (
    usage_day, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis
  )
);

CREATE INDEX IF NOT EXISTS idx_telemetry_usage_rollups_daily_account_day
  ON telemetry_usage_rollups_daily (account_id, usage_day DESC);

-- ---------------------------------------------------------------------------
-- 5. Rollup State Table (fresh install -> ON; upgrade -> OFF until backfill)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_rollup_state (
  id                 INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  mode               TEXT NOT NULL CHECK (mode IN ('off', 'shadow', 'on')),
  backfill_status    TEXT NOT NULL CHECK (backfill_status IN ('not_needed', 'pending', 'running', 'complete')),
  backfill_watermark TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO telemetry_rollup_state (id, mode, backfill_status, backfill_watermark)
SELECT
  1,
  CASE WHEN EXISTS (SELECT 1 FROM session_events WHERE schema_version IS NOT NULL LIMIT 1) THEN 'off' ELSE 'on' END,
  CASE WHEN EXISTS (SELECT 1 FROM session_events WHERE schema_version IS NOT NULL LIMIT 1) THEN 'pending' ELSE 'not_needed' END,
  NULL
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 6. Incremental Insert Trigger + Immutability Guard + Statement Delete Trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_session_events_rollup_insert() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_adapter      TEXT := NEW.payload->'source'->>'adapter';
  v_provider     TEXT := NEW.payload->'model'->>'provider';
  v_model        TEXT := NEW.payload->'model'->>'resolved';
  v_requested    TEXT := NEW.payload->'model'->>'requested';
  v_effort_bit   INTEGER := CASE NEW.payload->'model'->>'reasoning_effort'
    WHEN 'none' THEN 1 WHEN 'minimal' THEN 2 WHEN 'low' THEN 4
    WHEN 'medium' THEN 8 WHEN 'high' THEN 16 WHEN 'xhigh' THEN 32
    WHEN 'max' THEN 64 ELSE 0 END;
  v_phase        TEXT := NEW.payload->>'phase';
  v_requests     NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'requests'), 0);
  v_input        NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'input_tokens'), 0);
  v_output       NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'output_tokens'), 0);
  v_cached_read  NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'cached_read_tokens'), 0);
  v_cached_write NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'cached_write_tokens'), 0);
  v_reasoning    NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'reasoning_tokens'), 0);
  v_tool         NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'usage'->>'tool_tokens'), 0);
  v_cost_curr    TEXT := NEW.payload->'usage'->'cost'->>'currency';
  v_cost_raw     NUMERIC := telemetry_safe_numeric(NEW.payload->'usage'->'cost'->>'amount');
  v_cost_basis   TEXT := CASE WHEN v_cost_raw IS NOT NULL THEN COALESCE(NEW.payload->'usage'->'cost'->>'basis', 'estimated') ELSE NULL END;
  v_cost_amt     NUMERIC := COALESCE(v_cost_raw, 0);
  v_dur_ms       NUMERIC := COALESCE(telemetry_safe_numeric(NEW.payload->'timing'->>'duration_ms'), 0);
  v_has_model    BOOLEAN := (NEW.event_kind = 'model_call' OR v_provider IS NOT NULL OR v_requested IS NOT NULL OR v_model IS NOT NULL);
  v_err          BIGINT := CASE WHEN NEW.event_kind = 'error' THEN 1 ELSE 0 END;
  v_all_tokens   NUMERIC;
  v_all_unk      NUMERIC;
  v_hour         TIMESTAMPTZ := date_trunc('hour', NEW.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_day          DATE := (NEW.observed_at AT TIME ZONE 'UTC')::date;
BEGIN
  SELECT t.all_tokens, t.all_tokens_unknown INTO v_all_tokens, v_all_unk
    FROM telemetry_event_all_tokens(v_adapter, v_provider, v_input, v_output, v_cached_read, v_cached_write) t;

  IF NEW.session_ref IS NOT NULL THEN
    INSERT INTO telemetry_session_account_hourly_buckets (
      bucket_hour, account_id, connector_id, source_product, session_ref,
      started_at, last_seen_at, last_event_id, last_phase, event_count, error_count,
      requests, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
      reasoning_tokens, tool_tokens, all_tokens, all_tokens_unknown_convention,
      has_model, effort_mask, models
    ) VALUES (
      v_hour, NEW.account_id, NEW.connector_id, NEW.source_product, NEW.session_ref,
      NEW.observed_at, NEW.observed_at, NEW.event_id, v_phase, 1, v_err,
      v_requests, v_input, v_output, v_cached_read, v_cached_write,
      v_reasoning, v_tool, v_all_tokens, v_all_unk,
      v_has_model, v_effort_bit,
      telemetry_merge_models_cap64('{}'::text[], v_model)
    )
    ON CONFLICT (bucket_hour, account_id, connector_id, source_product, session_ref) DO UPDATE SET
      started_at = LEAST(telemetry_session_account_hourly_buckets.started_at, EXCLUDED.started_at),
      last_seen_at = GREATEST(telemetry_session_account_hourly_buckets.last_seen_at, EXCLUDED.last_seen_at),
      last_event_id = CASE
        WHEN (EXCLUDED.last_seen_at, EXCLUDED.last_event_id) > (telemetry_session_account_hourly_buckets.last_seen_at, telemetry_session_account_hourly_buckets.last_event_id)
        THEN EXCLUDED.last_event_id
        ELSE telemetry_session_account_hourly_buckets.last_event_id
      END,
      last_phase = CASE
        WHEN (EXCLUDED.last_seen_at, EXCLUDED.last_event_id) > (telemetry_session_account_hourly_buckets.last_seen_at, telemetry_session_account_hourly_buckets.last_event_id)
        THEN EXCLUDED.last_phase
        ELSE telemetry_session_account_hourly_buckets.last_phase
      END,
      event_count = telemetry_session_account_hourly_buckets.event_count + 1,
      error_count = telemetry_session_account_hourly_buckets.error_count + EXCLUDED.error_count,
      requests = telemetry_session_account_hourly_buckets.requests + EXCLUDED.requests,
      input_tokens = telemetry_session_account_hourly_buckets.input_tokens + EXCLUDED.input_tokens,
      output_tokens = telemetry_session_account_hourly_buckets.output_tokens + EXCLUDED.output_tokens,
      cached_read_tokens = telemetry_session_account_hourly_buckets.cached_read_tokens + EXCLUDED.cached_read_tokens,
      cached_write_tokens = telemetry_session_account_hourly_buckets.cached_write_tokens + EXCLUDED.cached_write_tokens,
      reasoning_tokens = telemetry_session_account_hourly_buckets.reasoning_tokens + EXCLUDED.reasoning_tokens,
      tool_tokens = telemetry_session_account_hourly_buckets.tool_tokens + EXCLUDED.tool_tokens,
      all_tokens = telemetry_session_account_hourly_buckets.all_tokens + EXCLUDED.all_tokens,
      all_tokens_unknown_convention = telemetry_session_account_hourly_buckets.all_tokens_unknown_convention + EXCLUDED.all_tokens_unknown_convention,
      has_model = telemetry_session_account_hourly_buckets.has_model OR EXCLUDED.has_model,
      effort_mask = (telemetry_session_account_hourly_buckets.effort_mask | EXCLUDED.effort_mask),
      models = CASE
        WHEN v_model IS NULL OR v_model = '' OR v_model = ANY(telemetry_session_account_hourly_buckets.models)
          THEN telemetry_session_account_hourly_buckets.models
        ELSE telemetry_merge_models_cap64(telemetry_session_account_hourly_buckets.models, v_model)
      END,
      updated_at = NOW();
  END IF;

  INSERT INTO telemetry_usage_rollups_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis,
    first_seen_at, last_seen_at,
    events, errors, requests, input_tokens, output_tokens,
    cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens,
    all_tokens, all_tokens_unknown_convention, cost_amount, duration_ms
  ) VALUES (
    v_hour, NEW.account_id, NEW.connector_id, NEW.source_product,
    v_provider, v_model, v_cost_curr, v_cost_basis,
    NEW.observed_at, NEW.observed_at,
    1, v_err, v_requests, v_input, v_output,
    v_cached_read, v_cached_write, v_reasoning, v_tool,
    v_all_tokens, v_all_unk, v_cost_amt, v_dur_ms
  )
  ON CONFLICT ON CONSTRAINT uq_telemetry_usage_rollups_hourly_grain DO UPDATE SET
    first_seen_at = LEAST(telemetry_usage_rollups_hourly.first_seen_at, EXCLUDED.first_seen_at),
    last_seen_at = GREATEST(telemetry_usage_rollups_hourly.last_seen_at, EXCLUDED.last_seen_at),
    events = telemetry_usage_rollups_hourly.events + 1,
    errors = telemetry_usage_rollups_hourly.errors + EXCLUDED.errors,
    requests = telemetry_usage_rollups_hourly.requests + EXCLUDED.requests,
    input_tokens = telemetry_usage_rollups_hourly.input_tokens + EXCLUDED.input_tokens,
    output_tokens = telemetry_usage_rollups_hourly.output_tokens + EXCLUDED.output_tokens,
    cached_read_tokens = telemetry_usage_rollups_hourly.cached_read_tokens + EXCLUDED.cached_read_tokens,
    cached_write_tokens = telemetry_usage_rollups_hourly.cached_write_tokens + EXCLUDED.cached_write_tokens,
    reasoning_tokens = telemetry_usage_rollups_hourly.reasoning_tokens + EXCLUDED.reasoning_tokens,
    tool_tokens = telemetry_usage_rollups_hourly.tool_tokens + EXCLUDED.tool_tokens,
    all_tokens = telemetry_usage_rollups_hourly.all_tokens + EXCLUDED.all_tokens,
    all_tokens_unknown_convention = telemetry_usage_rollups_hourly.all_tokens_unknown_convention + EXCLUDED.all_tokens_unknown_convention,
    cost_amount = telemetry_usage_rollups_hourly.cost_amount + EXCLUDED.cost_amount,
    duration_ms = telemetry_usage_rollups_hourly.duration_ms + EXCLUDED.duration_ms;

  INSERT INTO telemetry_usage_rollups_daily (
    usage_day, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis,
    events, errors, requests, input_tokens, output_tokens,
    cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens,
    all_tokens, all_tokens_unknown_convention, cost_amount, duration_ms
  ) VALUES (
    v_day, NEW.account_id, NEW.connector_id, NEW.source_product,
    v_provider, v_model, v_cost_curr, v_cost_basis,
    1, v_err, v_requests, v_input, v_output,
    v_cached_read, v_cached_write, v_reasoning, v_tool,
    v_all_tokens, v_all_unk, v_cost_amt, v_dur_ms
  )
  ON CONFLICT ON CONSTRAINT uq_telemetry_usage_rollups_daily_grain DO UPDATE SET
    events = telemetry_usage_rollups_daily.events + 1,
    errors = telemetry_usage_rollups_daily.errors + EXCLUDED.errors,
    requests = telemetry_usage_rollups_daily.requests + EXCLUDED.requests,
    input_tokens = telemetry_usage_rollups_daily.input_tokens + EXCLUDED.input_tokens,
    output_tokens = telemetry_usage_rollups_daily.output_tokens + EXCLUDED.output_tokens,
    cached_read_tokens = telemetry_usage_rollups_daily.cached_read_tokens + EXCLUDED.cached_read_tokens,
    cached_write_tokens = telemetry_usage_rollups_daily.cached_write_tokens + EXCLUDED.cached_write_tokens,
    reasoning_tokens = telemetry_usage_rollups_daily.reasoning_tokens + EXCLUDED.reasoning_tokens,
    tool_tokens = telemetry_usage_rollups_daily.tool_tokens + EXCLUDED.tool_tokens,
    all_tokens = telemetry_usage_rollups_daily.all_tokens + EXCLUDED.all_tokens,
    all_tokens_unknown_convention = telemetry_usage_rollups_daily.all_tokens_unknown_convention + EXCLUDED.all_tokens_unknown_convention,
    cost_amount = telemetry_usage_rollups_daily.cost_amount + EXCLUDED.cost_amount,
    duration_ms = telemetry_usage_rollups_daily.duration_ms + EXCLUDED.duration_ms;

  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_session_events_rollup_insert ON session_events;
CREATE TRIGGER trg_session_events_rollup_insert
  AFTER INSERT ON session_events
  FOR EACH ROW
  WHEN (NEW.schema_version IS NOT NULL)
  EXECUTE FUNCTION fn_session_events_rollup_insert();

CREATE OR REPLACE FUNCTION fn_session_events_envelope_immutable() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.connector_id IS DISTINCT FROM OLD.connector_id
     OR NEW.source_product IS DISTINCT FROM OLD.source_product
     OR NEW.session_ref IS DISTINCT FROM OLD.session_ref
     OR NEW.event_kind IS DISTINCT FROM OLD.event_kind
     OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.schema_version IS DISTINCT FROM OLD.schema_version THEN
    RAISE EXCEPTION 'ENVELOPE_EVENT_IMMUTABLE: envelope fields cannot be mutated after ingest';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION fn_session_events_rollup_update() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM old_rows o
      JOIN new_rows n ON n.event_id = o.event_id
     WHERE o.observed_at IS DISTINCT FROM n.observed_at
       AND COALESCE(o.schema_version, n.schema_version) IS NOT NULL
  ) THEN
    RETURN NULL;
  END IF;
  WITH affected_sessions AS (
    SELECT DISTINCT
           date_trunc('hour', r.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
           r.account_id,
           r.connector_id,
           r.source_product,
           r.session_ref
      FROM (
        SELECT observed_at, account_id, connector_id, source_product, session_ref, schema_version FROM old_rows
        UNION ALL
        SELECT observed_at, account_id, connector_id, source_product, session_ref, schema_version FROM new_rows
      ) r
     WHERE r.schema_version IS NOT NULL
       AND r.session_ref IS NOT NULL
       AND r.observed_at IS NOT NULL
  )
  DELETE FROM telemetry_session_account_hourly_buckets b
   USING affected_sessions ts
   WHERE b.bucket_hour = ts.bucket_hour
     AND b.account_id = ts.account_id
     AND b.connector_id = ts.connector_id
     AND b.source_product = ts.source_product
     AND b.session_ref = ts.session_ref;

  WITH affected_sessions AS (
    SELECT DISTINCT
           date_trunc('hour', r.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
           r.account_id,
           r.connector_id,
           r.source_product,
           r.session_ref
      FROM (
        SELECT observed_at, account_id, connector_id, source_product, session_ref, schema_version FROM old_rows
        UNION ALL
        SELECT observed_at, account_id, connector_id, source_product, session_ref, schema_version FROM new_rows
      ) r
     WHERE r.schema_version IS NOT NULL
       AND r.session_ref IS NOT NULL
       AND r.observed_at IS NOT NULL
  )
  INSERT INTO telemetry_session_account_hourly_buckets (
    bucket_hour, account_id, connector_id, source_product, session_ref,
    started_at, last_seen_at, last_event_id, last_phase, event_count, error_count,
    requests, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
    reasoning_tokens, tool_tokens, all_tokens, all_tokens_unknown_convention,
    has_model, effort_mask, models
  )
  SELECT ts.bucket_hour,
         e.account_id,
         e.connector_id,
         e.source_product,
         e.session_ref,
         MIN(e.observed_at),
         MAX(e.observed_at),
         (ARRAY_AGG(e.event_id ORDER BY e.observed_at DESC, e.event_id DESC))[1],
         (ARRAY_AGG(e.payload->>'phase' ORDER BY e.observed_at DESC, e.event_id DESC))[1],
         COUNT(*),
         COUNT(*) FILTER (WHERE e.event_kind = 'error'),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'requests')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'input_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'output_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'reasoning_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'tool_tokens')), 0),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(t.all_tokens_unknown), 0),
         BOOL_OR(e.event_kind = 'model_call' OR e.payload->'model'->>'provider' IS NOT NULL OR e.payload->'model'->>'requested' IS NOT NULL OR e.payload->'model'->>'resolved' IS NOT NULL),
         COALESCE(BIT_OR(CASE e.payload->'model'->>'reasoning_effort'
           WHEN 'none' THEN 1 WHEN 'minimal' THEN 2 WHEN 'low' THEN 4
           WHEN 'medium' THEN 8 WHEN 'high' THEN 16 WHEN 'xhigh' THEN 32
           WHEN 'max' THEN 64 ELSE 0 END), 0),
         COALESCE(
           (SELECT ARRAY_AGG(m ORDER BY m COLLATE "C" ASC)
              FROM (
                SELECT m_ev AS m
                  FROM unnest(ARRAY_REMOVE(ARRAY_AGG(e.payload->'model'->>'resolved'), NULL)) AS m_ev
                 WHERE m_ev <> ''
                 GROUP BY m_ev
                 ORDER BY m_ev COLLATE "C" ASC
                 LIMIT 64
              ) s),
           '{}'::text[]
         )
    FROM affected_sessions ts
    JOIN session_events e
      ON e.schema_version IS NOT NULL
     AND e.account_id = ts.account_id
     AND e.connector_id = ts.connector_id
     AND e.source_product = ts.source_product
     AND e.session_ref = ts.session_ref
     AND e.observed_at >= ts.bucket_hour
     AND e.observed_at < ts.bucket_hour + INTERVAL '1 hour'
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   GROUP BY ts.bucket_hour, e.account_id, e.connector_id, e.source_product, e.session_ref;

  WITH affected_usage AS (
    SELECT DISTINCT
           date_trunc('hour', r.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
           r.account_id,
           r.connector_id,
           r.source_product
      FROM (
        SELECT observed_at, account_id, connector_id, source_product, schema_version FROM old_rows
        UNION ALL
        SELECT observed_at, account_id, connector_id, source_product, schema_version FROM new_rows
      ) r
     WHERE r.schema_version IS NOT NULL
       AND r.observed_at IS NOT NULL
  )
  DELETE FROM telemetry_usage_rollups_hourly u
   USING affected_usage tu
   WHERE u.bucket_hour = tu.bucket_hour
     AND u.account_id = tu.account_id
     AND u.connector_id = tu.connector_id
     AND u.source_product = tu.source_product;

  WITH affected_usage AS (
    SELECT DISTINCT
           date_trunc('hour', r.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
           r.account_id,
           r.connector_id,
           r.source_product
      FROM (
        SELECT observed_at, account_id, connector_id, source_product, schema_version FROM old_rows
        UNION ALL
        SELECT observed_at, account_id, connector_id, source_product, schema_version FROM new_rows
      ) r
     WHERE r.schema_version IS NOT NULL
       AND r.observed_at IS NOT NULL
  )
  INSERT INTO telemetry_usage_rollups_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis,
    first_seen_at, last_seen_at,
    events, errors, requests, input_tokens, output_tokens,
    cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens,
    all_tokens, all_tokens_unknown_convention, cost_amount, duration_ms
  )
  SELECT tu.bucket_hour,
         e.account_id,
         e.connector_id,
         e.source_product,
         e.payload->'model'->>'provider',
         e.payload->'model'->>'resolved',
         e.payload->'usage'->'cost'->>'currency',
         CASE WHEN telemetry_safe_numeric(e.payload->'usage'->'cost'->>'amount') IS NOT NULL
              THEN COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') ELSE NULL END,
         MIN(e.observed_at),
         MAX(e.observed_at),
         COUNT(*),
         COUNT(*) FILTER (WHERE e.event_kind = 'error'),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'requests')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'input_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'output_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'reasoning_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'tool_tokens')), 0),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(t.all_tokens_unknown), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->'cost'->>'amount')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'timing'->>'duration_ms')), 0)
    FROM affected_usage tu
    JOIN session_events e
      ON e.schema_version IS NOT NULL
     AND e.account_id = tu.account_id
     AND e.connector_id = tu.connector_id
     AND e.source_product = tu.source_product
     AND e.observed_at >= tu.bucket_hour
     AND e.observed_at < tu.bucket_hour + INTERVAL '1 hour'
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   GROUP BY tu.bucket_hour, e.account_id, e.connector_id, e.source_product, 5, 6, 7, 8;

  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_session_events_rollup_update ON session_events;
CREATE TRIGGER trg_session_events_rollup_update
  AFTER UPDATE ON session_events
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION fn_session_events_rollup_update();

DROP TRIGGER IF EXISTS trg_session_events_envelope_immutable ON session_events;
CREATE TRIGGER trg_session_events_envelope_immutable
  BEFORE UPDATE ON session_events
  FOR EACH ROW
  WHEN (OLD.schema_version IS NOT NULL)
  EXECUTE FUNCTION fn_session_events_envelope_immutable();

CREATE OR REPLACE FUNCTION fn_session_events_rollup_delete() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
BEGIN
  -- 1. Recompute affected hourly session buckets; telemetry_usage_rollups_daily stays intact per TS-9.
  DELETE FROM telemetry_session_account_hourly_buckets b
   USING (
     SELECT DISTINCT
            date_trunc('hour', d.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
            d.account_id,
            d.connector_id,
            d.source_product,
            d.session_ref
       FROM deleted_rows d
      WHERE d.schema_version IS NOT NULL
        AND d.session_ref IS NOT NULL
        AND d.observed_at IS NOT NULL
   ) ts
   WHERE b.bucket_hour = ts.bucket_hour
     AND b.account_id = ts.account_id
     AND b.connector_id = ts.connector_id
     AND b.source_product = ts.source_product
     AND b.session_ref = ts.session_ref;

  WITH touched_sessions AS (
    SELECT DISTINCT
           date_trunc('hour', d.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
           d.account_id,
           d.connector_id,
           d.source_product,
           d.session_ref
      FROM deleted_rows d
     WHERE d.schema_version IS NOT NULL
       AND d.session_ref IS NOT NULL
       AND d.observed_at IS NOT NULL
  )
  INSERT INTO telemetry_session_account_hourly_buckets (
    bucket_hour, account_id, connector_id, source_product, session_ref,
    started_at, last_seen_at, last_event_id, last_phase, event_count, error_count,
    requests, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
    reasoning_tokens, tool_tokens, all_tokens, all_tokens_unknown_convention,
    has_model, effort_mask, models
  )
  SELECT ts.bucket_hour,
         e.account_id,
         e.connector_id,
         e.source_product,
         e.session_ref,
         MIN(e.observed_at),
         MAX(e.observed_at),
         (ARRAY_AGG(e.event_id ORDER BY e.observed_at DESC, e.event_id DESC))[1],
         (ARRAY_AGG(e.payload->>'phase' ORDER BY e.observed_at DESC, e.event_id DESC))[1],
         COUNT(*),
         COUNT(*) FILTER (WHERE e.event_kind = 'error'),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'requests')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'input_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'output_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'reasoning_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'tool_tokens')), 0),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(t.all_tokens_unknown), 0),
         BOOL_OR(e.event_kind = 'model_call' OR e.payload->'model'->>'provider' IS NOT NULL OR e.payload->'model'->>'requested' IS NOT NULL OR e.payload->'model'->>'resolved' IS NOT NULL),
         COALESCE(BIT_OR(CASE e.payload->'model'->>'reasoning_effort'
           WHEN 'none' THEN 1 WHEN 'minimal' THEN 2 WHEN 'low' THEN 4
           WHEN 'medium' THEN 8 WHEN 'high' THEN 16 WHEN 'xhigh' THEN 32
           WHEN 'max' THEN 64 ELSE 0 END), 0),
         COALESCE(
           (SELECT ARRAY_AGG(m ORDER BY m COLLATE "C" ASC)
              FROM (
                SELECT m_ev AS m
                  FROM unnest(ARRAY_REMOVE(ARRAY_AGG(e.payload->'model'->>'resolved'), NULL)) AS m_ev
                 WHERE m_ev <> ''
                 GROUP BY m_ev
                 ORDER BY m_ev COLLATE "C" ASC
                 LIMIT 64
              ) s),
           '{}'::text[]
         )
    FROM touched_sessions ts
    JOIN session_events e
      ON e.schema_version IS NOT NULL
     AND e.account_id = ts.account_id
     AND e.connector_id = ts.connector_id
     AND e.source_product = ts.source_product
     AND e.session_ref = ts.session_ref
     AND e.observed_at >= ts.bucket_hour
     AND e.observed_at < ts.bucket_hour + INTERVAL '1 hour'
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   GROUP BY ts.bucket_hour, e.account_id, e.connector_id, e.source_product, e.session_ref;

  -- 2. Recompute affected hourly usage rollups; daily totals remain untouched per TS-9.
  DELETE FROM telemetry_usage_rollups_hourly h
   USING (
     SELECT DISTINCT
            date_trunc('hour', d.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
            d.account_id,
            d.connector_id,
            d.source_product
       FROM deleted_rows d
      WHERE d.schema_version IS NOT NULL
        AND d.observed_at IS NOT NULL
   ) tu
   WHERE h.bucket_hour = tu.bucket_hour
     AND h.account_id = tu.account_id
     AND h.connector_id = tu.connector_id
     AND h.source_product = tu.source_product;

  WITH touched_usage AS (
    SELECT DISTINCT
           date_trunc('hour', d.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
           d.account_id,
           d.connector_id,
           d.source_product
      FROM deleted_rows d
     WHERE d.schema_version IS NOT NULL
       AND d.observed_at IS NOT NULL
  )
  INSERT INTO telemetry_usage_rollups_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis,
    first_seen_at, last_seen_at,
    events, errors, requests, input_tokens, output_tokens,
    cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens,
    all_tokens, all_tokens_unknown_convention, cost_amount, duration_ms
  )
  SELECT tu.bucket_hour,
         e.account_id,
         e.connector_id,
         e.source_product,
         e.payload->'model'->>'provider',
         e.payload->'model'->>'resolved',
         e.payload->'usage'->'cost'->>'currency',
         CASE WHEN telemetry_safe_numeric(e.payload->'usage'->'cost'->>'amount') IS NOT NULL
              THEN COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') ELSE NULL END,
         MIN(e.observed_at),
         MAX(e.observed_at),
         COUNT(*),
         COUNT(*) FILTER (WHERE e.event_kind = 'error'),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'requests')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'input_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'output_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'reasoning_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'tool_tokens')), 0),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(t.all_tokens_unknown), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->'cost'->>'amount')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'timing'->>'duration_ms')), 0)
    FROM touched_usage tu
    JOIN session_events e
      ON e.schema_version IS NOT NULL
     AND e.account_id = tu.account_id
     AND e.connector_id = tu.connector_id
     AND e.source_product = tu.source_product
     AND e.observed_at >= tu.bucket_hour
     AND e.observed_at < tu.bucket_hour + INTERVAL '1 hour'
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   GROUP BY tu.bucket_hour, e.account_id, e.connector_id, e.source_product, 5, 6, 7, 8;

  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_session_events_rollup_delete ON session_events;
CREATE TRIGGER trg_session_events_rollup_delete
  AFTER DELETE ON session_events
  REFERENCING OLD TABLE AS deleted_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION fn_session_events_rollup_delete();

-- ---------------------------------------------------------------------------
-- 7. Idempotent Rebuild / Backfill Routine (NEVER wipes daily totals)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION recompute_telemetry_rollups(p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS VOID
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_hour_from TIMESTAMPTZ := date_trunc('hour', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_hour_to   TIMESTAMPTZ := date_trunc('hour', p_to AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_day_from  DATE := (p_from AT TIME ZONE 'UTC')::date;
  v_day_to    DATE := (p_to AT TIME ZONE 'UTC')::date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('telemetry_rollups_backfill'));

  -- Rebuild hourly usage rollups in [v_hour_from, v_hour_to]
  DELETE FROM telemetry_usage_rollups_hourly
   WHERE bucket_hour >= v_hour_from AND bucket_hour <= v_hour_to;

  INSERT INTO telemetry_usage_rollups_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis,
    first_seen_at, last_seen_at,
    events, errors, requests, input_tokens, output_tokens,
    cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens,
    all_tokens, all_tokens_unknown_convention, cost_amount, duration_ms
  )
  SELECT date_trunc('hour', e.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
         e.account_id,
         e.connector_id,
         e.source_product,
         e.payload->'model'->>'provider',
         e.payload->'model'->>'resolved',
         e.payload->'usage'->'cost'->>'currency',
         CASE WHEN telemetry_safe_numeric(e.payload->'usage'->'cost'->>'amount') IS NOT NULL
              THEN COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') ELSE NULL END,
         MIN(e.observed_at),
         MAX(e.observed_at),
         COUNT(*),
         COUNT(*) FILTER (WHERE e.event_kind = 'error'),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'requests')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'input_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'output_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'reasoning_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'tool_tokens')), 0),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(t.all_tokens_unknown), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->'cost'->>'amount')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'timing'->>'duration_ms')), 0)
    FROM session_events e
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   WHERE e.schema_version IS NOT NULL
     AND e.observed_at >= v_hour_from
     AND e.observed_at < v_hour_to + INTERVAL '1 hour'
   GROUP BY 1, 2, 3, 4, 5, 6, 7, 8;

  -- Upsert daily rollups in [v_day_from, v_day_to] without EVER deleting existing daily rows
  -- (retention-swept days have 0 hourly rows and must never be wiped or reduced per E1114 / TS-9).
  INSERT INTO telemetry_usage_rollups_daily (
    usage_day, account_id, connector_id, source_product,
    model_provider, model_resolved, cost_currency, cost_basis,
    events, errors, requests, input_tokens, output_tokens,
    cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens,
    all_tokens, all_tokens_unknown_convention, cost_amount, duration_ms
  )
  SELECT (bucket_hour AT TIME ZONE 'UTC')::date,
         account_id, connector_id, source_product,
         model_provider, model_resolved, cost_currency, cost_basis,
         SUM(events), SUM(errors), SUM(requests), SUM(input_tokens), SUM(output_tokens),
         SUM(cached_read_tokens), SUM(cached_write_tokens), SUM(reasoning_tokens), SUM(tool_tokens),
         SUM(all_tokens), SUM(all_tokens_unknown_convention), SUM(cost_amount), SUM(duration_ms)
    FROM telemetry_usage_rollups_hourly
   WHERE bucket_hour >= (v_day_from::timestamp AT TIME ZONE 'UTC')
     AND bucket_hour < ((v_day_to + 1)::timestamp AT TIME ZONE 'UTC')
   GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
  ON CONFLICT ON CONSTRAINT uq_telemetry_usage_rollups_daily_grain DO UPDATE SET
    events = GREATEST(telemetry_usage_rollups_daily.events, EXCLUDED.events),
    errors = GREATEST(telemetry_usage_rollups_daily.errors, EXCLUDED.errors),
    requests = GREATEST(telemetry_usage_rollups_daily.requests, EXCLUDED.requests),
    input_tokens = GREATEST(telemetry_usage_rollups_daily.input_tokens, EXCLUDED.input_tokens),
    output_tokens = GREATEST(telemetry_usage_rollups_daily.output_tokens, EXCLUDED.output_tokens),
    cached_read_tokens = GREATEST(telemetry_usage_rollups_daily.cached_read_tokens, EXCLUDED.cached_read_tokens),
    cached_write_tokens = GREATEST(telemetry_usage_rollups_daily.cached_write_tokens, EXCLUDED.cached_write_tokens),
    reasoning_tokens = GREATEST(telemetry_usage_rollups_daily.reasoning_tokens, EXCLUDED.reasoning_tokens),
    tool_tokens = GREATEST(telemetry_usage_rollups_daily.tool_tokens, EXCLUDED.tool_tokens),
    all_tokens = GREATEST(telemetry_usage_rollups_daily.all_tokens, EXCLUDED.all_tokens),
    all_tokens_unknown_convention = GREATEST(telemetry_usage_rollups_daily.all_tokens_unknown_convention, EXCLUDED.all_tokens_unknown_convention),
    cost_amount = GREATEST(telemetry_usage_rollups_daily.cost_amount, EXCLUDED.cost_amount),
    duration_ms = GREATEST(telemetry_usage_rollups_daily.duration_ms, EXCLUDED.duration_ms);

  -- Rebuild hourly session summary buckets in [v_hour_from, v_hour_to]
  DELETE FROM telemetry_session_account_hourly_buckets
   WHERE bucket_hour >= v_hour_from AND bucket_hour <= v_hour_to;

  INSERT INTO telemetry_session_account_hourly_buckets (
    bucket_hour, account_id, connector_id, source_product, session_ref,
    started_at, last_seen_at, last_event_id, last_phase, event_count, error_count,
    requests, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
    reasoning_tokens, tool_tokens, all_tokens, all_tokens_unknown_convention,
    has_model, effort_mask, models
  )
  SELECT date_trunc('hour', e.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
         e.account_id,
         e.connector_id,
         e.source_product,
         e.session_ref,
         MIN(e.observed_at),
         MAX(e.observed_at),
         (ARRAY_AGG(e.event_id ORDER BY e.observed_at DESC, e.event_id DESC))[1],
         (ARRAY_AGG(e.payload->>'phase' ORDER BY e.observed_at DESC, e.event_id DESC))[1],
         COUNT(*),
         COUNT(*) FILTER (WHERE e.event_kind = 'error'),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'requests')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'input_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'output_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'reasoning_tokens')), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'usage'->>'tool_tokens')), 0),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(t.all_tokens_unknown), 0),
         BOOL_OR(e.event_kind = 'model_call' OR e.payload->'model'->>'provider' IS NOT NULL OR e.payload->'model'->>'requested' IS NOT NULL OR e.payload->'model'->>'resolved' IS NOT NULL),
         COALESCE(BIT_OR(CASE e.payload->'model'->>'reasoning_effort'
           WHEN 'none' THEN 1 WHEN 'minimal' THEN 2 WHEN 'low' THEN 4
           WHEN 'medium' THEN 8 WHEN 'high' THEN 16 WHEN 'xhigh' THEN 32
           WHEN 'max' THEN 64 ELSE 0 END), 0),
         COALESCE(
           (SELECT ARRAY_AGG(m ORDER BY m COLLATE "C" ASC)
              FROM (
                SELECT m_ev AS m
                  FROM unnest(ARRAY_REMOVE(ARRAY_AGG(e.payload->'model'->>'resolved'), NULL)) AS m_ev
                 WHERE m_ev <> ''
                 GROUP BY m_ev
                 ORDER BY m_ev COLLATE "C" ASC
                 LIMIT 64
              ) s),
           '{}'::text[]
         )
    FROM session_events e
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   WHERE e.schema_version IS NOT NULL
     AND e.session_ref IS NOT NULL
     AND e.observed_at >= v_hour_from
     AND e.observed_at < v_hour_to + INTERVAL '1 hour'
   GROUP BY 1, 2, 3, 4, 5;
END;
$fn$;
