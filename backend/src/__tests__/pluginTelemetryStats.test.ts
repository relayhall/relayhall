const statsMock = jest.fn();
const rollupMock = jest.fn();
const healthMock = jest.fn();

jest.mock('../services/TelemetryProjectionService', () => {
  const actual = jest.requireActual('../services/TelemetryProjectionService');
  return {
    ...actual,
    telemetryProjectionService: {
      stats: (...args: unknown[]) => statsMock(...args),
      connectorUsageRollup: (...args: unknown[]) => rollupMock(...args),
    },
  };
});

jest.mock('../services/TelemetryAdapterHealthService', () => ({
  telemetryAdapterHealthService: {
    healthForConnectors: (...args: unknown[]) => healthMock(...args),
  },
}));

import { formatPluginCostAmount, telemetryStatsForPlugin } from '../routes/pluginHost';

const VALID_COST_AMOUNT_RE = /^\d{1,15}(\.\d{1,12})?$/;

describe('formatPluginCostAmount', () => {
  it('rounds 20-decimal IEEE-754 summation strings to at most 12 fractional digits and strips trailing zeroes', () => {
    expect(formatPluginCostAmount('379.54064060000000443298')).toBe('379.5406406');
    expect(formatPluginCostAmount(0.1 + 0.2)).toBe('0.3');
    expect(formatPluginCostAmount('1.9999999999995')).toBe('2');
    expect(formatPluginCostAmount('0.0000000000005')).toBe('0.000000000001');
    expect(formatPluginCostAmount('0.0000000000004')).toBe('0');
  });

  it('expands scientific notation without exponent markers and respects digit bounds', () => {
    expect(formatPluginCostAmount(1e-7)).toBe('0.0000001');
    expect(formatPluginCostAmount('1e-13')).toBe('0');
    expect(formatPluginCostAmount('5e-13')).toBe('0.000000000001');
    expect(formatPluginCostAmount('1e20')).toBe('999999999999999');
    expect(formatPluginCostAmount('999999999999999.9999999999999')).toBe('999999999999999');
  });

  it('clamps negative, NaN, Infinity, and malformed values to zero', () => {
    for (const bad of [-0.01, -0, NaN, Infinity, -Infinity, '', '  ', '-12.34', 'NaN', 'bad', null, undefined]) {
      const formatted = formatPluginCostAmount(bad);
      expect(formatted).toBe('0');
      expect(formatted).toMatch(VALID_COST_AMOUNT_RE);
    }
  });
});

describe('telemetryStatsForPlugin contract bounds', () => {
  beforeEach(() => {
    statsMock.mockReset();
    rollupMock.mockReset();
    healthMock.mockReset();
  });

  it('normalizes IEEE-754 cost sums, empty/overlong strings, and empty reasonCodes to satisfy usage-limits rollupView', async () => {
    const longText = 'x'.repeat(240);
    statsMock.mockResolvedValueOnce({
      totals: {
        events: 12,
        sessions: 3,
        requests: -4,
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: NaN,
        reasoningTokens: 0,
        totalTokens: 150,
        allTokens: 150,
        allTokensUnknownConvention: 0,
      },
      modelMix: [
        { provider: `  ${longText}  `, model: '', events: 12, allTokens: 150 },
      ],
      effortMix: [
        { effort: '   ', sessions: 3 },
      ],
      cost: [
        { currency: 'USD', basis: '   ', amount: '379.54064060000000443298', events: 12 },
        { currency: '', basis: longText, amount: -5.25, events: 1 },
      ],
    });
    rollupMock.mockResolvedValueOnce({
      byConnectorProductModel: [
        {
          connectorId: 'conn-1',
          sourceProduct: 'claude-code',
          provider: longText,
          model: '',
          efforts: ['high', '', '  ', longText],
          sessions: 3,
          events: 12,
          allTokens: 150,
          durationMs: 4200,
        },
      ],
      byAgent: [],
      breakdownTruncated: false,
    });
    healthMock.mockResolvedValueOnce([
      {
        connectorId: 'conn-1',
        status: 'degraded',
        quotaCollection: { mode: 'poll' },
        adapters: [
          { reasonCode: '' },
          { reasonCode: '   ' },
          { reasonCode: 'timeout' },
        ],
        quotas: [
          { errorCode: '' },
          { errorCode: longText },
          { errorCode: null },
        ],
      },
    ]);

    const result = await telemetryStatsForPlugin('acct-1') as any;

    expect(result.schemaVersion).toBe('rh.plugin.telemetry-stats/1');
    expect(result.totals.requests).toBe(0);
    expect(result.totals.cachedReadTokens).toBe(0);

    expect(result.cost).toEqual([
      { currency: 'USD', basis: 'unknown', amount: '379.5406406', events: 12 },
      { currency: null, basis: 'x'.repeat(200), amount: '0', events: 1 },
    ]);
    for (const row of result.cost) {
      expect(row.amount).toMatch(VALID_COST_AMOUNT_RE);
      expect(row.basis.length).toBeGreaterThan(0);
      expect(row.basis.length).toBeLessThanOrEqual(200);
    }

    expect(result.modelMix[0].provider).toBe('x'.repeat(200));
    expect(result.modelMix[0].model).toBeNull();
    expect(result.effortMix[0].effort).toBeNull();

    expect(result.byConnectorProductModel[0].provider).toBe('x'.repeat(200));
    expect(result.byConnectorProductModel[0].model).toBeNull();
    expect(result.byConnectorProductModel[0].efforts).toEqual(['high', 'x'.repeat(200)]);

    expect(result.adapterHealth[0].reasonCodes).toEqual(['timeout', 'x'.repeat(200)]);
    for (const code of result.adapterHealth[0].reasonCodes) {
      expect(code.length).toBeGreaterThan(0);
      expect(code.length).toBeLessThanOrEqual(200);
    }
  });
});
