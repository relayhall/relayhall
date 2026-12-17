/**
 * TelemetryProjectionService — the TW1c read model: presence, Sessions and
 * Stats over the Tier-0 envelope foundation (card `50e74c1d`, design
 * `7d5c0cdc` §10.1–§10.3, sitting `7e7eeca3` TS-8/TS-11).
 *
 * ── DERIVED, BOUNDED, TIER-0 ──
 *
 * DERIVED. Nothing here writes. There is no projection table, no materialized
 * view and no background projector: every method is a SELECT over the rows
 * migration 111 already indexed for exactly this card
 * (`idx_session_events_envelope_grouping`, `idx_session_events_envelope_presence`
 * — both partial on `schema_version IS NOT NULL`, so the 055 hermes rows are
 * not merely filtered out, they never enter the index). That is why this card
 * needs NO migration of its own: its reserved number `120` stays reserved and
 * unwritten, which the RESERVED ledger's append-only rule accommodates by
 * design.
 *
 * Because it is derived, it is IDEMPOTENT UNDER REPLAY for free, and for a
 * reason worth naming: the write path dedupes on
 * `session_events.idempotency_key` (§4.3 identity, connector-namespaced), so a
 * replayed envelope inserts no row, so the projection cannot move. The
 * property is measured — `telemetryProjectionAuthorization.test.ts` snapshots
 * every surface, replays the whole batch through the production route, and
 * compares. A projection that accumulated state of its own could not make that
 * claim, which is the argument for it not having any.
 *
 * BOUNDED. Every read carries three bounds and none of them is optional: a
 * TIME WINDOW (default 7 days, hard ceiling 90), a ROW LIMIT (default 50, hard
 * ceiling 200) and — for the timeline — an EVENT LIMIT (default 200, hard
 * ceiling 500). Callers may narrow them and cannot widen them: `clamp` takes
 * the minimum with the ceiling and the ceiling is a module constant, so a
 * query string cannot ask this service for an unbounded scan.
 *
 * TIER-0. The only columns read out of `payload` are the ones the Tier-0
 * policy engine already bounded to a closed vocabulary, a shape-checked name
 * or a finite number (`TelemetryPolicyEngine`: `phase` against
 * `TELEMETRY_PHASES_TIER0`, `model.provider/requested/resolved` against
 * `MODEL_NAME_RE`, `outcome.status` against `TELEMETRY_OUTCOME_STATUSES_TIER0`,
 * usage/timing/context through `retainNumber`). No prompt, response, tool
 * input or tool output can be reached from here because Tier 0 stores none —
 * §6.3 is "default OFF per source" and the engine nulls all four content
 * references. This module adds NO new field to what is stored; it only groups
 * and counts what already survived redaction.
 *
 * ── ZERO SERVER-SIDE EFFECT, AND WHY THIS IS A POLL ──
 *
 * The ratified §2.6.5 rule, restated verbatim in `TelemetryService`: "ingest
 * writes telemetry_frames and nothing else — no task writes, no lease renewal
 * ..., NO FEED EMISSION." A WebSocket push for presence would have to be
 * emitted from the ingest path, which is precisely the emission that rule
 * forbids. So the surfaces PULL: the Sessions and Stats pages re-read these
 * routes on an interval with the query client the app already ships. No new
 * transport is introduced, and the ingest contract is not touched.
 *
 * ── THE STATE VOCABULARIES ──
 *
 * `TELEMETRY_PRESENCE_STATES` is the SHIPPED C7 chip vocabulary and is not
 * extended here: `active | idle` pushed, `stale` derived from age against the
 * SHIPPED `TELEMETRY_STALE_MS` — imported from `TelemetryService`, never
 * re-declared, so the two windows cannot drift (sitting ruling TS-8). Design
 * §10.1: "any future extension of the chip's state vocabulary is a declared C7
 * contract revision with its own review" — this card declares none.
 *
 * `TELEMETRY_SESSION_STATES` is the Sessions-row vocabulary, and it is a
 * SUBSET of the labels the shipped UI already paints
 * (`TaskDetailPage.LIVENESS_LABELS`: active, idle, stale, orphan, finished,
 * unknown, none). Four of those seven are reachable for a reporter session and
 * the other three are not, for stated reasons:
 *
 *   - `orphan` is a LEASE conclusion (`CanonicalRuntimeSignalService`:
 *     `writer_lease_expired_without_terminal_evidence`). A reporter session
 *     holds no lease, so no evidence in this plane could produce it.
 *   - `unknown` and `none` describe the ABSENCE of a session. A row exists
 *     here only because at least one event was stored under its `session_ref`,
 *     so neither is reachable by construction.
 *
 * That is a bounded claim about this projection, not about the UI: the chip
 * keeps painting all seven for its own sources.
 */
import {
  resolveDistinctReportedHostnames,
  sanitizeReportedHostname,
  type ReportedHostnameObservation,
} from '../utils/deviceName';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { Pool, type PoolClient } from 'pg';
import { pool as mainPool, telemetryReadPool } from '../db/connection';
import { pollCacheGroupGeneration } from '../middleware/pollCache';
import { telemetryEventRetentionDays } from '../utils/telemetryRetention';

// Item 25: every projection read (Sessions, Stats, presence, rollups) goes to
// the separate small telemetry read pool, so it can never starve sign-in,
// /health or the board. `?? mainPool` only covers test doubles of the module.
const defaultPool: Pool = telemetryReadPool ?? mainPool;
import { TELEMETRY_STALE_MS } from './TelemetryService';
import { MAX_CHAIN_DEPTH } from './DelegationService';
import {
  renderTelemetryScopeSql,
  type TelemetryReadScope,
  type TelemetryScopeSql,
} from './TelemetryReadScope';
// Stats & Analytics v2 (card 529a9c61, design v0.2 section 2.2): the AGGREGATE
// reads (stats totals and mixes, series) take the separate StatsReadScope; the
// session, presence and coverage projections keep TelemetryReadScope only.
import {
  ENVELOPE_COLUMNS,
  NO_STATS_FILTERS,
  renderStatsSliceSql,
  rollupColumns,
  statsAudienceKey,
  statsFilterDigest,
  type StatsFilters,
  type StatsReadScope,
} from './StatsAudience';
import { TELEMETRY_REASONING_EFFORTS, type TelemetryReasoningEffort } from '../types/TelemetryEnvelope';
import type { OtlpTranslationId } from './otlp/otlpTranslation';

// ─────────────────────────────── the bounds ──────────────────────────────────

export const TELEMETRY_PROJECTION_DEFAULT_ROWS = 50;
export const TELEMETRY_PROJECTION_MAX_ROWS = 200;
export const TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS = 7;
export const TELEMETRY_PROJECTION_MAX_WINDOW_DAYS = 90;
export const TELEMETRY_TIMELINE_DEFAULT_EVENTS = 200;
export const TELEMETRY_TIMELINE_MAX_EVENTS = 500;
/**
 * The only product with an action log: the server-written MCP key
 * (`McpSessionTelemetry.MCP_SESSION_SOURCE_PRODUCT`), restated rather than
 * imported because that module pulls the MCP write path into this read model.
 * `mcpActionLog.test.ts` pins the two equal.
 */
export const MCP_ACTION_LOG_PRODUCT = 'mcp';

/**
 * Narrow-only clamp. `requested` may lower a bound and can never raise it,
 * because the result is `Math.min(..., max)` and `max` is a module constant a
 * request cannot reach.
 */
export function clampBound(requested: unknown, fallback: number, max: number): number {
  const value = typeof requested === 'number' ? requested : Number(requested);
  if (!Number.isFinite(value) || value <= 0) return Math.min(fallback, max);
  return Math.min(Math.floor(value), max);
}

// ─────────────────────────── the short-session rule ──────────────────────────

/**
 * A SHORT session (card `0ac41d40`, owner ruling E89 (b)): the Sessions list
 * hides it by default and counts it instead. ALL of these hold, each over the
 * session's events inside the requested window and filters — the same events
 * the row's own columns show:
 *
 *   - at most `TELEMETRY_SHORT_SESSION_MAX_EVENTS` events;
 *   - last seen LESS than `TELEMETRY_SHORT_SESSION_MIN_DURATION_MS` after it
 *     started (receiver clock) — exactly two minutes is NOT short;
 *   - NO MODEL: no `model_call` event and no event naming a model provider,
 *     requested model or resolved model (the Models column reads
 *     `model.resolved` from any event kind, so a session that shows a model
 *     can never count as model-less);
 *   - NO TOKENS: input tokens and output tokens BOTH sum to zero. Both, rather
 *     than their sum, because the Tier-0 engine admits negative numbers and a
 *     sum could cancel to zero.
 *
 * The shape this exists for is the MCP-derived bootstrap, heartbeat and
 * completion of a session that did nothing else. Nothing is deleted and
 * nothing is re-labelled: retention is untouched (ruling E89 (c)), the point
 * route reads a short session by its triple like any other, and Stats count
 * every session and say how many are short.
 */
export const TELEMETRY_SHORT_SESSION_MAX_EVENTS = 3;
export const TELEMETRY_SHORT_SESSION_MIN_DURATION_MS = 120_000;

/**
 * A list page offset: a whole number of rows to skip, or 0 for anything else.
 *
 * It has no ceiling of its own because it widens nothing — the window and the
 * narrowing bound the scan and the row limit bounds the page, whatever the
 * offset. It is held to a safe integer only so the value always reaches
 * PostgreSQL as a plain integer.
 */
export function sessionPageOffset(requested: unknown): number {
  const value = typeof requested === 'number' ? requested : Number(requested);
  if (!Number.isFinite(value) || value < 1) return 0;
  return Math.floor(Math.min(value, Number.MAX_SAFE_INTEGER));
}

// ───────────────────────────── the vocabularies ──────────────────────────────

/** The SHIPPED C7 chip vocabulary (design §10.1). Not extended by this card. */
export const TELEMETRY_PRESENCE_STATES = ['active', 'idle', 'stale'] as const;
export type TelemetryPresenceState = (typeof TELEMETRY_PRESENCE_STATES)[number];

/** The Sessions-row vocabulary: four of the seven labels the UI already paints. */
export const TELEMETRY_SESSION_STATES = ['active', 'idle', 'stale', 'finished'] as const;
export type TelemetrySessionState = (typeof TELEMETRY_SESSION_STATES)[number];

/** Envelope phases the Tier-0 engine admits, as this module reads them. */
const TERMINAL_PHASES = new Set(['completed', 'failed', 'cancelled']);
const IDLE_PHASES = new Set(['waiting']);
const NON_ACTIVE_PHASES = [...TERMINAL_PHASES, ...IDLE_PHASES];

function pushActiveOnlyParams(
  now: Date,
  activeOnly: boolean,
  params: unknown[],
): { cutoffParam: string; nonActiveParam: string } | null {
  if (!activeOnly) return null;
  params.push(new Date(now.getTime() - TELEMETRY_STALE_MS));
  const cutoffParam = `$${params.length}::timestamptz`;
  params.push(NON_ACTIVE_PHASES);
  const nonActiveParam = `$${params.length}::text[]`;
  return { cutoffParam, nonActiveParam };
}

// ─────────────────────────── the pure derivations ────────────────────────────

/**
 * Presence, from ONE observation. Pure, exported, and the only place the
 * mapping lives.
 *
 * The order is the contract: AGE FIRST. A source that stopped reporting mid
 * `running` is `stale`, never `active` — silence outranks the last thing it
 * said, which is the whole point of a derived staleness window. `idle` is the
 * explicit waiting signal; everything else fresh is `active`. §10.1, exactly:
 * "envelope activity in flight -> active; explicit idle/waiting signals ->
 * idle; silence -> stale".
 */
export function derivePresenceState(
  nowMs: number,
  lastSeenAtMs: number,
  phase: string | null,
  staleMs: number = TELEMETRY_STALE_MS,
): TelemetryPresenceState {
  if (nowMs - lastSeenAtMs >= staleMs) return 'stale';
  if (phase !== null && IDLE_PHASES.has(phase)) return 'idle';
  return 'active';
}

/**
 * Session state, from the newest event of the session.
 *
 * TERMINAL FIRST, and deliberately ahead of age: a session that COMPLETED an
 * hour ago is `finished`, not `stale`. `stale` means "we do not know", and we
 * do know — the source told us it ended. Reversing these two would relabel
 * every finished session as stale nine minutes later and lose the distinction
 * the timeline exists to show.
 */
export function deriveSessionState(
  nowMs: number,
  lastSeenAtMs: number,
  phase: string | null,
  staleMs: number = TELEMETRY_STALE_MS,
): TelemetrySessionState {
  if (phase !== null && TERMINAL_PHASES.has(phase)) return 'finished';
  return derivePresenceState(nowMs, lastSeenAtMs, phase, staleMs);
}

// ──────────────────────────────── the shapes ─────────────────────────────────

/** One telemetry source: the §5.3 selectable object `(connector, product)`. */
export interface TelemetrySourceRow {
  connectorId: string;
  connectorHandle: string | null;
  /**
   * The Connector principal's display name (`principals.display_name`), so a
   * person reads the name the Connector was given rather than a derived handle (card
   * `35b73092`). Additive: the same row, the same narrowing, one more column
   * of a principal this row already names.
   */
  connectorDisplayName: string | null;
  /** Deployment device from connector pairing/credential/frame/client metadata, narrowed by connector head. */
  device: string | null;
  deviceSource?: 'manual' | 'reported' | null;
  multipleHostnames?: boolean;
  reportedHostnames?: string[];
  accountId: string;
  sourceProduct: string;
  /** §8.2 coverage labels, as the newest event of the source declared them. */
  adapter: string | null;
  adapterVersion: string | null;
  mechanism: string | null;
  supportLevel: string | null;
  lastVerified: string | null;
  policyTier: number | null;
  schemaVersion: string | null;
  lastSeenAt: string;
  firstSeenAt: string;
  lastPhase: string | null;
  eventCount: number;
  sessionCount: number;
  errorCount: number;
  /** True when the Connector's Service or Principal has been retired. */
  connectorRetired?: boolean;
}

export interface TelemetryReportedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  totalTokens: number | null;
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  allTokensUnknownConventionEvents: number;
  modelCallDurationMs: number | null;
  tokenEvents: number;
  completeBaseTokenEvents: number;
  observedEvents: number;
  models: string[];
  requestedModels: string[];
  modelsTruncated: boolean;
}

export interface TelemetryPresenceRow extends TelemetrySourceRow {
  reportedUsage?: TelemetryReportedUsage;
  /** The SHIPPED chip vocabulary, derived from the envelope observation. */
  state: TelemetryPresenceState;
  /**
   * Which observation the state was derived from. Always `'envelope'` at TW1c:
   * §10.1's synthesis for envelope-only sources, so such a source is not
   * permanently stale merely because it emits no C7 frames.
   */
  basis: 'envelope';
  /**
   * The owning Connector's OWN newest C7 frame, when it pushes any, and
   * DELIBERATELY NOT merged into `state`.
   *
   * A frame proves the reporting process is alive; it carries no
   * `source.product` (migration 092 has no such column), so it cannot say
   * WHICH source is alive. Folding it into the state would let one live
   * reporter paint every product it ever reported as active — including one
   * that died an hour ago. So it is surfaced beside the state, labelled, and
   * the state stays a statement about the source.
   *
   * Bounded claim: this is the CONNECTOR's own frames only
   * (`principal_id = connector_id`). A frame pushed by an Agent beneath that
   * Connector is recorded against the Agent — "each principal writes only its
   * own frames" — and is not read here.
   *
   * OWNERSHIP IS THE CALLER'S OWN NARROWING, asked of the Connector's CURRENT
   * chain head (`CONNECTOR_CHAIN_HEAD`) — the same resolution write
   * attribution uses. `null` here therefore means "no frame this caller owns",
   * and a reporter that has moved to another Account stops showing its live
   * frame to the one it left.
   */
  connectorFrame: { state: TelemetryPresenceState; receivedAt: string; kind: string } | null;
}

