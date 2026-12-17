/**
 * /connectors — what the local RelayHall connector reads and reports,
 * plus server-side Connector pairing reservations and public exchange door
 * (universal harness connector design v1.5, E462 S3; Connector lifecycle
 * design E1324 §3.2, §4, §7.1, §13, E1306, E1307, slices LC-L2a, LC-L3, LC-L5).
 *
 * Public door (mounted before authMiddleware in server.ts):
 *   POST /connectors/pairing/exchange           public, 5/min/IP + global ceiling, Cache-Control: no-store
 *
 * Authenticated routes (mounted via PROTECTED_ROUTE_REGISTRATIONS):
 *   GET  /connectors/trust-policy               narrow-only override (services:read)
 *   GET  /connectors/client/status              client distribution status (services:read)
 *   GET  /connectors/setup                      descriptor & policy defaults for §4 setup (services:read)
 *   POST /connectors/client-state               advisory §7.1 component report (telemetry:write)
 *   GET  /connectors/:id/client-state           owner/admin read of reported component state (services:read)
 *   GET  /connectors/pairing/policy             session read of pairing policy (confirmNewDevice, codeTtlMinutes)
 *   PUT  /connectors/pairing/policy             admin session + step-up update of pairing policy
 *   POST /connectors/:id/pairing                stored login session reserves a 12-char pairing code (Cache-Control: no-store)
 *   GET  /connectors/:id/pairing                stored login session lists reservations/device status (never returns code)
 *   POST /connectors/:id/pairing/:reservationId/approve  stored login session approves claiming device
 *   POST /connectors/:id/pairing/:reservationId/deny     stored login session denies/cancels reservation
 *   DELETE /connectors/:id/pairing/:reservationId        stored login session cancels a reservation
 *   DELETE /connectors/:id/pairing                       stored login session cancels all open reservations
 */
import { Router, Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { connectorTrustPolicyResponse } from '../services/ConnectorTrustPolicy';
import { connectorClientDistributionService } from '../services/ConnectorClientDistributionService';
import { connectorClientStateService } from '../services/ConnectorClientStateService';
import { RequestFaultError } from '../utils/httpErrors';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { WindowCounter } from './cliHandoffs';
import { loginClientKey } from '../middleware/loginRateLimit';
import {
  CONNECTOR_PAIRING_POLICY_ACT,
  ConnectorPairingError,
  connectorPairingService,
  uniformPairingRefusal,
} from '../services/ConnectorPairingService';
import { auditActorFromRequest } from '../utils/auditActor';
import {
  administratorSessionOf,
  isLoginSessionKind,
  isStoredLoginSessionKind,
  type AdministratorAct,
} from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { stepUpChallengeBody, stepUpChallengeFor, StepUpError } from '../services/StepUpService';
import { CredentialPolicyError } from '../services/PrincipalService';
import { pathUuidParam } from '../middleware/validate';
import { pool } from '../db/connection';
import { serviceRegistry, ServiceRegistryError } from '../services/ServiceRegistry';
import {
  connectorDeviceBindingService,
  ConnectorDeviceBindingError,
} from '../services/ConnectorDeviceBindingService';
import {
  connectorHealthNoticeService,
  ConnectorHealthNoticeError,
} from '../services/ConnectorHealthNoticeService';
import { actorFromRequest, filterAuthorizedResources } from '../middleware/sharedAuthorization';
import type { PoolClient } from 'pg';
import { sessionIdleMs } from '../services/LoginSessionService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PAIRING_POLICY_ADMIN_ACT: AdministratorAct = {
  description: 'Changing Connector pairing policy',
  requiresSession: 'PAIRING_POLICY_REQUIRES_SESSION',
  requiresAdministrator: 'PAIRING_POLICY_REQUIRES_ADMINISTRATOR',
};

const exchangeBySource = new WindowCounter(5, 60_000);
const exchangeGlobal = new WindowCounter(120, 60_000);

/** Test seam: reset pairing rate-limit windows between test cases. */
export function resetConnectorPairingThrottles(): void {
  exchangeBySource.reset();
  exchangeGlobal.reset();
}

function sendPairingError(res: Response, err: unknown): boolean {
  if (err instanceof ConnectorPairingError) {
    res.status(err.status).json({
      success: false,
      error: err.status === 403 ? 'Pairing refused' : 'Error',
      code: err.code,
      message: err.message,
      ...err.extra,
    });
    return true;
  }
  if (err instanceof StepUpError) {
    res.status(err.status).json({
      success: false,
      error: 'Step-up required',
      code: err.code,
      message: err.message,
      ...stepUpChallengeBody(err),
    });
    return true;
  }
  if (err instanceof CredentialPolicyError) {
    res.status(err.status).json({
      success: false,
      error: 'Policy refused',
      code: err.code,
      message: err.message,
    });
    return true;
  }
  return false;
}

