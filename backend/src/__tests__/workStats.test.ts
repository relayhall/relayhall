/**
 * Stats & Analytics v2, slice S4 (card 529a9c61, owner request E1415, design
 * v0.2 sections 2.3, 3, 5, 7 and 7.1): parameter parsing, subject
 * concealment, overlap detection, rollup-day classification and cache key
 * determinism for GET /stats/work and GET /stats/compare, measured without
 * PostgreSQL. Live SQL, four-plane parity and C3/C4 end-to-end assertions run
 * against PostgreSQL 16 in workStatsLive.test.ts.
 */
import {
  classifyWorkDays,
  compareCacheKey,
  parseCompareParams,
  parseWorkParams,
  resolveCompareSubjects,
  workStatsCacheKey,
  type WorkDayInfo,
} from '../services/WorkStatsService';
import {
  statsScopeFromOwn,
  SUBJECT_NOT_FOUND,
  type StatsSubjectStore,
} from '../services/StatsAudience';

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_C = '33333333-3333-4333-8333-333333333333';
const CONNECTOR = '44444444-4444-4444-8444-444444444444';
const PROJECT = '55555555-5555-4555-8555-555555555555';
const GROUP_1 = '66666666-6666-4666-8666-666666666666';
const GROUP_2 = '77777777-7777-4777-8777-777777777777';

describe('parseWorkParams: range, by, and filters', () => {
  test('defaults to range=30d, by=metric, empty filters', () => {
    const parsed = parseWorkParams({});
    expect(parsed).toEqual({
      ok: true,
      value: {
        range: '30d',
        by: 'metric',
        filters: {
          accountIds: [],
          groupIds: [],
          connectorId: null,
          model: null,
          harness: null,
          projectId: null,
          action: null,
        },
      },
    });
  });

  test('accepts every valid range, by, project and action', () => {
    const parsed = parseWorkParams({
      range: '7d',
      by: 'project',
      account: ACCOUNT_A.toUpperCase(),
      group: GROUP_1,
      connector: CONNECTOR,
      project: PROJECT.toUpperCase(),
      action: 'relayhall_task_claim',
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        range: '7d',
        by: 'project',
        filters: {
          accountIds: [ACCOUNT_A],
          groupIds: [GROUP_1],
          connectorId: CONNECTOR,
          model: null,
          harness: null,
          projectId: PROJECT,
          action: 'relayhall_task_claim',
        },
      },
    });
  });

  test.each([
    [{ range: '14d' }],
    [{ by: 'harness' }],
    [{ by: 'model' }],
    [{ project: 'not-a-uuid' }],
    [{ project: [PROJECT, PROJECT] }],
    [{ action: 'task_claim' }],
    [{ action: 'relayhall_BadTool' }],
    [{ account: 'bad' }],
  ])('400 INVALID_STATS_PARAMETER for %j', (query) => {
    expect(parseWorkParams(query)).toMatchObject({
      ok: false,
      status: 400,
      code: 'INVALID_STATS_PARAMETER',
    });
  });
});

