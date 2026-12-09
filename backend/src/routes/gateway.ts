/**
 * routes/gateway.ts — Messaging Gateway core/plugin border endpoints (`F8`, `E743`, `E944`).
 *
 * Strictly stateless Core plane:
 *   - Control (`kind = 'gateway'` rh_ bearer, services:invoke): verify, confirm link, status, execute, access-check
 *   - Anti-phishing Browser Session (interactive browser cookie ONLY): inspect, approve-browser
 *   - Root-Only Governance (`ROOT_SCOPE`, stored login session + step-up): bind/revoke installation, bind/raise venue clearance
 *   - Protective Admin Governance (`services:admin`, stored login session + step-up): narrow/revoke venue clearance
 */
import { Router, type Response } from 'express';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { pathUuidParam } from '../middleware/validate';
import { auditService } from '../services/AuditService';
import { gatewayInstallationService } from '../services/gateway/GatewayInstallationService';
import { gatewayOboService } from '../services/gateway/GatewayOboService';
import {
  GatewayError,
  UUID_PATTERN,
  assertGatewayBorderEnabled,
  gatewayClearanceRefusedBody,
  redactVerifyConfigJson,
} from '../services/gateway/GatewaySecurity';
import { gatewayBrokerAudienceService } from '../services/gateway/GatewayBrokerAudienceService';
import { gatewayConfirmationService } from '../services/gateway/GatewayConfirmationService';
import { gatewayVenueService } from '../services/gateway/GatewayVenueService';
import { gatewayVerificationService } from '../services/gateway/GatewayVerificationService';
import { webhookDeliveryWorker } from '../services/WebhookDeliveryWorker';
import { StepUpError, stepUpChallengeBody, stepUpService } from '../services/StepUpService';
import {
  administratorBearerOf,
  isBearerCredentialKind,
  isBrowserLoginSession,
  isStoredLoginSessionKind,
} from '../utils/administratorSession';
import { sendApiError } from '../utils/apiErrors';
import { ROOT_SCOPE } from '../utils/scopeMap';
import { refuseHumanAct } from '../utils/humanActs';
import { requireHandoffOrigin } from '../utils/handoffOrigin';
import { scopesSatisfy } from '../utils/scopeMap';
import { logCaughtFailure } from '../utils/secretSafeLog';

const router = Router();

// Every :id on this router is a UUID (a challenge, an installation, a venue
// binding). A malformed one is refused by name with 400 INVALID_ID after
// authentication and the route ceiling (both run before a router's param
// callbacks) and BEFORE the border switch, the hand-off origin configuration
// and the caller-kind checks, so a name-shaped id never answers 503
// (GATEWAY_BORDER_DISABLED, HANDOFF_ORIGIN_UNCONFIGURED) or 403. It reads
// nothing, so it reveals nothing about any object.
router.param('id', pathUuidParam('INVALID_ID', 'Gateway object'));

function callerAudit(req: AuthRequest) {
  return {
    principalId: req.principal?.id ?? null,
    handle: req.userId ?? req.principal?.handle ?? 'unknown',
    authMethod: req.authMethod ?? 'unknown',
    credentialId: req.credentialId ?? null,
    ip: req.ip,
  };
}

function readStepUpToken(req: AuthRequest): string {
  const fromBody = typeof (req.body as any)?.stepUpToken === 'string' ? String((req.body as any).stepUpToken).trim() : '';
  if (fromBody) return fromBody;
  const fromHdr = typeof req.headers['x-relayhall-step-up'] === 'string' ? String(req.headers['x-relayhall-step-up']).trim() : '';
  return fromHdr;
}

function requireGatewayBearer(req: AuthRequest, res: Response): boolean {
  if (!req.isGatewayService || !req.gatewayServiceId || !req.credentialId || !req.principal?.id) {
    sendApiError(res, 403, 'NOT_A_GATEWAY_SERVICE', 'This endpoint requires an active messaging gateway service credential');
    return false;
  }
  return true;
}