function requireOwnerStoredSession(req: AuthRequest, res: Response): { sessionId: string; accountId: string } | null {
  if (
    !isStoredLoginSessionKind(req.authMethod)
    || !req.sessionId
    || !req.principal?.id
    || req.principal.kind !== 'human'
    || req.principal.parentPrincipalId
  ) {
    sendApiError(
      res,
      403,
      'OWNER_SESSION_REQUIRED',
      'A current stored login session of the owning human Account is required for Connector pairing',
    );
    return null;
  }
  return { sessionId: req.sessionId, accountId: req.principal.id };
}

/** Public unauthenticated pairing exchange door (mounted before authMiddleware). */
export const connectorsPublicExchangeHandler = async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const source = loginClientKey(req);
    const perIpWait = exchangeBySource.hit(source);
    if (perIpWait > 0) {
      res.setHeader('Retry-After', String(perIpWait));
      res.status(429).json({
        success: false,
        error: 'Too Many Requests',
        code: 'PAIRING_THROTTLED',
        message: `Too many pairing attempts. Retry in ${perIpWait}s.`,
      });
      return;
    }
    const globalWait = exchangeGlobal.hit('global');
    if (globalWait > 0) {
      res.setHeader('Retry-After', String(globalWait));
      res.status(429).json({
        success: false,
        error: 'Too Many Requests',
        code: 'PAIRING_THROTTLED',
        message: `Pairing service is busy. Retry in ${globalWait}s.`,
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
    const device = body.device && typeof body.device === 'object' && !Array.isArray(body.device)
      ? (body.device as Record<string, unknown>)
      : {};

    const result = await connectorPairingService.exchangeCode({
      code: body.code,
      claimSecret: body.claimSecret,
      deviceName: body.deviceName ?? device.name,
      deviceOs: body.deviceOs ?? device.os,
      clientVersion: body.clientVersion ?? device.version,
    });

    if (result.status === 'confirmation_required') {
      res.status(202).json({
        success: true,
        ...result,
      });
      return;
    }

    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing exchange failed', err);
    const refusal = uniformPairingRefusal();
    res.status(refusal.status).json({
      success: false,
      error: 'Pairing refused',
      code: refusal.code,
      message: refusal.message,
      errorId,
    });
  }
};

export const connectorsPublicRouter = Router();
connectorsPublicRouter.post('/pairing/exchange', connectorsPublicExchangeHandler);

const router = Router();
router.param('id', pathUuidParam('INVALID_CONNECTOR_ID', 'connector'));
router.param('reservationId', pathUuidParam('INVALID_RESERVATION_ID', 'pairing reservation'));

router.get('/trust-policy', (_req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(connectorTrustPolicyResponse());
  } catch (err) {
    const errorId = logCaughtFailure('[Connectors] trust policy read failed', err);
    res.status(503).json({ code: 'TRUST_POLICY_UNAVAILABLE', errorId });
  }
});

router.get('/client/status', (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const platform = typeof req.query.platform === 'string' && req.query.platform.trim()
      ? req.query.platform
      : undefined;
    res.json(connectorClientDistributionService.getStatus(platform));
  } catch (err) {
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Connectors] client status read failed', err);
    sendApiError(res, 503, 'CLIENT_STATUS_UNAVAILABLE', 'Connector client status is unavailable', undefined, { errorId });
  }
});

router.get('/pairing/policy', async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isLoginSessionKind(req.authMethod) || !req.principal?.id) {
    sendApiError(res, 403, 'PAIRING_POLICY_REQUIRES_SESSION', 'A login session is required to read pairing policy');
    return;
  }
  try {
    const policy = await connectorPairingService.readSettings();
    res.json({ success: true, policy });
  } catch (err) {
    const errorId = logCaughtFailure('[Connectors] pairing policy read failed', err);
    sendApiError(res, 500, 'PAIRING_POLICY_READ_FAILED', 'Pairing policy read failed', undefined, { errorId });
  }
});

