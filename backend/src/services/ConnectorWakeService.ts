/**
 * ConnectorWakeService — card 6dea3cca (split from 54407a1f by owner ruling
 * D4, 2026-10-08): the board's half of the Connector WebSocket WAKE, and the
 * RECEIPT that says truthfully what happened to it.
 *
 * ── What a wake is ──
 *
 * A Connector that subscribes to `/events/ws?wake=1` with its own credential
 * declares a WAKE ENDPOINT. When a Task assigned to that Connector becomes
 * ready (`task.ready`, the only go signal: assigned, todo, armed, dependencies
 * satisfied), the board sends an identifier-only frame on the Connector's open
 * sockets:
 *
 *   {"type":"wake","wakeId":"<uuid>","taskId":"<uuid>","cursor":"<feed cursor>","attempt":1}
 *
 * and waits for the Connector's acknowledgement on the same socket:
 *
 *   {"type":"wake.ack","wakeId":"<uuid>","telemetry":{ ...rh.ai.telemetry/1.0... }}
 *
 * The wake is a HINT, exactly like a webhook doorbell: authority travels in
 * the pull. It assigns nothing, claims nothing and carries no Task content;
 * the Connector still reads the Task and claims it through the ordinary verbs.
 *
 * ── Wake kinds, protocol 2 (universal harness connector design, owner ruling E462, section 6) ──
 *
 * `?wake=2` keeps the `implement` wake above, framed with `"kind":"implement"`,
 * and adds two kinds, each derived from the Action Center's own predicate
 * through its per-Task form (`NotificationActionsService.openTaskItems`, the
 * list's two queries narrowed to named Tasks, never a copy):
 *
 *   verify  a Verify item opens for the Connector: a Task in Review whose
 *           Verifier is in the Connector's principal subtree, or an active
 *           native review naming it. The no-Verifier arm is addressed to an
 *           Account owner and rings nothing here.
 *   stuck   a Stuck item opens for the Connector: it is the Task's exact
 *           addressee (the Shepherd, else the effective Owner, else a
 *           Project admin or manager, else a platform admin or operator;
 *           never a non-owner creator: TRM v1.4 Q6 B).
 *
 * They are evaluated on the feed events that can open such an item (a move to
 * `review` or `stuck`, a Verifier change, `task.review_requested`,
 * `task.stuck`), for that one Task, under the Connector's own actor. One wake
 * is in flight per (Task, kind, principal), and an occurrence already rung is
 * not rung again. Each kind has its own withdrawal rule: `verify` is withdrawn
 * when the Task leaves Review, its Verifier changes or the item closes;
 * `stuck` when its item closes. A Connector is never rung to verify its own
 * work: the server-side chain guard G(Task) of slice S4b (design section 6.8,
 * utils/verificationGuardSql.ts) is the one predicate, the same one the
 * `verify` authorization arms read, so a Connector in G(Task), or a Verifier
 * the guard refuses, is never rung. `?wake=1` stays exactly as it was:
 * implement only, no kind. An endpoint is rung for `verify` and `stuck` while
 * ANY of its open sockets subscribed with protocol 2.
 *
 * On protocol 2 the acknowledgement means only "the Connector has it" (design
 * section 6.2, choice C8). What the Connector then did arrives later, on the
 * SAME socket, as a `wake.outcome` frame (section 6.7), and the board writes it
 * as a `system` stream entry `connector.trigger` with an audit row
 * `connector.trigger.<outcome>`. An outcome is accepted only for a wake this
 * socket acknowledged, in order (`started` before `finished`; `refused`,
 * `notified` and `finished` end it), and only while the Connector can still
 * read the Task.
 *
 * ── Bounded retry ──
 *
 * A wake is re-sent on a doubling backoff (waits of 1 s, 2 s, 4 s and a final
 * 8 s: four attempts, about 15 s) until it is acknowledged, the Task leaves
 * the ready state for this Connector, or the budget is spent. An attempt that
 * finds no open socket sends nothing but still counts, so a Connector that
 * reconnects inside the budget is woken on its new socket.
 *
 * ── The receipt (written once per settled wake, in one transaction) ──
 *
 *   - an audit row `connector.wake.<outcome>` on the Task, and
 *   - a `system` Task stream entry `connector.wake`,
 *   both carrying the same receipt object; and, for an acknowledgement only,
 *   - TELEMETRY: the envelope the Connector put in its acknowledgement is
 *     ingested through THE one normalization entry point
 *     (`telemetryEnvelopeStore.store`), under the binding derived from the
 *     socket's authenticated chain, after the same descriptor-product and
 *     receiver-limit checks `POST /telemetry/events` applies. The board never
 *     composes an envelope, so a negative outcome writes no telemetry at all.
 *
 * ── Truthful model identity ──
 *
 * `reported.model` is copied from the acknowledgement's VALIDATED envelope and
 * from nowhere else. `model.resolved` is the envelope field reserved for the
 * model the provider's own response named, so `modelIdentity` is
 * `provider-reported` only when it is present; `requested-only` when the
 * Connector named only the model it asked for (configured, not observed); and
 * `not-reported` otherwise. Nothing is filled in from the descriptor, the
 * execution profile or a default.
 *
 * ── Fallback ──
 *
 * `unanswered`, `offline` and `superseded` change nothing on the Task: it is
 * still assigned and, while still ready, discoverable through the Connector's
 * polling of `GET /events` and its registry delivery. The receipt says
 * `fallback: "polling"`. Nothing is re-sent after a wake settles. For `verify`
 * and `stuck` the pull is `GET /notifications/actions`, which lists exactly
 * the items these kinds ring for (design section 6.3: catch-up on every
 * reconnect and a reconcile poll, no new core state).
 *
 * ── Scope, stated rather than implied ──
 *
 *   - Wake state is held in PROCESS MEMORY. An endpoint is learned from a live
 *     `wake=1` or `wake=2` subscription and remembered for 24 h after its last
 *     socket closes, which is what lets an offline Connector's wakes be
 *     recorded as `offline`. A restart forgets endpoints, drops in-flight
 *     wakes without a receipt, and forgets which wakes may still report an
 *     outcome; polling still finds the work. RelayHall runs one backend
 *     process; a multi-process deployment would record `offline` from a
 *     process that does not hold the socket and needs sticky routing first.
 *   - PUSH NEVER EXCEEDS PULL: feed events are read through the Connector's
 *     OWN actor (`SubscriberActorService.actorForConnector`, the derivation
 *     the webhook work plane uses) under the `GET /events` route ceiling.
 *     `implement` is then narrowed to Tasks currently assigned to it
 *     (`tasks.execution_service_id`); `verify` and `stuck` to the items the
 *     Connector's own `GET /notifications/actions` would list, re-read under
 *     its current actor before every send.
 */
import type { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { connectorWakeOwnWorkSql } from '../utils/verificationGuardSql';
import { WebSocket } from 'ws';
import { pool as defaultPool } from '../db/connection';
import { feedEventService, type FeedEvent, type FeedEventService } from './FeedEventService';
import { subscriberActorService, type SubscriberActorService } from './SubscriberActorService';
import { authorizationService, type AuthorizationActor, type DelegationActorLink } from './AuthorizationService';
import { authorizationRepository, type AuthorizationListScope } from './AuthorizationRepository';
import { notificationActionsService, type ActionsViewer, type NotificationActionsService } from './NotificationActionsService';
import { requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import { DELIVERY_MIRRORED_PATH } from '../utils/credentialAcceptance';
import { GO_SIGNAL_EVENTS } from './WebhookService';
import { auditService, type AuditActor, type AuditService, type AuditWrite } from './AuditService';
import { telemetryPrincipalService } from './TelemetryPrincipalService';
import { telemetryEnvelopeStore } from './TelemetryEnvelopeStore';
import { productIsDeclared } from './TelemetryDescriptorPolicy';
import { telemetryRateLimitService } from './TelemetryRateLimitService';
import { validateTelemetryEnvelope } from '../utils/telemetryEnvelopeValidator';
import type { TelemetryEnvelope } from '../types/TelemetryEnvelope';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { connectorSelectabilityService, type NamingRole } from './ConnectorSelectabilityService';
import { executionDriftService } from './ExecutionDriftService';
import { taskContentConsentService, type ConsentRole } from './TaskContentConsentService';
import { ADMINISTRATOR_ROLES } from '../utils/administratorSession';
import { scopesForRole } from '../utils/identityScopes';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { registerDecisionWakeSignal } from '../utils/decisionWakeSignal';
import {
  parseWakeAck, WAKE_ACK_MAX_BYTES,
  type DecisionWakeAck, type WakeAck, type WakeKind, type WakeOutcomeReport, type WakeProtocol, type WakeTriggerOutcome,
} from '../utils/connectorWakeProtocol';

export const WAKE_OUTCOMES = ['acknowledged', 'unanswered', 'offline', 'superseded'] as const;
export type WakeOutcome = (typeof WAKE_OUTCOMES)[number];
export type ModelIdentity = 'provider-reported' | 'requested-only' | 'not-reported';

/** The stream event type every wake receipt is written under. */
export const WAKE_STREAM_EVENT_TYPE = 'connector.wake';
/** The stream event type every reported trigger outcome is written under (design section 6.7). */
export const TRIGGER_STREAM_EVENT_TYPE = 'connector.trigger';
const SOCKET_BUFFER_LIMIT = 262144;

/** Acknowledged protocol-2 wakes one socket may still report an outcome for; the oldest is forgotten first. */
export const OUTCOME_WAKES_PER_SOCKET = 64;
/** Occurrences remembered per process so one open item is rung once; the oldest is forgotten first. */
export const RUNG_OCCURRENCES_LIMIT = 4096;

/**
 * The Verify reasons that ring the Connector (design section 6.1): the exact
 * Verifier arm and the native-review arm. `no-verifier` is addressed to an
 * Account owner and never rings a Connector.
 */
export const VERIFY_WAKE_REASONS: readonly string[] = ['verifier', 'native-review'];

/** An endpoint is rung for `verify` and `stuck` while any of its open sockets subscribed with protocol 2 or 3. */
export function speaksProtocol2(endpoint: { sockets: Map<WebSocket, WakeProtocol> }): boolean {
  for (const [ws, protocol] of endpoint.sockets) if (protocol >= 2 && ws.readyState === WebSocket.OPEN) return true;
  return false;
}

/** An endpoint is rung for `decision` (and TRM v1.4 protocol-3 kinds) while any of its open sockets subscribed with protocol 3 (`?wake=3`). */
export function speaksProtocol3(endpoint: { sockets: Map<WebSocket, WakeProtocol> }): boolean {
  for (const [ws, protocol] of endpoint.sockets) if (protocol === 3 && ws.readyState === WebSocket.OPEN) return true;
  return false;
}

/**
 * The occurrence a `verify` wake is rung for: the Verifier arm's (the move to
 * Review, and the Verifier), and the native-review arm's own review ids, so a
 * new native review on a Task is a new occurrence while the same one is rung
 * once.
 */
export function verifyOccurrence(item: { reasons: string[]; since: string; nativeReviewIds?: string[] }, verifierPrincipalId: string | null): string {
  const parts: string[] = [];
  if (item.reasons.includes('verifier')) parts.push(`${item.since}|${verifierPrincipalId ?? ''}`);
  if (item.reasons.includes('native-review')) parts.push(`review:${(item.nativeReviewIds ?? []).join(',')}`);
  return parts.join('#');
}

/**
 * Which wake kinds a feed event can open (design section 6.1): a move to
 * `review`, a Verifier change and `task.review_requested` can open a Verify
 * item; a move to `stuck` and `task.stuck` can open a Stuck item. Everything
 * else opens nothing, so it is never evaluated.
 */
export type SecondaryWakeKind = Exclude<WakeKind, 'implement' | 'decision'>;
const PROTOCOL3_ONLY_KINDS = new Set<SecondaryWakeKind>(['armable', 'possibly_stalled', 'review_waiting', 'orchestrate', 'guidance']);

export function wakeKindsOpenedBy(
  event: Pick<FeedEvent, 'name' | 'objectType' | 'payload'>,
  protocol: WakeProtocol = 2,
): SecondaryWakeKind[] {
  if (event.objectType !== 'task') return [];
  const kinds: SecondaryWakeKind[] = [];
  if (event.name === 'task.review_requested') kinds.push('verify');
  else if (event.name === 'task.stuck') kinds.push('stuck');
  else if (protocol >= 3 && event.name === 'task.possibly_stalled') kinds.push('possibly_stalled');
  else if (protocol >= 3 && event.name === 'task.review_waiting') kinds.push('review_waiting');
  else if (protocol >= 3 && event.name === 'task.guidance') kinds.push('guidance');
  else if (protocol >= 3 && event.name === 'task.armable') kinds.push('armable');
  else if (event.name === 'subtask.review_requested') {
    kinds.push(...(protocol >= 3 ? (['orchestrate', 'verify'] as const) : (['verify'] as const)));
  }
  else if (event.name === 'task.updated' || event.name === 'task.created') {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const fields = Array.isArray(payload.fields) ? payload.fields : [];
    if (payload.status === 'review' || fields.includes('verifierPrincipalId')) kinds.push('verify');
    if (payload.status === 'stuck') kinds.push('stuck');
    if (protocol >= 3) {
      if (payload.status === 'todo' && payload.autoStart === false) kinds.push('armable');
      if (fields.includes('shepherdPrincipalId') || (event.name === 'task.created' && payload.shepherdPrincipalId)) {
        kinds.push('orchestrate');
      }
    }
  }
  return kinds;
}

export interface ConnectorWakeConfig {
  /** Milliseconds between passes (scan, attempts, prune). */
  intervalMs: number;
  /** Sends attempted before an unacknowledged wake settles. */
  maxAttempts: number;
  /** Wait after attempt N is base * 2^(N-1), capped at backoffMaxMs. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** In-flight wakes per Connector; the feed cursor waits rather than drops. */
  maxPendingPerEndpoint: number;
  /** Endpoints remembered by this process. */
  maxEndpoints: number;
  /** How long an endpoint with no open socket is remembered. */
  offlineRetentionMs: number;
}

export const DEFAULT_WAKE_CONFIG: ConnectorWakeConfig = {
  intervalMs: 1000,
  maxAttempts: 4,
  backoffBaseMs: 1000,
  backoffMaxMs: 8000,
  maxPendingPerEndpoint: 64,
  maxEndpoints: 128,
  offlineRetentionMs: 24 * 60 * 60 * 1000,
};

/** The wait after attempt `attempt` (1-based) before the next attempt or settlement. */
export function wakeBackoffMs(attempt: number, config: ConnectorWakeConfig = DEFAULT_WAKE_CONFIG): number {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  return Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** (n - 1));
}

/** The whole budget, first send to settlement, for documentation and tests. */
export function wakeBudgetMs(config: ConnectorWakeConfig = DEFAULT_WAKE_CONFIG): number {
  let total = 0;
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) total += wakeBackoffMs(attempt, config);
  return total;
}

