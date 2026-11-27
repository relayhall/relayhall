/**
 * KnowledgeEndpointTrust.ts — the per-Service pinned trust dial for a private
 * knowledge source (the D1 container-profile design, slice D1-d: choice C5,
 * owner ruling E500; migration 175).
 *
 * ── WHAT IT IS ──
 *
 * A source on a private network with a self-made certificate cannot be reached
 * through Node's default trust store. Its registration (bundle format /2)
 * therefore records the endpoint's certificate PEM in the same act; the core
 * recomputes the certificate's sha256 and refuses unless it equals the
 * fingerprint the administrator confirmed. That Service is then `pinned` for
 * its whole life, chosen by the Service row and never by the address the
 * endpoint resolves to. Its dials trust exactly that one certificate:
 *
 *   - `ca: [that PEM]`: no other anchor. The default store and
 *     NODE_EXTRA_CA_CERTS are not used for it;
 *   - hostname verification against the certificate's SAN stays on;
 *   - the presented certificate's sha256 must equal the pinned one, so a
 *     different certificate with the same name is refused, even one the pinned
 *     certificate signed;
 *   - `agent: false`: no session or socket reuse;
 *   - the certificate's validity dates are enforced before the dial.
 *
 * Every other Service keeps Node's default trust store, unchanged. The
 * certificate is changed only by the step-up act "Replace endpoint
 * certificate" (the registration module's replace act).
 *
 * This module holds the pure parts: reading one certificate PEM, and turning a
 * Service row into the trust the dial client applies. Nothing here reads the
 * environment or the database.
 */
import crypto from 'crypto';
import net from 'net';

export const KNOWLEDGE_ENDPOINT_TRUST_MODES = ['default', 'pinned'] as const;
export type KnowledgeEndpointTrustMode = (typeof KNOWLEDGE_ENDPOINT_TRUST_MODES)[number];

/** The bound on one certificate PEM, the same as the column's CHECK. */
export const ENDPOINT_CERTIFICATE_PEM_MAX_LENGTH = 16384;

/** The trust a dial applies, read from the Service row. Absent = default. */
export type KnowledgeDialTrust =
  | { mode: 'default' }
  | { mode: 'pinned'; certificatePem: string | null; certificateSha256: string | null };

/** One endpoint certificate, read and checked. */
export interface EndpointCertificate {
  /** The certificate re-encoded as one PEM block (what the row stores). */
  pem: string;
  /** sha256 of the DER bytes, 64 lower-case hex digits. */
  sha256: string;
  notBefore: Date;
  notAfter: Date;
  subject: string;
  subjectAltName: string | null;
  x509: crypto.X509Certificate;
}

export class EndpointCertificateError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'EndpointCertificateError';
  }
}

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g;

/** sha256 over a certificate's DER bytes, as lower-case hex. */
export function certificateSha256(der: Buffer): string {
  return crypto.createHash('sha256').update(der).digest('hex');
}

/**
 * Read exactly ONE certificate from a PEM text. Refused by name: not a string,
 * too long, no certificate, more than one block of any kind (a chain, or a
 * private key beside the certificate), or bytes that are not a certificate.
 */
export function parseEndpointCertificate(value: unknown): EndpointCertificate {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new EndpointCertificateError('ENDPOINT_CERTIFICATE_INVALID', 'The endpoint certificate must be one PEM certificate block');
  }
  if (value.length > ENDPOINT_CERTIFICATE_PEM_MAX_LENGTH) {
    throw new EndpointCertificateError('ENDPOINT_CERTIFICATE_INVALID',
      `The endpoint certificate exceeds ${ENDPOINT_CERTIFICATE_PEM_MAX_LENGTH} characters`);
  }
  const blocks = [...value.matchAll(PEM_BLOCK)];
  const outside = value.replace(PEM_BLOCK, '').trim();
  if (blocks.length !== 1 || blocks[0][1] !== 'CERTIFICATE' || outside.length > 0) {
    throw new EndpointCertificateError('ENDPOINT_CERTIFICATE_NOT_ONE',
      'The endpoint certificate must be exactly one PEM CERTIFICATE block, with nothing else: no chain and no key');
  }
  let x509: crypto.X509Certificate;
  try {
    x509 = new crypto.X509Certificate(blocks[0][0]);
  } catch {
    throw new EndpointCertificateError('ENDPOINT_CERTIFICATE_INVALID', 'The endpoint certificate is not a readable X.509 certificate');
  }
  return {
    pem: x509.toString(),
    sha256: certificateSha256(x509.raw),
    notBefore: new Date(x509.validFrom),
    notAfter: new Date(x509.validTo),
    subject: x509.subject,
    subjectAltName: x509.subjectAltName ?? null,
    x509,
  };
}

/** Whether `now` lies inside the certificate's validity dates. */
export function certificateCurrent(certificate: Pick<EndpointCertificate, 'notBefore' | 'notAfter'>, now = Date.now()): boolean {
  return certificate.notBefore.getTime() <= now && now <= certificate.notAfter.getTime();
}

/**
 * Whether the certificate names the host of an endpoint URL: an address host
 * against the certificate's IP SANs, a name (an undotted compose service name
 * included) against its DNS names, as the dial's hostname check does.
 */
export function certificateNamesEndpoint(certificate: Pick<EndpointCertificate, 'x509'>, endpoint: string): boolean {
  let host: string;
  try {
    host = new URL(endpoint).hostname;
  } catch {
    return false;
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (net.isIP(bare) !== 0) return certificate.x509.checkIP(bare) !== undefined;
  return certificate.x509.checkHost(bare) !== undefined;
}

/** The trust-mode columns of a Service row (migration 175). */
export interface EndpointTrustRow {
  knowledge_endpoint_trust?: string | null;
  knowledge_endpoint_certificate_pem?: string | null;
  knowledge_endpoint_certificate_sha256?: string | null;
}

/**
 * The trust a dial of this row applies. A row that says `pinned` is passed on
 * as pinned even with its certificate missing, so the dial refuses it rather
 * than falling back to the default store. Any value but `pinned` is the
 * default store, as every row was before migration 175.
 */
export function dialTrustFor(row: EndpointTrustRow): KnowledgeDialTrust {
  if (row.knowledge_endpoint_trust === 'pinned') {
    return {
      mode: 'pinned',
      certificatePem: row.knowledge_endpoint_certificate_pem ?? null,
      certificateSha256: row.knowledge_endpoint_certificate_sha256 ?? null,
    };
  }
  return { mode: 'default' };
}

/** The columns every knowledge dial SELECT must carry, for `dialTrustFor`. */
export const ENDPOINT_TRUST_COLUMNS = ['knowledge_endpoint_trust', 'knowledge_endpoint_certificate_pem', 'knowledge_endpoint_certificate_sha256'] as const;
