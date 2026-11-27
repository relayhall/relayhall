/**
 * GroupChangeTargets.ts — the Group-plane targets of the universal change
 * request (design ratified by owner ruling E325, section 3, sections 4.1, 5.1,
 * 5.2, 5.4, 7.4 and 12 Q3, Q13, Q14, Q26; train T3 slice S7). ChangeRequestService
 * calls this at filing, at the stale re-check and at apply; this module owns
 * the shapes and nothing else.
 *
 *   group.member            targetId the Group; {action: add, accountPrincipalId, expiresAt?}
 *                           or {action: remove, accountPrincipalId}. Local rows only: a
 *                           directory row is refused at filing (DIRECTORY_MEMBERSHIP_MANAGED,
 *                           Q13 (a)); a local row on a directory-bound Group is the audited
 *                           exception the directory never removes. Filed by root, an
 *                           administrator or a live owner or manager of the Group; decided
 *                           by a root session only.
 *   group.steward           targetId the Group; {action: appoint, accountPrincipalId, role,
 *                           expiresAt?} or {action: remove, accountPrincipalId} (a manager
 *                           row: an owner row is never removed through a request). An owner
 *                           row is filed by root or an administrator and decided by a root
 *                           session only; a manager row is also filed and decided by a live
 *                           owner of the Group, through gate (iii)'s own predicate.
 *   group.lifecycle         {action: create, name, description?} (targetId omitted or
 *                           `group-name:<name>`), {action: rename, name} or {action: delete}
 *                           on a Group. A live Group owner files rename only; create and
 *                           delete are filed by root or an administrator. Decided by a root
 *                           session only. Bind and unbind are OUT (no field carries them).
 *   group.ownership_status  targetId the Group; {enabled}. Filed by root, an administrator
 *                           or a live owner of the Group; decided by a root session only.
 *   profile.assignment      targetId the profile, the grantee the Account or Group;
 *                           {action: assign, expiresAt?} or {action: unassign}. Filed by
 *                           root or an administrator; decided by a root session only.
 *
 * LIFETIME (section 7.4): an added row is a standing row with an expiry (default
 * 14 days, at most 90), narrowed to a shorter one at decide and removed by the
 * revert sweep; a removal, a lifecycle act and a status change stand until a
 * later request or the direct act reverses them.
 *
 * Apply runs the executor of the direct act on the decide transaction with the
 * decider as the acting principal, its existing audit row carrying the
 * decision's ledger; the decision's one step-up is the evidence where the direct
 * act takes a step-up (section 5.3).
 */
import type { PoolClient } from 'pg';

import { accessProfileService } from './AccessProfileService';
import { ApprovalError, type ApprovalRefusal } from './ApprovalService';
import type { AuditActor } from './AuditService';
import { canonicalGroupId, groupService, GroupError, validateGroupDescription, validateGroupName } from './GroupService';
import { groupStewardService, stewardIneligibility } from './GroupStewardService';
import { principalService } from './PrincipalService';
import type { DecisionEvidence } from '../utils/decisionEvidence';
import type { GroupStewardRole } from '../utils/liveStewardCondition';
import type { ChangeTargetType } from '../utils/changeTargets';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type Subject = ApprovalRefusal['subject'];

/** The Group the standing reads and the live roles that admit an ordinary user (section 4.1 row 3); no role means root's or an administrator's. */
export interface GroupAct {
  groupId: string | null;
  roles: GroupStewardRole[];
}

export interface GroupFilingContext {
  grantee: { type: 'principal' | 'group'; id: string } | null;
  /** The directory read of the filer (section 4.2). */
  groupReadable: (groupId: string) => boolean;
  profileReadable: (profileId: string) => boolean;
  principalReadable: (principalId: string) => Promise<boolean>;
  /** requestStanding, with the Group act: runs before any content check. */
  standing: (groupAct: GroupAct) => Promise<unknown>;
  requestedExpiry: (raw: unknown) => string;
}

