import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest } from '../middleware/sharedAuthorization';
import { auditActorFromRequest } from '../utils/auditActor';
import { isLoginSessionKind, ROLE_ACT_ISSUER_ROLES } from '../utils/administratorSession';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { liveStewardRows } from '../utils/liveStewardCondition';
import {
  DELEGATED_OBJECT_ROLES,
  isDelegatedObjectRole,
  isObjectAccessType,
  isObjectRoleSharingEnabled,
  OBJECT_ROLE_TYPES,
  ROLE_RANK,
  type DelegatedObjectRole,
  type EffectiveObjectTier,
  type ObjectAccessType,
} from '../utils/objectRoleCondition';
import { RequestFaultError } from '../utils/httpErrors';
import { auditService, type AuditActor } from './AuditService';
import { feedEventService, type FeedObjectType } from './FeedEventService';
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor } from './AuthorizationService';
import { stepUpService } from './StepUpService';
import { resourceAccountControl } from './AccountControlService';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEED_OBJECT_TYPES = new Set<string>(['project', 'phase', 'task', 'report', 'skill', 'personality']);
const STANDARD_ROLES = new Set<string>(['user', 'editor', 'admin', 'operator', 'orchestrator']);

export const OBJECT_SHARE_MAX_AFFECTED = 200;
export const OBJECT_SHARE_PREVIEW_WINDOW_MS = 10_000;
export const OBJECT_SHARE_PREVIEW_MAX_REQUESTS = 30;
export const OBJECT_SHARE_STEP_UP_ACTION = 'object_share.admin';

export class ObjectRoleError extends RequestFaultError {
  constructor(
    status: number,
    code: string,
    message: string,
    readonly field?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(status, code, message);
    this.name = 'ObjectRoleError';
  }
}

export type ObjectRoleInvalidationSink = (principalIds: string[]) => void;
let objectRoleInvalidationSink: ObjectRoleInvalidationSink | null = null;
export function setObjectRoleInvalidationSink(sink: ObjectRoleInvalidationSink | null): void {
  objectRoleInvalidationSink = sink;
}

type Queryable = Pick<PoolClient, 'query'>;

export interface ShareBatchUpsert {
  subjectType: 'account' | 'group';
  subjectId: string;
  role: DelegatedObjectRole;
  expiresAt?: string | null;
}

export interface ObjectRoleAuthContext {
  principalId: string | null;
  handle: string;
  authMethod: AuthRequest['authMethod'];
  sessionId: string | null;
  sessionRole: string | null;
  scopes: string[] | null;
  actor: AuthorizationActor;
  audit: AuditActor;
}

interface ObjectMeta {
  objectType: ObjectAccessType;
  objectId: string;
  title: string;
  status: string;
  ownerPrincipalId: string | null;
  ownerKind: 'human' | 'group' | null;
  ownerHandle: string | null;
  ownerDisplayName: string | null;
  ownerRole: string | null;
  accountOwnerPrincipalId: string | null;
  projectId: string | null;
  projectName: string | null;
  projectStatus: string | null;
  projectOwnerPrincipalId: string | null;
  projectOwnerKind: 'human' | 'group' | null;
  phaseId: string | null;
  restrictedAccess: boolean;
  phaseRestrictedAccess: boolean;
  claimantPrincipalId: string | null;
  shepherdPrincipalId: string | null;
  verifierPrincipalId: string | null;
  authorPrincipalId: string | null;
  visibility: string | null;
  inheritedFromParentOwner: boolean;
}

interface V0Path {
  basis: 'global-admin' | 'direct-owner' | 'owning-group-steward' | 'object-role' | 'inherited-project-role' | 'inherited-phase-role';
  rank: number;
  tier: EffectiveObjectTier;
  expiresAt: string | null;
  sourceObjectType: ObjectAccessType;
  sourceObjectId: string;
  grantId?: string;
  groupId?: string;
  label: string;
}

interface CallerStanding {
  accountPrincipalId: string | null;
  handle: string;
  accountRoleCeiling: 'viewer' | 'standard';
  isGlobalAdmin: boolean;
  sessionAllowed: boolean;
  rank: number;
  tier: EffectiveObjectTier;
  paths: V0Path[];
  denialCode: 'OBJECT_SHARE_SESSION_ONLY' | 'ACCOUNT_ROLE_READ_ONLY' | 'OBJECT_SHARE_FORBIDDEN' | null;
}

export interface ShareDiffChange {
  accountId: string;
  handle: string;
  displayName: string | null;
  beforeTier: EffectiveObjectTier;
  afterTier: EffectiveObjectTier;
  beforeActions: string[];
  afterActions: string[];
  outcome: 'gained' | 'upgraded' | 'downgraded' | 'revoked' | 'unchanged_retained';
  survivingPaths: string[];
  beforeKnowledge?: 'read' | 'write' | 'none';
  afterKnowledge?: 'read' | 'write' | 'none';
  survivingChildCount?: number;
  authoredActiveGrantCount?: number;
}

const previewWindowBySession = new Map<string, number[]>();

function resetExpiredPreviewBuckets(nowMs: number): void {
  if (previewWindowBySession.size <= 1024) return;
  for (const [key, stamps] of previewWindowBySession.entries()) {
    if (stamps.length === 0 || stamps[stamps.length - 1] < nowMs - OBJECT_SHARE_PREVIEW_WINDOW_MS) {
      previewWindowBySession.delete(key);
    }
  }
}

function checkPreviewRateLimit(sessionKey: string): void {
  const nowMs = Date.now();
  resetExpiredPreviewBuckets(nowMs);
  const cutoff = nowMs - OBJECT_SHARE_PREVIEW_WINDOW_MS;
  const stamps = (previewWindowBySession.get(sessionKey) ?? []).filter((ts) => ts > cutoff);
  if (stamps.length >= OBJECT_SHARE_PREVIEW_MAX_REQUESTS) {
    throw new ObjectRoleError(429, 'PREVIEW_RATE_LIMITED', 'Too many sharing preview requests; wait a moment and retry');
  }
  stamps.push(nowMs);
  previewWindowBySession.set(sessionKey, stamps);
}

export function authContextOf(req: AuthRequest): ObjectRoleAuthContext {
  return {
    principalId: req.principal?.id ? String(req.principal.id).toLowerCase() : null,
    handle: req.userId ?? req.principal?.handle ?? '',
    authMethod: req.authMethod,
    sessionId: req.sessionId ?? null,
    sessionRole: req.sessionRole ?? null,
    scopes: req.scopes ?? null,
    actor: actorFromRequest(req),
    audit: auditActorFromRequest(req),
  };
}

function parseUuidOrThrow(raw: unknown, code: string, label: string): string {
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) {
    throw new ObjectRoleError(400, code, `${label} must be a full UUID`);
  }
  return raw.toLowerCase();
}

export function parseObjectTypeOrThrow(raw: unknown): ObjectAccessType {
  if (!isObjectAccessType(raw)) {
    throw new ObjectRoleError(
      400,
      'INVALID_OBJECT_TYPE',
      `objectType must be one of: ${OBJECT_ROLE_TYPES.join(', ')}`,
    );
  }
  return raw;
}

function notFoundCode(objectType: ObjectAccessType): string {
  return `${objectType.toUpperCase()}_NOT_FOUND`;
}

function tierOfRank(rank: number): EffectiveObjectTier {
  if (rank >= 4) return 'owner';
  if (rank === 3) return 'admin';
  if (rank === 2) return 'manager';
  if (rank === 1) return 'user';
  return 'none';
}

function actionsForTier(objectType: ObjectAccessType, tier: EffectiveObjectTier): string[] {
  if (tier === 'none') return [];
  if (tier === 'user') return objectType === 'skill' || objectType === 'blueprint' || objectType === 'project' ? ['read', 'use'] : ['read'];
  if (tier === 'manager' || tier === 'admin') {
    const out = ['read', 'write'];
    if (objectType === 'skill' || objectType === 'blueprint' || objectType === 'project') out.push('use');
    if (objectType === 'task') out.push('claim', 'finish', 'release');
    return out;
  }
  const out = ['read', 'write', 'admin'];
  if (objectType === 'skill' || objectType === 'blueprint' || objectType === 'project') out.push('use');
  if (objectType === 'task') out.push('claim', 'finish', 'release');
  return out;
}

function withinHorizon(requestedIso: string | null, maxIso: string | null): boolean {
  if (maxIso === null) return true;
  if (requestedIso === null) return false;
  return new Date(requestedIso).getTime() <= new Date(maxIso).getTime();
}

function maxHorizonForRole(paths: V0Path[], targetRole: DelegatedObjectRole): { allowed: boolean; horizon: string | null } {
  const needed = ROLE_RANK[targetRole];
  const qualifying = paths.filter((p) => p.rank > needed);
  if (qualifying.length === 0) return { allowed: false, horizon: null };
  if (qualifying.some((p) => p.expiresAt === null)) return { allowed: true, horizon: null };
  let latestMs = -Infinity;
  let latestIso: string | null = null;
  for (const p of qualifying) {
    if (!p.expiresAt) continue;
    const ms = new Date(p.expiresAt).getTime();
    if (ms > latestMs) {
      latestMs = ms;
      latestIso = new Date(ms).toISOString();
    }
  }
  return { allowed: true, horizon: latestIso };
}

function delegableRolesFor(rank: number): DelegatedObjectRole[] {
  if (rank >= 4) return ['admin', 'manager', 'user'];
  if (rank === 3) return ['manager', 'user'];
  if (rank === 2) return ['user'];
  return [];
}

function accountCeilingOf(role: string | null | undefined): 'viewer' | 'standard' {
  return String(role ?? '').trim().toLowerCase() === 'viewer' ? 'viewer' : 'standard';
}

function isReadableEffectiveRole(tier: EffectiveObjectTier): 'owner' | 'admin' | 'manager' | 'user' {
  return tier === 'none' ? 'user' : tier;
}

export class ObjectRoleService {
  private async auditDenial(
    audit: AuditActor,
    action: string,
    objectType: string,
    objectId: string | null,
    code: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await auditService.record({
      action,
      actor: audit,
      outcome: 'denied',
      resourceType: objectType,
      resourceId: objectId,
      metadata: { refusal: code, ...extra },
    }).catch(() => undefined);
  }

  private async resolveAccountPrincipal(
    queryable: Queryable,
    ctx: ObjectRoleAuthContext,
    lockForShare: boolean,
  ): Promise<{
    validHumanAccount: boolean;
    accountId: string | null;
    handle: string;
    resolvedRole: string;
    accountRoleCeiling: 'viewer' | 'standard';
    isGlobalAdmin: boolean;
    sessionAllowed: boolean;
  }> {
    const sessionAllowed = isLoginSessionKind(ctx.authMethod);
    if (!ctx.principalId) {
      return {
        validHumanAccount: false,
        accountId: null,
        handle: ctx.handle,
        resolvedRole: '',
        accountRoleCeiling: 'viewer',
        isGlobalAdmin: false,
        sessionAllowed,
      };
    }
    const lock = lockForShare ? ' FOR SHARE OF p' : '';
    const res = await queryable.query(
      `SELECT p.id::text AS id, p.kind, p.status, p.role, p.parent_principal_id, p.legacy_identity, p.handle
         FROM principals p
        WHERE p.id = $1::uuid${lock}`,
      [ctx.principalId],
    );
    const row = res.rows[0];
    if (!row || row.kind !== 'human' || row.status !== 'active' || row.parent_principal_id !== null || row.legacy_identity === true) {
      return {
        validHumanAccount: false,
        accountId: null,
        handle: ctx.handle,
        resolvedRole: '',
        accountRoleCeiling: 'viewer',
        isGlobalAdmin: false,
        sessionAllowed,
      };
    }
    let sessionRole = ctx.sessionRole;
    if (sessionAllowed && ctx.sessionId && !sessionRole) {
      const ses = await queryable.query(
        'SELECT role_snapshot FROM auth_sessions WHERE id = $1::uuid AND principal_id = $2::uuid',
        [ctx.sessionId, row.id],
      );
      sessionRole = ses.rows[0]?.role_snapshot ?? null;
    }
    const resolvedRole = resolveActorRole({
      handle: String(row.handle),
      principalRole: row.role ?? null,
      sessionRole,
    });
    const isStandard = STANDARD_ROLES.has(resolvedRole);
    const isGlobalAdmin = sessionAllowed && (Boolean(ctx.scopes?.includes('root')) || (ROLE_ACT_ISSUER_ROLES as readonly string[]).includes(resolvedRole));
    return {
      validHumanAccount: true,
      accountId: String(row.id).toLowerCase(),
      handle: String(row.handle),
      resolvedRole,
      accountRoleCeiling: isStandard ? 'standard' : 'viewer',
      isGlobalAdmin,
      sessionAllowed,
    };
  }

