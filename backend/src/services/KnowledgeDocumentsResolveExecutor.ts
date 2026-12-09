// KnowledgeDocumentsResolveExecutor.ts — ATT-B3 (9b30eb36, DD-5 §5).
//
// Core relay for `POST /api/knowledge-sources/:id/documents/resolve { sha256 }`:
//   validate UUID + 64-hex sha256 -> load source row -> full §5.2 read arms ->
//   fresh read assertion (with `adm: true` when administrator/root) ->
//   dial `POST /knowledge/documents/resolve` ->
//   on 200 ok, validate fields and seal a v2 handle for this caller;
//   on ANY unauthorized/absent/unreadable/tombstoned/erased outcome, return ONE
//   uniform `not_found` outcome so resolve is never an existence oracle.

import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { evaluateKnowledgeArms, isBoardSource, type KnowledgeSourceArmRow } from './KnowledgeArmEvaluator';
import { knowledgeProjectNarrowing, narrowingAdmitsUnplacedRead } from './KnowledgeProjectNarrowing';
import { signKnowledgeAssertion } from './KnowledgeAssertionSigner';
import { normalizeKnowledgeFilter, OPAQUE_COMPARTMENT_PATTERN } from './KnowledgeV2';
import { sealKnowledgeHandle } from './KnowledgeHandleSealer';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { recordKnowledgeGet, newKnowledgeAuditRef } from './KnowledgeAuditService';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

