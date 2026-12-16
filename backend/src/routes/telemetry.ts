/**
 * routes/telemetry.ts — RH-P3.C7: the presence/telemetry ingest surface
 * (strategy §2.6.5, the C5/F11 trim: heartbeat + coarse status frames only).
 *
 * AUTHORITY (AUTHZ design 4d961e37, A17.7 / §9.1 — the ratified A12.2
 * successor): ingest requires `telemetry:write`; telemetry reads stay
 * `tasks:read` on their existing task-read surfaces, with no
 * `telemetry:read` until a dedicated read surface exists. Every /telemetry
 * path other than POST /frames is unmapped and fails closed to `root`.
 *
 * EACH PRINCIPAL WRITES ONLY ITS OWN FRAMES (the A17.7 in-handler identity
 * check): the frame's owner is ALWAYS the authenticated calling principal,
 * recorded server-side — the body cannot name an owner at all (the closed
 * field allowlist refuses any principal/owner field as INVALID_FRAME), and
 * a request with no resolved principal is refused outright. ZERO
 * server-side effect: an accepted frame changes telemetry_frames and
 * nothing else.
 */
import { createHash } from 'node:crypto';
import express, { Router, Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { authorityKey, pollReadCache } from '../middleware/pollCache';
import {
  telemetryService,
  TELEMETRY_FRAME_KINDS,
  TELEMETRY_COARSE_STATUSES,
  TELEMETRY_MAX_PAYLOAD_BYTES,
  type TelemetryFrameKind,
  type TelemetryCoarseStatus,
} from '../services/TelemetryService';
import { isValidTaskId } from '../utils/taskIds';
import { telemetryEnvelopeStore } from '../services/TelemetryEnvelopeStore';
import { telemetryPrincipalService } from '../services/TelemetryPrincipalService';
import { productIsDeclared } from '../services/TelemetryDescriptorPolicy';
import { telemetryRateLimitService } from '../services/TelemetryRateLimitService';
import { telemetryQuarantineService } from '../services/TelemetryQuarantineService';
import {
  TELEMETRY_BATCH_MAX_RECORDS,
  TELEMETRY_BATCH_MAX_BYTES,
  NDJSON_BODY_TYPES,
  ndjsonBodyOptions,
} from '../utils/ndjsonBodyTypes';
import { PRODUCT_RE, telemetryAcceptedMajorsAdvertisement } from '../utils/telemetryEnvelopeValidator';
import { auditService } from '../services/AuditService';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import {
  clampBound,
  decodeSessionCursor,
  TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS,
  TELEMETRY_PROJECTION_MAX_WINDOW_DAYS,
  isTelemetrySeriesBy,
  isTelemetrySeriesRange,
  TELEMETRY_SERIES_BY,
  TELEMETRY_SERIES_ESTATE_BY,
  TELEMETRY_SERIES_RANGES,
  TelemetryInvalidSeriesParameterError,
  TelemetryRollupsNotReadyError,
  TelemetrySeriesRowBoundExceededError,
  telemetryProjectionService,
  telemetrySessionKeyString,
  telemetryUsageKeyString,
  type TelemetrySessionKey,
  type TelemetrySessionListOptions,
} from '../services/TelemetryProjectionService';
import { taskAttributionAuthorityService } from '../services/TaskAttributionAuthorityService';
import { sessionTaskLinkService, type SessionTaskLinkDetail } from '../services/SessionTaskLinkService';
import { sessionChannelLinkService } from '../services/SessionChannelLinkService';
import type { TelemetryTier0Record } from '../services/TelemetryPolicyEngine';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { scopesSatisfy } from '../utils/scopeMap';
import {
  describeTelemetryReadScope,
  parseTelemetryWhose,
  telemetryReadScopeFor,
  telemetryScopeForWhose,
  type TelemetryReadScope,
  type TelemetryWhose,
  type TelemetryWhoseScope,
} from '../services/TelemetryReadScope';
import { isTelemetryPseudonym } from '../utils/telemetryPepper';
import {
  parseStatsFilters,
  resolveStatsFilters,
  statsAudienceFor,
  statsAudienceLabel,
  statsRefusal,
  STATS_ESTATE_REQUIRED,
  type StatsFilterRequest,
  type StatsFilters,
  type StatsRefusal,
  type StatsScopes,
} from '../services/StatsAudience';
import { pool as mainPool, telemetryReadPool } from '../db/connection';
import { registerOtlpRoutes } from './telemetryOtlp';
import {
  collectorHealthOf,
  telemetryAdapterHealthService,
  TELEMETRY_ADAPTER_SOURCES,
} from '../services/TelemetryAdapterHealthService';
import { TELEMETRY_ENVELOPE_SCHEMA_VERSION } from '../types/TelemetryEnvelope';

import { usageQuotaService } from '../services/UsageQuotaService';
import { validateUsageQuota } from '../types/UsageQuota';
import { activePluginAccount } from '../services/PluginAccountScope';
import { pluginMetricsService, validateServiceMetrics } from '../services/PluginMetricsService';
const BACKFILL_RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const BACKFILL_MIN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const BACKFILL_FUTURE_SKEW_MS = 60_000;

function parseIngestMode(
  req: Request,
): { ok: true; backfill: boolean } | { ok: false; code: string; message: string } {
  const raw = req.query.mode;
  if (raw === undefined || raw === '') return { ok: true, backfill: false };
  if (raw === 'backfill') return { ok: true, backfill: true };
  return {
    ok: false,
    code: 'INVALID_INGEST_MODE',
    message: "mode must be 'backfill' when supplied",
  };
}

function resolveBackfillObservedAt(
  record: unknown,
  nowMs: number = Date.now(),
): { ok: true; observedAt: Date } | { ok: false; code: string; field: string; message: string } {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return {
      ok: false,
      code: 'BACKFILL_OCCURRED_AT_REQUIRED',
      field: 'occurred_at',
      message: 'Historical backfill events must carry occurred_at',
    };
  }
  const occurredAt = (record as { occurred_at?: unknown }).occurred_at;
  if (typeof occurredAt !== 'string' || occurredAt.trim().length === 0) {
    return {
      ok: false,
      code: 'BACKFILL_OCCURRED_AT_REQUIRED',
      field: 'occurred_at',
      message: 'Historical backfill events must carry occurred_at',
    };
  }
  if (!BACKFILL_RFC3339_RE.test(occurredAt)) {
    return {
      ok: false,
      code: 'INVALID_ENVELOPE',
      field: 'occurred_at',
      message: 'occurred_at must be an RFC3339 timestamp',
    };
  }
  const parsedMs = Date.parse(occurredAt);
  if (!Number.isFinite(parsedMs)) {
    return {
      ok: false,
      code: 'INVALID_ENVELOPE',
      field: 'occurred_at',
      message: 'occurred_at must be a valid timestamp',
    };
  }
  if (parsedMs > nowMs + BACKFILL_FUTURE_SKEW_MS) {
    return {
      ok: false,
      code: 'BACKFILL_FUTURE_TIMESTAMP',
      field: 'occurred_at',
      message: 'Historical backfill occurred_at must not be in the future',
    };
  }
  if (parsedMs < BACKFILL_MIN_TIMESTAMP_MS) {
    return {
      ok: false,
      code: 'BACKFILL_TIMESTAMP_OUT_OF_RANGE',
      field: 'occurred_at',
      message: 'Historical backfill occurred_at must be on or after 2020-01-01T00:00:00Z',
    };
  }
  return { ok: true, observedAt: new Date(parsedMs) };
}

const router = Router();

router.post('/service-metrics', async (req: Request,res:Response) => {
  try {
    const auth=req as AuthRequest;
    const derived=await telemetryPrincipalService.derive({actingPrincipalId:auth.principal?.id,delegationLinks:auth.delegationLinks});
    if(!derived.ok){res.status(403).json({code:derived.code});return;}
    let snapshot;
    try{snapshot=validateServiceMetrics(req.body);}catch{res.status(400).json({code:'INVALID_SERVICE_METRICS'});return;}
    if(!productIsDeclared(derived.descriptor,snapshot.sourceProduct)){res.status(403).json({code:'TELEMETRY_PRODUCT_NOT_DECLARED'});return;}
    const limit=await telemetryRateLimitService.tryAccept(derived.binding.connectorId,'events');
    if(!limit.accepted){res.status(429).json({code:'RATE_LIMITED'});return;}
    const outcome=await pluginMetricsService.store(derived.binding.accountId,derived.binding.connectorId,snapshot);
    res.status(outcome==='conflict'?409:200).json({outcome});
  }catch(err){const errorId=logCaughtFailure('[Telemetry] service metrics failed',err);res.status(503).json({code:'METRICS_UNAVAILABLE',errorId});}
});

