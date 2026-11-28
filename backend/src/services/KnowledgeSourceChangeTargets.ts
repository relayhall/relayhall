/**
 * KnowledgeSourceChangeTargets.ts — the three knowledge-source management
 * targets of the universal change request (the E597 amendment, ratified by
 * owner ruling E612, sections 4.2-4.4): `knowledge.source_register` and
 * `knowledge.source_certificate` (slice KA-2), and
 * `knowledge.source_configuration` (slice KA-3, at the end of this file).
 * ChangeRequestService calls these at filing, at the stale re-check, at
 * narrowing and at apply; this module owns their shape and nothing else.
 *
 * PREPARING writes nothing (section 4.1): anyone the filing door admits, an
 * Agent included, files one. Filing checks the SHAPE only (the bundle parses,
 * the certificate is one PEM block whose sha256 is the one filed) and reads no
 * registry state, so a filer learns nothing about which endpoints or
 * certificates other sources hold; the stale re-check at decide does (section
 * 4.3): a register lapses when its endpoint or fingerprint is now taken, a
 * certificate replacement unless the source is still pinned to the filed
 * `expectedCurrentSha256`.
 *
 * DECIDING (section 4.4): root or an administrator on a STORED login session
 * (STORED_SESSION_TARGETS, K-C7), with ONE step-up (`approval.decide`) and a
 * `fingerprintConfirmation {mode, value}` the approve route checks before that
 * step-up is consumed. The apply runs the act's own core function
 * (`applyKnowledgeSourceRegistration`, `applyEndpointCertificateReplacement`)
 * in the decide transaction, with the DECIDER as the acting principal and the
 * decision's consumed token as its evidence: no second step-up is consumed. The
 * core function re-checks the fingerprint and every refusal; a refusal there
 * rolls the whole decision back, the step-up consumption included, and the item
 * stays pending.
 *
 * SELF-PREPARED (K-C14): when the filer's chain-root Account is the decider,
 * the confirmation must be `typed`. The server cannot tell typing from pasting:
 * it records the mode and enforces `typed` as the stored label only.
 *
 * A REQUEST FOR A NEW SOURCE (KA-4 part C, owner rulings E622 and E629-E635):
 * a register filing with an empty change `{}` is a NOTICE. Its text is the
 * filing's mandatory reason; its key (target_id and its one change object) is
 * the sha256 of that reason, normalised (`registerNoticeKey`), so the same
 * text from the same Account repeats onto the pending one and nothing is read
 * from the registry. Approving a notice writes nothing (refused
 * APPROVAL_WRITES_NOTHING, with no fingerprint asked). It closes as FULFILLED
 * only when a person registers a source citing it (`fulfils`, on a register
 * change or on the direct act), in the registering transaction; otherwise it
 * is denied with a reason or lapses after its 7 days.
 */
import type { PoolClient } from 'pg';
import crypto from 'crypto';
import { pool } from '../db/connection';
import type { AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ApprovalError } from './ApprovalService';
import { EndpointCertificateError, parseEndpointCertificate, type EndpointCertificate } from './KnowledgeEndpointTrust';
import {
  KnowledgeSourceRegistrationError, applyEndpointCertificateReplacement, applyKnowledgeSourceRegistration,
  checkFingerprintConfirmation, checkedEndpointCertificate, credentialReferenceFor, normalizeFingerprint,
  parseAllowedNetworks, parseRegistrationBundle, type FingerprintConfirmation, type FulfilNotice, type RegistrationBundle,
} from './KnowledgeSourceRegistration';
import {
  KNOWLEDGE_BOARD_SOURCE_SLUG, KnowledgePolicyError, validateAllowedNetworks, validateClaimsMode, validateCoreCredentialRef,
  validateKnowledgeEndpoint, validateRelevantGroups, validateSubjectMode,
} from './KnowledgeSourcePolicy';
import { KNOWLEDGE_OWNER_PLANE_FIELDS, ServiceRegistryError, serviceRegistry, type OwnerPlaneInput } from './ServiceRegistry';
import { resolveChannelCredential } from './KnowledgeChannelAuth';
import { KNOWLEDGE_CONFIGURATION_TARGET, OUT_TARGET_TYPES } from '../utils/changeTargets';

type Subject = 'requester' | 'grantee' | 'decider' | 'editor' | 'target';
type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const KNOWLEDGE_REGISTER_TARGET = 'knowledge.source_register';
export const KNOWLEDGE_CERTIFICATE_TARGET = 'knowledge.source_certificate';
export { KNOWLEDGE_CONFIGURATION_TARGET };

/**
 * The change keys each target carries (section 4.2). `fulfils` (KA-4 part C,
 * owner ruling E632) names the pending request for a new source that a
 * register change answers; it is checked for its shape only at filing and is
 * never a narrowing (K-C15).
 */
export const REGISTER_CHANGE_FIELDS = ['bundle', 'allowedNetworks', 'slug', 'fulfils'] as const;
export const CERTIFICATE_CHANGE_FIELDS = ['certificatePem', 'certificateSha256', 'expectedCurrentSha256'] as const;
/** The fields only the deciding person supplies (section 4.2: refused FIELD_RESERVED in a filing). */
export const RESERVED_CHANGE_FIELDS = ['confirmedFingerprint', 'confirmation', 'fingerprintConfirmation', 'stepUpToken'] as const;
/** What a decider may edit (K-C15): register — allowedNetworks to a subset, and the slug as its named edit; certificate — nothing. */
export const KNOWLEDGE_NARROWABLE: Readonly<Record<string, readonly string[]>> = {
  [KNOWLEDGE_REGISTER_TARGET]: ['allowedNetworks', 'slug'],
  [KNOWLEDGE_CERTIFICATE_TARGET]: [],
  // KA-3 (K-C15): a configuration change narrows nothing.
  [KNOWLEDGE_CONFIGURATION_TARGET]: [],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REGISTRATION_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('knowledge-source-registration', 0))";

