/**
 * THE NOTES TAB'S READ MODEL (card 6f1e7d16, F14 line 4, slice D-5; notes
 * design v1.2 §§2.3, 3, 5, 6 ratified as E498; F14 design §3.6 ratified as E497).
 *
 * Two governed reads, both through the core:
 *
 *   POST /knowledge-queries                discovers MOCs and notes by their
 *                                          `relaybrain:note-<type>` category
 *                                          under the caller's read scope
 *   GET /knowledge-contents/neighbourhood  walks a note's outbound links and
 *                                          backlinks to depth 1 or 2, at most
 *                                          24 neighbours per page, plus the
 *                                          start note's readable Report and
 *                                          Task references with cited revisions
 *
 * Note bodies carry opaque `rb:link/<32 hex>` tokens; link targets are
 * revealed only through the neighbourhood read as sealed handles minted after
 * authorization. Unreadable or absent notes, Reports and Tasks are never
 * counted or marked, and access refusals use the shared concealed failure
 * classification of `knowledgeModel.ts`.
 */
import { authenticatedFetch } from '../../utils/auth';
import {
  classifyKnowledgeFailure, compartmentText, noteKey, unreachableFailure,
  type KnowledgeAnswer, type KnowledgeCompartment, type KnowledgeFailure,
  type KnowledgeGroup, type KnowledgeSource,
} from './knowledgeModel';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type NoteTypeFilter = 'moc' | 'session' | 'decision' | 'architecture' | 'howto' | 'note' | 'all';

export interface NoteTypeOption {
  value: NoteTypeFilter;
  label: string;
  badge: string;
  category?: string;
}

export const NOTE_TYPE_OPTIONS: readonly NoteTypeOption[] = [
  { value: 'moc', label: 'Maps of content (MOC)', badge: 'MOC', category: 'relaybrain:note-moc' },
  { value: 'session', label: 'Session notes', badge: 'Session', category: 'relaybrain:note-session' },
  { value: 'decision', label: 'Decision notes', badge: 'Decision', category: 'relaybrain:note-decision' },
  { value: 'architecture', label: 'Architecture notes', badge: 'Architecture', category: 'relaybrain:note-architecture' },
  { value: 'howto', label: 'How-to notes', badge: 'How-to', category: 'relaybrain:note-howto' },
  { value: 'note', label: 'General notes', badge: 'Note', category: 'relaybrain:note-note' },
  { value: 'all', label: 'All note types', badge: 'All note types' },
];

export const STANDARD_NOTE_CATEGORIES: readonly string[] = [
  'relaybrain:note-architecture',
  'relaybrain:note-decision',
  'relaybrain:note-howto',
  'relaybrain:note-moc',
  'relaybrain:note-note',
  'relaybrain:note-session',
];

/** Sources in the viewer's queryable set that declare bounded note neighbourhood support (§6 N9, F14 §3.6). */
export function noteSourcesOf(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  return sources.filter((source) => source.notes?.neighbourhood === true);
}

/** Human-readable badge for a `relaybrain:note-<type>` category. */
export function noteTypeBadge(category: string | undefined): string {
  if (!category) return 'Note';
  const match = NOTE_TYPE_OPTIONS.find((option) => option.category === category);
  if (match) return match.badge;
  if (category.startsWith('relaybrain:note-')) {
    const suffix = category.slice('relaybrain:note-'.length);
    return suffix ? suffix : 'Note';
  }
  return category;
}

/** Stable identifier of a compartment for display-only narrowing (F14 §3.5 C6). */
export function compartmentIdOf(compartment: KnowledgeCompartment | undefined): string {
  if (compartment === undefined) return '';
  return typeof compartment === 'string' ? compartment : compartment.id;
}

/** The v2 `categories` selector for a note-type filter across the selected note-capable sources. */
export function noteCategoriesFor(sources: readonly KnowledgeSource[], filter: NoteTypeFilter): string[] {
  if (filter !== 'all') {
    return [`relaybrain:note-${filter}`];
  }
  const declared = new Set<string>();
  for (const source of sources) {
    for (const category of source.categories ?? []) {
      if (category.startsWith('relaybrain:note-')) declared.add(category);
    }
  }
  return declared.size > 0 ? [...declared].sort() : [...STANDARD_NOTE_CATEGORIES];
}

export interface NeighbourhoodNote {
  handle: string;
  /** Stable note id (slice N1): the same for one reader and one note; never sent back to the core. */
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
}

export interface NeighbourhoodNode extends NeighbourhoodNote {
  depth: number;
  linked: boolean;
  backlinked: boolean;
}

export interface NeighbourhoodReference {
  kind: 'report' | 'task';
  id: string;
  revision: string;
}

export interface NoteNeighbourhoodView {
  sourceId: string;
  start: NeighbourhoodNote & { references: NeighbourhoodReference[] };
  nodes: NeighbourhoodNode[];
  truncated: boolean;
  after?: string;
  retrieval?: { status: string; reasons: string[] };
  auditRef?: string;
}

export interface CompartmentOption {
  id: string;
  text: string;
}

/** Distinct compartments present in the current MOC/note results and open neighbourhood. */
export function collectNoteCompartments(
  groups: readonly KnowledgeGroup[],
  neighbourhood: NoteNeighbourhoodView | null,
): CompartmentOption[] {
  const seen = new Map<string, string>();
  const record = (compartment: KnowledgeCompartment | undefined) => {
    const id = compartmentIdOf(compartment);
    if (!id || seen.has(id)) return;
    seen.set(id, compartmentText(compartment));
  };
  for (const group of groups) {
    for (const hit of group.results) record(hit.compartment);
  }
  if (neighbourhood) {
    record(neighbourhood.start.compartment);
    for (const node of neighbourhood.nodes) record(node.compartment);
  }
  return Array.from(seen.entries(), ([id, text]) => ({ id, text }));
}

