/**
 * Advisory Connector Device Name sanitization (4.4 Device Names, E1492/E1493).
 *
 * SECURITY INVARIANT: Device names are strictly advisory display labels and MUST
 * NEVER be used for authentication, principal identity, authorization scopes,
 * step-up binding, or credential minting.
 */
export const MAX_DEVICE_NAME_LENGTH = 128;

// Strip ANSI CSI / OSC escape sequences and C0/DEL control characters.
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]+/g;

export class DeviceNameError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string;
  constructor(message: string, field = 'deviceName', status = 422, code = 'INVALID_DEVICE_NAME') {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export function stripDeviceLabelUnsafeChars(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeDeviceName(raw: unknown, field = 'deviceName'): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new DeviceNameError(`${field} must be a string or null`, field);
  }
  const cleaned = stripDeviceLabelUnsafeChars(raw);
  if (cleaned.length === 0) return null;
  if (cleaned.length > MAX_DEVICE_NAME_LENGTH) {
    throw new DeviceNameError(
      `${field} must be at most ${MAX_DEVICE_NAME_LENGTH} characters`,
      field,
    );
  }
  return cleaned;
}

export function sanitizeReportedHostname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripDeviceLabelUnsafeChars(raw);
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_DEVICE_NAME_LENGTH);
}

const HOSTNAME_PLATFORM_SUFFIX_RE = /\s*\((?:windows|macos|darwin|linux|win32)(?:-(?:x64|arm64))?\)\s*$/i;

/**
 * Canonical hostname comparison key for multi-host detection: strips trailing
 * client platform suffixes (`WORKSTATION-01 (windows)` -> `workstation-01`), trims, and case-folds.
 */
export function normalizeHostnameComparisonKey(raw: unknown): string | null {
  const cleaned = sanitizeReportedHostname(raw);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'unknown' || lower === 'unknown device') return null;
  const stripped = cleaned.replace(HOSTNAME_PLATFORM_SUFFIX_RE, '').trim().toLowerCase();
  return stripped || lower;
}

export interface ReportedHostnameObservation {
  hostname: unknown;
  observedAtMs?: number | null;
}

export function resolveDistinctReportedHostnames(
  observations: ReadonlyArray<ReportedHostnameObservation>,
  options: {
    latestClientUpgradeAtMs?: number | null;
    singleConfirmedDevice?: boolean;
    limit?: number;
  } = {},
): string[] {
  const limit = options.limit ?? 10;
  const valid: Array<{ display: string; key: string; observedAtMs: number | null }> = [];
  for (const obs of observations) {
    const display = sanitizeReportedHostname(obs?.hostname);
    const key = normalizeHostnameComparisonKey(display);
    if (!display || !key) continue;
    const ms = typeof obs.observedAtMs === 'number' && Number.isFinite(obs.observedAtMs) ? obs.observedAtMs : null;
    valid.push({ display, key, observedAtMs: ms });
  }
  if (valid.length === 0) return [];

  let scoped = valid;
  const upgradeMs = options.latestClientUpgradeAtMs;
  if (typeof upgradeMs === 'number' && Number.isFinite(upgradeMs) && upgradeMs > 0) {
    const postUpgrade = valid.filter((entry) => entry.observedAtMs !== null && entry.observedAtMs >= upgradeMs);
    if (postUpgrade.length > 0) {
      scoped = postUpgrade;
    }
  }

  const byKey = new Map<string, string>();
  for (const entry of scoped) {
    if (!byKey.has(entry.key)) {
      byKey.set(entry.key, entry.display);
      if (byKey.size >= limit) break;
    }
  }
  const deduped = [...byKey.values()];
  if (options.singleConfirmedDevice && deduped.length > 1) {
    return [deduped[0]];
  }
  return deduped;
}
