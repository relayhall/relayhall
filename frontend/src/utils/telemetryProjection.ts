/**
 * The TW1c read model, on the client (card `50e74c1d`).
 *
 * ONE module for both surfaces. The Sessions page and the Stats page render
 * different halves of the same projection, and a second copy of the state
 * vocabulary or the fetch shape is how two pages start disagreeing about what
 * `idle` means. So the labels, the fetchers and the polling interval live
 * here and both pages import them.
 *
 * WHY THIS POLLS AND DOES NOT SUBSCRIBE. The ratified §2.6.5 telemetry rule
 * (`backend/src/services/TelemetryService.ts`, verbatim) is that ingest
 * "writes telemetry_frames and nothing else — no task writes, no lease
 * renewal ..., no feed emission". A live WebSocket push for presence would
 * have to be emitted from the ingest path, which is exactly the emission that
 * rule forbids. So these surfaces re-read on an interval using the query
 * client the app already ships — no new transport, and the ingest contract is
 * untouched.
 */
import { authenticatedFetch } from './auth';
import { useDocumentVisible as useSharedDocumentVisible } from './visibilityPolling';
import { dedupeNormalizedHostnames } from '../components/connections/connectorHealth';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Re-read cadence.
 *
 * Deliberately ABOVE a frame interval and well below the staleness window the
 * server derives `stale` from (`TELEMETRY_STALE_MS`, 9 minutes): a source that
 * goes quiet is repainted stale within one poll of the server deciding so, and
 * a live one never flickers because a poll landed between two events.
 */
export const TELEMETRY_POLL_MS = 20_000;

/**
 * Pause telemetry polling when the browser tab is hidden (`document.hidden` /
 * `visibilitychange`) so background tabs do not hammer the projection endpoints.
 * The one implementation lives in `visibilityPolling`; this name stays for the
 * pages that already import it from here.
 */
export function useDocumentVisible(): boolean {
  return useSharedDocumentVisible();
}

/**
 * The Sessions list's page size and window (card `0ac41d40`). The page SENDS
 * both rather than leaning on the server's defaults, so what it says ("in the
 * last 7 days") is what it asked for. They equal the server's defaults today.
 */
export const SESSIONS_PAGE_SIZE = 50;
export const SESSIONS_WINDOW_DAYS = 7;

/** The SHIPPED chip vocabulary (design 7d5c0cdc §10.1). Not extended here. */
export type TelemetryPresenceState = 'active' | 'idle' | 'stale';

/**
 * The session-row vocabulary: four of the seven labels the shipped UI already
 * paints (`TaskDetailPage.LIVENESS_LABELS`). `orphan` is a lease conclusion a
 * reporter session cannot reach; `unknown` and `none` describe the absence of
 * a session, and a row exists here only because events were stored under it.
 */
export type TelemetrySessionState = 'active' | 'idle' | 'stale' | 'finished';

export const PRESENCE_LABELS: Record<TelemetryPresenceState, string> = {
  active: 'Active', idle: 'Idle', stale: 'Stale',
};

export const SESSION_STATE_LABELS: Record<TelemetrySessionState, string> = {
  active: 'Active', idle: 'Idle', stale: 'Stale', finished: 'Finished',
};

/**
 * What each state MEANS, for the reader who has never read the design.
 *
 * These ride as the chip's accessible description rather than as a `title`:
 * a `title` tooltip is mouse-only, and the state word alone ("Stale") does not
 * tell a screen-reader user whether something broke.
 */
export const SESSION_STATE_HINTS: Record<TelemetrySessionState, string> = {
  active: 'reporting now',
  idle: 'reported waiting',
  stale: 'no report inside the staleness window',
  finished: 'the source reported this session ended',
};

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
  allTokensUnknownConventionEvents?: number;
  modelCallDurationMs: number | null;
  tokenEvents: number;
  completeBaseTokenEvents?: number;
  observedEvents: number;
  models: string[];
  requestedModels: string[];
  modelsTruncated?: boolean;
}

export interface TelemetryPresenceRow {
  reportedUsage?: TelemetryReportedUsage;
  connectorId: string;
  connectorHandle: string | null;
  /** The Connector's display name, when its principal has one. */
  connectorDisplayName?: string | null;
  /** Deployment device from connector/telemetry metadata (E1453). */
  device?: string | null;
  deviceSource?: 'manual' | 'reported' | null;
  multipleHostnames?: boolean;
  reportedHostnames?: string[];
  /** Count of active/idle sessions currently in flight for this source (E1453). */
  activeSessionCount?: number;
  accountId: string;
  sourceProduct: string;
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
  state: TelemetryPresenceState;
  basis: 'envelope';
  /** True when this Connector's Service or Principal has been retired. */
  connectorRetired?: boolean;
  connectorFrame: { state: TelemetryPresenceState; receivedAt: string; kind: string } | null;
  /**
   * Telemetry design v3 section 3.3 (TQ4 A): the state of each of the
   * Connector's adapter and collector health rows. Optional so a page served
   * by an older board still renders.
   */
  adapterHealth?: TelemetryAdapterHealthState[];
  /** Card 89796bca: the owning Account, in the wide view only (absent in "My agents"). */
  account?: TelemetryOwningAccount | null;
}

/**
 * Whose sessions a list read covers (card 89796bca, owner ruling E1432):
 * `mine` (the board's default, sent as no parameter) or `all` (everything the
 * reader may see, which is more only for a root login session).
 */
export type TelemetryWhose = 'mine' | 'all';

/** The URL parameter the Sessions tab keeps the wide choice in (absent = mine). */
export const SESSIONS_WHOSE_PARAM = 'whose';

/** `whose` from a URL value: exactly `all`, else mine. */
export function parseWhoseParam(raw: string | null | undefined): TelemetryWhose {
  return raw === 'all' ? 'all' : 'mine';
}

/** The owning Account of a row, as the board names it in the wide view. */
export interface TelemetryOwningAccount {
  id: string;
  displayName: string | null;
  /** True on the reader's own rows. */
  own: boolean;
}

/** What a list read says about the set it answered: the effective `whose` and whether the reader may widen. */
export interface TelemetryWhoseAnswer {
  whose: TelemetryWhose;
  canWiden: boolean;
}

/** The answer's whose fields, read defensively: an older board that names none answered mine. */
function whoseAnswer(body: { whose?: unknown; canWiden?: unknown } | null | undefined): TelemetryWhoseAnswer {
  return { whose: body?.whose === 'all' ? 'all' : 'mine', canWiden: body?.canWiden === true };
}

/** One adapter or collector health row as `GET /telemetry/presence` carries it. */
export interface TelemetryAdapterHealthState {
  source: string;
  status: string;
  reasonCode: string | null;
  lastErrorCode: string | null;
}

/**
 * One health row in words: "collector: healthy", "otlp-http: degraded:
 * OTLP_PRODUCT_NOT_DECLARED". The codes are closed-vocabulary server values,
 * rendered as text only. Card 802d42a3 (E1216): a collector the Connector
 * declares off reads "quota not collected", and one that stopped reporting
 * "no recent report" — neither is a degradation.
 */
export function describeAdapterHealth(health: TelemetryAdapterHealthState): string {
  if (health.status === 'not-collected') return `${health.source}: quota not collected`;
  if (health.status === 'stale') return `${health.source}: no recent report`;
  return health.status === 'degraded' && health.reasonCode
    ? `${health.source}: degraded: ${health.reasonCode}`
    : `${health.source}: ${health.status}`;
}

/** The chip tone for a health status; anything unrecognised reads as unknown. */
export function adapterHealthTone(status: string): 'healthy' | 'degraded' | 'unknown' {
  return status === 'healthy' || status === 'degraded' ? status : 'unknown';
}

/** Active sessions/subagents count for a compact Reporting source tile (E1453). */
export function sourceActiveCount(
  source: Pick<TelemetryPresenceRow, 'activeSessionCount' | 'state' | 'sessionCount'>,
): number {
  if (typeof source.activeSessionCount === 'number' && Number.isFinite(source.activeSessionCount)) {
    return Math.max(0, source.activeSessionCount);
  }
  return source.state === 'stale' ? 0 : source.sessionCount;
}

/** Concise deployment device label for a Reporting source tile (E1453). */
export function formatDeviceLabel(source: { device?: string | null }): string | null {
  const raw = typeof source.device === 'string' ? source.device.trim() : '';
  return raw.length > 0 ? raw : null;
}

/**
 * One collapsed Reporting source tile per Connector (E1492/E1493): combines all
 * reporting channels (`sourceProduct` rows sharing `connectorId`, e.g. `hermes`
 * + `mcp` or `claude-code` + `mcp`) into a single Connector card while preserving
 * per-channel metrics for chips and filter drilldown.
 */
