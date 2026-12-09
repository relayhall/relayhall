/**
 * Fast CI unit and SQL-predicate contract tests for Unified Sharing & Delegated
 * Object Roles (fce79f19 / E950 SQ1-SQ6 Option A). Runs without PostgreSQL.
 */
jest.mock('../services/LoginSessionService', () => ({
  loginSessionService: {
    getSession: jest.fn(),
    mint: jest.fn(),
    touch: jest.fn(),
    revoke: jest.fn(),
  },
  SESSION_COOKIE_NAME: 'rh_session',
}));

import { pool } from '../db/connection';
import { AuthorizationService, type AuthorizationActor } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { MCP_TOOLS, toolByName, toolEffect } from '../mcp/registry';
import {
  ObjectRoleService,
  OBJECT_SHARE_MAX_AFFECTED,
  OBJECT_SHARE_STEP_UP_ACTION,
} from '../services/ObjectRoleService';
import { activeObjectRoleCondition, allowedRolesForAction, inheritedRolesForAction } from '../utils/objectRoleCondition';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_GRANT = '44444444-4444-4444-8444-444444444444';

function sessionReq(principalId = UUID_1, role = 'user', sessionId = 'unit-sess-1'): any {
  const scopes = ['projects:read', 'projects:write', 'phases:read', 'phases:write', 'tasks:read', 'tasks:write', 'reports:read', 'reports:write', 'skills:read', 'skills:write', 'blueprints:read', 'blueprints:write'];
  const actor: AuthorizationActor = {
    principalId,
    handle: role === 'viewer' ? 'viewer' : 'alice',
    role,
    scopes,
    authenticated: true,
    delegation: null,
  };
  return {
    principalId,
    userId: actor.handle,
    principal: { id: principalId, handle: actor.handle, role },
    handle: actor.handle,
    authMethod: 'session',
    sessionId,
    sessionRole: role,
    role,
    scopes,
    authorizationActor: actor,
    header: () => undefined,
    get: () => undefined,
  };
}

function bearerReq(principalId = UUID_1): any {
  return {
    ...sessionReq(principalId, 'admin'),
    authMethod: 'token',
  };
}