router.get('/quotas', pollReadCache('telemetry-quotas', { groups: ['telemetry'] }), async (req: Request, res: Response) => {
  try {
    const accountId = await activePluginAccount(req as AuthRequest);
    if (!accountId) { res.status(403).json({code:'ACCOUNT_REQUIRED'}); return; }
    res.json(await usageQuotaService.read(accountId));
  } catch (err) {
    const errorId = logCaughtFailure('[Telemetry] quota read failed', err);
    res.status(503).json({code:'QUOTA_UNAVAILABLE',errorId});
  }
});
router.post('/quotas', async (req: Request, res: Response) => {
  try {
    const auth = req as AuthRequest;
    const derived = await telemetryPrincipalService.derive({actingPrincipalId:auth.principal?.id,delegationLinks:auth.delegationLinks});
    if (!derived.ok) { res.status(403).json({code:derived.code}); return; }
    let snapshot;
    try { snapshot = validateUsageQuota(req.body); }
    catch { res.status(400).json({code:'INVALID_QUOTA_SNAPSHOT'}); return; }
    if (!productIsDeclared(derived.descriptor, snapshot.sourceProduct)) {
      res.status(403).json({code:'TELEMETRY_PRODUCT_NOT_DECLARED'}); return;
    }
    const limit = await telemetryRateLimitService.tryAccept(derived.binding.connectorId, 'events');
    if (!limit.accepted) { res.status(429).json({code:'RATE_LIMITED'}); return; }
    const outcome = await usageQuotaService.store(derived.binding.accountId, derived.binding.connectorId, snapshot);
    if (outcome !== 'conflict' && snapshot.status === 'reported' && !snapshot.errorCode) {
      await telemetryAdapterHealthService.recordCollector({
        connectorId: derived.binding.connectorId,
        product: snapshot.sourceProduct,
        code: null,
        adapterVersion: 'local-quotas',
      }).catch((err) => logCaughtWarning('[Telemetry API] collector quota health write failed:', err));
    }
    res.status(outcome === 'conflict' ? 409 : 200).json({schemaVersion:'rh.usage-quota/1',outcome});
  } catch (err) {
    const errorId = logCaughtFailure('[Telemetry] quota write failed', err);
    res.status(503).json({code:'QUOTA_UNAVAILABLE',errorId});
  }
});


router.post('/frames', async (req: Request, res: Response): Promise<void> => {
  try {
    const principal = (req as AuthRequest).principal;
    if (!principal?.id) {
      res.status(400).json({ success: false, code: 'PRINCIPAL_REQUIRED', error: 'Telemetry frames require a resolved principal identity' });
      return;
    }

    const body = req.body ?? {};
    const allowed = new Set(['kind', 'status', 'taskId', 'payload']);
    const unknown = Object.keys(body).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      res.status(400).json({ success: false, code: 'INVALID_FRAME', error: `Unknown frame field(s): ${unknown.join(', ')}` });
      return;
    }
    const kind = body.kind as TelemetryFrameKind;
    if (!TELEMETRY_FRAME_KINDS.includes(kind)) {
      res.status(400).json({ success: false, code: 'INVALID_FRAME', error: `kind must be one of: ${TELEMETRY_FRAME_KINDS.join(', ')}` });
      return;
    }
    const status = body.status === undefined || body.status === null ? null : body.status as TelemetryCoarseStatus;
    if (kind === 'status' && !TELEMETRY_COARSE_STATUSES.includes(status as TelemetryCoarseStatus)) {
      res.status(400).json({ success: false, code: 'INVALID_FRAME', error: `status must be one of: ${TELEMETRY_COARSE_STATUSES.join(', ')} when kind is 'status'` });
      return;
    }
    if (kind === 'heartbeat' && status !== null) {
      res.status(400).json({ success: false, code: 'INVALID_FRAME', error: 'a heartbeat frame carries no status' });
      return;
    }
    if (body.taskId !== undefined && body.taskId !== null && !isValidTaskId(String(body.taskId))) {
      res.status(400).json({ success: false, code: 'INVALID_FRAME', error: 'taskId must be a Task UUID' });
      return;
    }
    if (body.payload !== undefined && (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload))) {
      res.status(400).json({ success: false, code: 'INVALID_FRAME', error: 'payload must be a JSON object' });
      return;
    }

    const outcome = await telemetryService.ingest(principal.id, {
      kind,
      status,
      taskId: body.taskId ?? null,
      payload: body.payload ?? {},
    });
    if (!outcome.accepted) {
      if (outcome.code === 'PAYLOAD_TOO_LARGE') {
        res.status(413).json({ success: false, code: outcome.code, error: `payload exceeds ${TELEMETRY_MAX_PAYLOAD_BYTES} bytes` });
        return;
      }
      if (outcome.code === 'RATE_LIMITED') {
        res.status(429).json({ success: false, code: outcome.code, error: 'frame rate limit: one frame per interval per principal' });
        return;
      }
      res.status(400).json({ success: false, code: outcome.code, error: 'taskId names no Task' });
      return;
    }
    res.json({ success: true, accepted: true, receivedAt: outcome.receivedAt });
  } catch (err) {
    const errorId = logCaughtFailure('[Telemetry API] frame ingest failed:', err);
    res.status(500).json({ success: false, code: 'TELEMETRY_INGEST_FAILED', error: 'Failed to ingest the telemetry frame', errorId });
  }
});

/**
 * POST /telemetry/events — the native envelope surface (owner decision D11).
 *
 * The order of the stages below is the contract, not a preference:
 *
 *   1. **derive the principal** (§4.1/§5.1) — before anything is parsed, so a
 *      refused presenter never reaches the parser;
 *   2. **enforce the descriptor** (D3, §5.2) — tier declared, product declared;
 *   3. **rate-limit** (D6) — deployment-wide, before any storage work;
 *   4. **normalize and store** — the ONE entry point from candidate A, which
 *      runs validate -> dedupe -> redact -> store internally.
 *
 * IDENTITY NEVER COMES FROM THE BODY. The binding handed to the store is
 * derived entirely from the authenticated chain; the envelope's own `identity`
 * block is advisory and the Tier-0 engine keeps only a pseudonym of it (§4.1).
 * There is no code path here that reads an identifier out of the payload.
 */
