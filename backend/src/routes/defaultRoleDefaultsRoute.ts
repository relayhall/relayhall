import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { auditService } from '../services/AuditService';
import { executionDriftService } from '../services/ExecutionDriftService';
import { feedEventService } from '../services/FeedEventService';
import { objectRoleService } from '../services/ObjectRoleService';
import { administratorSessionOf, isLoginSessionKind, type AdministratorAct } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { roleCeiling } from '../services/AuthorizationService';
import { auditActorFromRequest } from '../utils/auditActor';
import { sendApiError } from '../utils/apiErrors';
import { sendVerifierProfileMismatch } from '../services/VerifierProfileConnector';
import { RequestFaultError } from '../utils/httpErrors';
import { readIfMatchHeader } from '../utils/ifMatchHeader';
import { ProfileValidationError } from '../utils/executionProfile';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { scopesSatisfy } from '../utils/scopeMap';
import {
  canReadConnectorServiceIfEnforced,
  connectorSelectabilityService,
  serviceIdForPrincipal,
} from '../services/ConnectorSelectabilityService';
import { actorFromRequest, DEFAULT_VERIFIER_POINT_REFUSED } from '../middleware/sharedAuthorization';
import {
  DEFAULT_SCOPE_PROFILE_ROLES,
  type DefaultScopeProfileRole,
  taskRoleProfileService,
  validateRoleProfileInput,
} from '../services/TaskRoleProfileService';
import type { WarrantCallerContext } from '../services/RolePermissionService';

export type ScopeDefaultTarget = 'project' | 'phase';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_SHEPHERD_ACT: AdministratorAct = {
  description: 'Setting a default Shepherd',
  requiresSession: 'SESSION_ONLY',
  requiresAdministrator: 'DEFAULT_SHEPHERD_REQUIRES_OWNER',
};

const DEFAULT_WORKER_ACT: AdministratorAct = {
  description: 'Setting a default Worker',
  requiresSession: 'SESSION_ONLY',
  requiresAdministrator: 'DEFAULT_WORKER_REQUIRES_OWNER',
};

const DEFAULT_ROLE_PROFILE_ACT: AdministratorAct = {
  description: 'Setting a default role profile',
  requiresSession: 'SESSION_ONLY',
  requiresAdministrator: 'DEFAULT_ROLE_PROFILE_REQUIRES_OWNER',
};

function ifMatch(req: Request): string {
  return readIfMatchHeader(req);
}

function warrantCallerFromRequest(req: AuthRequest): WarrantCallerContext {
  const topLink = req.authorizationActor?.delegation?.links?.[0];
  return {
    principalId: req.principal?.id ?? null,
    principalKind: topLink?.kind ?? req.principal?.kind ?? null,
    legacyIdentity: Boolean(topLink?.legacyIdentity),
    authMethod: req.authMethod ?? null,
    isRoot: Boolean(req.scopes?.includes('root')),
  };
}

async function lockScopeRow(client: PoolClient, target: ScopeDefaultTarget, id: string): Promise<any> {
  const found = target === 'project'
    ? await client.query(
      `SELECT p.id, p.id AS project_id, p.status, p.revision, p.default_shepherd_principal_id, p.default_worker_principal_id,
              p.owner_principal_id, o.kind AS owner_kind
         FROM projects p LEFT JOIN principals o ON o.id = p.owner_principal_id
        WHERE p.id = $1 FOR UPDATE OF p`,
      [id],
    )
    : await client.query(
      `SELECT ph.id, ph.project_id, ph.status, ph.revision, ph.default_shepherd_principal_id, ph.default_worker_principal_id,
              p.owner_principal_id, o.kind AS owner_kind
         FROM phases ph JOIN projects p ON p.id = ph.project_id
         LEFT JOIN principals o ON o.id = p.owner_principal_id
        WHERE ph.id = $1 FOR UPDATE OF ph`,
      [id],
    );
  const row = found.rows[0];
  if (!row) {
    throw new RequestFaultError(404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
      `${target === 'project' ? 'Project' : 'Phase'} not found`);
  }
  return row;
}

async function hasScopeStanding(
  client: PoolClient,
  authReq: AuthRequest,
  target: ScopeDefaultTarget,
  id: string,
  row: any,
  act: AdministratorAct,
): Promise<'root' | 'administrator' | 'owner' | null> {
  if (authReq.scopes?.includes('root')) return 'root';
  const admin = administratorSessionOf({
    authMethod: authReq.authMethod,
    handle: authReq.userId,
    principalRole: authReq.principal?.role ?? null,
    sessionRole: authReq.sessionRole ?? null,
  }, resolveActorRole, act);
  if (admin.ok) return 'administrator';
  const actorRole = resolveActorRole({
    handle: authReq.userId ?? authReq.principal?.handle ?? '',
    principalRole: authReq.principal?.role ?? null,
    sessionRole: authReq.sessionRole ?? null,
  });
  if (
    row.owner_kind === 'human' &&
    row.owner_principal_id &&
    authReq.principal?.id &&
    String(row.owner_principal_id) === authReq.principal.id &&
    roleCeiling(actorRole) >= 2
  ) {
    return 'owner';
  }
  const delegated = await objectRoleService.hasDelegatedAdminInTx(
    client,
    {
      principalId: authReq.principal?.id ?? null,
      authMethod: authReq.authMethod,
      sessionId: authReq.sessionId ?? null,
      sessionRole: authReq.sessionRole ?? null,
      scopes: authReq.scopes ?? null,
      handle: authReq.userId ?? authReq.principal?.handle ?? 'unknown',
    },
    target,
    id,
  );
  return delegated ? 'owner' : null;
}

