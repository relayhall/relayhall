/**
 * TelemetryExportTransport — SSRF-hardened, DNS-pinned, single-deadline OTLP/HTTP
 * transport (RH-TW1d, card `097c9b79`, matching `RH-P3.C6` & `SS-5`).
 *
 * Security invariants:
 *   - Resolves DNS once with `{ all: true }` and validates EVERY returned IP
 *     via `outboundAddressVerdict`.
 *   - Default (`allowPrivateAddress=false`): public unicast HTTPS only.
 *   - Private mode (`allowPrivateAddress=true`): admits ONLY `PRIVATE`,
 *     `LOOPBACK`, and `SHARED_ADDRESS_SPACE`; `LINK_LOCAL` (169.254/16,
 *     fe80::/10), `MULTICAST`, `RESERVED`, `UNSPECIFIED`, `IPV4_MAPPED`, and
 *     `IPV4_CARRIER` remain unconditionally refused.
 *   - `http:` is refused for public-unicast IPs even when `allowPrivateAddress=true`.
 *   - Pins TCP/TLS connection to the validated IP via custom `lookup`.
 *   - Single monotonic deadline covers DNS + TCP/TLS + write + response read.
 *   - Refuses all HTTP 3xx redirects (`redirectRefused`).
 *   - Caps response body at 64 KiB (`oversizedResponse`).
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { outboundAddressVerdict } from '../utils/outboundAddressPolicy';

export const TELEMETRY_EXPORT_MAX_RESPONSE_BYTES = 65_536;

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true },
) => Promise<dns.LookupAddress[]>;

export interface TelemetryExportTransportRequest {
  url: URL;
  headers: Readonly<Record<string, string>>;
  allowPrivateAddress: boolean;
  timeoutMs: number;
  bodyJson: string;
}

export type TelemetryExportSendResult =
  | { ok: true; status: number }
  | {
      ok: false;
      kind:
        | 'host_unresolvable'
        | 'address_refused'
        | 'redirect_refused'
        | 'oversized_response'
        | 'http_error'
        | 'timeout'
        | 'network_error';
      retryable: boolean;
      status?: number;
      reason?: string;
    };

export interface TelemetryExportTransport {
  send(request: TelemetryExportTransportRequest): Promise<TelemetryExportSendResult>;
}

export function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

export function isAddressPermittedForExport(
  address: string,
  protocol: string,
  allowPrivateAddress: boolean,
): { allowed: true } | { allowed: false; reason: string } {
  const verdict = outboundAddressVerdict(address);
  if (verdict.allowed) {
    if (protocol === 'http:') {
      return { allowed: false, reason: 'HTTP_PUBLIC_ADDRESS_REFUSED' };
    }
    return { allowed: true };
  }
  const privateClass =
    verdict.reason === 'PRIVATE' ||
    verdict.reason === 'LOOPBACK' ||
    verdict.reason === 'SHARED_ADDRESS_SPACE';
  if (allowPrivateAddress && privateClass) {
    return { allowed: true };
  }
  return { allowed: false, reason: verdict.reason };
}

export async function resolvePinnedExportAddress(
  url: URL,
  allowPrivateAddress: boolean,
  lookupFn: DnsLookupAllFn = (h, opts) => dns.promises.lookup(h, opts),
): Promise<
  | { ok: true; pinned: { address: string; family: number }; hostname: string }
  | {
      ok: false;
      kind: 'host_unresolvable' | 'address_refused';
      retryable: boolean;
      reason: string;
    }
> {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowPrivateAddress)) {
    return {
      ok: false,
      kind: 'address_refused',
      retryable: false,
      reason: 'PROTOCOL_NOT_PERMITTED',
    };
  }

  const host = stripIpv6Brackets(url.hostname);
  const ipFamily = net.isIP(host);
  let resolved: dns.LookupAddress[];
  if (ipFamily !== 0) {
    resolved = [{ address: host, family: ipFamily }];
  } else {
    try {
      resolved = await lookupFn(host, { all: true });
    } catch {
      return {
        ok: false,
        kind: 'host_unresolvable',
        retryable: true,
        reason: 'HOST_UNRESOLVABLE',
      };
    }
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    return {
      ok: false,
      kind: 'host_unresolvable',
      retryable: true,
      reason: 'HOST_UNRESOLVABLE',
    };
  }

  for (const candidate of resolved) {
    const check = isAddressPermittedForExport(
      candidate.address,
      url.protocol,
      allowPrivateAddress,
    );
    if (!check.allowed) {
      return {
        ok: false,
        kind: 'address_refused',
        retryable: false,
        reason: check.reason,
      };
    }
  }

  return {
    ok: true,
    pinned: { address: resolved[0].address, family: resolved[0].family },
    hostname: host,
  };
}

export function createHttpTelemetryExportTransport(
  lookupFn?: DnsLookupAllFn,
): TelemetryExportTransport {
  return {
    async send(request: TelemetryExportTransportRequest): Promise<TelemetryExportSendResult> {
      const deadlineAt = Date.now() + request.timeoutMs;
      let dnsTimer: NodeJS.Timeout | null = null;
      const dnsOutcome = await Promise.race([
        resolvePinnedExportAddress(request.url, request.allowPrivateAddress, lookupFn),
        new Promise<never>((_, reject) => {
          dnsTimer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), request.timeoutMs);
          dnsTimer.unref();
        }),
      ]).catch(() => ({
        ok: false as const,
        kind: 'timeout' as const,
        retryable: true,
        reason: 'DEADLINE_EXCEEDED',
      }));
      if (dnsTimer) clearTimeout(dnsTimer);

      if (!dnsOutcome.ok) {
        return dnsOutcome;
      }

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        return { ok: false, kind: 'timeout', retryable: true, reason: 'DEADLINE_EXCEEDED' };
      }

      const { pinned, hostname } = dnsOutcome;
      const bodyBuffer = Buffer.from(request.bodyJson, 'utf8');
      const isHttps = request.url.protocol === 'https:';
      const defaultPort = isHttps ? 443 : 80;
      const port = request.url.port === '' ? defaultPort : Number(request.url.port);

      return new Promise<TelemetryExportSendResult>((resolve) => {
        let settled = false;
        let req: http.ClientRequest | null = null;
        let deadlineTimer: NodeJS.Timeout | null = null;

        const finish = (result: TelemetryExportSendResult): void => {
          if (settled) return;
          settled = true;
          if (deadlineTimer) clearTimeout(deadlineTimer);
          resolve(result);
        };

        const headers: Record<string, string> = {
          ...request.headers,
          Host: request.url.host,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': String(bodyBuffer.length),
          'User-Agent': 'RelayHall-OTLP-Exporter/1.1',
        };

        const pinnedLookup = (
          _hostname: string,
          options: dns.LookupOneOptions | dns.LookupAllOptions | number,
          callback: (...args: never[]) => void,
        ): void => {
          const all =
            typeof options === 'object' &&
            options !== null &&
            (options as dns.LookupAllOptions).all === true;
          const cb = callback as unknown as (
            err: NodeJS.ErrnoException | null,
            address: string | dns.LookupAddress[],
            family?: number,
          ) => void;
          if (all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        };

        const options: https.RequestOptions = {
          protocol: request.url.protocol,
          hostname,
          port,
          path: `${request.url.pathname}${request.url.search}`,
          method: 'POST',
          headers,
          timeout: remainingMs,
          lookup: pinnedLookup,
          ...(isHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
        };

        const handleResponse = (response: http.IncomingMessage): void => {
          const status = response.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            response.destroy();
            req?.destroy();
            finish({
              ok: false,
              kind: 'redirect_refused',
              retryable: false,
              status,
              reason: 'REDIRECT_REFUSED',
            });
            return;
          }

          const declaredLength = Number(response.headers['content-length']);
          if (
            Number.isFinite(declaredLength) &&
            declaredLength > TELEMETRY_EXPORT_MAX_RESPONSE_BYTES
          ) {
            response.destroy();
            req?.destroy();
            finish({
              ok: false,
              kind: 'oversized_response',
              retryable: false,
              status,
              reason: 'RESPONSE_TOO_LARGE',
            });
            return;
          }

          let receivedBytes = 0;
          response.on('data', (chunk: Buffer) => {
            receivedBytes += chunk.length;
            if (receivedBytes > TELEMETRY_EXPORT_MAX_RESPONSE_BYTES) {
              response.destroy();
              req?.destroy();
              finish({
                ok: false,
                kind: 'oversized_response',
                retryable: false,
                status,
                reason: 'RESPONSE_TOO_LARGE',
              });
            }
          });

          response.on('end', () => {
            if (status >= 200 && status < 300) {
              finish({ ok: true, status });
              return;
            }
            const retryable = status === 408 || status === 429 || status >= 500;
            finish({
              ok: false,
              kind: 'http_error',
              retryable,
              status,
              reason: `HTTP_${status}`,
            });
          });

          response.on('error', () => {
            finish({
              ok: false,
              kind: 'network_error',
              retryable: true,
              status,
              reason: 'RESPONSE_STREAM_ERROR',
            });
          });
        };

        req = isHttps
          ? https.request(options, handleResponse)
          : http.request(options, handleResponse);

        deadlineTimer = setTimeout(() => {
          req?.destroy();
          finish({ ok: false, kind: 'timeout', retryable: true, reason: 'DEADLINE_EXCEEDED' });
        }, remainingMs);
        deadlineTimer.unref();

        req.on('timeout', () => {
          req?.destroy();
          finish({ ok: false, kind: 'timeout', retryable: true, reason: 'SOCKET_TIMEOUT' });
        });

        req.on('error', () => {
          finish({ ok: false, kind: 'network_error', retryable: true, reason: 'REQUEST_ERROR' });
        });

        req.end(bodyBuffer);
      });
    },
  };
}

export const defaultTelemetryExportTransport = createHttpTelemetryExportTransport();
