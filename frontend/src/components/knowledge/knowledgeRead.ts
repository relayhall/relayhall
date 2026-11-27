/**
 * THE FULL-PAGE READER'S READ MODEL (card d1063d31, knowledge views design v5 §4, slice S1).
 *
 * The page lives at `/knowledge/read?s=<sourceId>&h=<sealed handle>` (owner
 * answer Q2 A: a core page). The link carries the note's CURRENT sealed handle
 * (Q11 A): an address, not authority. Every open re-reads through the governed
 * get route, `GET /knowledge-contents`, so the core checks the reader's access
 * again; the page-level refusal comes ONLY from that read.
 *
 * Byte windows are joined up to 2 MiB, then the reader may "Load the rest".
 * Windows are joined as BYTES and decoded once, so a character split across a
 * window boundary is never mangled.
 */
import { authenticatedFetch } from '../../utils/auth';
import {
  classifyKnowledgeFailure, noteKey, unreachableFailure,
  type KnowledgeCompartment, type KnowledgeContent, type KnowledgeFailure, type KnowledgeSource,
} from './knowledgeModel';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

/** How much of a note the page joins before it asks the reader to load the rest. */
export const READ_JOIN_LIMIT = 2 * 1024 * 1024;

/** The page's own path (inside the dashboard's router basename). */
export function knowledgeReadPath(sourceId: string, handle: string): string {
  return `/knowledge/read?${new URLSearchParams({ s: sourceId, h: handle }).toString()}`;
}

/**
 * The page's one refusal: one sentence that names no cause and no code, because
 * the core gives the same answer for "no access", "no such item" and a source
 * that refused.
 */
export const PAGE_REFUSED_TEXT = 'Not available to you, or no longer exists.';
/** Q11 A: after the handle key is retired the link cannot be opened; the note can be found again. */
export const KEY_RETIRED_TEXT = 'This link was made with an older key; search for the note again.';

export type ReadPageFailure =
  | { kind: 'refused'; text: string; auditRef?: string }
  | { kind: 'keyRetired'; text: string }
  | { kind: 'other'; failure: KnowledgeFailure };

/** A failed get, as the page shows it. */
export function readPageFailure(status: number, body: unknown): ReadPageFailure {
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const code = typeof record.code === 'string' ? record.code : typeof record.refused === 'string' ? record.refused : undefined;
  if (code === 'handle_key_retired') return { kind: 'keyRetired', text: KEY_RETIRED_TEXT };
  const failure = classifyKnowledgeFailure(status, body, 'read');
  if (failure.kind === 'access') return { kind: 'refused', text: PAGE_REFUSED_TEXT, ...(failure.auditRef ? { auditRef: failure.auditRef } : {}) };
  return { kind: 'other', failure };
}

