/**
 * F7-QUOTA S2 (card 5908f92c; design v1.1 sections 1.2, 1.3, 2.3 and 7): the resolver, pure.
 *
 * The precedence table (an unexpired override, then for an Agent its Warrant's agentQuota, then the
 * deployment default), an expired override falling back to the next rung, the deployment bounds refusing an
 * out-of-bounds override, 0 meaning stop, the raise rule's arithmetic (above the DEFAULT), the refusal body
 * (limit, used, window, source) and the refusal counter's fixed label vocabulary. Each rung has a named test
 * that a mutation dropping that rung turns red (recorded in the lane's EVIDENCE). The doors, the stored rows
 * and the authority are measured against PostgreSQL in quotaOverridesLive.test.ts.
 */
import {
  ENFORCED_QUOTA_KEYS, QUOTA_KEYS, QuotaResolver, REQUEST_QUOTA_COUNT_SQL, quotaConfig, quotaRefusalCounts,
  recordQuotaRefusal, requestQuotaRefusalDetail, requestQuotaStanding, resetQuotaRefusalCountsForTests, resolveLimit,
  warrantValue, type OverrideRow, type QuotaKey,
} from '../services/QuotaResolver';
import { admissibleLimit, admissibleQuota, isRaise, QuotaOverrideError } from '../services/QuotaOverrideService';

const CONFIG = quotaConfig({} as NodeJS.ProcessEnv);

function override(quota: QuotaKey, limitValue: number, live = true): OverrideRow {
  return {
    quota, limitValue, source: 'manual', sourceRef: null, reason: 'test', setBy: null, setAt: '2026-12-05T00:00:00.000Z',
    expiresAt: live ? null : '2026-12-01T00:00:00.000Z', revision: 'r', live,
  };
}

/** A query double: the override rows, the Warrant row and the request counts the resolver and the standing read. */
function fakeDb(input: { overrides?: OverrideRow[]; agentQuota?: unknown; pending?: number; daily?: number }) {
  const statements: string[] = [];
  return {
    statements,
    query: async (text: string) => {
      statements.push(text);
      if (text.includes('FROM principal_quota_overrides')) {
        return { rows: (input.overrides ?? []).map((o) => ({
          quota: o.quota, limit_value: o.limitValue, source: o.source, source_ref: o.sourceRef, reason: o.reason, set_by: o.setBy,
          set_at: o.setAt, expires_at: o.expiresAt, revision: o.revision, live: o.live,
        })) };
      }
      if (text.includes('JOIN warrants w')) return { rows: input.agentQuota === undefined ? [] : [{ agent_quota: input.agentQuota }] };
      if (text === REQUEST_QUOTA_COUNT_SQL) return { rows: [{ pending: input.pending ?? 0, daily: input.daily ?? 0 }] };
      throw new Error(`unexpected statement: ${text.slice(0, 80)}`);
    },
  };
}

describe('the deployment configuration (design 2.3)', () => {
  test('the request defaults are the constants that held before (5 pending, 20 a day), the rest unlimited', () => {
    expect(CONFIG.defaults).toEqual({
      request_pending: 5, request_daily: 20, run_daily: null, knowledge_proposals_daily: null, knowledge_commits_daily: null,
    });
    expect(CONFIG.max).toEqual({
      request_pending: 50, request_daily: 500, run_daily: 500, knowledge_proposals_daily: 500, knowledge_commits_daily: 400,
    });
  });

  test('the environment sets the defaults and bounds; an invalid bound falls back, never widens', () => {
    const env = quotaConfig({
      RELAYHALL_APPROVAL_QUOTA_PENDING: '7', RELAYHALL_APPROVAL_QUOTA_DAILY: '30',
      RELAYHALL_QUOTA_OVERRIDE_MAX_PENDING: '9', RELAYHALL_QUOTA_OVERRIDE_MAX_DAILY: 'lots',
    } as unknown as NodeJS.ProcessEnv);
    expect([env.defaults.request_pending, env.defaults.request_daily]).toEqual([7, 30]);
    expect([env.max.request_pending, env.max.request_daily]).toEqual([9, 500]);
  });

  test('the request quota (S2) and the run rate (S3) are enforced; the knowledge ceilings wait for S4', () => {
    expect([...ENFORCED_QUOTA_KEYS]).toEqual(['request_pending', 'request_daily', 'run_daily']);
    expect([...QUOTA_KEYS]).toHaveLength(5);
  });
});