export interface GroupFiling {
  targetId: string;
  before: Record<string, unknown>;
  requested: Record<string, unknown>;
  objects: Array<{ objectId: string; ownerIds: string[] }>;
  scope: { projectIds: string[]; reportIds: string[]; groupIds: string[] };
  subject: string;
}

export interface GroupApplyInput {
  targetType: ChangeTargetType;
  targetId: string;
  approved: Record<string, any>;
  grantee: { type: 'principal' | 'group'; id: string } | null;
  deciderStanding: string;
  deciderPrincipalId: string;
  authMethod: string | undefined;
  evidence: DecisionEvidence;
  reason: string;
  ledger: Record<string, unknown>;
  actor: AuditActor;
}

export interface GroupApplied {
  after: Record<string, unknown>;
  effect: Record<string, unknown>;
  revertAt: string | null;
  afterCommit?: () => void;
}

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message, { rule, subject, clause: `change requests section ${section}`, kind: 'change', ...detail });
}

function onlyKeys(change: Record<string, unknown>, targetType: string, allowed: readonly string[]): void {
  const unknown = Object.keys(change).filter((key) => !allowed.includes(key)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${targetType} change carries ${allowed.join(', ')} only (got ${unknown.join(', ')})`,
      'requester', '3', `the ${targetType} spec is {${allowed.join(', ')}}`, { fields: unknown });
  }
}

function actionOf(change: Record<string, unknown>, targetType: string, allowed: readonly string[]): string {
  if (typeof change.action !== 'string' || !allowed.includes(change.action)) {
    throw refuse(422, 'ACTION_REQUIRED', `a ${targetType} change names its action: ${allowed.join(' or ')}`, 'requester', '3',
      `the ${targetType} spec names one action`);
  }
  return change.action;
}

const notFound = (what: string): ApprovalError => refuse(404, 'TARGET_NOT_FOUND', `the ${what} resolves to nothing within your standing`, 'target', '4.2',
  'the target exists and the filer reads it');

/** One Group as a filing and the stale check read it (an absent Group and one the filer cannot read answer alike). */
async function readGroup(q: Queryable, raw: unknown, readable: ((id: string) => boolean) | null, lock = false): Promise<Record<string, any>> {
  const id = typeof raw === 'string' && UUID_PATTERN.test(raw) ? raw.toLowerCase() : null;
  const row = id ? (await q.query(
    `SELECT gr.id::text AS id, gr.name, gr.identity_provider_id, gr.external_group_ref, gp.status
       FROM groups gr JOIN principals gp ON gp.id = gr.id AND gp.kind = 'group' AND gp.status <> 'terminated'
      WHERE gr.id = $1${lock ? ' FOR UPDATE OF gr, gp' : ''}`, [id])).rows[0] : null;
  if (!row || (readable && !readable(String(row.id)))) throw notFound('Group');
  return row;
}

const directoryBound = (group: Record<string, any>): boolean => Boolean(group.identity_provider_id || group.external_group_ref);

async function memberSource(q: Queryable, groupId: string, accountId: string): Promise<string | null> {
  const row = (await q.query('SELECT source FROM group_members WHERE group_id = $1 AND account_principal_id = $2', [groupId, accountId])).rows[0];
  return row ? String(row.source) : null;
}

async function stewardRole(q: Queryable, groupId: string, accountId: string): Promise<GroupStewardRole | null> {
  const row = (await q.query('SELECT role FROM group_stewards WHERE group_id = $1 AND account_principal_id = $2', [groupId, accountId])).rows[0];
  return row ? row.role as GroupStewardRole : null;
}

async function readAccount(q: Queryable, raw: unknown, ctx: GroupFilingContext): Promise<Record<string, any>> {
  const id = typeof raw === 'string' && UUID_PATTERN.test(raw) ? raw.toLowerCase() : null;
  if (!id) throw refuse(422, 'ACCOUNT_REQUIRED', 'accountPrincipalId must be a principal id', 'requester', '3', 'the change names the Account by id');
  const row = (await q.query(
    'SELECT id::text AS id, handle, kind, role, status, parent_principal_id, legacy_identity FROM principals WHERE id = $1', [id])).rows[0];
  if (!row || !(await ctx.principalReadable(id))) throw notFound('Account');
  return row;
}

const groupObject = (group: Record<string, any>, objectId: string) => ({
  targetId: String(group.id),
  objects: [{ objectId, ownerIds: [String(group.id)] }],
  scope: { projectIds: [], reportIds: [], groupIds: [String(group.id)] },
});

async function resolveMember(q: Queryable, targetId: unknown, change: Record<string, unknown>, ctx: GroupFilingContext): Promise<GroupFiling> {
  const group = await readGroup(q, targetId, ctx.groupReadable);
  await ctx.standing({ groupId: String(group.id), roles: ['owner', 'manager'] });
  onlyKeys(change, 'group.member', ['action', 'accountPrincipalId', 'expiresAt']);
  const action = actionOf(change, 'group.member', ['add', 'remove']);
  const account = await readAccount(q, change.accountPrincipalId, ctx);
  const source = await memberSource(q, String(group.id), String(account.id));
  if (action === 'remove') {
    if (present(change.expiresAt)) {
      throw refuse(422, 'INVALID_LIFETIME', 'a removal carries no expiry', 'requester', '7.4', 'a removal stands until reversed');
    }
    if (source === null) throw refuse(404, 'MEMBER_NOT_FOUND', 'That Account is not a member of the group', 'target', '4.2', 'a removal names a member');
    if (source !== 'local') {
      throw refuse(409, 'DIRECTORY_MEMBERSHIP_MANAGED', 'a directory membership row is derived from directory carriage: it is never removed through a request',
        'target', '3', 'a directory row is refused at filing (section 12 Q13 (a))');
    }
  } else {
    if (account.kind === 'agent' || account.kind === 'group' || account.parent_principal_id) {
      throw refuse(422, 'MEMBER_NOT_ACCOUNT', 'group members are parentless Accounts', 'target', '3', 'a member is a parentless Account');
    }
    if (account.legacy_identity) throw refuse(409, 'LEGACY_FROZEN', 'a legacy identity is frozen out of Group membership (§10, T37)', 'target', '4.2', 'the target is non-legacy');
    if (account.status !== 'active') throw refuse(409, 'GRANTEE_DISABLED', `the Account is ${account.status}`, 'target', '4.2', 'a new member is an active Account');
    if (source !== null) throw refuse(409, 'ALREADY_HELD', `the Account is already a ${source} member of the group`, 'target', '4.2', 'a row already held is refused', { source });
  }
  return {
    ...groupObject(group, `group-member:${group.id}:${account.id}`),
    before: { groupName: String(group.name), directoryBound: directoryBound(group), memberSource: source },
    requested: {
      action, accountPrincipalId: String(account.id),
      ...(action === 'add' ? { source: 'local', expiresAt: ctx.requestedExpiry(change.expiresAt) } : {}),
    },
    subject: `group.member: ${action} ${account.handle} in ${group.name}`,
  };
}

async function resolveSteward(q: Queryable, targetId: unknown, change: Record<string, unknown>, ctx: GroupFilingContext): Promise<GroupFiling> {
  const group = await readGroup(q, targetId, ctx.groupReadable);
  // An owner row is root's or an administrator's to ask for (section 4.1 row 3: manager rows, owner only).
  await ctx.standing({ groupId: String(group.id), roles: change.role === 'owner' ? [] : ['owner'] });
  onlyKeys(change, 'group.steward', ['action', 'accountPrincipalId', 'role', 'expiresAt']);
  const action = actionOf(change, 'group.steward', ['appoint', 'remove']);
  const account = await readAccount(q, change.accountPrincipalId, ctx);
  const held = await stewardRole(q, String(group.id), String(account.id));
  if (action === 'remove') {
    if (present(change.role) || present(change.expiresAt)) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a removal names the Account only', 'requester', '3', 'the removal spec is {action, accountPrincipalId}');
    }
    if (held === null) throw refuse(404, 'STEWARD_NOT_FOUND', 'That Account holds no role in this group', 'target', '4.2', 'a removal names a role row');
    if (held === 'owner') {
      throw refuse(403, 'STEWARD_OWNER_ROW_ROOT_ONLY', 'an owner row is removed only by a root login session on its direct door, never through a request',
        'target', '3', 'group.steward removes a manager row');
    }
  } else {
    if (change.role !== 'owner' && change.role !== 'manager') {
      throw refuse(422, 'ROLE_REQUIRED', "role is 'owner' or 'manager'", 'requester', '3', 'the appointment names its role');
    }
    const ineligible = stewardIneligibility(account as never);
    if (ineligible) {
      throw refuse(422, 'STEWARD_INELIGIBLE', 'That Account cannot hold a Group role (LENSES-c C.1)', 'target', '3', 'the holder rules of a Group role', { reason: ineligible });
    }
    if (held !== null) throw refuse(409, 'ALREADY_HELD', `That Account already holds the ${held} role in this group`, 'target', '4.2', 'a row already held is refused', { role: held });
  }
  const role = action === 'appoint' ? String(change.role) : 'manager';
  return {
    ...groupObject(group, `group-steward:${group.id}:${account.id}`),
    before: { groupName: String(group.name), stewardRole: held },
    requested: {
      action, accountPrincipalId: String(account.id), role,
      ...(action === 'appoint' ? { expiresAt: ctx.requestedExpiry(change.expiresAt) } : {}),
    },
    subject: `group.steward: ${action} ${role} ${account.handle} in ${group.name}`,
  };
}

async function assertNameFree(q: Queryable, name: string, exceptGroupId: string | null): Promise<void> {
  const taken = (await q.query('SELECT id FROM groups WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2::uuid)', [name, exceptGroupId])).rows.length > 0;
  if (taken) throw refuse(409, 'GROUP_NAME_EXISTS', 'A group with that name already exists (names are case-insensitive)', 'target', '3', 'a Group name is free');
}

async function resolveLifecycle(q: Queryable, targetId: unknown, change: Record<string, unknown>, ctx: GroupFilingContext): Promise<GroupFiling> {
  const action = change.action;
  if (action === 'create' || (action === undefined && !present(targetId))) {
    await ctx.standing({ groupId: null, roles: [] });
    actionOf(change, 'group.lifecycle', ['create', 'rename', 'delete']);
    onlyKeys(change, 'group.lifecycle', ['action', 'name', 'description']);
    const name = validateGroupName(change.name);
    const description = validateGroupDescription(change.description);
    if (present(targetId) && targetId !== `group-name:${name}`) {
      throw refuse(422, 'INVALID_ACCESS_REQUEST', "targetId is omitted or 'group-name:<the requested name>'", 'requester', '2.1', 'the create target is the requested name');
    }
    await assertNameFree(q, name, null);
    return {
      targetId: `group-name:${name}`,
      objects: [{ objectId: `group-name:${name.toLowerCase()}`, ownerIds: [] }],
      scope: { projectIds: [], reportIds: [], groupIds: [] },
      before: { exists: false },
      requested: { action: 'create', name, description },
      subject: `group.lifecycle: create ${name}`,
    };
  }
  // Section 12 Q14 (a): a Group owner files the rename and the status of its own Group; delete stays above it.
  const group = await readGroup(q, targetId, ctx.groupReadable);
  await ctx.standing({ groupId: String(group.id), roles: action === 'delete' ? [] : ['owner'] });
  const verb = actionOf(change, 'group.lifecycle', ['create', 'rename', 'delete']);
  const object = groupObject(group, `group:${group.id}`);
  if (verb === 'delete') {
    onlyKeys(change, 'group.lifecycle', ['action']);
    return {
      ...object,
      before: { name: String(group.name) }, requested: { action: 'delete' },
      subject: `group.lifecycle: delete ${group.name}`,
    };
  }
  onlyKeys(change, 'group.lifecycle', ['action', 'name']);
  const name = validateGroupName(change.name);
  if (name === String(group.name)) throw refuse(409, 'ALREADY_HELD', 'the Group already has that name', 'target', '4.2', 'a value already held is refused');
  await assertNameFree(q, name, String(group.id));
  return {
    ...object,
    before: { name: String(group.name) }, requested: { action: 'rename', name },
    subject: `group.lifecycle: rename ${group.name} to ${name}`,
  };
}

async function resolveOwnershipStatus(q: Queryable, targetId: unknown, change: Record<string, unknown>, ctx: GroupFilingContext): Promise<GroupFiling> {
  const group = await readGroup(q, targetId, ctx.groupReadable);
  await ctx.standing({ groupId: String(group.id), roles: ['owner'] });
  onlyKeys(change, 'group.ownership_status', ['enabled']);
  if (typeof change.enabled !== 'boolean') {
    throw refuse(422, 'ENABLED_REQUIRED', 'enabled must be a boolean', 'requester', '3', 'the group.ownership_status spec is {enabled}');
  }
  const to = change.enabled ? 'active' : 'disabled';
  if (String(group.status) === to) {
    throw refuse(409, 'ALREADY_HELD', `the Group's ownership is already ${change.enabled ? 'enabled' : 'disabled'}`, 'target', '4.2', 'a status already held is refused');
  }
  return {
    ...groupObject(group, `group:${group.id}`),
    before: { groupName: String(group.name), status: String(group.status) }, requested: { enabled: change.enabled },
    subject: `group.ownership_status of ${group.name}: ${change.enabled ? 'enable' : 'disable'}`,
  };
}

