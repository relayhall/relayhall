import { delegationService } from './DelegationService';
/**
 * KnowledgeRepositoryChangeTargets.ts — the three knowledge-repository targets
 * of the universal change request (repository map design, owner ruling E538,
 * sections 3.2, 3.4 and 9.2; slice RM-1): `knowledge.repository_attach`,
 * `knowledge.repository_unregister` and `knowledge.repository_erase`.
 * ChangeRequestService calls these at filing, for the decider arm, for the
 * self-decision rule, at the stale re-check and at apply; this module owns
 * their shape and nothing else.
 *
 * ATTACH (section 3.4): targetId the repository record; the change `{group}`
 * or `{project}`. An attach needs two authorities: (R) over the record (its
 * registrant, or an administrator) and (T) over the target (a Project's owner,
 * a live Group owner row, or an administrator). It is decided on /approvals,
 * with the decision's one step-up, by a holder of the authority the REQUESTER
 * lacks (both, when the requester holds neither); nobody decides a request
 * they filed unless they hold both; the credential's audience ceiling, the
 * Group's relevance and the record's lock are re-checked at decide.
 *
 * UNREGISTER (section 9.1): targetId the record; the change `{}`. Decided by
 * the registrant or an administrator.
 *
 * ERASE (section 9.2, ruling R11): targetId the record; the change `{}`; filed
 * by the registrant or an administrator, only for an UNREGISTERED record, and
 * decided by an administrator (an administrator's own request only on a stored
 * login session, with a fresh step-up and the filing's 20-2000 character
 * reason, stamped as a self-approval). Approving it records the erasure ORDER
 * (request id, Service, repository compartment id) for the operator on the
 * Service's host; the core erases nothing.
 *
 * Every repository target names no grantee and accepts no narrowing.
 */
import { authorizationRepository } from './AuthorizationRepository';
import { authorizationService, type AuthorizationActor } from './AuthorizationService';
import type { AuditActor } from './AuditService';
import { auditService } from './AuditService';
import { ApprovalError } from './ApprovalService';
import { requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import { ROLE_ACT_ISSUER_ROLES } from '../utils/administratorSession';
import {
  KNOWLEDGE_REPOSITORY_AUDIT, KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, KnowledgeRepositoryError, REGISTER_FIELDS,
  accountHoldsRecordAuthority, accountHoldsTargetAuthority, holdsTargetAuthority,
  accountHoldsDetachRecordAuthority, detachRecordAuthorityOf,
  knowledgeRepositoryService, parseAttachTarget, type AttachTarget, type RepositoryActor, type RepositoryRow,
} from './KnowledgeRepositoryService';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';
type Standing = 'root' | 'administrator' | 'owner' | 'group-owner';

export const REPOSITORY_ATTACH_TARGET = 'knowledge.repository_attach';
export const REPOSITORY_UNREGISTER_TARGET = 'knowledge.repository_unregister';
export const REPOSITORY_ERASE_TARGET = 'knowledge.repository_erase';
export const REPOSITORY_REGISTER_TARGET = 'knowledge.repository_register';
export const REPOSITORY_UPDATE_TARGET = 'knowledge.repository_update';
export const REPOSITORY_DETACH_TARGET = 'knowledge.repository_detach';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (value: string) => value.toLowerCase();

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message,
    { rule, subject, clause: `repository map design section ${section}`, kind: 'change', ...detail });
}

/** A record refusal (KnowledgeRepositoryError), re-raised in the request shape with its own code. */
export function asRepositoryRefusal(e: unknown, subject: Subject, section: string): unknown {
  if (e instanceof KnowledgeRepositoryError) {
    return refuse(e.status, e.code, e.message, subject, section, 'the knowledge-repository act admits the change',
      { ...(e.field ? { field: e.field } : {}), ...(e.details ?? {}) });
  }
  return e;
}

/** The pending-key object of an attach: `<record>:<group|project>:<target>` (migration 178's lock reads the first part). */
async function targetOwnerIdOf(q: Queryable, target: AttachTarget): Promise<string | null> {
  return target.type === 'group' ? target.id
    : (await q.query('SELECT owner_principal_id FROM projects WHERE id = $1', [target.id])).rows[0]?.owner_principal_id ?? null;
}

export function attachObjectId(repositoryId: string, target: AttachTarget): string {
  return `${lower(repositoryId)}:${target.type}:${lower(target.id)}`;
}

/** What the filing pipeline needs from one of these targets. */
export interface RepositoryFiling {
  targetId: string;
  before: Record<string, unknown>;
  requested: Record<string, unknown>;
  facts: Record<string, unknown>;
  objects: Array<{ objectId: string; ownerIds: string[] }>;
  subject: string;
}

/** The Account a requester or decider id acts for (a person is its own), and whether it is an administrator Account. */
async function accountFacts(q: Queryable, accountId: string | null): Promise<{ id: string | null; administrator: boolean }> {
  if (!accountId) return { id: null, administrator: false };
  const row = (await q.query("SELECT id, role FROM principals WHERE id = $1 AND status = 'active'", [accountId])).rows[0];
  return { id: row ? lower(String(row.id)) : null, administrator: Boolean(row && ROLE_ACT_ISSUER_ROLES.includes(String(row.role ?? ''))) };
}

async function chainRoot(q: Queryable, principalId: string): Promise<string | null> {
  const row = (await q.query(
    `WITH RECURSIVE up(id, parent, depth) AS (
       SELECT id, parent_principal_id, 0 FROM principals WHERE id = $1
       UNION ALL
       SELECT p.id, p.parent_principal_id, up.depth + 1 FROM principals p JOIN up ON p.id = up.parent WHERE up.depth < 16)
     SELECT id FROM up WHERE parent IS NULL LIMIT 1`, [principalId])).rows[0];
  return row ? lower(String(row.id)) : null;
}