export { parseWakeAck, WAKE_ACK_MAX_BYTES, type WakeAck };

export interface ReportedModel {
  provider?: string;
  requested?: string;
  resolved?: string;
  operation?: string;
}

export interface ReportedIdentity {
  /** The envelope's own identifiers, exactly as validated — never derived. */
  kind: string;
  phase: string | null;
  eventId: string | null;
  source: { product: string; adapter: string; adapterVersion: string | null };
  model: ReportedModel | null;
}

/** Which model claim the Connector actually made — see the header. */
export function modelIdentityOf(model: ReportedModel | null | undefined): ModelIdentity {
  if (model?.resolved) return 'provider-reported';
  if (model?.requested) return 'requested-only';
  return 'not-reported';
}

/** Copy the Connector-reported identity out of a VALIDATED envelope. */
export function reportedIdentityOf(envelope: TelemetryEnvelope): ReportedIdentity {
  const model: ReportedModel = {};
  for (const field of ['provider', 'requested', 'resolved', 'operation'] as const) {
    const value = envelope.model?.[field];
    if (typeof value === 'string' && value.length > 0) model[field] = value;
  }
  return {
    kind: String(envelope.kind),
    phase: envelope.phase ?? null,
    eventId: envelope.event_id ?? null,
    source: {
      product: envelope.source.product,
      adapter: envelope.source.adapter,
      adapterVersion: envelope.source.adapter_version ?? null,
    },
    model: Object.keys(model).length > 0 ? model : null,
  };
}

export type WakeTelemetryOutcome =
  | { stored: true; eventId: string | null; duplicate: boolean }
  | { stored: false; stage: string; code: string };

export interface WakeReceipt {
  wakeId: string;
  /** The wake kind (`implement` for every protocol-1 wake). */
  kind: WakeKind;
  outcome: WakeOutcome;
  serviceId: string;
  connectorPrincipalId: string;
  taskId: string;
  /** The feed cursor the wake was raised for. */
  feedCursor: string;
  attempts: number;
  /** Attempts that found an open socket and sent the frame. */
  sends: number;
  firstSentAt: string | null;
  acknowledgedAt: string | null;
  /** First send to acknowledgement, board clock. */
  latencyMs: number | null;
  settledAt: string;
  /** Null when acknowledged; otherwise the path the work still has. */
  fallback: 'polling' | null;
  /** For `superseded`: the Task status the board read when it withdrew the wake. */
  taskStatus: string | null;
  modelIdentity: ModelIdentity;
  reported: ReportedIdentity | null;
  telemetry: WakeTelemetryOutcome;
}