router.put('/pairing/policy', async (req: AuthRequest, res: Response): Promise<void> => {
  const standing = administratorSessionOf(
    {
      authMethod: req.authMethod,
      handle: req.userId,
      principalRole: req.principal?.role ?? null,
      sessionRole: req.sessionRole ?? null,
    },
    resolveActorRole,
    PAIRING_POLICY_ADMIN_ACT,
  );
  if (!standing.ok) {
    if (standing.code === PAIRING_POLICY_ADMIN_ACT.requiresSession && !req.principal?.id) {
      sendApiError(res, 403, standing.code, standing.message);
      return;
    }
    sendApiError(res, standing.status, standing.code, standing.message);
    return;
  }
  if (!req.principal?.id) {
    sendApiError(res, 403, PAIRING_POLICY_ADMIN_ACT.requiresSession, 'An administrator login session is required');
    return;
  }
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
  const unknownFields = Object.keys(body).filter((k) => !['confirmNewDevice', 'codeTtlMinutes', 'stepUpToken'].includes(k));
  if (unknownFields.length > 0) {
    sendApiError(res, 422, 'INVALID_PAIRING_POLICY', `Unknown field(s): ${unknownFields.join(', ')}`);
    return;
  }
  try {
    if (typeof body.stepUpToken !== 'string' || !body.stepUpToken) {
      const challenge = await stepUpChallengeFor(req.principal.id, CONNECTOR_PAIRING_POLICY_ACT, 'singleton');
      res.status(403).json({
        success: false,
        error: 'Step-up required',
        code: 'STEP_UP_REQUIRED',
        message: 'Changing Connector pairing policy requires a single-use step-up confirmation',
        stepUp: challenge,
      });
      return;
    }
    const policy = await connectorPairingService.updateSettings({
      principalId: req.principal.id,
      authMethod: req.authMethod,
      stepUpToken: body.stepUpToken,
      confirmNewDevice: body.confirmNewDevice,
      codeTtlMinutes: body.codeTtlMinutes,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, policy });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing policy update failed', err);
    sendApiError(res, 500, 'PAIRING_POLICY_UPDATE_FAILED', 'Pairing policy update failed', undefined, { errorId });
  }
});

router.post('/:id/pairing', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
  const unknown = Object.keys(body).filter((k) => !['scopes', 'transport', 'label', 'tokenTtlSeconds', 'automationMarked'].includes(k));
  if (unknown.length > 0) {
    sendApiError(res, 422, 'INVALID_PAIRING_REQUEST', `Unknown field(s): ${unknown.join(', ')}`);
    return;
  }
  if (body.automationMarked !== undefined && typeof body.automationMarked !== 'boolean') {
    sendApiError(res, 422, 'INVALID_PAIRING_REQUEST', 'automationMarked must be a boolean');
    return;
  }
  // Card ad038133 round 2 (B1): the Automation mark is part of THIS pairing
  // act, so it takes the pairing route's own ownership rule and nothing
  // looser. It runs inside the reservation transaction, after
  // lockOwnedConnector has proved the caller's Account owns the Connector
  // (another Account is answered 404 CONNECTOR_NOT_FOUND, as for every
  // pairing route) and after every pairing refusal: a refused pairing writes
  // no mark. An administrator who does not own the Connector cannot pair it
  // here, so the administrator path stays PUT /services/:id/automation-mark.
  const automationMarked = body.automationMarked as boolean | undefined;
  const withinOwnedConnector = automationMarked === undefined
    ? undefined
    : async (client: PoolClient, owned: { connectorId: string }): Promise<void> => {
      const svcLookup = await client.query(
        `SELECT id::text AS id FROM services WHERE principal_id = $1::uuid AND kind IN ('connector', 'gateway') LIMIT 1`,
        [owned.connectorId],
      );
      const targetSvcId = svcLookup.rows[0]?.id ? String(svcLookup.rows[0].id) : null;
      if (!targetSvcId) return;
      try {
        if (automationMarked) {
          await serviceRegistry.setAutomationMark(targetSvcId, true, undefined, caller.accountId, {
            auditActor: auditActorFromRequest(req),
            transaction: client,
          });
          return;
        }
        const currentSvc = await serviceRegistry.getWithOwnerByIdOrSlug(targetSvcId, client);
        if (currentSvc.automationMarked) {
          throw new ConnectorPairingError(422, 'AUTOMATION_MARK_STEP_UP_REQUIRED', 'Use PUT /services/:id/automation-mark with step-up to remove an existing automation mark');
        }
      } catch (e) {
        if (e instanceof ServiceRegistryError) throw new ConnectorPairingError(e.status, e.code, e.message);
        throw e;
      }
    };
  try {
    const scopes = Array.isArray(body.scopes) ? body.scopes.map(String) : [];
    const transport = body.transport === undefined ? 'any' : (String(body.transport) as 'any' | 'mcp' | 'api');
    const reservation = await connectorPairingService.createReservation({
      sessionId: caller.sessionId,
      accountPrincipalId: caller.accountId,
      connectorId: req.params.id,
      scopes,
      transport,
      label: typeof body.label === 'string' ? body.label : null,
      tokenTtlSeconds: body.tokenTtlSeconds !== undefined && body.tokenTtlSeconds !== null
        ? Number(body.tokenTtlSeconds)
        : null,
      actor: auditActorFromRequest(req),
      ...(withinOwnedConnector ? { withinOwnedConnector } : {}),
    });
    res.status(201).json({
      success: true,
      reservation: {
        id: reservation.id,
        connectorPrincipalId: reservation.connectorPrincipalId,
        pairingCode: reservation.code,
        scopes: reservation.scopes,
        transport: reservation.transport,
        ttlMinutes: reservation.ttlMinutes,
        expiresAt: reservation.expiresAt,
        confirmNewDevice: reservation.confirmNewDevice,
        proposedAutomationMarked: false,
      },
    });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing reservation failed', err);
    sendApiError(res, 500, 'PAIRING_RESERVATION_FAILED', 'Pairing reservation failed', undefined, { errorId });
  }
});