async function requireAdminRead(req: AuthRequest, res: Response): Promise<boolean> {
  if (req.authMethod === 'gateway_obo') {
    res.status(403).json(gatewayClearanceRefusedBody());
    return false;
  }
  if (!req.principal?.id) {
    sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required');
    return false;
  }
  if (isStoredLoginSessionKind(req.authMethod)) {
    if (scopesSatisfy(req.scopes, 'services:read') && (req.scopes?.includes(ROOT_SCOPE) || ['admin', 'operator', 'orchestrator'].includes(String(req.principal.role ?? '')))) {
      return true;
    }
    sendApiError(res, 403, 'FORBIDDEN', 'Root or administrator authority required');
    return false;
  }
  const adm = await administratorBearerOf(req);
  if (!adm.ok) {
    sendApiError(res, 403, 'FORBIDDEN', 'Root or administrator authority required');
    return false;
  }
  return true;
}

function sendGatewayError(res: Response, e: unknown): boolean {
  if (e instanceof GatewayError) {
    if (e.code === 'GATEWAY_CLEARANCE_REFUSED') {
      res.status(403).json(gatewayClearanceRefusedBody());
      return true;
    }
    sendApiError(res, e.status, e.code, e.message, undefined, Object.keys(e.extra).length ? e.extra : undefined);
    return true;
  }
  if (e instanceof StepUpError) {
    res.status(e.status).json({
      success: false,
      error: e.message,
      code: e.code,
      message: e.message,
      ...stepUpChallengeBody(e),
    });
    return true;
  }
  return false;
}

// ── Control Endpoints (kind = 'gateway' rh_ bearer) ─────────────────────────

router.post('/verify', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const out = await gatewayVerificationService.verify(
      req.gatewayServiceId!,
      req.principal!.id,
      req.credentialId!,
      req.scopes ?? [],
      (req.body ?? {}) as any,
    );
    res.json(out);
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] verify gateway identity failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to verify gateway identity', undefined, { errorId });
  }
});

router.post('/verifications/confirm', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const out = await gatewayVerificationService.confirmLink(
      req.gatewayServiceId!,
      req.principal!.id,
      req.credentialId!,
      (req.body ?? {}) as any,
    );
    res.json({ success: true, ...out });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] confirm gateway link failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to confirm gateway link', undefined, { errorId });
  }
});

router.get('/verifications/:id/status', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const out = await gatewayVerificationService.getChallengeStatusForGateway(req.params.id, req.gatewayServiceId!);
    res.json({ success: true, ...out });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] read verification challenge status failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read verification challenge status', undefined, { errorId });
  }
});

router.post('/access-check', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (req.authMethod === 'gateway_obo') {
      res.json({
        success: true,
        active: true,
        subject: { accountPrincipalId: req.principal?.id ?? null, handle: req.userId ?? null },
        scopes: req.scopes ?? [],
        projectFilterIds: req.delegationLinks?.[0]?.venueProjectFilterIds ?? null,
        gatewayServiceId: req.gatewayServiceId ?? req.credentialAuthority?.viaGatewayServiceId ?? null,
      });
      return;
    }
    if (!requireGatewayBearer(req, res)) return;
    const oboToken = typeof (req.body as any)?.oboToken === 'string' ? String((req.body as any).oboToken).trim() : '';
    if (!oboToken) {
      sendApiError(res, 422, 'OBO_TOKEN_REQUIRED', 'oboToken is required');
      return;
    }
    const accepted = await gatewayOboService.acceptGatewayOboCredential(oboToken, 'api');
    if (accepted.gatewayServiceId.toLowerCase() !== req.gatewayServiceId!.toLowerCase()) {
      sendApiError(res, 403, 'GATEWAY_OBO_MISMATCH', 'This OBO token does not belong to the calling gateway service');
      return;
    }
    res.json({
      success: true,
      active: true,
      subject: { accountPrincipalId: accepted.subjectPrincipal.id, handle: accepted.subjectPrincipal.handle },
      scopes: accepted.scopesInForce,
      projectFilterIds: accepted.oboContext.projectFilterIds,
      venueKind: accepted.oboContext.venueKind,
      venueExternalId: accepted.oboContext.venueExternalId,
      gatewayServiceId: accepted.gatewayServiceId,
      expiresAt: accepted.expiresAt,
    });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] check gateway access failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to check gateway access', undefined, { errorId });
  }
});

