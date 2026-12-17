/**
 * outboundHttp — shared fail-closed SSRF validation and DNS-pinned outbound
 * HTTP(S) transport for webhooks, notification endpoints, and gateway callbacks
 * (F8 v1.1 §4.2, reusing outboundAddressPolicy.ts).
 */
import dns, { type LookupAddress } from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { outboundAddressVerdict } from './outboundAddressPolicy';
import { normalizeAddress } from '../services/KnowledgeSourcePolicy';

export const OUTBOUND_DEFAULT_TIMEOUT_MS = 5_000;
export const OUTBOUND_MAX_RESPONSE_BYTES = 65_536;

export type DnsLookupAllFn = (
  hostname: string,
  options: dns.LookupAllOptions,
) => Promise<LookupAddress[]>;

export class OutboundSsrfError extends Error {
  readonly status = 422;

  constructor(
    public readonly code: string,
    message: string,
    public readonly reason?: string,
  ) {
    super(message);
    this.name = 'OutboundSsrfError';
  }
}

export interface OutboundValidationOptions {
  allowHttpInNonProd?: boolean;
  lookupFn?: DnsLookupAllFn;
  requireResolvableDns?: boolean;
}

export interface OutboundDeliveryRequest {
  url: string;
  method?: 'POST' | 'GET' | 'PUT';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowHttpInNonProd?: boolean;
  lookupFn?: DnsLookupAllFn;
}

export interface OutboundDeliveryResult {
  ok: boolean;
  status: number | null;
  errorCode: string | null;
  error: string | null;
  bodyText?: string;
  headers?: Record<string, string>;
}

const OMITTED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'www-authenticate',
  'proxy-authenticate',
  'authorization',
  'proxy-authorization',
]);
const MAX_RESPONSE_HEADER_COUNT = 64;
const MAX_RESPONSE_HEADER_VALUE_CHARS = 8_192;

function sanitizeResponseHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (OMITTED_RESPONSE_HEADERS.has(lower)) continue;
    const joined = typeof value === 'string'
      ? value
      : Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string').join(', ')
        : '';
    if (!joined) continue;
    if (count >= MAX_RESPONSE_HEADER_COUNT && lower !== 'link') continue;
    out[lower] = joined.length > MAX_RESPONSE_HEADER_VALUE_CHARS
      ? joined.slice(0, MAX_RESPONSE_HEADER_VALUE_CHARS)
      : joined;
    count += 1;
  }
  return out;
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isLoopbackAllowedInTest(): boolean {
  return process.env.NODE_ENV === 'test' && process.env.RELAYHALL_ALLOW_LOOPBACK_WEBHOOKS_TEST === 'true';
}

function checkNormalizedAddress(address: string): { allowed: true } | { allowed: false; reason: string } {
  const verdict = outboundAddressVerdict(address);
  if (verdict.allowed) return { allowed: true };
  if (verdict.reason === 'LOOPBACK' && isLoopbackAllowedInTest()) {
    return { allowed: true };
  }
  return { allowed: false, reason: verdict.reason };
}

/**
 * Synchronous registration/mutation-time URL check: validates http(s), forbids
 * embedded userinfo credentials, requires https in production, and blocks any
 * disallowed IP literal (including integer/octal/hex/IPv4-mapped/carrier forms).
 */
export function validateOutboundUrlFormat(
  rawUrl: string,
  options: { allowHttpInNonProd?: boolean } = {},
): { parsed: URL; hostname: string; literalIp: string | null } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OutboundSsrfError('INVALID_OUTBOUND_URL', 'Outbound URL must be a valid absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OutboundSsrfError('INVALID_OUTBOUND_SCHEME', 'Outbound URL scheme must be http or https');
  }
  if (parsed.username || parsed.password) {
    throw new OutboundSsrfError('OUTBOUND_CREDENTIALS_FORBIDDEN', 'Outbound URL must not embed username or password credentials');
  }
  const isProd = process.env.NODE_ENV === 'production';
  const allowHttp = !isProd && options.allowHttpInNonProd !== false;
  if (parsed.protocol !== 'https:' && !allowHttp) {
    throw new OutboundSsrfError('OUTBOUND_HTTPS_REQUIRED', 'Outbound URL must use https in production');
  }
  const hostname = stripIpv6Brackets(parsed.hostname);
  if (!hostname) {
    throw new OutboundSsrfError('INVALID_OUTBOUND_URL', 'Outbound URL must include a hostname');
  }
  const literalIp = normalizeAddress(hostname);
  if (literalIp !== null) {
    const check = checkNormalizedAddress(literalIp);
    if (!check.allowed) {
      throw new OutboundSsrfError(
        'SSRF_ADDRESS_REFUSED',
        `Outbound address refused by SSRF policy (${check.reason})`,
        check.reason,
      );
    }
  }
  return { parsed, hostname, literalIp };
}