/** The record, read for a filer through the record family's own concealment (an unreadable one answers as an absent one). */
export async function readableForFiler(q: Queryable, filer: AuthorizationActor, accountId: string, rawId: unknown): Promise<RepositoryRow> {
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the knowledge repository resolves to no record', 'target', '3.2',
    'the target is a repository record the filer reads');
  if (typeof rawId !== 'string' || !UUID.test(rawId)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge-repository change names its record id as targetId', 'requester', '3.2',
      'the target is one repository record');
  }
  if (!scopesSatisfy(filer.scopes, 'knowledge-repositories:read')) throw absent();
  try {
    return await knowledgeRepositoryService.readable(q, {
      principalId: String(filer.principalId ?? ''), accountId, scopes: filer.scopes, loginSession: false, administratorSession: false,
      authorization: filer, audit: { handle: filer.handle, principalId: filer.principalId, authMethod: 'unknown' },
    }, rawId);
  } catch (e) {
    if (e instanceof KnowledgeRepositoryError && e.code === 'REPOSITORY_NOT_FOUND') throw absent();
    throw e;
  }
}

function onlyKeys(change: Record<string, unknown>, targetType: string, allowed: readonly string[]): void {
  const unknown = Object.keys(change).filter((key) => !allowed.includes(key)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${targetType} change carries ${allowed.length ? allowed.join(' or ') : 'nothing'} (got ${unknown.join(', ')})`,
      'requester', '3.2', `the ${targetType} spec is {${allowed.join(' | ')}}`, { fields: unknown });
  }
}

function recordFacts(record: RepositoryRow): Record<string, unknown> {
  return {
    repositoryId: record.id, serviceId: record.service_id, displayName: record.display_name, url: record.url,
    branch: record.branch, credentialRef: record.credential_ref, registrant: record.registrant, state: record.state,
    ownerPrincipalId: record.owner_principal_id ?? null, projectId: record.project_id ?? null,
  };
}

/** The persons the hub's scoped arm reads as a record's owners: its owner (CodeMap v2 RM-1b) and its registrant. */
function recordOwnerIds(record: RepositoryRow): string[] {
  return [...new Set([lower(String(record.registrant)), ...(record.owner_principal_id ? [lower(String(record.owner_principal_id))] : [])])];
}

/**
 * The record's owners as the hub reads them, with the Groups it is attached
 * to (CodeMap v2 RM-1b, section 4.2): a live owner of an attached Group holds
 * the record authority, so it sees the requests it may decide.
 */
async function recordOwnerIdsOf(q: Queryable, record: RepositoryRow): Promise<string[]> {
  const groups = (await q.query(
    `SELECT target_id FROM knowledge_repository_attachments WHERE repository_id = $1 AND target_type = 'group' ORDER BY target_id`,
    [record.id])).rows.map((row: any) => lower(String(row.target_id)));
  return [...new Set([...recordOwnerIds(record), ...groups])];
}

/** The values the attach binds (design section 3.5: the publisher refuses a build whose values differ from these). */
function boundValues(record: RepositoryRow): Record<string, unknown> {
  return { url: record.url, branch: record.branch, credentialRef: record.credential_ref, serviceId: record.service_id, registrant: record.registrant };
}

/** FILE one of the three targets. The filer's reach on the record (and, for attach, on the target) is read here. */
export async function resolveRepositoryFiling(q: Queryable, targetType: string, rawTargetId: unknown, change: Record<string, unknown>,
  ctx: { filer: AuthorizationActor; accountId: string; tier: 'root' | 'administrator' | 'user' }): Promise<RepositoryFiling> {
  if (targetType === REPOSITORY_REGISTER_TARGET) {
    onlyKeys(change, targetType, REGISTER_FIELDS);
    if (rawTargetId !== undefined && rawTargetId !== null && change.serviceId !== undefined
      && lower(String(rawTargetId)) !== lower(String(change.serviceId))) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'targetId and change.serviceId must name the same Service when both are given',
        'requester', '3.1', 'targetId and change.serviceId name the same Service');
    }
    const spec: Record<string, unknown> = {
      ...change,
      ...(change.serviceId === undefined && rawTargetId !== undefined && rawTargetId !== null ? { serviceId: rawTargetId } : {}),
    };
    const actorObj: RepositoryActor = {
      principalId: String(ctx.filer.principalId ?? ''),
      accountId: ctx.accountId,
      scopes: ctx.filer.scopes,
      loginSession: false,
      administratorSession: ctx.tier !== 'user',
      authorization: ctx.filer,
      audit: { handle: ctx.filer.handle, principalId: ctx.filer.principalId, authMethod: 'unknown' },
    };
    let prepared;
    try {
      prepared = await knowledgeRepositoryService.prepareRegister(q, actorObj, spec);
    } catch (e) {
      throw asRepositoryRefusal(e, 'requester', '3.1');
    }
    return {
      targetId: prepared.serviceId,
      before: { exists: false, serviceId: prepared.serviceId },
      requested: {
        serviceId: prepared.serviceId,
        displayName: prepared.displayName,
        url: prepared.url,
        branch: prepared.branch,
        intervalHours: prepared.intervalHours,
        quietWindow: prepared.quietWindow,
        credentialRef: prepared.credentialRef,
        enabled: prepared.enabled,
        sourceResourceId: prepared.sourceResourceId,
        // CodeMap v2 RM-1b (section 4.2): the Owner + Project + Group(s) binding and the branch policy.
        ownerPrincipalId: prepared.ownerPrincipalId,
        projectId: prepared.projectId,
        groupIds: prepared.groupIds,
        branchMode: prepared.branchMode,
        extraBranches: prepared.extraBranches,
        releaseGlobs: prepared.releaseGlobs,
        maxTrackedBranches: prepared.maxTrackedBranches,
      },
      facts: {
        serviceId: prepared.serviceId,
        displayName: prepared.displayName,
        url: prepared.url,
        branch: prepared.branch,
        credentialRef: prepared.credentialRef,
        registrant: lower(ctx.accountId),
        ownerPrincipalId: prepared.ownerPrincipalId,
        projectId: prepared.projectId,
        groupIds: prepared.groupIds,
      },
      objects: [{ objectId: `${prepared.serviceId}:${prepared.url}:${prepared.branch ?? ''}`, ownerIds: [lower(ctx.accountId)] }],
      subject: `${REPOSITORY_REGISTER_TARGET} of ${prepared.displayName}`,
    };
  }
  if (targetType === REPOSITORY_DETACH_TARGET) {
    if (typeof rawTargetId !== 'string' || !UUID.test(rawTargetId)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge-repository change names its record id as targetId', 'requester', '3.4',
        'the target is one repository record');
    }
    onlyKeys(change, targetType, ['attachmentId', 'group', 'project']);
    const repoId = lower(rawTargetId);
    let attachment: { id: string; repository_id: string; target_type: 'group' | 'project'; target_id: string } | undefined;
    if (typeof change.attachmentId === 'string' && UUID.test(change.attachmentId)) {
      attachment = (await q.query(
        'SELECT * FROM knowledge_repository_attachments WHERE id = $1 AND repository_id = $2',
        [lower(change.attachmentId), repoId])).rows[0];
    } else if (change.group !== undefined || change.project !== undefined) {
      let t: AttachTarget;
      try {
        t = parseAttachTarget(change);
      } catch (e) {
        throw refuse(422, 'INVALID_ACCESS_REQUEST', (e as Error).message, 'requester', '3.4', 'the detach spec names {attachmentId} or {group} or {project}');
      }
      attachment = (await q.query(
        'SELECT * FROM knowledge_repository_attachments WHERE repository_id = $1 AND target_type = $2 AND target_id = $3',
        [repoId, t.type, t.id])).rows[0];
    } else {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.repository_detach change names attachmentId or {group} or {project}',
        'requester', '3.4', 'the detach spec names the attachment');
    }
    const actorObj: RepositoryActor = {
      principalId: String(ctx.filer.principalId ?? ''),
      accountId: ctx.accountId,
      scopes: ctx.filer.scopes,
      loginSession: false,
      administratorSession: ctx.tier !== 'user',
      authorization: ctx.filer,
      audit: { handle: ctx.filer.handle, principalId: ctx.filer.principalId, authMethod: 'unknown' },
    };
    const target: AttachTarget | null = attachment ? { type: attachment.target_type, id: lower(String(attachment.target_id)) } : null;
    const holderViaTarget = target ? await holdsTargetAuthority(q, actorObj, target) : false;
    const record = holderViaTarget
      ? ((await q.query('SELECT * FROM knowledge_repositories WHERE id = $1', [repoId])).rows[0] as RepositoryRow | undefined)
      : await readableForFiler(q, ctx.filer, ctx.accountId, rawTargetId);
    if (!record) {
      throw refuse(404, 'TARGET_NOT_FOUND', 'the knowledge repository resolves to no record', 'target', '3.4',
        'the target is a repository record');
    }
    if (!attachment || !target) {
      throw refuse(404, 'REPOSITORY_ATTACHMENT_NOT_FOUND', 'No such attachment of this repository', 'target', '3.4',
        'the attachment exists on this repository');
    }
    if ((change.group !== undefined && (target.type !== 'group' || lower(String(change.group)) !== target.id))
      || (change.project !== undefined && (target.type !== 'project' || lower(String(change.project)) !== target.id))) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'attachmentId and target do not match', 'requester', '3.4',
        'the detach spec names one attachment');
    }
    // W142 (owner ruling E995): the detach record authority has no Steward-of-another-attached-Group arm.
    const holderViaRecord = ctx.tier !== 'user' || await detachRecordAuthorityOf(q, actorObj, record);
    if (!holderViaTarget && !holderViaRecord) {
      throw refuse(403, 'REPOSITORY_DETACH_NEEDS_AUTHORITY',
        "A detach needs the authority over that Group or Project, or the repository's owner, registrant, a Project admin or manager, or an administrator",
        'requester', '3.4', 'either authority files a detach');
    }
    const targetOwner = await targetOwnerIdOf(q, target);
    return {
      targetId: record.id,
      before: { attached: true, attachmentId: String(attachment.id), targetType: target.type, targetId: target.id, ...boundValues(record) },
      requested: { attachmentId: String(attachment.id), [target.type]: target.id },
      facts: { ...recordFacts(record), attachmentId: String(attachment.id), targetType: target.type, targetId: target.id },
      objects: [{
        objectId: `${lower(record.id)}:detach:${lower(String(attachment.id))}`,
        ownerIds: [...new Set([...(await recordOwnerIdsOf(q, record)), ...(targetOwner ? [lower(String(targetOwner))] : [])])],
      }],
      subject: `${REPOSITORY_DETACH_TARGET} of ${record.display_name} from a ${target.type === 'group' ? 'Group' : 'Project'}`,
    };
  }
  const record = await readableForFiler(q, ctx.filer, ctx.accountId, rawTargetId);
  if (targetType === REPOSITORY_UPDATE_TARGET) {
    const actorObj: RepositoryActor = {
      principalId: String(ctx.filer.principalId ?? ''),
      accountId: ctx.accountId,
      scopes: [...(ctx.filer.scopes ?? []), ...(ctx.tier !== 'user' ? ['knowledge-repositories:admin'] : [])],
      loginSession: false,
      administratorSession: ctx.tier !== 'user',
      authorization: ctx.filer,
      audit: { handle: ctx.filer.handle, principalId: ctx.filer.principalId, authMethod: 'unknown' },
    };
    try {
      await knowledgeRepositoryService.writeUpdate(q, actorObj, record.id, change, { dryRun: true });
    } catch (e) {
      throw asRepositoryRefusal(e, 'requester', '3.2');
    }
    return {
      targetId: record.id,
      before: {
        displayName: record.display_name,
        intervalHours: record.interval_hours,
        quietWindow: record.quiet_window,
        enabled: record.enabled,
        state: record.state,
        // CodeMap v2 RM-1b: the branch policy, re-checked at decide.
        branchMode: record.branch_mode, extraBranches: record.extra_branches, releaseGlobs: record.release_globs,
        maxTrackedBranches: record.max_tracked_branches,
        ...boundValues(record),
      },
      requested: { ...change },
      facts: recordFacts(record),
      objects: [{ objectId: record.id, ownerIds: await recordOwnerIdsOf(q, record) }],
      subject: `${REPOSITORY_UPDATE_TARGET} of ${record.display_name}`,
    };
  }
  if (targetType === REPOSITORY_ATTACH_TARGET) {
    let target: AttachTarget;
    try {
      target = parseAttachTarget(change);
    } catch (e) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', (e as Error).message, 'requester', '3.4', 'the attach spec is {group} or {project}');
    }
    // The target, read by the filer as its own family reads it: an unreadable Project or Group answers as an absent one.
    const readable = target.type === 'project'
      ? (await authorizationRepository.authorizedIds(ctx.filer, 'project', [target.id], 'read')).has(target.id)
      : authorizationService.authorizeRoute(ctx.filer, requiredScopeFor('GET', `/groups/${target.id}`)).allowed;
    if (!readable) {
      throw refuse(404, 'TARGET_NOT_FOUND', `the ${target.type === 'group' ? 'Group' : 'Project'} resolves to no object`, 'target', '3.4',
        'the attach target is a Group or Project the filer reads');
    }
    const problem = await knowledgeRepositoryService.attachProblem(q, record, target);
    if (problem) throw asRepositoryRefusal(problem, 'requester', '3.4');
    const targetOwner = await targetOwnerIdOf(q, target);
    return {
      targetId: record.id,
      before: { attached: false, ...boundValues(record) },
      requested: { [target.type]: target.id },
      facts: { ...recordFacts(record), target: { type: target.type, id: target.id } },
      // The owner value the hub's scoped arm reads: the registrant and the target's owner (a person, or a Group whose live owners see it).
      objects: [{ objectId: attachObjectId(record.id, target), ownerIds: [...new Set([...(await recordOwnerIdsOf(q, record)), ...(targetOwner ? [lower(String(targetOwner))] : [])])] }],
      subject: `${REPOSITORY_ATTACH_TARGET} of ${record.display_name} to a ${target.type === 'group' ? 'Group' : 'Project'}`,
    };
  }
  onlyKeys(change, targetType, []);
  if (targetType === REPOSITORY_UNREGISTER_TARGET) {
    if (record.state === 'unregistered') {
      throw refuse(409, 'REPOSITORY_UNREGISTERED', 'this knowledge repository is already unregistered', 'target', '9.1', 'an unregistered record is terminal');
    }
    return {
      targetId: record.id, before: { state: record.state, ...boundValues(record) }, requested: { state: 'unregistered' },
      facts: recordFacts(record), objects: [{ objectId: record.id, ownerIds: await recordOwnerIdsOf(q, record) }],
      subject: `${REPOSITORY_UNREGISTER_TARGET} of ${record.display_name}`,
    };
  }
  // erase (section 9.2): the registrant or an administrator files, for an unregistered record only.
  const administrator = ctx.tier !== 'user' || scopesSatisfy(ctx.filer.scopes, 'knowledge-repositories:admin');
  if (!administrator && lower(record.registrant) !== lower(ctx.accountId)) {
    throw refuse(403, 'REQUEST_STANDING_NONE', 'only the registrant or an administrator files the erasure of a repository map', 'requester', '9.2',
      'the registrant or an administrator files an erasure request');
  }
  if (record.state !== 'unregistered') {
    throw refuse(409, 'REPOSITORY_NOT_UNREGISTERED', 'unregister the repository first: its map is erased only once it is unregistered', 'target', '9.2',
      'erasure is filed for an unregistered record only');
  }
  return {
    targetId: record.id, before: { state: record.state, erased: false, serviceId: record.service_id }, requested: { erase: true },
    facts: recordFacts(record), objects: [{ objectId: record.id, ownerIds: [] }],
    subject: `${REPOSITORY_ERASE_TARGET} of ${record.display_name}`,
  };
}

async function recordOf(q: Queryable, targetId: string | null, lock = false): Promise<RepositoryRow | null> {
  if (!targetId || !UUID.test(targetId)) return null;
  return ((await q.query(`SELECT * FROM knowledge_repositories WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [targetId])).rows[0] as RepositoryRow | undefined) ?? null;
}

