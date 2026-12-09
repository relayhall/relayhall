// KnowledgeNotesRelay.ts — the shared core relay of a knowledge source's NOTE
// READS: the neighbourhood (notes design v1.2 §6, slice D-3), the outgoing
// links (knowledge views design v5 §2.3 and §5, slice S2, as amended by v6)
// and the note list (design v5 §2.3 and §12, slice S4, as amended by v6 items
// a, d, e and g), and the backlinks and the edges among held notes (backlinks
// and graph design v1 section 3.4, slice G3).
//
// The list read has no start note: it addresses a SOURCE, not a handle
// (relayKnowledgeNotesList below). It runs the same order with the source id
// in place of the handle's, the source's CURRENT descriptor version in place of
// the handle's pinned one, and a filter the list executor derives from that
// descriptor before anything is dialled.
//
// ── THE ORDER IS THE GET'S ──
//
// The start handle is already unsealed by the caller (with its own cursor);
// from there: the source row → the FULL §5.2 arm set → the compartment against
// the handle's PINNED descriptor version → the source's CURRENT notes block
// (the read's own flag) → a fresh assertion → dial. Nothing leaves the
// deployment before the core has re-evaluated the caller's authority, exactly
// as a get (KnowledgeGetExecutor). The source then applies ITS read scope to
// every note it releases; the core never re-resolves a link name and never
// relays a note the source did not release under the caller's own assertion.
//
// ── ONE REFUSAL FOR ESTATE STATE ──
//
// A source the caller cannot query, a handle whose pinned version is not a v2
// dynamic-opaque block, and a source that refuses the assertion or the start
// note answer the get's concealed refusal (`not_authorized` /
// `source_refused`, both presented as `refused`). Only the source's declared
// surface (`not_supported`), its state (`not_available_yet`: the read waits
// for the link index update, design v5 §2.2 and v6 item b) and its transport
// are named. `not_available_yet` is the source's answer for every note of the
// read alike, so it says nothing about the start note.
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { evaluateKnowledgeArms, isBoardSource, type KnowledgeArmEvaluation, type KnowledgeSourceArmRow } from './KnowledgeArmEvaluator';
import { knowledgeProjectNarrowing, narrowingAdmitsUnplacedRead, type KnowledgeProjectNarrowing } from './KnowledgeProjectNarrowing';
import { signKnowledgeAssertion } from './KnowledgeAssertionSigner';
import type { KnowledgeHandlePayload } from './KnowledgeHandleSealer';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { recordKnowledgeGet } from './KnowledgeAuditService';
import type { KnowledgeFilter } from './KnowledgeV2';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

/**
 * The note reads the core relays, by their source route and descriptor flag:
 * the ONE place their names live (the route path is `/knowledge/notes/<read>`
 * and the flag is `notes.<read>`). The backlinks and graph design v1 section
 * 3.4 (slice G3) adds `backlinks` and `edges`.
 */
export const KNOWLEDGE_NOTES_READS = ['neighbourhood', 'links', 'list', 'backlinks', 'edges'] as const;
export type KnowledgeNotesRead = typeof KNOWLEDGE_NOTES_READS[number];
/** The knowledge source block of a descriptor version. */
export type KnowledgeSourceBlock = NonNullable<ServiceDescriptor['knowledgeSource']>;

export type KnowledgeNotesRelayRefusal =
  | 'not_authorized' | 'source_refused'
  | 'not_supported' | 'not_available_yet'
  | 'source_protocol_error' | 'source_unavailable' | 'source_timed_out' | 'transport';

/** The source answer's byte bound (the get's v2 bound). */
const MAX_RESPONSE_BYTES = 384 * 1024;

interface SourceRow extends KnowledgeSourceArmRow, EndpointTrustRow {
  knowledge_get_endpoint: string | null;
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
  current_descriptor_version: number | null;
  descriptor: ServiceDescriptor | null;
}

/**
 * The URL of a note read: the source's get (else query) endpoint with the path
 * `/knowledge/get` (or `/knowledge/search`) replaced by
 * `/knowledge/notes/<read>`, on the same reviewed host and gateway. Any other
 * path shape is `null`: the core never guesses a note read path.
 */