const MAX_RESPONSE_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PRINTABLE_REF = /^[\x20-\x7E]{1,512}$/;
const FORBIDDEN_IN_REF = /[`<>]/;

export type KnowledgeDocumentsResolveRefusal =
  | 'invalid_source_id'
  | 'invalid_body'
  | 'not_found'
  | 'source_protocol_error'
  | 'source_unavailable'
  | 'source_timed_out'
  | 'transport';

export interface KnowledgeDocumentsResolveSuccess {
  ok: true;
  protocol_version: 2;
  status: 'resolved';
  sourceId: string;
  handle: string;
  sha256: string;
  byte_length: number;
  media_type: string;
  original_filename?: string;
  auditRef: string;
}

export type KnowledgeDocumentsResolveResult =
  | KnowledgeDocumentsResolveSuccess
  | { ok: false; refused: KnowledgeDocumentsResolveRefusal; auditRef: string };

interface SourceRow extends KnowledgeSourceArmRow, EndpointTrustRow {
  knowledge_get_endpoint: string | null;
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
  current_descriptor_version: number | null;
  descriptor: ServiceDescriptor | null;
}

export function knowledgeDocumentsResolveUrl(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const kbMatch = /^(.*)\/knowledge\/(get|search)\/?$/.exec(url.pathname);
  if (kbMatch) {
    url.pathname = `${kbMatch[1]}/knowledge/documents/resolve`;
    url.search = '';
    return url.toString();
  }
  const shortMatch = /^(.*)\/(get|search)\/?$/.exec(url.pathname);
  if (shortMatch) {
    url.pathname = `${shortMatch[1]}/documents/resolve`;
    url.search = '';
    return url.toString();
  }
  return null;
}

async function resolveAgainstSource(
  row: SourceRow,
  req: AuthRequest,
  sha256: string,
  auditRef: string,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
  auditUnarmedAsNotFound: boolean,
): Promise<KnowledgeDocumentsResolveResult> {
  const refuse = (refused: KnowledgeDocumentsResolveRefusal): KnowledgeDocumentsResolveResult => ({
    ok: false,
    refused,
    auditRef,
  });
  const audit = (outcome: string, refValue = `sha256:${sha256}`, compartment = 'resolve'): Promise<void> =>
    recordKnowledgeGet(req, {
      auditRef,
      sourceId: row.id,
      compartment,
      rawRef: refValue,
      outcome: `document_resolve:${outcome}`,
    });

  const arms = await evaluateKnowledgeArms(req, row);
  if (!arms || isBoardSource(row.slug)) {
    if (auditUnarmedAsNotFound) await audit('not_found');
    return refuse('not_found');
  }
  // S0a (card 029705b4): a resolve answer names a compartment id with no placement, so it
  // cannot be shown to sit in a matched Project; a Project-only caller resolves nothing.
  if (!narrowingAdmitsUnplacedRead(knowledgeProjectNarrowing(req, row.id, arms))) {
    if (auditUnarmedAsNotFound) await audit('not_found');
    return refuse('not_found');
  }

  const current = row.descriptor?.knowledgeSource ?? null;
  const endpoint = row.knowledge_get_endpoint ?? row.knowledge_query_endpoint;
  const url = endpoint ? knowledgeDocumentsResolveUrl(endpoint) : null;
  if (!current || current.protocol_version !== 2 || current.compartment_mode !== 'dynamic-opaque'
    || row.knowledge_claims_mode !== 'asserted' || !row.current_descriptor_version || !url) {
    if (auditUnarmedAsNotFound) await audit('not_found');
    return refuse('not_found');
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

  const dialed = await dialKnowledgeSource({
    url,
    method: 'POST',
    body: JSON.stringify({ protocol_version: 2, assertion, sha256 }),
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
    await audit('not_found');
    return refuse('not_found');
  }
  if (dialed.status < 200 || dialed.status >= 300) {
    await audit('transport');
    return refuse('source_unavailable');
  }

  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(dialed.body) as Record<string, unknown>;
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('Invalid JSON');
  } catch {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  if (answer.protocol_version === 2 && answer.status === 'refused') {
    await audit('not_found');
    return refuse('not_found');
  }

  if (answer.protocol_version !== 2 || answer.status !== 'ok'
    || typeof answer.ref !== 'string' || !PRINTABLE_REF.test(answer.ref) || FORBIDDEN_IN_REF.test(answer.ref)
    || typeof answer.compartment_id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(answer.compartment_id)
    || typeof answer.byte_length !== 'number' || !Number.isSafeInteger(answer.byte_length) || answer.byte_length < 0
    || typeof answer.media_type !== 'string' || answer.media_type.length === 0 || answer.media_type.length > 128) {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }
  if (answer.sha256 !== undefined && answer.sha256 !== sha256) {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  const handle = sealKnowledgeHandle({
    s: row.id,
    dv: Number(row.current_descriptor_version),
    c: answer.compartment_id,
    r: answer.ref,
    f: normalizeKnowledgeFilter(['code', 'data', 'docs']),
  });

  const filename = typeof answer.original_filename === 'string'
    && answer.original_filename.length > 0
    && answer.original_filename.length <= 1024
    && !/[\x00-\x1f\x7f]/.test(answer.original_filename)
    ? answer.original_filename
    : undefined;

  await audit('ok', answer.ref, answer.compartment_id);
  return {
    ok: true,
    protocol_version: 2,
    status: 'resolved',
    sourceId: row.id,
    handle,
    sha256,
    byte_length: answer.byte_length,
    media_type: answer.media_type,
    ...(filename !== undefined ? { original_filename: filename } : {}),
    auditRef,
  };
}

export async function executeKnowledgeDocumentsResolve(
  req: AuthRequest,
  input: { sourceIdParam: unknown; body: unknown; auditRef?: string },
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeDocumentsResolveResult> {
  const auditRef = input.auditRef ?? newKnowledgeAuditRef();
  const refuse = (refused: KnowledgeDocumentsResolveRefusal): KnowledgeDocumentsResolveResult => ({
    ok: false,
    refused,
    auditRef,
  });

  const rawSourceParam = typeof input.sourceIdParam === 'string' ? input.sourceIdParam.trim().toLowerCase() : '';
  const byHash = rawSourceParam === 'by-hash';
  if (!byHash && !UUID.test(rawSourceParam)) {
    return refuse('invalid_source_id');
  }

  if (typeof input.body !== 'object' || input.body === null || Array.isArray(input.body)) {
    return refuse('invalid_body');
  }
  const bodyObj = input.body as Record<string, unknown>;
  const keys = Object.keys(bodyObj);
  if (keys.some((k) => k !== 'sha256') || typeof bodyObj.sha256 !== 'string' || !SHA256.test(bodyObj.sha256)) {
    return refuse('invalid_body');
  }
  const sha256 = bodyObj.sha256;
  const SOURCE_SELECT = `SELECT s.id, s.slug, s.status, s.retired_at,
            s.knowledge_query_endpoint, s.knowledge_get_endpoint,
            s.knowledge_claims_mode, s.knowledge_subject_mode,
            s.knowledge_relevant_groups, s.knowledge_allowed_networks,
            s.knowledge_core_credential_ref, s.current_descriptor_version,
            s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
            s.knowledge_endpoint_certificate_sha256,
            v.descriptor
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version`;

  if (!byHash) {
    const result = await pool.query(`${SOURCE_SELECT} WHERE s.id = $1`, [rawSourceParam]);
    if (result.rows.length === 0) {
      return refuse('not_found');
    }
    return resolveAgainstSource(result.rows[0] as SourceRow, req, sha256, auditRef, options, true);
  }

  const candidates = await pool.query(
    `${SOURCE_SELECT}
      WHERE s.retired_at IS NULL
        AND (s.knowledge_get_endpoint IS NOT NULL OR s.knowledge_query_endpoint IS NOT NULL)
      ORDER BY s.id ASC`,
  );
  for (const row of candidates.rows as SourceRow[]) {
    const outcome = await resolveAgainstSource(row, req, sha256, auditRef, options, false);
    if (outcome.ok) return outcome;
  }
  return refuse('not_found');
}