router.post('/events', async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthRequest;

    // ---- 1. principal derivation (§4.1 / §5.1) --------------------------
    const derived = await telemetryPrincipalService.derive({
      actingPrincipalId: authReq.principal?.id,
      delegationLinks: authReq.delegationLinks,
    });

    if (!derived.ok) {
      // The §5.1 refusal is AUDITED. Design §4.1's fourth acceptance test asks
      // for exactly this: "a direct Account->Agent credential presenting
      // telemetry:write is refused with the distinct error AND the refusal is
      // audited." Metadata only — identifiers, never payload bytes (§6.5.3).
      await auditService.record({
        action: 'telemetry.envelope.refused',
        outcome: 'denied',
        actor: {
          principalId: authReq.principal?.id ?? null,
          handle: authReq.principal?.handle ?? 'unknown',
          authMethod: authReq.authMethod ?? 'unknown',
          credentialId: authReq.credentialId ?? null,
        },
        resourceType: 'telemetry_envelope',
        metadata: { code: derived.code, ...derived.audit },
      }).catch((err) => {
        // An audit failure must not turn a refusal into an acceptance, and the
        // caller's outcome does not change — so this is a WARNING, not a
        // request failure with a correlation id the client never sees.
        logCaughtWarning('[Telemetry API] refusal audit write failed:', err);
      });

      const status = derived.code === 'TELEMETRY_PRINCIPAL_REQUIRED' ? 400 : 403;
      res.status(status).json({ success: false, code: derived.code, error: derived.message });
      return;
    }

    const mode = parseIngestMode(req);
    if (!mode.ok) {
      res.status(400).json({ success: false, code: mode.code, error: mode.message });
      return;
    }

    const body = req.body ?? {};
    const product = typeof body?.source?.product === 'string' ? body.source.product : null;

    // ---- 2. descriptor enforcement (D3 / §5.2, ratified TS-3) ----------
    if (!product || !productIsDeclared(derived.descriptor, product)) {
      // Design v3 section 3.3 (TQ4 A): the refusal is RECORDED on adapter
      // health before the answer, so a Connector that sends only undeclared
      // products is visibly degraded rather than silently absent.
      await recordNativeHealth(derived.binding.connectorId, {
        accepted: 0, duplicates: 0, rejectedBy: { TELEMETRY_PRODUCT_NOT_DECLARED: 1 },
      });
      res.status(403).json({
        success: false,
        code: 'TELEMETRY_PRODUCT_NOT_DECLARED',
        error: 'The envelope source.product is not in the owning Connector descriptor declared product list (design 7d5c0cdc §5.2)',
        declaredProducts: derived.descriptor.products ?? [],
      });
      return;
    }

    // ---- 3. deployment-wide receiver limit (D6) ------------------------
    // F2: key on the ACTING principal, not the owning Connector. Keying on the
    // Connector put every Agent beneath it into one shared budget, so two
    // sibling Agents starved each other — and `329dba46`'s DoD, and this
    // endpoint's own 429 text, both say PER PRINCIPAL.
    const rateKey = derived.binding.agentId ?? derived.binding.connectorId;
    const decision = await telemetryRateLimitService.tryAccept(rateKey, 'events');
    if (!decision.accepted) {
      res.setHeader('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)));
      res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        error: 'envelope ingest rate limit: one accepted event per interval per principal',
        retryAfterMs: decision.retryAfterMs,
      });
      return;
    }

    // ---- 4. the ONE normalization entry point (candidate A) ------------
    // 1.2: the attribution gate for correlation.task_ids is built from THIS
    // request's authenticated actor and runs inside the store before policy.
    let observedAt: Date | undefined;
    if (mode.backfill) {
      const clock = resolveBackfillObservedAt(body);
      if (!clock.ok) {
        await recordNativeHealth(derived.binding.connectorId, {
          accepted: 0, duplicates: 0, rejectedBy: { [clock.code]: 1 },
        });
        res.status(400).json({ success: false, code: clock.code, field: clock.field, error: clock.message });
        return;
      }
      observedAt = clock.observedAt;
    }
    const outcome = await telemetryEnvelopeStore.store(derived.binding, body, {
      ...(observedAt ? { observedAt } : {}),
      resolveAuthorizedTaskIds: taskAttributionAuthorityService.resolverFor(
        authReq.authorizationActor ?? actorFromRequest(authReq)),
    });
    if (outcome.accepted && !outcome.duplicate) await recordCollectorHealth(derived.binding.connectorId, outcome.record);
    await recordNativeHealth(derived.binding.connectorId, {
      accepted: outcome.accepted && !outcome.duplicate ? 1 : 0,
      duplicates: outcome.accepted && outcome.duplicate ? 1 : 0,
      rejectedBy: outcome.accepted ? {} : { [outcome.code]: 1 },
    });
    if (!outcome.accepted) {
      // ---- 5. §6.5.2 quarantine, for MALFORMED input only ---------------
      // Design §3 pipeline step 3 and §4.8: input the validator refused still
      // has diagnostic value, and it goes to quarantine under the per-connector
      // quota. A POLICY refusal does not: it is well-formed traffic a
      // deployment declined, and storing it would let a deployment's own tier
      // rule fill the plane.
      //
      // Nothing about the quarantine reaches the reporter. It is operator
      // evidence, and telling a sender whether its junk was stored or dropped
      // would hand it the quota state to aim at.
      if (outcome.stage === 'validation') {
        await telemetryQuarantineService.record(derived.binding, {
          reasonCode: outcome.code,
          field: outcome.field,
          sourceKey: `${derived.binding.connectorId}:${outcome.code}`,
          payload: body,
        }).catch((err) => {
          // A quarantine failure must not turn a refusal into an acceptance,
          // and the caller's outcome does not change — so this is a WARNING.
          logCaughtWarning('[Telemetry API] quarantine write failed:', err);
        });
      }

      const status = outcome.code === 'UNSUPPORTED_SCHEMA_MAJOR' ? 400
        : outcome.code === 'ENVELOPE_TOO_LARGE' ? 413 : 400;
      res.status(status).json({
        success: false,
        code: outcome.code,
        field: outcome.field,
        error: outcome.message,
        // §3.1/§4.8: a major rejection carries the advertisement, so a sender
        // can park its spool instead of pouring it into quarantine.
        ...(outcome.code === 'UNSUPPORTED_SCHEMA_MAJOR' ? telemetryAcceptedMajorsAdvertisement() : {}),
      });
      return;
    }

    res.json({
      success: true,
      accepted: true,
      duplicate: outcome.duplicate,
      eventId: outcome.eventId,
      identityArm: outcome.identityArm,
      redactions: outcome.counts,
    });
  } catch (err) {
    const errorId = logCaughtFailure('[Telemetry API] envelope ingest failed:', err);
    res.status(500).json({ success: false, code: 'TELEMETRY_INGEST_FAILED', error: 'Failed to ingest the telemetry envelope', errorId });
  }
});

/**
 * `POST /telemetry/events/batch` — the ratified home of canonical batch ingest
 * (owner decisions D2 and D11).
 *
 * WIRE FORMAT, from design §3.1 and not negotiable here: **JSONL of full
 * `rh.ai.telemetry/1.0` records**, one JSON object per line. Integrity rides
 * the authenticated transport at upload; there is no separate payload
 * signature in v1, which is a ratified simplification — do not add one.
 *
 * WHY THE BODY IS PARSED HERE AND NOT GLOBALLY. `server.ts` mounts
 * `express.json()` for the JSON types only, so an NDJSON body would arrive
 * unparsed and every record would look absent. The text parser is mounted on
 * THIS path with the shared options, so the byte limit is enforced by the
 * PARSER rather than by a check after the fact: an oversized body is never
 * fully buffered, never parsed, and never reaches this handler. (A chunked
 * upload is read only until the excess is detectable — the guarantee is
 * bounded buffering, not unread bytes. Review `2b893224` F6.)
 *
 * A BATCH IS ONE REQUEST, so the deployment-wide receiver limit is spent once,
 * on the `events_batch` surface migration 112 already admits. Charging per
 * record would make the endpoint useless for the spool it exists to drain.
 *
 * PARTIAL SUCCESS IS THE NORMAL CASE. Each line is validated, redacted and
 * stored independently, and one bad line must not discard the good ones — a
 * spool that had to be all-or-nothing would retry the whole file forever. The
 * response therefore carries a per-record result, and the HTTP status reports
 * whether the BATCH was usable, not whether every record in it was.
 */