export interface TelemetrySessionRow {
  reportedUsage?: TelemetryReportedUsage;
  sessionRef: string;
  connectorId: string;
  connectorHandle: string | null;
  /** As on the source row: the Connector principal's display name. */
  connectorDisplayName: string | null;
  sourceProduct: string;
  state: TelemetrySessionState;
  startedAt: string;
  lastSeenAt: string;
  lastPhase: string | null;
  eventCount: number;
  errorCount: number;
  models: string[];
  /** Slice S-D2: the distinct reasoning efforts the session's rows stated (closed 1.1 list); [] when none. */
  efforts: TelemetryReasoningEffort[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Slice S-D3 (Q3 = A, Q-D = A): each token counted once by translation and provider; see `ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS` and `ALL_TOKENS_KNOWN_PROVIDERS`. */
  allTokens: number;
  /** The part of `allTokens` from rows whose convention is unknown (input + output). */
  allTokensUnknownConvention: number;
  requests: number;
}

/** One row of the Stats effort mix: sessions that stated `effort`, or (null) stated none. */
export interface TelemetryEffortMixRow {
  effort: TelemetryReasoningEffort | null;
  sessions: number;
}

/** The short-session thresholds, as the list and Stats report them. */
export interface TelemetryShortSessionRule {
  maxEvents: number;
  minDurationMs: number;
}

/**
 * One page of the Sessions list (card `0ac41d40`, perf fast slice E1089).
 *
 * On page 1 (`offset === 0`), `shortCount`, `hiddenCount` and `total` come from
 * the SAME statement as the rows, so they describe exactly the set the page was
 * cut from. On `offset > 0`, the full-window `tally` scan is omitted and those
 * three totals are `null`; `nextOffset` is derived from a `limit + 1` lookahead.
 */
export interface TelemetrySessionCursor {
  v: 1;
  lastSeenAt: string;
  connectorId: string;
  sourceProduct: string;
  sessionRef: string;
}

export interface TelemetrySessionCounts {
  hiddenCount: number;
  shortCount: number;
  total: number;
  windowDays: number;
  windowStart: string;
  includeShort: boolean;
  shortSession: TelemetryShortSessionRule;
}

export interface TelemetrySessionPage {
  sessions: TelemetrySessionRow[];
  /** Short sessions withheld from this list: `shortCount`, or 0 with `includeShort` (null when omitted). */
  hiddenCount: number | null;
  /** Short sessions inside the window and filters, whether shown or not (null when omitted). */
  shortCount: number | null;
  /** Rows the list holds under the current filters and toggle, across every page (null when omitted). */
  total: number | null;
  offset: number;
  limit: number;
  /** The offset of the next page (when offset-paged), or null on the last one. */
  nextOffset: number | null;
  /** Opaque keyset cursor for the next page, or null when on the last page / empty. */
  nextCursor: string | null;
  windowDays: number;
  windowStart: string;
  includeShort: boolean;
  shortSession: TelemetryShortSessionRule;
}

export interface TelemetryTimelineEvent {
  eventId: string;
  observedAt: string;
  occurredAt: string | null;
  kind: string;
  phase: string | null;
  modelProvider: string | null;
  modelResolved: string | null;
  modelRequested?: string | null;
  operation: string | null;
  /** Slice S-D2: the effort this row stated, from the closed 1.1 list; null when it stated none. */
  reasoningEffort: TelemetryReasoningEffort | null;
  outcomeStatus: string | null;
  errorType: string | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
  reasoningTokens?: number | null;
  toolTokens?: number | null;
  totalTokens?: number | null;
  /** Slice S-D2: null when the row reported no token figure at all. */
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  allTokensConventionUnknown?: boolean;
  contextUtilization: number | null;
}

/**
 * The identity of ONE session, in full.
 *
 * Three required fields, because the grouping key is a triple and a partial
 * key does not name a session (round-1 review `f4c56960`). Written as a type
 * rather than as three positional arguments so that adding a fourth member
 * later is a compile error at every call site instead of a silent widening.
 */
export interface TelemetrySessionKey {
  sessionRef: string;
  connectorId: string;
  sourceProduct: string;
}

/** A session triple as one map key. The members cannot contain '|' (UUID, product grammar, pseudonym). */
export function telemetrySessionKeyString(key: TelemetrySessionKey): string {
  return `${key.connectorId}|${key.sourceProduct}|${key.sessionRef}`;
}

/** One linked session's envelope rollup (design v3 section 4.3), as `linkedSessionSummaries` reads it. */
export interface TelemetryLinkedSessionSummary {
  key: TelemetrySessionKey;
  startedAt: string;
  lastSeenAt: string;
  lastPhase: string | null;
  eventCount: number;
  durationMs: number;
  allTokens: number;
  allTokensUnknownConvention: number;
  models: string[];
  efforts: TelemetryReasoningEffort[];
  cost: TelemetryCostRow[];
}

/**
 * One row of an MCP-derived session's ACTION LOG (card `ab8f78e9`, owner
 * ruling E91): which tool ran, the allowlisted object it named, how it ended
 * and how long it took. Every field is a closed vocabulary, a UUID, a number
 * or a time — `mcp_action_log` has no column for arguments or free text.
 */
export interface TelemetrySessionAction {
  observedAt: string;
  toolName: string;
  targetType: string | null;
  targetId: string | null;
  outcome: 'ok' | 'error';
  errorCode: string | null;
  durationMs: number;
}

export interface TelemetrySessionDetail {
  session: TelemetrySessionRow;
  events: TelemetryTimelineEvent[];
  /** True when the timeline was cut by the event limit. */
  truncated: boolean;
  /**
   * The session's MCP action log, newest first — always empty for a session
   * whose product is not `mcp` (card `ab8f78e9`). Read only after the session
   * itself resolved under the caller's narrowing, and narrowed again per row.
   */
  actions: TelemetrySessionAction[];
  /** True when the action log was cut by the event limit. */
  actionsTruncated: boolean;
}

export interface TelemetryModelMixRow {
  provider: string | null;
  model: string | null;
  events: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  allTokens: number;
  allTokensUnknownConvention: number;
}

export interface TelemetryModelMixByHarnessRow extends TelemetryModelMixRow {
  sourceProduct: string;
}

export interface TelemetryCostRow {
  currency: string | null;
  basis: string;
  amount: string;
  events: number;
}

export interface TelemetryStats {
  windowDays: number;
  windowStart: string;
  totals: {
    events: number;
    sessions: number;
    sources: number;
    errors: number;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    reasoningTokens: number;
    toolTokens: number;
    totalTokens: number;
    allTokens: number;
    allTokensUnknownConvention: number;
    /**
     * How many of `sessions` are SHORT (card `0ac41d40`), and how many of
     * `events` they hold. The totals above INCLUDE them: Stats count every
     * session and event received in the window, and the page labels the
     * short share rather than subtracting it.
     */
    shortSessions: number;
    shortSessionEvents: number;
  };
  shortSession: TelemetryShortSessionRule;
  modelMix: TelemetryModelMixRow[];
  modelMixByHarness: TelemetryModelMixByHarnessRow[];
  /** Slice S-D2: sessions per stated effort, closed-list order, then "not stated" (effort null). */
  effortMix: TelemetryEffortMixRow[];
  cost: TelemetryCostRow[];
  coverage: TelemetryPresenceRow[];
}

export interface TelemetryProjectionOptions {
  /** Days back from now. Narrow-only; ceiling `TELEMETRY_PROJECTION_MAX_WINDOW_DAYS`. */
  windowDays?: number;
  /** Row cap. Narrow-only; ceiling `TELEMETRY_PROJECTION_MAX_ROWS`. */
  limit?: number;
  /** Injected for determinism in tests; defaults to the board clock. */
  now?: Date;
}

/** The Stats read's options: the window bounds plus the resolved v2 filters (card 529a9c61). */
export interface TelemetryStatsOptions extends TelemetryProjectionOptions {
  /** Resolved subject and dimension filters (StatsAudience.resolveStatsFilters); absent = none. */
  filters?: StatsFilters;
}

/** The Sessions list's own options (card `0ac41d40`, E1114 keyset pagination). */
export interface TelemetrySessionListOptions extends TelemetryProjectionOptions {
  /** Rows to skip when not using `cursor`. */
  offset?: number;
  /** Opaque keyset cursor returned as `nextCursor` on the preceding page. */
  cursor?: TelemetrySessionCursor | null;
  /** Whether to include `total`/`shortCount`/`hiddenCount` (default true on offset 0 without cursor, false otherwise). */
  includeTotals?: boolean;
  /** List short sessions too. Default false: they are hidden and counted. */
  includeShort?: boolean;
  /** Narrow to one reporting Connector. Applied AFTER the caller's narrowing. */
  connectorId?: string | null;
  /** Narrow to one product. Applied AFTER the caller's narrowing. */
  sourceProduct?: string | null;
  /** Restrict to currently active sessions (within TELEMETRY_STALE_MS, neither idle nor terminal). */
  activeOnly?: boolean;
}

export type TelemetryRollupMode = 'off' | 'shadow' | 'on';
export type TelemetryRollupBackfillStatus = 'not_needed' | 'pending' | 'running' | 'complete';

export const TELEMETRY_SERIES_RANGES = ['24h', '7d', '30d', '90d', '365d', 'all'] as const;
export type TelemetrySeriesRange = (typeof TELEMETRY_SERIES_RANGES)[number];

export const TELEMETRY_SERIES_BY = ['harness', 'connector', 'provider', 'model', 'account', 'group'] as const;
/** The `by` values only an estate reader may ask for (design v0.2 section 7). */
export const TELEMETRY_SERIES_ESTATE_BY: readonly TelemetrySeriesBy[] = ['account', 'group'];
export type TelemetrySeriesBy = (typeof TELEMETRY_SERIES_BY)[number];

export type TelemetrySeriesGrain = 'hour' | '6h' | 'day' | 'week' | 'month';
export type TelemetrySeriesSessionUnit = 'active-sessions' | 'session-days' | null;

export interface TelemetrySeriesPoint {
  bucket: string;
  partial: boolean;
  events: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  allTokens: number;
  allTokensUnknownConvention: number;
}

export interface TelemetrySeriesLine {
  key: string | null;
  label: string;
  unstated: boolean;
  folded: boolean;
  points: TelemetrySeriesPoint[];
}

export interface TelemetrySeriesSessionPoint {
  bucket: string;
  value: number | null;
}

export interface TelemetrySeriesSessionLine {
  key: string | null;
  label: string;
  folded: boolean;
  points: TelemetrySeriesSessionPoint[];
}

export interface TelemetrySeriesCostPoint {
  bucket: string;
  partial: boolean;
  amount: string;
  events: number;
}

export interface TelemetrySeriesCostLine {
  currency: string | null;
  basis: string;
  points: TelemetrySeriesCostPoint[];
}

export interface TelemetryStatsSeries {
  range: TelemetrySeriesRange;
  by: TelemetrySeriesBy;
  grain: TelemetrySeriesGrain;
  from: string;
  to: string;
  buckets: string[];
  series: TelemetrySeriesLine[];
  sessions: {
    unit: TelemetrySeriesSessionUnit;
    definition: string;
    recordedFrom: string | null;
    series: TelemetrySeriesSessionLine[];
  };
  cost: TelemetrySeriesCostLine[];
  costSeriesOmitted: number;
}

export interface TelemetrySeriesOptions {
  range?: string;
  by?: string;
  /** Resolved subject and dimension filters (StatsAudience.resolveStatsFilters); absent = none. */
  filters?: StatsFilters;
  now?: Date;
  retentionDays?: number;
  useCache?: boolean;
}

export class TelemetryInvalidSeriesParameterError extends Error {
  readonly status = 400;
  readonly code = 'INVALID_SERIES_PARAMETER';
  constructor(message: string) {
    super(message);
    this.name = 'TelemetryInvalidSeriesParameterError';
  }
}

export class TelemetryRollupsNotReadyError extends Error {
  readonly status = 503;
  readonly code = 'TELEMETRY_ROLLUPS_NOT_READY';
  constructor(
    readonly mode: TelemetryRollupMode | null,
    readonly backfillStatus: TelemetryRollupBackfillStatus | null,
  ) {
    super(
      `Telemetry rollups are not ready (mode=${mode ?? 'unknown'}, backfillStatus=${backfillStatus ?? 'unknown'})`,
    );
    this.name = 'TelemetryRollupsNotReadyError';
  }
}

export class TelemetrySeriesRowBoundExceededError extends Error {
  readonly status = 500;
  readonly code = 'SERIES_ROW_BOUND_EXCEEDED';
  constructor(
    readonly range: TelemetrySeriesRange,
    readonly by: TelemetrySeriesBy,
    readonly bound: number,
  ) {
    super(`Telemetry series row bound exceeded (range=${range}, by=${by}, bound=${bound})`);
    this.name = 'TelemetrySeriesRowBoundExceededError';
  }
}

export function isTelemetrySeriesRange(value: unknown): value is TelemetrySeriesRange {
  return typeof value === 'string' && (TELEMETRY_SERIES_RANGES as readonly string[]).includes(value);
}

export function isTelemetrySeriesBy(value: unknown): value is TelemetrySeriesBy {
  return typeof value === 'string' && (TELEMETRY_SERIES_BY as readonly string[]).includes(value);
}

export function telemetrySeriesCacheTtlMs(range: TelemetrySeriesRange): number {
  if (range === '24h') return 60_000;
  if (range === '7d') return 300_000;
  return 900_000;
}

const CURSOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_PRODUCT_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const CURSOR_SESSION_REF_RE = /^[A-Za-z0-9._:-]{1,512}$/;

/** Smallest UTC top-of-hour instant >= `date` (`telemetry_ceil_utc_hour`). */
export function ceilUtcHour(date: Date): Date {
  const ms = date.getTime();
  const floored = Math.floor(ms / 3_600_000) * 3_600_000;
  return floored === ms ? new Date(ms) : new Date(floored + 3_600_000);
}

/** Encode a session row's total-order key as an opaque base64url cursor. */
export function encodeSessionCursor(
  row: Pick<TelemetrySessionRow, 'lastSeenAt' | 'connectorId' | 'sourceProduct' | 'sessionRef'>,
): string {
  const payload: TelemetrySessionCursor = {
    v: 1,
    lastSeenAt: row.lastSeenAt,
    connectorId: row.connectorId,
    sourceProduct: row.sourceProduct,
    sessionRef: row.sessionRef,
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/** Decode and strictly validate an opaque keyset cursor token; returns null when malformed. */
export function decodeSessionCursor(raw: string): TelemetrySessionCursor | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  if (keys.join(',') !== 'connectorId,lastSeenAt,sessionRef,sourceProduct,v') return null;
  if (obj.v !== 1) return null;
  if (typeof obj.lastSeenAt !== 'string') return null;
  const ts = Date.parse(obj.lastSeenAt);
  if (!Number.isFinite(ts)) return null;
  if (typeof obj.connectorId !== 'string' || !CURSOR_UUID_RE.test(obj.connectorId)) return null;
  if (typeof obj.sourceProduct !== 'string' || !CURSOR_PRODUCT_RE.test(obj.sourceProduct)) return null;
  if (typeof obj.sessionRef !== 'string' || !CURSOR_SESSION_REF_RE.test(obj.sessionRef)) return null;
  return {
    v: 1,
    lastSeenAt: new Date(ts).toISOString(),
    connectorId: obj.connectorId.toLowerCase(),
    sourceProduct: obj.sourceProduct,
    sessionRef: obj.sessionRef,
  };
}

interface CachedRollupState {
  dbMode: TelemetryRollupMode | null;
  backfillStatus: TelemetryRollupBackfillStatus | null;
  expiresAt: number;
}

interface CachedSeriesEntry {
  value: TelemetryStatsSeries;
  expiresAt: number;
  generation: number;
}

let rollupStateCache = new WeakMap<object, CachedRollupState>();
let seriesResponseCache = new WeakMap<object, Map<string, CachedSeriesEntry>>();
const ROLLUP_MODE_CACHE_TTL_MS = 5_000;
export const TELEMETRY_SERIES_CACHE_MAX_ENTRIES = 1_000;

/** Reset cached `telemetry_rollup_state` and series lookups (for integration tests). */
export function resetTelemetryRollupModeCache(): void {
  rollupStateCache = new WeakMap<object, CachedRollupState>();
  seriesResponseCache = new WeakMap<object, Map<string, CachedSeriesEntry>>();
}

export function resetTelemetrySeriesCache(): void {
  seriesResponseCache = new WeakMap<object, Map<string, CachedSeriesEntry>>();
}

/** Hit and miss counters of the series response cache, for the C3 cache tests. */
const seriesCacheCounters = { hit: 0, miss: 0 };
export function telemetrySeriesCacheCounters(): { hit: number; miss: number } {
  return { ...seriesCacheCounters };
}

export function telemetrySeriesCacheSizeForPool(pool: Pool): number {
  return seriesResponseCache.get(pool)?.size ?? 0;
}

function normalizeRollupMode(value: unknown): TelemetryRollupMode | null {
  if (value === 'off' || value === 'shadow' || value === 'on') return value;
  return null;
}

function normalizeBackfillStatus(value: unknown): TelemetryRollupBackfillStatus | null {
  if (value === 'not_needed' || value === 'pending' || value === 'running' || value === 'complete') {
    return value;
  }
  return null;
}

async function resolvePoolRollupState(
  pool: Pool,
): Promise<{ mode: TelemetryRollupMode; backfillStatus: TelemetryRollupBackfillStatus | null }> {
  const envOverride = normalizeRollupMode(process.env.RELAYHALL_TELEMETRY_ROLLUPS?.trim().toLowerCase());
  const now = Date.now();
  const cached = rollupStateCache.get(pool);
  if (cached && cached.expiresAt > now) {
    return {
      mode: envOverride ?? cached.dbMode ?? 'off',
      backfillStatus: cached.backfillStatus,
    };
  }
  let dbMode: TelemetryRollupMode | null = null;
  let backfillStatus: TelemetryRollupBackfillStatus | null = null;
  if (typeof (pool as unknown as { query?: unknown }).query === 'function') {
    try {
      const res = await pool.query('SELECT mode, backfill_status FROM telemetry_rollup_state WHERE id = 1 LIMIT 1');
      dbMode = normalizeRollupMode(res.rows?.[0]?.mode);
      backfillStatus = normalizeBackfillStatus(res.rows?.[0]?.backfill_status);
    } catch {
      dbMode = null;
      backfillStatus = null;
    }
  }
  rollupStateCache.set(pool, { dbMode, backfillStatus, expiresAt: now + ROLLUP_MODE_CACHE_TTL_MS });
  return {
    mode: envOverride ?? dbMode ?? 'off',
    backfillStatus,
  };
}

async function resolvePoolRollupMode(pool: Pool): Promise<TelemetryRollupMode> {
  const envOverride = normalizeRollupMode(process.env.RELAYHALL_TELEMETRY_ROLLUPS?.trim().toLowerCase());
  if (envOverride) return envOverride;
  if (typeof (pool as unknown as { connect?: unknown }).connect !== 'function') {
    return 'off';
  }
  const state = await resolvePoolRollupState(pool);
  return state.mode;
}

function storeSeriesCache(
  pool: Pool,
  key: string,
  entry: CachedSeriesEntry,
): void {
  let poolMap = seriesResponseCache.get(pool);
  if (!poolMap) {
    poolMap = new Map<string, CachedSeriesEntry>();
    seriesResponseCache.set(pool, poolMap);
  }
  if (poolMap.has(key)) {
    poolMap.delete(key);
  } else if (poolMap.size >= TELEMETRY_SERIES_CACHE_MAX_ENTRIES) {
    const oldestKey = poolMap.keys().next().value;
    if (oldestKey !== undefined) poolMap.delete(oldestKey);
  }
  poolMap.set(key, entry);
}

// ─────────────────────────────── SQL helpers ─────────────────────────────────

/**
 * The envelope discriminator. `schema_version IS NOT NULL` is what migration
 * 111 made both TW1c indexes partial on, and it is what separates envelope
 * rows from the 055 hermes ingestion rows that carry no principal binding at
 * all. Every query in this file starts with it.
 */
const ENVELOPE = 'e.schema_version IS NOT NULL';

/**
 * A JSONB scalar read as a number, or NULL — never a cast error.
 *
 * The Tier-0 engine stores usage/timing/context values through `retainNumber`,
 * so they ARE JSON numbers; but `usage.cost.amount` is explicitly allowed
 * through as a STRING when the reporter sent one (`TelemetryPolicyEngine`:
 * "else if (typeof cost.amount === 'string') costOut.amount = cost.amount"),
 * and a non-numeric string would make a bare `::numeric` throw — turning one
 * reporter's typo into a 500 on everybody's Stats page. The shape test comes
 * first so the cast only ever runs on something that casts.
 */
function jsonNumber(expr: string): string {
  return `CASE WHEN (${expr}) ~ '^-?[0-9]+(\\.[0-9]+)?([eE][-+]?[0-9]+)?$' THEN (${expr})::numeric ELSE NULL END`;
}

const USAGE = (key: string): string => jsonNumber(`e.payload->'usage'->>'${key}'`);

/**
 * THE REASONING EFFORT A ROW STATED (slice S-D2; design E888 §3.3, owner
 * answer Q4 = A). Read only from the closed 1.1 list, which is IMPORTED from
 * the envelope type and never restated, so a value outside it is never shown
 * even if a row somehow held one. Rendered as literals because the list is a
 * module constant, not a request value; each member is checked to be a bare
 * lower-case word before it is put into SQL.
 */
const EFFORT = "e.payload->'model'->>'reasoning_effort'";
const EFFORT_LITERALS = TELEMETRY_REASONING_EFFORTS.map((value) => {
  if (!/^[a-z]+$/.test(value)) throw new Error(`reasoning effort ${value} is not a bare lower-case word`);
  return `'${value}'`;
}).join(', ');
const EFFORT_STATED = `${EFFORT} IN (${EFFORT_LITERALS})`;

/**
 * The stated efforts of a row set, deduplicated, in the closed list's order.
 * Anything not on the list is dropped, never shown; nothing stated is [].
 */
export function statedEfforts(values: unknown): TelemetryReasoningEffort[] {
  if (!Array.isArray(values)) return [];
  return TELEMETRY_REASONING_EFFORTS.filter((effort) => values.includes(effort));
}

/** One stated effort, or null: never a guess, never a default. */
function statedEffort(value: unknown): TelemetryReasoningEffort | null {
  return (TELEMETRY_REASONING_EFFORTS as readonly unknown[]).includes(value)
    ? value as TelemetryReasoningEffort : null;
}

/**
 * "ALL TOKENS" (design E888 §3.4, owner answer Q3 = A; recordings amendment v2,
 * owner ruling E919, answer Q-D = A, slice S-D3): one DERIVED figure that counts
 * each token once by the row's translation (`source.adapter`) and `model.provider`,
 * beside the stored figures, which keep the meaning each harness gave them.
 *   - `otlp.openinference` and `otlp.genai`: input + output whatever the provider
 *     (cache reads sit inside input by those formats' conventions);
 *   - other `anthropic` rows (`otlp.claude-code`, the connector ring, native
 *     envelopes): input + cache read + cache write + output (the cache figures
 *     are IN ADDITION to input there);
 *   - `openai` rows: input + output (cached input is already INSIDE input);
 *   - any other row: input + output, and the same amount is also counted in
 *     `allTokensUnknownConvention`, which is how a figure whose convention the
 *     board does not know is marked rather than guessed.
 * Written ONCE, per stored row, and summed by every read that reports it.
 */
/*
 * Telemetry design v3 section 2.3 (BL-5, E961): Antigravity's
 * `antigravity-transcript` rows report cache reads IN ADDITION to input for
 * EVERY model it runs (gemini, claude and gpt alike), so the additive arm keys
 * on that ADAPTER as well as on the anthropic provider — and it sits AFTER the
 * cache-in-input arm, so an OTel GenAI / OpenInference row stays inclusive even
 * when its provider is google. `google` is a known provider for the
 * unknown-convention split.
 */
export const ALL_TOKENS_KNOWN_PROVIDERS = ['anthropic', 'openai', 'google'] as const;
export const ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS: readonly Extract<
  OtlpTranslationId,
  'otlp.openinference' | 'otlp.genai'
>[] = ['otlp.openinference', 'otlp.genai'];
/** Adapters whose cache figures are IN ADDITION to input whatever the provider. */
export const ALL_TOKENS_CACHE_ADDITIVE_ADAPTERS = ['antigravity-transcript'] as const;
const PROVIDER = "e.payload->'model'->>'provider'";
const ADAPTER = "e.payload->'source'->>'adapter'";
const CACHE_IN_INPUT_ADAPTERS = ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS.map((t) => `'${t}'`).join(', ');
const CACHE_ADDITIVE_ADAPTERS = ALL_TOKENS_CACHE_ADDITIVE_ADAPTERS.map((t) => `'${t}'`).join(', ');
const KNOWN_PROVIDERS = ALL_TOKENS_KNOWN_PROVIDERS.map((p) => `'${p}'`).join(', ');
function tokenCountingSql(input: string, output: string, readCache: string, writeCache: string, adapter: string, provider: string) {
  const base = `COALESCE(${input}, 0) + COALESCE(${output}, 0)`;
  const all = `(CASE WHEN ${adapter} IN (${CACHE_IN_INPUT_ADAPTERS})
                     THEN ${base}
                     WHEN ${provider} = 'anthropic' OR ${adapter} IN (${CACHE_ADDITIVE_ADAPTERS})
                     THEN ${base} + COALESCE(${readCache}, 0) + COALESCE(${writeCache}, 0)
                     ELSE ${base} END)`;
  const unknown = `(CASE WHEN ${adapter} IN (${CACHE_IN_INPUT_ADAPTERS}, ${CACHE_ADDITIVE_ADAPTERS}) OR ${provider} IN (${KNOWN_PROVIDERS})
                     THEN 0 ELSE ${base} END)`;
  const reportedCache = `CASE WHEN ${adapter} IN (${CACHE_IN_INPUT_ADAPTERS}) THEN NULL
    WHEN ${provider} = 'anthropic' OR ${adapter} IN (${CACHE_ADDITIVE_ADAPTERS})
    THEN COALESCE(${readCache}, ${writeCache}) END`;
  const reportedAll = `COALESCE(${input}, ${output}, ${reportedCache}) IS NOT NULL`;
  const conventionUnknown = `CASE
    WHEN COALESCE(${input}, ${output}, ${readCache}, ${writeCache}) IS NULL THEN FALSE
    WHEN ${adapter} IN (${CACHE_IN_INPUT_ADAPTERS}, ${CACHE_ADDITIVE_ADAPTERS})
      OR ${provider} IN (${KNOWN_PROVIDERS}) THEN FALSE
    ELSE TRUE END`;
  return {
    all, unknown, conventionUnknown,
    reportedTotal: `CASE WHEN COALESCE(${input}, ${output}) IS NOT NULL THEN ${base} END`,
    reportedAll: `CASE WHEN ${reportedAll} THEN ${all} END`,
    reportedUnknown: `CASE WHEN ${reportedAll} THEN ${unknown} END`,
  };
}

const TOKEN_INPUT = USAGE('input_tokens');
const TOKEN_OUTPUT = USAGE('output_tokens');
const CACHE_READ = USAGE('cached_read_tokens');
const CACHE_WRITE = USAGE('cached_write_tokens');
const REASONING = USAGE('reasoning_tokens');
const TOOL_TOKENS = USAGE('tool_tokens');
const eventTokens = tokenCountingSql(TOKEN_INPUT, TOKEN_OUTPUT, CACHE_READ, CACHE_WRITE, ADAPTER, PROVIDER);
const { all: ALL_TOKENS, unknown: ALL_TOKENS_UNKNOWN } = eventTokens;
/** A row's stated duration (`timing.duration_ms`), or NULL. Summed, never averaged. */
const DURATION_MS = jsonNumber("e.payload->'timing'->>'duration_ms'");
/** The bound on each `connectorUsageRollup` breakdown (design v3 section 3.4 (4)). */
export const TELEMETRY_ROLLUP_BREAKDOWN_ROWS = 200;
/** The most session triples one linked-session summary read takes. */
export const TELEMETRY_LINKED_SESSION_MAX_KEYS = 5_000;
/** Explicit small concurrency cap for merged `stats()` queries (never unbounded fan-out). */
export const TELEMETRY_STATS_QUERY_CONCURRENCY = 2;

/** Run async tasks in bounded parallel waves of at most `concurrency`. */
export async function runBoundedConcurrency<T>(
  tasks: readonly (() => Promise<T>)[],
  concurrency: number,
): Promise<T[]> {
  const cap = Math.max(1, Math.min(Math.floor(concurrency), 4));
  const results: T[] = new Array(tasks.length);
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (nextIndex < tasks.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await tasks[current]();
    }
  }
  const workerCount = Math.min(cap, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
/** Optional read evidence preserves absent values separately from reported zero. */
const MODEL_RESOLVED = "NULLIF(e.payload->'model'->>'resolved', '')";
const MODEL_REQUESTED = "NULLIF(e.payload->'model'->>'requested', '')";
const REPORTED_MODEL_LIMIT = 64;
const REPORTED_USAGE_STATEMENT_MS = 650;
export const REPORTED_USAGE_DEADLINE_MS = 900;
const MAX_CONCURRENT_REPORTED_USAGE = 2;
const SOURCE_USAGE_PAGE_ROWS = 1_500;

// Materialize each point's scalar counters once, rather than repeatedly
// reading and validating the same JSONB values for every added aggregate.
const REPORTED_USAGE_VALUES = `
  ${TOKEN_INPUT} AS input_tokens, ${TOKEN_OUTPUT} AS output_tokens,
  ${CACHE_READ} AS cached_read_tokens, ${CACHE_WRITE} AS cached_write_tokens,
  ${REASONING} AS reasoning_tokens, ${TOOL_TOKENS} AS tool_tokens,
  ${PROVIDER} AS provider, ${ADAPTER} AS adapter,
  ${MODEL_RESOLVED} AS model_resolved, ${MODEL_REQUESTED} AS model_requested,
  CASE WHEN e.event_kind = 'model_call' THEN ${DURATION_MS} END AS call_duration_ms`;

// Stored numeric scalars can be read as numbers directly. Keep the existing
// safe text conversion for older values without expanding what is counted.
function reportedNumber(value: string): string {
  return `CASE jsonb_typeof(${value})
    WHEN 'number' THEN (${value})::numeric
    WHEN 'string' THEN ${jsonNumber(`(${value}) #>> '{}'`)}
  END`;
}

const SOURCE_USAGE_VALUES = `
  ${reportedNumber("body.usage->'input_tokens'")} AS input_tokens,
  ${reportedNumber("body.usage->'output_tokens'")} AS output_tokens,
  ${reportedNumber("body.usage->'cached_read_tokens'")} AS cached_read_tokens,
  ${reportedNumber("body.usage->'cached_write_tokens'")} AS cached_write_tokens,
  ${reportedNumber("body.usage->'reasoning_tokens'")} AS reasoning_tokens,
  ${reportedNumber("body.usage->'tool_tokens'")} AS tool_tokens,
  body.model->>'provider' AS provider, body.source->>'adapter' AS adapter,
  NULLIF(body.model->>'resolved', '') AS model_resolved,
  NULLIF(body.model->>'requested', '') AS model_requested,
  CASE WHEN e.event_kind = 'model_call' THEN ${reportedNumber("body.timing->'duration_ms'")} END AS call_duration_ms`;
const aggregateTokens = tokenCountingSql('input_tokens', 'output_tokens', 'cached_read_tokens', 'cached_write_tokens', 'adapter', 'provider');
const REPORTED_USAGE_AGGREGATES = `
  COUNT(*) AS observed_events,
  COUNT(*) FILTER (WHERE COALESCE(input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, tool_tokens) IS NOT NULL) AS token_events,
  COUNT(*) FILTER (WHERE input_tokens IS NOT NULL AND output_tokens IS NOT NULL) AS complete_base_token_events,
  SUM(input_tokens) AS reported_input_tokens,
  SUM(output_tokens) AS reported_output_tokens,
  SUM(cached_read_tokens) AS reported_cached_read_tokens,
  SUM(cached_write_tokens) AS reported_cached_write_tokens,
  SUM(reasoning_tokens) AS reported_reasoning_tokens,
  SUM(tool_tokens) AS reported_tool_tokens,
  SUM(${aggregateTokens.reportedTotal}) AS reported_total_tokens,
  SUM(${aggregateTokens.reportedAll}) AS reported_all_tokens,
  SUM(${aggregateTokens.reportedUnknown}) AS reported_all_unknown,
  COUNT(*) FILTER (WHERE ${aggregateTokens.conventionUnknown}) AS unknown_all_convention_events,
  SUM(call_duration_ms) AS model_call_duration_ms,
  (ARRAY_AGG(DISTINCT model_resolved ORDER BY model_resolved) FILTER (WHERE model_resolved IS NOT NULL))[1:${REPORTED_MODEL_LIMIT + 1}] AS reported_models,
  (ARRAY_AGG(DISTINCT model_requested ORDER BY model_requested) FILTER (WHERE model_resolved IS NULL AND model_requested IS NOT NULL))[1:${REPORTED_MODEL_LIMIT + 1}] AS requested_models`;

type TelemetryUsageKey = Pick<TelemetrySessionKey, 'connectorId' | 'sourceProduct'> & { sessionRef?: string };

export function telemetryUsageKeyString(key: TelemetryUsageKey): string {
  return key.sessionRef === undefined
    ? `${key.connectorId}:${key.sourceProduct}`
    : telemetrySessionKeyString({ ...key, sessionRef: key.sessionRef });
}

function reportedUsageOf(row: Record<string, unknown>): TelemetryReportedUsage {
  const strings = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
  const models = strings(row.reported_models);
  const requested = strings(row.requested_models);
  return {
    observedEvents: num(row.observed_events),
    tokenEvents: num(row.token_events),
    completeBaseTokenEvents: num(row.complete_base_token_events),
    inputTokens: numOrNull(row.reported_input_tokens),
    outputTokens: numOrNull(row.reported_output_tokens),
    cachedReadTokens: numOrNull(row.reported_cached_read_tokens),
    cachedWriteTokens: numOrNull(row.reported_cached_write_tokens),
    reasoningTokens: numOrNull(row.reported_reasoning_tokens),
    toolTokens: numOrNull(row.reported_tool_tokens),
    totalTokens: numOrNull(row.reported_total_tokens),
    allTokens: numOrNull(row.reported_all_tokens),
    allTokensUnknownConvention: numOrNull(row.reported_all_unknown),
    allTokensUnknownConventionEvents: num(row.unknown_all_convention_events),
    modelCallDurationMs: numOrNull(row.model_call_duration_ms),
    models: models.slice(0, REPORTED_MODEL_LIMIT),
    requestedModels: requested.slice(0, REPORTED_MODEL_LIMIT),
    modelsTruncated: models.length > REPORTED_MODEL_LIMIT || requested.length > REPORTED_MODEL_LIMIT,
  };
}

/**
 * THE ONLY PLACE THIS MODULE READS `session_events`, and the reason an
 * unnarrowed read is not writable here rather than merely absent.
 *
 * Two rounds of review found the same class twice — a correlated LATERAL that
 * read another Account's rows — and two rounds of controls tried to close it
 * by COUNTING: first "every statement contains the conjunct", then "the
 * conjunct occurs as often as the table is read". Round 2 (`a4a748d5`, MAJOR)
 * broke the second one the same way the first was broken: move both
 * narrowings onto one read and the counts still balance while the other read
 * is wide open. A third counting control would have been the third census of a
 * thing that has no census-shaped answer.
 *
 * So the census is off the assertion path. `FROM session_events` is written
 * ONCE, here, and it emits the envelope discriminator and the caller's
 * rendered narrowing before any caller-supplied predicate. `narrowing` is the
 * FIRST parameter and is not optional — the same shape `TelemetryReadScope`
 * uses on every public method, for the same reason: a read that forgets it
 * does not compile. `telemetryProjectionContract.test.ts` asserts that the
 * string `session_events` appears exactly once in this file, which is a
 * structural fact about the source rather than a count over rendered SQL, and
 * a redistribution of predicates cannot satisfy it.
 *
 * The narrowing is passed ALREADY RENDERED, so a correlated read inside a
 * statement binds the very same `$n` its outer query bound. That is the whole
 * of the round-2 lesson stated in SQL: the Account belongs in the NARROWING of
 * every read, never in the group KEY of any of them.
 */
function envelopeRead(narrowing: TelemetryScopeSql, ...identity: string[]): string {
  return [
    'FROM session_events e',
    `WHERE ${ENVELOPE}`,
    `  AND ${narrowing.sql}`,
    ...identity.map((predicate) => `  AND ${predicate}`),
  ].join('\n            ');
}

/**
 * THE PER-SESSION AGGREGATE AND ITS SHORT CLASSIFICATION, written ONCE.
 *
 * Two CTEs, `grouped` then `classified`, for the list and for the Stats split
 * alike — so the rule that hides a session from the list and the rule that
 * counts it as short on Stats are the same SQL and cannot drift. The read goes
 * through `envelopeRead` like every other: the caller's narrowing first, then
 * the window, then any filter, so a filter can only narrow what the caller
 * could already read.
 *
 * The group key is the triple and never the Account (review `a4a748d5`). The
 * thresholds are the exported constants, rendered as literals because they
 * are module constants and not request values.
 */
const EFFORT_BITS = TELEMETRY_REASONING_EFFORTS.map((effort, idx) => ({
  effort,
  bit: 1 << idx,
}));
const EFFORT_MASK_EXPR = `COALESCE(BIT_OR(CASE ${EFFORT} ${EFFORT_BITS.map(
  ({ effort, bit }) => `WHEN '${effort}' THEN ${bit}`,
).join(' ')} ELSE 0 END), 0)`;
const EFFORT_MASK_ARRAY = `ARRAY_REMOVE(ARRAY[${EFFORT_BITS.map(
  ({ effort, bit }) => `CASE WHEN (g.effort_mask & ${bit}) <> 0 THEN '${effort}' END`,
).join(', ')}], NULL)`;

/** The stated efforts of an effort bit mask, as a SQL text[] in the closed list's order. */
function effortMaskArray(maskSql: string): string {
  return `ARRAY_REMOVE(ARRAY[${EFFORT_BITS.map(
    ({ effort, bit }) => `CASE WHEN (${maskSql} & ${bit}) <> 0 THEN '${effort}' END`,
  ).join(', ')}]::text[], NULL)`;
}

function wrapClassifiedSessionsCte(
  groupedBodySql: string,
  options: {
    requireSessionRef?: boolean;
    includeEfforts?: boolean;
  } = {},
): string {
  const requireSessionRef = options.requireSessionRef ?? true;
  const sessionGuard = requireSessionRef ? '' : 'g.session_ref IS NOT NULL\n                 AND ';
  return `grouped AS (
${groupedBodySql}
       ),
       classified AS (
         SELECT g.*,${options.includeEfforts ? `\n                ${EFFORT_MASK_ARRAY} AS efforts,` : ''}
                (${sessionGuard}g.event_count <= ${TELEMETRY_SHORT_SESSION_MAX_EVENTS}
                 AND g.last_seen_at - g.started_at < INTERVAL '${TELEMETRY_SHORT_SESSION_MIN_DURATION_MS} milliseconds'
                 AND NOT g.has_model
                 AND g.input_tokens = 0
                 AND g.output_tokens = 0)                                  AS is_short
           FROM grouped g
       )`;
}

function classifiedSessionsSql(
  narrowing: TelemetryScopeSql,
  filters: string[],
  options: {
    requireSessionRef?: boolean;
    includeStatsMetrics?: boolean;
    includeEffortFlags?: boolean;
  } = {},
): string {
  const requireSessionRef = options.requireSessionRef ?? true;
  const extraSelects: string[] = [];
  if (options.includeStatsMetrics) {
    extraSelects.push(
      `COALESCE(SUM(${USAGE('cached_read_tokens')}), 0)           AS cached_read_tokens`,
      `COALESCE(SUM(${USAGE('reasoning_tokens')}), 0)             AS reasoning_tokens`,
      `COALESCE(SUM(${USAGE('tool_tokens')}), 0)                  AS tool_tokens`,
    );
  }
  if (options.includeStatsMetrics || options.includeEffortFlags) {
    // Single-pass parallelizable BIT_OR evaluates `reasoning_effort` once per row (avoiding 7x JSONB detoasts and Sort).
    extraSelects.push(`${EFFORT_MASK_EXPR} AS effort_mask`);
  }
  const extraSql = extraSelects.length > 0 ? `,\n                ${extraSelects.join(',\n                ')}` : '';
  const identityPredicates = [
    ...(requireSessionRef ? ['e.session_ref IS NOT NULL'] : []),
    'e.observed_at >= $1',
    ...filters,
  ];
  return wrapClassifiedSessionsCte(
    `         -- THE SESSION KEY IS THE TRIPLE, and the Account is not a fourth
         -- member of it (review \`a4a748d5\`, BLOCKER).
         SELECT e.session_ref,
                e.connector_id,
                e.source_product,
                MIN(e.observed_at)                                        AS started_at,
                MAX(e.observed_at)                                        AS last_seen_at,
                COUNT(*)                                                  AS event_count,
                COUNT(*) FILTER (WHERE e.event_kind = 'error')            AS error_count,
                COALESCE(SUM(${USAGE('input_tokens')}), 0)                AS input_tokens,
                COALESCE(SUM(${USAGE('output_tokens')}), 0)               AS output_tokens,
                COALESCE(SUM(${USAGE('requests')}), 0)                    AS requests,
                COALESCE(SUM(${ALL_TOKENS}), 0)                           AS all_tokens,
                COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                   AS all_tokens_unknown_convention,
                BOOL_OR(e.event_kind = 'model_call'
                        OR e.payload->'model'->>'provider' IS NOT NULL
                        OR e.payload->'model'->>'requested' IS NOT NULL
                        OR e.payload->'model'->>'resolved' IS NOT NULL)   AS has_model${extraSql}
           ${envelopeRead(narrowing, ...identityPredicates)}
          GROUP BY e.session_ref, e.connector_id, e.source_product`,
    {
      requireSessionRef,
      includeEfforts: Boolean(options.includeStatsMetrics || options.includeEffortFlags),
    },
  );
}

function rollupClassifiedSessionsSql(
  narrowing: TelemetryScopeSql,
  bucketNarrowing: TelemetryScopeSql,
  eventFilters: string[],
  bucketFilters: string[],
  options: { includeListDetails?: boolean; includeEfforts?: boolean } = {},
): string {
  const includeListDetails = options.includeListDetails ?? false;
  const includeEfforts = options.includeEfforts ?? false;
  const bExtraCols = [
    ...(includeListDetails ? ['b.last_seen_at AS phase_seen_at', 'b.last_event_id', 'b.last_phase', 'to_jsonb(b.models) AS models_json'] : []),
    ...(includeEfforts ? ['b.effort_mask'] : []),
  ];
  const eExtraCols = [
    ...(includeListDetails
      ? [
          '(ARRAY_AGG(e.event_id ORDER BY e.observed_at DESC, e.event_id DESC))[1] AS last_event_id',
          "(ARRAY_AGG(e.payload->>'phase' ORDER BY e.observed_at DESC, e.event_id DESC))[1] AS last_phase",
          "COALESCE(jsonb_agg(DISTINCT e.payload->'model'->>'resolved') FILTER (WHERE e.payload->'model'->>'resolved' IS NOT NULL AND e.payload->'model'->>'resolved' <> ''), '[]'::jsonb) AS models_json",
        ]
      : []),
    ...(includeEfforts ? [`${EFFORT_MASK_EXPR} AS effort_mask`] : []),
  ];
  const aggExtraCols = [
    ...(includeListDetails
      ? [
          '(ARRAY_AGG(s.last_phase ORDER BY s.last_seen_at DESC, s.last_event_id DESC))[1] AS last_phase',
          'jsonb_agg(s.models_json) AS models_json_chunks',
        ]
      : []),
    ...(includeEfforts ? ['COALESCE(BIT_OR(s.effort_mask), 0)::integer AS effort_mask'] : []),
  ];
  const bExtraSql = bExtraCols.length > 0 ? `,\n                  ${bExtraCols.filter((c) => c !== 'b.last_seen_at AS phase_seen_at').join(',\n                  ')}` : '';
  const eExtraSql = eExtraCols.length > 0 ? `,\n                  ${eExtraCols.join(',\n                  ')}` : '';
  const aggExtraSql = aggExtraCols.length > 0 ? `,\n                ${aggExtraCols.join(',\n                ')}` : '';
  const bFilterSql = bucketFilters.map((f) => `\n              AND ${f}`).join('');
  return wrapClassifiedSessionsCte(
    `         SELECT s.session_ref,
                s.connector_id,
                s.source_product,
                MIN(s.started_at)                                         AS started_at,
                MAX(s.last_seen_at)                                       AS last_seen_at,
                SUM(s.event_count)::bigint                                AS event_count,
                SUM(s.error_count)::bigint                                AS error_count,
                COALESCE(SUM(s.input_tokens), 0)                          AS input_tokens,
                COALESCE(SUM(s.output_tokens), 0)                         AS output_tokens,
                COALESCE(SUM(s.requests), 0)                              AS requests,
                COALESCE(SUM(s.all_tokens), 0)                            AS all_tokens,
                COALESCE(SUM(s.all_tokens_unknown_convention), 0)         AS all_tokens_unknown_convention,
                BOOL_OR(s.has_model)                                      AS has_model${aggExtraSql}
           FROM (
             SELECT b.session_ref,
                    b.connector_id,
                    b.source_product,
                    b.started_at,
                    b.last_seen_at,
                    b.event_count,
                    b.error_count,
                    b.input_tokens,
                    b.output_tokens,
                    b.requests,
                    b.all_tokens,
                    b.all_tokens_unknown_convention,
                    b.has_model${bExtraSql}
               FROM telemetry_session_account_hourly_buckets b
              WHERE b.bucket_hour >= $2
                AND ${bucketNarrowing.sql}${bFilterSql}
             UNION ALL
             SELECT e.session_ref,
                    e.connector_id,
                    e.source_product,
                    MIN(e.observed_at)                                    AS started_at,
                    MAX(e.observed_at)                                    AS last_seen_at,
                    COUNT(*)::bigint                                      AS event_count,
                    COUNT(*) FILTER (WHERE e.event_kind = 'error')::bigint AS error_count,
                    COALESCE(SUM(${USAGE('input_tokens')}), 0)            AS input_tokens,
                    COALESCE(SUM(${USAGE('output_tokens')}), 0)           AS output_tokens,
                    COALESCE(SUM(${USAGE('requests')}), 0)                AS requests,
                    COALESCE(SUM(${ALL_TOKENS}), 0)                       AS all_tokens,
                    COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)               AS all_tokens_unknown_convention,
                    BOOL_OR(e.event_kind = 'model_call'
                            OR e.payload->'model'->>'provider' IS NOT NULL
                            OR e.payload->'model'->>'requested' IS NOT NULL
                            OR e.payload->'model'->>'resolved' IS NOT NULL) AS has_model${eExtraSql}
               ${envelopeRead(narrowing, 'e.session_ref IS NOT NULL', 'e.observed_at >= $1', 'e.observed_at < $2', ...eventFilters)}
              GROUP BY e.session_ref, e.connector_id, e.source_product
           ) s
          GROUP BY s.session_ref, s.connector_id, s.source_product`,
    { requireSessionRef: true, includeEfforts },
  );
}

/** The thresholds as the routes report them, from the same constants. */
const SHORT_SESSION_RULE: TelemetryShortSessionRule = {
  maxEvents: TELEMETRY_SHORT_SESSION_MAX_EVENTS,
  minDurationMs: TELEMETRY_SHORT_SESSION_MIN_DURATION_MS,
};

/**
 * The list's TOTAL order: newest activity first, then the whole identity,
 * byte-wise. Without the identity a tie on `last_seen_at` is ordered by the
 * planner, and an offset page could repeat or skip a row; without `COLLATE
 * "C"` the text members would follow the database locale. One spelling for
 * the page and the outer select, so the two cannot disagree.
 */
const sessionListOrder = (alias: string): string =>
  `${alias}.last_seen_at DESC, ${alias}.connector_id, ${alias}.source_product COLLATE "C", `
  + `${alias}.session_ref COLLATE "C"`;

/**
 * The Connector's CURRENT chain head, as `DelegationService.resolveChain`
 * computes it — a recursive walk of `parent_principal_id` to the parentless
 * row, capped at the ratified `MAX_CHAIN_DEPTH`.
 *
 * WHY A WALK AND NOT ONE HOP. Write attribution takes the LAST link of the
 * authenticated chain (`TelemetryPrincipalService.derive`: "the Account is the
 * head of the chain"). The frame arm used to ask `p.parent_principal_id =
 * g.account_id`, which is the head only for a one-hop chain. Migration 096's
 * chain-shape trigger fires `BEFORE INSERT OR UPDATE OF parent_principal_id,
 * kind` on the row being written, so it validates the Connector when the
 * Connector is written and never revalidates it when its PARENT later gains a
 * parent of its own — after which the Connector sits two hops below its
 * Account and the one-hop test is TRUE for an intermediate that is no longer
 * the owner. Review `a4a748d5` (BLOCKER) named that as a live reporter's frame
 * shown to an Account it had left. This fails the other way: an ancestry the
 * walk cannot resolve produces no head row, the LEFT JOIN yields NULL, and the
 * narrowing against it is not TRUE.
 *
 * `MAX_CHAIN_DEPTH` is IMPORTED from `DelegationService`, never copied, so the
 * walk and the resolver cannot come to disagree about how deep a chain goes.
 *
 * THE CAP IS FOR TERMINATION, NOT FOR POLICY, and the two counts differ by one
 * on purpose. `MAX_CHAIN_DEPTH` counts LINKS and this counts STEPS, so the
 * walk can generate one node more than `resolveChain` would accept. That is
 * the deliberate direction, because a walk that stopped SHORT is the harmful
 * one: it would reach no parentless row, produce no head, and withhold a frame
 * from the very Account that owns it. Depth enforcement belongs to
 * `resolveChain` at authentication; this cap only guarantees the recursion
 * ends, and it ends on a cycle too — at the cap, with no parentless row, hence
 * no head, hence no frame.
 *
 * WHAT THIS DOES NOT CLAIM. An earlier version of this comment argued the
 * extra step was unreachable because a chain too deep to resolve "writes no
 * events and has no group here". Review `5b4b197c` (MINOR) showed that is
 * false: rows and frames written BEFORE an ancestor was re-parented survive,
 * and 096 does not revalidate descendants — so an over-depth Connector can
 * indeed have historical groups. The bound is still safe, but for the reason
 * the narrowing gives rather than the reason that comment gave: an
 * Account-scoped reader only ever has a group here for rows whose stored
 * `account_id` is its own, and it is shown the frame only when the walk's head
 * is ALSO its own. A Connector that has moved therefore shows its frame to
 * neither the Account it left nor, through this arm, any Account but its
 * current head. Root is estate-wide by design. The max-plus-one state is
 * untested, and this comment does not pretend otherwise.
 */
const CONNECTOR_CHAIN_HEAD = `
         chain AS (
           SELECT g.connector_id                     AS connector_id,
                  cp.id                              AS node_id,
                  cp.parent_principal_id             AS parent_principal_id,
                  0                                  AS depth
             FROM (SELECT DISTINCT connector_id FROM grouped) g
             JOIN principals cp ON cp.id = g.connector_id
            UNION ALL
           SELECT c.connector_id, up.id, up.parent_principal_id, c.depth + 1
             FROM chain c
             JOIN principals up ON up.id = c.parent_principal_id
            WHERE c.depth < ${MAX_CHAIN_DEPTH}
         ),
         connector_head AS (
           SELECT connector_id, node_id AS head_principal_id
             FROM chain
            WHERE parent_principal_id IS NULL
         )`;

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function iso(value: unknown): string {
  return isoOrNull(value) ?? new Date(0).toISOString();
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// ──────────────────────────────── the service ────────────────────────────────

const SERIES_DAY_MS = 86_400_000;
const SERIES_HOUR_MS = 3_600_000;
const SERIES_MAX_DAYS = 3_650;
const SERIES_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The series dimension over a rollup alias. `account` is the owning Account;
 * `group` is the Account's HOME group (design v0.2 section 3: the partition,
 * so a stack adds up to the total), NULL when it has none.
 */
function seriesDimSql(by: TelemetrySeriesBy, alias: string): string {
  const p = alias ? `${alias}.` : '';
  switch (by) {
    case 'harness': return `${p}source_product`;
    case 'connector': return `${p}connector_id::text`;
    case 'provider': return `${p}model_provider`;
    case 'model': return `${p}model_resolved`;
    case 'account': return `${p}account_id::text`;
    case 'group':
      return `(SELECT hg.group_id::text FROM account_home_groups hg WHERE hg.account_principal_id = ${p}account_id)`;
    default: throw new TelemetryInvalidSeriesParameterError(`Invalid series dimension: ${String(by)}`);
  }
}

function seriesUtcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function seriesAddUtcDays(utcMidnight: Date, days: number): Date {
  return new Date(utcMidnight.getTime() + days * SERIES_DAY_MS);
}

function seriesFormatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function seriesParseUtcDate(yyyyMmDd: string): Date {
  return new Date(`${yyyyMmDd}T00:00:00.000Z`);
}

function seriesDateText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : seriesFormatUtcDate(value);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
  return m ? m[1] : null;
}

function seriesTruncHourUtc(date: Date): Date {
  return new Date(Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), 0, 0, 0,
  ));
}

