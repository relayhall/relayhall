/**
 * Card 9b761f09 (P-2140): verify ChangeRevertService.deleteExpiredApprovalGrants
 * drains expired approval-made grant rows oldest-expired-first (`ORDER BY g.expires_at, g.id`)
 * in bounded per-transaction batches instead of stalling behind random-UUID ORDER BY g.id
 * or stopping after a single 500-row batch.
 */

const mockClientQuery = jest.fn();
const mockClientRelease = jest.fn();
const mockPoolConnect = jest.fn(async () => ({
  query: mockClientQuery,
  release: mockClientRelease,
}));
const mockPoolQuery = jest.fn();

jest.mock('../db/connection', () => ({
  pool: {
    connect: mockPoolConnect,
    query: mockPoolQuery,
  },
}));

const mockRevokeApprovalGrantRow = jest.fn();
jest.mock('../utils/accessRequestTerminal', () => ({
  revokeApprovalGrantRow: mockRevokeApprovalGrantRow,
}));

const mockLogCaughtWarning = jest.fn();
jest.mock('../utils/secretSafeLog', () => ({
  logCaughtWarning: mockLogCaughtWarning,
}));

import { ChangeRevertService, CHANGE_SYSTEM_ACTOR } from '../services/ChangeRevertService';

function fakeGrant(index: number) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    grantee_type: 'principal',
    grantee_id: '11111111-1111-4111-8111-111111111111',
    resource_type: 'task',
    resource_id: '22222222-2222-4222-8222-222222222222',
    verb: 'read',
    origin: 'manual',
    expires_at: new Date('2026-12-01T00:00:00.000Z'),
    approval_id: '33333333-3333-4333-8333-333333333333',
    approval_kind: 'change',
  };
}

describe('ChangeRevertService.deleteExpiredApprovalGrants (P-2140)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('orders oldest-expired-first (ORDER BY g.expires_at, g.id) and drains across multiple per-tx batches until exhausted', async () => {
    const batch1 = Array.from({ length: 500 }, (_, i) => fakeGrant(i + 1));
    const batch2 = Array.from({ length: 3 }, (_, i) => fakeGrant(501 + i));
    const selectQueries: string[] = [];
    let selectCalls = 0;

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      selectQueries.push(sql);
      selectCalls += 1;
      if (selectCalls === 1) return { rows: batch1 };
      if (selectCalls === 2) return { rows: batch2 };
      return { rows: [] };
    });

    mockRevokeApprovalGrantRow.mockImplementation(async (_client, grant) => ({
      revokedGrantId: String(grant.id),
    }));

    const svc = new ChangeRevertService();
    const deleted = await svc.deleteExpiredApprovalGrants(CHANGE_SYSTEM_ACTOR);

    expect(selectCalls).toBe(2);
    expect(selectQueries[0]).toContain('WHERE g.approval_id IS NOT NULL AND g.expires_at IS NOT NULL AND g.expires_at <= NOW()');
    expect(selectQueries[0]).toContain('ORDER BY g.expires_at, g.id LIMIT 500 FOR UPDATE OF g SKIP LOCKED');
    expect(deleted).toHaveLength(503);
    expect(deleted[0]).toBe(batch1[0].id);
    expect(deleted[502]).toBe(batch2[2].id);
    expect(mockClientQuery.mock.calls.filter(([s]) => s === 'BEGIN')).toHaveLength(2);
    expect(mockClientQuery.mock.calls.filter(([s]) => s === 'COMMIT')).toHaveLength(2);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it('caps draining per tick at MAX_GRANT_BATCHES (10 batches = 5000 rows) to bound 60s sweeper work', async () => {
    let selectCalls = 0;
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      selectCalls += 1;
      return {
        rows: Array.from({ length: 500 }, (_, i) => fakeGrant((selectCalls - 1) * 500 + i + 1)),
      };
    });
    mockRevokeApprovalGrantRow.mockImplementation(async (_client, grant) => ({
      revokedGrantId: String(grant.id),
    }));

    const svc = new ChangeRevertService();
    const deleted = await svc.deleteExpiredApprovalGrants(CHANGE_SYSTEM_ACTOR);

    expect(selectCalls).toBe(10);
    expect(deleted).toHaveLength(5000);
    expect(mockClientQuery.mock.calls.filter(([s]) => s === 'COMMIT')).toHaveLength(10);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });

  it('preserves already-committed batch deletions and logs a warning if a later batch fails', async () => {
    const batch1 = Array.from({ length: 500 }, (_, i) => fakeGrant(i + 1));
    const batch2 = [fakeGrant(501)];
    let selectCalls = 0;

    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      selectCalls += 1;
      return { rows: selectCalls === 1 ? batch1 : batch2 };
    });

    mockRevokeApprovalGrantRow.mockImplementation(async (_client, grant) => {
      if (String(grant.id) === batch2[0].id) throw new Error('simulated batch 2 failure');
      return { revokedGrantId: String(grant.id) };
    });

    const svc = new ChangeRevertService();
    const deleted = await svc.deleteExpiredApprovalGrants(CHANGE_SYSTEM_ACTOR);

    expect(deleted).toHaveLength(500);
    expect(mockClientQuery.mock.calls.filter(([s]) => s === 'COMMIT')).toHaveLength(1);
    expect(mockClientQuery.mock.calls.filter(([s]) => s === 'ROLLBACK')).toHaveLength(1);
    expect(mockLogCaughtWarning).toHaveBeenCalledTimes(1);
    expect(mockClientRelease).toHaveBeenCalledTimes(1);
  });
});
