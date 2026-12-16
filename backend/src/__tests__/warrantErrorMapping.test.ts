/**
 * Unit test for 56908aa5: WarrantService maps AccessProfileError from
 * validateRules and publishCeilingProfile into typed WarrantError so
 * POST /warrants (and PATCH/preview) never emit 500 WARRANT_CREATE_FAILED.
 */
import { pool } from '../db/connection';
import * as accessProfileModule from '../services/AccessProfileService';
import { auditService } from '../services/AuditService';
import { authorityEditExecutor } from '../services/AuthorityEditExecutor';
import { warrantService, WarrantError } from '../services/WarrantService';

const ROOT_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

describe('56908aa5: WarrantService converts AccessProfileError into WarrantError', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws WarrantError (422 INVALID_RULE) rather than raw AccessProfileError when ceilingRules are invalid', async () => {
    await expect(
      warrantService.prepareAuthorityFields(
        {
          ceilingRules: [{ resourceType: 'bogus_type', selectorForm: 'exact', selectorIds: [TASK_ID], verbs: ['read'] }],
        },
        [{ anchorType: 'task', anchorId: TASK_ID }],
      ),
    ).rejects.toMatchObject({
      name: 'WarrantError',
      status: 422,
    });
    await expect(
      warrantService.prepareAuthorityFields(
        {
          ceilingRules: [{ resourceType: 'bogus_type', selectorForm: 'exact', selectorIds: [TASK_ID], verbs: ['read'] }],
        },
        [{ anchorType: 'task', anchorId: TASK_ID }],
      ),
    ).rejects.toBeInstanceOf(WarrantError);
  });

  it('throws WarrantError rather than raw AccessProfileError when publishCeilingProfile rejects a selector', async () => {
    jest.spyOn(accessProfileModule, 'assertGovernableSurfaceSelectors').mockRejectedValue(
      new accessProfileModule.AccessProfileError(403, 'LOCKED_SURFACE', 'locked surface cannot be delegated'),
    );

    const fakeClient = { query: jest.fn() } as any;
    await expect(
      warrantService.publishCeilingProfile(
        fakeClient,
        'blocked-surface-warrant',
        [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [TASK_ID], verbs: ['read'] }],
        ROOT_ID,
        { principalId: ROOT_ID, handle: 'root', authMethod: 'session' },
      ),
    ).rejects.toMatchObject({
      name: 'WarrantError',
      status: 403,
      code: 'LOCKED_SURFACE',
    });
  });
});

describe('6b8cd289 polish: AuthorityEditExecutor rejects warrant.edit on auto_managed warrants', () => {
  const WARRANT_ID = '11111111-1111-4111-8111-111111111111';
  const HOLDER_ID = '22222222-2222-4222-8222-222222222222';

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('editableProblem returns 409 AUTO_WARRANT_IMMUTABLE when auto_managed is true and null for manual active warrants', async () => {
    const client = { query: jest.fn() } as any;
    const manualProblem = await authorityEditExecutor.editableProblem(client, {
      type: 'warrant',
      id: WARRANT_ID,
      row: { id: WARRANT_ID, status: 'active', auto_managed: false },
      state: {} as any,
      holderPrincipalId: HOLDER_ID,
      identity: {},
      anchors: [],
      ceilingRules: [],
    });
    expect(manualProblem).toBeNull();

    const autoProblem = await authorityEditExecutor.editableProblem(client, {
      type: 'warrant',
      id: WARRANT_ID,
      row: { id: WARRANT_ID, status: 'active', auto_managed: true },
      state: {} as any,
      holderPrincipalId: HOLDER_ID,
      identity: {},
      anchors: [],
      ceilingRules: [],
    });
    expect(autoProblem).toMatchObject({
      name: 'AuthorityEditError',
      status: 409,
      code: 'AUTO_WARRANT_IMMUTABLE',
    });
  });

  it('editObject fails closed with 409 AUTO_WARRANT_IMMUTABLE, rolls back without updating warrants, and writes a denied audit event', async () => {
    const queries: string[] = [];
    const client = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql.trim());
        if (sql.includes('SELECT * FROM warrants WHERE id = $1')) {
          return {
            rows: [{
              id: WARRANT_ID,
              name: 'Auto task warrant',
              holder_principal_id: HOLDER_ID,
              status: 'active',
              auto_managed: true,
              auto_role: 'implementer',
              ceiling_profile_id: null,
              ceiling_profile_version_id: null,
              ceiling_scopes: ['tasks:read'],
              max_concurrent: 1,
              max_total: null,
              expires_at: null,
              transport_pin: 'any',
              agent_quota: null,
            }],
          };
        }
        if (sql.includes('FROM warrant_anchors')) {
          return { rows: [{ anchor_type: 'task', anchor_id: TASK_ID }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockImplementation(async () => client as any);
    jest.spyOn(warrantService, 'rulesOfVersion').mockResolvedValue([]);
    const auditSpy = jest.spyOn(auditService, 'record').mockResolvedValue(undefined as any);
    jest.spyOn(pool, 'query').mockImplementation(async () => ({ rows: [] }) as any);

    await expect(
      authorityEditExecutor.editObject(
        {
          type: 'warrant',
          id: WARRANT_ID,
          fields: { maxConcurrent: 2 },
          editor: {
            standing: 'root',
            principalId: ROOT_ID,
            sessionScopes: ['root'],
            role: 'orchestrator',
          },
          reason: 'try editing auto warrant',
        },
        { principalId: ROOT_ID, handle: 'root', authMethod: 'session' },
      ),
    ).rejects.toMatchObject({
      name: 'AuthorityEditError',
      status: 409,
      code: 'AUTO_WARRANT_IMMUTABLE',
    });

    expect(queries.some((q) => q.startsWith('UPDATE warrants'))).toBe(false);
    expect(queries).toContain('ROLLBACK');
    expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
      action: 'warrant.edit',
      outcome: 'denied',
      resourceType: 'warrant',
      resourceId: WARRANT_ID,
      metadata: expect.objectContaining({ refusal: 'AUTO_WARRANT_IMMUTABLE' }),
    }));
  });
});