router.post('/execute', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const oboToken = typeof body.oboToken === 'string' ? body.oboToken.trim() : '';
    const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
    const args = (body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments))
      ? body.arguments as Record<string, unknown>
      : {};
    if (!oboToken || !toolName) {
      sendApiError(res, 422, 'INVALID_EXECUTE_INPUT', 'oboToken and toolName are required');
      return;
    }
    let accepted;
    try {
      accepted = await gatewayOboService.acceptGatewayOboCredential(oboToken, 'api');
    } catch (authErr) {
      if (authErr instanceof GatewayError) {
        sendApiError(res, authErr.status, authErr.code, authErr.message);
        return;
      }
      throw authErr;
    }
    if (accepted.gatewayServiceId.toLowerCase() !== req.gatewayServiceId!.toLowerCase()) {
      res.status(403).json(gatewayClearanceRefusedBody());
      return;
    }
    const { executeGatewayMcpTool } = await import('../mcp/gatewayExecute');
    const result = await executeGatewayMcpTool({ accepted, oboToken, toolName, args });
    res.json({ success: true, toolName, result });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] execute gateway tool failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to execute gateway tool', undefined, { errorId });
  }
});

// ── Anti-Phishing Browser Challenge Endpoints (interactive browser cookie ONLY) ──

router.post('/verifications/:id/inspect', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!isBrowserLoginSession(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'BROWSER_SESSION_REQUIRED',
        'Gateway verification requires a direct browser login session (CLI and bearer credentials refused)');
      return;
    }
    const out = await gatewayVerificationService.inspectChallenge(
      req.params.id,
      (req.body as any)?.urlSecret,
      req.principal.id,
    );
    res.json({ success: true, verification: out });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] inspect verification challenge failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to inspect verification challenge', undefined, { errorId });
  }
});

router.post('/verifications/:id/approve-browser', requireHandoffOrigin, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!isBrowserLoginSession(req.authMethod) || !req.principal?.id || !req.sessionId) {
      sendApiError(res, 403, 'BROWSER_SESSION_REQUIRED',
        'Approving gateway linking requires a direct browser login session (CLI and bearer credentials refused)');
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stepUpToken = readStepUpToken(req);
    const out = await gatewayVerificationService.approveBrowser(
      req.params.id,
      body.urlSecret,
      req.principal.id,
      req.principal.handle,
      req.sessionId,
      stepUpToken,
    );
    res.json({ success: true, ...out });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] approve verification challenge failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to approve verification challenge', undefined, { errorId });
  }
});

// ── Root-Only Installations & Clearances Governance ─────────────────────────

router.get('/installations', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!(await requireAdminRead(req, res))) return;
    const includeRevoked = req.query.includeRevoked === 'true';
    const [installations, gatewayServices] = await Promise.all([
      gatewayInstallationService.listInstallations({ includeRevoked }),
      gatewayInstallationService.listGatewayServices(),
    ]);
    res.json({ success: true, installations, gatewayServices });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] list gateway installations failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list gateway installations', undefined, { errorId });
  }
});