function refuse(status: number, code: string, message: string, subject: Subject, section: string, rule: string,
  detail: Record<string, unknown> = {}): ApprovalError {
  return new ApprovalError(status, code, message,
    { rule, subject, clause: `knowledge-source administration amendment section ${section}`, kind: 'change', ...detail });
}

/** A registration refusal (a bundle, certificate or policy code), re-raised in the request shape with its own code and field. */
function asRequestRefusal(e: unknown, subject: Subject, section: string): unknown {
  if (e instanceof KnowledgeSourceRegistrationError) {
    return refuse(e.status, e.code, e.message, subject, section, 'the knowledge-source act admits the change',
      { ...(e.field ? { field: e.field } : {}), ...(e.details ?? {}) });
  }
  if (e instanceof ServiceRegistryError) {
    return refuse(e.status, e.code, e.message, subject, section, 'the service registry act admits the change',
      { ...(e.field ? { field: e.field } : {}), ...(e.details ?? {}) });
  }
  if (e instanceof KnowledgePolicyError) {
    return refuse(422, e.code, e.message, subject, section, 'the outbound policy admits the change', { field: e.field });
  }
  return e;
}

function guarded<T>(subject: Subject, section: string, work: () => T): T {
  try {
    return work();
  } catch (e) {
    throw asRequestRefusal(e, subject, section);
  }
}

