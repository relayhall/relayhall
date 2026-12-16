// services.ts — REST surface for the Service and Connector registry (RH-P2.1).
//
// Authority (scopeMap): GET → services:read; POST/PATCH and descriptor
// publishing → services:write; retire/delete → services:admin; the
// owner-plane subroute (delivery configuration, visibility tier, runtime
// mode) → the root sentinel, because those fields are subscription-class
// (§2.6.4) — never agent-plane writable.
import { logCaughtFailure } from '../utils/secretSafeLog';
import { Router, Request, Response, NextFunction } from 'express';
import { idempotent } from '../middleware/idempotency';
import { filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { AuthRequest } from '../middleware/auth';
import { answerDriftQueue } from './drift';
import { answerDriftRemap } from './driftRemap';
import { sendApiError } from '../utils/apiErrors';
import { RequestFaultError } from '../utils/httpErrors';
import { isBearerCredentialKind, isLoginSessionKind } from '../utils/administratorSession';
import { scopesSatisfy } from '../utils/scopeMap';
import { enrichBearerRefusalBody, refuseHumanAct } from '../utils/humanActs';
import { StepUpError } from '../services/StepUpService';
import { DescriptorError, type DescriptorPublishWarning } from '../utils/serviceDescriptor';
import {
  KNOWLEDGE_OWNER_PLANE_FIELDS,
  serviceRegistry,
  ServiceRegistryError,
} from '../services/ServiceRegistry';
import { connectorDeviceBindingService } from '../services/ConnectorDeviceBindingService';
import { auditActorFromRequest } from '../utils/auditActor';
import { boardEndpointFor, composeOnboardingPack } from '../utils/onboardingPack';
import { principalService, CredentialPolicyError } from '../services/PrincipalService';
import { credentialKeysRefusal } from '../utils/credentialKeysRefusal';
import { pool } from '../db/connection';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { approvalService, ApprovalError } from '../services/ApprovalService';
import {
  isPlatformAdminSession,
  resolveConnectorService,
  resolvePrincipalRoot,
  SELECTABILITY_MODES,
  type SelectabilityMode,
} from '../services/ConnectorSelectabilityService';
import { connectorSelectabilitySettingsService } from '../services/ConnectorSelectabilitySettingsService';
import { executionChoicesSettingsService } from '../services/ExecutionChoicesSettingsService';
import { lifecyclePolicyDenialEnvelope } from '../services/LifecyclePolicyService';
import {
  INVOKER_DISCLOSURE_FIELDS,
  admissibleSettings,
  invokerDisclosureSettingsService,
} from '../services/InvokerDisclosureSettingsService';

export const LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION = 'knowledge.source.lifecycle_deliberate_stop' as const;
export const DECISION_WAKE_SET_STEP_UP_ACTION = 'service.decision_wake.set' as const;
export const SELECTABILITY_SET_STEP_UP_ACTION = 'service.selectability.set' as const;
export const AUTOMATION_MARK_REMOVE_STEP_UP_ACTION = 'service.automation_mark.remove' as const;

const router = Router();

// Descriptor Version shape is refused by sharedAuthorization after its route
// ceiling and before the Service point lookup; ServiceRegistry independently
// retains the int4 bound for every non-route consumer.

function ifMatchRevision(req: Request): string {
  const raw = (req.headers['if-match'] as string | undefined) ?? '';
  return raw.replace(/^"+|"+$/g, '').trim();
}

function callerIdentity(req: AuthRequest): string {
  return req.principal?.id ?? req.userId ?? 'anonymous';
}

function revisionOrUndefined(req: Request): string | undefined {
  const revision = ifMatchRevision(req);
  return revision.length > 0 ? revision : undefined;
}

/**
 * Lifecycle pin race design, slice S0 (option E0-A, owner question Q6 A):
 * publishing a knowledge source's descriptor (X14) and updating its metadata
 * (X15) are a person's acts. Either act rotates the Service revision the
 * lifecycle exporter pins, so a bearer holding `services:write` could stall
 * knowledge reads and writes. Every caller that is not a signed-in session
 * is refused here, as retire and delete of a knowledge source already are;
 * the registration act calls the registry directly and is unaffected, and
 * other Services are unchanged. A change-request path is deferred, so the
 * refusal names the signed-in dashboard. Returns true when it refused.
 */
function refuseKnowledgeSourceRecordEdit(
  req: AuthRequest,
  res: Response,
  service: { id: string },
  actId: 'X14' | 'X15',
): boolean {
  if (isLoginSessionKind(req.authMethod)) return false;
  refuseHumanAct(req, res, actId, {
    status: 403,
    code: 'BEARER_ACT_REQUIRES_SESSION',
    error: actId === 'X14'
      ? 'Publishing a knowledge source descriptor requires a signed-in dashboard session'
      : 'Updating a knowledge source record requires a signed-in dashboard session',
    targetId: service.id,
  });
  return true;
}

/**
 * PIN S2 (Q2 A): Deliberate-stop override of `409 LIFECYCLE_STATE_NOT_ACCEPTED`
 * is strictly a signed-in human dashboard session act accompanied by fresh
 * single-use step-up verification. Any bearer credential, Connector, Agent,
 * API key, or CLI handoff session is refused 403.
 */
function checkDeliberateStopGate(
  req: AuthRequest,
  res: Response,
  body: Record<string, unknown>,
  service: { id: string },
  actId?: 'X14',
): { ok: false } | { ok: true; allowDeliberateStop: boolean; stepUpToken: unknown } {
  if (
    body.allowUnacceptedLifecycleState !== undefined &&
    typeof body.allowUnacceptedLifecycleState !== 'boolean'
  ) {
    sendApiError(
      res,
      400,
      'INVALID_SERVICE_VALUE',
      'allowUnacceptedLifecycleState must be a boolean',
      undefined,
      { field: 'allowUnacceptedLifecycleState' },
    );
    return { ok: false };
  }
  if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
    sendApiError(
      res,
      400,
      'INVALID_SERVICE_VALUE',
      'stepUpToken must be a string',
      undefined,
      { field: 'stepUpToken' },
    );
    return { ok: false };
  }
  const requested = body.allowUnacceptedLifecycleState === true || body.stepUpToken !== undefined;
  if (!requested) {
    return { ok: true, allowDeliberateStop: false, stepUpToken: undefined };
  }
  if (!isLoginSessionKind(req.authMethod) || req.authMethod === 'cli_session') {
    const message = 'Overriding the lifecycle state pin requires a signed-in dashboard session with step-up verification';
    if (actId) {
      refuseHumanAct(req, res, actId, {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: message,
        targetId: service.id,
      });
    } else {
      sendApiError(res, 403, 'BEARER_ACT_REQUIRES_SESSION', message);
    }
    return { ok: false };
  }
  if (body.allowUnacceptedLifecycleState !== true) {
    sendApiError(
      res,
      400,
      'INVALID_SERVICE_VALUE',
      'stepUpToken requires allowUnacceptedLifecycleState: true',
      undefined,
      { field: 'allowUnacceptedLifecycleState' },
    );
    return { ok: false };
  }
  if (!req.principal?.id) {
    sendApiError(
      res,
      403,
      'PRINCIPAL_REQUIRED',
      'Overriding the lifecycle state pin requires a resolved session principal',
    );
    return { ok: false };
  }
  return { ok: true, allowDeliberateStop: true, stepUpToken: body.stepUpToken };
}

