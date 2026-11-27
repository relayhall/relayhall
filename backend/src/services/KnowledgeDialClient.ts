// KnowledgeDialClient.ts — RH-KW1 candidate A (card `0b4b779b`).
//
// The DIAL-time half of §4.2's outbound policy. Set time and dial time share
// one classifier (`KnowledgeSourcePolicy`), so the two enforcement points can
// never disagree about what an address means.
//
// ── WHY THIS IS NOT `fetch` AND NOT THE WEBHOOK PATH ──
//
// §4.2 requires connecting "ONLY to a validated address (socket-pinned
// lookup)" and refusing "if the connected peer is not in the validated set".
// Global `fetch` does not expose the socket's name resolution, so a validated
// answer and the answer the socket actually used are two different lookups
// and a DNS rebinder wins the gap. `undici` would supply that control and is
// NOT a dependency (census `abc71ffb` F6); owner decision D4(a) is ZERO new
// packages. The shipped outbound precedent, `WebhookService` `fetch(...)`,
// cannot pin a socket either. So this dials with `node:https` and a custom
// `lookup`, which is new code rather than a wrapper — F6 records exactly that.
//
// ── THE THREE THINGS THAT MAKE REBINDING LOSE ──
//
//  1. ONE resolution. The addresses are resolved once, here, and the custom
//     `lookup` hands the SAME list to the socket. There is no second
//     resolution for an attacker's short TTL to win.
//  2. EVERY record is validated, not the first. `dns.lookup(all:true)` can
//     return a public and a private address for one name; validating only the
//     one the socket happened to pick would admit the other on a retry.
//  3. The CONNECTED PEER is re-checked after connect against the validated
//     set. That is the backstop for anything below this module — a resolver
//     cache, a hosts file, a proxy — deciding differently than we did.
//
// Redirects are never followed (§4.2): a 3xx is a policy refusal, because
// following one would dial an address no set-time or dial-time check ever saw.
//
// ── TRUST: THE DEFAULT STORE, OR EXACTLY ONE PINNED CERTIFICATE ──
//
// A dial trusts Node's default trust store, unless its Service row is pinned
// (the D1 container-profile design, choice C5, owner ruling E500; migration
// 175; KnowledgeEndpointTrust.ts). A pinned dial trusts exactly the one
// certificate the row records: `ca` is that PEM and nothing else, the hostname
// check against its SAN stays on, the presented certificate's sha256 must equal
// the pinned one, `agent: false` reuses no socket or session, and the
// certificate's validity dates are checked before anything is dialed. The trust
// comes from the row through `options.trust`; nothing here reads it from the
// environment.

import https from 'https';
import dns from 'dns';
import net from 'net';
import tls from 'tls';
import crypto from 'crypto';
import type { LookupAddress } from 'dns';
import type { PeerCertificate } from 'tls';
import { classifyAddress, normalizeAddress, validateKnowledgeEndpoint } from './KnowledgeSourcePolicy';
import { certificateCurrent, type KnowledgeDialTrust } from './KnowledgeEndpointTrust';

export type { KnowledgeDialTrust } from './KnowledgeEndpointTrust';

/**
 * Unwrap the IPv4-MAPPED form for PEER COMPARISON ONLY.
 *
 * This is not a re-entry of the decoding the policy just deleted, and the
 * distinction is the direction of trust. `classifyAddress` decides about an
 * address a CALLER supplied, where a carrier is refused outright. This reads
 * an address the KERNEL reported for a socket already opened: Node reports a
 * v4 peer as `::ffff:a.b.c.d` on a dual-stack socket, while the validated set
 * holds the dotted quad the resolver returned. Without this unwrap every
 * legitimate IPv4 dial would fail its own peer check.
 *
 * It handles exactly one form and returns the input unchanged otherwise.
 */
function peerAddressForComparison(raw: string): string | null {
  const normalized = normalizeAddress(raw);
  if (normalized === null) return null;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(normalized);
  return mapped ? mapped[1] : normalized;
}

/** Core-authored outcome tokens. Source-authored text is NEVER forwarded. */
export type KnowledgeDialFailure =
  | 'refusedByPolicy'
  | 'timedOut'
  | 'transport'
  | 'rate-limited';

export interface KnowledgeDialSuccess {
  ok: true;
  status: number;
  /** Response headers, used by candidate C for Retry-After and etag handling. */
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** The peer actually connected to, normalized. Evidence, not decoration. */
  peerAddress: string;
}