export function knowledgeNotesUrl(endpoint: string, read: KnowledgeNotesRead): string | null {
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  const match = /^(.*)\/knowledge\/(get|search)\/?$/.exec(url.pathname);
  if (!match) return null;
  url.pathname = `${match[1]}/knowledge/notes/${read}`;
  url.search = '';
  return url.toString();
}

export type KnowledgeNotesRelayResult =
  | { ok: false; refused: KnowledgeNotesRelayRefusal }
  | {
    ok: true;
    /** The source's answer object, NOT yet validated: the caller validates it field by field before sealing. */
    answer: Record<string, unknown>;
    /** The categories the source's CURRENT descriptor declares. */
    declaredCategories: readonly string[];
    /**
     * S0a (card 029705b4): the Project-coverage allow-list for this read. The
     * executor validates the answer first, then releases only the notes this
     * narrowing admits by placement (a start note it refuses conceals the read).
     */
    narrowing: KnowledgeProjectNarrowing;
    /** Records the read's outcome in the get audit (`<read>:<outcome>`). */
    audit: (outcome: string) => Promise<void>;
  };

/**
 * Relay one note read for an unsealed v2 start handle. `body` is the read's own
 * request fields (beside protocol_version, assertion, ref, compartment_id and
 * filter, which are the handle's).
 */
