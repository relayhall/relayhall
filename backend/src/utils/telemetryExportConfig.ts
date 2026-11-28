/**
 * telemetryExportConfig — Option B environment-only configuration for outbound
 * OTLP telemetry export (RH-TW1d, card `097c9b79`, owner ruling `E742` / `E943`).
 *
 * Strictly environment-controlled at process startup (`Object.freeze`):
 *   - OFF by default (`RELAYHALL_TELEMETRY_EXPORT_ENABLED` unset/empty/false)
 *   - 0 UI switches, 0 DB config tables, 0 runtime HTTP/MCP/CLI toggles
 *   - Header secrets are redacted in `toJSON()` and `[util.inspect.custom]`
 */
import crypto from 'node:crypto';
import util from 'node:util';

export const TELEMETRY_EXPORT_QUEUE_MAX_DEFAULT = 10_000;
export const TELEMETRY_EXPORT_BATCH_SIZE_DEFAULT = 100;
export const TELEMETRY_EXPORT_INTERVAL_MS_DEFAULT = 5_000;
export const TELEMETRY_EXPORT_TIMEOUT_MS_DEFAULT = 5_000;
export const TELEMETRY_EXPORT_MAX_AGE_MS_DEFAULT = 300_000;
export const TELEMETRY_EXPORT_MAX_ATTEMPTS_DEFAULT = 3;
export const TELEMETRY_EXPORT_MAX_HEADERS = 16;
export const TELEMETRY_EXPORT_MAX_HEADER_VALUE_BYTES = 4_096;

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const RESERVED_HEADER_NAMES = new Set<string>([
  'host',
  'content-type',
  'content-length',
  'user-agent',
  'accept',
  'connection',
  'transfer-encoding',
  'expect',
  'upgrade',
  'cookie',
]);

export interface TelemetryExportConfig {
  readonly active: boolean;
  readonly enabled: boolean;
  readonly url: URL | null;
  readonly destinationDigest: string | null;
  readonly headers: Readonly<Record<string, string>>;
  readonly allowPrivateAddress: boolean;
  readonly queueMax: number;
  readonly batchSize: number;
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly maxAgeMs: number;
  readonly maxAttempts: number;
}

function parseBoolEnv(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`${name} must be 'true', '1', 'false', or '0'`);
}