router.post(
  '/events/batch',
  express.text(ndjsonBodyOptions),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const authReq = req as AuthRequest;

      // ---- 1. principal derivation (§4.1 / §5.1), identical to /events ----
      const derived = await telemetryPrincipalService.derive({
        actingPrincipalId: authReq.principal?.id,
        delegationLinks: authReq.delegationLinks,
      });

      if (!derived.ok) {
        await auditService.record({
          action: 'telemetry.envelope.refused',
          outcome: 'denied',
          actor: {
            principalId: authReq.principal?.id ?? null,
            handle: authReq.principal?.handle ?? 'unknown',
            authMethod: authReq.authMethod ?? 'unknown',
            credentialId: authReq.credentialId ?? null,
          },
          resourceType: 'telemetry_envelope',
          metadata: { code: derived.code, surface: 'events_batch', ...derived.audit },
        }).catch((err) => {
          logCaughtWarning('[Telemetry API] batch refusal audit write failed:', err);
        });

        const status = derived.code === 'TELEMETRY_PRINCIPAL_REQUIRED' ? 400 : 403;
        res.status(status).json({ success: false, code: derived.code, error: derived.message });
        return;
      }

      const mode = parseIngestMode(req);
      if (!mode.ok) {
        res.status(400).json({ success: false, code: mode.code, error: mode.message });
        return;
      }

      // ---- 2. the body must BE a batch ------------------------------------
      // `express.text()` only populates a string for the types it is mounted
      // for, so anything else arrives as an object and is refused by media
      // type rather than by guesswork about its contents.
      if (typeof req.body !== 'string') {
        res.status(415).json({
          success: false,
          code: 'UNSUPPORTED_MEDIA_TYPE',
          error: `batch ingest reads JSONL: send one rh.ai.telemetry/1.0 record per line as ${NDJSON_BODY_TYPES.join(' or ')}`,
          acceptedTypes: [...NDJSON_BODY_TYPES],
          maxBytes: TELEMETRY_BATCH_MAX_BYTES,
          maxRecords: TELEMETRY_BATCH_MAX_RECORDS,
        });
        return;
      }

      const lines = req.body.split('\n')
        .map((line, index) => ({ index, text: line.trim() }))
        .filter((line) => line.text.length > 0);

      if (lines.length === 0) {
        res.status(400).json({
          success: false, code: 'EMPTY_BATCH', error: 'a batch must carry at least one record',
        });
        return;
      }
      if (lines.length > TELEMETRY_BATCH_MAX_RECORDS) {
        res.status(413).json({
          success: false,
          code: 'BATCH_TOO_LARGE',
          error: `a batch carries at most ${TELEMETRY_BATCH_MAX_RECORDS} records; split the spool`,
          maxRecords: TELEMETRY_BATCH_MAX_RECORDS,
          received: lines.length,
        });
        return;
      }

      // ---- 3. the receiver limit, once, on the batch surface (D6) ---------
      const rateKey = derived.binding.agentId ?? derived.binding.connectorId;
      const decision = await telemetryRateLimitService.tryAccept(rateKey, 'events_batch');
      if (!decision.accepted) {
        res.setHeader('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)));
        res.status(429).json({
          success: false,
          code: 'RATE_LIMITED',
          error: 'batch ingest rate limit: one accepted batch per interval per principal',
          retryAfterMs: decision.retryAfterMs,
        });
        return;
      }

      // ---- 4. every record on its own merits ------------------------------
      // 1.2: one attribution gate for the whole batch, bound to THIS request's
      // authenticated actor; each record's task_ids are cut by it in the store.
      const attribution = taskAttributionAuthorityService.resolverFor(
        authReq.authorizationActor ?? actorFromRequest(authReq));
      const results: Array<Record<string, unknown>> = [];
      let accepted = 0;
      let duplicates = 0;
      let refused = 0;
      let majorRejected = false;

      const quarantine = async (reasonCode: string, field: string, payload: unknown) => {
        await telemetryQuarantineService.record(derived.binding, {
          reasonCode,
          field,
          sourceKey: `${derived.binding.connectorId}:${reasonCode}`,
          payload,
        }).catch((err) => {
          logCaughtWarning('[Telemetry API] batch quarantine write failed:', err);
        });
      };

      for (const line of lines) {
        let record: unknown;
        try {
          record = JSON.parse(line.text);
        } catch {
          // A line that is not JSON is malformed input, and malformed input is
          // exactly what quarantine is for. The line itself is NEVER echoed
          // back or stored — only its hash and its shape.
          refused += 1;
          results.push({ index: line.index, accepted: false, code: 'INVALID_JSON_LINE', field: 'line' });
          await quarantine('INVALID_JSON_LINE', 'line', line.text);
          continue;
        }

        const product = typeof (record as { source?: { product?: unknown } })?.source?.product === 'string'
          ? (record as { source: { product: string } }).source.product
          : null;

        if (!product || !productIsDeclared(derived.descriptor, product)) {
          // A descriptor refusal is NOT quarantined: the record may be
          // perfectly well formed, and it is the deployment's own declaration
          // that refused it. Quarantining it would let a descriptor fill the
          // plane the same way a policy tier would.
          refused += 1;
          results.push({
            index: line.index,
            accepted: false,
            code: 'TELEMETRY_PRODUCT_NOT_DECLARED',
            field: 'source.product',
          });
          continue;
        }

        let observedAt: Date | undefined;
        if (mode.backfill) {
          const clock = resolveBackfillObservedAt(record);
          if (!clock.ok) {
            refused += 1;
            results.push({ index: line.index, accepted: false, code: clock.code, field: clock.field });
            continue;
          }
          observedAt = clock.observedAt;
        }
        const outcome = await telemetryEnvelopeStore.store(derived.binding, record, {
          ...(observedAt ? { observedAt } : {}),
          resolveAuthorizedTaskIds: attribution,
        });
        if (outcome.accepted && !outcome.duplicate) await recordCollectorHealth(derived.binding.connectorId, outcome.record);
        if (!outcome.accepted) {
          refused += 1;
          majorRejected = majorRejected || outcome.code === 'UNSUPPORTED_SCHEMA_MAJOR';
          results.push({
            index: line.index, accepted: false, code: outcome.code, field: outcome.field,
          });
          if (outcome.stage === 'validation') {
            await quarantine(outcome.code, outcome.field, record);
          }
          continue;
        }

        if (outcome.duplicate) duplicates += 1; else accepted += 1;
        results.push({
          index: line.index,
          accepted: true,
          duplicate: outcome.duplicate,
          eventId: outcome.eventId,
          rawRef: outcome.rawRef,
        });
      }

      const rejectedBy: Record<string, number> = {};
      for (const result of results) {
        if (result.accepted === false && typeof result.code === 'string') {
          rejectedBy[result.code] = (rejectedBy[result.code] ?? 0) + 1;
        }
      }
      await recordNativeHealth(derived.binding.connectorId, { accepted, duplicates, rejectedBy });

      res.json({
        success: true,
        received: lines.length,
        accepted,
        duplicates,
        refused,
        results,
        // §3.1/§4.8: a major rejection carries the advertisement, so a sender
        // can park its spool instead of pouring it into quarantine.
        ...(majorRejected ? telemetryAcceptedMajorsAdvertisement() : {}),
      });
    } catch (err) {
      const errorId = logCaughtFailure('[Telemetry API] batch ingest failed:', err);
      res.status(500).json({
        success: false, code: 'TELEMETRY_BATCH_FAILED', error: 'Failed to ingest the telemetry batch', errorId,
      });
    }
  },
);

/**
 * ─────────────────────── THE TW1c READ SURFACE (card `50e74c1d`) ────────────
 *
 * Four GETs, and one rule that governs all four: **the narrowing is derived
 * once, before anything is read, and it is a REQUIRED argument to every
 * projection call.** `telemetryReadScopeFor` returns `null` for a caller it
 * cannot place, and `null` is a 403 here — never a wide read, because
 * `TelemetryReadScope` has no member that means "everything I could not
 * narrow".
 *
 * SCOPE STRING. These routes ride `services:read` (`utils/scopeMap.ts`), the
 * EXISTING read scope of the object they are about: per
 * `utils/connectorRegistry.ts` a Connector is "a `services` row with
 * `kind = 'connector'`", and the §5.3 selectable object is keyed
 * `(owning connector_id, source.product)`. Design §5.3 is explicit that "Tier
 * 0/1 events and rollups ride existing read scopes"; there is still NO
 * `telemetry:read`, and `telemetryFrames.test.ts` still asserts its absence
 * from `ALL_SCOPES`. The scope is the CEILING; `TelemetryReadScope` is the
 * subtree. Neither substitutes for the other, and both are enforced.
 *
 * TIER 2 IS NOT HERE. Nothing on these routes returns content: Tier 0 stores
 * none (§6.3 default OFF, and the policy engine nulls all four content
 * references). `telemetry-contents:read`, its selector machinery and its
 * per-read audit are TW5 scope, and this card does not claim any of it exists.
 */
const cachedPresence = pollReadCache('telemetry-presence', { groups: ['telemetry'] });
const SOURCE_USAGE_QUERY_KEYS = new Set([
  'includeUsage', 'whose', 'usageConnectorId', 'usageSourceProduct', 'usageAnchor', 'usageBefore', 'usageScope',
]);

function hasSourceUsageSelection(req: Request): boolean {
  return ['usageConnectorId', 'usageSourceProduct', 'usageAnchor', 'usageBefore', 'usageScope']
    .some((key) => req.query[key] !== undefined);
}

function sourceUsageReadContext(authority: string, view: TelemetryWhoseScope): string {
  // authorityKey hashes server-resolved authorization metadata. This separate
  // digest binds the UI's view; every request still resolves actual access.
  return createHash('sha256').update(JSON.stringify([
    'telemetry-source-read-context-v1', authority, view.scope, view.whose,
  ])).digest('hex');
}

