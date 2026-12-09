// KnowledgeDocumentStatusExecutor.ts — DD-5 (§9.3, §12.2), card `c69cf981`.
//
// Core relay for `POST /api/knowledge-sources/:id/documents/status`:
//   unseal handle from POST body -> source row -> full §5.2 read arms ->
//   compartment mode against handle's pinned descriptor version ->
//   fresh read assertion (with `adm: true` when caller is an administrator) ->
//   dial `POST /knowledge/document/status` ->
//   validate answer and seal `derived_ref` into `derivedHandle` (never echoing raw refs).

import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { evaluateKnowledgeArms, isBoardSource, type KnowledgeSourceArmRow } from './KnowledgeArmEvaluator';
import { admitKnowledgeItem, knowledgeProjectNarrowing, readCompartmentPlacement } from './KnowledgeProjectNarrowing';
import { signKnowledgeAssertion } from './KnowledgeAssertionSigner';
import { normalizeKnowledgeFilter, OPAQUE_COMPARTMENT_PATTERN, type KnowledgeCompartment } from './KnowledgeV2';
import {
  unsealKnowledgeHandle,
  sealKnowledgeHandle,
  KnowledgeHandleError,
  type KnowledgeHandlePayload,
} from './KnowledgeHandleSealer';
import { knowledgeNoteIdField, knowledgeNoteIdReader } from './KnowledgeNoteId';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { recordKnowledgeGet, newKnowledgeAuditRef } from './KnowledgeAuditService';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

