-- 217_telemetry_model_session_rollups.sql
-- Card 38dc2510 (V-50): the plugin bridge's telemetryStats (Usage Limits page,
-- activity orb) answered 503 because connectorUsageRollup's two breakdowns
-- (byConnectorProductModel, byAgent) still read raw session_events over the
-- whole 7-day window with rollups ON.
--
-- Why a table and not an index: the per-model breakdown needs distinct sessions
-- and the stated reasoning efforts PER (connector, product, provider, model),
-- and byAgent needs sessions, allTokens and duration per Agent. Neither
-- telemetry_usage_rollups_hourly (no session, no Agent) nor
-- telemetry_session_account_hourly_buckets (one effort mask per session, not per
-- model; no provider; no Agent) can be keyed that way, and an expression index
-- cannot serve an index-only scan over payload fields, so every row's payload
-- would still be read. This table keeps exactly the grain those two breakdowns
-- group by, per UTC hour:
--   (bucket_hour, account, connector, product, provider, model, session_ref, agent_id)
-- with the OR of the stated effort bits, the event count, allTokens (the same
-- telemetry_event_all_tokens rule as migration 210) and duration_ms.
-- A NULL session_ref or agent_id is a grain value of its own (UNIQUE NULLS NOT
-- DISTINCT): efforts and allTokens of session-less rows still count, and
-- COUNT(DISTINCT session_ref) ignores the NULL exactly as the raw read does.
--
-- Maintained like migration 210's tables: an AFTER INSERT row trigger (upsert),
-- and statement-level AFTER UPDATE / AFTER DELETE triggers that rebuild every
-- touched (hour, account, connector, product) group from session_events.
-- Backfilled here, AFTER the insert trigger exists: CREATE TRIGGER holds a lock
-- that blocks concurrent inserts until this migration commits, so no row can
-- fall between the trigger and the backfill. Reads use it only when
-- telemetry_rollup_state.mode = 'on' (RELAYHALL_TELEMETRY_ROLLUPS overrides), as
-- for migration 210's tables.
--
-- Idempotent and replay-safe within one implicit transaction (no BEGIN/COMMIT).

CREATE TABLE IF NOT EXISTS telemetry_model_session_hourly (
  rollup_id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket_hour     TIMESTAMPTZ NOT NULL,
  account_id      UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id    UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  source_product  TEXT NOT NULL,
  model_provider  TEXT,
  model_resolved  TEXT,
  session_ref     TEXT,
  agent_id        UUID REFERENCES principals(id) ON DELETE RESTRICT,
  effort_mask     INTEGER NOT NULL DEFAULT 0 CHECK (effort_mask >= 0 AND effort_mask <= 127),
  events          BIGINT NOT NULL DEFAULT 0 CHECK (events >= 0),
  all_tokens      NUMERIC NOT NULL DEFAULT 0,
  duration_ms     NUMERIC NOT NULL DEFAULT 0,
  CONSTRAINT uq_telemetry_model_session_hourly_grain UNIQUE NULLS NOT DISTINCT (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, session_ref, agent_id
  )
);

CREATE INDEX IF NOT EXISTS idx_telemetry_model_session_hourly_account_hour
  ON telemetry_model_session_hourly (account_id, bucket_hour DESC);

-- The effort bit of one stated reasoning effort: the closed 1.1 list in order
-- (none, minimal, low, medium, high, xhigh, max), as migration 210's buckets.
CREATE OR REPLACE FUNCTION telemetry_effort_bit(p_effort TEXT) RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE p_effort
    WHEN 'none' THEN 1 WHEN 'minimal' THEN 2 WHEN 'low' THEN 4
    WHEN 'medium' THEN 8 WHEN 'high' THEN 16 WHEN 'xhigh' THEN 32
    WHEN 'max' THEN 64 ELSE 0 END;
$fn$;

