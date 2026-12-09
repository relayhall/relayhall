/**
 * groupChangeTargets.test.ts — fast-tier unit tests for GroupChangeTargets.ts
 * (P-2237 / 9b761f09): pins the filing helpers/guards, every groupStaleReason
 * branch, applyGroupTarget executor paths + cache invalidation, and
 * revertGroupRow changed-since / error branches without requiring live PG.
 */
import type { PoolClient } from 'pg';

const mockGroupService = {
  removeMember: jest.fn(),
  addMember: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  remove: jest.fn(),
  setOwnershipStatus: jest.fn(),
};

const mockGroupStewardService = {
  removeManagerAsOwner: jest.fn(),
  removeAsRoot: jest.fn(),
  appointManagerAsOwner: jest.fn(),
  appoint: jest.fn(),
};

const mockAccessProfileService = {
  unassign: jest.fn(),
  assign: jest.fn(),
};

const mockPrincipalService = {
  invalidatePrincipals: jest.fn(),
};

jest.mock('../services/GroupService', () => {
  const actual = jest.requireActual('../services/GroupService');
  return { ...actual, groupService: mockGroupService };
});

jest.mock('../services/GroupStewardService', () => {
  const actual = jest.requireActual('../services/GroupStewardService');
  return { ...actual, groupStewardService: mockGroupStewardService };
});

jest.mock('../services/AccessProfileService', () => ({
  accessProfileService: mockAccessProfileService,
}));

jest.mock('../services/PrincipalService', () => ({
  principalService: mockPrincipalService,
}));

import { ApprovalError } from '../services/ApprovalService';
import {
  applyGroupTarget,
  groupStaleReason,
  resolveGroupFiling,
  revertGroupRow,
  type GroupAct,
  type GroupApplyInput,
  type GroupFilingContext,
} from '../services/GroupChangeTargets';
import { GroupError } from '../services/GroupService';

const GROUP_ID = '11111111-1111-4111-8111-111111111111';
const GROUP_ID_UPPER = GROUP_ID.toUpperCase();
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const PROFILE_ID = '33333333-3333-4333-8333-333333333333';
const VERSION_ID = '44444444-4444-4444-8444-444444444444';
const ASSIGN_ID = '55555555-5555-4555-8555-555555555555';
const DECIDER_ID = '66666666-6666-4666-8666-666666666666';
const EXPIRES_AT = '2026-12-23T00:00:00.000Z';

type QueryHandler = (text: string, params?: unknown[]) => { rows: any[] } | null | undefined;

function makeQueryable(handlers: QueryHandler[]) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    for (const handler of handlers) {
      const result = handler(text, params);
      if (result) return result;
    }
    return { rows: [] };
  });
  return { query, calls };
}

function makeCtx(overrides: Partial<GroupFilingContext> = {}): {
  ctx: GroupFilingContext;
  standingCalls: GroupAct[];
} {
  const standingCalls: GroupAct[] = [];
  const ctx: GroupFilingContext = {
    grantee: null,
    groupReadable: () => true,
    profileReadable: () => true,
    principalReadable: async () => true,
    standing: async (groupAct: GroupAct) => {
      standingCalls.push(groupAct);
    },
    requestedExpiry: (raw: unknown) => (typeof raw === 'string' && raw ? raw : EXPIRES_AT),
    ...overrides,
  };
  return { ctx, standingCalls };
}

function groupRow(overrides: Record<string, unknown> = {}) {
  return {
    id: GROUP_ID,
    name: 'Engineering',
    identity_provider_id: null,
    external_group_ref: null,
    status: 'active',
    ...overrides,
  };
}

function accountRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ACCOUNT_ID,
    handle: 'alice',
    kind: 'human',
    role: 'user',
    status: 'active',
    parent_principal_id: null,
    legacy_identity: false,
    ...overrides,
  };
}

async function expectApprovalError(promise: Promise<unknown>, status: number, code: string) {
  let caught: unknown;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ApprovalError);
  const err = caught as ApprovalError;
  expect(err.status).toBe(status);
  expect(err.code).toBe(code);
  return err;
}