function checkDecisionWakeGate(
  req: AuthRequest,
  res: Response,
  body: Record<string, unknown>,
): { ok: false } | { ok: true; requested: boolean; stepUpToken: unknown } {
  if (body.decisionWakeEnabled === undefined) {
    return { ok: true, requested: false, stepUpToken: undefined };
  }
  if (!isLoginSessionKind(req.authMethod) || req.authMethod === 'cli_session') {
    sendApiError(
      res,
      403,
      'BEARER_ACT_REQUIRES_SESSION',
      'Setting decisionWakeEnabled requires a signed-in root login session with step-up verification',
    );
    return { ok: false };
  }
  if (!scopesSatisfy(req.scopes, 'root')) {
    sendApiError(res, 403, 'FORBIDDEN', 'Setting decisionWakeEnabled requires a root login session');
    return { ok: false };
  }
  if (!req.principal?.id) {
    sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'Setting decisionWakeEnabled requires a resolved session principal');
    return { ok: false };
  }
  if (typeof body.decisionWakeEnabled !== 'boolean') {
    sendApiError(res, 422, 'INVALID_SERVICE_VALUE', 'decisionWakeEnabled must be a boolean', undefined, { field: 'decisionWakeEnabled' });
    return { ok: false };
  }
  if (body.allowUnacceptedLifecycleState === true) {
    sendApiError(
      res,
      400,
      'INVALID_SERVICE_VALUE',
      'decisionWakeEnabled and allowUnacceptedLifecycleState cannot share one single-use stepUpToken',
      undefined,
      { field: 'decisionWakeEnabled' },
    );
    return { ok: false };
  }
  if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
    sendApiError(res, 400, 'INVALID_SERVICE_VALUE', 'stepUpToken must be a string', undefined, { field: 'stepUpToken' });
    return { ok: false };
  }
  return { ok: true, requested: true, stepUpToken: body.stepUpToken };
}

/**
 * Secret-safe failure telemetry (reviews f52e44db B1 + b82cb8bd B1): an
 * unexpected error logs a FIXED context string plus a bounded two-value
 * category. NOTHING exception-derived is serialized — not message, cause,
 * stack, custom properties, and not Error.name either, which is a mutable
 * instance string an adapter or attacker can load with private content.
 * The HTTP response stays the generic INTERNAL_ERROR envelope.
 */
function logServiceRouteFailure(context: string, e: unknown): string {
  return logCaughtFailure(`[Services API] ${context} failed:`, e);
}

export function sendServiceError(res: Response, e: unknown): boolean {
  const policy = lifecyclePolicyDenialEnvelope(e);
  if (policy) {
    sendApiError(res, policy.status, policy.code, policy.message, undefined, policy.details);
    return true;
  }
  if (e instanceof ApprovalError) {
    sendApiError(res, e.status, e.code, e.message);
    return true;
  }
  if (e instanceof StepUpError) {
    res.status(e.status).json({
      success: false,
      error: e.message,
      code: e.code,
      message: e.message,
      ...(e.challenge ? { stepUp: e.challenge } : {}),
    });
    return true;
  }
  if (e instanceof RequestFaultError) {
    sendApiError(res, e.status, e.code, e.message);
    return true;
  }
  if (e instanceof ServiceRegistryError) {
    const details = (e.field || e.details)
      ? { ...(e.field ? { field: e.field } : {}), ...(e.details ?? {}) }
      : undefined;
    if (e.details?.lifecycleStateDigest !== undefined) {
      const body: Record<string, unknown> = {
        success: false,
        error: e.message,
        code: e.code,
        message: e.message,
        details,
        lifecycleStateDigest: e.details.lifecycleStateDigest,
      };
      enrichBearerRefusalBody((res as any).req, e.status, body as any);
      res.status(e.status).json(body);
      return true;
    }
    sendApiError(res, e.status, e.code, e.message, undefined, details);
    return true;
  }
  if (e instanceof DescriptorError) {
    sendApiError(res, 422, e.code, e.message, undefined, { field: e.field });
    return true;
  }
  // Card 3f145fa3. A credential-policy refusal is a NAMED 4xx everywhere else
  // it is reported — `routes/principals.ts` maps it at both of its issuance
  // seams — and this route was the one place it fell through to
  // `500 INTERNAL_ERROR, 'Failed to register the service'`: a sentence that was
  // wrong twice over, because the service HAD been registered and the refusal
  // had a name (`ROOT_NOT_MINTABLE`, 422). The wizard's refusal table is an
  // ENUMERATED set on purpose, so a refusal that arrives without its code is a
  // refusal nobody can explain to the person who hit it.
  if (e instanceof CredentialPolicyError) {
    sendApiError(res, e.status, e.code, e.message);
    return true;
  }
  // A board with no credential key set cannot store the first credential of
  // a connection. That is the server's configuration, not the request, and the
  // operator can fix it: a named 503 that says how, instead of the anonymous
  // 500 whose only clue was the backend log (utils/credentialKeysRefusal).
  const keys = credentialKeysRefusal(e);
  if (keys) {
    sendApiError(res, keys.status, keys.code, keys.message);
    return true;
  }
  return false;
}

function checkQueryKeys(req: Request, res: Response, allowed: string[]): boolean {
  for (const key of Object.keys(req.query)) {
    if (!allowed.includes(key)) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown query parameter '${key}'`);
      return false;
    }
    if (Array.isArray(req.query[key])) {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', `Duplicate query parameter '${key}'`);
      return false;
    }
  }
  return true;
}

/**
 * E-11 dry-run: every mutating route accepts ?dryRun=true — the full
 * validation path runs inside a transaction that rolls back, writing
 * nothing. The response carries dryRun: true so a caller can never mistake
 * a rehearsal for the real thing.
 */
function parseDryRun(req: Request, res: Response): { ok: boolean; dryRun: boolean } {
  const raw = req.query.dryRun as string | undefined;
  if (raw === undefined) return { ok: true, dryRun: false };
  if (raw !== 'true' && raw !== 'false') {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'dryRun must be true or false');
    return { ok: false, dryRun: false };
  }
  return { ok: true, dryRun: raw === 'true' };
}

function checkBodyKeys(req: Request, res: Response, allowed: string[]): Record<string, unknown> | null {
  const body = (req.body ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field '${key}' — accepted fields are: ${allowed.join(', ')}`);
      return null;
    }
  }
  return body;
}

/**
 * GET /api/services — list registered services.
 * Filters: ?kind=service|connector, ?status=draft|published|retired,
 * ?includeRetired=true. Retired services are excluded by default.
 */
router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['kind', 'status', 'includeRetired'])) return;
    const includeRetiredRaw = req.query.includeRetired as string | undefined;
    if (includeRetiredRaw !== undefined && includeRetiredRaw !== 'true' && includeRetiredRaw !== 'false') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'includeRetired must be true or false');
      return;
    }
    const listedServices = await serviceRegistry.list({
      kind: req.query.kind as string | undefined,
      status: req.query.status as string | undefined,
      includeRetired: includeRetiredRaw === 'true',
    });
    const services = await filterAuthorizedResources(
      req as AuthRequest,
      'read',
      listedServices,
      (service) => ({ type: 'service', id: service.id }),
    );
    const connectorIds = services
      .filter((s) => s.kind === 'connector' || s.kind === 'gateway')
      .map((s) => s.id);
    if (connectorIds.length > 0) {
      try {
        const authReq = req as AuthRequest;
        const viewerAccountId = authReq.principal?.kind === 'human' && !authReq.principal.parentPrincipalId
          ? authReq.principal.id
          : (authReq.principal?.parentPrincipalId ?? authReq.principal?.id ?? null);
        const inv = await connectorDeviceBindingService.listInventory({
          viewerAccountId,
          serviceIds: connectorIds,
          includeDraft: true,
          includeRetired: includeRetiredRaw === 'true',
        });
        const byServiceId = new Map(inv.items.filter((i) => i.serviceId).map((i) => [i.serviceId!, i]));
        for (const svc of services as Array<Record<string, any>>) {
          const entry = byServiceId.get(String(svc.id));
          if (entry) {
            svc.organizationKey = entry.organizationKey;
            svc.deviceBinding = {
              bindingId: entry.bindingId,
              deviceId: entry.deviceId,
              bindingState: entry.bindingState,
              visibleDeviceLabel: entry.visibleDeviceLabel,
              displayAlias: entry.displayAlias,
              availability: entry.availability,
              reportingFreshness: entry.reportingFreshness,
              launchReadiness: entry.launchReadiness,
              launchBlockers: entry.launchBlockers,
              clientVersion: entry.clientVersion,
              enabledCapabilities: entry.enabledCapabilities,
              lastContactAt: entry.lastContactAt,
              lastReportAt: entry.lastReportAt,
              isUnboundLiveRegistration: entry.isUnboundLiveRegistration,
              isViewerOwner: entry.isViewerOwner,
            };
          }
        }
      } catch {
        // Optional enrichment: keep /services resilient in unit mocks without 246 schema.
      }
    }
    res.json({ success: true, services });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('list services', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list services', undefined, { errorId });
  }
});