function sourceUsageSelection(req: Request, now: Date) {
  const { usageConnectorId, usageSourceProduct, usageAnchor, usageBefore, usageScope } = req.query;
  if (Object.keys(req.query).some((key) => !SOURCE_USAGE_QUERY_KEYS.has(key))
    || !wantsReportedUsage(req) || typeof usageConnectorId !== 'string' || !isValidTaskId(usageConnectorId)
    || typeof usageSourceProduct !== 'string' || !PRODUCT_RE.test(usageSourceProduct)) return null;
  const first = usageAnchor === undefined && usageBefore === undefined && usageScope === undefined;
  if (!first && (typeof usageAnchor !== 'string' || typeof usageBefore !== 'string' || typeof usageScope !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(usageAnchor)
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(usageBefore)
    || !/^[a-f0-9]{64}$/.test(usageScope))) return null;
  const anchor = first ? now.toISOString() : usageAnchor as string;
  const before = first ? anchor : usageBefore as string;
  const asOf = Date.parse(anchor);
  const cursor = Date.parse(before);
  const start = asOf - TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS * 86_400_000;
  if (!Number.isFinite(cursor) || !Number.isFinite(asOf) || asOf > now.getTime() || now.getTime() - asOf > 90_000
    || new Date(asOf).toISOString() !== anchor
    || (!first && new Date(cursor).toISOString() !== `${before.slice(0, 23)}Z`)
    || cursor < start || cursor > asOf || (!first && before >= anchor.replace('Z', '000Z'))) return null;
  return {
    key: { connectorId: usageConnectorId.toLowerCase(), sourceProduct: usageSourceProduct },
    anchor, before, windowStart: new Date(start),
    previousScope: first ? undefined : usageScope as string,
  };
}

