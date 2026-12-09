/**
 * Card bb88d00b / V-85 [2087399]: NativeReviewService.pull keyset pagination
 * past >50 stale/ineligible pending review requests.
 */
import { NativeReviewService } from '../services/NativeReviewService';
import { ForbiddenFault, ConflictFault } from '../utils/httpErrors';

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const VERIFIER_ID = '22222222-2222-4222-8222-222222222222';
const VALID_ID_1 = '33333333-3333-4333-8333-333333333356';
const VALID_ID_2 = '33333333-3333-4333-8333-333333333357';

function rowId(index: number): string {
  return `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`;
}

function taskId(index: number): string {
  return `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`;
}

describe('NativeReviewService.pull admitThenPage keyset window', () => {
  it('pages past 55 ineligible rows failing this.current and returns eligible rows #56 and #57', async () => {
    const batch1 = Array.from({ length: 50 }, (_, i) => ({
      id: rowId(i + 1),
      task_id: taskId(i + 1),
      created_key: `2026-12-01T00:00:${String(i).padStart(2, '0')}.000001Z`,
    }));
    const batch2 = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: rowId(51 + i),
        task_id: taskId(51 + i),
        created_key: `2026-12-01T00:01:${String(i).padStart(2, '0')}.000001Z`,
      })),
      { id: VALID_ID_1, task_id: taskId(56), created_key: '2026-12-01T00:02:00.000001Z' },
      { id: VALID_ID_2, task_id: taskId(57), created_key: '2026-12-01T00:02:01.000001Z' },
    ];

    const poolQueries: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        poolQueries.push({ sql, params });
        if (params.length === 3) return { rows: batch1 };
        return { rows: batch2 };
      }),
      connect: jest.fn(async () => ({
        query: jest.fn(async (sql: string, params?: unknown[]) => {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SET LOCAL')) {
            return { rows: [] };
          }
          if (sql.startsWith('SELECT * FROM tasks WHERE id=$1')) {
            return { rows: [{ id: params?.[0], status: 'review', verifier_principal_id: VERIFIER_ID }] };
          }
          if (sql.startsWith('SELECT * FROM task_native_reviews WHERE id=$1')) {
            const id = String(params?.[0]);
            return {
              rows: [{
                id,
                task_id: id === VALID_ID_1 ? taskId(56) : id === VALID_ID_2 ? taskId(57) : taskId(1),
                service_id: SERVICE_ID,
                descriptor_version: 1,
                verifier_principal_id: VERIFIER_ID,
                state: 'pending',
                review_scope: {},
                input_digest: 'digest',
                criteria: [],
                report_ids: [],
                lease_expires_at: null,
                request_expires_at: '2099-01-01T00:00:00.000Z',
                created_at: '2026-12-01T00:02:00.000Z',
                finished_at: null,
                review_attempt_id: null,
                verdict: null,
              }],
            };
          }
          return { rows: [] };
        }),
        release: jest.fn(),
      })),
    };

    const service = new NativeReviewService(pool as any);
    jest.spyOn(service as any, 'current').mockImplementation(async (_client: any, _task: any, request: any) => {
      if (request.id === VALID_ID_1) return {};
      if (request.id === VALID_ID_2) return {};
      if (request.id.endsWith('1')) throw new ForbiddenFault('Review input Reports are restricted');
      throw new ConflictFault('Capability mismatch');
    });

    const pulled = await service.pull(SERVICE_ID, { principalId: VERIFIER_ID, handle: 'verifier' } as any);
    expect(pulled.map((r) => r.id)).toEqual([VALID_ID_1, VALID_ID_2]);
    expect(poolQueries).toHaveLength(2);
    expect(poolQueries[0].sql).toContain('JOIN tasks t ON t.id = nr.task_id');
    expect(poolQueries[0].sql).toContain('t.verifier_principal_id = nr.verifier_principal_id');
    expect(poolQueries[0].sql).toContain("t.status = 'review'");
    expect(poolQueries[0].sql).toContain('t.archived_at IS NULL');
    expect(poolQueries[1].sql).toContain('(nr.created_at, nr.id) > ($3::timestamptz, $4::uuid)');
    expect(poolQueries[1].params.slice(2, 4)).toEqual([batch1[49].created_key, batch1[49].id]);
  });
});