function seriesBin6hUtc(date: Date): Date {
  const hh6 = Math.floor(date.getUTCHours() / 6) * 6;
  return new Date(Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hh6, 0, 0, 0,
  ));
}

function seriesMondayUtc(date: Date): Date {
  const day = seriesUtcDayStart(date);
  const dow = (day.getUTCDay() + 6) % 7;
  return seriesAddUtcDays(day, -dow);
}

function seriesMonthStartUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function seriesNextMonthUtc(monthStart: Date): Date {
  return new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
}

function buildMonthSpanGrid(fromDay: Date, todayDay: Date): { buckets: string[]; spans: Array<{ bucket: string; startDay: Date; endDay: Date }> } {
  const firstMonth = seriesMonthStartUtc(fromDay);
  const lastMonth = seriesMonthStartUtc(todayDay);
  const toDay = seriesAddUtcDays(todayDay, 1);
  const buckets: string[] = [];
  const spans: Array<{ bucket: string; startDay: Date; endDay: Date }> = [];
  let cursor = firstMonth;
  while (cursor.getTime() <= lastMonth.getTime()) {
    const next = seriesNextMonthUtc(cursor);
    const bucket = seriesFormatUtcDate(cursor);
    const spanStart = cursor.getTime() < fromDay.getTime() ? fromDay : cursor;
    const spanEnd = next.getTime() > toDay.getTime() ? toDay : next;
    buckets.push(bucket);
    spans.push({ bucket, startDay: spanStart, endDay: spanEnd });
    cursor = next;
  }
  return { buckets, spans };
}

export class TelemetryProjectionService {
  private optionalUsageInFlight = 0;
  private optionalUsageAcquiring = 0;

  constructor(private readonly pool: Pool = defaultPool) {}

  /**
   * The presence projection: one row per telemetry source, with the SHIPPED
   * chip state.
   *
   * `scope` is the FIRST parameter and has no default. That is the point: this
   * service cannot be asked for an unnarrowed read, because there is no call
   * shape that omits the narrowing.
   */
  async presence(
    scope: TelemetryReadScope,
    options: TelemetryProjectionOptions = {},
  ): Promise<TelemetryPresenceRow[]> {
    const mode = await resolvePoolRollupMode(this.pool);
    if (mode === 'on') return this.presenceRollup(scope, options);
    if (mode === 'shadow') {
      const [legacy, rolled] = await Promise.all([
        this.presenceLegacy(scope, options),
        this.presenceRollup(scope, options).catch((err) => {
          logCaughtFailure('[TelemetryProjectionService] shadow presence failed:', err);
          return null;
        }),
      ]);
      if (rolled && JSON.stringify(legacy) !== JSON.stringify(rolled)) {
        console.warn('[TelemetryProjectionService] shadow presence parity mismatch');
      }
      return legacy;
    }
    return this.presenceLegacy(scope, options);
  }

  /** Read retained evidence only for keys admitted by the existing presence or paged session read. */
  async reportedUsage(
    scope: TelemetryReadScope,
    keys: readonly TelemetryUsageKey[],
    windowStart: Date | string | null,
  ): Promise<Map<string, TelemetryReportedUsage> | null> {
    if (keys.length === 0) return new Map();
    const params: unknown[] = [
      JSON.stringify(keys.map((key) => ({
        connector_id: key.connectorId, source_product: key.sourceProduct, session_ref: key.sessionRef ?? null,
      }))),
      windowStart,
    ];
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    params.push(...narrowing.params);
    const sourcesOnly = keys.every((key) => key.sessionRef === undefined);
    // A nullable predicate makes PostgreSQL scan the entire source for each
    // session. Keep the fallback for mixed lookups that need pair semantics.
    const sessionMatch = keys.every(({ sessionRef }) => typeof sessionRef === 'string' && sessionRef.length > 0)
      ? 'e.session_ref = k.session_ref'
      : '(k.session_ref IS NULL OR e.session_ref = k.session_ref)';
    const sql = sourcesOnly
      ? `WITH keys AS (
           SELECT DISTINCT connector_id, source_product
             FROM jsonb_to_recordset($1::jsonb) AS k(connector_id uuid, source_product text)
         )
         SELECT k.connector_id, k.source_product, NULL::text AS session_ref, u.*
           FROM keys k
           CROSS JOIN LATERAL (
             SELECT ${REPORTED_USAGE_AGGREGATES}
               FROM (
                 SELECT ${SOURCE_USAGE_VALUES}
                   FROM (
                     SELECT e.event_kind, e.payload
                     ${envelopeRead(narrowing, windowStart === null ? '$2::timestamptz IS NULL' : 'e.observed_at >= $2::timestamptz',
    'e.connector_id = k.connector_id', 'e.source_product = k.source_product')}
                   ) e
                   LEFT JOIN LATERAL jsonb_to_record(CASE WHEN jsonb_typeof(e.payload) = 'object' THEN e.payload END)
                     AS body(usage jsonb, model jsonb, source jsonb, timing jsonb) ON TRUE
                  OFFSET 0
               ) measurements
           ) u`
      : `SELECT k.connector_id, k.source_product, k.session_ref, u.*
         FROM jsonb_to_recordset($1::jsonb) AS k(connector_id uuid, source_product text, session_ref text)
         CROSS JOIN LATERAL (
           WITH measurements AS MATERIALIZED (
             SELECT ${REPORTED_USAGE_VALUES}
             ${envelopeRead(narrowing, '($2::timestamptz IS NULL OR e.observed_at >= $2)', 'e.connector_id = k.connector_id',
    'e.source_product = k.source_product', sessionMatch)}
           )
           SELECT ${REPORTED_USAGE_AGGREGATES} FROM measurements
         ) u`;
    const usage = await this.withReportedUsageBudget((client) => client.query(sql, params));
    if (!usage) return null;
    return new Map(usage.rows.map((row) => [
      telemetryUsageKeyString({
        connectorId: String(row.connector_id),
        sourceProduct: String(row.source_product),
        sessionRef: text(row.session_ref) ?? undefined,
      }),
      reportedUsageOf(row),
    ]));
  }

  /** Exact half-open page boundary for one authorized source recovery window. */
  async reportedSourceUsagePage(
    scope: TelemetryReadScope,
    key: Omit<TelemetryUsageKey, 'sessionRef'>,
    windowStart: Date,
    anchor: string,
    before: string,
    signal?: AbortSignal,
  ): Promise<{ reportedUsage: TelemetryReportedUsage; nextBefore: string | null } | null> {
    const params: unknown[] = [key.connectorId, key.sourceProduct, windowStart, anchor, before];
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    params.push(...narrowing.params);
    const page = await this.withReportedUsageBudget((client) => client.query(
      `WITH eligible AS MATERIALIZED (
           SELECT e.observed_at, e.event_kind, e.payload
           ${envelopeRead(narrowing, 'e.connector_id = $1', 'e.source_product = $2',
    'e.observed_at >= $3', 'e.ingested_at <= $4', 'e.observed_at <= $5')}
            ORDER BY e.observed_at DESC, e.event_id DESC
            LIMIT ${SOURCE_USAGE_PAGE_ROWS + 1}
         ), boundary AS (
           SELECT CASE WHEN COUNT(*) > ${SOURCE_USAGE_PAGE_ROWS} THEN MIN(observed_at) END AS next_at
             FROM eligible
         )
         SELECT u.*, to_char(b.next_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_before
           FROM boundary b
           CROSS JOIN LATERAL (
             SELECT ${REPORTED_USAGE_AGGREGATES}
               FROM (
                 SELECT ${SOURCE_USAGE_VALUES}
                   FROM eligible e
                   LEFT JOIN LATERAL jsonb_to_record(CASE WHEN jsonb_typeof(e.payload) = 'object' THEN e.payload END)
                     AS body(usage jsonb, model jsonb, source jsonb, timing jsonb) ON TRUE
                  WHERE b.next_at IS NULL OR e.observed_at > b.next_at
                  OFFSET 0
               ) measurements
           ) u`,
      params,
    ), signal);
    const row = page?.rows[0];
    // An empty scope, a shed read or a full page sharing one timestamp cannot
    // establish a usable prefix. No result from any of them is labeled complete.
    if (!row || num(row.observed_events) === 0) return null;
    return { reportedUsage: reportedUsageOf(row), nextBefore: text(row.next_before) };
  }

