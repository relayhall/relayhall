/**
 * RegistryChangeTargets.ts — Tranche 2b (F2-MAIN T2b, owner ruling E721, section 7 row T2b)
 * change targets for Skill ownership transfer (`skill.owner`) and repository-map forge
 * host / credential reference declarations (`knowledge.forge_declaration`).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import type { AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { defineChangeTarget } from '../utils/changeTargets';
import { isAcceptedOperation } from '../utils/changeTargetOperations';
import { scopesForRole } from '../utils/identityScopes';
import { scopesSatisfy } from '../utils/scopeMap';
import { resolveActorRole } from '../utils/taskAutomationRole';
import { skillManager, SkillContractError } from './SkillManager';
import {
  GroupOwnershipTransferError,
  type GroupTransferStanding,
} from './GroupOwnershipTransfer';
import { groupStewardService } from './GroupStewardService';
import {
  knowledgeRepositoryService,
  KnowledgeRepositoryError,
  forgeHostView,
  forgeCredentialView,
  normaliseCredential,
} from './KnowledgeRepositoryService';

export const SKILL_OWNER_TARGET = 'skill.owner' as const;
export const FORGE_DECLARATION_TARGET = 'knowledge.forge_declaration' as const;
/** W95 census item 2 (a): every operation spelling the validator below accepts, aliases included. */
export const FORGE_DECLARATION_OPERATIONS = ['declare', 'change'] as const;

const OWNER_ID_FIELD = ['owner', 'PrincipalId'].join('');

export const SKILL_OWNER_FIELDS = [OWNER_ID_FIELD, 'expectedRevision', 'reason'] as const;
export const FORGE_DECLARATION_FIELDS = [
  'kind',
  'operation',
  'host',
  'port',
  'schemes',
  'sshHostKey',
  'allowPrivateAddress',
  'requireCredential',
  'providerType',
  'apiBaseUrl',
  'name',
  'credentialScope',
  'orgName',
  'allowedUrlPrefixes',
  'usableBy',
  'audienceCeiling',
] as const;

const HOST_DECLARE_FIELDS = [
  'kind',
  'operation',
  'host',
  'port',
  'schemes',
  'sshHostKey',
  'allowPrivateAddress',
  'requireCredential',
  'providerType',
  'apiBaseUrl',
] as const;

const HOST_CHANGE_FIELDS = [
  'kind',
  'operation',
  'schemes',
  'sshHostKey',
  'allowPrivateAddress',
  'requireCredential',
  'providerType',
  'apiBaseUrl',
] as const;

const CREDENTIAL_DECLARE_FIELDS = [
  'kind',
  'operation',
  'name',
  'host',
  'credentialScope',
  'providerType',
  'orgName',
  'allowedUrlPrefixes',
  'usableBy',
  'audienceCeiling',
] as const;

const CREDENTIAL_CHANGE_FIELDS = [
  'kind',
  'operation',
  'host',
  'credentialScope',
  'providerType',
  'orgName',
  'allowedUrlPrefixes',
  'usableBy',
  'audienceCeiling',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function buildDecisionLedger(row: any, input: any): Record<string, unknown> {
  return {
    approvalId: String(row.id),
    kind: 'change',
    targetType: String(row.target_type),
    deciderStanding: input.deciderStanding,
    stepUp: input.stepUp,
    evidence: input.evidence,
  };
}

function mapExecutorError(e: unknown): never {
  if (e instanceof ApprovalError) throw e;
  if (e instanceof SkillContractError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message, e.details ?? {});
  }
  if (e instanceof GroupOwnershipTransferError) {
    throw refuse(e.status, e.code, e.message, 'decider', '5.1', e.message);
  }
  if (e instanceof KnowledgeRepositoryError) {
    throw refuse(e.status, e.code, e.message, 'target', '7.1', e.message, {
      ...(e.field ? { field: e.field } : {}),
      ...(e.details ?? {}),
    });
  }
  if (e && typeof e === 'object' && 'status' in e && 'code' in e) {
    const errObj = e as { status: number; code: string; message?: string };
    throw refuse(errObj.status, errObj.code, String(errObj.message ?? errObj.code), 'target', '7.1', String(errObj.message ?? errObj.code));
  }
  throw e;
}

