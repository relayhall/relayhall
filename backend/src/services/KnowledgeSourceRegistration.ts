/**
 * KnowledgeSourceRegistration.ts — two-way registration of a knowledge source,
 * the CORE half (card 08792425, member N6; the default-store design's choice C7,
 * "two-way registration, no new credential type").
 *
 * ── THE ACT ──
 *
 *  1. An installer prints a REGISTRATION BUNDLE: the endpoint, a descriptor
 *     carrying a protocol_version 2 knowledgeSource block, and the sha256
 *     fingerprint of the endpoint's TLS certificate.
 *  2. An administrator, signed in, uploads it on the Services page, confirms the
 *     fingerprint against the installer's console, and spends a single-use
 *     step-up bound to (`knowledge.source.register`, that fingerprint). The core
 *     then, in ONE transaction: creates the Service, publishes the descriptor,
 *     publishes the Service, records the endpoints, the allowed networks for a
 *     private endpoint and the credential reference NAME on the owner plane,
 *     records the confirmed fingerprint, and writes one audit row.
 *  3. The page offers a RETURN BUNDLE: the Service id (the audience), the
 *     issuer, the core's assertion public keys and the lifecycle public key.
 *     Public material only, never a secret.
 *  4. The operator places the channel bearer in the core's environment under
 *     the reference name and restarts the core. Until then every dial of this
 *     source is refused `unavailable:transport`, exactly as today, and the page
 *     says so.
 *
 * ── THE REFERENCE NAME MUST BE FREE ──
 *
 * Step 4 is the operator placing THIS source's bearer. A fresh registration
 * cannot have had it yet, so a derived reference name that is already in use
 * would hand this new endpoint a bearer placed for something else. The act
 * refuses REGISTRATION_CREDENTIAL_REFERENCE_TAKEN, by name and before anything
 * is written or the step-up is spent, when the derived name (from the slug the
 * administrator gave, or from the bundle's name) collides, after
 * `credentialReferenceKey` folds case, Unicode compatibility forms, marks,
 * invisible characters, whitespace and separators, with:
 *   (a) a reference that RESOLVES now in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS
 *       (reason `resolves`, checked on the exact name);
 *   (b) any ENTRY name in that variable, resolving or not (reason
 *       `environment-entry`);
 *   (c) the `knowledge_core_credential_ref` of ANY Service row, draft,
 *       published or retired (reason `service-reference`). A hard-deleted
 *       Service leaves no row; its old entry, if still in the environment, is
 *       caught by (a) or (b).
 *
 * ── TRUST: FORMAT /1 AND FORMAT /2 ──
 *
 * A bundle of format /1 (`rh.knowledge-source.registration/1`) adds no trust:
 * the core dials that source only through Node's default trust store, and its
 * fingerprint is an upload-time check by a person, never read at dial time.
 *
 * A bundle of format /2 (`rh.knowledge-source.registration/2`, the D1
 * container-profile design, choice C5, owner ruling E500) also carries
 * `certificatePem`, the endpoint's certificate. The core recomputes its sha256
 * and refuses unless it equals the fingerprint the administrator confirmed;
 * the Service is then `pinned` for its whole life (migration 175) and its
 * dials trust exactly that certificate (KnowledgeEndpointTrust.ts). The
 * certificate changes only through `replaceEndpointCertificate`, a step-up
 * act bound to (`knowledge.source.certificate_replace`, the new fingerprint)
 * with one audit row.
 *
 * ── WHAT THIS DOES NOT DO ──
 *
 * No new credential type, no new authority path: the grants the
 * source needs are filed and decided through the existing change-request flow
 * on /approvals, and the channel credential is the existing reference-name
 * mechanism of `KnowledgeChannelAuth`.
 */
import crypto from 'crypto';
import type { PoolClient } from 'pg';
import { trimMatchingChar } from '../utils/pathNormalization';
import { pool } from '../db/connection';
import { serviceRegistry, ServiceRegistryError, type ServiceRecord } from './ServiceRegistry';
import { validateDescriptor, DescriptorError, type ServiceDescriptor } from '../utils/serviceDescriptor';
import {
  KnowledgePolicyError, validateAllowedNetworks, validateCoreCredentialRef, validateKnowledgeEndpoint,
} from './KnowledgeSourcePolicy';
import { stepUpRequiredError, stepUpService } from './StepUpService';
import { auditService, type AuditActor } from './AuditService';
import { KNOWLEDGE_CHANNEL_CREDENTIALS_ENV, resolveChannelCredential } from './KnowledgeChannelAuth';
import { knowledgeAssertionJwks, knowledgeAssertionKeysetConfigured } from './KnowledgeAssertionSigner';
import {
  lifecyclePublicKeyFor,
  lifecycleSelectionFor,
  readLifecyclePinStatusView,
  type LifecyclePinMode,
  type LifecycleRefusalReason,
} from './KnowledgeLifecycleExporter';
import {
  EndpointCertificateError, certificateCurrent, certificateNamesEndpoint, parseEndpointCertificate,
  type EndpointCertificate, type KnowledgeEndpointTrustMode,
} from './KnowledgeEndpointTrust';
import { readSourceStatus } from './KnowledgeSourceStatus';

export const REGISTRATION_BUNDLE_SCHEMA = 'rh.knowledge-source.registration/1';
/** Format /2 (D1-d, E500): format /1 plus `certificatePem`; the Service is pinned to that certificate. */
export const REGISTRATION_BUNDLE_SCHEMA_V2 = 'rh.knowledge-source.registration/2';
export const REGISTRATION_BUNDLE_SCHEMAS = [REGISTRATION_BUNDLE_SCHEMA, REGISTRATION_BUNDLE_SCHEMA_V2] as const;
export const RETURN_BUNDLE_SCHEMA = 'rh.knowledge-source.return/1';
export const REGISTRATION_STATE_SCHEMA = 'rh.knowledge-source.registration-state/1';
/** The step-up action; its target is the bundle's certificate fingerprint. */
export const KNOWLEDGE_SOURCE_REGISTER_STEP_UP_ACTION = 'knowledge.source.register';
/** The audit action of the act, success or denied. */
export const KNOWLEDGE_SOURCE_REGISTER_AUDIT_ACTION = 'knowledge.source.register';
/** The step-up action of "Replace endpoint certificate"; its target is the NEW certificate's fingerprint. */
export const KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION = 'knowledge.source.certificate_replace';
/** The audit action of that act, success or denied: the same one string (owner ruling E612, K-C2b). */
export const KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_AUDIT_ACTION = KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION;
/** The request fields of that act. */
export const CERTIFICATE_REPLACE_REQUEST_FIELDS = ['certificatePem', 'confirmedFingerprint', 'confirmation', 'expectedCurrentSha256', 'stepUpToken'];
/** A refusal before a Service exists is audited against the bundle's fingerprint. */
export const KNOWLEDGE_SOURCE_REGISTRATION_RESOURCE_TYPE = 'knowledge_source_registration';
/** The prefix of the reference name the core proposes for the channel bearer. */
export const CREDENTIAL_REFERENCE_PREFIX = 'knowledge-source/';
/** The serialized bundle bound: the descriptor's own bound plus room for the envelope. */
export const REGISTRATION_BUNDLE_MAX_BYTES = 300 * 1024;

const BUNDLE_FIELDS = ['schema', 'name', 'slug', 'description', 'endpoint', 'getEndpoint', 'writeEndpoint', 'descriptor', 'certificateSha256'];
/** Format /2 adds exactly one field. */
const BUNDLE_FIELDS_V2 = [...BUNDLE_FIELDS, 'certificatePem'];
/**
 * The request fields of the registration act. `fulfils` (KA-4 part C, owner
 * ruling E632) cites the pending request for a new source this registration
 * answers: checked for its shape (a full UUID) only, and closed, or recorded
 * as not closed, inside the act's transaction.
 */
export const REGISTRATION_REQUEST_FIELDS = ['bundle', 'confirmedFingerprint', 'confirmation', 'allowedNetworks', 'slug', 'stepUpToken', 'fulfils'];
const CONFIRMATIONS = ['checked', 'typed'] as const;
export type FingerprintConfirmation = (typeof CONFIRMATIONS)[number];

/** The members a public JWK may carry in a return bundle; anything else is dropped. */
export const RETURN_BUNDLE_JWK_MEMBERS = ['kty', 'crv', 'x', 'kid', 'alg', 'use'] as const;

export class KnowledgeSourceRegistrationError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
    /** Extra named members of the refusal body (e.g. the `reason` of a taken reference). */
    public readonly details?: Record<string, string>,
  ) {
    super(message);
    this.name = 'KnowledgeSourceRegistrationError';
  }
}

function refuse(status: number, code: string, message: string, field?: string): never {
  throw new KnowledgeSourceRegistrationError(status, code, message, field);
}

/** A parsed, validated registration bundle. */
export interface RegistrationBundle {
  name: string;
  slug: string;
  description: string;
  endpoint: string;
  getEndpoint: string | null;
  writeEndpoint: string | null;
  descriptor: ServiceDescriptor;
  certificateSha256: string;
  bundleSha256: string;
  /** Format /2 only: the endpoint certificate the Service is pinned to. Null for format /1. */
  certificate: EndpointCertificate | null;
}