describe('parseCompareParams and resolveCompareSubjects', () => {
  test('parses 2-6 subjects, de-duplicating case-insensitively while preserving order', () => {
    const parsed = parseCompareParams({
      subject: [`account:${ACCOUNT_B.toUpperCase()},group:${GROUP_1}`, `account:${ACCOUNT_B}`],
      range: '7d',
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        range: '7d',
        subjects: [
          { raw: `account:${ACCOUNT_B}`, kind: 'account', id: ACCOUNT_B },
          { raw: `group:${GROUP_1}`, kind: 'group', id: GROUP_1 },
        ],
      },
    });
  });

  test.each([
    [{}],
    [{ subject: `account:${ACCOUNT_A}` }],
    [{ subject: [`account:${ACCOUNT_A}`, `account:${ACCOUNT_A}`] }],
    [{ subject: Array.from({ length: 7 }, (_, i) => `account:11111111-1111-4111-8111-00000000000${i}`) }],
    [{ subject: [ACCOUNT_A, ACCOUNT_B] }],
    [{ subject: [`project:${PROJECT}`, `account:${ACCOUNT_A}`] }],
    [{ subject: ['account:bad', `account:${ACCOUNT_A}`] }],
    [{ subject: [`account:${ACCOUNT_A}`, `account:${ACCOUNT_B}`], range: '10d' }],
  ])('400 INVALID_STATS_PARAMETER for %j', (query) => {
    expect(parseCompareParams(query)).toMatchObject({
      ok: false,
      status: 400,
      code: 'INVALID_STATS_PARAMETER',
    });
  });

  test('OWN tier: any valid compare (2-6 subjects) answers byte-identical 404 without reading the store', async () => {
    const store: StatsSubjectStore & { calls: number } = {
      calls: 0,
      async query() {
        store.calls += 1;
        return { rows: [] };
      },
    };
    const own = statsScopeFromOwn({ kind: 'account', accountId: ACCOUNT_A });
    const parsedA = parseCompareParams({ subject: [`account:${ACCOUNT_A}`, `account:${ACCOUNT_B}`] });
    const parsedB = parseCompareParams({ subject: [`account:${ACCOUNT_A}`, `group:${GROUP_1}`] });
    const parsedC = parseCompareParams({ subject: [`account:${ACCOUNT_B}`, `account:${ACCOUNT_C}`] });
    if (!parsedA.ok || !parsedB.ok || !parsedC.ok) throw new Error('unexpected parse failure');

    const [rA, rB, rC] = await Promise.all([
      resolveCompareSubjects(own, parsedA.value.subjects, store),
      resolveCompareSubjects(own, parsedB.value.subjects, store),
      resolveCompareSubjects(own, parsedC.value.subjects, store),
    ]);
    expect(JSON.stringify(rA)).toBe(JSON.stringify(SUBJECT_NOT_FOUND));
    expect(JSON.stringify(rB)).toBe(JSON.stringify(SUBJECT_NOT_FOUND));
    expect(JSON.stringify(rC)).toBe(JSON.stringify(SUBJECT_NOT_FOUND));
    expect(store.calls).toBe(0);
  });

  test('ESTATE tier: detects missing subjects (404) and computes overlap flag cleanly', async () => {
    const estate = statsScopeFromOwn({ kind: 'root' });
    const store: StatsSubjectStore = {
      async query(sql, params) {
        if (sql.includes('FROM principals')) {
          const ids = params[0] as string[];
          return {
            rows: ids
              .filter((id) => id === ACCOUNT_A || id === ACCOUNT_B)
              .map((id) => ({ id, handle: `h-${id.slice(0, 4)}`, display_name: `Name ${id.slice(0, 4)}` })),
          };
        }
        if (sql.includes('FROM groups')) {
          const ids = params[0] as string[];
          return {
            rows: ids
              .filter((id) => id === GROUP_1 || id === GROUP_2)
              .map((id) => ({ id, name: id === GROUP_1 ? 'Alpha' : 'Beta' })),
          };
        }
        if (sql.includes('FROM group_members')) {
          return {
            rows: [
              { group_id: GROUP_1, account_principal_id: ACCOUNT_A },
              { group_id: GROUP_1, account_principal_id: ACCOUNT_B },
              { group_id: GROUP_2, account_principal_id: ACCOUNT_B },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const missing = parseCompareParams({ subject: [`account:${ACCOUNT_A}`, `account:${ACCOUNT_C}`] });
    if (!missing.ok) throw new Error('unexpected');
    expect(JSON.stringify(await resolveCompareSubjects(estate, missing.value.subjects, store)))
      .toBe(JSON.stringify(SUBJECT_NOT_FOUND));

    const overlappingGroups = parseCompareParams({ subject: [`group:${GROUP_1}`, `group:${GROUP_2}`] });
    if (!overlappingGroups.ok) throw new Error('unexpected');
    const resolvedOverlap = await resolveCompareSubjects(estate, overlappingGroups.value.subjects, store);
    expect(resolvedOverlap).toMatchObject({
      ok: true,
      value: {
        overlap: true,
        subjects: [
          { kind: 'group', id: GROUP_1, label: 'Alpha', memberCount: 2 },
          { kind: 'group', id: GROUP_2, label: 'Beta', memberCount: 1 },
        ],
      },
    });

    const accountPlusMemberGroup = parseCompareParams({ subject: [`account:${ACCOUNT_A}`, `group:${GROUP_1}`] });
    if (!accountPlusMemberGroup.ok) throw new Error('unexpected');
    const resolvedAcctOverlap = await resolveCompareSubjects(estate, accountPlusMemberGroup.value.subjects, store);
    expect(resolvedAcctOverlap).toMatchObject({ ok: true, value: { overlap: true } });

    const disjoint = parseCompareParams({ subject: [`account:${ACCOUNT_A}`, `group:${GROUP_2}`] });
    if (!disjoint.ok) throw new Error('unexpected');
    const resolvedDisjoint = await resolveCompareSubjects(estate, disjoint.value.subjects, store);
    expect(resolvedDisjoint).toMatchObject({ ok: true, value: { overlap: false } });
  });
});

describe('classifyWorkDays and cache keys', () => {
  test('marks frozen, backfilled, live, unrecorded and gap days accurately across short and long ranges', () => {
    const written = new Map<string, 'frozen' | 'backfilled'>([
      ['2026-12-03', 'backfilled'],
      ['2026-12-04', 'frozen'],
      ['2026-12-05', 'frozen'],
    ]);
    const gaps = new Set(['2026-12-03']);
    const state = {
      recordedFrom: '2026-12-04',
      frozenThrough: '2026-12-05',
      backfilledThrough: '2026-12-03',
      consecutiveFailures: 0,
    };
    const days = classifyWorkDays({
      dayList: ['2026-11-28', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'],
      requiresRollup: true,
      state,
      writtenDays: written,
      gapDays: gaps,
    });
    expect(days).toEqual<WorkDayInfo[]>([
      { day: '2026-11-28', origin: 'unrecorded', gap: false },
      { day: '2026-12-02', origin: 'live', gap: false },
      { day: '2026-12-03', origin: 'backfilled', gap: true },
      { day: '2026-12-04', origin: 'frozen', gap: false },
      { day: '2026-12-05', origin: 'frozen', gap: false },
      { day: '2026-12-06', origin: 'live', gap: false },
    ]);

    // Short ranges (24h/7d) fall back to live for unwritten days even before recordedFrom.
    const shortDays = classifyWorkDays({
      dayList: ['2026-12-02', '2026-12-04', '2026-12-06'],
      requiresRollup: false,
      state,
      writtenDays: written,
      gapDays: gaps,
    });
    expect(shortDays).toEqual<WorkDayInfo[]>([
      { day: '2026-12-02', origin: 'live', gap: false },
      { day: '2026-12-04', origin: 'frozen', gap: false },
      { day: '2026-12-06', origin: 'live', gap: false },
    ]);
  });

  test('C3 cache keys separate estate vs own even when filtering to the same Account', () => {
    const estate = statsScopeFromOwn({ kind: 'root' });
    const own = statsScopeFromOwn({ kind: 'account', accountId: ACCOUNT_A });
    const filters = {
      accountIds: [ACCOUNT_A],
      groupIds: [],
      connectorId: null,
      model: null,
      harness: null,
      projectId: PROJECT,
      action: 'relayhall_task_claim',
    };
    expect(workStatsCacheKey(estate, '30d', 'metric', filters))
      .not.toBe(workStatsCacheKey(own, '30d', 'metric', { ...filters, accountIds: null }));
    expect(compareCacheKey(estate, '30d', [
      { kind: 'account', id: ACCOUNT_A, accountIds: [ACCOUNT_A] },
      { kind: 'group', id: GROUP_1, accountIds: [ACCOUNT_B, ACCOUNT_A] },
    ])).toBe(compareCacheKey(estate, '30d', [
      { kind: 'account', id: ACCOUNT_A, accountIds: [ACCOUNT_A] },
      { kind: 'group', id: GROUP_1, accountIds: [ACCOUNT_A, ACCOUNT_B] },
    ]));
  });
});