export interface PendingWake {
  wakeId: string;
  kind: WakeKind;
  serviceId: string;
  principalId: string;
  taskId: string;
  feedCursor: string;
  attempts: number;
  sends: number;
  firstSentAt: number | null;
  nextAttemptAt: number;
  settling: boolean;
  /** `verify`/`stuck`: the occurrence rung (the item's `since`, and for `verify` its Verifier); null for `implement`. */
  occurrence: string | null;
  /** `verify`: the Task's Verifier when the wake was raised; the wake is withdrawn when it changes. */
  verifierPrincipalId: string | null;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PendingDecisionWake {
  wakeId: string;
  kind: 'decision';
  serviceId: string;
  principalId: string;
  decidingAccountPrincipalId: string;
  approvalId: string;
  attempts: number;
  sends: number;
  firstSentAt: number | null;
  nextAttemptAt: number;
  settling: boolean;
}

export interface DecisionWakeReceipt {
  wakeKind: 'decision';
  approvalId: string;
  serviceId: string;
  connectorPrincipalId: string;
  decidingAccountPrincipalId: string;
  outcome: WakeOutcome;
  sends: number;
  attempts: number;
  firstSentAt: string | null;
  acknowledgedAt: string | null;
  latencyMs: number | null;
  settledAt: string;
  fallback: 'owner-queue-poll' | null;
}

const NOT_ACKNOWLEDGED: WakeTelemetryOutcome = { stored: false, stage: 'wake', code: 'NOT_ACKNOWLEDGED' };
const NOT_REPORTED: WakeTelemetryOutcome = { stored: false, stage: 'ack', code: 'NOT_REPORTED' };

/** Pure receipt shaping: everything the audit row and the stream entry carry. */
export function buildWakeReceipt(
  wake: PendingWake,
  outcome: WakeOutcome,
  settledAt: number,
  detail: {
    acknowledgedAt?: number | null;
    taskStatus?: string | null;
    reported?: ReportedIdentity | null;
    telemetry?: WakeTelemetryOutcome;
  } = {},
): WakeReceipt {
  const acknowledged = outcome === 'acknowledged';
  const acknowledgedAt = acknowledged ? detail.acknowledgedAt ?? settledAt : null;
  const reported = acknowledged ? detail.reported ?? null : null;
  return {
    wakeId: wake.wakeId,
    kind: wake.kind,
    outcome,
    serviceId: wake.serviceId,
    connectorPrincipalId: wake.principalId,
    taskId: wake.taskId,
    feedCursor: wake.feedCursor,
    attempts: wake.attempts,
    sends: wake.sends,
    firstSentAt: wake.firstSentAt === null ? null : new Date(wake.firstSentAt).toISOString(),
    acknowledgedAt: acknowledgedAt === null ? null : new Date(acknowledgedAt).toISOString(),
    latencyMs: acknowledgedAt !== null && wake.firstSentAt !== null
      ? Math.max(0, acknowledgedAt - wake.firstSentAt) : null,
    settledAt: new Date(settledAt).toISOString(),
    fallback: acknowledged ? null : 'polling',
    taskStatus: outcome === 'superseded' ? detail.taskStatus ?? null : null,
    modelIdentity: modelIdentityOf(reported?.model),
    reported,
    telemetry: acknowledged ? detail.telemetry ?? NOT_REPORTED : NOT_ACKNOWLEDGED,
  };
}

/** Who a wake of each kind rings, in the board's own words. */
const KIND_ADDRESSEE: Record<WakeKind, string> = {
  implement: 'the assigned connector',
  verify: 'the Verifier connector',
  stuck: 'the addressed connector',
  decision: 'the deciding Account flagged connector',
  armable: 'the Shepherd connector',
  possibly_stalled: 'the Shepherd connector',
  review_waiting: 'the Verifier or Shepherd connector',
  orchestrate: 'the Shepherd connector',
  guidance: 'the implementing connector',
};

/**
 * Board-composed stream text. Connector-supplied values appear only as model
 * names, which the envelope validator has already bounded to a space-free
 * name class; everything else is the board's own words. The `implement` texts
 * are unchanged from protocol 1.
 */
export function wakeStreamContent(receipt: WakeReceipt): string {
  const sends = `${receipt.sends} send${receipt.sends === 1 ? '' : 's'}`;
  const kind = receipt.kind ?? 'implement';
  const prefix = kind === 'implement' ? 'Wake' : `${kind === 'verify' ? 'Verify' : 'Stuck'} wake`;
  const addressee = KIND_ADDRESSEE[kind] ?? KIND_ADDRESSEE.implement;
  switch (receipt.outcome) {
    case 'acknowledged': {
      const model = receipt.reported?.model;
      const identity = receipt.modelIdentity === 'provider-reported'
        ? `connector-reported provider model ${model?.resolved}${model?.provider ? ` (${model.provider})` : ''}`
        : receipt.modelIdentity === 'requested-only'
          ? `connector reported only the requested model ${model?.requested}; no provider-reported model`
          : 'no model identity reported';
      return `${prefix} acknowledged by ${addressee} after ${sends} in ${receipt.latencyMs ?? 0} ms; ${identity}.`;
    }
    case 'unanswered':
      return kind === 'implement'
        ? `Wake sent to the assigned connector (${sends} over ${receipt.attempts} attempts) and not acknowledged; the task falls back to polling.`
        : `${prefix} sent to ${addressee} (${sends} over ${receipt.attempts} attempts) and not acknowledged; the item stays on its action list.`;
    case 'offline':
      return kind === 'implement'
        ? `The assigned connector had no open notification socket across ${receipt.attempts} wake attempts; the task falls back to polling.`
        : `${addressee.charAt(0).toUpperCase()}${addressee.slice(1)} had no open wake=2 socket across ${receipt.attempts} ${kind} wake attempts; the item stays on its action list.`;
    case 'superseded':
      if (kind === 'verify') {
        return `Verify wake withdrawn before an acknowledgement: the task left Review, its Verifier changed or the item closed (status ${receipt.taskStatus ?? 'unknown'}).`;
      }
      if (kind === 'stuck') {
        return `Stuck wake withdrawn before an acknowledgement: the Stuck item closed (status ${receipt.taskStatus ?? 'unknown'}).`;
      }
      return `Wake withdrawn before an acknowledgement: the task left the ready state for this connector (status ${receipt.taskStatus ?? 'unknown'}).`;
    default:
      return 'Wake settled.';
  }
}

const SYSTEM_ACTOR: AuditActor = { handle: 'system', authMethod: 'system' };

export function wakeAuditWrite(receipt: WakeReceipt, actor: AuditActor): AuditWrite {
  return {
    action: `connector.wake.${receipt.outcome}`,
    actor,
    resourceType: 'task',
    resourceId: receipt.taskId,
    outcome: 'success',
    metadata: { ...receipt },
  };
}

/** What a Connector reported it did with an acknowledged wake (design section 6.7). */
export interface TriggerReceipt {
  wakeId: string;
  kind: WakeKind;
  outcome: WakeTriggerOutcome;
  /** A code (WAKE_TRIGGER_REASON), never prose. */
  reason: string | null;
  serviceId: string;
  connectorPrincipalId: string;
  taskId: string;
  reportedAt: string;
}

/** Board-composed text; the only Connector-supplied value is the reason code, held to an upper-case identifier. */
export function triggerStreamContent(receipt: TriggerReceipt): string {
  const reason = receipt.reason ? ` (${receipt.reason})` : '';
  switch (receipt.outcome) {
    case 'started':
      return `The connector reported that it started a run for its ${receipt.kind} wake${reason}.`;
    case 'refused':
      return `The connector reported that it refused to act on its ${receipt.kind} wake${reason}.`;
    case 'notified':
      return `The connector reported that it notified a person instead of running for its ${receipt.kind} wake${reason}.`;
    case 'finished':
      return `The connector reported that the run for its ${receipt.kind} wake finished${reason}.`;
    default:
      return 'The connector reported a trigger outcome.';
  }
}

export function triggerAuditWrite(receipt: TriggerReceipt, actor: AuditActor): AuditWrite {
  return {
    action: `connector.trigger.${receipt.outcome}`,
    actor,
    resourceType: 'task',
    resourceId: receipt.taskId,
    outcome: 'success',
    metadata: { ...receipt },
  };
}

/** The socket's authenticated identity, re-derived for the acknowledgement. */
export interface WakeAckIdentity {
  principalId: string;
  handle: string;
  credentialId: string | null;
  delegationLinks: DelegationActorLink[] | null;
  /** The live actor, for the telemetry route ceiling. */
  actor: AuthorizationActor;
}

/**
 * Ingest the acknowledgement's envelope exactly as `POST /telemetry/events`
 * would for the same credential: validate, require the route's own scope
 * (`telemetry:write`), derive the binding from the authenticated chain,
 * require a declared product, spend the receiver limit, then store through
 * the one entry point. Every refusal is returned, never thrown, so the
 * receipt can say why nothing was stored.
 */
export async function ingestWakeTelemetry(
  identity: WakeAckIdentity,
  envelope: Record<string, unknown>,
): Promise<{ reported: ReportedIdentity | null; telemetry: WakeTelemetryOutcome }> {
  const validation = validateTelemetryEnvelope(envelope);
  if (!validation.ok) {
    return { reported: null, telemetry: { stored: false, stage: 'validation', code: validation.code } };
  }
  const reported = reportedIdentityOf(validation.envelope);
  const ceiling = authorizationService.authorizeRoute(identity.actor, requiredScopeFor('POST', '/telemetry/events'));
  if (!ceiling.allowed) {
    return { reported, telemetry: { stored: false, stage: 'scope', code: 'TELEMETRY_SCOPE_REQUIRED' } };
  }
  try {
    const derived = await telemetryPrincipalService.derive({
      actingPrincipalId: identity.principalId,
      delegationLinks: identity.delegationLinks,
    });
    if (!derived.ok) return { reported, telemetry: { stored: false, stage: 'principal', code: derived.code } };
    if (!productIsDeclared(derived.descriptor, reported.source.product)) {
      return { reported, telemetry: { stored: false, stage: 'descriptor', code: 'TELEMETRY_PRODUCT_NOT_DECLARED' } };
    }
    const decision = await telemetryRateLimitService.tryAccept(
      derived.binding.agentId ?? derived.binding.connectorId, 'events',
    );
    if (!decision.accepted) return { reported, telemetry: { stored: false, stage: 'rate', code: 'RATE_LIMITED' } };
    const stored = await telemetryEnvelopeStore.store(derived.binding, envelope);
    if (!stored.accepted) return { reported, telemetry: { stored: false, stage: stored.stage, code: stored.code } };
    return { reported, telemetry: { stored: true, eventId: stored.eventId, duplicate: stored.duplicate } };
  } catch (err) {
    logCaughtFailure('[ConnectorWake] acknowledgement telemetry ingest failed', err);
    return { reported, telemetry: { stored: false, stage: 'internal', code: 'TELEMETRY_INGEST_FAILED' } };
  }
}

export type WakeAttachResult =
  | { enabled: true; serviceId: string }
  | { enabled: false; reason: 'NOT_A_PUBLISHED_CONNECTOR' | 'AMBIGUOUS_CONNECTOR' | 'WAKE_CAPACITY' | 'WAKE_UNAVAILABLE' };

interface WakeEndpoint {
  serviceId: string;
  principalId: string;
  cursor: string;
  /** Each open socket and the protocol it subscribed with: the endpoint is rung for
   * `verify` and `stuck` while any open socket is protocol 2 (`speaksProtocol2`). */
  sockets: Map<WebSocket, WakeProtocol>;
  lastClosedAt: number | null;
}

/** An acknowledged protocol-2 wake that may still report what the Connector did with it. */
interface OutcomeWake {
  wakeId: string;
  kind: WakeKind;
  taskId: string;
  serviceId: string;
  principalId: string;
  socket: WebSocket;
  started: boolean;
}

/** What the wake reads about a Task besides the item itself: its Verifier, and whether it is the Connector's own work. */
interface TaskFacts {
  status: string;
  projectStatus: string | null;
  verifierPrincipalId: string | null;
  shepherdPrincipalId: string | null;
  executionServiceId: string | null;
  ownerPrincipalId: string | null;
  autoStart: boolean;
  possiblyStalledAt: string | null;
  ownWork: boolean;
}

export interface ConnectorWakeDeps {
  feed: Pick<FeedEventService, 'listSince'>;
  subscribers: Pick<SubscriberActorService, 'actorForConnector'>;
  audit: Pick<AuditService, 'record'>;
  ingestTelemetry: typeof ingestWakeTelemetry;
  clock: () => number;
  /** The Action Center's per-Task form: the one source of the `verify` and `stuck` predicates. */
  actions: Pick<NotificationActionsService, 'openTaskItems'> & Partial<Pick<NotificationActionsService, 'listForOwner' | 'openOwnerDecisionIds'>>;
  /** The task read scope of an actor (the shared list predicate). */
  taskScope: (actor: AuthorizationActor) => AuthorizationListScope<'task'>;
  /** May this actor read this Task now (the shared point predicate)? */
  canReadTask: (actor: AuthorizationActor, taskId: string) => Promise<boolean>;
}

export class ConnectorWakeService {
  private readonly endpoints = new Map<string, WakeEndpoint>();
  private readonly pending = new Map<string, PendingWake>();
  private readonly pendingDecisions = new Map<string, PendingDecisionWake>();
  private readonly outcomeWakes = new Map<string, OutcomeWake>();
  /** (Task, kind, principal) -> the occurrence last rung, so an open item is rung once. */
  private readonly rung = new Map<string, string>();
  /** (approvalId, principalId) remembered in memory alongside DB decision_wake_deliveries. */
  private readonly decisionRung = new Set<string>();
  /** Per-in-flight decision wake timestamp & pass counter for newest-first preemption. */
  private readonly decisionMeta = new Map<string, { requestedAtIso: string | null; scanSeq: number }>();
  private decisionScanSeq = 0;
  private decisionScanNeeded = false;
  private unsubscribeDecisionSignal: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private activePass: Promise<void> | null = null;
  private readonly deps: ConnectorWakeDeps;

  constructor(
    private readonly pool: Pool = defaultPool,
    private readonly config: ConnectorWakeConfig = DEFAULT_WAKE_CONFIG,
    deps: Partial<ConnectorWakeDeps> = {},
  ) {
    this.deps = {
      feed: feedEventService,
      subscribers: subscriberActorService,
      audit: auditService,
      ingestTelemetry: ingestWakeTelemetry,
      clock: () => Date.now(),
      actions: notificationActionsService,
      taskScope: (actor) => authorizationRepository.listScope(actor, 'task', 'read'),
      canReadTask: async (actor, taskId) =>
        (await authorizationRepository.authorizedIds(actor, 'task', [taskId], 'read')).has(taskId),
      ...deps,
    };
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    if (!this.unsubscribeDecisionSignal) {
      this.unsubscribeDecisionSignal = registerDecisionWakeSignal(() => {
        this.decisionScanNeeded = true;
        if (this.timer && !this.running) {
          setImmediate(() => {
            void this.runPass().catch((err) => logCaughtFailure('[ConnectorWake] pass failed', err));
          });
        }
      });
    }
    this.timer = setInterval(() => {
      void this.runPass().catch((err) => logCaughtFailure('[ConnectorWake] pass failed', err));
    }, this.config.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.unsubscribeDecisionSignal) {
      this.unsubscribeDecisionSignal();
      this.unsubscribeDecisionSignal = null;
    }
  }

  async stopAndDrain(): Promise<void> {
    this.stop();
    if (this.activePass) {
      await this.activePass.catch(() => undefined);
    }
  }

  /** In-flight task wakes, for operators and tests. Never includes settled ones. */
  pendingWakes(): PendingWake[] {
    return [...this.pending.values()].map((wake) => ({ ...wake }));
  }

  /** In-flight decision wakes, for operators and tests. Never includes settled ones. */
  pendingDecisionWakes(): PendingDecisionWake[] {
    return [...this.pendingDecisions.values()].map((wake) => ({ ...wake }));
  }

