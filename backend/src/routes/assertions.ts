/**
 * routes/assertions.ts — Runner Connector and invoker identity design v0.2
 * (section A-3, slice S2, cards 94da35d1 and 7ad3f3f0).
 *
 * `POST /api/assertions/invoker/introspect`: audience Connector only.
 * Verifies the `rh-invoker-assertion+jwt` signature and checks whether the
 * invoking Account, disclosed Groups, armed snapshot and Task assignment are
 * still active, returning `{ success: true, active, reason? }` with no-store
 * cache headers.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { isBearerCredentialKind } from '../utils/administratorSession';
import {
  invokerAssertionService,
  sendInvokerAssertionError,
} from '../services/InvokerAssertionService';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';

const router = Router();

function callerAudit(req: AuthRequest) {
  return {
    principalId: req.principal?.id ?? null,
    handle: req.principal?.handle || req.userId || 'unknown',
    authMethod: req.authMethod ?? 'unknown',
    credentialId: req.credentialId ?? null,
  };
}

router.post('/invoker/introspect', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (req.authMethod === 'gateway_obo' || !isBearerCredentialKind(req.authMethod) || !req.principal?.id || req.isGatewayService) {
      sendApiError(res, 403, 'CONNECTOR_REQUIRED', 'Invoker assertion introspection requires an active Connector credential');
      return;
    }
    const rawBody = req.body;
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'Request body must be a JSON object');
      return;
    }
    const keys = Object.keys(rawBody);
    const allowedKeys = new Set(['token', 'assertion']);
    if (keys.some((k) => !allowedKeys.has(k))) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'Unknown field in invoker assertion introspection request');
      return;
    }
    const token = typeof (rawBody as any).assertion === 'string'
      ? String((rawBody as any).assertion).trim()
      : (typeof (rawBody as any).token === 'string' ? String((rawBody as any).token).trim() : '');
    if (!token) {
      sendApiError(res, 400, 'INVALID_REQUEST', 'assertion (or token) is required');
      return;
    }

    const out = await invokerAssertionService.introspectInvokerAssertion({
      token,
      connectorPrincipalId: req.principal.id,
      auditActor: callerAudit(req),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.json({ success: true, ...out });
  } catch (err) {
    if (sendInvokerAssertionError(res, err)) return;
    const errorId = logCaughtFailure('[Assertions API] invoker introspect failed:', err);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to introspect invoker assertion', undefined, { errorId });
  }
});

export default router;
