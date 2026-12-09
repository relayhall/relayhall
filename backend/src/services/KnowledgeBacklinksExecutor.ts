// KnowledgeBacklinksExecutor.ts — backlinks and graph design v1 sections 3.3
// and 3.4 (slice G3), on knowledge views design v5 and amendment v6.
//
// The core relay of a note's BACKLINKS read, `GET /knowledge-contents/backlinks`:
// the notes that link to a note, one page of at most 24, ordered by the
// source, each entry as the source releases it — {ref, title, contentKind,
// category, compartment}, never `raw` and never body text — with the ref
// sealed as a handle.
//
// ── THE CORE NEVER DECIDES A BACKLINK ──
//
// Which note links to which is the source's answer, made PER READER (design v1
// section 3.3, amendment v6 item j): a name in another note's body may point at
// this note for one reader and at another note for another. The core relays the
// source's answer, sealing every ref, and adds nothing: no count, no total, no
// "N hidden", no title of its own. A backlink the source did not release under
// the caller's own assertion does not exist for the core.
//
// ── THE ORDER IS THE GET'S, AND SO IS THE REFUSAL ──
//
// unseal (the handle and the sealed cursor; the cursor's binding to the start
// handle and the caller) → KnowledgeNotesRelay (the source row, the full §5.2
// arm set, the pinned compartment mode, the CURRENT descriptor's
// `notes.backlinks` flag, a fresh assertion, the dial). A start note the caller
// cannot read, an absent one and a source refusal are one answer, `refused`.
// `not_available_yet` (the source's link index is not complete yet) is named,
// alike for every note. The handle's filter goes with the read, so a seed
// opened without the archive never pulls archive notes in (owner ruling E869).
//
// ── THE CURSOR ──
//
// The source's cursor names the last CONSIDERED candidate, so it is OPAQUE to
// the core: sealed in domain 'backlinks', bound to the start handle's source,
// descriptor version, compartment, ref and filter, and to the caller. Any other
// continues nothing and is refused before anything is dialled.
//
// ── BOUNDS ──
//
// At most 24 backlinks per answer: with the start note, 25 refs, the source's
// release audit bound. A source answer with more, a ref of another family than
// the start note's, the start note itself, a repeated note, an entry the
// caller's filter excludes, a `raw` or any other extra field is a protocol
// error, and nothing of it is sealed.
import crypto from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import { validateRetrieval, type KnowledgeCompartment, type RetrievalStatus } from './KnowledgeV2';
import {
  unsealKnowledgeHandle, sealKnowledgeHandle, KnowledgeHandleError, BACKLINKS_CURSOR_PATTERN,
  knowledgeCursorPastCap, knowledgeNextCursorPage, type KnowledgeHandlePayload,
} from './KnowledgeHandleSealer';
import { knowledgeNoteIdReader } from './KnowledgeNoteId';
import { relayKnowledgeNotesRead, type KnowledgeNotesRelayRefusal } from './KnowledgeNotesRelay';
import { admitKnowledgeItem, admitKnowledgeItems } from './KnowledgeProjectNarrowing';
import {
  KNOWLEDGE_HANDLE_REFUSALS, sealSourceNote, validateSourceNote, type SourceNote,
} from './KnowledgeNeighbourhoodExecutor';

/** One answer: at most 24 backlinks, so the start note plus the page stay within the source's 25-ref release audit. */
export const KNOWLEDGE_BACKLINKS_PAGE = 24;

export type KnowledgeBacklinksRefusal =
  // the caller's own input
  | 'handle_malformed' | 'handle_tampered' | 'handle_key_retired' | 'handle_key_unknown'
  | 'handle_version_unsupported' | 'invalid_cursor'
  // the caller's own walk has read the page cap (slice N1): alike for every note and caller
  | 'cursor_limit'
  // estate state, concealed as one; the source's declared surface, its state and its answer
  | KnowledgeNotesRelayRefusal;

export interface KnowledgeBacklinkEntry {
  handle: string;
  /** Stable note id design v2 (slice N1): the same for one reader and one note; absent when the request has no principal. */
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
}
export interface KnowledgeBacklinksPage {
  protocol_version: 2;
  status: 'backlinks';
  sourceId: string;
  start: KnowledgeBacklinkEntry;
  backlinks: KnowledgeBacklinkEntry[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}
export type KnowledgeBacklinksResult =
  | ({ ok: true } & KnowledgeBacklinksPage)
  | { ok: false; refused: KnowledgeBacklinksRefusal };

export interface KnowledgeBacklinksInput {
  handle: unknown;
  after?: unknown;
  auditRef?: string;
}

const refuse = (refused: KnowledgeBacklinksRefusal): KnowledgeBacklinksResult => ({ ok: false, refused });

/** The acting principal a cursor is bound to (the Account, Connector or Agent the request is authenticated as). */
function callerOf(req: AuthRequest): string {
  return req.principal?.id ?? req.userId ?? '';
}

/** The caller binding of a backlinks cursor: a cursor minted for one caller continues nothing for another. */
export function knowledgeBacklinksBinding(caller: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([1, 'backlinks', caller]), 'utf8').digest('hex');
}