/**
 * A certificate fingerprint as an installer may print it: 64 hex digits, upper
 * or lower case, optionally in colon-separated pairs, optionally prefixed
 * `sha256:` or `SHA256 Fingerprint=`. Normalized to 64 lower-case hex digits,
 * or null when it is not one.
 */
export function normalizeFingerprint(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  let text = value.trim();
  text = text.replace(/^sha256\s*(fingerprint)?\s*[:=]\s*/i, '');
  const compact = /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){31}$/.test(text) ? text.replace(/:/g, '') : text;
  return /^[0-9a-fA-F]{64}$/.test(compact) ? compact.toLowerCase() : null;
}

/** The fingerprint as a person compares it: upper-case colon-separated pairs. */
export function displayFingerprint(sha256: string): string {
  return (sha256.toUpperCase().match(/.{2}/g) ?? []).join(':');
}

/** A slug the Service registry accepts, derived from the bundle's name when it names none. */
export function slugFrom(name: string): string {
  const normalized = name.toLowerCase().normalize('NFKD');
  let slug = '';
  let pendingHyphen = false;
  for (let i = 0; i < normalized.length && slug.length < 64; i += 1) {
    const code = normalized.charCodeAt(i);
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      if (pendingHyphen && slug.length > 0) {
        if (slug.length >= 63) break;
        slug += '-';
      }
      slug += normalized[i];
      pendingHyphen = false;
    } else {
      pendingHyphen = true;
    }
  }
  return slug.length > 0 ? slug : 'knowledge-source';
}

/** The reference NAME the core records for the channel bearer. A name, never a value. */
export function credentialReferenceFor(slug: string): string {
  return `${CREDENTIAL_REFERENCE_PREFIX}${slug}`;
}

/**
 * The form two reference names are compared in: two names with the same key
 * are one name to a person reading the environment. It folds Unicode
 * compatibility forms (NFKD), drops combining marks and invisible format
 * characters, lower-cases, and reads every run of whitespace, '.', '_', ':' and
 * '-' as one separator and every run of '/' as one '/', trimmed at each '/'.
 */
export function credentialReferenceKey(reference: string): string {
  const collapsed = reference.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase()
    .replace(/[\s._:\-]+/gu, '-').replace(/\/+/g, '/');
  return trimMatchingChar(
    collapsed.split('/').map((segment) => trimMatchingChar(segment, '-')).join('/'),
    '/',
  );
}

/** Why a derived reference name is not free (the `reason` of REGISTRATION_CREDENTIAL_REFERENCE_TAKEN). */
export type CredentialReferenceTakenReason = 'resolves' | 'environment-entry' | 'service-reference';
export const CREDENTIAL_REFERENCE_TAKEN = 'REGISTRATION_CREDENTIAL_REFERENCE_TAKEN';

/** The entry NAMES of the channel-credential variable; never a value. Empty when it is absent or not a JSON object. */
function channelCredentialEntryNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[KNOWLEDGE_CHANNEL_CREDENTIALS_ENV];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed as object) : [];
  } catch {
    return [];
  }
}

function referenceTaken(reason: CredentialReferenceTakenReason, reference: string, detail: string): never {
  throw new KnowledgeSourceRegistrationError(409, CREDENTIAL_REFERENCE_TAKEN,
    `The channel credential reference '${reference}' this registration would record is already in use: ${detail}. `
    + 'A new source must get a name nobody has placed a bearer under yet: register it with another slug.',
    'slug', { reason });
}

/**
 * Refuse a derived reference name that is not free (see the header). Runs
 * inside the act's transaction, under its lock, before the step-up is spent
 * and before anything is written. Names only, never a value.
 */
export async function assertCredentialReferenceFree(queryable: Queryable, reference: string): Promise<void> {
  const key = credentialReferenceKey(reference);
  // (a) the exact name resolves now: a bearer is already placed under it.
  if (resolveChannelCredential(reference) !== null) {
    referenceTaken('resolves', reference, `${KNOWLEDGE_CHANNEL_CREDENTIALS_ENV} already holds a channel credential under this name`);
  }
  // (b) any entry, resolving or not, whose name is this name to a person.
  const entry = channelCredentialEntryNames().find((name) => credentialReferenceKey(name) === key);
  if (entry !== undefined) {
    referenceTaken('environment-entry', reference, `${KNOWLEDGE_CHANNEL_CREDENTIALS_ENV} already has an entry named '${entry}'`);
  }
  // (c) any Service row, retired included, that records this name.
  const recorded = await queryable.query(
    `SELECT id, status, knowledge_core_credential_ref AS ref FROM services
      WHERE knowledge_core_credential_ref IS NOT NULL ORDER BY created_at, id`);
  const holder = recorded.rows.find((row) => credentialReferenceKey(String(row.ref)) === key);
  if (holder) {
    referenceTaken('service-reference', reference,
      `Service ${holder.id} (${holder.status}) records the reference '${holder.ref}'`);
  }
}

function policy<T>(work: () => T): T {
  try {
    return work();
  } catch (e) {
    if (e instanceof KnowledgePolicyError) refuse(422, e.code, e.message, `bundle.${e.field}`);
    throw e;
  }
}

/**
 * Parse and validate an uploaded bundle. Every refusal is NAMED and points at
 * the field: REGISTRATION_BUNDLE_INVALID, REGISTRATION_BUNDLE_SCHEMA_UNSUPPORTED,
 * REGISTRATION_BUNDLE_TOO_LARGE, REGISTRATION_DESCRIPTOR_NOT_V2,
 * REGISTRATION_FINGERPRINT_INVALID, the descriptor's own DESCRIPTOR_* codes and
 * the outbound policy's own endpoint codes.
 */
export function parseRegistrationBundle(raw: unknown, allowedNetworks: readonly string[]): RegistrationBundle {
  let value = raw;
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > REGISTRATION_BUNDLE_MAX_BYTES) {
      refuse(413, 'REGISTRATION_BUNDLE_TOO_LARGE', `The bundle exceeds ${REGISTRATION_BUNDLE_MAX_BYTES} bytes`, 'bundle');
    }
    try {
      value = JSON.parse(value);
    } catch {
      refuse(422, 'REGISTRATION_BUNDLE_INVALID', 'The bundle is not valid JSON', 'bundle');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    refuse(422, 'REGISTRATION_BUNDLE_INVALID', 'The bundle must be a JSON object', 'bundle');
  }
  const bundle = value as Record<string, unknown>;
  const canonical = JSON.stringify(bundle);
  if (Buffer.byteLength(canonical, 'utf8') > REGISTRATION_BUNDLE_MAX_BYTES) {
    refuse(413, 'REGISTRATION_BUNDLE_TOO_LARGE', `The bundle exceeds ${REGISTRATION_BUNDLE_MAX_BYTES} bytes`, 'bundle');
  }
  const pinned = bundle.schema === REGISTRATION_BUNDLE_SCHEMA_V2;
  const fields = pinned ? BUNDLE_FIELDS_V2 : BUNDLE_FIELDS;
  const unknown = Object.keys(bundle).filter((key) => !fields.includes(key)).sort();
  if (unknown.length > 0) {
    refuse(422, 'REGISTRATION_BUNDLE_INVALID', `Unknown bundle fields: ${unknown.join(', ')}`, `bundle.${unknown[0]}`);
  }
  if (!(REGISTRATION_BUNDLE_SCHEMAS as readonly unknown[]).includes(bundle.schema)) {
    refuse(422, 'REGISTRATION_BUNDLE_SCHEMA_UNSUPPORTED',
      `The bundle schema must be '${REGISTRATION_BUNDLE_SCHEMA}' or '${REGISTRATION_BUNDLE_SCHEMA_V2}'`, 'bundle.schema');
  }
  if (typeof bundle.name !== 'string' || bundle.name.trim().length === 0 || bundle.name.length > 128) {
    refuse(422, 'REGISTRATION_BUNDLE_INVALID', 'The bundle name must be a non-empty string of at most 128 characters', 'bundle.name');
  }
  const name = (bundle.name as string).trim();
  if (bundle.description !== undefined && (typeof bundle.description !== 'string' || bundle.description.length > 4096)) {
    refuse(422, 'REGISTRATION_BUNDLE_INVALID', 'The bundle description must be a string of at most 4096 characters', 'bundle.description');
  }
  if (bundle.slug !== undefined && typeof bundle.slug !== 'string') {
    refuse(422, 'REGISTRATION_BUNDLE_INVALID', 'The bundle slug must be a string', 'bundle.slug');
  }
  const certificateSha256 = normalizeFingerprint(bundle.certificateSha256);
  if (!certificateSha256) {
    refuse(422, 'REGISTRATION_FINGERPRINT_INVALID',
      'certificateSha256 must be the sha256 fingerprint of the endpoint certificate: 64 hex digits, optionally in colon-separated pairs',
      'bundle.certificateSha256');
  }
  const endpoint = policy(() => validateKnowledgeEndpoint(bundle.endpoint, 'endpoint', allowedNetworks));
  const getEndpoint = bundle.getEndpoint === undefined || bundle.getEndpoint === null
    ? null : policy(() => validateKnowledgeEndpoint(bundle.getEndpoint, 'getEndpoint', allowedNetworks));
  const writeEndpoint = bundle.writeEndpoint === undefined || bundle.writeEndpoint === null
    ? null : policy(() => validateKnowledgeEndpoint(bundle.writeEndpoint, 'writeEndpoint', allowedNetworks));
  let descriptor: ServiceDescriptor;
  try {
    descriptor = validateDescriptor(bundle.descriptor);
  } catch (e) {
    if (e instanceof DescriptorError) refuse(422, e.code, e.message, `bundle.${e.field}`);
    throw e;
  }
  // Descriptor v2 (§9.2 step 1): the dynamic-opaque knowledge block the
  // default store serves. A v1 static block is registered by hand on the owner
  // plane, as today; this act is for v2 sources only.
  if (descriptor!.knowledgeSource?.protocol_version !== 2) {
    refuse(422, 'REGISTRATION_DESCRIPTOR_NOT_V2',
      'The bundle descriptor must carry a knowledgeSource block with protocol_version 2', 'bundle.descriptor.knowledgeSource');
  }
  // Format /2: the certificate the Service will be pinned to. Its sha256 must
  // be the fingerprint the bundle carries (and so the one the administrator
  // confirms against the installer's console); it must name every endpoint's
  // host, as the dial's hostname check will; and it must be current.
  const certificate = pinned
    ? checkedEndpointCertificate(bundle.certificatePem, 'bundle.certificatePem', certificateSha256!,
      [endpoint, getEndpoint, writeEndpoint].filter((value): value is string => value !== null))
    : null;
  return {
    name,
    slug: typeof bundle.slug === 'string' && bundle.slug.length > 0 ? bundle.slug : slugFrom(name),
    description: typeof bundle.description === 'string' ? bundle.description : '',
    endpoint,
    getEndpoint,
    writeEndpoint,
    descriptor: descriptor!,
    certificateSha256: certificateSha256!,
    bundleSha256: crypto.createHash('sha256').update(canonical).digest('hex'),
    certificate,
  };
}