const profileRow = async (q: Queryable, id: string): Promise<Record<string, any> | undefined> => (await q.query(
  'SELECT id::text AS id, name, published_version_id FROM access_profiles WHERE id = $1', [id])).rows[0];

const assignmentRow = async (q: Queryable, profileId: string, grantee: { type: string; id: string }): Promise<Record<string, any> | undefined> => (await q.query(
  'SELECT id::text AS id FROM access_profile_assignments WHERE profile_id = $1 AND assignee_type = $2 AND assignee_id = $3',
  [profileId, grantee.type, grantee.id])).rows[0];

async function resolveProfileAssignment(q: Queryable, targetId: unknown, change: Record<string, unknown>, ctx: GroupFilingContext): Promise<GroupFiling> {
  const id = typeof targetId === 'string' && UUID_PATTERN.test(targetId) ? targetId.toLowerCase() : null;
  const profile = id ? await profileRow(q, id) : null;
  if (!profile || !ctx.profileReadable(String(profile.id))) throw notFound('access profile');
  await ctx.standing({ groupId: null, roles: [] });
  onlyKeys(change, 'profile.assignment', ['action', 'expiresAt']);
  const action = actionOf(change, 'profile.assignment', ['assign', 'unassign']);
  const grantee = ctx.grantee as { type: 'principal' | 'group'; id: string };
  const assignment = await assignmentRow(q, String(profile.id), grantee);
  if (action === 'assign') {
    if (!profile.published_version_id) {
      throw refuse(409, 'PROFILE_UNPUBLISHED', 'An unpublished profile may not be assigned (it would carry empty authority)', 'target', '3', 'a published profile is assigned');
    }
    if (assignment) throw refuse(409, 'ALREADY_HELD', 'That assignee already holds this profile', 'grantee', '4.2', 'a row already held is refused');
  } else {
    if (present(change.expiresAt)) {
      throw refuse(422, 'INVALID_LIFETIME', 'an unassignment carries no expiry', 'requester', '7.4', 'a removal stands until reversed');
    }
    if (!assignment) throw refuse(404, 'ASSIGNMENT_NOT_FOUND', 'That assignee does not hold this profile', 'grantee', '4.2', 'an unassignment names a held row');
  }
  return {
    targetId: String(profile.id),
    objects: [{ objectId: `access-profile:${profile.id}`, ownerIds: [] }],
    scope: { projectIds: [], reportIds: [], groupIds: grantee.type === 'group' ? [grantee.id] : [] },
    before: {
      profileName: String(profile.name), publishedVersionId: profile.published_version_id ? String(profile.published_version_id) : null,
      assignmentId: assignment ? String(assignment.id) : null,
    },
    requested: { action, ...(action === 'assign' ? { expiresAt: ctx.requestedExpiry(change.expiresAt) } : {}) },
    subject: `profile.assignment: ${action} ${profile.name}`,
  };
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/** The reading of one Group-plane filing (section 3). Standing runs first, then the content, so the preview's content stop follows it. */
export function resolveGroupFiling(q: Queryable, targetType: ChangeTargetType, targetId: unknown, change: Record<string, unknown>,
  ctx: GroupFilingContext): Promise<GroupFiling> {
  switch (targetType) {
    case 'group.member': return resolveMember(q, targetId, change, ctx);
    case 'group.steward': return resolveSteward(q, targetId, change, ctx);
    case 'group.lifecycle': return resolveLifecycle(q, targetId, change, ctx);
    case 'group.ownership_status': return resolveOwnershipStatus(q, targetId, change, ctx);
    case 'profile.assignment': return resolveProfileAssignment(q, targetId, change, ctx);
    default: throw refuse(422, 'TARGET_NOT_AVAILABLE', `${targetType} is not a Group-plane target`, 'requester', '3', 'the Group-plane targets are named');
  }
}

/** What a change's before-state is compared with at decide (section 6), under the Group row's lock. */
export async function groupStaleReason(client: Queryable, row: { target_id: unknown; grantee_type?: unknown; grantee_principal_id?: unknown },
  targetType: string, spec: Record<string, any>): Promise<string | null> {
  const before = spec.before ?? {};
  const requested = spec.requested ?? {};
  const targetId = row.target_id ? String(row.target_id) : '';
  if (targetType === 'profile.assignment') {
    const profile = await profileRow(client, targetId);
    if (!profile) return 'the profile no longer exists';
    if ((profile.published_version_id ? String(profile.published_version_id) : null) !== (before.publishedVersionId ?? null)) return 'its published version changed';
    const assignment = await assignmentRow(client, targetId, { type: String(row.grantee_type), id: String(row.grantee_principal_id) });
    return (assignment ? String(assignment.id) : null) !== (before.assignmentId ?? null) ? "the assignee's assignment changed" : null;
  }
  if (targetType === 'group.lifecycle' && requested.action === 'create') {
    const taken = (await client.query('SELECT 1 FROM groups WHERE lower(name) = lower($1)', [requested.name])).rows.length > 0;
    return taken ? 'a Group with that name now exists' : null;
  }
  let group: Record<string, any>;
  try {
    group = await readGroup(client, targetId, null, true);
  } catch (e) {
    if (e instanceof ApprovalError) return 'the Group no longer exists';
    throw e;
  }
  if (targetType === 'group.member') {
    if (directoryBound(group) !== before.directoryBound) return 'its directory binding changed';
    return await memberSource(client, targetId, String(requested.accountPrincipalId)) !== (before.memberSource ?? null) ? "the Account's membership changed" : null;
  }
  if (targetType === 'group.steward') {
    return await stewardRole(client, targetId, String(requested.accountPrincipalId)) !== (before.stewardRole ?? null) ? "the Account's Group role changed" : null;
  }
  if (targetType === 'group.lifecycle') {
    return String(group.name) !== String(before.name) ? 'its name changed' : null;
  }
  if (targetType === 'group.ownership_status') {
    return String(group.status) !== String(before.status) ? 'its ownership status changed' : null;
  }
  return null;
}

/** The Group-plane apply, on the decide transaction, with the decider as the acting principal (section 7.1). */
export async function applyGroupTarget(client: PoolClient, input: GroupApplyInput): Promise<GroupApplied> {
  const { targetType, approved, actor, ledger, evidence, deciderPrincipalId } = input;
  const within = { transaction: client, ledger };
  const groupId = input.targetId;
  if (targetType === 'group.member') {
    const accountPrincipalId = String(approved.accountPrincipalId);
    if (approved.action === 'remove') {
      await groupService.removeMember(groupId, accountPrincipalId, actor, within);
      return { after: { memberSource: null }, effect: { groupId, accountPrincipalId, removed: true }, revertAt: null };
    }
    const member = await groupService.addMember(groupId, { accountPrincipalId, source: 'local' }, actor, within);
    const stamp = (await client.query('SELECT added_at::text AS stamp FROM group_members WHERE group_id = $1 AND account_principal_id = $2',
      [groupId, accountPrincipalId])).rows[0]?.stamp;
    return {
      after: { memberSource: member.source }, effect: { groupId, accountPrincipalId, addedAt: stamp ?? null },
      revertAt: String(approved.expiresAt),
    };
  }
  if (targetType === 'group.steward') {
    const accountPrincipalId = String(approved.accountPrincipalId);
    // Gate (iii): a Group owner acts through the owner's own predicate, its live row and an eligible appointee re-read here.
    const caller = { authMethod: input.authMethod, principalId: deciderPrincipalId, chainLength: 0 };
    if (approved.action === 'remove') {
      const removed = input.deciderStanding === 'group-owner'
        ? await groupStewardService.removeManagerAsOwner(groupId, accountPrincipalId, caller, '', actor, { ...within, evidence })
        : await groupStewardService.removeAsRoot(groupId, accountPrincipalId, actor, { ...within, standing: input.deciderStanding, managerOnly: true });
      return { after: { stewardRole: null }, effect: { groupId, accountPrincipalId, removedRole: removed.role }, revertAt: null };
    }
    const steward = input.deciderStanding === 'group-owner'
      ? (await groupStewardService.appointManagerAsOwner(groupId, { accountPrincipalId }, caller, '', actor, { ...within, evidence })).steward
      : await groupStewardService.appoint(groupId, { accountPrincipalId, role: approved.role }, actor, { ...within, standing: input.deciderStanding });
    const stamp = (await client.query('SELECT appointed_at::text AS stamp FROM group_stewards WHERE group_id = $1 AND account_principal_id = $2',
      [groupId, accountPrincipalId])).rows[0]?.stamp;
    return {
      after: { stewardRole: steward.role }, effect: { groupId, accountPrincipalId, role: steward.role, appointedAt: stamp ?? null, live: steward.live },
      revertAt: String(approved.expiresAt),
    };
  }
  if (targetType === 'group.lifecycle') {
    if (approved.action === 'create') {
      const group = await groupService.create({ name: approved.name, description: approved.description }, actor, within);
      return { after: { exists: true, groupId: group.id, name: group.name }, effect: { groupId: group.id, name: group.name }, revertAt: null };
    }
    if (approved.action === 'rename') {
      const group = await groupService.update(groupId, { name: approved.name }, actor, within);
      return {
        after: { name: group.name }, effect: { groupId, name: group.name }, revertAt: null,
        afterCommit: () => principalService.invalidatePrincipals([groupId]),
      };
    }
    const group = await groupService.remove(groupId, actor, within);
    return {
      after: { exists: false }, effect: { groupId, name: group.name, deleted: true }, revertAt: null,
      afterCommit: () => principalService.invalidatePrincipals([groupId]),
    };
  }
  if (targetType === 'group.ownership_status') {
    const changed = await groupService.setOwnershipStatus(canonicalGroupId(groupId), { enabled: approved.enabled === true, reason: input.reason.slice(0, 500) },
      actor, { token: '', principalId: deciderPrincipalId }, { ...within, evidence });
    return {
      after: { status: changed.to }, effect: { groupId, from: changed.from, to: changed.to }, revertAt: null,
      afterCommit: () => principalService.invalidatePrincipals([groupId]),
    };
  }
  if (targetType === 'profile.assignment') {
    const grantee = input.grantee as { type: 'principal' | 'group'; id: string };
    if (approved.action === 'unassign') {
      const assignment = await assignmentRow(client, groupId, grantee);
      if (!assignment) throw new GroupError(404, 'ASSIGNMENT_NOT_FOUND', 'That assignee does not hold this profile');
      await accessProfileService.unassign(groupId, String(assignment.id), actor, within);
      return { after: { assignmentId: null }, effect: { profileId: groupId, unassignedId: String(assignment.id) }, revertAt: null };
    }
    const assignment = await accessProfileService.assign(groupId, { assigneeType: grantee.type, assigneeId: grantee.id }, actor, within);
    return { after: { assignmentId: assignment.id }, effect: { profileId: groupId, assignmentId: assignment.id }, revertAt: String(approved.expiresAt) };
  }
  throw refuse(422, 'KIND_NOT_DECIDABLE', `a ${targetType} change is not decided here`, 'decider', '7.1', 'decide applies every built target by name');
}

/**
 * The date or terminal revert of one added Group-plane row (section 7.4; A13
 * 6(j): "removes only what its widening added and is still present"): the row
 * goes only while it is the very row this decision wrote, read by its stamp.
 */
export async function revertGroupRow(client: PoolClient, targetType: string, targetId: string, effect: Record<string, any>,
  ledger: Record<string, unknown>, actor: AuditActor): Promise<{ effect: Record<string, unknown>; afterCommit?: () => void }> {
  const within = { transaction: client, ledger };
  if (targetType === 'group.member') {
    const accountPrincipalId = String(effect.accountPrincipalId);
    const row = (await client.query(
      `SELECT source, added_at::text AS stamp FROM group_members WHERE group_id = $1 AND account_principal_id = $2 FOR UPDATE`,
      [targetId, accountPrincipalId])).rows[0];
    if (!row || row.source !== 'local' || row.stamp !== effect.addedAt) return { effect: { removed: false, outcome: 'changed-since', groupId: targetId, accountPrincipalId } };
    await groupService.removeMember(targetId, accountPrincipalId, actor, within);
    return { effect: { removed: true, outcome: 'removed', groupId: targetId, accountPrincipalId } };
  }
  if (targetType === 'group.steward') {
    const accountPrincipalId = String(effect.accountPrincipalId);
    const row = (await client.query(
      `SELECT role, appointed_at::text AS stamp FROM group_stewards WHERE group_id = $1 AND account_principal_id = $2 FOR UPDATE`,
      [targetId, accountPrincipalId])).rows[0];
    if (!row || row.role !== effect.role || row.stamp !== effect.appointedAt) return { effect: { removed: false, outcome: 'changed-since', groupId: targetId, accountPrincipalId } };
    await groupStewardService.removeAsRoot(targetId, accountPrincipalId, actor, { ...within, standing: 'system' });
    return { effect: { removed: true, outcome: 'removed', groupId: targetId, accountPrincipalId, role: row.role } };
  }
  if (targetType === 'profile.assignment') {
    const assignmentId = String(effect.assignmentId);
    const row = (await client.query('SELECT 1 FROM access_profile_assignments WHERE id = $1 AND profile_id = $2 FOR UPDATE', [assignmentId, targetId])).rows[0];
    if (!row) return { effect: { removed: false, outcome: 'changed-since', profileId: targetId, assignmentId } };
    await accessProfileService.unassign(targetId, assignmentId, actor, within);
    return { effect: { removed: true, outcome: 'removed', profileId: targetId, assignmentId } };
  }
  throw new Error(`a ${targetType} change is not reverted here`);
}
