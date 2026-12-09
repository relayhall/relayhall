/**
 * routes/knowledgeDigestion.ts — Governed REST surface for deployment-wide document
 * digestion settings (ATT-B5, design §6.1 / §8 / §10; E1259).
 *
 *   GET  /knowledge-digestion-settings              administrator read (login session or administrator bearer)
 *   POST /knowledge-digestion-settings/:id/preview  strict administrator login-session preview + privacy warnings
 *   PUT  /knowledge-digestion-settings/:id          strict administrator login-session write + single-use step-up + audit
 */
import { Router, Request, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { auditService } from '../services/AuditService';
import {
  KNOWLEDGE_DIGESTION_AUDIT_ACTION,
  KnowledgeDigestionError,
  knowledgeDigestionSettingsService,
} from '../services/KnowledgeDigestionSettingsService';
import { ServiceRegistryError } from '../services/ServiceRegistry';
import { StepUpError, stepUpChallengeBody } from '../services/StepUpService';
import {
  KNOWLEDGE_DIGESTION_ACT,
  administratorBearerOf,
  administratorBearerRefusal,
  administratorSessionOf,
  isBearerCredentialKind,
  isLoginSessionKind,
} from '../utils/administratorSession';
import { sendApiError } from '../utils/apiErrors';
import { auditActorFromRequest } from '../utils/auditActor';
import { refuseHumanAct } from '../utils/humanActs';
import { ROOT_SCOPE } from '../utils/scopeMap';
import { DescriptorError } from '../utils/serviceDescriptor';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { resolveActorRole } from '../utils/taskAutomationRole';

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type StandingResult =
  | { ok: true; principalId: string }
  | { ok: false; status: number; code: string; message: string; sessionRefused?: boolean };

function requireAdminLoginSession(req: AuthRequest): StandingResult {
  if (!isLoginSessionKind(req.authMethod) || req.authMethod === 'cli_session') {
    return {
      ok: false,
      status: 403,
      code: KNOWLEDGE_DIGESTION_ACT.requiresSession,
      message: 'Configuring deployment digestion settings requires a signed-in dashboard session',
      sessionRefused: true,
    };
  }
  if (!req.principal?.id) {
    return {
      ok: false,
      status: 403,
      code: 'PRINCIPAL_REQUIRED',
      message: 'This act requires a resolved session principal',
    };
  }
  if (req.scopes?.includes(ROOT_SCOPE)) {
    return { ok: true, principalId: String(req.principal.id) };
  }
  const adm = administratorSessionOf(
    {
      authMethod: req.authMethod,
      handle: req.userId,
      principalRole: req.principal.role ?? null,
      sessionRole: req.sessionRole ?? null,
    },
    resolveActorRole,
    KNOWLEDGE_DIGESTION_ACT,
  );
  if (!adm.ok) {
    return { ok: false, status: adm.status, code: adm.code, message: adm.message };
  }
  return { ok: true, principalId: String(req.principal.id) };
}

function ifMatchRevision(req: Request, body: Record<string, unknown>): string | undefined {
  const hdr = ((req.headers['if-match'] as string | undefined) ?? '').replace(/^"+|"+$/g, '').trim();
  if (hdr.length > 0) return hdr;
  if (typeof body.revision === 'string' && body.revision.trim().length > 0) return body.revision.trim();
  return undefined;
}

function sendDigestionError(res: Response, err: unknown): boolean {
  if (err instanceof KnowledgeDigestionError) {
    sendApiError(res, err.status, err.code, err.message, undefined, err.field ? { field: err.field } : undefined);
    return true;
  }
  if (err instanceof StepUpError) {
    res.status(err.status).json({
      success: false,
      error: err.status === 403 ? 'Forbidden' : 'Refused',
      code: err.code,
      message: err.message,
      ...stepUpChallengeBody(err),
    });
    return true;
  }
  if (err instanceof DescriptorError) {
    sendApiError(res, 422, err.code, err.message, undefined, err.field ? { field: err.field } : undefined);
    return true;
  }
  if (err instanceof ServiceRegistryError) {
    sendApiError(res, err.status, err.code, err.message, undefined, {
      ...(err.field ? { field: err.field } : {}),
      ...(err.details ?? {}),
    });
    return true;
  }
  return false;
}

router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (isBearerCredentialKind(req.authMethod)) {
      if (!(await administratorBearerOf(req)).ok) {
        const ref = administratorBearerRefusal(KNOWLEDGE_DIGESTION_ACT, 'Reading deployment digestion settings');
        sendApiError(res, ref.status, ref.code, ref.message);
        return;
      }
    } else {
      const standing = requireAdminLoginSession(req);
      if (!standing.ok) {
        sendApiError(res, standing.status, standing.code, standing.message);
        return;
      }
    }
    const sources = await knowledgeDigestionSettingsService.listSources();
    res.json({ success: true, sources });
  } catch (e) {
    const errorId = logCaughtFailure('[Knowledge digestion] list failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list deployment digestion settings', undefined, { errorId });
  }
});

router.post('/:id/preview', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const standing = requireAdminLoginSession(req);
    if (!standing.ok) {
      if (standing.sessionRefused) {
        refuseHumanAct(req, res, 'KD1', {
          status: standing.status,
          code: standing.code,
          error: standing.message,
          targetId: UUID.test(String(req.params.id ?? '')) ? String(req.params.id) : undefined,
        });
        return;
      }
      sendApiError(res, standing.status, standing.code, standing.message);
      return;
    }
    const id = String(req.params.id ?? '');
    if (!UUID.test(id)) {
      sendApiError(res, 404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'No such knowledge source');
      return;
    }
    const preview = await knowledgeDigestionSettingsService.preview(id, req.body);
    res.json({ success: true, ...preview });
  } catch (e) {
    if (sendDigestionError(res, e)) return;
    const errorId = logCaughtFailure('[Knowledge digestion] preview failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to preview digestion settings', undefined, { errorId });
  }
});

router.put('/:id', async (req: AuthRequest, res: Response): Promise<void> => {
  const rawId = String(req.params.id ?? '');
  try {
    const standing = requireAdminLoginSession(req);
    if (!standing.ok) {
      if (standing.sessionRefused) {
        refuseHumanAct(req, res, 'KD1', {
          status: standing.status,
          code: standing.code,
          error: standing.message,
          targetId: UUID.test(rawId) ? rawId : undefined,
        });
        return;
      }
      await auditService.record({
        action: KNOWLEDGE_DIGESTION_AUDIT_ACTION,
        outcome: 'denied',
        actor: auditActorFromRequest(req),
        resourceType: 'service',
        resourceId: UUID.test(rawId) ? rawId : null,
        metadata: { code: standing.code },
      }).catch(() => undefined);
      sendApiError(res, standing.status, standing.code, standing.message);
      return;
    }

    if (!UUID.test(rawId)) {
      sendApiError(res, 404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'No such knowledge source');
      return;
    }

    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>)
      : {};
    const { stepUpToken, allowUnacceptedLifecycleState, revision: _bodyRev, ...settingsPayload } = body;
    const outcome = await knowledgeDigestionSettingsService.update(rawId, settingsPayload, {
      principalId: standing.principalId,
      actor: auditActorFromRequest(req),
      revision: ifMatchRevision(req, body),
      stepUpToken,
      allowUnacceptedLifecycleState: allowUnacceptedLifecycleState === true,
    });
    res.json({ success: true, ...outcome });
  } catch (e) {
    if (sendDigestionError(res, e)) return;
    const errorId = logCaughtFailure('[Knowledge digestion] update failed:', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to update deployment digestion settings', undefined, { errorId });
  }
});

export default router;