async function assertOwnerSessionAlive(
  caller: { sessionId: string; accountId: string },
  res: Response,
): Promise<boolean> {
  const sess = await pool.query(
    `SELECT id FROM auth_sessions WHERE id = $1 AND principal_id = $2
      AND revoked_at IS NULL AND expires_at > clock_timestamp()
      AND last_seen_at > clock_timestamp() - ($3::double precision * interval '1 millisecond')`,
    [caller.sessionId, caller.accountId, sessionIdleMs()],
  );
  if (sess.rows.length !== 1) {
    sendApiError(res, 403, 'OWNER_SESSION_REQUIRED', 'A current stored login session is required');
    return false;
  }
  return true;
}

router.get('/:id/pairing', async (req: AuthRequest, res: Response): Promise<void> => {
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  try {
    if (!(await assertOwnerSessionAlive(caller, res))) return;
    const data = await connectorPairingService.listReservations(caller.accountId, req.params.id);
    res.json({ success: true, ...data });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing status read failed', err);
    sendApiError(res, 500, 'PAIRING_STATUS_READ_FAILED', 'Pairing status read failed', undefined, { errorId });
  }
});

router.get('/:id/pairing/:reservationId', async (req: AuthRequest, res: Response): Promise<void> => {
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  try {
    if (!(await assertOwnerSessionAlive(caller, res))) return;
    const data = await connectorPairingService.getReservation(caller.accountId, req.params.id, req.params.reservationId);
    res.json({ success: true, ...data });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing reservation read failed', err);
    sendApiError(res, 500, 'PAIRING_STATUS_READ_FAILED', 'Pairing status read failed', undefined, { errorId });
  }
});

router.post('/:id/pairing/:reservationId/approve', async (req: AuthRequest, res: Response): Promise<void> => {
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  try {
    const approved = await connectorPairingService.approveReservation({
      sessionId: caller.sessionId,
      accountPrincipalId: caller.accountId,
      connectorId: req.params.id,
      reservationId: req.params.reservationId,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, reservation: approved });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing approve failed', err);
    sendApiError(res, 500, 'PAIRING_APPROVE_FAILED', 'Pairing approval failed', undefined, { errorId });
  }
});

