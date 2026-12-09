# Telemetry Rollups v1.1 Operations, Backfill, and Rollback Plan

Migration `210_telemetry_rollups.sql` adds hourly session summary rollups (`telemetry_session_account_hourly_buckets`), hourly usage rollups (`telemetry_usage_rollups_hourly`), daily retention-safe usage rollups (`telemetry_usage_rollups_daily`), composite indexes on `session_events`, and the operational control row `telemetry_rollup_state (id = 1)`.

## Install vs Upgrade Behavior

1. **Fresh install** (no pre-existing envelope rows in `session_events`):
   - `telemetry_rollup_state` starts with `mode = 'on'` and `backfill_status = 'not_needed'`.
   - New envelope inserts keep rollups synchronized automatically via `trg_session_events_rollup_insert`.
2. **Upgrade** (pre-existing envelope rows present in `session_events`):
   - `telemetry_rollup_state` starts with **`mode = 'off'`** and **`backfill_status = 'pending'`**.
   - Live reads stay on the proven `session_events` path while incremental triggers populate hourly and daily rows for new traffic.
   - `TelemetryProjectionService` switches to rollup reads only after backfill completes and `mode` is set to `'on'` (unless overridden via `RELAYHALL_TELEMETRY_ROLLUPS`).

## Backfill Procedure

Run inside the `relayhall-backend` container (for example `docker compose exec relayhall-backend node scripts/backfill-telemetry-rollups.cjs --status`) or locally from `backend/` against the target PostgreSQL database:

1. **Check status:**
   ```bash
   node scripts/backfill-telemetry-rollups.cjs --status
   ```
2. **Run chunked idempotent backfill (safe while stack is live):**
   ```bash
   node scripts/backfill-telemetry-rollups.cjs --run --chunk-days 1
   ```
   - Calls `recompute_telemetry_rollups(chunk_start, chunk_end)` under an advisory transaction lock.
   - Updates `backfill_watermark` incrementally so an interrupted run resumes safely.
   - Rebuilds hourly buckets cleanly and merges `telemetry_usage_rollups_daily` with `ON CONFLICT ... GREATEST(...)` — **never deletes or reduces historical daily totals**, even after 90-day event retention sweeps.
3. **Verify parity before cutover (optional shadow mode):**
   Set `RELAYHALL_TELEMETRY_ROLLUPS=shadow` on `relayhall-backend` to execute both paths and log any mismatch without changing live API responses.
4. **Enable rollup reads:**
   ```bash
   node scripts/backfill-telemetry-rollups.cjs --enable
   ```
   (`--enable` refuses if `backfill_status` is still `pending` or `running`.)

## Instant Way Back (Rollback)

If an issue is suspected after enabling rollups, revert immediately without touching the schema or historical data:

1. **Zero-migration instant override (takes effect on restart with no DB write):**
   Set `RELAYHALL_TELEMETRY_ROLLUPS=off` in the backend environment and restart `relayhall-backend`.
2. **Database control row toggle (takes effect within the 5-second cache TTL, zero restart):**
   ```bash
   node scripts/backfill-telemetry-rollups.cjs --disable
   ```
   Triggers continue keeping tables consistent while reads fall back immediately to `session_events`.

## Keyset Cursor & Split Counts API

- `GET /api/telemetry/sessions` supports `?cursor=<opaque-token>` (from `nextCursor`) and `?includeTotals=true|false` alongside legacy `?offset=`. Malformed cursors fail closed with `400 INVALID_SESSION_CURSOR`.
- `GET /api/telemetry/sessions/counts` returns `{ hiddenCount, shortCount, total, windowDays, windowStart, includeShort, shortSession }` independently under the same `services:read` scope and `Account` narrowing.

## Per-model and per-Agent breakdowns (migration 217)