describe('the precedence table (design 1.2)', () => {
  test('rung 1: a live override wins over the Warrant and the default', () => {
    const limit = resolveLimit('request_pending', override('request_pending', 2), { request_pending: 9 }, CONFIG);
    expect([limit.limit, limit.source]).toEqual([2, 'override']);
  });

  test('rung 1 also LOWERS: an override below the default is the limit', () => {
    expect(resolveLimit('request_daily', override('request_daily', 3), null, CONFIG)).toMatchObject({ limit: 3, source: 'override' });
  });

  test('rung 2: with no live override, an Agent\'s Warrant agentQuota is the limit', () => {
    const limit = resolveLimit('request_pending', null, { request_pending: 9 }, CONFIG);
    expect([limit.limit, limit.source]).toEqual([9, 'warrant']);
  });

  test('rung 3: with neither, the deployment default', () => {
    expect(resolveLimit('request_pending', null, null, CONFIG)).toMatchObject({ limit: 5, source: 'default' });
    expect(resolveLimit('request_pending', null, {}, CONFIG)).toMatchObject({ limit: 5, source: 'default' });
    expect(resolveLimit('run_daily', null, null, CONFIG)).toMatchObject({ limit: null, source: 'default', enforced: true });
    expect(resolveLimit('knowledge_proposals_daily', null, null, CONFIG)).toMatchObject({ limit: null, source: 'default', enforced: false });
  });

  test('expiry falls back to the next rung, and the expired row is still reported', () => {
    const expired = override('request_pending', 1, false);
    const toWarrant = resolveLimit('request_pending', expired, { request_pending: 8 }, CONFIG);
    expect([toWarrant.limit, toWarrant.source, toWarrant.override?.live]).toEqual([8, 'warrant', false]);
    const toDefault = resolveLimit('request_pending', expired, null, CONFIG);
    expect([toDefault.limit, toDefault.source]).toEqual([5, 'default']);
  });

  test('a malformed Warrant value is ignored, never trusted', () => {
    for (const bad of [-1, 1.5, '3', null, true]) expect(warrantValue({ request_pending: bad }, 'request_pending')).toBeUndefined();
    expect(warrantValue([], 'request_pending')).toBeUndefined();
    expect(warrantValue({ request_pending: 0 }, 'request_pending')).toBe(0);
  });

  test('the resolver reads the rows and the Warrant through one principal\'s id', async () => {
    const db = fakeDb({ overrides: [override('request_daily', 4)], agentQuota: { request_pending: 6 } });
    const limits = await new QuotaResolver(CONFIG).limits('5908f92c-0000-4000-8000-000000000001', db);
    expect([limits.request_pending.limit, limits.request_pending.source]).toEqual([6, 'warrant']);
    expect([limits.request_daily.limit, limits.request_daily.source]).toEqual([4, 'override']);
    expect(db.statements).toHaveLength(2);
  });
});