function onlyKeys(change: Record<string, unknown>, targetType: string, allowed: readonly string[]): void {
  const reserved = Object.keys(change).filter((key) => (RESERVED_CHANGE_FIELDS as readonly string[]).includes(key)).sort();
  if (reserved.length > 0) {
    throw refuse(422, 'FIELD_RESERVED',
      `a ${targetType} filing never carries ${reserved.join(', ')}: the deciding person confirms the fingerprint, read from the host, on the approvals page`,
      'requester', '4.2', 'the fingerprint confirmation and the step-up are the decider\'s', { fields: reserved });
  }
  const unknown = Object.keys(change).filter((key) => !allowed.includes(key)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a ${targetType} change carries ${allowed.join(', ')} only (got ${unknown.join(', ')})`,
      'requester', '4.2', `the ${targetType} spec is {${allowed.join(', ')}}`, { fields: unknown });
  }
}

/** The reference name a slug derives, checked for its form only (whether it is free is read at decide, under the lock). */
function checkedSlug(raw: unknown, subject: Subject): string {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 128) {
    throw refuse(422, 'REGISTRATION_BUNDLE_INVALID', 'slug must be a non-empty string of at most 128 characters', subject, '4.3',
      'the slug names the source', { field: 'slug' });
  }
  guarded(subject, '4.3', () => {
    try {
      return validateCoreCredentialRef(credentialReferenceFor(raw), 'credentialReference');
    } catch (e) {
      if (e instanceof KnowledgePolicyError) {
        throw new KnowledgeSourceRegistrationError(422, e.code, e.message, 'slug');
      }
      throw e;
    }
  });
  return raw;
}

function bundleObject(raw: unknown): Record<string, unknown> {
  // parseRegistrationBundle accepted it, so a string is valid JSON here.
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
}

function certificateFacts(certificate: EndpointCertificate | null): Record<string, unknown> | null {
  if (!certificate) return null;
  return {
    sha256: certificate.sha256, subject: certificate.subject, subjectAltName: certificate.subjectAltName,
    notBefore: certificate.notBefore.toISOString(), notAfter: certificate.notAfter.toISOString(),
  };
}

/** The parsed bundle of a stored (requested or approved) register spec. */
export function storedBundle(spec: Record<string, any>, subject: Subject): { bundle: RegistrationBundle; allowedNetworks: string[] } {
  return guarded(subject, '4.3', () => {
    const allowedNetworks = parseAllowedNetworks(spec.allowedNetworks);
    const bundle = parseRegistrationBundle(spec.bundle, allowedNetworks);
    if (typeof spec.slug === 'string' && spec.slug.length > 0) bundle.slug = spec.slug;
    return { bundle, allowedNetworks };
  });
}

/**
 * KA-4 part C: a register change whose requested spec carries no bundle is a
 * request for a new source (a NOTICE). The stored requested spec never
 * changes after filing (migration 158's immutability trigger), so this one
 * predicate reads every notice the same way at filing, at decide and when a
 * registration cites it.
 */
export function isRegisterNotice(targetType: string | null | undefined, requested: Record<string, unknown> | null | undefined): boolean {
  return targetType === KNOWLEDGE_REGISTER_TARGET && !!requested && typeof requested === 'object'
    && (requested as Record<string, unknown>).bundle === undefined;
}

/**
 * The text a notice is keyed by (owner ruling E630): Unicode NFC, every run of
 * white space one U+0020, then trimmed. No case folding (JavaScript has no
 * locale-free full case fold) and not NFKC (compatibility folding can change
 * meaning).
 */
export function normalizedNoticeText(reason: string): string {
  return reason.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/** A notice's key: the lowercase hex sha256 of the UTF-8 of its normalised reason (64 characters). */
export function registerNoticeKey(reason: string): string {
  return crypto.createHash('sha256').update(normalizedNoticeText(reason), 'utf8').digest('hex');
}

/**
 * A `fulfils` citation, checked for its SHAPE only (a full UUID): nothing is
 * read, so a filer, an Agent included, learns nothing about whether that
 * request exists. Null when absent.
 */
export function checkedFulfils(raw: unknown, subject: Subject): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !UUID.test(raw)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'fulfils names the request for a new source that this registration answers: a full UUID',
      subject, '4.2', 'fulfils is one request id', { field: 'fulfils' });
  }
  return raw.toLowerCase();
}

/** What the filing pipeline needs from one of these targets. */
export interface KnowledgeFiling {
  /** KA-4 part C: a request for a new source; its key is computed from the reason after the reason is admitted. */
  notice?: boolean;
  targetId: string | null;
  before: Record<string, unknown>;
  requested: Record<string, unknown>;
  /** Display material for the decider's drawer (public material only, never a secret); none on a notice. */
  facts?: Record<string, unknown>;
  objectId: string;
  subject: string;
}

/**
 * FILE `knowledge.source_register` (section 4.2): the filer names no targetId
 * (the row stores the bundle's fingerprint as its one object); the change
 * `{bundle, allowedNetworks?, slug?}`; the pending key is the bundle's
 * certificate fingerprint. The bundle is checked as the direct act checks it
 * (format, descriptor v2, endpoints within the outbound policy, a format /2
 * certificate equal to its fingerprint, naming every endpoint host, current).
 * An EMPTY change `{}` is a request for a new source (KA-4 part C): a notice
 * with no bundle, keyed by its reason (computed by the caller once the reason
 * is admitted; the preview computes none). Any other key without a bundle
 * stays refused: `{allowedNetworks}`, `{slug}` and `{fulfils}` alone are
 * INVALID_ACCESS_REQUEST.
 */
export function resolveRegisterFiling(rawTargetId: unknown, change: Record<string, unknown>): KnowledgeFiling {
  if (rawTargetId !== undefined && rawTargetId !== null && rawTargetId !== '') {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.source_register change names no targetId: the Service does not exist yet',
      'requester', '4.2', 'the register target has no targetId');
  }
  onlyKeys(change, KNOWLEDGE_REGISTER_TARGET, REGISTER_CHANGE_FIELDS);
  if (Object.keys(change).length === 0) {
    // A request for a new source: the reason is its text; nothing is read.
    return {
      notice: true, targetId: null, before: { registered: false }, requested: {}, objectId: '',
      subject: 'knowledge.source_register: a request for a new source',
    };
  }
  if (change.bundle === undefined || change.bundle === null) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', "a knowledge.source_register change carries the installer's bundle",
      'requester', '4.2', 'the register spec is {bundle, allowedNetworks?, slug?}', { field: 'bundle' });
  }
  const slug = change.slug === undefined ? undefined : checkedSlug(change.slug, 'requester');
  const fulfils = checkedFulfils(change.fulfils, 'requester');
  const { bundle, allowedNetworks } = storedBundle({ bundle: change.bundle, allowedNetworks: change.allowedNetworks, slug }, 'requester');
  if (slug === undefined) checkedSlug(bundle.slug, 'requester');
  const requested = { bundle: bundleObject(change.bundle), allowedNetworks, slug: bundle.slug, ...(fulfils ? { fulfils } : {}) };
  return {
    // The filer names no targetId (the Service does not exist yet); the stored
    // row's one object is the bundle's certificate fingerprint, its pending key.
    targetId: bundle.certificateSha256,
    before: { registered: false },
    requested,
    facts: {
      name: bundle.name, slug: bundle.slug, description: bundle.description,
      endpoint: bundle.endpoint, getEndpoint: bundle.getEndpoint, writeEndpoint: bundle.writeEndpoint,
      allowedNetworks, certificateSha256: bundle.certificateSha256, bundleSha256: bundle.bundleSha256,
      endpointTrust: bundle.certificate ? 'pinned' : 'default', certificate: certificateFacts(bundle.certificate),
      credentialReference: credentialReferenceFor(bundle.slug),
      ...(fulfils ? { fulfils } : {}),
    },
    objectId: bundle.certificateSha256,
    subject: `knowledge.source_register of ${bundle.name}`,
  };
}

/**
 * FILE `knowledge.source_certificate` (section 4.2): targetId the Service id
 * (a Service the filer cannot read answers exactly as an absent one); the
 * change `{certificatePem, certificateSha256, expectedCurrentSha256}`. Filing
 * checks the certificate is one PEM block whose sha256 is the filed one and
 * differs from the expected current one; the pin, the host names and the
 * validity are read at decide.
 */
export async function resolveCertificateFiling(rawTargetId: unknown, change: Record<string, unknown>, filer: AuthorizationActor):
  Promise<KnowledgeFiling> {
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the knowledge source resolves to no Service', 'target', '4.2',
    'the target is a Service the filer reads');
  if (typeof rawTargetId !== 'string' || !UUID.test(rawTargetId)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.source_certificate change names its Service id as targetId',
      'requester', '4.2', 'the certificate target is one Service');
  }
  const serviceId = rawTargetId.toLowerCase();
  if (!(await authorizationRepository.authorizedIds(filer, 'service', [serviceId], 'read')).has(serviceId)) throw absent();
  const service = (await pool.query('SELECT id, slug, name FROM services WHERE id = $1', [serviceId])).rows[0];
  if (!service) throw absent();
  onlyKeys(change, KNOWLEDGE_CERTIFICATE_TARGET, CERTIFICATE_CHANGE_FIELDS);
  const sha256 = normalizeFingerprint(change.certificateSha256);
  const expected = normalizeFingerprint(change.expectedCurrentSha256);
  if (!sha256 || !expected) {
    throw refuse(422, 'REGISTRATION_FINGERPRINT_INVALID',
      'certificateSha256 and expectedCurrentSha256 are sha256 fingerprints: 64 hex digits, optionally in colon-separated pairs',
      'requester', '4.2', 'the certificate spec names the new and the current fingerprint',
      { field: sha256 ? 'expectedCurrentSha256' : 'certificateSha256' });
  }
  let certificate: EndpointCertificate;
  try {
    certificate = parseEndpointCertificate(change.certificatePem);
  } catch (e) {
    if (e instanceof EndpointCertificateError) {
      throw refuse(422, e.code === 'ENDPOINT_CERTIFICATE_NOT_ONE' ? 'REGISTRATION_CERTIFICATE_NOT_ONE' : 'REGISTRATION_CERTIFICATE_INVALID',
        e.message, 'requester', '4.2', 'the new certificate is one readable PEM certificate', { field: 'certificatePem' });
    }
    throw e;
  }
  if (certificate.sha256 !== sha256) {
    throw refuse(422, 'REGISTRATION_CERTIFICATE_FINGERPRINT_MISMATCH',
      "the certificate's sha256 fingerprint is not the filed certificateSha256", 'requester', '4.2',
      'the filed fingerprint is the certificate\'s', { field: 'certificatePem' });
  }
  if (sha256 === expected) {
    throw refuse(409, 'REGISTRATION_CERTIFICATE_UNCHANGED', 'the new certificate is the expected current one', 'requester', '4.2',
      'a replacement changes the certificate', { field: 'certificatePem' });
  }
  return {
    targetId: serviceId,
    before: { certificateSha256: expected },
    requested: { certificatePem: certificate.pem, certificateSha256: sha256, expectedCurrentSha256: expected },
    facts: {
      serviceId, slug: String(service.slug ?? ''), name: String(service.name ?? ''),
      currentCertificateSha256: expected, certificate: certificateFacts(certificate),
    },
    objectId: serviceId,
    subject: `knowledge.source_certificate on ${String(service.slug ?? serviceId)}`,
  };
}

/**
 * THE STALE RE-CHECK (section 4.3), under the registration lock and on the
 * APPROVED spec: a register is stale when a non-retired source now holds its
 * endpoint or its fingerprint; a certificate replacement unless the Service is
 * still a registered, pinned source pinned to `expectedCurrentSha256`.
 * Returns the reason, or null.
 */
export async function knowledgeStaleReason(client: Queryable, targetType: string, targetId: string | null,
  approved: Record<string, any>): Promise<string | null> {
  await client.query(REGISTRATION_LOCK);
  if (targetType === KNOWLEDGE_REGISTER_TARGET) {
    const { bundle } = storedBundle(approved, 'decider');
    const endpoint = (await client.query(
      `SELECT 1 FROM services WHERE status <> 'retired' AND knowledge_query_endpoint = $1 LIMIT 1`, [bundle.endpoint])).rows.length > 0;
    if (endpoint) return 'a registered knowledge source now uses this endpoint (REGISTRATION_ENDPOINT_TAKEN)';
    const fingerprint = (await client.query(
      `SELECT 1 FROM services s LEFT JOIN knowledge_source_registrations r ON r.service_id = s.id
        WHERE s.status <> 'retired' AND (r.certificate_sha256 = $1 OR s.knowledge_endpoint_certificate_sha256 = $1) LIMIT 1`,
      [bundle.certificateSha256])).rows.length > 0;
    if (fingerprint) return 'a registered knowledge source now presents this certificate (REGISTRATION_FINGERPRINT_TAKEN)';
    return null;
  }
  const row = (await client.query(
    `SELECT s.knowledge_endpoint_trust AS trust, s.knowledge_endpoint_certificate_sha256 AS sha256
       FROM services s JOIN knowledge_source_registrations r ON r.service_id = s.id
      WHERE s.id = $1 FOR UPDATE OF s`, [targetId])).rows[0];
  if (!row || row.trust !== 'pinned') return 'it is no longer a registered, pinned knowledge source';
  if (String(row.sha256 ?? '') !== String(approved.expectedCurrentSha256)) return 'its pinned certificate changed after the request was filed';
  return null;
}

/**
 * NARROWING ONLY (K-C15): register — `allowedNetworks` to a subset of the
 * requested ones, and `slug`, a RENAME (it confers no authority), as this
 * target's one named edit; certificate — nothing (approve or deny). Never a
 * new endpoint, bundle or certificate. The caller has refused every other key.
 */
export function narrowKnowledge(targetType: string, requested: Record<string, any>, edit: Record<string, any>,
  narrows: (what: string, detail?: Record<string, unknown>) => Error): Record<string, any> {
  if (targetType !== KNOWLEDGE_REGISTER_TARGET) return requested;
  const out: Record<string, any> = { ...requested };
  if (edit.allowedNetworks !== undefined) {
    const candidate = guarded('decider', '4.3', () => parseAllowedNetworks(edit.allowedNetworks));
    const filed: string[] = Array.isArray(requested.allowedNetworks) ? requested.allowedNetworks.map(String) : [];
    const extra = candidate.filter((network) => !filed.includes(network));
    if (extra.length > 0) throw narrows(`the allowed network ${extra.join(', ')} was never requested`, { exceeding: extra });
    out.allowedNetworks = filed.filter((network) => candidate.includes(network));
  }
  if (edit.slug !== undefined) out.slug = checkedSlug(edit.slug, 'decider');
  return out;
}

/** The decider's confirmation of the fingerprint (section 4.4.2), as the approve route reads it. */
export interface FingerprintConfirmationInput {
  mode: FingerprintConfirmation;
  value: string;
}

/**
 * The approve route's input `fingerprintConfirmation`, read for these targets
 * only: `{mode: 'checked' | 'typed', value}`, value REQUIRED in both modes.
 * Null when it is absent or malformed.
 */
export function readFingerprintConfirmation(raw: unknown): FingerprintConfirmationInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { mode, value } = raw as Record<string, unknown>;
  const keys = Object.keys(raw as Record<string, unknown>);
  if (keys.some((key) => key !== 'mode' && key !== 'value')) return null;
  if ((mode !== 'checked' && mode !== 'typed') || typeof value !== 'string' || value.length === 0 || value.length > 200) return null;
  return { mode, value };
}

/** The fingerprint the decider must confirm for a stored spec: the bundle's, or the new certificate's. */
export function fingerprintToConfirm(targetType: string, spec: Record<string, any>): string {
  if (targetType === KNOWLEDGE_REGISTER_TARGET) return storedBundle(spec, 'decider').bundle.certificateSha256;
  return String(spec.certificateSha256 ?? '');
}

/**
 * THE CONFIRMATION CHECK (section 4.4.2): the approve route runs it BEFORE the
 * step-up is consumed (absent 422 FINGERPRINT_CONFIRMATION_REQUIRED, wrong 422
 * FINGERPRINT_MISMATCH, a ticked confirmation of a self-prepared item 422
 * FINGERPRINT_CONFIRMATION_TYPED_REQUIRED; the token stays usable), and the
 * apply runs it again in the transaction. The register target compares through
 * the registration act's own `checkFingerprintConfirmation`; the certificate
 * target through the same comparison over the new certificate's sha256 (the
 * adapter: that function takes a bundle).
 */
export function assertFingerprintConfirmed(targetType: string, spec: Record<string, any>, raw: unknown, selfPrepared: boolean,
  subject: Subject = 'decider'): FingerprintConfirmationInput {
  const confirmation = readFingerprintConfirmation(raw);
  if (!confirmation) {
    throw refuse(422, 'FINGERPRINT_CONFIRMATION_REQUIRED',
      "confirm the certificate fingerprint read from the host's console or the installer's own output: fingerprintConfirmation {mode: 'checked' or 'typed', value}",
      subject, '4.4', 'the decider confirms the fingerprint before the decision spends its step-up', { field: 'fingerprintConfirmation' });
  }
  if (selfPrepared && confirmation.mode !== 'typed') {
    throw refuse(422, 'FINGERPRINT_CONFIRMATION_TYPED_REQUIRED',
      'this request was filed under your own Account: type the fingerprint read from the host, do not tick it',
      subject, '4.3', 'a self-prepared item is confirmed typed (K-C14)', { field: 'fingerprintConfirmation' });
  }
  const expected = fingerprintToConfirm(targetType, spec);
  let matches: boolean;
  if (targetType === KNOWLEDGE_REGISTER_TARGET) {
    try {
      checkFingerprintConfirmation(storedBundle(spec, subject).bundle, confirmation.value, confirmation.mode);
      matches = true;
    } catch (e) {
      if (!(e instanceof KnowledgeSourceRegistrationError)) throw e;
      matches = false;
    }
  } else {
    matches = normalizeFingerprint(confirmation.value) === expected;
  }
  if (!matches) {
    throw refuse(422, 'FINGERPRINT_MISMATCH',
      "the confirmed fingerprint does not match the certificate's: compare it with the host's console or the installer's output again",
      subject, '4.4', 'the confirmed fingerprint equals the certificate\'s', { field: 'fingerprintConfirmation' });
  }
  return confirmation;
}

/**
 * THE APPLY (section 4.4.1), in the decide transaction, as the DECIDER, with
 * the decision's consumed step-up as the evidence. A refusal throws; the
 * caller's rollback leaves the item pending and the step-up un-consumed.
 */
export async function applyKnowledgeTarget(client: PoolClient, input: {
  targetType: string;
  targetId: string | null;
  approved: Record<string, any>;
  confirmation: FingerprintConfirmationInput;
  deciderPrincipalId: string;
  actor: AuditActor;
  evidence: { tokenId: string; method: string; approvalId: string };
  /** KA-4 part C: close the cited request for a new source, in this transaction, once the Service exists. */
  fulfil?: FulfilNotice;
}): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown> }> {
  const evidence = { tokenId: input.evidence.tokenId, method: input.evidence.method, approvalId: input.evidence.approvalId };
  try {
    if (input.targetType === KNOWLEDGE_REGISTER_TARGET) {
      const { bundle, allowedNetworks } = storedBundle(input.approved, 'decider');
      const { service, registration, fulfils } = await applyKnowledgeSourceRegistration(client, {
        bundle, confirmation: input.confirmation.mode, confirmedFingerprint: input.confirmation.value, allowedNetworks,
        principalId: input.deciderPrincipalId, actor: input.actor, evidence, fulfil: input.fulfil,
      });
      return {
        after: { registered: true, serviceId: service.id },
        effect: {
          serviceId: service.id, slug: service.slug, certificateSha256: registration.certificate_sha256,
          endpointTrust: bundle.certificate ? 'pinned' : 'default',
          ...(fulfils ? { fulfils } : {}),
        },
      };
    }
    await client.query(REGISTRATION_LOCK);
    const service = (await client.query(
      'SELECT knowledge_query_endpoint, knowledge_get_endpoint, knowledge_write_endpoint FROM services WHERE id = $1', [input.targetId])).rows[0];
    if (!service) throw new KnowledgeSourceRegistrationError(404, 'REGISTRATION_NOT_FOUND', 'No knowledge source was registered under this Service id');
    const endpoints = [service.knowledge_query_endpoint, service.knowledge_get_endpoint, service.knowledge_write_endpoint]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    const certificate = checkedEndpointCertificate(input.approved.certificatePem, 'certificatePem', String(input.approved.certificateSha256), endpoints);
    await applyEndpointCertificateReplacement(client, {
      serviceId: String(input.targetId), certificate, confirmation: { mode: input.confirmation.mode, value: input.confirmation.value },
      expectedCurrentSha256: String(input.approved.expectedCurrentSha256), principalId: input.deciderPrincipalId, actor: input.actor,
      evidence,
    });
    return {
      after: { certificateSha256: certificate.sha256 },
      effect: {
        serviceId: String(input.targetId), previousCertificateSha256: String(input.approved.expectedCurrentSha256),
        certificateSha256: certificate.sha256, certificateNotAfter: certificate.notAfter.toISOString(),
      },
    };
  } catch (e) {
    throw asRequestRefusal(e, 'decider', '4.4');
  }
}

// ═══════════════ KA-3: a knowledge Service's owner-plane configuration ═══════════════
//
// `knowledge.source_configuration` (the E597 amendment, owner ruling E612,
// sections 4.2 and 4.3, B1 and K-C6): the change names the owner-plane fields
// of ONE knowledge Service with the value the filer believes each holds now
// (`before`) and the value it asks for (`after`). Filing checks the SHAPE only
// and reads no owner-plane value, so a filer learns nothing it could not read;
// a secret value is refused. The stale re-check at decide compares EVERY filed
// "before" field with the live row under its lock. A ROOT session alone decides
// it (ROOT_SESSION_ONLY_TARGETS): the direct act, PATCH /services/:id/owner-plane,
// is the root sentinel's, and the apply runs that act's own code
// (`serviceRegistry.updateOwnerPlane`) in the decide transaction as the decider;
// it refuses DECIDER_CEILING_EXCEEDED when the deciding session does not hold
// `root`, which a root decider never reaches. The decider edits nothing (K-C15).

/** The fields a configuration change carries: the knowledge owner-plane fields (F14 section 3.1), declared once by the registry. */
export const CONFIGURATION_FIELDS: readonly string[] = KNOWLEDGE_OWNER_PLANE_FIELDS;
/** The owner-plane fields that hold a secret VALUE: never carried by a request (section 4.2: "a secret value refused"). */
export const CONFIGURATION_SECRET_FIELDS: readonly string[] = ['deliverySecret'];
const CONFIGURATION_ENDPOINT_FIELDS = ['knowledgeQueryEndpoint', 'knowledgeGetEndpoint', 'knowledgeWriteEndpoint'];
/** The services column behind each field, read for the stale re-check. */
const CONFIGURATION_COLUMNS: Readonly<Record<string, string>> = {
  knowledgeQueryEndpoint: 'knowledge_query_endpoint',
  knowledgeGetEndpoint: 'knowledge_get_endpoint',
  knowledgeWriteEndpoint: 'knowledge_write_endpoint',
  knowledgeCoreCredentialRef: 'knowledge_core_credential_ref',
  knowledgeClaimsMode: 'knowledge_claims_mode',
  knowledgeSubjectMode: 'knowledge_subject_mode',
  knowledgeRelevantGroups: 'knowledge_relevant_groups',
  knowledgeAllowedNetworks: 'knowledge_allowed_networks',
};
/** The value a column reads as when it is NULL (the registry's own read defaults). */
const CONFIGURATION_DEFAULTS: Readonly<Record<string, unknown>> = {
  knowledgeClaimsMode: 'asserted', knowledgeSubjectMode: 'pairwise', knowledgeRelevantGroups: [], knowledgeAllowedNetworks: [],
};

function secretRefused(field: string, where: string): ApprovalError {
  return refuse(422, 'SECRET_VALUE_REFUSED',
    `a knowledge.source_configuration change never carries a secret value (${where} names ${field}): a request names credential references only`,
    'requester', '4.2', 'a secret value is refused', { field });
}

/** A URL that carries credentials is a secret value in a request. */
function endpointCarriesCredentials(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.username.length > 0 || parsed.password.length > 0;
  } catch {
    return false;
  }
}

/** One side of the change: an object of known owner-plane fields, no secret. */
function configurationSide(raw: unknown, side: 'before' | 'after'): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a knowledge.source_configuration change carries ${side} as an object of owner-plane fields`,
      'requester', '4.2', 'the configuration spec is {before, after}', { field: side });
  }
  const value = raw as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (CONFIGURATION_SECRET_FIELDS.includes(key)) throw secretRefused(key, side);
  }
  const unknown = Object.keys(value).filter((key) => !CONFIGURATION_FIELDS.includes(key)).sort();
  if (unknown.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST',
      `a knowledge.source_configuration change names the knowledge owner-plane fields only (${CONFIGURATION_FIELDS.join(', ')}; got ${unknown.join(', ')})`,
      'requester', '4.2', "the change is a knowledge Service's owner-plane configuration", { fields: unknown });
  }
  for (const field of CONFIGURATION_ENDPOINT_FIELDS) {
    if (endpointCarriesCredentials(value[field])) throw secretRefused(field, side);
  }
  return value;
}