function windowBytes(content: KnowledgeContent): Uint8Array {
  if (content.content !== undefined) return new TextEncoder().encode(content.content);
  if (content.content_base64 === undefined) return new Uint8Array();
  return Uint8Array.from(atob(content.content_base64), (c) => c.charCodeAt(0));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

/**
 * Read windows from `continuation` (or the start) until the note ends or
 * `limit` more bytes are joined.
 */
export async function readKnowledgeWindows(input: {
  handle: string;
  continuation?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<{ ok: true; first: KnowledgeContent; bytes: Uint8Array; continuation?: string; partial: boolean } | { ok: false; failure: ReadPageFailure }> {
  const limit = input.limit ?? READ_JOIN_LIMIT;
  const parts: Uint8Array[] = [];
  let total = 0;
  let first: KnowledgeContent | null = null;
  let continuation = input.continuation;
  let partial = false;
  do {
    const query = new URLSearchParams({ handle: input.handle, ...(continuation ? { continuation } : {}) });
    let response: Response;
    try {
      response = await authenticatedFetch(`${API}/knowledge-contents?${query.toString()}`, { signal: input.signal });
    } catch (caught) {
      if (input.signal?.aborted) throw caught;
      return { ok: false, failure: { kind: 'other', failure: unreachableFailure() } };
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== 'object') return { ok: false, failure: { kind: 'other', failure: unreachableFailure() } };
    if (!response.ok) return { ok: false, failure: readPageFailure(response.status, body) };
    const content = body as KnowledgeContent;
    first ??= content;
    if (content.retrieval?.status === 'partial') partial = true;
    const bytes = windowBytes(content);
    parts.push(bytes);
    total += bytes.length;
    continuation = content.continuation;
    if (bytes.length === 0) break;
  } while (continuation && total < limit);
  return { ok: true, first: first as KnowledgeContent, bytes: concat(parts), ...(continuation ? { continuation } : {}), partial };
}

/** UTF-8 text of the joined bytes, or null when they are not text. */
export function decodeJoined(bytes: Uint8Array, complete: boolean): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: complete }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Capability-aware links panel (design §4, B6): a links read is made ONLY for
 * a source that declares the capability, the neighbourhood or (S2) the
 * outgoing links read.
 */
export function sourceDeclaresLinks(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.neighbourhood === true || source?.notes?.links === true;
}

/** S2: the source declares the outgoing links read (`GET /knowledge-contents/links`). */
export function sourceDeclaresOutgoingLinks(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.links === true;
}

/** D-3: the source declares the neighbourhood read (backlinks, references). */
export function sourceDeclaresNeighbourhood(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.neighbourhood === true;
}

/**
 * Design v5 §2.2 (B8) and amendment v6 item d: a map of content opened by a
 * reader who cannot read every area. The get refuses it; the links read
 * answers the entries this reader can read, and the page lists their titles
 * under this label and nothing else of the note.
 */
export const MOC_PLAIN_LIST_TITLE = 'Map of content (the entries you can read)';

/** One outgoing link, as `GET /knowledge-contents/links` releases it (design v5 §2.3, v6 item f). */
export interface NoteLinkEntry {
  handle: string;
  /** Stable note id (slice N1): the same for one reader and one note; never sent back to the core. */
  noteId?: string;
  /** The link as written in the note, where the source releases it: the reader matches body links on it exactly. */
  raw?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
}

export interface NoteLinksView {
  sourceId: string;
  start: { handle: string; noteId?: string; title: string; contentKind: string; category: string; compartment: KnowledgeCompartment };
  links: NoteLinkEntry[];
  truncated: boolean;
  after?: string;
  partial: boolean;
}

/** One page of a note's outgoing links, in body order, at most 24 (S2). */
export async function loadNoteLinks(input: {
  handle: string;
  after?: string;
  signal?: AbortSignal;
}): Promise<{ ok: true; page: NoteLinksView } | { ok: false; failure: KnowledgeFailure }> {
  const query = new URLSearchParams({ handle: input.handle, ...(input.after ? { after: input.after } : {}) });
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-contents/links?${query.toString()}`, { signal: input.signal });
  } catch {
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') return { ok: false, failure: unreachableFailure() };
  if (!response.ok) return { ok: false, failure: classifyKnowledgeFailure(response.status, body, 'read') };
  const record = body as Record<string, unknown>;
  const start = record.start as NoteLinksView['start'] | undefined;
  if (!start || typeof start.handle !== 'string' || !Array.isArray(record.links)) return { ok: false, failure: unreachableFailure() };
  const retrieval = record.retrieval as { status?: unknown } | undefined;
  return {
    ok: true,
    page: {
      sourceId: String(record.sourceId ?? ''),
      start,
      links: (record.links as NoteLinkEntry[]).filter((entry) => entry && typeof entry.handle === 'string' && typeof entry.title === 'string'),
      truncated: record.truncated === true,
      ...(record.truncated === true && typeof record.after === 'string' ? { after: record.after } : {}),
      partial: retrieval?.status === 'partial',
    },
  };
}

/** The next links page after the current ones (no note twice, by `noteId` else handle; `after` is the newest page's). */
export function appendLinksPage(current: NoteLinksView, next: NoteLinksView): NoteLinksView {
  const seen = new Set(current.links.map(noteKey));
  return {
    ...current,
    links: [...current.links, ...next.links.filter((entry) => !seen.has(noteKey(entry)))],
    truncated: next.truncated,
    ...(next.after ? { after: next.after } : { after: undefined }),
    partial: current.partial || next.partial,
  };
}

/**
 * Backlinks and graph design v1 §3.6 (slice G4): the source declares the
 * backlinks read (`GET /knowledge-contents/backlinks`). Only then does the
 * reader show its backlinks panel and make that read.
 */
export function sourceDeclaresBacklinks(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.backlinks === true;
}

/** One note that links here, as the backlinks read releases it: no `raw`, no body text, no count. */
export interface NoteBacklinkEntry {
  handle: string;
  /** Stable note id (slice N1): the same for one reader and one note; never sent back to the core. */
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
}

/** The backlinks read so far: the pages already read, and the sealed cursor of the next one. No total (owner answer Q4 A). */
export interface NoteBacklinksView {
  sourceId: string;
  backlinks: NoteBacklinkEntry[];
  truncated: boolean;
  after?: string;
  partial: boolean;
}

const isBacklink = (value: unknown): value is NoteBacklinkEntry => {
  const entry = value as NoteBacklinkEntry | null;
  return !!entry && typeof entry === 'object' && typeof entry.handle === 'string' && typeof entry.title === 'string'
    && typeof entry.category === 'string';
};

/** One page of the notes that link to a note, at most 24, in the source's order (G4). */
export async function loadNoteBacklinks(input: {
  handle: string;
  after?: string;
  signal?: AbortSignal;
}): Promise<{ ok: true; page: NoteBacklinksView } | { ok: false; failure: KnowledgeFailure; code?: string }> {
  const params = new URLSearchParams({ handle: input.handle });
  if (input.after) params.set('after', input.after);
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-contents/backlinks?${params.toString()}`, { signal: input.signal });
  } catch {
    return { ok: false, failure: unreachableFailure() };
  }
  const answer = await response.json().catch(() => null);
  if (!answer || typeof answer !== 'object') return { ok: false, failure: unreachableFailure() };
  const fields = answer as Record<string, unknown>;
  if (!response.ok) {
    // The refusal's own code goes with it, so a state such as not_available_yet is recognised by its code.
    const code = typeof fields.code === 'string' ? fields.code : typeof fields.refused === 'string' ? fields.refused : undefined;
    return { ok: false, failure: classifyKnowledgeFailure(response.status, answer, 'read'), ...(code !== undefined ? { code } : {}) };
  }
  if (!Array.isArray(fields.backlinks)) return { ok: false, failure: unreachableFailure() };
  const retrieval = fields.retrieval as { status?: unknown } | undefined;
  const more = fields.truncated === true;
  return {
    ok: true,
    page: {
      sourceId: String(fields.sourceId ?? ''),
      backlinks: fields.backlinks.filter(isBacklink),
      truncated: more,
      ...(more && typeof fields.after === 'string' ? { after: fields.after } : {}),
      partial: retrieval?.status === 'partial',
    },
  };
}