function makeApplyInput(overrides: Partial<GroupApplyInput> = {}): GroupApplyInput {
  return {
    targetType: 'group.member',
    targetId: GROUP_ID,
    approved: { action: 'add', accountPrincipalId: ACCOUNT_ID, expiresAt: EXPIRES_AT },
    grantee: null,
    deciderStanding: 'root',
    deciderPrincipalId: DECIDER_ID,
    authMethod: 'session',
    evidence: { tokenId: 'tok-1', method: 'password', approvalId: 'app-1', deciderPrincipalId: DECIDER_ID },
    reason: 'Approved for operational handoff.',
    ledger: { approvalId: 'app-1', kind: 'change' },
    actor: { handle: 'root-admin', principalId: DECIDER_ID, authMethod: 'session' },
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('GroupChangeTargets.resolveGroupFiling', () => {
  it('readGroup refuses non-UUID targetId, terminated/absent Groups, and unreadable Groups as TARGET_NOT_FOUND', async () => {
    const { ctx } = makeCtx();
    const emptyDb = makeQueryable([]);
    await expectApprovalError(
      resolveGroupFiling(emptyDb, 'group.member', 'not-a-uuid', { action: 'add', accountPrincipalId: ACCOUNT_ID }, ctx),
      404, 'TARGET_NOT_FOUND',
    );
    expect(emptyDb.calls).toHaveLength(0);

    const activeDb = makeQueryable([
      (sql) => (sql.includes('FROM groups gr JOIN principals gp') ? { rows: [groupRow()] } : null),
    ]);
    // Ensure terminated groups are filtered in SQL AND unreadable groups are concealed
    await expectApprovalError(
      resolveGroupFiling(
        activeDb,
        'group.member',
        GROUP_ID_UPPER,
        { action: 'add', accountPrincipalId: ACCOUNT_ID },
        makeCtx({ groupReadable: () => false }).ctx,
      ),
      404, 'TARGET_NOT_FOUND',
    );
    expect(activeDb.calls[0].text).toContain("gp.status <> 'terminated'");
    expect(activeDb.calls[0].params).toEqual([GROUP_ID]);
  });

  it('readAccount refuses non-UUID accountPrincipalId with ACCOUNT_REQUIRED and principalReadable=false with TARGET_NOT_FOUND', async () => {
    const db = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
      (sql) => (sql.includes('FROM principals WHERE id = $1') ? { rows: [accountRow()] } : null),
    ]);
    await expectApprovalError(
      resolveGroupFiling(db, 'group.member', GROUP_ID, { action: 'add', accountPrincipalId: 'bad-id' }, makeCtx().ctx),
      422, 'ACCOUNT_REQUIRED',
    );
    await expectApprovalError(
      resolveGroupFiling(
        db,
        'group.member',
        GROUP_ID,
        { action: 'add', accountPrincipalId: ACCOUNT_ID },
        makeCtx({ principalReadable: async () => false }).ctx,
      ),
      404, 'TARGET_NOT_FOUND',
    );
  });

  it('group.member enforces standing roles, remove+expiresAt refusal, unparented agent/legacy/disabled/held guards, and source!=local', async () => {
    const makeMemberDb = (acct: Record<string, unknown>, source: string | null) =>
      makeQueryable([
        (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
        (sql) => (sql.includes('FROM principals WHERE id = $1') ? { rows: [acct] } : null),
        (sql) => (sql.includes('FROM group_members') ? { rows: source === null ? [] : [{ source }] } : null),
      ]);

    const { ctx, standingCalls } = makeCtx();
    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow(), 'local'),
        'group.member',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID, expiresAt: EXPIRES_AT },
        ctx,
      ),
      422, 'INVALID_LIFETIME',
    );
    expect(standingCalls).toEqual([{ groupId: GROUP_ID, roles: ['owner', 'manager'] }]);

    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow({ kind: 'agent', parent_principal_id: null }), null),
        'group.member',
        GROUP_ID,
        { action: 'add', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      422, 'MEMBER_NOT_ACCOUNT',
    );

    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow({ legacy_identity: true }), null),
        'group.member',
        GROUP_ID,
        { action: 'add', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      409, 'LEGACY_FROZEN',
    );

    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow({ status: 'disabled' }), null),
        'group.member',
        GROUP_ID,
        { action: 'add', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      409, 'GRANTEE_DISABLED',
    );

    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow(), 'directory'),
        'group.member',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      409, 'DIRECTORY_MEMBERSHIP_MANAGED',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow(), 'local'),
        'group.member',
        GROUP_ID,
        { action: 'add', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      409, 'ALREADY_HELD',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeMemberDb(accountRow(), null),
        'group.member',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      404, 'MEMBER_NOT_FOUND',
    );
    const added = await resolveGroupFiling(
      makeMemberDb(accountRow(), null),
      'group.member',
      GROUP_ID,
      { action: 'add', accountPrincipalId: ACCOUNT_ID },
      makeCtx().ctx,
    );
    expect(added.requested).toEqual({ action: 'add', accountPrincipalId: ACCOUNT_ID, source: 'local', expiresAt: EXPIRES_AT });
    const removed = await resolveGroupFiling(
      makeMemberDb(accountRow(), 'local'),
      'group.member',
      GROUP_ID,
      { action: 'remove', accountPrincipalId: ACCOUNT_ID },
      makeCtx().ctx,
    );
    expect(removed.requested).toEqual({ action: 'remove', accountPrincipalId: ACCOUNT_ID });
  });

  it('group.steward enforces owner-row standing, remove extra-field refusal, actionOf/onlyKeys, role validation, and held checks', async () => {
    const makeStewardDb = (role: string | null) =>
      makeQueryable([
        (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
        (sql) => (sql.includes('FROM principals WHERE id = $1') ? { rows: [accountRow()] } : null),
        (sql) => (sql.includes('FROM group_stewards') ? { rows: role === null ? [] : [{ role }] } : null),
      ]);

    const { ctx: ownerCtx, standingCalls: ownerStanding } = makeCtx();
    await resolveGroupFiling(
      makeStewardDb(null),
      'group.steward',
      GROUP_ID,
      { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'owner' },
      ownerCtx,
    );
    expect(ownerStanding).toEqual([{ groupId: GROUP_ID, roles: [] }]);

    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb('manager'),
        'group.steward',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID, role: 'manager' },
        makeCtx().ctx,
      ),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb('manager'),
        'group.steward',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID, expiresAt: EXPIRES_AT },
        makeCtx().ctx,
      ),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb(null),
        'group.steward',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      404, 'STEWARD_NOT_FOUND',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb('owner'),
        'group.steward',
        GROUP_ID,
        { action: 'remove', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      403, 'STEWARD_OWNER_ROW_ROOT_ONLY',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb(null),
        'group.steward',
        GROUP_ID,
        { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'lead' },
        makeCtx().ctx,
      ),
      422, 'ROLE_REQUIRED',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb('manager'),
        'group.steward',
        GROUP_ID,
        { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'manager', extra: true },
        makeCtx().ctx,
      ),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb('manager'),
        'group.steward',
        GROUP_ID,
        { action: 'weird', accountPrincipalId: ACCOUNT_ID },
        makeCtx().ctx,
      ),
      422, 'ACTION_REQUIRED',
    );
    const adminCandidateDb = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
      (sql) => (sql.includes('FROM principals WHERE id = $1') ? { rows: [accountRow({ role: 'admin' })] } : null),
      (sql) => (sql.includes('FROM group_stewards') ? { rows: [] } : null),
    ]);
    await expectApprovalError(
      resolveGroupFiling(
        adminCandidateDb,
        'group.steward',
        GROUP_ID,
        { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'manager' },
        makeCtx().ctx,
      ),
      422, 'STEWARD_INELIGIBLE',
    );
    await expectApprovalError(
      resolveGroupFiling(
        makeStewardDb('manager'),
        'group.steward',
        GROUP_ID,
        { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'manager' },
        makeCtx().ctx,
      ),
      409, 'ALREADY_HELD',
    );
  });

  it('group.lifecycle covers create targetId match/mismatch, invalid name/description, delete onlyKeys, rename ALREADY_HELD & assertNameFree', async () => {
    const emptyDb = makeQueryable([]);
    // Create with matching group-name:<name> targetId succeeds
    const created = await resolveGroupFiling(
      emptyDb,
      'group.lifecycle',
      'group-name:Platform',
      { action: 'create', name: '  Platform  ', description: 'Core' },
      makeCtx().ctx,
    );
    expect(created.targetId).toBe('group-name:Platform');
    expect(created.requested).toEqual({ action: 'create', name: 'Platform', description: 'Core' });

    // Create with mismatched targetId or extra keys or invalid name/description refuses
    await expectApprovalError(
      resolveGroupFiling(emptyDb, 'group.lifecycle', 'group-name:Other', { action: 'create', name: 'Platform' }, makeCtx().ctx),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expectApprovalError(
      resolveGroupFiling(emptyDb, 'group.lifecycle', undefined, { action: 'create', name: 'Platform', extra: 1 }, makeCtx().ctx),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expect(
      resolveGroupFiling(emptyDb, 'group.lifecycle', undefined, { action: 'create', name: '' }, makeCtx().ctx),
    ).rejects.toThrow(GroupError);
    await expect(
      resolveGroupFiling(emptyDb, 'group.lifecycle', undefined, { action: 'create', name: 'Platform', description: 123 }, makeCtx().ctx),
    ).rejects.toThrow(GroupError);

    // Delete accepts clean {action: 'delete'} and refuses extra keys
    const groupDb = makeQueryable([(sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null)]);
    const deleted = await resolveGroupFiling(groupDb, 'group.lifecycle', GROUP_ID, { action: 'delete' }, makeCtx().ctx);
    expect(deleted.requested).toEqual({ action: 'delete' });
    await expectApprovalError(
      resolveGroupFiling(groupDb, 'group.lifecycle', GROUP_ID, { action: 'delete', name: 'Ignored' }, makeCtx().ctx),
      422, 'INVALID_ACCESS_REQUEST',
    );

    // Rename refuses identical current name with ALREADY_HELD
    await expectApprovalError(
      resolveGroupFiling(groupDb, 'group.lifecycle', GROUP_ID, { action: 'rename', name: 'Engineering' }, makeCtx().ctx),
      409, 'ALREADY_HELD',
    );

    // Rename checks assertNameFree excluding self (allowing case-only rename when SQL returns no other group, refusing collision)
    const collisionDb = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
      (sql) => (sql.includes('FROM groups WHERE lower(name)') ? { rows: [{ id: '99999999-9999-4999-8999-999999999999' }] } : null),
    ]);
    await expectApprovalError(
      resolveGroupFiling(collisionDb, 'group.lifecycle', GROUP_ID, { action: 'rename', name: 'OtherTaken' }, makeCtx().ctx),
      409, 'GROUP_NAME_EXISTS',
    );
    expect(collisionDb.calls[1].params).toEqual(['OtherTaken', GROUP_ID]);

    const caseRename = await resolveGroupFiling(
      groupDb,
      'group.lifecycle',
      GROUP_ID,
      { action: 'rename', name: 'engineering' },
      makeCtx().ctx,
    );
    expect(caseRename.requested).toEqual({ action: 'rename', name: 'engineering' });
  });

  it('group.ownership_status requests owner-only standing, enforces onlyKeys and boolean enabled, and handles enable ALREADY_HELD', async () => {
    const db = makeQueryable([(sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow({ status: 'active' })] } : null)]);
    const { ctx: rejectManager, standingCalls } = makeCtx({
      standing: async (act) => {
        standingCalls.push(act);
        if (!act.roles.includes('manager')) {
          throw new ApprovalError(403, 'REQUEST_STANDING_NONE', 'owner required', {
            rule: 'owner only', subject: 'requester', clause: '4.1', kind: 'change',
          });
        }
      },
    });
    await expectApprovalError(
      resolveGroupFiling(db, 'group.ownership_status', GROUP_ID, { enabled: false }, rejectManager),
      403, 'REQUEST_STANDING_NONE',
    );
    expect(standingCalls).toEqual([{ groupId: GROUP_ID, roles: ['owner'] }]);

    await expectApprovalError(
      resolveGroupFiling(db, 'group.ownership_status', GROUP_ID, { enabled: false, extra: 1 }, makeCtx().ctx),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'group.ownership_status', GROUP_ID, { enabled: 'yes' }, makeCtx().ctx),
      422, 'ENABLED_REQUIRED',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'group.ownership_status', GROUP_ID, { enabled: true }, makeCtx().ctx),
      409, 'ALREADY_HELD',
    );
    const disable = await resolveGroupFiling(db, 'group.ownership_status', GROUP_ID, { enabled: false }, makeCtx().ctx);
    expect(disable.requested).toEqual({ enabled: false });
  });

  it('profile.assignment refuses non-UUID, profileReadable=false, onlyKeys/actionOf, and unassign+expiresAt INVALID_LIFETIME', async () => {
    const db = makeQueryable([
      (sql) => (sql.includes('FROM access_profiles') ? { rows: [{ id: PROFILE_ID, name: 'Readers', published_version_id: VERSION_ID }] } : null),
      (sql) => (sql.includes('FROM access_profile_assignments') ? { rows: [{ id: ASSIGN_ID }] } : null),
    ]);
    const grantee = { type: 'principal' as const, id: ACCOUNT_ID };

    await expectApprovalError(
      resolveGroupFiling(db, 'profile.assignment', 'bad-uuid', { action: 'assign' }, makeCtx({ grantee }).ctx),
      404, 'TARGET_NOT_FOUND',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'profile.assignment', PROFILE_ID, { action: 'assign' }, makeCtx({ grantee, profileReadable: () => false }).ctx),
      404, 'TARGET_NOT_FOUND',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'profile.assignment', PROFILE_ID, { action: 'assign', extra: 1 }, makeCtx({ grantee }).ctx),
      422, 'INVALID_ACCESS_REQUEST',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'profile.assignment', PROFILE_ID, { action: 'noop' }, makeCtx({ grantee }).ctx),
      422, 'ACTION_REQUIRED',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'profile.assignment', PROFILE_ID, { action: 'unassign', expiresAt: EXPIRES_AT }, makeCtx({ grantee }).ctx),
      422, 'INVALID_LIFETIME',
    );
    await expectApprovalError(
      resolveGroupFiling(db, 'profile.assignment', PROFILE_ID, { action: 'assign' }, makeCtx({ grantee }).ctx),
      409, 'ALREADY_HELD',
    );
    const unassigned = await resolveGroupFiling(db, 'profile.assignment', PROFILE_ID, { action: 'unassign' }, makeCtx({ grantee }).ctx);
    expect(unassigned.requested).toEqual({ action: 'unassign' });

    const unpublishedDb = makeQueryable([
      (sql) => (sql.includes('FROM access_profiles') ? { rows: [{ id: PROFILE_ID, name: 'Draft', published_version_id: null }] } : null),
    ]);
    await expectApprovalError(
      resolveGroupFiling(unpublishedDb, 'profile.assignment', PROFILE_ID, { action: 'assign' }, makeCtx({ grantee }).ctx),
      409, 'PROFILE_UNPUBLISHED',
    );

    const openDb = makeQueryable([
      (sql) => (sql.includes('FROM access_profiles') ? { rows: [{ id: PROFILE_ID, name: 'Open', published_version_id: VERSION_ID }] } : null),
    ]);
    await expectApprovalError(
      resolveGroupFiling(openDb, 'profile.assignment', PROFILE_ID, { action: 'unassign' }, makeCtx({ grantee }).ctx),
      404, 'ASSIGNMENT_NOT_FOUND',
    );
    const assigned = await resolveGroupFiling(openDb, 'profile.assignment', PROFILE_ID, { action: 'assign' }, makeCtx({ grantee }).ctx);
    expect(assigned.requested).toEqual({ action: 'assign', expiresAt: EXPIRES_AT });
  });

  it('rejects non-Group targetType with TARGET_NOT_AVAILABLE', async () => {
    await expectApprovalError(
      Promise.resolve().then(() => resolveGroupFiling(makeQueryable([]), 'grant.rows' as any, GROUP_ID, {}, makeCtx().ctx)),
      422, 'TARGET_NOT_AVAILABLE',
    );
  });
});