export interface KnowledgeDialRefusal {
  ok: false;
  failure: KnowledgeDialFailure;
  /** A core-authored enum-ish token. Never source text. */
  reason: string;
  /** Present only for `rate-limited`: the source's Retry-After, parsed. */
  retryAfterSeconds?: number;
}

export type KnowledgeDialResult = KnowledgeDialSuccess | KnowledgeDialRefusal;

export interface KnowledgeDialOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT';
  /** Core-authored request body (a knowledge query). Never caller bytes verbatim. */
  body?: string;
  headers?: Record<string, string>;
  /**
   * Read the bounded response body on HTTP 429 instead of collapsing immediately
   * to `rate-limited`. Used by the write door (DD-5 §3.3), where 429 distinguishes
   * `daily_cap`, `staging_full`, and `daily_bytes`. Default false preserves read
   * fan-out behaviour byte-for-byte.
   */
  readBodyOn429?: boolean;
  /** §4.2 `knowledge_allowed_networks`. Empty ⇒ public addresses only. */
  allowedNetworks: readonly string[];
  /** Per-source deadline; candidate C supplies the ruled 500..8000 range. */
  timeoutMs?: number;
  /** Response body cap, so a hostile source cannot exhaust memory. */
  maxResponseBytes?: number;
  /**
   * **TEST-ONLY (owner decision D7(a)).** Extra trust anchors for the hostile
   * FIXTURE source's self-signed certificate. The seam is unreachable from
   * production configuration BY CONSTRUCTION: no environment variable, no
   * descriptor field and no database column feeds it — the only way to supply
   * one is for a caller to pass this option, and the guard below refuses that
   * outside `NODE_ENV=test`. A production dial leaves `ca` undefined (Node's
   * DEFAULT TRUST STORE) unless its Service row is pinned (`trust` below), and
   * a pinned dial ignores this seam: its `ca` is the pinned certificate alone.
   * The D7(a) drill lives in `__tests__/kw1KnowledgeOutboundPolicy.test.ts`:
   * remove the anchor and the fixture dial fails; census the tree and no
   * production file passes this option; and the pinned path accepts exactly
   * one certificate.
   */
  trustAnchors?: string | string[];
  /**
   * The trust of the Service row being dialed (migration 175), from
   * `KnowledgeEndpointTrust.dialTrustFor(row)`. Absent or `default`: Node's
   * default trust store. `pinned`: exactly the row's one certificate.
   */
  trust?: KnowledgeDialTrust;
  /**
   * §4.2's core→source channel authentication, mutual-TLS form: the client
   * identity core presents to the source. Supplied by
   * `KnowledgeChannelAuth.channelAuthDialOptions`; the bearer form travels as
   * a header instead. Both are CORE's identity, never the caller's — the
   * caller's credential never leaves core (§5.4).
   */
  clientCertificate?: { certificate: string; privateKey: string };
}

export const KNOWLEDGE_DIAL_DEFAULT_TIMEOUT_MS = 3000;
export const KNOWLEDGE_DIAL_MAX_RESPONSE_BYTES = 1048576;

const refusal = (failure: KnowledgeDialFailure, reason: string, retryAfterSeconds?: number): KnowledgeDialRefusal => ({
  ok: false,
  failure,
  reason,
  ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
});

/** The error a pinned dial's identity check raises for a certificate that is not the pinned one. */
const PINNED_CERTIFICATE_MISMATCH = 'pinned-certificate-mismatch';

/** The one certificate a pinned dial trusts, checked before anything is dialed. */
interface PinnedAnchor { pem: string; sha256: string }

/**
 * Read the pinned trust of a row: the PEM must be one readable certificate
 * whose sha256 is the recorded fingerprint, and today must lie inside its
 * validity dates. Anything else refuses the dial before a socket opens.
 */