export async function relayKnowledgeNotesRead(
  req: AuthRequest,
  input: { read: 'neighbourhood' | 'links' | 'backlinks'; payload: KnowledgeHandlePayload; body: Record<string, unknown>; auditRef?: string },
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNotesRelayResult> {
  const { payload } = input;
  // A handle read's fields never refuse, so its outcome is the relay's own refusals or an answer.
  return relay(req, {
    read: input.read,
    sourceId: payload.s,
    version: () => payload.dv,
    prepare: () => ({ ok: true, body: { ref: payload.r, compartment_id: payload.c, filter: payload.f, ...input.body } }),
    auditCompartment: payload.c,
    auditRef: payload.r,
    ...(input.auditRef ? { auditId: input.auditRef } : {}),
  }, options) as Promise<KnowledgeNotesRelayResult>;
}

/** What the list executor decides from the source's CURRENT block, before the dial: the filter and the read's fields, or a refusal. */
export type KnowledgeNotesListPrepared =
  | { ok: true; filter: KnowledgeFilter; body: Record<string, unknown> }
  | { ok: false; refused: string };

export type KnowledgeNotesListRelayResult =
  | { ok: false; refused: string }
  | (Extract<KnowledgeNotesRelayResult, { ok: true }> & { descriptorVersion: number; filter: KnowledgeFilter });

/**
 * Relay the note LIST read (slice S4) of one source. A list addresses the
 * source, not a note, so the source id stands where a handle's would and the
 * compartment mode is checked against the source's CURRENT descriptor version
 * (there is no pinned one); the handles the list mints are pinned to it.
 * `prepare` sees that current block before anything is signed or dialled:
 * it derives the filter, checks the caller's narrowing and cursor binding
 * against it, and gives the read's own fields (beside protocol_version,
 * assertion and filter), or a refusal of the caller's input.
 */
export async function relayKnowledgeNotesList(
  req: AuthRequest,
  input: {
    sourceId: string;
    prepare: (current: KnowledgeSourceBlock, descriptorVersion: number, arms: KnowledgeArmEvaluation) => KnowledgeNotesListPrepared;
    auditCompartment: string;
    auditRef?: string;
  },
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNotesListRelayResult> {
  let prepared: { filter: KnowledgeFilter; descriptorVersion: number } | null = null;
  const relayed = await relay(req, {
    read: 'list',
    sourceId: input.sourceId,
    version: (row) => row.current_descriptor_version,
    prepare: (current, descriptorVersion, arms) => {
      const outcome = input.prepare(current, descriptorVersion, arms);
      if (!outcome.ok) return outcome;
      prepared = { filter: outcome.filter, descriptorVersion };
      return { ok: true, body: { filter: outcome.filter, ...outcome.body } };
    },
    auditCompartment: input.auditCompartment,
    auditRef: 'list',
    ...(input.auditRef ? { auditId: input.auditRef } : {}),
  }, options);
  if (!relayed.ok) return relayed;
  const settled = prepared as { filter: KnowledgeFilter; descriptorVersion: number } | null;
  if (!settled) return { ok: false, refused: 'source_protocol_error' };
  return { ...relayed, descriptorVersion: settled.descriptorVersion, filter: settled.filter };
}

/**
 * Relay the EDGES read (backlinks and graph design v1 section 3.4, slice G3)
 * for up to 25 unsealed handles the caller already holds, all of ONE source
 * and ONE pinned descriptor version (the executor checks that before this
 * runs). Like a handle read, the compartment mode is checked against that
 * pinned version; the source's CURRENT block must declare `notes.edges`. The
 * read addresses several notes, so the audit hashes the word `edges` in place
 * of a ref, as the list hashes `list`.
 */
export async function relayKnowledgeNotesEdges(
  req: AuthRequest,
  input: { sourceId: string; descriptorVersion: number; body: Record<string, unknown>; auditRef?: string },
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNotesRelayResult> {
  return relay(req, {
    read: 'edges',
    sourceId: input.sourceId,
    version: () => input.descriptorVersion,
    // S0a (card 029705b4): an edges answer names no compartment, so nothing in it can be
    // placed in a matched Project; a Project-only caller is refused before the dial.
    prepare: (_current, _dv, arms) => (narrowingAdmitsUnplacedRead(knowledgeProjectNarrowing(req, input.sourceId, arms))
      ? { ok: true, body: input.body }
      : { ok: false, refused: 'not_authorized' }),
    auditCompartment: '*',
    auditRef: 'edges',
    ...(input.auditRef ? { auditId: input.auditRef } : {}),
  }, options) as Promise<KnowledgeNotesRelayResult>;
}

interface RelayInput {
  read: KnowledgeNotesRead;
  sourceId: string;
  /** The descriptor version whose compartment mode is checked: the handle's pinned one, or (list) the current one. */
  version: (row: SourceRow) => number | null;
  /** The read's request fields beside protocol_version and assertion, decided against the CURRENT block; or a refusal. */
  prepare: (current: KnowledgeSourceBlock, descriptorVersion: number, arms: KnowledgeArmEvaluation) => { ok: true; body: Record<string, unknown> } | { ok: false; refused: string };
  auditCompartment: string;
  /** The raw ref the audit hashes (a list read hashes the word `list`: it addresses no note). */
  auditRef: string;
  auditId?: string;
}

async function relay(
  req: AuthRequest,
  input: RelayInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNotesRelayResult | { ok: false; refused: string }> {
  const { read } = input;
  const refuse = (refused: KnowledgeNotesRelayRefusal): KnowledgeNotesRelayResult => ({ ok: false, refused });

  // ── THE SOURCE IS THE HANDLE'S (for a list: the one the caller named) ──
  const result = await pool.query(
    `SELECT s.id, s.slug, s.status, s.retired_at,
            s.knowledge_query_endpoint, s.knowledge_get_endpoint,
            s.knowledge_claims_mode, s.knowledge_subject_mode,
            s.knowledge_relevant_groups, s.knowledge_allowed_networks,
            s.knowledge_core_credential_ref,
            s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
            s.knowledge_endpoint_certificate_sha256,
            s.current_descriptor_version,
            v.descriptor
       FROM services s
       LEFT JOIN service_descriptor_versions v
         ON v.service_id = s.id AND v.version = s.current_descriptor_version
      WHERE s.id = $1`,
    [input.sourceId],
  );
  if (result.rows.length === 0) return refuse('not_authorized');
  const row = result.rows[0] as SourceRow;
  const audit = (outcome: string): Promise<void> => recordKnowledgeGet(req, {
    ...(input.auditId ? { auditRef: input.auditId } : {}),
    sourceId: row.id,
    compartment: input.auditCompartment,
    rawRef: input.auditRef,
    outcome: `${read}:${outcome}`,
  });

  // ── THE FULL §5.2 ARM SET, re-run at every read ──
  const arms = await evaluateKnowledgeArms(req, row);
  if (!arms || isBoardSource(row.slug)) {
    await audit('not_authorized');
    return refuse('not_authorized');
  }

  // ── THE COMPARTMENT MODE, AGAINST THE HANDLE'S PINNED VERSION (§8.1); a list against the current one ──
  const version = input.version(row);
  const pinned = Number.isSafeInteger(version)
    ? await pool.query('SELECT descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = $2', [input.sourceId, version])
    : { rows: [] };
  const pinnedBlock = (pinned.rows[0]?.descriptor as ServiceDescriptor | null | undefined)?.knowledgeSource ?? null;
  if (!pinnedBlock || pinnedBlock.protocol_version !== 2 || pinnedBlock.compartment_mode !== 'dynamic-opaque') {
    await audit('not_authorized');
    return refuse('not_authorized');
  }

  // ── THE SOURCE'S CURRENT DECLARATION OF THIS READ (the arms passed: the caller may query this source) ──
  const current = row.descriptor?.knowledgeSource ?? null;
  const endpoint = row.knowledge_get_endpoint ?? row.knowledge_query_endpoint;
  const url = endpoint ? knowledgeNotesUrl(endpoint, read) : null;
  if (!current || current.notes?.[read] !== true || row.knowledge_claims_mode !== 'asserted' || !url) {
    await audit('not_supported');
    return refuse('not_supported');
  }
  // ── THE READ'S OWN FIELDS, decided against that block before anything is signed or sent ──
  const prepared = input.prepare(current, version as number, arms);
  if (!prepared.ok) {
    await audit(prepared.refused);
    return { ok: false, refused: prepared.refused };
  }

  const assertion = await signKnowledgeAssertion({
    armEvaluation: arms,
    issuer: options.issuer,
    callerGroupIds: options.callerGroupIds ?? [],
  });
  const credential = resolveChannelCredential(row.knowledge_core_credential_ref);
  if (!credential) {
    await audit('transport');
    return refuse('transport');
  }
  const channel = channelAuthDialOptions(credential);
  const body = JSON.stringify({ protocol_version: 2, assertion, ...prepared.body });
  const dialed = await dialKnowledgeSource({
    url,
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...(channel.headers ?? {}) },
    allowedNetworks: row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: 8000,
    ...(options.trustAnchors !== undefined ? { trustAnchors: options.trustAnchors } : {}),
    // D1-d (E500): the row's trust, the default store or exactly its pinned certificate.
    trust: dialTrustFor(row),
  });
  if (!dialed.ok) {
    await audit('transport');
    return refuse(dialed.failure === 'timedOut' ? 'source_timed_out' : 'source_unavailable');
  }
  if ([401, 403, 404].includes(dialed.status)) { await audit('source_refused'); return refuse('source_refused'); }
  if (dialed.status === 400) { await audit('source_response_invalid'); return refuse('source_protocol_error'); }
  if (dialed.status < 200 || dialed.status >= 300) { await audit('transport'); return refuse('source_unavailable'); }
  let answer: Record<string, unknown>;
  try {
    answer = JSON.parse(dialed.body) as Record<string, unknown>;
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('not an object');
  } catch {
    await audit('source_response_invalid');
    return refuse('source_protocol_error');
  }
  if (answer.protocol_version === 2 && answer.status === 'refused') {
    // The source's state for this read, the same for every note (RelayBrain answers it before it reads the
    // start note): named, and shown as "Available after the link index update". Every other refusal is the
    // concealed one, whatever the source called it.
    if (answer.code === 'not_available_yet' && Object.keys(answer).every((key) => ['protocol_version', 'status', 'code'].includes(key))) {
      await audit('not_available_yet');
      return refuse('not_available_yet');
    }
    await audit('source_refused');
    return refuse('source_refused');
  }
  const declaredCategories = current.categories ?? [];
  // The board never reaches here (refused above), so every read here is relayed.
  const narrowing = knowledgeProjectNarrowing(req, row.id, arms);
  return { ok: true, answer, declaredCategories, narrowing, audit };
}