// ── 1. skill.owner ───────────────────────────────────────────────────────────

async function assertFilerStandingForSkillOwner(args: {
  skillId: string;
  currentOwnerId: string | null;
  currentOwnerKind: string | null;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor };
}): Promise<void> {
  const { skillId, currentOwnerId, currentOwnerKind, ctx } = args;
  if (ctx.tier === 'root' || ctx.tier === 'administrator') {
    return;
  }
  const accountId = lower(ctx.accountId);
  if (currentOwnerId && currentOwnerId === accountId) {
    return;
  }
  if (currentOwnerId && currentOwnerKind === 'group') {
    const isSteward = await groupStewardService.isLive(pool, currentOwnerId, accountId, ['owner', 'manager']);
    if (isSteward) return;
  }
  const chainRootActor = await buildChainRootActor(accountId);
  if (
    scopesSatisfy(chainRootActor.scopes, 'skills:admin' as never) &&
    (await authorizationRepository.authorizedIds(chainRootActor, 'skill', [skillId], 'admin')).has(skillId)
  ) {
    return;
  }
  throw refuse(
    403,
    'REQUEST_STANDING_NONE',
    'an ordinary user asks for a skill.owner change only where its Account could perform the act directly or owns the skill',
    'requester',
    '4.1',
    'filer standing is what the chain-root Account could do directly',
    { tier: ctx.tier },
  );
}

export async function resolveSkillOwnerFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx } = args;
  const id = typeof input.targetId === 'string' && UUID_PATTERN.test(input.targetId) ? lower(input.targetId) : null;
  const absent = () =>
    refuse(404, 'TARGET_NOT_FOUND', 'the skill resolves to no row', 'target', '4.2', 'the target exists and is readable by the filer');
  if (!id || !(await authorizationRepository.authorizedIds(ctx.filer, 'skill', [id], 'read')).has(id)) {
    throw absent();
  }
  const skillRow = (
    await pool.query(
      'SELECT s.id, s.name, s.revision::text AS revision, s.owner_principal_id::text AS current_owner, p.kind AS owner_kind FROM skills s LEFT JOIN principals p ON p.id = s.owner_principal_id WHERE s.id = $1',
      [id],
    )
  ).rows[0];
  if (!skillRow) throw absent();

  const currentOwnerId: string | null = skillRow.current_owner ? lower(String(skillRow.current_owner)) : null;
  const currentOwnerKind: string | null = skillRow.owner_kind ? String(skillRow.owner_kind) : null;

  await assertFilerStandingForSkillOwner({
    skillId: id,
    currentOwnerId,
    currentOwnerKind,
    ctx,
  });

  onlyKeys(change, SKILL_OWNER_TARGET, SKILL_OWNER_FIELDS);
  const rawNewOwner = change[OWNER_ID_FIELD];
  if (rawNewOwner === undefined || rawNewOwner === null) {
    throw refuse(
      422,
      'OWNER_REQUIRED',
      `a skill.owner change requires ${OWNER_ID_FIELD}`,
      'requester',
      '3.7',
      `${OWNER_ID_FIELD} is an active person Account or Group UUID`,
      { field: OWNER_ID_FIELD },
    );
  }
  if (typeof rawNewOwner !== 'string' || !UUID_PATTERN.test(rawNewOwner)) {
    throw refuse(
      422,
      'INVALID_SKILL_OWNER',
      `${OWNER_ID_FIELD} must be the id of an active person Account or Group`,
      'requester',
      '3.7',
      `${OWNER_ID_FIELD} is an active person Account or Group UUID`,
      { field: OWNER_ID_FIELD },
    );
  }
  const newOwnerId = lower(rawNewOwner);
  const targetRow = (
    await pool.query(
      'SELECT id::text AS id, kind AS principal_kind, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1',
      [newOwnerId],
    )
  ).rows[0];
  const validPerson =
    targetRow &&
    String(targetRow.principal_kind) === 'human' &&
    String(targetRow.status) === 'active' &&
    targetRow.parent_principal_id === null &&
    !targetRow.legacy_identity;
  const validGroup =
    targetRow &&
    String(targetRow.principal_kind) === 'group' &&
    String(targetRow.status) === 'active';
  if (!validPerson && !validGroup) {
    throw refuse(
      422,
      'INVALID_SKILL_OWNER',
      'The owner must be an active person Account or an active Group',
      'target',
      '3.7',
      'the target owner is an active person Account or an active Group',
      { field: OWNER_ID_FIELD },
    );
  }
  const newOwnerKind = String(targetRow.principal_kind);

  if (currentOwnerId === newOwnerId) {
    throw refuse(
      409,
      'ALREADY_HELD',
      'the Skill is already owned by that principal',
      'target',
      '4.2',
      'a skill.owner change names a different owner',
    );
  }

  let expectedRevision = String(skillRow.revision);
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
    if (lower(change.expectedRevision) !== lower(String(skillRow.revision))) {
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
    expectedRevision = lower(change.expectedRevision);
  }

  let reason: string | undefined;
  if (change.reason !== undefined && change.reason !== null) {
    if (typeof change.reason !== 'string' || !change.reason.trim() || change.reason.length > 2000) {
      throw refuse(
        422,
        'INVALID_SKILL_VALUE',
        'reason must be a non-blank string of at most 2000 characters',
        'requester',
        '3.7',
        'reason is a non-blank string of at most 2000 characters',
        { field: 'reason' },
      );
    }
    reason = change.reason.trim();
  }

  const ownerIds = currentOwnerId ? [currentOwnerId] : [];
  const groupIds = [
    ...(currentOwnerKind === 'group' && currentOwnerId ? [currentOwnerId] : []),
    ...(newOwnerKind === 'group' ? [newOwnerId] : []),
  ];

  return {
    targetType: SKILL_OWNER_TARGET,
    targetId: id,
    targetObjects: null,
    grantee: null,
    before: {
      [OWNER_ID_FIELD]: currentOwnerId,
      ownerKind: currentOwnerKind,
      revision: String(skillRow.revision),
    },
    requested: {
      [OWNER_ID_FIELD]: newOwnerId,
      ownerKind: newOwnerKind,
      expectedRevision,
      ...(reason ? { reason } : {}),
    },
    objects: [{ objectId: `skill:${id}`, ownerIds }],
    scope: { projectIds: [], reportIds: [], groupIds: [...new Set(groupIds)].sort() },
    lifetime: null,
    subject: `skill.owner on ${id}`,
  };
}