function targetOf(spec: Record<string, any>): AttachTarget | null {
  if (typeof spec?.group === 'string') return { type: 'group', id: lower(spec.group) };
  if (typeof spec?.project === 'string') return { type: 'project', id: lower(spec.project) };
  return null;
}

/** The two authorities an Account holds over one attach (administrators hold both). */
async function authoritiesOf(q: Queryable, account: { id: string | null; administrator: boolean }, record: RepositoryRow, target: AttachTarget):
  Promise<{ record: boolean; target: boolean; viaGroupOwner: boolean }> {
  if (!account.id) return { record: false, target: false, viaGroupOwner: false };
  if (account.administrator) return { record: true, target: true, viaGroupOwner: false };
  const holdsTarget = await accountHoldsTargetAuthority(q, account.id, target);
  // CodeMap v2 RM-1b (section 4.2): (R) is the owner, the registrant, a live owner of an attached Group or a 197 admin/manager on the Project.
  return { record: await accountHoldsRecordAuthority(q, account.id, record), target: holdsTarget, viaGroupOwner: holdsTarget && target.type === 'group' };
}

/** The authorities an Account holds over one DETACH (W142, owner ruling E995): no Steward-of-another-attached-Group arm. */
async function detachAuthoritiesOf(q: Queryable, account: { id: string | null; administrator: boolean }, record: RepositoryRow, target: AttachTarget):
  Promise<{ record: boolean; target: boolean; viaGroupOwner: boolean }> {
  if (!account.id) return { record: false, target: false, viaGroupOwner: false };
  if (account.administrator) return { record: true, target: true, viaGroupOwner: false };
  const holdsTarget = await accountHoldsTargetAuthority(q, account.id, target);
  return { record: await accountHoldsDetachRecordAuthority(q, account.id, record), target: holdsTarget, viaGroupOwner: holdsTarget && target.type === 'group' };
}