router.post('/:id/pairing/:reservationId/deny', async (req: AuthRequest, res: Response): Promise<void> => {
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  try {
    const result = await connectorPairingService.cancelReservation({
      accountPrincipalId: caller.accountId,
      connectorId: req.params.id,
      reservationId: req.params.reservationId,
      reason: 'user_denied',
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing deny failed', err);
    sendApiError(res, 500, 'PAIRING_CANCEL_FAILED', 'Pairing cancellation failed', undefined, { errorId });
  }
});

router.delete('/:id/pairing/:reservationId', async (req: AuthRequest, res: Response): Promise<void> => {
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  try {
    const result = await connectorPairingService.cancelReservation({
      accountPrincipalId: caller.accountId,
      connectorId: req.params.id,
      reservationId: req.params.reservationId,
      reason: 'user_cancelled',
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing delete failed', err);
    sendApiError(res, 500, 'PAIRING_CANCEL_FAILED', 'Pairing cancellation failed', undefined, { errorId });
  }
});

router.delete('/:id/pairing', async (req: AuthRequest, res: Response): Promise<void> => {
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  try {
    const result = await connectorPairingService.cancelReservation({
      accountPrincipalId: caller.accountId,
      connectorId: req.params.id,
      reason: 'user_cancelled_all',
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendPairingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] pairing clear failed', err);
    sendApiError(res, 500, 'PAIRING_CANCEL_FAILED', 'Pairing cancellation failed', undefined, { errorId });
  }
});

router.get('/setup', async (req: AuthRequest, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.principal) {
      sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
      return;
    }
    const setup = await connectorClientStateService.getSetupForConnector(req.principal);
    res.json({ success: true, ...setup });
  } catch (err) {
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Connectors] setup read failed', err);
    sendApiError(res, 503, 'CONNECTOR_SETUP_UNAVAILABLE', 'Connector setup config is unavailable', undefined, { errorId });
  }
});

function sendDeviceBindingError(res: Response, err: unknown): boolean {
  if (err instanceof ConnectorDeviceBindingError) {
    sendApiError(res, err.status, err.code, err.message, undefined, err.field ? { field: err.field } : undefined);
    return true;
  }
  return false;
}

function sendHealthNoticeError(res: Response, err: unknown): boolean {
  if (err instanceof ConnectorHealthNoticeError) {
    sendApiError(res, err.status, err.code, err.message, undefined, err.field ? { field: err.field } : undefined);
    return true;
  }
  return false;
}

function viewerHumanAccountId(req: AuthRequest): string | null {
  if (!req.principal?.id) return null;
  if (req.principal.kind === 'human' && !req.principal.parentPrincipalId) return req.principal.id;
  return req.principal.parentPrincipalId ?? req.principal.id;
}

function requireHumanNoticeActor(req: AuthRequest, res: Response): string | null {
  if (!req.principal?.id || req.principal.kind !== 'human' || req.principal.parentPrincipalId) {
    sendApiError(
      res,
      403,
      'HUMAN_SESSION_REQUIRED',
      'Updating connector health notice dismissals requires a human Account session',
    );
    return null;
  }
  return req.principal.id;
}

/**
 * GET /connectors/health-notices/dismissals — List persisted health-notice
 * acknowledgements/category ignores for the authenticated viewer.
 */
router.get('/health-notices/dismissals', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'private, no-store');
  const viewerAccountId = viewerHumanAccountId(req);
  if (!viewerAccountId) {
    sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
    return;
  }
  try {
    const dismissals = await connectorHealthNoticeService.listDismissals(viewerAccountId);
    res.json({ success: true, dismissals });
  } catch (err: any) {
    if (err?.code === '42P01') {
      res.json({ success: true, dismissals: [] });
      return;
    }
    if (sendHealthNoticeError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] health notice dismissals read failed', err);
    sendApiError(res, 500, 'HEALTH_DISMISSALS_READ_FAILED', 'Failed to read connector health notice dismissals', undefined, { errorId });
  }
});

/**
 * PUT /connectors/health-notices/dismissals — Persist an acknowledgement or
 * category ignore for a connector health notice across reloads/browsers.
 */
router.put('/health-notices/dismissals', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  const viewerId = requireHumanNoticeActor(req, res);
  if (!viewerId) return;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
  try {
    const dismissal = await connectorHealthNoticeService.upsertDismissal({
      viewerPrincipalId: viewerId,
      connectorPrincipalId: body.connectorPrincipalId,
      category: body.category,
      mode: body.mode,
      signature: body.signature,
      connectorName: body.connectorName,
      headline: body.headline,
    });
    res.json({ success: true, dismissal });
  } catch (err) {
    if (sendHealthNoticeError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] health notice dismissal write failed', err);
    sendApiError(res, 500, 'HEALTH_DISMISSALS_WRITE_FAILED', 'Failed to save connector health notice dismissal', undefined, { errorId });
  }
});

/**
 * DELETE /connectors/health-notices/dismissals/:connectorPrincipalId/:category —
 * Restore a previously acknowledged or ignored connector health notice.
 */
router.delete('/health-notices/dismissals/:connectorPrincipalId/:category', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  const viewerId = requireHumanNoticeActor(req, res);
  if (!viewerId) return;
  try {
    const deleted = await connectorHealthNoticeService.deleteDismissal(
      viewerId,
      req.params.connectorPrincipalId,
      req.params.category,
    );
    res.json({ success: true, deleted });
  } catch (err) {
    if (sendHealthNoticeError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] health notice dismissal delete failed', err);
    sendApiError(res, 500, 'HEALTH_DISMISSALS_DELETE_FAILED', 'Failed to restore connector health notice', undefined, { errorId });
  }
});

/**
 * GET /connectors/device-inventory — Per-account, per-organization inventory of
 * registered connectors (published + draft), verified device bindings,
 * separated reporting freshness vs launch readiness, and unbound live
 * registrations for explicit reconciliation. Personal identifiers are strictly
 * suppressed for any different viewer.
 */