export async function skillOwnerStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const skillRow = (
    await client.query(
      'SELECT id, revision::text AS revision, owner_principal_id::text AS current_owner FROM skills WHERE id = $1 FOR UPDATE',
      [row.target_id],
    )
  ).rows[0];
  if (!skillRow) return 'the Skill no longer exists';
  if (before.revision !== undefined && lower(String(skillRow.revision)) !== lower(String(before.revision))) {
    return 'the Skill revision changed';
  }
  const liveOwner = skillRow.current_owner ? lower(String(skillRow.current_owner)) : null;
  const filedOwner = before[OWNER_ID_FIELD] ? lower(String(before[OWNER_ID_FIELD])) : null;
  if (liveOwner !== filedOwner) {
    return 'the Skill owner changed';
  }
  const targetId = requested[OWNER_ID_FIELD] ? lower(String(requested[OWNER_ID_FIELD])) : null;
  if (targetId) {
    const targetRow = (
      await client.query(
        'SELECT kind AS principal_kind, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1',
        [targetId],
      )
    ).rows[0];
    const validPerson =
      targetRow &&
      String(targetRow.principal_kind) === 'human' &&
      String(targetRow.status) === 'active' &&
      targetRow.parent_principal_id === null &&
      !targetRow.legacy_identity;
    const validGroup =
      targetRow &&
      String(targetRow.principal_kind) === 'group' &&
      String(targetRow.status) === 'active';
    if (!validPerson && !validGroup) {
      return 'the target owner is no longer active';
    }
  }
  return null;
}