/**
 * POST /api/services — register a service (services:write).
 * Registration is deliberately cheap; trust is expressed in grants (§2.9).
 * Subscription-class fields (delivery, visibility tier) are NOT accepted
 * here — they are owner-plane (§2.6.4) and have their own root-gated route.
 */
router.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const body = checkBodyKeys(req, res, ['slug', 'name', 'description', 'kind', 'runtimeMode', 'telemetryTier', 'ownerAccountId', 'issueCredential', 'descriptor', 'automationMarked', 'creationFlow', 'deviceName', 'shareOsHostname']);
    if (!body) return;
    // §7.4 (RH-P3.AZ-S5, review m11): "CONNECTOR packs return in the
    // Connector-creation response" — an authenticated SESSION registering
    // a Connector may issue its FIRST credential in the same call and
    // receive the one-time onboarding pack. Self-service is the §9.2
    // subtree rule: a non-root session's requested scopes must lie within
    // its own current effective scopes (§5.2 rule 1 — registration never
    // escalates); bearer callers keep the credential-issuance surface.
    let issueRequest: { scopes: string[]; label: string | null; transport: 'any' | 'mcp' | 'api' } | null = null;
    if (body.issueCredential !== undefined) {
      if (!isLoginSessionKind(req.authMethod) || !req.principal?.id) {
        sendApiError(res, 403, 'SESSION_ONLY', 'issueCredential at registration is a login-session act (§7.4/§9.2); bearer callers issue through POST /principals/{id}/credentials');
        return;
      }
      if (body.kind !== 'connector' && body.kind !== 'gateway') {
        sendApiError(res, 422, 'INVALID_ISSUE_REQUEST', 'issueCredential applies only to connector-kind registrations');
        return;
      }
      const spec = body.issueCredential as Record<string, unknown>;
      const scopes = Array.isArray(spec?.scopes) ? spec.scopes.map(String) : [];
      if (scopes.length === 0) {
        sendApiError(res, 422, 'INVALID_ISSUE_REQUEST', 'issueCredential.scopes must be a non-empty array');
        return;
      }
      // §5.2 rule 2 / AZ-18 — `root` is never delegable to a bearer credential —
      // is enforced ONCE, by `PrincipalService.issueCredential`, and there is no
      // second door here.
      //
      // There was one, and round-1 review (verdict `7cce6577`) was right to ask
      // for it back out. It was written when the registration and the mint still
      // committed separately, so refusing early was the only way a refused
      // connection left nothing behind. Once the two became one transaction that
      // reason evaporated: the service-layer refusal now rolls the registration
      // back, `sendServiceError` reports its named 422 unchanged, and the
      // caller cannot tell the two doors apart. What was left was a second copy
      // of a rule — the thing this codebase repeatedly finds drifting — with no
      // observable behaviour of its own. RV-A1 §2 prefers withdrawal to bounding,
      // and the acceptance suite measures the outcome, not which door produced it.
      const isRoot = Boolean(req.scopes?.includes('root'));
      if (!isRoot) {
        const held = req.scopes ?? [];
        const exceeding = scopes.filter((scope) => !held.includes(scope));
        if (exceeding.length > 0) {
          sendApiError(res, 403, 'ISSUE_EXCEEDS_SESSION', `requested credential scopes exceed the session's current effective set (§5.2 rule 1): ${exceeding.join(', ')}`);
          return;
        }
      }
      const transport = spec?.transport === undefined ? 'any' : String(spec.transport);
      if (!['any', 'mcp', 'api'].includes(transport)) {
        sendApiError(res, 422, 'INVALID_ISSUE_REQUEST', "issueCredential.transport must be 'any', 'mcp' or 'api'");
        return;
      }
      issueRequest = {
        scopes,
        label: typeof spec?.label === 'string' ? spec.label.slice(0, 128) : null,
        transport: transport as 'any' | 'mcp' | 'api',
      };
    }
    // AZ-S3 (review 87fec3e2 B2): a ROOT caller may register a Connector
    // for a NAMED owning Account (service Accounts are keyless and cannot
    // bootstrap their own first Connector); every other caller may only
    // target itself.
    if (body.ownerAccountId !== undefined) {
      if (typeof body.ownerAccountId !== 'string' || !body.ownerAccountId) {
        sendApiError(res, 400, 'INVALID_OWNER_ACCOUNT', 'ownerAccountId must be a principal UUID');
        return;
      }
      const isRoot = Boolean(req.scopes?.includes('root'));
      if (!isRoot && body.ownerAccountId !== req.principal?.id) {
        sendApiError(res, 403, 'OWNER_OUT_OF_SUBTREE', 'Only a root caller may register a Connector for another Account (§9.1)');
        return;
      }
    }
    if ((body.automationMarked !== undefined || body.creationFlow !== undefined) && (!isLoginSessionKind(req.authMethod) || !req.principal?.id)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Choosing a Connector automation mark at registration requires a signed-in login session (§2.1)');
      return;
    }
    const registration = {
      slug: body.slug,
      name: body.name,
      description: body.description,
      kind: body.kind,
      runtimeMode: body.runtimeMode,
      telemetryTier: body.telemetryTier,
      ownerAccountId: body.ownerAccountId,
      automationMarked: body.automationMarked,
      creationFlow: body.creationFlow,
      descriptor: body.descriptor,
      deviceName: body.deviceName,
      shareOsHostname: body.shareOsHostname,
    };

    let service: Awaited<ReturnType<typeof serviceRegistry.register>>;
    let onboarding: ReturnType<typeof composeOnboardingPack> | undefined;
    let connectorPrincipalId: string | null = null;
    let descriptorWarnings: DescriptorPublishWarning[] = [];

    if (issueRequest && !dry.dryRun) {
      // CARD 3f145fa3 — REGISTRATION AND ITS FIRST CREDENTIAL COMMIT
      // TOGETHER, OR NEITHER DOES.
      //
      // These were two transactions. `register` committed the registry row and
      // its paired Connector principal, and only THEN was the credential
      // issued — so every refusal from the issuance policy left behind a
      // Connector that would never hold a credential, a service principal
      // beside it, and, worst of the three, a permanently occupied
      // GLOBALLY UNIQUE slug (migration 076). The product offers no way to
      // issue a credential for an existing connection and no way to delete one
      // from the wizard, so those rows were unclearable by the first-time
      // operator who made them, and the obvious recovery — retry with the same
      // name — collided with the wreck of the previous attempt.
      //
      // The repair is not a compensating delete. A compensation is a second
      // write that can itself fail, and this failure mode is precisely "the
      // second write did not happen". One transaction makes the orphan
      // UNREPRESENTABLE instead: `register` rides the caller's client
      // (`MutationOptions.transaction`) and `issueCredential` already took one
      // (AZ-S4), so the pair is one act on one connection.
      //
      // The DENIAL LEDGER is deliberately NOT in this transaction:
      // `issueCredential` records its refusals through the pool, so a rolled
      // back attempt still leaves the durable `credential.mint | denied` row
      // §5.2 rule 8 requires. A refusal that rolls back its own audit trail
      // would be a worse defect than the one being fixed.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        service = await serviceRegistry.register(registration, callerIdentity(req), { transaction: client, onDescriptorWarnings: (w) => { descriptorWarnings = w; } });
        const paired = await client.query('SELECT principal_id FROM services WHERE id = $1', [(service as any).id]);
        connectorPrincipalId = paired.rows[0]?.principal_id ? String(paired.rows[0].principal_id) : null;
        if (!connectorPrincipalId) {
          // Now a genuine "nothing was created": the same refusal the caller
          // always got, but the rollback below makes its sentence true.
          throw new CredentialPolicyError(500, 'CONNECTOR_UNPAIRED',
            'The registered connector carries no paired principal — nothing was created');
        }
        const issued = await principalService.issueCredential({
          principalId: connectorPrincipalId,
          scopes: issueRequest.scopes,
          label: issueRequest.label,
          transport: issueRequest.transport,
          createdByPrincipalId: req.principal?.id ?? null,
        }, auditActorFromRequest(req), client);
        await client.query('COMMIT');
        // Only after COMMIT. Composing the pack earlier would hand a person a
        // credential for rows that may still roll back.
        onboarding = composeOnboardingPack({
          endpoint: boardEndpointFor(req),
          credential: {
            credentialId: issued.credentialId,
            keyId: issued.keyId,
            secretOnce: issued.fullKey,
            expiresAt: null,
            transport: issueRequest.transport,
          },
          scopes: issueRequest.scopes,
          rules: [],
        });
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    } else {
      service = await serviceRegistry.register(registration, callerIdentity(req), { dryRun: dry.dryRun, onDescriptorWarnings: (w) => { descriptorWarnings = w; } });
      if (!dry.dryRun && registration.kind === 'connector') {
        const paired = await pool.query('SELECT principal_id FROM services WHERE id = $1', [(service as any).id]);
        connectorPrincipalId = paired.rows[0]?.principal_id ? String(paired.rows[0].principal_id) : null;
      }
    }

    res.status(201).json({
      success: true,
      service,
      ...(body.creationFlow === 'token' ? { proposedAutomationMarked: true } : {}),
      ...(body.creationFlow === 'pairing' ? { proposedAutomationMarked: false } : {}),
      ...(connectorPrincipalId ? { connectorPrincipalId } : {}),
      ...(onboarding ? { onboarding } : {}),
      ...(descriptorWarnings.length > 0 ? { warnings: descriptorWarnings } : {}),
      ...(dry.dryRun ? { dryRun: true } : {}),
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('register service', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to register the service', undefined, { errorId });
  }
});

