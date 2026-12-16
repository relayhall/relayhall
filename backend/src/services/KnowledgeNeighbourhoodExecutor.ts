// KnowledgeNeighbourhoodExecutor.ts — notes design v1.2 §6 (slice D-3, F14 line 4),
// widened for vault answers by knowledge views slice S2 (design v5 §2.2, §2.3,
// amendment v6 item b).
//
// The core relay of a note's NEIGHBOURHOOD read: the notes a note links to
// and the notes that link to it, to depth 1 or 2, one bounded page at a time,
// plus the start note's Report and Task links.
//
// ── THE ORDER IS THE GET'S ──
//
// unseal → the source row → the FULL §5.2 arm set → the compartment against
// the handle's PINNED descriptor version → the source's CURRENT notes block →
// a fresh assertion → dial (KnowledgeNotesRelay, shared with the outgoing links
// read). Nothing leaves the deployment before the core has re-evaluated the
// caller's authority, exactly as a get (KnowledgeGetExecutor). The source then
// applies ITS read scope to every step of the walk and to every node; the core
// never sees, counts or relays a neighbour the source did not release under
// the caller's own assertion.
//
// ── TWO STORES, ONE RELAY (S2) ──
//
// A native note's ref is `note/<32 hex>` and its cursor names the last released
// node (`<depth>:<ref>`); both are checked exactly as before. A vault note's ref
// is any §7.2 ref of the source's own (RelayBrain's `kf:` refs), sealed exactly
// like a native one, and its cursor names the last CONSIDERED candidate, so it
// is OPAQUE to the core: sealed, bound to the handle, never parsed. The family
// of every ref in an answer is the start note's. A vault source answers
// `not_available_yet` until its link index carries the K1 fields; the core
// names it, and the reader shows "Available after the link index update".
//
// ── WHAT THE CALLER GETS ──
//
// - every note as a SEALED HANDLE (the start note's handle is re-sealed),
//   never a raw ref (§7.6);
// - Report and Task links as ids with their cited revision, each kept only
//   when the CALLER may read that Report or Task (the board's own read rule,
//   `readBoardObject`); the rest are dropped with no marker and no count;
// - the page cursor as a sealed token of domain 'neighbourhood', bound to the
//   start handle's source, version, compartment, ref and filter;
// - no count of anything omitted.
//
// ── ONE REFUSAL FOR ESTATE STATE ──
//
// A start note the caller cannot read, an absent one, a forged or retired
// handle's target, a source the caller cannot query and a source that refuses
// the assertion answer the get's concealed refusal (`not_authorized` /
// `source_refused`, both presented as `refused`). Only the caller's own input
// (a malformed handle, depth or cursor), a source that declares no
// neighbourhood read and one whose read waits for the link index are named.
import crypto from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import { validateRetrieval, OPAQUE_COMPARTMENT_PATTERN, type KnowledgeCompartment, type KnowledgeFilter, type RetrievalStatus } from './KnowledgeV2';
import {
  unsealKnowledgeHandle, sealKnowledgeHandle, KnowledgeHandleError, NEIGHBOURHOOD_CURSOR_PATTERN, SOURCE_CURSOR_PATTERN,
  knowledgeCursorPastCap, knowledgeNextCursorPage, type KnowledgeHandlePayload,
} from './KnowledgeHandleSealer';
import { knowledgeNoteIdField, knowledgeNoteIdReader } from './KnowledgeNoteId';
import { readBoardObject } from './KnowledgeBoardAdapter';
import { relayKnowledgeNotesRead, knowledgeNotesUrl, type KnowledgeNotesRelayRefusal } from './KnowledgeNotesRelay';
import { validRef } from './KnowledgeResultValidator';
import { admitKnowledgeItem, admitKnowledgeItems, readCompartmentPlacement, KNOWLEDGE_COMPARTMENT_PLACEMENT_KEYS, type KnowledgeCompartmentPlacement } from './KnowledgeProjectNarrowing';

