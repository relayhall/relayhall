/**
 * Stats & Analytics v2, slices S1 and S2 (card 529a9c61, owner request E1415,
 * design v0.2 sections 2.1-2.3 and 7.1): the audience decision, the filter
 * parse, the subject concealment and the slice renderer, measured without a
 * database. What a real credential reads on the real routes (sessions,
 * presence, coverage, totals, the cache) is measured against PostgreSQL in
 * statsAudienceLive.test.ts.
 *
 * The administrator BEARER predicate itself (E612) is not restated or
 * re-measured here: it is mocked to each of its two answers, so this file
 * measures what statsAudienceFor DOES with it. Its own truth table is the
 * existing knowledgeAdministratorBearerLive suite; the live suite here runs
 * the real one end to end.
 */
const bearerOutcome = { ok: false } as { ok: boolean };
jest.mock('../utils/administratorSession', () => {
  const actual = jest.requireActual('../utils/administratorSession');
  return {
    ...actual,
    administratorBearerOf: jest.fn(async () => (bearerOutcome.ok
      ? { ok: true, accountId: 'x', via: 'main' }
      : { ok: false, reason: 'not an administrator bearer' })),
  };
});

import type { AuthRequest } from '../middleware/auth';
import {
  parseStatsFilters,
  renderStatsSliceSql,
  resolveStatsFilters,
  rollupColumns,
  ENVELOPE_COLUMNS,
  NO_STATS_FILTERS,
  STATS_MAX_ACCOUNT_FILTERS,
  STATS_MAX_GROUP_FILTERS,
  statsAudienceFor,
  statsAudienceKey,
  statsAudienceLabel,
  statsFilterDigest,
  statsScopeFromOwn,
  SUBJECT_NOT_FOUND,
  type StatsFilterRequest,
  type StatsSubjectStore,
} from '../services/StatsAudience';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CONNECTOR = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';

function request(overrides: Partial<AuthRequest> & { actorScopes?: string[]; chain?: Array<{ principalId: string; kind: string; role: string | null }> }): AuthRequest {
  const principalId = overrides.principal?.id ?? ACCOUNT;
  const links = overrides.chain ?? null;
  return {
    authMethod: overrides.authMethod,
    userId: 'someone',
    principal: overrides.principal ?? { id: ACCOUNT, kind: 'human', role: 'user', status: 'active' },
    sessionRole: overrides.sessionRole ?? null,
    scopes: overrides.actorScopes ?? ['services:read'],
    authorizationActor: {
      principalId: String(principalId),
      handle: 'someone',
      role: null,
      scopes: overrides.actorScopes ?? ['services:read'],
      authenticated: true,
      delegation: links ? {
        links: links.map((link, index) => ({
          principalId: link.principalId, kind: link.kind, role: link.role,
          parentPrincipalId: index + 1 < links.length ? links[index + 1].principalId : null, boundTaskId: null,
        })),
      } : null,
    },
  } as unknown as AuthRequest;
}

describe('statsAudienceFor: two tiers, decided from the authentication', () => {
  beforeEach(() => { bearerOutcome.ok = false; });

  test('root (the sentinel) is the estate, via root', async () => {
    const decided = await statsAudienceFor(request({ authMethod: 'session', actorScopes: ['root'] }));
    expect(decided?.statsScope).toMatchObject({ kind: 'estate', via: 'root' });
    expect(decided?.ownScope).toEqual({ kind: 'root' });
  });

  test.each(['admin', 'operator', 'orchestrator'])('an %s LOGIN SESSION is the estate; its own scope stays its Account', async (role) => {
    const decided = await statsAudienceFor(request({
      authMethod: 'session', sessionRole: role, principal: { id: ACCOUNT, kind: 'human', role, status: 'active' } as never,
    }));
    expect(decided?.statsScope).toMatchObject({ kind: 'estate', via: 'administrator-session' });
    // 623632b0: the session-family scope is NOT widened.
    expect(decided?.ownScope).toEqual({ kind: 'account', accountId: ACCOUNT });
  });

  test.each(['user', 'editor', 'viewer', 'reviewer'])('a %s login session is its own Account', async (role) => {
    const decided = await statsAudienceFor(request({
      authMethod: 'session', sessionRole: role, principal: { id: ACCOUNT, kind: 'human', role, status: 'active' } as never,
    }));
    expect(decided?.statsScope).toMatchObject({ kind: 'account', accountId: ACCOUNT });
    expect(statsAudienceLabel(decided!.statsScope)).toBe('own');
  });

  test('a bearer the E612 predicate admits is the estate; its own scope stays the chain head', async () => {
    bearerOutcome.ok = true;
    const decided = await statsAudienceFor(request({
      authMethod: 'principal_api_key', principal: { id: CONNECTOR, kind: 'service', status: 'active' } as never,
      chain: [{ principalId: CONNECTOR, kind: 'service', role: null }, { principalId: ACCOUNT, kind: 'human', role: 'admin' }],
    }));
    expect(decided?.statsScope).toMatchObject({ kind: 'estate', via: 'administrator-bearer' });
    expect(decided?.ownScope).toEqual({ kind: 'account', accountId: ACCOUNT });
  });

  test('a bearer the E612 predicate refuses (an Agent, a plain Connector, a non-administrator) is its own Account', async () => {
    bearerOutcome.ok = false;
    const decided = await statsAudienceFor(request({
      authMethod: 'principal_api_key', principal: { id: CONNECTOR, kind: 'agent', status: 'active' } as never,
      chain: [{ principalId: CONNECTOR, kind: 'agent', role: null }, { principalId: ACCOUNT, kind: 'human', role: 'admin' }],
    }));
    expect(decided?.statsScope).toMatchObject({ kind: 'account', accountId: ACCOUNT });
  });

  test('an administrator ROLE on a bearer is never the session arm: the bearer predicate decides', async () => {
    bearerOutcome.ok = false;
    const decided = await statsAudienceFor(request({
      authMethod: 'principal_api_key', sessionRole: 'admin', principal: { id: ACCOUNT, kind: 'human', role: 'admin', status: 'active' } as never,
    }));
    expect(decided?.statsScope.kind).toBe('account');
  });

  test('the legacy API key and the reports key are never the estate', async () => {
    for (const authMethod of ['api_key', 'reports_key']) {
      const decided = await statsAudienceFor(request({
        authMethod: authMethod as never, principal: { id: ACCOUNT, kind: 'human', role: 'admin', status: 'active' } as never,
      }));
      expect(decided?.statsScope.kind).toBe('account');
    }
  });

  test('an unauthenticated caller is refused (null), never narrowed to nothing', async () => {
    const req = request({ authMethod: 'session' });
    (req.authorizationActor as { authenticated: boolean }).authenticated = false;
    expect(await statsAudienceFor(req)).toBeNull();
  });

  test('cache audience keys: one shared estate entry, one per Account', () => {
    expect(statsAudienceKey(statsScopeFromOwn({ kind: 'root' }))).toBe('estate');
    expect(statsAudienceKey(statsScopeFromOwn({ kind: 'account', accountId: ACCOUNT }))).toBe(`account:${ACCOUNT}`);
  });
});

