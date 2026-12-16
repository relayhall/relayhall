/**
 * TelemetryEnvelopeStore — THE ONE normalization entry point and the ONE
 * envelope write path (RH-TW1a, card `beac9c79`).
 *
 * `validate -> dedupe -> redact -> store`, in that order, in one method. Run
 * packet `bb83d616` §8 makes this a contract, not a preference: TW1b
 * (`dac2ca71`) translates OTLP into `rh.ai.telemetry/1.0` envelopes and calls
 * THIS method, so that translated traffic and native traffic cannot diverge.
 * **A second write path is the defect.**
 *
 * NO HTTP HERE. Candidate A ships the write path only; the native endpoint,
 * the principal derivation that produces a `TelemetryPrincipalBinding`, and
 * the receiver limits are candidate B. The binding arrives as an argument
 * precisely so that this module cannot accidentally derive identity from the
 * envelope: it never sees a request.
 *
 * WHAT IS WRITTEN, AND WHAT IS NOT (owner decision D1, design §2.1.4): rows
 * land in the migration-055 `session_events` table, extended in place by
 * migration 111. There is no parallel session database.
 *
 * ATTEMPT-LESS BY CONSTRUCTION (§2.2.1, and the D1 control): every envelope
 * row is written with `attempt_id = NULL`. `CanonicalRuntimeSignalService`'s
 * `progress_sequence` counts `session_events` rows `WHERE e.attempt_id =
 * l.attempt_id`, which no NULL row can satisfy — so envelope traffic cannot
 * move a Task's canonical progress count. The property is pinned twice: by
 * `telemetryEnvelopeStore.test.ts` on the SQL this module issues, and — across
 * the seam, against a real PostgreSQL — by
 * `backend/scripts/test-telemetry-envelope-migration.js`, which runs the
 * service's own LATERAL count before and after inserting an attempt-less
 * envelope `tool_call` row.
 */
import { Pool } from 'pg';
import { pool as defaultPool } from '../db/connection';
import type { TelemetryEnvelope, TelemetryPrincipalBinding } from '../types/TelemetryEnvelope';
import {
  canonicalPayloadHash,
  telemetryEventIdentityKey,
  validateTelemetryEnvelope,
  type TelemetryValidationFailure,
} from '../utils/telemetryEnvelopeValidator';
import {
  applyTelemetryPolicy,
  TelemetryPolicyError,
  type TelemetryAttributeProfile,
  type TelemetryPolicyOptions,
  type TelemetryRedactionCounts,
  type TelemetryTier0Record,
} from './TelemetryPolicyEngine';
import {
  TELEMETRY_RAW_BLOB_CTE,
  describeTelemetryRawBlob,
  rawBlobParams,
} from './TelemetryRawStore';
import {
  telemetryOtlpExporter,
  type TelemetryOtlpExporter,
} from './TelemetryOtlpExporter';
import { attributionCandidates, type TaskAttributionResolver } from './TaskAttributionAuthorityService';
import { sessionTaskLinkService } from './SessionTaskLinkService';
import {
  usageCostAnalyticsService,
  type TelemetryUsageAttributionRecorder,
} from './UsageCostAnalyticsService';
import { logCaughtWarning } from '../utils/secretSafeLog';

export type TelemetryEnvelopeStoreOutcome =
  | {
      accepted: true;
      duplicate: boolean;
      eventId: string | null;
      identityKey: string;
      identityArm: 'event_id' | 'stream_sequence' | 'content_hash';
      sessionRef: string | null;
      counts: TelemetryRedactionCounts;
      /**
       * The record as STORED (or, for a duplicate, as it would have been
       * stored). Returned so a caller can see what was actually carried — the
       * OTLP receiver counts a producer attribute as carried only when the
       * field it was mapped to is present HERE.
       */
      record: TelemetryTier0Record;
      /**
       * The §6.5.1 governed raw blob this call WROTE, or null when the event
       * was a duplicate and therefore stored none. Never the key of a blob
       * that was not written (review `d9697a35` F1).
       */
      rawRef: string | null;
      /**
       * 1.2, present only when the record CLAIMED Task ids: how many it
       * claimed and how many the attribution gate admitted. Counts only — the
       * refused ids themselves are never echoed.
       */
      taskAttribution?: { claimed: number; admitted: number };
    }
  | {
      accepted: false;
      /**
       * WHICH STAGE refused, so a caller never has to keep a list of codes.
       * `validation` means the input was malformed and belongs in quarantine
       * (§6.5.2); `policy` means a well-formed record was refused by the tier
       * arm (TS-5 / D9) and belongs nowhere — quarantining legitimate traffic
       * a deployment declined would fill the plane with its own policy.
       */
      stage: 'validation' | 'policy';
      code: string;
      field: string;
      message: string;
      acceptedMajors?: readonly number[];
    };