export async function listDefaultShepherdCandidates(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id ?? '');
  if (!UUID.test(id)) {
    sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'Project not found');
    return;
  }
  try {
    const project = await pool.query('SELECT id FROM projects WHERE id = $1', [id]);
    if (project.rows.length === 0) {
      sendApiError(res, 404, 'PROJECT_NOT_FOUND', 'Project not found');
      return;
    }
    const rows = await pool.query(
      `SELECT p.id, p.kind, p.handle, p.display_name, p.parent_principal_id
         FROM principals p
        WHERE p.status = 'active'
          AND NOT p.legacy_identity
          AND p.bound_task_id IS NULL
          AND (
            (p.kind = 'human' AND p.parent_principal_id IS NULL)
            OR p.kind = 'group'
            OR (p.kind = 'service' AND EXISTS (
              SELECT 1 FROM services s
               WHERE s.principal_id = p.id AND s.kind = 'connector' AND s.status = 'published'
            ))
          )
        ORDER BY lower(COALESCE(p.display_name, p.handle)), p.id`,
    );
    res.json({
      success: true,
      candidates: rows.rows.map((r) => ({
        id: String(r.id),
        kind: String(r.kind),
        handle: String(r.handle),
        displayName: r.display_name ?? null,
        // Card c081e504 (additive): the Account a Connector sits under, for
        // the shared identity picker's tree.
        parentPrincipalId: r.parent_principal_id ? String(r.parent_principal_id) : null,
      })),
    });
  } catch (error) {
    const errorId = logCaughtFailure('[Default Shepherd] candidates read failed', error);
    sendApiError(res, 503, 'DEFAULT_SHEPHERD_UNAVAILABLE', 'The default Shepherd candidates could not be read', undefined, { errorId });
  }
}