/** Display-only compartment narrowing over results already returned by the core (F14 §3.5 C6, subtask 2084667). */
export function filterByCompartment<T extends { compartment: KnowledgeCompartment }>(
  items: readonly T[],
  compartmentId: string,
): T[] {
  if (!compartmentId || compartmentId === 'all') return [...items];
  return items.filter((item) => compartmentIdOf(item.compartment) === compartmentId);
}

/** Split neighbourhood nodes into outbound links (`linked`) and backlinks (`backlinked`), keeping `(depth, ref)` order. */
export function splitNeighbourhoodNodes(
  nodes: readonly NeighbourhoodNode[],
  compartmentId: string,
): { outbound: NeighbourhoodNode[]; backlinks: NeighbourhoodNode[] } {
  const scoped = filterByCompartment(nodes, compartmentId);
  return {
    outbound: scoped.filter((node) => node.linked),
    backlinks: scoped.filter((node) => node.backlinked),
  };
}

/** Append a progressive-loading page of neighbours onto the current neighbourhood without duplicate notes (by `noteId`, else handle). */
export function appendNeighbourhoodPage(
  current: NoteNeighbourhoodView,
  next: NoteNeighbourhoodView,
): NoteNeighbourhoodView {
  const seen = new Set(current.nodes.map(noteKey));
  const merged = [...current.nodes];
  for (const node of next.nodes) {
    const key = noteKey(node);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(node);
    }
  }
  return {
    ...current,
    nodes: merged,
    truncated: next.truncated,
    after: next.truncated ? next.after : undefined,
    retrieval: next.retrieval ?? current.retrieval,
    auditRef: next.auditRef ?? current.auditRef,
  };
}

const SAFE_REFERENCE_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** True only when a reference id is a canonical UUID safe to interpolate into a board route. */
export function isSafeReferenceId(id: string): boolean {
  return typeof id === 'string' && SAFE_REFERENCE_ID_RE.test(id);
}

/** Board path for a cited Report or Task reference, or null when the id is not a valid UUID. */
export function referencePath(ref: NeighbourhoodReference): string | null {
  if (!isSafeReferenceId(ref.id)) return null;
  const encoded = encodeURIComponent(ref.id);
  return ref.kind === 'report' ? `/reports/${encoded}` : `/tasks/${encoded}`;
}

/** Canonical link target syntax (§3) showing the cited content hash or stream entry revision. */
export function referenceCitation(ref: NeighbourhoodReference): string {
  return ref.kind === 'report'
    ? `relayhall:report/${ref.id}@${ref.revision}`
    : `relayhall:task/${ref.id}@stream:${ref.revision}`;
}

/** Human-readable revision provenance description for a cited Report or Task. */
export function referenceProvenanceText(ref: NeighbourhoodReference): string {
  return ref.kind === 'report'
    ? `Report ${ref.id} · cited content hash ${ref.revision}`
    : `Task ${ref.id} · cited stream entry ${ref.revision}`;
}

/** Direction badge text for a neighbour node. */
export function directionLabel(node: Pick<NeighbourhoodNode, 'linked' | 'backlinked'>): string {
  if (node.linked && node.backlinked) return 'Outbound link and backlink';
  return node.linked ? 'Outbound link' : 'Backlink';
}

export async function queryNotes(input: {
  q: string;
  sources: readonly KnowledgeSource[];
  noteType: NoteTypeFilter;
  signal?: AbortSignal;
}): Promise<{ ok: true; answer: KnowledgeAnswer } | { ok: false; failure: KnowledgeFailure }> {
  const trimmed = input.q.trim() || (input.noteType === 'all' ? 'note' : input.noteType);
  const categories = noteCategoriesFor(input.sources, input.noteType);
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-queries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol_version: 2,
        q: trimmed,
        kinds: ['docs'],
        sources: input.sources.map((source) => source.id),
        categories,
        limitPerSource: 25,
      }),
      signal: input.signal,
    });
  } catch {
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return { ok: false, failure: unreachableFailure() };
  }
  if (!response.ok) {
    return { ok: false, failure: classifyKnowledgeFailure(response.status, body, 'search') };
  }
  return { ok: true, answer: body as KnowledgeAnswer };
}

export async function loadNoteNeighbourhood(input: {
  handle: string;
  depth: 1 | 2;
  after?: string;
  signal?: AbortSignal;
}): Promise<{ ok: true; page: NoteNeighbourhoodView } | { ok: false; failure: KnowledgeFailure }> {
  const query = new URLSearchParams({
    handle: input.handle,
    depth: String(input.depth),
    ...(input.after ? { after: input.after } : {}),
  });
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-contents/neighbourhood?${query.toString()}`, {
      signal: input.signal,
    });
  } catch {
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return { ok: false, failure: unreachableFailure() };
  }
  if (!response.ok) {
    return { ok: false, failure: classifyKnowledgeFailure(response.status, body, 'read') };
  }
  const record = body as Record<string, any>;
  return {
    ok: true,
    page: {
      sourceId: String(record.sourceId ?? ''),
      start: record.start,
      nodes: Array.isArray(record.nodes) ? record.nodes : [],
      truncated: Boolean(record.truncated),
      ...(typeof record.after === 'string' ? { after: record.after } : {}),
      ...(record.retrieval ? { retrieval: record.retrieval } : {}),
      ...(typeof record.auditRef === 'string' ? { auditRef: record.auditRef } : {}),
    },
  };
}