router.get('/device-inventory', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.principal?.id) {
    sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
    return;
  }
  try {
    const scope = typeof req.query.scope === 'string' ? req.query.scope : 'own';
    const organizationKey = typeof req.query.organizationKey === 'string' ? req.query.organizationKey : undefined;
    const includeDraft = req.query.includeDraft !== 'false';
    const includeRetired = req.query.includeRetired === 'true';
    const viewerAccountId = viewerHumanAccountId(req);

    if (scope === 'registry') {
      const listedServices = await serviceRegistry.list({
        kind: 'connector',
        includeRetired,
      });
      const authorizedServices = await filterAuthorizedResources(
        req,
        'read',
        listedServices,
        (svc) => ({ type: 'service', id: svc.id }),
      );
      const result = await connectorDeviceBindingService.listInventory({
        viewerAccountId,
        serviceIds: authorizedServices.map((s) => s.id),
        organizationKey,
        includeDraft,
        includeRetired,
      });
      res.json({ success: true, ...result });
      return;
    }

    const requestedAccountId = typeof req.query.accountId === 'string' ? req.query.accountId : undefined;
    const actor = req.authorizationActor ?? actorFromRequest(req);
    const isPrivileged = Boolean(actor.scopes?.includes('root')) || req.principal.role === 'admin' || req.principal.role === 'operator' || req.principal.role === 'orchestrator';
    const targetAccountId = requestedAccountId && isPrivileged ? requestedAccountId : (viewerAccountId ?? req.principal.id);

    const result = await connectorDeviceBindingService.listInventory({
      viewerAccountId,
      accountId: targetAccountId,
      organizationKey,
      includeDraft,
      includeRetired,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (sendDeviceBindingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] device inventory read failed', err);
    sendApiError(res, 500, 'DEVICE_INVENTORY_FAILED', 'Failed to read connector device inventory', undefined, { errorId });
  }
});

/**
 * POST /connectors/device-bindings/contact — Authenticated device heartbeat,
 * reinstall, or telemetry report. Detects conflicts and unconfirmed reinstalls
 * without ever auto-confirming or guessing by label.
 */
router.post('/device-bindings/contact', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  if (!req.principal?.id) {
    sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
    return;
  }
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
  const targetPrincipalId = req.principal.kind === 'service'
    ? req.principal.id
    : (typeof body.connectorPrincipalId === 'string' ? body.connectorPrincipalId.trim() : '');
  if (!targetPrincipalId || !UUID_RE.test(targetPrincipalId)) {
    sendApiError(res, 400, 'INVALID_CONNECTOR_ID', 'connectorPrincipalId must be a valid UUID');
    return;
  }

  let isServiceCaller = true;
  if (req.principal.kind !== 'service') {
    isServiceCaller = false;
    const caller = requireOwnerStoredSession(req, res);
    if (!caller) return;
    if (!(await assertOwnerSessionAlive(caller, res))) return;
    const owned = await connectorDeviceBindingService.listInventory({
      viewerAccountId: caller.accountId,
      accountId: caller.accountId,
      connectorPrincipalId: targetPrincipalId,
      includeDraft: true,
      includeRetired: true,
    });
    if (owned.items.length === 0) {
      sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
      return;
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await connectorDeviceBindingService.recordDeviceContact(client, {
      connectorPrincipalId: targetPrincipalId,
      deviceFingerprintSha256: body.deviceFingerprintSha256,
      devicePublicKeySha256: body.devicePublicKeySha256,
      installEpoch: typeof body.installEpoch === 'number' ? body.installEpoch : undefined,
      clientVersion: typeof body.clientVersion === 'string' ? body.clientVersion : null,
      platform: body.platform,
      enabledCapabilities: body.enabledCapabilities,
      adapterQualification: body.adapterQualification,
      allowBindingMetadataUpdate: isServiceCaller,
      availability: body.availability === 'offline' ? 'offline' : 'online',
      signalKind: body.signalKind === 'telemetry_only' ? 'telemetry_only' : 'heartbeat',
    });
    await client.query('COMMIT');
    res.status(result.accepted ? 200 : 409).json({ success: result.accepted, ...result });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (sendDeviceBindingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] device contact update failed', err);
    sendApiError(res, 500, 'DEVICE_CONTACT_FAILED', 'Failed to record device contact', undefined, { errorId });
  } finally {
    client.release();
  }
});

