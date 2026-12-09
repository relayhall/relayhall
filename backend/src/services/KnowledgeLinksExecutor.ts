// KnowledgeLinksExecutor.ts — knowledge views design v5 §2.3 and §5 (slice S2,
// link browsing), as amended by v6 items a, b, d and f.
//
// The core relay of a note's OUTGOING LINKS read, `GET /knowledge-contents/links`:
// the notes a note links to, in body order, one page of at most 24, each entry
// as the source releases it — {ref, raw when allowed, title, contentKind,
// category, compartment} (v6 item f) — with the ref sealed as a handle. The
// reader rewrites the note's own `[[…]]` links from these answers, so it never
// needs a read per link (v6 item f) and never resolves a link name itself.
//
// ── THE CORE NEVER RE-RESOLVES A LINK NAME ──
//
// Which note a wikilink names is the source's answer, made per reader (v6 item
// j): the core relays it, sealing the target's ref, and adds nothing. `raw` is
// the wikilink body exactly as the source released it (the source leaves it out
// for curator and retired-start links, design v5 §2.2 and the build rules);
// the core bounds it and passes it on as source-authored text.
//
// ── THE ORDER IS THE GET'S, AND SO IS THE REFUSAL ──
//
// unseal (the handle and the sealed cursor) → KnowledgeNotesRelay (the source
// row, the full §5.2 arm set, the pinned compartment mode, the CURRENT
// descriptor's `notes.links` flag, a fresh assertion, the dial). A start note
// the caller cannot read and an absent one are one answer, `refused`: the
// source answers both alike and a source that refuses is concealed as the get
// is. A target the caller cannot read and a dangling link are the source's one
// state: absent, with no marker and no count. The page's `truncated` and the
// cursor are the source's; the cursor is OPAQUE to the core (v6 item b), sealed
// in domain 'links' and bound to the start handle's source, version,
// compartment, ref and filter, so it continues nothing but this note's read.
//
// ── BOUNDS ──
//
// At most 24 links per answer: with the start note, 25 refs, the source's
// release audit bound (design v5 §2.2). A source answer that carries more, a
// ref of another family than the start note's, an entry the caller's filter
// excludes, a repeated target or any extra field is a protocol error, and
// nothing of it is sealed.
import crypto from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import { validateRetrieval, type KnowledgeCompartment, type RetrievalStatus } from './KnowledgeV2';
import {
  unsealKnowledgeHandle, sealKnowledgeHandle, KnowledgeHandleError, SOURCE_CURSOR_PATTERN,
  knowledgeCursorPastCap, knowledgeNextCursorPage, type KnowledgeHandlePayload,
} from './KnowledgeHandleSealer';
import { knowledgeNoteIdReader } from './KnowledgeNoteId';
import { relayKnowledgeNotesRead, type KnowledgeNotesRelayRefusal } from './KnowledgeNotesRelay';
import { admitKnowledgeItem, admitKnowledgeItems } from './KnowledgeProjectNarrowing';
import {
  KNOWLEDGE_HANDLE_REFUSALS, sealSourceNote, validateSourceNote, type SourceNote,
} from './KnowledgeNeighbourhoodExecutor';

/** One answer: at most 24 links, so the start note plus the page stay within the source's 25-ref release audit. */
export const KNOWLEDGE_LINKS_PAGE = 24;
/** A released `raw` (the wikilink body as written, alias included): at most 1024 characters, as the source cuts it. */
export const KNOWLEDGE_LINK_RAW_MAX = 1024;

export type KnowledgeLinksRefusal =
  // the caller's own input
  | 'handle_malformed' | 'handle_tampered' | 'handle_key_retired' | 'handle_key_unknown'
  | 'handle_version_unsupported' | 'invalid_cursor'
  // the caller's own walk has read the page cap (slice N1): alike for every note and caller
  | 'cursor_limit'
  // estate state, concealed as one; the source's declared surface, its state and its answer
  | KnowledgeNotesRelayRefusal;