describe('GroupChangeTargets.groupStaleReason', () => {
  it('detects deleted profile, changed assignment (both assign & unassign), and fresh profile.assignment', async () => {
    const noProfile = makeQueryable([]);
    expect(
      await groupStaleReason(noProfile, { target_id: PROFILE_ID, grantee_type: 'principal', grantee_principal_id: ACCOUNT_ID }, 'profile.assignment', {
        before: { publishedVersionId: VERSION_ID, assignmentId: null },
        requested: { action: 'assign' },
      }),
    ).toBe('the profile no longer exists');

    const assignRaced = makeQueryable([
      (sql) => (sql.includes('FROM access_profiles') ? { rows: [{ id: PROFILE_ID, name: 'P', published_version_id: VERSION_ID }] } : null),
      (sql) => (sql.includes('FROM access_profile_assignments') ? { rows: [{ id: ASSIGN_ID }] } : null),
    ]);
    expect(
      await groupStaleReason(assignRaced, { target_id: PROFILE_ID, grantee_type: 'principal', grantee_principal_id: ACCOUNT_ID }, 'profile.assignment', {
        before: { publishedVersionId: VERSION_ID, assignmentId: null },
        requested: { action: 'assign' },
      }),
    ).toBe("the assignee's assignment changed");

    const unassignRaced = makeQueryable([
      (sql) => (sql.includes('FROM access_profiles') ? { rows: [{ id: PROFILE_ID, name: 'P', published_version_id: VERSION_ID }] } : null),
    ]);
    expect(
      await groupStaleReason(unassignRaced, { target_id: PROFILE_ID, grantee_type: 'principal', grantee_principal_id: ACCOUNT_ID }, 'profile.assignment', {
        before: { publishedVersionId: VERSION_ID, assignmentId: ASSIGN_ID },
        requested: { action: 'unassign' },
      }),
    ).toBe("the assignee's assignment changed");

    expect(
      await groupStaleReason(assignRaced, { target_id: PROFILE_ID, grantee_type: 'principal', grantee_principal_id: ACCOUNT_ID }, 'profile.assignment', {
        before: { publishedVersionId: VERSION_ID, assignmentId: ASSIGN_ID },
        requested: { action: 'unassign' },
      }),
    ).toBeNull();
  });

  it('detects group.lifecycle create name race, deleted/terminated Group, and directory binding change', async () => {
    const createTaken = makeQueryable([
      (sql) => (sql.includes('SELECT 1 FROM groups WHERE lower(name)') ? { rows: [{ '?column?': 1 }] } : null),
    ]);
    expect(
      await groupStaleReason(createTaken, { target_id: 'group-name:Ops' }, 'group.lifecycle', {
        before: { exists: false },
        requested: { action: 'create', name: 'Ops' },
      }),
    ).toBe('a Group with that name now exists');
    expect(
      await groupStaleReason(makeQueryable([]), { target_id: 'group-name:Ops' }, 'group.lifecycle', {
        before: { exists: false },
        requested: { action: 'create', name: 'Ops' },
      }),
    ).toBeNull();

    expect(
      await groupStaleReason(makeQueryable([]), { target_id: GROUP_ID }, 'group.lifecycle', {
        before: { name: 'Ops' },
        requested: { action: 'rename', name: 'Ops2' },
      }),
    ).toBe('the Group no longer exists');

    // Non-ApprovalError database faults propagate rather than masquerading as missing Group
    const faultDb = { query: jest.fn(async () => { throw new Error('db connection lost'); }) };
    await expect(
      groupStaleReason(faultDb, { target_id: GROUP_ID }, 'group.ownership_status', { before: { status: 'active' }, requested: { enabled: false } }),
    ).rejects.toThrow('db connection lost');

    const nowBound = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow({ identity_provider_id: 'idp-1' })] } : null),
    ]);
    expect(
      await groupStaleReason(nowBound, { target_id: GROUP_ID }, 'group.member', {
        before: { directoryBound: false, memberSource: null },
        requested: { action: 'add', accountPrincipalId: ACCOUNT_ID },
      }),
    ).toBe('its directory binding changed');
  });

  it('detects reverse-action stale transitions on member remove and steward appoint, and returns null when clean', async () => {
    const memberGone = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
    ]);
    expect(
      await groupStaleReason(memberGone, { target_id: GROUP_ID }, 'group.member', {
        before: { directoryBound: false, memberSource: 'local' },
        requested: { action: 'remove', accountPrincipalId: ACCOUNT_ID },
      }),
    ).toBe("the Account's membership changed");

    const stewardTaken = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow()] } : null),
      (sql) => (sql.includes('FROM group_stewards') ? { rows: [{ role: 'manager' }] } : null),
    ]);
    expect(
      await groupStaleReason(stewardTaken, { target_id: GROUP_ID }, 'group.steward', {
        before: { stewardRole: null },
        requested: { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'manager' },
      }),
    ).toBe("the Account's Group role changed");

    expect(
      await groupStaleReason(stewardTaken, { target_id: GROUP_ID }, 'group.steward', {
        before: { stewardRole: 'manager' },
        requested: { action: 'remove', accountPrincipalId: ACCOUNT_ID },
      }),
    ).toBeNull();

    const groupDb = makeQueryable([
      (sql) => (sql.includes('FROM groups gr') ? { rows: [groupRow({ name: 'Renamed', status: 'disabled' })] } : null),
    ]);
    expect(
      await groupStaleReason(groupDb, { target_id: GROUP_ID }, 'group.lifecycle', { before: { name: 'Engineering' }, requested: { action: 'rename' } }),
    ).toBe('its name changed');
    expect(
      await groupStaleReason(groupDb, { target_id: GROUP_ID }, 'group.lifecycle', { before: { name: 'Renamed' }, requested: { action: 'rename' } }),
    ).toBeNull();
    expect(
      await groupStaleReason(groupDb, { target_id: GROUP_ID }, 'group.ownership_status', { before: { status: 'active' }, requested: { enabled: false } }),
    ).toBe('its ownership status changed');
    expect(
      await groupStaleReason(groupDb, { target_id: GROUP_ID }, 'group.ownership_status', { before: { status: 'disabled' }, requested: { enabled: true } }),
    ).toBeNull();
    expect(
      await groupStaleReason(groupDb, { target_id: GROUP_ID }, 'grant.rows', { before: {}, requested: {} }),
    ).toBeNull();
  });
});

