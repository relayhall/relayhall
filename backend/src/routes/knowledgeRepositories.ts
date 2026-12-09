/**
 * The repository map's core record on REST (repository map design, owner
 * ruling E538, sections 3.2-3.5; slice RM-1). Mounted at
 * `/knowledge-repositories` through routeRegistry.ts.
 *
 *   GET    /knowledge-repositories                         list (only records whose map you read, yours, or all for :admin)
 *   POST   /knowledge-repositories                         register
 *   GET    /knowledge-repositories/forge-hosts             the declared forge hosts
 *   POST   /knowledge-repositories/forge-hosts             declare one (administrator login session + step-up)
 *   PATCH  /knowledge-repositories/forge-hosts/:id         change one (same gate)
 *   GET    /knowledge-repositories/forge-credentials       the declared credential references
 *   POST   /knowledge-repositories/forge-credentials       declare one (same gate)
 *   PATCH  /knowledge-repositories/forge-credentials/:id   change one, a ceiling widening included (same gate)
 *   GET    /knowledge-repositories/:id                     get / status (an unreadable record answers 404)
 *   PATCH  /knowledge-repositories/:id                     update (registrant or :admin; REPOSITORY_LOCKED)
 *   POST   /knowledge-repositories/:id/attachments         attach directly: a login session holding BOTH authorities + step-up
 *   DELETE /knowledge-repositories/:id/attachments/:aid    detach (that target's authority, or the owner, registrant,
 *                                                           Project admin/manager or :admin; W142: never a Steward of another Group)
 *   POST   /knowledge-repositories/:id/unregister          unregister (registrant or :admin, login session + step-up)
 *   POST   /knowledge-repositories/:id/rebuild             Rebuild now (CodeMap v2 RM-1b: record authority, login session + step-up)
 *   POST   /knowledge-repositories/forge-credentials/:id/discover
 *                                                           list an org connector's repositories (usableBy or an administrator;
 *                                                           the listing runs in the CodeMap extension, RM-5)
 *
 * Attach, unregister and erase are ALSO change requests on the universal
 * doors (`knowledge.repository_attach | _unregister | _erase`, filed on
 * POST /approvals/requests or POST /delegation/access-requests and decided on
 * /approvals), which is the only way a Connector or an Agent asks for them.
 *
 * The scope map gives each route its ceiling (`knowledge-repositories:read`,
 * `:write`, `:admin`); the handlers add the record and target authority, the
 * login-session and step-up rules, and the concealment. A refused ACT is
 * audited as denied (awaited before the answer); a refused read is not.
 * MCP, the dashboard and the CLI reach these verbs in slice RM-5 (E537).
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { knowledgeAccountPrincipalId } from '../services/KnowledgeArmEvaluator';
import { ROOT_SCOPE } from '../utils/scopeMap';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure, logCaughtWarning } from '../utils/secretSafeLog';
import { auditService } from '../services/AuditService';
import { auditActorFromRequest } from '../utils/auditActor';
import { administratorSessionOf, isLoginSessionKind, type AdministratorAct } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { StepUpError } from '../services/StepUpService';
import { pool } from '../db/connection';
import {
  KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE, KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE, KNOWLEDGE_REPOSITORY_AUDIT,
  KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, KnowledgeRepositoryError, forgeCredentialView, forgeHostView, knowledgeRepositoryService,
  type RepositoryActor,
} from '../services/KnowledgeRepositoryService';

export const knowledgeRepositoriesRouter = Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The administrator-session classification's codes for the declarations (design section 3.3). */
export const FORGE_DECLARATION_ACT: AdministratorAct = {
  description: 'Declaring a forge host or credential',
  requiresSession: 'FORGE_DECLARATION_REQUIRES_SESSION',
  requiresAdministrator: 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
};

/** The acting principal's server-derived facts, or null when no Account stands behind it. */
export function repositoryActorOf(req: AuthRequest): RepositoryActor | null {
  const principalId = req.principal?.id;
  const accountId = knowledgeAccountPrincipalId(req);
  if (!principalId || !accountId) return null;
  const loginSession = isLoginSessionKind(req.authMethod);
  const administratorSession = loginSession && (Boolean(req.scopes?.includes(ROOT_SCOPE)) || administratorSessionOf({
    authMethod: req.authMethod, handle: req.userId, principalRole: req.principal?.role ?? null, sessionRole: req.sessionRole ?? null,
  }, resolveActorRole, FORGE_DECLARATION_ACT).ok);
  return {
    principalId: String(principalId).toLowerCase(), accountId: String(accountId).toLowerCase(), scopes: req.scopes ?? null,
    loginSession, administratorSession, authorization: actorFromRequest(req), audit: auditActorFromRequest(req),
  };
}

