/**
 * routes/identityLinks.ts — Platform identity link inspection and revocation (`F8`).
 */
import { Router, type Response } from 'express';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { controllerAccount } from '../services/AccountControlService';
import { delegationService } from '../services/DelegationService';
import { pathUuidParam } from '../middleware/validate';
import { GatewayError, UUID_PATTERN, assertGatewayBorderEnabled, gatewayClearanceRefusedBody } from '../services/gateway/GatewaySecurity';
import { IdentityLinkError, identityLinkService } from '../services/identity/IdentityLinkService';
import { StepUpError, stepUpChallengeBody, stepUpService } from '../services/StepUpService';
import {
  administratorBearerOf,
  isBearerCredentialKind,
  isStoredLoginSessionKind,
} from '../utils/administratorSession';
import { sendApiError } from '../utils/apiErrors';
import { refuseHumanAct } from '../utils/humanActs';
import { scopesSatisfy } from '../utils/scopeMap';
import { logCaughtFailure } from '../utils/secretSafeLog';

const router = Router();

// Every :id on this router is an identity link UUID: a malformed one is
// refused by name with 400 INVALID_ID before the border switch is consulted
// (authentication and the route ceiling still run first).
router.param('id', pathUuidParam('INVALID_ID', 'Identity link'));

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
  return typeof req.headers['x-relayhall-step-up'] === 'string' ? String(req.headers['x-relayhall-step-up']).trim() : '';
}

function sendIdentityLinkError(res: Response, e: unknown): boolean {
  if (e instanceof GatewayError || e instanceof IdentityLinkError) {
    sendApiError(res, e.status, e.code, e.message);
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

router.get('/platform/me', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (req.authMethod === 'gateway_obo') {
      res.status(403).json(gatewayClearanceRefusedBody());
      return;
    }
    if (!req.principal?.id) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required');
      return;
    }
    let accountId: string | null = null;
    if (req.principal.kind === 'human' && !req.principal.parentPrincipalId && !req.principal.legacyIdentity) {
      accountId = req.principal.id;
    } else if (req.principal.kind === 'service' && req.principal.parentPrincipalId) {
      const chain = await delegationService.resolveChain(req.principal.id);
      const ctrlAccountId = controllerAccount(chain.links);
      if (ctrlAccountId) accountId = ctrlAccountId;
    }
    if (!accountId) {
      sendApiError(res, 403, 'ACCOUNT_REQUIRED', 'An active human Account or appointed Main is required');
      return;
    }
    const links = await identityLinkService.listPlatformLinksForAccount(accountId);
    res.json({ success: true, links });
  } catch (e) {
    if (sendIdentityLinkError(res, e)) return;
    const errorId = logCaughtFailure('[IdentityLinks API] list own platform links failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list own platform links', undefined, { errorId });
  }
});

router.delete('/platform/me/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(req.params.id)) {
      sendApiError(res, 400, 'INVALID_ID', 'link id must be a valid UUID');
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Unlinking your external chat identity requires a stored login session');
      return;
    }
    if (req.principal.kind !== 'human' || req.principal.parentPrincipalId || req.principal.legacyIdentity) {
      sendApiError(res, 403, 'ACCOUNT_REQUIRED', 'An active human Account session is required');
      return;
    }
    const linkId = req.params.id.toLowerCase();
    const existing = await identityLinkService.getPlatformLinkById(linkId);
    if (!existing || existing.revokedAt !== null || existing.accountPrincipalId.toLowerCase() !== req.principal.id.toLowerCase()) {
      sendApiError(res, 404, 'IDENTITY_LINK_NOT_FOUND', 'Active platform identity link not found');
      return;
    }
    const reason = String((req.body as any)?.reason ?? req.query.reason ?? 'self unlink');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'gateway.identity.unlink',
        targetId: linkId,
      });
      const result = await identityLinkService.revokePlatformLinkWithin(
        client,
        linkId,
        req.principal.id,
        reason,
        callerAudit(req),
        { stepUpTokenId: stepUp.tokenId, stepUpMethod: stepUp.method, seam: 'self' },
      );
      await client.query('COMMIT');
      res.json({ success: true, ...result });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendIdentityLinkError(res, e)) return;
    const errorId = logCaughtFailure('[IdentityLinks API] unlink own platform identity failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to unlink own platform identity', undefined, { errorId });
  }
});

router.get('/platform', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!req.principal?.id) {
      sendApiError(res, 401, 'UNAUTHORIZED', 'Authentication required');
      return;
    }
    if (isStoredLoginSessionKind(req.authMethod)) {
      if (!scopesSatisfy(req.scopes, 'principals:admin')) {
        sendApiError(res, 403, 'FORBIDDEN', 'principals:admin authority required');
        return;
      }
    } else {
      const adm = await administratorBearerOf(req);
      if (!adm.ok) {
        sendApiError(res, 403, 'FORBIDDEN', 'Root or administrator authority required');
        return;
      }
    }
    const accountPrincipalId = typeof req.query.accountPrincipalId === 'string' && UUID_PATTERN.test(req.query.accountPrincipalId)
      ? req.query.accountPrincipalId
      : undefined;
    const includeRevoked = req.query.includeRevoked === 'true';
    const links = await identityLinkService.listPlatformLinksAdmin({ accountPrincipalId, includeRevoked });
    res.json({ success: true, links });
  } catch (e) {
    if (sendIdentityLinkError(res, e)) return;
    const errorId = logCaughtFailure('[IdentityLinks API] list platform identity links failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list platform identity links', undefined, { errorId });
  }
});

router.delete('/platform/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    assertGatewayBorderEnabled();
    if (!UUID_PATTERN.test(req.params.id)) {
      sendApiError(res, 400, 'INVALID_ID', 'link id must be a valid UUID');
      return;
    }
    const linkId = req.params.id.toLowerCase();
    const reason = String((req.body as any)?.reason ?? req.query.reason ?? 'revoked by administrator');
    if (isBearerCredentialKind(req.authMethod)) {
      const existing = await identityLinkService.getPlatformLinkById(linkId);
      refuseHumanAct(req, res, 'GW6', {
        status: 403,
        code: 'BEARER_ACT_REQUIRES_SESSION',
        error: 'Revoking a platform identity link requires an administrator login session or an identity.platform_link_revoke change request',
        targetId: linkId,
        targetType: 'identity.platform_link_revoke',
        change: { linkId, accountPrincipalId: existing?.accountPrincipalId, reason },
      });
      return;
    }
    if (!isStoredLoginSessionKind(req.authMethod) || !req.principal?.id) {
      sendApiError(res, 403, 'SESSION_ONLY', 'Revoking a platform identity link requires a stored login session');
      return;
    }
    if (!scopesSatisfy(req.scopes, 'principals:admin')) {
      sendApiError(res, 403, 'FORBIDDEN', 'principals:admin authority required');
      return;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const stepUp = await stepUpService.consume(client, {
        token: readStepUpToken(req),
        principalId: req.principal.id,
        action: 'identity.platform_link.revoke',
        targetId: linkId,
      });
      const result = await identityLinkService.revokePlatformLinkWithin(
        client,
        linkId,
        req.principal.id,
        reason,
        callerAudit(req),
        { stepUpTokenId: stepUp.tokenId, stepUpMethod: stepUp.method, seam: 'direct' },
      );
      await client.query('COMMIT');
      res.json({ success: true, ...result });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  } catch (e) {
    if (sendIdentityLinkError(res, e)) return;
    const errorId = logCaughtFailure('[IdentityLinks API] revoke platform identity link failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke platform identity link', undefined, { errorId });
  }
});

export default router;