export interface TelemetryConnectorTile {
  connectorId: string;
  connectorHandle: string | null;
  connectorDisplayName: string | null;
  device: string | null;
  deviceSource?: 'manual' | 'reported' | null;
  multipleHostnames?: boolean;
  reportedHostnames?: string[];
  accountId: string;
  account: TelemetryOwningAccount | null;
  primaryProduct: string;
  state: TelemetryPresenceState;
  lastSeenAt: string;
  firstSeenAt: string;
  activeSessionCount: number;
  sessionCount: number;
  eventCount: number;
  errorCount: number;
  channels: TelemetryPresenceRow[];
  connectorRetired: boolean;
  adapterHealth: TelemetryAdapterHealthState[];
  connectorFrame: { state: TelemetryPresenceState; receivedAt: string; kind: string } | null;
  verifiedDevice?: {
    deviceId: string | null;
    bindingState: string;
    availability: string;
    reportingFreshness: string;
    launchReadiness: string;
    launchBlockers: string[];
    visibleDeviceLabel: string | null;
    organizationKey: string;
    serviceStatus?: string | null;
  } | null;
}

const PRESENCE_STATE_RANK: Record<TelemetryPresenceState, number> = {
  active: 0,
  idle: 1,
  stale: 2,
};

function compareConnectorChannels(a: TelemetryPresenceRow, b: TelemetryPresenceRow): number {
  const aMcp = a.sourceProduct === MCP_ACTION_LOG_PRODUCT ? 1 : 0;
  const bMcp = b.sourceProduct === MCP_ACTION_LOG_PRODUCT ? 1 : 0;
  if (aMcp !== bMcp) return aMcp - bMcp;
  const stateDiff = PRESENCE_STATE_RANK[a.state] - PRESENCE_STATE_RANK[b.state];
  if (stateDiff !== 0) return stateDiff;
  const activeDiff = sourceActiveCount(b) - sourceActiveCount(a);
  if (activeDiff !== 0) return activeDiff;
  const seenDiff = Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
  if (seenDiff !== 0) return seenDiff;
  const eventDiff = b.eventCount - a.eventCount;
  if (eventDiff !== 0) return eventDiff;
  return a.sourceProduct.localeCompare(b.sourceProduct);
}

export function collapsePresenceByConnector(sources: readonly TelemetryPresenceRow[]): TelemetryConnectorTile[] {
  const byConnector = new Map<string, TelemetryPresenceRow[]>();
  for (const row of sources) {
    const existing = byConnector.get(row.connectorId);
    if (existing) existing.push(row);
    else byConnector.set(row.connectorId, [row]);
  }
  const tiles: TelemetryConnectorTile[] = [];
  for (const [connectorId, rows] of byConnector.entries()) {
    const channels = [...rows].sort(compareConnectorChannels);
    const byRecency = [...rows].sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
    const primary = channels[0];
    let bestState: TelemetryPresenceState = 'stale';
    let activeSessionCount = 0;
    let sessionCount = 0;
    let eventCount = 0;
    let errorCount = 0;
    let earliestSeenAt = primary.firstSeenAt;
    let connectorFrame: TelemetryConnectorTile['connectorFrame'] = null;
    for (const ch of channels) {
      if (PRESENCE_STATE_RANK[ch.state] < PRESENCE_STATE_RANK[bestState]) {
        bestState = ch.state;
      }
      activeSessionCount += sourceActiveCount(ch);
      sessionCount += ch.sessionCount;
      eventCount += ch.eventCount;
      errorCount += ch.errorCount;
      if (Date.parse(ch.firstSeenAt) < Date.parse(earliestSeenAt)) {
        earliestSeenAt = ch.firstSeenAt;
      }
      if (ch.connectorFrame && (!connectorFrame || Date.parse(ch.connectorFrame.receivedAt) > Date.parse(connectorFrame.receivedAt))) {
        connectorFrame = ch.connectorFrame;
      }
    }
    const connectorDisplayName = rows.find((r) => r.connectorDisplayName)?.connectorDisplayName ?? null;
    const connectorHandle = rows.find((r) => r.connectorHandle)?.connectorHandle ?? null;
    const deviceRow = byRecency.find((r) => formatDeviceLabel(r) !== null);
    const device = deviceRow ? formatDeviceLabel(deviceRow) : null;
    const deviceSource = deviceRow?.deviceSource ?? rows.find((r) => r.deviceSource)?.deviceSource ?? null;
    const reportedHostnames = dedupeNormalizedHostnames(rows.flatMap((r) => r.reportedHostnames ?? []));
    const multipleHostnames = reportedHostnames.length > 1
      || (rows.some((r) => r.multipleHostnames === true) && rows.every((r) => (r.reportedHostnames ?? []).length === 0));
    const account = rows.find((r) => r.account)?.account ?? null;
    const adapterHealth = rows.find((r) => r.adapterHealth && r.adapterHealth.length > 0)?.adapterHealth ?? [];
    const connectorRetired = rows.some((r) => r.connectorRetired === true);
    tiles.push({
      connectorId,
      connectorHandle,
      connectorDisplayName,
      device,
      deviceSource,
      multipleHostnames,
      reportedHostnames,
      accountId: primary.accountId,
      account,
      primaryProduct: primary.sourceProduct,
      state: bestState,
      lastSeenAt: byRecency[0].lastSeenAt,
      firstSeenAt: earliestSeenAt,
      activeSessionCount,
      sessionCount,
      eventCount,
      errorCount,
      channels,
      connectorRetired,
      adapterHealth,
      connectorFrame: bestState === 'active' ? null : connectorFrame,
    });
  }
  return tiles;
}

export type TelemetrySessionTaskLinkSource = 'mcp_read' | 'mcp_write' | 'envelope_correlation';

export interface TelemetrySessionTaskLinkDetail {
  taskId: string;
  linkSource: TelemetrySessionTaskLinkSource;
  firstLinkedAt: string;
  lastLinkedAt: string;
  lastWriteAt: string | null;
}

export type TelemetryChannelBindingSource =
  | 'mcp_bootstrap_attestation'
  | 'envelope_pair_attestation'
  | 'operator_verified';

export interface TelemetryConnectedSession {
  linkId: string;
  connectorId: string;
  sourceProduct: string;
  sessionRef: string;
  bindingSource: TelemetryChannelBindingSource;
  firstLinkedAt: string;
  lastLinkedAt: string;
  state: TelemetrySessionState | null;
  models: string[];
  efforts: string[];
  totalTokens: number | null;
  allTokens: number | null;
  allTokensUnknownConvention: number | null;
  linkedTasks: string[];
  linkDetails: TelemetrySessionTaskLinkDetail[];
  sharedTaskCount: number;
}

export type SessionLinkageFilter = 'all' | 'verified' | 'unmatched';

export const TASK_LINK_SOURCE_LABELS: Record<TelemetrySessionTaskLinkSource, string> = {
  mcp_write: 'MCP write',
  mcp_read: 'MCP read',
  envelope_correlation: 'Telemetry 1.2',
};

export const CHANNEL_BINDING_SOURCE_LABELS: Record<TelemetryChannelBindingSource, string> = {
  mcp_bootstrap_attestation: 'Bootstrap attestation',
  envelope_pair_attestation: 'Envelope attestation',
  operator_verified: 'Operator verified',
};