describe('parseStatsFilters: shape only, the same answer on every tier', () => {
  const ok = (query: Record<string, unknown>): StatsFilterRequest => {
    const parsed = parseStatsFilters(query);
    if (!parsed.ok) throw new Error(`refused: ${parsed.error}`);
    return parsed.value;
  };

  test('lists accept commas and repeats, de-duplicate, lower-case and sort', () => {
    const value = ok({ account: [`${OTHER.toUpperCase()},${ACCOUNT}`, ACCOUNT], group: GROUP });
    expect(value.accountIds).toEqual([ACCOUNT, OTHER].sort());
    expect(value.groupIds).toEqual([GROUP]);
  });

  test.each([
    [{ account: 'not-a-uuid' }],
    [{ group: '1234' }],
    [{ connector: 'nope' }],
    [{ harness: 'Bad Product!' }],
    [{ model: 'x\u0007y' }],
    [{ model: 'm'.repeat(201) }],
    [{ connector: [CONNECTOR, CONNECTOR] }],
    [{ account: Array.from({ length: STATS_MAX_ACCOUNT_FILTERS + 1 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`) }],
    [{ group: Array.from({ length: STATS_MAX_GROUP_FILTERS + 1 }, (_, i) => `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`) }],
  ])('400 INVALID_STATS_PARAMETER for %j', (query) => {
    const parsed = parseStatsFilters(query);
    expect(parsed).toMatchObject({ ok: false, status: 400, code: 'INVALID_STATS_PARAMETER' });
  });

  test('absent and empty are no filter', () => {
    expect(ok({ account: '', group: undefined, connector: '', model: '', harness: '' })).toEqual({
      accountIds: [], groupIds: [], connectorId: null, model: null, harness: null,
    });
  });
});

describe('resolveStatsFilters: an unreadable id answers exactly as a missing one', () => {
  function store(rowsFor: (sql: string, params: unknown[]) => Array<Record<string, unknown>>): StatsSubjectStore & { calls: number } {
    const s = {
      calls: 0,
      async query(sql: string, params: unknown[]) { s.calls += 1; return { rows: rowsFor(sql, params) }; },
    };
    return s;
  }
  const parsed = (query: Record<string, unknown>): StatsFilterRequest => {
    const p = parseStatsFilters(query);
    if (!p.ok) throw new Error(p.error);
    return p.value;
  };
  const own = statsScopeFromOwn({ kind: 'account', accountId: ACCOUNT });
  const estate = statsScopeFromOwn({ kind: 'root' });

  test('OWN tier: a foreign Account, a random UUID and any Group are byte-identical 404s, decided without the store', async () => {
    const s = store(() => { throw new Error('the own tier must not read the store'); });
    const answers = await Promise.all([
      resolveStatsFilters(own, parsed({ account: OTHER }), s),
      resolveStatsFilters(own, parsed({ account: '99999999-9999-4999-8999-999999999999' }), s),
      resolveStatsFilters(own, parsed({ group: GROUP }), s),
      resolveStatsFilters(own, parsed({ account: ACCOUNT, group: GROUP }), s),
    ]);
    for (const answer of answers) expect(JSON.stringify(answer)).toBe(JSON.stringify(SUBJECT_NOT_FOUND));
    expect(s.calls).toBe(0);
  });

  test('OWN tier: naming its own Account is the same as naming nothing; dimension filters pass through', async () => {
    const s = store(() => []);
    const answer = await resolveStatsFilters(own, parsed({ account: ACCOUNT, connector: CONNECTOR, harness: 'codex', model: 'gpt-6' }), s);
    expect(answer).toEqual({ ok: true, value: { accountIds: null, groupIds: [], connectorId: CONNECTOR, model: 'gpt-6', harness: 'codex' } });
  });

  test('ESTATE: a missing Account or Group is the same 404; a known pair resolves to the union with the members', async () => {
    const known = new Set([ACCOUNT]);
    const s = store((sql, params) => {
      const ids = params[0] as string[];
      if (sql.includes('FROM principals')) return ids.filter((id) => known.has(id)).map((id) => ({ id }));
      if (sql.includes('FROM groups')) return ids.filter((id) => id === GROUP).map((id) => ({ id }));
      if (sql.includes('FROM group_members')) return [{ id: OTHER }];
      return [];
    });
    expect(JSON.stringify(await resolveStatsFilters(estate, parsed({ account: OTHER }), s))).toBe(JSON.stringify(SUBJECT_NOT_FOUND));
    expect(JSON.stringify(await resolveStatsFilters(estate, parsed({ group: ACCOUNT }), s))).toBe(JSON.stringify(SUBJECT_NOT_FOUND));
    const answer = await resolveStatsFilters(estate, parsed({ account: ACCOUNT, group: GROUP }), s);
    expect(answer).toEqual({ ok: true, value: { accountIds: [ACCOUNT, OTHER].sort(), groupIds: [GROUP], connectorId: null, model: null, harness: null } });
  });

  test('ESTATE: the readable-Account predicate is active, parentless, non-legacy, human or service', async () => {
    const seen: string[] = [];
    const s = store((sql) => { seen.push(sql); return [{ id: ACCOUNT }]; });
    await resolveStatsFilters(estate, parsed({ account: ACCOUNT }), s);
    expect(seen[0]).toMatch(/parent_principal_id IS NULL/);
    expect(seen[0]).toMatch(/kind IN \('human', 'service'\)/);
    expect(seen[0]).toMatch(/status = 'active'/);
    expect(seen[0]).toMatch(/legacy_identity/);
  });
});

describe('renderStatsSliceSql: one parameter list for every alias', () => {
  const own = statsScopeFromOwn({ kind: 'account', accountId: ACCOUNT });
  const estate = statsScopeFromOwn({ kind: 'root' });
  const filters = { accountIds: [ACCOUNT], groupIds: [], connectorId: CONNECTOR, model: 'gpt-6', harness: 'codex' };

  test('estate with no filter is TRUE with no parameter', () => {
    expect(renderStatsSliceSql(estate, NO_STATS_FILTERS, rollupColumns('u'), 3)).toEqual({ sql: 'TRUE', params: [] });
  });

  test('own tier always carries its Account first', () => {
    expect(renderStatsSliceSql(own, NO_STATS_FILTERS, rollupColumns('u'), 3)).toEqual({ sql: 'u.account_id = $3', params: [ACCOUNT] });
  });

  test('every alias renders the same parameter list and references every parameter', () => {
    const renderings = [
      renderStatsSliceSql(estate, filters, ENVELOPE_COLUMNS, 4),
      renderStatsSliceSql(estate, filters, rollupColumns('u'), 4),
      renderStatsSliceSql(estate, filters, rollupColumns('b', 'models'), 4),
      renderStatsSliceSql(estate, filters, rollupColumns('', 'none'), 4),
    ];
    for (const r of renderings) {
      expect(r.params).toEqual([[ACCOUNT], CONNECTOR, 'codex', 'gpt-6']);
      for (const n of [4, 5, 6, 7]) expect(r.sql).toContain(`$${n}`);
    }
    expect(renderings[1].sql).toContain('u.model_resolved = $7::text');
    expect(renderings[2].sql).toContain('$7::text = ANY(b.models)');
    // A table that records no model cannot satisfy a model filter.
    expect(renderings[3].sql).toContain('$7::text IS NULL');
  });

  test('the filter digest is canonical: order, case and empty-vs-absent do not change it', () => {
    const a = statsFilterDigest({ accountIds: [ACCOUNT, OTHER], groupIds: [], connectorId: CONNECTOR.toUpperCase(), model: null, harness: null });
    const b = statsFilterDigest({ accountIds: [OTHER, ACCOUNT], groupIds: [], connectorId: CONNECTOR, model: null, harness: null });
    expect(a).toBe(b);
    expect(statsFilterDigest(NO_STATS_FILTERS)).not.toBe(statsFilterDigest({ ...NO_STATS_FILTERS, accountIds: [] }));
  });
});