  /**
   * Register an authenticated `wake=1` or `wake=2` socket. The endpoint is the
   * PUBLISHED Connector registered for this principal; anything else is told
   * why it gets no wakes and keeps its ordinary event stream.
   */
  async attach(ws: WebSocket, principalId: string, protocol: WakeProtocol = 1): Promise<WakeAttachResult> {
    const services = await this.pool.query(
      `SELECT id FROM services
        WHERE principal_id = $1 AND kind = 'connector' AND status = 'published'
        ORDER BY id LIMIT 2`,
      [principalId],
    );
    if (services.rows.length === 0) return { enabled: false, reason: 'NOT_A_PUBLISHED_CONNECTOR' };
    if (services.rows.length > 1) return { enabled: false, reason: 'AMBIGUOUS_CONNECTOR' };
    const serviceId = String(services.rows[0].id);

    let endpoint = this.endpoints.get(principalId);
    if (!endpoint || endpoint.serviceId !== serviceId) {
      // A new endpoint starts at the feed HEAD: wakes are for readiness that
      // happens from now on, never a replay of retained history.
      const head = await this.pool.query('SELECT COALESCE(MAX(cursor), 0)::text AS cursor FROM feed_events');
      // Re-read after the await: a sibling socket may have registered first.
      const existing = this.endpoints.get(principalId);
      if (existing && existing.serviceId === serviceId) {
        endpoint = existing;
      } else {
        if (!existing && this.endpoints.size >= this.config.maxEndpoints && !this.evictOneOffline()) {
          return { enabled: false, reason: 'WAKE_CAPACITY' };
        }
        endpoint = {
          serviceId, principalId, cursor: String(head.rows[0]?.cursor ?? '0'),
          sockets: existing?.sockets ?? new Map<WebSocket, WakeProtocol>(), lastClosedAt: null,
        };
        this.endpoints.set(principalId, endpoint);
      }
    }
    // The socket may have closed while the lookups ran; never hold a dead one.
    if (ws.readyState !== WebSocket.OPEN) return { enabled: false, reason: 'WAKE_UNAVAILABLE' };
    endpoint.sockets.set(ws, protocol);
    endpoint.lastClosedAt = null;
    if (protocol === 3) this.decisionScanNeeded = true;
    return { enabled: true, serviceId };
  }

  detach(ws: WebSocket, principalId: string): void {
    // A closed socket reports no outcome: its acknowledged wakes are forgotten.
    for (const [wakeId, wake] of this.outcomeWakes) if (wake.socket === ws) this.outcomeWakes.delete(wakeId);
    const endpoint = this.endpoints.get(principalId);
    if (!endpoint || !endpoint.sockets.delete(ws)) return;
    if (endpoint.sockets.size === 0) endpoint.lastClosedAt = this.deps.clock();
  }

  /**
   * Settle a wake the board sent to this principal. Returns false — and
   * changes nothing — for an id that is unknown, already settled, issued to
   * another principal, or never actually sent. `via` names the protocol-2
   * socket the acknowledgement arrived on; without it the acknowledgement is
   * a protocol-1 one, which settles `implement` wakes only. A protocol-2
   * acknowledgement leaves the wake able to report its outcome on that socket.
   */
  async acknowledge(identity: WakeAckIdentity, ack: WakeAck, via?: { socket: WebSocket }): Promise<boolean> {
    const wake = this.pending.get(ack.wakeId);
    const protocol: WakeProtocol | null = via
      ? this.endpoints.get(identity.principalId)?.sockets.get(via.socket) ?? null
      : 1;
    if (!wake && via && protocol === 3) {
      return this.acknowledgeDecision(identity, { kind: 'decision', id: ack.wakeId, telemetry: ack.telemetry }, via);
    }
    if (!wake || wake.settling || wake.principalId !== identity.principalId || wake.sends === 0) return false;
    if (protocol === null || (wake.kind !== 'implement' && protocol < 2)
      || (PROTOCOL3_ONLY_KINDS.has(wake.kind as SecondaryWakeKind) && protocol < 3)) return false;
    wake.settling = true;
    const acknowledgedAt = this.deps.clock();
    const ingested = ack.telemetry
      ? await this.deps.ingestTelemetry(identity, ack.telemetry)
      : { reported: null, telemetry: NOT_REPORTED };
    await this.settle(wake, 'acknowledged', {
      acknowledgedAt, reported: ingested.reported, telemetry: ingested.telemetry,
    }, {
      principalId: identity.principalId,
      handle: identity.handle,
      authMethod: 'principal_api_key',
      credentialId: identity.credentialId,
    });
    if (via && protocol >= 2) this.rememberOutcomeWake(wake, via.socket);
    return true;
  }

  /**
   * Acknowledge an in-flight `kind: "decision"` wake on a protocol-3 socket.
   * Writes the receipt strictly to `audit_events` (resource_type='approval')
   * and marks `decision_wake_deliveries` acknowledged in one transaction.
   */
  async acknowledgeDecision(
    identity: WakeAckIdentity,
    ack: DecisionWakeAck,
    via?: { socket: WebSocket },
  ): Promise<boolean> {
    const wake = [...this.pendingDecisions.values()].find(
      (entry) => entry.principalId === identity.principalId && entry.approvalId === ack.id,
    );
    if (!wake || wake.settling || wake.sends === 0) return false;
    const protocol: WakeProtocol | null = via
      ? this.endpoints.get(identity.principalId)?.sockets.get(via.socket) ?? null
      : null;
    if (protocol !== 3) return false;
    wake.settling = true;
    const acknowledgedAt = this.deps.clock();
    if (ack.telemetry) {
      await this.deps.ingestTelemetry(identity, ack.telemetry);
    }
    await this.settleDecision(wake, 'acknowledged', acknowledgedAt, {
      principalId: identity.principalId,
      handle: identity.handle,
      authMethod: 'principal_api_key',
      credentialId: identity.credentialId,
    });
    return true;
  }

  /**
   * Record what the Connector reported it did with a wake (design section
   * 6.7). Returns false — and writes nothing — unless the wake was
   * acknowledged on THIS socket by this principal, the outcome is next in
   * order (`started` before `finished`; `refused`, `notified` and `finished`
   * end the wake), and the Connector can still read the Task now.
   */
  async recordOutcome(identity: WakeAckIdentity, report: WakeOutcomeReport, socket: WebSocket): Promise<boolean> {
    const wake = this.outcomeWakes.get(report.wakeId);
    if (!wake || wake.principalId !== identity.principalId || wake.socket !== socket) return false;
    if (report.outcome === 'finished' ? !wake.started : wake.started) return false;
    // A stream write never outlives the read: the Connector must still see the Task.
    const readable = await this.deps.canReadTask(identity.actor, wake.taskId);
    if (this.outcomeWakes.get(report.wakeId) !== wake) return false;
    if (!readable) {
      this.outcomeWakes.delete(report.wakeId);
      return false;
    }
    if (report.outcome === 'started') wake.started = true;
    else this.outcomeWakes.delete(report.wakeId);
    const receipt: TriggerReceipt = {
      wakeId: wake.wakeId,
      kind: wake.kind,
      outcome: report.outcome,
      reason: report.reason,
      serviceId: wake.serviceId,
      connectorPrincipalId: wake.principalId,
      taskId: wake.taskId,
      reportedAt: new Date(this.deps.clock()).toISOString(),
    };
    await this.writeEntry(
      triggerAuditWrite(receipt, {
        principalId: identity.principalId,
        handle: identity.handle,
        authMethod: 'principal_api_key',
        credentialId: identity.credentialId,
      }),
      TRIGGER_STREAM_EVENT_TYPE, triggerStreamContent(receipt), receipt, '[ConnectorWake] trigger outcome write failed',
    );
    return true;
  }

  /** One pass: discover new ready work, make due attempts, forget stale endpoints. */
  async runPass(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    let resolvePass!: () => void;
    this.activePass = new Promise<void>((r) => { resolvePass = r; });
    try {
      type DecisionPassState = {
        account: { id: string; handle: string; role: string | null };
        actor: AuthorizationActor;
        ids: Set<string>;
      };
      const decisionStates = new Map<string, DecisionPassState | null>();
      const getDecisionState = async (
        endpoint: Pick<WakeEndpoint, 'serviceId' | 'principalId'>,
      ): Promise<DecisionPassState | null> => {
        if (decisionStates.has(endpoint.serviceId)) {
          return decisionStates.get(endpoint.serviceId) ?? null;
        }
        const context = await this.resolveDecisionContext(endpoint);
        if (!context) {
          decisionStates.set(endpoint.serviceId, null);
          return null;
        }
        const ids = await this.listOwnerDecisionIds(endpoint, context);
        const state: DecisionPassState = { ...context, ids };
        decisionStates.set(endpoint.serviceId, state);
        return state;
      };

      const checkWithdrawal = this.decisionScanNeeded;
      this.decisionScanNeeded = false;
      if (checkWithdrawal && this.pendingDecisions.size > 0) {
        const activeDecisions = [...this.pendingDecisions.values()].filter((wake) => !wake.settling);
        if (activeDecisions.length > 0) {
          const prechecked = await this.batchDecisionStillOpen(activeDecisions, getDecisionState, { skipAttemptCap: true });
          for (const wake of activeDecisions) {
            if (wake.settling) continue;
            try {
              const stillOpen = prechecked.has(wake.wakeId)
                ? prechecked.get(wake.wakeId)!
                : await this.decisionStillOpen(wake, await getDecisionState({ serviceId: wake.serviceId, principalId: wake.principalId }));
              if (!wake.settling && !stillOpen) {
                await this.settleDecision(wake, 'superseded', null, SYSTEM_ACTOR);
              }
            } catch (err) {
              if (!this.stopped) logCaughtFailure('[ConnectorWake] decision withdrawal check failed', err);
            }
          }
        }
      }
      for (const endpoint of [...this.endpoints.values()]) {
        if (this.stopped) return;
        try {
          await this.scan(endpoint);
        } catch (err) {
          logCaughtFailure('[ConnectorWake] ready-work scan failed', err);
        }
        if (speaksProtocol3(endpoint)) {
          try {
            const state = await getDecisionState(endpoint);
            await this.scanDecisions(endpoint, state);
          } catch (err) {
            logCaughtFailure('[ConnectorWake] decision-wake scan failed', err);
          }
        }
      }
      for (const wake of [...this.pending.values()]) {
        if (wake.settling || this.deps.clock() < wake.nextAttemptAt) continue;
        try {
          await this.attempt(wake);
        } catch (err) {
          logCaughtFailure('[ConnectorWake] wake attempt failed', err);
        }
      }
      const now = this.deps.clock();
      const dueDecisions = [...this.pendingDecisions.values()].filter(
        (wake) => !wake.settling && now >= wake.nextAttemptAt,
      );
      if (dueDecisions.length > 0 && !this.stopped) {
        const precheckedOpen = await this.batchDecisionStillOpen(dueDecisions, getDecisionState);
        const batchSize = 4;
        for (let i = 0; i < dueDecisions.length; i += batchSize) {
          if (this.stopped) return;
          const chunk = dueDecisions.slice(i, i + batchSize);
          await Promise.all(chunk.map(async (wake) => {
            if (this.stopped || wake.settling) return;
            try {
              const state = await getDecisionState({ serviceId: wake.serviceId, principalId: wake.principalId });
              await this.attemptDecision(wake, state, precheckedOpen.get(wake.wakeId));
            } catch (err) {
              if (!this.stopped) logCaughtFailure('[ConnectorWake] decision wake attempt failed', err);
            }
          }));
        }
      }
      this.prune();
    } finally {
      this.running = false;
      this.activePass = null;
      resolvePass();
      if (this.decisionScanNeeded && this.timer && !this.stopped) {
        setImmediate(() => {
          void this.runPass().catch((err) => logCaughtFailure('[ConnectorWake] pass failed', err));
        });
      }
    }
  }