/**
 * THE REQUESTER'S AUTHORITIES over one attach, read from the REQUESTING
 * principal's own standing, never from its Account's role alone (design
 * section 3.4; section 5.2 rule 3: `*:admin` never reaches the Agent layer):
 *   - (R) the registrant identity (the registrant is the Account a Connector
 *     or Agent registers for, design section 3.1, so the registrant's own
 *     Connectors and Agents hold it), or `knowledge-repositories:admin`
 *     EFFECTIVE on the presenter: for a login-session filing, the Account's
 *     administrator role; for a bearer filing, the requesting credential itself
 *     carries `knowledge-repositories:admin` (or root) AND its Account is an
 *     administrator (own and parent);
 *   - (T) only for a login-session filing (the Account itself): a Project's
 *     owner or a live Group owner row, or an administrator. A Connector or
 *     Agent is never credited with its Account's ownership of the target (the
 *     narrow reading: design section 3.4 names the target's "owner or admin",
 *     and section 3.2 says MCP never mutates an attachment, so the bearer
 *     plane only ever asks).
 */
async function requesterAuthorities(q: Queryable, approval: any, record: RepositoryRow, target: AttachTarget):
  Promise<{ record: boolean; target: boolean }> {
  const requesterId = String(approval.requester_principal_id);
  const account = await accountFacts(q, await chainRoot(q, requesterId));
  if (!account.id) return { record: false, target: false };
  // A Connector or Agent holds (R) by the record's own identities (the registrant, CodeMap v2: the owner) only.
  const registrant = lower(record.registrant) === account.id
    || (record.owner_principal_id ? lower(String(record.owner_principal_id)) === account.id : false);
  const sessionFiling = !approval.requesting_credential_id && Boolean(approval.session_evidence) && lower(requesterId) === account.id;
  if (sessionFiling) {
    if (account.administrator) return { record: true, target: true };
    return { record: await accountHoldsRecordAuthority(q, account.id, record), target: await accountHoldsTargetAuthority(q, account.id, target) };
  }
  let adminScope = false;
  if (approval.requesting_credential_id) {
    const credential = (await q.query(
      `SELECT scopes, narrowed_scopes, metadata FROM principal_credentials WHERE id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [approval.requesting_credential_id])).rows[0];
    if (credential) {
      const chain = await delegationService.resolveChain(requesterId, q);
      const accountRole = chain.links[chain.links.length - 1]?.role ?? null;
      const scopes = delegationService.scopesInForce(chain, credential, accountRole).scopes;
      adminScope = scopes.includes('knowledge-repositories:admin') || scopes.includes('root');
    }
  }
  return { record: registrant || (adminScope && account.administrator), target: false };
}

/**
 * WHO DECIDES a repository change (sections 3.4 and 9.1), the decide's and the
 * hub's one copy: root or an administrator login session decides every one;
 * for an attach, an Account holding the authority the requester lacks (both,
 * when the requester holds neither); for an unregister, the registrant.
 * Erase is root's or an administrator's only (the generic arm). Null when
 * this is not a repository target.
 */
export async function repositoryDeciderArm(q: Queryable, viewer: { principalId: string; isRoot: boolean; administratorOk: boolean },
  row: { id: string; target_type: string }, rule: string):
  Promise<{ standing: Standing | null; refusal: { status: number; code: string; message: string; rule: string } | null } | null> {
  if (
    row.target_type !== REPOSITORY_ATTACH_TARGET
    && row.target_type !== REPOSITORY_UNREGISTER_TARGET
    && row.target_type !== REPOSITORY_REGISTER_TARGET
    && row.target_type !== REPOSITORY_UPDATE_TARGET
    && row.target_type !== REPOSITORY_DETACH_TARGET
  ) return null;
  if (viewer.isRoot) return { standing: 'root', refusal: null };
  if (viewer.administratorOk) return { standing: 'administrator', refusal: null };
  const refused = (message: string) => ({ standing: null, refusal: { status: 403, code: 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR', message, rule } });
  const approval = (await q.query(
    'SELECT target_id, change_spec, requester_principal_id, requesting_credential_id, session_evidence FROM approvals WHERE id = $1', [row.id])).rows[0];
  const decider = await accountFacts(q, (await q.query(
    `SELECT id FROM principals WHERE id = $1 AND kind = 'human' AND parent_principal_id IS NULL AND NOT legacy_identity`, [viewer.principalId])).rows[0]?.id ?? null);
  if (row.target_type === REPOSITORY_REGISTER_TARGET) {
    // Design 3.7 / section 8.3: root or an administrator decides a register; the
    // registering Account's own (non-administrator) session never does.
    void decider;
    return refused('a knowledge.repository_register change is decided by root or an administrator login session');
  }
  const record = await recordOf(q, approval?.target_id ? String(approval.target_id) : null);
  if (!record) return refused('this change names no repository record');
  if (row.target_type === REPOSITORY_UNREGISTER_TARGET) {
    return await accountHoldsRecordAuthority(q, decider.id, record) ? { standing: 'owner', refusal: null }
      : refused("a knowledge.repository_unregister change is decided by root, an administrator or the repository's owner, registrant or record authority");
  }
  if (row.target_type === REPOSITORY_UPDATE_TARGET) {
    return await accountHoldsRecordAuthority(q, decider.id, record) ? { standing: 'owner', refusal: null }
      : refused("a knowledge.repository_update change is decided by root, an administrator or the repository's owner, registrant or record authority");
  }
  const spec = typeof approval.change_spec === 'string' ? JSON.parse(approval.change_spec) : (approval.change_spec ?? {});
  const target = targetOf(spec.approved ?? spec.requested ?? {});
  if (!target) return refused('this change names no attach target');
  if (row.target_type === REPOSITORY_DETACH_TARGET) {
    // W142 (owner ruling E995): a Steward of another attached Group does not decide this detach.
    const mineDetach = await detachAuthoritiesOf(q, decider, record, target);
    if (!mineDetach.record && !mineDetach.target) {
      return refused("a knowledge.repository_detach change is decided by root, an administrator, the repository's owner or registrant, a Project admin or manager, or the owner of the Group or Project");
    }
    return { standing: mineDetach.viaGroupOwner && !mineDetach.record ? 'group-owner' : 'owner', refusal: null };
  }
  const has = await requesterAuthorities(q, approval, record, target);
  const mine = await authoritiesOf(q, decider, record, target);
  const needRecord = !has.record;
  const needTarget = !has.target;
  if ((needRecord && !mine.record) || (needTarget && !mine.target) || (!mine.record && !mine.target)) {
    return refused('you do not hold the authority this attach still needs: the repository\'s registrant decides for the record, the owner of the Group or Project for the target');
  }
  return { standing: mine.viaGroupOwner && !mine.record ? 'group-owner' : 'owner', refusal: null };
}

/**
 * Whether the self-decision case (a) — the decider is the requester's own
 * Account — is lifted for a repository change (section 3.4: "Nobody decides
 * a request they filed unless they hold both authorities"; an unregister by
 * its own registrant). Erase is never lifted here: an administrator's own
 * erasure request is lifted by the generic stored-session rule only.
 */
export async function repositorySelfDecisionLifted(q: Queryable, targetType: string, targetId: string | null,
  approved: Record<string, any>, deciderId: string): Promise<boolean> {
  if (
    targetType !== REPOSITORY_ATTACH_TARGET
    && targetType !== REPOSITORY_UNREGISTER_TARGET
    && targetType !== REPOSITORY_REGISTER_TARGET
    && targetType !== REPOSITORY_UPDATE_TARGET
    && targetType !== REPOSITORY_DETACH_TARGET
  ) return false;
  // A register is decided by root or an administrator only; its case (a) is
  // lifted by the generic stored-session rule (E625-E628), never here.
  if (targetType === REPOSITORY_REGISTER_TARGET) return false;
  const record = await recordOf(q, targetId);
  if (!record) return false;
  const decider = await accountFacts(q, deciderId);
  if (targetType === REPOSITORY_UNREGISTER_TARGET) return accountHoldsRecordAuthority(q, decider.id, record);
  if (targetType === REPOSITORY_UPDATE_TARGET) return accountHoldsRecordAuthority(q, decider.id, record);
  const target = targetOf(approved);
  if (!target) return false;
  // W142 (owner ruling E995): a detach reads its own authorities (no Steward-of-another-attached-Group arm).
  // Reachable in principle if a filer holds detach record authority at filing (e.g. a 197 manager on project_id)
  // and loses it before self-deciding while still stewarding an attached Group; reverting detachAuthoritiesOf
  // to authoritiesOf shifts 403 SELF_DECISION_REFUSED to 403 APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR at
  // repositoryDeciderArm (never widening to 200).
  if (targetType === REPOSITORY_DETACH_TARGET) {
    const d = await detachAuthoritiesOf(q, decider, record, target);
    return d.record || d.target;
  }
  const mine = await authoritiesOf(q, decider, record, target);
  return mine.record && mine.target;
}

/** THE STALE RE-CHECK at decide (sections 3.4-3.5, 9.1): the reason, or null. */
export async function repositoryStaleReason(q: Queryable, targetType: string, targetId: string | null, spec: Record<string, any>): Promise<string | null> {
  if (targetType === REPOSITORY_REGISTER_TARGET) {
    const serviceId = targetId ?? spec.requested?.serviceId;
    if (!serviceId || !UUID.test(String(serviceId))) return 'the knowledge Service no longer exists';
    const svc = (await q.query(
      'SELECT 1 FROM services WHERE id = $1 AND knowledge_query_endpoint IS NOT NULL AND retired_at IS NULL',
      [lower(String(serviceId))])).rows[0];
    return svc ? null : 'the knowledge Service no longer exists or is retired';
  }
  const record = await recordOf(q, targetId, true);
  if (!record) return 'the repository record no longer exists';
  const before = spec.before ?? {};
  if (targetType === REPOSITORY_ERASE_TARGET) return record.state === 'unregistered' ? null : 'the repository is not unregistered';
  if (record.state === 'unregistered') return 'the repository was unregistered';
  if (record.url !== before.url || (record.branch ?? null) !== (before.branch ?? null) || (record.credential_ref ?? null) !== (before.credentialRef ?? null)) {
    return 'its url, branch or credential changed';
  }
  if (targetType === REPOSITORY_UNREGISTER_TARGET) return null;
  if (targetType === REPOSITORY_UPDATE_TARGET) {
    if (
      (before.displayName !== undefined && record.display_name !== before.displayName)
      || (before.intervalHours !== undefined && record.interval_hours !== before.intervalHours)
      || (before.quietWindow !== undefined && (record.quiet_window ?? null) !== (before.quietWindow ?? null))
      || (before.enabled !== undefined && record.enabled !== before.enabled)
      // CodeMap v2 RM-1b: the branch policy the request was filed against.
      || (before.branchMode !== undefined && record.branch_mode !== before.branchMode)
      || (before.extraBranches !== undefined && JSON.stringify(record.extra_branches ?? []) !== JSON.stringify(before.extraBranches))
      || (before.releaseGlobs !== undefined && JSON.stringify(record.release_globs ?? []) !== JSON.stringify(before.releaseGlobs))
      || (before.maxTrackedBranches !== undefined && record.max_tracked_branches !== before.maxTrackedBranches)
    ) {
      return 'the repository record changed';
    }
    return null;
  }
  if (targetType === REPOSITORY_DETACH_TARGET) {
    const attachmentId = before.attachmentId ?? spec.requested?.attachmentId;
    if (!attachmentId || !UUID.test(String(attachmentId))) return 'the attachment was already detached';
    const att = (await q.query(
      'SELECT 1 FROM knowledge_repository_attachments WHERE id = $1 AND repository_id = $2 FOR UPDATE',
      [lower(String(attachmentId)), record.id])).rows[0];
    return att ? null : 'the attachment was already detached';
  }
  const target = targetOf(spec.requested ?? {});
  if (!target) return 'the attach names no target';
  const problem = await knowledgeRepositoryService.attachProblem(q, record, target);
  return problem ? `${problem.message} (${problem.code})` : null;
}

/** THE APPLY, in the decide transaction, as the decider, with the decision's step-up as its evidence. */
/**
 * THE DECIDER AS THE REPOSITORY PLANE READS A CALLER (section 8.3): its own
 * login session's authorization and scopes, never a synthetic root actor, so
 * every read check (the knowledge Service), scope check (`:write`, `:admin`)
 * and record authority the direct door runs is run on the decider itself.
 * `accountId` is the Account the act is measured against: the registrant for
 * a register, the decider's own Account otherwise (as the direct door).
 */
function deciderRepositoryActor(input: {
  deciderPrincipalId: string; deciderScopes?: string[]; deciderRequest?: { authorization?: AuthorizationActor | null } | null;
  deciderStanding?: string | null; actor: AuditActor;
}, accountId: string): RepositoryActor {
  const authorization = input.deciderRequest?.authorization;
  if (!authorization?.authenticated || lower(String(authorization.principalId ?? '')) !== lower(input.deciderPrincipalId)) {
    throw new KnowledgeRepositoryError(403, 'APPROVAL_DECIDE_REQUIRES_ADMINISTRATOR',
      "the deciding session's own authorization is required: an approval never applies what its decider could not do directly");
  }
  return {
    principalId: lower(input.deciderPrincipalId),
    accountId,
    scopes: input.deciderScopes ?? [],
    loginSession: true,
    administratorSession: input.deciderStanding === 'root' || input.deciderStanding === 'administrator',
    authorization,
    audit: input.actor,
  };
}

export async function applyRepositoryTarget(client: Queryable, input: {
  targetType: string; targetId: string | null; approved: Record<string, any>; deciderPrincipalId: string;
  actor: AuditActor; evidence: { tokenId: string; method: string; approvalId: string };
  deciderScopes?: string[]; deciderRequest?: { authorization?: AuthorizationActor | null; assertionIssuer?: string } | null; deciderStanding?: string | null;
  erasureApplyContext?: import('./KnowledgeErasureApplyContext').KnowledgeErasureApplyContext;
}): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown>; signedOrder?: string }> {
  try {
    const evidence = { stepUp: { tokenId: input.evidence.tokenId, method: input.evidence.method }, approvalId: input.evidence.approvalId };
    if (input.targetType === REPOSITORY_REGISTER_TARGET) {
      const approvalRow = (await client.query('SELECT requester_principal_id FROM approvals WHERE id = $1', [input.evidence.approvalId])).rows[0];
      const registrantAccount = (approvalRow?.requester_principal_id
        ? await chainRoot(client, String(approvalRow.requester_principal_id))
        : null) ?? lower(input.deciderPrincipalId);
      // The direct door's own scope (knowledge-repositories:write) is checked on the decider by the decide's reach check.
      const deciderActor = deciderRepositoryActor(input, registrantAccount);
      const { row, view } = await knowledgeRepositoryService.writeRegister(client, deciderActor, input.approved, {
        approvalId: input.evidence.approvalId,
        evidence,
      });
      return {
        after: { exists: true, repositoryId: row.id, state: row.state, registrant: row.registrant },
        effect: { repositoryId: row.id, serviceId: row.service_id, repository: view },
      };
    }
    const record = await recordOf(client, input.targetId, true);
    if (!record) throw new KnowledgeRepositoryError(404, 'REPOSITORY_NOT_FOUND', 'No such knowledge repository');
    if (input.targetType === REPOSITORY_UPDATE_TARGET) {
      const deciderActor = deciderRepositoryActor(input, lower(input.deciderPrincipalId));
      const { updated, view } = await knowledgeRepositoryService.writeUpdate(client, deciderActor, record.id, input.approved, {
        approvalId: input.evidence.approvalId,
        evidence,
      });
      return {
        after: {
          displayName: updated.display_name,
          intervalHours: updated.interval_hours,
          quietWindow: updated.quiet_window,
          enabled: updated.enabled,
          url: updated.url,
          branch: updated.branch,
          credentialRef: updated.credential_ref,
          state: updated.state,
          branchMode: updated.branch_mode,
          extraBranches: updated.extra_branches,
          releaseGlobs: updated.release_globs,
          maxTrackedBranches: updated.max_tracked_branches,
        },
        effect: { repositoryId: record.id, serviceId: record.service_id, repository: view },
      };
    }
    if (input.targetType === REPOSITORY_DETACH_TARGET) {
      const deciderActor = deciderRepositoryActor(input, lower(input.deciderPrincipalId));
      const result = await knowledgeRepositoryService.writeDetach(client, deciderActor, record.id, input.approved.attachmentId, {
        approvalId: input.evidence.approvalId,
        evidence,
      });
      return {
        after: { attached: false, remaining: result.remaining },
        effect: { repositoryId: record.id, serviceId: record.service_id, detached: result.detached, remaining: result.remaining },
      };
    }
    if (input.targetType === REPOSITORY_ATTACH_TARGET) {
      const target = targetOf(input.approved);
      if (!target) throw new KnowledgeRepositoryError(422, 'REPOSITORY_TARGET_INVALID', 'An attachment names exactly one Group or one Project');
      const problem = await knowledgeRepositoryService.attachProblem(client, record, target);
      if (problem) throw problem;
      const attachment = await knowledgeRepositoryService.writeAttachment(client, record, target, {
        attachedBy: input.deciderPrincipalId, approvalId: input.evidence.approvalId, actor: input.actor, direct: false, evidence,
      });
      return {
        after: { attached: true },
        effect: { repositoryId: record.id, serviceId: record.service_id, attachmentId: attachment.id, targetType: target.type, targetId: target.id },
      };
    }
    if (input.targetType === REPOSITORY_UNREGISTER_TARGET) {
      if (record.state === 'unregistered') throw new KnowledgeRepositoryError(409, 'REPOSITORY_UNREGISTERED', 'This knowledge repository is already unregistered');
      const { detached } = await knowledgeRepositoryService.writeUnregister(client, record, { actor: input.actor, approvalId: input.evidence.approvalId, evidence });
      return { after: { state: 'unregistered' }, effect: { repositoryId: record.id, serviceId: record.service_id, detached } };
    }
    if (record.state !== 'unregistered') throw new KnowledgeRepositoryError(409, 'REPOSITORY_NOT_UNREGISTERED', 'The repository is not unregistered');
    // Section 9.2 + RM-4 Q4=A, as note erase does it (KnowledgeNoteEraseChangeTargets.applyNoteEraseTarget): the
    // order is signed for the deployment issuer the decide route derived, refused when that issuer or the keyset
    // is missing (never an unsigned order), and recorded by its own audit row. The returned effect carries the
    // order's ids and NOT the token: the shared decide path writes the token into
    // applied_effect.order.signedOrder only after its ledger is built, so no event or audit row carries it.
    const issuer = input.deciderRequest?.assertionIssuer;
    if (typeof issuer !== 'string' || issuer.length === 0) {
      throw refuse(503, 'KNOWLEDGE_ASSERTION_ISSUER_MISSING', 'the deciding session carries no assertion issuer, so no order can be signed; nothing was written',
        'decider', '9.2', 'the order carries the deployment issuer');
    }
    const cryptoMod = await import('crypto');
    const { signKnowledgeErasureOrder, KnowledgeAssertionError } = await import('./KnowledgeAssertionSigner');
    const refSha256 = cryptoMod.createHash('sha256').update(`repo:${record.id}`).digest('hex');
    let signed;
    try {
      signed = await signKnowledgeErasureOrder({
        applyContext: input.erasureApplyContext as import('./KnowledgeErasureApplyContext').KnowledgeErasureApplyContext,
        issuer, sourceId: record.service_id, refSha256,
      });
    } catch (e) {
      if (e instanceof KnowledgeAssertionError) {
        const keyset = e.code === 'KNOWLEDGE_ASSERTION_KEYSET_MISSING' || e.code === 'KNOWLEDGE_ASSERTION_KEYSET_INVALID';
        const kid = e.code === 'ERASURE_ORDER_KID_INVALID';
        throw refuse(keyset || kid ? 503 : 500, e.code, kid
          ? 'the active knowledge assertion key id is not 1-64 characters of letters, digits, dot, underscore or hyphen, so no erasure order can be signed; nothing was written'
          : keyset
            ? 'the knowledge assertion keyset is not configured, so no erasure order can be signed; nothing was written'
            : `the erasure order could not be signed (${e.code}); nothing was written`, 'decider', '9.2', 'there is never an unsigned order');
      }
      throw e;
    }
    const order = {
      requestId: input.evidence.approvalId, sourceId: record.service_id, repositoryId: record.id, refSha256,
      kid: signed.kid, jti: signed.jti, iat: signed.claims.iat, exp: signed.claims.exp,
    };
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.eraseOrder, actor: input.actor, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: record.id,
      metadata: {
        approvalId: input.evidence.approvalId, sourceId: record.service_id, repositoryId: record.id, refSha256,
        kid: signed.kid, jti: signed.jti, exp: signed.claims.exp,
        stepUp: { tokenId: input.evidence.tokenId, method: input.evidence.method },
      },
    }, client as any);
    return { after: { erased: false, ordered: true }, effect: { order }, signedOrder: signed.token };
  } catch (e) {
    throw asRepositoryRefusal(e, 'decider', '3.4');
  }
}

/** The audit row of a filed attach request (section 3.2: knowledge.repository.attach.request), in the filing transaction. */
export async function auditAttachRequest(client: Queryable, input: { approvalId: string; targetId: string | null; requested: Record<string, unknown>; actor: AuditActor }): Promise<void> {
  const target = targetOf(input.requested);
  await auditService.record({
    action: KNOWLEDGE_REPOSITORY_AUDIT.attachRequest, actor: input.actor, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: input.targetId,
    metadata: { approvalId: input.approvalId, targetType: target?.type ?? null, targetId: target?.id ?? null },
  }, client as any);
}

/** The audit row of a denied attach request (knowledge.repository.attach.decide, decision deny), in the decide transaction. */
export async function auditAttachDenied(client: Queryable, input: { approvalId: string; targetId: string | null; requested: Record<string, unknown>; actor: AuditActor; reason: string | null }): Promise<void> {
  const target = targetOf(input.requested);
  await auditService.record({
    action: KNOWLEDGE_REPOSITORY_AUDIT.attachDecide, actor: input.actor, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: input.targetId,
    metadata: { decision: 'deny', direct: false, approvalId: input.approvalId, targetType: target?.type ?? null, targetId: target?.id ?? null, reason: input.reason },
  }, client as any);
}