/** The store's own refusals (migration 178), each answered by its code with a FIXED sentence (never the driver's text). */
const STORE_REFUSALS: Readonly<Record<string, { status: number; message: string }>> = {
  REPOSITORY_LOCKED: { status: 422, message: 'url, branch and credentialRef are immutable once the record is attached or has a pending attach request' },
  REPOSITORY_CEILING: { status: 422, message: "The target lies outside the audience ceiling of the record's credential" },
  REPOSITORY_UNREGISTERED: { status: 409, message: 'This knowledge repository is unregistered' },
  // Migration 202 (CodeMap v2 RM-1b, R2-N2): the owner's shape.
  REPOSITORY_OWNER_INVALID: { status: 422, message: 'A knowledge repository is owned by an active person Account' },
};

/** A check_violation raised by migration 178's or 202's triggers, as a typed refusal; anything else unchanged. */
export function storeRefusal(e: unknown): unknown {
  const error = e as { code?: unknown; message?: unknown };
  if (error?.code !== '23514' || typeof error.message !== 'string') return e;
  const code = /^(REPOSITORY_LOCKED|REPOSITORY_CEILING|REPOSITORY_UNREGISTERED|REPOSITORY_OWNER_INVALID)\b/.exec(error.message)?.[1];
  if (!code) return e;
  return new KnowledgeRepositoryError(STORE_REFUSALS[code].status, code, STORE_REFUSALS[code].message);
}

function refusalCode(e: unknown): string | null {
  if (e instanceof KnowledgeRepositoryError) return e.code;
  if (e instanceof StepUpError) return e.code;
  return null;
}

async function auditDenied(req: AuthRequest, action: string, resourceType: string, resourceId: string | null, code: string): Promise<void> {
  await auditService.record({
    action, actor: auditActorFromRequest(req), outcome: 'denied', resourceType, resourceId,
    metadata: { refusal: code, authMethod: req.authMethod ?? 'unknown' },
  }).catch((err) => logCaughtWarning('[Knowledge repositories] refusal audit write failed:', err));
}

type Handler = (actor: RepositoryActor, req: AuthRequest) => Promise<Record<string, unknown>>;

/**
 * One route: the actor, the handler, the answer. `act` names the audit action
 * a refusal is recorded under (a read passes none: a refused read changes
 * nothing). A typed refusal answers by name, its denied audit row written
 * first; anything else is a 500 with an error id.
 */
function route(handler: Handler, act?: { action: string; resourceType: string; resourceId?: (req: AuthRequest) => string | null }, status = 200) {
  return async (req: AuthRequest, res: Response): Promise<void> => {
    res.set('Cache-Control', 'private, no-store');
    const resourceId = act?.resourceId ? act.resourceId(req) : null;
    try {
      const actor = repositoryActorOf(req);
      if (!actor) {
        if (act) await auditDenied(req, act.action, act.resourceType, resourceId, 'PRINCIPAL_REQUIRED');
        res.status(403).json({ success: false, error: 'Refused', code: 'PRINCIPAL_REQUIRED', message: 'This route needs a principal acting for an active Account' });
        return;
      }
      let result: Record<string, unknown>;
      try {
        result = await handler(actor, req);
      } catch (inner) {
        throw storeRefusal(inner);
      }
      res.status(status).json({ success: true, ...result });
    } catch (e) {
      const code = refusalCode(e);
      if (code && act) await auditDenied(req, act.action, act.resourceType, resourceId, code);
      if (e instanceof KnowledgeRepositoryError) {
        res.status(e.status).json({
          success: false,
          error: e.status === 503 ? 'Unavailable' : 'Refused',
          code: e.code,
          message: e.message,
          ...(e.field ? { field: e.field } : {}),
          ...(e.details ?? {}),
        });
        return;
      }
      if (e instanceof StepUpError) {
        res.status(e.status).json({ success: false, error: 'Refused', code: e.code, message: e.message, ...(e.challenge ? { stepUp: e.challenge } : {}) });
        return;
      }
      const errorId = logCaughtFailure('[Knowledge repositories] request failed:', e);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to process the knowledge repository request', undefined, { errorId });
    }
  };
}

const idParam = (name: string) => (req: AuthRequest): string | null => {
  const value = String(req.params[name] ?? '');
  return UUID.test(value) ? value.toLowerCase() : null;
};