  private async loadObjectMeta(
    queryable: Queryable,
    objectType: ObjectAccessType,
    objectId: string,
    lockForShare: boolean,
  ): Promise<ObjectMeta | null> {
    let sql = '';
    switch (objectType) {
      case 'project':
        sql = `SELECT p.id::text AS id, p.name AS title, p.status,
                      p.owner_principal_id::text AS owner_id,
                      op.kind AS owner_kind, op.handle AS owner_handle, op.display_name AS owner_display_name, op.role AS owner_role,
                      p.id::text AS project_id, p.name AS project_name, p.status AS project_status,
                      p.owner_principal_id::text AS project_owner_id, op.kind AS project_owner_kind,
                      NULL::text AS phase_id, FALSE AS restricted_access, FALSE AS phase_restricted_access,
                      NULL::text AS account_owner_id, NULL::text AS claimant_id, NULL::text AS shepherd_id, NULL::text AS verifier_id,
                      NULL::text AS author_id, p.visibility
                 FROM projects p
                 LEFT JOIN principals op ON op.id = p.owner_principal_id
                WHERE p.id = $1::uuid${lockForShare ? ' FOR SHARE OF p' : ''}`;
        break;
      case 'phase':
        sql = `SELECT ph.id::text AS id, ph.name AS title, ph.status,
                      p.owner_principal_id::text AS owner_id,
                      op.kind AS owner_kind, op.handle AS owner_handle, op.display_name AS owner_display_name, op.role AS owner_role,
                      ph.project_id::text AS project_id, p.name AS project_name, p.status AS project_status,
                      p.owner_principal_id::text AS project_owner_id, op.kind AS project_owner_kind,
                      ph.id::text AS phase_id, ph.restricted_access, ph.restricted_access AS phase_restricted_access,
                      NULL::text AS account_owner_id, NULL::text AS claimant_id, NULL::text AS shepherd_id, NULL::text AS verifier_id,
                      NULL::text AS author_id, p.visibility
                 FROM phases ph
                 JOIN projects p ON p.id = ph.project_id
                 LEFT JOIN principals op ON op.id = p.owner_principal_id
                WHERE ph.id = $1::uuid${lockForShare ? ' FOR SHARE OF ph' : ''}`;
        break;
      case 'task':
        sql = `SELECT t.id::text AS id, t.title AS title, t.status,
                      COALESCE(t.account_owner_principal_id, p.owner_principal_id)::text AS owner_id,
                      op.kind AS owner_kind, op.handle AS owner_handle, op.display_name AS owner_display_name, op.role AS owner_role,
                      t.project_id::text AS project_id, p.name AS project_name, p.status AS project_status,
                      p.owner_principal_id::text AS project_owner_id, pp.kind AS project_owner_kind,
                      t.phase_id::text AS phase_id, t.restricted_access, COALESCE(ph.restricted_access, FALSE) AS phase_restricted_access,
                      t.account_owner_principal_id::text AS account_owner_id,
                      t.owner_principal_id::text AS claimant_id,
                      t.shepherd_principal_id::text AS shepherd_id,
                      t.verifier_principal_id::text AS verifier_id,
                      t.creator_principal_id::text AS author_id, t.visibility
                 FROM tasks t
                 LEFT JOIN phases ph ON ph.id = t.phase_id
                 LEFT JOIN projects p ON p.id = t.project_id
                 LEFT JOIN principals op ON op.id = COALESCE(t.account_owner_principal_id, p.owner_principal_id)
                 LEFT JOIN principals pp ON pp.id = p.owner_principal_id
                WHERE t.id = $1::uuid${lockForShare ? ' FOR SHARE OF t' : ''}`;
        break;
      case 'report':
        sql = `SELECT r.id::text AS id, r.title AS title, CASE WHEN r.deleted_at IS NOT NULL THEN 'deleted' ELSE COALESCE(r.status, 'active') END AS status,
                      COALESCE(r.account_owner_principal_id, p.owner_principal_id)::text AS owner_id,
                      op.kind AS owner_kind, op.handle AS owner_handle, op.display_name AS owner_display_name, op.role AS owner_role,
                      r.project_id::text AS project_id, p.name AS project_name, p.status AS project_status,
                      p.owner_principal_id::text AS project_owner_id, pp.kind AS project_owner_kind,
                      NULL::text AS phase_id, FALSE AS restricted_access, FALSE AS phase_restricted_access,
                      r.account_owner_principal_id::text AS account_owner_id,
                      NULL::text AS claimant_id, NULL::text AS shepherd_id, NULL::text AS verifier_id,
                      r.author_principal_id::text AS author_id, r.visibility
                 FROM reports r
                 LEFT JOIN projects p ON p.id = r.project_id
                 LEFT JOIN principals op ON op.id = COALESCE(r.account_owner_principal_id, p.owner_principal_id)
                 LEFT JOIN principals pp ON pp.id = p.owner_principal_id
                WHERE r.id = $1::uuid AND r.deleted_at IS NULL${lockForShare ? ' FOR SHARE OF r' : ''}`;
        break;
      case 'skill':
        sql = `SELECT s.id::text AS id, s.name AS title, CASE WHEN s.is_global THEN 'global' ELSE 'project' END AS status,
                      s.owner_principal_id::text AS owner_id,
                      op.kind AS owner_kind, op.handle AS owner_handle, op.display_name AS owner_display_name, op.role AS owner_role,
                      NULL::text AS project_id, NULL::text AS project_name, NULL::text AS project_status,
                      NULL::text AS project_owner_id, NULL::text AS project_owner_kind,
                      NULL::text AS phase_id, FALSE AS restricted_access, FALSE AS phase_restricted_access,
                      NULL::text AS account_owner_id, NULL::text AS claimant_id, NULL::text AS shepherd_id, NULL::text AS verifier_id,
                      NULL::text AS author_id, 'shared'::text AS visibility
                 FROM skills s
                 LEFT JOIN principals op ON op.id = s.owner_principal_id
                WHERE s.id = $1::uuid${lockForShare ? ' FOR SHARE OF s' : ''}`;
        break;
      case 'blueprint':
        sql = `SELECT b.id::text AS id, b.key AS title, CASE WHEN b.published_version_id IS NOT NULL THEN 'published' ELSE 'draft' END AS status,
                      b.owner_principal_id::text AS owner_id,
                      op.kind AS owner_kind, op.handle AS owner_handle, op.display_name AS owner_display_name, op.role AS owner_role,
                      NULL::text AS project_id, NULL::text AS project_name, NULL::text AS project_status,
                      NULL::text AS project_owner_id, NULL::text AS project_owner_kind,
                      NULL::text AS phase_id, FALSE AS restricted_access, FALSE AS phase_restricted_access,
                      NULL::text AS account_owner_id, NULL::text AS claimant_id, NULL::text AS shepherd_id, NULL::text AS verifier_id,
                      b.created_by_principal_id::text AS author_id, 'shared'::text AS visibility
                 FROM blueprints b
                 LEFT JOIN principals op ON op.id = b.owner_principal_id
                WHERE b.id = $1::uuid${lockForShare ? ' FOR SHARE OF b' : ''}`;
        break;
    }
    const row = (await queryable.query(sql, [objectId])).rows[0];
    if (!row) return null;
    const inheritedFromParentOwner =
      objectType === 'phase'
      || ((objectType === 'task' || objectType === 'report') && !row.account_owner_id && Boolean(row.project_owner_id));
    return {
      objectType,
      objectId: String(row.id).toLowerCase(),
      title: String(row.title ?? objectId),
      status: String(row.status ?? 'active'),
      ownerPrincipalId: row.owner_id ? String(row.owner_id).toLowerCase() : null,
      ownerKind: row.owner_kind === 'human' || row.owner_kind === 'group' ? row.owner_kind : null,
      ownerHandle: row.owner_handle ?? null,
      ownerDisplayName: row.owner_display_name ?? null,
      ownerRole: row.owner_role ?? null,
      accountOwnerPrincipalId: row.account_owner_id ? String(row.account_owner_id).toLowerCase() : null,
      projectId: row.project_id ? String(row.project_id).toLowerCase() : null,
      projectName: row.project_name ?? null,
      projectStatus: row.project_status ?? null,
      projectOwnerPrincipalId: row.project_owner_id ? String(row.project_owner_id).toLowerCase() : null,
      projectOwnerKind: row.project_owner_kind === 'human' || row.project_owner_kind === 'group' ? row.project_owner_kind : null,
      phaseId: row.phase_id ? String(row.phase_id).toLowerCase() : null,
      restrictedAccess: row.restricted_access === true,
      phaseRestrictedAccess: row.phase_restricted_access === true,
      claimantPrincipalId: row.claimant_id ? String(row.claimant_id).toLowerCase() : null,
      shepherdPrincipalId: row.shepherd_id ? String(row.shepherd_id).toLowerCase() : null,
      verifierPrincipalId: row.verifier_id ? String(row.verifier_id).toLowerCase() : null,
      authorPrincipalId: row.author_id ? String(row.author_id).toLowerCase() : null,
      visibility: row.visibility ?? null,
      inheritedFromParentOwner,
    };
  }

