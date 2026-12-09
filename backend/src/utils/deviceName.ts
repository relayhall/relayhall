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
