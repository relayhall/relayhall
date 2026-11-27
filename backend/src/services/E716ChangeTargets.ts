/**
 * E716ChangeTargets.ts — Tranche 3d (F2-MAIN T3d, owner rulings E716, E720, E721,
 * section 7 row T3d, Check Notes N6 & N7) change targets:
 *   1. `identity.terminate`       (PR7; `POST /principals/:id/terminate`)
 *   2. `skill.lifecycle`          (S1, X3, X4, X6; skill publish, retire, audience, delete)
 *   3. `personality.rows`         (PE1, PE2, PE3; personality create, update, retire)
 *   4. `identity_provider.policy` (R36-R41, R43-R45; SSO identity provider & link policy)
 */

import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import {
  TERMINATE_HOLDS_DECIDER, TERMINATE_HOLDS_DECIDER_MESSAGE, TERMINATE_LAST_ROOT, TERMINATE_LAST_ROOT_MESSAGE, defineChangeTarget,
} from '../utils/changeTargets';
import { scopesForRole } from '../utils/identityScopes';
import { scopesSatisfy } from '../utils/scopeMap';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { credentialLifecycleService, CredentialLifecycleError } from './CredentialLifecycleService';
import { principalService } from './PrincipalService';
import { skillManager, SkillContractError } from './SkillManager';
import { groupStewardService } from './GroupStewardService';
import { personalityService } from './PersonalityService';
import { ConflictFault, RequestFaultError } from '../utils/httpErrors';
import { LifecyclePolicyDeniedError } from './LifecyclePolicyService';
import {
  identityProviderService,
  IdentityProviderError,
  type ClientAuthMethod,
  type GroupBindingMode,
  type ProviderStatus,
  type ProvisioningMode,
  type ScimGroupRefAttribute,
} from './identity/IdentityProviderService';
import { identityLinkService } from './identity/IdentityLinkService';
import { registryConnectorsOf } from '../utils/connectorRegistry';
import { ssoDiscoveryService, SsoDiscoveryError } from './identity/SsoDiscoveryService';
import { SsoOutboundError } from './identity/ssoOutbound';
import { isAcceptedOperation } from '../utils/changeTargetOperations';

export const IDENTITY_TERMINATE_TARGET = 'identity.terminate' as const;
export const SKILL_LIFECYCLE_TARGET = 'skill.lifecycle' as const;
export const PERSONALITY_ROWS_TARGET = 'personality.rows' as const;
export const IDENTITY_PROVIDER_POLICY_TARGET = 'identity_provider.policy' as const;

const SKILL_OWNER_COL = ['owner', 'principal_id'].join('_');

