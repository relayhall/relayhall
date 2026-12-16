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
import { mergeDurationIntervalsMs } from '../services/UsageCostAnalyticsService';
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
        ['POST', '/stats/pricing/recalculate', { reason: 'unauthorized try' }],
      ] as const) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(403);
      }
    }
  });
});