export interface TelemetrySessionRow {
  reportedUsage?: TelemetryReportedUsage;
  sessionRef: string;
  connectorId: string;
  connectorHandle: string | null;
  /** The Connector's display name, when its principal has one. */
  connectorDisplayName?: string | null;
  sourceProduct: string;
  state: TelemetrySessionState;
  startedAt: string;
  lastSeenAt: string;
  lastPhase: string | null;
  eventCount: number;
  errorCount: number;
  models: string[];
  /** Slice S-D2: the reasoning efforts the session stated (closed list). Absent from an older board. */
  efforts?: string[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Slice S-D2: each token counted once by provider. Absent from an older board. */
  allTokens?: number;
  allTokensUnknownConvention?: number;
  requests: number;
  /**
   * Telemetry design v3 section 4.3 (plane 1, item 5): the Tasks this session
   * is linked to that the reader may read. Optional so a page served by an
   * older board still renders.
   */
  linkedTasks?: string[];
  /** Task-link provenance details (`mcp_write`, `mcp_read`, `envelope_correlation`). */
  linkDetails?: TelemetrySessionTaskLinkDetail[];
  /** Verified cross-channel peer sessions backed by prospective attestation. */
  connectedSessions?: TelemetryConnectedSession[];
  /** Card 89796bca: the owning Account, in the wide view only (absent in "My agents"). */
  account?: TelemetryOwningAccount | null;
}

export function sessionHasVerifiedCrossChannelLink(session: TelemetrySessionRow): boolean {
  return Array.isArray(session.connectedSessions) && session.connectedSessions.length > 0;
}

export function sessionIsUnmatched(session: TelemetrySessionRow): boolean {
  if (sessionHasVerifiedCrossChannelLink(session)) return false;
  // Older boards or payloads without cross-channel linkage fields never invent an Unmatched badge.
  if (session.connectedSessions === undefined && session.linkDetails === undefined) return false;
  if (session.sourceProduct === MCP_ACTION_LOG_PRODUCT) {
    // An MCP session with no connected native usage peer is unmatched for native model/token attribution.
    return true;
  }
  return (session.linkedTasks?.length ?? 0) === 0;
}

/**
 * The closed reasoning-effort list (envelope 1.1, owner answer Q4 = A), in its
 * own order. The pages show an effort ONLY when it is on this list: a value a
 * board sent that is not on it is never painted, and no effort is guessed.
 */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** The stated efforts of a row, closed-list order, anything else dropped. */
export function statedEfforts(values: unknown): ReasoningEffort[] {
  if (!Array.isArray(values)) return [];
  return REASONING_EFFORTS.filter((effort) => values.includes(effort));
}

/** One stated effort, or null. */
export function statedEffort(value: unknown): ReasoningEffort | null {
  return (REASONING_EFFORTS as readonly unknown[]).includes(value) ? (value as ReasoningEffort) : null;
}

/**
 * Who reported a source or a session, as a person reads it: the Connector's
 * display name, then its handle, then its id. One helper so the Sessions and
 * Stats pages cannot name the same Connector two different ways.
 */
export function reporterName(row: {
  connectorId: string;
  connectorHandle: string | null;
  connectorDisplayName?: string | null;
}): string {
  return row.connectorDisplayName || row.connectorHandle || row.connectorId;
}

/**
 * What makes a session SHORT (card `0ac41d40`), as the SERVER reports it, so
 * the page states the rule from the values that applied it rather than from a
 * second copy. Short: at most `maxEvents` events, last seen less than
 * `minDurationMs` after it started, and no model and no tokens at all.
 */
export interface TelemetryShortSessionRule {
  maxEvents: number;
  minDurationMs: number;
}

/** One page of the Sessions list. Page 1 carries the full-window counts; later pages omit them (null). */
export interface TelemetrySessionCounts {
  hiddenCount: number;
  shortCount: number;
  total: number;
  shortSession: TelemetryShortSessionRule | null;
}

export interface TelemetrySessionPage {
  sessions: TelemetrySessionRow[];
  /** Short sessions withheld from this list (0 when they are shown), or null on offset > 0. */
  hiddenCount: number | null;
  /** Short sessions in the window and filters, shown or not, or null on offset > 0. */
  shortCount: number | null;
  /** Rows the list holds under the current filters and toggle, across every page (null on offset > 0). */
  total: number | null;
  offset: number;
  /** The next page's offset, or null on the last page / cursor mode. */
  nextOffset: number | null;
  /** Opaque keyset cursor for the next page, or null when on the last page / older board. */
  nextCursor: string | null;
  /** The rule as the server applied it; null from a board that does not report one. */
  shortSession: TelemetryShortSessionRule | null;
  /** Card 89796bca: the set the board answered, and whether this reader may widen it. */
  whose: TelemetryWhose;
  canWiden: boolean;
}

/** What the Sessions page asks for. Filters are omitted when unset. */
export interface TelemetrySessionQuery {
  includeUsage?: boolean;
  /** Card 89796bca: sent only when `all`; mine is the board's default. */
  whose?: TelemetryWhose;
  cursor?: string;
  offset?: number;
  limit?: number;
  windowDays?: number;
  includeTotals?: boolean;
  includeShort?: boolean;
  connectorId?: string;
  sourceProduct?: string;
}

/**
 * The short-session rule in words, from the server's values:
 * "at most 3 events, under 2 minutes, with no model and no tokens".
 */
export function describeShortSession(rule: TelemetryShortSessionRule): string {
  const seconds = Math.round(rule.minDurationMs / 1000);
  const span = seconds % 60 === 0
    ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}`
    : `${seconds} seconds`;
  return `at most ${rule.maxEvents} event${rule.maxEvents === 1 ? '' : 's'}, under ${span}, `
    + 'with no model and no tokens';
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
  /** Slice S-D2: the effort this row stated; null or absent when it stated none. */
  reasoningEffort?: string | null;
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
  allTokens?: number | null;
  allTokensUnknownConvention?: number | null;
  allTokensConventionUnknown?: boolean;
  contextUtilization: number | null;
}

/**
 * The MCP action log's closed error vocabulary (card `ab8f78e9`), as the
 * server stores it (`McpActionLog.MCP_ACTION_ERROR_CODES`), with the words the
 * page shows for each. A code this table does not name is shown verbatim.
 */
export const MCP_ACTION_ERROR_LABELS: Record<string, string> = {
  tool_refused: 'Refused by the tool',
  bad_request: 'Bad request',
  unauthenticated: 'Not authenticated',
  forbidden: 'Forbidden',
  not_found: 'Not found',
  conflict: 'Conflict',
  rate_limited: 'Rate limited',
  rejected: 'Rejected',
  unavailable: 'Unavailable',
  server_error: 'Server error',
  internal: 'Internal error',
};

/** The product whose sessions carry an action log: the board's own MCP server. */
export const MCP_ACTION_LOG_PRODUCT = 'mcp';

/**
 * Card 8da753a7: an `mcp` session row is presence from the board's own MCP
 * calls. It carries no model or tokens by design; those come from the
 * harness's own telemetry source (for example `claude-code`).
 */
export const MCP_PRESENCE_NOTE =
  'MCP board calls report activity. For models and tokens, check the native runtime reporter and its adapter health.';

/**
 * One MCP tool call in a session's action log (card `ab8f78e9`, owner ruling
 * E91): tool, allowlisted target, outcome, duration, time. Never arguments.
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
  truncated: boolean;
  /** The session's MCP action log, newest first. Absent from an older server. */
  actions?: TelemetrySessionAction[];
  actionsTruncated?: boolean;
}

/** An action's outcome in words: "OK", or the closed error code's label. */
export function describeActionOutcome(action: Pick<TelemetrySessionAction, 'outcome' | 'errorCode'>): string {
  if (action.outcome === 'ok') return 'OK';
  const code = action.errorCode ?? '';
  return `Error: ${MCP_ACTION_ERROR_LABELS[code] ?? (code || 'unknown')}`;
}

export interface TelemetryStats {
  windowDays: number;
  windowStart: string;
  totals: {
    events: number; sessions: number; sources: number; errors: number; requests: number;
    inputTokens: number; outputTokens: number; cachedReadTokens: number;
    reasoningTokens: number; toolTokens: number; totalTokens: number;
    /**
     * Card `0ac41d40`: how many of `sessions` are short and how many of
     * `events` they hold. `sessions` and `events` INCLUDE them. Optional only
     * so a page served by an older board still renders.
     */
    shortSessions?: number;
    shortSessionEvents?: number;
    /**
     * Slice S-D2 (owner answer Q3 = A): each token counted once by provider,
     * and the part of it whose provider convention is unknown. Optional so a
     * page served by an older board still renders.
     */
    allTokens?: number;
    allTokensUnknownConvention?: number;
  };
  shortSession?: TelemetryShortSessionRule;
  modelMix: Array<{
    provider: string | null; model: string | null; events: number;
    inputTokens: number; outputTokens: number; totalTokens: number;
    allTokens?: number; allTokensUnknownConvention?: number;
  }>;
  modelMixByHarness?: Array<{
    sourceProduct: string; provider: string | null; model: string | null; events: number;
    inputTokens: number; outputTokens: number; totalTokens: number;
    allTokens?: number; allTokensUnknownConvention?: number;
  }>;
  /**
   * Slice S-D2: sessions per stated effort, closed-list order, then
   * `effort: null` for the sessions that stated none. Absent from an older board.
   */
  effortMix?: Array<{ effort: string | null; sessions: number }>;
  cost: Array<{ currency: string | null; basis: string; amount: string; events: number }>;
  coverage: TelemetryPresenceRow[];
}

/**
 * One reader for every projection route.
 *
 * A non-2xx is thrown, never rendered as empty: an authorization refusal and
 * "nothing reported yet" are different facts, and a page that showed the
 * documented empty state for a 403 would tell an operator their reporters had
 * stopped when the truth is that their credential cannot read them.
 */
export class TelemetryApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown> | null;

  constructor(
    message: string,
    status: number,
    code: string | null = null,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = 'TelemetryApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function readProjection<T>(path: string, signal?: AbortSignal): Promise<T> {
  const url = `${API_BASE_URL}${path}`;
  const response = signal ? await authenticatedFetch(url, { signal }) : await authenticatedFetch(url);
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const message = typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : `Telemetry read failed (${response.status})`;
    const code = typeof body?.code === 'string' ? body.code : null;
    const details = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    throw new TelemetryApiError(message, response.status, code, details);
  }
  return body as T;
}

async function mutateProjection<T>(path: string, method: 'POST' | 'PATCH', payload: unknown): Promise<T> {
  const url = `${API_BASE_URL}${path}`;
  const response = await authenticatedFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const message = typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : `Pricing action failed (${response.status})`;
    const code = typeof body?.code === 'string' ? body.code : null;
    const details = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    throw new TelemetryApiError(message, response.status, code, details);
  }
  return body as T;
}

/**
 * The reporting sources. `whose` (card 89796bca) is sent only when `all`: the
 * Sessions page follows its switch, and the Stats page asks for `all` so its
 * health column covers the same sources as its coverage table (V-164 C1).
 */
export async function fetchPresence(
  query: { whose?: TelemetryWhose; includeUsage?: boolean } = {},
): Promise<{ sources: TelemetryPresenceRow[]; sourceUsageContext?: string } & TelemetryWhoseAnswer> {
  const params = new URLSearchParams();
  if (query.whose === 'all') params.set('whose', 'all');
  if (query.includeUsage) params.set('includeUsage', 'true');
  const body = await readProjection<{
    sources?: TelemetryPresenceRow[]; whose?: unknown; canWiden?: unknown; sourceUsageContext?: unknown;
  }>(
    params.size > 0 ? `/telemetry/presence?${params.toString()}` : '/telemetry/presence');
  const context = body.sourceUsageContext;
  return {
    sources: Array.isArray(body.sources) ? body.sources : [],
    ...whoseAnswer(body),
    ...(typeof context === 'string' && /^[a-f0-9]{64}$/.test(context) ? { sourceUsageContext: context } : {}),
  };
}

type SourceUsageRequest = {
  whose: TelemetryWhose; connectorId: string; sourceProduct: string; sourceUsageContext: string;
};
type SourceUsagePage = Pick<SourceUsageRequest, 'connectorId' | 'sourceProduct'> & {
  reportedUsage: TelemetryReportedUsage;
  anchor: string;
  scopeTag: string;
  nextBefore: string | null;
};

const SOURCE_USAGE_RECOVERY_PAGES = 40;
const SOURCE_USAGE_MODEL_CAP = 64;
const SOURCE_USAGE_METRICS = [
  'inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens',
  'reasoningTokens', 'toolTokens', 'totalTokens', 'allTokens',
  'allTokensUnknownConvention', 'modelCallDurationMs',
] as const;

function sumSourceUsage(left: TelemetryReportedUsage, right: TelemetryReportedUsage): TelemetryReportedUsage {
  const result = { ...left };
  for (const name of SOURCE_USAGE_METRICS) {
    const first = left[name];
    const second = right[name];
    result[name] = first === null && second === null ? null : (first ?? 0) + (second ?? 0);
  }
  result.observedEvents += right.observedEvents;
  result.tokenEvents += right.tokenEvents;
  result.completeBaseTokenEvents = (left.completeBaseTokenEvents ?? 0) + (right.completeBaseTokenEvents ?? 0);
  result.allTokensUnknownConventionEvents =
    (left.allTokensUnknownConventionEvents ?? 0) + (right.allTokensUnknownConventionEvents ?? 0);
  const models = [...new Set([...left.models, ...right.models])].sort();
  const requested = [...new Set([...left.requestedModels, ...right.requestedModels])].sort();
  result.models = models.slice(0, SOURCE_USAGE_MODEL_CAP);
  result.requestedModels = requested.slice(0, SOURCE_USAGE_MODEL_CAP);
  result.modelsTruncated = Boolean(left.modelsTruncated || right.modelsTruncated
    || models.length > SOURCE_USAGE_MODEL_CAP || requested.length > SOURCE_USAGE_MODEL_CAP);
  return result;
}

/** Recover an exact selected channel. Unfinished pages never become visible totals. */
export async function recoverSourceUsage(
  query: SourceUsageRequest,
  signal: AbortSignal,
  onProgress: (observedEvents: number) => void,
  canReadPage: () => boolean = () => true,
): Promise<{ usage: TelemetryReportedUsage; anchor: string } | null> {
  let last: SourceUsagePage | undefined;
  let total: TelemetryReportedUsage | undefined;
  for (let index = 0; index < SOURCE_USAGE_RECOVERY_PAGES; index += 1) {
    if (signal.aborted || !canReadPage()) return null;
    const params = new URLSearchParams({
      includeUsage: 'true',
      usageConnectorId: query.connectorId,
      usageSourceProduct: query.sourceProduct,
    });
    if (query.whose === 'all') params.set('whose', 'all');
    if (last?.nextBefore) {
      params.set('usageAnchor', last.anchor);
      params.set('usageBefore', last.nextBefore);
      params.set('usageScope', last.scopeTag);
    }
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 2_500);
    let response: { sourceUsage?: SourceUsagePage; whose?: TelemetryWhose; sourceUsageContext?: string };
    try {
      response = await readProjection(`/telemetry/presence?${params.toString()}`, request.signal);
    } finally {
      signal.removeEventListener('abort', cancel);
      clearTimeout(timeout);
    }
    const page = response.sourceUsage;
    if (request.signal.aborted || response.whose !== query.whose
      || response.sourceUsageContext !== query.sourceUsageContext || !page
      || page.connectorId !== query.connectorId || page.sourceProduct !== query.sourceProduct
      || !page.reportedUsage || typeof page.anchor !== 'string' || typeof page.scopeTag !== 'string'
      || (last && (last.anchor !== page.anchor || last.scopeTag !== page.scopeTag))
      || (page.nextBefore !== null && (typeof page.nextBefore !== 'string'
        || page.nextBefore >= (last?.nextBefore ?? page.anchor.replace('Z', '000Z'))))) return null;
    total = total ? sumSourceUsage(total, page.reportedUsage) : page.reportedUsage;
    onProgress(total.observedEvents);
    if (page.nextBefore === null) return { usage: total, anchor: page.anchor };
    last = page;
  }
  return null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * One page of the Sessions list (card `0ac41d40`).
 *
 * Every parameter the page means is SENT — the offset, the page size, the
 * window — and the toggle and filters only when set, so an unset filter is
 * never a request for an empty one. The counts are read defensively: a
 * missing count is 0 and a missing next offset is the last page, so a board
 * that does not report them degrades to one page of rows rather than to a
 * broken page.
 */
export async function fetchSessions(query: TelemetrySessionQuery = {}): Promise<TelemetrySessionPage> {
  const params = new URLSearchParams({
    limit: String(query.limit ?? SESSIONS_PAGE_SIZE),
    windowDays: String(query.windowDays ?? SESSIONS_WINDOW_DAYS),
  });
  if (query.cursor) {
    params.set('cursor', query.cursor);
  } else {
    params.set('offset', String(query.offset ?? 0));
  }
  if (query.includeUsage) params.set('includeUsage', 'true');
  if (query.includeTotals === false) params.set('includeTotals', 'false');
  else if (query.includeTotals === true) params.set('includeTotals', 'true');
  if (query.includeShort) params.set('includeShort', 'true');
  if (query.connectorId) params.set('connectorId', query.connectorId);
  if (query.sourceProduct) params.set('sourceProduct', query.sourceProduct);
  if (query.whose === 'all') params.set('whose', 'all');
  const body = await readProjection<Partial<TelemetrySessionPage>>(`/telemetry/sessions?${params.toString()}`);
  const sessions = Array.isArray(body.sessions) ? body.sessions : [];
  const nextOffset = typeof body.nextOffset === 'number' && body.nextOffset > 0 ? body.nextOffset : null;
  const nextCursor = typeof body.nextCursor === 'string' && body.nextCursor.length > 0 ? body.nextCursor : null;
  const countOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  return {
    sessions,
    hiddenCount: countOrNull(body.hiddenCount),
    shortCount: countOrNull(body.shortCount),
    total: countOrNull(body.total),
    offset: count(body.offset),
    nextOffset,
    nextCursor,
    shortSession: body.shortSession && typeof body.shortSession.maxEvents === 'number'
      && typeof body.shortSession.minDurationMs === 'number'
      ? body.shortSession
      : null,
    ...whoseAnswer(body),
  };
}

/** Split lightweight session counts (`GET /api/telemetry/sessions/counts`). */
export async function fetchSessionsCounts(
  query: Pick<TelemetrySessionQuery, 'windowDays' | 'includeShort' | 'connectorId' | 'sourceProduct' | 'whose'> = {},
): Promise<TelemetrySessionCounts> {
  const params = new URLSearchParams({
    windowDays: String(query.windowDays ?? SESSIONS_WINDOW_DAYS),
  });
  if (query.includeShort) params.set('includeShort', 'true');
  if (query.connectorId) params.set('connectorId', query.connectorId);
  if (query.sourceProduct) params.set('sourceProduct', query.sourceProduct);
  if (query.whose === 'all') params.set('whose', 'all');
  const body = await readProjection<Partial<TelemetrySessionCounts>>(`/telemetry/sessions/counts?${params.toString()}`);
  return {
    hiddenCount: count(body.hiddenCount),
    shortCount: count(body.shortCount),
    total: count(body.total),
    shortSession: body.shortSession && typeof body.shortSession.maxEvents === 'number'
      && typeof body.shortSession.minDurationMs === 'number'
      ? body.shortSession
      : null,
  };
}

/**
 * A session is addressed by its TRIPLE. The parameter is one object rather
 * than three strings so a call site cannot silently pass them in the wrong
 * order, and so that a caller holding only the pseudonym does not compile.
 */
export function fetchSession(key: {
  sessionRef: string; connectorId: string; sourceProduct: string;
}): Promise<TelemetrySessionDetail> {
  const query = new URLSearchParams({
    connectorId: key.connectorId,
    sourceProduct: key.sourceProduct,
  });
  return readProjection(
    `/telemetry/sessions/${encodeURIComponent(key.sessionRef)}?${query.toString()}`);
}

export async function revokeSessionChannelLink(linkId: string): Promise<void> {
  const response = await authenticatedFetch(
    `${API_BASE_URL}/telemetry/session-links/${encodeURIComponent(linkId)}/revoke`,
    { method: 'POST' },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const message = typeof body?.error === 'string' && body.error.length > 0
      ? body.error
      : `Failed to revoke session link (${response.status})`;
    const code = typeof body?.code === 'string' ? body.code : null;
    const details = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    throw new TelemetryApiError(message, response.status, code, details);
  }
}

export interface StatsSliceFilterParams {
  accounts?: string[];
  groups?: string[];
  connector?: string | null;
  model?: string | null;
  harness?: string | null;
}

function appendSliceFilters(params: URLSearchParams, filters?: StatsSliceFilterParams): void {
  if (!filters) return;
  if (filters.accounts && filters.accounts.length > 0) params.set('account', filters.accounts.join(','));
  if (filters.groups && filters.groups.length > 0) params.set('group', filters.groups.join(','));
  if (filters.connector) params.set('connector', filters.connector);
  if (filters.model) params.set('model', filters.model);
  if (filters.harness) params.set('harness', filters.harness);
}

export function fetchStats(windowDays?: number, filters?: StatsSliceFilterParams): Promise<TelemetryStats> {
  const params = new URLSearchParams();
  if (windowDays) params.set('windowDays', String(windowDays));
  appendSliceFilters(params, filters);
  const qs = params.toString();
  return readProjection(`/telemetry/stats${qs ? `?${qs}` : ''}`);
}

export type TelemetrySeriesRange = '24h' | '7d' | '30d' | '90d' | '365d' | 'all';
export type TelemetrySeriesBy = 'harness' | 'connector' | 'provider' | 'model' | 'account' | 'group';
export type TelemetrySeriesGrain = 'hour' | '6h' | 'day' | 'week' | 'month';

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

export interface TelemetrySeriesEntry {
  key: string | null;
  label: string;
  unstated: boolean;
  folded: boolean;
  points: TelemetrySeriesPoint[];
}

export interface TelemetrySessionsSeriesPoint {
  bucket: string;
  value: number | null;
}

export interface TelemetrySessionsSeriesEntry {
  key: string | null;
  label: string;
  folded: boolean;
  points: TelemetrySessionsSeriesPoint[];
}

export interface TelemetryCostSeriesPoint {
  bucket: string;
  partial: boolean;
  amount: string;
  events: number;
}

export interface TelemetryCostSeriesEntry {
  currency: string | null;
  basis: string;
  points: TelemetryCostSeriesPoint[];
}

export interface TelemetryStatsSeries {
  success: true;
  scope: string;
  range: TelemetrySeriesRange;
  by: TelemetrySeriesBy;
  grain: TelemetrySeriesGrain;
  from: string;
  to: string;
  buckets: string[];
  series: TelemetrySeriesEntry[];
  sessions: {
    unit: 'active-sessions' | 'session-days' | null;
    definition: string;
    recordedFrom: string | null;
    series: TelemetrySessionsSeriesEntry[];
  };
  cost: TelemetryCostSeriesEntry[];
  costSeriesOmitted: number;
}

export const TELEMETRY_SERIES_RANGES: ReadonlyArray<{
  value: TelemetrySeriesRange;
  label: string;
  announce: string;
}> = [
  { value: '24h', label: '24h', announce: '24 hours' },
  { value: '7d', label: '7d', announce: '7 days' },
  { value: '30d', label: '30d', announce: '30 days' },
  { value: '90d', label: '90d', announce: '90 days' },
  { value: '365d', label: 'Year', announce: '1 year' },
  { value: 'all', label: 'All', announce: 'all time' },
];

export const TELEMETRY_SERIES_BY: ReadonlyArray<{
  value: TelemetrySeriesBy;
  label: string;
  announce: string;
}> = [
  { value: 'harness', label: 'Harness', announce: 'harness' },
  { value: 'connector', label: 'Connector', announce: 'connector' },
  { value: 'provider', label: 'Provider', announce: 'provider' },
  { value: 'model', label: 'Model', announce: 'model' },
];

export const TELEMETRY_SERIES_BY_ESTATE: ReadonlyArray<{
  value: TelemetrySeriesBy;
  label: string;
  announce: string;
}> = [
  ...TELEMETRY_SERIES_BY,
  { value: 'account', label: 'Account', announce: 'account' },
  { value: 'group', label: 'Group', announce: 'group' },
];

const SERIES_RANGE_SET = new Set<string>(TELEMETRY_SERIES_RANGES.map((entry) => entry.value));
const SERIES_BY_SET = new Set<string>(TELEMETRY_SERIES_BY.map((entry) => entry.value));
const SERIES_BY_ESTATE_SET = new Set<string>(TELEMETRY_SERIES_BY_ESTATE.map((entry) => entry.value));

export function parseSeriesRangeParam(raw: string | null | undefined): TelemetrySeriesRange {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (normalized === 'year') return '365d';
  if (SERIES_RANGE_SET.has(normalized)) return normalized as TelemetrySeriesRange;
  return '30d';
}

export function parseSeriesByParam(raw: string | null | undefined, isEstate = false): TelemetrySeriesBy {
  const normalized = (raw ?? '').trim().toLowerCase();
  const allowed = isEstate ? SERIES_BY_ESTATE_SET : SERIES_BY_SET;
  if (allowed.has(normalized)) return normalized as TelemetrySeriesBy;
  return 'harness';
}

export function seriesStaleTimeMs(range: TelemetrySeriesRange): number {
  if (range === '24h') return 60_000;
  if (range === '7d') return 300_000;
  return 900_000;
}

export function statsWindowDaysForRange(range: TelemetrySeriesRange): number {
  if (range === '24h') return 1;
  if (range === '7d') return 7;
  if (range === '30d') return 30;
  return 90;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatBucketLabel(
  bucketIso: string,
  grain: TelemetrySeriesGrain,
  variant: 'short' | 'full' = 'short',
): string {
  const date = new Date(bucketIso);
  if (Number.isNaN(date.getTime())) return bucketIso;
  const month = SHORT_MONTHS[date.getUTCMonth()];
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();
  const hour = pad2(date.getUTCHours());
  if (grain === 'hour') {
    return variant === 'full' ? `${month} ${day} ${hour}:00 UTC` : `${hour}:00`;
  }
  if (grain === '6h') {
    return variant === 'full' ? `${month} ${day} ${hour}:00 UTC` : `${month} ${day} ${hour}h`;
  }
  if (grain === 'month') {
    return `${month} ${year}`;
  }
  return variant === 'full' ? `${month} ${day}, ${year}` : `${month} ${day}`;
}

export function formatSharePercent(part: number, total: number): string {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0 || part <= 0) return '0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

export function fetchStatsSeries(
  range: TelemetrySeriesRange,
  by: TelemetrySeriesBy,
  filters?: StatsSliceFilterParams,
): Promise<TelemetryStatsSeries> {
  const params = new URLSearchParams({ range, by });
  appendSliceFilters(params, filters);
  return readProjection(`/telemetry/stats/series?${params.toString()}`);
}

// ─────────────────────────────── Stats & Analytics v2 (S5/S6) ──────────────────────────────

export interface StatsSubjectAccount {
  id: string;
  handle: string | null;
  displayName: string | null;
  kind: string;
  homeGroupId: string | null;
}

export interface StatsSubjectGroup {
  id: string;
  name: string;
  memberCount: number;
}

export interface StatsSubjectsResponse {
  success: true;
  audience: 'estate' | 'own';
  accounts: StatsSubjectAccount[];
  groups: StatsSubjectGroup[];
  truncated: boolean;
}

export async function fetchStatsSubjects(): Promise<StatsSubjectsResponse> {
  const body = await readProjection<Partial<StatsSubjectsResponse>>('/stats/subjects');
  if (
    (body?.audience !== 'estate' && body?.audience !== 'own')
    || !Array.isArray(body.accounts)
    || !Array.isArray(body.groups)
  ) {
    throw new TelemetryApiError('Unexpected /stats/subjects response', 500, 'INVALID_RESPONSE');
  }
  return body as StatsSubjectsResponse;
}

export type WorkStatsBy = 'metric' | 'account' | 'group' | 'connector' | 'project';

export const WORK_STATS_BY_OWN: ReadonlyArray<{ value: WorkStatsBy; label: string }> = [
  { value: 'metric', label: 'Metric' },
  { value: 'connector', label: 'Connector' },
  { value: 'project', label: 'Project' },
];

export const WORK_STATS_BY_ESTATE: ReadonlyArray<{ value: WorkStatsBy; label: string }> = [
  { value: 'metric', label: 'Metric' },
  { value: 'account', label: 'Account' },
  { value: 'group', label: 'Group' },
  { value: 'connector', label: 'Connector' },
  { value: 'project', label: 'Project' },
];

export function parseWorkByParam(raw: string | null | undefined, isEstate = false): WorkStatsBy {
  const normalized = (raw ?? '').trim().toLowerCase();
  const options = isEstate ? WORK_STATS_BY_ESTATE : WORK_STATS_BY_OWN;
  const match = options.find((o) => o.value === normalized);
  return match ? match.value : 'metric';
}

export interface WorkDayMeta {
  day: string;
  origin: 'live' | 'frozen' | 'backfilled' | 'unrecorded';
  gap: boolean;
}

export interface WorkStatsSeriesPoint {
  bucket: string;
  partial: boolean;
  value: number | null;
}

export interface WorkStatsSeriesLine {
  key: string | null;
  label: string;
  unstated: boolean;
  folded: boolean;
  points: WorkStatsSeriesPoint[];
}

export interface WorkStatsTotals {
  tasksCreated: number;
  tasksCompleted: number;
  reportsCreated: number;
  reportsWithHandover: number;
  comments: number;
  handovers: number;
  mcpActions: number | null;
  mcpActionErrors: number | null;
  knowledgeNotes: number;
  knowledgeDocuments: number;
  knowledgeSearches: number;
  activeProjects: number;
  openProjects: number;
}

export interface WorkActionByToolRow {
  toolName: string;
  actions: number;
  errors: number;
}

export interface WorkProjectRow {
  projectId: string | null;
  name: string;
  tasksCreated: number;
  tasksCompleted: number;
  reportsCreated: number;
  reportsWithHandover: number;
  comments: number;
  handovers: number;
  mcpActions: number;
  knowledgeNotes: number;
  knowledgeDocuments: number;
  total: number;
}

export interface WorkStatsResponse {
  success: true;
  audience: 'estate' | 'own';
  range: TelemetrySeriesRange;
  by: WorkStatsBy;
  grain: 'day' | 'week' | 'month';
  from: string;
  to: string;
  recordedFrom: string | null;
  frozenThrough: string | null;
  backfilledThrough: string | null;
  hasBackfilledDays: boolean;
  hasGapDays: boolean;
  buckets: string[];
  days: WorkDayMeta[];
  series: WorkStatsSeriesLine[];
  totals: WorkStatsTotals;
  actionsByTool: WorkActionByToolRow[];
  projects: WorkProjectRow[];
  unattributedCount: number;
}

export interface WorkQueryOptions {
  range: TelemetrySeriesRange;
  by: WorkStatsBy;
  accounts?: string[];
  groups?: string[];
  connector?: string | null;
  project?: string | null;
  action?: string | null;
}

export async function fetchWorkStats(opts: WorkQueryOptions): Promise<WorkStatsResponse> {
  const params = new URLSearchParams({ range: opts.range, by: opts.by });
  if (opts.accounts && opts.accounts.length > 0) params.set('account', opts.accounts.join(','));
  if (opts.groups && opts.groups.length > 0) params.set('group', opts.groups.join(','));
  if (opts.connector) params.set('connector', opts.connector);
  if (opts.project) params.set('project', opts.project);
  if (opts.action) params.set('action', opts.action);
  const body = await readProjection<Partial<WorkStatsResponse>>(`/stats/work?${params.toString()}`);
  if (
    !body?.totals
    || typeof body.totals.tasksCreated !== 'number'
    || !Array.isArray(body.series)
    || !Array.isArray(body.buckets)
  ) {
    throw new TelemetryApiError('Unexpected /stats/work response', 500, 'INVALID_RESPONSE');
  }
  return body as WorkStatsResponse;
}

export interface CompareSubjectRow {
  subject: string;
  kind: 'account' | 'group';
  id: string;
  label: string;
  memberCount: number | null;
  ai: {
    events: number;
    errors: number;
    requests: number;
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    allTokens: number;
    allTokensUnknownConvention: number;
    cost: Array<{ currency: string | null; basis: string; amount: string; events: number }>;
  };
  work: WorkStatsTotals;
}

export interface CompareStatsResponse {
  success: true;
  audience: 'estate' | 'own';
  range: TelemetrySeriesRange;
  from: string;
  to: string;
  overlap: boolean;
  overlapNote: string | null;
  membershipNote: string;
  hasBackfilledDays: boolean;
  hasGapDays: boolean;
  subjects: CompareSubjectRow[];
}

export function fetchCompareStats(subjects: string[], range: TelemetrySeriesRange): Promise<CompareStatsResponse> {
  const params = new URLSearchParams({ range });
  for (const s of subjects) params.append('subject', s);
  return readProjection(`/stats/compare?${params.toString()}`);
}

const UUID_LIST_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseUuidListParams(searchParams: URLSearchParams, key: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of searchParams.getAll(key)) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (UUID_LIST_PARAM_RE.test(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

const COMPARE_SUBJECT_PARAM_RE = /^(account|group):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function parseCompareSubjectsParam(searchParams: URLSearchParams): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of searchParams.getAll('compare')) {
    for (const part of raw.split(',')) {
      const m = COMPARE_SUBJECT_PARAM_RE.exec(part.trim());
      if (!m) continue;
      const normalized = `${m[1].toLowerCase()}:${m[2].toLowerCase()}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
  }
  return out.slice(0, 6);
}