  private async withReportedUsageBudget<T>(work: (client: PoolClient) => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    // Use a spare connection, including room to open one in a cold pool.
    // Yield to queued foreground reads, and bound new acquisitions too.
    if (signal?.aborted || typeof this.pool.connect !== 'function' || this.pool.waitingCount > 0) return null;
    const poolLimit = this.pool.options?.max ?? 0;
    const usageLimit = Math.max(1, Math.min(MAX_CONCURRENT_REPORTED_USAGE, Math.floor(poolLimit / 2)));
    const available = this.pool.idleCount + Math.max(0, poolLimit - this.pool.totalCount);
    if (this.optionalUsageInFlight >= usageLimit || available <= this.optionalUsageAcquiring) return null;

    this.optionalUsageInFlight += 1;
    this.optionalUsageAcquiring += 1;
    let active: PoolClient | undefined;
    let expired = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let cancel: () => void = () => undefined;
    const read = async (): Promise<T | null> => {
      try {
        let client: PoolClient;
        try { client = await this.pool.connect(); } finally { this.optionalUsageAcquiring -= 1; }
        if (expired) {
          client.release();
          return null;
        }
        active = client;
        let discard = false;
        try {
          await client.query('BEGIN READ ONLY');
          if (expired) return null;
          await client.query(`SET LOCAL statement_timeout = '${REPORTED_USAGE_STATEMENT_MS}ms'; SET LOCAL jit = off`);
          if (expired) return null;
          const result = await work(client);
          if (expired) return null;
          await client.query('COMMIT');
          return result;
        } catch (error) {
          if (expired) return null;
          try { await client.query('ROLLBACK'); } catch { discard = true; }
          if ((error as { code?: string })?.code !== '57014') {
            logCaughtFailure('[TelemetryProjectionService] Optional usage read failed:', error);
          }
          return null;
        } finally {
          if (active === client) {
            active = undefined;
            client.release(discard);
          }
        }
      } catch (error) {
        if (!expired) logCaughtFailure('[TelemetryProjectionService] Optional usage acquisition failed:', error);
        return null;
      } finally {
        this.optionalUsageInFlight -= 1;
      }
    };

    const timeout = new Promise<null>((resolve) => {
      cancel = () => {
        expired = true;
        // A stalled socket must not later return an open transaction to the pool.
        const client = active;
        active = undefined;
        if (client) client.release(true);
        resolve(null);
      };
      deadline = setTimeout(cancel, REPORTED_USAGE_DEADLINE_MS);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    try {
      return await Promise.race([read(), timeout]);
    } finally {
      signal?.removeEventListener('abort', cancel);
      clearTimeout(deadline);
    }
  }

  private async presenceLegacy(
    scope: TelemetryReadScope,
    options: TelemetryProjectionOptions = {},
  ): Promise<TelemetryPresenceRow[]> {
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const limit = clampBound(options.limit, TELEMETRY_PROJECTION_DEFAULT_ROWS, TELEMETRY_PROJECTION_MAX_ROWS);
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);

    const params: unknown[] = [windowStart];
    const scopeParam = params.length + 1;
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', scopeParam);
    params.push(...narrowing.params);
    const frameOwner = renderTelemetryScopeSql(scope, 'connector_head.head_principal_id', scopeParam);
    params.push(limit);
    const limitParam = `$${params.length}`;

    const result = await this.pool.query(
      `WITH RECURSIVE grouped AS (
         SELECT e.connector_id,
                e.source_product,
                MAX(e.observed_at)                                        AS last_seen_at,
                MIN(e.observed_at)                                        AS first_seen_at,
                COUNT(*)                                                  AS event_count,
                COUNT(DISTINCT e.session_ref)
                  FILTER (WHERE e.session_ref IS NOT NULL)                AS session_count,
                COUNT(*) FILTER (WHERE e.event_kind = 'error')            AS error_count
           ${envelopeRead(narrowing, 'e.observed_at >= $1')}
          GROUP BY e.connector_id, e.source_product
          ORDER BY MAX(e.observed_at) DESC
          LIMIT ${limitParam}
       ),${CONNECTOR_CHAIN_HEAD}
       SELECT g.*,
              latest.account_id                          AS account_id,
              p.handle                                   AS connector_handle,
              p.display_name                             AS connector_display_name,
              p.status                                   AS connector_principal_status,
              svc.status                                 AS connector_service_status,
              svc.retired_at                             AS connector_retired_at,
              p.device_name                              AS manual_device_name,
              p.share_os_hostname                        AS share_os_hostname,
              latest.phase                               AS last_phase,
              latest.adapter                             AS adapter,
              latest.adapter_version                     AS adapter_version,
              latest.mechanism                           AS mechanism,
              latest.support_level                       AS support_level,
              latest.last_verified                       AS last_verified,
              latest.policy_tier                         AS policy_tier,
              latest.schema_version                      AS schema_version,
              COALESCE(fr.device_name, dev.device_name)  AS reported_device_name,
              dev.reported_hostnames                     AS reported_hostnames,
              dev.reported_hostname_events               AS reported_hostname_events,
              dev.latest_client_upgrade_at               AS latest_client_upgrade_at,
              dev.single_confirmed_device                AS single_confirmed_device,
              fr.kind                                    AS frame_kind,
              fr.status                                  AS frame_status,
              fr.received_at                             AS frame_received_at
         FROM grouped g
         LEFT JOIN principals p ON p.id = g.connector_id
         LEFT JOIN LATERAL (
           SELECT s.status, s.retired_at
             FROM services s
            WHERE s.principal_id = g.connector_id
            ORDER BY s.updated_at DESC NULLS LAST
            LIMIT 1
         ) svc ON TRUE
         LEFT JOIN connector_head ON connector_head.connector_id = g.connector_id
         LEFT JOIN LATERAL (
           SELECT e.account_id                                 AS account_id,
                  e.payload->>'phase'                          AS phase,
                  e.payload->'source'->>'adapter'              AS adapter,
                  e.payload->'source'->>'adapter_version'      AS adapter_version,
                  e.payload->'source'->>'mechanism'            AS mechanism,
                  e.payload->'source'->>'support_level'        AS support_level,
                  e.payload->'source'->>'last_verified'        AS last_verified,
                  e.policy_tier                                AS policy_tier,
                  e.schema_version                             AS schema_version
             ${envelopeRead(narrowing, 'e.connector_id = g.connector_id', 'e.source_product = g.source_product')}
            ORDER BY e.observed_at DESC, e.event_id DESC
            LIMIT 1
         ) latest ON TRUE
         LEFT JOIN LATERAL (
           SELECT f.kind,
                  f.status,
                  f.received_at,
                  COALESCE(NULLIF(BTRIM(f.payload->>'device'), ''), NULLIF(BTRIM(f.payload->>'hostname'), '')) AS device_name
             FROM telemetry_frames f
            WHERE f.principal_id = g.connector_id
            ORDER BY f.received_at DESC, f.id DESC
            LIMIT 1
         ) fr ON ${frameOwner.sql}
         ${this.deviceLookupLateralSql(frameOwner.sql)}
        ORDER BY g.last_seen_at DESC`,
      params,
    );
    return this.mapPresenceRows(result.rows, now.getTime());
  }

  private async presenceRollup(
    scope: TelemetryReadScope,
    options: TelemetryProjectionOptions = {},
  ): Promise<TelemetryPresenceRow[]> {
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const limit = clampBound(options.limit, TELEMETRY_PROJECTION_DEFAULT_ROWS, TELEMETRY_PROJECTION_MAX_ROWS);
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
    const ceilHour = ceilUtcHour(windowStart);

    const params: unknown[] = [windowStart, ceilHour];
    const scopeParam = params.length + 1;
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', scopeParam);
    const usageNarrowing = renderTelemetryScopeSql(scope, 'u.account_id', scopeParam);
    const bucketNarrowing = renderTelemetryScopeSql(scope, 'b.account_id', scopeParam);
    params.push(...narrowing.params);
    const frameOwner = renderTelemetryScopeSql(scope, 'connector_head.head_principal_id', scopeParam);
    params.push(limit);
    const limitParam = `$${params.length}`;

    const result = await this.pool.query(
      `WITH RECURSIVE usage_agg AS (
         SELECT connector_id,
                source_product,
                MAX(last_seen_at)   AS last_seen_at,
                MIN(first_seen_at)  AS first_seen_at,
                SUM(events)::bigint AS event_count,
                SUM(errors)::bigint AS error_count
           FROM (
             SELECT u.connector_id, u.source_product, u.last_seen_at, u.first_seen_at, u.events, u.errors
               FROM telemetry_usage_rollups_hourly u
              WHERE u.bucket_hour >= $2
                AND ${usageNarrowing.sql}
             UNION ALL
             SELECT e.connector_id,
                    e.source_product,
                    MAX(e.observed_at) AS last_seen_at,
                    MIN(e.observed_at) AS first_seen_at,
                    COUNT(*)::bigint AS events,
                    COUNT(*) FILTER (WHERE e.event_kind = 'error')::bigint AS errors
               ${envelopeRead(narrowing, 'e.observed_at >= $1', 'e.observed_at < $2')}
              GROUP BY e.connector_id, e.source_product
           ) s
          GROUP BY connector_id, source_product
          ORDER BY MAX(last_seen_at) DESC
          LIMIT ${limitParam}
       ),
       session_counts AS (
         SELECT connector_id, source_product, COUNT(*)::bigint AS session_count
           FROM (
             SELECT DISTINCT b.connector_id, b.source_product, b.session_ref
               FROM telemetry_session_account_hourly_buckets b
               JOIN usage_agg ua
                 ON ua.connector_id = b.connector_id
                AND ua.source_product = b.source_product
              WHERE b.bucket_hour >= $2
                AND ${bucketNarrowing.sql}
             UNION
             SELECT DISTINCT e.connector_id, e.source_product, e.session_ref
               ${envelopeRead(
                 narrowing,
                 'e.observed_at >= $1',
                 'e.observed_at < $2',
                 'e.session_ref IS NOT NULL',
                 'EXISTS (SELECT 1 FROM usage_agg ua WHERE ua.connector_id = e.connector_id AND ua.source_product = e.source_product)',
               )}
           ) ss
          GROUP BY connector_id, source_product
       ),
       grouped AS (
         SELECT ua.connector_id,
                ua.source_product,
                ua.last_seen_at,
                ua.first_seen_at,
                ua.event_count,
                COALESCE(sc.session_count, 0)::bigint AS session_count,
                ua.error_count
           FROM usage_agg ua
           LEFT JOIN session_counts sc
             ON sc.connector_id = ua.connector_id
            AND sc.source_product = ua.source_product
       ),${CONNECTOR_CHAIN_HEAD}
       SELECT g.*,
              latest.account_id                          AS account_id,
              p.handle                                   AS connector_handle,
              p.display_name                             AS connector_display_name,
              p.status                                   AS connector_principal_status,
              svc.status                                 AS connector_service_status,
              svc.retired_at                             AS connector_retired_at,
              p.device_name                              AS manual_device_name,
              p.share_os_hostname                        AS share_os_hostname,
              latest.phase                               AS last_phase,
              latest.adapter                             AS adapter,
              latest.adapter_version                     AS adapter_version,
              latest.mechanism                           AS mechanism,
              latest.support_level                       AS support_level,
              latest.last_verified                       AS last_verified,
              latest.policy_tier                         AS policy_tier,
              latest.schema_version                      AS schema_version,
              COALESCE(fr.device_name, dev.device_name)  AS reported_device_name,
              dev.reported_hostnames                     AS reported_hostnames,
              dev.reported_hostname_events               AS reported_hostname_events,
              dev.latest_client_upgrade_at               AS latest_client_upgrade_at,
              dev.single_confirmed_device                AS single_confirmed_device,
              fr.kind                                    AS frame_kind,
              fr.status                                  AS frame_status,
              fr.received_at                             AS frame_received_at
         FROM grouped g
         LEFT JOIN principals p ON p.id = g.connector_id
         LEFT JOIN LATERAL (
           SELECT s.status, s.retired_at
             FROM services s
            WHERE s.principal_id = g.connector_id
            ORDER BY s.updated_at DESC NULLS LAST
            LIMIT 1
         ) svc ON TRUE
         LEFT JOIN connector_head ON connector_head.connector_id = g.connector_id
         LEFT JOIN LATERAL (
           SELECT e.account_id                                 AS account_id,
                  e.payload->>'phase'                          AS phase,
                  e.payload->'source'->>'adapter'              AS adapter,
                  e.payload->'source'->>'adapter_version'      AS adapter_version,
                  e.payload->'source'->>'mechanism'            AS mechanism,
                  e.payload->'source'->>'support_level'        AS support_level,
                  e.payload->'source'->>'last_verified'        AS last_verified,
                  e.policy_tier                                AS policy_tier,
                  e.schema_version                             AS schema_version
             ${envelopeRead(narrowing, 'e.connector_id = g.connector_id', 'e.source_product = g.source_product')}
            ORDER BY e.observed_at DESC, e.event_id DESC
            LIMIT 1
         ) latest ON TRUE
         LEFT JOIN LATERAL (
           SELECT f.kind,
                  f.status,
                  f.received_at,
                  COALESCE(NULLIF(BTRIM(f.payload->>'device'), ''), NULLIF(BTRIM(f.payload->>'hostname'), '')) AS device_name
             FROM telemetry_frames f
            WHERE f.principal_id = g.connector_id
            ORDER BY f.received_at DESC, f.id DESC
            LIMIT 1
         ) fr ON ${frameOwner.sql}
         ${this.deviceLookupLateralSql(frameOwner.sql)}
        ORDER BY g.last_seen_at DESC`,
      params,
    );
    return this.mapPresenceRows(result.rows, now.getTime());
  }

  private deviceLookupLateralSql(ownerSql: string): string {
    return `LEFT JOIN LATERAL (
           SELECT COALESCE(
             (SELECT COALESCE(NULLIF(BTRIM(r.claim_device_name), ''), NULLIF(BTRIM(r.used_by_device), ''))
                FROM connector_pairing_reservations r
               WHERE r.connector_principal_id = g.connector_id
                 AND r.state IN ('used', 'approved', 'awaiting_approval')
               ORDER BY COALESCE(r.used_at, r.approved_at, r.claimed_at, r.created_at) DESC
               LIMIT 1),
             (SELECT NULLIF(BTRIM(pc.metadata->>'pairedDevice'), '')
                FROM principal_credentials pc
               WHERE pc.principal_id = g.connector_id
                 AND pc.revoked_at IS NULL
                 AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
                 AND pc.metadata ? 'pairedDevice'
               ORDER BY pc.created_at DESC
               LIMIT 1),
             (SELECT NULLIF(BTRIM(
                       cc.platform || CASE WHEN cc.architecture IS NOT NULL AND cc.architecture <> '' THEN ' (' || cc.architecture || ')' ELSE '' END
                     ), '')
                FROM connector_client_components cc
               WHERE cc.connector_principal_id = g.connector_id
               ORDER BY cc.reported_at DESC
               LIMIT 1)
           ) AS device_name,
           ARRAY(
             SELECT DISTINCT h.hostname
               FROM (
                 SELECT COALESCE(NULLIF(BTRIM(f.payload->>'device'), ''), NULLIF(BTRIM(f.payload->>'hostname'), '')) AS hostname
                   FROM telemetry_frames f
                  WHERE f.principal_id = g.connector_id
                    AND f.received_at >= NOW() - INTERVAL '30 days'
                 UNION ALL
                 SELECT COALESCE(NULLIF(BTRIM(r.claim_device_name), ''), NULLIF(BTRIM(r.used_by_device), '')) AS hostname
                   FROM connector_pairing_reservations r
                  WHERE r.connector_principal_id = g.connector_id
                    AND r.state IN ('used', 'approved', 'awaiting_approval')
                    AND COALESCE(r.used_at, r.approved_at, r.claimed_at, r.created_at) >= NOW() - INTERVAL '30 days'
                 UNION ALL
                 SELECT NULLIF(BTRIM(pc.metadata->>'pairedDevice'), '') AS hostname
                   FROM principal_credentials pc
                  WHERE pc.principal_id = g.connector_id
                    AND pc.revoked_at IS NULL
                    AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
                    AND pc.metadata ? 'pairedDevice'
                    AND pc.created_at >= NOW() - INTERVAL '30 days'
               ) h
              WHERE h.hostname IS NOT NULL
                AND LOWER(h.hostname) NOT IN ('unknown', 'unknown device')
              LIMIT 10
           ) AS reported_hostnames,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('hostname', h.hostname, 'observedAt', h.observed_at) ORDER BY h.observed_at DESC)
               FROM (
                 SELECT COALESCE(NULLIF(BTRIM(f.payload->>'device'), ''), NULLIF(BTRIM(f.payload->>'hostname'), '')) AS hostname,
                        f.received_at AS observed_at
                   FROM telemetry_frames f
                  WHERE f.principal_id = g.connector_id
                    AND f.received_at >= NOW() - INTERVAL '30 days'
                 UNION ALL
                 SELECT COALESCE(NULLIF(BTRIM(r.claim_device_name), ''), NULLIF(BTRIM(r.used_by_device), '')) AS hostname,
                        COALESCE(r.used_at, r.approved_at, r.claimed_at, r.created_at) AS observed_at
                   FROM connector_pairing_reservations r
                  WHERE r.connector_principal_id = g.connector_id
                    AND r.state IN ('used', 'approved', 'awaiting_approval')
                    AND COALESCE(r.used_at, r.approved_at, r.claimed_at, r.created_at) >= NOW() - INTERVAL '30 days'
                 UNION ALL
                 SELECT NULLIF(BTRIM(pc.metadata->>'pairedDevice'), '') AS hostname,
                        pc.created_at AS observed_at
                   FROM principal_credentials pc
                  WHERE pc.principal_id = g.connector_id
                    AND pc.revoked_at IS NULL
                    AND (pc.expires_at IS NULL OR pc.expires_at > NOW())
                    AND pc.metadata ? 'pairedDevice'
                    AND pc.created_at >= NOW() - INTERVAL '30 days'
               ) h
              WHERE h.hostname IS NOT NULL
                AND LOWER(h.hostname) NOT IN ('unknown', 'unknown device')
           ), '[]'::jsonb) AS reported_hostname_events,
           (
             SELECT MIN(ccc.reported_at)
               FROM connector_client_components ccc
              WHERE ccc.connector_principal_id = g.connector_id
                AND ccc.installed_version = (
                  SELECT ccc2.installed_version
                    FROM connector_client_components ccc2
                   WHERE ccc2.connector_principal_id = g.connector_id
                   ORDER BY ccc2.reported_at DESC
                   LIMIT 1
                )
           ) AS latest_client_upgrade_at,
           EXISTS (
             SELECT 1
               FROM connector_device_bindings cdb
               JOIN connector_devices cd ON cd.id = cdb.device_id
              WHERE cdb.connector_principal_id = g.connector_id
                AND cdb.binding_state = 'confirmed'
                AND cdb.revoked_at IS NULL
                AND cd.device_fingerprint_sha256 IS NOT NULL
           ) AS single_confirmed_device
         ) dev ON ${ownerSql}`;
  }

  private mapPresenceRows(rows: Record<string, unknown>[], nowMs: number): TelemetryPresenceRow[] {
    return rows.map((row) => {
      const lastSeenAt = iso(row.last_seen_at);
      const state = derivePresenceState(nowMs, new Date(lastSeenAt).getTime(), text(row.last_phase));
      const rawFrameAt = isoOrNull(row.frame_received_at);
      const frameReceivedAt = rawFrameAt !== null && state !== 'active'
        && !(new Date(lastSeenAt).getTime() > new Date(rawFrameAt).getTime() + TELEMETRY_STALE_MS)
        ? rawFrameAt : null;
      return {
        connectorId: String(row.connector_id),
        connectorHandle: text(row.connector_handle),
        connectorDisplayName: text(row.connector_display_name),
        connectorRetired: text(row.connector_service_status) === 'retired'
          || isoOrNull(row.connector_retired_at) !== null
          || text(row.connector_principal_status) === 'retired',
        device: (() => {
          const manual = sanitizeReportedHostname(text(row.manual_device_name));
          if (manual) return manual;
          const share = row.share_os_hostname === undefined || row.share_os_hostname === null ? true : Boolean(row.share_os_hostname);
          if (!share) return null;
          const rep = sanitizeReportedHostname(text(row.reported_device_name));
          return rep && rep.toLowerCase() !== 'unknown' && rep.toLowerCase() !== 'unknown device' ? rep : null;
        })(),
        ...(() => {
          const manual = sanitizeReportedHostname(text(row.manual_device_name));
          const share = row.share_os_hostname === undefined || row.share_os_hostname === null ? true : Boolean(row.share_os_hostname);
          const rawEvents: ReportedHostnameObservation[] = Array.isArray(row.reported_hostname_events) && row.reported_hostname_events.length > 0
            ? row.reported_hostname_events.map((ev: any) => {
                const ms = ev?.observedAt ? Date.parse(String(ev.observedAt)) : NaN;
                return { hostname: ev?.hostname, observedAtMs: Number.isFinite(ms) ? ms : null };
              })
            : (Array.isArray(row.reported_hostnames)
                ? row.reported_hostnames.map((v) => ({ hostname: v, observedAtMs: null }))
                : []);
          const rawUpgradeMs = row.latest_client_upgrade_at ? Date.parse(String(row.latest_client_upgrade_at)) : NaN;
          const deduped = resolveDistinctReportedHostnames(rawEvents, {
            latestClientUpgradeAtMs: Number.isFinite(rawUpgradeMs) ? rawUpgradeMs : null,
            singleConfirmedDevice: Boolean(row.single_confirmed_device),
          });
          const rep = sanitizeReportedHostname(text(row.reported_device_name));
          const hasReported = share && Boolean(rep && rep.toLowerCase() !== 'unknown' && rep.toLowerCase() !== 'unknown device');
          const deviceSource: 'manual' | 'reported' | null = manual ? 'manual' : (hasReported ? 'reported' : null);
          const visibleList = share ? deduped : [];
          return {
            deviceSource,
            multipleHostnames: share && deduped.length > 1,
            reportedHostnames: visibleList,
          };
        })(),
        accountId: String(row.account_id),
        sourceProduct: String(row.source_product),
        adapter: text(row.adapter),
        adapterVersion: text(row.adapter_version),
        mechanism: text(row.mechanism),
        supportLevel: text(row.support_level),
        lastVerified: text(row.last_verified),
        policyTier: numOrNull(row.policy_tier),
        schemaVersion: text(row.schema_version),
        lastSeenAt,
        firstSeenAt: iso(row.first_seen_at),
        lastPhase: text(row.last_phase),
        eventCount: num(row.event_count),
        sessionCount: num(row.session_count),
        errorCount: num(row.error_count),
        state,
        basis: 'envelope' as const,
        connectorFrame: frameReceivedAt === null ? null : {
          state: derivePresenceState(
            nowMs,
            new Date(frameReceivedAt).getTime(),
            row.frame_kind === 'status' && row.frame_status === 'idle' ? 'waiting' : null,
          ),
          receivedAt: frameReceivedAt,
          kind: String(row.frame_kind),
        },
      };
    });
  }

  /**
   * Active session counts per `(connector_id, source_product)` within
   * `TELEMETRY_STALE_MS`.
   *
   * Sessions whose newest envelope within the staleness window is an OTLP/turn
   * event (`model_call`, `tool_call`, `turn`, `agent_step`) with `phase:
   * 'completed'` stay counted as active; only an explicit `event_kind =
   * 'session'` terminal phase (`completed`, `failed`, `cancelled`) marks the
   * session closed before `TELEMETRY_STALE_MS` elapses.
   */
  async activeSessionCounts(
    scope: TelemetryReadScope,
    options: { now?: Date } = {},
  ): Promise<Map<string, number>> {
    const now = options.now ?? new Date();
    const activeCutoff = new Date(now.getTime() - TELEMETRY_STALE_MS);
    const params: unknown[] = [activeCutoff];
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    params.push(...narrowing.params);
    const terminalList = [...TERMINAL_PHASES].map((phase) => `'${phase}'`).join(', ');
    const result = await this.pool.query(
      `WITH latest_per_session AS (
         SELECT DISTINCT ON (e.connector_id, e.source_product, e.session_ref)
                e.connector_id,
                e.source_product,
                e.event_kind,
                e.payload->>'phase' AS last_phase
           ${envelopeRead(narrowing, 'e.session_ref IS NOT NULL', 'e.observed_at >= $1')}
          ORDER BY e.connector_id, e.source_product, e.session_ref, e.observed_at DESC, e.event_id DESC
       )
       SELECT connector_id,
              source_product,
              COUNT(*)::bigint AS active_count
         FROM latest_per_session
        WHERE NOT (event_kind = 'session' AND last_phase IN (${terminalList}))
        GROUP BY connector_id, source_product`,
      params,
    );
    const counts = new Map<string, number>();
    for (const row of result.rows) {
      if (!row.connector_id || !row.source_product) continue;
      counts.set(`${String(row.connector_id)}:${String(row.source_product)}`, num(row.active_count));
    }
    return counts;
  }

  /**
   * The Sessions list: one row per session triple, Tier-0 metadata only, one
   * page at a time.
   *
   * SHORT SESSIONS ARE HIDDEN HERE, BEFORE THE LIMIT (card `0ac41d40`). The
   * `page` CTE drops them ahead of its ORDER BY, LIMIT and OFFSET, so a page
   * is always the newest SHOWN rows rather than whatever survived a filter
   * applied after the cut. `tally` counts the UNLIMITED classified set in
   * the same statement, so `hiddenCount` and `total` describe exactly the
   * set the page was cut from. `includeShort` lists them too.
   *
   * The reporter and product filters are two more predicates on the ONE
   * grouping read, after the caller's narrowing: a filter naming another
   * Account's Connector reads nothing and answers exactly as one naming no
   * Connector at all.
   */
  async sessions(
    scope: TelemetryReadScope,
    options: TelemetrySessionListOptions = {},
  ): Promise<TelemetrySessionPage> {
    const mode = await resolvePoolRollupMode(this.pool);
    if (mode === 'on') return this.sessionsRollup(scope, options);
    if (mode === 'shadow') {
      const [legacy, rolled] = await Promise.all([
        this.sessionsLegacy(scope, options),
        this.sessionsRollup(scope, options).catch((err) => {
          logCaughtFailure('[TelemetryProjectionService] shadow sessions failed:', err);
          return null;
        }),
      ]);
      if (rolled && JSON.stringify(legacy) !== JSON.stringify(rolled)) {
        console.warn('[TelemetryProjectionService] shadow sessions parity mismatch');
      }
      return legacy;
    }
    return this.sessionsLegacy(scope, options);
  }

  private async sessionsLegacy(
    scope: TelemetryReadScope,
    options: TelemetrySessionListOptions = {},
  ): Promise<TelemetrySessionPage> {
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const limit = clampBound(options.limit, TELEMETRY_PROJECTION_DEFAULT_ROWS, TELEMETRY_PROJECTION_MAX_ROWS);
    const cursor = options.cursor ?? null;
    const offset = cursor ? 0 : sessionPageOffset(options.offset);
    const includeShort = options.includeShort === true;
    const includeTotals = options.includeTotals ?? (!cursor && offset === 0);
    const activeOnly = options.activeOnly === true;
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);

    const params: unknown[] = [windowStart];
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    params.push(...narrowing.params);
    const filters: string[] = [];
    for (const [column, value] of [
      ['e.connector_id', options.connectorId],
      ['e.source_product', options.sourceProduct],
    ] as const) {
      if (value) {
        params.push(value);
        filters.push(`${column} = $${params.length}`);
      }
    }
    params.push(includeShort);
    const includeParam = `$${params.length}::boolean`;
    params.push(limit);
    const limitParam = `$${params.length}`;
    const activeFilter = pushActiveOnlyParams(now, activeOnly, params);

    let cursorClause = '';
    let offsetParam = '';
    if (cursor) {
      params.push(new Date(cursor.lastSeenAt));
      const tsP = `$${params.length}::timestamptz`;
      params.push(cursor.connectorId);
      const connP = `$${params.length}::uuid`;
      params.push(cursor.sourceProduct);
      const prodP = `$${params.length}::text`;
      params.push(cursor.sessionRef);
      const refP = `$${params.length}::text`;
      cursorClause = `
            AND (
              c.last_seen_at < ${tsP}
              OR (c.last_seen_at = ${tsP} AND c.connector_id > ${connP})
              OR (c.last_seen_at = ${tsP} AND c.connector_id = ${connP} AND c.source_product COLLATE "C" > ${prodP} COLLATE "C")
              OR (c.last_seen_at = ${tsP} AND c.connector_id = ${connP} AND c.source_product COLLATE "C" = ${prodP} COLLATE "C" AND c.session_ref COLLATE "C" > ${refP} COLLATE "C")
            )`;
    } else {
      params.push(offset);
      offsetParam = `$${params.length}`;
    }

    const classifiedSql = classifiedSessionsSql(narrowing, filters, { includeEffortFlags: true });
    const latestLateral = (alias: string): string => `LEFT JOIN LATERAL (
           SELECT e.payload->>'phase' AS phase
             ${envelopeRead(narrowing,
    `e.session_ref = ${alias}.session_ref`,
    `e.connector_id = ${alias}.connector_id`,
    `e.source_product = ${alias}.source_product`)}
            ORDER BY e.observed_at DESC, e.event_id DESC
            LIMIT 1
         ) latest ON TRUE`;
    const modelsLateral = `LEFT JOIN LATERAL (
           SELECT COALESCE(ARRAY_AGG(d.model ORDER BY d.model COLLATE "C" ASC), '{}'::text[]) AS models
             FROM (
               SELECT m.model
                 FROM (
                   SELECT e.payload->'model'->>'resolved' AS model
                     ${envelopeRead(narrowing,
    'e.session_ref = g.session_ref',
    'e.connector_id = g.connector_id',
    'e.source_product = g.source_product',
    'e.observed_at >= $1',
    "e.payload->'model'->>'resolved' IS NOT NULL")}
                    ORDER BY e.observed_at DESC, e.event_id DESC
                    LIMIT ${TELEMETRY_TIMELINE_MAX_EVENTS}
                 ) m
                WHERE m.model IS NOT NULL AND m.model <> ''
                GROUP BY m.model
                ORDER BY m.model COLLATE "C" ASC
                LIMIT 64
             ) d
         ) models ON TRUE`;
    const pageLaterals = activeFilter ? modelsLateral : `${latestLateral('g')}\n         ${modelsLateral}`;
    const eligibleCte = activeFilter
      ? `,
       eligible AS (
         SELECT c.*, latest.phase AS last_phase
           FROM classified c
           ${latestLateral('c')}
          WHERE (${includeParam} OR NOT c.is_short)
            AND c.last_seen_at > ${activeFilter.cutoffParam}
            AND (latest.phase IS NULL OR NOT (latest.phase = ANY(${activeFilter.nonActiveParam})))
       )`
      : '';
    const pageSource = activeFilter ? 'eligible' : 'classified';
    const pageWhere = activeFilter
      ? (cursorClause ? `TRUE${cursorClause}` : 'TRUE')
      : (cursorClause ? `(${includeParam} OR NOT c.is_short)${cursorClause}` : `${includeParam} OR NOT c.is_short`);
    const lastPhaseSelect = activeFilter ? 'g.last_phase' : 'latest.phase   AS last_phase';

    const withTotalsBranch = includeTotals && !cursor;
    const result = await this.pool.query(
      withTotalsBranch
        ? `WITH ${classifiedSql}${eligibleCte},
       tally AS (
         -- Over the WHOLE classified set, uncut: what page 1 was cut from.
         SELECT COUNT(c.session_ref) FILTER (WHERE c.is_short)                  AS short_count,
                ${activeFilter ? '(SELECT COUNT(*) FROM eligible)' : `COUNT(c.session_ref) FILTER (WHERE ${includeParam} OR NOT c.is_short)`} AS listed_total
           FROM classified c
       ),
       page AS (
         SELECT c.*
           FROM ${pageSource} c
          WHERE ${activeFilter ? 'TRUE' : `${includeParam} OR NOT c.is_short`}
          ORDER BY ${sessionListOrder('c')}
          LIMIT ${limitParam}
         OFFSET ${offsetParam}
       )
       SELECT t.short_count,
              t.listed_total,
              g.*,
              p.handle       AS connector_handle,
              p.display_name AS connector_display_name,
              ${lastPhaseSelect},
              models.models  AS models
         FROM tally t
         -- ON TRUE, so an EMPTY page still returns one row carrying the counts.
         LEFT JOIN page g ON TRUE
         LEFT JOIN principals p ON p.id = g.connector_id
         ${pageLaterals}
        ORDER BY ${sessionListOrder('g')}`
        : `WITH ${classifiedSql}${eligibleCte},
       page AS (
         SELECT c.*
           FROM ${pageSource} c
          WHERE ${pageWhere}
          ORDER BY ${sessionListOrder('c')}
          LIMIT (${limitParam}::int + 1)${cursor ? '' : `\n         OFFSET ${offsetParam}`}
       )
       SELECT g.*,
              p.handle       AS connector_handle,
              p.display_name AS connector_display_name,
              ${lastPhaseSelect},
              models.models  AS models
         FROM page g
         LEFT JOIN principals p ON p.id = g.connector_id
         ${pageLaterals}
        ORDER BY ${sessionListOrder('g')}`,
      params,
    );

    const nowMs = now.getTime();
    const rawSessions = result.rows.filter((row) => row.session_ref !== null && row.session_ref !== undefined);
    if (withTotalsBranch) {
      const counts = result.rows[0] ?? {};
      const shortCount = num(counts.short_count);
      const total = num(counts.listed_total);
      const sessions = rawSessions.map((row) => this.toSessionRow(row, nowMs));
      const reached = offset + sessions.length;
      const hasMore = sessions.length > 0 && reached < total;
      return {
        sessions,
        hiddenCount: includeShort ? 0 : shortCount,
        shortCount,
        total,
        offset,
        limit,
        nextOffset: hasMore ? reached : null,
        nextCursor: hasMore ? encodeSessionCursor(sessions[sessions.length - 1]) : null,
        windowDays,
        windowStart: windowStart.toISOString(),
        includeShort,
        shortSession: { ...SHORT_SESSION_RULE },
      };
    }

    const hasMore = rawSessions.length > limit;
    const trimmed = hasMore ? rawSessions.slice(0, limit) : rawSessions;
    const sessions = trimmed.map((row) => this.toSessionRow(row, nowMs));
    return {
      sessions,
      hiddenCount: null,
      shortCount: null,
      total: null,
      offset,
      limit,
      nextOffset: cursor ? null : (hasMore ? offset + sessions.length : null),
      nextCursor: hasMore && sessions.length > 0 ? encodeSessionCursor(sessions[sessions.length - 1]) : null,
      windowDays,
      windowStart: windowStart.toISOString(),
      includeShort,
      shortSession: { ...SHORT_SESSION_RULE },
    };
  }