/** §6: depth ≤ 2. */
export const KNOWLEDGE_NEIGHBOURHOOD_MAX_DEPTH = 2;
/** The source's page: at most 24 neighbours, so the start note plus the page stay within its 25-ref release audit. */
export const KNOWLEDGE_NEIGHBOURHOOD_PAGE_NODES = 24;
/** A note version carries at most 200 links (RelayBrain 0017). */
export const KNOWLEDGE_NEIGHBOURHOOD_MAX_REFERENCES = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A native store note ref (RelayBrain 0017). */
export const NATIVE_NOTE_REF = /^note\/[0-9a-f]{32}$/;
/** A native store document ref (RelayBrain 0022/0029). */
export const NATIVE_DOC_REF = /^doc\/[0-9a-f]{32}$/;
/** Either native store record ref (note or document) in the same native deployment. */
export const NATIVE_RECORD_REF = /^(?:note|doc)\/[0-9a-f]{32}$/;

export type KnowledgeNeighbourhoodRefusal =
  // the caller's own input
  | 'handle_malformed' | 'handle_tampered' | 'handle_key_retired' | 'handle_key_unknown'
  | 'handle_version_unsupported' | 'invalid_depth' | 'invalid_cursor'
  // the caller's own walk has read the page cap (slice N1): alike for every note and caller
  | 'cursor_limit'
  // estate state, concealed as one; the source's declared surface, its state and its answer
  | KnowledgeNotesRelayRefusal;