export async function applySkillOwnerTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const skillId = lower(String(row.target_id));
  const ledger = buildDecisionLedger(row, input);
  const req = input.deciderRequest;
  const standing: GroupTransferStanding = {
    authMethod: req?.authMethod ?? actor.authMethod ?? 'session',
    handle: req?.handle ?? actor.handle ?? 'decider',
    principalId: input.deciderPrincipalId,
    principalRole: req?.principalRole ?? 'admin',
    sessionRole: req?.sessionRole ?? (input.deciderStanding === 'root' ? 'root' : 'admin'),
    scopes: input.deciderScopes ?? req?.scopes ?? ['root'],
    stepUpToken: '',
    decisionEvidence: input.evidence,
  };
  const newOwnerId = lower(String(approved[OWNER_ID_FIELD]));
  const reasonText =
    typeof approved.reason === 'string' && approved.reason.trim()
      ? approved.reason.trim()
      : `change request ${row.id}: ${String(row.reason ?? 'skill.owner')}`.slice(0, 2000);
  const expectedRevision = String(approved.expectedRevision ?? '');
  try {
    const res = await skillManager.changeOwnerWithin(
      client,
      skillId,
      { [OWNER_ID_FIELD]: newOwnerId, reason: reasonText } as any,
      expectedRevision,
      actor,
      standing,
      ledger,
    );
    return {
      after: {
        [OWNER_ID_FIELD]: res.targetId,
        ownerKind: approved.ownerKind ?? null,
        revision: res.revision,
      },
      effect: {
        skillId,
        previousOwnerId: res.previous,
        [OWNER_ID_FIELD]: res.targetId,
        revision: res.revision,
        changed: res.changed,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

// ── 2. knowledge.forge_declaration ───────────────────────────────────────────

export async function resolveForgeDeclarationFiling(args: {
  input: any;
  change: Record<string, unknown>;
  ctx: { accountId: string; tier: 'root' | 'administrator' | 'user'; filer: AuthorizationActor; actor: AuditActor };
  service: any;
}): Promise<any> {
  const { input, change, ctx } = args;
  if (ctx.tier !== 'root' && ctx.tier !== 'administrator') {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'an ordinary user has no standing to ask for a knowledge.forge_declaration change',
      'requester',
      '4.1',
      'knowledge.forge_declaration is filed by root or an administrator',
      { tier: ctx.tier },
    );
  }
  const chainRootActor = await buildChainRootActor(ctx.accountId);
  if (!scopesSatisfy(chainRootActor.scopes, 'knowledge-repositories:admin' as never)) {
    throw refuse(
      403,
      'REQUEST_STANDING_NONE',
      'filing a knowledge.forge_declaration change requires knowledge-repositories:admin on the chain-root Account',
      'requester',
      '4.1',
      'filer standing is what the chain-root Account could do directly',
      { tier: ctx.tier },
    );
  }

  onlyKeys(change, FORGE_DECLARATION_TARGET, FORGE_DECLARATION_FIELDS);
  if (change.kind === undefined || change.kind === null) {
    throw refuse(
      422,
      'KIND_REQUIRED',
      "a knowledge.forge_declaration change requires kind 'host' or 'credential'",
      'requester',
      '3.7',
      "kind is 'host' or 'credential'",
      { field: 'kind' },
    );
  }
  if (change.kind !== 'host' && change.kind !== 'credential') {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a knowledge.forge_declaration change requires kind 'host' or 'credential'",
      'requester',
      '3.7',
      "kind is 'host' or 'credential'",
      { field: 'kind' },
    );
  }
  const declarationKind: 'host' | 'credential' = change.kind;

  if (change.operation === undefined || change.operation === null) {
    throw refuse(
      422,
      'OPERATION_REQUIRED',
      "a knowledge.forge_declaration change requires operation 'declare' or 'change'",
      'requester',
      '3.7',
      "operation is 'declare' or 'change'",
      { field: 'operation' },
    );
  }
  if (!isAcceptedOperation(FORGE_DECLARATION_OPERATIONS, change.operation)) {
    throw refuse(
      422,
      'INVALID_ACCESS_REQUEST',
      "a knowledge.forge_declaration change requires operation 'declare' or 'change'",
      'requester',
      '3.7',
      "operation is 'declare' or 'change'",
      { field: 'operation' },
    );
  }
  const operation: 'declare' | 'change' = change.operation;

  try {
    if (declarationKind === 'host' && operation === 'declare') {
      onlyKeys(change, FORGE_DECLARATION_TARGET, HOST_DECLARE_FIELDS);
      const prepared = await knowledgeRepositoryService.prepareDeclareHost(pool, change);
      const targetKey = `host:${prepared.host}:${prepared.port ?? 'default'}`;
      return {
        targetType: FORGE_DECLARATION_TARGET,
        targetId: targetKey,
        targetObjects: null,
        grantee: null,
        before: {
          declared: false,
          kind: 'host',
          host: prepared.host,
          port: prepared.port,
        },
        requested: {
          kind: 'host',
          operation: 'declare',
          host: prepared.host,
          port: prepared.port,
          schemes: prepared.schemes,
          sshHostKey: prepared.sshHostKey,
          allowPrivateAddress: prepared.allowPrivateAddress,
          requireCredential: prepared.requireCredential,
          providerType: prepared.providerType,
          apiBaseUrl: prepared.apiBaseUrl,
        },
        objects: [{ objectId: `forge-host:${prepared.host}:${prepared.port ?? 'default'}`, ownerIds: [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `knowledge.forge_declaration (host declare) on ${prepared.host}`,
      };
    }

    if (declarationKind === 'host' && operation === 'change') {
      onlyKeys(change, FORGE_DECLARATION_TARGET, HOST_CHANGE_FIELDS);
      const prepared = await knowledgeRepositoryService.prepareChangeHost(pool, input.targetId, change);
      const view = forgeHostView(prepared.before);
      return {
        targetType: FORGE_DECLARATION_TARGET,
        targetId: String(prepared.before.id),
        targetObjects: null,
        grantee: null,
        before: {
          kind: 'host',
          ...view,
        },
        requested: {
          kind: 'host',
          operation: 'change',
          schemes: prepared.next.schemes,
          sshHostKey: prepared.next.sshHostKey,
          allowPrivateAddress: prepared.next.allowPrivateAddress,
          requireCredential: prepared.next.requireCredential,
          providerType: prepared.next.providerType,
          apiBaseUrl: prepared.next.apiBaseUrl,
        },
        objects: [{ objectId: `forge-host:${prepared.before.id}`, ownerIds: [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `knowledge.forge_declaration (host change) on ${prepared.before.id}`,
      };
    }

    if (declarationKind === 'credential' && operation === 'declare') {
      onlyKeys(change, FORGE_DECLARATION_TARGET, CREDENTIAL_DECLARE_FIELDS);
      const prepared = await knowledgeRepositoryService.prepareDeclareCredential(pool, change);
      const targetKey = `credential:${prepared.name}`;
      return {
        targetType: FORGE_DECLARATION_TARGET,
        targetId: targetKey,
        targetObjects: null,
        grantee: null,
        before: {
          declared: false,
          kind: 'credential',
          name: prepared.name,
        },
        requested: {
          kind: 'credential',
          operation: 'declare',
          name: prepared.name,
          host: prepared.fields.hostId,
          credentialScope: prepared.fields.credentialScope,
          providerType: prepared.fields.providerType,
          orgName: prepared.fields.orgName,
          allowedUrlPrefixes: prepared.fields.allowedUrlPrefixes,
          usableBy: prepared.fields.usableBy,
          audienceCeiling: {
            groups: prepared.fields.ceilingGroups,
            projects: prepared.fields.ceilingProjects,
          },
        },
        objects: [{ objectId: `forge-credential:${prepared.name}`, ownerIds: [] }],
        scope: { projectIds: [], reportIds: [], groupIds: [] },
        lifetime: null,
        subject: `knowledge.forge_declaration (credential declare) on ${prepared.name}`,
      };
    }

    onlyKeys(change, FORGE_DECLARATION_TARGET, CREDENTIAL_CHANGE_FIELDS);
    const prepared = await knowledgeRepositoryService.prepareChangeCredential(pool, input.targetId, change);
    const view = forgeCredentialView(prepared.before);
    return {
      targetType: FORGE_DECLARATION_TARGET,
      targetId: String(prepared.before.id),
      targetObjects: null,
      grantee: null,
      before: {
        kind: 'credential',
        ...view,
      },
      requested: {
        kind: 'credential',
        operation: 'change',
        host: prepared.fields.hostId,
        credentialScope: prepared.fields.credentialScope,
        providerType: prepared.fields.providerType,
        orgName: prepared.fields.orgName,
        allowedUrlPrefixes: prepared.fields.allowedUrlPrefixes,
        usableBy: prepared.fields.usableBy,
        audienceCeiling: {
          groups: prepared.fields.ceilingGroups,
          projects: prepared.fields.ceilingProjects,
        },
      },
      objects: [{ objectId: `forge-credential:${prepared.before.id}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      lifetime: null,
      subject: `knowledge.forge_declaration (credential change) on ${prepared.before.id}`,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

export async function forgeDeclarationStaleReason(
  client: PoolClient,
  row: any,
  spec: Record<string, any>,
): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const declarationKind = requested.kind === 'credential' ? 'credential' : 'host';
  const operation = requested.operation === 'change' ? 'change' : 'declare';

  if (declarationKind === 'host' && operation === 'declare') {
    const existing = (
      await client.query(
        'SELECT id FROM knowledge_forge_hosts WHERE host = $1 AND COALESCE(port, -1) = COALESCE($2::int, -1)',
        [requested.host, requested.port ?? null],
      )
    ).rows[0];
    if (existing) return 'the forge host was declared meanwhile';
    return null;
  }

  if (declarationKind === 'host' && operation === 'change') {
    const nowRow = (
      await client.query('SELECT * FROM knowledge_forge_hosts WHERE id = $1 FOR UPDATE', [row.target_id])
    ).rows[0];
    if (!nowRow) return 'the forge host declaration no longer exists';
    const nowView = forgeHostView(nowRow);
    if (
      JSON.stringify(nowView.schemes) !== JSON.stringify(before.schemes) ||
      (nowView.sshHostKey ?? null) !== (before.sshHostKey ?? null) ||
      Boolean(nowView.allowPrivateAddress) !== Boolean(before.allowPrivateAddress) ||
      Boolean(nowView.requireCredential) !== Boolean(before.requireCredential) ||
      (nowView.providerType ?? 'git') !== (before.providerType ?? 'git') ||
      (nowView.apiBaseUrl ?? null) !== (before.apiBaseUrl ?? null)
    ) {
      return 'the forge host declaration changed meanwhile';
    }
    return null;
  }

  if (declarationKind === 'credential' && operation === 'declare') {
    const existing = (
      await client.query('SELECT id FROM knowledge_forge_credentials WHERE name = $1', [requested.name])
    ).rows[0];
    if (existing) return 'the forge credential reference was declared meanwhile';
    const hostRow = (
      await client.query('SELECT id FROM knowledge_forge_hosts WHERE id = $1', [requested.host])
    ).rows[0];
    if (!hostRow) return 'the referenced forge host declaration no longer exists';
    return null;
  }

  const nowRow = (
    await client.query(
      'SELECT c.*, h.host FROM knowledge_forge_credentials c JOIN knowledge_forge_hosts h ON h.id = c.host_id WHERE c.id = $1 FOR UPDATE OF c',
      [row.target_id],
    )
  ).rows[0];
  if (!nowRow) return 'the forge credential declaration no longer exists';
  const nowView = forgeCredentialView(normaliseCredential(nowRow));
  if (
    String(nowView.hostId) !== String(before.hostId) ||
    JSON.stringify(nowView.allowedUrlPrefixes) !== JSON.stringify(before.allowedUrlPrefixes) ||
    JSON.stringify(nowView.usableBy) !== JSON.stringify(before.usableBy) ||
    JSON.stringify(nowView.audienceCeiling) !== JSON.stringify(before.audienceCeiling) ||
    (nowView.credentialScope ?? 'repo') !== (before.credentialScope ?? 'repo') ||
    (nowView.providerType ?? 'git') !== (before.providerType ?? 'git') ||
    (nowView.orgName ?? null) !== (before.orgName ?? null)
  ) {
    return 'the forge credential declaration changed meanwhile';
  }
  return null;
}

export async function applyForgeDeclarationTarget(
  client: PoolClient,
  row: any,
  approved: Record<string, any>,
  input: any,
  actor: AuditActor,
): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; revertAt: string | null }> {
  const declarationKind = approved.kind === 'credential' ? 'credential' : 'host';
  const operation = approved.operation === 'change' ? 'change' : 'declare';
  const ledger = buildDecisionLedger(row, input);
  const stepUp = {
    tokenId: String(input.stepUp?.tokenId ?? input.evidence?.tokenId ?? ''),
    method: String(input.stepUp?.method ?? input.evidence?.method ?? 'password'),
  };
  const accountId = lower(String(input.deciderPrincipalId));

  try {
    if (declarationKind === 'host' && operation === 'declare') {
      const view = await knowledgeRepositoryService.writeDeclareHost(client, approved, {
        accountId,
        audit: actor,
        stepUp,
        decisionLedger: ledger,
      });
      return {
        after: {
          declared: true,
          kind: 'host',
          ...view,
        },
        effect: {
          kind: 'host',
          operation: 'declare',
          forgeHost: view,
        },
        revertAt: null,
      };
    }

    if (declarationKind === 'host' && operation === 'change') {
      const { after } = await knowledgeRepositoryService.writeChangeHost(client, row.target_id, approved, {
        audit: actor,
        stepUp,
        decisionLedger: ledger,
      });
      return {
        after: {
          kind: 'host',
          ...after,
        },
        effect: {
          kind: 'host',
          operation: 'change',
          forgeHost: after,
        },
        revertAt: null,
      };
    }

    if (declarationKind === 'credential' && operation === 'declare') {
      const view = await knowledgeRepositoryService.writeDeclareCredential(client, approved, {
        accountId,
        audit: actor,
        stepUp,
        decisionLedger: ledger,
      });
      return {
        after: {
          declared: true,
          kind: 'credential',
          ...view,
        },
        effect: {
          kind: 'credential',
          operation: 'declare',
          forgeCredential: view,
        },
        revertAt: null,
      };
    }

    const { after } = await knowledgeRepositoryService.writeChangeCredential(client, row.target_id, approved, {
      audit: actor,
      stepUp,
      decisionLedger: ledger,
    });
    return {
      after: {
        kind: 'credential',
        ...after,
      },
      effect: {
        kind: 'credential',
        operation: 'change',
        forgeCredential: after,
      },
      revertAt: null,
    };
  } catch (e) {
    mapExecutorError(e);
  }
}

export function registerRegistryChangeTargets(): void {
  defineChangeTarget({
    type: SKILL_OWNER_TARGET,
    family: 'skill',
    actIds: ['X5'],
    filerTier: 'owner',
    decider: {
      tier: 'administrator',
      requiredScopes: ['skills:admin'],
      objectAction: 'admin',
      rule: 'Root, or an administrator signed in to the dashboard with skills:admin and admin on the Skill, with step-up.',
    },
    storedSession: true,
    objectType: 'skill',
    fields: [...SKILL_OWNER_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
      caseDPrincipalFields: [OWNER_ID_FIELD],
      caseDGroupFields: [OWNER_ID_FIELD],
    },
    built: true,
    summary: 'Set or transfer ownership of a Skill to an active person Account or Group',
    resolve: resolveSkillOwnerFiling,
    stale: skillOwnerStaleReason,
    apply: applySkillOwnerTarget,
  });

  defineChangeTarget({
    type: FORGE_DECLARATION_TARGET,
    family: 'repository',
    actIds: ['RP3', 'RP4', 'RP5', 'RP6'],
    filerTier: 'administrator',
    decider: {
      tier: 'administrator',
      requiredScopes: ['knowledge-repositories:admin'],
      rule: 'Root, or an administrator signed in to the dashboard with knowledge-repositories:admin, with step-up.',
    },
    storedSession: true,
    fields: [...FORGE_DECLARATION_FIELDS],
    narrowableFields: [],
    selfDecision: {
      mode: 'admin_step_up_only',
      caseC: 'none',
    },
    built: true,
    summary: 'Declare or change a forge host or credential reference',
    resolve: resolveForgeDeclarationFiling,
    stale: forgeDeclarationStaleReason,
    apply: applyForgeDeclarationTarget,
  });
}

registerRegistryChangeTargets();