  private async resolveV0Standing(
    queryable: Queryable,
    ctx: ObjectRoleAuthContext,
    meta: ObjectMeta,
    options: { lockForShare?: boolean; suppressInheritedRoles?: boolean; skipSessionGate?: boolean } = {},
  ): Promise<CallerStanding> {
    const acct = await this.resolveAccountPrincipal(queryable, ctx, Boolean(options.lockForShare));
    if (!acct.validHumanAccount || (!options.skipSessionGate && !acct.sessionAllowed)) {
      return {
        accountPrincipalId: acct.accountId,
        handle: acct.handle,
        accountRoleCeiling: acct.accountRoleCeiling,
        isGlobalAdmin: false,
        sessionAllowed: acct.sessionAllowed,
        rank: 0,
        tier: 'none',
        paths: [],
        denialCode: 'OBJECT_SHARE_SESSION_ONLY',
      };
    }
    if (acct.accountRoleCeiling === 'viewer') {
      return {
        accountPrincipalId: acct.accountId,
        handle: acct.handle,
        accountRoleCeiling: 'viewer',
        isGlobalAdmin: false,
        sessionAllowed: acct.sessionAllowed,
        rank: 0,
        tier: 'none',
        paths: [],
        denialCode: 'ACCOUNT_ROLE_READ_ONLY',
      };
    }

    const accountId = acct.accountId!;
    const paths: V0Path[] = [];

    if (acct.isGlobalAdmin) {
      paths.push({
        basis: 'global-admin',
        rank: 4,
        tier: 'owner',
        expiresAt: null,
        sourceObjectType: meta.objectType,
        sourceObjectId: meta.objectId,
        label: 'Administrator role',
      });
    }

    const directHumanOwnerId = (() => {
      if (meta.objectType === 'task') {
        if (meta.accountOwnerPrincipalId) return meta.accountOwnerPrincipalId;
        return meta.projectOwnerPrincipalId;
      }
      if (meta.objectType === 'report') {
        if (meta.accountOwnerPrincipalId) return meta.accountOwnerPrincipalId;
        return meta.projectOwnerPrincipalId ?? meta.authorPrincipalId;
      }
      return meta.ownerPrincipalId;
    })();
    if (directHumanOwnerId === accountId) {
      paths.push({
        basis: 'direct-owner',
        rank: 4,
        tier: 'owner',
        expiresAt: null,
        sourceObjectType: meta.objectType,
        sourceObjectId: meta.objectId,
        label: 'Object owner',
      });
    }

    const owningGroupId = (() => {
      if (meta.objectType === 'task' || meta.objectType === 'report') {
        if (meta.accountOwnerPrincipalId) return meta.ownerKind === 'group' ? meta.accountOwnerPrincipalId : null;
        return meta.projectOwnerKind === 'group' ? meta.projectOwnerPrincipalId : null;
      }
      return meta.ownerKind === 'group' ? meta.ownerPrincipalId : null;
    })();
    if (owningGroupId) {
      const grp = await queryable.query(
        `SELECT g.id
           FROM groups g
           JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'
          WHERE g.id = $1::uuid${options.lockForShare ? ' FOR SHARE OF gp' : ''}`,
        [owningGroupId],
      );
      const stewardRows = grp.rows.length > 0
        ? await queryable.query(
          liveStewardRows({
            group: '$1::uuid',
            account: '$2::uuid',
            roles: "ARRAY['owner', 'manager']::text[]",
            lock: Boolean(options.lockForShare),
          }),
          [owningGroupId, accountId],
        )
        : { rows: [] };
      for (const sr of stewardRows.rows) {
        const sRole = String(sr.role);
        const sRank = sRole === 'owner' ? 4 : 3;
        paths.push({
          basis: 'owning-group-steward',
          rank: sRank,
          tier: sRole === 'owner' ? 'owner' : 'admin',
          expiresAt: null,
          sourceObjectType: meta.objectType,
          sourceObjectId: meta.objectId,
          groupId: owningGroupId,
          label: `Owning Group ${sRole}`,
        });
      }
    }

    if (isObjectRoleSharingEnabled()) {
      const targetScopes: Array<{ type: ObjectAccessType; id: string; inherited: boolean; basis: V0Path['basis']; label: string }> = [
        { type: meta.objectType, id: meta.objectId, inherited: false, basis: 'object-role', label: `Direct ${meta.objectType} share` },
      ];
      if (!options.suppressInheritedRoles && meta.projectStatus === 'active') {
        if (meta.objectType === 'phase' && meta.projectId && !meta.restrictedAccess) {
          targetScopes.push({
            type: 'project',
            id: meta.projectId,
            inherited: true,
            basis: 'inherited-project-role',
            label: 'Inherited from Project share',
          });
        } else if (meta.objectType === 'task') {
          if (meta.projectId && !meta.restrictedAccess && !meta.phaseRestrictedAccess) {
            targetScopes.push({
              type: 'project',
              id: meta.projectId,
              inherited: true,
              basis: 'inherited-project-role',
              label: 'Inherited from Project share',
            });
          }
          if (meta.phaseId && meta.phaseRestrictedAccess && !meta.restrictedAccess) {
            targetScopes.push({
              type: 'phase',
              id: meta.phaseId,
              inherited: true,
              basis: 'inherited-phase-role',
              label: 'Inherited from Phase share',
            });
          }
        }
      }

      for (const scope of targetScopes) {
        const lock = options.lockForShare ? ' FOR SHARE OF org' : '';
        const rows = await queryable.query(
          `SELECT org.id::text AS id, org.subject_type, org.subject_id::text AS subject_id,
                  org.role, org.expires_at, g.name AS group_name
             FROM object_role_grants org
             LEFT JOIN groups g ON org.subject_type = 'group' AND g.id = org.subject_id
             LEFT JOIN principals gp ON org.subject_type = 'group' AND gp.id = org.subject_id
            WHERE org.object_type = $1
              AND org.object_id = $2::uuid
              AND (org.expires_at IS NULL OR org.expires_at > NOW())
              AND (
                (org.subject_type = 'account' AND org.subject_id = $3::uuid)
                OR (
                  org.subject_type = 'group'
                  AND gp.kind = 'group'
                  AND gp.status = 'active'
                  AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = org.subject_id AND gm.account_principal_id = $3::uuid)
                )
              )
            ORDER BY org.id${lock}`,
          [scope.type, scope.id, accountId],
        );
        for (const r of rows.rows) {
          const rawRole = String(r.role) as DelegatedObjectRole;
          const rank = scope.inherited ? (rawRole === 'user' ? 1 : 2) : ROLE_RANK[rawRole];
          const tier = tierOfRank(rank);
          const viaText = r.subject_type === 'group' ? ` via Group ${r.group_name ?? r.subject_id}` : '';
          paths.push({
            basis: scope.basis,
            rank,
            tier,
            expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
            sourceObjectType: scope.type,
            sourceObjectId: scope.id,
            grantId: String(r.id).toLowerCase(),
            ...(r.subject_type === 'group' ? { groupId: String(r.subject_id).toLowerCase() } : {}),
            label: `${scope.label} (${rawRole}${viaText})`,
          });
        }
      }
    }

    const rank = paths.reduce((m, p) => Math.max(m, p.rank), 0);
    return {
      accountPrincipalId: accountId,
      handle: acct.handle,
      accountRoleCeiling: acct.accountRoleCeiling,
      isGlobalAdmin: acct.isGlobalAdmin,
      sessionAllowed: acct.sessionAllowed,
      rank,
      tier: tierOfRank(rank),
      paths,
      denialCode: rank < 2 ? 'OBJECT_SHARE_FORBIDDEN' : null,
    };
  }

  async hasTierForPoint(
    req: AuthRequest,
    objectType: ObjectAccessType,
    rawObjectId: string,
    minTier: 'user' | 'manager' | 'admin' | 'owner',
    options: { suppressInheritedRoles?: boolean } = {},
  ): Promise<boolean> {
    if (!UUID_RE.test(rawObjectId)) return false;
    const objectId = rawObjectId.toLowerCase();
    const ctx = authContextOf(req);
    if (!isLoginSessionKind(ctx.authMethod) || !ctx.principalId) return false;
    const meta = await this.loadObjectMeta(pool, objectType, objectId, false);
    if (!meta) return false;
    const standing = await this.resolveV0Standing(pool, ctx, meta, {
      suppressInheritedRoles: options.suppressInheritedRoles,
    });
    return standing.rank >= ROLE_RANK[minTier];
  }

  async hasDelegatedAdminInTx(
    client: PoolClient,
    facts: { principalId: string | null; authMethod?: AuthRequest['authMethod']; sessionId?: string | null; sessionRole?: string | null; scopes?: string[] | null; handle?: string },
    objectType: 'project' | 'phase',
    rawObjectId: string,
  ): Promise<boolean> {
    if (!facts.principalId || !isLoginSessionKind(facts.authMethod) || !UUID_RE.test(rawObjectId)) return false;
    const objectId = rawObjectId.toLowerCase();
    const meta = await this.loadObjectMeta(client, objectType, objectId, true);
    if (!meta) return false;
    const ctx: ObjectRoleAuthContext = {
      principalId: facts.principalId.toLowerCase(),
      handle: facts.handle ?? '',
      authMethod: facts.authMethod,
      sessionId: facts.sessionId ?? null,
      sessionRole: facts.sessionRole ?? null,
      scopes: facts.scopes ?? null,
      actor: { principalId: facts.principalId, handle: facts.handle ?? '', role: 'user', scopes: facts.scopes ?? [], authenticated: true },
      audit: { principalId: facts.principalId, handle: facts.handle ?? 'unknown', authMethod: facts.authMethod ?? 'session' },
    };
    const standing = await this.resolveV0Standing(client, ctx, meta, {
      lockForShare: true,
      suppressInheritedRoles: objectType === 'phase',
    });
    return standing.rank >= ROLE_RANK.admin;
  }

  async requireProjectAdminOrOwner(req: AuthRequest, rawProjectId: string, actionLabel: string): Promise<{ allowed: true } | { allowed: false; status: number; code: string; message: string }> {
    if (!req.authMethod && !req.principal && !req.userId) return { allowed: true };
    if (!UUID_RE.test(rawProjectId)) return { allowed: false, status: 404, code: 'PROJECT_NOT_FOUND', message: 'Project not found' };
    const projectId = rawProjectId.toLowerCase();
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (authorizationService.authorizeRoute(actor, 'projects:admin').allowed) return { allowed: true };
    const ctx = authContextOf(req);
    const meta = await this.loadObjectMeta(pool, 'project', projectId, false);
    if (!meta) return { allowed: false, status: 404, code: 'PROJECT_NOT_FOUND', message: 'Project not found' };

    if (req.principal?.id) {
      const client = await pool.connect();
      try {
        const accountOwned = await resourceAccountControl(client, 'project', projectId, {
          principalId: req.principal.id,
          handle: req.userId ?? '',
          authorization: actor,
          authMethod: req.authMethod,
          credentialId: req.credentialId,
          sessionId: req.sessionId,
        });
        if (accountOwned) return { allowed: true };
      } finally {
        client.release();
      }
    }

    const standing = await this.resolveV0Standing(pool, ctx, meta);
    if (standing.rank >= ROLE_RANK.admin) return { allowed: true };
    const code = !standing.sessionAllowed ? 'OBJECT_SHARE_SESSION_ONLY'
      : standing.accountRoleCeiling === 'viewer' ? 'ACCOUNT_ROLE_READ_ONLY' : 'OBJECT_SHARE_FORBIDDEN';
    await this.auditDenial(ctx.audit, `project.${actionLabel}`, 'project', projectId, code);
    return {
      allowed: false,
      status: 403,
      code,
      message: `${actionLabel} requires Project Owner or direct/Group Project Admin standing on a stored human login session`,
    };
  }

  async requireAccessPolicyStanding(req: AuthRequest, type: 'task' | 'phase', rawId: string): Promise<{ allowed: true } | { allowed: false; status: number; code: string; message: string }> {
    const scope = type === 'task' ? 'tasks:admin' : 'phases:admin';
    const actor = req.authorizationActor ?? actorFromRequest(req);
    if (authorizationService.authorizeRoute(actor, scope).allowed) return { allowed: true };
    const ctx = authContextOf(req);
    if (!UUID_RE.test(rawId)) return { allowed: false, status: 404, code: `${type.toUpperCase()}_NOT_FOUND`, message: `${type} not found` };
    const id = rawId.toLowerCase();
    if (req.principal?.id) {
      const client = await pool.connect();
      try {
        const accountOwned = await resourceAccountControl(client, type, id, {
          principalId: req.principal.id,
          handle: req.userId ?? '',
          authorization: actor,
          authMethod: req.authMethod,
          credentialId: req.credentialId,
          sessionId: req.sessionId,
        });
        if (accountOwned) return { allowed: true };
      } finally {
        client.release();
      }
    }
    const meta = await this.loadObjectMeta(pool, type, id, false);
    if (!meta) return { allowed: false, status: 404, code: `${type.toUpperCase()}_NOT_FOUND`, message: `${type} not found` };
    const standing = await this.resolveV0Standing(pool, ctx, meta, { suppressInheritedRoles: true });
    if (standing.rank >= ROLE_RANK.admin) return { allowed: true };
    const code = !standing.sessionAllowed ? 'OBJECT_SHARE_SESSION_ONLY'
      : standing.accountRoleCeiling === 'viewer' ? 'ACCOUNT_ROLE_READ_ONLY' : 'OBJECT_SHARE_FORBIDDEN';
    await this.auditDenial(ctx.audit, `${type}.access.policy`, type, id, code);
    return {
      allowed: false,
      status: 403,
      code,
      message: `Changing ${type} confidentiality requires Owner, global ${scope}, or direct ${type} Admin standing on a stored human login session`,
    };
  }