export async function setDefaultShepherd(req: Request, res: Response, target: ScopeDefaultTarget): Promise<void> {
  const authReq = req as AuthRequest;
  const id = String(req.params.id ?? '');
  if (!isLoginSessionKind(authReq.authMethod)) {
    res.status(403).json({
      success: false,
      code: 'SESSION_ONLY',
      error: 'Setting a default Shepherd is a login-session act on the owner plane: bearer credentials never perform it.',
    });
    return;
  }
  if (!authReq.principal?.id) {
    sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => key !== 'principalId');
  if (unknown) {
    sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field '${unknown}' in request body`, undefined, { field: unknown });
    return;
  }
  if (!('principalId' in body) || (body.principalId !== null && (typeof body.principalId !== 'string' || !UUID.test(body.principalId)))) {
    sendApiError(res, 422, 'INVALID_DEFAULT_SHEPHERD', 'principalId must be a principal UUID, or null to clear the default',
      undefined, { field: 'principalId' });
    return;
  }
  const next = body.principalId === null ? null : String(body.principalId).toLowerCase();
  const revision = ifMatch(req);
  if (!revision) {
    sendApiError(res, 400, 'REVISION_REQUIRED', 'The last observed revision is required (If-Match)');
    return;
  }
  if (!UUID.test(id)) {
    sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
      `${target === 'project' ? 'Project' : 'Phase'} not found`);
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await lockScopeRow(client, target, id);
    const standing = res.locals[DEFAULT_VERIFIER_POINT_REFUSED] === true
      ? null
      : await hasScopeStanding(client, authReq, target, id, row, DEFAULT_SHEPHERD_ACT);
    if (!standing) {
      throw new RequestFaultError(403, 'DEFAULT_SHEPHERD_REQUIRES_OWNER',
        'Setting a default Shepherd requires root, an administrator session, or the Project owner');
    }
    if (String(row.revision) !== revision) {
      throw new RequestFaultError(target === 'project' ? 412 : 409, 'REVISION_MISMATCH',
        `The ${target === 'project' ? 'Project' : 'Phase'} changed since it was last read; reload and retry`);
    }
    if (row.status === 'archived') {
      throw new RequestFaultError(409, target === 'project' ? 'PROJECT_ARCHIVED' : 'PHASE_ARCHIVED',
        `The ${target === 'project' ? 'Project' : 'Phase'} is archived and read-only; restore it first`);
    }
    if (next) {
      const cand = await client.query(
        'SELECT id, kind, status, bound_task_id, legacy_identity FROM principals WHERE id = $1',
        [next],
      );
      const p = cand.rows[0];
      if (
        !p
        || p.status !== 'active'
        || (p.kind !== 'human' && p.kind !== 'service' && p.kind !== 'group')
        || p.bound_task_id
        || p.legacy_identity
      ) {
        throw new RequestFaultError(422, 'INVALID_DEFAULT_SHEPHERD',
          'Default Shepherd must be an active person Account, active Group, or Service/Connector principal');
      }
      const svcId = p.kind === 'service' ? await serviceIdForPrincipal(client, next) : null;
      if (svcId && !(await canReadConnectorServiceIfEnforced(client, actorFromRequest(authReq), svcId))) {
        throw new RequestFaultError(422, 'INVALID_DEFAULT_SHEPHERD',
          'Default Shepherd must be an active person Account or Service/Connector principal');
      }
      if (p.kind === 'service' && !scopesSatisfy(authReq.scopes, 'services:invoke')) {
        throw new RequestFaultError(403, 'SERVICE_INVOKE_REQUIRED',
          'Naming a Connector Service as default Shepherd requires services:invoke or root');
      }
      if (svcId) {
        const ev = await connectorSelectabilityService.evaluateNaming(client, {
          targetType: target,
          targetId: id,
          role: 'shepherd',
          serviceId: svcId,
          actor: actorFromRequest(authReq),
          authMethod: authReq.authMethod,
          scopes: authReq.scopes ?? null,
          sessionRole: authReq.sessionRole ?? null,
          auditActor: auditActorFromRequest(authReq),
          beforeServiceId: row.default_shepherd_principal_id ? await serviceIdForPrincipal(client, String(row.default_shepherd_principal_id)) : null,
        });
        if (ev.isConnector) {
          if (ev.outcome === 'conceal_nonexistent') {
            throw new RequestFaultError(422, 'INVALID_DEFAULT_SHEPHERD',
              'Default Shepherd must be an active person Account or Service/Connector principal');
          }
          if (ev.outcome === 'needs_approval') {
            await client.query('ROLLBACK');
            const pClient = await pool.connect();
            try {
              await pClient.query('BEGIN');
              const approvalId = await connectorSelectabilityService.fileSelectionProposalInTx(pClient, {
                targetType: target,
                targetId: id,
                role: 'shepherd',
                serviceId: ev.service.id,
                beforeServiceId: ev.beforeServiceId,
                requesterPrincipalId: authReq.principal.id,
                authMethod: authReq.authMethod,
                sessionId: authReq.sessionId ?? null,
                actor: auditActorFromRequest(authReq),
              });
              await pClient.query('COMMIT');
              res.status(202).json({ success: true, pendingApproval: { role: 'shepherd', approvalId } });
              return;
            } catch (err) {
              await pClient.query('ROLLBACK').catch(() => undefined);
              throw err;
            } finally {
              pClient.release();
            }
          }
          (row as any).__shepherdSelectability = ev;
        }
      }
    }

    const previous = row.default_shepherd_principal_id ? String(row.default_shepherd_principal_id) : null;
    if (previous !== next) {
      await taskRoleProfileService.clearDefaultRoleProfileWarrant(
        client,
        target,
        id,
        'shepherd',
        authReq.principal.id,
      );
    }
    const updated = target === 'project'
      ? await client.query(
        `UPDATE projects SET default_shepherd_principal_id = $2, revision = gen_random_uuid(), updated_at = NOW()
          WHERE id = $1 RETURNING id, revision, default_shepherd_principal_id`,
        [id, next],
      )
      : await client.query(
        `UPDATE phases SET default_shepherd_principal_id = $2, revision = gen_random_uuid(), updated_at = NOW()
          WHERE id = $1 RETURNING id, revision, default_shepherd_principal_id`,
        [id, next],
      );
    const projectId = String(row.project_id);
    await auditService.record({
      action: `${target}.default_shepherd.set`,
      actor: auditActorFromRequest(authReq),
      resourceType: target,
      resourceId: String(row.id),
      metadata: { previous, next, projectId, phaseId: target === 'phase' ? String(row.id) : null, standing },
    }, client);
    await feedEventService.emit(client, {
      name: target === 'project' ? 'project.updated' : 'phase.updated',
      objectType: target,
      objectId: String(row.id),
      actorPrincipalId: authReq.principal.id,
      actorHandle: authReq.userId ?? authReq.principal.handle ?? null,
      projectId,
      payload: { fields: ['defaultShepherdPrincipalId'] },
    });
    if (next && (row as any).__shepherdSelectability?.isConnector && (row as any).__shepherdSelectability.outcome === 'allowed') {
      const ev = (row as any).__shepherdSelectability;
      await connectorSelectabilityService.writeNaming(client, {
        targetType: target,
        targetId: id,
        role: 'shepherd',
        serviceId: ev.service.id,
        namedByPrincipalId: ev.namedByPrincipalId,
        basis: ev.basis,
        approvalId: ev.approvalId,
      });
      await connectorSelectabilityService.supersedePendingProposals(client, {
        targetType: target, targetId: id, role: 'shepherd', actor: auditActorFromRequest(authReq), exceptApprovalId: ev.approvalId ?? null,
      });
    } else if (!next || !(row as any).__shepherdSelectability?.isConnector) {
      await connectorSelectabilityService.clearNaming(client, target, id, 'shepherd');
      await connectorSelectabilityService.supersedePendingProposals(client, {
        targetType: target, targetId: id, role: 'shepherd', actor: auditActorFromRequest(authReq),
      });
    }
    await client.query('COMMIT');
    res.json({
      success: true,
      [target]: {
        id: String(updated.rows[0].id),
        ...(target === 'phase' ? { projectId } : {}),
        defaultShepherdPrincipalId: updated.rows[0].default_shepherd_principal_id ?? null,
        revision: String(updated.rows[0].revision),
      },
      previousDefaultShepherdPrincipalId: previous,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof RequestFaultError) {
      const errField = (error as { field?: string }).field;
      sendApiError(res, error.status, error.code, error.message, undefined, errField ? { field: errField } : undefined);
      return;
    }
    const errorId = logCaughtFailure('[Default Shepherd] write failed', error);
    sendApiError(res, 503, 'DEFAULT_SHEPHERD_UNAVAILABLE', 'The default Shepherd could not be set', undefined, { errorId });
  } finally {
    client.release();
  }
}

export async function getDefaultRoleProfiles(req: Request, res: Response, target: ScopeDefaultTarget): Promise<void> {
  const id = String(req.params.id ?? '');
  if (!UUID.test(id)) {
    sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
      `${target === 'project' ? 'Project' : 'Phase'} not found`);
    return;
  }
  try {
    const exists = await pool.query(`SELECT id FROM ${target === 'project' ? 'projects' : 'phases'} WHERE id = $1`, [id]);
    if (exists.rows.length === 0) {
      sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
        `${target === 'project' ? 'Project' : 'Phase'} not found`);
      return;
    }
    const profiles = await taskRoleProfileService.getScopeDefaultRoleProfiles(target, id, pool, warrantCallerFromRequest(req as AuthRequest));
    // Card e8abb985 OL-2c (design §2.3, §4.4): the defaults panel's drift
    // block, per reader (C2: descriptor detail only for a reader of the Connector).
    const needsAdjustment = await executionDriftService.readScopeDefaultsNeedsAdjustment(
      pool, target, id, actorFromRequest(req as AuthRequest),
    );
    res.json({ success: true, profiles, needsAdjustment });
  } catch (error) {
    const errorId = logCaughtFailure('[Default Role Profiles] read failed', error);
    sendApiError(res, 503, 'DEFAULT_ROLE_PROFILES_UNAVAILABLE', 'Default role profiles could not be read', undefined, { errorId });
  }
}

/** What one default role profile write did (the route answers it; the bulk remap collects it). */
export interface DefaultRoleProfileWriteResult {
  saved: Awaited<ReturnType<typeof taskRoleProfileService.setScopeDefaultRoleProfile>>;
  revision: string;
  warnings: any[];
}

/**
 * The default role profile WRITER, inside the caller's transaction (card
 * e8abb985 OL-4, Amendment 1 A4): lock the scope row, the owner standing, the
 * revision, the archived check, validation, the Connector naming, the full
 * replace, the revision rotation, the audit row and the feed event - every
 * step `PUT /{projects|phases}/:id/default-role-profiles/:role` takes, in the
 * same order. A naming that needs an approval is answered as `pending` (the
 * route files the proposal in its own transaction; the bulk remap refuses the
 * item). `body` is the whole profile (a full replace), `null`/`{}` clears it.
 */
export async function writeDefaultRoleProfileInTx(
  client: PoolClient,
  authReq: AuthRequest,
  target: ScopeDefaultTarget,
  id: string,
  roleParam: DefaultScopeProfileRole,
  body: unknown,
  revision: string,
): Promise<{ pending: { ev: any; normalized: any } } | { pending: null; result: DefaultRoleProfileWriteResult }> {
  const actor = actorFromRequest(authReq);
  const row = await lockScopeRow(client, target, id);
  const standing = await hasScopeStanding(client, authReq, target, id, row, DEFAULT_ROLE_PROFILE_ACT);
  if (!standing) {
    throw new RequestFaultError(403, 'DEFAULT_ROLE_PROFILE_REQUIRES_OWNER',
      'Setting a default role profile requires root, an administrator session, or the Project owner');
  }
  if (String(row.revision) !== revision) {
    throw new RequestFaultError(target === 'project' ? 412 : 409, 'REVISION_MISMATCH',
      `The ${target === 'project' ? 'Project' : 'Phase'} changed since it was last read; reload and retry`);
  }
  if (row.status === 'archived') {
    throw new RequestFaultError(409, target === 'project' ? 'PROJECT_ARCHIVED' : 'PHASE_ARCHIVED',
      `The ${target === 'project' ? 'Project' : 'Phase'} is archived and read-only; restore it first`);
  }
  const isClear = body === null || (typeof body === 'object' && Object.keys(body as object).length === 0);
  const normalized = isClear
    ? null
    : await validateRoleProfileInput(client, roleParam, body, actor, `defaultRoleProfiles.${roleParam}`);
  const defaultReceipt: { warnings: any[] } = { warnings: [] };
  let namingInfo: { basis: any; approvalId?: string | null; namedByPrincipalId?: string | null; auditActor?: any; warrantCaller?: WarrantCallerContext; receipt?: { warnings: any[] } } | undefined;
  const warrantCaller = warrantCallerFromRequest(authReq);
  if (normalized?.serviceId) {
    const ev = await connectorSelectabilityService.evaluateNaming(client, {
      targetType: target,
      targetId: id,
      role: roleParam,
      serviceId: normalized.serviceId,
      actor,
      authMethod: authReq.authMethod,
      scopes: authReq.scopes ?? null,
      sessionRole: authReq.sessionRole ?? null,
      auditActor: auditActorFromRequest(authReq),
      profileTarget: true,
    });
    if (ev.isConnector) {
      if (ev.outcome === 'conceal_nonexistent') {
        throw new ProfileValidationError(422, 'PROFILE_SERVICE_NOT_FOUND', 'executionProfile.serviceId names no registered Service', `defaultRoleProfiles.${roleParam}.serviceId`);
      }
      if (ev.outcome === 'needs_approval') return { pending: { ev, normalized } };
      namingInfo = {
        basis: ev.basis,
        approvalId: ev.approvalId,
        namedByPrincipalId: ev.namedByPrincipalId,
        auditActor: auditActorFromRequest(authReq),
        warrantCaller,
        receipt: defaultReceipt,
      };
    }
  }
  if (!namingInfo && normalized) {
    namingInfo = { basis: 'owner', auditActor: auditActorFromRequest(authReq), warrantCaller, receipt: defaultReceipt };
  }
  const saved = await taskRoleProfileService.setScopeDefaultRoleProfile(client, target, id, roleParam, normalized, authReq.principal!.id, namingInfo);
  let syncedDefaultWorkerSql = '';
  const rotParams: unknown[] = [id];
  if (roleParam === 'implementer') {
    if (saved?.serviceId) {
      const svcPrincipal = await client.query('SELECT principal_id::text AS pid FROM services WHERE id = $1::uuid', [saved.serviceId]);
      if (svcPrincipal.rows[0]?.pid) {
        rotParams.push(String(svcPrincipal.rows[0].pid));
        syncedDefaultWorkerSql = `, default_worker_principal_id = $${rotParams.length}`;
      }
    } else if (saved === null && row.default_worker_principal_id) {
      const prevWorker = await client.query('SELECT kind FROM principals WHERE id = $1::uuid', [row.default_worker_principal_id]);
      if (prevWorker.rows[0]?.kind === 'service') {
        syncedDefaultWorkerSql = ', default_worker_principal_id = NULL';
      }
    }
  }
  const rot = await client.query(
    `UPDATE ${target === 'project' ? 'projects' : 'phases'} SET revision = gen_random_uuid()${syncedDefaultWorkerSql}, updated_at = NOW() WHERE id = $1 RETURNING revision`,
    rotParams,
  );
  const projectId = String(row.project_id);
  await auditService.record({
    action: `${target}.default_role_profile.set`,
    actor: auditActorFromRequest(authReq),
    resourceType: target,
    resourceId: id,
    metadata: { role: roleParam, cleared: saved === null, projectId, phaseId: target === 'phase' ? id : null, standing },
  }, client);
  await feedEventService.emit(client, {
    name: target === 'project' ? 'project.updated' : 'phase.updated',
    objectType: target,
    objectId: id,
    actorPrincipalId: authReq.principal!.id,
    actorHandle: authReq.userId ?? authReq.principal!.handle ?? null,
    projectId,
    payload: { fields: ['defaultRoleProfiles'] },
  });
  return { pending: null, result: { saved, revision: String(rot.rows[0].revision), warnings: defaultReceipt.warnings } };
}

export async function setDefaultRoleProfile(req: Request, res: Response, target: ScopeDefaultTarget): Promise<void> {
  const authReq = req as AuthRequest;
  const id = String(req.params.id ?? '');
  const roleParam = String(req.params.role ?? '') as DefaultScopeProfileRole;
  if (!isLoginSessionKind(authReq.authMethod)) {
    res.status(403).json({
      success: false,
      code: 'SESSION_ONLY',
      error: 'Setting a default role profile is a login-session act on the owner plane.',
    });
    return;
  }
  if (!authReq.principal?.id) {
    sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
    return;
  }
  if (!(DEFAULT_SCOPE_PROFILE_ROLES as readonly string[]).includes(roleParam)) {
    sendApiError(res, 422, 'INVALID_PROFILE_ROLE', `role must be one of: ${DEFAULT_SCOPE_PROFILE_ROLES.join(', ')}`);
    return;
  }
  const revision = ifMatch(req);
  if (!revision) {
    sendApiError(res, 400, 'REVISION_REQUIRED', 'The last observed revision is required (If-Match)');
    return;
  }
  if (!UUID.test(id)) {
    sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
      `${target === 'project' ? 'Project' : 'Phase'} not found`);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const written = await writeDefaultRoleProfileInTx(client, authReq, target, id, roleParam, req.body, revision);
    if (written.pending) {
      const { ev, normalized } = written.pending;
      await client.query('ROLLBACK');
      const pClient = await pool.connect();
      try {
        await pClient.query('BEGIN');
        const approvalId = await connectorSelectabilityService.fileSelectionProposalInTx(pClient, {
          targetType: target,
          targetId: id,
          role: roleParam,
          serviceId: ev.service.id,
          beforeServiceId: ev.beforeServiceId,
          profileTarget: true,
          profile: {
            descriptorVersion: normalized.descriptorVersion,
            unitRef: normalized.unitRef,
            unitInputs: normalized.unitInputs ?? {},
            options: normalized.options,
            parameters: normalized.parameters,
            model: normalized.model,
            effort: normalized.effort,
            personalityId: normalized.personalityId,
          },
          requesterPrincipalId: authReq.principal.id,
          authMethod: authReq.authMethod,
          sessionId: authReq.sessionId ?? null,
          actor: auditActorFromRequest(authReq),
        });
        await pClient.query('COMMIT');
        res.status(202).json({ success: true, pendingApproval: { role: roleParam, approvalId } });
        return;
      } catch (err) {
        await pClient.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        pClient.release();
      }
    }
    const { saved, revision: rotated, warnings } = written.result;
    await client.query('COMMIT');
    res.json({
      success: true,
      profile: saved,
      revision: rotated,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (sendVerifierProfileMismatch(res, error)) return;
    // Card db740cd6: the shared Connector validator (descriptor pin, unit
    // runnability, declared unit) refuses with ProfileValidationError; that is
    // a contract answer naming its field, never the 503 below.
    if (error instanceof ProfileValidationError) {
      res.status(error.status).json({ success: false, error: error.message, code: error.code, message: error.message, ...(error.field ? { field: error.field } : {}) });
      return;
    }
    if (error instanceof RequestFaultError) {
      const errField = (error as { field?: string }).field;
      sendApiError(res, error.status, error.code, error.message, undefined, errField ? { field: errField } : undefined);
      return;
    }
    const errorId = logCaughtFailure('[Default Role Profiles] write failed', error);
    sendApiError(res, 503, 'DEFAULT_ROLE_PROFILES_UNAVAILABLE', 'Default role profile could not be saved', undefined, { errorId });
  } finally {
    client.release();
  }
}

export async function listDefaultWorkerCandidates(
  req: Request,
  res: Response,
  target: ScopeDefaultTarget = 'project',
): Promise<void> {
  const id = String(req.params.id ?? '');
  if (!UUID.test(id)) {
    sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
      `${target === 'project' ? 'Project' : 'Phase'} not found`);
    return;
  }
  try {
    const exists = await pool.query(`SELECT id FROM ${target === 'project' ? 'projects' : 'phases'} WHERE id = $1`, [id]);
    if (exists.rows.length === 0) {
      sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
        `${target === 'project' ? 'Project' : 'Phase'} not found`);
      return;
    }
    const rows = await pool.query(
      `SELECT p.id, p.kind, p.handle, p.display_name, p.parent_principal_id
         FROM principals p
        WHERE p.status = 'active'
          AND NOT p.legacy_identity
          AND p.bound_task_id IS NULL
          AND (
            (p.kind = 'human' AND p.parent_principal_id IS NULL)
            OR p.kind = 'group'
            OR (p.kind = 'service' AND EXISTS (
              SELECT 1 FROM services s
               WHERE s.principal_id = p.id AND s.kind = 'connector' AND s.status = 'published'
            ))
          )
        ORDER BY lower(COALESCE(p.display_name, p.handle)), p.id`,
    );
    res.json({
      success: true,
      candidates: rows.rows.map((r) => ({
        id: String(r.id),
        kind: String(r.kind),
        handle: String(r.handle),
        displayName: r.display_name ?? null,
        parentPrincipalId: r.parent_principal_id ? String(r.parent_principal_id) : null,
      })),
    });
  } catch (error) {
    const errorId = logCaughtFailure('[Default Worker] candidates read failed', error);
    sendApiError(res, 503, 'DEFAULT_WORKER_UNAVAILABLE', 'The default Worker candidates could not be read', undefined, { errorId });
  }
}

export async function setDefaultWorker(req: Request, res: Response, target: ScopeDefaultTarget): Promise<void> {
  const authReq = req as AuthRequest;
  const id = String(req.params.id ?? '');
  if (!isLoginSessionKind(authReq.authMethod)) {
    res.status(403).json({
      success: false,
      code: 'SESSION_ONLY',
      error: 'Setting a default Worker is a login-session act on the owner plane: bearer credentials never perform it.',
    });
    return;
  }
  if (!authReq.principal?.id) {
    sendApiError(res, 403, 'PRINCIPAL_REQUIRED', 'This act requires a resolved principal identity');
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => key !== 'principalId');
  if (unknown) {
    sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown field '${unknown}' in request body`, undefined, { field: unknown });
    return;
  }
  if (!('principalId' in body) || (body.principalId !== null && (typeof body.principalId !== 'string' || !UUID.test(body.principalId)))) {
    sendApiError(res, 422, 'INVALID_DEFAULT_WORKER', 'principalId must be a principal UUID, or null to clear the default',
      undefined, { field: 'principalId' });
    return;
  }
  const next = body.principalId === null ? null : String(body.principalId).toLowerCase();
  const revision = ifMatch(req);
  if (!revision) {
    sendApiError(res, 400, 'REVISION_REQUIRED', 'The last observed revision is required (If-Match)');
    return;
  }
  if (!UUID.test(id)) {
    sendApiError(res, 404, target === 'project' ? 'PROJECT_NOT_FOUND' : 'PHASE_NOT_FOUND',
      `${target === 'project' ? 'Project' : 'Phase'} not found`);
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await lockScopeRow(client, target, id);
    const standing = res.locals[DEFAULT_VERIFIER_POINT_REFUSED] === true
      ? null
      : await hasScopeStanding(client, authReq, target, id, row, DEFAULT_WORKER_ACT);
    if (!standing) {
      throw new RequestFaultError(403, 'DEFAULT_WORKER_REQUIRES_OWNER',
        'Setting a default Worker requires root, an administrator session, or the Project owner');
    }
    if (String(row.revision) !== revision) {
      throw new RequestFaultError(target === 'project' ? 412 : 409, 'REVISION_MISMATCH',
        `The ${target === 'project' ? 'Project' : 'Phase'} changed since it was last read; reload and retry`);
    }
    if (row.status === 'archived') {
      throw new RequestFaultError(409, target === 'project' ? 'PROJECT_ARCHIVED' : 'PHASE_ARCHIVED',
        `The ${target === 'project' ? 'Project' : 'Phase'} is archived and read-only; restore it first`);
    }
    let workerKind: string | null = null;
    let workerSvcId: string | null = null;
    if (next) {
      const cand = await client.query(
        'SELECT id, kind, status, parent_principal_id, bound_task_id, legacy_identity FROM principals WHERE id = $1',
        [next],
      );
      const p = cand.rows[0];
      const validShape = Boolean(
        p
        && p.status === 'active'
        && !p.bound_task_id
        && !p.legacy_identity
        && ((p.kind === 'human' && !p.parent_principal_id) || p.kind === 'group' || p.kind === 'service'),
      );
      if (!validShape) {
        throw new RequestFaultError(422, 'INVALID_DEFAULT_WORKER',
          'Default Worker must be an active person Account, active Group, or Service/Connector principal');
      }
      workerKind = String(p.kind);
      workerSvcId = workerKind === 'service' ? await serviceIdForPrincipal(client, next) : null;
      if (workerKind === 'service' && !workerSvcId) {
        throw new RequestFaultError(422, 'INVALID_DEFAULT_WORKER',
          'Default Worker must be an active person Account, active Group, or Service/Connector principal');
      }
      if (workerSvcId && !(await canReadConnectorServiceIfEnforced(client, actorFromRequest(authReq), workerSvcId))) {
        throw new RequestFaultError(422, 'INVALID_DEFAULT_WORKER',
          'Default Worker must be an active person Account, active Group, or Service/Connector principal');
      }
      if (workerKind === 'service' && !scopesSatisfy(authReq.scopes, 'services:invoke')) {
        throw new RequestFaultError(403, 'SERVICE_INVOKE_REQUIRED',
          'Naming a Connector Service as default Worker requires services:invoke or root');
      }
      if (workerSvcId) {
        const ev = await connectorSelectabilityService.evaluateNaming(client, {
          targetType: target,
          targetId: id,
          role: 'implementer',
          serviceId: workerSvcId,
          actor: actorFromRequest(authReq),
          authMethod: authReq.authMethod,
          scopes: authReq.scopes ?? null,
          sessionRole: authReq.sessionRole ?? null,
          auditActor: auditActorFromRequest(authReq),
          beforeServiceId: row.default_worker_principal_id ? await serviceIdForPrincipal(client, String(row.default_worker_principal_id)) : null,
        });
        if (ev.isConnector) {
          if (ev.outcome === 'conceal_nonexistent') {
            throw new RequestFaultError(422, 'INVALID_DEFAULT_WORKER',
              'Default Worker must be an active person Account, active Group, or Service/Connector principal');
          }
          if (ev.outcome === 'needs_approval') {
            await client.query('ROLLBACK');
            const pClient = await pool.connect();
            try {
              await pClient.query('BEGIN');
              const approvalId = await connectorSelectabilityService.fileSelectionProposalInTx(pClient, {
                targetType: target,
                targetId: id,
                role: 'implementer',
                serviceId: ev.service.id,
                beforeServiceId: ev.beforeServiceId,
                requesterPrincipalId: authReq.principal.id,
                authMethod: authReq.authMethod,
                sessionId: authReq.sessionId ?? null,
                actor: auditActorFromRequest(authReq),
              });
              await pClient.query('COMMIT');
              res.status(202).json({ success: true, pendingApproval: { role: 'implementer', approvalId } });
              return;
            } catch (err) {
              await pClient.query('ROLLBACK').catch(() => undefined);
              throw err;
            } finally {
              pClient.release();
            }
          }
          (row as any).__workerSelectability = ev;
        }
      }
    }

    const previous = row.default_worker_principal_id ? String(row.default_worker_principal_id) : null;
    const updated = target === 'project'
      ? await client.query(
        `UPDATE projects SET default_worker_principal_id = $2, revision = gen_random_uuid(), updated_at = NOW()
          WHERE id = $1 RETURNING id, revision, default_worker_principal_id`,
        [id, next],
      )
      : await client.query(
        `UPDATE phases SET default_worker_principal_id = $2, revision = gen_random_uuid(), updated_at = NOW()
          WHERE id = $1 RETURNING id, revision, default_worker_principal_id`,
        [id, next],
      );

    await taskRoleProfileService.syncScopeDefaultImplementerProfileOnWorkerChange(client, {
      scopeType: target,
      scopeId: id,
      workerKind,
      workerServiceId: next ? workerSvcId : null,
      updatedByPrincipalId: authReq.principal.id,
    });

    const projectId = String(row.project_id);
    await auditService.record({
      action: `${target}.default_worker.set`,
      actor: auditActorFromRequest(authReq),
      resourceType: target,
      resourceId: String(row.id),
      metadata: { previous, next, projectId, phaseId: target === 'phase' ? String(row.id) : null, standing },
    }, client);
    await feedEventService.emit(client, {
      name: target === 'project' ? 'project.updated' : 'phase.updated',
      objectType: target,
      objectId: String(row.id),
      actorPrincipalId: authReq.principal.id,
      actorHandle: authReq.userId ?? authReq.principal.handle ?? null,
      projectId,
      payload: { fields: ['defaultWorkerPrincipalId'] },
    });
    if (next && (row as any).__workerSelectability?.isConnector && (row as any).__workerSelectability.outcome === 'allowed') {
      const ev = (row as any).__workerSelectability;
      await connectorSelectabilityService.writeNaming(client, {
        targetType: target,
        targetId: id,
        role: 'implementer',
        serviceId: ev.service.id,
        namedByPrincipalId: ev.namedByPrincipalId,
        basis: ev.basis,
        approvalId: ev.approvalId,
      });
      await connectorSelectabilityService.supersedePendingProposals(client, {
        targetType: target, targetId: id, role: 'implementer', actor: auditActorFromRequest(authReq), exceptApprovalId: ev.approvalId ?? null,
      });
    } else if (!next || !(row as any).__workerSelectability?.isConnector) {
      await connectorSelectabilityService.clearNaming(client, target, id, 'implementer');
      await connectorSelectabilityService.supersedePendingProposals(client, {
        targetType: target, targetId: id, role: 'implementer', actor: auditActorFromRequest(authReq),
      });
    }
    await client.query('COMMIT');
    res.json({
      success: true,
      [target]: {
        id: String(updated.rows[0].id),
        ...(target === 'phase' ? { projectId } : {}),
        defaultWorkerPrincipalId: updated.rows[0].default_worker_principal_id ?? null,
        revision: String(updated.rows[0].revision),
      },
      previousDefaultWorkerPrincipalId: previous,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error instanceof RequestFaultError) {
      const errField = (error as { field?: string }).field;
      sendApiError(res, error.status, error.code, error.message, undefined, errField ? { field: errField } : undefined);
      return;
    }
    const errorId = logCaughtFailure('[Default Worker] write failed', error);
    sendApiError(res, 503, 'DEFAULT_WORKER_UNAVAILABLE', 'The default Worker could not be set', undefined, { errorId });
  } finally {
    client.release();
  }
}