function parseIntEnv(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a base-10 integer between ${min} and ${max}`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function isReservedHeader(lowerName: string): boolean {
  return RESERVED_HEADER_NAMES.has(lowerName) || lowerName.startsWith('x-forwarded-');
}

function parseExportHeaders(raw: string | undefined): Readonly<Record<string, string>> {
  if (raw === undefined || raw.trim() === '') return Object.freeze({});
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('RELAYHALL_TELEMETRY_EXPORT_HEADERS must be a valid JSON object');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('RELAYHALL_TELEMETRY_EXPORT_HEADERS must be a JSON object');
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > TELEMETRY_EXPORT_MAX_HEADERS) {
    throw new Error(
      `RELAYHALL_TELEMETRY_EXPORT_HEADERS may contain at most ${TELEMETRY_EXPORT_MAX_HEADERS} headers`,
    );
  }
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [key, value] of entries) {
    if (!HEADER_NAME_RE.test(key)) {
      throw new Error('RELAYHALL_TELEMETRY_EXPORT_HEADERS contains an invalid HTTP header name');
    }
    const lower = key.toLowerCase();
    if (isReservedHeader(lower)) {
      throw new Error(`RELAYHALL_TELEMETRY_EXPORT_HEADERS refuses reserved header '${lower}'`);
    }
    if (seenLower.has(lower)) {
      throw new Error(`RELAYHALL_TELEMETRY_EXPORT_HEADERS contains duplicate header '${lower}'`);
    }
    seenLower.add(lower);
    if (typeof value !== 'string') {
      throw new Error('RELAYHALL_TELEMETRY_EXPORT_HEADERS values must be strings');
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error('RELAYHALL_TELEMETRY_EXPORT_HEADERS values must not contain CR, LF, or NUL');
    }
    if (Buffer.byteLength(value, 'utf8') > TELEMETRY_EXPORT_MAX_HEADER_VALUE_BYTES) {
      throw new Error(
        `RELAYHALL_TELEMETRY_EXPORT_HEADERS value exceeds ${TELEMETRY_EXPORT_MAX_HEADER_VALUE_BYTES} bytes`,
      );
    }
    out[key] = value;
  }
  return Object.freeze(out);
}

function parseExportUrl(raw: string | undefined, allowPrivateAddress: boolean): URL {
  if (raw === undefined || raw.trim() === '') {
    throw new Error('RELAYHALL_TELEMETRY_EXPORT_URL is required when RELAYHALL_TELEMETRY_EXPORT_ENABLED=true');
  }
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('RELAYHALL_TELEMETRY_EXPORT_URL must be an absolute http(s) URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('RELAYHALL_TELEMETRY_EXPORT_URL must not carry userinfo');
  }
  if (url.hash !== '' || trimmed.includes('#')) {
    throw new Error('RELAYHALL_TELEMETRY_EXPORT_URL must not carry a fragment');
  }
  if (url.protocol === 'https:') {
    return url;
  }
  if (url.protocol === 'http:' && allowPrivateAddress) {
    return url;
  }
  throw new Error(
    allowPrivateAddress
      ? 'RELAYHALL_TELEMETRY_EXPORT_URL must use https: or http: (private address only)'
      : 'RELAYHALL_TELEMETRY_EXPORT_URL must use https: when RELAYHALL_TELEMETRY_EXPORT_ALLOW_PRIVATE_ADDRESS is false',
  );
}

function redactedSummary(config: TelemetryExportConfig): Record<string, unknown> {
  const redactedHeaders: Record<string, string> = {};
  for (const key of Object.keys(config.headers)) {
    redactedHeaders[key] = '[REDACTED]';
  }
  return {
    active: config.active,
    enabled: config.enabled,
    url: config.url ? `${config.url.origin}${config.url.pathname}` : null,
    destinationDigest: config.destinationDigest,
    headers: redactedHeaders,
    allowPrivateAddress: config.allowPrivateAddress,
    queueMax: config.queueMax,
    batchSize: config.batchSize,
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    maxAgeMs: config.maxAgeMs,
    maxAttempts: config.maxAttempts,
  };
}

export function loadTelemetryExportConfig(
  env: NodeJS.ProcessEnv = process.env,
): TelemetryExportConfig {
  const enabled = parseBoolEnv(
    'RELAYHALL_TELEMETRY_EXPORT_ENABLED',
    env.RELAYHALL_TELEMETRY_EXPORT_ENABLED,
    false,
  );
  const allowPrivateAddress = parseBoolEnv(
    'RELAYHALL_TELEMETRY_EXPORT_ALLOW_PRIVATE_ADDRESS',
    env.RELAYHALL_TELEMETRY_EXPORT_ALLOW_PRIVATE_ADDRESS,
    false,
  );
  const headers = parseExportHeaders(env.RELAYHALL_TELEMETRY_EXPORT_HEADERS);
  const queueMax = parseIntEnv(
    'RELAYHALL_TELEMETRY_EXPORT_QUEUE_MAX',
    env.RELAYHALL_TELEMETRY_EXPORT_QUEUE_MAX,
    TELEMETRY_EXPORT_QUEUE_MAX_DEFAULT,
    100,
    100_000,
  );
  const batchSize = parseIntEnv(
    'RELAYHALL_TELEMETRY_EXPORT_BATCH_SIZE',
    env.RELAYHALL_TELEMETRY_EXPORT_BATCH_SIZE,
    TELEMETRY_EXPORT_BATCH_SIZE_DEFAULT,
    1,
    1_000,
  );
  const intervalMs = parseIntEnv(
    'RELAYHALL_TELEMETRY_EXPORT_INTERVAL_MS',
    env.RELAYHALL_TELEMETRY_EXPORT_INTERVAL_MS,
    TELEMETRY_EXPORT_INTERVAL_MS_DEFAULT,
    1_000,
    300_000,
  );
  const timeoutMs = parseIntEnv(
    'RELAYHALL_TELEMETRY_EXPORT_TIMEOUT_MS',
    env.RELAYHALL_TELEMETRY_EXPORT_TIMEOUT_MS,
    TELEMETRY_EXPORT_TIMEOUT_MS_DEFAULT,
    1_000,
    60_000,
  );
  const maxAgeMs = parseIntEnv(
    'RELAYHALL_TELEMETRY_EXPORT_MAX_AGE_MS',
    env.RELAYHALL_TELEMETRY_EXPORT_MAX_AGE_MS,
    TELEMETRY_EXPORT_MAX_AGE_MS_DEFAULT,
    5_000,
    3_600_000,
  );
  const maxAttempts = parseIntEnv(
    'RELAYHALL_TELEMETRY_EXPORT_MAX_ATTEMPTS',
    env.RELAYHALL_TELEMETRY_EXPORT_MAX_ATTEMPTS,
    TELEMETRY_EXPORT_MAX_ATTEMPTS_DEFAULT,
    1,
    10,
  );

  // Per E742: when ENABLED is false, exporter is 100% inert even if URL is set.
  const url = enabled ? parseExportUrl(env.RELAYHALL_TELEMETRY_EXPORT_URL, allowPrivateAddress) : null;
  const active = enabled && url !== null;
  const destinationDigest = url
    ? crypto.createHash('sha256').update(`${url.origin}${url.pathname}`, 'utf8').digest('hex').slice(0, 12)
    : null;

  const cfg: TelemetryExportConfig = {
    active,
    enabled,
    url,
    destinationDigest,
    headers,
    allowPrivateAddress,
    queueMax,
    batchSize,
    intervalMs,
    timeoutMs,
    maxAgeMs,
    maxAttempts,
  };

  Object.defineProperty(cfg, 'toJSON', {
    value: () => redactedSummary(cfg),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  Object.defineProperty(cfg, util.inspect.custom, {
    value: () => redactedSummary(cfg),
    enumerable: false,
    configurable: false,
    writable: false,
  });

  return Object.freeze(cfg);
}

let cachedConfig: TelemetryExportConfig | null = null;

export function telemetryExportConfig(): TelemetryExportConfig {
  if (!cachedConfig) {
    cachedConfig = loadTelemetryExportConfig();
  }
  return cachedConfig;
}

export function resetTelemetryExportConfigCache(): void {
  cachedConfig = null;
}

export function validateTelemetryExportConfigAtBoot(
  env: NodeJS.ProcessEnv = process.env,
): TelemetryExportConfig {
  const cfg = loadTelemetryExportConfig(env);
  cachedConfig = cfg;
  return cfg;
}