  private async scan(endpoint: WakeEndpoint): Promise<void> {
    const inFlight = [...this.pending.values()].filter((wake) => wake.serviceId === endpoint.serviceId);
    let room = this.config.maxPendingPerEndpoint - inFlight.length;
    // Backpressure, not loss: the cursor does not move while there is no room.
    if (room <= 0) return;

    const actorResult = await this.deps.subscribers.actorForConnector(endpoint.serviceId);
    if (!actorResult.ok || actorResult.principalId !== endpoint.principalId) return;
    const ceiling = authorizationService.authorizeRoute(
      actorResult.actor, requiredScopeFor('GET', DELIVERY_MIRRORED_PATH),
    );
    if (!ceiling.allowed) return;

    // A server-side bookmark (card bb88d00b): hidden rows are passed over for good.
    const page = await this.deps.feed.listSince(actorResult.actor, endpoint.cursor, Math.min(200, room), { basis: 'scanned' });
    const ready = page.events.filter((event) => event.objectType === 'task'
      && GO_SIGNAL_EVENTS.includes(event.name as typeof GO_SIGNAL_EVENTS[number]));
    let assignedIds = new Set<string>();
    if (ready.length > 0) {
      const assigned = await this.pool.query(
        `SELECT id FROM tasks WHERE id = ANY($1::uuid[]) AND execution_service_id = $2
            AND (project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = tasks.project_id AND p.status = 'archived'))`,
        [[...new Set(ready.map((event) => String(event.objectId)))], endpoint.serviceId],
      );
      assignedIds = new Set(assigned.rows.map((row: any) => String(row.id)));
    }
    // Protocol 2 only: the Verify and Stuck items these events may have opened.
    const maxProto: WakeProtocol = speaksProtocol3(endpoint) ? 3 : speaksProtocol2(endpoint) ? 2 : 1;
    const kinds = maxProto >= 2
      ? await this.openKinds(endpoint, actorResult.actor, page.events, maxProto)
      : null;
    const now = this.deps.clock();
    let cursor = page.nextCursor;
    let handled = endpoint.cursor;
    for (const event of page.events) {
      const taskId = String(event.objectId);
      const raise: Array<{ kind: WakeKind; occurrence: string | null; verifierPrincipalId: string | null }> = [];
      if (ready.includes(event) && assignedIds.has(taskId)
        && !inFlight.some((wake) => wake.taskId === taskId && wake.kind === 'implement')) {
        const invalidImpl = await connectorSelectabilityService.invalidRolesForTask(this.pool, taskId, ['implementer']);
        if (invalidImpl.length > 0) {
          await connectorSelectabilityService.suppressWakeIfSelectionInvalid(this.pool, taskId, 'implementer');
        } else if (await executionDriftService.suppressWakeIfNeedsAdjustment(this.pool, taskId, 'implementer')) {
          // Card e8abb985 OL-2 (design §4.1): a withdrawn Connector choice holds the wake; one notice.
        } else if (!(await this.isImplementWakeUnconfirmed(taskId, endpoint.serviceId))) {
          raise.push({ kind: 'implement', occurrence: null, verifierPrincipalId: null });
        }
      }
      if (kinds) {
        for (const kind of wakeKindsOpenedBy(event, maxProto)) {
          const open = kinds.occurrence(kind, taskId);
          if (!open) continue;
          if (raise.some((item) => item.kind === kind)) continue;
          const key = this.rungKey(taskId, kind, endpoint.principalId);
          const flying = inFlight.find((wake) => wake.taskId === taskId && wake.kind === kind);
          if (flying && flying.occurrence === open.occurrence) continue;
          if (!flying && this.rung.get(key) === open.occurrence) continue;
          raise.push({ kind, occurrence: open.occurrence, verifierPrincipalId: open.verifierPrincipalId });
        }
      }
      if (raise.length > room) {
        // No room for every wake this event raises: stop before it, so the
        // next pass reads it again rather than losing part of it.
        cursor = handled;
        break;
      }
      for (const item of raise) {
        const flying = inFlight.find((wake) => wake.taskId === taskId && wake.kind === item.kind);
        if (flying) {
          // A new occurrence of the same item replaces the one still in flight
          // (unless its acknowledgement is being settled right now).
          if (!flying.settling) {
            await this.settle(flying, 'superseded', { taskStatus: kinds?.status(taskId) ?? null }, SYSTEM_ACTOR);
          }
          inFlight.splice(inFlight.indexOf(flying), 1);
          room += 1;
        }
        const wake: PendingWake = {
          wakeId: randomUUID(),
          kind: item.kind,
          serviceId: endpoint.serviceId,
          principalId: endpoint.principalId,
          taskId,
          feedCursor: String(event.cursor),
          attempts: 0,
          sends: 0,
          firstSentAt: null,
          nextAttemptAt: now,
          settling: false,
          occurrence: item.occurrence,
          verifierPrincipalId: item.verifierPrincipalId,
        };
        this.pending.set(wake.wakeId, wake);
        inFlight.push(wake);
        room -= 1;
        if (item.kind !== 'implement' && item.occurrence !== null) {
          this.remember(this.rungKey(taskId, item.kind, endpoint.principalId), item.occurrence);
        }
      }
      handled = String(event.cursor);
    }
    // Advance the endpoint cursor strictly last after pending wakes, settles, and remember():
    // connectorWakeKindsDb.integration.test.ts evaluated() polls endpoint.cursor >= MAX(cursor)
    // to detect when this scan pass has finished committing its wake state.
    endpoint.cursor = cursor;
  }

  private rungKey(taskId: string, kind: WakeKind, principalId: string): string {
    return `${taskId}|${kind}|${principalId}`;
  }

  private remember(key: string, occurrence: string): void {
    this.rung.delete(key);
    this.rung.set(key, occurrence);
    while (this.rung.size > RUNG_OCCURRENCES_LIMIT) {
      const oldest = this.rung.keys().next().value;
      if (oldest === undefined) break;
      this.rung.delete(oldest);
    }
  }

  /** The Action Center viewer for a Connector's own actor: a bearer, never a session. */
  private kindsViewer(principalId: string, actor: AuthorizationActor): ActionsViewer {
    return {
      principalId,
      isSession: false,
      taskScope: this.deps.taskScope(actor),
      projectScope: null,
      hub: {
        principalId,
        isRoot: scopesSatisfy(actor.scopes, 'root'),
        administratorOk: false,
        principalKind: null,
        scopes: actor.scopes,
        actor,
        authMethod: 'principal_api_key',
      },
    };
  }

  /**
   * The Task's Verifier and whether it is the Connector's own work: the
   * Connector is in G(Task), or the Task's exact Verifier is a non-person the
   * chain guard refuses (design section 6.8; the one guard SQL).
   */
  private async taskFacts(taskIds: string[], endpoint: Pick<WakeEndpoint, 'serviceId' | 'principalId'>): Promise<Map<string, TaskFacts>> {
    const facts = new Map<string, TaskFacts>();
    if (taskIds.length === 0) return facts;
    const result = await this.pool.query(
      `SELECT t.id::text AS id, t.status, t.verifier_principal_id::text AS verifier_id,
              t.shepherd_principal_id::text AS shepherd_id,
              t.execution_service_id::text AS execution_service_id,
              t.owner_principal_id::text AS owner_id,
              t.auto_start,
              t.possibly_stalled_at,
              (SELECT p.status FROM projects p WHERE p.id = t.project_id) AS project_status,
              (${connectorWakeOwnWorkSql('t', '$2::uuid')}) AS own_work
         FROM tasks t
        WHERE t.id = ANY($1::uuid[])`,
      [taskIds, endpoint.principalId],
    );
    for (const row of result.rows) {
      facts.set(String(row.id), {
        status: String(row.status),
        projectStatus: row.project_status ? String(row.project_status) : null,
        verifierPrincipalId: row.verifier_id ? String(row.verifier_id) : null,
        shepherdPrincipalId: row.shepherd_id ? String(row.shepherd_id) : null,
        executionServiceId: row.execution_service_id ? String(row.execution_service_id) : null,
        ownerPrincipalId: row.owner_id ? String(row.owner_id) : null,
        autoStart: row.auto_start === true,
        possiblyStalledAt: row.possibly_stalled_at ? new Date(row.possibly_stalled_at).toISOString() : null,
        ownWork: row.own_work === true,
      });
    }
    return facts;
  }

  /**
   * Which Verify and Stuck items are open for this Connector now, for the
   * Tasks these events could have opened one on. Read under the Connector's
   * own actor and the `GET /notifications/actions` ceiling (the pull these
   * kinds mirror), through the Action Center's per-Task form.
   */
  private async isImplementWakeUnconfirmed(taskId: string, serviceId: string): Promise<boolean> {
    const unconfirmed = await taskContentConsentService.unconfirmedRolesForTask(
      this.pool,
      taskId,
      ['implementer'],
      serviceId,
    );
    return unconfirmed.length > 0;
  }