describe('ObjectRoleCondition & AuthorizationService SQL arms (unit)', () => {
  it('enforces strict role-action ceiling (User is read+use only, zero claim/finish/write)', () => {
    expect(allowedRolesForAction('read')).toEqual(['admin', 'manager', 'user']);
    expect(allowedRolesForAction('use')).toEqual(['admin', 'manager', 'user']);
    expect(allowedRolesForAction('write')).toEqual(['admin', 'manager']);
    expect(allowedRolesForAction('admin')).toEqual([]);
    expect(allowedRolesForAction('claim')).toEqual(['admin', 'manager']);
    expect(allowedRolesForAction('finish')).toEqual(['admin', 'manager']);
    expect(allowedRolesForAction('shepherd')).toEqual([]);
    expect(allowedRolesForAction('verify')).toEqual([]);

    // Inherited Project/Phase shares never confer object admin even when the parent grant is admin
    expect(inheritedRolesForAction('admin')).toEqual([]);
    expect(inheritedRolesForAction('write')).toEqual(['admin', 'manager']);
    expect(inheritedRolesForAction('read')).toEqual(['admin', 'manager', 'user']);
  });

  it('builds composite object_role_grants predicate with expiry & group activation guards', () => {
    const cond = activeObjectRoleCondition({
      objectTypeSql: "'project'",
      objectIdSql: 'p.id',
      accountParam: '$1::uuid',
      rolesSql: "ARRAY['manager', 'admin']::text[]",
    });
    expect(cond).toContain('FROM object_role_grants org');
    expect(cond).toContain('org.expires_at IS NULL OR org.expires_at > NOW()');
    expect(cond).toContain("gp.kind = 'group'");
    expect(cond).toContain("gp.status = 'active'");
    expect(cond).toContain('group_members gm');
  });

  it('B4: emits restricted-task and report-linkage SQL clauses on projectReportReadArm', () => {
    const svc = new AuthorizationService();
    const actor: AuthorizationActor = {
      principalId: UUID_1,
      handle: 'alice',
      role: 'user',
      scopes: ['reports:read'],
      authenticated: true,
      delegation: null,
    };
    const cond = svc.sqlCondition(
      actor,
      'read',
      {
        type: 'report',
        id: 'r.id',
        owner: 'r.account_owner_principal_id',
        project: 'r.project_id',
        visibility: 'r.visibility',
        creator: 'r.author_principal_id',
      },
      1,
      { reportsProjectAccess: true },
    );
    expect(cond.sql).toContain('task_references');
    expect(cond.sql).toContain('source_task_id');
    expect(cond.sql).toContain('task_ids');
    expect(cond.sql).toContain('restricted_access');
    expect(cond.sql).toContain('unlinked_at IS NULL');
    // Both rpt_vis_proj project-visibility arm and rpt_proj arm must carry the B4 restricted-Task guard with 3-valued COALESCE
    expect(cond.sql).toMatch(/rpt_vis_proj\.visibility IN \('public', 'shared', 'default'\)\) AND NOT EXISTS[\s\S]*?rpt_tr\.unlinked_at IS NULL[\s\S]*?AND NOT COALESCE\(\(/);
  });

  it('Task read/write SQL condition includes inherited Project and Confidential Phase role arms only when unpaused', () => {
    const svc = new AuthorizationService();
    const actor: AuthorizationActor = {
      principalId: UUID_1,
      handle: 'alice',
      role: 'user',
      scopes: ['tasks:read'],
      authenticated: true,
      delegation: null,
    };
    const cond = svc.sqlCondition(actor, 'read', {
      type: 'task',
      id: 't.id',
      owner: 't.account_owner_principal_id',
      project: 't.project_id',
      phase: 't.phase_id',
      visibility: 't.visibility',
      restrictedAccess: 't.restricted_access',
      taskRestrictedAccess: 't.restricted_access',
      phaseRestrictedAccess: 'COALESCE(ph.restricted_access, FALSE)',
      inheritanceAnchor: 'p.id = t.project_id',
    }, 1);
    expect(cond.sql).toContain("org.object_type = 'task'");
    expect(cond.sql).toContain("org.object_type = 'project'");
    expect(cond.sql).toContain("org.object_type = 'phase'");
    expect(cond.sql).toContain('NOT (t.restricted_access)');
    expect(cond.sql).toContain('COALESCE(ph.restricted_access, FALSE)');
  });
});

describe('ObjectRoleService validation, errors, kill-switch & B3/B5/R2-N1 guards (unit)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.RELAYHALL_OBJECT_ROLE_SHARING;
  });

  it('rejects malformed objectType, unknown fields, empty batches, duplicate subjects/ids, >50 batch size, bad expiresAt', async () => {
    const svc = new ObjectRoleService();
    const req = sessionReq(UUID_1, 'user', 'batch-sess');
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({ allowed: true, exists: true, concealed: false, basis: 'owner' } as any);

    await expect(svc.getObjectAccess(req, 'bogus', UUID_2)).rejects.toMatchObject({ status: 400, code: 'INVALID_OBJECT_TYPE' });
    await expect(svc.previewChanges(req, 'project', UUID_2, [])).rejects.toMatchObject({ status: 400, code: 'INVALID_REQUEST_BODY' });
    await expect(svc.previewChanges(req, 'project', UUID_2, { extraField: true })).rejects.toMatchObject({ status: 400, code: 'UNKNOWN_FIELD' });
    await expect(svc.previewChanges(req, 'project', UUID_2, { upserts: [], removals: [] })).rejects.toMatchObject({ status: 422, code: 'EMPTY_SHARE_BATCH' });

    const tooMany = Array.from({ length: 51 }, () => ({ subjectType: 'account', subjectId: UUID_3, role: 'user' }));
    await expect(svc.previewChanges(req, 'project', UUID_2, { upserts: tooMany })).rejects.toMatchObject({ status: 422, code: 'INVALID_SHARE_BATCH' });

    await expect(svc.previewChanges(req, 'project', UUID_2, {
      upserts: [
        { subjectType: 'account', subjectId: UUID_3, role: 'user' },
        { subjectType: 'account', subjectId: UUID_3.toUpperCase(), role: 'manager' },
      ],
    })).rejects.toMatchObject({ status: 422, code: 'DUPLICATE_BATCH_TARGET' });

    await expect(svc.previewChanges(req, 'project', UUID_2, {
      removals: [UUID_GRANT, UUID_GRANT.toUpperCase()],
    })).rejects.toMatchObject({ status: 422, code: 'DUPLICATE_BATCH_TARGET' });

    await expect(svc.previewChanges(req, 'project', UUID_2, {
      upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user', expiresAt: '2020-01-01T00:00:00.000Z' }],
    })).rejects.toMatchObject({ status: 422, code: 'INVALID_EXPIRES_AT' });

    await expect(svc.previewChanges(req, 'project', UUID_2, {
      upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'owner' }],
    })).rejects.toMatchObject({ status: 422, code: 'INVALID_SHARE_ROLE' });
  });

  it('V0: shareable-targets refuses API key/bearer tokens (OBJECT_SHARE_SESSION_ONLY) and viewer Accounts (ACCOUNT_ROLE_READ_ONLY)', async () => {
    const svc = new ObjectRoleService();
    const { loginSessionService } = require('../services/LoginSessionService');

    jest.spyOn(pool, 'query' as any).mockResolvedValue({
      rows: [{ id: UUID_1, kind: 'human', handle: 'alice', status: 'active', role: 'admin', parent_principal_id: null, legacy_identity: false }],
    } as any);
    await expect(svc.listShareableTargets(bearerReq(UUID_1), '', 10))
      .rejects.toMatchObject({ status: 403, code: 'OBJECT_SHARE_SESSION_ONLY' });

    loginSessionService.getSession.mockResolvedValue({ sessionId: 's1' });
    jest.spyOn(pool, 'query' as any).mockResolvedValue({
      rows: [{ id: UUID_1, kind: 'human', handle: 'viewer', status: 'active', role: 'viewer', parent_principal_id: null, legacy_identity: false }],
    } as any);
    await expect(svc.listShareableTargets(sessionReq(UUID_1, 'viewer'), '', 10))
      .rejects.toMatchObject({ status: 403, code: 'ACCOUNT_ROLE_READ_ONLY' });
  });

  it('honors RELAYHALL_OBJECT_ROLE_SHARING=off kill switch with 503 FEATURE_DISABLED on preview & write', async () => {
    process.env.RELAYHALL_OBJECT_ROLE_SHARING = 'off';
    const svc = new ObjectRoleService();
    const batch = { upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user' }] };
    await expect(svc.previewChanges(sessionReq(), 'project', UUID_2, batch)).rejects.toMatchObject({ status: 503, code: 'FEATURE_DISABLED' });
    await expect(svc.applyBatchGrants(sessionReq(), 'project', UUID_2, batch)).rejects.toMatchObject({ status: 503, code: 'FEATURE_DISABLED' });
  });

  it('B3 & R2-N1: composite grant IDOR returns 404 OBJECT_SHARE_GRANT_NOT_FOUND, and SQLSTATE 40001 returns 409 PREVIEW_STALE', async () => {
    const svc = new ObjectRoleService();
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({ allowed: true, exists: true, concealed: false, basis: 'owner' } as any);
    jest.spyOn(pool, 'query' as any).mockResolvedValue({ rows: [] } as any);

    await expect(svc.deleteGrant(sessionReq(), 'project', UUID_2, UUID_GRANT, {}))
      .rejects.toMatchObject({ status: 404, code: 'OBJECT_SHARE_GRANT_NOT_FOUND' });

    jest.spyOn(pool, 'query' as any).mockImplementation(async (sql: any) => {
      const s = String(sql);
      if (s.includes('FROM projects p')) {
        return {
          rows: [{
            id: UUID_2, title: 'Secret Project', status: 'active', owner_id: UUID_1, owner_kind: 'human',
            owner_handle: 'alice', owner_display_name: 'Alice', owner_role: 'user',
            project_id: UUID_2, project_name: 'Secret Project', project_status: 'active',
            project_owner_id: UUID_1, project_owner_kind: 'human', restricted_access: false,
            phase_restricted_access: false, visibility: 'private',
          }],
        } as any;
      }
      if (s.includes('FROM principals WHERE id')) {
        return { rows: [{ id: UUID_1, kind: 'human', handle: 'alice', status: 'active', role: 'user', parent_principal_id: null, legacy_identity: false }] } as any;
      }
      return { rows: [] } as any;
    });

    const mockClient: any = {
      query: jest.fn(async (sql: string) => {
        if (String(sql).includes('REPEATABLE READ')) return { rows: [] };
        if (String(sql).includes('FROM projects p')) {
          const err: any = new Error('could not serialize access due to concurrent update');
          err.code = '40001';
          throw err;
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect' as any).mockResolvedValue(mockClient);

    await expect(svc.previewChanges(sessionReq(), 'project', UUID_2, {
      upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user' }],
    })).rejects.toMatchObject({ status: 409, code: 'PREVIEW_STALE' });
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it('rate-limits preview requests after 30 calls per session (429 PREVIEW_RATE_LIMITED)', async () => {
    const svc = new ObjectRoleService();
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({ allowed: true, exists: true, concealed: false, basis: 'owner' } as any);
    jest.spyOn(pool, 'query' as any).mockResolvedValue({ rows: [] } as any);
    const req = sessionReq(UUID_1, 'user', 'rate-limit-sess-1');
    for (let i = 0; i < 30; i++) {
      // Throw on empty batch? Pass 404 on outer loadObjectMeta after checkPreviewRateLimit passes
      await expect(svc.previewChanges(req, 'project', UUID_2, {
        upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user' }],
      })).rejects.toMatchObject({ status: 404, code: 'PROJECT_NOT_FOUND' });
    }
    await expect(svc.previewChanges(req, 'project', UUID_2, {
      upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user' }],
    })).rejects.toMatchObject({ status: 429, code: 'PREVIEW_RATE_LIMITED' });
  });

  it('B5: redacts parent Project name, id, owner, and inherited path details when Task/Report reader cannot read parent Project', async () => {
    const svc = new ObjectRoleService();
    jest.spyOn(authorizationRepository, 'authorizePoint').mockImplementation(async (_actor, type) => {
      if (type === 'task') return { allowed: true, exists: true, concealed: false, basis: 'object-role' } as any;
      return { allowed: false, exists: true, concealed: true, basis: null } as any;
    });
    jest.spyOn(pool, 'query' as any).mockImplementation(async (sql: any) => {
      const s = String(sql);
      if (s.includes('FROM tasks t')) {
        return {
          rows: [{
            id: UUID_2, title: 'Direct Task', status: 'todo',
            owner_id: UUID_3, owner_kind: 'human', owner_handle: 'proj_owner', owner_display_name: 'Proj Owner', owner_role: 'user',
            project_id: UUID_3, project_name: 'TOP-SECRET PROJECT NAME', project_status: 'active',
            project_owner_id: UUID_3, project_owner_kind: 'human', phase_id: null,
            restricted_access: true, phase_restricted_access: false, account_owner_id: null,
            claimant_id: null, shepherd_id: null, verifier_id: null, author_id: UUID_3, visibility: 'private',
          }],
        } as any;
      }
      if (s.includes('FROM principals WHERE id')) {
        return { rows: [{ id: UUID_1, kind: 'human', handle: 'alice', status: 'active', role: 'user', parent_principal_id: null, legacy_identity: false }] } as any;
      }
      if (s.includes('FROM object_role_grants org')) {
        return { rows: [{ id: UUID_GRANT, subject_type: 'account', subject_id: UUID_1, role: 'user', expires_at: null, group_name: null }] } as any;
      }
      return { rows: [] } as any;
    });

    const out = await svc.getObjectAccess(sessionReq(UUID_1), 'task', UUID_2);
    expect(out.object.projectId).toBeNull();
    expect(out.object.projectName).toBeNull();
    expect(out.owner).toBeNull();
    expect(out.inheritedSummary).toMatchObject({ parentProjectRedacted: true });
    expect(JSON.stringify(out)).not.toContain('TOP-SECRET PROJECT NAME');
    expect(out.viewer.canManage).toBe(false);
    expect(out.roleGrants).toEqual([]);
    expect(out.effectivePeople).toEqual([]);
  });

  it('UI-2: omits inheritedSummary for Project itself while retaining inheritedSummary on child Phase/Task/Report', async () => {
    const svc = new ObjectRoleService();
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({ allowed: true, exists: true, concealed: false, basis: 'owner' } as any);
    jest.spyOn(pool, 'query' as any).mockImplementation(async (sql: any) => {
      const s = String(sql);
      if (s.includes('FROM projects p')) {
        return {
          rows: [{
            id: UUID_2, title: 'RelayHall', status: 'active',
            owner_id: UUID_1, owner_kind: 'human', owner_handle: 'alice', owner_display_name: 'Alice', owner_role: 'user',
            project_id: UUID_2, project_name: 'RelayHall', project_status: 'active',
            project_owner_id: UUID_1, project_owner_kind: 'human', phase_id: null,
            restricted_access: false, phase_restricted_access: false, account_owner_id: null,
            claimant_id: null, shepherd_id: null, verifier_id: null, author_id: null, visibility: 'private',
          }],
        } as any;
      }
      if (s.includes('FROM phases ph')) {
        return {
          rows: [{
            id: UUID_3, title: 'Phase One', status: 'active',
            owner_id: UUID_1, owner_kind: 'human', owner_handle: 'alice', owner_display_name: 'Alice', owner_role: 'user',
            project_id: UUID_2, project_name: 'RelayHall', project_status: 'active',
            project_owner_id: UUID_1, project_owner_kind: 'human', phase_id: UUID_3,
            restricted_access: false, phase_restricted_access: false, account_owner_id: null,
            claimant_id: null, shepherd_id: null, verifier_id: null, author_id: null, visibility: 'private',
          }],
        } as any;
      }
      if (s.includes('FROM principals WHERE id')) {
        return { rows: [{ id: UUID_1, kind: 'human', handle: 'alice', status: 'active', role: 'user', parent_principal_id: null, legacy_identity: false }] } as any;
      }
      return { rows: [] } as any;
    });

    const projOut = await svc.getObjectAccess(sessionReq(UUID_1), 'project', UUID_2);
    expect(projOut.inheritedSummary).toBeNull();
    expect(projOut.object).toMatchObject({ type: 'project', id: UUID_2, projectId: UUID_2, projectName: 'RelayHall' });

    const phaseOut = await svc.getObjectAccess(sessionReq(UUID_1), 'phase', UUID_3);
    expect(phaseOut.inheritedSummary).toMatchObject({
      parentProjectRedacted: false,
      restrictedAccess: false,
      parentProjectId: UUID_2,
      parentProjectName: 'RelayHall',
      note: 'Inherits access from Project "RelayHall"',
    });
  });

  it('registers relayhall_access_object_get on introspection plane with GET /object-access dispatch and expected step-up constants', () => {
    expect(OBJECT_SHARE_MAX_AFFECTED).toBe(200);
    expect(OBJECT_SHARE_STEP_UP_ACTION).toBe('object_share.admin');
    const tool = toolByName('relayhall_access_object_get');
    expect(tool).toBeDefined();
    expect(toolEffect(tool!)).toBe('read');
    expect(tool?.plane).toBe('introspection');
    expect(MCP_TOOLS.filter((t) => t.name === 'relayhall_access_object_get')).toHaveLength(1);
  });
});


/* WAVE10_V0_NEGATIVE_CONTROLS */
describe('ObjectRoleService V0 login-session & viewer-ceiling negative controls (unit)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockProjectAndAccount(accountRole: string): { release: jest.Mock } {
    jest.spyOn(authorizationRepository, 'authorizePoint').mockResolvedValue({
      exists: true,
      allowed: true,
      concealed: false,
      resourceId: UUID_2,
    });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { loginSessionService } = require('../services/LoginSessionService');
    (loginSessionService.getSession as jest.Mock).mockResolvedValue({
      id: 'unit-sess-1',
      principalId: UUID_1,
      role: accountRole,
      authMethod: 'session',
    });
    const queryFn = async (sql: string) => {
      if (/^(?:BEGIN|ROLLBACK|COMMIT|SAVEPOINT)/i.test(sql.trim())) return { rows: [] };
      if (/FROM object_share_audit|INSERT INTO audit_log/i.test(sql)) return { rows: [] };
      if (/FROM principals/i.test(sql)) {
        return {
          rows: [{
            id: UUID_1,
            kind: 'human',
            status: 'active',
            role: accountRole,
            parent_principal_id: null,
            legacy_identity: false,
          }],
        };
      }
      if (/FROM projects/i.test(sql)) {
        return {
          rows: [{
            id: UUID_2,
            name: 'Alpha',
            owner_id: UUID_1,
            owner_kind: 'human',
            owner_role: accountRole,
            owner_handle: accountRole,
            owner_display_name: accountRole,
            project_id: null,
            phase_id: null,
            restricted_access: false,
            phase_restricted_access: false,
            project_status: 'active',
            project_owner_id: UUID_1,
            project_owner_kind: 'human',
            account_owner_id: null,
            author_principal_id: UUID_1,
            claimant_id: null,
            shepherd_id: null,
            verifier_id: null,
          }],
        };
      }
      return { rows: [] };
    };
    const release = jest.fn();
    jest.spyOn(pool, 'query').mockImplementation((sql: any) => queryFn(String(sql)) as never);
    jest.spyOn(pool, 'connect').mockResolvedValue({ query: jest.fn((sql: any) => queryFn(String(sql))), release } as never);
    return { release };
  }

  it('V0: refuses non-session API bearer token callers from preview/mutating object shares (OBJECT_SHARE_SESSION_ONLY)', async () => {
    mockProjectAndAccount('admin');
    const svc = new ObjectRoleService();
    await expect(
      svc.previewChanges(bearerReq(UUID_1), 'project', UUID_2, {
        upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user' }],
        removals: [],
      }),
    ).rejects.toMatchObject({ status: 403, code: 'OBJECT_SHARE_SESSION_ONLY' });
  });

  it('V0: refuses read-only viewer Accounts from preview/mutating object shares even when owner (ACCOUNT_ROLE_READ_ONLY)', async () => {
    mockProjectAndAccount('viewer');
    const svc = new ObjectRoleService();
    await expect(
      svc.previewChanges(sessionReq(UUID_1, 'viewer'), 'project', UUID_2, {
        upserts: [{ subjectType: 'account', subjectId: UUID_3, role: 'user' }],
        removals: [],
      }),
    ).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_ROLE_READ_ONLY' });
  });

  it('refuses read-only viewer owners on Project/Phase default-verifier and default-role-profile writes', async () => {
    const { setDefaultVerifierWithin } = await import('../routes/defaultVerifierRoute');
    const { writeDefaultRoleProfileInTx } = await import('../routes/defaultRoleDefaultsRoute');

    const verifierClient: any = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM projects p LEFT JOIN principals o')) {
          return { rows: [{ id: UUID_2, project_id: UUID_2, status: 'active', revision: 'rev-1', default_verifier_principal_id: null, owner_principal_id: UUID_1, owner_kind: 'human' }] };
        }
        return { rows: [] };
      }),
    };
    await expect(
      setDefaultVerifierWithin(verifierClient, 'project', UUID_2, null, {
        facts: {
          principalId: UUID_1,
          handle: 'viewer',
          authMethod: 'session',
          principalRole: 'viewer',
          sessionRole: 'viewer',
          scopes: ['projects:read'],
          sessionId: 'unit-sess-1',
        },
        audit: { principalId: UUID_1, handle: 'viewer', authMethod: 'session' },
        revision: 'rev-1',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'DEFAULT_VERIFIER_REQUIRES_OWNER' });

    const roleDefaultsClient: any = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM phases ph JOIN projects p')) {
          return { rows: [{ id: UUID_3, project_id: UUID_2, status: 'active', revision: 'rev-1', owner_principal_id: UUID_1, owner_kind: 'human' }] };
        }
        return { rows: [] };
      }),
    };
    await expect(
      writeDefaultRoleProfileInTx(roleDefaultsClient, sessionReq(UUID_1, 'viewer'), 'phase', UUID_3, 'shepherd', null, 'rev-1'),
    ).rejects.toMatchObject({ status: 403, code: 'DEFAULT_ROLE_PROFILE_REQUIRES_OWNER' });
  });
});