  private async sessionsRollup(
    scope: TelemetryReadScope,
    options: TelemetrySessionListOptions = {},
  ): Promise<TelemetrySessionPage> {
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const limit = clampBound(options.limit, TELEMETRY_PROJECTION_DEFAULT_ROWS, TELEMETRY_PROJECTION_MAX_ROWS);
    const cursor = options.cursor ?? null;
    const offset = cursor ? 0 : sessionPageOffset(options.offset);
    const includeShort = options.includeShort === true;
    const includeTotals = options.includeTotals ?? (!cursor && offset === 0);
    const activeOnly = options.activeOnly === true;
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
    const ceilHour = ceilUtcHour(windowStart);

    const params: unknown[] = [windowStart, ceilHour];
    const scopeParam = params.length + 1;
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', scopeParam);
    const bucketNarrowing = renderTelemetryScopeSql(scope, 'b.account_id', scopeParam);
    params.push(...narrowing.params);
    const eventFilters: string[] = [];
    const bucketFilters: string[] = [];
    for (const [colName, value] of [
      ['connector_id', options.connectorId],
      ['source_product', options.sourceProduct],
    ] as const) {
      if (value) {
        params.push(value);
        eventFilters.push(`e.${colName} = $${params.length}`);
        bucketFilters.push(`b.${colName} = $${params.length}`);
      }
    }
    params.push(includeShort);
    const includeParam = `$${params.length}::boolean`;
    params.push(limit);
    const limitParam = `$${params.length}`;
    const activeFilter = pushActiveOnlyParams(now, activeOnly, params);

    let cursorClause = '';
    let offsetParam = '';
    if (cursor) {
      params.push(new Date(cursor.lastSeenAt));
      const tsP = `$${params.length}::timestamptz`;
      params.push(cursor.connectorId);
      const connP = `$${params.length}::uuid`;
      params.push(cursor.sourceProduct);
      const prodP = `$${params.length}::text`;
      params.push(cursor.sessionRef);
      const refP = `$${params.length}::text`;
      cursorClause = `
            AND (
              c.last_seen_at < ${tsP}
              OR (c.last_seen_at = ${tsP} AND c.connector_id > ${connP})
              OR (c.last_seen_at = ${tsP} AND c.connector_id = ${connP} AND c.source_product COLLATE "C" > ${prodP} COLLATE "C")
              OR (c.last_seen_at = ${tsP} AND c.connector_id = ${connP} AND c.source_product COLLATE "C" = ${prodP} COLLATE "C" AND c.session_ref COLLATE "C" > ${refP} COLLATE "C")
            )`;
    } else {
      params.push(offset);
      offsetParam = `$${params.length}`;
    }

    const classifiedSql = rollupClassifiedSessionsSql(
      narrowing, bucketNarrowing, eventFilters, bucketFilters,
      { includeListDetails: true, includeEfforts: true },
    );
    const modelsExpr = `CASE WHEN g.session_ref IS NULL THEN NULL ELSE COALESCE(ARRAY(
                SELECT elem
                  FROM jsonb_array_elements(g.models_json_chunks) AS arr(chunk)
                  CROSS JOIN LATERAL jsonb_array_elements_text(arr.chunk) AS elem
                 WHERE elem <> ''
                 GROUP BY elem
                 ORDER BY elem COLLATE "C" ASC
                 LIMIT 64
              ), '{}'::text[]) END AS models`;
    const activeClause = activeFilter
      ? ` AND c.last_seen_at > ${activeFilter.cutoffParam} AND (c.last_phase IS NULL OR NOT (c.last_phase = ANY(${activeFilter.nonActiveParam})))`
      : '';
    const baseFilter = `(${includeParam} OR NOT c.is_short)${activeClause}`;
    const withTotalsBranch = includeTotals && !cursor;
    const result = await this.pool.query(
      withTotalsBranch
        ? `WITH ${classifiedSql},
       tally AS (
         SELECT COUNT(c.session_ref) FILTER (WHERE c.is_short)                  AS short_count,
                COUNT(c.session_ref) FILTER (WHERE ${baseFilter}) AS listed_total
           FROM classified c
       ),
       page AS (
         SELECT c.*
           FROM classified c
          WHERE ${baseFilter}
          ORDER BY ${sessionListOrder('c')}
          LIMIT ${limitParam}
         OFFSET ${offsetParam}
       )
       SELECT t.short_count,
              t.listed_total,
              g.*,
              p.handle       AS connector_handle,
              p.display_name AS connector_display_name,
              ${modelsExpr}
         FROM tally t
         LEFT JOIN page g ON TRUE
         LEFT JOIN principals p ON p.id = g.connector_id
        ORDER BY ${sessionListOrder('g')}`
        : `WITH ${classifiedSql},
       page AS (
         SELECT c.*
           FROM classified c
          WHERE ${cursorClause ? `${baseFilter}${cursorClause}` : baseFilter}
          ORDER BY ${sessionListOrder('c')}
          LIMIT (${limitParam}::int + 1)${cursor ? '' : `\n         OFFSET ${offsetParam}`}
       )
       SELECT g.*,
              p.handle       AS connector_handle,
              p.display_name AS connector_display_name,
              ${modelsExpr}
         FROM page g
         LEFT JOIN principals p ON p.id = g.connector_id
        ORDER BY ${sessionListOrder('g')}`,
      params,
    );

    const nowMs = now.getTime();
    const rawSessions = result.rows.filter((row) => row.session_ref !== null && row.session_ref !== undefined);
    if (withTotalsBranch) {
      const counts = result.rows[0] ?? {};
      const shortCount = num(counts.short_count);
      const total = num(counts.listed_total);
      const sessions = rawSessions.map((row) => this.toSessionRow(row, nowMs));
      const reached = offset + sessions.length;
      const hasMore = sessions.length > 0 && reached < total;
      return {
        sessions,
        hiddenCount: includeShort ? 0 : shortCount,
        shortCount,
        total,
        offset,
        limit,
        nextOffset: hasMore ? reached : null,
        nextCursor: hasMore ? encodeSessionCursor(sessions[sessions.length - 1]) : null,
        windowDays,
        windowStart: windowStart.toISOString(),
        includeShort,
        shortSession: { ...SHORT_SESSION_RULE },
      };
    }

    const hasMore = rawSessions.length > limit;
    const trimmed = hasMore ? rawSessions.slice(0, limit) : rawSessions;
    const sessions = trimmed.map((row) => this.toSessionRow(row, nowMs));
    return {
      sessions,
      hiddenCount: null,
      shortCount: null,
      total: null,
      offset,
      limit,
      nextOffset: cursor ? null : (hasMore ? offset + sessions.length : null),
      nextCursor: hasMore && sessions.length > 0 ? encodeSessionCursor(sessions[sessions.length - 1]) : null,
      windowDays,
      windowStart: windowStart.toISOString(),
      includeShort,
      shortSession: { ...SHORT_SESSION_RULE },
    };
  }

  /**
   * The owning Account of each listed session (card 89796bca, the wide view's
   * "whose agent it is"), keyed by the session triple as
   * `telemetrySessionKeyString` writes it. The Account is the `account_id` of
   * the session's NEWEST row — raw events first, the hourly session buckets for
   * a session whose raw rows were retired — the same column every narrowing
   * reads. Read under `scope` like every other read here: a non-root scope can
   * only ever name its own Account.
   */
  async sessionAccounts(
    scope: TelemetryReadScope,
    sessions: ReadonlyArray<Pick<TelemetrySessionRow, 'connectorId' | 'sourceProduct' | 'sessionRef'>>,
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (sessions.length === 0) return out;
    const params: unknown[] = [
      sessions.map((s) => s.connectorId),
      sessions.map((s) => s.sourceProduct),
      sessions.map((s) => s.sessionRef),
    ];
    // One rendered narrowing per column, both binding the SAME `$4`, so the
    // event read (through `envelopeRead`, the module's only session_events
    // read) and the rollup read are each narrowed in their own WHERE.
    const eventNarrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    const bucketNarrowing = renderTelemetryScopeSql(scope, 'b.account_id', params.length + 1);
    params.push(...eventNarrowing.params);
    const result = await this.pool.query(
      `WITH keys AS (
         SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(connector_id, source_product, session_ref)
       )
       SELECT k.connector_id, k.source_product, k.session_ref, owner.account_id
         FROM keys k
         JOIN LATERAL (
           SELECT x.account_id
             FROM (
               (SELECT e.account_id, e.observed_at AS seen_at
                  ${envelopeRead(eventNarrowing,
    'e.account_id IS NOT NULL',
    'e.connector_id = k.connector_id',
    'e.source_product = k.source_product',
    'e.session_ref = k.session_ref')}
                 ORDER BY e.observed_at DESC, e.event_id DESC
                 LIMIT 1)
               UNION ALL
               (SELECT b.account_id, b.bucket_hour AS seen_at
                  FROM telemetry_session_account_hourly_buckets b
                 WHERE ${bucketNarrowing.sql}
                   AND b.connector_id = k.connector_id
                   AND b.source_product = k.source_product
                   AND b.session_ref = k.session_ref
                 ORDER BY b.bucket_hour DESC
                 LIMIT 1)
             ) x
            ORDER BY x.seen_at DESC
            LIMIT 1
         ) owner ON TRUE`,
      params,
    );
    for (const row of result.rows) {
      if (row.account_id === null || row.account_id === undefined) continue;
      out.set(telemetrySessionKeyString({
        connectorId: String(row.connector_id),
        sourceProduct: String(row.source_product),
        sessionRef: String(row.session_ref),
      }), String(row.account_id));
    }
    return out;
  }

  /**
   * Display names of Account principals (card 89796bca): `display_name`, else
   * the handle. A non-root scope may only name its own Account; any other id is
   * dropped before the read.
   */
  async accountNames(scope: TelemetryReadScope, accountIds: readonly string[]): Promise<Map<string, string | null>> {
    const ids = scope.kind === 'root' ? [...accountIds] : accountIds.filter((id) => id === scope.accountId);
    const out = new Map<string, string | null>();
    if (ids.length === 0) return out;
    const result = await this.pool.query(
      'SELECT id, display_name, handle FROM principals WHERE id = ANY($1::uuid[])',
      [ids],
    );
    for (const row of result.rows) out.set(String(row.id), text(row.display_name) ?? text(row.handle));
    return out;
  }

  /** Split lightweight session counts for `GET /api/telemetry/sessions/counts`. */
  async sessionsCounts(
    scope: TelemetryReadScope,
    options: Pick<TelemetrySessionListOptions, 'windowDays' | 'includeShort' | 'connectorId' | 'sourceProduct' | 'now'> = {},
  ): Promise<TelemetrySessionCounts> {
    const mode = await resolvePoolRollupMode(this.pool);
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const includeShort = options.includeShort === true;
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);

    const runLegacy = async (): Promise<TelemetrySessionCounts> => {
      const params: unknown[] = [windowStart];
      const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
      params.push(...narrowing.params);
      const filters: string[] = [];
      for (const [column, value] of [
        ['e.connector_id', options.connectorId],
        ['e.source_product', options.sourceProduct],
      ] as const) {
        if (value) {
          params.push(value);
          filters.push(`${column} = $${params.length}`);
        }
      }
      params.push(includeShort);
      const includeParam = `$${params.length}::boolean`;
      const classifiedSql = classifiedSessionsSql(narrowing, filters);
      const res = await this.pool.query(
        `WITH ${classifiedSql}
         SELECT COUNT(c.session_ref) FILTER (WHERE c.is_short)                  AS short_count,
                COUNT(c.session_ref) FILTER (WHERE ${includeParam} OR NOT c.is_short) AS listed_total
           FROM classified c`,
        params,
      );
      const row = res.rows[0] ?? {};
      const shortCount = num(row.short_count);
      const total = num(row.listed_total);
      return {
        hiddenCount: includeShort ? 0 : shortCount,
        shortCount,
        total,
        windowDays,
        windowStart: windowStart.toISOString(),
        includeShort,
        shortSession: { ...SHORT_SESSION_RULE },
      };
    };

    const runRollup = async (): Promise<TelemetrySessionCounts> => {
      const ceilHour = ceilUtcHour(windowStart);
      const params: unknown[] = [windowStart, ceilHour];
      const scopeParam = params.length + 1;
      const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', scopeParam);
      const bucketNarrowing = renderTelemetryScopeSql(scope, 'b.account_id', scopeParam);
      params.push(...narrowing.params);
      const eventFilters: string[] = [];
      const bucketFilters: string[] = [];
      for (const [colName, value] of [
        ['connector_id', options.connectorId],
        ['source_product', options.sourceProduct],
      ] as const) {
        if (value) {
          params.push(value);
          eventFilters.push(`e.${colName} = $${params.length}`);
          bucketFilters.push(`b.${colName} = $${params.length}`);
        }
      }
      params.push(includeShort);
      const includeParam = `$${params.length}::boolean`;
      const classifiedSql = rollupClassifiedSessionsSql(
        narrowing, bucketNarrowing, eventFilters, bucketFilters,
        { includeListDetails: false, includeEfforts: false },
      );
      const res = await this.pool.query(
        `WITH ${classifiedSql}
         SELECT COUNT(c.session_ref) FILTER (WHERE c.is_short)                  AS short_count,
                COUNT(c.session_ref) FILTER (WHERE ${includeParam} OR NOT c.is_short) AS listed_total
           FROM classified c`,
        params,
      );
      const row = res.rows[0] ?? {};
      const shortCount = num(row.short_count);
      const total = num(row.listed_total);
      return {
        hiddenCount: includeShort ? 0 : shortCount,
        shortCount,
        total,
        windowDays,
        windowStart: windowStart.toISOString(),
        includeShort,
        shortSession: { ...SHORT_SESSION_RULE },
      };
    };

