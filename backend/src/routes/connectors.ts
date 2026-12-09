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
import type { PoolClient } from 'pg';
import { sessionIdleMs } from '../services/LoginSessionService';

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

router.post('/client-state', async (req: AuthRequest, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.principal) {
      sendApiError(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
      return;
    }
    const result = await connectorClientStateService.upsertClientState(req.principal, req.body);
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