router.get('/presence', (req, res, next) => {
  // Manual scoped recovery re-evaluates current authority on every page, and
  // an unavailable page must not be replayed as a fresh successful read.
  if (hasSourceUsageSelection(req)) next();
  else cachedPresence(req, res, next);
}, async (req: Request, res: Response): Promise<void> => {
  const whose = whoseOption(req, res);
  if (!whose) return;
  if (hasSourceUsageSelection(req)) {
    const selected = sourceUsageSelection(req, new Date());
    if (!selected) {
      res.status(400).json({ success: false, code: 'INVALID_SOURCE_USAGE_SELECTION', error: 'Select one reporting channel and a valid recovery cursor.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    const disconnected = () => controller.abort();
    res.once('close', disconnected);
    try {
      await serveProjection(req, res, 'presence', async (scope, view) => {
        const authority = authorityKey(req);
        if (!authority) return {};
        const scopeTag = createHash('sha256').update(JSON.stringify([
          authority, scope, view.whose, selected.key, selected.anchor,
        ])).digest('hex');
        if (selected.previousScope !== undefined && selected.previousScope !== scopeTag) return {};
        const page = await telemetryProjectionService.reportedSourceUsagePage(
          scope, selected.key, selected.windowStart, selected.anchor, selected.before, controller.signal,
        );
        return page ? {
          sourceUsageContext: sourceUsageReadContext(authority, view),
          sourceUsage: { ...page, ...selected.key, anchor: selected.anchor, scopeTag },
        } : {};
      }, whose);
    } finally {
      res.off('close', disconnected);
    }
    return;
  }
  await serveProjection(req, res, 'presence', async (scope, view) => {
    const options = { ...projectionOptions(req), now: new Date() };
    const rows = await telemetryProjectionService.presence(scope, options);
    const windowDays = clampBound(options.windowDays, TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS, TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
    const windowStart = new Date(options.now.getTime() - windowDays * 86_400_000);
    const sources = await withOwningAccount(rows, view, (row) => row.accountId);
    // Design v3 section 3.3 item 3: each source row carries its Connector's
    // adapter health, read from session_adapter_health under the SAME
    // narrowing — never derived from the envelope groups alone. Only the
    // STATE is carried here (source, status, reason, last refusal): counters
    // and check times move on every request, a replayed batch included, and
    // the presence projection is pinned to move on nothing a replay can do.
    // The full rows are GET /telemetry/adapter-health.
    const [health, activeBySource] = sources.length > 0
      ? await Promise.all([
          telemetryAdapterHealthService.healthForConnectors(scope),
          telemetryProjectionService.activeSessionCounts(scope),
        ])
      : [[], new Map<string, number>()];
    const includeUsage = wantsReportedUsage(req);
    const usage = includeUsage
      ? await optionalReportedUsage(scope, rows, windowStart)
      : null;
    const authority = includeUsage ? authorityKey(req) : null;
    const byConnector = new Map(health.map((h) => [h.connectorId, h.adapters.map((adapter) => ({
      source: adapter.source,
      status: adapter.status,
      reasonCode: adapter.reasonCode,
      lastErrorCode: adapter.lastErrorCode,
    }))]));
    return {
      ...(authority ? { sourceUsageContext: sourceUsageReadContext(authority, view) } : {}),
      sources: sources.map((source) => ({
        ...source,
        ...(usage ? { reportedUsage: usage.get(telemetryUsageKeyString(source)) } : {}),
        activeSessionCount: activeBySource.get(`${source.connectorId}:${source.sourceProduct}`) ?? 0,
        adapterHealth: byConnector.get(source.connectorId) ?? [],
      })),
    };
  }, whose);
});

/**
 * `GET /telemetry/adapter-health` (design v3 section 3.3 item 3, TQ4 A): every
 * ACTIVE registry Connector the caller's narrowing reaches, with its adapter and
 * collector health and any quota snapshot carrying an error — including a
 * Connector that has never written an envelope. `services:read`, narrowed like
 * every read on this router.
 */
router.get('/adapter-health', pollReadCache('telemetry-adapter-health', { groups: ['telemetry'] }), async (req: Request, res: Response): Promise<void> => {
  await serveProjection(req, res, 'adapter-health', async (scope) => ({
    observedAt: new Date().toISOString(),
    connectors: await telemetryAdapterHealthService.healthForConnectors(scope, { limit: numericQuery(req.query.limit) }),
  }));
});

/**
 * The Sessions LIST, one page at a time (card `0ac41d40`, owner ruling E89 (b)).
 *
 * Query parameters, every one optional: `windowDays` and `limit` (narrow-only,
 * as on every projection route), `offset` (rows to skip, rounded down;
 * anything that is not a positive number reads the first page),
 * `includeShort` (exactly `true` lists short sessions too; anything else
 * hides them and counts them as `hiddenCount`), and the reporter filter
 * `connectorId` and product filter `sourceProduct` — the names the point
 * route already uses for the same two members.
 *
 * A filter is checked by SHAPE before anything is read, with its own code, and
 * then becomes one more predicate AFTER the caller's narrowing: a well-formed
 * filter naming another Account's Connector reads nothing and answers exactly
 * as one naming no Connector at all. The same `serveProjection` derives the
 * narrowing, so the scope, the refusal and the concealment are the ones every
 * other read route has.
 */
router.get('/sessions', pollReadCache('telemetry-sessions', { groups: ['telemetry'] }), async (req: Request, res: Response): Promise<void> => {
  const whose = whoseOption(req, res);
  if (!whose) return;
  const options = sessionListOptions(req);
  if (!options) {
    res.status(400).json({
      success: false,
      code: 'INVALID_SESSION_FILTER',
      error:
        'connectorId must be a UUID and sourceProduct must match the ingest product grammar '
        + 'when either filter is given.',
    });
    return;
  }
  if (req.query.cursor !== undefined && req.query.cursor !== '') {
    const rawCursor = Array.isArray(req.query.cursor) ? req.query.cursor[0] : req.query.cursor;
    const decoded = typeof rawCursor === 'string' ? decodeSessionCursor(rawCursor) : null;
    if (!decoded) {
      res.status(400).json({
        success: false,
        code: 'INVALID_SESSION_CURSOR',
        error: 'cursor must be a valid session pagination token.',
      });
      return;
    }
    options.cursor = decoded;
  }
  await serveProjection(req, res, 'sessions', async (scope, view) => {
    const page = await telemetryProjectionService.sessions(scope, options);
    // The SAME narrowed scope reads the links, so a row's linked Tasks never
    // come from a wider read than the row itself.
    // Fetch foreground session metadata before the optional usage read (matching
    // GET /presence) so sibling queries on the same warming pool never trip
    // `waitingCount > 0` and shed `reportedUsage` on idle cold pools.
    const [linkedSummary, connected, owners] = await Promise.all([
      linkedTaskDetailsFor(req, scope, page.sessions),
      sessionChannelLinkService.connectedSessionsFor(scope, page.sessions, req),
      view.whose === 'all'
        ? telemetryProjectionService.sessionAccounts(scope, page.sessions)
        : Promise.resolve(null),
    ]);
    const usage = wantsReportedUsage(req)
      ? await optionalReportedUsage(scope, page.sessions, page.windowStart)
      : null;
    const sessions = page.sessions.map((session) => {
      const key = telemetrySessionKeyString(session);
      const taskSummary = linkedSummary.get(key);
      return {
        ...(usage ? { reportedUsage: usage.get(telemetryUsageKeyString(session)) } : {}),
        ...session,
        linkedTasks: taskSummary?.taskIds ?? [],
        linkDetails: taskSummary?.details ?? [],
        connectedSessions: connected.get(key) ?? [],
      };
    });
    return {
      ...page,
      sessions: await withOwningAccount(sessions, view,
        (session) => owners?.get(telemetrySessionKeyString(session)) ?? null),
    };
  }, whose);
});

router.get('/sessions/counts', pollReadCache('telemetry-sessions-counts', { groups: ['telemetry'] }), async (req: Request, res: Response): Promise<void> => {
  const whose = whoseOption(req, res);
  if (!whose) return;
  const options = sessionListOptions(req);
  if (!options) {
    res.status(400).json({
      success: false,
      code: 'INVALID_SESSION_FILTER',
      error:
        'connectorId must be a UUID and sourceProduct must match the ingest product grammar '
        + 'when either filter is given.',
    });
    return;
  }
  await serveProjection(req, res, 'sessions-counts', (scope) =>
    telemetryProjectionService.sessionsCounts(scope, options), whose);
});

/**
 * The POINT route.
 *
 * A session's identity is the TRIPLE `(connectorId, sourceProduct,
 * sessionRef)`, and all three are REQUIRED. `session_ref` is
 * `HMAC(domain, product|seed)` — namespaced by the product but not by the
 * Connector — so two Connectors under one Account reporting the same product
 * and the same source-side session id share a pseudonym. Round-1 review
 * `f4c56960` showed that keying on the pseudonym alone returned one session's
 * header with two sessions' events. The missing members are refused here, with
 * their own code, so the service is never handed a partial key.
 *
 * A `session_ref` belonging to another Account and one that names nothing
 * answer IDENTICALLY — same status, same code, same message — because the
 * projection applies the same narrowing and returns `null` for both. A point
 * route that distinguished them would be an existence oracle over another
 * Account's sessions, the defect class card `45e7110a` closed on the mint
 * surface. A WRONG-but-well-formed connector or product lands on that same
 * arm, so guessing at the other two members discloses nothing either.
 */
router.get('/sessions/:sessionRef', pollReadCache('telemetry-session', { groups: ['telemetry'] }), async (req: Request, res: Response): Promise<void> => {
  const sessionRef = String(req.params.sessionRef ?? '');
  const connectorId = stringQuery(req.query.connectorId);
  const sourceProduct = stringQuery(req.query.sourceProduct);
  if (!isTelemetryPseudonym(sessionRef)) {
    // Shape refusal, and it says only that the shape is wrong. A malformed id
    // cannot name a row, so answering it differently discloses nothing — but
    // it is deliberately a DIFFERENT code from the not-found below, so the
    // not-found arm stays the single indistinguishable answer.
    res.status(400).json({
      success: false,
      code: 'INVALID_SESSION_REF',
      error: 'sessionRef must be a telemetry session pseudonym',
    });
    return;
  }
  if (!connectorId || !isValidTaskId(connectorId) || !sourceProduct || !PRODUCT_RE.test(sourceProduct)) {
    // Also a SHAPE refusal, and for the same reason it discloses nothing: it
    // is about the request, not about any row. `isValidTaskId` is the shipped
    // UUID predicate this file already imports for frame ingest; a Connector
    // id is a principal UUID and the same shape test applies.
    //
    // `PRODUCT_RE` is the INGEST product grammar, IMPORTED from
    // `telemetryEnvelopeValidator` rather than restated. Review `a4a748d5`
    // (MINOR) found this arm checking presence and a 256-character ceiling
    // while the comment above claimed a malformed key was refused before any
    // row was read. Nothing leaked — the query is parameterized and the 404 is
    // common — but a product key that ingest could never have stored has no
    // business reaching the service, and a claim in a comment is a claim.
    res.status(400).json({
      success: false,
      code: 'INCOMPLETE_SESSION_KEY',
      error:
        'A session is identified by connectorId, sourceProduct and sessionRef together '
        + '(design 7d5c0cdc §5.3); connectorId must be a UUID and sourceProduct must match the '
        + 'ingest product grammar.',
    });
    return;
  }
  await serveProjection(req, res, 'session', async (scope) => {
    const detail = await telemetryProjectionService.session(
      scope,
      { sessionRef, connectorId, sourceProduct },
      { ...projectionOptions(req), events: numericQuery(req.query.events) },
    );
    if (!detail) return null;
    const [linkedSummary, connected] = await Promise.all([
      linkedTaskDetailsFor(req, scope, [detail.session]),
      sessionChannelLinkService.connectedSessionsFor(scope, [detail.session], req),
    ]);
    const key = telemetrySessionKeyString(detail.session);
    const taskSummary = linkedSummary.get(key);
    return {
      ...detail,
      session: {
        ...detail.session,
        linkedTasks: taskSummary?.taskIds ?? [],
        linkDetails: taskSummary?.details ?? [],
        connectedSessions: connected.get(key) ?? [],
      },
    };
  });
});

/**
 * POST /telemetry/session-links — Task 89ce8441 prospective cross-channel binding.
 * Connects an active Board MCP session to a native runtime session ONLY when backed
 * by a verified prospective bootstrap attestation under the same Account, active
 * Organization root, and Connector. Never infers historical links.
 */
router.post('/session-links', async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthRequest;
    const derived = await telemetryPrincipalService.derive({
      actingPrincipalId: authReq.principal?.id,
      delegationLinks: authReq.delegationLinks,
    });
    if (!derived.ok) {
      const status = derived.code === 'TELEMETRY_PRINCIPAL_REQUIRED' ? 400 : 403;
      res.status(status).json({ success: false, code: derived.code, error: derived.message });
      return;
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ success: false, code: 'INVALID_SESSION_LINK_BODY', error: 'Request body must be a JSON object.' });
      return;
    }
    const allowedKeys = new Set([
      'mcpSessionRef', 'bindingToken', 'nativeProduct', 'nativeSessionRef', 'nativeSessionId', 'organizationId',
    ]);
    for (const key of Object.keys(body as Record<string, unknown>)) {
      if (!allowedKeys.has(key)) {
        res.status(400).json({ success: false, code: 'UNKNOWN_SESSION_LINK_FIELD', error: `Unexpected field: ${key}` });
        return;
      }
    }
    const payload = body as Record<string, unknown>;
    const mcpSessionRef = typeof payload.mcpSessionRef === 'string' ? payload.mcpSessionRef : '';
    const bindingToken = typeof payload.bindingToken === 'string' ? payload.bindingToken : '';
    const nativeProduct = typeof payload.nativeProduct === 'string' ? payload.nativeProduct : '';
    const nativeSessionRef = typeof payload.nativeSessionRef === 'string' ? payload.nativeSessionRef : undefined;
    const nativeSessionId = typeof payload.nativeSessionId === 'string' ? payload.nativeSessionId : undefined;
    const claimedOrganizationId = typeof payload.organizationId === 'string' ? payload.organizationId : undefined;

    if (!mcpSessionRef || !bindingToken || !nativeProduct || (!nativeSessionRef && !nativeSessionId)) {
      res.status(400).json({
        success: false,
        code: 'INCOMPLETE_SESSION_LINK_REQUEST',
        error: 'mcpSessionRef, bindingToken, nativeProduct, and nativeSessionRef or nativeSessionId are required.',
      });
      return;
    }
    if (!productIsDeclared(derived.descriptor, nativeProduct)) {
      res.status(403).json({
        success: false,
        code: 'TELEMETRY_PRODUCT_NOT_DECLARED',
        error: 'nativeProduct is not in the owning Connector descriptor declared product list.',
      });
      return;
    }
    const result = await sessionChannelLinkService.bindProspectiveMcpNative({
      binding: derived.binding,
      claimedOrganizationId,
      mcpSessionRef,
      bindingToken,
      nativeProduct,
      nativeSessionRef,
      nativeSessionId,
    });
    if (!result.ok) {
      res.status(result.status).json({ success: false, code: result.code, error: result.error });
      return;
    }
    res.status(result.created ? 201 : 200).json({ success: true, link: result });
  } catch (err) {
    const errorId = logCaughtFailure('[Telemetry API] session link creation failed:', err);
    res.status(500).json({
      success: false,
      code: 'SESSION_LINK_FAILED',
      error: 'Failed to create prospective cross-channel session link',
      errorId,
    });
  }
});