/** A filed "before" value in the form the registry stores it, so the re-check compares like with like. */
function normalizedBefore(field: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (CONFIGURATION_ENDPOINT_FIELDS.includes(field) && typeof value === 'string') {
    try { return new URL(value).toString(); } catch { return value; }
  }
  if (field === 'knowledgeRelevantGroups' && Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    return [...new Set(value.map((entry) => String(entry).toLowerCase()))];
  }
  return value;
}

/**
 * A requested ("after") value checked by the field's own validator, which
 * reads no row. An endpoint's literal address is classified against the
 * allowed networks the change itself names (after, else its filed before);
 * when it names none, that one check is left to the apply, which runs the
 * whole act over the effective row.
 */
function checkedAfter(field: string, value: unknown, networks: readonly string[] | null): unknown {
  return guarded('requester', '4.2', () => {
    try {
      if (CONFIGURATION_ENDPOINT_FIELDS.includes(field)) {
        if (value === null) return null;
        try {
          return validateKnowledgeEndpoint(value, field, networks ?? []);
        } catch (e) {
          if (networks === null && e instanceof KnowledgePolicyError && e.code === 'KNOWLEDGE_ENDPOINT_ADDRESS_REFUSED') {
            return new URL(String(value)).toString();
          }
          throw e;
        }
      }
      if (field === 'knowledgeCoreCredentialRef') return value === null ? null : validateCoreCredentialRef(value, field);
      if (field === 'knowledgeClaimsMode') return validateClaimsMode(value, field);
      if (field === 'knowledgeSubjectMode') return validateSubjectMode(value, field);
      if (field === 'knowledgeRelevantGroups') return validateRelevantGroups(value, field);
      return validateAllowedNetworks(value, field);
    } catch (e) {
      if (e instanceof KnowledgePolicyError) throw new KnowledgeSourceRegistrationError(422, e.code, e.message, e.field);
      throw e;
    }
  });
}