router.post('/installations', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW1', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Binding a gateway installation requires a root human login session or a gateway.installation_bind change request',
        targetId: typeof body.gatewayServiceId === 'string' ? body.gatewayServiceId : undefined,
        targetType: 'gateway.installation_bind',
        change: {
          operation: 'bind',
          gatewayServiceId: body.gatewayServiceId,
          platformProvider: body.platformProvider,
          workspaceId: body.workspaceId,
          workspaceNameHint: body.workspaceNameHint,
          verificationMode: body.verificationMode,
          verifyConfigJson: body.verifyConfigJson === undefined ? undefined : redactVerifyConfigJson(body.verifyConfigJson),
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Binding a gateway installation requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Binding a gateway installation is a root-only act (E743)');
      return;
    }
    const targetId = typeof body.gatewayServiceId === 'string' ? body.gatewayServiceId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(targetId)) {
      sendApiError(res, 422, 'INVALID_GATEWAY_SERVICE', 'gatewayServiceId must be a valid Service UUID');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.installation.bind',
        targetId,
      });
      const installation = await gatewayInstallationService.bindInstallationWithin(
        client,
        body as any,
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.status(201).json({ success: true, installation });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] bind gateway installation failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to bind gateway installation', undefined, { errorId });
  }
});

router.delete('/installations/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(req.params.id)) {
      sendApiError(res, 400, 'INVALID_ID', 'installation id must be a valid UUID');
      return;
    }
    const targetId = req.params.id.toLowerCase();
    const reason = (req.body as any)?.reason ?? req.query.reason;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW2', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Revoking a gateway installation requires a root human login session or a gateway.installation_bind change request',
        targetId,
        targetType: 'gateway.installation_bind',
        change: { operation: 'revoke', installationId: targetId, reason: reason ?? 'revoked' },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Revoking a gateway installation requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Revoking a gateway installation is a root-only act (E743)');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.installation.revoke',
        targetId,
      });
      const installation = await gatewayInstallationService.revokeInstallationWithin(
        client,
        targetId,
        reason,
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, installation });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] revoke gateway installation failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke gateway installation', undefined, { errorId });
  }
});

router.get('/venues', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!(await requireAdminRead(req, res))) return;
    const venues = await gatewayVenueService.listVenues({
      installationId: typeof req.query.installationId === 'string' ? req.query.installationId : undefined,
      includeRevoked: req.query.includeRevoked === 'true',
    });
    res.json({ success: true, venues });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] list gateway venues failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list gateway venues', undefined, { errorId });
  }
});

router.post('/venues', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW3', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Binding a room clearance requires a root human login session or a gateway.venue_override change request',
        targetId: typeof body.installationId === 'string' ? body.installationId : undefined,
        targetType: 'gateway.venue_override',
        change: {
          operation: 'bind',
          installationId: body.installationId,
          venueKind: body.venueKind,
          venueExternalId: body.venueExternalId,
          parentVenueExternalId: body.parentVenueExternalId,
          venueNameHint: body.venueNameHint,
          clearanceScopes: body.clearanceScopes,
          projectFilterIds: body.projectFilterIds,
          inheritToThreads: body.inheritToThreads,
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Binding a room clearance requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Binding a room clearance is a root-only act (E743)');
      return;
    }
    const instId = typeof body.installationId === 'string' ? body.installationId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(instId)) {
      sendApiError(res, 422, 'INVALID_INSTALLATION_ID', 'installationId must be a valid UUID');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.venue.override',
        targetId: instId,
      });
      const venue = await gatewayVenueService.raiseVenueClearanceWithin(
        client,
        body as any,
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.status(201).json({ success: true, venue });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] bind gateway venue failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to bind gateway venue', undefined, { errorId });
  }
});