/**
 * GET /api/services/execution-choices/settings — read current executionChoicesEnforced switch (Q10a, §9, §18 row 13).
 */
router.get('/execution-choices/settings', async (_req: Request, res: Response): Promise<void> => {
  try {
    const settings = await executionChoicesSettingsService.getSettings(pool);
    res.json({
      success: true,
      executionChoicesEnforced: settings.executionChoicesEnforced,
      updatedAt: settings.updatedAt,
      updatedByPrincipalId: settings.updatedByPrincipalId,
    });
  } catch (e) {
    const errorId = logServiceRouteFailure('read execution choices settings', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read execution choices settings', undefined, { errorId });
  }
});

/**
 * GET /api/services/execution-choices/settings/preflight — administrator login-session
 * preflight listing recent `task.execution_choices.would_refuse` audit events plus open
 * Tasks, Project/Phase defaults, and published Blueprints holding non-offered `model`/`effort`
 * or `NEVER_OFFERED` drift before turning enforcement ON (E1543 Gap EC-1).
 */
router.get('/execution-choices/settings/preflight', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Reading execution choices preflight requires a signed-in login session');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!isPlatformAdminSession({ actor, authMethod: req.authMethod, scopes: req.scopes, sessionRole: req.sessionRole })) {
      sendApiError(res, 403, 'EXECUTION_CHOICES_ADMIN_SESSION_REQUIRED', 'Reading execution choices preflight requires an administrator login session');
      return;
    }
    const preflight = await executionChoicesSettingsService.preflightEnforcementSwitch(pool, actor);
    res.json({ success: true, ...preflight });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read execution choices preflight', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read execution choices switch preflight', undefined, { errorId });
  }
});

/**
 * PUT /api/services/execution-choices/settings — administrator login session + single-use
 * step-up (`service.execution_choices.enforce`, `execution-choices-settings`) to flip
 * executionChoicesEnforced ON or OFF (Q10a, §9, §18 row 13). Never MCP.
 */
router.put('/execution-choices/settings', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Changing executionChoicesEnforced requires a signed-in login session');
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!isPlatformAdminSession({ actor, authMethod: req.authMethod, scopes: req.scopes, sessionRole: req.sessionRole })) {
      sendApiError(res, 403, 'EXECUTION_CHOICES_ADMIN_SESSION_REQUIRED', 'Changing executionChoicesEnforced requires an administrator login session');
      return;
    }
    const body = checkBodyKeys(req, res, ['executionChoicesEnforced', 'stepUpToken']);
    if (!body) return;
    if (typeof body.executionChoicesEnforced !== 'boolean') {
      sendApiError(
        res,
        422,
        'INVALID_SERVICE_VALUE',
        'executionChoicesEnforced must be a boolean',
        undefined,
        { field: 'executionChoicesEnforced' },
      );
      return;
    }
    if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
      sendApiError(res, 400, 'INVALID_SERVICE_VALUE', 'stepUpToken must be a string', undefined, { field: 'stepUpToken' });
      return;
    }
    const client = await pool.connect();
    let updated;
    try {
      await client.query('BEGIN');
      updated = await executionChoicesSettingsService.setEnforcementSwitch(client, {
        enforced: body.executionChoicesEnforced,
        actorPrincipalId: req.principal.id,
        stepUpToken: body.stepUpToken,
        auditActor: auditActorFromRequest(req),
      });
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    res.json({
      success: true,
      executionChoicesEnforced: updated.executionChoicesEnforced,
      updatedAt: updated.updatedAt,
      updatedByPrincipalId: updated.updatedByPrincipalId,
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('update execution choices settings', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update execution choices settings', undefined, { errorId });
  }
});

/**
 * PUT /api/services/:id/automation-mark — set or remove Connector automation mark (§2.1, §10 row 24, E1398).
 * Login session only (never MCP, never bearer):
 *   - Setting: Connector owner login session OR administrator login session.
 *   - Removing: Connector owner login session WITH step-up (`service.automation_mark.remove`, service.id)
 *     or administrator login session; refused for non-person-owned Connectors.
 */
router.put('/:id/automation-mark', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Changing a Connector automation mark requires a signed-in login session');
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
      return;
    }
    const body = checkBodyKeys(req, res, ['automationMarked', 'stepUpToken']);
    if (!body) return;
    if (typeof body.automationMarked !== 'boolean') {
      sendApiError(res, 422, 'INVALID_SERVICE_VALUE', 'automationMarked must be a boolean', undefined, { field: 'automationMarked' });
      return;
    }
    if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
      sendApiError(res, 400, 'INVALID_SERVICE_VALUE', 'stepUpToken must be a string', undefined, { field: 'stepUpToken' });
      return;
    }
    const service = await serviceRegistry.getWithOwnerByIdOrSlug(req.params.id);
    if (service.kind !== 'connector' && service.kind !== 'gateway') {
      sendApiError(res, 422, 'INVALID_SERVICE_VALUE', 'automationMarked is only configurable for Connector or Gateway services', undefined, { field: 'automationMarked' });
      return;
    }
    const svc = await resolveConnectorService(pool, { serviceId: service.id });
    const isPersonOwned = Boolean(svc && svc.ownerRootKind === 'human' && svc.ownerRootId !== null);
    if (!isPersonOwned && body.automationMarked === false) {
      sendApiError(
        res,
        422,
        'AUTOMATION_MARK_NON_PERSON_IMMUTABLE',
        'A Connector whose owner is not a person is always treated as an Automation Connector; its automation mark cannot be removed',
        undefined,
        { field: 'automationMarked' },
      );
      return;
    }
    const callerRoot = await resolvePrincipalRoot(pool, req.principal.id);
    const isOwner = Boolean(isPersonOwned && callerRoot?.rootKind === 'human' && callerRoot.rootId === svc!.ownerRootId);
    const isAdmin = isPlatformAdminSession({
      actor: req.authorizationActor ?? actorFromRequest(req),
      authMethod: req.authMethod,
      scopes: req.scopes,
      sessionRole: req.sessionRole,
    });
    if (!isOwner && !isAdmin) {
      sendApiError(res, 403, 'SERVICE_AUTOMATION_MARK_OWNER_ONLY', 'Only the Connector owner or an administrator may change its automation mark');
      return;
    }

    const updated = await serviceRegistry.setAutomationMark(
      service.id,
      body.automationMarked,
      revisionOrUndefined(req),
      callerIdentity(req),
      {
        auditActor: auditActorFromRequest(req),
        ...(!body.automationMarked && !isAdmin && isPersonOwned ? {
          automationMarkStepUpConsume: {
            token: body.stepUpToken,
            principalId: req.principal.id,
            action: AUTOMATION_MARK_REMOVE_STEP_UP_ACTION,
            targetId: service.id.toLowerCase(),
          },
        } : {}),
      },
    );
    res.json({ success: true, service: updated });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('set automation mark', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update automation mark', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id/invoker-disclosure — what this Connector is told about
 * the person who invoked a run (Runner identity design v0.2, A-7 row 4): the
 * disclosure Group ids, the subject mode, the handle switch and the push switch.
 * Readable by the Connector itself (its own settings), its owning Account and an
 * administrator login session; anyone else gets the concealed 404. Ids only.
 */
router.get('/:id/invoker-disclosure', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    if (!req.principal?.id) {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    const view = await invokerDisclosureSettingsService.read(String(req.params.id), {
      principalId: req.principal.id,
      administrator: isPlatformAdminSession({
        actor: req.authorizationActor ?? actorFromRequest(req),
        authMethod: req.authMethod,
        scopes: req.scopes,
        sessionRole: req.sessionRole,
      }),
    });
    res.json({ success: true, invokerDisclosure: view });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read invoker disclosure', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read invoker disclosure settings', undefined, { errorId });
  }
});