/**
 * One endpoint certificate for the pinned trust dial, checked: exactly one
 * readable PEM certificate (REGISTRATION_CERTIFICATE_INVALID /
 * REGISTRATION_CERTIFICATE_NOT_ONE); its sha256 equal to `expectedSha256`
 * (REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH); naming the host of every
 * endpoint (REGISTRATION_CERTIFICATE_NAME_MISMATCH); and current
 * (REGISTRATION_CERTIFICATE_NOT_CURRENT).
 */
export function checkedEndpointCertificate(value: unknown, field: string, expectedSha256: string, endpoints: readonly string[]): EndpointCertificate {
  let certificate: EndpointCertificate;
  try {
    certificate = parseEndpointCertificate(value);
  } catch (e) {
    if (e instanceof EndpointCertificateError) {
      refuse(422, e.code === 'ENDPOINT_CERTIFICATE_NOT_ONE' ? 'REGISTRATION_CERTIFICATE_NOT_ONE' : 'REGISTRATION_CERTIFICATE_INVALID', e.message, field);
    }
    throw e;
  }
  if (certificate.sha256 !== expectedSha256) {
    refuse(422, 'REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH',
      `The certificate's sha256 fingerprint is ${displayFingerprint(certificate.sha256)}, not the confirmed `
      + `${displayFingerprint(expectedSha256)}: this is not the certificate the installer printed`, field);
  }
  const unnamed = endpoints.find((endpoint) => !certificateNamesEndpoint(certificate, endpoint));
  if (unnamed !== undefined) {
    refuse(422, 'REGISTRATION_CERTIFICATE_NAME_MISMATCH',
      `The certificate does not name the host of ${unnamed}: the dial checks the host name against the certificate's subjectAltName`, field);
  }
  if (!certificateCurrent(certificate)) {
    refuse(422, 'REGISTRATION_CERTIFICATE_NOT_CURRENT',
      `The certificate is valid from ${certificate.notBefore.toISOString()} to ${certificate.notAfter.toISOString()}, not now`, field);
  }
  return certificate;
}

/** The confirmation the administrator gave, checked against the bundle. */
export function checkFingerprintConfirmation(bundle: RegistrationBundle, confirmed: unknown, method: unknown): FingerprintConfirmation {
  if (!(CONFIRMATIONS as readonly unknown[]).includes(method)) {
    refuse(422, 'REGISTRATION_CONFIRMATION_INVALID', "confirmation must be 'checked' or 'typed'", 'confirmation');
  }
  if (normalizeFingerprint(confirmed) !== bundle.certificateSha256) {
    refuse(422, 'REGISTRATION_FINGERPRINT_NOT_CONFIRMED',
      "The confirmed fingerprint does not match the bundle's certificate fingerprint: compare it with the installer's console again",
      'confirmedFingerprint');
  }
  return method as FingerprintConfirmation;
}

/**
 * A JWK cut down to its public members. A private member can never pass. Only
 * an Ed25519 OKP key is carried: its whole public half is `x`. Any other key
 * type would lose public members here (an EC key's `y`, an RSA key's `n` and
 * `e`), so it is REFUSED by name rather than handed over mangled.
 */
export function publicJwk(jwk: Record<string, unknown>): Record<string, string> {
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || jwk.x.length === 0) {
    refuse(503, 'RETURN_BUNDLE_KEY_UNSUPPORTED',
      `The return bundle carries Ed25519 (OKP) public keys only; key '${String(jwk.kid ?? 'unnamed')}' is `
      + `${String(jwk.kty ?? 'untyped')}${jwk.crv ? ` ${String(jwk.crv)}` : ''}. Configure an Ed25519 key for it.`);
  }
  const out: Record<string, string> = {};
  for (const member of RETURN_BUNDLE_JWK_MEMBERS) {
    if (typeof jwk[member] === 'string') out[member] = jwk[member] as string;
  }
  return out;
}