function pinnedAnchorFor(trust: Extract<KnowledgeDialTrust, { mode: 'pinned' }>):
  { ok: true; anchor: PinnedAnchor } | { ok: false; reason: string } {
  if (typeof trust.certificatePem !== 'string' || typeof trust.certificateSha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(trust.certificateSha256)) {
    return { ok: false, reason: 'pinned-certificate-missing' };
  }
  let x509: crypto.X509Certificate;
  try {
    x509 = new crypto.X509Certificate(trust.certificatePem);
  } catch {
    return { ok: false, reason: 'pinned-certificate-invalid' };
  }
  if (crypto.createHash('sha256').update(x509.raw).digest('hex') !== trust.certificateSha256) {
    return { ok: false, reason: 'pinned-certificate-invalid' };
  }
  if (!certificateCurrent({ notBefore: new Date(x509.validFrom), notAfter: new Date(x509.validTo) })) {
    return { ok: false, reason: 'pinned-certificate-outside-validity' };
  }
  return { ok: true, anchor: { pem: x509.toString(), sha256: trust.certificateSha256 } };
}

/**
 * The TLS options of a pinned dial: the one certificate as the only anchor,
 * no shared agent, and an identity check that keeps the hostname check and
 * then demands the pinned fingerprint.
 */
function pinnedTlsOptions(anchor: PinnedAnchor): https.RequestOptions {
  return {
    ca: [anchor.pem],
    agent: false,
    checkServerIdentity: (hostname: string, certificate: PeerCertificate): Error | undefined => {
      const nameMismatch = tls.checkServerIdentity(hostname, certificate);
      if (nameMismatch) return nameMismatch;
      const presented = certificate.raw ? crypto.createHash('sha256').update(certificate.raw).digest('hex') : '';
      if (presented !== anchor.sha256) return new Error(PINNED_CERTIFICATE_MISMATCH);
      return undefined;
    },
  };
}

/**
 * Resolve a host and validate EVERY record. Returns the validated set, or a
 * refusal naming the core-authored reason. A literal host skips the resolver
 * and is classified directly — `https://2130706433/` must not become a DNS
 * question, and `KnowledgeSourcePolicy.normalizeAddress` is what recognises
 * that spelling as an address at all.
 */
export async function resolveAndValidate(
  hostname: string,
  allowedNetworks: readonly string[],
): Promise<{ ok: true; addresses: LookupAddress[] } | KnowledgeDialRefusal> {
  const literal = normalizeAddress(hostname);
  if (literal !== null) {
    const disposition = classifyAddress(literal, allowedNetworks);
    if (!disposition.admissible) {
      return refusal('refusedByPolicy', `address-refused:${disposition.reason}`);
    }
    return { ok: true, addresses: [{ address: literal, family: net.isIPv4(literal) ? 4 : 6 }] };
  }

  let records: LookupAddress[];
  try {
    records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  } catch {
    return refusal('transport', 'dns-resolution-failed');
  }
  if (records.length === 0) return refusal('transport', 'dns-empty');

  const validated: LookupAddress[] = [];
  for (const record of records) {
    const normalized = normalizeAddress(record.address);
    // EVERY record, not the first: a name answering with one public and one
    // private address must be refused, not partially admitted.
    const disposition = normalized === null
      ? { admissible: false as const, reason: 'not-an-address' as const }
      : classifyAddress(normalized, allowedNetworks);
    if (!disposition.admissible) {
      return refusal('refusedByPolicy', `address-refused:${disposition.reason}`);
    }
    validated.push({ address: normalized as string, family: net.isIPv4(normalized as string) ? 4 : 6 });
  }
  return { ok: true, addresses: validated };
}

/**
 * Dial a knowledge source under the full §4.2 policy. Every refusal is a
 * core-authored token; nothing the source wrote is ever part of one.
 */
export interface KnowledgeStreamDialOptions {
  url: string;
  method?: 'PUT';
  /** Raw caller byte stream for `PUT /knowledge-writes/documents/propose` (DD-5 §3.1). */
  stream: NodeJS.ReadableStream;
  /** Declared `Content-Length` (`1..16777216`), verified on the fly. */
  declaredLength: number;
  /** Declared `X-RH-Document-Sha256` (lowercase 64-hex), verified on the fly. */
  expectedSha256: string;
  headers?: Record<string, string>;
  allowedNetworks: readonly string[];
  timeoutMs?: number;
  maxResponseBytes?: number;
  readBodyOn429?: boolean;
  /**
   * TEST-ONLY seam (D7(a)): forwarded only from test options, refused outside NODE_ENV=test.
   */
  trustAnchors?: string | string[];
  trust?: KnowledgeDialTrust;
  clientCertificate?: { certificate: string; privateKey: string };
}

