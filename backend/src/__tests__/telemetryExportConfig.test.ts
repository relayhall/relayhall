import util from 'node:util';
import telemetryRouter from '../routes/telemetry';
import { RULES } from '../utils/scopeMap';
import {
  loadTelemetryExportConfig,
  resetTelemetryExportConfigCache,
} from '../utils/telemetryExportConfig';
import { telemetrySchedules } from '../utils/telemetrySchedules';

describe('TW1d Outbound OTLP Export Config & Schedules (Option B env-only)', () => {
  afterEach(() => {
    resetTelemetryExportConfigCache();
  });

  it('defaults to inactive even when RELAYHALL_TELEMETRY_EXPORT_URL is set (M-TW1D-1)', () => {
    const cfg = loadTelemetryExportConfig({
      RELAYHALL_TELEMETRY_EXPORT_URL: 'https://collector.example.test/otlp/v1/logs',
    });
    expect(cfg.enabled).toBe(false);
    expect(cfg.active).toBe(false);
    expect(cfg.url).toBeNull();
    expect(cfg.destinationDigest).toBeNull();

    const baseDeps = {
      sweepRetention: jest.fn(async () => {}),
      evaluateAlarms: jest.fn(async () => []),
      emitAlarm: jest.fn(),
      onFailure: jest.fn(),
      flushOtlpExport: jest.fn(async () => {}),
    };
    const schedulesWhenOff = telemetrySchedules({
      ...baseDeps,
      otlpExportActive: cfg.active,
      otlpExportIntervalMs: cfg.intervalMs,
    });
    expect(schedulesWhenOff.map((s) => s.label)).toEqual([
      'telemetry retention sweep',
      'telemetry quarantine alarm',
    ]);

    const activeCfg = loadTelemetryExportConfig({
      RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
      RELAYHALL_TELEMETRY_EXPORT_URL: 'https://collector.example.test/otlp/v1/logs',
      RELAYHALL_TELEMETRY_EXPORT_INTERVAL_MS: '7500',
    });
    expect(activeCfg.active).toBe(true);
    const schedulesWhenOn = telemetrySchedules({
      ...baseDeps,
      otlpExportActive: activeCfg.active,
      otlpExportIntervalMs: activeCfg.intervalMs,
    });
    expect(schedulesWhenOn.map((s) => s.label)).toEqual([
      'telemetry retention sweep',
      'telemetry quarantine alarm',
      'telemetry otlp export',
    ]);
    expect(schedulesWhenOn[2].intervalMs).toBe(7500);
  });

  it('fails closed at startup on invalid URLs, schemes, userinfo, fragments, reserved headers, and numeric bounds', () => {
    expect(() =>
      loadTelemetryExportConfig({
        RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
      }),
    ).toThrow(/RELAYHALL_TELEMETRY_EXPORT_URL/);

    expect(() =>
      loadTelemetryExportConfig({
        RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
        RELAYHALL_TELEMETRY_EXPORT_URL: 'http://collector.example.test/otlp/v1/logs',
      }),
    ).toThrow(/https:/);

    expect(() =>
      loadTelemetryExportConfig({
        RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
        RELAYHALL_TELEMETRY_EXPORT_URL: 'https://user:pass@collector.example.test/otlp/v1/logs',
      }),
    ).toThrow(/userinfo/);

    expect(() =>
      loadTelemetryExportConfig({
        RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
        RELAYHALL_TELEMETRY_EXPORT_URL: 'https://collector.example.test/otlp/v1/logs#frag',
      }),
    ).toThrow(/fragment/);

    expect(() =>
      loadTelemetryExportConfig({
        RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
        RELAYHALL_TELEMETRY_EXPORT_URL: 'https://collector.example.test/otlp/v1/logs',
        RELAYHALL_TELEMETRY_EXPORT_QUEUE_MAX: '50',
      }),
    ).toThrow(/between 100 and 100000/);

    for (const reserved of ['Host', 'Content-Length', 'Transfer-Encoding', 'Cookie', 'X-Forwarded-For']) {
      expect(() =>
        loadTelemetryExportConfig({
          RELAYHALL_TELEMETRY_EXPORT_HEADERS: JSON.stringify({ [reserved]: 'bad' }),
        }),
      ).toThrow(/reserved header/);
    }

    expect(() =>
      loadTelemetryExportConfig({
        RELAYHALL_TELEMETRY_EXPORT_HEADERS: '{"Authorization":"a\\nb"}',
      }),
    ).toThrow(/CR, LF/);
  });

  it('redacts all custom header values in JSON.stringify and util.inspect (M-TW1D-14)', () => {
    const secret = 'super-secret-bearer-token-987654';
    const cfg = loadTelemetryExportConfig({
      RELAYHALL_TELEMETRY_EXPORT_ENABLED: 'true',
      RELAYHALL_TELEMETRY_EXPORT_URL: 'https://collector.example.test/otlp/v1/logs',
      RELAYHALL_TELEMETRY_EXPORT_HEADERS: JSON.stringify({
        Authorization: `Bearer ${secret}`,
        'X-Tenant-Key': 'another-secret-value',
      }),
    });

    const jsonText = JSON.stringify(cfg);
    const inspectedText = util.inspect(cfg);

    expect(jsonText).toContain('[REDACTED]');
    expect(inspectedText).toContain('[REDACTED]');
    expect(jsonText).not.toContain(secret);
    expect(jsonText).not.toContain('another-secret-value');
    expect(inspectedText).not.toContain(secret);
    expect(inspectedText).not.toContain('another-secret-value');
  });

  it('exposes zero /telemetry/export HTTP routes or scope rules (Option B)', () => {
    const routerPaths = (telemetryRouter as unknown as { stack: Array<{ route?: { path?: string } }> }).stack
      .map((layer) => layer.route?.path)
      .filter((p): p is string => typeof p === 'string');

    expect(routerPaths.some((p) => p.includes('export'))).toBe(false);
    expect(RULES.some((r) => r.pattern.source.includes('export') && r.pattern.source.includes('telemetry'))).toBe(false);
  });
});