/** The pages read so far plus the next one (no note twice, by `noteId` else handle; the cursor is the newest page's). */
export function appendBacklinksPage(shown: NoteBacklinksView, next: NoteBacklinksView): NoteBacklinksView {
  const held = new Set(shown.backlinks.map(noteKey));
  return {
    ...shown,
    backlinks: [...shown.backlinks, ...next.backlinks.filter((entry) => !held.has(noteKey(entry)))],
    truncated: next.truncated,
    after: next.after,
    partial: shown.partial || next.partial,
  };
}

/**
 * The reader's own link for a released target: the dashboard path of its page
 * (inside the router's basename), so the rewritten link opens in a new tab too.
 */
export function knowledgeReadHref(sourceId: string, handle: string): string {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
  return `${base}${knowledgeReadPath(sourceId, handle).slice(1)}`;
}

/**
 * The body links a page of entries opens: the link as written (`raw`) → the
 * target's reader href. The source releases one spelling per target; the
 * reader matches a body link on that exact text only and resolves nothing.
 */
export function wikilinkTargets(sourceId: string, entries: readonly NoteLinkEntry[]): Map<string, string> {
  const targets = new Map<string, string>();
  for (const entry of entries) {
    if (typeof entry.raw === 'string' && !targets.has(entry.raw)) targets.set(entry.raw, knowledgeReadHref(sourceId, entry.handle));
  }
  return targets;
}

/** The hops behind the page (S2): the last ten, kept in the history entry's state. */
export interface ReadTrailStep { title: string; path: string }
export const READ_TRAIL_LIMIT = 10;

/** The trail a hop from `current` carries: the steps so far plus the page being left, the last ten. */
export function nextTrail(trail: readonly ReadTrailStep[], current: ReadTrailStep): ReadTrailStep[] {
  return [...trail, current].slice(-READ_TRAIL_LIMIT);
}

/**
 * KV-8: the Knowledge view a note was opened from (pathname and search, e.g. `/knowledge?tab=notes`), carried in
 * the history entry's state with every hop so the back arrow returns there. Only the Knowledge page itself counts:
 * a same-origin relative path, exactly `/knowledge` with an optional query, no fragment, no backslash, no control
 * character or space, at most READ_ORIGIN_MAX_CHARS long. Anything else (an absolute or protocol-relative URL,
 * another page) is ignored and the arrow goes to `/knowledge`.
 */
export const READ_ORIGIN_MAX_CHARS = 2048;
// eslint-disable-next-line no-control-regex
const KNOWLEDGE_VIEW_PATH = /^\/knowledge(?:\?[^#\\\u0000- \u007f]*)?$/;
export function isKnowledgeViewPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= READ_ORIGIN_MAX_CHARS && KNOWLEDGE_VIEW_PATH.test(value);
}

/** The origin a history entry's state carries, when it is a Knowledge view; otherwise null. */
export function originFromState(state: unknown): string | null {
  const origin = state && typeof state === 'object' ? (state as { knReadOrigin?: unknown }).knReadOrigin : undefined;
  return isKnowledgeViewPath(origin) ? origin : null;
}

/** The state part that carries an origin along (nothing when there is none). */
export function originState(origin: string | null | undefined): { knReadOrigin?: string } {
  return isKnowledgeViewPath(origin) ? { knReadOrigin: origin } : {};
}

/** A trail read back from a history entry's state: only well-formed steps on the reader's own path. */
export function trailFromState(state: unknown): ReadTrailStep[] {
  const trail = state && typeof state === 'object' ? (state as { knReadTrail?: unknown }).knReadTrail : undefined;
  if (!Array.isArray(trail)) return [];
  return trail.filter((step): step is ReadTrailStep => !!step && typeof step === 'object'
    && typeof (step as ReadTrailStep).title === 'string' && typeof (step as ReadTrailStep).path === 'string'
    && (step as ReadTrailStep).path.startsWith('/knowledge/read?')).slice(-READ_TRAIL_LIMIT);
}