  private async openKinds(
    endpoint: Pick<WakeEndpoint, 'serviceId' | 'principalId'>,
    actor: AuthorizationActor,
    events: Array<Pick<FeedEvent, 'name' | 'objectType' | 'objectId' | 'payload'> & { cursor?: string | number }>,
    protocol: WakeProtocol = 2,
  ): Promise<{
    occurrence: (kind: SecondaryWakeKind, taskId: string) => { occurrence: string; verifierPrincipalId: string | null } | null;
    status: (taskId: string) => string | null;
  }> {
    const ids = [...new Set(events.filter((event) => wakeKindsOpenedBy(event, protocol).length > 0)
      .map((event) => String(event.objectId)))];
    const none = { occurrence: () => null, status: () => null };
    if (ids.length === 0) return none;
    if (!authorizationService.authorizeRoute(actor, requiredScopeFor('GET', '/notifications/actions')).allowed) return none;
    const open = await this.deps.actions.openTaskItems(this.kindsViewer(endpoint.principalId, actor), ids);
    const facts = await this.taskFacts(ids, endpoint);
    const invalidMap = new Map<string, Set<NamingRole>>();
    const driftedMap = new Map<string, Set<NamingRole>>();
    const unconfirmedMap = new Map<string, Set<ConsentRole>>();
    for (const id of ids) {
      const inv = await connectorSelectabilityService.invalidRolesForTask(this.pool, id, ['shepherd', 'verifier']);
      if (inv.length > 0) invalidMap.set(id, new Set(inv.map((i) => i.role)));
      // Card e8abb985 OL-2 (design §4.1): Shepherd / Verifier roles whose drift holds runs.
      const drifted = await executionDriftService.blockingRolesForTask(this.pool, id, ['shepherd', 'verifier']);
      if (drifted.length > 0) driftedMap.set(id, new Set(drifted.map((d) => d.role)));
      const unc = await taskContentConsentService.unconfirmedRolesForTask(this.pool, id, undefined, endpoint.serviceId);
      if (unc.length > 0) unconfirmedMap.set(id, new Set(unc.map((u) => u.role)));
    }
    return {
      occurrence: (kind, taskId) => {
        const fact = facts.get(taskId);
        if (!fact || fact.projectStatus === 'archived') return null;
        const openRole: NamingRole | null = kind === 'verify'
          ? 'verifier'
          : ['armable', 'possibly_stalled', 'orchestrate'].includes(kind)
            ? 'shepherd'
            : null;
        if (openRole && invalidMap.get(taskId)?.has(openRole)) {
          void connectorSelectabilityService.suppressWakeIfSelectionInvalid(this.pool, taskId, openRole);
          return null;
        }
        if (openRole && driftedMap.get(taskId)?.has(openRole)) {
          void executionDriftService.suppressWakeIfNeedsAdjustment(this.pool, taskId, openRole).catch(() => undefined);
          return null;
        }
        const unconfirmedSet = unconfirmedMap.get(taskId);
        if (unconfirmedSet && unconfirmedSet.size > 0) {
          if (openRole && unconfirmedSet.has(openRole)) return null;
          if (kind === 'review_waiting') {
            const rwRole: ConsentRole = fact.verifierPrincipalId === endpoint.principalId ? 'verifier' : 'shepherd';
            if (unconfirmedSet.has(rwRole)) return null;
          }
          if (kind === 'stuck' || kind === 'guidance') return null;
        }
        if (kind === 'verify') {
          const item = open.verify.get(taskId);
          if (!item || !item.reasons.some((reason) => VERIFY_WAKE_REASONS.includes(reason))) return null;
          // Never ring a Connector to verify its own work (see the header).
          if (fact.ownWork) return null;
          return { occurrence: verifyOccurrence(item, fact.verifierPrincipalId), verifierPrincipalId: fact.verifierPrincipalId };
        }
        if (kind === 'stuck') {
          const item = open.stuck.get(taskId);
          return item ? { occurrence: item.since, verifierPrincipalId: null } : null;
        }
        const guidanceEvents = events.filter((e) => String(e.objectId) === taskId && e.name === 'task.guidance');
        const cursorOccurrence = String(events.find((e) => String(e.objectId) === taskId)?.cursor ?? fact.status);
        if (kind === 'armable') {
          if (fact.status !== 'todo' || fact.autoStart || fact.shepherdPrincipalId !== endpoint.principalId) return null;
          return { occurrence: `armable:${taskId}:${fact.shepherdPrincipalId}`, verifierPrincipalId: null };
        }
        if (kind === 'orchestrate') {
          if (fact.shepherdPrincipalId !== endpoint.principalId) return null;
          return { occurrence: `orchestrate:${taskId}:${cursorOccurrence}`, verifierPrincipalId: null };
        }
        if (kind === 'possibly_stalled') {
          if (fact.status !== 'in-progress' || !fact.possiblyStalledAt || fact.shepherdPrincipalId !== endpoint.principalId) return null;
          return { occurrence: `possibly_stalled:${fact.possiblyStalledAt}`, verifierPrincipalId: null };
        }
        if (kind === 'review_waiting') {
          if (fact.status !== 'review') return null;
          if (fact.verifierPrincipalId !== endpoint.principalId && fact.shepherdPrincipalId !== endpoint.principalId) return null;
          return { occurrence: `review_waiting:${taskId}:${cursorOccurrence}`, verifierPrincipalId: fact.verifierPrincipalId };
        }
        if (kind === 'guidance') {
          const shepherdGuidance = guidanceEvents.find((e) => (e.payload as { target?: unknown } | undefined)?.target === 'shepherd');
          if (shepherdGuidance && fact.shepherdPrincipalId === endpoint.principalId) {
            const occ = String(shepherdGuidance.cursor ?? cursorOccurrence);
            return { occurrence: `guidance:shepherd_override:${taskId}:${occ}`, verifierPrincipalId: null };
          }
          const workerGuidance = guidanceEvents.find((e) => (e.payload as { target?: unknown } | undefined)?.target !== 'shepherd');
          if (workerGuidance || guidanceEvents.length === 0) {
            if (fact.executionServiceId === endpoint.serviceId || fact.ownerPrincipalId === endpoint.principalId) {
              const occ = String(workerGuidance?.cursor ?? cursorOccurrence);
              return { occurrence: `guidance:${taskId}:${occ}`, verifierPrincipalId: null };
            }
          }
          return null;
        }
        return null;
      },
      status: (taskId) => facts.get(taskId)?.status ?? null,
    };
  }

  /**
   * The `verify`/`stuck` withdrawal rule (design section 6.1, B4), re-read
   * under the Connector's CURRENT actor before every send: the item is still
   * open for this Connector and, for `verify`, its Verifier is the one the
   * wake was raised for. Anything else withdraws the wake. (A new occurrence of
   * the same item is raised by the scan, which replaces the one in flight.)
   */
  private async kindStillOpen(wake: PendingWake): Promise<{ open: boolean; taskStatus: string | null }> {
    const wakeRole: NamingRole | null = wake.kind === 'verify'
      ? 'verifier'
      : ['armable', 'possibly_stalled', 'orchestrate'].includes(wake.kind)
        ? 'shepherd'
        : null;
    if (wakeRole) {
      const invalidWake = await connectorSelectabilityService.invalidRolesForTask(this.pool, wake.taskId, [wakeRole]);
      if (invalidWake.length > 0) {
        await connectorSelectabilityService.suppressWakeIfSelectionInvalid(this.pool, wake.taskId, wakeRole);
        return { open: false, taskStatus: null };
      }
      // Card e8abb985 OL-2 (design §4.1): the woken role's withdrawn choice withdraws the wake.
      if (await executionDriftService.suppressWakeIfNeedsAdjustment(this.pool, wake.taskId, wakeRole)) {
        return { open: false, taskStatus: null };
      }
    }
    const unconfirmedWake = await taskContentConsentService.unconfirmedRolesForTask(
      this.pool,
      wake.taskId,
      wakeRole ? [wakeRole] : undefined,
      wake.serviceId,
    );
    if (unconfirmedWake.length > 0) {
      return { open: false, taskStatus: null };
    }
    const endpoint = { serviceId: wake.serviceId, principalId: wake.principalId };
    const facts = await this.taskFacts([wake.taskId], endpoint);
    const taskStatus = facts.get(wake.taskId)?.status ?? null;
    const actorResult = await this.deps.subscribers.actorForConnector(wake.serviceId);
    if (!actorResult.ok || actorResult.principalId !== wake.principalId) return { open: false, taskStatus };
    if (!authorizationService.authorizeRoute(actorResult.actor, requiredScopeFor('GET', DELIVERY_MIRRORED_PATH)).allowed) {
      return { open: false, taskStatus };
    }
    const eventNameByKind: Record<SecondaryWakeKind, string> = {
      verify: 'task.review_requested',
      stuck: 'task.stuck',
      armable: 'task.armable',
      possibly_stalled: 'task.possibly_stalled',
      review_waiting: 'task.review_waiting',
      orchestrate: 'task.updated',
      guidance: 'task.guidance',
    };
    const protoNeeded: WakeProtocol = PROTOCOL3_ONLY_KINDS.has(wake.kind as SecondaryWakeKind) ? 3 : 2;
    const kinds = await this.openKinds(endpoint, actorResult.actor, [{
      name: eventNameByKind[wake.kind as SecondaryWakeKind],
      objectType: 'task', objectId: wake.taskId,
      payload: wake.kind === 'guidance' && Boolean(wake.occurrence?.startsWith('guidance:shepherd_override:'))
        ? { target: 'shepherd' }
        : {},
      cursor: wake.feedCursor,
    }], protoNeeded);
    // The item closed (left Review, episode over) or is no longer this Connector's to see.
    const itemOpen = kinds.occurrence(wake.kind as SecondaryWakeKind, wake.taskId) !== null;
    // `verify` only: the Verifier is still the one the wake was raised for.
    const sameVerifier = wake.kind !== 'verify'
      || (facts.get(wake.taskId)?.verifierPrincipalId ?? null) === wake.verifierPrincipalId;
    return { open: itemOpen && sameVerifier, taskStatus };
  }

  private async attempt(wake: PendingWake): Promise<void> {
    if (wake.attempts >= this.config.maxAttempts) {
      await this.settle(wake, wake.sends > 0 ? 'unanswered' : 'offline', {}, SYSTEM_ACTOR);
      return;
    }
    if (wake.kind === 'implement') {
      // Still this Connector's ready work? Claimed, reassigned, disarmed or
      // moved on: the wake is withdrawn and says so, rather than ringing on.
      const current = await this.pool.query(
        `SELECT status, auto_start, execution_service_id, execution_profile,
                (SELECT p.status FROM projects p WHERE p.id = tasks.project_id) AS project_status
           FROM tasks WHERE id = $1`,
        [wake.taskId],
      );
      if (wake.settling) return;
      const row = current.rows[0];
      const unitRef = typeof row?.execution_profile?.unitRef === 'string'
        ? row.execution_profile.unitRef.trim()
        : '';
      let toolDisabled = false;
      if (unitRef && row && String(row.execution_service_id ?? '') === wake.serviceId
        && row.status === 'todo' && row.auto_start === true) {
        const toolRes = await this.pool.query(
          'SELECT COALESCE(is_enabled, FALSE) AS is_enabled FROM connector_tool_settings WHERE service_id = $1',
          [wake.serviceId],
        );
        if (wake.settling) return;
        toolDisabled = toolRes.rows[0]?.is_enabled !== true;
      }
      const implInvalid = (await connectorSelectabilityService.invalidRolesForTask(this.pool, wake.taskId, ['implementer'])).length > 0;
      if (implInvalid) {
        await connectorSelectabilityService.suppressWakeIfSelectionInvalid(this.pool, wake.taskId, 'implementer');
      }
      // Card e8abb985 OL-2 (design §4.1): a withdrawn Connector choice withdraws the implement wake.
      const implDrifted = !implInvalid && await executionDriftService.suppressWakeIfNeedsAdjustment(this.pool, wake.taskId, 'implementer');
      const implUnconfirmed = await this.isImplementWakeUnconfirmed(wake.taskId, wake.serviceId);
      // Task e40a192e: if a verified device binding exists for this connector, enforce confirmed + non-lost/stale/conflicting state before sending wake.
      let verifiedDeviceBlocked = false;
      try {
        const devBindRes = await this.pool.query(
          `SELECT b.binding_state, cd.availability, cd.lost_at, cd.retired_at
             FROM connector_device_bindings b
             LEFT JOIN connector_devices cd ON cd.id = b.device_id
            WHERE b.connector_principal_id = $1
            ORDER BY CASE WHEN b.binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting') AND b.revoked_at IS NULL THEN 0 ELSE 1 END,
                     b.updated_at DESC
            LIMIT 1`,
          [wake.principalId],
        );
        const dbRow = devBindRes.rows?.[0];
        if (dbRow) {
          const st = String(dbRow.binding_state ?? '');
          const avail = String(dbRow.availability ?? 'unknown');
          if (st !== 'confirmed' || dbRow.lost_at || dbRow.retired_at || avail === 'offline') {
            verifiedDeviceBlocked = true;
          }
        }
      } catch {
        // Resilient when running mocked pools without migration 246 tables.
      }
      if (!row || row.project_status === 'archived'
        || String(row.execution_service_id ?? '') !== wake.serviceId
        || row.status !== 'todo' || row.auto_start !== true
        || toolDisabled
        || implInvalid
        || implDrifted
        || implUnconfirmed
        || verifiedDeviceBlocked) {
        await this.settle(wake, 'superseded', { taskStatus: row ? String(row.status) : null }, SYSTEM_ACTOR);
        return;
      }
    } else {
      const still = await this.kindStillOpen(wake);
      if (wake.settling) return;
      if (!still.open) {
        await this.settle(wake, 'superseded', { taskStatus: still.taskStatus }, SYSTEM_ACTOR);
        return;
      }
    }
    wake.attempts += 1;
    const now = this.deps.clock();
    const endpoint = this.endpoints.get(wake.principalId);
    const needsProto3 = PROTOCOL3_ONLY_KINDS.has(wake.kind as SecondaryWakeKind);
    const open = endpoint
      ? [...endpoint.sockets].filter(([ws, protocol]) => ws.readyState === WebSocket.OPEN
        && ws.bufferedAmount <= SOCKET_BUFFER_LIMIT
        && (wake.kind === 'implement' || (needsProto3 ? protocol >= 3 : protocol >= 2)))
      : [];
    if (open.length > 0) {
      const v1 = JSON.stringify({
        type: 'wake', wakeId: wake.wakeId, taskId: wake.taskId, cursor: wake.feedCursor, attempt: wake.attempts,
      });
      const v2 = JSON.stringify({
        type: 'wake', wakeId: wake.wakeId, taskId: wake.taskId, kind: wake.kind, cursor: wake.feedCursor, attempt: wake.attempts,
      });
      for (const [ws, protocol] of open) ws.send(protocol >= 2 ? v2 : v1, () => undefined);
      wake.sends += 1;
      if (wake.firstSentAt === null) wake.firstSentAt = now;
    }
    wake.nextAttemptAt = now + wakeBackoffMs(wake.attempts, this.config);
  }

