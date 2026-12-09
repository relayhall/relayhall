import { TaskManagerDB } from '../services/TaskManagerDB';
import { connectorSelectabilityService } from '../services/ConnectorSelectabilityService';
import { taskContentConsentService } from '../services/TaskContentConsentService';
import { executionDriftService } from '../services/ExecutionDriftService';
// Card e8abb985 OL-2: these SQL fakes answer nothing about descriptor versions; the drift
// gate itself is proven on live PostgreSQL (optionLifecycleLive.test.ts), so it is stubbed
// to "no role needs adjustment" here, exactly as the selection check is.
beforeEach(() => {
  jest.spyOn(executionDriftService, 'blockingRolesForTask').mockResolvedValue([]);
});

const mockQuery = jest.fn();

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: any[]) => mockQuery(...args),
    // RH-P3.C1: transactional writes (claimTask & co.) ride a client. The
    // shim absorbs BEGIN/COMMIT/ROLLBACK and the feed emission so the
    // positional mockQuery expectations keep addressing the pinned queries.
    connect: jest.fn(async () => ({
      query: (...args: any[]) => {
        const sql = String(args[0]);
        // Claim now locks first and reads a fresh decision-time Task snapshot.
        // This legacy transaction shim supplies those reads; new authority is
        // measured in assignedClaimLive against actual PostgreSQL.
        if (sql === 'SELECT id FROM tasks WHERE id=$1 FOR UPDATE' || sql.startsWith('SELECT t.*, e.epoch::text')) {
          return Promise.resolve({rows: [{id: args[1][0], owner_principal_id: null}]});
        }
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK'
          || sql.includes('pg_advisory_xact_lock') || sql.startsWith('INSERT INTO feed_events')
          || sql.trim().startsWith('INSERT INTO task_stream_entries')) {
          return Promise.resolve({ rows: [] });
        }
        // Card 3fc32dd1: a claim that assigns writes its task.claim row on
        // this client; the shim answers the ledger insert so the positional
        // expectations keep addressing the pinned claim queries.
        if (sql.includes('INSERT INTO audit_events')) {
          return Promise.resolve({ rows: [{ id: 'audit-row', occurred_at: '2026-10-08T00:00:00.000Z', action: 'task.claim',
            outcome: 'success', actor_handle: 'system', auth_method: 'system', resource_type: 'task', resource_id: args[1]?.[7] ?? null }] });
        }
        return mockQuery(...args);
      },
      release: jest.fn(),
    })),
  },
}));

const baseRow = {
  id: '1ad5375c-2f1d-4768-a71c-864f6edfeee7',
  title: 'Dependency picker fix',
  description: 'Fix dependency search',
  status: 'todo',
  priority: 'high',
  project_id: null,
  thinking_budget: 'high',
  thinking_auto_estimated: false,
  model: null,
  execution_mode: 'interactive',
  auto_start: true,
  blocked_reason: null,
  status_reason: null,
  attempt_count: 0,
  parent_id: null,
  personality_id: null,
  created_at: '2026-04-10T00:00:00.000Z',
  updated_at: '2026-04-10T00:00:00.000Z',
  started_at: null,
  completed_at: null,
  archived_at: null,
  at_slug: null,
  at_name: null,
  at_color: null,
  at_category: null,
};

describe('TaskManagerDB queryTasks search', () => {
  let taskManager: TaskManagerDB;

  beforeEach(() => {
    taskManager = new TaskManagerDB();
    mockQuery.mockReset();
  });

  function mockHydrateQueries() {
    mockQuery
      .mockResolvedValueOnce({ rows: [baseRow] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
  }

  test('searches by title fragments, excludes the current task, and ranks exact matches first', async () => {
    mockHydrateQueries();

    const tasks = await taskManager.queryTasks({
      q: 'dependency picker',
      excludeTaskId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    });

    expect(tasks).toHaveLength(1);

    const [query, params] = mockQuery.mock.calls[0];
    expect(query).toContain('t.status <> \'archived\'');
    expect(query).toContain('t.title ILIKE');
    expect(query).toContain('t.id::text ILIKE');
    expect(query).toContain('REPLACE(LOWER(t.id::text), \'-\', \'\') LIKE');
    expect(query).toContain('LEFT(REPLACE(LOWER(t.id::text), \'-\', \'\'), 8)');
    expect(query).toContain('LOWER(t.title) =');
    expect(query).toContain('t.id <>');
    // V-72 C1 (fc7ebe9f): the unscoped reader takes no window; paging belongs
    // to queryReadableTasks, which cuts it over admitted rows only.
    expect(query).not.toMatch(/\bLIMIT\b|\bOFFSET\b/);
    expect(params).toEqual([
      '%dependency picker%',
      '%dependency picker%',
      'dependency picker',
      'dependency picker',
      'dependen',
      'dependency picker',
      'dependency picker%',
      '%dependency picker%',
      'dependency picker%',
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    ]);
  });

  test('normalizes hyphenless and short id searches', async () => {
    mockHydrateQueries();

    await taskManager.queryTasks({ q: '1ad5375c2f1d4768a71c864f6edfeee7' });

    let [, params] = mockQuery.mock.calls[0];
    expect(params[0]).toBe('%1ad5375c2f1d4768a71c864f6edfeee7%');
    expect(params[1]).toBe('%1ad5375c2f1d4768a71c864f6edfeee7%');
    expect(params[2]).toBe('1ad5375c2f1d4768a71c864f6edfeee7');
    expect(params[3]).toBe('1ad5375c2f1d4768a71c864f6edfeee7');
    expect(params[4]).toBe('1ad5375c');

    mockQuery.mockReset();
    mockHydrateQueries();

    await taskManager.queryTasks({ q: '1ad5375c' });

    [, params] = mockQuery.mock.calls[0];
    expect(params[0]).toBe('%1ad5375c%');
    expect(params[1]).toBe('%1ad5375c%');
    expect(params[2]).toBe('1ad5375c');
    expect(params[3]).toBe('1ad5375c');
    expect(params[4]).toBe('1ad5375c');
  });
});

describe('TaskManagerDB getCurrentTask', () => {
  beforeEach(() => mockQuery.mockReset());

  test('returns the most recently updated in-progress task', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ ...baseRow, status: 'in-progress' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const task = await new TaskManagerDB().getCurrentTask();
    expect(task?.id).toBe(baseRow.id);

    const [query, params] = mockQuery.mock.calls[0];
    expect(query).toContain('WHERE t.status = $1');
    expect(query).toContain('ORDER BY t.updated_at DESC');
    expect(query).toContain('LIMIT 1');
    expect(params).toEqual(['in-progress']);
  });

  test('returns null when no task is in progress', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(new TaskManagerDB().getCurrentTask()).resolves.toBeNull();
  });
});