router.get('/:id/device-binding', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.principal?.id) {
    sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
    return;
  }
  try {
    const viewerAccountId = viewerHumanAccountId(req);
    const inv = await connectorDeviceBindingService.listInventory({
      viewerAccountId,
      connectorPrincipalId: req.params.id,
      includeDraft: true,
      includeRetired: true,
    });
    const entry = inv.items[0];
    if (!entry) {
      sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
      return;
    }
    if (!entry.isViewerOwner && entry.serviceId) {
      const svc = await serviceRegistry.getByIdOrSlug(entry.serviceId);
      const allowed = await filterAuthorizedResources(req, 'read', [svc], (s) => ({ type: 'service', id: s.id }));
      if (allowed.length === 0) {
        sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
        return;
      }
    } else if (!entry.isViewerOwner && !entry.serviceId) {
      sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
      return;
    }
    const receipts = await connectorDeviceBindingService.listReceipts(entry.connectorPrincipalId, viewerAccountId, 20);
    res.json({ success: true, binding: entry, receipts });
  } catch (err) {
    if (sendDeviceBindingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] device binding read failed', err);
    sendApiError(res, 500, 'DEVICE_BINDING_READ_FAILED', 'Failed to read connector device binding', undefined, { errorId });
  }
});

router.get('/:id/device-receipts', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.principal?.id) {
    sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
    return;
  }
  try {
    const viewerAccountId = viewerHumanAccountId(req);
    const inv = await connectorDeviceBindingService.listInventory({
      viewerAccountId,
      connectorPrincipalId: req.params.id,
      includeDraft: true,
      includeRetired: true,
    });
    const entry = inv.items[0];
    if (!entry || (!entry.isViewerOwner && !entry.serviceId)) {
      sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
      return;
    }
    if (!entry.isViewerOwner && entry.serviceId) {
      const svc = await serviceRegistry.getByIdOrSlug(entry.serviceId);
      const allowed = await filterAuthorizedResources(req, 'read', [svc], (s) => ({ type: 'service', id: s.id }));
      if (allowed.length === 0) {
        sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
        return;
      }
    }
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 20;
    const receipts = await connectorDeviceBindingService.listReceipts(entry.connectorPrincipalId, viewerAccountId, Number.isFinite(limit) ? limit : 20);
    res.json({ success: true, receipts });
  } catch (err) {
    if (sendDeviceBindingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] device receipts read failed', err);
    sendApiError(res, 500, 'DEVICE_RECEIPTS_FAILED', 'Failed to read connector device receipts', undefined, { errorId });
  }
});

async function withOwnerBindingTx(
  req: AuthRequest,
  res: Response,
  failureLabel: string,
  fn: (client: PoolClient, caller: { sessionId: string; accountId: string }, body: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  if (!(await assertOwnerSessionAlive(caller, res))) return;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await fn(client, caller, body);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (sendDeviceBindingError(res, err)) return;
    const errorId = logCaughtFailure(failureLabel, err);
    sendApiError(res, 500, 'DEVICE_BINDING_FAILED', 'Device binding operation failed', undefined, { errorId });
  } finally {
    client.release();
  }
}

router.post('/:id/device-bindings/pair', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device pair failed', async (client, caller, body) => {
    const paired = await connectorDeviceBindingService.pairDevice(client, {
      connectorId: req.params.id,
      ownerAccountId: caller.accountId,
      organizationKey: body.organizationKey,
      deviceFingerprintSha256: body.deviceFingerprintSha256,
      devicePublicKeySha256: body.devicePublicKeySha256,
      displayAlias: body.displayAlias,
      platform: body.platform,
      clientVersion: body.clientVersion,
      workingLocation: body.workingLocation,
      enabledCapabilities: body.enabledCapabilities,
      adapterQualification: body.adapterQualification,
      availability: body.availability === 'online' || body.availability === 'offline' ? body.availability : 'unknown',
      confirmImmediately: Boolean(body.confirmImmediately),
      replaceExisting: Boolean(body.replaceExisting),
      actor: auditActorFromRequest(req),
    });
    res.status(201).json({ success: true, binding: paired });
  });
});

router.post('/:id/device-bindings/:bindingId/confirm', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device confirm failed', async (client, caller, body) => {
    const confirmed = await connectorDeviceBindingService.confirmBinding(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      displayAlias: body.displayAlias,
      workingLocation: body.workingLocation,
      enabledCapabilities: body.enabledCapabilities,
      adapterQualification: body.adapterQualification,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: confirmed });
  });
});

router.patch('/:id/device-bindings/:bindingId/alias', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device rename failed', async (client, caller, body) => {
    const renamed = await connectorDeviceBindingService.renameDevice(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      displayAlias: body.displayAlias,
      workingLocation: body.workingLocation,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: renamed });
  });
});