export interface KnowledgeNeighbourhoodNote {
  handle: string;
  /** Stable note id design v2 (slice N1): the same for one reader and one note; absent when the request has no principal. */
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
}
export interface KnowledgeNeighbourhoodNode extends KnowledgeNeighbourhoodNote {
  depth: number;
  linked: boolean;
  backlinked: boolean;
}
export interface KnowledgeNeighbourhoodReference {
  kind: 'report' | 'task';
  id: string;
  revision: string;
  title?: string;
  status?: string;
  subtaskCount?: number;
  completedSubtaskCount?: number;
}
export interface KnowledgeNeighbourhoodPage {
  protocol_version: 2;
  status: 'neighbourhood';
  sourceId: string;
  start: KnowledgeNeighbourhoodNote & { references: KnowledgeNeighbourhoodReference[] };
  nodes: KnowledgeNeighbourhoodNode[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}
export type KnowledgeNeighbourhoodResult =
  | ({ ok: true } & KnowledgeNeighbourhoodPage)
  | { ok: false; refused: KnowledgeNeighbourhoodRefusal };

export interface KnowledgeNeighbourhoodInput {
  handle: unknown;
  depth?: unknown;
  after?: unknown;
  auditRef?: string;
}

const refuse = (refused: KnowledgeNeighbourhoodRefusal): KnowledgeNeighbourhoodResult => ({ ok: false, refused });
export const KNOWLEDGE_HANDLE_REFUSALS: ReadonlySet<string> = new Set([
  'handle_malformed', 'handle_tampered', 'handle_key_retired', 'handle_key_unknown', 'handle_version_unsupported',
]);

/** The neighbourhood URL of a source (KnowledgeNotesRelay.knowledgeNotesUrl). */
export function knowledgeNeighbourhoodUrl(endpoint: string): string | null {
  return knowledgeNotesUrl(endpoint, 'neighbourhood');
}

/** Whether a ref is of the start note's family: native records (note/<32hex> or doc/<32hex>) with native, the source's other §7.2 refs with theirs. */
export function sameNoteFamily(start: string, ref: unknown): ref is string {
  if (typeof ref !== 'string') return false;
  return NATIVE_RECORD_REF.test(start) ? NATIVE_RECORD_REF.test(ref) : validRef(ref) && !NATIVE_RECORD_REF.test(ref);
}

/** The caller's depth: absent = 1; else exactly '1'/'2' (query) or 1/2. */
function parseDepth(value: unknown): number | null {
  if (value === undefined) return 1;
  const text = typeof value === 'number' ? String(value) : value;
  if (text !== '1' && text !== '2') return null;
  return Number(text);
}

async function inner(
  req: AuthRequest,
  input: KnowledgeNeighbourhoodInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNeighbourhoodResult> {
  // ── 1. UNSEAL the start handle, the depth and the cursor (the caller's own input) ──
  let payload: KnowledgeHandlePayload;
  try {
    payload = unsealKnowledgeHandle(input.handle);
  } catch (e) {
    if (e instanceof KnowledgeHandleError && KNOWLEDGE_HANDLE_REFUSALS.has(e.code)) return refuse(e.code as KnowledgeNeighbourhoodRefusal);
    throw e;
  }
  // A note lives only in a v2 dynamic-opaque source: a v1 handle addresses no note.
  if (payload.v !== 2 || !payload.f) return refuse('handle_version_unsupported');
  const native = NATIVE_NOTE_REF.test(payload.r);
  const depth = parseDepth(input.depth);
  if (depth === null) return refuse('invalid_depth');
  let after: string | undefined;
  let cursor: KnowledgeHandlePayload | undefined;
  if (input.after !== undefined) {
    let unsealed: KnowledgeHandlePayload;
    try { unsealed = unsealKnowledgeHandle(input.after, 'neighbourhood'); } catch { return refuse('invalid_cursor'); }
    // Bound to the start handle: a cursor of another note, source, version or filter continues nothing.
    if ((['s', 'dv', 'c', 'r', 'fh'] as const).some((k) => unsealed[k] !== payload[k])) return refuse('invalid_cursor');
    cursor = unsealed;
    after = unsealed.a as string;
    // A native cursor is the native store's (depth, ref); a vault cursor is opaque and only the source reads it.
    if (native && (!NEIGHBOURHOOD_CURSOR_PATTERN.test(after) || Number(after[0]) > depth)) return refuse('invalid_cursor');
    // The page cap (slice N1, Q4 D): the walk stops at a bound, before anything is dialled.
    if (knowledgeCursorPastCap(cursor)) return refuse('cursor_limit');
  }

  // ── 2-5. THE SOURCE, THE ARMS, THE PINNED MODE, THE DECLARED READ, THE DIAL (KnowledgeNotesRelay) ──
  const relayed = await relayKnowledgeNotesRead(req, {
    read: 'neighbourhood', payload, body: { depth, ...(after ? { after } : {}) }, ...(input.auditRef ? { auditRef: input.auditRef } : {}),
  }, options);
  if (!relayed.ok) return refuse(relayed.refused);
  const page = validateNeighbourhoodAnswer(relayed.answer, payload, depth, after, relayed.declaredCategories);
  // A source that hands back the very cursor it was given would loop the caller (slice N1, Q4 D): a protocol error.
  if (!page || (after !== undefined && page.after === after)) {
    await relayed.audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  // ── 5b. S0a (card 029705b4): THE PROJECT-COVERAGE ALLOW-LIST, after validation and before sealing ──
  // A start note outside a matched Project's compartment conceals the read; other nodes are dropped.
  if (!(await admitKnowledgeItem(relayed.narrowing, page.start.placement))) {
    await relayed.audit('not_authorized');
    return refuse('not_authorized');
  }
  const admittedNodes = await admitKnowledgeItems(relayed.narrowing, page.nodes, (node) => node.placement);

  // ── 6. REPORT AND TASK LINKS: kept only when the CALLER may read them, dropped with no marker ──
  const references: KnowledgeNeighbourhoodReference[] = [];
  for (const reference of page.references) {
    const object = await readBoardObject(req, `${reference.kind}:${reference.id}`, reference.kind === 'report' ? 'reports' : 'tasks');
    if (object) {
      references.push(
        reference.kind === 'task'
          ? {
              ...reference,
              ...(object.title !== undefined ? { title: object.title } : {}),
              ...(object.status !== undefined ? { status: object.status } : {}),
              ...(object.subtaskCount !== undefined ? { subtaskCount: object.subtaskCount } : {}),
              ...(object.completedSubtaskCount !== undefined ? { completedSubtaskCount: object.completedSubtaskCount } : {}),
            }
          : reference,
      );
    }
  }

  // ── 7. SEAL every note (with its id for this reader), and the cursor (with its page counter) ──
  await relayed.audit('ok');
  const reader = knowledgeNoteIdReader(req);
  return {
    ok: true,
    protocol_version: 2,
    status: 'neighbourhood',
    sourceId: payload.s,
    start: { ...sealSourceNote(payload, page.start, reader), references },
    nodes: admittedNodes.map((node) => ({ ...sealSourceNote(payload, node, reader), depth: node.depth, linked: node.linked, backlinked: node.backlinked })),
    truncated: page.truncated,
    ...(page.after ? {
      after: sealKnowledgeHandle({
        s: payload.s, dv: payload.dv, c: payload.c, r: payload.r, f: payload.f, domain: 'neighbourhood', a: page.after, p: knowledgeNextCursorPage(cursor),
      }),
    } : {}),
    retrieval: page.retrieval,
  };
}

export interface SourceNote {
  ref: string; title: string; contentKind: string; category: string; compartment: KnowledgeCompartment;
  /** S0a (card 029705b4): the source's `compartment.kind`/`.project`, for the allow-list only; never sealed or emitted. */
  placement?: KnowledgeCompartmentPlacement;
}
interface SourceNode extends SourceNote { depth: number; linked: boolean; backlinked: boolean }
interface SourcePage {
  start: SourceNote;
  references: KnowledgeNeighbourhoodReference[];
  nodes: SourceNode[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}

/**
 * A source note released to the caller: its ref sealed under the start handle's
 * source, version and filter, and (slice N1) its `noteId` for the reader beside
 * the handle; no reader (no principal on the request), no id.
 */
export function sealSourceNote(payload: KnowledgeHandlePayload, note: SourceNote, reader: string | null): KnowledgeNeighbourhoodNote {
  return {
    handle: sealKnowledgeHandle({ s: payload.s, dv: payload.dv, c: note.compartment.id, r: note.ref, f: payload.f }),
    ...knowledgeNoteIdField('noteId', reader, payload.s, note.ref),
    title: note.title,
    contentKind: note.contentKind,
    category: note.category,
    compartment: { id: note.compartment.id, ...(note.compartment.label !== undefined ? { label: note.compartment.label } : {}) },
  };
}

/**
 * One note of a source answer, FIELD-COMPLETE: exactly the note keys plus
 * `extra`, a ref of the start note's family, a kind and category the caller's
 * filter admits and the source declares, an opaque compartment. Else null.
 */
export function validateSourceNote(
  value: unknown,
  extra: readonly string[],
  startRef: string,
  filter: KnowledgeFilter,
  declaredCategories: readonly string[],
): SourceNote | null {
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (Object.keys(v).some((key) => !['ref', 'title', 'contentKind', 'category', 'compartment', ...extra].includes(key))) return null;
  const compartment = v.compartment as Record<string, unknown> | null;
  if (!sameNoteFamily(startRef, v.ref) || typeof v.title !== 'string' || Array.from(v.title).length > 512
    || typeof v.contentKind !== 'string' || !filter.kinds.includes(v.contentKind as never)
    || typeof v.category !== 'string' || !declaredCategories.includes(v.category)
    || (filter.categories !== undefined && !filter.categories.includes(v.category))
    || !compartment || typeof compartment !== 'object' || typeof compartment.id !== 'string' || !OPAQUE_COMPARTMENT_PATTERN.test(compartment.id)
    || Object.keys(compartment).some((key) => key !== 'id' && key !== 'label' && !KNOWLEDGE_COMPARTMENT_PLACEMENT_KEYS.includes(key))
    || (compartment.label !== undefined && (typeof compartment.label !== 'string' || compartment.label.length > 128))) return null;
  // S0a: the two optional placement keys; a malformed one is a protocol error like any malformed field.
  const placement = readCompartmentPlacement(compartment);
  if (placement === null) return null;
  return {
    ref: v.ref, title: v.title, contentKind: v.contentKind, category: v.category,
    compartment: { id: compartment.id, ...(compartment.label !== undefined ? { label: compartment.label as string } : {}) },
    ...(placement ? { placement } : {}),
  };
}

/**
 * FIELD-COMPLETE validation of the source's page, before anything is sealed.
 * A source that answers about another note, another compartment, a kind or
 * category the caller's filter excludes, more nodes than a page holds, a ref
 * of another family than the start note's, a native cursor that does not name
 * its own last node, a vault page that is truncated without a cursor, or an
 * extra field is a protocol error: nothing of it reaches the caller.
 */
export function validateNeighbourhoodAnswer(
  answer: Record<string, unknown>,
  payload: KnowledgeHandlePayload,
  depth: number,
  after: string | undefined,
  declaredCategories: readonly string[],
): SourcePage | null {
  const filter = payload.f;
  if (!filter) return null;
  const native = NATIVE_NOTE_REF.test(payload.r);
  const keys = ['protocol_version', 'status', 'start', 'nodes', 'truncated', 'retrieval', 'after'];
  if (Object.keys(answer).some((key) => !keys.includes(key))) return null;
  if (answer.protocol_version !== 2 || answer.status !== 'neighbourhood' || typeof answer.truncated !== 'boolean') return null;
  const retrieval = validateRetrieval(answer.retrieval);
  if (!retrieval) return null;
  const note = (value: unknown, extra: readonly string[]) => validateSourceNote(value, extra, payload.r, filter, declaredCategories);
  const start = note(answer.start, ['references']);
  if (!start || start.ref !== payload.r || start.compartment.id !== payload.c) return null;
  const rawReferences = (answer.start as Record<string, unknown>).references;
  if (!Array.isArray(rawReferences) || rawReferences.length > KNOWLEDGE_NEIGHBOURHOOD_MAX_REFERENCES) return null;
  const references: KnowledgeNeighbourhoodReference[] = [];
  const seenReferences = new Set<string>();
  for (const raw of rawReferences) {
    const r = raw as Record<string, unknown>;
    if (!r || typeof r !== 'object' || Object.keys(r).some((key) => !['kind', 'id', 'revision'].includes(key))) return null;
    if (typeof r.id !== 'string' || !UUID.test(r.id) || typeof r.revision !== 'string') return null;
    if (r.kind === 'report' ? !SHA256.test(r.revision) : r.kind === 'task' ? !UUID.test(r.revision) : true) return null;
    const key = `${r.kind}:${r.id}:${r.revision}`;
    if (seenReferences.has(key)) return null;
    seenReferences.add(key);
    references.push({ kind: r.kind as 'report' | 'task', id: r.id, revision: r.revision });
  }
  if (!Array.isArray(answer.nodes) || answer.nodes.length > KNOWLEDGE_NEIGHBOURHOOD_PAGE_NODES) return null;
  const nodes: SourceNode[] = [];
  const seen = new Set<string>([start.ref]);
  // Both stores order a page by (depth, ref). Only a native cursor is read: it continues strictly after its own node.
  let previous: [number, string] | null = native && after ? [Number(after[0]), after.slice(2)] : null;
  for (const raw of answer.nodes) {
    const base = note(raw, ['depth', 'linked', 'backlinked']);
    const v = raw as Record<string, unknown>;
    if (!base || seen.has(base.ref) || !Number.isInteger(v.depth) || (v.depth as number) < 1 || (v.depth as number) > depth
      || typeof v.linked !== 'boolean' || typeof v.backlinked !== 'boolean' || (!v.linked && !v.backlinked)) return null;
    const position: [number, string] = [v.depth as number, base.ref];
    if (previous && (position[0] < previous[0] || (position[0] === previous[0] && position[1] <= previous[1]))) return null;
    previous = position;
    seen.add(base.ref);
    nodes.push({ ...base, depth: v.depth as number, linked: v.linked, backlinked: v.backlinked });
  }
  if (answer.truncated) {
    if (typeof answer.after !== 'string') return null;
    if (native) {
      // The native store fills a truncated page and names its last node.
      const last = nodes[nodes.length - 1];
      if (!last || nodes.length !== KNOWLEDGE_NEIGHBOURHOOD_PAGE_NODES
        || !NEIGHBOURHOOD_CURSOR_PATTERN.test(answer.after) || answer.after !== `${last.depth}:${last.ref}`) return null;
    } else if (!SOURCE_CURSOR_PATTERN.test(answer.after)) {
      // A vault cursor names the last considered candidate (a refused confirm read drops a node), so it is opaque.
      return null;
    }
  } else if (answer.after !== undefined) return null;
  return { start, references, nodes, truncated: answer.truncated, ...(answer.truncated ? { after: answer.after as string } : {}), retrieval };
}

/** The REST and CLI shape: a v2 receipt, refusals presented as the get presents them. */
export async function executeKnowledgeNeighbourhood(
  req: AuthRequest, input: KnowledgeNeighbourhoodInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNeighbourhoodResult & { auditRef: string; code?: string }> {
  const auditRef = crypto.randomUUID();
  const outcome = await inner(req, { ...input, auditRef }, options);
  if (!outcome.ok) {
    return { ...outcome, auditRef, code: outcome.refused === 'not_authorized' || outcome.refused === 'source_refused' ? 'refused' : outcome.refused };
  }
  return { ...outcome, auditRef };
}