/** Thousands separators only — never a locale-dependent date. */
export function formatCount(value: number): string {
  return new Intl.NumberFormat('en-GB').format(value);
}

/**
 * Money stays a STRING end to end.
 *
 * The server sums `numeric` and serializes the sum as text precisely so the
 * value never passes through an IEEE double. Parsing it here to format it
 * would undo that, so this only trims a trailing `.000…` and hands the rest
 * through untouched.
 */
export function formatAmount(amount: string): string {
  const trimmed = amount.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return trimmed.length > 0 ? trimmed : '0';
}

/** A session pseudonym is 31 opaque characters; show enough to tell two apart. */
export function shortSessionRef(sessionRef: string): string {
  return sessionRef.length > 14 ? `${sessionRef.slice(0, 14)}…` : sessionRef;
}

/**
 * A span of time in words: "under 1 min", "42 min", "3 h 5 min", "2 d 4 h".
 * Telemetry design v3 section 4.3: session durations, a Task's wall-clock time
 * and its summed session time. Whole minutes only; a span is never a date.
 */
export function formatDuration(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'under 1 min';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days} d` : `${days} d ${hours % 24} h`;
}

/**
 * Shared E1500 / 4.8 partial-history notice beside Work tiles when a longer
 * range includes days before daily rollups began and without a backfill.
 */
export function formatWorkPartialHistoryNotice(workData: Pick<WorkStatsResponse, 'days' | 'recordedFrom'> | undefined): string | null {
  if (!workData || !workData.days.some((d) => d.origin === 'unrecorded')) return null;
  const raw = workData.recordedFrom;
  let fromLabel = 'rollup start';
  if (raw) {
    const parsed = new Date(raw);
    fromLabel = Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString().slice(0, 10);
  }
  return `Partial history: daily rollups recorded from ${fromLabel} (plus last 7 days live); earlier unbackfilled days are excluded.`;
}

// ───────────────────── Model Usage, Inference Time & Historical Cost (de79d9cd) ─────────────────────

export type UsageCostGrain = 'hour' | 'day' | 'week' | 'month';
export type PriceScopeKind = 'reference' | 'organization' | 'group';
export type FxConversionMode = 'separate' | 'explicit_dated_fx';
export type PricingStatus = 'priced' | 'missing_rate' | 'missing_usage' | 'unapplicable_unit';

export interface UsageCurrencyAmountSummary {
  currency: string;
  amount: string;
  baseAmount?: string;
  discountAmount?: string;
  calls: number;
}

export interface UsageCoverageSummary {
  totalCalls: number;
  pricedCalls: number;
  unpricedCalls: number;
  missingRateCalls: number;
  missingUsageCalls: number;
  usagePresentCalls: number;
  missingUsageMetricCalls: number;
  durationPresentCalls: number;
  zeroDurationCalls: number;
  missingDurationCalls: number;
  attributedCalls: number;
  partialAttributionCalls: number;
  unattributedCalls: number;
  externalConnectorCalls: number;
  multiTaskCalls: number;
  sharedGroupMembershipCalls: number;
}

export interface UsageTokenSummary {
  inputTokens: number | null;
  standardInputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  totalTokens: number | null;
}

export interface UsageDurationSummary {
  inferenceDurationMs: number | null;
  wallClockDurationMs: number | null;
  concurrencyFactor: number | null;
  presentCalls: number;
  zeroDurationCalls: number;
  missingDurationCalls: number;
}

export interface UsageModelBreakdownRow {
  provider: string;
  api: string;
  model: string;
  modelVersion: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

export interface UsageGroupRollupRow {
  groupId: string | null;
  groupName: string;
  attributionKind: 'home_group' | 'single_membership' | 'unattributed';
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

export interface UsageProjectRollupRow {
  projectId: string | null;
  projectName: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

export interface UsageConnectorRollupRow {
  connectorId: string | null;
  connectorName: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

export interface UsageAccountRollupRow {
  accountId: string | null;
  accountName: string;
  accountHandle: string | null;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

export interface UsageTimeBucketRow {
  bucket: string;
  timezone: string;
  calls: number;
  pricedCalls: number;
  unpricedCalls: number;
  tokens: UsageTokenSummary;
  duration: UsageDurationSummary;
  estimatedCharges: UsageCurrencyAmountSummary[];
  actualCharges: UsageCurrencyAmountSummary[];
}

export interface UsageDrillDownRow {
  eventId: string;
  occurredAt: string;
  observedAt: string;
  accountId: string | null;
  accountHandle: string | null;
  connectorId: string | null;
  sourceProduct: string;
  sessionRef: string | null;
  primaryTaskId: string | null;
  taskIds: string[];
  projectId: string | null;
  projectName: string | null;
  groupId: string | null;
  groupName: string | null;
  attributionStatus: string;
  attributionNotes: string | null;
  provider: string | null;
  api: string | null;
  model: string | null;
  modelVersion: string;
  calls: number;
  inputTokens: number | null;
  standardInputTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  toolTokens: number | null;
  totalTokens: number | null;
  durationMs: number | null;
  pricingStatus: PricingStatus;
  priceVersionId: string | null;
  currency: string | null;
  baseAmount: string | null;
  discountAmount: string | null;
  estimatedAmount: string | null;
  actualAmount: string | null;
  actualCurrency: string | null;
  actualBasis: string | null;
}

export interface UsageCostAnalyticsResponse {
  success: true;
  audience: 'estate' | 'own';
  from: string;
  to: string;
  recordedFrom?: string | null;
  pendingBackfillCount?: number;
  grain: UsageCostGrain;
  billingTimezone: string;
  fxConversionMode: FxConversionMode;
  targetCurrency: string;
  definitions: {
    tokenOverlapRule: string;
    concurrencyDurationRule: string;
    unpricedVsZeroRule: string;
    movedTaskAndGroupRule: string;
  };
  totals: {
    calls: number;
    tokens: UsageTokenSummary;
    duration: UsageDurationSummary;
    coverage: UsageCoverageSummary;
    estimatedCharges: UsageCurrencyAmountSummary[];
    actualCharges: UsageCurrencyAmountSummary[];
    convertedEstimate: {
      targetCurrency: string;
      amount: string;
      convertedCalls: number;
      unconvertedCurrencies: string[];
      unconvertedCalls: number;
    } | null;
  };
  reconciliation: {
    scopeCalls: number;
    groupRollupCallsSum: number;
    projectRollupCallsSum: number;
    connectorRollupCallsSum?: number;
    accountRollupCallsSum?: number;
    callsDeltaGroup: number;
    callsDeltaProject: number;
    callsDeltaConnector?: number;
    callsDeltaAccount?: number;
    estimatedByCurrency: UsageCurrencyAmountSummary[];
    groupEstimatedDeltaByCurrency: Record<string, string>;
    projectEstimatedDeltaByCurrency: Record<string, string>;
    connectorEstimatedDeltaByCurrency?: Record<string, string>;
    accountEstimatedDeltaByCurrency?: Record<string, string>;
    reconciled: boolean;
  };
  modelBreakdown: UsageModelBreakdownRow[];
  groupRollups: UsageGroupRollupRow[];
  projectRollups: UsageProjectRollupRow[];
  connectorRollups?: UsageConnectorRollupRow[];
  accountRollups?: UsageAccountRollupRow[];
  timeBuckets: UsageTimeBucketRow[];
  drillDown: {
    page: number;
    pageSize: number;
    totalRows: number;
    totalPages: number;
    rows: UsageDrillDownRow[];
  };
}

export interface PriceTierRuleDto {
  label?: string;
  minInputTokens?: number | null;
  maxInputTokens?: number | null;
  discountPercent?: number | null;
  rateMultiplier?: number | null;
}

export interface ModelPriceVersionDto {
  id: string;
  entryId: string;
  versionNumber: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  recordedAt: string;
  recordedByPrincipalId: string | null;
  recordedByHandle: string | null;
  currency: string;
  perUnitTokens: number;
  inputRate: string;
  cachedReadRate: string | null;
  cachedWriteRate: string | null;
  outputRate: string;
  reasoningRate: string | null;
  toolRate: string | null;
  cachedReadsIncludedInInput: boolean;
  fixedPerCallRate: string;
  perSecondRate: string;
  discountPercent: string;
  tierRules: PriceTierRuleDto[];
  notes: string;
  supersedesVersionId: string | null;
  isArchived: boolean;
}

export interface ModelPriceEntryDto {
  id: string;
  scopeKind: PriceScopeKind;
  scopeId: string;
  provider: string;
  api: string;
  modelPattern: string;
  modelVersion: string;
  isCustomOrLocal: boolean;
  displayName: string;
  provenanceSource: string | null;
  provenanceUrl: string | null;
  sourceDate: string | null;
  createdByPrincipalId: string | null;
  createdAt: string;
  versions: ModelPriceVersionDto[];
}

export interface OrganizationBillingSettingsDto {
  organizationKey: string;
  billingTimezone: string;
  defaultCurrency: string;
  fxConversionMode: FxConversionMode;
  updatedByPrincipalId: string | null;
  updatedAt: string;
}

export interface ModelFxRateDto {
  id: string;
  fromCurrency: string;
  toCurrency: string;
  rate: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  source: string;
  recordedByPrincipalId: string | null;
  recordedAt: string;
}

export interface PricingCatalogueResponse {
  success: true;
  audience: 'estate' | 'own';
  canManagePricing: boolean;
  settings: OrganizationBillingSettingsDto;
  entries: ModelPriceEntryDto[];
  fxRates: ModelFxRateDto[];
}

export interface RecalculationRunDto {
  id: string;
  requestedByPrincipalId: string | null;
  requestedByHandle: string;
  reason: string;
  scopeFilter: Record<string, unknown>;
  eventsEvaluated: number;
  eventsRepriced: number;
  eventsUnpriced: number;
  createdAt: string;
}

export interface UsageCostQueryParams {
  range?: TelemetrySeriesRange;
  from?: string | null;
  to?: string | null;
  grain?: UsageCostGrain;
  timezone?: string | null;
  provider?: string | null;
  api?: string | null;
  model?: string | null;
  project?: string | null;
  group?: string | null;
  accounts?: readonly string[];
  connector?: string | null;
  currencyConversion?: FxConversionMode | null;
  targetCurrency?: string | null;
  page?: number;
  pageSize?: number;
}

export function usageCostAnalyticsQueryKey(opts: {
  range: TelemetrySeriesRange;
  grain: UsageCostGrain;
  provider?: string;
  api?: string;
  model: string | null;
  accounts: readonly string[];
  group: string | null;
  connector: string | null;
  project: string | null;
  page?: number;
}) {
  return [
    'stats-usage-cost',
    opts.range,
    opts.grain,
    opts.provider ?? '',
    opts.api ?? '',
    opts.model,
    opts.accounts,
    opts.group,
    opts.connector,
    opts.project,
    opts.page ?? 1,
  ] as const;
}

export async function fetchUsageCostAnalytics(
  opts: UsageCostQueryParams = {},
): Promise<UsageCostAnalyticsResponse> {
  const params = new URLSearchParams();
  if (opts.range) params.set('range', opts.range);
  if (opts.from) params.set('from', opts.from);
  if (opts.to) params.set('to', opts.to);
  if (opts.grain) params.set('grain', opts.grain);
  if (opts.timezone) params.set('timezone', opts.timezone);
  if (opts.provider) params.set('provider', opts.provider);
  if (opts.api) params.set('api', opts.api);
  if (opts.model) params.set('model', opts.model);
  if (opts.project) params.set('project', opts.project);
  if (opts.group) params.set('group', opts.group);
  if (opts.accounts && opts.accounts.length > 0) params.set('account', opts.accounts.join(','));
  if (opts.connector) params.set('connector', opts.connector);
  if (opts.currencyConversion) params.set('currencyConversion', opts.currencyConversion);
  if (opts.targetCurrency) params.set('targetCurrency', opts.targetCurrency);
  if (opts.page) params.set('page', String(opts.page));
  if (opts.pageSize) params.set('pageSize', String(opts.pageSize));
  const body = await readProjection<Partial<UsageCostAnalyticsResponse>>(`/stats/usage-cost?${params.toString()}`);
  if (!body?.totals || !Array.isArray(body.modelBreakdown)) {
    throw new TelemetryApiError('Unexpected /stats/usage-cost response', 500, 'INVALID_RESPONSE');
  }
  return body as UsageCostAnalyticsResponse;
}

export async function fetchPricingCatalogue(includeArchived = false): Promise<PricingCatalogueResponse> {
  const suffix = includeArchived ? '?includeArchived=true' : '';
  return readProjection<PricingCatalogueResponse>(`/stats/pricing/catalogue${suffix}`);
}

export async function fetchPricingRecalculations(): Promise<{ success: true; runs: RecalculationRunDto[] }> {
  return readProjection('/stats/pricing/recalculations');
}

export async function fetchEventEstimateHistory(eventId: string): Promise<{
  success: true;
  eventId: string;
  history: Array<{
    id: string;
    estimationVersion: number;
    isCurrent: boolean;
    priceVersionId: string | null;
    recalculationRunId: string | null;
    pricingStatus: PricingStatus;
    currency: string | null;
    baseAmount: string | null;
    discountAmount: string | null;
    estimatedAmount: string | null;
    appliedInputs: Record<string, unknown>;
    calculatedAt: string;
    supersededAt: string | null;
  }>;
}> {
  return readProjection(`/stats/pricing/events/${encodeURIComponent(eventId)}/history`);
}

export async function updateBillingSettings(input: {
  billingTimezone?: string;
  defaultCurrency?: string;
  fxConversionMode?: FxConversionMode;
}): Promise<{ success: true; settings: OrganizationBillingSettingsDto }> {
  return mutateProjection('/stats/pricing/settings', 'PATCH', input);
}

export async function createPricingEntry(input: Record<string, unknown>): Promise<{
  success: true;
  entry: ModelPriceEntryDto;
  version: ModelPriceVersionDto;
}> {
  return mutateProjection('/stats/pricing/entries', 'POST', input);
}

export async function addPricingVersion(
  entryId: string,
  input: Record<string, unknown>,
): Promise<{ success: true; version: ModelPriceVersionDto }> {
  return mutateProjection(`/stats/pricing/entries/${encodeURIComponent(entryId)}/versions`, 'POST', input);
}

export async function addPricingFxRate(input: Record<string, unknown>): Promise<{
  success: true;
  fxRate: ModelFxRateDto;
}> {
  return mutateProjection('/stats/pricing/fx', 'POST', input);
}

export async function previewPricingChange(input: Record<string, unknown>): Promise<{
  success: true;
  preview: {
    evaluatedEvents: number;
    newlyPricedEvents: number;
    changedEvents: number;
    currentTotalsByCurrency: Record<string, string>;
    proposedTotalsByCurrency: Record<string, string>;
    samples: Array<{
      eventId: string;
      occurredAt: string;
      provider: string | null;
      model: string | null;
      beforeStatus: string;
      beforeCurrency: string | null;
      beforeAmount: string | null;
      afterStatus: string;
      afterCurrency: string | null;
      afterAmount: string | null;
    }>;
  };
}> {
  return mutateProjection('/stats/pricing/preview', 'POST', input);
}

export async function recalculateHistoricalPricing(input: {
  reason: string;
  from?: string | null;
  to?: string | null;
  provider?: string | null;
  model?: string | null;
  onlyMissingOrVersion?: boolean;
}): Promise<{ success: true; run: RecalculationRunDto }> {
  return mutateProjection('/stats/pricing/recalculate', 'POST', input);
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'Missing';
  if (ms === 0) return '0 ms';
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec >= 10 ? 1 : 2)} s`;
  return formatDuration(ms);
}