const MAX_RESPONSE_BYTES = 128 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PRINTABLE_REF = /^[\x20-\x7E]{1,512}$/;
const FORBIDDEN_IN_REF = /[`<>]/;
const DIGESTION_STATE_PATTERN = /^(queued|done|quarantined|(?:absent|stored-only):[a-z0-9-]+)$/;

export type KnowledgeDocumentStatusRefusal =
  | 'invalid_source_id'
  | 'invalid_body'
  | 'handle_malformed'
  | 'handle_tampered'
  | 'handle_key_retired'
  | 'handle_key_unknown'
  | 'handle_version_unsupported'
  | 'not_authorized'
  | 'source_refused'
  | 'not_supported'
  | 'source_protocol_error'
  | 'source_unavailable'
  | 'source_timed_out'
  | 'transport';

export interface KnowledgeDocumentStatusSuccess {
  ok: true;
  protocol_version: 2;
  status: 'document_status';
  sourceId: string;
  handle: string;
  /** Stable note id design v2 (slice N1): beside the resealed handle; absent when the request has no principal. */
  noteId?: string;
  digestion_state: string;
  truncated: boolean;
  derivedHandle?: string;
  /** Beside `derivedHandle`, named after it although it addresses a document (check note R4). */
  derivedNoteId?: string;
  review_paused?: boolean;
  quarantined?: boolean;
  quarantine_reason?: string;
  sha256?: string;
  byte_length?: number;
  media_type?: string;
  original_filename?: string;
  page_count?: number;
  enriched_by?: string[];
  compartment?: KnowledgeCompartment;
  auditRef: string;
}

export type KnowledgeDocumentStatusResult =
  | KnowledgeDocumentStatusSuccess
  | { ok: false; refused: KnowledgeDocumentStatusRefusal; auditRef: string };

export interface KnowledgeDocumentStatusInput {
  sourceIdParam: unknown;
  body: unknown;
  auditRef?: string;
}

const HANDLE_REFUSALS: ReadonlySet<string> = new Set([
  'handle_malformed',
  'handle_tampered',
  'handle_key_retired',
  'handle_key_unknown',
  'handle_version_unsupported',
]);

interface SourceRow extends KnowledgeSourceArmRow, EndpointTrustRow {
  knowledge_get_endpoint: string | null;
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
  descriptor: ServiceDescriptor | null;
}

/**
 * Derive the document status URL of a source from its get (or query) endpoint
 * by replacing `/knowledge/get` or `/knowledge/search` with
 * `/knowledge/document/status` (§9.3).
 */
export function knowledgeDocumentStatusUrl(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const kbMatch = /^(.*)\/knowledge\/(get|search)\/?$/.exec(url.pathname);
  if (kbMatch) {
    url.pathname = `${kbMatch[1]}/knowledge/document/status`;
    url.search = '';
    return url.toString();
  }
  const shortMatch = /^(.*)\/(get|search)\/?$/.exec(url.pathname);
  if (shortMatch) {
    url.pathname = `${shortMatch[1]}/document/status`;
    url.search = '';
    return url.toString();
  }
  return null;
}

function validRef(value: unknown): value is string {
  return typeof value === 'string' && PRINTABLE_REF.test(value) && !FORBIDDEN_IN_REF.test(value);
}

export async function executeKnowledgeDocumentStatus(
  req: AuthRequest,
  input: KnowledgeDocumentStatusInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeDocumentStatusResult> {
  const auditRef = input.auditRef ?? newKnowledgeAuditRef();
  const refuse = (refused: KnowledgeDocumentStatusRefusal): KnowledgeDocumentStatusResult => ({
    ok: false,
    refused,
    auditRef,
  });

  // ── 1. VALIDATE CALLER INPUT (sourceIdParam + JSON POST body `{ handle }`) ──
  const rawSourceParam = typeof input.sourceIdParam === 'string' ? input.sourceIdParam.trim() : '';
  const isByHandle = rawSourceParam === 'by-handle';
  if (!isByHandle && !UUID.test(rawSourceParam.toLowerCase())) {
    return refuse('invalid_source_id');
  }

  if (typeof input.body !== 'object' || input.body === null || Array.isArray(input.body)) {
    return refuse('invalid_body');
  }
  const bodyObj = input.body as Record<string, unknown>;
  const keys = Object.keys(bodyObj);
  if (keys.some((k) => k !== 'handle') || typeof bodyObj.handle !== 'string' || bodyObj.handle.length < 1) {
    return refuse('invalid_body');
  }

  let payload: KnowledgeHandlePayload;
  try {
    payload = unsealKnowledgeHandle(bodyObj.handle);
  } catch (e) {
    if (e instanceof KnowledgeHandleError && HANDLE_REFUSALS.has(e.code)) {
      return refuse(e.code as KnowledgeDocumentStatusRefusal);
    }
    throw e;
  }
  if (payload.v !== 2 || !payload.f) {
    return refuse('handle_version_unsupported');
  }

  if (!isByHandle && rawSourceParam.toLowerCase() !== payload.s.toLowerCase()) {
    return refuse('not_authorized');
  }

  return executeKnowledgeDocumentStatusForPayload(req, payload, options, auditRef);
}

export async function executeKnowledgeDocumentStatusForPayload(
  req: AuthRequest,
  payload: KnowledgeHandlePayload,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
  providedAuditRef?: string,
): Promise<KnowledgeDocumentStatusResult> {
  const auditRef = providedAuditRef ?? newKnowledgeAuditRef();
  const refuse = (refused: KnowledgeDocumentStatusRefusal): KnowledgeDocumentStatusResult => ({
    ok: false,
    refused,
    auditRef,
  });

  // ── 2. LOAD SOURCE ROW ──
  const result = await pool.query(
    `SELECT s.id, s.slug, s.status, s.retired_at,
            s.knowledge_query_endpoint, s.knowledge_get_endpoint,
            s.knowledge_claims_mode, s.knowledge_subject_mode,
            s.knowledge_relevant_groups, s.knowledge_allowed_networks,
            s.knowledge_core_credential_ref,
            s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
            s.knowledge_endpoint_certificate_sha256,
            v.descriptor
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.id = $1`,
    [payload.s],
  );
  if (result.rows.length === 0) return refuse('not_authorized');
  const row = result.rows[0] as SourceRow;

  const audit = (outcome: string): Promise<void> => recordKnowledgeGet(req, {
    auditRef,
    sourceId: row.id,
    compartment: payload.c,
    rawRef: payload.r,
    outcome: `document_status:${outcome}`,
  });

  // ── 3. EVALUATE READ ARMS (§5.2) ──
  const arms = await evaluateKnowledgeArms(req, row);
  if (!arms || isBoardSource(row.slug)) {
    await audit('not_authorized');
    return refuse('not_authorized');
  }
  // S0a (card 029705b4): the Project-coverage allow-list, decided on the answer's placement below.
  const narrowing = knowledgeProjectNarrowing(req, row.id, arms);

  // ── 4. PINNED DESCRIPTOR VERSION CHECK (§8.1) ──
  const pinned = await pool.query(
    'SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = $2',
    [payload.s, payload.dv],
  );
  const pinnedBlock = (pinned.rows[0]?.descriptor as ServiceDescriptor | null | undefined)?.knowledgeSource ?? null;
  if (!pinnedBlock || pinnedBlock.protocol_version !== 2 || pinnedBlock.compartment_mode !== 'dynamic-opaque') {
    await audit('not_authorized');
    return refuse('not_authorized');
  }

  // ── 5. ENDPOINT & CURRENT DESCRIPTOR ──
  const current = row.descriptor?.knowledgeSource ?? null;
  const endpoint = row.knowledge_get_endpoint ?? row.knowledge_query_endpoint;
  const url = endpoint ? knowledgeDocumentStatusUrl(endpoint) : null;
  if (!current || current.protocol_version !== 2 || row.knowledge_claims_mode !== 'asserted' || !url) {
    await audit('not_supported');
    return refuse('not_supported');
  }

  const actorRole = String(req.principal?.role ?? req.authorizationActor?.role ?? '').toLowerCase();
  const isAdmin = ['admin', 'orchestrator', 'operator'].includes(actorRole) || (req.scopes ?? []).includes('root');

  const assertion = await signKnowledgeAssertion({
    armEvaluation: arms,
    issuer: options.issuer,
    callerGroupIds: options.callerGroupIds ?? [],
    ...(isAdmin ? { adm: true } : {}),
  });

  const credential = resolveChannelCredential(row.knowledge_core_credential_ref);
  if (!credential) {
    await audit('transport');
    return refuse('transport');
  }
  const channel = channelAuthDialOptions(credential);

  const outboundBody = JSON.stringify({
    protocol_version: 2,
    assertion,
    ref: payload.r,
    compartment_id: payload.c,
    filter: payload.f,
  });

  const dialed = await dialKnowledgeSource({
    url,
    method: 'POST',
    body: outboundBody,
    headers: { 'content-type': 'application/json', ...(channel.headers ?? {}) },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: 8000,
    ...(options.trustAnchors !== undefined ? { trustAnchors: options.trustAnchors } : {}),
    trust: dialTrustFor(row),
  });

  if (!dialed.ok) {
    await audit('transport');
    return refuse(dialed.failure === 'timedOut' ? 'source_timed_out' : 'source_unavailable');
  }
  if ([401, 403, 404].includes(dialed.status)) {
    await audit('source_refused');
    return refuse('source_refused');
  }
  if (dialed.status < 200 || dialed.status >= 300) {
    await audit('transport');
    return refuse('source_unavailable');
  }

  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(dialed.body) as Record<string, unknown>;
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('not an object');
  } catch {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  if (answer.protocol_version === 2 && answer.status === 'refused') {
    await audit('source_refused');
    return refuse('source_refused');
  }

  if (answer.protocol_version !== 2
    || (answer.status !== 'document_status' && answer.status !== 'ok')
    || typeof answer.digestion_state !== 'string'
    || !DIGESTION_STATE_PATTERN.test(answer.digestion_state)
    || typeof answer.truncated !== 'boolean') {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  let compartment: KnowledgeCompartment | undefined;
  if (answer.compartment !== undefined && answer.compartment !== null) {
    const cObj = answer.compartment as Record<string, unknown>;
    if (typeof cObj !== 'object' || Array.isArray(cObj)
      || typeof cObj.id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(cObj.id)
      || (cObj.label !== undefined && (typeof cObj.label !== 'string' || cObj.label.length > 128))
      || readCompartmentPlacement(cObj) === null) {
      await audit('source_response_invalid');
      return refuse('source_protocol_error');
    }
    compartment = { id: cObj.id, ...(typeof cObj.label === 'string' ? { label: cObj.label } : {}) };
  }
  // S0a: a Project-only caller learns a document's status only from a matched Project's
  // compartment; an answer with no compartment, or one placed elsewhere, is refused.
  if (!(await admitKnowledgeItem(narrowing, readCompartmentPlacement(answer.compartment)))) {
    await audit('not_authorized');
    return refuse('not_authorized');
  }

  let derivedHandle: string | undefined;
  if (answer.derived_ref !== undefined && answer.derived_ref !== null) {
    if (!validRef(answer.derived_ref)) {
      await audit('source_response_invalid');
      return refuse('source_protocol_error');
    }
    derivedHandle = sealKnowledgeHandle({
      s: payload.s,
      dv: payload.dv,
      c: payload.c,
      r: answer.derived_ref,
      f: normalizeKnowledgeFilter(['docs']),
    });
  }

  if (answer.sha256 !== undefined && (typeof answer.sha256 !== 'string' || !SHA256.test(answer.sha256))) {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }
  if (answer.byte_length !== undefined && (!Number.isSafeInteger(answer.byte_length) || Number(answer.byte_length) < 0)) {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }
  if (answer.page_count !== undefined && answer.page_count !== null
    && (!Number.isSafeInteger(answer.page_count) || Number(answer.page_count) < 0)) {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }
  if (answer.review_paused !== undefined && typeof answer.review_paused !== 'boolean') {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }
  if (answer.enriched_by !== undefined
    && (!Array.isArray(answer.enriched_by) || !answer.enriched_by.every((item) => typeof item === 'string' && item.length <= 64))) {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  const resealedHandle = sealKnowledgeHandle({
    s: payload.s,
    dv: payload.dv,
    c: payload.c,
    r: payload.r,
    f: payload.f,
  });

  await audit('ok');
  const reader = knowledgeNoteIdReader(req);
  return {
    ok: true,
    protocol_version: 2,
    status: 'document_status',
    sourceId: payload.s,
    handle: resealedHandle,
    ...knowledgeNoteIdField('noteId', reader, payload.s, payload.r),
    digestion_state: answer.digestion_state,
    truncated: answer.truncated,
    ...(derivedHandle !== undefined ? { derivedHandle, ...knowledgeNoteIdField('derivedNoteId', reader, payload.s, answer.derived_ref as string) } : {}),
    ...(typeof answer.review_paused === 'boolean' ? { review_paused: answer.review_paused } : {}),
    ...(typeof answer.quarantined === 'boolean' ? { quarantined: answer.quarantined } : {}),
    ...(typeof answer.quarantine_reason === 'string' && answer.quarantine_reason.length <= 128 ? { quarantine_reason: answer.quarantine_reason } : {}),
    ...(typeof answer.sha256 === 'string' ? { sha256: answer.sha256 } : {}),
    ...(typeof answer.byte_length === 'number' ? { byte_length: answer.byte_length } : {}),
    ...(typeof answer.media_type === 'string' && answer.media_type.length <= 128 ? { media_type: answer.media_type } : {}),
    ...(typeof answer.original_filename === 'string'
      && answer.original_filename.length > 0
      && answer.original_filename.length <= 1024
      && !/[\x00-\x1f\x7f]/.test(answer.original_filename)
      ? { original_filename: answer.original_filename }
      : {}),
    ...(typeof answer.page_count === 'number' ? { page_count: answer.page_count } : {}),
    ...(Array.isArray(answer.enriched_by) ? { enriched_by: answer.enriched_by as string[] } : {}),
    ...(compartment ? { compartment } : {}),
    auditRef,
  };
}