  private rememberOutcomeWake(wake: PendingWake, socket: WebSocket): void {
    const ofSocket = [...this.outcomeWakes.values()].filter((entry) => entry.socket === socket);
    if (ofSocket.length >= OUTCOME_WAKES_PER_SOCKET) this.outcomeWakes.delete(ofSocket[0].wakeId);
    this.outcomeWakes.set(wake.wakeId, {
      wakeId: wake.wakeId, kind: wake.kind, taskId: wake.taskId, serviceId: wake.serviceId,
      principalId: wake.principalId, socket, started: false,
    });
  }

  private async settle(
    wake: PendingWake,
    outcome: WakeOutcome,
    detail: Parameters<typeof buildWakeReceipt>[3],
    actor: AuditActor,
  ): Promise<void> {
    wake.settling = true;
    this.pending.delete(wake.wakeId);
    const receipt = buildWakeReceipt(wake, outcome, this.deps.clock(), detail);
    await this.writeEntry(
      wakeAuditWrite(receipt, actor), WAKE_STREAM_EVENT_TYPE, wakeStreamContent(receipt), receipt,
      '[ConnectorWake] receipt write failed',
    );
  }

  /** The audit row and the `system` stream entry, in one transaction. */
  private async writeEntry(
    audit: AuditWrite,
    eventType: string,
    content: string,
    metadata: WakeReceipt | TriggerReceipt,
    failure: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.deps.audit.record(audit, client);
      await client.query(
        `INSERT INTO task_stream_entries (task_id, provenance, event_type, content, metadata, server_written)
         VALUES ($1, 'system', $2, $3, $4, TRUE)`,
        [metadata.taskId, eventType, content, metadata],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      logCaughtFailure(failure, err);
    } finally {
      client.release();
    }
  }

  private accountDecisionViewer(account: { id: string; handle: string; role: string | null }): ActionsViewer {
    const role = resolveActorRole({ handle: account.handle, principalRole: account.role });
    const scopes = scopesForRole(role);
    const actor: AuthorizationActor = {
      principalId: account.id,
      handle: account.handle,
      role,
      scopes,
      authenticated: true,
      authMethod: 'session',
    };
    return {
      principalId: account.id,
      isSession: true,
      taskScope: this.deps.taskScope(actor),
      projectScope: scopesSatisfy(scopes, 'projects:read')
        ? authorizationRepository.listScope(actor, 'project', 'read')
        : null,
      hub: {
        principalId: account.id,
        isRoot: scopesSatisfy(scopes, 'root'),
        administratorOk: ADMINISTRATOR_ROLES.includes(role),
        principalKind: 'human',
        scopes,
        actor,
        authMethod: 'session',
      },
    };
  }

  private decisionRungKey(approvalId: string, principalId: string): string {
    return `${approvalId}|decision|${principalId}`;
  }

  private rememberDecisionRung(key: string): void {
    this.decisionRung.delete(key);
    this.decisionRung.add(key);
    while (this.decisionRung.size > RUNG_OCCURRENCES_LIMIT) {
      const oldest = this.decisionRung.values().next().value;
      if (oldest === undefined) break;
      this.decisionRung.delete(oldest);
    }
  }

  private async resolveDecisionContext(endpoint: Pick<WakeEndpoint, 'serviceId' | 'principalId'>): Promise<{
    account: { id: string; handle: string; role: string | null };
    actor: AuthorizationActor;
  } | null> {
    const eligibility = await this.pool.query(
      `SELECT acc.id::text AS account_id, acc.handle AS account_handle, acc.role AS account_role
         FROM services s
         JOIN principals conn ON conn.id = s.principal_id
         JOIN principals acc ON acc.id = conn.parent_principal_id
        WHERE s.id = $1
          AND s.principal_id = $2
          AND s.kind = 'connector'
          AND s.status = 'published'
          AND s.decision_wake_enabled = TRUE
          AND conn.kind = 'service'
          AND conn.status = 'active'
          AND NOT conn.legacy_identity
          AND acc.kind = 'human'
          AND acc.status = 'active'
          AND acc.parent_principal_id IS NULL
          AND NOT acc.legacy_identity`,
      [endpoint.serviceId, endpoint.principalId],
    );
    const row = eligibility.rows[0];
    if (!row) return null;

    const actorResult = await this.deps.subscribers.actorForConnector(endpoint.serviceId);
    if (!actorResult.ok || actorResult.principalId !== endpoint.principalId) return null;
    if (!authorizationService.authorizeRoute(actorResult.actor, requiredScopeFor('GET', '/notifications/actions/owner')).allowed) {
      return null;
    }
    const links = actorResult.actor.delegation?.links;
    if (!links || links.length < 2 || links.some((link) => link.legacyIdentity)) return null;
    const top = links[links.length - 1];
    if (top.principalId !== String(row.account_id)) return null;

    return {
      account: {
        id: String(row.account_id),
        handle: String(row.account_handle),
        role: row.account_role ? String(row.account_role) : null,
      },
      actor: actorResult.actor,
    };
  }

  private async listOwnerDecisionIds(
    endpoint: Pick<WakeEndpoint, 'serviceId' | 'principalId'>,
    context: { account: { id: string; handle: string; role: string | null }; actor: AuthorizationActor },
  ): Promise<Set<string>> {
    const accountViewer = this.accountDecisionViewer(context.account);
    if (this.deps.actions.openOwnerDecisionIds) {
      const decisionIds = await this.deps.actions.openOwnerDecisionIds(accountViewer);
      return new Set(decisionIds.filter((id) => UUID_SHAPE.test(id)));
    }
    if (!this.deps.actions.listForOwner) return new Set();
    const callerViewer: ActionsViewer = {
      ...this.kindsViewer(endpoint.principalId, context.actor),
      skillScope: null,
      skillViewer: null,
    };
    const ownerQueue = await this.deps.actions.listForOwner(callerViewer, accountViewer);
    const ids = new Set<string>();
    for (const item of ownerQueue.items) {
      if (
        item.kind === 'decision'
        && (item.waitingOn === 'account' || item.waitingOn === 'both')
        && item.object.type === 'approval'
        && UUID_SHAPE.test(item.object.id)
      ) {
        ids.add(item.object.id);
      }
    }
    return ids;
  }

  private isNewerDecisionCandidate(
    candidateIso: string | null,
    candidateId: string,
    victim: PendingDecisionWake,
    scanSeq: number,
  ): boolean {
    const victimMeta = this.decisionMeta.get(victim.wakeId);
    const victimIso = victimMeta?.requestedAtIso ?? null;
    if (candidateIso !== null && victimIso !== null) {
      return candidateIso > victimIso || (candidateIso === victimIso && candidateId > victim.approvalId);
    }
    return scanSeq > (victimMeta?.scanSeq ?? scanSeq);
  }

  private pickPreemptibleDecisionWake(
    inFlight: PendingDecisionWake[],
    candidateIso: string | null,
    candidateId: string,
    scanSeq: number,
    now: number,
  ): PendingDecisionWake | null {
    // Only wakes whose frame was actually sent (`sends >= 1`) and not already settling may yield.
    const evictable = inFlight.filter((wake) => !wake.settling && wake.sends >= 1);
    if (evictable.length === 0) return null;
    evictable.sort((a, b) => {
      const aMeta = this.decisionMeta.get(a.wakeId);
      const bMeta = this.decisionMeta.get(b.wakeId);
      const aIso = aMeta?.requestedAtIso ?? '';
      const bIso = bMeta?.requestedAtIso ?? '';
      if (aIso !== bIso) return aIso < bIso ? -1 : 1;
      const aSent = a.firstSentAt ?? 0;
      const bSent = b.firstSentAt ?? 0;
      if (aSent !== bSent) return aSent - bSent;
      const aSeq = aMeta?.scanSeq ?? 0;
      const bSeq = bMeta?.scanSeq ?? 0;
      if (aSeq !== bSeq) return aSeq - bSeq;
      return a.approvalId < b.approvalId ? -1 : a.approvalId > b.approvalId ? 1 : 0;
    });
    const olderVictim = evictable.find((wake) =>
      this.isNewerDecisionCandidate(candidateIso, candidateId, wake, scanSeq),
    );
    if (olderVictim) return olderVictim;
    return evictable.find((wake) => now >= wake.nextAttemptAt) ?? null;
  }

  private async batchDecisionStillOpen<S extends { account: { id: string; handle: string; role: string | null }; actor: AuthorizationActor; ids: Set<string> }>(
    dueWakes: PendingDecisionWake[],
    getDecisionState: (endpoint: Pick<WakeEndpoint, 'serviceId' | 'principalId'>) => Promise<S | null>,
    opts?: { skipAttemptCap?: boolean },
  ): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const byPrincipal = new Map<string, PendingDecisionWake[]>();
    for (const wake of dueWakes) {
      if (!opts?.skipAttemptCap && wake.attempts >= this.config.maxAttempts) continue;
      const list = byPrincipal.get(wake.principalId) ?? [];
      list.push(wake);
      byPrincipal.set(wake.principalId, list);
    }
    for (const [principalId, wakes] of byPrincipal) {
      if (wakes.length < 2) continue;
      const state = await getDecisionState({ serviceId: wakes[0].serviceId, principalId });
      const checkable: PendingDecisionWake[] = [];
      for (const wake of wakes) {
        if (!state || state.account.id !== wake.decidingAccountPrincipalId || !state.ids.has(wake.approvalId)) {
          result.set(wake.wakeId, false);
        } else {
          checkable.push(wake);
        }
      }
      if (checkable.length < 2) continue;
      const approvalIds = [...new Set(checkable.map((w) => w.approvalId))];
      const eligible = await this.pool.query(
        `WITH RECURSIVE conn_subtree AS (
           SELECT id FROM principals WHERE id = $1
           UNION ALL
           SELECT p.id FROM principals p JOIN conn_subtree s ON p.parent_principal_id = s.id
         )
         SELECT a.id::text AS approval_id,
                (a.requester_principal_id IN (SELECT id FROM conn_subtree)) AS in_connector_subtree
           FROM approvals a
          WHERE a.id = ANY($2::uuid[])
            AND a.status = 'pending'`,
        [principalId, approvalIds],
      );
      const openIds = new Set<string>();
      for (const row of eligible.rows) {
        if (row.in_connector_subtree !== true) openIds.add(String(row.approval_id));
      }
      for (const wake of checkable) {
        result.set(wake.wakeId, openIds.has(wake.approvalId));
      }
    }
    return result;
  }