export interface TelemetryEnvelopeStoreOptions {
  /** Receiver clock; defaults to now. Injected in tests for determinism. */
  observedAt?: Date;
  /** A certified adapter profile: key -> the value class it is certified for (§4.5). */
  attributeAllowlist?: TelemetryAttributeProfile;
  /**
   * `content_hash`: the record carries no source identity and its §4.3 key is
   * derived from the record AS STORED, by `telemetryRecordIdentity`, AFTER the
   * policy stage (the OTLP receivers, card `dac2ca71`). Absent: the native
   * contract, unchanged.
   */
  identity?: 'source' | 'content_hash';
  /**
   * 1.2 (telemetry design v3 section 4.1): the attribution gate for
   * `correlation.task_ids`, built by the route from ITS request's authenticated
   * actor (`TaskAttributionAuthorityService.resolverFor`). Absent means NO id is
   * admitted: a write path that supplies no gate attributes nothing.
   */
  resolveAuthorizedTaskIds?: TaskAttributionResolver;
}

/** The session-to-Task link writer the store calls after a NEW event is stored. */
export interface TelemetryEnvelopeLinkWriter {
  linkEnvelope(input: {
    binding: TelemetryPrincipalBinding;
    sourceProduct: string;
    sessionRef: string;
    taskIds: readonly string[];
    observedAt: Date;
  }): Promise<void>;
}

/**
 * §4.3 CONTENT-HASH IDENTITY, derived from the BUILT RECORD and nothing else
 * (the first terminating shape of evidence `aec6ab9f` §14).
 *
 * Three review rounds of TW1b candidate A found the same invariant broken three
 * ways — a raw attribute map, a raw scope name, and raw enum numbers, each
 * passed into the identity as a "structural part" while the translation
 * dropped the value. Every one of them arrived through a PARAMETER. This
 * function has no such parameter: it takes the Tier-0 record the policy engine
 * BUILT — the very value that is serialized into `session_events.payload` — so
 * a value the translation or the policy dropped is, by construction, not in
 * its input. The invariant holds by the signature, not by every call site
 * remembering it.
 *
 * WHAT IS EXCLUDED, AND WHY — the only four parts of the stored record that
 * are not facts about the event:
 *   - `observed_at`: the RECEIVER's clock; a re-sent record must dedupe;
 *   - `event_id`: null on this arm (the store never invents a source id);
 *   - `source.raw_ref`: the governed blob pointer, assigned after this key;
 *   - `content.redactions` and `policy`: COUNTS of what was dropped and the
 *     policy's own version/pepper id. The counts are derived from DROPPED
 *     values, so including them would let a dropped value move the identity —
 *     the exact defect this function exists to make unrepresentable.
 *
 * THE CAVEAT §4.3 NAMES, stated: two events whose STORED records are equal
 * get one identity, and the second is reported as a duplicate. For spans that
 * cannot happen in practice (their W3C trace and span ids are stored raw and
 * are part of the record); for log records and metric points it means two
 * records identical in every carried field — including their source timestamp —
 * are counted once, as a duplicate, never lost silently.
 */
export function telemetryRecordIdentity(
  connectorId: string,
  record: TelemetryTier0Record,
): { key: string; digest: string } {
  const { observed_at: _observedAt, event_id: _eventId, policy: _policy, ...facts } = record;
  const digest = canonicalPayloadHash({
    ...facts,
    source: { ...facts.source, raw_ref: null },
    content: { ...facts.content, redactions: [] },
  });
  return { key: `rh.telemetry/1|${connectorId}|${record.source.product}|rec|${digest}`, digest };
}

export class TelemetryEnvelopeStore {
  constructor(
    private readonly pool: Pool = defaultPool,
    private readonly exporter: TelemetryOtlpExporter = telemetryOtlpExporter,
    private readonly links: TelemetryEnvelopeLinkWriter | null = null,
    private readonly attributionRecorder: TelemetryUsageAttributionRecorder | null = null,
  ) {}

