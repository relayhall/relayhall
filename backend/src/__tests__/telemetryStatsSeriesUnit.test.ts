import { parseSessionFreezeMaxFailures } from '../utils/telemetryRetention';
import {
  TELEMETRY_SERIES_CACHE_MAX_ENTRIES,
  TelemetryInvalidSeriesParameterError,
  TelemetryProjectionService,
  TelemetryRollupsNotReadyError,
  TelemetrySeriesRowBoundExceededError,
  resetTelemetryRollupModeCache,
  resetTelemetrySeriesCache,
  telemetrySeriesCacheSizeForPool,
  telemetrySeriesCacheTtlMs,
} from '../services/TelemetryProjectionService';
import type { TelemetryReadScope } from '../services/TelemetryReadScope';
import { statsScopeFromOwn } from '../services/StatsAudience';

const ACCT_A: TelemetryReadScope = { kind: 'account', accountId: '10000000-0000-4000-8000-0000000000a1' };
const ACCT_B: TelemetryReadScope = { kind: 'account', accountId: '10000000-0000-4000-8000-0000000000b2' };
const ROOT_SCOPE: TelemetryReadScope = { kind: 'root' };

describe('E1202 S1 Telemetry Stats Series & Freeze Unit Controls', () => {
  const savedRollupsEnv = process.env.RELAYHALL_TELEMETRY_ROLLUPS;

  beforeEach(() => {
    delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    resetTelemetryRollupModeCache();
    resetTelemetrySeriesCache();
  });

  afterAll(() => {
    if (savedRollupsEnv === undefined) delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;
    else process.env.RELAYHALL_TELEMETRY_ROLLUPS = savedRollupsEnv;
    resetTelemetryRollupModeCache();
    resetTelemetrySeriesCache();
  });

  test('parseSessionFreezeMaxFailures validates plain digits 0..168 and fails closed on junk', () => {
    expect(parseSessionFreezeMaxFailures(undefined)).toBe(24);
    expect(parseSessionFreezeMaxFailures('')).toBe(24);
    expect(parseSessionFreezeMaxFailures('0')).toBe(0);
    expect(parseSessionFreezeMaxFailures('24')).toBe(24);
    expect(parseSessionFreezeMaxFailures('168')).toBe(168);

    for (const bad of ['-1', '169', '1.5', '1e1', '0x10', 'twenty', '24h']) {
      expect(() => parseSessionFreezeMaxFailures(bad)).toThrow(
        /RELAYHALL_TELEMETRY_SESSION_FREEZE_MAX_FAILURES must be a whole number of failures between 0 and 168/,
      );
    }
  });

  test('series() rejects invalid range and by parameters with 400 INVALID_SERIES_PARAMETER', async () => {
    const fakePool = { query: jest.fn() };
    const svc = new TelemetryProjectionService(fakePool as never);

    await expect(svc.series(statsScopeFromOwn(ACCT_A), { range: '2y', by: 'harness' }))
      .rejects.toBeInstanceOf(TelemetryInvalidSeriesParameterError);
    await expect(svc.series(statsScopeFromOwn(ACCT_A), { range: '30d', by: 'bogus' }))
      .rejects.toBeInstanceOf(TelemetryInvalidSeriesParameterError);
    // by=account|group is an ESTATE read (card 529a9c61): an own-tier scope is refused before any query.
    await expect(svc.series(statsScopeFromOwn(ACCT_A), { range: '30d', by: 'account' }))
      .rejects.toBeInstanceOf(TelemetryInvalidSeriesParameterError);
    expect(fakePool.query).not.toHaveBeenCalled();
  });

  test('503 TELEMETRY_ROLLUPS_NOT_READY fires for off/shadow/pending/running and even when env overrides mode=on while backfill=pending', async () => {
    const scenarios: Array<{ mode: string; backfill: string; env?: string }> = [
      { mode: 'off', backfill: 'complete' },
      { mode: 'shadow', backfill: 'complete' },
      { mode: 'on', backfill: 'pending' },
      { mode: 'on', backfill: 'running' },
      { mode: 'off', backfill: 'pending', env: 'on' },
    ];

    for (const s of scenarios) {
      resetTelemetryRollupModeCache();
      if (s.env) process.env.RELAYHALL_TELEMETRY_ROLLUPS = s.env;
      else delete process.env.RELAYHALL_TELEMETRY_ROLLUPS;

      const queries: string[] = [];
      const fakePool = {
        query: jest.fn(async (sql: string) => {
          queries.push(sql);
          if (sql.includes('FROM telemetry_rollup_state')) {
            return { rows: [{ mode: s.mode, backfill_status: s.backfill }] };
          }
          throw new Error(`Unexpected query while rollups not ready: ${sql}`);
        }),
      };
      const svc = new TelemetryProjectionService(fakePool as never);
      let caught: unknown;
      try {
        await svc.series(statsScopeFromOwn(ACCT_A), { range: '30d', by: 'harness' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TelemetryRollupsNotReadyError);
      const err = caught as TelemetryRollupsNotReadyError;
      expect(err.status).toBe(503);
      expect(err.code).toBe('TELEMETRY_ROLLUPS_NOT_READY');
      expect(err.mode).toBe(s.env ?? s.mode);
      expect(err.backfillStatus).toBe(s.backfill);
      expect(queries).toHaveLength(1);
    }
  });

  test('all range caps at 121 calendar months when 3650d spans 121 months', async () => {
    const fakePool = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM telemetry_rollup_state')) {
          return { rows: [{ mode: 'on', backfill_status: 'complete' }] };
        }
        if (sql.includes('AS first_day')) {
          return { rows: [{ first_day: '2010-01-01' }] };
        }
        if (sql.includes('FROM telemetry_session_days_state')) {
          return { rows: [{ recorded_from: '2016-12-17' }] };
        }
        return { rows: [] };
      }),
    };
    const svc = new TelemetryProjectionService(fakePool as never);
    // 2026-12-15 minus 3650 days = 2016-12-17 -> Dec 2016 through Dec 2026 = 121 months.
    const res = await svc.series(statsScopeFromOwn(ROOT_SCOPE), {
      range: 'all',
      by: 'harness',
      now: new Date('2026-12-15T12:00:00.000Z'),
      useCache: false,
    });
    expect(res.grain).toBe('month');
    expect(res.buckets).toHaveLength(121);
    expect(res.buckets[0]).toBe('2016-12-01');
    expect(res.buckets[res.buckets.length - 1]).toBe('2026-12-01');
  });

  test('500 SERIES_ROW_BOUND_EXCEEDED throws if B + 1 usage rows come back', async () => {
    const fakePool = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM telemetry_rollup_state')) {
          return { rows: [{ mode: 'on', backfill_status: 'not_needed' }] };
        }
        if (sql.includes('telemetry_usage_rollups_hourly') && sql.includes('all_tokens_unknown_convention')) {
          // 24h => B = 240; return 241 rows
          return {
            rows: Array.from({ length: 241 }, (_, i) => ({
              bucket_val: new Date(Date.UTC(2026, 11, 2, i % 24, 0, 0)).toISOString(),
              series: `prod-${i}`,
              folded: false,
              events: 1,
              errors: 0,
              input_tokens: 1,
              output_tokens: 1,
              all_tokens: 2,
              all_tokens_unknown_convention: 0,
            })),
          };
        }
        return { rows: [] };
      }),
    };
    const svc = new TelemetryProjectionService(fakePool as never);
    await expect(svc.series(statsScopeFromOwn(ACCT_A), { range: '24h', by: 'harness', now: new Date('2026-12-02T12:00:00.000Z'), useCache: false }))
      .rejects.toBeInstanceOf(TelemetrySeriesRowBoundExceededError);
  });

  test('seriesCache TTLs, Account scope isolation, state cache TTL, and bounded 1000-entry eviction', async () => {
    expect(telemetrySeriesCacheTtlMs('24h')).toBe(60_000);
    expect(telemetrySeriesCacheTtlMs('7d')).toBe(300_000);
    expect(telemetrySeriesCacheTtlMs('30d')).toBe(900_000);
    expect(telemetrySeriesCacheTtlMs('90d')).toBe(900_000);
    expect(telemetrySeriesCacheTtlMs('365d')).toBe(900_000);
    expect(telemetrySeriesCacheTtlMs('all')).toBe(900_000);

    let dbQueries = 0;
    const fakePool = {
      query: jest.fn(async (sql: string) => {
        dbQueries += 1;
        if (sql.includes('FROM telemetry_rollup_state')) {
          return { rows: [{ mode: 'on', backfill_status: 'complete' }] };
        }
        return { rows: [] };
      }),
    };
    const svc = new TelemetryProjectionService(fakePool as never);

    // First call for ACCT_A populates cache
    await svc.series(statsScopeFromOwn(ACCT_A), { range: '24h', by: 'harness', useCache: true });
    const queriesAfterFirst = dbQueries;
    // Repeat call for ACCT_A hits cache (zero extra DB queries)
    await svc.series(statsScopeFromOwn(ACCT_A), { range: '24h', by: 'harness', useCache: true });
    expect(dbQueries).toBe(queriesAfterFirst);

    // Call for ACCT_B misses cache (must never share ACCT_A entry)
    await svc.series(statsScopeFromOwn(ACCT_B), { range: '24h', by: 'harness', useCache: true });
    expect(dbQueries).toBeGreaterThan(queriesAfterFirst);

    // Fill cache past TELEMETRY_SERIES_CACHE_MAX_ENTRIES and verify cap holds
    for (let i = 0; i < TELEMETRY_SERIES_CACHE_MAX_ENTRIES + 25; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      const scope: TelemetryReadScope = { kind: 'account', accountId: `10000000-0000-4000-8000-${hex}` };
      await svc.series(statsScopeFromOwn(scope), { range: '30d', by: 'harness', useCache: true });
    }
    expect(telemetrySeriesCacheSizeForPool(fakePool as never)).toBe(TELEMETRY_SERIES_CACHE_MAX_ENTRIES);
  });
});