/**
 * PUT /api/services/:id/invoker-disclosure — change what this Connector is told
 * about the invoker (A-7 rows 1 and 3). Login session only, never a bearer, never
 * MCP (as PUT /services/:id/selectability). Widening (a Group added, pairwise ->
 * direct, the handle on) is an administrator's act with a single-use step-up
 * bound to (service.invoker_disclosure.widen, the service id); a non-administrator
 * owner is refused and files a connector.invoker_disclosure request instead.
 * Narrowing (a Group removed, direct -> pairwise, the handle off, push off) is the
 * owner's or an administrator's, immediate. Push back on is refused until the
 * design names who decides it. Audited as service.invoker_disclosure.changed.
 */
router.put('/:id/invoker-disclosure', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isLoginSessionKind(req.authMethod)) {
      refuseHumanAct(req, res, 'X16', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: "Changing a Connector's invoker disclosure requires a signed-in login session",
        targetId: String(req.params.id),
      });
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
      return;
    }
    const body = checkBodyKeys(req, res, [...INVOKER_DISCLOSURE_FIELDS, 'stepUpToken']);
    if (!body) return;
    if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
      sendApiError(res, 400, 'INVALID_SERVICE_VALUE', 'stepUpToken must be a string', undefined, { field: 'stepUpToken' });
      return;
    }
    const settings = admissibleSettings(body);
    const out = await invokerDisclosureSettingsService.change({
      serviceId: String(req.params.id),
      caller: {
        principalId: req.principal.id,
        administrator: isPlatformAdminSession({
          actor: req.authorizationActor ?? actorFromRequest(req),
          authMethod: req.authMethod,
          scopes: req.scopes,
          sessionRole: req.sessionRole,
        }),
      },
      settings,
      stepUpToken: body.stepUpToken,
      auditActor: auditActorFromRequest(req),
    });
    res.json({ success: true, invokerDisclosure: out.view, widens: out.widens, narrows: out.narrows });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('change invoker disclosure', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to change invoker disclosure settings', undefined, { errorId });
  }
});

/**
 * GET /api/services/selectability/settings — read current enforcement flag.
 */
router.get('/selectability/settings', async (_req: Request, res: Response): Promise<void> => {
  try {
    const settings = await connectorSelectabilitySettingsService.getSettings(pool);
    res.json({
      success: true,
      connectorSelectabilityEnforced: settings.connectorSelectabilityEnforced,
      updatedAt: settings.updatedAt,
      updatedByPrincipalId: settings.updatedByPrincipalId,
    });
  } catch (e) {
    const errorId = logServiceRouteFailure('read selectability settings', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read selectability settings', undefined, { errorId });
  }
});

/**
 * GET /api/services/selectability/settings/preflight — administrator login-session
 * preflight listing post-clearing namings/defaults, ownerless open Tasks, and open
 * Tasks with empty Verifier before turning enforcement ON (SD-C3, Amendment 1).
 */
router.get('/selectability/settings/preflight', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Reading Connector selectability preflight requires a signed-in login session');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!isPlatformAdminSession({ actor, authMethod: req.authMethod, scopes: req.scopes, sessionRole: req.sessionRole })) {
      sendApiError(res, 403, 'CONNECTOR_ADMIN_SESSION_REQUIRED', 'Reading Connector selectability preflight requires an administrator login session');
      return;
    }
    const preflight = await connectorSelectabilitySettingsService.preflightEnforcementSwitch(pool);
    res.json({ success: true, ...preflight });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read selectability preflight', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read selectability switch preflight', undefined, { errorId });
  }
});

/**
 * PUT /api/services/selectability/settings — administrator login session + single-use
 * step-up (`service.selectability.enforce`, `connector-selectability-settings`) to flip
 * enforcement ON (re-validating & clearing post-clearing namings) or OFF. Never MCP.
 */
router.put('/selectability/settings', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Changing Connector selectability enforcement requires a signed-in login session');
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
      return;
    }
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (!isPlatformAdminSession({ actor, authMethod: req.authMethod, scopes: req.scopes, sessionRole: req.sessionRole })) {
      sendApiError(res, 403, 'CONNECTOR_ADMIN_SESSION_REQUIRED', 'Changing Connector selectability enforcement requires an administrator login session');
      return;
    }
    const body = checkBodyKeys(req, res, ['connectorSelectabilityEnforced', 'stepUpToken']);
    if (!body) return;
    if (typeof body.connectorSelectabilityEnforced !== 'boolean') {
      sendApiError(
        res,
        422,
        'INVALID_SERVICE_VALUE',
        'connectorSelectabilityEnforced must be a boolean',
        undefined,
        { field: 'connectorSelectabilityEnforced' },
      );
      return;
    }
    if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
      sendApiError(res, 400, 'INVALID_SERVICE_VALUE', 'stepUpToken must be a string', undefined, { field: 'stepUpToken' });
      return;
    }

    const client = await pool.connect();
    let outcome;
    try {
      await client.query('BEGIN');
      outcome = await connectorSelectabilitySettingsService.setEnforcementSwitch(client, {
        enforced: body.connectorSelectabilityEnforced,
        actorPrincipalId: req.principal.id,
        actor,
        auditActor: auditActorFromRequest(req),
        authMethod: req.authMethod,
        scopes: req.scopes,
        sessionRole: req.sessionRole,
        stepUpToken: body.stepUpToken,
      });
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw txErr;
    } finally {
      client.release();
    }

    res.json({
      success: true,
      connectorSelectabilityEnforced: outcome.settings.connectorSelectabilityEnforced,
      updatedAt: outcome.settings.updatedAt,
      updatedByPrincipalId: outcome.settings.updatedByPrincipalId,
      alreadyEnforced: outcome.alreadyEnforced,
      defaultsUpdatedToBasis: outcome.defaultsUpdatedToBasis,
      defaultsCleared: outcome.defaultsCleared,
      tasksUpdatedToBasis: outcome.tasksUpdatedToBasis,
      tasksCleared: outcome.tasksCleared,
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('update selectability settings', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update selectability settings', undefined, { errorId });
  }
});