export interface KnowledgeLinkEntry {
  handle: string;
  /** Stable note id design v2 (slice N1): the same for one reader and one note; absent when the request has no principal. */
  noteId?: string;
  /** The wikilink body as the source released it; absent where the source withholds it. */
  raw?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
}
export interface KnowledgeLinksPage {
  protocol_version: 2;
  status: 'links';
  sourceId: string;
  start: { handle: string; noteId?: string; title: string; contentKind: string; category: string; compartment: KnowledgeCompartment };
  links: KnowledgeLinkEntry[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}
export type KnowledgeLinksResult =
  | ({ ok: true } & KnowledgeLinksPage)
  | { ok: false; refused: KnowledgeLinksRefusal };

export interface KnowledgeLinksInput {
  handle: unknown;
  after?: unknown;
  auditRef?: string;
}

const refuse = (refused: KnowledgeLinksRefusal): KnowledgeLinksResult => ({ ok: false, refused });

async function inner(
  req: AuthRequest,
  input: KnowledgeLinksInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeLinksResult> {
  // ── 1. UNSEAL the start handle and the cursor (the caller's own input) ──
  let payload: KnowledgeHandlePayload;
  try {
    payload = unsealKnowledgeHandle(input.handle);
  } catch (e) {
    if (e instanceof KnowledgeHandleError && KNOWLEDGE_HANDLE_REFUSALS.has(e.code)) return refuse(e.code as KnowledgeLinksRefusal);
    throw e;
  }
  // A note lives only in a v2 dynamic-opaque source: a v1 handle addresses no note.
  if (payload.v !== 2 || !payload.f) return refuse('handle_version_unsupported');
  let after: string | undefined;
  let cursor: KnowledgeHandlePayload | undefined;
  if (input.after !== undefined) {
    let unsealed: KnowledgeHandlePayload;
    try { unsealed = unsealKnowledgeHandle(input.after, 'links'); } catch { return refuse('invalid_cursor'); }
    // Bound to the start handle: a cursor of another note, source, version or filter continues nothing.
    if ((['s', 'dv', 'c', 'r', 'fh'] as const).some((k) => unsealed[k] !== payload[k])) return refuse('invalid_cursor');
    cursor = unsealed;
    after = unsealed.a as string;
    // The page cap (slice N1, Q4 D): the walk stops at a bound, before anything is dialled.
    if (knowledgeCursorPastCap(cursor)) return refuse('cursor_limit');
  }

  // ── 2. THE SOURCE, THE ARMS, THE PINNED MODE, THE DECLARED READ, THE DIAL ──
  const relayed = await relayKnowledgeNotesRead(req, {
    read: 'links', payload, body: after ? { after } : {}, ...(input.auditRef ? { auditRef: input.auditRef } : {}),
  }, options);
  if (!relayed.ok) return refuse(relayed.refused);
  const page = validateLinksAnswer(relayed.answer, payload, relayed.declaredCategories);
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
  const admittedLinks = await admitKnowledgeItems(relayed.narrowing, page.links, (link) => link.placement);

  // ── 3. SEAL every note (with its id for this reader), and the cursor (with its page counter) ──
  await relayed.audit('ok');
  const reader = knowledgeNoteIdReader(req);
  return {
    ok: true,
    protocol_version: 2,
    status: 'links',
    sourceId: payload.s,
    start: sealSourceNote(payload, page.start, reader),
    links: admittedLinks.map((link) => {
      const { handle, noteId, ...note } = sealSourceNote(payload, link, reader);
      return { handle, ...(noteId !== undefined ? { noteId } : {}), ...(link.raw !== undefined ? { raw: link.raw } : {}), ...note };
    }),
    truncated: page.truncated,
    ...(page.after ? {
      after: sealKnowledgeHandle({
        s: payload.s, dv: payload.dv, c: payload.c, r: payload.r, f: payload.f, domain: 'links', a: page.after, p: knowledgeNextCursorPage(cursor),
      }),
    } : {}),
    retrieval: page.retrieval,
  };
}

interface SourceLink extends SourceNote { raw?: string }
interface SourceLinksPage {
  start: SourceNote;
  links: SourceLink[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}

/**
 * FIELD-COMPLETE validation of the source's links page, before anything is
 * sealed. The start must be the handle's note in the handle's compartment;
 * each link a note of the start's ref family that the caller's filter admits,
 * never the start itself, never repeated, with `raw` (when present) a string
 * of 1..1024 characters; at most 24 links; `truncated` with an opaque cursor
 * and never a cursor without it; nothing else.
 */
export function validateLinksAnswer(
  answer: Record<string, unknown>,
  payload: KnowledgeHandlePayload,
  declaredCategories: readonly string[],
): SourceLinksPage | null {
  const filter = payload.f;
  if (!filter) return null;
  const keys = ['protocol_version', 'status', 'start', 'links', 'truncated', 'retrieval', 'after'];
  if (Object.keys(answer).some((key) => !keys.includes(key))) return null;
  if (answer.protocol_version !== 2 || answer.status !== 'links' || typeof answer.truncated !== 'boolean') return null;
  const retrieval = validateRetrieval(answer.retrieval);
  if (!retrieval) return null;
  const start = validateSourceNote(answer.start, [], payload.r, filter, declaredCategories);
  if (!start || start.ref !== payload.r || start.compartment.id !== payload.c) return null;
  if (!Array.isArray(answer.links) || answer.links.length > KNOWLEDGE_LINKS_PAGE) return null;
  const links: SourceLink[] = [];
  const seen = new Set<string>([start.ref]);
  for (const raw of answer.links) {
    const base = validateSourceNote(raw, ['raw'], payload.r, filter, declaredCategories);
    if (!base || seen.has(base.ref)) return null;
    const text = (raw as Record<string, unknown>).raw;
    if (text !== undefined && (typeof text !== 'string' || text.length === 0 || Array.from(text).length > KNOWLEDGE_LINK_RAW_MAX)) return null;
    seen.add(base.ref);
    links.push({ ...base, ...(text !== undefined ? { raw: text as string } : {}) });
  }
  if (answer.truncated) {
    if (typeof answer.after !== 'string' || !SOURCE_CURSOR_PATTERN.test(answer.after)) return null;
  } else if (answer.after !== undefined) return null;
  return { start, links, truncated: answer.truncated, ...(answer.truncated ? { after: answer.after as string } : {}), retrieval };
}

/** The REST, MCP and CLI shape: a v2 receipt, refusals presented as the get presents them. */
export async function executeKnowledgeLinks(
  req: AuthRequest, input: KnowledgeLinksInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeLinksResult & { auditRef: string; code?: string }> {
  const auditRef = crypto.randomUUID();
  const outcome = await inner(req, { ...input, auditRef }, options);
  if (!outcome.ok) {
    return { ...outcome, auditRef, code: outcome.refused === 'not_authorized' || outcome.refused === 'source_refused' ? 'refused' : outcome.refused };
  }
  return { ...outcome, auditRef };
}
