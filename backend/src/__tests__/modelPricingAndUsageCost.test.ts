import express from 'express';
import http from 'http';
import type { AuthRequest } from '../middleware/auth';
import { statsRouter } from '../routes/stats';
import {
  addDecimalStrings,
  evaluateAttributionPrice,
  formatScaledDecimal,
  parseDecimalToScaled,
  selectMatchingPriceVersion,
  subtractDecimalStrings,
  type ModelPriceEntryRecord,
  type ModelPriceVersionRecord,
  type UsageAttributionForPricing,
} from '../services/ModelPricingService';
import {
  mergeDurationIntervalsMs,
  UsageCostAnalyticsService,
} from '../services/UsageCostAnalyticsService';
import { statsScopeFromOwn } from '../services/StatsAudience';
import { pool } from '../db/connection';

jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  telemetryReadPool: null,
}));

jest.mock('../services/AuditService', () => ({
  auditService: { record: jest.fn(async () => ({ id: 'audit-1' })) },
}));

function makeVersion(overrides: Partial<ModelPriceVersionRecord> = {}): ModelPriceVersionRecord {
  return {
    id: 'v-r1',
    entryId: 'e-1',
    versionNumber: 1,
    effectiveFrom: '2026-11-01T00:00:00.000Z',
    effectiveTo: '2026-11-16T00:00:00.000Z',
    recordedAt: '2026-11-01T00:00:00.000Z',
    recordedByPrincipalId: 'admin-1',
    recordedByHandle: 'admin',
    currency: 'USD',
    perUnitTokens: 1_000_000,
    inputRate: '4.00000000',
    cachedReadRate: '1.00000000',
    cachedWriteRate: null,
    outputRate: '12.00000000',
    reasoningRate: null,
    toolRate: null,
    cachedReadsIncludedInInput: true,
    fixedPerCallRate: '0.00000000',
    perSecondRate: '0.00000000',
    discountPercent: '0.0000',
    tierRules: [],
    notes: '',
    supersedesVersionId: null,
    isArchived: false,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<ModelPriceEntryRecord> = {}): ModelPriceEntryRecord {
  return {
    id: 'e-1',
    scopeKind: 'organization',
    scopeId: 'default',
    provider: 'openai',
    api: 'responses',
    modelPattern: 'gpt-5',
    modelVersion: '',
    isCustomOrLocal: false,
    displayName: 'GPT-5',
    provenanceSource: 'contract',
    provenanceUrl: null,
    sourceDate: null,
    createdByPrincipalId: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    versions: [],
    ...overrides,
  };
}

describe('ModelPricingService deterministic math & boundary rules', () => {
  test('computes exact Nov 2026 boundary rates without IEEE float drift (PRICING-ACCEPTANCE scenarios)', () => {
    const r1 = makeVersion({
      id: 'r1',
      effectiveFrom: '2026-11-01T00:00:00.000Z',
      effectiveTo: '2026-11-16T00:00:00.000Z',
      inputRate: '4.00000000',
      cachedReadRate: '1.00000000',
      outputRate: '12.00000000',
      cachedReadsIncludedInInput: true,
    });
    const r2 = makeVersion({
      id: 'r2',
      versionNumber: 2,
      effectiveFrom: '2026-11-16T00:00:00.000Z',
      effectiveTo: null,
      inputRate: '3.00000000',
      cachedReadRate: '0.50000000',
      outputRate: '9.00000000',
      cachedReadsIncludedInInput: true,
    });

    const candidates = [
      { entry: makeEntry(), version: r1 },
      { entry: makeEntry(), version: r2 },
    ];

    const callNov15: UsageAttributionForPricing = {
      eventId: 'evt-1',
      occurredAt: new Date('2026-11-15T23:59:59.000Z'),
      groupId: null,
      provider: 'openai',
      api: 'responses',
      modelResolved: 'gpt-5',
      modelVersion: '',
      calls: 1,
      inputTokens: 1_000_000,
      outputTokens: 250_000,
      cachedReadTokens: 250_000,
      cachedWriteTokens: null,
      reasoningTokens: null,
      toolTokens: null,
      durationMs: 12_000,
      usagePresent: true,
      durationPresent: true,
    };
    const matched1 = selectMatchingPriceVersion(candidates, callNov15);
    expect(matched1?.id).toBe('r1');
    const est1 = evaluateAttributionPrice(callNov15, matched1);
    expect(est1.pricingStatus).toBe('priced');
    expect(est1.estimatedAmount).toBe('6.25000000');

    // Exact boundary 2026-11-16T00:00:00Z selects r2 (half-open [effective_from, effective_to))
    const callNov16: UsageAttributionForPricing = {
      ...callNov15,
      eventId: 'evt-2',
      occurredAt: new Date('2026-11-16T00:00:00.000Z'),
      durationMs: 8_000,
    };
    const matched2 = selectMatchingPriceVersion(candidates, callNov16);
    expect(matched2?.id).toBe('r2');
    const est2 = evaluateAttributionPrice(callNov16, matched2);
    expect(est2.estimatedAmount).toBe('4.62500000');

    const callNov21: UsageAttributionForPricing = {
      ...callNov15,
      eventId: 'evt-3',
      occurredAt: new Date('2026-11-21T12:00:00.000Z'),
      inputTokens: 500_000,
      cachedReadTokens: 0,
      outputTokens: 500_000,
      durationMs: 11_000,
    };
    const matched3 = selectMatchingPriceVersion(candidates, callNov21);
    expect(matched3?.id).toBe('r2');
    const est3 = evaluateAttributionPrice(callNov21, matched3);
    expect(est3.estimatedAmount).toBe('6.00000000');

    const groupTotal = addDecimalStrings(
      addDecimalStrings(est1.estimatedAmount!, est2.estimatedAmount!),
      est3.estimatedAmount!,
    );
    expect(groupTotal).toBe('16.87500000');
  });

  test('separates base amount from discount & volume tiers without inventing silent rates', () => {
    const discounted = makeVersion({
      inputRate: '10.00000000',
      cachedReadRate: '2.00000000',
      outputRate: '20.00000000',
      cachedReadsIncludedInInput: false,
      fixedPerCallRate: '0.10000000',
      perSecondRate: '0.01000000',
      discountPercent: '10.0000',
      tierRules: [{ label: 'High prompt volume', minInputTokens: 200_000, maxInputTokens: null, discountPercent: 25 }],
    });

    const attr: UsageAttributionForPricing = {
      eventId: 'evt-tier',
      occurredAt: new Date('2026-11-10T10:00:00.000Z'),
      groupId: null,
      provider: 'anthropic',
      api: 'messages',
      modelResolved: 'claude-sonnet',
      modelVersion: '',
      calls: 1,
      inputTokens: 300_000, // triggers 25% tier
      outputTokens: 100_000,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      toolTokens: 0,
      durationMs: 10_000, // 10s * 0.01 = 0.10
      usagePresent: true,
      durationPresent: true,
    };
    // Base = 0.3*10 + 0.1*20 + 0.10 fixed + 0.10 time = 3 + 2 + 0.1 + 0.1 = 5.20
    // 25% discount => 3.90 (discount = 1.30)
    const calc = evaluateAttributionPrice(attr, discounted);
    expect(calc.baseAmount).toBe('5.20000000');
    expect(calc.discountAmount).toBe('1.30000000');
    expect(calc.estimatedAmount).toBe('3.90000000');

    // Missing rate never produces $0.00
    const unpriced = evaluateAttributionPrice(attr, null);
    expect(unpriced.pricingStatus).toBe('missing_rate');
    expect(unpriced.estimatedAmount).toBeNull();
    expect(unpriced.currency).toBeNull();

    // Missing usage never produces $0.00 when rate is token-based
    const noUsageAttr: UsageAttributionForPricing = {
      ...attr,
      inputTokens: null,
      outputTokens: null,
      usagePresent: false,
      durationMs: null,
      durationPresent: false,
    };
    const missingUsage = evaluateAttributionPrice(noUsageAttr, makeVersion());
    expect(missingUsage.pricingStatus).toBe('missing_usage');
    expect(missingUsage.estimatedAmount).toBeNull();
  });

  test('scope priority (group > organization > reference) and exact interval matching', () => {
    const refV = makeVersion({ id: 'ref-v', inputRate: '10.00000000' });
    const orgV = makeVersion({ id: 'org-v', inputRate: '8.00000000' });
    const grpV = makeVersion({ id: 'grp-v', inputRate: '6.00000000' });
    const candidates = [
      { entry: makeEntry({ id: 'e-ref', scopeKind: 'reference', scopeId: 'default' }), version: refV },
      { entry: makeEntry({ id: 'e-org', scopeKind: 'organization', scopeId: 'default' }), version: orgV },
      { entry: makeEntry({ id: 'e-grp', scopeKind: 'group', scopeId: 'gggggggg-gggg-4ggg-8ggg-gggggggggggg' }), version: grpV },
    ];

    expect(
      selectMatchingPriceVersion(candidates, {
        occurredAt: new Date('2026-11-10T00:00:00Z'),
        groupId: 'gggggggg-gggg-4ggg-8ggg-gggggggggggg',
        provider: 'openai',
        api: 'responses',
        modelResolved: 'gpt-5',
        modelVersion: '',
      })?.id,
    ).toBe('grp-v');

    expect(
      selectMatchingPriceVersion(candidates, {
        occurredAt: new Date('2026-11-10T00:00:00Z'),
        groupId: 'other-group',
        provider: 'openai',
        api: 'responses',
        modelResolved: 'gpt-5',
        modelVersion: '',
      })?.id,
    ).toBe('org-v');
  });

  test('merges overlapping concurrent inference intervals without double-counting wall clock time', () => {
    const merged = mergeDurationIntervalsMs([
      // 10:00:00 -> 10:00:12 (12s)
      { occurredAt: new Date('2026-11-15T10:00:12.000Z'), durationMs: 12_000 },
      // 10:00:05 -> 10:00:15 (10s overlapping)
      { occurredAt: new Date('2026-11-15T10:00:15.000Z'), durationMs: 10_000 },
      // 10:00:20 -> 10:00:25 (5s disjoint)
      { occurredAt: new Date('2026-11-15T10:00:25.000Z'), durationMs: 5_000 },
      // Missing duration ignored cleanly
      { occurredAt: new Date('2026-11-15T10:00:30.000Z'), durationMs: null },
    ]);
    // [00..15] (15s) + [20..25] (5s) = 20,000ms (whereas sum = 27,000ms)
    expect(merged).toBe(20_000);
    expect(subtractDecimalStrings('10.00000000', '3.75000000')).toBe('6.25000000');
    expect(formatScaledDecimal(parseDecimalToScaled('16.875'), 8)).toBe('16.87500000');
  });
});

describe('REST /stats/pricing authorization & validation guards', () => {
  let server: http.Server;
  let baseUrl: string;
  let currentReqProps: Partial<AuthRequest> = {};

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, currentReqProps);
      next();
    });
    app.use('/stats', statsRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (pool.query as jest.Mock).mockResolvedValue({ rows: [] });
  });

  test('non-admin user, viewer, and bound agent cannot mutate pricing entries, versions, settings, or recalculate', async () => {
    const actors: Array<Partial<AuthRequest>> = [
      {
        userId: 'bob',
        scopes: ['services:read', 'projects:read'],
        principal: { id: '22222222-2222-4222-8222-222222222222', handle: 'bob', kind: 'human', role: 'viewer' } as any,
      },
      {
        userId: 'agent-1',
        scopes: ['root'],
        principal: { id: '33333333-3333-4333-8333-333333333333', handle: 'agent-1', kind: 'agent', role: 'service' } as any,
      },
    ];

    for (const actor of actors) {
      currentReqProps = actor;
      for (const [method, endpoint, body] of [
        ['POST', '/stats/pricing/entries', { scopeKind: 'organization', provider: 'openai', modelPattern: 'gpt-5', initialVersion: { effectiveFrom: '2026-11-01T00:00:00Z', currency: 'USD', inputRate: 1, outputRate: 2 } }],
        ['POST', '/stats/pricing/entries/11111111-1111-4111-8111-111111111111/versions', { effectiveFrom: '2026-11-01T00:00:00Z', currency: 'USD', inputRate: 1, outputRate: 2 }],
        ['PATCH', '/stats/pricing/settings', { billingTimezone: 'America/New_York' }],
        ['POST', '/stats/pricing/fx', { baseCurrency: 'EUR', quoteCurrency: 'USD', rate: '1.10', effectiveFrom: '2026-11-01T00:00:00Z' }],
        ['POST', '/stats/pricing/preview', { provider: 'openai', modelPattern: 'gpt-5', version: { effectiveFrom: '2026-11-01T00:00:00Z', currency: 'USD', inputRate: 1, outputRate: 2 } }],
        ['POST', '/stats/pricing/recalculate', { reason: 'unauthorized try' }],
        ['GET', '/stats/pricing/recalculations?limit=1&offset=0', undefined],
      ] as const) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(res.status).toBe(403);
      }
    }
  });

  test('administrator can run dry-run POST /stats/pricing/preview and paginate GET /stats/pricing/recalculations without mutations', async () => {
    currentReqProps = {
      userId: 'admin',
      scopes: ['root'],
      sessionRole: 'admin',
      principal: { id: '11111111-1111-4111-8111-111111111111', handle: 'admin', kind: 'human', role: 'admin' } as any,
    };

    (pool.query as jest.Mock).mockImplementation(async (sql: string) => {
      if (sql.includes('FROM model_pricing_settings')) {
        return { rows: [] };
      }
      if (sql.includes('FROM model_price_versions v') && sql.includes('JOIN model_price_entries e')) {
        return { rows: [] };
      }
      if (sql.includes('FROM telemetry_usage_attributions a')) {
        return {
          rows: [
            {
              event_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
              occurred_at: '2026-11-15T10:00:00.000Z',
              group_id: null,
              provider: 'openai',
              api: 'responses',
              model_resolved: 'gpt-5',
              model_version: '',
              calls: 1,
              input_tokens: 1_000_000,
              output_tokens: 500_000,
              cached_read_tokens: 0,
              cached_write_tokens: 0,
              reasoning_tokens: 0,
              tool_tokens: 0,
              duration_ms: 5000,
              usage_present: true,
              duration_present: true,
              cur_status: 'missing_rate',
              cur_currency: null,
              cur_amount: null,
            },
          ],
        };
      }
      if (sql.includes('FROM model_price_recalculation_runs')) {
        return {
          rows: [
            {
              id: 'rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrr2',
              initiated_by_principal_id: '11111111-1111-4111-8111-111111111111',
              initiated_by_handle: 'admin',
              reason: 'Second run',
              scope_filter: {},
              events_scanned: 1,
              events_repriced: 1,
              events_unchanged: 0,
              created_at: '2026-11-16T00:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const previewRes = await fetch(`${baseUrl}/stats/pricing/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        modelPattern: 'gpt-5',
        version: {
          effectiveFrom: '2026-11-01T00:00:00Z',
          currency: 'USD',
          perUnitTokens: 1_000_000,
          inputRate: '4.00',
          outputRate: '12.00',
        },
      }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = await previewRes.json() as any;
    expect(previewJson.success).toBe(true);
    expect(previewJson.preview.evaluatedEvents).toBe(1);
    expect(previewJson.preview.newlyPricedEvents).toBe(1);
    expect(previewJson.preview.changedEvents).toBe(1);
    expect(previewJson.preview.currentTotalsByCurrency).toEqual({});
    expect(previewJson.preview.proposedTotalsByCurrency).toEqual({ USD: '10.00000000' });
    expect(previewJson.preview.samples[0]).toMatchObject({
      eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
      beforeStatus: 'missing_rate',
      afterStatus: 'priced',
      afterAmount: '10.00000000',
    });

    const executedSqls = (pool.query as jest.Mock).mock.calls.map(([sql]) => String(sql));
    expect(executedSqls.some((s) => /\b(INSERT|UPDATE|DELETE)\b/i.test(s))).toBe(false);

    const recalcPageRes = await fetch(`${baseUrl}/stats/pricing/recalculations?limit=2&offset=1`);
    expect(recalcPageRes.status).toBe(200);
    const recalcPageJson = await recalcPageRes.json() as any;
    expect(recalcPageJson.runs).toHaveLength(1);
    expect(recalcPageJson.runs[0].id).toBe('rrrrrrrr-rrrr-4rrr-8rrr-rrrrrrrrrrr2');
    const recalcCall = (pool.query as jest.Mock).mock.calls.find(([sql]) => String(sql).includes('FROM model_price_recalculation_runs'));
    expect(recalcCall?.[1]).toEqual([2, 1]);

    const badPageRes = await fetch(`${baseUrl}/stats/usage-cost?page=0&pageSize=2`);
    expect(badPageRes.status).toBe(400);
    const badPageJson = await badPageRes.json() as any;
    expect(badPageJson.code).toBe('INVALID_STATS_PARAMETER');

    const conflictProjRes = await fetch(
      `${baseUrl}/stats/usage-cost?project=11111111-1111-4111-8111-111111111111&unattributedProject=true`,
    );
    expect(conflictProjRes.status).toBe(400);
    expect(((await conflictProjRes.json()) as any).code).toBe('INVALID_STATS_PARAMETER');

    const badFlagRes = await fetch(`${baseUrl}/stats/usage-cost?unattributedConnector=maybe`);
    expect(badFlagRes.status).toBe(400);
    expect(((await badFlagRes.json()) as any).code).toBe('INVALID_STATS_PARAMETER');
  });
});

describe('UsageCostAnalyticsService historical backfill & partial-history metadata', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('backfillMissingAttributions filters null bindings & duplicate idempotency_keys and preserves historical timestamps', async () => {
    const insertedAttributions: Array<{ params: unknown[] }> = [];
    const mockPool = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM session_events e')) {
          expect(sql).toContain('e.account_id IS NOT NULL');
          expect(sql).toContain('e.connector_id IS NOT NULL');
          expect(sql).toContain('ak.idempotency_key = e.idempotency_key');
          return {
            rows: [
              {
                event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
                idempotency_key: 'idem-hist-1',
                observed_at: '2026-10-15T12:00:05.000Z',
                source_occurred_at: '2026-10-15T12:00:00.000Z',
                account_id: '11111111-1111-4111-8111-111111111111',
                connector_id: '22222222-2222-4222-8222-222222222222',
                agent_id: null,
                source_product: 'claude-code',
                source: 'otlp',
                session_ref: 'sess-hist-1',
                policy_tier: 0,
                payload: {
                  model: { provider: 'anthropic', resolved: 'claude-sonnet-4-6' },
                  usage: { input_tokens: 1000, output_tokens: 200 },
                  duration_ms: 1500,
                },
              },
            ],
          };
        }
        if (sql.includes('INSERT INTO telemetry_usage_attributions')) {
          insertedAttributions.push({ params });
          return { rows: [{ event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1' }] };
        }
        return { rows: [] };
      }),
    };

    const svc = new UsageCostAnalyticsService(mockPool as any);
    const count = await svc.backfillMissingAttributions(500);

    expect(count).toBe(1);
    expect(insertedAttributions).toHaveLength(1);
    const insertParams = insertedAttributions[0].params;
    expect(insertParams[0]).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    expect(insertParams[1]).toBe('idem-hist-1');
    expect(insertParams[2]).toBe('2026-10-15T12:00:00.000Z');
    expect(insertParams[3]).toBe('2026-10-15T12:00:05.000Z');
  });

  test('sweepBackfillBatches drains bounded batches and halts when caught up or capped', async () => {
    const svc = new UsageCostAnalyticsService({ query: jest.fn() } as any);
    const spy = jest.spyOn(svc, 'backfillMissingAttributions')
      .mockResolvedValueOnce(500)
      .mockResolvedValueOnce(120);

    const drained = await svc.sweepBackfillBatches(500, 4);
    expect(drained).toBe(620);
    expect(spy).toHaveBeenCalledTimes(2);

    spy.mockReset();
    spy.mockResolvedValue(500);
    const capped = await svc.sweepBackfillBatches(500, 3);
    expect(capped).toBe(1500);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  test('getUsageCostAnalytics returns project-scoped recordedFrom and bounded pendingBackfillCount', async () => {
    const readableProjectA = 'aaaaaaaa-0000-4000-8000-00000000000a';
    const hiddenProjectB = 'bbbbbbbb-0000-4000-8000-00000000000b';
    const mockPool = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM model_pricing_settings')) {
          return { rows: [] };
        }
        if (sql.includes('GROUP BY a.project_id')) {
          return {
            rows: [
              { project_id: hiddenProjectB, min_occurred_at: '2026-10-01T00:00:00.000Z' },
              { project_id: readableProjectA, min_occurred_at: '2026-11-18T11:00:00.000Z' },
            ],
          };
        }
        if (sql.includes('SELECT COUNT(*)::int AS cnt')) {
          return { rows: [{ cnt: 7 }] };
        }
        return { rows: [] };
      }),
    };

    const svc = new UsageCostAnalyticsService(mockPool as any);
    const result = await svc.getUsageCostAnalytics(
      statsScopeFromOwn({ kind: 'account', accountId: '11111111-1111-4111-8111-111111111111' }),
      {
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-12-01T00:00:00.000Z',
        readableProjectIds: async (ids) => new Set(ids.filter((id) => id === readableProjectA)),
      },
    );

    expect(result.recordedFrom).toBe('2026-11-18T11:00:00.000Z');
    expect(result.pendingBackfillCount).toBe(7);
  });

  test('getUsageCostAnalytics slices drillDown pages consistently without altering totals', async () => {
    const scopeAccountId = '11111111-1111-4111-8111-111111111111';
    const makeRow = (n: number, occurredAt: string) => ({
      event_id: `aaaaaaaa-0000-4000-8000-00000000000${n}`,
      occurred_at: occurredAt,
      observed_at: occurredAt,
      account_id: scopeAccountId,
      account_handle: 'alice',
      connector_id: '22222222-2222-4222-8222-222222222222',
      source_product: 'codex',
      session_ref: `sess-${n}`,
      primary_task_id: null,
      task_ids: [],
      project_id: null,
      project_name: null,
      group_id: null,
      group_name: null,
      attribution_status: 'attributed',
      attribution_notes: null,
      provider: 'openai',
      api: 'responses',
      model_resolved: 'gpt-5',
      model_version: '',
      calls: 1,
      pricing_status: 'missing_rate',
      currency: null,
      base_amount: null,
      discount_amount: null,
      estimated_amount: null,
    });
    const allRows = [
      makeRow(3, '2026-11-18T12:00:00.000Z'),
      makeRow(2, '2026-11-18T11:00:00.000Z'),
      makeRow(1, '2026-11-18T10:00:00.000Z'),
    ];

    const mockPoolSlice = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM model_pricing_settings')) return { rows: [] };
        if (sql.includes('SELECT COUNT(*)::int AS cnt')) return { rows: [{ cnt: 0 }] };
        if (sql.includes('SELECT MIN(a.occurred_at)')) {
          return { rows: [{ min_occurred_at: '2026-11-18T10:00:00.000Z' }] };
        }
        if (sql.includes('GROUP BY GROUPING SETS') && sql.includes('row_count')) {
          return {
            rows: [
              {
                rollup_dim: 'totals',
                row_count: 3,
                calls: '3',
                priced_calls: '0',
                unpriced_calls: '3',
                missing_rate_calls: '3',
                missing_usage_calls: '0',
                usage_present_calls: '3',
                missing_usage_metric_calls: '0',
                duration_present_calls: '3',
                zero_duration_calls: '0',
                missing_duration_calls: '0',
                attributed_calls: '3',
                partial_attribution_calls: '0',
                external_connector_calls: '0',
                unattributed_calls: '0',
                multi_task_calls: '0',
                shared_group_membership_calls: '0',
                input_tokens: '3000',
                standard_input_tokens: '3000',
                output_tokens: '600',
                cached_read_tokens: '0',
                cached_write_tokens: '0',
                reasoning_tokens: '0',
                tool_tokens: '0',
                total_tokens: '3600',
                inference_duration_ms: '1500',
              },
            ],
          };
        }
        if (sql.includes('LIMIT ') && sql.includes('OFFSET ')) {
          const [lim, off] = params.slice(-2) as [number, number];
          return { rows: allRows.slice(off, off + lim) };
        }
        return { rows: [] };
      }),
    };

    const svcSlice = new UsageCostAnalyticsService(mockPoolSlice as any);
    const scope = statsScopeFromOwn({ kind: 'account', accountId: scopeAccountId });
    const baseOpts = { from: '2026-11-18T00:00:00.000Z', to: '2026-11-19T00:00:00.000Z', pageSize: 2 };

    const p1 = await svcSlice.getUsageCostAnalytics(scope, { ...baseOpts, page: 1 });
    const p2 = await svcSlice.getUsageCostAnalytics(scope, { ...baseOpts, page: 2 });
    const p3 = await svcSlice.getUsageCostAnalytics(scope, { ...baseOpts, page: 3 });

    expect(p1.totals.calls).toBe(3);
    expect(p2.totals.calls).toBe(3);
    expect(p3.totals.calls).toBe(3);
    expect(p1.drillDown).toMatchObject({ page: 1, pageSize: 2, totalRows: 3, totalPages: 2 });
    expect(p1.drillDown.rows.map((r) => r.eventId)).toEqual([
      'aaaaaaaa-0000-4000-8000-000000000003',
      'aaaaaaaa-0000-4000-8000-000000000002',
    ]);
    expect(p2.drillDown).toMatchObject({ page: 2, pageSize: 2, totalRows: 3, totalPages: 2 });
    expect(p2.drillDown.rows.map((r) => r.eventId)).toEqual([
      'aaaaaaaa-0000-4000-8000-000000000001',
    ]);
    expect(p3.drillDown).toMatchObject({ page: 3, pageSize: 2, totalRows: 3, totalPages: 2, rows: [] });
  });

  test('getUsageCostAnalytics aggregates via SQL GROUPING SETS, window interval merge, FX query, and LIMIT/OFFSET without loading all rows', async () => {
    const issuedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        issuedQueries.push({ sql, params });
        if (sql.includes('FROM model_pricing_settings')) {
          return { rows: [] };
        }
        if (sql.includes('SELECT COUNT(*)::int AS cnt')) {
          return { rows: [{ cnt: 0 }] };
        }
        if (sql.includes('SELECT MIN(a.occurred_at) AS min_occurred_at')) {
          return { rows: [{ min_occurred_at: '2026-11-01T00:00:00.000Z' }] };
        }
        if (sql.includes('GROUP BY GROUPING SETS') && sql.includes('row_count')) {
          return {
            rows: [
              {
                rollup_dim: 'totals',
                row_count: 350_000,
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                missing_rate_calls: '500',
                missing_usage_calls: '0',
                usage_present_calls: '350000',
                missing_usage_metric_calls: '0',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                attributed_calls: '350000',
                partial_attribution_calls: '0',
                external_connector_calls: '0',
                unattributed_calls: '0',
                multi_task_calls: '0',
                shared_group_membership_calls: '0',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                inference_duration_ms: '84000',
              },
              {
                rollup_dim: 'by_model',
                provider: 'openai',
                api: 'responses',
                model_resolved: 'gpt-5',
                model_version: '',
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                inference_duration_ms: '84000',
              },
              {
                rollup_dim: 'by_group',
                group_id: null,
                group_name: null,
                has_shared_group: false,
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                inference_duration_ms: '84000',
              },
              {
                rollup_dim: 'by_project',
                project_id: null,
                project_name: null,
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                inference_duration_ms: '84000',
              },
              {
                rollup_dim: 'by_connector',
                connector_id: null,
                connector_name: null,
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                inference_duration_ms: '84000',
              },
              {
                rollup_dim: 'by_account',
                account_id: null,
                account_name: null,
                account_handle: null,
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                inference_duration_ms: '84000',
              },
              {
                rollup_dim: 'by_bucket',
                bucket_key: '2026-11-15',
                calls: '350000',
                priced_calls: '349500',
                unpriced_calls: '500',
                input_tokens: '10000000',
                standard_input_tokens: '8000000',
                output_tokens: '2500000',
                cached_read_tokens: '2000000',
                cached_write_tokens: null,
                reasoning_tokens: null,
                tool_tokens: null,
                total_tokens: '12500000',
                duration_present_calls: '349000',
                zero_duration_calls: '100',
                missing_duration_calls: '1000',
                inference_duration_ms: '84000',
              },
            ],
          };
        }
        if (sql.includes('GROUP BY GROUPING SETS') && sql.includes('discount_amount')) {
          return {
            rows: [
              { rollup_dim: 'totals', currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
              { rollup_dim: 'by_model', provider: 'openai', api: 'responses', model_resolved: 'gpt-5', model_version: '', currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
              { rollup_dim: 'by_group', group_id: null, currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
              { rollup_dim: 'by_project', project_id: null, currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
              { rollup_dim: 'by_connector', connector_id: null, currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
              { rollup_dim: 'by_account', account_id: null, currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
              { rollup_dim: 'by_bucket', bucket_key: '2026-11-15', currency: 'USD', amount: '125.50000000', base_amount: '125.50000000', discount_amount: '0.00000000', calls: '349500' },
            ],
          };
        }
        if (sql.includes('MAX(end_ts) OVER')) {
          if (sql.includes('dim_provider')) {
            return { rows: [{ dim_provider: 'openai', dim_api: 'responses', dim_model: 'gpt-5', dim_model_version: '', wall_clock_duration_ms: '42000' }] };
          }
          if (sql.includes('dim_group_id')) {
            return { rows: [{ dim_group_id: null, wall_clock_duration_ms: '42000' }] };
          }
          if (sql.includes('dim_project_id')) {
            return { rows: [{ dim_project_id: null, wall_clock_duration_ms: '42000' }] };
          }
          if (sql.includes('dim_connector_id')) {
            return { rows: [{ dim_connector_id: null, wall_clock_duration_ms: '42000' }] };
          }
          if (sql.includes('dim_account_id')) {
            return { rows: [{ dim_account_id: null, wall_clock_duration_ms: '42000' }] };
          }
          if (sql.includes('dim_bucket')) {
            return { rows: [{ dim_bucket: '2026-11-15', wall_clock_duration_ms: '42000' }] };
          }
          return { rows: [{ wall_clock_duration_ms: '42000' }] };
        }
        if (sql.includes('FROM model_fx_rates r')) {
          return {
            rows: [
              { currency: 'USD', has_rate: false, calls: '349000', same_cur_amount: '100.00000000', converted_amount: '0' },
              { currency: 'EUR', has_rate: true, calls: '400', same_cur_amount: '20.00000000', converted_amount: '22.00000000' },
              { currency: 'JPY', has_rate: false, calls: '100', same_cur_amount: '500.00000000', converted_amount: '0' },
            ],
          };
        }
        if (sql.includes('LIMIT ') && sql.includes('OFFSET ')) {
          expect(params.slice(-2)).toEqual([25, 50]);
          return {
            rows: [
              {
                event_id: 'evt-page-3-1',
                occurred_at: '2026-11-15T10:00:00.000Z',
                observed_at: '2026-11-15T10:00:01.000Z',
                account_id: null,
                account_handle: null,
                connector_id: null,
                source_product: 'codex',
                session_ref: null,
                primary_task_id: null,
                task_ids: [],
                project_id: null,
                project_name: null,
                group_id: null,
                group_name: null,
                attribution_status: 'unattributed',
                attribution_notes: null,
                provider: 'openai',
                api: 'responses',
                model_resolved: 'gpt-5',
                model_version: '',
                calls: 1,
                pricing_status: 'priced',
                currency: 'USD',
                base_amount: '0.01000000',
                discount_amount: '0.00000000',
                estimated_amount: '0.01000000',
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const svc = new UsageCostAnalyticsService(mockPool as any);
    const result = await svc.getUsageCostAnalytics(
      statsScopeFromOwn({ kind: 'root' }),
      {
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-12-01T00:00:00.000Z',
        grain: 'day',
        currencyConversion: 'explicit_dated_fx',
        targetCurrency: 'USD',
        page: 3,
        pageSize: 25,
      },
    );

    expect(result.totals.calls).toBe(350_000);
    expect(result.totals.duration.inferenceDurationMs).toBe(84_000);
    expect(result.totals.duration.wallClockDurationMs).toBe(42_000);
    expect(result.totals.duration.concurrencyFactor).toBe(2);
    expect(result.totals.convertedEstimate).toEqual({
      targetCurrency: 'USD',
      amount: '122.00000000',
      convertedCalls: 349_400,
      unconvertedCurrencies: ['JPY'],
      unconvertedCalls: 100,
    });
    expect(result.reconciliation.reconciled).toBe(true);
    expect(result.reconciliation.callsDeltaConnector).toBe(0);
    expect(result.reconciliation.callsDeltaAccount).toBe(0);
    expect(result.connectorRollups).toHaveLength(1);
    expect(result.connectorRollups[0].connectorId).toBeNull();
    expect(result.connectorRollups[0].connectorName).toBe('Unattributed Connector');
    expect(result.accountRollups).toHaveLength(1);
    expect(result.accountRollups[0].accountId).toBeNull();
    expect(result.accountRollups[0].accountName).toBe('Unattributed Account');
    expect(result.drillDown.page).toBe(3);
    expect(result.drillDown.pageSize).toBe(25);
    expect(result.drillDown.totalRows).toBe(350_000);
    expect(result.drillDown.totalPages).toBe(14_000);
    expect(result.drillDown.rows).toHaveLength(1);
    expect(result.drillDown.rows[0].eventId).toBe('evt-page-3-1');

    const rawAttrQueries = issuedQueries.filter(
      (q) => q.sql.includes('FROM telemetry_usage_attributions') && !q.sql.includes('MIN(a.occurred_at)'),
    );
    expect(rawAttrQueries.length).toBeGreaterThanOrEqual(8);
    for (const q of rawAttrQueries) {
      expect(
        q.sql.includes('GROUP BY') || q.sql.includes('SUM(island_ms)') || q.sql.includes('LIMIT '),
      ).toBe(true);
    }
  });
});