/** A Service row with whether a registration exists for it, or null. */
async function knowledgeServiceRow(q: Queryable, serviceId: string, lock: boolean): Promise<Record<string, any> | null> {
  const row = (await q.query(
    `SELECT s.*, EXISTS (SELECT 1 FROM knowledge_source_registrations r WHERE r.service_id = s.id) AS registered
       FROM services s WHERE s.id = $1${lock ? ' FOR UPDATE OF s' : ''}`, [serviceId])).rows[0];
  return row ?? null;
}

/** A live knowledge Service: it holds a knowledge endpoint or a registration, is not retired, and is not the built-in source. */
function isKnowledgeServiceRow(row: Record<string, any>): boolean {
  return row.status !== 'retired' && row.retired_at == null && row.slug !== KNOWLEDGE_BOARD_SOURCE_SLUG
    && (row.knowledge_query_endpoint != null || row.registered === true);
}

/** The live value of one configuration field, as the registry reads it. */
function liveValue(row: Record<string, any>, field: string): unknown {
  const raw = row[CONFIGURATION_COLUMNS[field]];
  return raw === null || raw === undefined ? (CONFIGURATION_DEFAULTS[field] ?? null) : raw;
}

/**
 * FILE `knowledge.source_configuration` (section 4.2): targetId the Service id
 * (a Service the filer cannot read answers exactly as an absent one; a Service
 * that is no knowledge source keeps the OUT rule of `service.owner_plane`); the
 * change `{before, after}`, each an object of knowledge owner-plane fields,
 * naming the same fields, at least one of which changes. No owner-plane value
 * is read: `before` is the filer's claim, checked at decide.
 */