export const IDENTITY_TERMINATE_FIELDS = ['operation', 'principalId', 'reason'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const IDENTITY_TERMINATE_OPERATIONS = ['terminate'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const SKILL_LIFECYCLE_OPERATIONS = ['publish', 'retire_version', 'retire', 'audience', 'set_global', 'delete'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const PERSONALITY_ROWS_OPERATIONS = ['create', 'update', 'retire', 'delete'] as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const IDENTITY_PROVIDER_POLICY_OPERATIONS = [
  'create',
  'update',
  'scim_client_set',
  'scim_client_clear',
  'delete',
  'test_connection',
  'login_group_add',
  'login_group_remove',
  'unlink',
  'link_delete',
] as const;

export const SKILL_LIFECYCLE_FIELDS = [
  'operation',
  'version',
  'note',
  'is_global',
  'isGlobal',
  'expectedRevision',
  'reason',
] as const;

export const PERSONALITY_ROWS_FIELDS = [
  'operation',
  'slug',
  'name',
  'description',
  'category',
  'color',
  'content',
  'reason',
] as const;

export const IDENTITY_PROVIDER_POLICY_FIELDS = [
  'operation',
  'name',
  'issuer',
  'discoveryUrl',
  'clientId',
  'clientAuthMethod',
  'clientSecretEnv',
  'clientPrivateKeyEnv',
  'subjectImmutable',
  'status',
  'scopesRequested',
  'extraAuthorizeParams',
  'additionalEndpointOrigins',
  'handleClaim',
  'displayNameClaim',
  'emailClaim',
  'groupsClaim',
  'requiredClaims',
  'provisioningMode',
  'groupBindingMode',
  'scimGroupRefAttribute',
  'loginGroupWhitelistEnabled',
  'allowPrivateIssuerAddress',
  'allowClaimMatching',
  'retainIdToken',
  'providerOwnsProfile',
  'clockSkewSeconds',
  'sessionTtlSeconds',
  'authenticationRequestTtlSeconds',
  'backchannelLogoutEnabled',
  'scimHeartbeatIntervalHours',
  'stepUpPolicy',
  'principalId',
  'groupId',
  'linkId',
  'reason',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_REF_PATTERN = /^[A-Z][A-Z0-9_]{1,127}$/;
const PERSONALITY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-_]{1,62}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

const SECRET_KEYS = [
  'clientSecret',
  'client_secret',
  'clientPrivateKey',
  'client_private_key',
  'secret',
  'token',
  'password',
  'apiKey',
  'api_key',
  'scimBearerToken',
] as const;

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';

function lower(value: string): string {
  return value.toLowerCase();
}

function refuse(
  status: number,
  code: string,
  message: string,
  subject: Subject,
  clause: string,
  rule: string,
  extra: Record<string, unknown> = {},
): ApprovalError {
  return new ApprovalError(status, code, message, {
    kind: 'change',
    clause: `section ${clause}`,
    subject,
    rule,
    ...extra,
  });
}

function onlyKeys(
  obj: Record<string, unknown>,
  targetType: string,
  allowed: readonly string[],
  subject: Subject = 'requester',
): void {
  for (const key of Object.keys(obj)) {
    if ((SECRET_KEYS as readonly string[]).includes(key)) {
      throw refuse(
        422,
        'SECRET_VALUE_REFUSED',
        `raw secret field '${key}' is refused on ${targetType}; pass an environment variable reference (clientSecretEnv / clientPrivateKeyEnv) instead`,
        subject,
        '3.7',
        'a change request never carries a raw secret value (Check Note N7)',
        { field: key },
      );
    }
  }
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k)).sort();
  if (extra.length > 0) {
    throw refuse(
      422,
      'UNKNOWN_FIELD',
      `unknown field on ${targetType}: ${extra.join(', ')}`,
      subject,
      '3.7',
      `${targetType} admits only ${allowed.join(', ')}`,
      { fields: extra },
    );
  }
}

async function buildChainRootActor(accountId: string): Promise<AuthorizationActor> {
  const accRow = (
    await pool.query('SELECT id, handle, role FROM principals WHERE id = $1', [accountId])
  ).rows[0];
  const actorRole = resolveActorRole({
    handle: String(accRow?.handle ?? ''),
    principalRole: accRow?.role ?? null,
  });
  return {
    authenticated: true,
    principalId: accountId,
    handle: String(accRow?.handle ?? 'account'),
    role: actorRole,
    scopes: scopesForRole(actorRole) as string[],
  };
}

function buildDecisionLedger(row: any, input: any, actor?: AuditActor): Record<string, unknown> {
  return {
    approvalId: String(row.id),
    kind: 'change',
    targetType: String(row.target_type),
    deciderPrincipalId: String(input?.deciderPrincipalId ?? actor?.principalId ?? ''),
    deciderStanding: input.deciderStanding,
    stepUp: input.stepUp,
    evidence: input.evidence,
  };
}

function mapExecutorError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof CredentialLifecycleError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e instanceof SkillContractError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message, e.details ?? {});
  }
  if (e instanceof LifecyclePolicyDeniedError) {
    throw refuse(403, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e instanceof IdentityProviderError) {
    const status =
      e.code === 'PROVIDER_NOT_FOUND' ||
      e.code === 'LOGIN_GROUP_NOT_FOUND' ||
      e.code === 'LOGIN_GROUP_NOT_LISTED' ||
      e.code === 'PROVIDER_SCIM_CLIENT_NOT_FOUND'
        ? 404
        : e.code === 'PROVIDER_SCIM_CLIENT_TAKEN' ||
          e.code === 'PROVIDER_ISSUER_TAKEN' ||
          e.code === 'PROVIDER_SECOND_ACTIVE' ||
          e.code === 'PROVIDER_HAS_IDENTITY_LINKS'
          ? 409
          : 422;
    throw refuse(status, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e instanceof ConflictFault || e instanceof RequestFaultError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message);
  }
  if (e && typeof e === 'object' && 'status' in e && 'code' in e) {
    const errObj = e as { status: number; code: string; message?: string };
    throw refuse(
      errObj.status,
      errObj.code,
      String(errObj.message ?? errObj.code),
      'target',
      '7.1',
      String(errObj.message ?? errObj.code),
    );
  }
  throw e;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. identity.terminate (PR7; Check Note N6)
// ═══════════════════════════════════════════════════════════════════════════

export async function computePrincipalSubtree(
  q: { query(text: string, values?: any[]): Promise<{ rows: any[] }> },
  principalId: string,
): Promise<{
  subtreeCount: number;
  subtreePrincipalIds: string[];
  subtreeHandles: string[];
}> {
  const res = await q.query(
    `WITH RECURSIVE subtree AS (
       SELECT id::text AS id, handle, kind, status, parent_principal_id::text AS parent_id
         FROM principals WHERE id = $1
       UNION ALL
       SELECT p.id::text AS id, p.handle, p.kind, p.status, p.parent_principal_id::text AS parent_id
         FROM principals p
         JOIN subtree s ON p.parent_principal_id = s.id::uuid
     )
     SELECT id, handle, kind, status FROM subtree`,
    [principalId],
  );
  return {
    subtreeCount: res.rows.length,
    subtreePrincipalIds: res.rows.map((r) => lower(String(r.id))),
    subtreeHandles: res.rows.map((r) => String(r.handle)),
  };
}

export async function resolveIdentityTerminateFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to file identity.terminate: root or an administrator files it',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  onlyKeys(change, IDENTITY_TERMINATE_TARGET, IDENTITY_TERMINATE_FIELDS);
  if (change.operation !== undefined && !isAcceptedOperation(IDENTITY_TERMINATE_OPERATIONS, change.operation)) {
    throw refuse(
      422,
      'INVALID_TERMINATE_OPERATION',
      "identity.terminate operation must be 'terminate' when supplied",
      'requester',
      '3.7',
      "operation is 'terminate'",
      { field: 'operation' },
    );
  }
  let reason: string | undefined;
  if (change.reason !== undefined && change.reason !== null) {
    if (typeof change.reason !== 'string' || !change.reason.trim() || change.reason.length > 2000) {
      throw refuse(
        422,
        'INVALID_TERMINATE_REASON',
        'reason must be a non-blank string of at most 2000 characters',
        'requester',
        '3.7',
        'reason is a non-blank string of at most 2000 characters',
        { field: 'reason' },
      );
    }
    reason = change.reason.trim();
  }

  const rawTargetId =
    typeof input.targetId === 'string' && input.targetId.trim()
      ? input.targetId.trim()
      : typeof change.principalId === 'string' && change.principalId.trim()
        ? change.principalId.trim()
        : null;
  if (
    typeof input.targetId === 'string' &&
    input.targetId.trim() &&
    typeof change.principalId === 'string' &&
    change.principalId.trim() &&
    lower(input.targetId.trim()) !== lower(change.principalId.trim())
  ) {
    throw refuse(
      422,
      'TARGET_MISMATCH',
      'change.principalId must match targetId when both are supplied',
      'requester',
      '3.7',
      'change.principalId matches targetId',
      { field: 'principalId' },
    );
  }
  const id = rawTargetId && UUID_PATTERN.test(rawTargetId) ? lower(rawTargetId) : null;
  if (!id) {
    throw refuse(
      404,
      'TARGET_NOT_FOUND',
      'targetId must be the UUID of an existing principal',
      'target',
      '4.2',
      'the target principal exists',
    );
  }

  const row = (
    await pool.query(
      'SELECT id::text AS id, handle, kind, status FROM principals WHERE id = $1',
      [id],
    )
  ).rows[0];
  if (!row) {
    throw refuse(
      404,
      'TARGET_NOT_FOUND',
      'the target principal resolves to no row',
      'target',
      '4.2',
      'the target principal exists',
    );
  }
  if (String(row.kind) === 'group') {
    throw refuse(
      422,
      'GROUP_PRINCIPAL_NOT_ELIGIBLE',
      'Group principals are managed under /groups (AZ-A12 clause 2)',
      'target',
      '4.2',
      'Group lifecycle runs on group.lifecycle, never identity.terminate',
    );
  }
  if (String(row.handle) === 'system' || String(row.handle) === 'dashboard_user') {
    throw refuse(
      422,
      'BUILTIN_PRINCIPAL_PROTECTED',
      `Built-in principal '${String(row.handle)}' cannot be terminated`,
      'target',
      '4.2',
      'built-in system principals are never terminated',
    );
  }
  if (String(row.status) === 'terminated') {
    throw refuse(
      409,
      'ALREADY_HELD',
      'the target principal is already terminated',
      'target',
      '4.2',
      'an already-terminated principal needs no termination request',
    );
  }

  // Check Note N6: compute the full subtree count and principal list for the decision view.
  const subtree = await computePrincipalSubtree(pool, id);

  return {
    targetType: IDENTITY_TERMINATE_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      principalId: id,
      handle: String(row.handle),
      kind: String(row.kind),
      status: String(row.status),
      subtreeCount: subtree.subtreeCount,
      subtreePrincipalIds: subtree.subtreePrincipalIds,
      subtreeHandles: subtree.subtreeHandles,
    },
    requested: {
      operation: 'terminate',
      ...(reason ? { reason } : {}),
      subtreeCount: subtree.subtreeCount,
    },
    facts: {
      principalId: id,
      handle: String(row.handle),
      kind: String(row.kind),
      subtreeCount: subtree.subtreeCount,
      subtreePrincipalIds: subtree.subtreePrincipalIds,
      subtreeHandles: subtree.subtreeHandles,
      holdsDecider: false,
    },
    objects: [{ objectId: id, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `identity.terminate on ${String(row.handle)} (subtree: ${subtree.subtreeCount})`,
  };
}

export async function staleIdentityTerminate(
  client: PoolClient,
  row: any,
  _spec: Record<string, any>,
): Promise<string | null> {
  const id = String(row.target_id ?? '');
  const current = (await client.query('SELECT status FROM principals WHERE id = $1', [id])).rows[0];
  if (!current) return 'target principal no longer exists';
  if (String(current.status) === 'terminated') return 'target principal was already terminated since filing';
  return null;
}

/**
 * Section 8.3 for identity.terminate, in the decide transaction and on the
 * LIVE subtree (not the one captured at filing): the approval refuses when the
 * subtree holds the deciding Account, and when it holds every active root
 * Account (a role whose scopes carry the root sentinel), so no decision ever
 * leaves the board without a root. The root rows are locked first, so two
 * concurrent terminations cannot each see the other's root as the survivor.
 */
export async function assertTerminationLeavesDeciderAndRoot(client: PoolClient, targetId: string, deciderPrincipalId: string): Promise<void> {
  const roots = (await client.query(
    `SELECT id::text AS id, role FROM principals
      WHERE kind = 'human' AND parent_principal_id IS NULL AND status = 'active' AND NOT legacy_identity
      ORDER BY id FOR UPDATE`,
  )).rows.filter((r: any) => scopesForRole(String(r.role ?? '')).includes('root')).map((r: any) => lower(String(r.id)));
  const subtree = new Set((await client.query(
    `WITH RECURSIVE subtree AS (
       SELECT id FROM principals WHERE id = $1
       UNION ALL
       SELECT p.id FROM principals p JOIN subtree s ON p.parent_principal_id = s.id
     )
     SELECT id::text AS id FROM subtree`,
    [targetId],
  )).rows.map((r: any) => lower(String(r.id))));
  if (subtree.has(lower(deciderPrincipalId))) {
    throw refuse(409, TERMINATE_HOLDS_DECIDER, TERMINATE_HOLDS_DECIDER_MESSAGE, 'decider', '8.3',
      'an approval never terminates the Account that decides it');
  }
  if (roots.some((id) => subtree.has(id)) && roots.every((id) => subtree.has(id))) {
    throw refuse(409, TERMINATE_LAST_ROOT, TERMINATE_LAST_ROOT_MESSAGE, 'target', '8.3',
      'an approval never terminates the last active root Account');
  }
}

export async function applyIdentityTerminate(
  client: PoolClient,
  row: any,
  _approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: null; afterCommit?: () => void }> {
  const targetId = String(row.target_id);
  const decisionLedger = buildDecisionLedger(row, input, actor);
  try {
    await assertTerminationLeavesDeciderAndRoot(client, targetId, String(input.deciderPrincipalId));
    const res = await credentialLifecycleService.terminateWithin(client, targetId, actor, decisionLedger);
    return {
      after: {
        status: 'terminated',
        subtreeCount: res.terminated.length,
        newlyTerminated: res.newlyTerminated,
        revokedCredentials: res.revokedCredentials,
      },
      effect: {
        principalId: targetId,
        terminated: res.terminated,
        newlyTerminated: res.newlyTerminated,
        revokedCredentials: res.revokedCredentials,
      },
      revertAt: null,
      afterCommit: () => principalService.invalidatePrincipals(res.terminated),
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. skill.lifecycle (S1: publish, X3: retire_version, X4: audience, X6: delete)
// ═══════════════════════════════════════════════════════════════════════════

async function assertFilerStandingForSkillLifecycle(args: {
  skillId: string;
  currentOwnerId: string | null;
  currentOwnerKind: string | null;
  requiredScope: 'skills:write' | 'skills:admin';
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor };
}): Promise<void> {
  const { skillId, currentOwnerId, currentOwnerKind, requiredScope, ctx } = args;
  if (ctx.tier === 'root' || ctx.tier === 'administrator') {
    return;
  }
  const accountId = lower(ctx.accountId);
  if (currentOwnerId && currentOwnerId === accountId && requiredScope === 'skills:write') {
    return;
  }
  if (currentOwnerId && currentOwnerKind === 'group' && requiredScope === 'skills:write') {
    const isSteward = await groupStewardService.isLive(pool, currentOwnerId, accountId, ['owner', 'manager']);
    if (isSteward) return;
  }
  const chainRootActor = await buildChainRootActor(accountId);
  if (
    scopesSatisfy(chainRootActor.scopes, requiredScope as never) &&
    (await authorizationRepository.authorizedIds(chainRootActor, 'skill', [skillId], 'admin')).has(skillId)
  ) {
    return;
  }
  throw refuse(
    403,
    'REQUEST_STANDING_NONE',
    'an ordinary user files skill.lifecycle only where its Account could perform the act directly or owns the Skill',
    'requester',
    '4.1',
    'filer standing is what the chain-root Account could do directly',
    { tier: ctx.tier },
  );
}

export async function resolveSkillLifecycleFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  onlyKeys(change, SKILL_LIFECYCLE_TARGET, SKILL_LIFECYCLE_FIELDS);

  const rawOp = typeof change.operation === 'string' ? change.operation.trim() : '';
  const operation =
    rawOp === 'retire'
      ? 'retire_version'
      : rawOp === 'set_global'
        ? 'audience'
        : rawOp;
  if (!isAcceptedOperation(SKILL_LIFECYCLE_OPERATIONS, rawOp)) {
    throw refuse(
      422,
      'INVALID_SKILL_OPERATION',
      "skill.lifecycle operation must be 'publish', 'retire_version', 'audience', or 'delete'",
      'requester',
      '3.7',
      "operation is 'publish' | 'retire_version' | 'audience' | 'delete'",
      { field: 'operation' },
    );
  }

  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () =>
    refuse(404, 'TARGET_NOT_FOUND', 'the skill resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'skill', [id], 'read')).has(id)) {
    throw absent();
  }

  const skillRow = (
    await pool.query(
      `SELECT s.id, s.name, s.is_global, s.revision::text AS revision, s.${SKILL_OWNER_COL}::text AS current_owner, p.kind AS owner_kind
         FROM skills s
         LEFT JOIN principals p ON p.id = s.${SKILL_OWNER_COL}
        WHERE s.id = $1`,
      [id],
    )
  ).rows[0];
  if (!skillRow) throw absent();

  const currentOwnerId: string | null = skillRow.current_owner ? lower(String(skillRow.current_owner)) : null;
  const currentOwnerKind: string | null = skillRow.owner_kind ? String(skillRow.owner_kind) : null;

  await assertFilerStandingForSkillLifecycle({
    skillId: id,
    currentOwnerId,
    currentOwnerKind,
    requiredScope: operation === 'audience' ? 'skills:admin' : 'skills:write',
    ctx,
  });

  let expectedRevision = lower(String(skillRow.revision));
  if (change.expectedRevision !== undefined && change.expectedRevision !== null) {
    if (typeof change.expectedRevision !== 'string' || !UUID_PATTERN.test(change.expectedRevision)) {
      throw refuse(
        422,
        'INVALID_REVISION_PRECONDITION',
        'expectedRevision must be a valid revision UUID',
        'requester',
        '3.7',
        'expectedRevision is the Skill revision UUID',
        { field: 'expectedRevision' },
      );
    }
    if (lower(change.expectedRevision) !== expectedRevision) {
      throw refuse(
        409,
        'REVISION_CONFLICT',
        `expectedRevision ${change.expectedRevision} does not match current revision ${skillRow.revision}`,
        'target',
        '3.7',
        'expectedRevision matches the Skill current revision',
        { expectedRevision: change.expectedRevision, currentRevision: skillRow.revision },
      );
    }
  }

  const ownerIds = currentOwnerId && currentOwnerKind === 'human' ? [currentOwnerId] : [];
  const groupIds = currentOwnerId && currentOwnerKind === 'group' ? [currentOwnerId] : [];

  if (operation === 'publish' || operation === 'retire_version') {
    const rawVer = change.version;
    if (
      rawVer === undefined ||
      rawVer === null ||
      (typeof rawVer !== 'number' && typeof rawVer !== 'string') ||
      String(rawVer).trim() === ''
    ) {
      throw refuse(
        422,
        'SKILL_VERSION_REQUIRED',
        `skill.lifecycle ${operation} requires version`,
        'requester',
        '3.7',
        'version is a positive version integer or version UUID',
        { field: 'version' },
      );
    }
    const verStr = String(rawVer).trim();
    const byNumber = /^\d+$/.test(verStr);
    if (!byNumber && !UUID_PATTERN.test(verStr)) {
      throw refuse(
        422,
        'INVALID_SKILL_VERSION',
        'version must be a positive integer or a UUID',
        'requester',
        '3.7',
        'version is a positive version integer or version UUID',
        { field: 'version' },
      );
    }
    const vRow = (
      await pool.query(
        `SELECT * FROM skill_version_state
          WHERE skill_id = $1 AND ${byNumber ? 'version = $2::integer' : 'id = $2::uuid'}`,
        [id, verStr],
      )
    ).rows[0];
    if (!vRow) {
      throw refuse(
        404,
        'SKILL_VERSION_NOT_FOUND',
        `Skill Version not found: ${verStr}`,
        'target',
        '4.2',
        'the target Skill Version exists',
      );
    }
    const currentStatus = String(vRow.status);
    if (operation === 'publish') {
      if (currentStatus === 'published') {
        throw refuse(409, 'ALREADY_HELD', 'that Skill Version is already published', 'target', '4.2', 'version is not already published');
      }
      if (currentStatus !== 'review') {
        throw refuse(
          409,
          'INVALID_SKILL_TRANSITION',
          `Skill Version must be in 'review' status before publishing (currently '${currentStatus}')`,
          'target',
          '4.2',
          "publish transitions a Skill Version from 'review' to 'published'",
        );
      }
    } else {
      if (currentStatus === 'retired') {
        throw refuse(409, 'ALREADY_HELD', 'that Skill Version is already retired', 'target', '4.2', 'version is not already retired');
      }
      if (currentStatus !== 'published') {
        throw refuse(
          409,
          'INVALID_SKILL_TRANSITION',
          `Skill Version must be in 'published' status before retiring (currently '${currentStatus}')`,
          'target',
          '4.2',
          "retire_version transitions a Skill Version from 'published' to 'retired'",
        );
      }
    }
    let note: string | undefined;
    if (change.note !== undefined && change.note !== null) {
      if (typeof change.note !== 'string' || change.note.length > 2000) {
        throw refuse(422, 'INVALID_SKILL_VALUE', 'note must be a string of at most 2000 characters', 'requester', '3.7', 'note <= 2000 chars', { field: 'note' });
      }
      note = change.note;
    }

    return {
      targetType: SKILL_LIFECYCLE_TARGET,
      targetId: id,
      targetObjects: null,
      grantee: null,
      before: {
        skillId: id,
        name: String(skillRow.name),
        revision: expectedRevision,
        version: Number(vRow.version),
        versionId: String(vRow.id),
        status: currentStatus,
        createdByPrincipalId: vRow.created_by_principal_id ? lower(String(vRow.created_by_principal_id)) : null,
      },
      requested: {
        operation,
        version: Number(vRow.version),
        ...(note !== undefined ? { note } : {}),
        expectedRevision,
      },
      objects: [{ objectId: id, ownerIds }],
      scope: { projectIds: [], reportIds: [], groupIds },
      lifetime: null,
      subject: `skill.lifecycle ${operation} v${Number(vRow.version)} on ${String(skillRow.name)}`,
    };
  }

  if (operation === 'audience') {
    const rawGlobal = change.is_global !== undefined ? change.is_global : change.isGlobal;
    if (typeof rawGlobal !== 'boolean') {
      throw refuse(
        422,
        'INVALID_SKILL_VALUE',
        'is_global must be a boolean',
        'requester',
        '3.7',
        'audience requires boolean is_global',
        { field: 'is_global' },
      );
    }
    const currentGlobal = Boolean(skillRow.is_global);
    if (currentGlobal === rawGlobal) {
      throw refuse(
        409,
        'ALREADY_HELD',
        `the Skill already has is_global = ${String(rawGlobal)}`,
        'target',
        '4.2',
        'audience flips is_global to a different boolean',
      );
    }
    return {
      targetType: SKILL_LIFECYCLE_TARGET,
      targetId: id,
      targetObjects: null,
      grantee: null,
      before: {
        skillId: id,
        name: String(skillRow.name),
        revision: expectedRevision,
        is_global: currentGlobal,
      },
      requested: {
        operation: 'audience',
        is_global: rawGlobal,
        expectedRevision,
      },
      objects: [{ objectId: id, ownerIds }],
      scope: { projectIds: [], reportIds: [], groupIds },
      lifetime: null,
      subject: `skill.lifecycle audience (is_global=${String(rawGlobal)}) on ${String(skillRow.name)}`,
    };
  }

  // operation === 'delete'
  const history = await pool.query('SELECT count(*)::integer AS count FROM skill_versions WHERE skill_id = $1', [id]);
  const pins = await pool.query('SELECT count(*)::integer AS count FROM project_skills WHERE skill_id = $1', [id]);
  if ((history.rows[0]?.count || 0) > 0 || (pins.rows[0]?.count || 0) > 0) {
    throw refuse(
      409,
      'SKILL_HAS_HISTORY',
      'Hard delete is refused while immutable history or project pins exist; retire a Version instead',
      'target',
      '4.2',
      'skills with immutable version history or project pins cannot be hard-deleted',
    );
  }
  return {
    targetType: SKILL_LIFECYCLE_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      skillId: id,
      name: String(skillRow.name),
      revision: expectedRevision,
      is_global: Boolean(skillRow.is_global),
    },
    requested: {
      operation: 'delete',
      expectedRevision,
    },
    objects: [{ objectId: id, ownerIds }],
    scope: { projectIds: [], reportIds: [], groupIds },
    lifetime: null,
    subject: `skill.lifecycle delete on ${String(skillRow.name)}`,
  };
}

export async function staleSkillLifecycle(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const id = String(row.target_id ?? '');
  const current = (await client.query('SELECT revision::text AS revision FROM skills WHERE id = $1', [id])).rows[0];
  if (!current) return 'skill was deleted since filing';
  const beforeRev = spec.before?.revision ? lower(String(spec.before.revision)) : null;
  if (beforeRev && lower(String(current.revision)) !== beforeRev) {
    return 'skill revision changed since filing';
  }
  return null;
}

export async function applySkillLifecycle(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: null }> {
  const skillId = String(row.target_id);
  const operation = String(approved.operation);
  const expectedRevision = String(approved.expectedRevision);
  const decisionLedger = buildDecisionLedger(row, input, actor);
  try {
    if (operation === 'publish' || operation === 'retire_version') {
      const targetStatus = operation === 'publish' ? 'published' : 'retired';
      const version = await skillManager.transitionWithin(
        client,
        skillId,
        String(approved.version),
        targetStatus,
        input.deciderPrincipalId,
        typeof approved.note === 'string' ? approved.note : undefined,
        expectedRevision,
        actor,
        decisionLedger,
      );
      return {
        after: {
          version: version.version,
          versionId: version.id,
          status: version.status,
        },
        effect: {
          skillId,
          operation,
          version: version.version,
          versionId: version.id,
          status: version.status,
        },
        revertAt: null,
      };
    }
    if (operation === 'audience') {
      const isGlobal = Boolean(approved.is_global ?? approved.isGlobal);
      const updated = await skillManager.setGlobalWithin(
        client,
        skillId,
        isGlobal,
        expectedRevision,
        actor,
        decisionLedger,
      );
      return {
        after: {
          is_global: updated.isGlobal,
          revision: updated.revision,
        },
        effect: {
          skillId,
          operation: 'audience',
          is_global: updated.isGlobal,
          revision: updated.revision,
        },
        revertAt: null,
      };
    }
    const deleted = await skillManager.deleteWithin(
      client,
      skillId,
      expectedRevision,
      actor,
      decisionLedger,
    );
    return {
      after: { deleted: true },
      effect: { skillId: deleted.id, operation: 'delete', deleted: true },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. personality.rows (PE1: create, PE2: update, PE3: retire)
// ═══════════════════════════════════════════════════════════════════════════

export async function resolvePersonalityRowsFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to file personality.rows: root or an administrator files it',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  onlyKeys(change, PERSONALITY_ROWS_TARGET, PERSONALITY_ROWS_FIELDS);
  const rawOp = typeof change.operation === 'string' ? change.operation.trim() : '';
  const operation = rawOp === 'delete' ? 'retire' : rawOp;
  if (!isAcceptedOperation(PERSONALITY_ROWS_OPERATIONS, rawOp)) {
    throw refuse(
      422,
      'INVALID_PERSONALITY_OPERATION',
      "personality.rows operation must be 'create', 'update', or 'retire'",
      'requester',
      '3.7',
      "operation is 'create' | 'update' | 'retire'",
      { field: 'operation' },
    );
  }

  if (operation === 'create') {
    const slug = typeof change.slug === 'string' ? change.slug.trim().toLowerCase() : '';
    if (!PERSONALITY_SLUG_PATTERN.test(slug)) {
      throw refuse(
        422,
        'INVALID_PERSONALITY_SLUG',
        'slug must be 2-63 chars of lowercase letters, digits, hyphens, or underscores',
        'requester',
        '3.7',
        'slug matches ^[a-z0-9][a-z0-9-_]{1,62}$',
        { field: 'slug' },
      );
    }
    const name = typeof change.name === 'string' ? change.name.trim() : '';
    if (!name || name.length > 120) {
      throw refuse(
        422,
        'INVALID_PERSONALITY_NAME',
        'name is required (1-120 chars)',
        'requester',
        '3.7',
        'name is 1-120 characters',
        { field: 'name' },
      );
    }
    if (change.color !== undefined && change.color !== null && (typeof change.color !== 'string' || !HEX_COLOR_PATTERN.test(change.color))) {
      throw refuse(
        422,
        'INVALID_PERSONALITY_COLOR',
        'color must be #RRGGBB or null',
        'requester',
        '3.7',
        'color matches ^#[0-9a-fA-F]{6}$',
        { field: 'color' },
      );
    }
    const existing = await pool.query('SELECT id FROM personalities WHERE slug = $1', [slug]);
    if (existing.rows.length > 0) {
      throw refuse(
        409,
        'PERSONALITY_SLUG_CONFLICT',
        `A personality with slug '${slug}' already exists`,
        'target',
        '4.2',
        'personality slug must be unique',
        { slug },
      );
    }
    const requested: Record<string, unknown> = {
      operation: 'create',
      slug,
      name,
      ...(change.description !== undefined ? { description: change.description ? String(change.description) : null } : {}),
      ...(change.category !== undefined ? { category: change.category ? String(change.category).trim() : null } : {}),
      ...(change.color !== undefined ? { color: change.color ?? null } : {}),
      ...(change.content !== undefined ? { content: change.content ? String(change.content) : null } : {}),
    };
    return {
      targetType: PERSONALITY_ROWS_TARGET,
      targetId: slug,
      targetObjects: null,
      grantee: null,
      before: { exists: false, slug },
      requested,
      objects: [{ objectId: slug, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `personality.rows create '${slug}'`,
    };
  }

  const rawTarget = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!rawTarget) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'targetId must identify an existing personality', 'target', '4.2', 'the target personality exists');
  }
  const existing = UUID_PATTERN.test(rawTarget)
    ? await personalityService.getById(lower(rawTarget))
    : await personalityService.getBySlug(rawTarget.toLowerCase());
  if (!existing) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'Personality not found', 'target', '4.2', 'the target personality exists');
  }
  const id = String(existing.id);

  if (operation === 'update') {
    if (existing.source !== 'managed' || existing.retired_at) {
      throw refuse(
        409,
        'PERSONALITY_NOT_MANAGED',
        'Only active managed personalities can be edited; built-in and retired rows are read-only',
        'target',
        '4.2',
        'only active managed personalities are editable',
      );
    }
    if (change.name !== undefined && (typeof change.name !== 'string' || !change.name.trim() || change.name.trim().length > 120)) {
      throw refuse(422, 'INVALID_PERSONALITY_NAME', 'name must be 1-120 chars', 'requester', '3.7', 'name is 1-120 chars', { field: 'name' });
    }
    if (change.color !== undefined && change.color !== null && (typeof change.color !== 'string' || !HEX_COLOR_PATTERN.test(change.color))) {
      throw refuse(422, 'INVALID_PERSONALITY_COLOR', 'color must be #RRGGBB or null', 'requester', '3.7', 'color matches ^#[0-9a-fA-F]{6}$', { field: 'color' });
    }
    const requested: Record<string, unknown> = { operation: 'update' };
    if (change.name !== undefined) requested.name = String(change.name).trim();
    if (change.description !== undefined) requested.description = change.description ? String(change.description) : null;
    if (change.category !== undefined) requested.category = change.category ? String(change.category).trim() : null;
    if (change.color !== undefined) requested.color = change.color ?? null;
    if (change.content !== undefined) requested.content = change.content ? String(change.content) : null;

    if (Object.keys(requested).length <= 1) {
      throw refuse(422, 'EMPTY_PERSONALITY_UPDATE', 'personality.rows update requires at least one mutable field', 'requester', '3.7', 'at least one mutable field is supplied');
    }

    return {
      targetType: PERSONALITY_ROWS_TARGET,
      targetId: id,
      targetObjects: null,
      grantee: null,
      before: {
        id: existing.id,
        slug: existing.slug,
        version: existing.version,
        name: existing.name,
        description: existing.description,
        category: existing.category,
        color: existing.color,
        content: existing.content,
        source: existing.source,
      },
      requested,
      objects: [{ objectId: id, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `personality.rows update on '${existing.slug}'`,
    };
  }

  // operation === 'retire'
  if (existing.retired_at) {
    throw refuse(409, 'ALREADY_HELD', 'Personality is already retired', 'target', '4.2', 'personality is not already retired');
  }
  if (existing.source !== 'managed' || existing.slug === 'generalist') {
    throw refuse(
      409,
      'PERSONALITY_NOT_MANAGED',
      'Only managed, non-generalist personalities can be retired',
      'target',
      '4.2',
      'only managed non-generalist personalities can be retired',
    );
  }
  const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim() : undefined;
  return {
    targetType: PERSONALITY_ROWS_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      id: existing.id,
      slug: existing.slug,
      version: existing.version,
      name: existing.name,
      source: existing.source,
      retired_at: existing.retired_at,
    },
    requested: {
      operation: 'retire',
      ...(reason ? { reason } : {}),
    },
    objects: [{ objectId: id, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [] },
    lifetime: null,
    subject: `personality.rows retire on '${existing.slug}'`,
  };
}

export async function stalePersonalityRows(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const op = String(spec.requested?.operation ?? '');
  if (op === 'create') {
    const slug = String(spec.requested?.slug ?? row.target_id ?? '');
    const found = await client.query('SELECT 1 FROM personalities WHERE slug = $1', [slug]);
    if (found.rows.length > 0) return 'a personality with that slug was created since filing';
    return null;
  }
  const id = String(row.target_id ?? '');
  const current = await personalityService.written(client, id);
  if (!current) return 'personality was deleted since filing';
  if (current.retired_at) return 'personality was retired since filing';
  if (spec.before?.version !== undefined && Number(current.version) !== Number(spec.before.version)) {
    return 'personality version changed since filing';
  }
  return null;
}

export async function applyPersonalityRows(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: null }> {
  const op = String(approved.operation);
  const decisionLedger = buildDecisionLedger(row, input, actor);
  try {
    if (op === 'create') {
      const created = await personalityService.createWithin(
        client,
        {
          slug: String(approved.slug),
          name: String(approved.name),
          description: approved.description !== undefined ? (approved.description as string | null) : null,
          category: approved.category !== undefined ? (approved.category as string | null) : null,
          color: approved.color !== undefined ? (approved.color as string | null) : null,
          content: approved.content !== undefined ? (approved.content as string | null) : null,
        },
        actor,
        decisionLedger,
      );
      if (!created) {
        throw refuse(409, 'PERSONALITY_SLUG_CONFLICT', `Personality '${String(approved.slug)}' already exists`, 'target', '7.1', 'slug is unique');
      }
      return {
        after: {
          exists: true,
          id: created.id,
          slug: created.slug,
          version: created.version,
          name: created.name,
        },
        effect: {
          operation: 'create',
          personalityId: created.id,
          slug: created.slug,
          version: created.version,
        },
        revertAt: null,
      };
    }
    const id = String(row.target_id);
    if (op === 'update') {
      const updated = await personalityService.updateWithin(
        client,
        id,
        {
          ...(approved.name !== undefined ? { name: String(approved.name) } : {}),
          ...(approved.description !== undefined ? { description: approved.description as string | null } : {}),
          ...(approved.category !== undefined ? { category: approved.category as string | null } : {}),
          ...(approved.color !== undefined ? { color: approved.color as string | null } : {}),
          ...(approved.content !== undefined ? { content: approved.content as string | null } : {}),
        },
        actor,
        decisionLedger,
      );
      if (!updated) {
        throw refuse(404, 'TARGET_NOT_FOUND', 'Personality not found or not editable', 'target', '7.1', 'target exists');
      }
      return {
        after: {
          id: updated.id,
          slug: updated.slug,
          version: updated.version,
          name: updated.name,
          description: updated.description,
          category: updated.category,
          color: updated.color,
          content: updated.content,
        },
        effect: {
          operation: 'update',
          personalityId: updated.id,
          slug: updated.slug,
          version: updated.version,
        },
        revertAt: null,
      };
    }
    // op === 'retire'
    const retired = await personalityService.retireWithin(
      client,
      id,
      typeof approved.reason === 'string' ? approved.reason : undefined,
      actor,
      decisionLedger,
    );
    if (!retired) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'Personality not found or already retired', 'target', '7.1', 'target exists');
    }
    return {
      after: {
        id: retired.id,
        slug: retired.slug,
        retired_at: retired.retired_at,
      },
      effect: {
        operation: 'retire',
        personalityId: retired.id,
        slug: retired.slug,
        retired: true,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. identity_provider.policy (R36-R41, R43-R45; Check Note N7)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Section 3.2 of the review brief / design 8.2 ("a request must never carry a
 * secret"): a provider secret is named by REFERENCE, and only a reference in
 * the declared namespace `IDP_SECRET_REFERENCE_PREFIX` is ever read. Any other
 * name (the board's own signing secret, a database password, a key set) is
 * refused at filing AND again at decide, with one fixed sentence that never
 * depends on whether that variable exists. Only a name inside the namespace is
 * looked up, and only at apply.
 */
export const IDP_SECRET_REFERENCE_PREFIX = 'RELAYHALL_IDP_SECRET_' as const;
const IDP_SECRET_REFERENCE_PATTERN = new RegExp(`^${IDP_SECRET_REFERENCE_PREFIX}[A-Z0-9][A-Z0-9_]{0,99}$`);

export function isIdentityProviderSecretReference(value: unknown): value is string {
  return typeof value === 'string' && ENV_REF_PATTERN.test(value) && IDP_SECRET_REFERENCE_PATTERN.test(value);
}

function secretReferenceRefusal(field: string, clause: string): ApprovalError {
  return refuse(
    422,
    'INVALID_SECRET_ENV_REF',
    `${field} must name a provider secret reference: ${IDP_SECRET_REFERENCE_PREFIX} followed by upper-case letters, digits or underscores`,
    'requester',
    clause,
    `${field} names a declared provider secret reference (${IDP_SECRET_REFERENCE_PREFIX}*), never another server variable`,
    { field },
  );
}

function validateEnvRef(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isIdentityProviderSecretReference(value)) throw secretReferenceRefusal(field, '3.7');
  return value;
}

export function resolveEnvSecretAtApply(envName: unknown, field: string): string | null | undefined {
  if (envName === undefined || envName === null) return undefined;
  // Re-checked at decide: a request filed before the namespace existed (or
  // edited) never reads a variable outside it.
  if (!isIdentityProviderSecretReference(envName)) throw secretReferenceRefusal(field, '7.1');
  const val = process.env[envName];
  if (typeof val !== 'string' || val.length === 0) {
    throw refuse(
      422,
      'SECRET_ENV_NOT_SET',
      `the provider secret reference named by ${field} holds no value at apply time: set it in the deployment, then approve again`,
      'target',
      '7.1',
      'a referenced provider secret is present at apply time',
      { field },
    );
  }
  return val;
}

export async function resolveIdentityProviderPolicyFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
}): Promise<any> {
  const { input, change, ctx } = args;
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to file identity_provider.policy: root or an administrator files it',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  onlyKeys(change, IDENTITY_PROVIDER_POLICY_TARGET, IDENTITY_PROVIDER_POLICY_FIELDS);

  const rawOp = typeof change.operation === 'string' ? change.operation.trim() : '';
  const operation = rawOp === 'link_delete' ? 'unlink' : rawOp;
  // The spellings the refusal names: the accepted constant without its alias.
  const validOps = IDENTITY_PROVIDER_POLICY_OPERATIONS.filter((op) => op !== 'link_delete');
  if (!isAcceptedOperation(IDENTITY_PROVIDER_POLICY_OPERATIONS, rawOp)) {
    throw refuse(
      422,
      'INVALID_IDENTITY_PROVIDER_OPERATION',
      `identity_provider.policy operation must be one of ${validOps.join(', ')}`,
      'requester',
      '3.7',
      `operation is one of ${validOps.join(', ')}`,
      { field: 'operation' },
    );
  }

  if (operation === 'create') {
    if (typeof change.subjectImmutable !== 'boolean') {
      throw refuse(
        422,
        'PROVIDER_SUBJECT_DECLARATION_REQUIRED',
        'subjectImmutable must be declared explicitly as a boolean (SS-21)',
        'requester',
        '3.7',
        'subjectImmutable is explicitly declared on create',
        { field: 'subjectImmutable' },
      );
    }
    const name = typeof change.name === 'string' ? change.name.trim() : '';
    const issuer = typeof change.issuer === 'string' ? change.issuer.trim() : '';
    const clientId = typeof change.clientId === 'string' ? change.clientId.trim() : '';
    if (!name || !issuer || !clientId) {
      throw refuse(
        422,
        'INVALID_IDENTITY_PROVIDER_CONFIG',
        'identity_provider.policy create requires name, issuer, and clientId',
        'requester',
        '3.7',
        'create requires name, issuer, clientId, and subjectImmutable',
      );
    }
    try {
      const url = new URL(issuer);
      if (url.protocol !== 'https:' || url.hash !== '' || url.search !== '') {
        throw new Error('invalid issuer');
      }
    } catch {
      throw refuse(
        422,
        'PROVIDER_ISSUER_INVALID',
        'the issuer must be an absolute https URL without query or fragment',
        'requester',
        '3.7',
        'issuer is an https URL',
        { field: 'issuer' },
      );
    }
    const existingIssuer = await pool.query('SELECT id FROM identity_providers WHERE issuer = $1', [issuer]);
    if (existingIssuer.rows.length > 0) {
      throw refuse(
        409,
        'PROVIDER_ISSUER_TAKEN',
        'an Identity provider is already configured for that issuer',
        'target',
        '4.2',
        'issuer is unique across Identity providers',
      );
    }
    const clientSecretEnv = validateEnvRef(change.clientSecretEnv, 'clientSecretEnv');
    const clientPrivateKeyEnv = validateEnvRef(change.clientPrivateKeyEnv, 'clientPrivateKeyEnv');

    const requested: Record<string, unknown> = {
      operation: 'create',
      name,
      issuer,
      clientId,
      subjectImmutable: change.subjectImmutable,
    };
    const optionalCreateFields = [
      'discoveryUrl',
      'clientAuthMethod',
      'status',
      'scopesRequested',
      'extraAuthorizeParams',
      'additionalEndpointOrigins',
      'handleClaim',
      'displayNameClaim',
      'emailClaim',
      'groupsClaim',
      'requiredClaims',
      'provisioningMode',
      'groupBindingMode',
      'scimGroupRefAttribute',
      'loginGroupWhitelistEnabled',
      'allowPrivateIssuerAddress',
      'allowClaimMatching',
      'retainIdToken',
      'providerOwnsProfile',
      'clockSkewSeconds',
      'sessionTtlSeconds',
      'authenticationRequestTtlSeconds',
      'backchannelLogoutEnabled',
      'scimHeartbeatIntervalHours',
      'stepUpPolicy',
    ] as const;
    for (const k of optionalCreateFields) {
      if (change[k] !== undefined) requested[k] = change[k];
    }
    if (clientSecretEnv) requested.clientSecretEnv = clientSecretEnv;
    if (clientPrivateKeyEnv) requested.clientPrivateKeyEnv = clientPrivateKeyEnv;

    const targetId =
      typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId)
        ? lower(input.targetId)
        : issuer;
    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId,
      targetObjects: null,
      grantee: null,
      before: { exists: false, issuer },
      requested,
      objects: [{ objectId: targetId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy create '${name}' (${issuer})`,
    };
  }

  if (operation === 'unlink') {
    const rawLinkId =
      typeof change.linkId === 'string' && change.linkId
        ? change.linkId
        : typeof input.targetId === 'string'
          ? input.targetId
          : '';
    const linkId = UUID_PATTERN.test(rawLinkId) ? lower(rawLinkId) : null;
    if (!linkId) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'linkId must be the UUID of a live Identity link', 'target', '4.2', 'the Identity link exists');
    }
    const linkRow = (
      await pool.query(
        'SELECT id::text AS id, account_principal_id::text AS account_id, identity_provider_id::text AS provider_id, state, subject, revoked_at FROM identity_links WHERE id = $1',
        [linkId],
      )
    ).rows[0];
    if (!linkRow) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'no such Identity link', 'target', '4.2', 'the Identity link exists');
    }
    if (linkRow.revoked_at) {
      throw refuse(409, 'ALREADY_HELD', 'that Identity link is already revoked', 'target', '4.2', 'link is live');
    }
    const reason = typeof change.reason === 'string' && change.reason.trim() ? change.reason.trim() : 'unlink';
    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId: linkId,
      targetObjects: null,
      grantee: null,
      before: {
        linkId,
        accountPrincipalId: String(linkRow.account_id),
        identityProviderId: linkRow.provider_id ? String(linkRow.provider_id) : null,
        state: String(linkRow.state),
        subject: linkRow.subject ? String(linkRow.subject) : null,
      },
      requested: {
        operation: 'unlink',
        linkId,
        reason,
      },
      objects: [{ objectId: linkId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy unlink ${linkId}`,
    };
  }

  // All remaining operations target an existing Identity provider by UUID in targetId
  const providerId = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  if (!providerId) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'targetId must be the UUID of an Identity provider', 'target', '4.2', 'the Identity provider exists');
  }
  const provider = await identityProviderService.get(providerId);
  if (!provider) {
    throw refuse(404, 'TARGET_NOT_FOUND', 'no such Identity provider', 'target', '4.2', 'the Identity provider exists');
  }

  if (operation === 'update') {
    const clientSecretEnv = validateEnvRef(change.clientSecretEnv, 'clientSecretEnv');
    const clientPrivateKeyEnv = validateEnvRef(change.clientPrivateKeyEnv, 'clientPrivateKeyEnv');
    if (typeof change.issuer === 'string') {
      try {
        const url = new URL(change.issuer);
        if (url.protocol !== 'https:' || url.hash !== '' || url.search !== '') {
          throw new Error('invalid issuer');
        }
      } catch {
        throw refuse(422, 'PROVIDER_ISSUER_INVALID', 'the issuer must be an absolute https URL without query or fragment', 'requester', '3.7', 'issuer is an https URL', { field: 'issuer' });
      }
    }
    const requested: Record<string, unknown> = { operation: 'update' };
    const mutableFields = [
      'name',
      'issuer',
      'discoveryUrl',
      'clientId',
      'clientAuthMethod',
      'subjectImmutable',
      'status',
      'scopesRequested',
      'extraAuthorizeParams',
      'additionalEndpointOrigins',
      'handleClaim',
      'displayNameClaim',
      'emailClaim',
      'groupsClaim',
      'requiredClaims',
      'provisioningMode',
      'groupBindingMode',
      'scimGroupRefAttribute',
      'loginGroupWhitelistEnabled',
      'allowPrivateIssuerAddress',
      'allowClaimMatching',
      'retainIdToken',
      'providerOwnsProfile',
      'clockSkewSeconds',
      'sessionTtlSeconds',
      'authenticationRequestTtlSeconds',
      'backchannelLogoutEnabled',
      'scimHeartbeatIntervalHours',
      'stepUpPolicy',
    ] as const;
    for (const k of mutableFields) {
      if (change[k] !== undefined) requested[k] = change[k];
    }
    if (clientSecretEnv) requested.clientSecretEnv = clientSecretEnv;
    if (clientPrivateKeyEnv) requested.clientPrivateKeyEnv = clientPrivateKeyEnv;

    if (Object.keys(requested).length <= 1) {
      throw refuse(422, 'EMPTY_IDENTITY_PROVIDER_UPDATE', 'identity_provider.policy update requires at least one field', 'requester', '3.7', 'at least one mutable field is supplied');
    }

    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId: providerId,
      targetObjects: null,
      grantee: null,
      before: {
        id: provider.id,
        name: provider.name,
        status: provider.status,
        issuer: provider.issuer,
        clientId: provider.clientId,
        subjectImmutable: provider.subjectImmutable,
        provisioningMode: provider.provisioningMode,
        loginGroupWhitelistEnabled: provider.loginGroupWhitelistEnabled,
      },
      requested,
      objects: [{ objectId: providerId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy update on '${provider.name}'`,
    };
  }

  if (operation === 'scim_client_set') {
    const rawPrincipalId = typeof change.principalId === 'string' ? change.principalId.trim() : '';
    if (!UUID_PATTERN.test(rawPrincipalId)) {
      throw refuse(
        422,
        'PROVIDER_SCIM_CLIENT_REQUIRED',
        'principalId must be the UUID of the parentless service Account whose Connector is this Identity provider SCIM client',
        'requester',
        '3.7',
        'principalId is a service Account UUID',
        { field: 'principalId' },
      );
    }
    const principalId = lower(rawPrincipalId);
    const pRow = (
      await pool.query(
        'SELECT kind, status, legacy_identity, parent_principal_id FROM principals WHERE id = $1',
        [principalId],
      )
    ).rows[0];
    if (!pRow) {
      throw refuse(404, 'PROVIDER_SCIM_CLIENT_NOT_FOUND', 'that principalId resolves to no principal', 'target', '4.2', 'SCIM client principal exists');
    }
    if (String(pRow.kind) !== 'service' || pRow.parent_principal_id !== null || String(pRow.status) !== 'active' || pRow.legacy_identity === true) {
      throw refuse(
        422,
        'PROVIDER_SCIM_CLIENT_INVALID',
        'the SCIM client must be an active, non-legacy, parentless service Account (A17.2/A24)',
        'target',
        '4.2',
        'SCIM client is an active parentless service Account',
      );
    }
    if ((await registryConnectorsOf(pool, principalId)).length === 0) {
      throw refuse(
        422,
        'PROVIDER_SCIM_CLIENT_UNPAIRED',
        'that service Account is paired with no registry Connector (A17.2): register a Connector under it before naming it as the SCIM client',
        'target',
        '4.2',
        'SCIM client service Account has at least one paired registry Connector',
      );
    }
    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId: providerId,
      targetObjects: null,
      grantee: null,
      before: {
        id: provider.id,
        name: provider.name,
        scimClientPrincipalId: provider.scimClientPrincipalId,
      },
      requested: {
        operation: 'scim_client_set',
        principalId,
      },
      objects: [{ objectId: providerId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy scim_client_set on '${provider.name}'`,
    };
  }

  if (operation === 'scim_client_clear') {
    if (provider.scimClientPrincipalId === null) {
      throw refuse(409, 'ALREADY_HELD', 'the Identity provider has no SCIM client bound', 'target', '4.2', 'SCIM client is currently bound');
    }
    if (provider.status === 'active' && provider.provisioningMode === 'directory') {
      throw refuse(
        422,
        'PROVIDER_DIRECTORY_MODE_UNAVAILABLE',
        'this Identity provider is enabled in directory mode: switch it to invited or jit, or disable it, before clearing the SCIM client',
        'target',
        '4.2',
        'cannot clear SCIM client while enabled in directory mode',
      );
    }
    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId: providerId,
      targetObjects: null,
      grantee: null,
      before: {
        id: provider.id,
        name: provider.name,
        scimClientPrincipalId: provider.scimClientPrincipalId,
      },
      requested: {
        operation: 'scim_client_clear',
      },
      objects: [{ objectId: providerId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy scim_client_clear on '${provider.name}'`,
    };
  }

  if (operation === 'delete') {
    const links = await pool.query(
      'SELECT count(*)::int AS n FROM identity_links WHERE identity_provider_id = $1',
      [providerId],
    );
    const linkCount = Number(links.rows[0]?.n ?? 0);
    if (linkCount > 0) {
      throw refuse(
        409,
        'PROVIDER_HAS_IDENTITY_LINKS',
        `this Identity provider has ${linkCount} Identity link(s) and cannot be deleted: disable it instead`,
        'target',
        '4.2',
        'Identity providers with existing links cannot be deleted',
      );
    }
    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId: providerId,
      targetObjects: null,
      grantee: null,
      before: {
        id: provider.id,
        name: provider.name,
        issuer: provider.issuer,
        status: provider.status,
      },
      requested: {
        operation: 'delete',
      },
      objects: [{ objectId: providerId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy delete on '${provider.name}'`,
    };
  }

  if (operation === 'test_connection') {
    return {
      targetType: IDENTITY_PROVIDER_POLICY_TARGET,
      targetId: providerId,
      targetObjects: null,
      grantee: null,
      before: {
        id: provider.id,
        name: provider.name,
        issuer: provider.issuer,
        discoveryUrl: provider.discoveryUrl,
      },
      requested: {
        operation: 'test_connection',
      },
      objects: [{ objectId: providerId, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `identity_provider.policy test_connection on '${provider.name}'`,
    };
  }

  // login_group_add or login_group_remove
  const rawGroupId = typeof change.groupId === 'string' ? change.groupId.trim() : '';
  if (!UUID_PATTERN.test(rawGroupId)) {
    throw refuse(
      422,
      'INVALID_LOGIN_GROUP',
      'groupId must be a valid Group UUID',
      'requester',
      '3.7',
      'groupId is a Group UUID',
      { field: 'groupId' },
    );
  }
  const groupId = lower(rawGroupId);
  const gRow = (await pool.query('SELECT id, name FROM groups WHERE id = $1', [groupId])).rows[0];
  if (!gRow) {
    throw refuse(404, 'LOGIN_GROUP_NOT_FOUND', 'no such Group', 'target', '4.2', 'the login Group exists');
  }
  const listed = (
    await pool.query(
      'SELECT 1 FROM identity_provider_login_groups WHERE identity_provider_id = $1 AND group_id = $2',
      [providerId, groupId],
    )
  ).rows.length > 0;
  if (operation === 'login_group_add' && listed) {
    throw refuse(409, 'ALREADY_HELD', 'that Group is already on this Identity provider login whitelist', 'target', '4.2', 'group is not already listed');
  }
  if (operation === 'login_group_remove' && !listed) {
    throw refuse(404, 'LOGIN_GROUP_NOT_LISTED', 'that Group does not gate login at this Identity provider', 'target', '4.2', 'group is listed');
  }
  return {
    targetType: IDENTITY_PROVIDER_POLICY_TARGET,
    targetId: providerId,
    targetObjects: null,
    grantee: null,
    before: {
      id: provider.id,
      name: provider.name,
      groupId,
      groupName: String(gRow.name),
      listed,
    },
    requested: {
      operation,
      groupId,
    },
    objects: [{ objectId: providerId, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: [groupId] },
    lifetime: null,
    subject: `identity_provider.policy ${operation} (${String(gRow.name)}) on '${provider.name}'`,
  };
}

export async function staleIdentityProviderPolicy(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const op = String(spec.requested?.operation ?? '');
  if (op === 'create') {
    const issuer = String(spec.requested?.issuer ?? '');
    const exists = await client.query('SELECT 1 FROM identity_providers WHERE issuer = $1', [issuer]);
    if (exists.rows.length > 0) return 'an Identity provider for that issuer was created since filing';
    return null;
  }
  if (op === 'unlink') {
    const linkId = String(spec.requested?.linkId ?? row.target_id ?? '');
    const link = (await client.query('SELECT revoked_at FROM identity_links WHERE id = $1', [linkId])).rows[0];
    if (!link) return 'Identity link no longer exists';
    if (link.revoked_at) return 'Identity link was already revoked since filing';
    return null;
  }
  const providerId = String(row.target_id ?? '');
  const provider = await identityProviderService.get(providerId, client);
  if (!provider) return 'Identity provider was deleted since filing';
  if (op === 'delete') {
    const links = await client.query('SELECT count(*)::int AS n FROM identity_links WHERE identity_provider_id = $1', [providerId]);
    if (Number(links.rows[0]?.n ?? 0) > 0) return 'Identity provider gained Identity links since filing';
  }
  if (op === 'login_group_add') {
    const groupId = String(spec.requested?.groupId ?? '');
    const listed = await client.query(
      'SELECT 1 FROM identity_provider_login_groups WHERE identity_provider_id = $1 AND group_id = $2',
      [providerId, groupId],
    );
    if (listed.rows.length > 0) return 'login group was already added since filing';
  }
  if (op === 'login_group_remove') {
    const groupId = String(spec.requested?.groupId ?? '');
    const listed = await client.query(
      'SELECT 1 FROM identity_provider_login_groups WHERE identity_provider_id = $1 AND group_id = $2',
      [providerId, groupId],
    );
    if (listed.rows.length === 0) return 'login group was already removed since filing';
  }
  return null;
}

export async function applyIdentityProviderPolicy(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: null }> {
  const op = String(approved.operation);
  const decisionLedger = buildDecisionLedger(row, input, actor);
  try {
    if (op === 'create') {
      const clientSecret = resolveEnvSecretAtApply(approved.clientSecretEnv, 'clientSecretEnv');
      const clientPrivateKey = resolveEnvSecretAtApply(approved.clientPrivateKeyEnv, 'clientPrivateKeyEnv');
      const rawTargetId = String(row.target_id ?? '');
      const allocatedId = UUID_PATTERN.test(rawTargetId) ? lower(rawTargetId) : undefined;
      const created = await identityProviderService.createWithin(
        client,
        {
          ...(allocatedId ? { allocatedId } : {}),
          name: String(approved.name),
          issuer: String(approved.issuer),
          discoveryUrl: typeof approved.discoveryUrl === 'string' ? approved.discoveryUrl : undefined,
          clientId: String(approved.clientId),
          clientAuthMethod: approved.clientAuthMethod as ClientAuthMethod | undefined,
          clientSecret: clientSecret ?? null,
          clientPrivateKey: clientPrivateKey ?? null,
          subjectImmutable: Boolean(approved.subjectImmutable),
          status: approved.status as ProviderStatus | undefined,
          scopesRequested: typeof approved.scopesRequested === 'string' ? approved.scopesRequested : undefined,
          extraAuthorizeParams: approved.extraAuthorizeParams as Record<string, string> | undefined,
          additionalEndpointOrigins: approved.additionalEndpointOrigins as string[] | undefined,
          handleClaim: typeof approved.handleClaim === 'string' ? approved.handleClaim : undefined,
          displayNameClaim: typeof approved.displayNameClaim === 'string' ? approved.displayNameClaim : undefined,
          emailClaim: typeof approved.emailClaim === 'string' ? approved.emailClaim : undefined,
          groupsClaim: typeof approved.groupsClaim === 'string' ? approved.groupsClaim : undefined,
          requiredClaims: approved.requiredClaims as Record<string, string | string[]> | undefined,
          provisioningMode: approved.provisioningMode as ProvisioningMode | undefined,
          groupBindingMode: approved.groupBindingMode as GroupBindingMode | undefined,
          scimGroupRefAttribute: approved.scimGroupRefAttribute as ScimGroupRefAttribute | undefined,
          loginGroupWhitelistEnabled: typeof approved.loginGroupWhitelistEnabled === 'boolean' ? approved.loginGroupWhitelistEnabled : undefined,
          allowPrivateIssuerAddress: typeof approved.allowPrivateIssuerAddress === 'boolean' ? approved.allowPrivateIssuerAddress : undefined,
          allowClaimMatching: typeof approved.allowClaimMatching === 'boolean' ? approved.allowClaimMatching : undefined,
          retainIdToken: typeof approved.retainIdToken === 'boolean' ? approved.retainIdToken : undefined,
          providerOwnsProfile: typeof approved.providerOwnsProfile === 'boolean' ? approved.providerOwnsProfile : undefined,
          clockSkewSeconds: typeof approved.clockSkewSeconds === 'number' ? approved.clockSkewSeconds : undefined,
          sessionTtlSeconds: typeof approved.sessionTtlSeconds === 'number' ? approved.sessionTtlSeconds : undefined,
          authenticationRequestTtlSeconds: typeof approved.authenticationRequestTtlSeconds === 'number' ? approved.authenticationRequestTtlSeconds : undefined,
          backchannelLogoutEnabled: typeof approved.backchannelLogoutEnabled === 'boolean' ? approved.backchannelLogoutEnabled : undefined,
          scimHeartbeatIntervalHours:
            approved.scimHeartbeatIntervalHours === null || typeof approved.scimHeartbeatIntervalHours === 'number'
              ? approved.scimHeartbeatIntervalHours
              : undefined,
          stepUpPolicy: approved.stepUpPolicy,
        },
        actor,
        decisionLedger,
      );
      return {
        after: {
          exists: true,
          id: created.id,
          name: created.name,
          issuer: created.issuer,
          status: created.status,
          hasClientSecret: created.hasClientSecret,
          hasClientPrivateKey: created.hasClientPrivateKey,
        },
        effect: {
          operation: 'create',
          providerId: created.id,
          issuer: created.issuer,
          status: created.status,
        },
        revertAt: null,
      };
    }

    if (op === 'unlink') {
      const linkId = String(approved.linkId ?? row.target_id);
      const reason = typeof approved.reason === 'string' && approved.reason.trim() ? approved.reason.trim() : 'unlink';
      const res = await identityLinkService.unlinkWithin(client, linkId, reason, actor, decisionLedger);
      return {
        after: {
          linkId,
          revoked: true,
          sessionsRevoked: res.sessionsRevoked,
        },
        effect: {
          operation: 'unlink',
          linkId,
          sessionsRevoked: res.sessionsRevoked,
        },
        revertAt: null,
      };
    }

    const providerId = String(row.target_id);

    if (op === 'update') {
      const clientSecret = resolveEnvSecretAtApply(approved.clientSecretEnv, 'clientSecretEnv');
      const clientPrivateKey = resolveEnvSecretAtApply(approved.clientPrivateKeyEnv, 'clientPrivateKeyEnv');
      const updateInput: Record<string, any> = { ...approved };
      delete updateInput.operation;
      delete updateInput.clientSecretEnv;
      delete updateInput.clientPrivateKeyEnv;
      if (clientSecret !== undefined) updateInput.clientSecret = clientSecret;
      if (clientPrivateKey !== undefined) updateInput.clientPrivateKey = clientPrivateKey;

      const updated = await identityProviderService.updateWithin(
        client,
        providerId,
        updateInput,
        actor,
        decisionLedger,
      );
      return {
        after: {
          id: updated.id,
          name: updated.name,
          status: updated.status,
          issuer: updated.issuer,
          clientId: updated.clientId,
          subjectImmutable: updated.subjectImmutable,
          provisioningMode: updated.provisioningMode,
          loginGroupWhitelistEnabled: updated.loginGroupWhitelistEnabled,
          hasClientSecret: updated.hasClientSecret,
          hasClientPrivateKey: updated.hasClientPrivateKey,
        },
        effect: {
          operation: 'update',
          providerId: updated.id,
          status: updated.status,
        },
        revertAt: null,
      };
    }

    if (op === 'scim_client_set') {
      const principalId = String(approved.principalId);
      const updated = await identityProviderService.setScimClientWithin(
        client,
        providerId,
        principalId,
        actor,
        decisionLedger,
      );
      return {
        after: {
          id: updated.id,
          scimClientPrincipalId: updated.scimClientPrincipalId,
        },
        effect: {
          operation: 'scim_client_set',
          providerId: updated.id,
          scimClientPrincipalId: updated.scimClientPrincipalId,
        },
        revertAt: null,
      };
    }

    if (op === 'scim_client_clear') {
      const updated = await identityProviderService.setScimClientWithin(
        client,
        providerId,
        null,
        actor,
        decisionLedger,
      );
      return {
        after: {
          id: updated.id,
          scimClientPrincipalId: null,
        },
        effect: {
          operation: 'scim_client_clear',
          providerId: updated.id,
          scimClientPrincipalId: null,
        },
        revertAt: null,
      };
    }

    if (op === 'delete') {
      await identityProviderService.removeWithin(client, providerId, actor, decisionLedger);
      return {
        after: { deleted: true },
        effect: { operation: 'delete', providerId, deleted: true },
        revertAt: null,
      };
    }

    if (op === 'test_connection') {
      const provider = await identityProviderService.get(providerId, client);
      if (!provider) {
        throw new IdentityProviderError('PROVIDER_NOT_FOUND', 'no such Identity provider');
      }
      let ok = false;
      let resolvedIssuer: string | null = null;
      let errorCode: string | null = null;
      try {
        const metadata = await ssoDiscoveryService.metadata(
          {
            id: provider.id,
            issuer: provider.issuer,
            discoveryUrl: provider.discoveryUrl,
            additionalEndpointOrigins: provider.additionalEndpointOrigins,
            allowPrivateIssuerAddress: provider.allowPrivateIssuerAddress,
          },
          true,
        );
        ok = true;
        resolvedIssuer = metadata.issuer;
      } catch (err) {
        if (err instanceof SsoDiscoveryError || err instanceof SsoOutboundError) {
          ok = false;
          errorCode = err.code ?? 'IDENTITY_PROVIDER_UNREACHABLE';
        } else {
          ok = false;
          errorCode = 'IDENTITY_PROVIDER_UNREACHABLE';
        }
      }
      await client.query(
        `UPDATE identity_providers
            SET last_discovery_at = now(),
                last_discovery_error_present = $2
          WHERE id = $1`,
        [provider.id, !ok],
      );
      await auditService.record({
        action: 'identity_provider.test_connection',
        actor,
        resourceType: 'identity_provider',
        resourceId: provider.id,
        metadata: {
          ok,
          issuer: resolvedIssuer ?? provider.issuer,
          ...(errorCode ? { errorCode } : {}),
          decisionLedger,
        },
      }, client);
      return {
        after: {
          lastDiscoveryOk: ok,
          ...(resolvedIssuer ? { resolvedIssuer } : {}),
          ...(errorCode ? { errorCode } : {}),
        },
        effect: {
          operation: 'test_connection',
          providerId: provider.id,
          ok,
          ...(errorCode ? { errorCode } : {}),
        },
        revertAt: null,
      };
    }

    if (op === 'login_group_add') {
      const groupId = String(approved.groupId);
      await identityProviderService.addLoginGroupWithin(client, providerId, groupId, actor, decisionLedger);
      return {
        after: { groupId, listed: true },
        effect: { operation: 'login_group_add', providerId, groupId },
        revertAt: null,
      };
    }

    // op === 'login_group_remove'
    const groupId = String(approved.groupId);
    await identityProviderService.removeLoginGroupWithin(client, providerId, groupId, actor, decisionLedger);
    return {
      after: { groupId, listed: false },
      effect: { operation: 'login_group_remove', providerId, groupId },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Register all 4 T3d (E716) change targets in the shared target table
// ═══════════════════════════════════════════════════════════════════════════

defineChangeTarget({
  type: IDENTITY_TERMINATE_TARGET,
  family: 'identity',
  actIds: ['PR7'],
  filerTier: 'administrator',
  decider: {
    tier: 'root',
    rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
  },
  storedSession: true,
  objectType: 'principal',
  fields: IDENTITY_TERMINATE_FIELDS,
  narrowableFields: [],
  selfDecision: {
    mode: 'admin_step_up_only',
    caseC: 'target_id',
  },
  built: true,
  summary: 'Terminate a principal and its delegation subtree (irreversible cascade)',
  resolve: resolveIdentityTerminateFiling,
  stale: staleIdentityTerminate,
  apply: applyIdentityTerminate,
});

defineChangeTarget({
  type: SKILL_LIFECYCLE_TARGET,
  family: 'skill',
  actIds: ['S1', 'X3', 'X4', 'X6', 'A-29'],
  filerTier: 'owner',
  decider: {
    tier: 'administrator',
    requiredScopes: ['skills:admin'],
    rule: 'Root, or an administrator signed in to the dashboard with skills:admin, with step-up.',
  },
  storedSession: true,
  objectType: 'skill',
  fields: SKILL_LIFECYCLE_FIELDS,
  narrowableFields: [],
  selfDecision: {
    mode: 'admin_step_up_only',
    caseC: 'none',
  },
  built: true,
  summary: 'Publish or retire a Skill version, change Skill audience, or delete an unused Skill',
  resolve: resolveSkillLifecycleFiling,
  stale: staleSkillLifecycle,
  apply: applySkillLifecycle,
});

defineChangeTarget({
  type: PERSONALITY_ROWS_TARGET,
  family: 'personality',
  actIds: ['PE1', 'PE2', 'PE3', 'A-27'],
  filerTier: 'administrator',
  decider: {
    tier: 'root',
    rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
  },
  storedSession: true,
  objectType: 'personality',
  fields: PERSONALITY_ROWS_FIELDS,
  narrowableFields: [],
  selfDecision: {
    mode: 'admin_step_up_only',
    caseC: 'none',
  },
  built: true,
  summary: 'Create, update, or retire a managed Personality',
  resolve: resolvePersonalityRowsFiling,
  stale: stalePersonalityRows,
  apply: applyPersonalityRows,
});

defineChangeTarget({
  type: IDENTITY_PROVIDER_POLICY_TARGET,
  family: 'identity_provider',
  actIds: ['R36', 'R37', 'R38', 'R39', 'R40', 'R41', 'R43', 'R44', 'R45'],
  filerTier: 'administrator',
  decider: {
    tier: 'root',
    rule: "A root login session signed in to the dashboard, with step-up: the direct act is the root sentinel's, so an approval never lets an administrator do it.",
  },
  storedSession: true,
  objectType: null,
  fields: IDENTITY_PROVIDER_POLICY_FIELDS,
  narrowableFields: [],
  selfDecision: {
    mode: 'admin_step_up_only',
    caseC: 'none',
    caseDPrincipalFields: ['principalId'],
    caseDGroupFields: ['groupId'],
  },
  built: true,
  summary: 'Create, update, delete, test, or configure an SSO Identity Provider or unlink an external identity',
  resolve: resolveIdentityProviderPolicyFiling,
  stale: staleIdentityProviderPolicy,
  apply: applyIdentityProviderPolicy,
});
