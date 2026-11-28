/**
 * NOTES AND MAP-OF-CONTENT BROWSE: the read model (knowledge views design v5
 * §12, slice S4, as amended by v6 items a, d, e and g).
 *
 * Browse lists the notes of a source that declares the note list read
 * (`knowledgeSource.notes.list`), through `GET /knowledge-notes`: one page of
 * at most 24 notes the source releases to this reader, sorted by title or by
 * path (never "updated": the link index carries no dates, v6 item e). The page
 * shows the source's answer and nothing else: it never lists, sorts, counts or
 * resolves a note itself, and every string from the source is shown as text.
 * A note opens in the full-page reader, so a map of content the reader cannot
 * read every area of opens as "Map of content (the entries you can read)"
 * there (v6 item d). Clusters are not Browse's (v6 item g).
 */
import { authenticatedFetch } from '../../utils/auth';
import {
  classifyKnowledgeFailure, noteKey, unreachableFailure,
  type KnowledgeCompartment, type KnowledgeFailure, type KnowledgeSource,
} from './knowledgeModel';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * The automatic next-page reads one Browse list may make (the reader's rule from
 * link browsing, KV-6): at most once per cursor, never after a failure or a
 * looping cursor, and never more than this many. Eight pages are 192 notes;
 * past them "More notes" reads on, one click per page.
 */
export const BROWSE_AUTO_PAGE_CEILING = 8;

/** What Browse lists: maps of content (MOCs first), topic hubs, or every note. The vault's front-matter `type`. */
export type BrowseShow = 'moc' | 'hub' | 'all';
export const BROWSE_SHOW_OPTIONS: ReadonlyArray<{ value: BrowseShow; label: string }> = [
  { value: 'moc', label: 'Maps of content' },
  { value: 'hub', label: 'Topic hubs' },
  { value: 'all', label: 'All notes' },
];
/** The two orders the list read takes (v6 item e). */
export type BrowseOrder = 'title' | 'path';
export const BROWSE_ORDER_OPTIONS: ReadonlyArray<{ value: BrowseOrder; label: string }> = [
  { value: 'title', label: 'Title' },
  { value: 'path', label: 'Path' },
];

export const BROWSE_EMPTY_TEXT: Record<BrowseShow, string> = {
  moc: 'No maps of content you can read here.',
  hub: 'No topic hubs you can read here.',
  all: 'No notes you can read here.',
};
export const BROWSE_PARTIAL_TEXT = 'Some notes could not be confirmed just now; they are left out.';
/** A next page that failed: the pages already read stay; the button tries again. */
export const BROWSE_MORE_FAILED_TEXT = 'Could not read more notes just now.';
/** The source gave a cursor this list had already read: the walk stops instead of looping. */
export const BROWSE_STALLED_TEXT = 'Could not read more notes.';

/** S4: the source declares the note list read (`GET /knowledge-notes`). */
export function sourceDeclaresList(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.list === true;
}

/** The sources Browse lists: those that declare the list read. */
export function browseSourcesOf(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  return sources.filter((source) => sourceDeclaresList(source));
}

/**
 * The areas a reader may narrow to: the categories the source declares, minus
 * the archive it declares (owner ruling E869: the note list refuses an archive
 * category; the archive takes the search's opt-in). "All areas" asks the
 * source's default scope; naming an area asks exactly that one.
 */
export function browseAreas(source: KnowledgeSource | undefined): string[] {
  const archive = new Set(source?.archiveCategories ?? []);
  return (source?.categories ?? []).filter((category) => !archive.has(category));
}

/** One note, as `GET /knowledge-notes` releases it. */
export interface BrowseNote {
  handle: string;
  /** Stable note id (slice N1): the same for one reader and one note; never sent back to the core. */
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
  snippet?: string;
}

export interface BrowsePage {
  sourceId: string;
  notes: BrowseNote[];
  truncated: boolean;
  after?: string;
  partial: boolean;
}

const isNote = (value: unknown): value is BrowseNote => {
  const note = value as BrowseNote | null;
  return !!note && typeof note === 'object' && typeof note.handle === 'string' && typeof note.title === 'string'
    && typeof note.category === 'string' && (note.snippet === undefined || typeof note.snippet === 'string');
};

/** One page of a source's note list, at most 24 (S4). */
export async function loadNoteList(input: {
  sourceId: string;
  show: BrowseShow;
  area?: string;
  order: BrowseOrder;
  after?: string;
  signal?: AbortSignal;
}): Promise<{ ok: true; page: BrowsePage } | { ok: false; failure: KnowledgeFailure }> {
  const query = new URLSearchParams({
    sourceId: input.sourceId,
    ...(input.area ? { category: input.area } : {}),
    ...(input.show !== 'all' ? { type: input.show } : {}),
    order: input.order,
    ...(input.after ? { after: input.after } : {}),
  });
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-notes?${query.toString()}`, { signal: input.signal });
  } catch {
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') return { ok: false, failure: unreachableFailure() };
  if (!response.ok) return { ok: false, failure: classifyKnowledgeFailure(response.status, body, 'read') };
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.notes)) return { ok: false, failure: unreachableFailure() };
  const retrieval = record.retrieval as { status?: unknown } | undefined;
  return {
    ok: true,
    page: {
      sourceId: String(record.sourceId ?? ''),
      notes: record.notes.filter(isNote),
      truncated: record.truncated === true,
      ...(record.truncated === true && typeof record.after === 'string' ? { after: record.after } : {}),
      partial: retrieval?.status === 'partial',
    },
  };
}

/** The next page after the pages read so far (no note twice, by `noteId` else handle; `after` is the newest page's). */
export function appendBrowsePage(current: BrowsePage, next: BrowsePage): BrowsePage {
  const seen = new Set(current.notes.map(noteKey));
  return {
    ...current,
    notes: [...current.notes, ...next.notes.filter((note) => !seen.has(noteKey(note)))],
    truncated: next.truncated,
    ...(next.after ? { after: next.after } : { after: undefined }),
    partial: current.partial || next.partial,
  };
}