-- Rebuild the rows of the given (hour, account, connector, product) groups from
-- session_events. The caller deletes those groups first.
CREATE OR REPLACE FUNCTION telemetry_model_session_rebuild_groups(
  p_hours TIMESTAMPTZ[], p_accounts UUID[], p_connectors UUID[], p_products TEXT[]
) RETURNS VOID
LANGUAGE plpgsql
AS $fn$
BEGIN
  DELETE FROM telemetry_model_session_hourly m
   USING unnest(p_hours, p_accounts, p_connectors, p_products) AS g(bucket_hour, account_id, connector_id, source_product)
   WHERE m.bucket_hour = g.bucket_hour
     AND m.account_id = g.account_id
     AND m.connector_id = g.connector_id
     AND m.source_product = g.source_product;

  INSERT INTO telemetry_model_session_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, session_ref, agent_id,
    effort_mask, events, all_tokens, duration_ms
  )
  SELECT g.bucket_hour,
         e.account_id,
         e.connector_id,
         e.source_product,
         e.payload->'model'->>'provider',
         e.payload->'model'->>'resolved',
         e.session_ref,
         e.agent_id,
         COALESCE(BIT_OR(telemetry_effort_bit(e.payload->'model'->>'reasoning_effort')), 0),
         COUNT(*),
         COALESCE(SUM(t.all_tokens), 0),
         COALESCE(SUM(telemetry_safe_numeric(e.payload->'timing'->>'duration_ms')), 0)
    FROM (SELECT DISTINCT * FROM unnest(p_hours, p_accounts, p_connectors, p_products)
            AS u(bucket_hour, account_id, connector_id, source_product)) g
    JOIN session_events e
      ON e.schema_version IS NOT NULL
     AND e.account_id = g.account_id
     AND e.connector_id = g.connector_id
     AND e.source_product = g.source_product
     AND e.observed_at >= g.bucket_hour
     AND e.observed_at < g.bucket_hour + INTERVAL '1 hour'
    CROSS JOIN LATERAL telemetry_event_all_tokens(
      e.payload->'source'->>'adapter',
      e.payload->'model'->>'provider',
      telemetry_safe_numeric(e.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(e.payload->'usage'->>'cached_write_tokens')
    ) t
   GROUP BY g.bucket_hour, e.account_id, e.connector_id, e.source_product, 5, 6, e.session_ref, e.agent_id;
END;
$fn$;

-- Idempotent rebuild of every hour in [hour(p_from), hour(p_to)] (the backfill
-- below, repairs, and tests that bulk-load with the insert trigger disabled).
CREATE OR REPLACE FUNCTION recompute_telemetry_model_sessions(p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS VOID
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_hour_from TIMESTAMPTZ := date_trunc('hour', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_hour_to   TIMESTAMPTZ := date_trunc('hour', p_to AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('telemetry_model_session_backfill'));
  DELETE FROM telemetry_model_session_hourly
   WHERE bucket_hour >= v_hour_from AND bucket_hour <= v_hour_to;

  INSERT INTO telemetry_model_session_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, session_ref, agent_id,
    effort_mask, events, all_tokens, duration_ms
  )
  SELECT date_trunc('hour', e.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
         e.account_id,
         e.connector_id,
         e.source_product,
         e.payload->'model'->>'provider',
         e.payload->'model'->>'resolved',
         e.session_ref,
         e.agent_id,
         COALESCE(BIT_OR(telemetry_effort_bit(e.payload->'model'->>'reasoning_effort')), 0),
         COUNT(*),
         COALESCE(SUM(t.all_tokens), 0),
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
     AND e.connector_id IS NOT NULL
     AND e.observed_at >= v_hour_from
     AND e.observed_at < v_hour_to + INTERVAL '1 hour'
   GROUP BY 1, 2, 3, 4, 5, 6, 7, 8;
END;
$fn$;

CREATE OR REPLACE FUNCTION fn_session_events_model_session_insert() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_all NUMERIC;
BEGIN
  SELECT t.all_tokens INTO v_all
    FROM telemetry_event_all_tokens(
      NEW.payload->'source'->>'adapter',
      NEW.payload->'model'->>'provider',
      telemetry_safe_numeric(NEW.payload->'usage'->>'input_tokens'),
      telemetry_safe_numeric(NEW.payload->'usage'->>'output_tokens'),
      telemetry_safe_numeric(NEW.payload->'usage'->>'cached_read_tokens'),
      telemetry_safe_numeric(NEW.payload->'usage'->>'cached_write_tokens')
    ) t;

  INSERT INTO telemetry_model_session_hourly (
    bucket_hour, account_id, connector_id, source_product,
    model_provider, model_resolved, session_ref, agent_id,
    effort_mask, events, all_tokens, duration_ms
  ) VALUES (
    date_trunc('hour', NEW.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
    NEW.account_id, NEW.connector_id, NEW.source_product,
    NEW.payload->'model'->>'provider', NEW.payload->'model'->>'resolved',
    NEW.session_ref, NEW.agent_id,
    telemetry_effort_bit(NEW.payload->'model'->>'reasoning_effort'),
    1,
    COALESCE(v_all, 0),
    COALESCE(telemetry_safe_numeric(NEW.payload->'timing'->>'duration_ms'), 0)
  )
  ON CONFLICT ON CONSTRAINT uq_telemetry_model_session_hourly_grain DO UPDATE SET
    effort_mask = telemetry_model_session_hourly.effort_mask | EXCLUDED.effort_mask,
    events = telemetry_model_session_hourly.events + 1,
    all_tokens = telemetry_model_session_hourly.all_tokens + EXCLUDED.all_tokens,
    duration_ms = telemetry_model_session_hourly.duration_ms + EXCLUDED.duration_ms;
  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_session_events_model_session_insert ON session_events;
CREATE TRIGGER trg_session_events_model_session_insert
  AFTER INSERT ON session_events
  FOR EACH ROW
  WHEN (NEW.schema_version IS NOT NULL AND NEW.connector_id IS NOT NULL)
  EXECUTE FUNCTION fn_session_events_model_session_insert();

CREATE OR REPLACE FUNCTION fn_session_events_model_session_update() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_hours TIMESTAMPTZ[];
  v_accounts UUID[];
  v_connectors UUID[];
  v_products TEXT[];
BEGIN
  -- Envelope identity and payload are immutable (migration 210's guard); only
  -- the receiver clock or the Agent can move a row between groups.
  IF NOT EXISTS (
    SELECT 1
      FROM old_rows o
      JOIN new_rows n ON n.event_id = o.event_id
     WHERE (o.observed_at IS DISTINCT FROM n.observed_at OR o.agent_id IS DISTINCT FROM n.agent_id)
       AND COALESCE(o.schema_version, n.schema_version) IS NOT NULL
  ) THEN
    RETURN NULL;
  END IF;
  SELECT ARRAY_AGG(g.bucket_hour), ARRAY_AGG(g.account_id), ARRAY_AGG(g.connector_id), ARRAY_AGG(g.source_product)
    INTO v_hours, v_accounts, v_connectors, v_products
    FROM (
      SELECT DISTINCT date_trunc('hour', r.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
             r.account_id, r.connector_id, r.source_product
        FROM (
          SELECT observed_at, account_id, connector_id, source_product, schema_version FROM old_rows
          UNION ALL
          SELECT observed_at, account_id, connector_id, source_product, schema_version FROM new_rows
        ) r
       WHERE r.schema_version IS NOT NULL
         AND r.connector_id IS NOT NULL
         AND r.observed_at IS NOT NULL
    ) g;
  IF v_hours IS NOT NULL THEN
    PERFORM telemetry_model_session_rebuild_groups(v_hours, v_accounts, v_connectors, v_products);
  END IF;
  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_session_events_model_session_update ON session_events;
CREATE TRIGGER trg_session_events_model_session_update
  AFTER UPDATE ON session_events
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION fn_session_events_model_session_update();

CREATE OR REPLACE FUNCTION fn_session_events_model_session_delete() RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_hours TIMESTAMPTZ[];
  v_accounts UUID[];
  v_connectors UUID[];
  v_products TEXT[];
BEGIN
  SELECT ARRAY_AGG(g.bucket_hour), ARRAY_AGG(g.account_id), ARRAY_AGG(g.connector_id), ARRAY_AGG(g.source_product)
    INTO v_hours, v_accounts, v_connectors, v_products
    FROM (
      SELECT DISTINCT date_trunc('hour', d.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS bucket_hour,
             d.account_id, d.connector_id, d.source_product
        FROM deleted_rows d
       WHERE d.schema_version IS NOT NULL
         AND d.connector_id IS NOT NULL
         AND d.observed_at IS NOT NULL
    ) g;
  IF v_hours IS NOT NULL THEN
    PERFORM telemetry_model_session_rebuild_groups(v_hours, v_accounts, v_connectors, v_products);
  END IF;
  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_session_events_model_session_delete ON session_events;
CREATE TRIGGER trg_session_events_model_session_delete
  AFTER DELETE ON session_events
  REFERENCING OLD TABLE AS deleted_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION fn_session_events_model_session_delete();

-- Backfill every stored envelope row once (rows already present are kept: a
-- replay after the triggers ran must not double them).
INSERT INTO telemetry_model_session_hourly (
  bucket_hour, account_id, connector_id, source_product,
  model_provider, model_resolved, session_ref, agent_id,
  effort_mask, events, all_tokens, duration_ms
)
SELECT date_trunc('hour', e.observed_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
       e.account_id,
       e.connector_id,
       e.source_product,
       e.payload->'model'->>'provider',
       e.payload->'model'->>'resolved',
       e.session_ref,
       e.agent_id,
       COALESCE(BIT_OR(telemetry_effort_bit(e.payload->'model'->>'reasoning_effort')), 0),
       COUNT(*),
       COALESCE(SUM(t.all_tokens), 0),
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
   AND e.connector_id IS NOT NULL
 GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
ON CONFLICT ON CONSTRAINT uq_telemetry_model_session_hourly_grain DO NOTHING;