describe('TaskManagerDB claim eligibility', () => {
  afterEach(() => jest.restoreAllMocks());
  beforeEach(() => {
    jest.spyOn(connectorSelectabilityService, 'invalidRolesForTask').mockResolvedValue([]);
    jest.spyOn(taskContentConsentService, 'assertTaskRoleConfirmedWithin').mockResolvedValue(undefined);
    jest.spyOn(taskContentConsentService, 'recordClaimFingerprintsWithin').mockResolvedValue(undefined);
    mockQuery.mockReset();
    // C2 added a readiness sync inside the claim transaction. This suite
    // mocks the pool query-by-query, so an unqueued call would otherwise
    // return undefined and crash on `.rows`. A default keeps the queued
    // sequence and every index-based assertion below exactly as they were.
    mockQuery.mockResolvedValue({ rows: [] });
  });

  function mockIdentityColumns() {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ present: 1 }] })
      .mockResolvedValueOnce({ rows: [{ present: 1 }] });
  }

  test('claims only armed tasks whose semantic dependencies are complete', async () => {
    mockIdentityColumns();
    mockQuery.mockResolvedValueOnce({ rows: [{ id: baseRow.id }] });

    await expect(new TaskManagerDB().claimTask(baseRow.id, 'principal-id')).resolves.toBe('claimed');
    const [query] = mockQuery.mock.calls[2];
    expect(query).toContain('AND auto_start = TRUE');
    expect(query).toContain("prerequisite.status = 'completed'");
    expect(query).toContain("prerequisite.archive_disposition = 'completed'");
  });

  test('returns a typed unarmed result for parked tasks', async () => {
    mockIdentityColumns();
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ owner_principal_id: null, auto_start: false, verifier_principal_id: null, dependency_blocked: false }] });

    await expect(new TaskManagerDB().claimTask(baseRow.id, 'principal-id')).resolves.toBe('unarmed');
  });

  test('returns a typed dependency-blocked result', async () => {
    mockIdentityColumns();
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ owner_principal_id: null, auto_start: true, verifier_principal_id: null, dependency_blocked: true }] });

    await expect(new TaskManagerDB().claimTask(baseRow.id, 'principal-id')).resolves.toBe('dependency_blocked');
  });

  // Machinery queue 9b761f09 item (4): the claim catch-all answers 'unavailable'
  // (the route's unchanged 503) for ANY database error, so the log line is the
  // only place the real cause shows. It must name the class and the closed-set
  // code, and never the driver message or a bound parameter.
  test('a database failure during claim is unavailable and logs only class and code', async () => {
    const { DatabaseError } = require('pg');
    const secretish = 'rh_live_canary.SHOULD-NOT-APPEAR';
    const timeout = Object.assign(
      new DatabaseError(`canceling statement due to statement timeout; param ${secretish}`, 0, 'error'),
      { code: '57014', detail: `Key (id)=(${secretish})`, parameters: [secretish] },
    );
    mockIdentityColumns();
    mockQuery.mockRejectedValueOnce(timeout);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(new TaskManagerDB().claimTask(baseRow.id, secretish)).resolves.toBe('unavailable');
      const lines = errorSpy.mock.calls.map((call) => call.map(String).join(' '));
      const claimLines = lines.filter((line) => line.startsWith('[TaskManagerDB] claimTask failed:'));
      expect(claimLines).toHaveLength(1);
      expect(claimLines[0]).toMatch(/\[class=DatabaseError code=DB_STATEMENT_TIMEOUT id=[0-9a-f-]{36}\]$/);
      for (const line of lines) {
        expect(line).not.toContain(secretish);
        expect(line).not.toContain('canceling statement');
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
