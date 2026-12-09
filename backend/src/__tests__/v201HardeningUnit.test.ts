/**
 * Unit tests for V-201 N1-N3 hardening (cards aa3f2a58, 86bdd138):
 *  - N1: refs.phase / refs.project IDs derived only when viewer can read related Task/Phase
 *  - N2: bounded `needs` scan per page request (`MY_REQUEST_NEEDS_MAX_SCAN_BATCHES`)
 *  - N3: bearer `scope=subtree` pagination (`limit`, `cursor`) parser
 */

jest.mock('../services/ApprovalService', () => ({
  ...jest.requireActual('../services/ApprovalService'),
  approvalService: {
    listChain: jest.fn(),
    deciderLive: jest.fn(async () => true),
  },
}));

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: jest.fn(async () => new Set<string>()),
  },
}));

jest.mock('../services/ChangeRequestService', () => ({
  changeRequestService: {
    decidability: jest.fn(async () => ({ standing: null })),
  },
  changeRecordForRequester: jest.fn((r: unknown) => r),
}));

jest.mock('../db/connection', () => ({
  pool: {
    query: jest.fn(async () => ({ rows: [] })),
  },
}));

import { pool } from '../db/connection';
import { approvalService } from '../services/ApprovalService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { changeRequestService } from '../services/ChangeRequestService';
import {
  encodeMyRequestsCursor,
  listMyRequests,
  myRequestItems,
  MY_REQUEST_NEEDS_MAX_SCAN_BATCHES,
  MY_REQUEST_SUBTREE_LIMIT_DEFAULT,
  parseSubtreePaginationQuery,
} from '../services/MyRequestsService';

const VIEWER_ID = '11111111-1111-4111-8111-111111111111';
const TASK_READ = '22222222-2222-4222-8222-222222222222';
const TASK_SECRET = '33333333-3333-4333-8333-333333333333';
const PHASE_READ = '44444444-4444-4444-8444-444444444444';
const PHASE_SECRET = '55555555-5555-4555-8555-555555555555';
const PROJ_READ = '66666666-6666-4666-8666-666666666666';
const PROJ_SECRET = '77777777-7777-4777-8777-777777777777';

function baseRecord(id: string, relatedTaskId: string | null, relatedPhaseId?: string | null): any {
  return {
    id,
    kind: 'credential',
    status: 'pending',
    requestedAt: '2026-12-08T00:00:00.000Z',
    pendingExpiresAt: '2026-12-09T00:00:00.000Z',
    decidedAt: null,
    lapseReason: null,
    denialReason: null,
    requestedScopes: ['tasks:read'],
    requesterPrincipalId: VIEWER_ID,
    requesterHandle: 'viewer',
    requesterKind: 'service',
    requesterParentId: null,
    requesterParentHandle: null,
    chainRequestedAtText: '2026-12-08T00:00:00.000000Z',
    chainPendingExpiresAtText: '2026-12-09T00:00:00.000000Z',
    targetTaskId: null,
    accessRequest: {
      relatedTaskId,
      relatedPhaseId: relatedPhaseId ?? null,
      reason: 'Need access for task drill.',
      granteePrincipalId: VIEWER_ID,
      requestedTransport: 'api',
    },
  };
}