  async listShareableTargets(req: AuthRequest, rawQ: unknown, rawLimit: unknown) {
    const ctx = authContextOf(req);
    const acct = await this.resolveAccountPrincipal(pool, ctx, false);
    if (!acct.sessionAllowed || !acct.validHumanAccount) {
      await this.auditDenial(ctx.audit, 'object_share.targets', 'object_access', null, 'OBJECT_SHARE_SESSION_ONLY');
      throw new ObjectRoleError(403, 'OBJECT_SHARE_SESSION_ONLY', 'Shareable directory targets require a stored human login session');
    }
    if (acct.accountRoleCeiling === 'viewer') {
      await this.auditDenial(ctx.audit, 'object_share.targets', 'object_access', null, 'ACCOUNT_ROLE_READ_ONLY');
      throw new ObjectRoleError(403, 'ACCOUNT_ROLE_READ_ONLY', 'Read-only viewer Accounts cannot share objects');
    }

    let q = '';
    if (rawQ !== undefined) {
      if (typeof rawQ !== 'string' || rawQ.length > 120) {
        throw new ObjectRoleError(400, 'INVALID_QUERY_VALUE', 'q must be at most 120 characters', 'q');
      }
      q = rawQ.trim();
    }
    let limit = 100;
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
        throw new ObjectRoleError(400, 'INVALID_QUERY_VALUE', 'limit must be an integer between 1 and 200', 'limit');
      }
      limit = parsed;
    }

    const like = q ? `%${q}%` : null;
    const groupRes = await pool.query(
      `SELECT g.id::text AS id, g.name,
              (SELECT COUNT(*)::int FROM group_members gm
                JOIN principals mp ON mp.id = gm.account_principal_id
                 AND mp.kind = 'human' AND mp.status = 'active'
                 AND mp.parent_principal_id IS NULL AND NOT mp.legacy_identity
               WHERE gm.group_id = g.id) AS active_member_count,
              EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.source = 'directory') AS has_directory_members
         FROM groups g
         JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'
        WHERE ($1::text IS NULL OR g.name ILIKE $1)
        ORDER BY g.featured DESC, g.name ASC, g.id ASC
        LIMIT $2`,
      [like, limit],
    );
    const peopleRes = await pool.query(
      `SELECT p.id::text AS id, p.handle, p.display_name, p.role
         FROM principals p
        WHERE p.kind = 'human'
          AND p.status = 'active'
          AND p.parent_principal_id IS NULL
          AND NOT p.legacy_identity
          AND ($1::text IS NULL OR p.handle ILIKE $1 OR COALESCE(p.display_name, '') ILIKE $1)
        ORDER BY COALESCE(NULLIF(trim(p.display_name), ''), p.handle) ASC, p.id ASC
        LIMIT $2`,
      [like, limit],
    );

    return {
      success: true,
      groups: groupRes.rows.map((g) => ({
        id: String(g.id).toLowerCase(),
        name: String(g.name),
        activeMemberCount: Number(g.active_member_count),
        hasDirectoryMembers: g.has_directory_members === true,
      })),
      people: peopleRes.rows.map((p) => ({
        id: String(p.id).toLowerCase(),
        handle: String(p.handle),
        displayName: p.display_name ?? null,
        accountRoleCeiling: accountCeilingOf(p.role),
      })),
    };
  }

  private async ensureReadableOr404(actor: AuthorizationActor, objectType: ObjectAccessType, rawObjectId: unknown): Promise<string> {
    const objectId = parseUuidOrThrow(rawObjectId, `INVALID_${objectType.toUpperCase()}_ID`, `${objectType} id`);
    const point = await authorizationRepository.authorizePoint(actor, objectType, objectId, 'read');
    if (!point.exists || point.concealed || !point.allowed) {
      throw new ObjectRoleError(404, notFoundCode(objectType), `${objectType} not found`);
    }
    return objectId;
  }

  private async resolveCallerReadsParent(
    actor: AuthorizationActor,
    meta: ObjectMeta,
  ): Promise<{ readsParentProject: boolean; readsParentPhase: boolean }> {
    let readsParentProject = true;
    let readsParentPhase = true;
    if ((meta.objectType === 'phase' || meta.objectType === 'task' || meta.objectType === 'report') && meta.projectId) {
      const pRead = await authorizationRepository.authorizePoint(actor, 'project', meta.projectId, 'read');
      readsParentProject = Boolean(pRead.exists && !pRead.concealed && pRead.allowed);
    }
    if (meta.objectType === 'task' && meta.phaseId && meta.phaseRestrictedAccess) {
      const phRead = await authorizationRepository.authorizePoint(actor, 'phase', meta.phaseId, 'read');
      readsParentPhase = Boolean(phRead.exists && !phRead.concealed && phRead.allowed);
    }
    return { readsParentProject, readsParentPhase };
  }

  async getObjectAccess(req: AuthRequest, rawObjectType: unknown, rawObjectId: unknown) {
    const objectType = parseObjectTypeOrThrow(rawObjectType);
    const ctx = authContextOf(req);
    const objectId = await this.ensureReadableOr404(ctx.actor, objectType, rawObjectId);

    const meta = await this.loadObjectMeta(pool, objectType, objectId, false);
    if (!meta) throw new ObjectRoleError(404, notFoundCode(objectType), `${objectType} not found`);

    const standing = await this.resolveV0Standing(pool, ctx, meta);
    const { readsParentProject, readsParentPhase } = await this.resolveCallerReadsParent(ctx.actor, meta);
    // Card 00dcd30a: a Task's Phase is its own row. Its id and its
    // confidential flag are shown only to a caller whose own point read
    // admits that Phase (a Project reader is not always one: a confidential
    // Phase pauses Project roles), so a Task reader learns nothing of a Phase
    // it may not open. `phaseFlag` is the flag as this caller may see it.
    const readsPhase = meta.objectType === 'phase' || (meta.objectType === 'task' && Boolean(meta.phaseId)
      && (meta.phaseRestrictedAccess ? readsParentPhase
        : Boolean((await authorizationRepository.authorizePoint(ctx.actor, 'phase', meta.phaseId!, 'read')).allowed)));
    const phaseFlag = readsPhase && Boolean(meta.phaseRestrictedAccess);

    const hideOwnerForRedaction = !readsParentProject && meta.inheritedFromParentOwner;
    const owner = meta.ownerPrincipalId && !hideOwnerForRedaction
      ? {
          id: meta.ownerPrincipalId,
          handle: meta.ownerHandle ?? meta.ownerPrincipalId,
          displayName: meta.ownerDisplayName ?? meta.ownerHandle ?? meta.ownerPrincipalId,
          kind: meta.ownerKind ?? 'human',
          ...(meta.ownerKind === 'human' ? { accountRoleCeiling: accountCeilingOf(meta.ownerRole) } : {}),
        }
      : null;

    const mySources: Array<{ kind: string; label: string; role?: string }> = standing.paths.map((p) => ({
      kind: p.basis,
      label: (!readsParentProject && p.sourceObjectType === 'project')
        ? 'Inherited from parent Project'
        : p.label,
      ...(p.tier !== 'none' ? { role: p.tier } : {}),
    }));
    if (ctx.principalId) {
      const pointVerdict = await authorizationRepository.authorizePoint(ctx.actor, objectType, objectId, 'read');
      if (mySources.length === 0 && pointVerdict.allowed) {
        if (meta.claimantPrincipalId === ctx.principalId) mySources.push({ kind: 'claimant', label: 'Assigned Task claimant' });
        if (meta.shepherdPrincipalId === ctx.principalId) mySources.push({ kind: 'shepherd', label: 'Assigned Task Shepherd' });
        if (meta.verifierPrincipalId === ctx.principalId) mySources.push({ kind: 'verifier', label: 'Assigned Task Verifier' });
        if (meta.authorPrincipalId === ctx.principalId) mySources.push({ kind: 'initiator', label: objectType === 'report' ? 'Report author' : 'Creator' });
        if (mySources.length === 0) mySources.push({ kind: 'access-path', label: 'Direct grant, profile, visibility or Group membership' });
      }
    }

    const canManage = standing.sessionAllowed && standing.accountRoleCeiling === 'standard' && standing.rank >= 2;
    const delegableRoles = canManage ? delegableRolesFor(standing.rank) : [];
    const maxExpiryByRole: Partial<Record<DelegatedObjectRole, string | null>> = {};
    for (const r of delegableRoles) {
      maxExpiryByRole[r] = standing.rank >= 4 ? null : maxHorizonForRole(standing.paths, r).horizon;
    }
    const maxExpiryAt = delegableRoles.length > 0 ? (maxExpiryByRole[delegableRoles[delegableRoles.length - 1]] ?? null) : null;

    let roleGrants: any[] = [];
    let legacyVerbGrants: any[] = [];
    let effectivePeople: any[] = [];
    let truncatedMemberCount = 0;

    if (canManage) {
      const rgRes = await pool.query(
        `SELECT org.id::text AS id, org.subject_type, org.subject_id::text AS subject_id,
                org.role, org.expires_at, org.granted_by_principal_id::text AS granted_by_principal_id,
                org.created_at, org.updated_at,
                p.handle AS account_handle, p.display_name AS account_display_name, p.status AS account_status, p.role AS account_role,
                g.name AS group_name, gp.status AS group_status,
                (SELECT COUNT(*)::int FROM group_members gm
                  JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active'
                   AND mp.parent_principal_id IS NULL AND NOT mp.legacy_identity
                 WHERE gm.group_id = g.id) AS group_member_count,
                EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.source = 'directory') AS has_directory_members,
                gb.handle AS granted_by_handle, gb.display_name AS granted_by_display_name
           FROM object_role_grants org
           LEFT JOIN principals p ON org.subject_type = 'account' AND p.id = org.subject_id
           LEFT JOIN groups g ON org.subject_type = 'group' AND g.id = org.subject_id
           LEFT JOIN principals gp ON org.subject_type = 'group' AND gp.id = org.subject_id
           LEFT JOIN principals gb ON gb.id = org.granted_by_principal_id
          WHERE org.object_type = $1
            AND org.object_id = $2::uuid
            AND (org.expires_at IS NULL OR org.expires_at > NOW())
          ORDER BY org.created_at ASC, org.id ASC`,
        [objectType, objectId],
      );
      roleGrants = rgRes.rows.map((r) => {
        const rowRole = String(r.role) as DelegatedObjectRole;
        const isSelf = r.subject_type === 'account' && String(r.subject_id).toLowerCase() === standing.accountPrincipalId;
        const editableByViewer = standing.rank >= 4 || (ROLE_RANK[rowRole] < standing.rank && !isSelf);
        return {
          id: String(r.id).toLowerCase(),
          subjectType: r.subject_type,
          subjectId: String(r.subject_id).toLowerCase(),
          subjectLabel: r.subject_type === 'group'
            ? String(r.group_name ?? r.subject_id)
            : String(r.account_display_name ?? r.account_handle ?? r.subject_id),
          subjectHandle: r.subject_type === 'group' ? null : (r.account_handle ?? null),
          subjectStatus: String(r.subject_type === 'group' ? (r.group_status ?? 'active') : (r.account_status ?? 'active')),
          ...(r.subject_type === 'account' ? { accountRoleCeiling: accountCeilingOf(r.account_role) } : {
            activeMemberCount: Number(r.group_member_count ?? 0),
            hasDirectoryMembers: r.has_directory_members === true,
          }),
          role: rowRole,
          expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
          grantedByPrincipalId: r.granted_by_principal_id ? String(r.granted_by_principal_id).toLowerCase() : null,
          grantedByLabel: r.granted_by_display_name ?? r.granted_by_handle ?? null,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
          editableByViewer,
        };
      });

      const lgRes = await pool.query(
        `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id, g.verb, g.expires_at,
                COALESCE(gr.name, p.display_name, p.handle, g.grantee_id::text) AS grantee_label
           FROM grants g
           LEFT JOIN groups gr ON g.grantee_type = 'group' AND gr.id = g.grantee_id
           LEFT JOIN principals p ON g.grantee_type = 'principal' AND p.id = g.grantee_id
          WHERE g.resource_type = $1
            AND g.resource_id = $2::uuid
            AND (g.expires_at IS NULL OR g.expires_at > NOW())
          ORDER BY g.created_at ASC, g.id ASC`,
        [objectType, objectId],
      );
      legacyVerbGrants = lgRes.rows.map((g) => {
        const verb = String(g.verb);
        const suggestedRole: DelegatedObjectRole | null = verb === 'read' ? 'user' : verb === 'write' ? 'manager' : null;
        return {
          id: String(g.id).toLowerCase(),
          granteeType: g.grantee_type,
          granteeId: String(g.grantee_id).toLowerCase(),
          granteeLabel: String(g.grantee_label),
          verb,
          expiresAt: g.expires_at ? new Date(g.expires_at).toISOString() : null,
          suggestedRole,
          adoptableByOwner: standing.rank >= 4 && suggestedRole !== null,
        };
      });

      const computed = await this.computeEffectivePeopleSnapshot(pool, meta, {
        includeParentProject: readsParentProject,
        includeParentPhase: readsParentPhase,
        includeGlobalAdmins: standing.isGlobalAdmin,
      });
      effectivePeople = computed.people;
      truncatedMemberCount = computed.truncatedMemberCount;
    }

    const restricted = Boolean(meta.restrictedAccess || phaseFlag);
    const inheritedSummary = meta.projectId && meta.objectType !== 'project'
      ? !readsParentProject
        ? {
            parentProjectRedacted: true,
            restrictedAccess: restricted,
            note: restricted
              ? 'Restricted to direct access on this item and Project owners'
              : 'Also visible to people with access to its parent Project',
          }
        : {
            parentProjectRedacted: false,
            restrictedAccess: restricted,
            parentProjectId: meta.projectId,
            parentProjectName: meta.projectName,
            note: restricted
              ? (meta.objectType === 'phase'
                ? 'Confidential Phase: Project roles are paused; only direct Phase shares and Owners reach this Phase and its open Tasks'
                : meta.restrictedAccess
                  ? 'Restricted Task: parent Project and Phase shares are paused'
                  : 'Inside a confidential Phase: inherits direct Phase shares, not parent Project shares')
              : `Inherits access from Project "${meta.projectName ?? ''}"`,
          }
      : null;

    return {
      success: true,
      object: {
        type: meta.objectType,
        id: meta.objectId,
        title: meta.title,
        status: meta.status,
        restrictedAccess: meta.restrictedAccess,
        phaseRestrictedAccess: phaseFlag,
        projectId: readsParentProject ? meta.projectId : null,
        projectName: readsParentProject ? meta.projectName : null,
        phaseId: (meta.objectType === 'phase' ? (readsParentProject || readsParentPhase) : readsPhase) ? meta.phaseId : null,
      },
      owner,
      viewer: {
        effectiveTier: standing.tier,
        delegableRoles,
        maxExpiryAt,
        maxExpiryByRole,
        accountRoleCeiling: standing.accountRoleCeiling,
        canManage,
        canTransferOwner: standing.isGlobalAdmin || standing.rank >= 4,
        mySources,
      },
      roleGrants,
      legacyVerbGrants,
      inheritedSummary,
      effectivePeople,
      truncatedMemberCount,
    };
  }

  private async computeEffectivePeopleSnapshot(
    queryable: Queryable,
    meta: ObjectMeta,
    options: {
      includeParentProject: boolean;
      includeParentPhase: boolean;
      includeGlobalAdmins: boolean;
      candidateAccountIds?: string[];
    },
  ): Promise<{
    people: Array<{
      principalId: string;
      handle: string;
      displayName: string | null;
      accountRoleCeiling: 'viewer' | 'standard';
      effectiveRole: 'owner' | 'admin' | 'manager' | 'user';
      effectiveTier: EffectiveObjectTier;
      directActions: string[];
      knowledgeOperation: 'read' | 'write' | 'none';
      paths: Array<{ basis: string; role?: string; label: string; groupId?: string; groupName?: string; expiresAt?: string | null }>;
    }>;
    byAccount: Map<string, {
      principalId: string;
      handle: string;
      displayName: string | null;
      accountRoleCeiling: 'viewer' | 'standard';
      tier: EffectiveObjectTier;
      rank: number;
      actions: string[];
      knowledge: 'read' | 'write' | 'none';
      paths: Array<{ basis: string; role?: string; label: string }>;
    }>;
    totalCount: number;
    truncatedMemberCount: number;
  }> {
    type PathAcc = { basis: string; role?: string; label: string; groupId?: string; groupName?: string; expiresAt?: string | null; rank: number };
    const pathsByAccount = new Map<string, PathAcc[]>();
    const addPath = (accountId: string, entry: PathAcc) => {
      const id = accountId.toLowerCase();
      const list = pathsByAccount.get(id) ?? [];
      list.push(entry);
      pathsByAccount.set(id, list);
    };

    const directOwnerId = (() => {
      if (meta.objectType === 'task') return meta.accountOwnerPrincipalId ?? (options.includeParentProject ? meta.projectOwnerPrincipalId : null);
      if (meta.objectType === 'report') return meta.accountOwnerPrincipalId ?? (options.includeParentProject ? meta.projectOwnerPrincipalId : null);
      if (meta.objectType === 'phase') return options.includeParentProject ? meta.ownerPrincipalId : null;
      return meta.ownerPrincipalId;
    })();
    if (directOwnerId) {
      const op = await queryable.query('SELECT kind FROM principals WHERE id = $1::uuid', [directOwnerId]);
      const kind = op.rows[0]?.kind;
      if (kind === 'human') {
        addPath(directOwnerId, { basis: 'owner', role: 'owner', label: 'Object owner', expiresAt: null, rank: 4 });
      } else if (kind === 'group') {
        const members = await queryable.query(
          `SELECT gm.account_principal_id::text AS id, g.name AS group_name, sr.role AS steward_role
             FROM groups g
             JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'
             JOIN group_members gm ON gm.group_id = g.id
             JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active'
              AND mp.parent_principal_id IS NULL AND NOT mp.legacy_identity
             LEFT JOIN LATERAL (
               ${liveStewardRows({
                 group: 'g.id',
                 account: 'gm.account_principal_id',
                 roles: "ARRAY['owner', 'manager']::text[]",
               })}
             ) sr ON TRUE
            WHERE g.id = $1::uuid`,
          [directOwnerId],
        );
        for (const m of members.rows) {
          const sr = m.steward_role as string | null;
          const rank = sr === 'owner' ? 4 : sr === 'manager' ? 3 : 1;
          const roleLabel = sr === 'owner' ? 'owner' : sr === 'manager' ? 'admin' : 'user';
          addPath(String(m.id), {
            basis: sr ? 'owning-group-steward' : 'owning-group-member',
            role: roleLabel,
            groupId: directOwnerId,
            groupName: String(m.group_name),
            label: sr ? `Group ${m.group_name} (${sr})` : `Group ${m.group_name} (member)`,
            expiresAt: null,
            rank,
          });
        }
      }
    }

    if (isObjectRoleSharingEnabled()) {
      const scopes: Array<{ type: ObjectAccessType; id: string; inherited: boolean; labelPrefix: string }> = [
        { type: meta.objectType, id: meta.objectId, inherited: false, labelPrefix: 'Direct share' },
      ];
      if (options.includeParentProject && meta.projectStatus === 'active' && meta.projectId) {
        if ((meta.objectType === 'phase' && !meta.restrictedAccess)
          || (meta.objectType === 'task' && !meta.restrictedAccess && !meta.phaseRestrictedAccess)) {
          scopes.push({ type: 'project', id: meta.projectId, inherited: true, labelPrefix: 'Inherited from Project' });
        }
      }
      if (options.includeParentPhase && meta.projectStatus === 'active' && meta.objectType === 'task'
        && meta.phaseId && meta.phaseRestrictedAccess && !meta.restrictedAccess) {
        scopes.push({ type: 'phase', id: meta.phaseId, inherited: true, labelPrefix: 'Inherited from Phase' });
      }
      for (const scope of scopes) {
        const rows = await queryable.query(
          `SELECT org.subject_type, org.subject_id::text AS subject_id, org.role, org.expires_at,
                  g.name AS group_name
             FROM object_role_grants org
             LEFT JOIN groups g ON org.subject_type = 'group' AND g.id = org.subject_id
             LEFT JOIN principals gp ON org.subject_type = 'group' AND gp.id = org.subject_id
            WHERE org.object_type = $1 AND org.object_id = $2::uuid
              AND (org.expires_at IS NULL OR org.expires_at > NOW())
              AND (org.subject_type = 'account' OR (gp.kind = 'group' AND gp.status = 'active'))`,
          [scope.type, scope.id],
        );
        for (const r of rows.rows) {
          const rawRole = String(r.role) as DelegatedObjectRole;
          const rank = scope.inherited ? (rawRole === 'user' ? 1 : 2) : ROLE_RANK[rawRole];
          const exp = r.expires_at ? new Date(r.expires_at).toISOString() : null;
          if (r.subject_type === 'account') {
            addPath(String(r.subject_id), {
              basis: scope.inherited ? 'inherited-role' : 'object-role',
              role: tierOfRank(rank),
              label: `${scope.labelPrefix} (${rawRole})`,
              expiresAt: exp,
              rank,
            });
          } else {
            const members = await queryable.query(
              `SELECT gm.account_principal_id::text AS id
                 FROM group_members gm
                 JOIN principals mp ON mp.id = gm.account_principal_id
                WHERE gm.group_id = $1::uuid
                  AND mp.kind = 'human' AND mp.status = 'active'
                  AND mp.parent_principal_id IS NULL AND NOT mp.legacy_identity`,
              [r.subject_id],
            );
            for (const m of members.rows) {
              addPath(String(m.id), {
                basis: scope.inherited ? 'inherited-role' : 'object-role',
                role: tierOfRank(rank),
                groupId: String(r.subject_id).toLowerCase(),
                groupName: String(r.group_name),
                label: `Group ${r.group_name} (${rawRole}${scope.inherited ? ', inherited' : ''})`,
                expiresAt: exp,
                rank,
              });
            }
          }
        }
      }
    }

    const legacyScopes: Array<{ type: ObjectAccessType; id: string; inherited: boolean }> = [
      { type: meta.objectType, id: meta.objectId, inherited: false },
    ];
    if (options.includeParentProject && meta.objectType === 'task' && meta.projectId
      && meta.projectStatus === 'active' && !meta.restrictedAccess && !meta.phaseRestrictedAccess) {
      legacyScopes.push({ type: 'project', id: meta.projectId, inherited: true });
    }
    for (const ls of legacyScopes) {
      const gRows = await queryable.query(
        `SELECT g.grantee_type, g.grantee_id::text AS grantee_id, g.verb, g.expires_at, gr.name AS group_name
           FROM grants g
           LEFT JOIN groups gr ON g.grantee_type = 'group' AND gr.id = g.grantee_id
           LEFT JOIN principals gp ON g.grantee_type = 'group' AND gp.id = g.grantee_id
          WHERE g.resource_type = $1 AND g.resource_id = $2::uuid
            AND g.verb IN ('read', 'write', 'admin', 'use')
            AND (g.expires_at IS NULL OR g.expires_at > NOW())
            AND (g.grantee_type = 'principal' OR (gp.kind = 'group' AND gp.status = 'active'))`,
        [ls.type, ls.id],
      );
      for (const gr of gRows.rows) {
        const verb = String(gr.verb);
        const rank = ls.inherited
          ? (verb === 'read' ? 1 : verb === 'write' || verb === 'admin' ? 2 : 0)
          : (verb === 'read' || verb === 'use' ? 1 : verb === 'write' ? 2 : 3);
        if (rank === 0) continue;
        const exp = gr.expires_at ? new Date(gr.expires_at).toISOString() : null;
        if (gr.grantee_type === 'principal') {
          addPath(String(gr.grantee_id), {
            basis: ls.inherited ? 'inherited-grant' : 'grant',
            role: tierOfRank(rank),
            label: `Legacy grant (${verb}${ls.inherited ? ', Project' : ''})`,
            expiresAt: exp,
            rank,
          });
        } else {
          const members = await queryable.query(
            `SELECT gm.account_principal_id::text AS id FROM group_members gm
               JOIN principals mp ON mp.id = gm.account_principal_id
              WHERE gm.group_id = $1::uuid AND mp.kind = 'human' AND mp.status = 'active'
                AND mp.parent_principal_id IS NULL AND NOT mp.legacy_identity`,
            [gr.grantee_id],
          );
          for (const m of members.rows) {
            addPath(String(m.id), {
              basis: ls.inherited ? 'inherited-grant' : 'grant',
              role: tierOfRank(rank),
              groupId: String(gr.grantee_id).toLowerCase(),
              groupName: String(gr.group_name),
              label: `Legacy Group ${gr.group_name} (${verb})`,
              expiresAt: exp,
              rank,
            });
          }
        }
      }
    }

    if (meta.objectType === 'task') {
      if (meta.claimantPrincipalId) addPath(meta.claimantPrincipalId, { basis: 'claimant', role: 'user', label: 'Task claimant', rank: 1 });
      if (meta.shepherdPrincipalId) addPath(meta.shepherdPrincipalId, { basis: 'shepherd', role: 'user', label: 'Task Shepherd', rank: 1 });
      if (meta.verifierPrincipalId) addPath(meta.verifierPrincipalId, { basis: 'verifier', role: 'user', label: 'Task Verifier', rank: 1 });
    }

    if (options.includeGlobalAdmins) {
      const admins = await queryable.query(
        `SELECT id::text AS id FROM principals WHERE kind = 'human' AND status = 'active'
            AND parent_principal_id IS NULL AND NOT legacy_identity AND lower(COALESCE(role, '')) IN ('admin', 'operator', 'orchestrator')`,
      );
      for (const a of admins.rows) {
        addPath(String(a.id), { basis: 'administrator', role: 'owner', label: 'Global administrator', rank: 4 });
      }
    }

    const candidateSet = new Set<string>(pathsByAccount.keys());
    for (const c of options.candidateAccountIds ?? []) candidateSet.add(c.toLowerCase());
    const allIds = [...candidateSet].sort();
    const totalCount = allIds.length;
    const boundedIds = allIds.slice(0, OBJECT_SHARE_MAX_AFFECTED);
    const truncatedMemberCount = Math.max(0, totalCount - boundedIds.length);

    const byAccount = new Map<string, {
      principalId: string;
      handle: string;
      displayName: string | null;
      accountRoleCeiling: 'viewer' | 'standard';
      tier: EffectiveObjectTier;
      rank: number;
      actions: string[];
      knowledge: 'read' | 'write' | 'none';
      paths: Array<{ basis: string; role?: string; label: string }>;
    }>();

    if (boundedIds.length === 0) {
      return { people: [], byAccount, totalCount, truncatedMemberCount };
    }

    const pRows = await queryable.query(
      `SELECT id::text AS id, handle, display_name, role
         FROM principals
        WHERE id = ANY($1::uuid[]) AND kind = 'human' AND status = 'active'
          AND parent_principal_id IS NULL AND NOT legacy_identity
        ORDER BY COALESCE(NULLIF(trim(display_name), ''), handle) ASC, id ASC`,
      [boundedIds],
    );

    const people: Array<{
      principalId: string;
      handle: string;
      displayName: string | null;
      accountRoleCeiling: 'viewer' | 'standard';
      effectiveRole: 'owner' | 'admin' | 'manager' | 'user';
      effectiveTier: EffectiveObjectTier;
      directActions: string[];
      knowledgeOperation: 'read' | 'write' | 'none';
      paths: Array<{ basis: string; role?: string; label: string; groupId?: string; groupName?: string; expiresAt?: string | null }>;
    }> = [];

    for (const row of pRows.rows) {
      const id = String(row.id).toLowerCase();
      const ceiling = accountCeilingOf(row.role);
      const rawPaths = pathsByAccount.get(id) ?? [];
      const rawRank = rawPaths.reduce((m, p) => Math.max(m, p.rank), 0);
      const effectiveRank = ceiling === 'viewer' ? Math.min(rawRank, 1) : rawRank;
      const tier = tierOfRank(effectiveRank);
      const actions = ceiling === 'viewer' ? (effectiveRank > 0 ? ['read'] : []) : actionsForTier(meta.objectType, tier);
      const knowledge: 'read' | 'write' | 'none' = meta.objectType !== 'project'
        ? 'none'
        : tier === 'none'
          ? 'none'
          : (tier === 'user' || meta.status !== 'active' || ceiling === 'viewer') ? 'read' : 'write';

      byAccount.set(id, {
        principalId: id,
        handle: String(row.handle),
        displayName: row.display_name ?? null,
        accountRoleCeiling: ceiling,
        tier,
        rank: effectiveRank,
        actions,
        knowledge,
        paths: rawPaths.map(({ basis, role, label }) => ({ basis, role, label })),
      });
      if (effectiveRank > 0) {
        people.push({
          principalId: id,
          handle: String(row.handle),
          displayName: row.display_name ?? null,
          accountRoleCeiling: ceiling,
          effectiveRole: isReadableEffectiveRole(tier),
          effectiveTier: tier,
          directActions: actions,
          knowledgeOperation: knowledge,
          paths: rawPaths.map(({ basis, role, label, groupId, groupName, expiresAt }) => ({
            basis,
            ...(role ? { role } : {}),
            label,
            ...(groupId ? { groupId, groupName } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          })),
        });
      }
    }

    return { people, byAccount, totalCount, truncatedMemberCount };
  }

  private normalizeAndValidateBatch(rawBody: unknown): {
    upserts: ShareBatchUpsert[];
    removals: string[];
    stepUpToken?: string;
    reason?: string;
  } {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new ObjectRoleError(400, 'INVALID_REQUEST_BODY', 'Request body must be a JSON object');
    }
    const body = rawBody as Record<string, unknown>;
    const allowedKeys = new Set(['upserts', 'removals', 'stepUpToken', 'reason']);
    for (const k of Object.keys(body)) {
      if (!allowedKeys.has(k)) throw new ObjectRoleError(400, 'UNKNOWN_FIELD', `Unknown field '${k}'`, k);
    }
    const rawUpserts = body.upserts === undefined ? [] : body.upserts;
    const rawRemovals = body.removals === undefined ? [] : body.removals;
    if (!Array.isArray(rawUpserts) || rawUpserts.length > 50) {
      throw new ObjectRoleError(422, 'INVALID_SHARE_BATCH', 'upserts must be an array of at most 50 entries', 'upserts');
    }
    if (!Array.isArray(rawRemovals) || rawRemovals.length > 50) {
      throw new ObjectRoleError(422, 'INVALID_SHARE_BATCH', 'removals must be an array of at most 50 UUIDs', 'removals');
    }
    if (rawUpserts.length + rawRemovals.length === 0) {
      throw new ObjectRoleError(422, 'EMPTY_SHARE_BATCH', 'At least one upsert or removal is required');
    }
    if (body.stepUpToken !== undefined && typeof body.stepUpToken !== 'string') {
      throw new ObjectRoleError(422, 'INVALID_FIELD', 'stepUpToken must be a string', 'stepUpToken');
    }
    if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 500)) {
      throw new ObjectRoleError(422, 'INVALID_FIELD', 'reason must be at most 500 characters', 'reason');
    }

    const seenTargets = new Set<string>();
    const upserts: ShareBatchUpsert[] = rawUpserts.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new ObjectRoleError(422, 'INVALID_SHARE_BATCH', `upserts[${idx}] must be an object`);
      }
      const entry = item as Record<string, unknown>;
      for (const k of Object.keys(entry)) {
        if (!['subjectType', 'subjectId', 'role', 'expiresAt'].includes(k)) {
          throw new ObjectRoleError(400, 'UNKNOWN_FIELD', `Unknown field '${k}' in upserts[${idx}]`, k);
        }
      }
      if (entry.subjectType !== 'account' && entry.subjectType !== 'group') {
        throw new ObjectRoleError(422, 'INVALID_SHARE_SUBJECT', 'subjectType must be account or group', 'subjectType');
      }
      if (typeof entry.subjectId !== 'string' || !UUID_RE.test(entry.subjectId)) {
        throw new ObjectRoleError(422, 'INVALID_SHARE_SUBJECT', 'subjectId must be a full UUID', 'subjectId');
      }
      if (!isDelegatedObjectRole(entry.role)) {
        throw new ObjectRoleError(422, 'INVALID_SHARE_ROLE', `role must be one of: ${DELEGATED_OBJECT_ROLES.join(', ')}`, 'role');
      }
      let expiresAt: string | null = null;
      if (entry.expiresAt !== undefined && entry.expiresAt !== null) {
        if (typeof entry.expiresAt !== 'string') {
          throw new ObjectRoleError(422, 'INVALID_EXPIRES_AT', 'expiresAt must be an ISO timestamp string or null', 'expiresAt');
        }
        const parsed = new Date(entry.expiresAt);
        if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
          throw new ObjectRoleError(422, 'INVALID_EXPIRES_AT', 'expiresAt must be a valid future ISO timestamp', 'expiresAt');
        }
        expiresAt = parsed.toISOString();
      }
      const subjectId = entry.subjectId.toLowerCase();
      const targetKey = `${entry.subjectType}:${subjectId}`;
      if (seenTargets.has(targetKey)) {
        throw new ObjectRoleError(422, 'DUPLICATE_BATCH_TARGET', `Duplicate subject ${targetKey} in upserts`, 'upserts');
      }
      seenTargets.add(targetKey);
      return { subjectType: entry.subjectType, subjectId, role: entry.role, expiresAt };
    });

    const seenRemovals = new Set<string>();
    const removals: string[] = rawRemovals.map((id) => {
      if (typeof id !== 'string' || !UUID_RE.test(id)) {
        throw new ObjectRoleError(422, 'INVALID_GRANT_ID', 'Each removal must be a valid grant UUID', 'removals');
      }
      const lower = id.toLowerCase();
      if (seenRemovals.has(lower)) {
        throw new ObjectRoleError(422, 'DUPLICATE_BATCH_TARGET', `Duplicate grant id ${lower} in removals`, 'removals');
      }
      seenRemovals.add(lower);
      return lower;
    });

    return {
      upserts,
      removals,
      stepUpToken: body.stepUpToken as string | undefined,
      reason: typeof body.reason === 'string' ? body.reason.trim() : undefined,
    };
  }

  private async validateBatchGovernance(
    client: Queryable,
    standing: CallerStanding,
    ctx: ObjectRoleAuthContext,
    objectType: ObjectAccessType,
    objectId: string,
    upserts: ShareBatchUpsert[],
    removals: string[],
    lockForUpdate: boolean,
    skipAudit = false,
  ): Promise<{
    existingByTarget: Map<string, { id: string; subjectType: 'account' | 'group'; subjectId: string; role: DelegatedObjectRole; expiresAt: string | null }>;
    removalRows: Array<{ id: string; subjectType: 'account' | 'group'; subjectId: string; role: DelegatedObjectRole }>;
    requiresStepUp: boolean;
    affectedCandidateAccounts: string[];
    downgradedAdminOrManagerAccounts: string[];
  }> {
    const lock = lockForUpdate ? ' FOR UPDATE' : '';
    const removalRows: Array<{ id: string; subjectType: 'account' | 'group'; subjectId: string; role: DelegatedObjectRole }> = [];
    const existingByTarget = new Map<string, { id: string; subjectType: 'account' | 'group'; subjectId: string; role: DelegatedObjectRole; expiresAt: string | null }>();
    const affectedCandidateAccounts = new Set<string>();
    const downgradedAdminOrManagerAccounts: string[] = [];
    const recordDenial = (action: string, code: string, extra: Record<string, unknown> = {}) =>
      skipAudit ? Promise.resolve() : this.auditDenial(ctx.audit, action, objectType, objectId, code, extra);
    let requiresStepUp = false;

    const removalIdsSorted = [...removals].sort();
    for (const grantId of removalIdsSorted) {
      const found = await client.query(
        `SELECT id::text AS id, subject_type, subject_id::text AS subject_id, role
           FROM object_role_grants
          WHERE id = $1::uuid AND object_type = $2 AND object_id = $3::uuid${lock}`,
        [grantId, objectType, objectId],
      );
      if (found.rows.length !== 1) {
        throw new ObjectRoleError(404, 'OBJECT_SHARE_GRANT_NOT_FOUND', 'Object share grant not found');
      }
      const row = found.rows[0];
      const existingRole = String(row.role) as DelegatedObjectRole;
      const subjectType = row.subject_type as 'account' | 'group';
      const subjectId = String(row.subject_id).toLowerCase();
      if (upserts.some((u) => u.subjectType === subjectType && u.subjectId === subjectId)) {
        throw new ObjectRoleError(422, 'DUPLICATE_BATCH_TARGET', 'Cannot simultaneously remove and upsert the same target in one batch');
      }
      if (standing.rank < 4 && subjectType === 'account' && subjectId === standing.accountPrincipalId) {
        await recordDenial('object_share.revoked', 'SELF_ROLE_MUTATION_REFUSED', { grantId });
        throw new ObjectRoleError(403, 'SELF_ROLE_MUTATION_REFUSED', 'Non-owners cannot modify or revoke their own object role');
      }
      if (standing.rank < 4 && ROLE_RANK[existingRole] >= standing.rank) {
        await recordDenial('object_share.revoked', 'DELEGATION_CEILING_EXCEEDED', { grantId, existingRole });
        throw new ObjectRoleError(403, 'DELEGATION_CEILING_EXCEEDED', `Your ${standing.tier} role cannot revoke an existing ${existingRole} grant`);
      }
      if (existingRole === 'admin') requiresStepUp = true;
      removalRows.push({ id: String(row.id).toLowerCase(), subjectType, subjectId, role: existingRole });
      if (subjectType === 'account') {
        affectedCandidateAccounts.add(subjectId);
        if (existingRole === 'admin' || existingRole === 'manager') downgradedAdminOrManagerAccounts.push(subjectId);
      } else {
        const gms = await client.query('SELECT account_principal_id::text AS id FROM group_members WHERE group_id = $1::uuid', [subjectId]);
        for (const gm of gms.rows) affectedCandidateAccounts.add(String(gm.id).toLowerCase());
      }
    }

    const sortedUpserts = [...upserts].sort((a, b) => `${a.subjectType}:${a.subjectId}`.localeCompare(`${b.subjectType}:${b.subjectId}`));
    for (const u of sortedUpserts) {
      if (u.subjectType === 'account') {
        const p = await client.query(
          `SELECT id::text AS id, kind, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1::uuid${lockForUpdate ? ' FOR SHARE' : ''}`,
          [u.subjectId],
        );
        const row = p.rows[0];
        if (!row) throw new ObjectRoleError(404, 'SHARE_SUBJECT_NOT_FOUND', 'Target Account not found', 'subjectId');
        if (row.kind !== 'human' || row.parent_principal_id !== null || row.legacy_identity === true) {
          throw new ObjectRoleError(422, 'INVALID_SHARE_SUBJECT', 'Objects can only be shared with parentless human Accounts or active Groups', 'subjectId');
        }
        if (row.status !== 'active') {
          throw new ObjectRoleError(422, 'SHARE_TARGET_INACTIVE', 'Cannot share with an inactive Account', 'subjectId');
        }
        affectedCandidateAccounts.add(u.subjectId);
      } else {
        const g = await client.query(
          `SELECT gp.status, gp.kind FROM groups g JOIN principals gp ON gp.id = g.id WHERE g.id = $1::uuid${lockForUpdate ? ' FOR SHARE OF gp' : ''}`,
          [u.subjectId],
        );
        const row = g.rows[0];
        if (!row || row.kind !== 'group') throw new ObjectRoleError(404, 'SHARE_SUBJECT_NOT_FOUND', 'Target Group not found', 'subjectId');
        if (row.status !== 'active') {
          throw new ObjectRoleError(422, 'SHARE_TARGET_INACTIVE', 'Cannot share with a disabled Group', 'subjectId');
        }
        const gms = await client.query('SELECT account_principal_id::text AS id FROM group_members WHERE group_id = $1::uuid', [u.subjectId]);
        for (const gm of gms.rows) affectedCandidateAccounts.add(String(gm.id).toLowerCase());
      }

      if (standing.rank < 4 && u.subjectType === 'account' && u.subjectId === standing.accountPrincipalId) {
        await recordDenial('object_share.updated', 'SELF_ROLE_MUTATION_REFUSED');
        throw new ObjectRoleError(403, 'SELF_ROLE_MUTATION_REFUSED', 'Non-owners cannot modify their own object role');
      }
      if (standing.rank < 4 && u.subjectType === 'group' && ROLE_RANK[u.role] >= 2) {
        const member = await client.query(
          'SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid',
          [u.subjectId, standing.accountPrincipalId],
        );
        if (member.rows.length > 0) {
          await recordDenial('object_share.updated', 'SELF_GROUP_DELEGATION_REFUSED', { groupId: u.subjectId, role: u.role });
          throw new ObjectRoleError(403, 'SELF_GROUP_DELEGATION_REFUSED', 'Delegated Admins cannot grant Manager on a Group they belong to');
        }
      }

      const existing = await client.query(
        `SELECT id::text AS id, role, expires_at FROM object_role_grants
          WHERE object_type = $1 AND object_id = $2::uuid AND subject_type = $3 AND subject_id = $4::uuid${lock}`,
        [objectType, objectId, u.subjectType, u.subjectId],
      );
      if (existing.rows.length === 1) {
        const ex = existing.rows[0];
        const exRole = String(ex.role) as DelegatedObjectRole;
        existingByTarget.set(`${u.subjectType}:${u.subjectId}`, {
          id: String(ex.id).toLowerCase(),
          subjectType: u.subjectType,
          subjectId: u.subjectId,
          role: exRole,
          expiresAt: ex.expires_at ? new Date(ex.expires_at).toISOString() : null,
        });
        if (standing.rank < 4 && ROLE_RANK[exRole] >= standing.rank) {
          await recordDenial('object_share.updated', 'DELEGATION_CEILING_EXCEEDED', { existingRole: exRole, requestedRole: u.role });
          throw new ObjectRoleError(403, 'DELEGATION_CEILING_EXCEEDED', `Your ${standing.tier} role cannot modify an existing ${exRole} grant`);
        }
        if (exRole === 'admin') requiresStepUp = true;
        if (u.subjectType === 'account' && (exRole === 'admin' || exRole === 'manager') && u.role === 'user') {
          downgradedAdminOrManagerAccounts.push(u.subjectId);
        }
      }

      if (standing.rank < 4) {
        const { allowed, horizon } = maxHorizonForRole(standing.paths, u.role);
        if (!allowed) {
          await recordDenial('object_share.created', 'DELEGATION_CEILING_EXCEEDED', { requestedRole: u.role });
          throw new ObjectRoleError(403, 'DELEGATION_CEILING_EXCEEDED', `Your ${standing.tier} role cannot delegate ${u.role}`);
        }
        if (!withinHorizon(u.expiresAt ?? null, horizon)) {
          await recordDenial('object_share.created', 'EXPIRY_EXCEEDS_CALLER_HORIZON', { requestedExpiresAt: u.expiresAt, callerHorizon: horizon });
          throw new ObjectRoleError(422, 'EXPIRY_EXCEEDS_CALLER_HORIZON', 'Requested expiration exceeds your own delegated horizon', 'expiresAt', { callerHorizon: horizon });
        }
      }
      if (u.role === 'admin') requiresStepUp = true;
    }

    return {
      existingByTarget,
      removalRows,
      requiresStepUp,
      affectedCandidateAccounts: [...affectedCandidateAccounts].sort(),
      downgradedAdminOrManagerAccounts: [...new Set(downgradedAdminOrManagerAccounts)],
    };
  }

  private async applyWrites(
    client: PoolClient,
    objectType: ObjectAccessType,
    objectId: string,
    actorAccountId: string,
    upserts: ShareBatchUpsert[],
    removals: Array<{ id: string }>,
    existingByTarget: Map<string, { id: string }>,
  ): Promise<void> {
    if (removals.length > 0) {
      await client.query(
        'DELETE FROM object_role_grants WHERE id = ANY($1::uuid[]) AND object_type = $2 AND object_id = $3::uuid',
        [removals.map((r) => r.id), objectType, objectId],
      );
    }
    for (const u of upserts) {
      const existing = existingByTarget.get(`${u.subjectType}:${u.subjectId}`);
      if (existing) {
        await client.query(
          `UPDATE object_role_grants
              SET role = $2, expires_at = $3::timestamptz, granted_by_principal_id = $4::uuid, updated_at = NOW()
            WHERE id = $1::uuid`,
          [existing.id, u.role, u.expiresAt ?? null, actorAccountId],
        );
      } else {
        await client.query(
          `INSERT INTO object_role_grants
             (object_type, object_id, subject_type, subject_id, role, granted_by_principal_id, expires_at)
           VALUES ($1, $2::uuid, $3, $4::uuid, $5, $6::uuid, $7::timestamptz)`,
          [objectType, objectId, u.subjectType, u.subjectId, u.role, actorAccountId, u.expiresAt ?? null],
        );
      }
    }
  }

  private async buildDiffSummary(
    client: PoolClient,
    meta: ObjectMeta,
    before: Awaited<ReturnType<ObjectRoleService['computeEffectivePeopleSnapshot']>>,
    after: Awaited<ReturnType<ObjectRoleService['computeEffectivePeopleSnapshot']>>,
    includeParentProject: boolean,
    revokedManagerOrAdminAccounts: string[],
  ): Promise<ShareDiffChange[]> {
    const allIds = [...new Set([...before.byAccount.keys(), ...after.byAccount.keys()])].sort();
    const changes: ShareDiffChange[] = [];

    const survivingChildCounts = new Map<string, number>();
    const downgradedIds = allIds.filter((id) => {
      const b = before.byAccount.get(id);
      const a = after.byAccount.get(id);
      return (b?.rank ?? 0) > (a?.rank ?? 0);
    });
    if (meta.objectType === 'project' && downgradedIds.length > 0) {
      const childRes = await client.query(
        `SELECT org.subject_id::text AS account_id, COUNT(*)::int AS cnt
           FROM object_role_grants org
          WHERE org.subject_type = 'account'
            AND org.subject_id = ANY($1::uuid[])
            AND (org.expires_at IS NULL OR org.expires_at > NOW())
            AND (
              (org.object_type = 'phase' AND org.object_id IN (SELECT id FROM phases WHERE project_id = $2::uuid))
              OR (org.object_type = 'task' AND org.object_id IN (SELECT id FROM tasks WHERE project_id = $2::uuid))
              OR (org.object_type = 'report' AND org.object_id IN (SELECT id FROM reports WHERE project_id = $2::uuid AND deleted_at IS NULL))
            )
          GROUP BY org.subject_id`,
        [downgradedIds, meta.objectId],
      );
      for (const r of childRes.rows) {
        survivingChildCounts.set(String(r.account_id).toLowerCase(), Number(r.cnt));
      }
    }

    const authoredCounts = new Map<string, number>();
    if (revokedManagerOrAdminAccounts.length > 0) {
      const authRes = await client.query(
        `SELECT granted_by_principal_id::text AS author_id, COUNT(*)::int AS cnt
           FROM object_role_grants
          WHERE object_type = $1 AND object_id = $2::uuid
            AND granted_by_principal_id = ANY($3::uuid[])
            AND (expires_at IS NULL OR expires_at > NOW())
          GROUP BY granted_by_principal_id`,
        [meta.objectType, meta.objectId, revokedManagerOrAdminAccounts],
      );
      for (const r of authRes.rows) {
        authoredCounts.set(String(r.author_id).toLowerCase(), Number(r.cnt));
      }
    }

    for (const id of allIds) {
      const b = before.byAccount.get(id);
      const a = after.byAccount.get(id);
      const bRank = b?.rank ?? 0;
      const aRank = a?.rank ?? 0;
      const bTier = b?.tier ?? 'none';
      const aTier = a?.tier ?? 'none';
      const isRevokedManagerOrAdmin = revokedManagerOrAdminAccounts.includes(id);

      let outcome: ShareDiffChange['outcome'];
      if (bRank === 0 && aRank > 0) outcome = 'gained';
      else if (aRank > bRank) outcome = 'upgraded';
      else if (aRank === 0 && bRank > 0) outcome = 'revoked';
      else if (aRank < bRank) outcome = 'downgraded';
      else outcome = 'unchanged_retained';

      if (outcome === 'unchanged_retained' && bRank === 0 && !isRevokedManagerOrAdmin) continue;

      const survivingPaths = (a?.paths ?? [])
        .filter((p) => includeParentProject || !p.basis.startsWith('inherited'))
        .map((p) => p.label);

      changes.push({
        accountId: id,
        handle: a?.handle ?? b?.handle ?? id,
        displayName: a?.displayName ?? b?.displayName ?? null,
        beforeTier: bTier,
        afterTier: aTier,
        beforeActions: b?.actions ?? [],
        afterActions: a?.actions ?? [],
        outcome,
        survivingPaths,
        ...(meta.objectType === 'project' ? { beforeKnowledge: b?.knowledge ?? 'none', afterKnowledge: a?.knowledge ?? 'none' } : {}),
        ...(meta.objectType === 'project' && aRank < bRank ? { survivingChildCount: survivingChildCounts.get(id) ?? 0 } : {}),
        ...(isRevokedManagerOrAdmin ? { authoredActiveGrantCount: authoredCounts.get(id) ?? 0 } : {}),
      });
    }
    return changes;
  }

  async checkSimulateShare(
    client: Queryable,
    ctx: ObjectRoleAuthContext,
    objectType: ObjectAccessType,
    objectId: string,
    upserts: ShareBatchUpsert[],
    requestedRole?: DelegatedObjectRole,
  ): Promise<void> {
    if (!isObjectRoleSharingEnabled()) {
      throw new ObjectRoleError(503, 'FEATURE_DISABLED', 'Delegated object-role sharing is disabled by configuration');
    }
    const meta = await this.loadObjectMeta(client, objectType, objectId, false);
    if (!meta) throw new ObjectRoleError(404, notFoundCode(objectType), `${objectType} not found`);
    const standing = await this.resolveV0Standing(client, ctx, meta, { lockForShare: false });
    if (standing.denialCode) {
      throw new ObjectRoleError(403, standing.denialCode, 'You do not have permission to share this object');
    }
    if (upserts.length === 0 && requestedRole && standing.rank < 4) {
      const { allowed } = maxHorizonForRole(standing.paths, requestedRole);
      if (!allowed) {
        throw new ObjectRoleError(403, 'DELEGATION_CEILING_EXCEEDED', `Your ${standing.tier} role cannot delegate ${requestedRole}`);
      }
    }
    if (upserts.length > 0) {
      await this.validateBatchGovernance(client, standing, ctx, objectType, objectId, upserts, [], false, true);
    }
  }

  async previewChanges(req: AuthRequest, rawObjectType: unknown, rawObjectId: unknown, rawBody: unknown) {
    if (!isObjectRoleSharingEnabled()) {
      throw new ObjectRoleError(503, 'FEATURE_DISABLED', 'Delegated object-role sharing is disabled by configuration');
    }
    const objectType = parseObjectTypeOrThrow(rawObjectType);
    const ctx = authContextOf(req);
    const objectId = await this.ensureReadableOr404(ctx.actor, objectType, rawObjectId);

    const sessionKey = ctx.sessionId ?? ctx.principalId ?? 'anonymous';
    checkPreviewRateLimit(sessionKey);

    const parsed = this.normalizeAndValidateBatch(rawBody);
    const outerMeta = await this.loadObjectMeta(pool, objectType, objectId, false);
    if (!outerMeta) throw new ObjectRoleError(404, notFoundCode(objectType), `${objectType} not found`);
    const { readsParentProject, readsParentPhase } = await this.resolveCallerReadsParent(ctx.actor, outerMeta);

    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const meta = await this.loadObjectMeta(client, objectType, objectId, false);
      if (!meta) throw new ObjectRoleError(404, notFoundCode(objectType), `${objectType} not found`);

      const standing = await this.resolveV0Standing(client, ctx, meta, { lockForShare: false });
      if (standing.denialCode) {
        await this.auditDenial(ctx.audit, 'object_share.preview', objectType, objectId, standing.denialCode);
        throw new ObjectRoleError(403, standing.denialCode, 'You do not have permission to share this object');
      }

      const gov = await this.validateBatchGovernance(client, standing, ctx, objectType, objectId, parsed.upserts, parsed.removals, false);
      const before = await this.computeEffectivePeopleSnapshot(client, meta, {
        includeParentProject: readsParentProject,
        includeParentPhase: readsParentPhase,
        includeGlobalAdmins: standing.isGlobalAdmin,
        candidateAccountIds: gov.affectedCandidateAccounts,
      });

      await client.query('SAVEPOINT preview_sp');
      await this.applyWrites(client, objectType, objectId, standing.accountPrincipalId!, parsed.upserts, gov.removalRows, gov.existingByTarget);
      const after = await this.computeEffectivePeopleSnapshot(client, meta, {
        includeParentProject: readsParentProject,
        includeParentPhase: readsParentPhase,
        includeGlobalAdmins: standing.isGlobalAdmin,
        candidateAccountIds: gov.affectedCandidateAccounts,
      });

      const changes = await this.buildDiffSummary(client, meta, before, after, readsParentProject, gov.downgradedAdminOrManagerAccounts);

      await client.query('ROLLBACK TO SAVEPOINT preview_sp');
      await client.query('ROLLBACK');

      return {
        success: true,
        requiresStepUp: gov.requiresStepUp,
        changes: changes.filter((c) => c.outcome !== 'unchanged_retained' || gov.affectedCandidateAccounts.includes(c.accountId)),
        truncatedMemberCount: Math.max(before.truncatedMemberCount, after.truncatedMemberCount),
      };
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (err?.code === '40001') {
        throw new ObjectRoleError(409, 'PREVIEW_STALE', 'Access state changed while previewing; please retry');
      }
      throw err;
    } finally {
      client.release();
    }
  }

  private async executeMutationTransaction(
    req: AuthRequest,
    rawObjectType: unknown,
    rawObjectId: unknown,
    upserts: ShareBatchUpsert[],
    removals: string[],
    stepUpToken: string | undefined,
    auditAction: 'object_share.created' | 'object_share.updated' | 'object_share.revoked',
  ) {
    if (!isObjectRoleSharingEnabled()) {
      throw new ObjectRoleError(503, 'FEATURE_DISABLED', 'Delegated object-role sharing is disabled by configuration');
    }
    const objectType = parseObjectTypeOrThrow(rawObjectType);
    const ctx = authContextOf(req);
    const objectId = await this.ensureReadableOr404(ctx.actor, objectType, rawObjectId);

    const client = await pool.connect();
    let committedMeta: ObjectMeta | null = null;
    let notifyPrincipalIds: string[] = [];
    let afterGrants: any[] = [];
    let changes: ShareDiffChange[] = [];
    let truncatedMemberCount = 0;

    try {
      await client.query('BEGIN');
      const meta = await this.loadObjectMeta(client, objectType, objectId, true);
      if (!meta) throw new ObjectRoleError(404, notFoundCode(objectType), `${objectType} not found`);
      committedMeta = meta;

      const standing = await this.resolveV0Standing(client, ctx, meta, { lockForShare: true });
      if (standing.denialCode) {
        await this.auditDenial(ctx.audit, auditAction, objectType, objectId, standing.denialCode);
        throw new ObjectRoleError(403, standing.denialCode, 'You do not have permission to manage shares on this object');
      }

      const gov = await this.validateBatchGovernance(client, standing, ctx, objectType, objectId, upserts, removals, true);

      if (gov.requiresStepUp) {
        if (!stepUpToken) {
          const { stepUpRequiredError } = await import('./StepUpService');
          throw await stepUpRequiredError(
            standing.accountPrincipalId!,
            OBJECT_SHARE_STEP_UP_ACTION,
            `${objectType}:${objectId}`,
            'Delegating or revoking Object Admin requires step-up verification',
            client,
          );
        }
        await stepUpService.consume(client, {
          token: stepUpToken,
          principalId: standing.accountPrincipalId!,
          action: OBJECT_SHARE_STEP_UP_ACTION,
          targetId: `${objectType}:${objectId}`,
        });
      }

      const { readsParentProject, readsParentPhase } = await this.resolveCallerReadsParent(ctx.actor, meta);
      const before = await this.computeEffectivePeopleSnapshot(client, meta, {
        includeParentProject: readsParentProject,
        includeParentPhase: readsParentPhase,
        includeGlobalAdmins: standing.isGlobalAdmin,
        candidateAccountIds: gov.affectedCandidateAccounts,
      });

      await this.applyWrites(client, objectType, objectId, standing.accountPrincipalId!, upserts, gov.removalRows, gov.existingByTarget);

      const after = await this.computeEffectivePeopleSnapshot(client, meta, {
        includeParentProject: readsParentProject,
        includeParentPhase: readsParentPhase,
        includeGlobalAdmins: standing.isGlobalAdmin,
        candidateAccountIds: gov.affectedCandidateAccounts,
      });

      changes = (await this.buildDiffSummary(client, meta, before, after, readsParentProject, gov.downgradedAdminOrManagerAccounts))
        .filter((c) => c.outcome !== 'unchanged_retained' || gov.affectedCandidateAccounts.includes(c.accountId));
      truncatedMemberCount = Math.max(before.truncatedMemberCount, after.truncatedMemberCount);

      notifyPrincipalIds = [...new Set([...gov.affectedCandidateAccounts, standing.accountPrincipalId!])];
      if (meta.ownerPrincipalId) notifyPrincipalIds.push(meta.ownerPrincipalId);

      await auditService.record({
        action: auditAction,
        actor: ctx.audit,
        resourceType: objectType,
        resourceId: objectId,
        metadata: {
          upserts: upserts.map((u) => ({ subjectType: u.subjectType, subjectId: u.subjectId, role: u.role, expiresAt: u.expiresAt ?? null })),
          removals: gov.removalRows.map((r) => ({ id: r.id, subjectType: r.subjectType, subjectId: r.subjectId, role: r.role })),
          stepUpRequired: gov.requiresStepUp,
        },
      }, client);

      if (FEED_OBJECT_TYPES.has(objectType)) {
        await feedEventService.emit(client, {
          name: `${objectType}.acl_changed`,
          objectType: objectType as FeedObjectType,
          objectId,
          actorPrincipalId: standing.accountPrincipalId,
          actorHandle: standing.handle,
          projectId: meta.projectId ?? (objectType === 'project' ? objectId : null),
          ownerPrincipalId: meta.ownerPrincipalId,
          payload: {},
        });
      }

      const grantsRes = await client.query(
        `SELECT id::text AS id, object_type, object_id::text AS object_id, subject_type, subject_id::text AS subject_id,
                role, granted_by_principal_id::text AS granted_by_principal_id, expires_at, created_at, updated_at
           FROM object_role_grants
          WHERE object_type = $1 AND object_id = $2::uuid
          ORDER BY created_at ASC, id ASC`,
        [objectType, objectId],
      );
      afterGrants = grantsRes.rows.map((r) => ({
        id: String(r.id).toLowerCase(),
        objectType: String(r.object_type),
        objectId: String(r.object_id).toLowerCase(),
        subjectType: String(r.subject_type),
        subjectId: String(r.subject_id).toLowerCase(),
        role: String(r.role),
        grantedByPrincipalId: r.granted_by_principal_id ? String(r.granted_by_principal_id).toLowerCase() : null,
        expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
      }));

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    if (committedMeta && notifyPrincipalIds.length > 0 && objectRoleInvalidationSink) {
      objectRoleInvalidationSink(notifyPrincipalIds);
    }

    return {
      success: true,
      grants: afterGrants,
      changes,
      truncatedMemberCount,
      removedRowsCount: removals.length,
    };
  }

  async applyBatchGrants(req: AuthRequest, rawObjectType: unknown, rawObjectId: unknown, rawBody: unknown) {
    const parsed = this.normalizeAndValidateBatch(rawBody);
    const action = parsed.upserts.length > 0 && parsed.removals.length === 0
      ? 'object_share.created'
      : parsed.upserts.length === 0 && parsed.removals.length > 0
        ? 'object_share.revoked'
        : 'object_share.updated';
    return this.executeMutationTransaction(req, rawObjectType, rawObjectId, parsed.upserts, parsed.removals, parsed.stepUpToken, action);
  }

  async patchGrant(req: AuthRequest, rawObjectType: unknown, rawObjectId: unknown, rawGrantId: unknown, rawBody: unknown) {
    const objectType = parseObjectTypeOrThrow(rawObjectType);
    const ctx = authContextOf(req);
    const objectId = await this.ensureReadableOr404(ctx.actor, objectType, rawObjectId);
    const grantId = parseUuidOrThrow(rawGrantId, 'INVALID_GRANT_ID', 'grant id');

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new ObjectRoleError(400, 'INVALID_REQUEST_BODY', 'Request body must be a JSON object');
    }
    const body = rawBody as Record<string, unknown>;
    for (const k of Object.keys(body)) {
      if (!['role', 'expiresAt', 'stepUpToken'].includes(k)) {
        throw new ObjectRoleError(400, 'UNKNOWN_FIELD', `Unknown field '${k}'`, k);
      }
    }
    if (!('role' in body) && !('expiresAt' in body)) {
      throw new ObjectRoleError(422, 'INVALID_SHARE_BATCH', 'Provide role or expiresAt to update');
    }

    const row = (await pool.query(
      'SELECT subject_type, subject_id::text AS subject_id, role, expires_at FROM object_role_grants WHERE id = $1::uuid AND object_type = $2 AND object_id = $3::uuid',
      [grantId, objectType, objectId],
    )).rows[0];
    if (!row) throw new ObjectRoleError(404, 'OBJECT_SHARE_GRANT_NOT_FOUND', 'Object share grant not found');

    const role = 'role' in body ? body.role : row.role;
    if (!isDelegatedObjectRole(role)) {
      throw new ObjectRoleError(422, 'INVALID_SHARE_ROLE', `role must be one of: ${DELEGATED_OBJECT_ROLES.join(', ')}`, 'role');
    }
    let expiresAt: string | null = row.expires_at ? new Date(row.expires_at).toISOString() : null;
    if ('expiresAt' in body) {
      if (body.expiresAt === null) {
        expiresAt = null;
      } else if (typeof body.expiresAt === 'string') {
        const parsed = new Date(body.expiresAt);
        if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
          throw new ObjectRoleError(422, 'INVALID_EXPIRES_AT', 'expiresAt must be a valid future ISO timestamp', 'expiresAt');
        }
        expiresAt = parsed.toISOString();
      } else {
        throw new ObjectRoleError(422, 'INVALID_EXPIRES_AT', 'expiresAt must be an ISO timestamp string or null', 'expiresAt');
      }
    }

    const stepUpToken = typeof body.stepUpToken === 'string' ? body.stepUpToken : undefined;
    const result = await this.executeMutationTransaction(
      req,
      objectType,
      objectId,
      [{ subjectType: row.subject_type, subjectId: String(row.subject_id).toLowerCase(), role, expiresAt }],
      [],
      stepUpToken,
      'object_share.updated',
    );
    const updatedGrant = result.grants.find((g) => g.id === grantId) ?? null;
    return { success: true, grant: updatedGrant, changes: result.changes, truncatedMemberCount: result.truncatedMemberCount };
  }

  async deleteGrant(req: AuthRequest, rawObjectType: unknown, rawObjectId: unknown, rawGrantId: unknown, rawBody: unknown) {
    const objectType = parseObjectTypeOrThrow(rawObjectType);
    const ctx = authContextOf(req);
    const objectId = await this.ensureReadableOr404(ctx.actor, objectType, rawObjectId);
    const grantId = parseUuidOrThrow(rawGrantId, 'INVALID_GRANT_ID', 'grant id');

    let stepUpToken: string | undefined;
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      const b = rawBody as Record<string, unknown>;
      for (const k of Object.keys(b)) {
        if (k !== 'stepUpToken') throw new ObjectRoleError(400, 'UNKNOWN_FIELD', `Unknown field '${k}'`, k);
      }
      if (typeof b.stepUpToken === 'string') stepUpToken = b.stepUpToken;
    }
    if (!stepUpToken && typeof req.get('x-step-up-token') === 'string') {
      stepUpToken = req.get('x-step-up-token') ?? undefined;
    }

    const existing = (await pool.query(
      'SELECT subject_type, subject_id::text AS subject_id, role FROM object_role_grants WHERE id = $1::uuid AND object_type = $2 AND object_id = $3::uuid',
      [grantId, objectType, objectId],
    )).rows[0];
    if (!existing) throw new ObjectRoleError(404, 'OBJECT_SHARE_GRANT_NOT_FOUND', 'Object share grant not found');

    const result = await this.executeMutationTransaction(
      req,
      objectType,
      objectId,
      [],
      [grantId],
      stepUpToken,
      'object_share.revoked',
    );
    const authoredActiveGrantCount = result.changes.find((c) => c.authoredActiveGrantCount !== undefined)?.authoredActiveGrantCount ?? 0;
    return {
      success: true,
      revokedGrantId: grantId,
      changes: result.changes,
      authoredActiveGrantCount,
      truncatedMemberCount: result.truncatedMemberCount,
    };
  }
}

export const objectRoleService = new ObjectRoleService();