describe('the request-quota standing and its refusal body (design 1.3, 3.1)', () => {
  test('0 means stop: with an override of 0, the first filing is refused', async () => {
    const standing = await requestQuotaStanding('p', fakeDb({ overrides: [override('request_pending', 0)] }), new QuotaResolver(CONFIG));
    expect(standing.exceeded).toBe('request_pending');
    expect(requestQuotaRefusalDetail(standing)).toEqual({
      pending: 0, daily: 0, quotaPending: 0, quotaDaily: 20,
      quota: 'request_pending', limit: 0, used: 0, window: 'open now', source: 'override',
    });
  });

  test('pending is checked before daily, and the body names the quota reached', async () => {
    const daily = await requestQuotaStanding('p', fakeDb({ pending: 1, daily: 20 }), new QuotaResolver(CONFIG));
    expect(daily.exceeded).toBe('request_daily');
    expect(requestQuotaRefusalDetail(daily)).toMatchObject({ quota: 'request_daily', limit: 20, used: 20, window: 'rolling 24 hours', source: 'default' });
    const both = await requestQuotaStanding('p', fakeDb({ pending: 5, daily: 20 }), new QuotaResolver(CONFIG));
    expect(both.exceeded).toBe('request_pending');
  });

  test('an override raises the limit: 5 pending is not refused under an override of 9', async () => {
    const standing = await requestQuotaStanding('p', fakeDb({ pending: 5, overrides: [override('request_pending', 9)] }), new QuotaResolver(CONFIG));
    expect(standing.exceeded).toBeNull();
  });

  test('the one count keeps the N14 one-act exclusion byte for byte', () => {
    expect(REQUEST_QUOTA_COUNT_SQL).toContain("AND NOT (kind = 'authority-edit' AND COALESCE(session_evidence->>'door', '') = 'one-act')");
    expect(REQUEST_QUOTA_COUNT_SQL).toContain("requested_at > NOW() - INTERVAL '24 hours'");
    expect(REQUEST_QUOTA_COUNT_SQL).toContain('requester_principal_id = $1');
  });
});

describe('bounds and the raise arithmetic (design 2.3, 4 C1)', () => {
  const resolver = new QuotaResolver(CONFIG);

  test('an override above the deployment bound is refused 422 QUOTA_OVERRIDE_OUT_OF_BOUNDS', () => {
    expect(admissibleLimit('request_pending', 50, resolver)).toBe(50);
    let refused: unknown;
    try { admissibleLimit('request_pending', 51, resolver); } catch (err) { refused = err; }
    expect(refused).toBeInstanceOf(QuotaOverrideError);
    expect([(refused as QuotaOverrideError).status, (refused as QuotaOverrideError).code, (refused as QuotaOverrideError).detail])
      .toEqual([422, 'QUOTA_OVERRIDE_OUT_OF_BOUNDS', { quota: 'request_pending', max: 50 }]);
  });

  test('a negative or fractional limit is refused 422 QUOTA_OVERRIDE_INVALID; 0 is admitted', () => {
    expect(admissibleLimit('request_daily', 0, resolver)).toBe(0);
    for (const bad of [-1, 1.5, '3', null]) expect(() => admissibleLimit('request_daily', bad, resolver)).toThrow(QuotaOverrideError);
  });

  test('a raise is a value ABOVE the default; the default itself and anything lower are not', () => {
    expect([isRaise('request_pending', 6, resolver), isRaise('request_pending', 5, resolver), isRaise('request_pending', 0, resolver)])
      .toEqual([true, false, false]);
  });

  test('an unknown quota and a quota not enforced yet are refused by name', () => {
    const codeOf = (raw: unknown): string | null => {
      try { admissibleQuota(raw); return null; } catch (err) { return (err as QuotaOverrideError).code; }
    };
    expect([codeOf('tokens'), codeOf('knowledge_proposals_daily'), codeOf('knowledge_commits_daily')])
      .toEqual(['QUOTA_UNKNOWN', 'QUOTA_NOT_ENFORCED', 'QUOTA_NOT_ENFORCED']);
    expect(admissibleQuota('run_daily')).toBe('run_daily');
    expect(admissibleQuota('request_daily')).toBe('request_daily');
  });
});

describe('the refusal counter (design 1.3 Signal)', () => {
  test('counts by quota and code only; a label outside the fixed vocabulary is dropped', () => {
    resetQuotaRefusalCountsForTests();
    recordQuotaRefusal('request_pending', 'REQUEST_QUOTA_EXCEEDED');
    recordQuotaRefusal('request_pending', 'REQUEST_QUOTA_EXCEEDED');
    recordQuotaRefusal('request_daily', 'MINT_QUOTA_EXCEEDED');
    recordQuotaRefusal('request_daily', '5908f92c-0000-4000-8000-000000000001');
    expect(quotaRefusalCounts()).toEqual([
      { quota: 'request_daily', code: 'MINT_QUOTA_EXCEEDED', value: 1 },
      { quota: 'request_pending', code: 'REQUEST_QUOTA_EXCEEDED', value: 2 },
    ]);
    resetQuotaRefusalCountsForTests();
  });
});