`connectorUsageRollup` (the plugin bridge's `telemetryStats`, the Usage Limits page and the activity orb, and the Connector hold usage read) returns two breakdowns beside its hours: `byConnectorProductModel` and `byAgent`. With rollups `on` both now read rollups for the whole hours of the window and raw `session_events` rows only for the partial first and last hours, exactly as `hours` and `cost` do:

- token, request, event and duration figures per Connector, product, provider and model come from `telemetry_usage_rollups_hourly`;
- distinct sessions and the stated reasoning efforts per model, and sessions, All tokens and duration per Agent, come from `telemetry_model_session_hourly` (migration `217_telemetry_model_session_rollups.sql`). Its grain is one row per UTC hour, Account, Connector, product, provider, model, session and Agent, with the OR of the stated effort bits, the event count, All tokens and duration. A NULL session or Agent is a grain value of its own, so session-less rows still count toward efforts and All tokens.

The answer has the same shape, meaning, order and 200-row bound as the raw read; `telemetryBreakdownRollupsLive.test.ts` proves rollups `on` equal to rollups `off` field for field. The breakdowns read only the partial first and last hours raw. When such an edge hour is dense (a window edge inside an import burst), that raw read is a sequential scan of `session_events` bounded by that hour's events: measured 1.2-1.5 s on a production copy. The suite's plan check (no sequential scan of `session_events`, about 150,000 events) covers a window whose edges miss a dense hour.

`telemetry_model_session_hourly` is kept by its own triggers on `session_events`: an AFTER INSERT row trigger (upsert), and statement-level AFTER UPDATE (a moved `observed_at` or `agent_id`) and AFTER DELETE (retention sweeps) triggers that rebuild each touched hour, Account, Connector and product from the stored rows. The migration backfills every stored envelope row once. To rebuild a range, for example after a bulk load with the insert trigger disabled:

```sql
SELECT recompute_telemetry_model_sessions('<from>'::timestamptz, '<to>'::timestamptz);
```

`recompute_telemetry_rollups` does not touch this table. The rollback switches above apply unchanged: with `mode = 'off'` (or `RELAYHALL_TELEMETRY_ROLLUPS=off`) both breakdowns read `session_events` again.

### Bridge cache

The plugin bridge computes `telemetryStats` at most once a minute per Account (`backend/src/utils/accountTtlCache.ts`): the key is the Account id alone, so an Account is only ever served figures computed for itself; concurrent reads for one Account share one computation; a failure is never stored; at most 1,000 Accounts are held per process. `RELAYHALL_PLUGIN_TELEMETRY_STATS_TTL_MS` lowers the TTL (0 disables it); the cache is off under `NODE_ENV=test` unless that variable is set.

## Work-metric rollups (migration 231)

Stats v2 counts board work (Tasks created and completed, Reports, comments, handovers, MCP actions, knowledge notes, documents and searches) per UTC day, Account, Connector, Project and, for MCP actions, tool name. Migration `231_work_metric_rollups.sql` adds `work_metric_daily`, `work_metric_days` (one row per written day, `origin` = `frozen` or `backfilled`), `work_metric_day_gaps` and the control row `work_metric_state`, plus two indexes on existing tables: `task_stream_entries (created_at)` and `tasks (completed_at) WHERE completed_at IS NOT NULL`. The migration runner has no `CONCURRENTLY`, so each index build holds a write lock on its table for the build time. These figures are separate from the AI usage events above and are never added to them.

**The frozen-day rule.** The hourly retention tick freezes every closed UTC day after `frozen_through`, once, before the retention sweep runs. A written day is never corrected: a Task reopened later keeps its earlier completion, a Report soft- or hard-deleted after its day stays counted, and a re-attributed object keeps its original attribution. A Task completed again later counts again on its new day (repeats are included) when the completing path writes a new `completed_at`. A completion through a plain status change keeps the first `completed_at` and so counts once. Every day after `frozen_through`, today included, is read live. A failed freeze moves nothing; it adds one to `consecutive_failures` and logs one line, and the next good run writes the missed days.

**Backfill.** Days before the first frozen day (`recorded_from`) are filled by an operator, after the first freeze:

```sh
node dist/scripts/workMetricBackfill.js --status
node dist/scripts/workMetricBackfill.js --run --from 2026-01-01 [--to YYYY-MM-DD] [--chunk-days 7]
```

It writes only days with no row yet, marks them `backfilled`, and never touches a frozen day. A backfilled day is computed from the rows as they are at backfill time. Days whose MCP actions are past the action log's retention are recorded in `work_metric_day_gaps`, and their MCP figures read as "not recorded", never 0. Re-running a range writes nothing new. To withdraw the feature, stop reading the tables; a later forward migration may drop them. Migration 231 is never edited.

**Dashboard surfaces (Stats v2 S5/S6).** On `/dashboard/stats`, the **Overview** tab shows compact AI usage and board work KPIs side by side, **Work** renders W1–W12 totals, stacked daily series (`by=metric|account|group|connector|project`), Project/Action filters, tool breakdowns, and **Knowledge** activity (administrators also see estate Knowledge Source content totals from `/knowledge-sources` and `/knowledge-source-content-statistics/:id`), and **Compare** (administrators only) compares 2 to 6 Accounts or Groups side by side across AI usage and W1–W12 with member-overlap disclosure. For ranges of `30d` or more before the first frozen or backfilled day, **Work** and **Compare** display the warm-up notice returned by `503 WORK_ROLLUPS_NOT_READY`.