/**
 * Registration- and dial-time DNS check: resolves all A/AAAA records and
 * asserts every single returned address passes outboundAddressVerdict.
 */
export async function resolveAndValidateOutboundTarget(
  rawUrl: string,
  options: OutboundValidationOptions = {},
): Promise<{ parsed: URL; hostname: string; addresses: LookupAddress[] }> {
  const { parsed, hostname, literalIp } = validateOutboundUrlFormat(rawUrl, options);
  if (literalIp !== null) {
    const family = net.isIPv6(literalIp) ? 6 : 4;
    return { parsed, hostname, addresses: [{ address: literalIp, family }] };
  }

  const lookupFn: DnsLookupAllFn = options.lookupFn
    ?? ((host, opts) => dns.promises.lookup(host, opts));

  let records: LookupAddress[];
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    if (options.requireResolvableDns === false) {
      return { parsed, hostname, addresses: [] };
    }
    throw new OutboundSsrfError('DNS_RESOLUTION_FAILED', 'Outbound hostname could not be resolved');
  }

  if (!Array.isArray(records) || records.length === 0) {
    if (options.requireResolvableDns === false) {
      return { parsed, hostname, addresses: [] };
    }
    throw new OutboundSsrfError('DNS_EMPTY', 'Outbound hostname resolved to no addresses');
  }

  const validated: LookupAddress[] = [];
  for (const record of records) {
    const normalized = normalizeAddress(record.address);
    if (normalized === null) {
      throw new OutboundSsrfError('SSRF_ADDRESS_REFUSED', 'Outbound DNS record is not a valid IP address', 'NOT_AN_IP');
    }
    const check = checkNormalizedAddress(normalized);
    if (!check.allowed) {
      throw new OutboundSsrfError(
        'SSRF_ADDRESS_REFUSED',
        `Outbound resolved address refused by SSRF policy (${check.reason})`,
        check.reason,
      );
    }
    validated.push({ address: normalized, family: net.isIPv6(normalized) ? 6 : 4 });
  }
  return { parsed, hostname, addresses: validated };
}

/**
 * Deliver one outbound HTTP(S) request pinned to the validated DNS address(es),
 * with redirects disabled ('manual' — 3xx refused) and bounded timeout/response read.
 */
