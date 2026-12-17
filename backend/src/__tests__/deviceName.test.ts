import {
  DeviceNameError,
  MAX_DEVICE_NAME_LENGTH,
  normalizeHostnameComparisonKey,
  resolveDistinctReportedHostnames,
  sanitizeDeviceName,
  sanitizeReportedHostname,
} from '../utils/deviceName';
import { TelemetryProjectionService } from '../services/TelemetryProjectionService';

describe('4.4 Device Name sanitization (advisory labels only)', () => {
  test('trims whitespace, collapses control characters, and strips ANSI escape sequences', () => {
    expect(sanitizeDeviceName('  \x1b[31mWork   Laptop\x1b[0m\n\t  ')).toBe('Work Laptop');
    expect(sanitizeDeviceName('   ')).toBeNull();
    expect(sanitizeDeviceName(null)).toBeNull();
    expect(sanitizeDeviceName(undefined)).toBeNull();
  });

  test('rejects non-strings and names exceeding 128 characters with 422 INVALID_DEVICE_NAME', () => {
    expect(() => sanitizeDeviceName(42)).toThrow(DeviceNameError);
    expect(() => sanitizeDeviceName('a'.repeat(MAX_DEVICE_NAME_LENGTH + 1))).toThrow(DeviceNameError);
    expect(sanitizeDeviceName('a'.repeat(MAX_DEVICE_NAME_LENGTH))).toHaveLength(MAX_DEVICE_NAME_LENGTH);
  });

  test('sanitizeReportedHostname silently drops empty and truncates long untrusted strings', () => {
    expect(sanitizeReportedHostname('\x1b[2J  mac-studio.local  ')).toBe('mac-studio.local');
    expect(sanitizeReportedHostname('   ')).toBeNull();
    expect(sanitizeReportedHostname('x'.repeat(200))).toHaveLength(128);
  });
});