  /**
   * 1.2 — THE ATTRIBUTION GATE, run BEFORE the policy (design v3 section 4.1,
   * step 3). Returns the envelope with `correlation.task_ids` cut to the ids the
   * resolver admits (removed entirely when none survive), so the policy, the
   * payload hash, the content-hash identity and the raw blob all cover the
   * admitted list only. Refused ids are dropped silently — no per-id answer.
   */
  private async gateTaskIds(
    binding: TelemetryPrincipalBinding,
    envelope: TelemetryEnvelope,
    resolver: TaskAttributionResolver | undefined,
  ): Promise<{ envelope: TelemetryEnvelope; claimed: number; admitted: string[] }> {
    const claimedList = envelope.correlation?.task_ids;
    if (!Array.isArray(claimedList) || claimedList.length === 0) {
      return { envelope, claimed: 0, admitted: [] };
    }
    const candidates = attributionCandidates(claimedList);
    const allowed = resolver && candidates.length > 0 ? await resolver(binding, candidates) : new Set<string>();
    const admitted = candidates.filter((id) => allowed.has(id));
    const { task_ids: _claimed, ...correlation } = envelope.correlation ?? {};
    return {
      envelope: {
        ...envelope,
        correlation: admitted.length > 0 ? { ...correlation, task_ids: admitted } : correlation,
      },
      claimed: claimedList.length,
      admitted,
    };
  }