router.post('/venues/:id/clearance', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(req.params.id)) {
      sendApiError(res, 400, 'INVALID_ID', 'venue id must be a valid UUID');
      return;
    }
    const venueBindingId = req.params.id.toLowerCase();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW4', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Raising a room clearance requires a root human login session or a gateway.venue_override change request',
        targetId: venueBindingId,
        targetType: 'gateway.venue_override',
        change: {
          operation: 'override',
          venueBindingId,
          ...(body.clearanceScopes !== undefined ? { clearanceScopes: body.clearanceScopes } : {}),
          ...(body.projectFilterIds !== undefined ? { projectFilterIds: body.projectFilterIds } : {}),
          ...(body.inheritToThreads !== undefined ? { inheritToThreads: body.inheritToThreads } : {}),
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Raising a room clearance requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Raising a room clearance is a root-only act (E743)');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.venue.override',
        targetId: venueBindingId,
      });
      const venue = await gatewayVenueService.raiseVenueClearanceWithin(
        client,
        { ...body, venueBindingId } as any,
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, venue });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] raise gateway venue clearance failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to raise gateway venue clearance', undefined, { errorId });
  }
});

router.post('/venues/:id/narrow', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(req.params.id)) {
      sendApiError(res, 400, 'INVALID_ID', 'venue id must be a valid UUID');
      return;
    }
    const venueBindingId = req.params.id.toLowerCase();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW5', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Narrowing a room clearance requires an administrator login session or a gateway.venue_bind change request',
        targetId: venueBindingId,
        targetType: 'gateway.venue_bind',
        change: {
          operation: 'narrow',
          venueBindingId,
          ...(body.clearanceScopes !== undefined ? { clearanceScopes: body.clearanceScopes } : {}),
          ...(body.projectFilterIds !== undefined ? { projectFilterIds: body.projectFilterIds } : {}),
          ...(body.inheritToThreads !== undefined ? { inheritToThreads: body.inheritToThreads } : {}),
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Narrowing a room clearance requires a stored login session');
      return;
    }
    if (!scopesSatisfy(req.scopes, 'services:admin')) {
      sendApiError(res, 403, 'FORBIDDEN', 'services:admin authority required');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.venue.bind',
        targetId: venueBindingId,
      });
      const venue = await gatewayVenueService.narrowOrRevokeVenueWithin(
        client,
        {
          venueBindingId,
          operation: 'narrow',
          clearanceScopes: body.clearanceScopes,
          projectFilterIds: body.projectFilterIds,
          inheritToThreads: body.inheritToThreads,
          reason: body.reason,
        },
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, venue });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] narrow gateway venue clearance failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to narrow gateway venue clearance', undefined, { errorId });
  }
});

router.delete('/venues/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(req.params.id)) {
      sendApiError(res, 400, 'INVALID_ID', 'venue id must be a valid UUID');
      return;
    }
    const venueBindingId = req.params.id.toLowerCase();
    const reason = (req.body as any)?.reason ?? req.query.reason;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW5b', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Revoking a room clearance requires an administrator login session or a gateway.venue_bind change request',
        targetId: venueBindingId,
        targetType: 'gateway.venue_bind',
        change: { operation: 'revoke', venueBindingId, reason: reason ?? 'revoked' },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Revoking a room clearance requires a stored login session');
      return;
    }
    if (!scopesSatisfy(req.scopes, 'services:admin')) {
      sendApiError(res, 403, 'FORBIDDEN', 'services:admin authority required');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.venue.bind',
        targetId: venueBindingId,
      });
      const venue = await gatewayVenueService.narrowOrRevokeVenueWithin(
        client,
        { venueBindingId, operation: 'revoke', reason },
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, venue });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] revoke gateway venue clearance failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke gateway venue clearance', undefined, { errorId });
  }
});

// ── Watchdog, Confirmations & Broker Introspection (F8 v1.1 §5.1) ──────────

router.post('/venues/watchdog-report', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const watchdog = await gatewayVenueService.reportWatchdogWithin(
        client,
        req.gatewayServiceId!,
        callerAudit(req),
        (req.body ?? {}) as any,
      );
      await client.query('COMMIT');
      res.json({ success: true, watchdog });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] watchdog report failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to record venue watchdog report', undefined, { errorId });
  }
});