describe('4.4 TelemetryProjectionService presence device precedence', () => {
  test('human device_name overrides reported OS hostname; opt-out hides OS hostname; multi-host sets warning flag', async () => {
    const nowIso = new Date().toISOString();
    const query = jest.fn().mockResolvedValue({
      rows: [
        {
          connector_id: '00000000-0000-4000-8000-000000000011',
          connector_handle: 'conn-1',
          connector_display_name: 'Laptop Connector',
          manual_device_name: 'Work Mac Studio',
          share_os_hostname: true,
          reported_device_name: 'os-host-a',
          reported_hostnames: ['os-host-a', 'os-host-b'],
          account_id: '00000000-0000-4000-8000-000000000001',
          source_product: 'claude_code',
          adapter: 'hook',
          adapter_version: '1.0',
          mechanism: 'hook',
          support_level: 'supported',
          last_verified: '2026-12-07',
          policy_tier: 0,
          schema_version: 'rh.telemetry/1',
          last_seen_at: nowIso,
          first_seen_at: nowIso,
          last_phase: 'running',
          event_count: 5,
          session_count: 1,
          error_count: 0,
          frame_kind: null,
          frame_status: null,
          frame_received_at: null,
        },
        {
          connector_id: '00000000-0000-4000-8000-000000000012',
          connector_handle: 'conn-2',
          connector_display_name: 'Private Box',
          manual_device_name: null,
          share_os_hostname: false,
          reported_device_name: 'secret-laptop.internal',
          reported_hostnames: ['secret-laptop.internal', 'other.internal'],
          account_id: '00000000-0000-4000-8000-000000000001',
          source_product: 'codex',
          adapter: 'hook',
          adapter_version: '1.0',
          mechanism: 'hook',
          support_level: 'supported',
          last_verified: '2026-12-07',
          policy_tier: 0,
          schema_version: 'rh.telemetry/1',
          last_seen_at: nowIso,
          first_seen_at: nowIso,
          last_phase: 'running',
          event_count: 2,
          session_count: 1,
          error_count: 0,
          frame_kind: null,
          frame_status: null,
          frame_received_at: null,
        },
      ],
    });
    const service = new TelemetryProjectionService({ query } as any);
    const rows = await service.presence({ kind: 'root' });
    expect(rows).toHaveLength(2);
    expect(rows[0].device).toBe('Work Mac Studio');
    expect(rows[0].deviceSource).toBe('manual');
    expect(rows[0].multipleHostnames).toBe(true);
    expect(rows[0].reportedHostnames).toEqual(['os-host-a', 'os-host-b']);

    expect(rows[1].device).toBeNull();
    expect(rows[1].deviceSource).toBeNull();
    expect(rows[1].multipleHostnames).toBe(false);
    expect(rows[1].reportedHostnames).toEqual([]);
  });

  test('RH-24 normalizes OS platform suffixes, ages out pre-upgrade hostnames, and respects confirmed single-device fingerprints', async () => {
    expect(normalizeHostnameComparisonKey('WORKSTATION-01 (windows)')).toBe('workstation-01');
    expect(normalizeHostnameComparisonKey('workstation-01 (Windows-x64)')).toBe('workstation-01');
    expect(normalizeHostnameComparisonKey('Studio-Mac (macos)')).toBe('studio-mac');
    expect(normalizeHostnameComparisonKey('box (linux)')).toBe('box');
    expect(normalizeHostnameComparisonKey('mini (darwin)')).toBe('mini');

    expect(
      resolveDistinctReportedHostnames([
        { hostname: 'WORKSTATION-01 (windows)' },
        { hostname: 'WORKSTATION-01' },
      ]),
    ).toEqual(['WORKSTATION-01 (windows)']);

    const upgradeAt = Date.parse('2026-12-16T12:00:00.000Z');
    const query = jest.fn().mockResolvedValue({
      rows: [
        {
          connector_id: '00000000-0000-4000-8000-000000000021',
          connector_handle: 'conn-upgrade',
          connector_display_name: 'VS Code',
          manual_device_name: null,
          share_os_hostname: true,
          reported_device_name: 'WORKSTATION-01 (windows)',
          reported_hostname_events: [
            { hostname: 'WORKSTATION-01 (windows)', observedAt: '2026-12-16T12:05:00.000Z' },
            { hostname: 'LEGACY-BOX', observedAt: '2026-12-15T10:00:00.000Z' },
          ],
          latest_client_upgrade_at: new Date(upgradeAt).toISOString(),
          single_confirmed_device: false,
          account_id: '00000000-0000-4000-8000-000000000001',
          source_product: 'vscode',
          adapter: 'hook',
          adapter_version: '1.0',
          mechanism: 'hook',
          support_level: 'supported',
          last_verified: '2026-12-16',
          policy_tier: 0,
          schema_version: 'rh.telemetry/1',
          last_seen_at: '2026-12-16T12:05:00.000Z',
          first_seen_at: '2026-12-15T10:00:00.000Z',
          last_phase: 'running',
          event_count: 2,
          session_count: 1,
          error_count: 0,
          frame_kind: null,
          frame_status: null,
          frame_received_at: null,
        },
        {
          connector_id: '00000000-0000-4000-8000-000000000022',
          connector_handle: 'conn-fp',
          connector_display_name: 'Confirmed Box',
          manual_device_name: null,
          share_os_hostname: true,
          reported_device_name: 'WORKSTATION-02',
          reported_hostname_events: [
            { hostname: 'WORKSTATION-02', observedAt: '2026-12-16T12:05:00.000Z' },
            { hostname: 'WORKSTATION-01-OLD', observedAt: '2026-12-16T12:02:00.000Z' },
          ],
          latest_client_upgrade_at: null,
          single_confirmed_device: true,
          account_id: '00000000-0000-4000-8000-000000000001',
          source_product: 'codex',
          adapter: 'hook',
          adapter_version: '1.0',
          mechanism: 'hook',
          support_level: 'supported',
          last_verified: '2026-12-16',
          policy_tier: 0,
          schema_version: 'rh.telemetry/1',
          last_seen_at: '2026-12-16T12:05:00.000Z',
          first_seen_at: '2026-12-16T12:02:00.000Z',
          last_phase: 'running',
          event_count: 2,
          session_count: 1,
          error_count: 0,
          frame_kind: null,
          frame_status: null,
          frame_received_at: null,
        },
      ],
    });
    const service = new TelemetryProjectionService({ query } as any);
    const rows = await service.presence({ kind: 'root' });
    expect(rows[0].multipleHostnames).toBe(false);
    expect(rows[0].reportedHostnames).toEqual(['WORKSTATION-01 (windows)']);
    expect(rows[1].multipleHostnames).toBe(false);
    expect(rows[1].reportedHostnames).toEqual(['WORKSTATION-02']);
  });
});
