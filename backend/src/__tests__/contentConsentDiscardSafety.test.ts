const mockAuditRecord = jest.fn().mockResolvedValue(undefined);
const mockAuthorizedIds = jest.fn(async (_auth: unknown, _kind: string, ids: string[]) => new Set(ids));

jest.mock('../services/AuditService', () => ({
  auditService: {
    record: (...args: unknown[]) => mockAuditRecord(...args),
  },
}));

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: (auth: unknown, kind: string, ids: string[]) => mockAuthorizedIds(auth, kind, ids),
  },
}));

import { TaskContentConsentService } from '../services/TaskContentConsentService';

describe('TaskContentConsentService.discardOldKeptText prototype safety', () => {
  beforeEach(() => {
    mockAuditRecord.mockClear();
    mockAuthorizedIds.mockClear();
  });

  it('rejects __proto__ / prototype keys and discards sealed field text without mutating Object.prototype', async () => {
    const taskId = '11111111-1111-4111-8111-111111111111';
    const serviceId = '22222222-2222-4222-8222-222222222222';
    const servicePrincipalId = '44444444-4444-4444-8444-444444444444';
    const ownerId = '33333333-3333-4333-8333-333333333333';
    const updatedPayloads: string[] = [];

    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.includes('FROM tasks WHERE id = $1::uuid FOR UPDATE')) {
          return { rows: [{ id: taskId }] };
        }
        if (sql.includes('FROM task_role_namings n')) {
          return {
            rows: [
              {
                role: 'implementer',
                service_id: serviceId,
                selectability: 'personal',
                service_principal_id: servicePrincipalId,
                consented_fields: JSON.parse(
                  '{"title":{"value":"Old Title","sha256":"abc"},"__proto__":{"value":"trap"}}',
                ),
              },
            ],
          };
        }
        if (sql.includes('WITH RECURSIVE chain')) {
          return { rows: [{ id: ownerId, kind: 'human' }] };
        }
        if (sql.includes('UPDATE task_role_namings')) {
          updatedPayloads.push(String(params?.[3] ?? ''));
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };

    const pool = {
      connect: jest.fn(async () => client),
    } as any;

    const svc = new TaskContentConsentService(pool);
    const caller = {
      principalId: ownerId,
      authMethod: 'session',
      scopes: ['tasks:write'],
      handle: 'owner',
      authorization: { principalId: ownerId } as any,
    };

    await expect(
      svc.discardOldKeptText(caller, taskId, { field: '__proto__' as any }, {
        principalId: ownerId,
        handle: 'owner',
        authMethod: 'session',
      }),
    ).rejects.toThrow(/Invalid sealed field/);

    const result = await svc.discardOldKeptText(caller, taskId, { field: 'title' }, {
      principalId: ownerId,
      handle: 'owner',
      authMethod: 'session',
    });

    expect(result).toEqual({ taskId, discardedFields: 1, updatedRoles: ['implementer'] });
    expect(({} as Record<string, unknown>).keptTextCleared).toBeUndefined();
    expect(({} as Record<string, unknown>).keptTextClearedReason).toBeUndefined();
    expect(updatedPayloads).toHaveLength(1);
    const saved = JSON.parse(updatedPayloads[0]);
    expect(saved.title.value).toBeNull();
    expect(saved.title.keptTextCleared).toBe(true);
    expect(saved.title.keptTextClearedReason).toBe('discard');
  });
});