async function inner(
  req: AuthRequest,
  input: KnowledgeBacklinksInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeBacklinksResult> {
  // ── 1. UNSEAL the start handle and the cursor (the caller's own input) ──
  let payload: KnowledgeHandlePayload;
  try {
    payload = unsealKnowledgeHandle(input.handle);
  } catch (e) {
    if (e instanceof KnowledgeHandleError && KNOWLEDGE_HANDLE_REFUSALS.has(e.code)) return refuse(e.code as KnowledgeBacklinksRefusal);
    throw e;
  }
  // A note lives only in a v2 dynamic-opaque source: a v1 handle addresses no note.
  if (payload.v !== 2 || !payload.f) return refuse('handle_version_unsupported');
  const binding = knowledgeBacklinksBinding(callerOf(req));
  let after: string | undefined;
  let cursor: KnowledgeHandlePayload | undefined;
  if (input.after !== undefined) {
    let unsealed: KnowledgeHandlePayload;
    try { unsealed = unsealKnowledgeHandle(input.after, 'backlinks'); } catch { return refuse('invalid_cursor'); }
    // Bound to the start handle and the caller: any other note, source, version, filter or caller continues nothing.
    if ((['s', 'dv', 'c', 'r', 'fh'] as const).some((k) => unsealed[k] !== payload[k]) || unsealed.b !== binding) return refuse('invalid_cursor');
    cursor = unsealed;
    after = unsealed.a as string;
    // The page cap (slice N1, Q4 D): the walk stops at a bound, before anything is dialled.
    if (knowledgeCursorPastCap(cursor)) return refuse('cursor_limit');
  }

  // ── 2. THE SOURCE, THE ARMS, THE PINNED MODE, THE DECLARED READ, THE DIAL ──
  const relayed = await relayKnowledgeNotesRead(req, {
    read: 'backlinks', payload, body: after ? { after } : {}, ...(input.auditRef ? { auditRef: input.auditRef } : {}),
  }, options);
  if (!relayed.ok) return refuse(relayed.refused);
  const page = validateBacklinksAnswer(relayed.answer, payload, relayed.declaredCategories);
  // A source that hands back the very cursor it was given would loop the caller (slice N1, Q4 D): a protocol error.
  if (!page || (after !== undefined && page.after === after)) {
    await relayed.audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  // ── 2b. S0a (card 029705b4): THE PROJECT-COVERAGE ALLOW-LIST, after validation and before sealing ──
  if (!(await admitKnowledgeItem(relayed.narrowing, page.start.placement))) {
    await relayed.audit('not_authorized');
    return refuse('not_authorized');
  }
  const admittedBacklinks = await admitKnowledgeItems(relayed.narrowing, page.backlinks, (note) => note.placement);

  // ── 3. SEAL every note (with its id for this reader), and the cursor (with its page counter) ──
  await relayed.audit('ok');
  const reader = knowledgeNoteIdReader(req);
  return {
    ok: true,
    protocol_version: 2,
    status: 'backlinks',
    sourceId: payload.s,
    start: sealSourceNote(payload, page.start, reader),
    backlinks: admittedBacklinks.map((note) => sealSourceNote(payload, note, reader)),
    truncated: page.truncated,
    ...(page.after ? {
      after: sealKnowledgeHandle({
        s: payload.s, dv: payload.dv, c: payload.c, r: payload.r, f: payload.f, domain: 'backlinks', a: page.after, b: binding, p: knowledgeNextCursorPage(cursor),
      }),
    } : {}),
    retrieval: page.retrieval,
  };
}

interface SourceBacklinksPage {
  start: SourceNote;
  backlinks: SourceNote[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}

/**
 * FIELD-COMPLETE validation of the source's backlinks page, before anything is
 * sealed. The start must be the handle's note in the handle's compartment; each
 * backlink a note of the start's ref family that the caller's filter admits,
 * never the start itself, never repeated, with exactly the note fields (no
 * `raw`, no body text, no count); at most 24; `truncated` with an opaque cursor
 * and never a cursor without it; nothing else.
 */
export function validateBacklinksAnswer(
  answer: Record<string, unknown>,
  payload: KnowledgeHandlePayload,
  declaredCategories: readonly string[],
): SourceBacklinksPage | null {
  const filter = payload.f;
  if (!filter) return null;
  const keys = ['protocol_version', 'status', 'start', 'backlinks', 'truncated', 'retrieval', 'after'];
  if (Object.keys(answer).some((key) => !keys.includes(key))) return null;
  if (answer.protocol_version !== 2 || answer.status !== 'backlinks' || typeof answer.truncated !== 'boolean') return null;
  const retrieval = validateRetrieval(answer.retrieval);
  if (!retrieval) return null;
  const start = validateSourceNote(answer.start, [], payload.r, filter, declaredCategories);
  if (!start || start.ref !== payload.r || start.compartment.id !== payload.c) return null;
  if (!Array.isArray(answer.backlinks) || answer.backlinks.length > KNOWLEDGE_BACKLINKS_PAGE) return null;
  const backlinks: SourceNote[] = [];
  const seen = new Set<string>([start.ref]);
  for (const raw of answer.backlinks) {
    const note = validateSourceNote(raw, [], payload.r, filter, declaredCategories);
    if (!note || seen.has(note.ref)) return null;
    seen.add(note.ref);
    backlinks.push(note);
  }
  if (answer.truncated) {
    if (typeof answer.after !== 'string' || !BACKLINKS_CURSOR_PATTERN.test(answer.after)) return null;
  } else if (answer.after !== undefined) return null;
  return { start, backlinks, truncated: answer.truncated, ...(answer.truncated ? { after: answer.after as string } : {}), retrieval };
}

/** The REST, MCP and CLI shape: a v2 receipt, refusals presented as the get presents them. */
export async function executeKnowledgeBacklinks(
  req: AuthRequest, input: KnowledgeBacklinksInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeBacklinksResult & { auditRef: string; code?: string }> {
  const auditRef = crypto.randomUUID();
  const outcome = await inner(req, { ...input, auditRef }, options);
  if (!outcome.ok) {
    return { ...outcome, auditRef, code: outcome.refused === 'not_authorized' || outcome.refused === 'source_refused' ? 'refused' : outcome.refused };
  }
  return { ...outcome, auditRef };
}