/**
 * PUT /api/services/:id/selectability — set Connector selectability (personal / on_approval / shared).
 * Login session + single-use step-up bound to (service.selectability.set, service.id). Never MCP.
 */
router.put('/:id/selectability', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Changing Connector selectability requires a signed-in login session');
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
      return;
    }
    const body = checkBodyKeys(req, res, ['selectability', 'stepUpToken']);
    if (!body) return;
    if (typeof body.selectability !== 'string' || !(SELECTABILITY_MODES as readonly string[]).includes(body.selectability)) {
      sendApiError(res, 422, 'INVALID_SERVICE_VALUE', `selectability must be one of: ${SELECTABILITY_MODES.join(', ')}`, undefined, { field: 'selectability' });
      return;
    }
    const mode = body.selectability as SelectabilityMode;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (service.kind !== 'connector' && service.kind !== 'gateway') {
      sendApiError(res, 422, 'INVALID_SERVICE_VALUE', 'selectability is only configurable for Connector or Gateway services', undefined, { field: 'selectability' });
      return;
    }
    const svc = await resolveConnectorService(pool, { serviceId: service.id });
    const isPersonOwned = Boolean(svc && svc.ownerRootKind === 'human' && svc.ownerRootId !== null);
    const callerRoot = await resolvePrincipalRoot(pool, req.principal.id);
    const isOwner = Boolean(isPersonOwned && callerRoot?.rootKind === 'human' && callerRoot.rootId === svc!.ownerRootId);
    const isAdmin = isPlatformAdminSession({
      actor: req.authorizationActor ?? actorFromRequest(req),
      authMethod: req.authMethod,
      scopes: req.scopes,
      sessionRole: req.sessionRole,
    });
    if (mode === 'shared') {
      if (isPersonOwned && !isOwner) {
        sendApiError(res, 403, 'SERVICE_SELECTABILITY_OWNER_ONLY', 'Only the Connector owner may share a person-owned Connector');
        return;
      }
      if (!isAdmin) {
        sendApiError(res, 403, 'SERVICE_SHARE_REQUIRES_ADMIN', 'Setting selectability to shared requires administrator authority; submit a share request instead');
        return;
      }
    } else {
      if (isPersonOwned && !isOwner) {
        sendApiError(res, 403, 'SERVICE_SELECTABILITY_OWNER_ONLY', 'Only the owning Account may set this Connector selectability');
        return;
      }
      if (!isPersonOwned && !isAdmin) {
        sendApiError(res, 403, 'SERVICE_SELECTABILITY_OWNER_ONLY', 'Only an administrator may set selectability for a non-person-owned Connector');
        return;
      }
    }
    const updated = await serviceRegistry.setSelectability(
      service.id,
      mode,
      revisionOrUndefined(req),
      callerIdentity(req),
      {
        auditActor: auditActorFromRequest(req),
        selectabilityStepUpConsume: {
          token: body.stepUpToken,
          principalId: req.principal.id,
          action: SELECTABILITY_SET_STEP_UP_ACTION,
          targetId: service.id.toLowerCase(),
        },
      },
    );
    res.json({ success: true, service: updated });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('set selectability', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update selectability', undefined, { errorId });
  }
});

/**
 * POST /api/services/:id/selectability/share-request — owner requests administrator approval to mark Connector shared.
 */
router.post('/:id/selectability/share-request', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isLoginSessionKind(req.authMethod)) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Requesting Connector sharing requires a signed-in login session');
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
      return;
    }
    const body = checkBodyKeys(req, res, ['reason']);
    if (!body) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    const reasonText = typeof body.reason === 'string' && body.reason.trim().length >= 20
      ? body.reason.trim()
      : 'Owner requests administrator approval to mark this Connector shared';
    const approval = await approvalService.requestChangeOnSession(
      {
        requesterPrincipalId: req.principal.id,
        authorizationActor: req.authorizationActor ?? actorFromRequest(req),
        session: {
          isRoot: Boolean(req.scopes?.includes('root')),
          administratorOk: isPlatformAdminSession({
            actor: req.authorizationActor ?? actorFromRequest(req),
            authMethod: req.authMethod,
            scopes: req.scopes,
            sessionRole: req.sessionRole,
          }),
          authMethod: req.authMethod ?? null,
        },
        targetType: 'service.selectability_share',
        targetId: service.id,
        change: { ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}) },
        reason: reasonText,
      },
      auditActorFromRequest(req),
    );
    res.status(202).json({ success: true, approval: await approvalService.requesterView(approval) });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('request selectability share', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to submit share request', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id — one service, by UUID or slug.
 */
router.get('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const service = await serviceRegistry.getWithOwnerByIdOrSlug(req.params.id);
    res.json({ success: true, service });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read service', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the service', undefined, { errorId });
  }
});

/**
 * PATCH /api/services/:id — metadata update (services:write), revision-bound.
 * status may move draft→published (requires a descriptor version); retirement
 * has its own admin surface.
 */
router.patch('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const body = checkBodyKeys(req, res, ['name', 'description', 'status', 'telemetryTier', 'deviceName', 'shareOsHostname']);
    if (!body) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    const knowledgeSource = await serviceRegistry.isKnowledgeSource(service);
    if (knowledgeSource && refuseKnowledgeSourceRecordEdit(req, res, service, 'X15')) return;
    const updated = await serviceRegistry.update(
      service.id,
      body,
      revisionOrUndefined(req),
      callerIdentity(req),
      // Leftover L1: on a knowledge source the act leaves an audit row.
      { dryRun: dry.dryRun, ...(knowledgeSource ? { auditActor: auditActorFromRequest(req) } : {}) },
    );
    res.json({ success: true, service: updated, ...(dry.dryRun ? { dryRun: true } : {}) });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('update service', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update the service', undefined, { errorId });
  }
});

/**
 * PATCH /api/services/:id/owner-plane — subscription-class fields (§2.6.4):
 * delivery mode/endpoint/SECRET/interval, visibility tier, runtime mode. The
 * scope map routes this to the ROOT sentinel: settable through the human
 * surface or the admin credential class only, never agent-plane
 * services:write.
 *
 * C2 (ruling ccd53781 R1): this descriptor is the SINGLE SOURCE OF TRUTH for
 * where a Connector receives delivery, in which mode, and under which signing
 * secret — for BOTH the per-assignee work plane and the observation plane. A
 * subscription never carries a URL of its own. deliverySecret is write-only:
 * reads report deliveryHasSecret instead.
 */