    if (mode === 'on') return runRollup();
    if (mode === 'shadow') {
      const [legacy, rolled] = await Promise.all([
        runLegacy(),
        runRollup().catch((err) => {
          logCaughtFailure('[TelemetryProjectionService] shadow sessionsCounts failed:', err);
          return null;
        }),
      ]);
      if (rolled && JSON.stringify(legacy) !== JSON.stringify(rolled)) {
        console.warn('[TelemetryProjectionService] shadow sessionsCounts parity mismatch');
      }
      return legacy;
    }
    return runLegacy();
  }

  /**
   * The POINT route for one session: the row plus its bounded timeline.
   *
   * THE KEY IS THE TRIPLE, AND A PARTIAL KEY IS NOT EXPRESSIBLE. `session_ref`
   * is `HMAC(domain, product|seed)` — namespaced by the product but NOT by the
   * Connector — so two Connectors under one Account reporting the same product
   * and the same source-side session id share a pseudonym. Keyed on the
   * pseudonym alone this method picked one group arbitrarily and then fetched
   * events for BOTH, pairing one session's header with two sessions' timeline
   * (round-1 review `f4c56960`, second blocker). The identity now arrives as
   * one object with three required fields, so a caller cannot ask a half
   * question: leaving one out is a type error, not a merged answer.
   *
   * The SAME narrowing as the list, rendered against the same column. A
   * session outside the caller's Account answers exactly as one that does not
   * exist — the caller gets `null` either way and the route turns both into
   * the same 404, so the point route is not an existence oracle for another
   * Account's sessions.
   */
  async session(
    scope: TelemetryReadScope,
    key: TelemetrySessionKey,
    options: TelemetryProjectionOptions & { events?: number } = {},
  ): Promise<TelemetrySessionDetail | null> {
    const { sessionRef, connectorId, sourceProduct } = key;
    const now = options.now ?? new Date();
    const eventLimit = clampBound(
      options.events, TELEMETRY_TIMELINE_DEFAULT_EVENTS, TELEMETRY_TIMELINE_MAX_EVENTS);

    const headParams: unknown[] = [sessionRef, connectorId, sourceProduct];
    const headNarrowing = renderTelemetryScopeSql(scope, 'e.account_id', headParams.length + 1);
    headParams.push(...headNarrowing.params);

    const head = await this.pool.query(
      `WITH grouped AS (
         -- The key is the TRIPLE plus the caller's narrowing, and all three
         -- members are already bound to $1..$3 — so this CTE yields AT MOST
         -- ONE row and there is nothing left to choose between. It used to
         -- group by \`account_id\` as well and then take the newest of the
         -- resulting groups, which meant a re-parented Connector's older
         -- Account segment was listed by \`sessions()\` and unreachable here
         -- (review \`a4a748d5\`, BLOCKER) — and, with equal \`last_seen_at\`
         -- values, arbitrarily chosen. The Account narrows; it does not key.
         SELECT e.session_ref,
                e.connector_id,
                e.source_product,
                MIN(e.observed_at)                                        AS started_at,
                MAX(e.observed_at)                                        AS last_seen_at,
                COUNT(*)                                                  AS event_count,
                COUNT(*) FILTER (WHERE e.event_kind = 'error')            AS error_count,
                COALESCE(SUM(${USAGE('input_tokens')}), 0)                AS input_tokens,
                COALESCE(SUM(${USAGE('output_tokens')}), 0)               AS output_tokens,
                COALESCE(SUM(${USAGE('requests')}), 0)                    AS requests,
                COALESCE(SUM(${ALL_TOKENS}), 0)                           AS all_tokens,
                COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                   AS all_tokens_unknown_convention,
                ARRAY_REMOVE(ARRAY_AGG(DISTINCT e.payload->'model'->>'resolved'), NULL) AS models,
                ARRAY_REMOVE(ARRAY_AGG(DISTINCT CASE WHEN ${EFFORT_STATED} THEN ${EFFORT} END), NULL) AS efforts
           ${envelopeRead(headNarrowing,
    'e.session_ref = $1',
    'e.connector_id = $2',
    'e.source_product = $3')}
          GROUP BY e.session_ref, e.connector_id, e.source_product
       )
       SELECT g.*, p.handle AS connector_handle, p.display_name AS connector_display_name,
              latest.phase AS last_phase
         FROM grouped g
         LEFT JOIN principals p ON p.id = g.connector_id
         LEFT JOIN LATERAL (
           SELECT e.payload->>'phase' AS phase
             ${envelopeRead(headNarrowing,
    'e.session_ref = g.session_ref',
    'e.connector_id = g.connector_id',
    'e.source_product = g.source_product')}
            ORDER BY e.observed_at DESC, e.event_id DESC
            LIMIT 1
         ) latest ON TRUE`,
      headParams,
    );

    const row = head.rows[0];
    if (!row) return null;

    const eventParams: unknown[] = [sessionRef, connectorId, sourceProduct];
    const eventNarrowing = renderTelemetryScopeSql(scope, 'e.account_id', eventParams.length + 1);
    eventParams.push(...eventNarrowing.params);
    eventParams.push(eventLimit + 1);
    const eventLimitParam = `$${eventParams.length}`;

    const events = await this.pool.query(
      `SELECT e.event_id,
              e.observed_at,
              e.source_occurred_at,
              e.event_kind,
              e.payload->>'phase'                          AS phase,
              e.payload->'model'->>'provider'              AS model_provider,
              e.payload->'model'->>'resolved'              AS model_resolved,
              ${MODEL_REQUESTED}                           AS model_requested,
              e.payload->'model'->>'operation'             AS operation,
              ${EFFORT}                                    AS reasoning_effort,
              e.payload->'outcome'->>'status'              AS outcome_status,
              e.payload->'outcome'->>'error_type'          AS error_type,
              ${jsonNumber("e.payload->'timing'->>'duration_ms'")}    AS duration_ms,
              ${USAGE('input_tokens')}                                AS input_tokens,
              ${USAGE('output_tokens')}                               AS output_tokens,
              ${CACHE_READ}                                        AS cached_read_tokens,
              ${CACHE_WRITE}                                       AS cached_write_tokens,
              ${REASONING}                                         AS reasoning_tokens,
              ${TOOL_TOKENS}                                       AS tool_tokens,
              ${eventTokens.reportedTotal}                             AS total_tokens,
              ${eventTokens.reportedAll}                               AS all_tokens,
              ${eventTokens.reportedUnknown}                             AS all_tokens_unknown_convention,
              ${eventTokens.conventionUnknown}                     AS all_tokens_convention_unknown,
              ${jsonNumber("e.payload->'context'->>'utilization'")}   AS context_utilization
         ${envelopeRead(eventNarrowing,
    'e.session_ref = $1',
    'e.connector_id = $2',
    'e.source_product = $3')}
        ORDER BY e.observed_at DESC, e.event_id DESC
        LIMIT ${eventLimitParam}`,
      eventParams,
    );

    const truncated = events.rows.length > eventLimit;
    const rows = truncated ? events.rows.slice(0, eventLimit) : events.rows;
    const [actionLog, usage] = await Promise.all([
      this.sessionActions(scope, key, eventLimit),
      this.reportedUsage(scope, [key], null),
    ]);
    const reportedUsage = usage?.get(telemetryUsageKeyString(key));

    return {
      session: { ...this.toSessionRow(row, now.getTime()), ...(reportedUsage ? { reportedUsage } : {}) },
      truncated,
      actions: actionLog.actions,
      actionsTruncated: actionLog.truncated,
      events: rows.map((event) => ({
        eventId: String(event.event_id),
        observedAt: iso(event.observed_at),
        occurredAt: isoOrNull(event.source_occurred_at),
        kind: String(event.event_kind),
        phase: text(event.phase),
        modelProvider: text(event.model_provider),
        modelResolved: text(event.model_resolved),
        modelRequested: text(event.model_requested),
        operation: text(event.operation),
        reasoningEffort: statedEffort(event.reasoning_effort),
        outcomeStatus: text(event.outcome_status),
        errorType: text(event.error_type),
        durationMs: numOrNull(event.duration_ms),
        inputTokens: numOrNull(event.input_tokens),
        outputTokens: numOrNull(event.output_tokens),
        cachedReadTokens: numOrNull(event.cached_read_tokens),
        cachedWriteTokens: numOrNull(event.cached_write_tokens),
        reasoningTokens: numOrNull(event.reasoning_tokens),
        toolTokens: numOrNull(event.tool_tokens),
        totalTokens: numOrNull(event.total_tokens),
        allTokens: numOrNull(event.all_tokens),
        allTokensUnknownConvention: numOrNull(event.all_tokens_unknown_convention),
        allTokensConventionUnknown: event.all_tokens_convention_unknown === true,
        contextUtilization: numOrNull(event.context_utilization),
      })),
    };
  }

  /**
   * The ACTION LOG of one MCP-derived session (card `ab8f78e9`).
   *
   * Reached ONLY from `session()`, after the session's own header resolved
   * under the caller's narrowing — so a session the caller cannot read yields
   * no action rows, by the same `null` and the same 404 as every other part of
   * it. Visibility is not decided here a second time; it is APPLIED a second
   * time: every action row is narrowed by its OWN `account_id` with the same
   * rendered predicate, so a Connector that changed Accounts mid-session shows
   * each Account only the rows written under it, exactly as its envelope rows.
   * A product other than `mcp` has no action log and reads nothing.
   */
  private async sessionActions(
    scope: TelemetryReadScope,
    key: TelemetrySessionKey,
    limit: number,
  ): Promise<{ actions: TelemetrySessionAction[]; truncated: boolean }> {
    if (key.sourceProduct !== MCP_ACTION_LOG_PRODUCT) return { actions: [], truncated: false };
    const params: unknown[] = [key.sessionRef, key.connectorId];
    const narrowing = renderTelemetryScopeSql(scope, 'a.account_id', params.length + 1);
    params.push(...narrowing.params);
    params.push(limit + 1);
    const result = await this.pool.query(
      `SELECT a.observed_at, a.tool_name, a.target_type, a.target_id, a.outcome, a.error_code, a.duration_ms
         FROM mcp_action_log a
        WHERE a.session_ref = $1
          AND a.connector_id = $2
          AND ${narrowing.sql}
        ORDER BY a.observed_at DESC, a.id DESC
        LIMIT $${params.length}`,
      params,
    );
    const truncated = result.rows.length > limit;
    const rows = truncated ? result.rows.slice(0, limit) : result.rows;
    return {
      truncated,
      actions: rows.map((action) => ({
        observedAt: iso(action.observed_at),
        toolName: String(action.tool_name),
        targetType: text(action.target_type),
        targetId: text(action.target_id),
        outcome: action.outcome === 'ok' ? 'ok' : 'error',
        errorCode: text(action.error_code),
        durationMs: Number(action.duration_ms),
      })),
    };
  }

  /**
   * PER-CONNECTOR HOURLY USAGE ROLLUPS (the Budgets design, owner ruling E492,
   * section 3.3; slice H2): tokens by kind, requests and events summed per
   * Connector per UTC hour over [from, to), plus cost summed per Connector,
   * hour, currency and basis (never converted). The hour is the RECEIVER clock
   * (`observed_at`), as on Stats. Through `envelopeRead` like every read here:
   * the caller's narrowing first, so a filter only narrows what it could read.
   * A per-Agent split is not offered: `agent_id` is NULL for envelopes sent on
   * a Connector credential (design N8).
   */
  async connectorUsageRollup(
    scope: TelemetryReadScope,
    options: { from: Date; to: Date; connectorId?: string | null; limit: number },
  ): Promise<Record<string, unknown>> {
    const mode = await resolvePoolRollupMode(this.pool);
    if (mode === 'on') return this.connectorUsageRollupFromTable(scope, options);
    if (mode === 'shadow') {
      const [legacy, rolled] = await Promise.all([
        this.connectorUsageRollupLegacy(scope, options),
        this.connectorUsageRollupFromTable(scope, options).catch((err) => {
          logCaughtFailure('[TelemetryProjectionService] shadow connectorUsageRollup failed:', err);
          return null;
        }),
      ]);
      if (rolled && JSON.stringify(legacy) !== JSON.stringify(rolled)) {
        console.warn('[TelemetryProjectionService] shadow connectorUsageRollup parity mismatch');
      }
      return legacy;
    }
    return this.connectorUsageRollupLegacy(scope, options);
  }

  private async connectorUsageRollupLegacy(
    scope: TelemetryReadScope,
    options: { from: Date; to: Date; connectorId?: string | null; limit: number },
  ): Promise<Record<string, unknown>> {
    const params: unknown[] = [options.from, options.to];
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    params.push(...narrowing.params);
    const filters = ['e.observed_at >= $1', 'e.observed_at < $2', 'e.connector_id IS NOT NULL'];
    if (options.connectorId) { params.push(options.connectorId); filters.push(`e.connector_id = $${params.length}::uuid`); }
    const limit = Math.max(1, Math.min(options.limit, 10_000));
    const hourParams = [...params, limit + 1];
    const hours = await this.pool.query(
      `SELECT e.connector_id::text                                       AS connector_id,
              date_trunc('hour', e.observed_at, 'UTC')                   AS hour,
              COUNT(*)                                                   AS events,
              COALESCE(SUM(${USAGE('requests')}), 0)                     AS requests,
              COALESCE(SUM(${USAGE('input_tokens')}), 0)                 AS input_tokens,
              COALESCE(SUM(${USAGE('output_tokens')}), 0)                AS output_tokens,
              COALESCE(SUM(${USAGE('cached_read_tokens')}), 0)           AS cached_read_tokens,
              COALESCE(SUM(${USAGE('cached_write_tokens')}), 0)          AS cached_write_tokens,
              COALESCE(SUM(${USAGE('reasoning_tokens')}), 0)             AS reasoning_tokens,
              COALESCE(SUM(${USAGE('tool_tokens')}), 0)                  AS tool_tokens,
              COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
              COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                    AS all_tokens_unknown_convention,
              COALESCE(SUM(${DURATION_MS}), 0)                           AS duration_ms
         ${envelopeRead(narrowing, ...filters)}
        GROUP BY 1, 2
        ORDER BY 2 ASC, 1 ASC
        LIMIT $${hourParams.length}`,
      hourParams,
    );
    const breakdownParams = [...params, TELEMETRY_ROLLUP_BREAKDOWN_ROWS + 1];
    const byModel = await this.pool.query(
      `SELECT e.connector_id::text                                       AS connector_id,
              e.source_product                                           AS source_product,
              e.payload->'model'->>'provider'                            AS provider,
              e.payload->'model'->>'resolved'                            AS model,
              ARRAY_REMOVE(ARRAY_AGG(DISTINCT CASE WHEN ${EFFORT_STATED} THEN ${EFFORT} END), NULL) AS efforts,
              COUNT(DISTINCT e.session_ref)                              AS sessions,
              COUNT(*)                                                   AS events,
              COALESCE(SUM(${USAGE('requests')}), 0)                     AS requests,
              COALESCE(SUM(${USAGE('input_tokens')}), 0)                 AS input_tokens,
              COALESCE(SUM(${USAGE('output_tokens')}), 0)                AS output_tokens,
              COALESCE(SUM(${USAGE('cached_read_tokens')}), 0)           AS cached_read_tokens,
              COALESCE(SUM(${USAGE('cached_write_tokens')}), 0)          AS cached_write_tokens,
              COALESCE(SUM(${USAGE('reasoning_tokens')}), 0)             AS reasoning_tokens,
              COALESCE(SUM(${USAGE('tool_tokens')}), 0)                  AS tool_tokens,
              COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
              COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                    AS all_tokens_unknown_convention,
              COALESCE(SUM(${DURATION_MS}), 0)                           AS duration_ms
         ${envelopeRead(narrowing, ...filters)}
        GROUP BY 1, 2, 3, 4
        ORDER BY all_tokens DESC, 1 ASC, 2 ASC, 3 ASC NULLS LAST, 4 ASC NULLS LAST
        LIMIT $${breakdownParams.length}`,
      breakdownParams,
    );
    const byAgent = await this.pool.query(
      `SELECT e.connector_id::text                                       AS connector_id,
              e.agent_id::text                                           AS agent_id,
              e.source_product                                           AS source_product,
              COUNT(DISTINCT e.session_ref)                              AS sessions,
              COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
              COALESCE(SUM(${DURATION_MS}), 0)                           AS duration_ms
         ${envelopeRead(narrowing, ...filters, 'e.agent_id IS NOT NULL')}
        GROUP BY 1, 2, 3
        ORDER BY all_tokens DESC, 1 ASC, 2 ASC, 3 ASC
        LIMIT $${breakdownParams.length}`,
      breakdownParams,
    );
    const costParams = [...params, limit + 1];
    const cost = await this.pool.query(
      `SELECT e.connector_id::text                                       AS connector_id,
              date_trunc('hour', e.observed_at, 'UTC')                   AS hour,
              e.payload->'usage'->'cost'->>'currency'                    AS currency,
              COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') AS basis,
              COALESCE(SUM(${jsonNumber("e.payload->'usage'->'cost'->>'amount'")}), 0) AS amount,
              COUNT(*)                                                   AS events
         ${envelopeRead(narrowing, ...filters, "e.payload->'usage'->'cost'->>'amount' IS NOT NULL")}
        GROUP BY 1, 2, 3, 4
        ORDER BY 2 ASC, 1 ASC, 4 ASC, 3 ASC
        LIMIT $${costParams.length}`,
      costParams,
    );
    return this.formatConnectorUsageRollup(options, limit, hours.rows, byModel.rows, byAgent.rows, cost.rows);
  }

  private async connectorUsageRollupFromTable(
    scope: TelemetryReadScope,
    options: { from: Date; to: Date; connectorId?: string | null; limit: number },
  ): Promise<Record<string, unknown>> {
    const ceilFrom = ceilUtcHour(options.from);
    const floorTo = new Date(Math.floor(options.to.getTime() / 3_600_000) * 3_600_000);
    if (ceilFrom.getTime() >= floorTo.getTime()) {
      return this.connectorUsageRollupLegacy(scope, options);
    }

    const params: unknown[] = [options.from, ceilFrom, floorTo, options.to];
    const scopeParam = params.length + 1;
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', scopeParam);
    const usageNarrowing = renderTelemetryScopeSql(scope, 'u.account_id', scopeParam);
    params.push(...narrowing.params);
    const eventFilters = [
      '((e.observed_at >= $1 AND e.observed_at < $2) OR (e.observed_at >= $3 AND e.observed_at < $4))',
      'e.connector_id IS NOT NULL',
    ];
    const usageFilters = ['u.bucket_hour >= $2', 'u.bucket_hour < $3'];
    if (options.connectorId) {
      params.push(options.connectorId);
      eventFilters.push(`e.connector_id = $${params.length}::uuid`);
      usageFilters.push(`u.connector_id = $${params.length}::uuid`);
    }
    // The per-model/per-Agent rollup (migration 217), narrowed and windowed
    // exactly as the usage rollup above.
    const modelNarrowing = renderTelemetryScopeSql(scope, 'm.account_id', scopeParam);
    const modelFilters = ['m.bucket_hour >= $2', 'm.bucket_hour < $3'];
    if (options.connectorId) modelFilters.push(`m.connector_id = $${params.length}::uuid`);

    const limit = Math.max(1, Math.min(options.limit, 10_000));
    const hourParams = [...params, limit + 1];
    const hours = await this.pool.query(
      `SELECT connector_id::text AS connector_id,
              hour,
              SUM(events)::bigint AS events,
              COALESCE(SUM(requests), 0) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cached_read_tokens), 0) AS cached_read_tokens,
              COALESCE(SUM(cached_write_tokens), 0) AS cached_write_tokens,
              COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
              COALESCE(SUM(tool_tokens), 0) AS tool_tokens,
              COALESCE(SUM(all_tokens), 0) AS all_tokens,
              COALESCE(SUM(all_tokens_unknown_convention), 0) AS all_tokens_unknown_convention,
              COALESCE(SUM(duration_ms), 0) AS duration_ms
         FROM (
           SELECT u.connector_id,
                  u.bucket_hour AS hour,
                  u.events,
                  u.requests,
                  u.input_tokens,
                  u.output_tokens,
                  u.cached_read_tokens,
                  u.cached_write_tokens,
                  u.reasoning_tokens,
                  u.tool_tokens,
                  u.all_tokens,
                  u.all_tokens_unknown_convention,
                  u.duration_ms
             FROM telemetry_usage_rollups_hourly u
            WHERE ${usageNarrowing.sql}
              AND ${usageFilters.join('\n              AND ')}
           UNION ALL
           SELECT e.connector_id,
                  date_trunc('hour', e.observed_at, 'UTC')                   AS hour,
                  COUNT(*)                                                   AS events,
                  COALESCE(SUM(${USAGE('requests')}), 0)                     AS requests,
                  COALESCE(SUM(${USAGE('input_tokens')}), 0)                 AS input_tokens,
                  COALESCE(SUM(${USAGE('output_tokens')}), 0)                AS output_tokens,
                  COALESCE(SUM(${USAGE('cached_read_tokens')}), 0)           AS cached_read_tokens,
                  COALESCE(SUM(${USAGE('cached_write_tokens')}), 0)          AS cached_write_tokens,
                  COALESCE(SUM(${USAGE('reasoning_tokens')}), 0)             AS reasoning_tokens,
                  COALESCE(SUM(${USAGE('tool_tokens')}), 0)                  AS tool_tokens,
                  COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
                  COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                    AS all_tokens_unknown_convention,
                  COALESCE(SUM(${DURATION_MS}), 0)                           AS duration_ms
             ${envelopeRead(narrowing, ...eventFilters)}
            GROUP BY 1, 2
         ) s
        GROUP BY 1, 2
        ORDER BY 2 ASC, 1 ASC
        LIMIT $${hourParams.length}`,
      hourParams,
    );

    // Card 38dc2510 (V-50): both breakdowns read rollups for the whole hours
    // and raw rows ONLY for the partial first/last hours, as `hours` does; the
    // raw whole-window read hit the telemetry pool's statement timeout. Token
    // figures come from telemetry_usage_rollups_hourly; distinct sessions, the
    // stated efforts and the per-Agent split from telemetry_model_session_hourly,
    // whose grain is exactly what these GROUP BYs group by. Same answer, same
    // order, same bound as the raw read (proved against the legacy path).
    const breakdownParams = [...params, TELEMETRY_ROLLUP_BREAKDOWN_ROWS + 1];
    const byModel = await this.pool.query(
      `WITH usage_rows AS (
         SELECT connector_id, source_product, provider, model,
                SUM(events)::bigint AS events,
                COALESCE(SUM(requests), 0) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_read_tokens), 0) AS cached_read_tokens,
                COALESCE(SUM(cached_write_tokens), 0) AS cached_write_tokens,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(tool_tokens), 0) AS tool_tokens,
                COALESCE(SUM(all_tokens), 0) AS all_tokens,
                COALESCE(SUM(all_tokens_unknown_convention), 0) AS all_tokens_unknown_convention,
                COALESCE(SUM(duration_ms), 0) AS duration_ms
           FROM (
             SELECT u.connector_id,
                    u.source_product,
                    u.model_provider AS provider,
                    u.model_resolved AS model,
                    u.events,
                    u.requests,
                    u.input_tokens,
                    u.output_tokens,
                    u.cached_read_tokens,
                    u.cached_write_tokens,
                    u.reasoning_tokens,
                    u.tool_tokens,
                    u.all_tokens,
                    u.all_tokens_unknown_convention,
                    u.duration_ms
               FROM telemetry_usage_rollups_hourly u
              WHERE ${usageNarrowing.sql}
                AND ${usageFilters.join('\n                AND ')}
             UNION ALL
             SELECT e.connector_id,
                    e.source_product,
                    e.payload->'model'->>'provider'                            AS provider,
                    e.payload->'model'->>'resolved'                            AS model,
                    COUNT(*)                                                   AS events,
                    COALESCE(SUM(${USAGE('requests')}), 0)                     AS requests,
                    COALESCE(SUM(${USAGE('input_tokens')}), 0)                 AS input_tokens,
                    COALESCE(SUM(${USAGE('output_tokens')}), 0)                AS output_tokens,
                    COALESCE(SUM(${USAGE('cached_read_tokens')}), 0)           AS cached_read_tokens,
                    COALESCE(SUM(${USAGE('cached_write_tokens')}), 0)          AS cached_write_tokens,
                    COALESCE(SUM(${USAGE('reasoning_tokens')}), 0)             AS reasoning_tokens,
                    COALESCE(SUM(${USAGE('tool_tokens')}), 0)                  AS tool_tokens,
                    COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
                    COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                    AS all_tokens_unknown_convention,
                    COALESCE(SUM(${DURATION_MS}), 0)                           AS duration_ms
               ${envelopeRead(narrowing, ...eventFilters)}
              GROUP BY 1, 2, 3, 4
           ) x
          GROUP BY 1, 2, 3, 4
       ), session_rows AS (
         SELECT connector_id, source_product, provider, model,
                BIT_OR(effort_mask) AS effort_mask,
                COUNT(DISTINCT session_ref) AS sessions
           FROM (
             SELECT m.connector_id,
                    m.source_product,
                    m.model_provider AS provider,
                    m.model_resolved AS model,
                    m.session_ref,
                    m.effort_mask
               FROM telemetry_model_session_hourly m
              WHERE ${modelNarrowing.sql}
                AND ${modelFilters.join('\n                AND ')}
             UNION ALL
             SELECT e.connector_id,
                    e.source_product,
                    e.payload->'model'->>'provider'                            AS provider,
                    e.payload->'model'->>'resolved'                            AS model,
                    e.session_ref,
                    ${EFFORT_MASK_EXPR}                                        AS effort_mask
               ${envelopeRead(narrowing, ...eventFilters)}
              GROUP BY 1, 2, 3, 4, 5
           ) y
          GROUP BY 1, 2, 3, 4
       )
       SELECT r.connector_id::text                                       AS connector_id,
              r.source_product                                           AS source_product,
              r.provider                                                 AS provider,
              r.model                                                    AS model,
              ${effortMaskArray('COALESCE(s.effort_mask, 0)')}           AS efforts,
              COALESCE(s.sessions, 0)                                    AS sessions,
              r.events                                                   AS events,
              r.requests                                                 AS requests,
              r.input_tokens                                             AS input_tokens,
              r.output_tokens                                            AS output_tokens,
              r.cached_read_tokens                                       AS cached_read_tokens,
              r.cached_write_tokens                                      AS cached_write_tokens,
              r.reasoning_tokens                                         AS reasoning_tokens,
              r.tool_tokens                                              AS tool_tokens,
              r.all_tokens                                               AS all_tokens,
              r.all_tokens_unknown_convention                            AS all_tokens_unknown_convention,
              r.duration_ms                                              AS duration_ms
         FROM usage_rows r
         LEFT JOIN session_rows s
           ON s.connector_id = r.connector_id
          AND s.source_product = r.source_product
          AND s.provider IS NOT DISTINCT FROM r.provider
          AND s.model IS NOT DISTINCT FROM r.model
        ORDER BY all_tokens DESC, 1 ASC, 2 ASC, 3 ASC NULLS LAST, 4 ASC NULLS LAST
        LIMIT $${breakdownParams.length}`,
      breakdownParams,
    );
    const byAgent = await this.pool.query(
      `SELECT a.connector_id::text                                       AS connector_id,
              a.agent_id::text                                           AS agent_id,
              a.source_product                                           AS source_product,
              COUNT(DISTINCT a.session_ref)                              AS sessions,
              COALESCE(SUM(a.all_tokens), 0)                             AS all_tokens,
              COALESCE(SUM(a.duration_ms), 0)                            AS duration_ms
         FROM (
           SELECT m.connector_id,
                  m.agent_id,
                  m.source_product,
                  m.session_ref,
                  m.all_tokens,
                  m.duration_ms
             FROM telemetry_model_session_hourly m
            WHERE ${modelNarrowing.sql}
              AND ${modelFilters.join('\n              AND ')}
              AND m.agent_id IS NOT NULL
           UNION ALL
           SELECT e.connector_id,
                  e.agent_id,
                  e.source_product,
                  e.session_ref,
                  COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
                  COALESCE(SUM(${DURATION_MS}), 0)                           AS duration_ms
             ${envelopeRead(narrowing, ...eventFilters, 'e.agent_id IS NOT NULL')}
            GROUP BY 1, 2, 3, 4
         ) a
        GROUP BY 1, 2, 3
        ORDER BY all_tokens DESC, 1 ASC, 2 ASC, 3 ASC
        LIMIT $${breakdownParams.length}`,
      breakdownParams,
    );
    const costParams = [...params, limit + 1];
    const cost = await this.pool.query(
      `SELECT connector_id::text AS connector_id,
              hour,
              currency,
              basis,
              COALESCE(SUM(amount), 0) AS amount,
              SUM(events)::bigint AS events
         FROM (
           SELECT u.connector_id,
                  u.bucket_hour AS hour,
                  u.cost_currency AS currency,
                  u.cost_basis AS basis,
                  u.cost_amount AS amount,
                  u.events
             FROM telemetry_usage_rollups_hourly u
            WHERE ${usageNarrowing.sql}
              AND ${usageFilters.join('\n              AND ')}
              AND u.cost_basis IS NOT NULL
           UNION ALL
           SELECT e.connector_id,
                  date_trunc('hour', e.observed_at, 'UTC')                   AS hour,
                  e.payload->'usage'->'cost'->>'currency'                    AS currency,
                  COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') AS basis,
                  COALESCE(SUM(${jsonNumber("e.payload->'usage'->'cost'->>'amount'")}), 0) AS amount,
                  COUNT(*)                                                   AS events
             ${envelopeRead(narrowing, ...eventFilters, "e.payload->'usage'->'cost'->>'amount' IS NOT NULL")}
            GROUP BY 1, 2, 3, 4
         ) c
        GROUP BY 1, 2, 3, 4
        ORDER BY 2 ASC, 1 ASC, 4 ASC, 3 ASC
        LIMIT $${costParams.length}`,
      costParams,
    );
    return this.formatConnectorUsageRollup(options, limit, hours.rows, byModel.rows, byAgent.rows, cost.rows);
  }

  private formatConnectorUsageRollup(
    options: { from: Date; to: Date },
    limit: number,
    hourRows: Record<string, unknown>[],
    byModelRows: Record<string, unknown>[],
    byAgentRows: Record<string, unknown>[],
    costRows: Record<string, unknown>[],
  ): Record<string, unknown> {
    return {
      from: options.from.toISOString(),
      to: options.to.toISOString(),
      clock: 'observed_at',
      truncated: hourRows.length > limit || costRows.length > limit,
      hours: hourRows.slice(0, limit).map((row) => {
        const inputTokens = num(row.input_tokens);
        const outputTokens = num(row.output_tokens);
        return {
          connectorId: String(row.connector_id),
          hour: iso(row.hour),
          events: num(row.events),
          requests: num(row.requests),
          inputTokens,
          outputTokens,
          cachedReadTokens: num(row.cached_read_tokens),
          cachedWriteTokens: num(row.cached_write_tokens),
          reasoningTokens: num(row.reasoning_tokens),
          toolTokens: num(row.tool_tokens),
          totalTokens: inputTokens + outputTokens,
          allTokens: num(row.all_tokens),
          allTokensUnknownConvention: num(row.all_tokens_unknown_convention),
          durationMs: num(row.duration_ms),
        };
      }),
      byConnectorProductModel: byModelRows.slice(0, TELEMETRY_ROLLUP_BREAKDOWN_ROWS).map((row) => {
        const inputTokens = num(row.input_tokens);
        const outputTokens = num(row.output_tokens);
        return {
          connectorId: String(row.connector_id),
          sourceProduct: String(row.source_product),
          provider: text(row.provider),
          model: text(row.model),
          efforts: statedEfforts(row.efforts),
          sessions: num(row.sessions),
          events: num(row.events),
          requests: num(row.requests),
          inputTokens,
          outputTokens,
          cachedReadTokens: num(row.cached_read_tokens),
          cachedWriteTokens: num(row.cached_write_tokens),
          reasoningTokens: num(row.reasoning_tokens),
          toolTokens: num(row.tool_tokens),
          allTokens: num(row.all_tokens),
          allTokensUnknownConvention: num(row.all_tokens_unknown_convention),
          totalTokens: inputTokens + outputTokens,
          durationMs: num(row.duration_ms),
        };
      }),
      byAgent: byAgentRows.slice(0, TELEMETRY_ROLLUP_BREAKDOWN_ROWS).map((row) => ({
        connectorId: String(row.connector_id),
        agentId: String(row.agent_id),
        sourceProduct: String(row.source_product),
        sessions: num(row.sessions),
        allTokens: num(row.all_tokens),
        durationMs: num(row.duration_ms),
      })),
      breakdownTruncated: byModelRows.length > TELEMETRY_ROLLUP_BREAKDOWN_ROWS
        || byAgentRows.length > TELEMETRY_ROLLUP_BREAKDOWN_ROWS,
      // The amount stays a STRING, as on Stats: it is money.
      cost: costRows.slice(0, limit).map((row) => ({
        connectorId: String(row.connector_id),
        hour: iso(row.hour),
        currency: text(row.currency),
        basis: String(row.basis),
        amount: String(row.amount),
        events: num(row.events),
      })),
    };
  }

  /**
   * THE LINKED-SESSION ROLLUP (telemetry design v3 section 4.3, R2-N1): one
   * summary per session triple the caller names — the sessions a Task is
   * linked to, as `SessionTaskLinkService` read them from `session_task_links`.
   * That service never reads `session_events`; every envelope figure comes from
   * here, through `envelopeRead`, under the caller's narrowing first, grouped by
   * the TRIPLE and never by the Account. A triple the caller cannot read, or
   * one with no stored rows, is simply absent from the answer.
   */
  async linkedSessionSummaries(
    scope: TelemetryReadScope,
    keys: readonly TelemetrySessionKey[],
  ): Promise<Map<string, TelemetryLinkedSessionSummary>> {
    const out = new Map<string, TelemetryLinkedSessionSummary>();
    const unique = new Map<string, TelemetrySessionKey>();
    for (const key of keys) unique.set(telemetrySessionKeyString(key), key);
    if (unique.size === 0) return out;
    if (unique.size > TELEMETRY_LINKED_SESSION_MAX_KEYS) {
      throw new Error('Linked-session summary read exceeds the bounded key set');
    }
    const list = [...unique.values()];
    const params: unknown[] = [
      list.map((k) => k.connectorId), list.map((k) => k.sourceProduct), list.map((k) => k.sessionRef),
    ];
    const narrowing = renderTelemetryScopeSql(scope, 'e.account_id', params.length + 1);
    params.push(...narrowing.params);
    const KEYED = `(e.connector_id, e.source_product, e.session_ref) IN (
               SELECT k.connector_id, k.source_product, k.session_ref
                 FROM unnest($1::uuid[], $2::text[], $3::text[]) AS k(connector_id, source_product, session_ref))`;
    const summary = await this.pool.query(
      `WITH grouped AS (
         SELECT e.connector_id,
                e.source_product,
                e.session_ref,
                MIN(e.observed_at)                                        AS started_at,
                MAX(e.observed_at)                                        AS last_seen_at,
                COUNT(*)                                                  AS event_count,
                COALESCE(SUM(${DURATION_MS}), 0)                          AS duration_ms,
                COALESCE(SUM(${ALL_TOKENS}), 0)                           AS all_tokens,
                COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                   AS all_tokens_unknown_convention,
                ARRAY_REMOVE(ARRAY_AGG(DISTINCT e.payload->'model'->>'resolved'), NULL) AS models,
                ARRAY_REMOVE(ARRAY_AGG(DISTINCT CASE WHEN ${EFFORT_STATED} THEN ${EFFORT} END), NULL) AS efforts
           ${envelopeRead(narrowing, KEYED)}
          GROUP BY e.connector_id, e.source_product, e.session_ref
       )
       SELECT g.*, latest.phase AS last_phase
         FROM grouped g
         LEFT JOIN LATERAL (
           SELECT e.payload->>'phase' AS phase
             ${envelopeRead(narrowing,
    'e.session_ref = g.session_ref',
    'e.connector_id = g.connector_id',
    'e.source_product = g.source_product')}
            ORDER BY e.observed_at DESC, e.event_id DESC
            LIMIT 1
         ) latest ON TRUE`,
      params,
    );
    const cost = await this.pool.query(
      `SELECT e.connector_id,
              e.source_product,
              e.session_ref,
              e.payload->'usage'->'cost'->>'currency'                    AS currency,
              COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') AS basis,
              COALESCE(SUM(${jsonNumber("e.payload->'usage'->'cost'->>'amount'")}), 0) AS amount,
              COUNT(*)                                                   AS events
         ${envelopeRead(narrowing, KEYED, "e.payload->'usage'->'cost'->>'amount' IS NOT NULL")}
        GROUP BY e.connector_id, e.source_product, e.session_ref, 4, 5
        ORDER BY 5 ASC, 4 ASC`,
      params,
    );
    for (const row of summary.rows) {
      const key: TelemetrySessionKey = {
        connectorId: String(row.connector_id),
        sourceProduct: String(row.source_product),
        sessionRef: String(row.session_ref),
      };
      out.set(telemetrySessionKeyString(key), {
        key,
        startedAt: iso(row.started_at),
        lastSeenAt: iso(row.last_seen_at),
        lastPhase: text(row.last_phase),
        eventCount: num(row.event_count),
        durationMs: num(row.duration_ms),
        allTokens: num(row.all_tokens),
        allTokensUnknownConvention: num(row.all_tokens_unknown_convention),
        models: Array.isArray(row.models)
          ? (row.models as unknown[]).filter((m): m is string => typeof m === 'string' && m.length > 0).sort()
          : [],
        efforts: statedEfforts(row.efforts),
        cost: [],
      });
    }
    for (const row of cost.rows) {
      const found = out.get(telemetrySessionKeyString({
        connectorId: String(row.connector_id), sourceProduct: String(row.source_product), sessionRef: String(row.session_ref),
      }));
      if (!found) continue;
      found.cost.push({ currency: text(row.currency), basis: String(row.basis), amount: String(row.amount), events: num(row.events) });
    }
    return out;
  }

  /** Stats: merged totals/effort/short + merged modelMix/modelMixByHarness + cost + coverage, bounded concurrency. */
  async rollupState(): Promise<{ mode: TelemetryRollupMode; backfillStatus: TelemetryRollupBackfillStatus | null }> {
    return resolvePoolRollupState(this.pool);
  }

  private async withSeriesReadTx<T>(work: (client: Pick<PoolClient, 'query'>) => Promise<T>): Promise<T> {
    if (typeof (this.pool as unknown as { connect?: unknown }).connect !== 'function') {
      return work(this.pool);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '2s'");
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Time-bucketed stats series over rollup tables only (E1202 S1).
   * Never reads raw envelope event tables; fails closed with 503 when rollups
   * are not ready, 400 on unknown range/by, and 500 on row-bound overflow.
   */
  async series(
    scope: StatsReadScope,
    options: TelemetrySeriesOptions = {},
  ): Promise<TelemetryStatsSeries> {
    const rawRange = options.range ?? '30d';
    const rawBy = options.by ?? 'harness';
    if (!isTelemetrySeriesRange(rawRange) || !isTelemetrySeriesBy(rawBy)) {
      throw new TelemetryInvalidSeriesParameterError(
        `Invalid series parameter: range=${String(rawRange)}, by=${String(rawBy)}`,
      );
    }
    const range: TelemetrySeriesRange = rawRange;
    const by: TelemetrySeriesBy = rawBy;
    // Defence in depth: the route answers 403 STATS_ESTATE_REQUIRED first.
    if (scope.kind !== 'estate' && TELEMETRY_SERIES_ESTATE_BY.includes(by)) {
      throw new TelemetryInvalidSeriesParameterError(`by=${by} is an estate read`);
    }
    const filters: StatsFilters = options.filters ?? NO_STATS_FILTERS;

    const state = await resolvePoolRollupState(this.pool);
    if (
      state.mode !== 'on'
      || (state.backfillStatus !== 'complete' && state.backfillStatus !== 'not_needed')
    ) {
      throw new TelemetryRollupsNotReadyError(state.mode, state.backfillStatus);
    }

    const cacheEnabled = options.useCache ?? (
      process.env.NODE_ENV !== 'test'
      || process.env.RELAYHALL_TELEMETRY_SERIES_CACHE === 'on'
    );
    // C3 (design v0.2 section 7.1): the WHOLE audience and a digest of the
    // resolved filters, never a request value statsAudienceFor did not decide.
    const cacheKey = `${statsAudienceKey(scope)}|${range}|${by}|${statsFilterDigest(filters)}`;
    const generation = pollCacheGroupGeneration('telemetry');
    if (cacheEnabled && !options.now && options.retentionDays === undefined) {
      const poolMap = seriesResponseCache.get(this.pool);
      const hit = poolMap?.get(cacheKey);
      if (hit && hit.expiresAt > Date.now() && hit.generation === generation) {
        seriesCacheCounters.hit += 1;
        return hit.value;
      }
      seriesCacheCounters.miss += 1;
    }

    const now = options.now ?? new Date();
    const retentionDays = options.retentionDays !== undefined
      ? Math.max(1, Math.min(SERIES_MAX_DAYS, Math.floor(options.retentionDays)))
      : telemetryEventRetentionDays();

    const result = await this.withSeriesReadTx(async (db) => {
      const todayDay = seriesUtcDayStart(now);
      const tomorrowDay = seriesAddUtcDays(todayDay, 1);
      const cutoffDay = seriesUtcDayStart(new Date(now.getTime() - retentionDays * SERIES_DAY_MS));
      const guardStart = seriesAddUtcDays(cutoffDay, 1);

      let grain: TelemetrySeriesGrain;
      let usageSource: 'hourly' | 'daily';
      let sessionsUnit: TelemetrySeriesSessionUnit;
      let fromDate: Date;
      let toDate: Date;
      let buckets: string[] = [];
      let bucketSpans: Array<{ bucket: string; startDay: Date; endDay: Date }> = [];

      if (range === '24h') {
        const lastHour = seriesTruncHourUtc(now);
        const nominalFrom = new Date(lastHour.getTime() - 23 * SERIES_HOUR_MS);
        const nominalTo = new Date(lastHour.getTime() + SERIES_HOUR_MS);
        if (nominalFrom.getTime() >= guardStart.getTime()) {
          grain = 'hour';
          usageSource = 'hourly';
          sessionsUnit = 'active-sessions';
          fromDate = nominalFrom;
          toDate = nominalTo;
          for (let t = fromDate.getTime(); t < toDate.getTime(); t += SERIES_HOUR_MS) {
            buckets.push(new Date(t).toISOString());
          }
        } else {
          grain = 'day';
          usageSource = 'daily';
          sessionsUnit = 'session-days';
          fromDate = seriesAddUtcDays(todayDay, -1);
          toDate = tomorrowDay;
          for (let d = fromDate; d.getTime() < toDate.getTime(); d = seriesAddUtcDays(d, 1)) {
            const b = seriesFormatUtcDate(d);
            buckets.push(b);
            bucketSpans.push({ bucket: b, startDay: d, endDay: seriesAddUtcDays(d, 1) });
          }
        }
      } else if (range === '7d') {
        const lastBin = seriesBin6hUtc(now);
        const step6h = 6 * SERIES_HOUR_MS;
        const nominalFrom = new Date(lastBin.getTime() - 27 * step6h);
        const nominalTo = new Date(lastBin.getTime() + step6h);
        if (nominalFrom.getTime() >= guardStart.getTime()) {
          grain = '6h';
          usageSource = 'hourly';
          sessionsUnit = 'active-sessions';
          fromDate = nominalFrom;
          toDate = nominalTo;
          for (let t = fromDate.getTime(); t < toDate.getTime(); t += step6h) {
            buckets.push(new Date(t).toISOString());
          }
        } else {
          grain = 'day';
          usageSource = 'daily';
          sessionsUnit = 'session-days';
          fromDate = seriesAddUtcDays(todayDay, -6);
          toDate = tomorrowDay;
          for (let d = fromDate; d.getTime() < toDate.getTime(); d = seriesAddUtcDays(d, 1)) {
            const b = seriesFormatUtcDate(d);
            buckets.push(b);
            bucketSpans.push({ bucket: b, startDay: d, endDay: seriesAddUtcDays(d, 1) });
          }
        }
      } else if (range === '30d' || range === '90d') {
        const days = range === '30d' ? 30 : 90;
        grain = 'day';
        usageSource = 'daily';
        fromDate = seriesAddUtcDays(todayDay, -(days - 1));
        toDate = tomorrowDay;
        sessionsUnit = fromDate.getTime() >= guardStart.getTime() ? 'active-sessions' : 'session-days';
        for (let d = fromDate; d.getTime() < toDate.getTime(); d = seriesAddUtcDays(d, 1)) {
          const b = seriesFormatUtcDate(d);
          buckets.push(b);
          bucketSpans.push({ bucket: b, startDay: d, endDay: seriesAddUtcDays(d, 1) });
        }
      } else if (range === '365d') {
        grain = 'week';
        usageSource = 'daily';
        sessionsUnit = 'session-days';
        const thisMonday = seriesMondayUtc(now);
        fromDate = seriesAddUtcDays(thisMonday, -52 * 7);
        toDate = seriesAddUtcDays(thisMonday, 7);
        for (let d = fromDate; d.getTime() < toDate.getTime(); d = seriesAddUtcDays(d, 7)) {
          const b = seriesFormatUtcDate(d);
          buckets.push(b);
          bucketSpans.push({ bucket: b, startDay: d, endDay: seriesAddUtcDays(d, 7) });
        }
      } else {
        grain = 'month';
        usageSource = 'daily';
        sessionsUnit = 'session-days';
        const minBoundDay = seriesAddUtcDays(todayDay, -SERIES_MAX_DAYS);
        const minNarrowDaily = renderStatsSliceSql(scope, filters, rollupColumns(''), 1);
        const minNarrowDays = renderStatsSliceSql(scope, filters, rollupColumns('', 'none'), 1);
        const firstDayRes = await db.query(
          `SELECT MIN(d)::text AS first_day
             FROM (
               SELECT MIN(usage_day) AS d FROM telemetry_usage_rollups_daily WHERE ${minNarrowDaily.sql}
               UNION ALL
               SELECT MIN(usage_day) AS d FROM telemetry_session_days WHERE ${minNarrowDays.sql}
             ) x`,
          minNarrowDaily.params,
        );
        const firstText = seriesDateText(firstDayRes.rows?.[0]?.first_day);
        const firstDay = firstText ? seriesParseUtcDate(firstText) : todayDay;
        fromDate = firstDay.getTime() > minBoundDay.getTime() ? firstDay : minBoundDay;
        toDate = tomorrowDay;
        const grid = buildMonthSpanGrid(fromDate, todayDay);
        buckets = grid.buckets;
        bucketSpans = grid.spans;
      }

      // Sessions are not split by model: neither by a model dimension nor
      // under a model filter (session-days record no model).
      if (by === 'provider' || by === 'model' || filters.model !== null) {
        sessionsUnit = null;
      }

      const rowBound = buckets.length * 10;
      const costRowBound = buckets.length * 9;
      const lastBucket = buckets[buckets.length - 1] ?? '';

      // 1. Usage query (hourly or daily)
      let usageRows: Record<string, unknown>[];
      if (usageSource === 'hourly') {
        const uNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('u'), 4);
        const uBucketSql = grain === '6h'
          ? "date_bin('6 hours', u.bucket_hour, TIMESTAMPTZ '2000-01-03 00:00Z')"
          : "date_bin('1 hour', u.bucket_hour, TIMESTAMPTZ '2000-01-03 00:00Z')";
        const usageRes = await db.query(
          `WITH src AS (
             SELECT ${uBucketSql} AS bucket_val,
                    ${seriesDimSql(by, 'u')} AS series,
                    u.events,
                    u.errors,
                    u.input_tokens,
                    u.output_tokens,
                    u.all_tokens,
                    u.all_tokens_unknown_convention
               FROM telemetry_usage_rollups_hourly u
              WHERE ${uNarrowing.sql}
                AND u.bucket_hour >= $1
                AND u.bucket_hour < $2
           ),
           top AS (
             SELECT series
               FROM src
              WHERE series IS NOT NULL
              GROUP BY series
              ORDER BY SUM(events) DESC, series ASC
              LIMIT 8
           )
           SELECT s.bucket_val,
                  CASE WHEN s.series IS NOT NULL AND t.series IS NULL THEN NULL ELSE s.series END AS series,
                  (s.series IS NOT NULL AND t.series IS NULL) AS folded,
                  SUM(s.events)::bigint AS events,
                  SUM(s.errors)::bigint AS errors,
                  COALESCE(SUM(s.input_tokens), 0)::numeric AS input_tokens,
                  COALESCE(SUM(s.output_tokens), 0)::numeric AS output_tokens,
                  COALESCE(SUM(s.all_tokens), 0)::numeric AS all_tokens,
                  COALESCE(SUM(s.all_tokens_unknown_convention), 0)::numeric AS all_tokens_unknown_convention
             FROM src s
             LEFT JOIN top t ON t.series = s.series
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 3 ASC, 2 ASC NULLS FIRST
            LIMIT $3`,
          [fromDate, toDate, rowBound + 1, ...uNarrowing.params],
        );
        usageRows = usageRes.rows;
      } else {
        const dNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('d'), 4);
        const dBucketSql = grain === 'week'
          ? "date_trunc('week', d.usage_day::timestamp)::date"
          : grain === 'month'
            ? "date_trunc('month', d.usage_day::timestamp)::date"
            : 'd.usage_day';
        const fromDayStr = seriesFormatUtcDate(fromDate);
        const toDayStr = seriesFormatUtcDate(toDate);
        const usageRes = await db.query(
          `WITH src AS (
             SELECT ${dBucketSql} AS bucket_val,
                    ${seriesDimSql(by, 'd')} AS series,
                    d.events,
                    d.errors,
                    d.input_tokens,
                    d.output_tokens,
                    d.all_tokens,
                    d.all_tokens_unknown_convention
               FROM telemetry_usage_rollups_daily d
              WHERE ${dNarrowing.sql}
                AND d.usage_day >= $1::date
                AND d.usage_day < $2::date
           ),
           top AS (
             SELECT series
               FROM src
              WHERE series IS NOT NULL
              GROUP BY series
              ORDER BY SUM(events) DESC, series ASC
              LIMIT 8
           )
           SELECT to_char(s.bucket_val, 'YYYY-MM-DD') AS bucket_val,
                  CASE WHEN s.series IS NOT NULL AND t.series IS NULL THEN NULL ELSE s.series END AS series,
                  (s.series IS NOT NULL AND t.series IS NULL) AS folded,
                  SUM(s.events)::bigint AS events,
                  SUM(s.errors)::bigint AS errors,
                  COALESCE(SUM(s.input_tokens), 0)::numeric AS input_tokens,
                  COALESCE(SUM(s.output_tokens), 0)::numeric AS output_tokens,
                  COALESCE(SUM(s.all_tokens), 0)::numeric AS all_tokens,
                  COALESCE(SUM(s.all_tokens_unknown_convention), 0)::numeric AS all_tokens_unknown_convention
             FROM src s
             LEFT JOIN top t ON t.series = s.series
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 3 ASC, 2 ASC NULLS FIRST
            LIMIT $3`,
          [fromDayStr, toDayStr, rowBound + 1, ...dNarrowing.params],
        );
        usageRows = usageRes.rows;
      }

      if (usageRows.length > rowBound) {
        throw new TelemetrySeriesRowBoundExceededError(range, by, rowBound);
      }

      // 2. Cost query (top 9 currency x basis pairs by events)
      let costRows: Record<string, unknown>[];
      if (usageSource === 'hourly') {
        const uNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('u'), 4);
        const uBucketSql = grain === '6h'
          ? "date_bin('6 hours', u.bucket_hour, TIMESTAMPTZ '2000-01-03 00:00Z')"
          : "date_bin('1 hour', u.bucket_hour, TIMESTAMPTZ '2000-01-03 00:00Z')";
        const costRes = await db.query(
          `WITH src AS (
             SELECT ${uBucketSql} AS bucket_val,
                    u.cost_currency AS currency,
                    u.cost_basis AS basis,
                    u.cost_amount AS amount,
                    u.events
               FROM telemetry_usage_rollups_hourly u
              WHERE ${uNarrowing.sql}
                AND u.bucket_hour >= $1
                AND u.bucket_hour < $2
                AND u.cost_basis IS NOT NULL
           ),
           pairs AS (
             SELECT currency, basis, SUM(events) AS total_events
               FROM src
              GROUP BY 1, 2
           ),
           ranked AS (
             SELECT currency, basis,
                    ROW_NUMBER() OVER (ORDER BY total_events DESC, currency ASC NULLS LAST, basis ASC) AS rn,
                    COUNT(*) OVER () AS total_pairs
               FROM pairs
           ),
           kept AS (
             SELECT currency, basis, GREATEST(total_pairs - 9, 0)::int AS omitted
               FROM ranked
              WHERE rn <= 9
           )
           SELECT s.bucket_val,
                  s.currency,
                  s.basis,
                  MAX(k.omitted)::int AS omitted,
                  COALESCE(SUM(s.amount), 0)::numeric AS amount,
                  SUM(s.events)::bigint AS events
             FROM src s
             JOIN kept k ON k.currency IS NOT DISTINCT FROM s.currency AND k.basis = s.basis
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 2 ASC NULLS LAST, 3 ASC
            LIMIT $3`,
          [fromDate, toDate, costRowBound + 1, ...uNarrowing.params],
        );
        costRows = costRes.rows;
      } else {
        const dNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('d'), 4);
        const dBucketSql = grain === 'week'
          ? "date_trunc('week', d.usage_day::timestamp)::date"
          : grain === 'month'
            ? "date_trunc('month', d.usage_day::timestamp)::date"
            : 'd.usage_day';
        const fromDayStr = seriesFormatUtcDate(fromDate);
        const toDayStr = seriesFormatUtcDate(toDate);
        const costRes = await db.query(
          `WITH src AS (
             SELECT ${dBucketSql} AS bucket_val,
                    d.cost_currency AS currency,
                    d.cost_basis AS basis,
                    d.cost_amount AS amount,
                    d.events
               FROM telemetry_usage_rollups_daily d
              WHERE ${dNarrowing.sql}
                AND d.usage_day >= $1::date
                AND d.usage_day < $2::date
                AND d.cost_basis IS NOT NULL
           ),
           pairs AS (
             SELECT currency, basis, SUM(events) AS total_events
               FROM src
              GROUP BY 1, 2
           ),
           ranked AS (
             SELECT currency, basis,
                    ROW_NUMBER() OVER (ORDER BY total_events DESC, currency ASC NULLS LAST, basis ASC) AS rn,
                    COUNT(*) OVER () AS total_pairs
               FROM pairs
           ),
           kept AS (
             SELECT currency, basis, GREATEST(total_pairs - 9, 0)::int AS omitted
               FROM ranked
              WHERE rn <= 9
           )
           SELECT to_char(s.bucket_val, 'YYYY-MM-DD') AS bucket_val,
                  s.currency,
                  s.basis,
                  MAX(k.omitted)::int AS omitted,
                  COALESCE(SUM(s.amount), 0)::numeric AS amount,
                  SUM(s.events)::bigint AS events
             FROM src s
             JOIN kept k ON k.currency IS NOT DISTINCT FROM s.currency AND k.basis = s.basis
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 2 ASC NULLS LAST, 3 ASC
            LIMIT $3`,
          [fromDayStr, toDayStr, costRowBound + 1, ...dNarrowing.params],
        );
        costRows = costRes.rows;
      }

      if (costRows.length > costRowBound) {
        throw new TelemetrySeriesRowBoundExceededError(range, by, costRowBound);
      }

      // 3. Sessions query
      const stateRowRes = await db.query(
        'SELECT recorded_from::text AS recorded_from FROM telemetry_session_days_state WHERE id = 1 LIMIT 1',
      );
      const recordedFrom = seriesDateText(stateRowRes.rows?.[0]?.recorded_from);

      let sessionsDefinition = 'Not split by model';
      let sessionRows: Record<string, unknown>[] = [];
      const nullBuckets = new Set<string>();

      if (sessionsUnit === 'active-sessions') {
        sessionsDefinition = 'Distinct sessions with at least one event in the bucket';
        const bNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('b', 'models'), 4);
        const sDimExpr = by === 'connector' || by === 'account' || by === 'group'
          ? seriesDimSql(by, 'b') : 'b.source_product';
        const sBucketExpr = grain === '6h'
          ? "date_bin('6 hours', b.bucket_hour, TIMESTAMPTZ '2000-01-03 00:00Z')"
          : grain === 'hour'
            ? "date_bin('1 hour', b.bucket_hour, TIMESTAMPTZ '2000-01-03 00:00Z')"
            : "to_char((b.bucket_hour AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD')";
        const sessRes = await db.query(
          `WITH src AS (
             SELECT ${sBucketExpr} AS bucket_val,
                    ${sDimExpr} AS series,
                    b.connector_id,
                    b.source_product,
                    b.session_ref
               FROM telemetry_session_account_hourly_buckets b
              WHERE ${bNarrowing.sql}
                AND b.bucket_hour >= $1
                AND b.bucket_hour < $2
           ),
           top AS (
             SELECT series
               FROM src
              GROUP BY series
              ORDER BY COUNT(DISTINCT (connector_id, source_product, session_ref)) DESC, series ASC
              LIMIT 8
           )
           SELECT s.bucket_val,
                  CASE WHEN t.series IS NULL THEN NULL ELSE s.series END AS series,
                  (t.series IS NULL) AS folded,
                  COUNT(DISTINCT (s.connector_id, s.source_product, s.session_ref))::bigint AS sessions
             FROM src s
             LEFT JOIN top t ON t.series = s.series
            GROUP BY 1, 2, 3
            ORDER BY 1 ASC, 3 ASC, 2 ASC NULLS FIRST
            LIMIT $3`,
          [fromDate, toDate, rowBound + 1, ...bNarrowing.params],
        );
        if (sessRes.rows.length > rowBound) {
          throw new TelemetrySeriesRowBoundExceededError(range, by, rowBound);
        }
        sessionRows = sessRes.rows;
      } else if (sessionsUnit === 'session-days') {
        sessionsDefinition = 'One session-day = one session (connector, harness, session reference) with at least one event on that UTC day, counted under its owning Account';
        const fromDayStr = seriesFormatUtcDate(fromDate);
        const toDayStr = seriesFormatUtcDate(toDate);
        const gapsRes = await db.query(
          `SELECT to_char(usage_day, 'YYYY-MM-DD') AS d
             FROM telemetry_session_day_gaps
            WHERE usage_day >= $1::date
              AND usage_day < $2::date`,
          [fromDayStr, toDayStr],
        );
        const gapDates = gapsRes.rows
          .map((r) => seriesDateText(r.d))
          .filter((d): d is string => d !== null)
          .map((d) => seriesParseUtcDate(d).getTime());

        const recordedFromMs = recordedFrom ? seriesParseUtcDate(recordedFrom).getTime() : null;
        for (const span of bucketSpans) {
          if (recordedFromMs === null || span.startDay.getTime() < recordedFromMs) {
            nullBuckets.add(span.bucket);
            continue;
          }
          if (gapDates.some((gMs) => gMs >= span.startDay.getTime() && gMs < span.endDay.getTime())) {
            nullBuckets.add(span.bucket);
          }
        }

        if (recordedFrom !== null) {
          const dNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('', 'none'), 5);
          const bNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('b', 'models'), 5);
          const sDimExpr = by === 'connector' || by === 'account' || by === 'group'
            ? seriesDimSql(by, '') : 'source_product';
          const dayBucketSql = grain === 'week'
            ? "date_trunc('week', usage_day::timestamp)::date"
            : grain === 'month'
              ? "date_trunc('month', usage_day::timestamp)::date"
              : 'usage_day';
          const sessRes = await db.query(
            `WITH frozen AS (
               SELECT usage_day, account_id, connector_id, source_product, sessions
                 FROM telemetry_session_days
                WHERE ${dNarrowing.sql}
                  AND usage_day >= $1::date
                  AND usage_day < $2::date
             ),
             live AS (
               SELECT (b.bucket_hour AT TIME ZONE 'UTC')::date AS usage_day,
                      b.account_id,
                      b.connector_id,
                      b.source_product,
                      COUNT(DISTINCT b.session_ref)::bigint AS sessions
                 FROM telemetry_session_account_hourly_buckets b
                WHERE ${bNarrowing.sql}
                  AND b.bucket_hour >= ($1::date::timestamp AT TIME ZONE 'UTC')
                  AND b.bucket_hour < ($2::date::timestamp AT TIME ZONE 'UTC')
                GROUP BY 1, 2, 3, 4
             ),
             per_day AS (
               SELECT COALESCE(f.usage_day, l.usage_day) AS usage_day,
                      COALESCE(f.account_id, l.account_id) AS account_id,
                      COALESCE(f.connector_id, l.connector_id) AS connector_id,
                      COALESCE(f.source_product, l.source_product) AS source_product,
                      GREATEST(COALESCE(f.sessions, 0), COALESCE(l.sessions, 0))::bigint AS sessions
                 FROM frozen f
                 FULL OUTER JOIN live l
                   ON l.usage_day = f.usage_day
                  AND l.account_id = f.account_id
                  AND l.connector_id = f.connector_id
                  AND l.source_product = f.source_product
                WHERE COALESCE(f.usage_day, l.usage_day) >= $3::date
                  AND NOT EXISTS (
                    SELECT 1 FROM telemetry_session_day_gaps g
                     WHERE g.usage_day = COALESCE(f.usage_day, l.usage_day)
                  )
             ),
             bucketed AS (
               SELECT ${dayBucketSql} AS bucket_val,
                      ${sDimExpr} AS series,
                      SUM(sessions)::bigint AS sessions
                 FROM per_day
                GROUP BY 1, 2
             ),
             top AS (
               SELECT series
                 FROM bucketed
                GROUP BY series
                ORDER BY SUM(sessions) DESC, series ASC
                LIMIT 8
             )
             SELECT to_char(b.bucket_val, 'YYYY-MM-DD') AS bucket_val,
                    CASE WHEN t.series IS NULL THEN NULL ELSE b.series END AS series,
                    (t.series IS NULL) AS folded,
                    SUM(b.sessions)::bigint AS sessions
               FROM bucketed b
               LEFT JOIN top t ON t.series = b.series
              GROUP BY 1, 2, 3
              ORDER BY 1 ASC, 3 ASC, 2 ASC NULLS FIRST
              LIMIT $4`,
            [fromDayStr, toDayStr, recordedFrom, rowBound + 1, ...dNarrowing.params],
          );
          if (sessRes.rows.length > rowBound) {
            throw new TelemetrySeriesRowBoundExceededError(range, by, rowBound);
          }
          sessionRows = sessRes.rows;
        }
      }

      // Resolve connector, Account and Group labels ONLY for ids present in authorized result rows.
      const connectorLabels = new Map<string, string>();
      const labelledBy = by === 'connector' || by === 'account' || by === 'group';
      if (labelledBy) {
        const ids = new Set<string>();
        for (const r of usageRows) {
          if (!r.folded && typeof r.series === 'string' && SERIES_UUID_RE.test(r.series)) {
            ids.add(r.series);
          }
        }
        for (const r of sessionRows) {
          if (!r.folded && typeof r.series === 'string' && SERIES_UUID_RE.test(r.series)) {
            ids.add(r.series);
          }
        }
        if (ids.size > 0) {
          const pRes = await db.query(
            by === 'group'
              ? 'SELECT id::text AS id, NULL::text AS handle, name AS display_name FROM groups WHERE id = ANY($1::uuid[])'
              : 'SELECT id::text AS id, handle, display_name FROM principals WHERE id = ANY($1::uuid[])',
            [[...ids]],
          );
          for (const row of pRes.rows) {
            const id = text(row.id);
            if (!id) continue;
            connectorLabels.set(id, text(row.display_name) ?? text(row.handle) ?? id);
          }
        }
      }

      const toBucketKey = (raw: unknown): string => {
        if (grain === 'hour' || grain === '6h') {
          return raw instanceof Date ? raw.toISOString() : new Date(String(raw)).toISOString();
        }
        return seriesDateText(raw) ?? String(raw);
      };

      const labelFor = (key: string | null, unstated: boolean, folded: boolean): string => {
        if (folded) return 'other';
        if (unstated || key === null) return by === 'group' ? 'No home group' : 'unstated';
        if (labelledBy) return connectorLabels.get(key) ?? key;
        return key;
      };

      // Assemble usage series[]
      type SeriesAccum = {
        key: string | null;
        label: string;
        unstated: boolean;
        folded: boolean;
        totalEvents: number;
        byBucket: Map<string, Omit<TelemetrySeriesPoint, 'bucket' | 'partial'>>;
      };
      const usageMap = new Map<string, SeriesAccum>();
      for (const r of usageRows) {
        const folded = r.folded === true;
        const rawKey = text(r.series);
        const unstated = !folded && rawKey === null;
        const mapId = folded ? '__folded__' : unstated ? '__unstated__' : `s:${rawKey}`;
        let acc = usageMap.get(mapId);
        if (!acc) {
          acc = {
            key: folded ? 'other' : unstated ? null : rawKey,
            label: labelFor(rawKey, unstated, folded),
            unstated,
            folded,
            totalEvents: 0,
            byBucket: new Map(),
          };
          usageMap.set(mapId, acc);
        }
        const bucket = toBucketKey(r.bucket_val);
        const events = num(r.events);
        acc.totalEvents += events;
        acc.byBucket.set(bucket, {
          events,
          errors: num(r.errors),
          inputTokens: num(r.input_tokens),
          outputTokens: num(r.output_tokens),
          allTokens: num(r.all_tokens),
          allTokensUnknownConvention: num(r.all_tokens_unknown_convention),
        });
      }

      const sortedUsage = [...usageMap.values()].sort((a, b) => {
        if (a.folded !== b.folded) return a.folded ? 1 : -1;
        if (a.unstated !== b.unstated) return a.unstated ? 1 : -1;
        if (b.totalEvents !== a.totalEvents) return b.totalEvents - a.totalEvents;
        return (a.key ?? '').localeCompare(b.key ?? '');
      });

      const series: TelemetrySeriesLine[] = sortedUsage.map((acc) => ({
        key: acc.key,
        label: acc.label,
        unstated: acc.unstated,
        folded: acc.folded,
        points: buckets.map((bucket) => {
          const vals = acc.byBucket.get(bucket);
          return {
            bucket,
            partial: bucket === lastBucket,
            events: vals?.events ?? 0,
            errors: vals?.errors ?? 0,
            inputTokens: vals?.inputTokens ?? 0,
            outputTokens: vals?.outputTokens ?? 0,
            allTokens: vals?.allTokens ?? 0,
            allTokensUnknownConvention: vals?.allTokensUnknownConvention ?? 0,
          };
        }),
      }));

      // Assemble sessions.series[]
      type SessionAccum = {
        key: string | null;
        label: string;
        folded: boolean;
        totalSessions: number;
        byBucket: Map<string, number>;
      };
      const sessionMap = new Map<string, SessionAccum>();
      for (const r of sessionRows) {
        const folded = r.folded === true;
        const rawKey = text(r.series);
        const mapId = folded ? '__folded__' : `s:${rawKey ?? ''}`;
        let acc = sessionMap.get(mapId);
        if (!acc) {
          acc = {
            key: folded ? 'other' : rawKey,
            label: labelFor(rawKey, false, folded),
            folded,
            totalSessions: 0,
            byBucket: new Map(),
          };
          sessionMap.set(mapId, acc);
        }
        const bucket = toBucketKey(r.bucket_val);
        const sessionsVal = num(r.sessions);
        acc.totalSessions += sessionsVal;
        acc.byBucket.set(bucket, sessionsVal);
      }

      const sortedSessions = [...sessionMap.values()].sort((a, b) => {
        if (a.folded !== b.folded) return a.folded ? 1 : -1;
        if (b.totalSessions !== a.totalSessions) return b.totalSessions - a.totalSessions;
        return (a.key ?? '').localeCompare(b.key ?? '');
      });

      const sessionSeries: TelemetrySeriesSessionLine[] = sortedSessions.map((acc) => ({
        key: acc.key,
        label: acc.label,
        folded: acc.folded,
        points: buckets.map((bucket) => ({
          bucket,
          value: nullBuckets.has(bucket) ? null : (acc.byBucket.get(bucket) ?? 0),
        })),
      }));

      // Assemble cost[]
      type CostAccum = {
        currency: string | null;
        basis: string;
        totalEvents: number;
        byBucket: Map<string, { amount: string; events: number }>;
      };
      const costMap = new Map<string, CostAccum>();
      let costSeriesOmitted = 0;
      for (const r of costRows) {
        costSeriesOmitted = Math.max(costSeriesOmitted, num(r.omitted));
        const currency = text(r.currency);
        const basis = text(r.basis) ?? 'estimated';
        const mapId = `${currency ?? ''}|${basis}`;
        let acc = costMap.get(mapId);
        if (!acc) {
          acc = { currency, basis, totalEvents: 0, byBucket: new Map() };
          costMap.set(mapId, acc);
        }
        const bucket = toBucketKey(r.bucket_val);
        const events = num(r.events);
        acc.totalEvents += events;
        acc.byBucket.set(bucket, {
          amount: String(r.amount ?? '0'),
          events,
        });
      }

      const cost: TelemetrySeriesCostLine[] = [...costMap.values()]
        .sort((a, b) => {
          if (b.totalEvents !== a.totalEvents) return b.totalEvents - a.totalEvents;
          return `${a.currency ?? ''}:${a.basis}`.localeCompare(`${b.currency ?? ''}:${b.basis}`);
        })
        .map((acc) => ({
          currency: acc.currency,
          basis: acc.basis,
          points: buckets.map((bucket) => {
            const p = acc.byBucket.get(bucket);
            return {
              bucket,
              partial: bucket === lastBucket,
              amount: p?.amount ?? '0',
              events: p?.events ?? 0,
            };
          }),
        }));

      const fromIso = grain === 'hour' || grain === '6h'
        ? fromDate.toISOString()
        : seriesFormatUtcDate(fromDate);
      const toIso = grain === 'hour' || grain === '6h'
        ? toDate.toISOString()
        : seriesFormatUtcDate(toDate);

      return {
        range,
        by,
        grain,
        from: fromIso,
        to: toIso,
        buckets,
        series,
        sessions: {
          unit: sessionsUnit,
          definition: sessionsDefinition,
          recordedFrom,
          series: sessionSeries,
        },
        cost,
        costSeriesOmitted,
      };
    });

    if (cacheEnabled && !options.now && options.retentionDays === undefined) {
      storeSeriesCache(this.pool, cacheKey, {
        value: result,
        expiresAt: Date.now() + telemetrySeriesCacheTtlMs(range),
        generation,
      });
    }
    return result;
  }

  /**
   * The Stats figures. Totals, mixes and cost are read under `scope` (the
   * aggregate StatsReadScope, which may be the estate) and the filters;
   * `coverage[]` is a PRESENCE projection and is read under `ownScope`, the
   * caller's own TelemetryReadScope, so owner ruling 623632b0 holds for it
   * (design v0.2 section 2.2): administrators see their own coverage only.
   */
  async stats(
    scope: StatsReadScope,
    ownScope: TelemetryReadScope,
    options: TelemetryStatsOptions = {},
  ): Promise<TelemetryStats> {
    const mode = await resolvePoolRollupMode(this.pool);
    if (mode === 'on') return this.statsRollup(scope, ownScope, options);
    if (mode === 'shadow') {
      const [legacy, rolled] = await Promise.all([
        this.statsLegacy(scope, ownScope, options),
        this.statsRollup(scope, ownScope, options).catch((err) => {
          logCaughtFailure('[TelemetryProjectionService] shadow stats failed:', err);
          return null;
        }),
      ]);
      if (rolled && JSON.stringify(legacy) !== JSON.stringify(rolled)) {
        console.warn('[TelemetryProjectionService] shadow stats parity mismatch');
      }
      return legacy;
    }
    return this.statsLegacy(scope, ownScope, options);
  }

  private async statsLegacy(
    scope: StatsReadScope,
    ownScope: TelemetryReadScope,
    options: TelemetryStatsOptions = {},
  ): Promise<TelemetryStats> {
    const filters: StatsFilters = options.filters ?? NO_STATS_FILTERS;
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const limit = clampBound(options.limit, TELEMETRY_PROJECTION_DEFAULT_ROWS, TELEMETRY_PROJECTION_MAX_ROWS);
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);

    const params: unknown[] = [windowStart];
    const narrowing = renderStatsSliceSql(scope, filters, ENVELOPE_COLUMNS, params.length + 1);
    params.push(...narrowing.params);
    const mixParams = [...params, limit];
    const costParams = [...params, limit];

    const summaryQuery = () => this.pool.query(
      `WITH ${classifiedSessionsSql(narrowing, [], { requireSessionRef: false, includeStatsMetrics: true })},
       totals_row AS (
         SELECT COALESCE(SUM(c.event_count), 0)                                     AS events,
                COUNT(*) FILTER (WHERE c.session_ref IS NOT NULL)                   AS sessions,
                COUNT(DISTINCT (c.connector_id, c.source_product))                  AS sources,
                COALESCE(SUM(c.error_count), 0)                                     AS errors,
                COALESCE(SUM(c.requests), 0)                                        AS requests,
                COALESCE(SUM(c.input_tokens), 0)                                    AS input_tokens,
                COALESCE(SUM(c.output_tokens), 0)                                   AS output_tokens,
                COALESCE(SUM(c.cached_read_tokens), 0)                              AS cached_read_tokens,
                COALESCE(SUM(c.reasoning_tokens), 0)                                AS reasoning_tokens,
                COALESCE(SUM(c.tool_tokens), 0)                                     AS tool_tokens,
                COALESCE(SUM(c.all_tokens), 0)                                      AS all_tokens,
                COALESCE(SUM(c.all_tokens_unknown_convention), 0)                   AS all_tokens_unknown_convention,
                COUNT(*) FILTER (WHERE c.is_short)                                  AS short_sessions,
                COALESCE(SUM(c.event_count) FILTER (WHERE c.is_short), 0)           AS short_events
           FROM classified c
       ),
       efforts_mix AS (
         SELECT x.effort, COUNT(*) AS sessions
           FROM classified s
          CROSS JOIN LATERAL (
            SELECT v.effort
              FROM (VALUES ${EFFORT_BITS.map(({ effort, bit }) => `('${effort}', ${bit})`).join(', ')}) AS v(effort, bit)
             WHERE (s.effort_mask & v.bit) <> 0
            UNION ALL
            SELECT NULL::text
             WHERE s.effort_mask = 0
          ) AS x(effort)
          WHERE s.session_ref IS NOT NULL
          GROUP BY x.effort
          LIMIT ${TELEMETRY_REASONING_EFFORTS.length + 1}
       )
       SELECT 'totals'::text AS row_kind,
              t.events::bigint,
              t.sessions::bigint,
              t.sources::bigint,
              t.errors::bigint,
              t.requests::numeric,
              t.input_tokens::numeric,
              t.output_tokens::numeric,
              t.cached_read_tokens::numeric,
              t.reasoning_tokens::numeric,
              t.tool_tokens::numeric,
              t.all_tokens::numeric,
              t.all_tokens_unknown_convention::numeric,
              t.short_sessions::bigint,
              t.short_events::numeric,
              NULL::text AS effort,
              NULL::bigint AS effort_sessions
         FROM totals_row t
       UNION ALL
       SELECT 'effort'::text AS row_kind,
              NULL::bigint, NULL::bigint, NULL::bigint, NULL::bigint,
              NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric,
              NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric,
              NULL::bigint, NULL::numeric,
              em.effort::text,
              em.sessions::bigint
         FROM efforts_mix em`,
      params,
    );

    const modelMixQuery = () => this.pool.query(
      `WITH by_harness_model AS (
         SELECT e.source_product                                           AS source_product,
                e.payload->'model'->>'provider'                            AS provider,
                e.payload->'model'->>'resolved'                            AS model,
                COUNT(*)                                                   AS events,
                COALESCE(SUM(${USAGE('input_tokens')}), 0)                 AS input_tokens,
                COALESCE(SUM(${USAGE('output_tokens')}), 0)                AS output_tokens,
                COALESCE(SUM(${ALL_TOKENS}), 0)                            AS all_tokens,
                COALESCE(SUM(${ALL_TOKENS_UNKNOWN}), 0)                    AS all_tokens_unknown_convention
           ${envelopeRead(narrowing, 'e.observed_at >= $1', "e.payload->'model'->>'resolved' IS NOT NULL")}
          GROUP BY 1, 2, 3
       ),
       overall AS (
         SELECT NULL::text                                                 AS source_product,
                provider,
                model,
                SUM(events)::bigint                                        AS events,
                SUM(input_tokens)::numeric                                 AS input_tokens,
                SUM(output_tokens)::numeric                                AS output_tokens,
                SUM(all_tokens)::numeric                                   AS all_tokens,
                SUM(all_tokens_unknown_convention)::numeric                AS all_tokens_unknown_convention
           FROM by_harness_model
          GROUP BY provider, model
          ORDER BY SUM(events) DESC, model ASC
          LIMIT $${mixParams.length}
       ),
       by_harness AS (
         SELECT source_product,
                provider,
                model,
                events,
                input_tokens,
                output_tokens,
                all_tokens,
                all_tokens_unknown_convention
           FROM by_harness_model
          ORDER BY events DESC, source_product ASC, model ASC
          LIMIT $${mixParams.length}
       )
       SELECT 'overall'::text AS mix_kind, source_product, provider, model, events,
              input_tokens, output_tokens, all_tokens, all_tokens_unknown_convention
         FROM overall
       UNION ALL
       SELECT 'harness'::text AS mix_kind, source_product, provider, model, events,
              input_tokens, output_tokens, all_tokens, all_tokens_unknown_convention
         FROM by_harness`,
      mixParams,
    );

    const costQuery = () => this.pool.query(
      `SELECT e.payload->'usage'->'cost'->>'currency'                    AS currency,
              COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') AS basis,
              COALESCE(SUM(${jsonNumber("e.payload->'usage'->'cost'->>'amount'")}), 0) AS amount,
              COUNT(*)                                                   AS events
         ${envelopeRead(narrowing, 'e.observed_at >= $1', "e.payload->'usage'->'cost'->>'amount' IS NOT NULL")}
        GROUP BY 1, 2
        ORDER BY 2 ASC, 1 ASC
        LIMIT $${costParams.length}`,
      costParams,
    );

    // 623632b0: coverage is presence, read under the caller's OWN scope.
    const coverageQuery = () => this.presenceLegacy(ownScope, { windowDays, limit, now });

    const [summaryResult, modelMixResult, cost, coverage] = await runBoundedConcurrency<unknown>(
      [summaryQuery, modelMixQuery, costQuery, coverageQuery],
      TELEMETRY_STATS_QUERY_CONCURRENCY,
    ) as unknown as [
      { rows: Record<string, unknown>[] },
      { rows: Record<string, unknown>[] },
      { rows: Record<string, unknown>[] },
      TelemetryPresenceRow[],
    ];

    const row = summaryResult.rows.find((r) => r.row_kind === 'totals' || r.row_kind === undefined) ?? {};
    const effortRows = summaryResult.rows
      .filter((r) => r.row_kind === 'effort')
      .map((r) => ({ effort: r.effort, sessions: r.effort_sessions }));
    const overallMixRowsRaw = modelMixResult.rows
      .filter((mix) => mix.mix_kind === 'overall' || mix.mix_kind === undefined);
    const harnessMixRowsRaw = modelMixResult.rows
      .filter((mix) => mix.mix_kind === 'harness');
    return this.buildStatsResult(
      windowDays, windowStart, row, row, effortRows, overallMixRowsRaw, harnessMixRowsRaw, cost.rows, coverage,
    );
  }

  private async statsRollup(
    scope: StatsReadScope,
    ownScope: TelemetryReadScope,
    options: TelemetryStatsOptions = {},
  ): Promise<TelemetryStats> {
    const filters: StatsFilters = options.filters ?? NO_STATS_FILTERS;
    const now = options.now ?? new Date();
    const windowDays = clampBound(
      options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const limit = clampBound(options.limit, TELEMETRY_PROJECTION_DEFAULT_ROWS, TELEMETRY_PROJECTION_MAX_ROWS);
    const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
    const ceilHour = ceilUtcHour(windowStart);

    const params: unknown[] = [windowStart, ceilHour];
    const scopeParam = params.length + 1;
    // One parameter list for the three aliases (renderStatsSliceSql's contract).
    const narrowing = renderStatsSliceSql(scope, filters, ENVELOPE_COLUMNS, scopeParam);
    const usageNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('u'), scopeParam);
    const bucketNarrowing = renderStatsSliceSql(scope, filters, rollupColumns('b', 'models'), scopeParam);
    params.push(...narrowing.params);
    const mixParams = [...params, limit];
    const costParams = [...params, limit];

    const sessionSummaryQuery = () => this.pool.query(
      `WITH ${rollupClassifiedSessionsSql(narrowing, bucketNarrowing, [], [], { includeListDetails: false, includeEfforts: true })},
       totals_row AS (
         SELECT COUNT(*)                                                            AS sessions,
                COUNT(*) FILTER (WHERE c.is_short)                                  AS short_sessions,
                COALESCE(SUM(c.event_count) FILTER (WHERE c.is_short), 0)           AS short_events
           FROM classified c
       ),
       efforts_mix AS (
         SELECT x.effort, COUNT(*) AS sessions
           FROM classified s
          CROSS JOIN LATERAL (
            SELECT v.effort
              FROM (VALUES ${EFFORT_BITS.map(({ effort, bit }) => `('${effort}', ${bit})`).join(', ')}) AS v(effort, bit)
             WHERE (s.effort_mask & v.bit) <> 0
            UNION ALL
            SELECT NULL::text
             WHERE s.effort_mask = 0
          ) AS x(effort)
          GROUP BY x.effort
          LIMIT ${TELEMETRY_REASONING_EFFORTS.length + 1}
       )
       SELECT 'totals'::text AS row_kind,
              t.sessions::bigint,
              t.short_sessions::bigint,
              t.short_events::numeric,
              NULL::text AS effort,
              NULL::bigint AS effort_sessions
         FROM totals_row t
       UNION ALL
       SELECT 'effort'::text AS row_kind,
              NULL::bigint, NULL::bigint, NULL::numeric,
              em.effort::text,
              em.sessions::bigint
         FROM efforts_mix em`,
      params,
    );

    const usageAndMixQuery = () => this.pool.query(
      `WITH usage_slice AS (
         SELECT u.connector_id,
                u.source_product,
                u.model_provider,
                u.model_resolved,
                u.events,
                u.errors,
                u.requests,
                u.input_tokens,
                u.output_tokens,
                u.cached_read_tokens,
                u.reasoning_tokens,
                u.tool_tokens,
                u.all_tokens,
                u.all_tokens_unknown_convention
           FROM telemetry_usage_rollups_hourly u
          WHERE u.bucket_hour >= $2
            AND ${usageNarrowing.sql}
         UNION ALL
         SELECT e.connector_id,
                e.source_product,
                e.payload->'model'->>'provider'                                AS model_provider,
                e.payload->'model'->>'resolved'                                AS model_resolved,
                1::bigint                                                      AS events,
                CASE WHEN e.event_kind = 'error' THEN 1::bigint ELSE 0::bigint END AS errors,
                COALESCE(${USAGE('requests')}, 0)                              AS requests,
                COALESCE(${USAGE('input_tokens')}, 0)                          AS input_tokens,
                COALESCE(${USAGE('output_tokens')}, 0)                         AS output_tokens,
                COALESCE(${USAGE('cached_read_tokens')}, 0)                    AS cached_read_tokens,
                COALESCE(${USAGE('reasoning_tokens')}, 0)                      AS reasoning_tokens,
                COALESCE(${USAGE('tool_tokens')}, 0)                           AS tool_tokens,
                ${ALL_TOKENS}                                                  AS all_tokens,
                ${ALL_TOKENS_UNKNOWN}                                          AS all_tokens_unknown_convention
           ${envelopeRead(narrowing, 'e.observed_at >= $1', 'e.observed_at < $2')}
       ),
       totals_row AS (
         SELECT COALESCE(SUM(events), 0)::bigint                               AS events,
                COUNT(DISTINCT (connector_id, source_product))::bigint         AS sources,
                COALESCE(SUM(errors), 0)::bigint                               AS errors,
                COALESCE(SUM(requests), 0)::numeric                            AS requests,
                COALESCE(SUM(input_tokens), 0)::numeric                        AS input_tokens,
                COALESCE(SUM(output_tokens), 0)::numeric                       AS output_tokens,
                COALESCE(SUM(cached_read_tokens), 0)::numeric                  AS cached_read_tokens,
                COALESCE(SUM(reasoning_tokens), 0)::numeric                    AS reasoning_tokens,
                COALESCE(SUM(tool_tokens), 0)::numeric                         AS tool_tokens,
                COALESCE(SUM(all_tokens), 0)::numeric                          AS all_tokens,
                COALESCE(SUM(all_tokens_unknown_convention), 0)::numeric       AS all_tokens_unknown_convention
           FROM usage_slice
       ),
       by_harness_model AS (
         SELECT source_product,
                model_provider AS provider,
                model_resolved AS model,
                SUM(events)::bigint AS events,
                COALESCE(SUM(input_tokens), 0)::numeric AS input_tokens,
                COALESCE(SUM(output_tokens), 0)::numeric AS output_tokens,
                COALESCE(SUM(all_tokens), 0)::numeric AS all_tokens,
                COALESCE(SUM(all_tokens_unknown_convention), 0)::numeric AS all_tokens_unknown_convention
           FROM usage_slice
          WHERE model_resolved IS NOT NULL
          GROUP BY 1, 2, 3
       ),
       overall AS (
         SELECT NULL::text AS source_product,
                provider,
                model,
                SUM(events)::bigint AS events,
                SUM(input_tokens)::numeric AS input_tokens,
                SUM(output_tokens)::numeric AS output_tokens,
                SUM(all_tokens)::numeric AS all_tokens,
                SUM(all_tokens_unknown_convention)::numeric AS all_tokens_unknown_convention
           FROM by_harness_model
          GROUP BY provider, model
          ORDER BY SUM(events) DESC, model ASC
          LIMIT $${mixParams.length}
       ),
       by_harness AS (
         SELECT source_product,
                provider,
                model,
                events,
                input_tokens,
                output_tokens,
                all_tokens,
                all_tokens_unknown_convention
           FROM by_harness_model
          ORDER BY events DESC, source_product ASC, model ASC
          LIMIT $${mixParams.length}
       )
       SELECT 'totals'::text AS mix_kind, NULL::text AS source_product, NULL::text AS provider, NULL::text AS model,
              t.events, t.input_tokens, t.output_tokens, t.all_tokens, t.all_tokens_unknown_convention,
              t.sources, t.errors, t.requests, t.cached_read_tokens, t.reasoning_tokens, t.tool_tokens
         FROM totals_row t
       UNION ALL
       SELECT 'overall'::text AS mix_kind, source_product, provider, model, events,
              input_tokens, output_tokens, all_tokens, all_tokens_unknown_convention,
              NULL::bigint, NULL::bigint, NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric
         FROM overall
       UNION ALL
       SELECT 'harness'::text AS mix_kind, source_product, provider, model, events,
              input_tokens, output_tokens, all_tokens, all_tokens_unknown_convention,
              NULL::bigint, NULL::bigint, NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric
         FROM by_harness`,
      mixParams,
    );

    const costQuery = () => this.pool.query(
      `SELECT currency,
              basis,
              COALESCE(SUM(amount), 0) AS amount,
              SUM(events)::bigint AS events
         FROM (
           SELECT u.cost_currency AS currency,
                  u.cost_basis AS basis,
                  u.cost_amount AS amount,
                  u.events
             FROM telemetry_usage_rollups_hourly u
            WHERE u.bucket_hour >= $2
              AND ${usageNarrowing.sql}
              AND u.cost_basis IS NOT NULL
           UNION ALL
           SELECT e.payload->'usage'->'cost'->>'currency'                    AS currency,
                  COALESCE(e.payload->'usage'->'cost'->>'basis', 'estimated') AS basis,
                  COALESCE(SUM(${jsonNumber("e.payload->'usage'->'cost'->>'amount'")}), 0) AS amount,
                  COUNT(*)                                                   AS events
             ${envelopeRead(narrowing, 'e.observed_at >= $1', 'e.observed_at < $2', "e.payload->'usage'->'cost'->>'amount' IS NOT NULL")}
            GROUP BY 1, 2
         ) c
        GROUP BY 1, 2
        ORDER BY 2 ASC, 1 ASC
        LIMIT $${costParams.length}`,
      costParams,
    );

    // 623632b0: coverage is presence, read under the caller's OWN scope.
    const coverageQuery = () => this.presenceRollup(ownScope, { windowDays, limit, now });

    const [sessionSummary, usageMixResult, cost, coverage] = await runBoundedConcurrency<unknown>(
      [sessionSummaryQuery, usageAndMixQuery, costQuery, coverageQuery],
      TELEMETRY_STATS_QUERY_CONCURRENCY,
    ) as unknown as [
      { rows: Record<string, unknown>[] },
      { rows: Record<string, unknown>[] },
      { rows: Record<string, unknown>[] },
      TelemetryPresenceRow[],
    ];

    const sessionRow = sessionSummary.rows.find((r) => r.row_kind === 'totals') ?? {};
    const effortRows = sessionSummary.rows
      .filter((r) => r.row_kind === 'effort')
      .map((r) => ({ effort: r.effort, sessions: r.effort_sessions }));
    const usageRow = usageMixResult.rows.find((r) => r.mix_kind === 'totals') ?? {};
    const overallMixRowsRaw = usageMixResult.rows.filter((r) => r.mix_kind === 'overall');
    const harnessMixRowsRaw = usageMixResult.rows.filter((r) => r.mix_kind === 'harness');
    return this.buildStatsResult(
      windowDays, windowStart, usageRow, sessionRow, effortRows, overallMixRowsRaw, harnessMixRowsRaw, cost.rows, coverage,
    );
  }

  private buildStatsResult(
    windowDays: number,
    windowStart: Date,
    usageRow: Record<string, unknown>,
    sessionRow: Record<string, unknown>,
    effortRows: Record<string, unknown>[],
    overallMixRowsRaw: Record<string, unknown>[],
    harnessMixRowsRaw: Record<string, unknown>[],
    costRows: Record<string, unknown>[],
    coverage: TelemetryPresenceRow[],
  ): TelemetryStats {
    const inputTokens = num(usageRow.input_tokens);
    const outputTokens = num(usageRow.output_tokens);
    const toMixRow = (mix: Record<string, unknown>): TelemetryModelMixRow => {
      const mixInput = num(mix.input_tokens);
      const mixOutput = num(mix.output_tokens);
      return {
        provider: text(mix.provider),
        model: text(mix.model),
        events: num(mix.events),
        inputTokens: mixInput,
        outputTokens: mixOutput,
        totalTokens: mixInput + mixOutput,
        allTokens: num(mix.all_tokens),
        allTokensUnknownConvention: num(mix.all_tokens_unknown_convention),
      };
    };

    return {
      windowDays,
      windowStart: windowStart.toISOString(),
      totals: {
        events: num(usageRow.events),
        sessions: num(sessionRow.sessions),
        sources: num(usageRow.sources),
        errors: num(usageRow.errors),
        requests: num(usageRow.requests),
        inputTokens,
        outputTokens,
        cachedReadTokens: num(usageRow.cached_read_tokens),
        reasoningTokens: num(usageRow.reasoning_tokens),
        toolTokens: num(usageRow.tool_tokens),
        totalTokens: inputTokens + outputTokens,
        allTokens: num(usageRow.all_tokens),
        allTokensUnknownConvention: num(usageRow.all_tokens_unknown_convention),
        shortSessions: num(sessionRow.short_sessions),
        shortSessionEvents: num(sessionRow.short_events),
      },
      shortSession: { ...SHORT_SESSION_RULE },
      modelMix: overallMixRowsRaw.map(toMixRow),
      modelMixByHarness: harnessMixRowsRaw.map((mix) => ({
        sourceProduct: String(mix.source_product),
        ...toMixRow(mix),
      })),
      effortMix: effortMixRows(effortRows),
      cost: costRows.map((entry) => ({
        currency: text(entry.currency),
        basis: String(entry.basis),
        amount: String(entry.amount),
        events: num(entry.events),
      })),
      coverage,
    };
  }

  private toSessionRow(row: Record<string, unknown>, nowMs: number): TelemetrySessionRow {
    const lastSeenAt = iso(row.last_seen_at);
    const inputTokens = num(row.input_tokens);
    const outputTokens = num(row.output_tokens);
    const models = Array.isArray(row.models)
      ? (row.models as unknown[]).filter((m): m is string => typeof m === 'string' && m.length > 0).sort((a, b) => a.localeCompare(b))
      : [];
    return {
      sessionRef: String(row.session_ref),
      connectorId: String(row.connector_id),
      connectorHandle: text(row.connector_handle),
      connectorDisplayName: text(row.connector_display_name),
      sourceProduct: String(row.source_product),
      state: deriveSessionState(nowMs, new Date(lastSeenAt).getTime(), text(row.last_phase)),
      startedAt: iso(row.started_at),
      lastSeenAt,
      lastPhase: text(row.last_phase),
      eventCount: num(row.event_count),
      errorCount: num(row.error_count),
      models,
      efforts: statedEfforts(row.efforts),
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      allTokens: num(row.all_tokens),
      allTokensUnknownConvention: num(row.all_tokens_unknown_convention),
      requests: num(row.requests),
    };
  }
}

/**
 * The effort mix in a fixed order: the closed list's order, then "not
 * stated" (effort null), which is always present, so the share of sessions
 * that stated nothing is said even when it is 0. A row whose value is not on
 * the closed list cannot come from the statement (it reads only listed
 * values) and is dropped here rather than shown.
 */
function effortMixRows(rows: Record<string, unknown>[]): TelemetryEffortMixRow[] {
  const counts = new Map<string | null, number>();
  for (const row of rows) {
    const effort = row.effort === null || row.effort === undefined ? null : statedEffort(row.effort);
    if (effort === null && row.effort !== null && row.effort !== undefined) continue;
    counts.set(effort, (counts.get(effort) ?? 0) + num(row.sessions));
  }
  return [
    ...TELEMETRY_REASONING_EFFORTS
      .filter((effort) => counts.has(effort))
      .map((effort) => ({ effort, sessions: counts.get(effort) ?? 0 })),
    { effort: null, sessions: counts.get(null) ?? 0 },
  ];
}

export const telemetryProjectionService = new TelemetryProjectionService();