export function formatCurrencySummaries(rows: readonly UsageCurrencyAmountSummary[]): string {
  if (!rows || rows.length === 0) return 'Unpriced';
  return rows.map((r) => `${r.currency} ${formatAmount(r.amount)}`).join(' + ');
}

export function formatAmountCompact(amount: string): string {
  const raw = amount.trim();
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return formatAmount(amount);
  const sign = match[1] ? '-' : '';
  const intPart = match[2];
  const fracPart = match[3] ?? '';
  const intBig = BigInt(intPart);
  const fracIsZero = /^0*$/.test(fracPart);
  if (intBig === 0n && fracIsZero) return '0.00';

  const firstTwo = fracPart.padEnd(2, '0').slice(0, 2);
  const isSubCent = intBig === 0n && firstTwo === '00';
  const decimals = isSubCent ? 4 : 2;
  const scalePow = 10n ** BigInt(decimals);
  const paddedFrac = fracPart.padEnd(decimals + 1, '0');
  const keptFrac = BigInt(paddedFrac.slice(0, decimals));
  const roundDigit = Number(paddedFrac[decimals]);
  const totalScaled = intBig * scalePow + keptFrac + (roundDigit >= 5 ? 1n : 0n);

  if (totalScaled === 0n) {
    return `${sign}<0.0001`;
  }

  const roundedInt = totalScaled / scalePow;
  const roundedFrac = (totalScaled % scalePow).toString().padStart(decimals, '0');
  const groupedInt = roundedInt.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (isSubCent) {
    const trimmedFrac = roundedFrac.replace(/0+$/, '');
    return trimmedFrac.length > 0 ? `${sign}${groupedInt}.${trimmedFrac}` : `${sign}${groupedInt}`;
  }
  return `${sign}${groupedInt}.${roundedFrac}`;
}