export async function resolveConfigurationFiling(rawTargetId: unknown, change: Record<string, unknown>, filer: AuthorizationActor):
  Promise<KnowledgeFiling> {
  const absent = () => refuse(404, 'TARGET_NOT_FOUND', 'the knowledge source resolves to no Service', 'target', '4.2',
    'the target is a Service the filer reads');
  if (typeof rawTargetId !== 'string' || !UUID.test(rawTargetId)) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.source_configuration change names its Service id as targetId',
      'requester', '4.2', 'the configuration target is one Service');
  }
  const serviceId = rawTargetId.toLowerCase();
  if (!(await authorizationRepository.authorizedIds(filer, 'service', [serviceId], 'read')).has(serviceId)) throw absent();
  const row = await knowledgeServiceRow(pool, serviceId, false);
  if (!row) throw absent();
  for (const key of Object.keys(change)) {
    if (CONFIGURATION_SECRET_FIELDS.includes(key)) throw secretRefused(key, 'the change');
  }
  // A Service that is no knowledge source keeps the OUT rule, before any shape check, so the preview's
  // probe (an empty change) answers it as the filing does.
  if (!isKnowledgeServiceRow(row)) {
    throw refuse(422, 'TARGET_NOT_REQUESTABLE', `service.owner_plane is not requestable: ${OUT_TARGET_TYPES['service.owner_plane']}`,
      'target', '4.2', 'a knowledge.source_configuration change is about a knowledge Service; every other Service keeps the OUT rule',
      { targetType: 'service.owner_plane', why: OUT_TARGET_TYPES['service.owner_plane'] });
  }
  const extra = Object.keys(change).filter((key) => key !== 'before' && key !== 'after').sort();
  if (extra.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', `a knowledge.source_configuration change carries before and after only (got ${extra.join(', ')})`,
      'requester', '4.2', 'the configuration spec is {before, after}', { fields: extra });
  }
  const before = configurationSide(change.before, 'before');
  const after = configurationSide(change.after, 'after');
  const fields = Object.keys(after).sort();
  if (fields.length === 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST', 'a knowledge.source_configuration change names at least one owner-plane field in after',
      'requester', '4.2', 'a change changes at least one field', { field: 'after' });
  }
  const unpaired = [...new Set([...fields.filter((f) => !(f in before)), ...Object.keys(before).filter((f) => !(f in after))])].sort();
  if (unpaired.length > 0) {
    throw refuse(422, 'INVALID_ACCESS_REQUEST',
      `every field of a knowledge.source_configuration change is filed with its before value, and before names only those fields (unpaired: ${unpaired.join(', ')})`,
      'requester', '4.3', 'the stale re-check compares every filed before field', { fields: unpaired });
  }
  const filedNetworks = (value: unknown): string[] | null => (Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value as string[] : null);
  const networks = after.knowledgeAllowedNetworks !== undefined
    ? checkedAfter('knowledgeAllowedNetworks', after.knowledgeAllowedNetworks, null) as string[]
    : filedNetworks(before.knowledgeAllowedNetworks);
  const requested: Record<string, unknown> = {};
  const filedBefore: Record<string, unknown> = {};
  for (const field of fields) {
    requested[field] = checkedAfter(field, after[field], networks);
    filedBefore[field] = normalizedBefore(field, before[field]);
  }
  if (fields.every((field) => JSON.stringify(requested[field]) === JSON.stringify(filedBefore[field]))) {
    throw refuse(422, 'EDIT_NO_CHANGE', 'the requested configuration is the filed before value of every field', 'requester', '3',
      'a change changes at least one field');
  }
  const references = [...new Set([filedBefore.knowledgeCoreCredentialRef, requested.knowledgeCoreCredentialRef]
    .filter((name): name is string => typeof name === 'string' && name.length > 0))];
  return {
    targetId: serviceId,
    before: filedBefore,
    requested,
    facts: {
      serviceId, slug: String(row.slug ?? ''), name: String(row.name ?? ''), fields,
      // Reference NAMES only, as filed: whether each resolves is read for the decider when shown, never stored.
      ...(references.length > 0 ? { credentialReferences: references } : {}),
    },
    objectId: serviceId,
    subject: `knowledge.source_configuration on ${String(row.slug ?? serviceId)}`,
  };
}