  /**
   * Normalize and persist ONE envelope under an already-derived principal
   * binding.
   *
   * Ordering is load-bearing. Validation runs before anything else so a
   * malformed record never reaches the redactor. Identity is computed from
   * the VALIDATED record and the binding's `connectorId` — never from a
   * payload-supplied connector — so dedupe is connector-namespaced by
   * construction (§4.3). Redaction runs BEFORE storage, so the unredacted
   * record never reaches the database, not even inside a transaction that
   * later rolls back.
   */
  async store(
    binding: TelemetryPrincipalBinding,
    input: unknown,
    options: TelemetryEnvelopeStoreOptions = {},
  ): Promise<TelemetryEnvelopeStoreOutcome> {
    // 1 — VALIDATE
    const contentHashIdentity = options.identity === 'content_hash';
    const validation = validateTelemetryEnvelope(
      input, { identity: contentHashIdentity ? 'content_hash' : 'source' });
    if (!validation.ok) return failure(validation);
    // 1.2: the attribution gate, before identity, policy and hashing.
    const gated = await this.gateTaskIds(binding, validation.envelope, options.resolveAuthorizedTaskIds);
    const envelope: TelemetryEnvelope = gated.envelope;

    // 2 — DEDUPE KEY (connector-namespaced, §4.3). The source arms key on the
    // validated record, as TW1a froze them; the content-hash arm cannot be
    // computed until the policy has BUILT the record, so it waits for step 3.
    const sourceIdentity = contentHashIdentity ? null : telemetryEventIdentityKey(binding.connectorId, envelope);

    // 3 — REDACT (tier-gated; tiers 1 and 2 refuse, TS-5 / D9)
    const policyOptions: TelemetryPolicyOptions = {
      observedAt: options.observedAt ?? new Date(),
      attributeAllowlist: options.attributeAllowlist,
    };
    let policy;
    try {
      policy = applyTelemetryPolicy(binding.policyTier, envelope, policyOptions);
    } catch (err) {
      if (err instanceof TelemetryPolicyError) {
        return { accepted: false, stage: 'policy', code: err.code, field: 'policy_tier', message: err.message };
      }
      throw err;
    }
    const identity = sourceIdentity
      ?? { key: telemetryRecordIdentity(binding.connectorId, policy.record).key, arm: 'content_hash' as const };

    // 4 — CONTENT-ADDRESS THE REDACTED PAYLOAD (§6.5.1), THEN STORE, IN ONE
    // STATEMENT — with the EVENT deciding whether the blob is written at all.
    //
    // Review `d9697a35` F1: the first version had the event select from the
    // blob, so the blob was written unconditionally. Re-sending an existing
    // idempotency key with a changed redacted payload stored a new blob that
    // no event referenced, and the store returned that pointer while reporting
    // a duplicate. The dependency is inverted: `raw_blob` selects FROM `event`,
    // so a duplicate writes nothing and reports no pointer, because it stored
    // none.
    //
    // The blob key is a pure function of the connector and the content hash, so
    // the event can carry it before the blob row exists; the foreign key is
    // satisfied because RI triggers fire after the whole statement.
    //
    // The blob is addressed over the record as the POLICY left it — pointer
    // still null — because a key derived from a record that already contained
    // that key could not be computed. The event's stored copy carries the
    // pointer, so its own `payload_hash` covers it.
    const blob = describeTelemetryRawBlob(
      binding, policy.record, policy.counts, policyOptions.observedAt as Date);
    const record = {
      ...policy.record,
      source: { ...policy.record.source, raw_ref: blob.blobKey },
    };

    const inserted = await this.pool.query(
      `WITH event AS (
         INSERT INTO session_events (
           attempt_id, source, source_instance, stream_generation, event_kind,
           source_event_id, source_sequence, source_occurred_at,
           payload, payload_hash, redaction_policy_version, idempotency_key,
           connector_id, account_id, agent_id, source_product, session_ref,
           policy_tier, schema_version, observed_at, raw_ref
         ) VALUES (
           NULL::uuid, $10, $11, $12, $13,
           $14, $15, $16,
           $17, $18, $19, $20,
           $21, $22, $23, $24, $25,
           $26, $27, $28, $1
         )
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING event_id
       ), ${TELEMETRY_RAW_BLOB_CTE}
       SELECT (SELECT event_id FROM event) AS event_id,
              (SELECT blob_key FROM raw_blob) AS raw_ref`,
      [
        ...rawBlobParams(blob, binding.connectorId),
        envelope.source.adapter,
        record.source.instance_ref ?? 'unattributed',
        record.stream_generation ?? 'envelope:none',
        policy.eventKind,
        record.event_id,
        record.source_sequence,
        record.occurred_at,
        JSON.stringify(record),
        canonicalPayloadHash(record),
        policy.policyVersion,
        identity.key,
        binding.connectorId,
        binding.accountId,
        binding.agentId,
        envelope.source.product,
        policy.sessionRef,
        binding.policyTier,
        envelope.schema_version,
        record.observed_at,
      ],
    );

    // The final SELECT always returns exactly one row; both columns are NULL
    // when the event lost its `ON CONFLICT`. That is the duplicate signal, and
    // a null `rawRef` alongside it is the truth: this call stored no blob.
    const row = inserted.rows[0] as { event_id: string | null; raw_ref: string | null };
    // RH-TW1d (card 097c9b79, Q2 Option A): strictly non-blocking O(1) ring
    // enqueue on committed inserts when outbound OTLP export is active at boot.
    // 1.2 — LINK the admitted Tasks to this session, after the event row is
    // stored and only for a NEW event (a duplicate already linked). The ids
    // are the gate's, never the reporter's; a link failure is a warning, the
    // event stays stored and the next event of the session links again.
    const admittedTaskIds = record.correlation.task_ids ?? [];
    if (row.event_id !== null && this.links && admittedTaskIds.length > 0 && policy.sessionRef) {
      await this.links.linkEnvelope({
        binding,
        sourceProduct: envelope.source.product,
        sessionRef: policy.sessionRef,
        taskIds: admittedTaskIds,
        observedAt: policyOptions.observedAt as Date,
      }).catch((err) => logCaughtWarning('[TelemetryEnvelopeStore] session-task link write failed:', err));
    }
    if (row.event_id !== null && this.attributionRecorder) {
      await this.attributionRecorder.recordEnvelope({
        eventId: row.event_id,
        idempotencyKey: identity.key,
        binding,
        record,
        sessionRef: policy.sessionRef,
        observedAt: policyOptions.observedAt as Date,
      }).catch((err) => logCaughtWarning('[TelemetryEnvelopeStore] usage attribution write failed:', err));
    }
    if (row.event_id !== null && this.exporter.isActive()) {
      this.exporter.enqueue({
        eventId: row.event_id,
        connectorId: binding.connectorId,
        accountId: binding.accountId,
        agentId: binding.agentId,
        sourceProduct: envelope.source.product,
        policyTier: binding.policyTier,
        observedAt: record.observed_at,
        sessionRef: policy.sessionRef,
        record,
      });
    }
    return {
      accepted: true,
      duplicate: row.event_id === null,
      eventId: row.event_id,
      identityKey: identity.key,
      identityArm: identity.arm,
      sessionRef: policy.sessionRef,
      counts: policy.counts,
      record,
      rawRef: row.raw_ref,
      ...(gated.claimed > 0 ? { taskAttribution: { claimed: gated.claimed, admitted: gated.admitted.length } } : {}),
    };
  }
}

function failure(validation: TelemetryValidationFailure): TelemetryEnvelopeStoreOutcome {
  return {
    accepted: false,
    stage: 'validation',
    code: validation.code,
    field: validation.field,
    message: validation.message,
    ...(validation.acceptedMajors ? { acceptedMajors: validation.acceptedMajors } : {}),
  };
}

export const telemetryEnvelopeStore = new TelemetryEnvelopeStore(
  defaultPool,
  telemetryOtlpExporter,
  sessionTaskLinkService,
  usageCostAnalyticsService,
);