export type KnowledgeStreamDialInputFailure = {
  ok: false;
  failure: 'input';
  reason: 'length_mismatch' | 'digest_mismatch' | 'client_aborted';
  streamedBytes: number;
  computedSha256?: string;
};

export type KnowledgeStreamDialResult =
  | (KnowledgeDialSuccess & { streamedBytes: number; computedSha256: string })
  | (KnowledgeDialRefusal & { streamedBytes?: number; computedSha256?: string })
  | KnowledgeStreamDialInputFailure;

/** Default streaming upload timeout matching `frontend/nginx.conf` (300 s, DD-5 §3.4). */
export const KNOWLEDGE_STREAM_DIAL_DEFAULT_TIMEOUT_MS = 300_000;

type InternalDialOptions = KnowledgeDialOptions & {
  streamInput?: {
    stream: NodeJS.ReadableStream;
    declaredLength: number;
    expectedSha256: string;
  };
};

async function dialKnowledgeSourceCore(
  options: InternalDialOptions,
): Promise<KnowledgeDialResult | KnowledgeStreamDialResult> {
  if (options.trustAnchors !== undefined && process.env.NODE_ENV !== 'test') {
    // D7(a): the seam exists for the hostile fixture and nothing else.
    throw new Error('KnowledgeDialClient: trustAnchors is a test-only seam and is refused outside NODE_ENV=test');
  }

  let url: URL;
  try {
    // The SAME set-time statement, re-asserted at dial time (§4.2 requires
    // both). A row written before a policy tightened is refused here.
    url = new URL(validateKnowledgeEndpoint(options.url, 'endpoint', options.allowedNetworks));
  } catch {
    return refusal('refusedByPolicy', 'endpoint-policy-refused');
  }

  // A pinned row's certificate is read and its validity dates checked BEFORE
  // anything is resolved or dialed. A pinned row never falls back to the
  // default store: a missing, unreadable or expired pin refuses the dial.
  let pinned: PinnedAnchor | null = null;
  if (options.trust?.mode === 'pinned') {
    const anchor = pinnedAnchorFor(options.trust);
    if (!anchor.ok) return refusal('refusedByPolicy', anchor.reason);
    pinned = anchor.anchor;
  }

  const resolved = await resolveAndValidate(url.hostname, options.allowedNetworks);
  if (!('addresses' in resolved)) return resolved;
  const validatedSet = new Set(resolved.addresses.map((a) => a.address));

  const streamInput = options.streamInput;
  const timeoutMs = options.timeoutMs ?? (streamInput ? KNOWLEDGE_STREAM_DIAL_DEFAULT_TIMEOUT_MS : KNOWLEDGE_DIAL_DEFAULT_TIMEOUT_MS);
  const maxBytes = options.maxResponseBytes ?? KNOWLEDGE_DIAL_MAX_RESPONSE_BYTES;

  return new Promise<KnowledgeDialResult | KnowledgeStreamDialResult>((resolve) => {
    let settled = false;
    let responseReceived = false;
    let pumpingStopped = false;
    let streamEnded = false;
    let streamedBytes = 0;
    let computedSha256 = '';
    let pendingChunk: Buffer | null = null;
    const hasher = streamInput ? crypto.createHash('sha256') : null;

    const cleanupStream = () => {
      if (!streamInput) return;
      pumpingStopped = true;
      streamInput.stream.removeListener('data', onData);
      streamInput.stream.removeListener('end', onEnd);
      streamInput.stream.removeListener('error', onStreamError);
      streamInput.stream.removeListener('aborted', onStreamAborted);
      streamInput.stream.removeListener('close', onStreamClose);
    };

    const settle = (result: KnowledgeDialResult | KnowledgeStreamDialResult) => {
      if (settled) return;
      settled = true;
      cleanupStream();
      resolve(result);
    };

    const request = https.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? (streamInput ? 'PUT' : 'GET'),
        headers: options.headers ?? {},
        // SNI names a HOST, not an address: sending an IP literal as a server
        // name is invalid and makes identity verification fail for a reason
        // that has nothing to do with the policy under test. For a literal
        // host, OpenSSL verifies against the certificate's IP SANs instead.
        ...(normalizeAddress(url.hostname) === null ? { servername: url.hostname } : {}),
        // The pin. The socket never asks a resolver again.
        lookup: ((_host: string, lookupOptions: dns.LookupAllOptions, callback: (
          err: NodeJS.ErrnoException | null,
          address: string | LookupAddress[],
          family?: number,
        ) => void) => {
          if (lookupOptions && lookupOptions.all) {
            callback(null, resolved.addresses);
            return;
          }
          const first = resolved.addresses[0];
          callback(null, first.address, first.family);
        }) as unknown as typeof dns.lookup,
        // TEST-ONLY seam (D7(a)): never for a pinned row, whose `ca` is its pin.
        ...(pinned === null && options.trustAnchors !== undefined ? { ca: options.trustAnchors } : {}),
        // The pinned trust dial: exactly one certificate (see the header).
        ...(pinned !== null ? pinnedTlsOptions(pinned) : {}),
        ...(options.clientCertificate !== undefined
          ? { cert: options.clientCertificate.certificate, key: options.clientCertificate.privateKey }
          : {}),
      },
      (response) => {
        responseReceived = true;
        cleanupStream();
        if (streamInput && !streamEnded && typeof (streamInput.stream as { resume?: () => void }).resume === 'function') {
          streamInput.stream.on('error', () => undefined);
          (streamInput.stream as { resume: () => void }).resume();
        }

        const status = response.statusCode ?? 0;
        // §4.2: redirects are NOT followed. Following one would dial an
        // address neither the set-time nor the dial-time check ever saw.
        if (status >= 300 && status < 400) {
          response.destroy();
          request.destroy();
          settle(refusal('refusedByPolicy', 'redirect-not-followed'));
          return;
        }
        if (status === 429 && !options.readBodyOn429) {
          const header = response.headers['retry-after'];
          const raw = Array.isArray(header) ? header[0] : header;
          const parsed = raw !== undefined && /^[0-9]{1,6}$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
          response.destroy();
          request.destroy();
          settle(refusal('rate-limited', 'source-rate-limited', parsed));
          return;
        }

        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            response.destroy();
            request.destroy();
            settle(refusal('transport', 'response-too-large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const base: KnowledgeDialSuccess = {
            ok: true,
            status,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            peerAddress: peerAddressForComparison(response.socket?.remoteAddress ?? '') ?? '',
          };
          settle(streamInput ? { ...base, streamedBytes, computedSha256 } : base);
        });
        response.on('error', () => settle(refusal('transport', 'response-stream-failed')));
      },
    );

    let pumpingStarted = false;
    const startPumping = () => {
      if (pumpingStarted || settled || pumpingStopped || responseReceived || !streamInput) return;
      pumpingStarted = true;
      streamInput.stream.on('data', onData);
      streamInput.stream.on('end', onEnd);
      if (typeof (streamInput.stream as { resume?: () => void }).resume === 'function') {
        (streamInput.stream as { resume: () => void }).resume();
      }
      const readableState = streamInput.stream as { readableEnded?: boolean; readableLength?: number };
      if (readableState.readableEnded && (readableState.readableLength ?? 0) === 0) {
        onEnd();
      }
    };

    request.on('socket', (socket) => {
      const check = () => {
        const peer = peerAddressForComparison(socket.remoteAddress ?? '');
        // The backstop. If anything below this module resolved differently
        // than we did, the connection dies before a byte is written.
        if (peer === null || !validatedSet.has(peer)) {
          socket.destroy();
          request.destroy();
          settle(refusal('refusedByPolicy', 'peer-not-in-validated-set'));
          return;
        }
        if (streamInput) {
          const tlsSocket = socket as typeof socket & { encrypted?: boolean; _secureEstablished?: boolean };
          if (tlsSocket.encrypted && !tlsSocket._secureEstablished) {
            tlsSocket.once('secureConnect', startPumping);
          } else {
            startPumping();
          }
        }
      };
      if (socket.remoteAddress && !socket.connecting) check();
      else socket.once('connect', check);
    });

    request.setTimeout(timeoutMs, () => {
      request.destroy();
      settle(refusal('timedOut', 'per-source-deadline'));
    });
    request.on('error', (error: Error) => {
      if (streamInput && responseReceived) return;
      settle(refusal('transport',
        error?.message === PINNED_CERTIFICATE_MISMATCH ? PINNED_CERTIFICATE_MISMATCH : 'connect-failed'));
    });

    const onData = (chunk: Buffer | string) => {
      if (!streamInput || settled || pumpingStopped) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;

      const nextTotal = streamedBytes + buf.length;
      if (nextTotal > streamInput.declaredLength) {
        streamedBytes = nextTotal;
        pendingChunk = null;
        request.destroy();
        if (typeof (streamInput.stream as { pause?: () => void }).pause === 'function') {
          (streamInput.stream as { pause: () => void }).pause();
        }
        settle({ ok: false, failure: 'input', reason: 'length_mismatch', streamedBytes });
        return;
      }

      if (pendingChunk !== null) {
        const toWrite = pendingChunk;
        pendingChunk = null;
        const canContinue = request.write(toWrite);
        if (!canContinue && typeof (streamInput.stream as { pause?: () => void }).pause === 'function') {
          (streamInput.stream as { pause: () => void }).pause();
          request.once('drain', () => {
            if (!settled && !pumpingStopped && typeof (streamInput.stream as { resume?: () => void }).resume === 'function') {
              (streamInput.stream as { resume: () => void }).resume();
            }
          });
        }
      }

      streamedBytes = nextTotal;
      hasher!.update(buf);
      pendingChunk = buf;
    };

    const onEnd = () => {
      if (streamEnded) return;
      streamEnded = true;
      if (!streamInput || settled || pumpingStopped || responseReceived) return;
      if (streamedBytes !== streamInput.declaredLength) {
        pendingChunk = null;
        request.destroy();
        settle({ ok: false, failure: 'input', reason: 'length_mismatch', streamedBytes });
        return;
      }
      computedSha256 = hasher!.digest('hex');
      if (computedSha256 !== streamInput.expectedSha256) {
        pendingChunk = null;
        request.destroy();
        settle({ ok: false, failure: 'input', reason: 'digest_mismatch', streamedBytes, computedSha256 });
        return;
      }
      const finalChunk = pendingChunk;
      pendingChunk = null;
      if (finalChunk !== null) request.write(finalChunk);
      request.end();
    };

    const onStreamError = () => {
      if (settled || pumpingStopped || responseReceived) return;
      pendingChunk = null;
      request.destroy();
      settle({ ok: false, failure: 'input', reason: 'client_aborted', streamedBytes });
    };

    const onStreamAborted = () => {
      if (settled || pumpingStopped || responseReceived) return;
      pendingChunk = null;
      request.destroy();
      settle({ ok: false, failure: 'input', reason: 'client_aborted', streamedBytes });
    };

    const onStreamClose = () => {
      if (streamEnded || settled || pumpingStopped || responseReceived) return;
      const incoming = streamInput?.stream as { complete?: boolean; readableEnded?: boolean } | undefined;
      if (incoming?.complete === true || incoming?.readableEnded === true) return;
      pendingChunk = null;
      request.destroy();
      settle({ ok: false, failure: 'input', reason: 'client_aborted', streamedBytes });
    };

    if (streamInput) {
      const incoming = streamInput.stream as { aborted?: boolean; errored?: unknown; pause?: () => void };
      if (incoming.aborted || incoming.errored) {
        request.destroy();
        settle({ ok: false, failure: 'input', reason: 'client_aborted', streamedBytes: 0 });
        return;
      }
      if (typeof incoming.pause === 'function') {
        incoming.pause();
      }
      streamInput.stream.on('error', onStreamError);
      streamInput.stream.on('aborted', onStreamAborted);
      streamInput.stream.on('close', onStreamClose);
      request.flushHeaders();
      return;
    }

    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

export async function dialKnowledgeSource(options: KnowledgeDialOptions): Promise<KnowledgeDialResult> {
  return await dialKnowledgeSourceCore(options) as KnowledgeDialResult;
}

/**
 * Stream a document upload to a knowledge source under the full §4.2 outbound
 * policy (DD-5 §3.1, §3.3). Counts bytes and computes SHA-256 on the fly while
 * holding at most one stream chunk in memory (zero disk files, zero full-body
 * buffers), aborts immediately at `declaredLength + 1` bytes, and aborts before
 * flushing the final chunk if total length or SHA-256 disagrees with the
 * caller's declared headers.
 */
export async function dialKnowledgeSourceStream(
  options: KnowledgeStreamDialOptions,
): Promise<KnowledgeStreamDialResult> {
  const { stream, declaredLength, expectedSha256, ...rest } = options;
  return await dialKnowledgeSourceCore({
    ...rest,
    method: options.method ?? 'PUT',
    streamInput: { stream, declaredLength, expectedSha256 },
  }) as KnowledgeStreamDialResult;
}