router.post('/venues/ack-reset', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const watchdog = await gatewayVenueService.ackResetWithin(
        client,
        req.gatewayServiceId!,
        callerAudit(req),
        (req.body ?? {}) as any,
      );
      await client.query('COMMIT');
      res.json({ success: true, watchdog });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] ack-reset failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to acknowledge venue epoch reset', undefined, { errorId });
  }
});

router.post('/confirmations', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!requireGatewayBearer(req, res)) return;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const confirmation = await gatewayConfirmationService.recordConfirmationWithin(
        client,
        req.gatewayServiceId!,
        req.principal!.id,
        req.credentialId!,
        (req.body ?? {}) as any,
      );
      await client.query('COMMIT');
      res.status(201).json({ success: true, confirmation });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] record operation confirmation failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to record operation confirmation', undefined, { errorId });
  }
});

router.post('/introspect', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (req.authMethod === 'gateway_obo' || !isBearerCredentialKind(req.authMethod) || !req.principal?.id || req.isGatewayService) {
      sendApiError(res, 403, 'CONNECTOR_REQUIRED', 'Gateway introspection requires an active Connector credential');
      return;
    }
    const svcRes = await pool.query(
      "SELECT id FROM services WHERE principal_id = $1 AND kind = 'connector' AND status <> 'retired' AND retired_at IS NULL LIMIT 1",
      [req.principal.id],
    );
    const connectorSvc = svcRes.rows[0];
    if (!connectorSvc) {
      sendApiError(res, 403, 'CONNECTOR_REQUIRED', 'Gateway introspection requires an active Connector service credential');
      return;
    }
    const token = typeof (req.body as any)?.token === 'string' ? String((req.body as any).token).trim() : '';
    if (!token) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'token is required');
      return;
    }
    const out = await gatewayOboService.introspectOboToken(token, String(connectorSvc.id), callerAudit(req));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.json(out);
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] introspect OBO token failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to introspect OBO token', undefined, { errorId });
  }
});

router.get('/venues/watchdog', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!(await requireAdminRead(req, res))) return;
    const venues = await gatewayVenueService.listWatchdogStates({
      installationId: typeof req.query.installationId === 'string' ? req.query.installationId : undefined,
    });
    res.json({ success: true, venues });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] list venue watchdog states failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list venue watchdog states', undefined, { errorId });
  }
});

router.post('/venues/:id/watchdog-override', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    const venueBindingId = req.params.id.toLowerCase();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW8', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Overriding a venue watchdog mute requires a root human login session or a gateway.watchdog_override change request',
        targetId: venueBindingId,
        targetType: 'gateway.watchdog_override',
        change: {
          operation: 'override',
          venueBindingId,
          overrideUntil: body.overrideUntil,
          reason: body.reason,
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Overriding a venue watchdog mute requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Overriding a venue watchdog mute is a root-only act');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.watchdog.override',
        targetId: venueBindingId,
      });
      const watchdog = await gatewayVenueService.setWatchdogOverrideWithin(
        client,
        { venueBindingId, overrideUntil: body.overrideUntil, reason: body.reason },
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, watchdog });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] watchdog override failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to set venue watchdog override', undefined, { errorId });
  }
});

router.get('/audiences', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!(await requireAdminRead(req, res))) return;
    const includeRevoked = req.query.includeRevoked === 'true';
    const audiences = await gatewayBrokerAudienceService.listAudiences({ includeRevoked });
    res.json({ success: true, audiences });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] list broker audiences failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list broker audiences', undefined, { errorId });
  }
});