router.patch('/:id/owner-plane', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const body = checkBodyKeys(req, res, [
      'runtimeMode', 'visibilityTier', 'deliveryMode', 'deliveryEndpoint', 'deliverySecret', 'deliverySecretEnv',
      'deliveryPollIntervalSeconds', 'decisionWakeEnabled',
      // RH-KW1 (KNOWLEDGE-DESIGN `94747de9` §4.2): the seven knowledge
      // fields join THIS seat rather than getting a route of their own.
      // The scope map already routes this path to the root sentinel, so
      // a `services:write` credential setting any of them is refused by
      // CONSTRUCTION and not by a new check — which is what acceptance
      // item 6's first clause drills. Spread from the registry's own
      // declaration so the allowlist and the act cannot drift apart.
      ...KNOWLEDGE_OWNER_PLANE_FIELDS,
      'allowUnacceptedLifecycleState',
      'stepUpToken',
    ]);
    if (!body) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    const decisionWakeGate = checkDecisionWakeGate(req, res, body);
    if (!decisionWakeGate.ok) return;
    const stopGate = decisionWakeGate.requested
      ? ({ ok: true as const, allowDeliberateStop: false as const, stepUpToken: undefined })
      : checkDeliberateStopGate(req, res, body, service);
    if (!stopGate.ok) return;
    const { allowUnacceptedLifecycleState: _allowStop, stepUpToken: _stepToken, ...ownerPlaneBody } = body;
    let preview: { lifecycleStateDigest: string | null; lifecycleStateAccepted: boolean | null } | null = null;
    const updated = await serviceRegistry.updateOwnerPlane(
      service.id,
      ownerPlaneBody,
      revisionOrUndefined(req),
      callerIdentity(req),
      {
        dryRun: dry.dryRun,
        auditActor: auditActorFromRequest(req),
        ...(stopGate.allowDeliberateStop
          ? {
              allowDeliberateStop: true,
              stepUpConsume: {
                token: stopGate.stepUpToken,
                principalId: req.principal!.id,
                action: LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION,
                targetId: service.id.toLowerCase(),
              },
            }
          : {}),
        ...(decisionWakeGate.requested
          ? {
              decisionWakeStepUpConsume: {
                token: decisionWakeGate.stepUpToken,
                principalId: req.principal!.id,
                action: DECISION_WAKE_SET_STEP_UP_ACTION,
                targetId: service.id.toLowerCase(),
              },
            }
          : {}),
        ...(dry.dryRun ? { onLifecyclePreview: (p) => { preview = p; } } : {}),
      },
    );
    const resolvedPreview = preview as { lifecycleStateDigest: string | null; lifecycleStateAccepted: boolean | null } | null;
    res.json({
      success: true,
      service: updated,
      ...(dry.dryRun
        ? {
            dryRun: true,
            lifecycleStateDigest: resolvedPreview?.lifecycleStateDigest ?? null,
            lifecycleStateAccepted: resolvedPreview?.lifecycleStateAccepted ?? null,
          }
        : {}),
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('update owner-plane fields', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update the service', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id/descriptor — the current capability descriptor.
 */
router.get('/:id/descriptor', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['connectorOnly'])) return;
    const connectorOnlyRaw = req.query.connectorOnly as string | undefined;
    if (connectorOnlyRaw !== undefined && connectorOnlyRaw !== 'true' && connectorOnlyRaw !== 'false') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'connectorOnly must be true or false');
      return;
    }
    if (connectorOnlyRaw === 'true') {
      const service = await serviceRegistry.getByIdOrSlug(req.params.id);
      if (service.kind !== 'connector') {
        sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
        return;
      }
    }
    const descriptorVersion = await serviceRegistry.getCurrentDescriptor(req.params.id);
    res.json({
      success: true,
      descriptorVersion,
      ...(descriptorVersion.warnings && descriptorVersion.warnings.length > 0
        ? { warnings: descriptorVersion.warnings }
        : {}),
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read descriptor', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the descriptor', undefined, { errorId });
  }
});

/**
 * PUT /api/services/:id/descriptor — publish a NEW immutable descriptor
 * version (services:write), revision-bound. Identical content is refused
 * (DESCRIPTOR_UNCHANGED) rather than silently bumping the version.
 */
router.put('/:id/descriptor', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const body = checkBodyKeys(req, res, ['descriptor', 'allowUnacceptedLifecycleState', 'stepUpToken']);
    if (!body) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    const knowledgeSource = await serviceRegistry.isKnowledgeSource(service);
    if (knowledgeSource && refuseKnowledgeSourceRecordEdit(req, res, service, 'X14')) return;
    const stopGate = checkDeliberateStopGate(req, res, body, service, 'X14');
    if (!stopGate.ok) return;
    let preview: { lifecycleStateDigest: string | null; lifecycleStateAccepted: boolean | null } | null = null;
    const result = await serviceRegistry.publishDescriptor(
      service.id,
      body.descriptor,
      revisionOrUndefined(req),
      callerIdentity(req),
      // Leftover L1: on a knowledge source (or deliberate-stop override) the act leaves an audit row.
      // Card e8abb985 OL-1: a Connector's publish does too (the registry writes it for every
      // Connector; the actor is the caller's), and the answer counts impact over what the
      // caller may read (design §2.4).
      {
        dryRun: dry.dryRun,
        ...((knowledgeSource || stopGate.allowDeliberateStop || service.kind === 'connector')
          ? { auditActor: auditActorFromRequest(req) }
          : {}),
        impactActor: actorFromRequest(req),
        ...(stopGate.allowDeliberateStop
          ? {
              allowDeliberateStop: true,
              stepUpConsume: {
                token: stopGate.stepUpToken,
                principalId: req.principal!.id,
                action: LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION,
                targetId: service.id.toLowerCase(),
              },
            }
          : {}),
        ...(dry.dryRun ? { onLifecyclePreview: (p) => { preview = p; } } : {}),
      },
    );
    const resolvedPreview = preview as { lifecycleStateDigest: string | null; lifecycleStateAccepted: boolean | null } | null;
    res.status(201).json({
      success: true,
      service: result.service,
      descriptorVersion: result.descriptorVersion,
      ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
      previousVersion: result.previousVersion,
      diff: result.diff,
      ...(result.impact ? { impact: result.impact } : {}),
      ...(dry.dryRun
        ? {
            dryRun: true,
            lifecycleStateDigest: resolvedPreview?.lifecycleStateDigest ?? result.lifecycleStateDigest ?? null,
            lifecycleStateAccepted: resolvedPreview?.lifecycleStateAccepted ?? result.lifecycleStateAccepted ?? null,
          }
        : {}),
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('publish descriptor', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to publish the descriptor', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id/descriptor/versions — version metadata, newest first.
 */
router.get('/:id/descriptor/versions', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, [])) return;
    const versions = await serviceRegistry.listDescriptorVersions(req.params.id);
    res.json({ success: true, versions });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('list descriptor versions', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list descriptor versions', undefined, { errorId });
  }
});

/** `connectorOnly=true` (the MCP reads) conceals a non-Connector as not found, as the descriptor reads do. */
function connectorOnlyQuery(req: Request, res: Response): { ok: true; connectorOnly: boolean } | { ok: false } {
  const raw = req.query.connectorOnly as string | undefined;
  if (raw !== undefined && raw !== 'true' && raw !== 'false') {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'connectorOnly must be true or false');
    return { ok: false };
  }
  return { ok: true, connectorOnly: raw === 'true' };
}

function optionalVersionQuery(req: Request, res: Response, name: 'from' | 'to'): { ok: true; value?: number } | { ok: false } {
  const raw = req.query[name];
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', `${name} must be a positive integer up to 2147483647`, name);
    return { ok: false };
  }
  return { ok: true, value: Number(raw) };
}

/**
 * GET /api/services/:id/descriptor/history — card e8abb985 OL-1 (design §2.1):
 * the version history and the withdrawn-option catalog, derived from the
 * immutable version rows. `status=withdrawn|offered` narrows the choices.
 */