export async function deliverOutboundWithSsrfPolicy(
  request: OutboundDeliveryRequest,
): Promise<OutboundDeliveryResult> {
  const timeoutMs = request.timeoutMs ?? OUTBOUND_DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = request.maxResponseBytes ?? OUTBOUND_MAX_RESPONSE_BYTES;
  const deadlineAt = Date.now() + timeoutMs;

  let resolved: { parsed: URL; hostname: string; addresses: LookupAddress[] };
  let dnsTimer: NodeJS.Timeout | null = null;
  try {
    resolved = await Promise.race([
      resolveAndValidateOutboundTarget(request.url, {
        allowHttpInNonProd: request.allowHttpInNonProd,
        lookupFn: request.lookupFn,
        requireResolvableDns: true,
      }),
      new Promise<never>((_resolve, reject) => {
        dnsTimer = setTimeout(() => reject(new OutboundSsrfError('TIMEOUT', 'Outbound DNS resolution timed out')), timeoutMs);
        dnsTimer.unref?.();
      }),
    ]);
  } catch (err) {
    if (dnsTimer) clearTimeout(dnsTimer);
    if (err instanceof OutboundSsrfError) {
      return {
        ok: false,
        status: null,
        errorCode: err.reason ? `${err.code}_${err.reason}` : err.code,
        error: err.message,
      };
    }
    return {
      ok: false,
      status: null,
      errorCode: 'SSRF_POLICY_ERROR',
      error: (err as { message?: string } | null)?.message || 'Outbound transport failure',
    };
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }

  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    return { ok: false, status: null, errorCode: 'TIMEOUT', error: 'Outbound request deadline exceeded' };
  }

  const { parsed, hostname, addresses } = resolved;
  const pinned = addresses[0];
  const isHttps = parsed.protocol === 'https:';
  const defaultPort = isHttps ? 443 : 80;
  const port = parsed.port === '' ? defaultPort : Number(parsed.port);
  const bodyBuffer = request.body !== undefined ? Buffer.from(request.body, 'utf8') : undefined;
  const method = request.method ?? 'POST';

  return new Promise<OutboundDeliveryResult>((resolve) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    let timer: NodeJS.Timeout | null = null;

    const finish = (outcome: OutboundDeliveryResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(outcome);
    };

    const headers: Record<string, string> = {
      ...(request.headers ?? {}),
      Host: parsed.host,
      ...(bodyBuffer !== undefined && !Object.keys(request.headers ?? {}).some((k) => k.toLowerCase() === 'content-length')
        ? { 'Content-Length': String(bodyBuffer.length) }
        : {}),
    };

    const pinnedLookup = (
      _host: string,
      opts: dns.LookupOneOptions | dns.LookupAllOptions | number,
      cb: (...args: any[]) => void,
    ) => {
      const all = typeof opts === 'object' && opts !== null && (opts as dns.LookupAllOptions).all === true;
      if (all) cb(null, addresses);
      else cb(null, pinned.address, pinned.family);
    };

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      timeout: remainingMs,
      lookup: pinnedLookup as unknown as typeof dns.lookup,
      ...(isHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
    };

    const transport = isHttps ? https : http;
    req = transport.request(reqOptions, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        req?.destroy();
        finish({
          ok: false,
          status,
          errorCode: 'REDIRECT_REFUSED',
          error: `HTTP redirect (${status}) refused by outbound SSRF policy`,
        });
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      response.on('data', (chunk: Buffer) => {
        if (truncated) return;
        totalBytes += chunk.length;
        if (totalBytes > maxResponseBytes) {
          truncated = true;
          const keep = maxResponseBytes - (totalBytes - chunk.length);
          if (keep > 0) chunks.push(chunk.subarray(0, keep));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const responseHeaders = sanitizeResponseHeaders(response.headers);
        if (status >= 200 && status < 300) {
          finish({ ok: true, status, errorCode: null, error: null, bodyText, headers: responseHeaders });
        } else {
          finish({ ok: false, status, errorCode: `HTTP_${status}`, error: `HTTP ${status}`, bodyText, headers: responseHeaders });
        }
      });
      response.on('close', () => {
        if (truncated) {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          const responseHeaders = sanitizeResponseHeaders(response.headers);
          if (status >= 200 && status < 300) {
            finish({ ok: true, status, errorCode: null, error: null, bodyText, headers: responseHeaders });
          } else {
            finish({ ok: false, status, errorCode: `HTTP_${status}`, error: `HTTP ${status}`, bodyText, headers: responseHeaders });
          }
        }
      });
      response.on('error', (err) => {
        finish({ ok: false, status: status || null, errorCode: 'RESPONSE_ERROR', error: err.message });
      });
    });

    req.on('error', (err) => {
      finish({ ok: false, status: null, errorCode: 'TRANSPORT_ERROR', error: err.message });
    });

    req.on('timeout', () => {
      req?.destroy();
      finish({ ok: false, status: null, errorCode: 'TIMEOUT', error: 'Outbound request timed out' });
    });

    timer = setTimeout(() => {
      req?.destroy();
      finish({ ok: false, status: null, errorCode: 'TIMEOUT', error: 'Outbound request deadline exceeded' });
    }, remainingMs);
    timer.unref?.();

    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}
