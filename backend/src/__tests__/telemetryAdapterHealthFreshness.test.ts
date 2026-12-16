/**
 * Card 802d42a3 (E1216), fast tier: the two-hour age-out of collector rows and
 * quota snapshot errors in `healthForConnectors`, at its boundary (strict <:
 * exactly two hours old is stale), and a quota error whose snapshot carries no
 * `checkedAt` dated by the server's received time instead of hidden forever.
 * The pool is a double answering the three reads; the SQL itself is measured
 * by the live suite (taskSessionLinkageLive, M-FRAME-1).
 */
jest.mock('../db/connection', () => ({ pool: {}, telemetryReadPool: null }));

// eslint-disable-next-line import/first
import type { Pool } from 'pg';
// eslint-disable-next-line import/first
import {
  TELEMETRY_COLLECTOR_STALE_MS, TelemetryAdapterHealthService,
} from '../services/TelemetryAdapterHealthService';

const NOW = new Date('2026-11-30T18:00:00.000Z');
const CONNECTOR = '00000000-0000-4000-8000-00000000c0de';
const at = (msBeforeNow: number): string => new Date(NOW.getTime() - msBeforeNow).toISOString();

function serviceWith(health: Record<string, unknown>[], quotas: Record<string, unknown>[]) {
  const pool = {
    query: jest.fn(async (text: string) => {
      if (/FROM session_adapter_health/.test(text)) return { rows: health };
      if (/FROM usage_quota_snapshots/.test(text)) return { rows: quotas };
      return { rows: [{ connector_id: CONNECTOR, handle: 'laptop', display_name: null }] };
    }),
  } as unknown as Pool;
  return new TelemetryAdapterHealthService(pool, pool);
}

const collectorRow = (checkedAt: string) => ({
  source_instance: CONNECTOR, source: 'collector', adapter_version: '1.0.0', status: 'degraded',
  reason_code: 'QUOTA_WINDOWS_UNAVAILABLE', last_success_at: null, last_error_at: checkedAt, checked_at: checkedAt,
  safe_details: {},
});
const quotaError = (checkedAt: string | null, receivedAt: string) => ({
  connector_id: CONNECTOR, provider: 'claude-code', status: 'reported', error_code: 'unavailable',
  checked_at: checkedAt, received_at: new Date(receivedAt),
});

async function readOne(health: Record<string, unknown>[], quotas: Record<string, unknown>[]) {
  const [connector] = await serviceWith(health, quotas).healthForConnectors({ kind: 'root' }, { now: NOW });
  return connector;
}

describe('the two-hour age-out boundary (strict <)', () => {
  it('is two hours', () => {
    expect(TELEMETRY_COLLECTOR_STALE_MS).toBe(2 * 60 * 60 * 1000);
  });

  it('a collector row one millisecond under two hours old still speaks; exactly two hours old is stale', async () => {
    const live = await readOne([collectorRow(at(TELEMETRY_COLLECTOR_STALE_MS - 1))], []);
    expect([live.adapters[0].status, live.adapters[0].reasonCode, live.status, live.quotaCollection])
      .toEqual(['degraded', 'QUOTA_WINDOWS_UNAVAILABLE', 'degraded', 'collected']);
    const aged = await readOne([collectorRow(at(TELEMETRY_COLLECTOR_STALE_MS))], []);
    expect([aged.adapters[0].status, aged.adapters[0].reasonCode, aged.status, aged.quotaCollection])
      .toEqual(['stale', null, 'unknown', 'stale']);
  });

  it('a quota error one millisecond under two hours old degrades; exactly two hours old does not', async () => {
    const live = await readOne([], [quotaError(at(TELEMETRY_COLLECTOR_STALE_MS - 1), at(0))]);
    expect([live.status, live.quotas.length]).toEqual(['degraded', 1]);
    const aged = await readOne([], [quotaError(at(TELEMETRY_COLLECTOR_STALE_MS), at(0))]);
    expect([aged.status, aged.quotas]).toEqual(['unknown', []]);
  });
});

describe('a quota error without checkedAt is dated by the server received time', () => {
  it('shows while freshly received', async () => {
    const connector = await readOne([], [quotaError(null, at(60_000))]);
    expect(connector.status).toBe('degraded');
    expect(connector.quotas).toEqual([{ provider: 'claude-code', status: 'reported', errorCode: 'unavailable', checkedAt: null }]);
  });

  it('an unreadable checkedAt falls back the same way', async () => {
    const connector = await readOne([], [quotaError('not a time', at(60_000))]);
    expect(connector.quotas).toHaveLength(1);
  });

  it('ages out two hours after it was received', async () => {
    const connector = await readOne([], [quotaError(null, at(TELEMETRY_COLLECTOR_STALE_MS))]);
    expect([connector.status, connector.quotas]).toEqual(['unknown', []]);
  });
});