router.post('/:id/device-bindings/:bindingId/move', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device move failed', async (client, caller, body) => {
    const moved = await connectorDeviceBindingService.moveBinding(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      targetOrganizationKey: body.targetOrganizationKey,
      targetOwnerAccountId: typeof body.targetOwnerAccountId === 'string' ? body.targetOwnerAccountId : undefined,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: moved });
  });
});

router.post('/:id/device-bindings/:bindingId/repair', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device repair failed', async (client, caller, body) => {
    const repaired = await connectorDeviceBindingService.repairBinding(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      deviceFingerprintSha256: body.deviceFingerprintSha256,
      devicePublicKeySha256: body.devicePublicKeySha256,
      displayAlias: body.displayAlias,
      confirmImmediately: body.confirmImmediately === undefined ? true : Boolean(body.confirmImmediately),
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: repaired });
  });
});

router.post('/:id/device-bindings/:bindingId/rotate', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device rotate failed', async (client, caller, body) => {
    const rotated = await connectorDeviceBindingService.rotateDeviceKey(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      newPublicKeySha256: body.newPublicKeySha256,
      incrementInstallEpoch: body.incrementInstallEpoch === undefined ? true : Boolean(body.incrementInstallEpoch),
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: rotated });
  });
});

router.post('/:id/device-bindings/:bindingId/retire', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device retire failed', async (client, caller) => {
    const retired = await connectorDeviceBindingService.retireBinding(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: retired });
  });
});

router.post('/:id/device-bindings/:bindingId/lost', async (req: AuthRequest, res: Response): Promise<void> => {
  await withOwnerBindingTx(req, res, '[Connectors] device loss report failed', async (client, caller, body) => {
    const lost = await connectorDeviceBindingService.reportDeviceLost(client, {
      connectorId: req.params.id,
      bindingId: req.params.bindingId,
      ownerAccountId: caller.accountId,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      actor: auditActorFromRequest(req),
    });
    res.json({ success: true, binding: lost });
  });
});

router.post('/:id/device-bindings/test-event', async (req: AuthRequest, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  const caller = requireOwnerStoredSession(req, res);
  if (!caller) return;
  if (!(await assertOwnerSessionAlive(caller, res))) return;
  // Ensure caller owns target connector before dispatching test event.
  const owned = await connectorDeviceBindingService.listInventory({
    viewerAccountId: caller.accountId,
    accountId: caller.accountId,
    connectorPrincipalId: req.params.id,
    includeDraft: true,
    includeRetired: true,
  });
  if (owned.items.length === 0) {
    sendApiError(res, 404, 'CONNECTOR_NOT_FOUND', 'Connector registration not found');
    return;
  }
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const delivery = await connectorDeviceBindingService.routeAndDeliverToConfirmedDevice(client, {
      targetConnectorId: req.params.id,
      expectedDeviceId: typeof body.expectedDeviceId === 'string' ? body.expectedDeviceId : null,
      deliveryKind: 'test_event',
      channel: 'test_channel',
      initiatedByPrincipalId: caller.accountId,
      actor: auditActorFromRequest(req),
    });
    await client.query('COMMIT');
    res.status(delivery.status).json({
      success: delivery.delivered,
      delivered: delivery.delivered,
      receipt: delivery.receipt,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (sendDeviceBindingError(res, err)) return;
    const errorId = logCaughtFailure('[Connectors] test event delivery failed', err);
    sendApiError(res, 500, 'TEST_EVENT_FAILED', 'Failed to route test event', undefined, { errorId });
  } finally {
    client.release();
  }
});

router.post('/client-state', async (req: AuthRequest, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.principal) {
      sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
      return;
    }
    const result = await connectorClientStateService.upsertClientState(req.principal, req.body, auditActorFromRequest(req));
    res.json(result);
  } catch (err) {
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Connectors] client state write failed', err);
    sendApiError(res, 500, 'CLIENT_STATE_WRITE_FAILED', 'Could not store connector client state', undefined, { errorId });
  }
});

router.get('/:id/client-state', async (req: AuthRequest, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.principal) {
      sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
      return;
    }
    const state = await connectorClientStateService.getClientState(req.params.id, req.principal);
    res.json(state);
  } catch (err) {
    if (err instanceof RequestFaultError) {
      sendApiError(res, err.status, err.code, err.message);
      return;
    }
    const errorId = logCaughtFailure('[Connectors] client state read failed', err);
    sendApiError(res, 500, 'CLIENT_STATE_READ_FAILED', 'Could not read connector client state', undefined, { errorId });
  }
});

export default router;