router.post('/audiences', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW7', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Binding a gateway broker audience requires a root human login session or a gateway.broker_audience change request',
        targetId: typeof body.installationId === 'string' ? body.installationId : undefined,
        targetType: 'gateway.broker_audience',
        change: {
          operation: 'bind',
          brokerServiceId: body.brokerServiceId,
          introspectorServiceId: body.introspectorServiceId,
          gatewayServiceId: body.gatewayServiceId,
          installationId: body.installationId,
          relevantGroupIds: body.relevantGroupIds,
          venueSelectorMap: body.venueSelectorMap,
          gatewaySelectorMap: body.gatewaySelectorMap,
          subjectSelectorMode: body.subjectSelectorMode,
        },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Binding a gateway broker audience requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Binding a gateway broker audience is a root-only act');
      return;
    }
    const instId = typeof body.installationId === 'string' ? body.installationId.trim().toLowerCase() : '';
    if (!UUID_PATTERN.test(instId)) {
      sendApiError(res, 422, 'INVALID_INSTALLATION_ID', 'installationId must be a valid UUID');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.broker_audience.bind',
        targetId: instId,
      });
      const audience = await gatewayBrokerAudienceService.bindAudienceWithin(
        client,
        body as any,
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.status(201).json({ success: true, audience });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] bind broker audience failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to bind broker audience', undefined, { errorId });
  }
});

router.delete('/audiences/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    const audienceId = req.params.id.toLowerCase();
    const reason = (req.body as any)?.reason ?? req.query.reason;
    if (isBearerCredentialKind(req.authMethod)) {
      refuseHumanAct(req, res, 'GW7b', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Revoking a gateway broker audience requires a root human login session or a gateway.broker_audience change request',
        targetId: audienceId,
        targetType: 'gateway.broker_audience',
        change: { operation: 'revoke', audienceId, reason: reason ?? 'revoked' },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Revoking a gateway broker audience requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Revoking a gateway broker audience is a root-only act');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.broker_audience.revoke',
        targetId: audienceId,
      });
      const audience = await gatewayBrokerAudienceService.revokeAudienceWithin(
        client,
        audienceId,
        reason,
        req.principal.id,
        callerAudit(req),
        { stepUp, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, audience });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] revoke broker audience failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke broker audience', undefined, { errorId });
  }
});

router.get('/dead-letters', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!(await requireAdminRead(req, res))) return;
    const includeReplayed = req.query.includeReplayed === 'true';
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const deadLetters = await webhookDeliveryWorker.listDeadLetters({ includeReplayed, limit });
    res.json({ success: true, deadLetters });
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] list outbound dead letters failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list outbound dead letters', undefined, { errorId });
  }
});

router.post('/dead-letters/:id/replay', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const deadLetterId = req.params.id.toLowerCase();
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Replaying a dead-letter delivery requires a stored login session');
      return;
    }
    if (!req.scopes?.includes(ROOT_SCOPE)) {
      sendApiError(res, 403, 'ROOT_REQUIRED', 'Replaying a dead-letter delivery is a root-only act');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'webhook.dead_letter.replay',
        targetId: deadLetterId,
      });
      const result = await webhookDeliveryWorker.replayDeadLetterWithin(
        client,
        deadLetterId,
        req.principal.id,
        callerAudit(req),
        { stepUpTokenId: stepUp.tokenId, stepUpMethod: stepUp.method },
      );
      await client.query('COMMIT');
      res.json({ success: true, ...result });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (e instanceof Error && e.message === 'DEAD_LETTER_NOT_FOUND') {
        sendApiError(res, 404, 'DEAD_LETTER_NOT_FOUND', 'Dead-letter record not found');
        return;
      }
      if (e instanceof Error && e.message === 'DEAD_LETTER_ALREADY_REPLAYED') {
        sendApiError(res, 409, 'DEAD_LETTER_ALREADY_REPLAYED', 'Dead-letter record was already replayed');
        return;
      }
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendGatewayError(res, e)) return;
    const errorId = logCaughtFailure('[Gateway API] replay dead letter failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to replay outbound dead letter', undefined, { errorId });
  }
});

// Keep auditService referenced cleanly if needed
void auditService;

export default router;