  private async scanDecisions(
    endpoint: WakeEndpoint,
    contextState?: { account: { id: string; handle: string; role: string | null }; actor: AuthorizationActor; ids: Set<string> } | null,
  ): Promise<void> {
    if (!speaksProtocol3(endpoint) || (!this.deps.actions.openOwnerDecisionIds && !this.deps.actions.listForOwner)) return;
    const scanSeq = ++this.decisionScanSeq;
    const inFlight = [...this.pendingDecisions.values()].filter((wake) => wake.serviceId === endpoint.serviceId);
    let room = this.config.maxPendingPerEndpoint - inFlight.length;

    const resolved = contextState !== undefined
      ? contextState
      : await (async () => {
        const ctx = await this.resolveDecisionContext(endpoint);
        return ctx ? { ...ctx, ids: await this.listOwnerDecisionIds(endpoint, ctx) } : null;
      })();
    if (!resolved) return;

    const candidateIds = [...resolved.ids];
    if (candidateIds.length === 0) return;

    const unexamined = candidateIds.filter((approvalId) => {
      if (inFlight.some((wake) => wake.approvalId === approvalId)) return false;
      return !this.decisionRung.has(this.decisionRungKey(approvalId, endpoint.principalId));
    });
    if (unexamined.length === 0) return;
    if (room <= 0 && !inFlight.some((wake) => !wake.settling && wake.sends >= 1)) return;

    // E1085: NEVER ring a Connector that IS the requester OR whose subtree holds
    // the requester (even when the deciding Account is the requester's own Account).
    const approvalsRes = await this.pool.query(
      `WITH RECURSIVE conn_subtree AS (
         SELECT id FROM principals WHERE id = $1
         UNION ALL
         SELECT p.id FROM principals p JOIN conn_subtree s ON p.parent_principal_id = s.id
       )
       SELECT a.id::text AS approval_id,
              (a.requester_principal_id IN (SELECT id FROM conn_subtree)) AS in_connector_subtree,
              (d.wake_id IS NOT NULL) AS already_recorded,
              to_char(a.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS requested_at_iso
         FROM approvals a
         LEFT JOIN decision_wake_deliveries d
           ON d.approval_id = a.id
          AND d.recipient_principal_id = $1
        WHERE a.id = ANY($2::uuid[])
          AND a.status = 'pending'
        ORDER BY a.requested_at DESC, a.id DESC`,
      [endpoint.principalId, unexamined],
    );

    const now = this.deps.clock();
    for (const row of approvalsRes.rows) {
      const approvalId = String(row.approval_id);
      const key = this.decisionRungKey(approvalId, endpoint.principalId);
      if (row.in_connector_subtree === true) {
        continue;
      }
      if (row.already_recorded === true) {
        this.rememberDecisionRung(key);
        continue;
      }
      const requestedAtIso = row.requested_at_iso
        ? String(row.requested_at_iso)
        : row.requested_at
          ? new Date(String(row.requested_at)).toISOString()
          : null;
      if (room <= 0) {
        const victim = this.pickPreemptibleDecisionWake(inFlight, requestedAtIso, approvalId, scanSeq, now);
        if (!victim) break;
        victim.settling = true;
        const victimIdx = inFlight.indexOf(victim);
        if (victimIdx >= 0) inFlight.splice(victimIdx, 1);
        room += 1;
        await this.settleDecision(victim, 'unanswered', null, SYSTEM_ACTOR);
      }
      const wakeId = randomUUID();
      const inserted = await this.pool.query(
        `INSERT INTO decision_wake_deliveries (
           approval_id, recipient_service_id, recipient_principal_id,
           deciding_account_principal_id, wake_id, status
         ) VALUES ($1, $2, $3, $4, $5, 'pending')
         ON CONFLICT (approval_id, recipient_principal_id) DO NOTHING
         RETURNING wake_id::text AS wake_id`,
        [approvalId, endpoint.serviceId, endpoint.principalId, resolved.account.id, wakeId],
      );
      this.rememberDecisionRung(key);
      if (inserted.rows.length === 0) {
        // Already rung in this or an earlier server process: never ring again.
        continue;
      }
      const wake: PendingDecisionWake = {
        wakeId,
        kind: 'decision',
        serviceId: endpoint.serviceId,
        principalId: endpoint.principalId,
        decidingAccountPrincipalId: resolved.account.id,
        approvalId,
        attempts: 0,
        sends: 0,
        firstSentAt: null,
        nextAttemptAt: now,
        settling: false,
      };
      this.pendingDecisions.set(wake.wakeId, wake);
      this.decisionMeta.set(wake.wakeId, { requestedAtIso, scanSeq });
      inFlight.push(wake);
      room -= 1;
    }
  }

  private async decisionStillOpen(
    wake: PendingDecisionWake,
    contextState?: { account: { id: string; handle: string; role: string | null }; actor: AuthorizationActor; ids: Set<string> } | null,
  ): Promise<boolean> {
    const endpoint = { serviceId: wake.serviceId, principalId: wake.principalId };
    const resolved = contextState !== undefined
      ? contextState
      : await (async () => {
        const ctx = await this.resolveDecisionContext(endpoint);
        return ctx ? { ...ctx, ids: await this.listOwnerDecisionIds(endpoint, ctx) } : null;
      })();
    if (!resolved || resolved.account.id !== wake.decidingAccountPrincipalId) return false;
    if (!resolved.ids.has(wake.approvalId)) return false;
    const eligible = await this.pool.query(
      `WITH RECURSIVE conn_subtree AS (
         SELECT id FROM principals WHERE id = $1
         UNION ALL
         SELECT p.id FROM principals p JOIN conn_subtree s ON p.parent_principal_id = s.id
       )
       SELECT (a.requester_principal_id IN (SELECT id FROM conn_subtree)) AS in_connector_subtree
         FROM approvals a
        WHERE a.id = $2
          AND a.status = 'pending'`,
      [wake.principalId, wake.approvalId],
    );
    const row = eligible.rows[0];
    if (!row || row.in_connector_subtree === true) return false;
    return true;
  }

  private async attemptDecision(
    wake: PendingDecisionWake,
    contextState?: { account: { id: string; handle: string; role: string | null }; actor: AuthorizationActor; ids: Set<string> } | null,
    precheckedOpen?: boolean,
  ): Promise<void> {
    if (wake.attempts >= this.config.maxAttempts) {
      await this.settleDecision(wake, wake.sends > 0 ? 'unanswered' : 'offline', null, SYSTEM_ACTOR);
      return;
    }
    const stillOpen = precheckedOpen !== undefined
      ? precheckedOpen
      : await this.decisionStillOpen(wake, contextState);
    if (wake.settling) return;
    if (!stillOpen) {
      await this.settleDecision(wake, 'superseded', null, SYSTEM_ACTOR);
      return;
    }
    wake.attempts += 1;
    const now = this.deps.clock();
    const endpoint = this.endpoints.get(wake.principalId);
    const open = endpoint
      ? [...endpoint.sockets].filter(([ws, protocol]) => ws.readyState === WebSocket.OPEN
        && ws.bufferedAmount <= SOCKET_BUFFER_LIMIT && protocol === 3)
      : [];
    if (open.length > 0) {
      // E1058 / T7 / T8: strictly 2 keys (`kind` and `id`) and nothing else.
      const frame = JSON.stringify({ kind: 'decision', id: wake.approvalId });
      for (const [ws] of open) ws.send(frame, () => undefined);
      wake.sends += 1;
      if (wake.firstSentAt === null) wake.firstSentAt = now;
    }
    await this.pool.query(
      `UPDATE decision_wake_deliveries
          SET status = CASE WHEN $3 > 0 THEN 'sent' ELSE status END,
              attempts = $2,
              sends = $3,
              first_sent_at = COALESCE(first_sent_at, CASE WHEN $4::double precision IS NOT NULL THEN to_timestamp($4::double precision / 1000.0) ELSE NULL END),
              updated_at = NOW()
        WHERE wake_id = $1`,
      [wake.wakeId, wake.attempts, wake.sends, wake.firstSentAt],
    ).catch((err) => logCaughtFailure('[ConnectorWake] decision delivery progress update failed', err));
    wake.nextAttemptAt = now + wakeBackoffMs(wake.attempts, this.config);
  }

  private async settleDecision(
    wake: PendingDecisionWake,
    outcome: WakeOutcome,
    acknowledgedAt: number | null,
    actor: AuditActor,
  ): Promise<void> {
    wake.settling = true;
    this.pendingDecisions.delete(wake.wakeId);
    this.decisionMeta.delete(wake.wakeId);
    const settledAt = this.deps.clock();
    const ackTime = outcome === 'acknowledged' ? (acknowledgedAt ?? settledAt) : null;
    const receipt: DecisionWakeReceipt = {
      wakeKind: 'decision',
      approvalId: wake.approvalId,
      serviceId: wake.serviceId,
      connectorPrincipalId: wake.principalId,
      decidingAccountPrincipalId: wake.decidingAccountPrincipalId,
      outcome,
      sends: wake.sends,
      attempts: wake.attempts,
      firstSentAt: wake.firstSentAt === null ? null : new Date(wake.firstSentAt).toISOString(),
      acknowledgedAt: ackTime === null ? null : new Date(ackTime).toISOString(),
      latencyMs: ackTime !== null && wake.firstSentAt !== null ? Math.max(0, ackTime - wake.firstSentAt) : null,
      settledAt: new Date(settledAt).toISOString(),
      fallback: outcome === 'acknowledged' ? null : 'owner-queue-poll',
    };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.deps.audit.record({
        action: `connector.wake.${outcome}`,
        actor,
        resourceType: 'approval',
        resourceId: wake.approvalId,
        outcome: 'success',
        metadata: { ...receipt },
      }, client);
      await client.query(
        `UPDATE decision_wake_deliveries
            SET status = $2,
                attempts = $3,
                sends = $4,
                first_sent_at = COALESCE(first_sent_at, CASE WHEN $5::double precision IS NOT NULL THEN to_timestamp($5::double precision / 1000.0) ELSE NULL END),
                acknowledged_at = CASE WHEN $6::double precision IS NOT NULL THEN to_timestamp($6::double precision / 1000.0) ELSE acknowledged_at END,
                settled_at = to_timestamp($7::double precision / 1000.0),
                updated_at = NOW()
          WHERE wake_id = $1`,
        [wake.wakeId, outcome, wake.attempts, wake.sends, wake.firstSentAt, ackTime, settledAt],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      logCaughtFailure('[ConnectorWake] decision wake receipt write failed', err);
    } finally {
      client.release();
    }
  }

  /** Evict the longest-offline endpoint with nothing in flight, if any. */
  private evictOneOffline(): boolean {
    let oldest: WakeEndpoint | null = null;
    for (const endpoint of this.endpoints.values()) {
      if (endpoint.sockets.size > 0 || endpoint.lastClosedAt === null) continue;
      if ([...this.pending.values()].some((wake) => wake.principalId === endpoint.principalId) || [...this.pendingDecisions.values()].some((wake) => wake.principalId === endpoint.principalId)) continue;
      if (!oldest || endpoint.lastClosedAt < (oldest.lastClosedAt ?? 0)) oldest = endpoint;
    }
    if (!oldest) return false;
    this.endpoints.delete(oldest.principalId);
    return true;
  }

  private prune(): void {
    const now = this.deps.clock();
    for (const endpoint of [...this.endpoints.values()]) {
      if (endpoint.sockets.size > 0 || endpoint.lastClosedAt === null) continue;
      if (now - endpoint.lastClosedAt < this.config.offlineRetentionMs) continue;
      if ([...this.pending.values()].some((wake) => wake.principalId === endpoint.principalId) || [...this.pendingDecisions.values()].some((wake) => wake.principalId === endpoint.principalId)) continue;
      this.endpoints.delete(endpoint.principalId);
    }
  }
}

export const connectorWakeService = new ConnectorWakeService();