router.get('/:id/descriptor/history', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['connectorOnly', 'status'])) return;
    const only = connectorOnlyQuery(req, res);
    if (!only.ok) return;
    const status = req.query.status as string | undefined;
    if (status !== undefined && status !== 'all' && status !== 'withdrawn' && status !== 'offered') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'status must be all, withdrawn or offered', 'status');
      return;
    }
    const history = await serviceRegistry.getOptionHistory(req.params.id);
    if (only.connectorOnly && history.kind !== 'connector') {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    const choices = status === 'withdrawn' || status === 'offered'
      ? history.choices.filter((c) => c.status === status)
      : history.choices;
    res.json({
      success: true,
      serviceId: history.serviceId,
      currentVersion: history.currentVersion,
      versions: history.versions,
      withdrawnCount: history.withdrawnCount,
      choices,
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read descriptor history', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the descriptor history', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id/descriptor/diff?from=&to= — card e8abb985 OL-1
 * (design §2.2): what `to` added, withdrew and changed against `from`.
 * Defaults: to = the current version, from = the version before it.
 */
router.get('/:id/descriptor/diff', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['connectorOnly', 'from', 'to'])) return;
    const only = connectorOnlyQuery(req, res);
    if (!only.ok) return;
    const from = optionalVersionQuery(req, res, 'from');
    if (!from.ok) return;
    const to = optionalVersionQuery(req, res, 'to');
    if (!to.ok) return;
    if (only.connectorOnly) {
      const service = await serviceRegistry.getByIdOrSlug(req.params.id);
      if (service.kind !== 'connector') {
        sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
        return;
      }
    }
    const result = await serviceRegistry.getDescriptorDiff(req.params.id, from.value, to.value);
    res.json({ success: true, ...result });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read descriptor diff', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the descriptor diff', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id/drift — card e8abb985 OL-3 (design §5): the
 * "Affected assignments" queue for ONE Connector - the groups keyed by
 * withdrawn address with counts per holder kind, or with `?group=` one
 * group's items, keyset-paged (`cursor`, `limit`). The Connector point read
 * conceals an unreadable Connector (as /descriptor does); a Service that is not
 * a Connector answers not found. Every holder is narrowed by the caller's own
 * read authority (`answerDriftQueue`, shared with GET /drift).
 */
router.get('/:id/drift', async (req: Request, res: Response): Promise<void> => {
  try {
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (service.kind !== 'connector') {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    await answerDriftQueue(req as AuthRequest, res, String(service.id).toLowerCase());
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read affected assignments', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the affected assignments', undefined, { errorId });
  }
});

/**
 * POST /api/services/:id/drift/remap[?dryRun=true] — card e8abb985 OL-4
 * (design v0.2 section 6, Amendment 1): the bulk remap of one address of this
 * Connector's affected assignments (`answerDriftRemap`, routes/driftRemap.ts).
 * The dry run writes nothing and is open to a credential (the MCP preview);
 * the apply is a login-session act with an Idempotency-Key, operation
 * `connector.drift.remap` (the middleware runs for the apply only: a dry run
 * is a read and stores no answer).
 */
const driftRemapIdempotency = idempotent('connector.drift.remap');
router.post('/:id/drift/remap', (req: Request, res: Response, next: NextFunction) => {
  if (req.query.dryRun === 'true') { next(); return; }
  void driftRemapIdempotency(req, res, next);
}, async (req: Request, res: Response): Promise<void> => {
  try {
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (service.kind !== 'connector') {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    await answerDriftRemap(req as AuthRequest, res, String(service.id).toLowerCase());
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('remap affected assignments', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to remap the affected assignments', undefined, { errorId });
  }
});

/**
 * GET /api/services/:id/descriptor/versions/:version — one version, with content.
 */
router.get('/:id/descriptor/versions/:version', async (req: Request, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['connectorOnly'])) return;
    const connectorOnlyRaw = req.query.connectorOnly as string | undefined;
    if (connectorOnlyRaw !== undefined && connectorOnlyRaw !== 'true' && connectorOnlyRaw !== 'false') {
      sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'connectorOnly must be true or false');
      return;
    }
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (connectorOnlyRaw === 'true' && service.kind !== 'connector') {
      sendApiError(res, 404, 'RESOURCE_NOT_FOUND', 'Resource not found');
      return;
    }
    const record = await serviceRegistry.getDescriptorVersion(service.id, Number(req.params.version));
    res.json({
      success: true,
      descriptorVersion: record,
      ...(record.warnings && record.warnings.length > 0 ? { warnings: record.warnings } : {}),
    });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('read descriptor version', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the descriptor version', undefined, { errorId });
  }
});

/**
 * POST /api/services/:id/retire — retire the whole service (services:admin).
 * Irreversible (§4.4): stops new consumers; the record and its versions stay.
 */
router.post('/:id/retire', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const body = checkBodyKeys(req, res, []);
    if (!body) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (isBearerCredentialKind(req.authMethod)) {
      const expectedRevision = revisionOrUndefined(req) ?? service.revision;
      if (await serviceRegistry.isKnowledgeSource(service)) {
        refuseHumanAct(req, res, 'X8', {
          status: 403,
          code: 'BEARER_ACT_REQUIRES_SESSION',
          error: 'Retiring a knowledge source requires a browser session or a knowledge.source_retire change request',
          targetId: service.id,
          targetType: 'knowledge.source_retire',
          change: { operation: 'retire', expectedRevision },
        });
        return;
      }
      if (service.kind === 'connector') {
        refuseHumanAct(req, res, 'A-20', {
          status: 403,
          code: 'BEARER_ACT_REQUIRES_SESSION',
          error: 'Retiring a connector service requires a browser session or a service.lifecycle change request',
          targetId: service.id,
          targetType: 'service.lifecycle',
          change: { operation: 'retire', expectedRevision },
        });
        return;
      }
    }
    const retired = await serviceRegistry.retireService(
      service.id,
      revisionOrUndefined(req),
      callerIdentity(req),
      { dryRun: dry.dryRun },
      (req.principal?.id || req.authMethod) ? auditActorFromRequest(req) : undefined,
    );
    res.json({ success: true, service: retired, ...(dry.dryRun ? { dryRun: true } : {}) });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('retire service', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to retire the service', undefined, { errorId });
  }
});

/**
 * POST /api/services/:id/descriptor/versions/:version/retire — retire ONE
 * descriptor version (services:admin; RH-DESIGN.5 R5 staged retirement).
 * Existing pins keep resolving; profile paths refuse retired pins (RH-P2.2).
 */
router.post('/:id/descriptor/versions/:version/retire', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const body = checkBodyKeys(req, res, []);
    if (!body) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (isBearerCredentialKind(req.authMethod) && await serviceRegistry.isKnowledgeSource(service)) {
      refuseHumanAct(req, res, 'X9', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Retiring a knowledge source descriptor version requires a browser session or a knowledge.source_retire change request',
        targetId: service.id,
        targetType: 'knowledge.source_retire',
        change: {
          operation: 'descriptor_retire',
          version: Number(req.params.version),
          expectedRevision: service.revision,
        },
      });
      return;
    }
    const version = await serviceRegistry.retireDescriptorVersion(
      service.id,
      Number(req.params.version),
      callerIdentity(req),
      { dryRun: dry.dryRun },
      (req.principal?.id || req.authMethod) ? auditActorFromRequest(req) : undefined,
    );
    res.json({ success: true, version, ...(dry.dryRun ? { dryRun: true } : {}) });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('retire descriptor version', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to retire the descriptor version', undefined, { errorId });
  }
});

/**
 * DELETE /api/services/:id — hard removal (services:admin). Restricted and
 * never the routine path (§4.4); retire is the ordinary end of life.
 */
router.delete('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!checkQueryKeys(req, res, ['dryRun'])) return;
    const dry = parseDryRun(req, res);
    if (!dry.ok) return;
    const service = await serviceRegistry.getByIdOrSlug(req.params.id);
    if (isBearerCredentialKind(req.authMethod)) {
      if (await serviceRegistry.isKnowledgeSource(service)) {
        refuseHumanAct(req, res, 'X10', {
          status: 403,
          code: 'BEARER_ACT_REQUIRES_SESSION',
          error: 'Deleting a knowledge source requires a browser session or a knowledge.source_retire change request',
          targetId: service.id,
          targetType: 'knowledge.source_retire',
          change: { operation: 'delete', expectedRevision: service.revision },
        });
        return;
      }
      if (service.kind === 'connector') {
        refuseHumanAct(req, res, 'A-19', {
          status: 403,
          code: 'BEARER_ACT_REQUIRES_SESSION',
          error: 'Deleting a connector service requires a browser session or a service.lifecycle change request',
          targetId: service.id,
          targetType: 'service.lifecycle',
          change: { operation: 'delete', expectedRevision: service.revision },
        });
        return;
      }
    }
    await serviceRegistry.delete(
      service.id,
      { dryRun: dry.dryRun },
      (req.principal?.id || req.authMethod)
        ? auditActorFromRequest(req)
        : undefined,
    );
    res.json({ success: true, message: dry.dryRun ? 'Dry run — nothing deleted' : 'Service deleted', ...(dry.dryRun ? { dryRun: true } : {}) });
  } catch (e) {
    if (sendServiceError(res, e)) return;
    const errorId = logServiceRouteFailure('delete service', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to delete the service', undefined, { errorId });
  }
});

export default router;