router.post('/session-links/:linkId/revoke', async (req: Request, res: Response): Promise<void> => {
  try {
    const linkId = String(req.params.linkId ?? '');
    if (!/^[1-9][0-9]{0,18}$/.test(linkId)) {
      res.status(400).json({ success: false, code: 'INVALID_LINK_ID', error: 'linkId must be a positive integer string.' });
      return;
    }
    const authReq = req as AuthRequest;
    const actor = authReq.authorizationActor ?? actorFromRequest(authReq);
    const scope = telemetryReadScopeFor(actor);
    if (!scope) { sendReadScopeRequired(res); return; }
    const actorPrincipalId = authReq.principal?.id ?? actor.principalId ?? null;
    if (!actorPrincipalId) { sendReadScopeRequired(res); return; }
    const revoked = await sessionChannelLinkService.revokeLink(scope, actorPrincipalId, linkId);
    if (!revoked) {
      res.status(404).json({ success: false, code: 'SESSION_LINK_NOT_FOUND', error: 'No active session link found in scope.' });
      return;
    }
    res.json({ success: true, revoked: true, linkId });
  } catch (err) {
    const errorId = logCaughtFailure('[Telemetry API] session link revocation failed:', err);
    res.status(500).json({
      success: false,
      code: 'SESSION_LINK_REVOKE_FAILED',
      error: 'Failed to revoke cross-channel session link',
      errorId,
    });
  }
});

/** One query parameter as a non-empty string, or null. Arrays take the first. */
function stringQuery(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 256 ? raw : null;
}

router.get('/stats', pollReadCache('telemetry-stats', { groups: ['telemetry'] }), async (req: Request, res: Response): Promise<void> => {
  await serveStatsProjection(req, res, 'stats', null, (scopes, filters) =>
    telemetryProjectionService.stats(scopes.statsScope, scopes.ownScope, { ...projectionOptions(req), filters }));
});

function seriesStringParam(raw: unknown): string | undefined | null {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') return null;
  return raw;
}

router.get('/stats/series', pollReadCache('telemetry-stats-series', { groups: ['telemetry'] }), async (req: Request, res: Response): Promise<void> => {
  const parsedRange = seriesStringParam(req.query.range);
  const parsedBy = seriesStringParam(req.query.by);
  const range = parsedRange === undefined ? '30d' : parsedRange;
  const by = parsedBy === undefined ? 'harness' : parsedBy;
  if (!isTelemetrySeriesRange(range) || !isTelemetrySeriesBy(by)) {
    res.status(400).json({
      success: false,
      code: 'INVALID_SERIES_PARAMETER',
      error: `Invalid series parameter: range must be one of ${TELEMETRY_SERIES_RANGES.join(', ')}; by must be one of ${TELEMETRY_SERIES_BY.join(', ')}`,
    });
    return;
  }
  await serveStatsProjection(req, res, 'stats-series', by, (scopes, filters) =>
    telemetryProjectionService.series(scopes.statsScope, { range, by, filters }));
});