describe('GroupChangeTargets.applyGroupTarget', () => {
  it('routes non-owner group.steward remove through removeAsRoot with managerOnly: true', async () => {
    const client = makeQueryable([]) as unknown as PoolClient;
    mockGroupStewardService.removeAsRoot.mockResolvedValue({ role: 'manager' });

    const out = await applyGroupTarget(
      client,
      makeApplyInput({
        targetType: 'group.steward',
        approved: { action: 'remove', accountPrincipalId: ACCOUNT_ID },
        deciderStanding: 'administrator',
      }),
    );

    expect(mockGroupStewardService.removeAsRoot).toHaveBeenCalledWith(
      GROUP_ID,
      ACCOUNT_ID,
      expect.objectContaining({ principalId: DECIDER_ID }),
      expect.objectContaining({ transaction: client, standing: 'administrator', managerOnly: true }),
    );
    expect(mockGroupStewardService.removeManagerAsOwner).not.toHaveBeenCalled();
    expect(out).toEqual({
      after: { stewardRole: null },
      effect: { groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID, removedRole: 'manager' },
      revertAt: null,
    });
  });

  it('applies group.ownership_status enabled=true, truncates reason to 500 chars, and wires afterCommit principal invalidation on status/rename/delete', async () => {
    const client = makeQueryable([]) as unknown as PoolClient;
    mockGroupService.setOwnershipStatus.mockResolvedValue({ from: 'disabled', to: 'active' });
    mockGroupService.update.mockResolvedValue({ id: GROUP_ID, name: 'Renamed' });
    mockGroupService.remove.mockResolvedValue({ id: GROUP_ID, name: 'Renamed' });

    const longReason = 'r'.repeat(600);
    const statusOut = await applyGroupTarget(
      client,
      makeApplyInput({
        targetType: 'group.ownership_status',
        targetId: GROUP_ID_UPPER,
        approved: { enabled: true },
        reason: longReason,
      }),
    );
    expect(mockGroupService.setOwnershipStatus).toHaveBeenCalledWith(
      GROUP_ID,
      { enabled: true, reason: 'r'.repeat(500) },
      expect.any(Object),
      { token: '', principalId: DECIDER_ID },
      expect.objectContaining({ transaction: client }),
    );
    expect(statusOut.after).toEqual({ status: 'active' });
    expect(statusOut.revertAt).toBeNull();
    statusOut.afterCommit?.();
    expect(mockPrincipalService.invalidatePrincipals).toHaveBeenCalledWith([GROUP_ID_UPPER]);

    const renameOut = await applyGroupTarget(
      client,
      makeApplyInput({ targetType: 'group.lifecycle', approved: { action: 'rename', name: 'Renamed' } }),
    );
    renameOut.afterCommit?.();
    const deleteOut = await applyGroupTarget(
      client,
      makeApplyInput({ targetType: 'group.lifecycle', approved: { action: 'delete' } }),
    );
    deleteOut.afterCommit?.();
    expect(mockPrincipalService.invalidatePrincipals).toHaveBeenCalledTimes(3);
  });

  it('throws ASSIGNMENT_NOT_FOUND when unassign finds no row and KIND_NOT_DECIDABLE on unknown targetType', async () => {
    const client = makeQueryable([]) as unknown as PoolClient;
    await expect(
      applyGroupTarget(
        client,
        makeApplyInput({
          targetType: 'profile.assignment',
          targetId: PROFILE_ID,
          grantee: { type: 'principal', id: ACCOUNT_ID },
          approved: { action: 'unassign' },
        }),
      ),
    ).rejects.toMatchObject({ status: 404, code: 'ASSIGNMENT_NOT_FOUND' });

    await expectApprovalError(
      applyGroupTarget(client, makeApplyInput({ targetType: 'grant.rows' as any })),
      422, 'KIND_NOT_DECIDABLE',
    );
  });

  it('executes group.member add/remove, group.steward appoint (owner & root), group.lifecycle create, and profile.assignment assign/unassign', async () => {
    const stampDb = makeQueryable([
      (sql) => (sql.includes('FROM group_members') ? { rows: [{ stamp: 'ts-member' }] } : null),
      (sql) => (sql.includes('FROM group_stewards') ? { rows: [{ stamp: 'ts-steward' }] } : null),
      (sql) => (sql.includes('FROM access_profile_assignments') ? { rows: [{ id: ASSIGN_ID }] } : null),
    ]) as unknown as PoolClient;

    mockGroupService.addMember.mockResolvedValue({ source: 'local' });
    const memberAdd = await applyGroupTarget(stampDb, makeApplyInput());
    expect(memberAdd).toEqual({
      after: { memberSource: 'local' },
      effect: { groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID, addedAt: 'ts-member' },
      revertAt: EXPIRES_AT,
    });
    const memberRemove = await applyGroupTarget(
      stampDb,
      makeApplyInput({ approved: { action: 'remove', accountPrincipalId: ACCOUNT_ID } }),
    );
    expect(memberRemove).toEqual({
      after: { memberSource: null },
      effect: { groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID, removed: true },
      revertAt: null,
    });

    mockGroupStewardService.appointManagerAsOwner.mockResolvedValue({ steward: { role: 'manager', live: true } });
    const appointByOwner = await applyGroupTarget(
      stampDb,
      makeApplyInput({
        targetType: 'group.steward',
        deciderStanding: 'group-owner',
        approved: { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'manager', expiresAt: EXPIRES_AT },
      }),
    );
    expect(appointByOwner.effect).toMatchObject({ appointedAt: 'ts-steward', live: true, role: 'manager' });

    mockGroupStewardService.appoint.mockResolvedValue({ role: 'owner', live: false });
    const appointByRoot = await applyGroupTarget(
      stampDb,
      makeApplyInput({
        targetType: 'group.steward',
        deciderStanding: 'root',
        approved: { action: 'appoint', accountPrincipalId: ACCOUNT_ID, role: 'owner', expiresAt: EXPIRES_AT },
      }),
    );
    expect(appointByRoot.after).toEqual({ stewardRole: 'owner' });

    mockGroupService.create.mockResolvedValue({ id: GROUP_ID, name: 'Platform' });
    const created = await applyGroupTarget(
      stampDb,
      makeApplyInput({ targetType: 'group.lifecycle', approved: { action: 'create', name: 'Platform', description: '' } }),
    );
    expect(created).toEqual({ after: { exists: true, groupId: GROUP_ID, name: 'Platform' }, effect: { groupId: GROUP_ID, name: 'Platform' }, revertAt: null });

    mockAccessProfileService.assign.mockResolvedValue({ id: ASSIGN_ID });
    const assigned = await applyGroupTarget(
      stampDb,
      makeApplyInput({
        targetType: 'profile.assignment',
        targetId: PROFILE_ID,
        grantee: { type: 'group', id: GROUP_ID },
        approved: { action: 'assign', expiresAt: EXPIRES_AT },
      }),
    );
    expect(assigned).toEqual({ after: { assignmentId: ASSIGN_ID }, effect: { profileId: PROFILE_ID, assignmentId: ASSIGN_ID }, revertAt: EXPIRES_AT });

    const unassigned = await applyGroupTarget(
      stampDb,
      makeApplyInput({
        targetType: 'profile.assignment',
        targetId: PROFILE_ID,
        grantee: { type: 'group', id: GROUP_ID },
        approved: { action: 'unassign' },
      }),
    );
    expect(unassigned).toEqual({ after: { assignmentId: null }, effect: { profileId: PROFILE_ID, unassignedId: ASSIGN_ID }, revertAt: null });
  });
});