// ── declarations (before /:id) ──────────────────────────────────────────────
knowledgeRepositoriesRouter.get('/forge-hosts', route(async () => ({
  forgeHosts: (await knowledgeRepositoryService.forgeHosts(pool)).map(forgeHostView),
})));
knowledgeRepositoriesRouter.post('/forge-hosts', route(async (actor, req) => ({
  forgeHost: await knowledgeRepositoryService.declareHost(actor, req.body),
}), { action: KNOWLEDGE_REPOSITORY_AUDIT.hostDeclare, resourceType: KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE }, 201));
knowledgeRepositoriesRouter.patch('/forge-hosts/:id', route(async (actor, req) => ({
  forgeHost: await knowledgeRepositoryService.changeHost(actor, req.params.id, req.body),
}), { action: KNOWLEDGE_REPOSITORY_AUDIT.hostChange, resourceType: KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE, resourceId: idParam('id') }));
knowledgeRepositoriesRouter.get('/forge-credentials', route(async () => ({
  forgeCredentials: (await knowledgeRepositoryService.forgeCredentials(pool)).map(forgeCredentialView),
})));
knowledgeRepositoriesRouter.post('/forge-credentials', route(async (actor, req) => ({
  forgeCredential: await knowledgeRepositoryService.declareCredential(actor, req.body),
}), { action: KNOWLEDGE_REPOSITORY_AUDIT.credentialDeclare, resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE }, 201));
knowledgeRepositoriesRouter.patch('/forge-credentials/:id', route(async (actor, req) => ({
  forgeCredential: await knowledgeRepositoryService.changeCredential(actor, req.params.id, req.body),
}), { action: KNOWLEDGE_REPOSITORY_AUDIT.credentialChange, resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE, resourceId: idParam('id') }));
// CodeMap v2 RM-1b (section 4.2, B5): an org connector's repository listing, usableBy-gated.
knowledgeRepositoriesRouter.post('/forge-credentials/:id/discover', route(async (actor, req) => (
  knowledgeRepositoryService.discover(actor, req.params.id, req.body)
), { action: KNOWLEDGE_REPOSITORY_AUDIT.credentialDiscover, resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE, resourceId: idParam('id') }));

// ── records ─────────────────────────────────────────────────────────────────
knowledgeRepositoriesRouter.get('/', route(async (actor, req) => {
  const serviceId = typeof req.query.serviceId === 'string' && UUID.test(req.query.serviceId) ? req.query.serviceId.toLowerCase() : null;
  if (req.query.serviceId !== undefined && !serviceId) {
    throw new KnowledgeRepositoryError(400, 'REPOSITORY_FIELD_INVALID', 'serviceId must be a UUID when it is given', 'serviceId');
  }
  const hasLimit = req.query.limit !== undefined;
  const hasOffset = req.query.offset !== undefined;
  if (!hasLimit && !hasOffset) {
    return { repositories: await knowledgeRepositoryService.list(actor, { serviceId }) };
  }
  const parseQueryInt = (raw: unknown, field: 'limit' | 'offset', fallback: number, min: number, max: number): number => {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
      throw new KnowledgeRepositoryError(400, 'REPOSITORY_FIELD_INVALID', `${field} must be an integer from ${min} to ${max}`, field);
    }
    const parsed = Number(raw.trim());
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new KnowledgeRepositoryError(400, 'REPOSITORY_FIELD_INVALID', `${field} must be an integer from ${min} to ${max}`, field);
    }
    return parsed;
  };
  const limit = parseQueryInt(req.query.limit, 'limit', 50, 1, 200);
  const offset = parseQueryInt(req.query.offset, 'offset', 0, 0, 100_000);
  return knowledgeRepositoryService.listPaged(actor, { serviceId, limit, offset });
}));
knowledgeRepositoriesRouter.post('/', route(async (actor, req) => ({
  repository: await knowledgeRepositoryService.register(actor, req.body),
}), { action: KNOWLEDGE_REPOSITORY_AUDIT.register, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE }, 201));
knowledgeRepositoriesRouter.get('/:id', route(async (actor, req) => ({
  repository: await knowledgeRepositoryService.get(actor, req.params.id),
})));
knowledgeRepositoriesRouter.patch('/:id', route(async (actor, req) => ({
  repository: await knowledgeRepositoryService.update(actor, req.params.id, req.body),
}), { action: KNOWLEDGE_REPOSITORY_AUDIT.update, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: idParam('id') }));
knowledgeRepositoriesRouter.post('/:id/attachments', route(async (actor, req) => (
  knowledgeRepositoryService.attachDirect(actor, req.params.id, req.body)
), { action: KNOWLEDGE_REPOSITORY_AUDIT.attachDecide, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: idParam('id') }, 201));
knowledgeRepositoriesRouter.delete('/:id/attachments/:attachmentId', route(async (actor, req) => (
  knowledgeRepositoryService.detach(actor, req.params.id, req.params.attachmentId)
), { action: KNOWLEDGE_REPOSITORY_AUDIT.detach, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: idParam('id') }));
knowledgeRepositoriesRouter.post('/:id/unregister', route(async (actor, req) => (
  knowledgeRepositoryService.unregisterDirect(actor, req.params.id, req.body)
), { action: KNOWLEDGE_REPOSITORY_AUDIT.unregister, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: idParam('id') }));
// CodeMap v2 RM-1b (sections 4.3 and 5.5): Rebuild now, behind the CS-1..5 step-up `knowledge.repository.rebuild`.
knowledgeRepositoriesRouter.post('/:id/rebuild', route(async (actor, req) => (
  knowledgeRepositoryService.rebuildDirect(actor, req.params.id, req.body)
), { action: KNOWLEDGE_REPOSITORY_AUDIT.rebuild, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: idParam('id') }, 202));

export default knowledgeRepositoriesRouter;