/**
 * THE STALE RE-CHECK (section 4.3): under the Service row's lock, the Service
 * is still a live knowledge Service and EVERY filed "before" field equals its
 * live value. Returns the reason, or null.
 */
export async function configurationStaleReason(client: Queryable, targetId: string | null, before: Record<string, unknown>):
  Promise<string | null> {
  if (!targetId) return 'it names no Service';
  const row = await knowledgeServiceRow(client, targetId, true);
  if (!row) return 'the Service no longer exists';
  if (!isKnowledgeServiceRow(row)) return 'it is no longer a live knowledge source';
  const moved = Object.keys(before).sort()
    .filter((field) => JSON.stringify(liveValue(row, field)) !== JSON.stringify(before[field] ?? null));
  return moved.length > 0 ? `its ${moved.join(', ')} no longer equal the filed before values` : null;
}

/**
 * Whether each credential reference NAME a configuration item names resolves
 * in this process (F14 section 3.1's `resolves`): for the decider's view only,
 * read when shown, never stored on the request. Never a value.
 */
export function configurationCredentialReferences(spec: { before?: Record<string, unknown>; requested?: Record<string, unknown> }):
  Array<{ side: 'before' | 'after'; name: string; resolves: boolean }> {
  const out: Array<{ side: 'before' | 'after'; name: string; resolves: boolean }> = [];
  for (const [side, values] of [['before', spec.before], ['after', spec.requested]] as const) {
    const name = values?.knowledgeCoreCredentialRef;
    if (typeof name === 'string' && name.length > 0) out.push({ side, name, resolves: resolveChannelCredential(name) !== null });
  }
  return out;
}