describe('GroupChangeTargets.revertGroupRow', () => {
  const actor = { handle: 'system', authMethod: 'system' as const };
  const ledger = { approvalId: 'app-1', kind: 'change', path: 'revert' };

  it('returns changed-since without removing when group.member row is missing or non-local', async () => {
    const missingDb = makeQueryable([]) as unknown as PoolClient;
    expect(
      await revertGroupRow(missingDb, 'group.member', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, addedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: false, outcome: 'changed-since', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID } });

    const directoryDb = makeQueryable([
      (sql) => (sql.includes('FROM group_members') ? { rows: [{ source: 'directory', stamp: 't1' }] } : null),
    ]) as unknown as PoolClient;
    expect(
      await revertGroupRow(directoryDb, 'group.member', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, addedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: false, outcome: 'changed-since', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID } });
    expect(mockGroupService.removeMember).not.toHaveBeenCalled();
  });

  it('returns changed-since for group.steward on missing/role-changed/stamp-changed rows and removes matching row', async () => {
    const absentDb = makeQueryable([]) as unknown as PoolClient;
    expect(
      await revertGroupRow(absentDb, 'group.steward', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, role: 'manager', appointedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: false, outcome: 'changed-since', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID } });

    const promotedDb = makeQueryable([
      (sql) => (sql.includes('FROM group_stewards') ? { rows: [{ role: 'owner', stamp: 't1' }] } : null),
    ]) as unknown as PoolClient;
    expect(
      await revertGroupRow(promotedDb, 'group.steward', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, role: 'manager', appointedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: false, outcome: 'changed-since', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID } });

    const restampedDb = makeQueryable([
      (sql) => (sql.includes('FROM group_stewards') ? { rows: [{ role: 'manager', stamp: 't2' }] } : null),
    ]) as unknown as PoolClient;
    expect(
      await revertGroupRow(restampedDb, 'group.steward', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, role: 'manager', appointedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: false, outcome: 'changed-since', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID } });
    expect(mockGroupStewardService.removeAsRoot).not.toHaveBeenCalled();

    const matchingDb = makeQueryable([
      (sql) => (sql.includes('FROM group_stewards') ? { rows: [{ role: 'manager', stamp: 't1' }] } : null),
    ]) as unknown as PoolClient;
    expect(
      await revertGroupRow(matchingDb, 'group.steward', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, role: 'manager', appointedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: true, outcome: 'removed', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID, role: 'manager' } });
    expect(mockGroupStewardService.removeAsRoot).toHaveBeenCalledWith(
      GROUP_ID,
      ACCOUNT_ID,
      actor,
      { transaction: matchingDb, ledger, standing: 'system' },
    );
  });

  it('removes matching group.member and profile.assignment rows and throws on unsupported targetType', async () => {
    const emptyDb = makeQueryable([]) as unknown as PoolClient;
    expect(
      await revertGroupRow(emptyDb, 'profile.assignment', PROFILE_ID, { assignmentId: ASSIGN_ID }, ledger, actor),
    ).toEqual({ effect: { removed: false, outcome: 'changed-since', profileId: PROFILE_ID, assignmentId: ASSIGN_ID } });
    expect(mockAccessProfileService.unassign).not.toHaveBeenCalled();

    const memberMatchDb = makeQueryable([
      (sql) => (sql.includes('FROM group_members') ? { rows: [{ source: 'local', stamp: 't1' }] } : null),
    ]) as unknown as PoolClient;
    expect(
      await revertGroupRow(memberMatchDb, 'group.member', GROUP_ID, { accountPrincipalId: ACCOUNT_ID, addedAt: 't1' }, ledger, actor),
    ).toEqual({ effect: { removed: true, outcome: 'removed', groupId: GROUP_ID, accountPrincipalId: ACCOUNT_ID } });
    expect(mockGroupService.removeMember).toHaveBeenCalledWith(GROUP_ID, ACCOUNT_ID, actor, { transaction: memberMatchDb, ledger });

    const assignMatchDb = makeQueryable([
      (sql) => (sql.includes('FROM access_profile_assignments') ? { rows: [{ '?column?': 1 }] } : null),
    ]) as unknown as PoolClient;
    expect(
      await revertGroupRow(assignMatchDb, 'profile.assignment', PROFILE_ID, { assignmentId: ASSIGN_ID }, ledger, actor),
    ).toEqual({ effect: { removed: true, outcome: 'removed', profileId: PROFILE_ID, assignmentId: ASSIGN_ID } });
    expect(mockAccessProfileService.unassign).toHaveBeenCalledWith(PROFILE_ID, ASSIGN_ID, actor, { transaction: assignMatchDb, ledger });

    await expect(revertGroupRow(emptyDb, 'group.lifecycle', GROUP_ID, {}, ledger, actor)).rejects.toThrow(
      'a group.lifecycle change is not reverted here',
    );
  });
});