export interface RegistrationRow {
  service_id: string;
  certificate_sha256: string;
  fingerprint_confirmation: FingerprintConfirmation;
  confirmed_by: string;
  confirmed_at: Date | string;
  bundle_sha256: string;
  step_up_token_id: string;
  /** The Service row's trust (migration 175), read beside the registration. */
  knowledge_endpoint_trust: KnowledgeEndpointTrustMode;
  knowledge_endpoint_certificate_pem: string | null;
  knowledge_endpoint_certificate_sha256: string | null;
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

async function registrationRow(queryable: Queryable, serviceId: string, lock = false): Promise<RegistrationRow | null> {
  const result = await queryable.query(
    `SELECT r.*, s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem, s.knowledge_endpoint_certificate_sha256
       FROM knowledge_source_registrations r JOIN services s ON s.id = r.service_id
      WHERE r.service_id = $1${lock ? ' FOR UPDATE OF s, r' : ''}`, [serviceId]);
  return (result.rows[0] as RegistrationRow | undefined) ?? null;
}

/**
 * The registration rows of several Services, each with its Service row's trust
 * (migration 175): the SAME columns `registrationRow` reads, so every reader of
 * a registration state reports the trust the dial applies. A reader that read
 * the registration table alone would show a pinned source as `default`.
 */
export async function registrationRowsFor(queryable: Queryable, serviceIds: readonly string[]): Promise<RegistrationRow[]> {
  const result = await queryable.query(
    `SELECT r.*, s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem, s.knowledge_endpoint_certificate_sha256
       FROM knowledge_source_registrations r JOIN services s ON s.id = r.service_id
      WHERE r.service_id = ANY($1::uuid[])`, [serviceIds]);
  return result.rows as RegistrationRow[];
}

/** The certificate a pinned registration trusts now, or null for the default store. */
function pinnedCertificateOf(registration: RegistrationRow): { sha256: string; pem: string } | null {
  if (registration.knowledge_endpoint_trust !== 'pinned') return null;
  if (!registration.knowledge_endpoint_certificate_pem || !registration.knowledge_endpoint_certificate_sha256) return null;
  return { sha256: registration.knowledge_endpoint_certificate_sha256, pem: registration.knowledge_endpoint_certificate_pem };
}

/** The return bundle (§9.2 step 2): public material only, never a secret. */
export interface ReturnBundle {
  schema: typeof RETURN_BUNDLE_SCHEMA;
  serviceId: string;
  audience: string;
  issuer: string;
  certificateSha256: string;
  credentialReference: string | null;
  assertionKeys: { keys: Array<Record<string, string>> };
  lifecycleKey: { kid: string; jwk: Record<string, string> } | null;
}

export function buildReturnBundle(service: ServiceRecord, registration: RegistrationRow, issuer: string): ReturnBundle {
  const assertionKeys = knowledgeAssertionKeysetConfigured()
    ? knowledgeAssertionJwks().keys.map((jwk) => publicJwk(jwk))
    : [];
  const lifecycle = lifecyclePublicKeyFor(service.id);
  return {
    schema: RETURN_BUNDLE_SCHEMA,
    serviceId: service.id,
    audience: service.id,
    issuer,
    // A pinned source: the certificate the core trusts NOW (it changes only by
    // "Replace endpoint certificate"); otherwise the fingerprint as confirmed.
    certificateSha256: pinnedCertificateOf(registration)?.sha256 ?? registration.certificate_sha256,
    credentialReference: service.knowledgeCoreCredentialRef,
    assertionKeys: { keys: assertionKeys },
    lifecycleKey: lifecycle ? { kid: lifecycle.kid, jwk: publicJwk(lifecycle.jwk) } : null,
  };
}

/** What the page shows for one registered source: its state, honestly, and the operator's step by NAME. */
export interface RegistrationState {
  schemaVersion: typeof REGISTRATION_STATE_SCHEMA;
  service: { id: string; slug: string; name: string; status: string; currentDescriptorVersion: number | null };
  endpoints: { query: string | null; get: string | null; write: string | null; allowedNetworks: string[] };
  fingerprint: { sha256: string; display: string; confirmation: FingerprintConfirmation; confirmedBy: string; confirmedAt: string };
  /**
   * How the core trusts the endpoint (migration 175). `default`: Node's default
   * trust store, the fingerprint above is an upload-time check only. `pinned`:
   * exactly `certificate`, changed only by the "Replace endpoint certificate"
   * act (`replace`).
   */
  trust: {
    mode: KnowledgeEndpointTrustMode;
    certificate: {
      sha256: string; display: string; notBefore: string; notAfter: string; current: boolean;
      subject: string; subjectAltName: string | null; pem: string;
    } | null;
    replace: { method: 'POST'; path: string; stepUpAction: typeof KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION; stepUpTarget: 'the new certificate fingerprint' } | null;
  };
  channel: {
    credentialReference: string | null;
    environmentVariable: typeof KNOWLEDGE_CHANNEL_CREDENTIALS_ENV;
    /** Whether the reference resolves in THIS process's environment. Never the value. */
    resolves: boolean;
    /** What a dial of this source answers now. */
    dial: 'refused' | 'ready';
    refusal: 'unavailable:transport' | null;
  };
  operatorSteps: Array<{ id: string; done: boolean; text: string }>;
  lifecycleExport: {
    configured: boolean;
    keyRecorded: boolean;
    pinMode: LifecyclePinMode | null;
    currentServiceState: string | null;
    acceptedServiceStates: string[];
    acceptedStateCount: number;
    lastGoodRenewalAt: string | null;
    lastRefusalReason: LifecycleRefusalReason | null;
    lastRefusalAt: string | null;
    staleSinceAt: string | null;
  };
  assertionKeysConfigured: boolean;
  grantsForApproval: {
    scope: 'knowledge-contents:read';
    targetType: 'grant.rows';
    change: { rules: Array<{ resourceType: 'service'; selectorForm: 'exact'; selectorIds: string[]; verbs: ['read'] }> };
    decidedOn: '/approvals';
    /**
     * The same grant made directly on the owner plane (Administration > Access grants,
     * `POST /grants`): its ceiling is the `root` scope, so root or an `admin` or
     * `orchestrator` login session makes it; an `operator` session is refused.
     */
    direct: { surface: '/settings/access'; granteeType: 'principal'; resourceType: 'service'; resourceId: string; verb: 'read' };
  };
}

/** The trust block of the state: the pinned certificate read back from the row, never re-trusted from input. */
function trustState(service: ServiceRecord, registration: RegistrationRow): RegistrationState['trust'] {
  const pin = pinnedCertificateOf(registration);
  if (registration.knowledge_endpoint_trust !== 'pinned') return { mode: 'default', certificate: null, replace: null };
  let certificate: RegistrationState['trust']['certificate'] = null;
  if (pin) {
    try {
      const read = parseEndpointCertificate(pin.pem);
      certificate = {
        sha256: pin.sha256, display: displayFingerprint(pin.sha256),
        notBefore: read.notBefore.toISOString(), notAfter: read.notAfter.toISOString(), current: certificateCurrent(read),
        subject: read.subject, subjectAltName: read.subjectAltName, pem: read.pem,
      };
    } catch {
      certificate = null;
    }
  }
  return {
    mode: 'pinned',
    certificate,
    replace: {
      method: 'POST', path: `/knowledge-source-registrations/${service.id}/endpoint-certificate`,
      stepUpAction: KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION, stepUpTarget: 'the new certificate fingerprint',
    },
  };
}

export function registrationState(service: ServiceRecord, registration: RegistrationRow): RegistrationState {
  const reference = service.knowledgeCoreCredentialRef;
  const resolves = resolveChannelCredential(reference) !== null;
  const pinView = readLifecyclePinStatusView(service.id);
  const lifecycleConfigured = pinView.configured;
  return {
    schemaVersion: REGISTRATION_STATE_SCHEMA,
    service: {
      id: service.id, slug: service.slug, name: service.name, status: service.status,
      currentDescriptorVersion: service.currentDescriptorVersion,
    },
    endpoints: {
      query: service.knowledgeQueryEndpoint, get: service.knowledgeGetEndpoint, write: service.knowledgeWriteEndpoint,
      allowedNetworks: service.knowledgeAllowedNetworks,
    },
    fingerprint: {
      sha256: registration.certificate_sha256,
      display: displayFingerprint(registration.certificate_sha256),
      confirmation: registration.fingerprint_confirmation,
      confirmedBy: String(registration.confirmed_by),
      confirmedAt: new Date(registration.confirmed_at).toISOString(),
    },
    trust: trustState(service, registration),
    channel: {
      credentialReference: reference,
      environmentVariable: KNOWLEDGE_CHANNEL_CREDENTIALS_ENV,
      resolves,
      dial: resolves ? 'ready' : 'refused',
      refusal: resolves ? null : 'unavailable:transport',
    },
    // NAMES ONLY. The value is printed by the installer on its own host and is
    // never shown, sent or stored here.
    operatorSteps: [
      {
        id: 'place-channel-bearer',
        done: resolves,
        text: `On the core host, as root: add an entry named "${reference}" to the JSON in ${KNOWLEDGE_CHANNEL_CREDENTIALS_ENV}, `
          + 'of the form {"bearer": <the channel bearer the installer printed>}. Keep every other entry.',
      },
      {
        id: 'restart-core',
        done: resolves,
        text: 'Restart the core so it reads the new environment. Until then every search of this source answers unavailable:transport.',
      },
    ],
    lifecycleExport: {
      configured: lifecycleConfigured,
      keyRecorded: lifecyclePublicKeyFor(service.id) !== null,
      pinMode: pinView.pinMode,
      currentServiceState: pinView.currentServiceState,
      acceptedServiceStates: pinView.acceptedServiceStates,
      acceptedStateCount: pinView.acceptedStateCount,
      lastGoodRenewalAt: pinView.lastGoodRenewalAt,
      lastRefusalReason: pinView.lastRefusalReason,
      lastRefusalAt: pinView.lastRefusalAt,
      staleSinceAt: pinView.staleSinceAt,
    },
    assertionKeysConfigured: knowledgeAssertionKeysetConfigured(),
    grantsForApproval: {
      scope: 'knowledge-contents:read',
      targetType: 'grant.rows',
      change: { rules: [{ resourceType: 'service', selectorForm: 'exact', selectorIds: [service.id], verbs: ['read'] }] },
      decidedOn: '/approvals',
      direct: { surface: '/settings/access', granteeType: 'principal', resourceType: 'service', resourceId: service.id, verb: 'read' },
    },
  };
}

export interface RegisterInput {
  bundle: RegistrationBundle;
  confirmation: FingerprintConfirmation;
  /** The fingerprint the administrator confirmed (the route checked it; the core function checks it again in the transaction). */
  confirmedFingerprint: unknown;
  allowedNetworks: string[];
  stepUpToken: unknown;
  principalId: string;
  actor: AuditActor;
  /** KA-4 part C: close the cited request for a new source once the Service exists (see the core function). */
  fulfil?: FulfilNotice;
}

/**
 * KA-4 part C (owner rulings E629-E635): the caller's closing of a cited
 * request for a new source, run INSIDE the act's transaction once the Service
 * exists, with the act's own step-up as evidence (never consumed again). It
 * answers what the act records as `fulfils` ({approvalId, closed, code?}); a
 * notice it cannot close never refuses the registration.
 */
export type FulfilNotice = (client: PoolClient, serviceId: string, evidence: ActEvidence) => Promise<Record<string, unknown>>;

/** What the core function of the registration act takes (the E597 amendment §4.4.1). */
export interface KnowledgeSourceRegistrationApply {
  bundle: RegistrationBundle;
  /** How the fingerprint was confirmed, and the value confirmed: re-compared with the bundle here, in the transaction. */
  confirmation: FingerprintConfirmation;
  confirmedFingerprint: unknown;
  allowedNetworks: string[];
  /** The person who confirms and registers: the administrator, or the decider of a change request. */
  principalId: string;
  actor: AuditActor;
  /** The step-up that authorised the act: the direct wrapper's own, or a decided change request's. */
  evidence: ActEvidence;
  /** KA-4 part C: close the cited request for a new source (FulfilNotice). */
  fulfil?: FulfilNotice;
}

/** Validate the allowed networks the administrator gave for a private endpoint. */
export function parseAllowedNetworks(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  return policy(() => validateAllowedNetworks(value, 'allowedNetworks'));
}

async function burnStepUp(client: PoolClient, input: { stepUpToken: unknown; principalId: string; fingerprint: string }):
  Promise<{ tokenId: string; method: string }> {
  if (typeof input.stepUpToken !== 'string' || input.stepUpToken.length === 0) {
    throw await stepUpRequiredError(input.principalId, KNOWLEDGE_SOURCE_REGISTER_STEP_UP_ACTION, input.fingerprint,
      'Registering a knowledge source needs a single-use step-up bound to (knowledge.source.register, the certificate fingerprint)', client);
  }
  return stepUpService.consume(client, {
    token: input.stepUpToken, principalId: input.principalId,
    action: KNOWLEDGE_SOURCE_REGISTER_STEP_UP_ACTION, targetId: input.fingerprint,
  });
}

/**
 * THE ACT, in one transaction: the DIRECT path (a login session of root or an
 * administrator, on the dashboard or REST). A taken credential reference is
 * refused first, before the step-up is spent. A refusal anywhere rolls
 * everything back, including the step-up's consumption, so a refused
 * registration leaves no Service, no row and no spent step-up behind. The
 * serialization lock makes the duplicate checks and the writes one decision.
 * The work after the step-up is the core function below, given this act's own
 * step-up as its evidence (the E597 amendment §4.4.1); a decided change
 * request (target `knowledge.source_register`) calls the same core function
 * with the decision's step-up instead, and burns no second one.
 */
export async function registerKnowledgeSource(input: RegisterInput):
  Promise<{ service: ServiceRecord; registration: RegistrationRow; fulfils?: Record<string, unknown> }> {
  const { bundle } = input;
  const credentialReference = policy(() => validateCoreCredentialRef(credentialReferenceFor(bundle.slug), 'credentialReference'));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('knowledge-source-registration', 0))");
    // The derived reference name must be free: refused before the step-up is
    // spent and before anything is written (see the header).
    await assertCredentialReferenceFree(client, credentialReference);
    const stepUp = await burnStepUp(client, { stepUpToken: input.stepUpToken, principalId: input.principalId, fingerprint: bundle.certificateSha256 });
    const registered = await applyKnowledgeSourceRegistration(client, {
      bundle, confirmation: input.confirmation, confirmedFingerprint: input.confirmedFingerprint,
      allowedNetworks: input.allowedNetworks, principalId: input.principalId, actor: input.actor,
      evidence: { tokenId: stepUp.tokenId, method: stepUp.method }, fulfil: input.fulfil,
    });
    await client.query('COMMIT');
    return registered;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/**
 * THE CORE FUNCTION of the registration act (the E597 amendment §4.4.1, owner
 * ruling E612), run inside the CALLER's transaction and under the caller's
 * authority decision. It burns no step-up: `evidence` names the one that
 * authorised the act (the direct wrapper's, or a decided change request's,
 * whose approval id it then carries), and the audit row records it. It
 * re-checks the fingerprint confirmation and every refusal under the
 * registration lock (so a caller that checked earlier cannot act on a stale
 * read), creates and publishes the Service, records the owner plane, pins a
 * format /2 Service and writes ONE audit row. A refusal throws; the caller's
 * rollback undoes everything, its own step-up consumption included.
 */
export async function applyKnowledgeSourceRegistration(client: PoolClient, input: KnowledgeSourceRegistrationApply):
  Promise<{ service: ServiceRecord; registration: RegistrationRow; fulfils?: Record<string, unknown> }> {
  const { bundle } = input;
  checkFingerprintConfirmation(bundle, input.confirmedFingerprint, input.confirmation);
  const credentialReference = policy(() => validateCoreCredentialRef(credentialReferenceFor(bundle.slug), 'credentialReference'));
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('knowledge-source-registration', 0))");
  await assertCredentialReferenceFree(client, credentialReference);
  const stepUp = input.evidence;
  {
    // Duplicates, by name. A Service that is retired no longer holds its
    // endpoint or its fingerprint; a published or draft one does.
    const endpointTaken = await client.query(
      `SELECT id FROM services WHERE status <> 'retired' AND knowledge_query_endpoint = $1 LIMIT 1`, [bundle.endpoint]);
    if (endpointTaken.rows.length > 0) {
      refuse(409, 'REGISTRATION_ENDPOINT_TAKEN',
        `A registered knowledge source already uses this endpoint (Service ${endpointTaken.rows[0].id})`, 'bundle.endpoint');
    }
    const fingerprintHolder = await certificateHolder(client, bundle.certificateSha256, null);
    if (fingerprintHolder !== null) {
      refuse(409, 'REGISTRATION_FINGERPRINT_TAKEN',
        `A registered knowledge source already presents this certificate (Service ${fingerprintHolder})`,
        'bundle.certificateSha256');
    }

    const options = { transaction: client };
    let service = await serviceRegistry.register(
      { slug: bundle.slug, name: bundle.name, description: bundle.description, kind: 'service' }, input.principalId, options);
    service = (await serviceRegistry.publishDescriptor(service.id, bundle.descriptor, service.revision, input.principalId, options)).service;
    service = await serviceRegistry.update(service.id, { status: 'published' }, service.revision, input.principalId, options);
    service = await serviceRegistry.updateOwnerPlane(service.id, {
      knowledgeQueryEndpoint: bundle.endpoint,
      ...(bundle.getEndpoint ? { knowledgeGetEndpoint: bundle.getEndpoint } : {}),
      ...(bundle.writeEndpoint ? { knowledgeWriteEndpoint: bundle.writeEndpoint } : {}),
      knowledgeCoreCredentialRef: credentialReference,
      knowledgeAllowedNetworks: input.allowedNetworks,
    }, service.revision, input.principalId, { ...options, auditActor: input.actor });

    // Format /2: the Service is pinned, in the same act, to the certificate
    // whose sha256 is the confirmed fingerprint (checked at parse). Pinned for
    // its whole life (migration 175's trigger).
    if (bundle.certificate) {
      await client.query(
        `UPDATE services SET knowledge_endpoint_trust = 'pinned', knowledge_endpoint_certificate_pem = $2,
                knowledge_endpoint_certificate_sha256 = $3 WHERE id = $1`,
        [service.id, bundle.certificate.pem, bundle.certificate.sha256]);
    }

    await client.query(
      `INSERT INTO knowledge_source_registrations
         (service_id, certificate_sha256, fingerprint_confirmation, confirmed_by, bundle_sha256, step_up_token_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [service.id, bundle.certificateSha256, input.confirmation, input.principalId, bundle.bundleSha256, stepUp.tokenId]);
    const registration = (await registrationRow(client, service.id)) as RegistrationRow;
    // KA-4 part C: the cited request for a new source, closed (or recorded as
    // not closed) in this transaction, with this act's step-up as evidence.
    const fulfils = input.fulfil ? await input.fulfil(client, service.id, stepUp) : undefined;

    // ONE row for the act, carrying the fingerprint exactly as confirmed.
    await auditService.record({
      action: KNOWLEDGE_SOURCE_REGISTER_AUDIT_ACTION,
      actor: input.actor,
      resourceType: 'service',
      resourceId: service.id,
      metadata: {
        certificateSha256: bundle.certificateSha256,
        fingerprintConfirmation: input.confirmation,
        bundleSha256: bundle.bundleSha256,
        endpoint: bundle.endpoint,
        allowedNetworks: input.allowedNetworks,
        credentialReference,
        descriptorVersion: service.currentDescriptorVersion,
        endpointTrust: bundle.certificate ? 'pinned' : 'default',
        ...(bundle.certificate ? { certificateNotAfter: bundle.certificate.notAfter.toISOString() } : {}),
        stepUpTokenId: stepUp.tokenId,
        stepUpMethod: stepUp.method,
        ...(stepUp.approvalId ? { approvalId: stepUp.approvalId } : {}),
        ...(fulfils ? { fulfils } : {}),
      },
    }, client);
    return { service, registration, ...(fulfils ? { fulfils } : {}) };
  }
}

/**
 * The non-retired Service, other than `exceptServiceId`, that already presents
 * this certificate: as the fingerprint it registered with, or as the
 * certificate it is pinned to now. Null when none does.
 */
async function certificateHolder(queryable: Queryable, sha256: string, exceptServiceId: string | null): Promise<string | null> {
  const held = await queryable.query(
    `SELECT s.id FROM services s
       LEFT JOIN knowledge_source_registrations r ON r.service_id = s.id
      WHERE s.status <> 'retired' AND ($2::uuid IS NULL OR s.id <> $2::uuid)
        AND (r.certificate_sha256 = $1 OR s.knowledge_endpoint_certificate_sha256 = $1)
      ORDER BY s.id LIMIT 1`, [sha256, exceptServiceId]);
  return held.rows.length > 0 ? String(held.rows[0].id) : null;
}

/** The step-up that authorised an act: a direct step-up burned by the wrapper, or (later, KA-2) a decided change request's. */
export interface ActEvidence {
  tokenId: string;
  method: string;
  approvalId?: string;
}

/** What the core function of "Replace endpoint certificate" takes. */
export interface EndpointCertificateReplacement {
  serviceId: string;
  /** The new certificate, already read and checked (`checkedEndpointCertificate`). */
  certificate: EndpointCertificate;
  /**
   * How the administrator confirmed the new fingerprint against the installer's
   * console, and the VALUE they confirmed (E597 §4.4.2): re-compared with the
   * certificate's sha256 here, in the transaction.
   */
  confirmation: { mode: FingerprintConfirmation; value: string };
  /** The certificate the act replaces: refused REGISTRATION_CERTIFICATE_STALE if the row is pinned to another one now. */
  expectedCurrentSha256: string;
  principalId: string;
  actor: AuditActor;
  evidence: ActEvidence;
}

/**
 * The refusals of a replacement, read under the act's lock and before any
 * step-up is spent: a registered, PINNED Service; pinned NOW to
 * `expectedCurrentSha256`; a certificate that differs from it and that no
 * other non-retired Service presents. Returns the current pin.
 */
async function checkEndpointCertificateReplacement(client: Queryable, input: {
  serviceId: string; certificate: EndpointCertificate; expectedCurrentSha256: string;
}): Promise<{ sha256: string; pem: string }> {
  const current = await registrationRow(client, input.serviceId, true);
  if (!current) refuse(404, 'REGISTRATION_NOT_FOUND', 'No knowledge source was registered under this Service id');
  const pin = pinnedCertificateOf(current!);
  if (!pin) {
    refuse(409, 'REGISTRATION_NOT_PINNED',
      'This knowledge source is not pinned: the core reaches it through its default trust store, so there is no endpoint certificate to replace');
  }
  if (pin!.sha256 !== input.expectedCurrentSha256) {
    refuse(409, 'REGISTRATION_CERTIFICATE_STALE',
      `The source is pinned to ${displayFingerprint(pin!.sha256)} now, not to ${displayFingerprint(input.expectedCurrentSha256)}: `
      + 'the certificate was changed since this replacement was prepared', 'expectedCurrentSha256');
  }
  if (pin!.sha256 === input.certificate.sha256) {
    refuse(409, 'REGISTRATION_CERTIFICATE_UNCHANGED', 'This is the certificate the source is already pinned to', 'certificatePem');
  }
  const holder = await certificateHolder(client, input.certificate.sha256, input.serviceId);
  if (holder !== null) {
    refuse(409, 'REGISTRATION_FINGERPRINT_TAKEN',
      `A registered knowledge source already presents this certificate (Service ${holder})`, 'certificatePem');
  }
  return pin!;
}

/**
 * THE CORE FUNCTION of "Replace endpoint certificate" (the D1 container-profile
 * design, choice C5, owner ruling E500; the E597 amendment §4.4 and §6), run
 * inside the CALLER's transaction and under the caller's authority decision.
 * It re-checks every refusal (so a caller that checked earlier cannot act on a
 * stale read), re-pins the row, and writes ONE audit row naming the step-up
 * that authorised it (`evidence`). It burns no step-up itself: the direct
 * wrapper below burns its own, and a later change-request executor passes the
 * decision's. The Service revision is NOT changed: the lifecycle exporter pins
 * it, and a certificate change is not an owner-plane edit.
 */
export async function applyEndpointCertificateReplacement(client: PoolClient, input: EndpointCertificateReplacement): Promise<RegistrationRow> {
  if (!(CONFIRMATIONS as readonly unknown[]).includes(input.confirmation?.mode)) {
    refuse(422, 'REGISTRATION_CONFIRMATION_INVALID', "confirmation must be 'checked' or 'typed'", 'confirmation');
  }
  if (normalizeFingerprint(input.confirmation.value) !== input.certificate.sha256) {
    refuse(422, 'REGISTRATION_FINGERPRINT_NOT_CONFIRMED',
      "The confirmed fingerprint does not match the new certificate's fingerprint: compare it with the installer's console again",
      'confirmedFingerprint');
  }
  const pin = await checkEndpointCertificateReplacement(client, input);
  await client.query(
    `UPDATE services SET knowledge_endpoint_certificate_pem = $2, knowledge_endpoint_certificate_sha256 = $3
      WHERE id = $1 AND knowledge_endpoint_trust = 'pinned'`, [input.serviceId, input.certificate.pem, input.certificate.sha256]);
  const registration = (await registrationRow(client, input.serviceId)) as RegistrationRow;
  await auditService.record({
    action: KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_AUDIT_ACTION,
    actor: input.actor,
    resourceType: 'service',
    resourceId: input.serviceId,
    metadata: {
      previousCertificateSha256: pin.sha256,
      certificateSha256: input.certificate.sha256,
      fingerprintConfirmation: input.confirmation.mode,
      certificateNotBefore: input.certificate.notBefore.toISOString(),
      certificateNotAfter: input.certificate.notAfter.toISOString(),
      stepUpTokenId: input.evidence.tokenId,
      stepUpMethod: input.evidence.method,
      ...(input.evidence.approvalId ? { approvalId: input.evidence.approvalId } : {}),
    },
  }, client);
  return registration;
}

export interface ReplaceCertificateInput {
  serviceId: string;
  certificatePem: unknown;
  confirmedFingerprint: unknown;
  confirmation: unknown;
  /** Optional on the direct act: the pin the administrator saw on the page. Absent: the pin read under the lock. */
  expectedCurrentSha256?: unknown;
  stepUpToken: unknown;
  principalId: string;
  actor: AuditActor;
}

/**
 * THE DIRECT ACT (dashboard and REST; a login session of root or an
 * administrator, gated by the route): read and check the new certificate (one
 * PEM certificate; its sha256 equal to the fingerprint the administrator
 * confirmed against the installer's console; naming every endpoint's host;
 * current), then in ONE transaction run every refusal BEFORE any step-up is
 * spent, burn a single-use step-up bound to
 * (`KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION`, the new fingerprint),
 * and call the core function with that step-up as its evidence. A refusal
 * anywhere rolls everything back, the step-up's consumption included.
 */
export async function replaceEndpointCertificate(input: ReplaceCertificateInput): Promise<{ service: ServiceRecord; registration: RegistrationRow }> {
  const confirmedSha256 = normalizeFingerprint(input.confirmedFingerprint);
  if (!(CONFIRMATIONS as readonly unknown[]).includes(input.confirmation)) {
    refuse(422, 'REGISTRATION_CONFIRMATION_INVALID', "confirmation must be 'checked' or 'typed'", 'confirmation');
  }
  if (!confirmedSha256) {
    refuse(422, 'REGISTRATION_FINGERPRINT_INVALID',
      'confirmedFingerprint must be the sha256 fingerprint the installer printed: 64 hex digits, optionally in colon-separated pairs',
      'confirmedFingerprint');
  }
  const expected = input.expectedCurrentSha256 === undefined || input.expectedCurrentSha256 === null
    ? null : normalizeFingerprint(input.expectedCurrentSha256);
  if (input.expectedCurrentSha256 !== undefined && input.expectedCurrentSha256 !== null && expected === null) {
    refuse(422, 'REGISTRATION_FINGERPRINT_INVALID',
      'expectedCurrentSha256 must be the fingerprint of the certificate being replaced: 64 hex digits', 'expectedCurrentSha256');
  }
  let service!: ServiceRecord;
  try {
    service = await serviceRegistry.getByIdOrSlug(input.serviceId);
  } catch (e) {
    if (e instanceof ServiceRegistryError && e.status === 404) {
      refuse(404, 'REGISTRATION_NOT_FOUND', 'No knowledge source was registered under this Service id');
    }
    throw e;
  }
  const endpoints = [service.knowledgeQueryEndpoint, service.knowledgeGetEndpoint, service.knowledgeWriteEndpoint]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  // The confirmed fingerprint IS the expected sha256: a certificate whose
  // sha256 differs is refused REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH.
  const certificate = checkedEndpointCertificate(input.certificatePem, 'certificatePem', confirmedSha256!, endpoints);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('knowledge-source-registration', 0))");
    // Every refusal first, before the step-up is spent.
    const pin = await checkEndpointCertificateReplacement(client, {
      serviceId: service.id, certificate, expectedCurrentSha256: expected ?? (await currentPinSha256(client, service.id)),
    });
    if (typeof input.stepUpToken !== 'string' || input.stepUpToken.length === 0) {
      throw await stepUpRequiredError(input.principalId, KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION, certificate.sha256,
        `Replacing an endpoint certificate needs a single-use step-up bound to (${KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION}, the new certificate fingerprint)`,
        client);
    }
    const stepUp = await stepUpService.consume(client, {
      token: input.stepUpToken, principalId: input.principalId,
      action: KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION, targetId: certificate.sha256,
    });
    const registration = await applyEndpointCertificateReplacement(client, {
      serviceId: service.id, certificate,
      confirmation: { mode: input.confirmation as FingerprintConfirmation, value: confirmedSha256! },
      expectedCurrentSha256: pin.sha256, principalId: input.principalId, actor: input.actor,
      evidence: { tokenId: stepUp.tokenId, method: stepUp.method },
    });
    await client.query('COMMIT');
    return { service, registration };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

/** The fingerprint a registration is pinned to now, read under the act's lock; the lock's own refusals answer when there is none. */
async function currentPinSha256(client: Queryable, serviceId: string): Promise<string> {
  const current = await registrationRow(client, serviceId, true);
  return (current && pinnedCertificateOf(current)?.sha256) || '';
}

/** One registered source with its registration row, or null when the Service was not registered by this act. */
export async function readRegistration(serviceId: string): Promise<{ service: ServiceRecord; registration: RegistrationRow } | null> {
  let service: ServiceRecord;
  try {
    service = await serviceRegistry.getByIdOrSlug(serviceId);
  } catch (e) {
    if (e instanceof ServiceRegistryError && e.status === 404) return null;
    throw e;
  }
  const registration = await registrationRow(pool, service.id);
  return registration ? { service, registration } : null;
}

/** Every registered source, newest first. */
export async function listRegistrations(): Promise<Array<{ service: ServiceRecord; registration: RegistrationRow }>> {
  const rows = await pool.query('SELECT service_id FROM knowledge_source_registrations ORDER BY confirmed_at DESC, service_id');
  const out: Array<{ service: ServiceRecord; registration: RegistrationRow }> = [];
  for (const row of rows.rows) {
    const one = await readRegistration(String(row.service_id));
    if (one) out.push(one);
  }
  return out;
}

// ── THE BUILT-IN DEFAULT KNOWLEDGE CONNECTOR (card 33c82a99, owner ruling E543) ──
//
// A fresh install offers RelayBrain as its default knowledge connector WITHOUT
// a seeded Service row: a placeholder row would record the reference name and
// so refuse the real registration (case (c) above), and its endpoint would be
// trusted before a person confirmed the gateway's fingerprint. Instead the
// core derives a read-only description on every administrator read from the
// tables that exist (`services`, `knowledge_source_registrations`, `grants`)
// and the process's own channel and lifecycle state. It ticks only what the
// core can see: the two host-side steps only the RelayBrain host can observe
// are never ticked (`hostOnly`). It creates nothing, grants nothing and holds
// no secret: the channel credential appears as its reference NAME and booleans.

/** The slug the built-in default knowledge connector is recognised by. */
export const DEFAULT_KNOWLEDGE_CONNECTOR_SLUG = 'relaybrain';
/** The reference name registration derives for that slug (`credentialReferenceFor`). */
export const DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE = 'knowledge-source/relaybrain' as const;
/** What a step the core cannot observe says instead of a tick. */
export const DEFAULT_CONNECTOR_HOST_ONLY_LABEL = 'confirm on the RelayBrain host';

export type DefaultKnowledgeConnectorStatus = 'available' | 'registered-pending-operator' | 'core-side-ready' | 'by-hand';

export interface DefaultKnowledgeConnectorSetupStep {
  id:
    | 'install-init-and-clock-soak'
    | 'register-bundle'
    | 'core-exporter-and-bearer'
    | 'apply-return-bundle-and-lifecycle-soak'
    | 'verify-readiness'
    | 'grant-read-access';
  title: string;
  plane: 'host' | 'dashboard-or-cli';
  command: string;
  done: boolean;
  /** true: the core cannot observe this step; `done` is always false and the surfaces say "confirm on the RelayBrain host". */
  hostOnly: boolean;
  /**
   * E1186: a plain line about this step for a Service registered by hand before
   * registration bundles existed (why it counts as done, or why it does not
   * apply); null otherwise.
   */
  note: string | null;
}

/**
 * E1186: a knowledge Service registered BEFORE registration bundles existed
 * (by hand on the owner plane, so no `knowledge_source_registrations` row) that
 * the core recognises as this connector. Read-only: the core never registers
 * or republishes it; registering it again would make a new channel bearer and
 * gateway certificate.
 */
export interface DefaultKnowledgeConnectorLegacySource {
  registeredBeforeBundles: true;
  /** `slug`: the Service has the slug relaybrain. `legacy-name`: no such Service; a by-hand RelayBrain Service (slug relaybrain-* or a name starting RelayBrain) was recognised instead. */
  recognisedBy: 'slug' | 'legacy-name';
  serviceSlug: string;
  serviceName: string;
  /** The core holds the bearer, exports the lifecycle with a recorded key, and its last renewal is good and not stale. */
  working: boolean;
  lastGoodRenewalAt: string | null;
  lifecycleStaleSinceAt: string | null;
  /** The newest search or get the core recorded as reached in the last seven days (every caller), or null. */
  lastReachedAt: string | null;
  /** The plain line every surface shows. */
  summary: string;
}

export interface DefaultKnowledgeConnectorView {
  slug: 'relaybrain';
  name: 'RelayBrain';
  builtInDefault: true;
  defaultProfile: 'solo-compose';
  pluginName: 'relaybrain';
  credentialReference: typeof DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE;
  defaultEndpoints: {
    queryEndpoint: 'https://relaybrain-gateway:8443/knowledge/search';
    getEndpoint: 'https://relaybrain-gateway:8443/knowledge/get';
    /** The installer emits no write endpoint. */
    writeEndpoint: null;
  };
  status: DefaultKnowledgeConnectorStatus;
  serviceId: string | null;
  origin: 'unregistered' | 'services' | 'by-hand';
  /** From the Service row's `knowledge_endpoint_trust` (migration 175); null before registration. */
  trustMode: 'default' | 'pinned' | null;
  pinnedCertificate: { sha256: string; notAfter: string } | null;
  credentialResolves: boolean;
  /** `available` state only: true when the reference resolves or any entry with that name exists. A problem, not progress. */
  credentialEntryConflict: boolean;
  lifecycleExport: { configured: boolean; keyRecorded: boolean };
  setupSteps: DefaultKnowledgeConnectorSetupStep[];
  /** E1186: set when the Service was registered by hand (no registration row); null otherwise. */
  legacySource: DefaultKnowledgeConnectorLegacySource | null;
}

/** Whether a Service is the built-in default connector: by its slug alone (a source registered under another slug is not). */
export function isBuiltInDefaultSlug(slug: unknown): boolean {
  return slug === DEFAULT_KNOWLEDGE_CONNECTOR_SLUG;
}

/** What the core can see of the default connector; read by `defaultKnowledgeConnectorFacts`. */
export interface DefaultConnectorFacts {
  /** The non-retired Service whose slug is `relaybrain`, or null (every fresh install). */
  service: {
    id: string;
    credentialReference: string | null;
    trust: string | null;
    certificatePem: string | null;
    certificateSha256: string | null;
    /** A `knowledge_source_registrations` row exists for it. */
    registered: boolean;
    /** At least one live (unexpired) grant names it. */
    liveGrant: boolean;
    /** E1186: how the Service was found; absent = by the slug relaybrain. */
    recognisedBy?: 'slug' | 'legacy-name';
    /** E1186: the Service's own slug and name (a legacy Service has its own). */
    slug?: string;
    name?: string;
    /** E1186: the newest reached search or get in the last seven days, read only for a Service with no registration row. */
    lastReachedAt?: string | null;
  } | null;
}

/** E1186: the line every surface shows for a Service registered by hand before bundles. */
export const LEGACY_REGISTRATION_NOTE = 'Registered by hand before registration bundles existed: there is no registration row and no return bundle. '
  + 'Do not register it again from a bundle: that makes a new channel bearer and a new gateway certificate.';

function pinnedCertificateFacts(service: NonNullable<DefaultConnectorFacts['service']>): DefaultKnowledgeConnectorView['pinnedCertificate'] {
  if (service.trust !== 'pinned' || !service.certificatePem || !service.certificateSha256) return null;
  try {
    return { sha256: service.certificateSha256, notAfter: parseEndpointCertificate(service.certificatePem).notAfter.toISOString() };
  } catch {
    return null;
  }
}

/** The description, from the facts and this process's channel and lifecycle state. Pure apart from those two reads. */
export function defaultKnowledgeConnectorView(facts: DefaultConnectorFacts): DefaultKnowledgeConnectorView {
  const service = facts.service;
  const serviceId = service ? service.id : null;
  const origin: DefaultKnowledgeConnectorView['origin'] = !service ? 'unregistered' : service.registered ? 'services' : 'by-hand';
  // Before registration the derived name is checked; after, the name the Service row records.
  const credentialResolves = resolveChannelCredential(service ? service.credentialReference : DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE) !== null;
  const referenceKey = credentialReferenceKey(DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE);
  const credentialEntryConflict = !service && (credentialResolves
    || channelCredentialEntryNames().some((name) => credentialReferenceKey(name) === referenceKey));
  const lifecycleExport = serviceId
    ? { configured: lifecycleSelectionFor(serviceId) !== null, keyRecorded: lifecyclePublicKeyFor(serviceId) !== null }
    : { configured: false, keyRecorded: false };
  const coreSide = serviceId !== null && credentialResolves && lifecycleExport.configured && lifecycleExport.keyRecorded;
  const status: DefaultKnowledgeConnectorStatus = !service ? 'available'
    : !service.registered ? 'by-hand'
      : coreSide ? 'core-side-ready' : 'registered-pending-operator';
  const id = serviceId ?? '<service-id>';
  // E1186: a Service registered by hand shows its real state from what the core
  // holds in process (bearer, lifecycle export, pin renewals) and its own audit.
  const byHand = service !== null && !service.registered;
  const pin = byHand ? readLifecyclePinStatusView(service.id) : null;
  const working = byHand && coreSide && pin !== null && pin.lastGoodRenewalAt !== null && pin.staleSinceAt === null;
  const lastReachedAt = byHand ? (service.lastReachedAt ?? null) : null;
  const readinessSeen = working && lastReachedAt !== null;
  const setupSteps: DefaultKnowledgeConnectorSetupStep[] = [
    {
      id: 'install-init-and-clock-soak', title: 'Install RelayBrain and run the clock soak', plane: 'host',
      command: 'sudo relaybrain install init --estate <estate> --profile solo-compose --source-dir <the RelayBrain source tree> '
        + '--clock-probe <the clock_probe binary> --clock-probe-sha256 <its sha256> && sudo relaybrain install soak-clock --estate <estate>',
      done: serviceId !== null, hostOnly: false, note: null,
    },
    {
      id: 'register-bundle', title: 'Print the registration bundle and register it', plane: 'dashboard-or-cli',
      command: 'sudo relaybrain install register --estate <estate> (copy the JSON object it prints, without the header lines, '
        + 'into relaybrain-registration.json) && relayhall knowledge source register --bundle-file relaybrain-registration.json '
        + '--slug relaybrain --allowed-network <the RelayBrain compose subnet: the installer default unless changed at install>. '
        + 'Warning: running register again makes a new channel bearer and a new gateway certificate, so a bearer already '
        + 'placed in the core stops working and the pinned fingerprint no longer matches.',
      done: serviceId !== null && (origin === 'services' || byHand), hostOnly: false,
      note: byHand ? LEGACY_REGISTRATION_NOTE : null,
    },
    {
      id: 'core-exporter-and-bearer', title: 'Set up the lifecycle exporter and place the channel bearer', plane: 'host',
      command: `sudo ./setup.sh --with-knowledge-exporter --service ${id}, then add the entry ${DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE} `
        + `to ${KNOWLEDGE_CHANNEL_CREDENTIALS_ENV} and restart the core once`,
      done: coreSide, hostOnly: false, note: null,
    },
    {
      id: 'apply-return-bundle-and-lifecycle-soak', title: 'Import the return bundle and run the lifecycle soak', plane: 'host',
      command: `relayhall knowledge-source-registrations return-bundle ${id} --json > relaybrain-return.json && sudo relaybrain install `
        + 'apply-return --estate <estate> --bundle relaybrain-return.json && sudo relaybrain install soak-lifecycle --estate <estate>',
      done: working, hostOnly: !working,
      note: !byHand ? null : working
        ? `Registered by hand: there is no return bundle to import. The core sees good lifecycle renewals (last at ${pin?.lastGoodRenewalAt}).`
        : 'Registered by hand: there is no return bundle to import. The core sees no good lifecycle renewal yet; confirm the lifecycle on the RelayBrain host.',
    },
    {
      // Clean-install rehearsal G6: without the embedder step search stays
      // keyword-only (retrieval status partial), so it is part of this step.
      id: 'verify-readiness', title: 'Turn on search by meaning and verify readiness', plane: 'host',
      command: `sudo relaybrain install embedder --estate <estate> --download && sudo relaybrain install verify --estate <estate> && relayhall knowledge-status ${id}`,
      done: readinessSeen, hostOnly: !readinessSeen,
      note: readinessSeen ? `The core recorded a reached search or get at ${lastReachedAt} and good lifecycle renewals.` : null,
    },
    {
      id: 'grant-read-access', title: 'Grant read access', plane: 'dashboard-or-cli',
      command: 'Give knowledge-contents:read on this Service to the people or agents who should search it, on Administration → Access grants '
        + '(/admin/access), or decide a filed grant.rows request on /approvals',
      done: service !== null && service.liveGrant, hostOnly: false, note: null,
    },
  ];
  const legacySource: DefaultKnowledgeConnectorLegacySource | null = !byHand ? null : {
    registeredBeforeBundles: true,
    recognisedBy: service.recognisedBy ?? 'slug',
    serviceSlug: service.slug ?? DEFAULT_KNOWLEDGE_CONNECTOR_SLUG,
    serviceName: service.name ?? 'RelayBrain',
    working,
    lastGoodRenewalAt: pin?.lastGoodRenewalAt ?? null,
    lifecycleStaleSinceAt: pin?.staleSinceAt ?? null,
    lastReachedAt,
    summary: `${service.name ?? 'RelayBrain'} (${service.slug ?? DEFAULT_KNOWLEDGE_CONNECTOR_SLUG}) was registered by hand before registration bundles existed`
      + (working ? ' and is working: the core holds its bearer and sees good lifecycle renewals.' : '; the core does not see it working yet.'),
  };
  return {
    slug: 'relaybrain',
    name: 'RelayBrain',
    builtInDefault: true,
    defaultProfile: 'solo-compose',
    pluginName: 'relaybrain',
    credentialReference: DEFAULT_KNOWLEDGE_CONNECTOR_REFERENCE,
    defaultEndpoints: {
      queryEndpoint: 'https://relaybrain-gateway:8443/knowledge/search',
      getEndpoint: 'https://relaybrain-gateway:8443/knowledge/get',
      writeEndpoint: null,
    },
    status,
    serviceId,
    origin,
    trustMode: service ? (service.trust === 'pinned' ? 'pinned' : 'default') : null,
    pinnedCertificate: service ? pinnedCertificateFacts(service) : null,
    credentialResolves,
    credentialEntryConflict,
    lifecycleExport,
    setupSteps,
    legacySource,
  };
}

/**
 * E1186: the by-hand RelayBrain Services the core recognises when no Service has
 * the slug relaybrain: unretired, with a knowledge endpoint, NO registration row,
 * and a slug starting `relaybrain-` or a name starting `RelayBrain`. Read-only.
 */
export const LEGACY_DEFAULT_CONNECTOR_SQL = `SELECT s.id, s.slug, s.name, s.knowledge_core_credential_ref, s.knowledge_endpoint_trust,
            s.knowledge_endpoint_certificate_pem, s.knowledge_endpoint_certificate_sha256,
            EXISTS (SELECT 1 FROM grants g WHERE g.resource_type = 'service' AND g.resource_id = s.id
                       AND (g.expires_at IS NULL OR g.expires_at > NOW())) AS live_grant
       FROM services s
      WHERE s.retired_at IS NULL AND s.status <> 'retired'
        AND s.knowledge_query_endpoint IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM knowledge_source_registrations r WHERE r.service_id = s.id)
        AND (s.slug LIKE 'relaybrain-%' OR LOWER(s.name) LIKE 'relaybrain%')
      ORDER BY s.slug, s.id
      LIMIT 20`;

/** Read the facts: the one non-retired Service with the default slug (slugs are unique), its registration and its live grants. */
export async function defaultKnowledgeConnectorFacts(queryable: Queryable = pool): Promise<DefaultConnectorFacts> {
  const result = await queryable.query(
    `SELECT s.id, s.knowledge_core_credential_ref, s.knowledge_endpoint_trust,
            s.knowledge_endpoint_certificate_pem, s.knowledge_endpoint_certificate_sha256,
            EXISTS (SELECT 1 FROM knowledge_source_registrations r WHERE r.service_id = s.id) AS registered,
            EXISTS (SELECT 1 FROM grants g WHERE g.resource_type = 'service' AND g.resource_id = s.id
                       AND (g.expires_at IS NULL OR g.expires_at > NOW())) AS live_grant
       FROM services s
      WHERE s.slug = $1 AND s.retired_at IS NULL AND s.status <> 'retired'`, [DEFAULT_KNOWLEDGE_CONNECTOR_SLUG]);
  const row = result.rows[0];
  if (!row) return legacyDefaultConnectorFacts(queryable);
  return {
    service: {
      id: String(row.id),
      credentialReference: row.knowledge_core_credential_ref ?? null,
      trust: row.knowledge_endpoint_trust ?? null,
      certificatePem: row.knowledge_endpoint_certificate_pem ?? null,
      certificateSha256: row.knowledge_endpoint_certificate_sha256 ?? null,
      registered: row.registered === true,
      liveGrant: row.live_grant === true,
    },
  };
}

/**
 * E1186: no Service has the slug relaybrain. A by-hand RelayBrain Service (see
 * LEGACY_DEFAULT_CONNECTOR_SQL) stands in for it; with several, the one the core
 * actually works with first (its bearer resolves and the lifecycle export is
 * configured), then by slug. None: a fresh install.
 */
async function legacyDefaultConnectorFacts(queryable: Queryable): Promise<DefaultConnectorFacts> {
  const result = await queryable.query(LEGACY_DEFAULT_CONNECTOR_SQL);
  const rows = (result.rows ?? []) as Array<Record<string, unknown>>;
  if (rows.length === 0) return { service: null };
  const rank = (row: Record<string, unknown>) => (resolveChannelCredential((row.knowledge_core_credential_ref as string | null) ?? null) !== null ? 2 : 0)
    + (lifecycleSelectionFor(String(row.id)) !== null ? 1 : 0);
  const row = rows.map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => rank(b.candidate) - rank(a.candidate) || a.index - b.index)[0].candidate;
  return {
    service: {
      id: String(row.id),
      credentialReference: (row.knowledge_core_credential_ref as string | null) ?? null,
      trust: (row.knowledge_endpoint_trust as string | null) ?? null,
      certificatePem: (row.knowledge_endpoint_certificate_pem as string | null) ?? null,
      certificateSha256: (row.knowledge_endpoint_certificate_sha256 as string | null) ?? null,
      registered: false,
      liveGrant: row.live_grant === true,
      recognisedBy: 'legacy-name',
      slug: String(row.slug ?? ''),
      name: String(row.name ?? ''),
    },
  };
}

/** E1186: the newest reached search or get of a by-hand Service, from the core's own audit; null when it cannot be read. */
async function lastReachedAtOf(serviceId: string): Promise<string | null> {
  try {
    const status = await readSourceStatus(serviceId, { kind: 'estate' });
    return typeof status.reached.lastAt === 'string' ? status.reached.lastAt : null;
  } catch {
    return null;
  }
}

/** The built-in default connector's description, derived on read (no table, column or seed row of its own). */
export async function deriveDefaultKnowledgeConnector(queryable: Queryable = pool): Promise<DefaultKnowledgeConnectorView> {
  const facts = await defaultKnowledgeConnectorFacts(queryable);
  if (facts.service && !facts.service.registered) {
    facts.service.lastReachedAt = await lastReachedAtOf(facts.service.id);
  }
  return defaultKnowledgeConnectorView(facts);
}