/**
 * THE APPLY (section 4.2, B1): in the decide transaction, as the DECIDER. The
 * direct act's ceiling first: an approval never applies what its decider could
 * not do directly, and the owner-plane act is the `root` sentinel's
 * (DECIDER_CEILING_EXCEEDED otherwise; the standing arm already admits a root
 * session alone, so a root decider never reaches it). Then the act's own code,
 * over the effective row, with the decision's ledger on its audit row. A
 * refusal throws; the caller's rollback leaves the item pending and the step-up
 * un-consumed.
 */
export async function applyConfigurationTarget(client: PoolClient, input: {
  targetId: string | null;
  approved: Record<string, unknown>;
  deciderPrincipalId: string;
  deciderScopes: readonly string[];
  actor: AuditActor;
  evidence: { tokenId: string; method: string; approvalId: string };
}): Promise<{ after: Record<string, unknown>; effect: Record<string, unknown> }> {
  if (!input.deciderScopes.includes('root')) {
    throw refuse(403, 'DECIDER_CEILING_EXCEEDED',
      "the owner-plane act is the root sentinel's and this session does not hold root: an approval never applies what its decider could not do directly",
      'decider', '4.2', "the approved change lies within the decider's own authority (B1)", { required: 'root' });
  }
  const fields = Object.keys(input.approved).filter((field) => CONFIGURATION_FIELDS.includes(field)).sort();
  const changes: Record<string, unknown> = {};
  for (const field of fields) changes[field] = input.approved[field];
  // The direct act asks its caller for the revision it last read (If-Match).
  // A decision's concurrency guard is the field-by-field "before" re-check
  // (section 4.3), taken under this same row lock in this transaction, so the
  // act is given the revision read under that lock.
  const head = (await client.query('SELECT revision FROM services WHERE id = $1 FOR UPDATE', [String(input.targetId)])).rows[0];
  if (!head) throw refuse(404, 'TARGET_NOT_FOUND', 'the knowledge source resolves to no Service', 'target', '4.2', 'the target exists at decide');
  try {
    const updated = await serviceRegistry.updateOwnerPlane(String(input.targetId), changes as OwnerPlaneInput, String(head.revision), input.deciderPrincipalId, {
      transaction: client, auditActor: input.actor,
      auditMetadata: {
        approvalId: input.evidence.approvalId, kind: 'change', targetType: KNOWLEDGE_CONFIGURATION_TARGET,
        stepUpTokenId: input.evidence.tokenId, stepUpMethod: input.evidence.method,
      },
    });
    const after: Record<string, unknown> = {};
    for (const field of fields) after[field] = (updated as unknown as Record<string, unknown>)[field] ?? null;
    return { after, effect: { serviceId: updated.id, changedFields: fields } };
  } catch (e) {
    if (e instanceof ServiceRegistryError) {
      throw refuse(
        e.status,
        e.code,
        e.message,
        'decider',
        '4.2',
        'the owner-plane act admits the change',
        { ...(e.field ? { field: e.field } : {}), ...(e.details ?? {}) },
      );
    }
    throw e;
  }
}