function numericQuery(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The Sessions list's options, or null when a filter is malformed.
 *
 * Shape only: `isValidTaskId` is the UUID predicate the point route asks of a
 * Connector id, and `PRODUCT_RE` is the ingest product grammar, imported
 * rather than restated. An absent or empty filter is no filter.
 */
function sessionListOptions(req: Request): TelemetrySessionListOptions | null {
  const connectorId = stringQuery(req.query.connectorId);
  const sourceProduct = stringQuery(req.query.sourceProduct);
  const connectorMalformed = connectorId !== null && !isValidTaskId(connectorId);
  const productMalformed = sourceProduct !== null && !PRODUCT_RE.test(sourceProduct);
  if (connectorMalformed || productMalformed) return null;
  const rawIncludeTotals = stringQuery(req.query.includeTotals);
  return {
    ...projectionOptions(req),
    offset: numericQuery(req.query.offset),
    includeShort: stringQuery(req.query.includeShort) === 'true',
    includeTotals: rawIncludeTotals === 'true' ? true : rawIncludeTotals === 'false' ? false : undefined,
    connectorId,
    sourceProduct,
  };
}

/** Narrow-only request bounds; the service clamps them against its ceilings. */
function optionalReportedUsage(...args: Parameters<typeof telemetryProjectionService.reportedUsage>) {
  return telemetryProjectionService.reportedUsage(...args).catch((error) => {
    logCaughtWarning('[Telemetry] Optional reported usage read failed:', error);
    return null;
  });
}

function wantsReportedUsage(req: Request): boolean {
  return req.query.includeUsage === 'true';
}

function projectionOptions(req: Request): { windowDays?: number; limit?: number } {
  return {
    windowDays: numericQuery(req.query.windowDays),
    limit: numericQuery(req.query.limit),
  };
}

/**
 * `whose` (card 89796bca): `mine` by omission, or exactly `mine` / `all`.
 * Checked by SHAPE before anything is read; anything else (another spelling,
 * an empty value, the parameter repeated) is refused 400 INVALID_SESSION_WHOSE,
 * a refusal about the request and never about a row. Null means "answered".
 */
function whoseOption(req: Request, res: Response): TelemetryWhose | null {
  const whose = parseTelemetryWhose(req.query.whose);
  if (whose) return whose;
  res.status(400).json({
    success: false,
    code: 'INVALID_SESSION_WHOSE',
    error: 'whose must be mine or all when given (mine is the default).',
  });
  return null;
}

/**
 * The owning Account of each row, in the wide view only (`whose` all, which
 * only root reaches): `account: { id, displayName, own }`. In `mine` every row
 * is the caller's and the key is absent, so a non-root caller never receives
 * another Account's name. Root may read every principal already, so the name
 * discloses nothing new.
 */
async function withOwningAccount<T extends object>(
  rows: T[], view: TelemetryWhoseScope, accountOf: (row: T) => string | null,
): Promise<T[]> {
  if (view.whose !== 'all' || view.scope.kind !== 'root' || rows.length === 0) return rows;
  const ids = [...new Set(rows.map(accountOf).filter((id): id is string => typeof id === 'string'))];
  const names = await telemetryProjectionService.accountNames(view.scope, ids);
  return rows.map((row) => {
    const id = accountOf(row);
    if (!id) return { ...row, account: null };
    return { ...row, account: { id, displayName: names.get(id) ?? null, own: id === view.ownAccountId } };
  });
}

/** The 403 a caller with no resolvable Account receives, on every projection read. */
function sendReadScopeRequired(res: Response): void {
  res.status(403).json({
    success: false,
    code: 'TELEMETRY_READ_SCOPE_REQUIRED',
    error:
      'The telemetry projection is read within the caller Account subtree (design 7d5c0cdc §5.3). '
      + 'This credential resolves to no Account, so no subtree can be narrowed to.',
  });
}

function sendStatsRefusal(res: Response, refusal: StatsRefusal): void {
  res.status(refusal.status).json({ success: false, code: refusal.code, error: refusal.error });
}

/**
 * The two AGGREGATE reads (`/stats`, `/stats/series`; Stats & Analytics v2,
 * card 529a9c61, design v0.2 sections 2 and 7). They derive BOTH scopes: the
 * aggregate StatsReadScope from `statsAudienceFor` (estate or own) and the
 * caller's own TelemetryReadScope, which is what `coverage[]` is read under
 * and what `scope` in the answer still describes. The filters are
 * shape-checked (400 INVALID_STATS_PARAMETER), estate-only dimensions are
 * refused to the own tier (403 STATS_ESTATE_REQUIRED), and subject ids are
 * checked against the readable set (404 STATS_SUBJECT_NOT_FOUND, one body for
 * an unreadable id and a missing one) BEFORE anything is read.
 */
async function serveStatsProjection(
  req: Request,
  res: Response,
  surface: string,
  by: string | null,
  read: (scopes: StatsScopes, filters: StatsFilters) => Promise<unknown>,
): Promise<void> {
  try {
    const authReq = req as AuthRequest;
    const scopes = await statsAudienceFor(authReq);
    if (!scopes) { sendReadScopeRequired(res); return; }
    const parsed = parseStatsFilters(req.query as Record<string, unknown>);
    if (!parsed.ok) { sendStatsRefusal(res, parsed); return; }
    if (by !== null && scopes.statsScope.kind !== 'estate'
      && (TELEMETRY_SERIES_ESTATE_BY as readonly string[]).includes(by)) {
      sendStatsRefusal(res, statsRefusal(403, STATS_ESTATE_REQUIRED,
        `by=${by} is an administrator read: sign in as an administrator, or present an administrator Account's own `
        + "credential, its Main Connector's or a Connector holding services:admin."));
      return;
    }
    const resolved = await resolveStatsFilters(scopes.statsScope, parsed.value, telemetryReadPool ?? mainPool);
    if (!resolved.ok) { sendStatsRefusal(res, resolved); return; }
    const data = await read(scopes, resolved.value);
    res.json({
      success: true,
      scope: describeTelemetryReadScope(scopes.ownScope),
      audience: statsAudienceLabel(scopes.statsScope),
      filters: filterEcho(parsed.value),
      ...(data as Record<string, unknown>),
    });
  } catch (err) {
    await sendProjectionFailure(res, surface, err);
  }
}

/** The filters as the caller stated them (after shape checks), echoed in the answer. */
function filterEcho(request: StatsFilterRequest): Record<string, unknown> {
  return {
    accounts: [...request.accountIds],
    groups: [...request.groupIds],
    connector: request.connectorId,
    model: request.model,
    harness: request.harness,
  };
}

/**
 * The ONE place the four read routes derive their narrowing, refuse, and
 * report. Written once so a fifth route cannot be added with a fourth
 * spelling of the refusal — the shape that lets two answers drift apart.
 */
async function serveProjection(
  req: Request,
  res: Response,
  surface: string,
  read: (scope: TelemetryReadScope, view: TelemetryWhoseScope) => Promise<unknown>,
  whose?: TelemetryWhose,
): Promise<void> {
  try {
    const authReq = req as AuthRequest;
    const actor = authReq.authorizationActor ?? actorFromRequest(authReq);
    const full = telemetryReadScopeFor(actor);
    if (!full) { sendReadScopeRequired(res); return; }
    // Card 89796bca: the three list routes pass the caller's `whose`, and the
    // read runs under the narrowed scope (never wider than `full`). The point
    // and adapter-health routes pass none and keep the caller's full scope.
    const view = whose === undefined
      ? { scope: full, whose: 'all' as const, canWiden: false, ownAccountId: null }
      : telemetryScopeForWhose(full, actor, whose);
    if (!view) { sendReadScopeRequired(res); return; }
    const scope = view.scope;
    const data = await read(scope, view);
    if (data === null) {
      res.status(404).json({ success: false, code: 'TELEMETRY_SESSION_NOT_FOUND', error: 'No such session' });
      return;
    }
    res.json({
      success: true,
      scope: describeTelemetryReadScope(scope),
      ...(whose === undefined ? {} : { whose: view.whose, canWiden: view.canWiden }),
      ...(data as Record<string, unknown>),
    });
  } catch (err) {
    await sendProjectionFailure(res, surface, err);
  }
}

/**
 * The one failure mapping of every projection read, session and aggregate
 * alike (card 529a9c61 moved it out of serveProjection unchanged, so the
 * aggregate reads answer every refusal exactly as the session reads do). Each
 * branch is instanceof-guarded on a telemetry error class and sends only a
 * fixed code and sentence; anything else rides logCaughtFailure and the
 * generic 500 envelope with its opaque errorId.
 */
async function sendProjectionFailure(res: Response, surface: string, err: unknown): Promise<void> {
  if (err instanceof TelemetryInvalidSeriesParameterError) {
    res.status(400).json({
      success: false,
      code: 'INVALID_SERIES_PARAMETER',
      error: 'Invalid series parameter',
    });
    return;
  }
  if (err instanceof TelemetryRollupsNotReadyError) {
    const state = await telemetryProjectionService.rollupState();
    res.status(503).json({
      success: false,
      code: 'TELEMETRY_ROLLUPS_NOT_READY',
      mode: state.mode,
      backfillStatus: state.backfillStatus,
      error: 'Telemetry series charts are unavailable until rollups are enabled and backfilled',
    });
    return;
  }
  if (err instanceof TelemetrySeriesRowBoundExceededError) {
    const errorId = logCaughtFailure(`[Telemetry API] ${surface} row bound exceeded:`, err);
    res.status(500).json({
      success: false,
      code: 'SERIES_ROW_BOUND_EXCEEDED',
      error: 'Telemetry series exceeded its server-side bucket row bound',
      errorId,
    });
    return;
  }
  const errorId = logCaughtFailure(`[Telemetry API] ${surface} projection failed:`, err);
  res.status(500).json({
    success: false,
    code: 'TELEMETRY_PROJECTION_FAILED',
    error: 'Failed to read the telemetry projection',
    errorId,
  });
}

/**
 * Adapter health for the NATIVE envelope path (§3.1: an unknown-major
 * rejection is "surfaced on adapter health"; §8.3). One row per Connector under
 * the constant source `native-envelope`, written after the receiver limit, and
 * never able to change the answer: a health write that fails is a warning.
 */
async function recordNativeHealth(
  connectorId: string,
  tally: { accepted: number; duplicates: number; rejectedBy: Record<string, number> },
): Promise<void> {
  const rejected = Object.values(tally.rejectedBy).reduce((sum, n) => sum + n, 0);
  const counts: Record<string, number> = {
    requests: 1,
    'records.accepted': tally.accepted,
    'records.duplicate': tally.duplicates,
    'records.rejected': rejected,
    'unsupported.major': tally.rejectedBy.UNSUPPORTED_SCHEMA_MAJOR ?? 0,
  };
  for (const [code, count] of Object.entries(tally.rejectedBy)) {
    if (/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) counts[`rejected.${code}`] = count;
  }
  await telemetryAdapterHealthService.record({
    source: TELEMETRY_ADAPTER_SOURCES.nativeEnvelope,
    connectorId,
    adapterVersion: TELEMETRY_ENVELOPE_SCHEMA_VERSION,
    counts,
    reasonCode: Object.entries(tally.rejectedBy).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    accepted: tally.accepted + tally.duplicates,
    rejected,
    lastSourceAt: null,
    clockSkewMs: null,
  }).catch((err) => logCaughtWarning('[Telemetry API] adapter health write failed:', err));
}

/**
 * Collector health (design v3 section 3.3, TQ4 A): a NEW stored `kind:
 * 'health'` record updates its Connector's `collector` row for the record's
 * product — a refusal with its closed code, anything else as a healthy cycle.
 * Read from the record AS STORED (Tier 0), never from the request body. A
 * health write that fails is a warning and never changes the answer.
 */
async function recordCollectorHealth(connectorId: string, record: TelemetryTier0Record): Promise<void> {
  const health = collectorHealthOf({
    kind: record.kind,
    outcomeStatus: typeof record.outcome?.status === 'string' ? record.outcome.status : null,
    errorType: typeof record.outcome?.error_type === 'string' ? record.outcome.error_type : null,
  });
  if (!health) return;
  await telemetryAdapterHealthService.recordCollector({
    connectorId,
    product: record.source.product,
    code: health.code,
    notCollected: health.notCollected === true,
    adapterVersion: record.source.adapter_version ?? TELEMETRY_ENVELOPE_SCHEMA_VERSION,
  }).catch((err) => logCaughtWarning('[Telemetry API] collector health write failed:', err));
}

/**
 * The Task ids each listed session is linked to, for `linkedTasks` (design v3
 * section 4.3 plane 1 item 5). Two gates: the links are read under the
 * caller's telemetry narrowing, and the Task ids are then cut to the Tasks the
 * caller may read — none at all without `tasks:read`.
 */
async function linkedTaskDetailsFor(
  req: Request, scope: TelemetryReadScope, sessions: TelemetrySessionKey[],
): Promise<Map<string, { taskIds: string[]; details: SessionTaskLinkDetail[] }>> {
  const out = new Map<string, { taskIds: string[]; details: SessionTaskLinkDetail[] }>();
  if (sessions.length === 0) return out;
  const authReq = req as AuthRequest;
  if (!scopesSatisfy(authReq.scopes, 'tasks:read')) return out;
  const detailsBySession = await sessionTaskLinkService.linkDetailsForSessions(scope, sessions);
  const all = [...new Set([...detailsBySession.values()].flat().map((d) => d.taskId))];
  const readable = new Set(all.length > 0
    ? await filterAuthorizedResources(authReq, 'read', all, (id) => ({ type: 'task', id }))
    : []);
  for (const [key, details] of detailsBySession) {
    const filtered = details.filter((d) => readable.has(d.taskId));
    out.set(key, {
      taskIds: filtered.map((d) => d.taskId),
      details: filtered,
    });
  }
  return out;
}

// RH-TW1b slice 1 (card dac2ca71): the OTLP/HTTP receivers and the discovery
// response, added to THIS router flat (see routes/telemetryOtlp.ts).
registerOtlpRoutes(router);

export default router;