describe('V-201 N1-N3 hardening unit tests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('N1: unreadable related Task never leaks phase/project IDs into refs; readable Task resolves both', async () => {
    (pool.query as jest.Mock).mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM tasks')) {
        return {
          rows: [
            { id: TASK_READ, title: 'Readable task', phase_id: PHASE_READ, project_id: PROJ_READ },
            { id: TASK_SECRET, title: 'Secret task', phase_id: PHASE_SECRET, project_id: PROJ_SECRET },
          ],
        };
      }
      if (sql.includes('FROM phases')) {
        expect(params[0]).toEqual([PHASE_READ]);
        return { rows: [{ id: PHASE_READ, name: 'Readable phase', project_id: PROJ_READ }] };
      }
      if (sql.includes('FROM projects')) {
        expect(params[0]).toEqual([PROJ_READ]);
        return { rows: [{ id: PROJ_READ, name: 'Readable project' }] };
      }
      return { rows: [] };
    });
    (authorizationRepository.authorizedIds as jest.Mock).mockImplementation(
      async (_actor: unknown, type: string) => {
        if (type === 'task') return new Set([TASK_READ]);
        if (type === 'phase') return new Set([PHASE_READ]);
        if (type === 'project') return new Set([PROJ_READ]);
        return new Set();
      },
    );

    const items = await myRequestItems(
      { principalId: VIEWER_ID, handle: 'viewer', actor: { principalId: VIEWER_ID } as any, decider: null },
      [
        baseRecord('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', TASK_SECRET),
        baseRecord('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', TASK_READ),
      ],
    );

    expect(items[0].refs.task).toEqual({ id: TASK_SECRET, title: null });
    expect(items[0].refs.phase).toBeNull();
    expect(items[0].refs.project).toBeNull();
    expect(JSON.stringify(items[0])).not.toContain(PHASE_SECRET);
    expect(JSON.stringify(items[0])).not.toContain(PROJ_SECRET);

    expect(items[1].refs.task).toEqual({ id: TASK_READ, title: 'Readable task' });
    expect(items[1].refs.phase).toEqual({ id: PHASE_READ, title: 'Readable phase' });
    expect(items[1].refs.project).toEqual({ id: PROJ_READ, title: 'Readable project' });
  });

  it('N1: explicit relatedPhaseId on an unreadable Phase keeps phase.id with title:null and hides project', async () => {
    (pool.query as jest.Mock).mockImplementation(async (sql: string) => {
      if (sql.includes('FROM phases')) {
        return { rows: [{ id: PHASE_SECRET, name: 'Secret phase', project_id: PROJ_SECRET }] };
      }
      return { rows: [] };
    });
    (authorizationRepository.authorizedIds as jest.Mock).mockResolvedValue(new Set<string>());

    const items = await myRequestItems(
      { principalId: VIEWER_ID, handle: 'viewer', actor: { principalId: VIEWER_ID } as any, decider: null },
      [baseRecord('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', null, PHASE_SECRET)],
    );

    expect(items[0].refs.task).toBeNull();
    expect(items[0].refs.phase).toEqual({ id: PHASE_SECRET, title: null });
    expect(items[0].refs.project).toBeNull();
    expect(JSON.stringify(items[0])).not.toContain(PROJ_SECRET);
  });

  it('N2: needs scan stops cleanly at maxScanBatches and advances nextCursor to the last scanned row', async () => {
    expect(MY_REQUEST_NEEDS_MAX_SCAN_BATCHES).toBe(10);
    let callNum = 0;
    (approvalService.listChain as jest.Mock).mockImplementation(async (_root: string, q: { limit: number }) => {
      callNum += 1;
      // All returned rows belong to the opposite `needs` arm (decidable=false when asking needs=me).
      return Array.from({ length: q.limit }, (_, idx) => {
        const n = (callNum - 1) * q.limit + idx + 1;
        const suffix = String(n).padStart(12, '0');
        const rec = baseRecord(`bbbbbbbb-bbbb-4bbb-8bbb-${suffix}`, null);
        rec.chainPendingExpiresAtText = `2026-12-09T00:00:${String(n).padStart(2, '0')}.000000Z`;
        return rec;
      });
    });
    (changeRequestService.decidability as jest.Mock).mockResolvedValue({ standing: null });

    const page = await listMyRequests(
      {
        principalId: VIEWER_ID,
        handle: 'viewer',
        actor: { principalId: VIEWER_ID } as any,
        decider: { isRoot: false, administratorOk: false, authMethod: 'session' },
      },
      { status: 'open', needs: 'me', limit: 5, cursor: null },
      { scanBatchSize: 2, maxScanBatches: 3 },
    );

    expect(approvalService.listChain).toHaveBeenCalledTimes(3);
    expect(page.approvals).toEqual([]);
    expect(page.nextCursor).toBe(
      encodeMyRequestsCursor('2026-12-09T00:00:06.000000Z', 'bbbbbbbb-bbbb-4bbb-8bbb-000000000006'),
    );
  });

  it('N3: parseSubtreePaginationQuery validates limit (1..200) and cursor', () => {
    expect(parseSubtreePaginationQuery({})).toEqual({
      ok: true, limit: MY_REQUEST_SUBTREE_LIMIT_DEFAULT, cursor: null,
    });
    const cursor = encodeMyRequestsCursor('2026-12-08T01:02:03.000000Z', VIEWER_ID);
    expect(parseSubtreePaginationQuery({ limit: '25', cursor })).toEqual({
      ok: true,
      limit: 25,
      cursor: { at: '2026-12-08T01:02:03.000000Z', id: VIEWER_ID },
    });
    expect(parseSubtreePaginationQuery({ limit: '0' }).ok).toBe(false);
    expect(parseSubtreePaginationQuery({ limit: '201' }).ok).toBe(false);
    expect(parseSubtreePaginationQuery({ limit: '01' }).ok).toBe(false);
    expect(parseSubtreePaginationQuery({ limit: ['5'] }).ok).toBe(false);
    expect(parseSubtreePaginationQuery({ cursor: '' }).ok).toBe(false);
    expect(parseSubtreePaginationQuery({ cursor: 'not-a-cursor' }).ok).toBe(false);
  });
});