export function formatCurrencySummariesCompact(rows: readonly UsageCurrencyAmountSummary[]): string {
  if (!rows || rows.length === 0) return 'Unpriced';
  return rows.map((r) => `${r.currency} ${formatAmountCompact(r.amount)}`).join(' + ');
}

export function formatUsageCostPartialHistoryNotice(
  data: Pick<UsageCostAnalyticsResponse, 'from' | 'recordedFrom' | 'pendingBackfillCount'> | undefined,
): string | null {
  if (!data) return null;
  const pending = Math.max(0, Number(data.pendingBackfillCount ?? 0));
  const rawRecorded = data.recordedFrom ?? null;
  const fromMs = Date.parse(data.from);
  const recMs = rawRecorded ? Date.parse(rawRecorded) : Number.NaN;
  const startsEarlierThanHistory =
    rawRecorded !== null && !Number.isNaN(fromMs) && !Number.isNaN(recMs) && fromMs < recMs;
  const recLabel = rawRecorded
    ? (Number.isNaN(recMs) ? rawRecorded : new Date(recMs).toISOString().slice(0, 10))
    : null;
  const fromLabel = !Number.isNaN(fromMs) ? new Date(fromMs).toISOString().slice(0, 10) : data.from;

  if (startsEarlierThanHistory && pending > 0) {
    return `Partial history: usage and cost attributions recorded from ${recLabel} (selected range starts ${fromLabel}); background backfill in progress (${formatCount(pending)} historical events remaining).`;
  }
  if (startsEarlierThanHistory) {
    return `Partial history: usage and cost attributions in this scope are recorded from ${recLabel} (selected range starts ${fromLabel}).`;
  }
  if (pending > 0) {
    return `Historical attribution backfill in progress (${formatCount(pending)} historical events remaining); older totals may increase as catch-up completes.`;
  }
  return null;
}