describe('benign OTLP skip normalization (06c00d15)', () => {
  it('normalizes legacy otlp-http degraded rows with OTLP_EVENT_NOT_TRANSLATED to healthy while preserving OTLP_VERSION_NOT_ACCEPTED degraded', async () => {
    const benignRow = {
      source_instance: CONNECTOR, source: 'otlp-http', adapter_version: '1.0.0', status: 'degraded',
      reason_code: 'OTLP_EVENT_NOT_TRANSLATED', last_success_at: at(0), last_error_at: at(0), checked_at: at(0),
      safe_details: { lastErrorCode: 'OTLP_EVENT_NOT_TRANSLATED', lastErrorAt: at(0) },
    };
    const norm = await readOne([benignRow], []);
    expect([norm.adapters[0].status, norm.adapters[0].reasonCode, norm.adapters[0].lastErrorCode, norm.status])
      .toEqual(['healthy', null, null, 'healthy']);

    const realErrRow = {
      source_instance: CONNECTOR, source: 'otlp-http', adapter_version: '1.0.0', status: 'degraded',
      reason_code: 'OTLP_VERSION_NOT_ACCEPTED', last_success_at: null, last_error_at: at(0), checked_at: at(0),
      safe_details: { lastErrorCode: 'OTLP_VERSION_NOT_ACCEPTED', lastErrorAt: at(0) },
    };
    const real = await readOne([realErrRow], []);
    expect([real.adapters[0].status, real.adapters[0].reasonCode, real.status])
      .toEqual(['degraded', 'OTLP_VERSION_NOT_ACCEPTED', 'degraded']);
  });
});

describe('Track 12D: superseded or disabled legacy COLLECTOR_ERROR reconciliation', () => {
  const collectorError = (checkedAt: string, products: Record<string, unknown> = {}) => ({
    source_instance: CONNECTOR, source: 'collector', adapter_version: '1.0.0', status: 'degraded',
    reason_code: 'COLLECTOR_ERROR', last_success_at: null, last_error_at: checkedAt, checked_at: checkedAt,
    safe_details: { lastErrorCode: 'COLLECTOR_ERROR', lastErrorAt: checkedAt, products },
  });
  const healthyQuota = (checkedAt: string, sourceProduct = 'claude-code', provider = 'anthropic') => ({
    connector_id: CONNECTOR, provider, source_product: sourceProduct, status: 'reported', error_code: null,
    checked_at: checkedAt, received_at: new Date(checkedAt),
  });
  const healthyOtlp = (lastSuccessAt: string) => ({
    source_instance: CONNECTOR, source: 'otlp-http', adapter_version: '1.0.0', status: 'healthy',
    reason_code: null, last_success_at: lastSuccessAt, last_error_at: null, checked_at: lastSuccessAt,
    safe_details: {},
  });

  it('resolves legacy COLLECTOR_ERROR to healthy when a newer fresh local-quota snapshot succeeds', async () => {
    const out = await readOne(
      [collectorError(at(600_000), { 'claude-code': { status: 'degraded', reasonCode: 'COLLECTOR_ERROR', checkedAt: at(600_000), lastErrorAt: at(600_000), lastErrorCode: 'COLLECTOR_ERROR' } })],
      [healthyQuota(at(60_000), 'claude-code', 'anthropic')],
    );
    const coll = out.adapters.find((a) => a.source === 'collector')!;
    expect([coll.status, coll.reasonCode, coll.products['claude-code'].status, out.status, out.quotaCollection, out.quotas.length])
      .toEqual(['healthy', null, 'healthy', 'healthy', 'collected', 0]);
  });

  it('retires silent legacy COLLECTOR_ERROR to stale when active OTLP/native telemetry is healthy >= 5 min afterwards', async () => {
    const out = await readOne(
      [collectorError(at(600_000)), healthyOtlp(at(60_000))],
      [],
    );
    const coll = out.adapters.find((a) => a.source === 'collector')!;
    expect([coll.status, coll.reasonCode, out.status, out.quotaCollection])
      .toEqual(['stale', null, 'healthy', 'stale']);
  });

  it('keeps fresh COLLECTOR_ERROR degraded when active OTLP/native telemetry is < 5 min newer', async () => {
    const out = await readOne(
      [collectorError(at(60_000)), { source: 'native-envelope', status: 'healthy', reasonCode: null, checkedAt: at(55_000), lastSuccessAt: at(55_000), lastErrorAt: null, adapterVersion: null, detail: null, products: {} }],
      [],
    );
    const coll = out.adapters.find((a) => a.source === 'collector')!;
    expect([coll.status, coll.reasonCode, out.status, out.quotaCollection])
      .toEqual(['degraded', 'COLLECTOR_ERROR', 'degraded', 'collected']);
  });

  it('keeps real active collector failures (specific refusal codes and un-superseded COLLECTOR_ERROR) degraded', async () => {
    const specificRefusal = await readOne(
      [collectorRow(at(600_000)), healthyOtlp(at(60_000))],
      [],
    );
    expect([specificRefusal.adapters[0].status, specificRefusal.adapters[0].reasonCode, specificRefusal.status])
      .toEqual(['degraded', 'QUOTA_WINDOWS_UNAVAILABLE', 'degraded']);

    const unSupersededGeneric = await readOne([collectorError(at(60_000)), healthyOtlp(at(600_000))], []);
    expect([unSupersededGeneric.adapters[0].status, unSupersededGeneric.adapters[0].reasonCode, unSupersededGeneric.status])
      .toEqual(['degraded', 'COLLECTOR_ERROR', 'degraded']);
  });
});
