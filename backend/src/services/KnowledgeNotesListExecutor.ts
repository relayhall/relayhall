// KnowledgeNotesListExecutor.ts — knowledge views design v5 §2.3, §11 and §12
// (slice S4, notes and map-of-content browse, as amended by v6 items a, d, e
// and KV-G6 overview cluster grouping).
//
// The core relay of a source's NOTE LIST read, `GET /knowledge-notes`: one page
// of at most 24 notes the source releases to this caller, sorted by title or
// by path (never "updated": the link index carries no dates, v6 item e), each
// as the source releases it — {ref, title, contentKind, category, compartment,
// snippet} — with the ref sealed as a handle. When `group` (`compartment` |
// `category` | `moc`) is requested, the source also answers up to 60 readable
// synthetic overview `clusters` (no handles, refs, noteIds or counts) and
// `truncatedClusters` without exceeding the 25-ref release audit cap.
//
// ── THE CORE NEVER LISTS A NOTE ITSELF ──
//
// Which notes and clusters are on a page, in which order, and whether there is
// more is the source's answer, made for this caller under its own assertion:
// the core relays it, validates every field, seals every note ref and the
// cursor, and adds nothing. It never reads, counts, sorts or resolves a note.
//
// ── THE ORDER IS THE GET'S, AND SO IS THE REFUSAL ──
//
// the caller's input (the source id, the narrowing, the group, the cursor) →
// KnowledgeNotesRelay (the source row, the full §5.2 arm set, the compartment
// mode of the source's CURRENT descriptor version, its `notes.list` flag, the
// filter and the cursor binding against that version, a fresh assertion, the
// dial). A source the caller cannot query and a source that does not exist are
// one answer, `refused`, and neither is dialled; a source that refuses the
// assertion is concealed the same way. A note or cluster the caller cannot read
// and one that does not exist are the source's one state: absent, with no
// marker and no count. Only the source's declared surface (`not_supported`),
// its state (`not_available_yet`: the list waits for the link index update) and
// its transport/protocol (`source_protocol_error`, `source_unavailable`,
// `source_timed_out`) are named.
//
// ── THE CURSOR ──
//
// The source's cursor names the last CONSIDERED candidate, so it is OPAQUE to
// the core: sealed in domain 'list' and bound to the source, the descriptor
// version, the filter, the narrowing (compartment, category, type, order, and
// group when present) and the caller. A cursor of another source, list, group,
// filter or caller, a handle, a links or neighbourhood cursor and a tampered
// one continue nothing, and are refused before anything is dialled.
//
// ── BOUNDS ──
//
// At most 24 notes per answer (the source's 25-ref release audit, design v5
// §2.2) and, when `group` is requested, at most 60 synthetic overview clusters
// (design v5 §11, KV-G6). A source answer with more, a repeated note or
// cluster, notes of two ref families, a note or cluster outside the caller's
// narrowing or filter, a cluster carrying a handle/ref/noteId/count or path
// stem, clusters when `group` was omitted, a cursor without `truncated` or any
// extra field is a protocol error, and nothing of it is sealed.
import crypto from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import {
  knowledgeFilterHash, normalizeKnowledgeFilter, scopedSourceCategories, validateRetrieval, CATEGORY_PATTERN,
  OPAQUE_COMPARTMENT_PATTERN, type KnowledgeCompartment, type KnowledgeFilter, type RetrievalStatus,
} from './KnowledgeV2';
import {
  sealKnowledgeHandle, unsealKnowledgeHandle, LIST_CURSOR_PATTERN, knowledgeCursorPastCap, knowledgeNextCursorPage, type KnowledgeHandlePayload,
} from './KnowledgeHandleSealer';
import { knowledgeNoteIdReader } from './KnowledgeNoteId';
import { relayKnowledgeNotesList, type KnowledgeNotesRelayRefusal } from './KnowledgeNotesRelay';
import { admitKnowledgeItems, narrowingAdmitsUnplacedRead } from './KnowledgeProjectNarrowing';
import { sealSourceNote, validateSourceNote, type SourceNote } from './KnowledgeNeighbourhoodExecutor';

/** One answer: at most 24 notes, the source's release audit bound with room for nothing else (design v5 §2.2). */
export const KNOWLEDGE_NOTES_LIST_PAGE = 24;
/** KV-G6 overview grouping: at most 60 synthetic clusters per answer (design v5 §11, E839 Q6 A). */
export const KNOWLEDGE_NOTES_CLUSTER_CAP = 60;
/** KV-G7b overview grouping: at most 240 cross-cluster edges per grouped answer. */
export const KNOWLEDGE_NOTES_CLUSTER_EDGES_CAP = 240;
/** Safe upper bound for reader-scoped cluster and orphan counts. */
export const KNOWLEDGE_NOTES_COUNT_MAX = 1_000_000;
/** Synthetic cluster identifier ceiling (`cluster:<kind>:<opaque>`). */
export const KNOWLEDGE_CLUSTER_ID_MAX = 200;
/** Source-authored cluster display label ceiling, in Unicode code points. */
export const KNOWLEDGE_CLUSTER_LABEL_MAX = 200;
/** A released snippet: at most 380 characters, as the source cuts it. */
export const KNOWLEDGE_NOTES_SNIPPET_MAX = 380;
/** The two orders (v6 item e): title or path, never "updated". The source's default is title. */
export const KNOWLEDGE_NOTES_LIST_ORDERS = ['title', 'path'] as const;
export type KnowledgeNotesListOrder = typeof KNOWLEDGE_NOTES_LIST_ORDERS[number];
/** KV-G6 overview cluster groupings (`GET /knowledge-notes?group=...`). */
export const KNOWLEDGE_NOTES_GROUPS = ['compartment', 'category', 'moc'] as const;
export type KnowledgeNotesGroup = typeof KNOWLEDGE_NOTES_GROUPS[number];
/** Task 72ed3810: server-side graph connectivity filter (`GET /knowledge-notes?connectivity=...`). */
export const KNOWLEDGE_NOTES_CONNECTIVITY = ['all', 'unlinked', 'linked'] as const;
export type KnowledgeNotesConnectivity = typeof KNOWLEDGE_NOTES_CONNECTIVITY[number];
/** E1528 (`56688033`) Stage 1 cluster sorting orders (`POST /knowledge/notes/list`). */
export const KNOWLEDGE_CLUSTER_ORDERS = ['count_desc', 'label_asc'] as const;
export type KnowledgeClusterOrder = typeof KNOWLEDGE_CLUSTER_ORDERS[number];
/** E1528 (`56688033`) Stage 1 compartment kind filters when `group=compartment`. */
export const KNOWLEDGE_CLUSTER_KINDS = ['all', 'shared', 'base', 'project', 'group', 'personal', 'repository'] as const;
export type KnowledgeClusterKind = typeof KNOWLEDGE_CLUSTER_KINDS[number];
export const KNOWLEDGE_CLUSTER_QUERY_MAX = 80;
/** A note type narrowing: the vault's front-matter `type` grammar (letters, digits, `_` and `-`), 1..64 characters. */
export const KNOWLEDGE_NOTE_TYPE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SOURCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** CHECK-v2 Note 3: `cluster:moc:<opaque>` uses an opaque lowercase hex digest (never a vault path or stem). */
const OPAQUE_MOC_CLUSTER_ID_PATTERN = /^[0-9a-f]{12,64}$/;
const LAST_UPDATED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const GRAPH_PREDICATE_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const NOTE_CREATED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/;
const REASON_BREAKDOWN_KEYS = ['standalone', 'unresolvedReferences', 'unavailableTargets', 'unlinkedImports'] as const;
const CLUSTER_KEYS = ['clusterId', 'kind', 'label', 'category', 'compartment', 'noteCount', 'documentCount', 'mocCount'] as const;
const CLUSTER_EXTRA_KEYS = ['compartmentKind', 'lastUpdatedAt'] as const;
const CLUSTER_EDGE_KEYS = ['from', 'to', 'weight'] as const;

export type KnowledgeNotesListRefusal =
  // the caller's own input
  | 'invalid_source_id' | 'invalid_compartment' | 'invalid_category' | 'invalid_type' | 'invalid_group' | 'invalid_connectivity' | 'invalid_order' | 'invalid_cursor'
  | 'invalid_cluster_order' | 'invalid_cluster_kind' | 'invalid_cluster_query' | 'invalid_clusters_only'
  // the caller's own walk has read the page cap (slice N1): alike for every source and caller
  | 'cursor_limit'
  // estate state, concealed as one; the source's declared surface, its state and its answer
  | KnowledgeNotesRelayRefusal;

export interface OverviewCluster {
  clusterId: string;
  kind: KnowledgeNotesGroup;
  label: string;
  category?: string | null;
  compartment?: string | null;
  noteCount?: number;
  documentCount?: number;
  mocCount?: number;
  compartmentKind?: Exclude<KnowledgeClusterKind, 'all'>;
  lastUpdatedAt?: string;
}

export interface OverviewClusterEdge {
  from: string;
  to: string;
  weight: number;
}

export interface KnowledgeUnlinkedReasonBreakdown {
  standalone?: number;
  unresolvedReferences?: number;
  unavailableTargets?: number;
  unlinkedImports?: number;
}

export interface KnowledgeNotesListEntry {
  handle: string;
  /** Stable note id design v2 (slice N1): the same for one reader and one note; absent when the request has no principal. */
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
  /** The source's own short excerpt; absent where the source sends none (a curator note's is empty for a non-full reader). */
  snippet?: string;
  /** Task 72ed3810: explicit split between notes and documents on connectivity-filtered lists. */
  recordKind?: 'note' | 'document';
  noteType?: string;
  createdAt?: string;
}
export interface KnowledgeNotesListPage {
  protocol_version: 2;
  status: 'list';
  sourceId: string;
  connectivity?: Exclude<KnowledgeNotesConnectivity, 'all'>;
  totalCount?: number;
  notesCount?: number;
  documentsCount?: number;
  graphPredicateVersion?: string;
  reasonBreakdown?: KnowledgeUnlinkedReasonBreakdown;
  clusters?: OverviewCluster[];
  truncatedClusters?: boolean;
  totalClusters?: number;
  clusterAfter?: string;
  orphanCount?: number;
  clusterEdges?: OverviewClusterEdge[];
  notes: KnowledgeNotesListEntry[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}
export type KnowledgeNotesListResult =
  | ({ ok: true } & KnowledgeNotesListPage)
  | { ok: false; refused: KnowledgeNotesListRefusal };

export interface KnowledgeNotesListInput {
  sourceId: unknown;
  compartment?: unknown;
  category?: unknown;
  type?: unknown;
  group?: unknown;
  connectivity?: unknown;
  order?: unknown;
  after?: unknown;
  clustersOnly?: unknown;
  clusterOrder?: unknown;
  clusterKind?: unknown;
  clusterQuery?: unknown;
  clusterAfter?: unknown;
  auditRef?: string;
}

const refuse = (refused: KnowledgeNotesListRefusal): KnowledgeNotesListResult => ({ ok: false, refused });
const optionalString = (value: unknown): string | undefined | null => (value === undefined ? undefined : typeof value === 'string' ? value : null);
const optionalClustersOnly = (value: unknown): boolean | undefined | null => {
  if (value === undefined) return undefined;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return null;
};

/**
 * The binding of a list cursor: the caller and the list's narrowing (including
 * `group` when present). When `group` is omitted, the 6-tuple is preserved so
 * existing ungrouped cursors stay byte-identical; a cursor minted with `group`
 * uses a 7-tuple and continues nothing under another `group` or ungrouped list.
 */
export function knowledgeNotesListBinding(input: {
  caller: string; compartment?: string; category?: string; type?: string; order: KnowledgeNotesListOrder;
  group?: KnowledgeNotesGroup; connectivity?: Exclude<KnowledgeNotesConnectivity, 'all'>;
}): string {
  const tuple = input.connectivity !== undefined
    ? [1, input.caller, input.compartment ?? null, input.category ?? null, input.type ?? null, input.order, input.group ?? null, input.connectivity]
    : input.group === undefined
      ? [1, input.caller, input.compartment ?? null, input.category ?? null, input.type ?? null, input.order]
      : [1, input.caller, input.compartment ?? null, input.category ?? null, input.type ?? null, input.order, input.group];
  const canonical = JSON.stringify(tuple);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** Distinct SHA-256 cursor binding for Stage 1 cluster-page `clusterAfter` cursors (`56688033`). */
export function knowledgeClusterListBinding(input: {
  caller: string; compartment?: string; category?: string; type?: string; group?: KnowledgeNotesGroup;
  connectivity?: Exclude<KnowledgeNotesConnectivity, 'all'>;
  clusterOrder?: KnowledgeClusterOrder; clusterKind?: KnowledgeClusterKind; clusterQuery?: string; clustersOnly?: boolean;
}): string {
  const base = [
    'clusters', 1, input.caller, input.compartment ?? null, input.category ?? null, input.type ?? null,
    input.group ?? null, input.clusterOrder ?? null, input.clusterKind ?? null, input.clusterQuery ?? null, Boolean(input.clustersOnly),
  ];
  const canonical = JSON.stringify(input.connectivity !== undefined ? [...base, input.connectivity] : base);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** The acting principal a cursor is bound to (the Account, Connector or Agent the request is authenticated as). */
function callerOf(req: AuthRequest): string {
  return req.principal?.id ?? req.userId ?? '';
}

/**
 * The filter a list asks with, from the source's CURRENT block: notes are
 * `docs`; the categories are the caller's one area (a category the source
 * declares now and does not declare as archive: the archive takes the
 * search's opt-in, owner ruling E869, and the list has none), or (none named)
 * the source's default scope, its declared categories minus the archive it
 * declares, as a search's default scope is (card 40e0e542). Called from the
 * relay's `prepare`, after the arm set, so neither refusal reaches a caller
 * who cannot query the source.
 */
export function knowledgeNotesListFilter(
  current: { categories?: string[]; archiveCategories?: string[] },
  category: string | undefined,
): KnowledgeFilter | 'invalid_category' | 'not_supported' {
  const declared = current.categories ?? [];
  const archive = current.archiveCategories ?? [];
  if (category !== undefined) {
    if (!declared.includes(category)) return 'invalid_category';
    if (archive.includes(category)) return 'invalid_category';
    return normalizeKnowledgeFilter(['docs'], [category]);
  }
  const scoped = scopedSourceCategories({ declared, archive, includeArchive: false });
  if (scoped !== undefined && scoped.length === 0) return 'not_supported';
  return normalizeKnowledgeFilter(['docs'], scoped);
}

async function inner(
  req: AuthRequest,
  input: KnowledgeNotesListInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNotesListResult> {
  // ── 1. THE CALLER'S OWN INPUT: the source, the narrowing, the group, the order, the cursor ──
  if (typeof input.sourceId !== 'string' || !SOURCE_ID_PATTERN.test(input.sourceId)) return refuse('invalid_source_id');
  const sourceId = input.sourceId.toLowerCase();
  const compartment = optionalString(input.compartment);
  if (compartment === null || (compartment !== undefined && !OPAQUE_COMPARTMENT_PATTERN.test(compartment))) return refuse('invalid_compartment');
  const category = optionalString(input.category);
  if (category === null || (category !== undefined && (category.length > 128 || !CATEGORY_PATTERN.test(category)))) return refuse('invalid_category');
  const type = optionalString(input.type);
  if (type === null || (type !== undefined && !KNOWLEDGE_NOTE_TYPE_PATTERN.test(type))) return refuse('invalid_type');
  const groupInput = optionalString(input.group);
  if (groupInput === null || (groupInput !== undefined && !(KNOWLEDGE_NOTES_GROUPS as readonly string[]).includes(groupInput))) return refuse('invalid_group');
  const group = groupInput as KnowledgeNotesGroup | undefined;
  const connectivityInput = optionalString(input.connectivity);
  if (
    connectivityInput === null
    || (connectivityInput !== undefined && !(KNOWLEDGE_NOTES_CONNECTIVITY as readonly string[]).includes(connectivityInput))
  ) {
    return refuse('invalid_connectivity');
  }
  const connectivityFilter = connectivityInput === 'unlinked' || connectivityInput === 'linked'
    ? connectivityInput
    : undefined;
  const orderInput = optionalString(input.order);
  if (orderInput === null || (orderInput !== undefined && !(KNOWLEDGE_NOTES_LIST_ORDERS as readonly string[]).includes(orderInput))) return refuse('invalid_order');
  const order = (orderInput ?? 'title') as KnowledgeNotesListOrder;
  const clustersOnly = optionalClustersOnly(input.clustersOnly);
  if (clustersOnly === null || (clustersOnly === true && group === undefined)) return refuse('invalid_clusters_only');
  const clusterOrderInput = optionalString(input.clusterOrder);
  if (clusterOrderInput === null || (clusterOrderInput !== undefined && !(KNOWLEDGE_CLUSTER_ORDERS as readonly string[]).includes(clusterOrderInput))) {
    return refuse('invalid_cluster_order');
  }
  const clusterOrder = clusterOrderInput as KnowledgeClusterOrder | undefined;
  const clusterKindInput = optionalString(input.clusterKind);
  if (clusterKindInput === null || (clusterKindInput !== undefined && (!(KNOWLEDGE_CLUSTER_KINDS as readonly string[]).includes(clusterKindInput) || group !== 'compartment'))) {
    return refuse('invalid_cluster_kind');
  }
  const clusterKind = clusterKindInput as KnowledgeClusterKind | undefined;
  const clusterQueryRaw = optionalString(input.clusterQuery);
  if (clusterQueryRaw === null) return refuse('invalid_cluster_query');
  let clusterQuery: string | undefined;
  if (clusterQueryRaw !== undefined) {
    const trimmed = clusterQueryRaw.trim();
    if (trimmed.length > 0) {
      if (Array.from(trimmed).length > KNOWLEDGE_CLUSTER_QUERY_MAX || /[\x00-\x1f\x7f]/.test(trimmed)) {
        return refuse('invalid_cluster_query');
      }
      clusterQuery = trimmed;
    }
  }
  const caller = callerOf(req);
  const binding = knowledgeNotesListBinding({
    caller, order,
    ...(compartment !== undefined ? { compartment } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(group !== undefined ? { group } : {}),
    ...(connectivityFilter !== undefined ? { connectivity: connectivityFilter } : {}),
  });
  const clusterBinding = knowledgeClusterListBinding({
    caller,
    ...(compartment !== undefined ? { compartment } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(group !== undefined ? { group } : {}),
    ...(connectivityFilter !== undefined ? { connectivity: connectivityFilter } : {}),
    ...(clusterOrder !== undefined ? { clusterOrder } : {}),
    ...(clusterKind !== undefined ? { clusterKind } : {}),
    ...(clusterQuery !== undefined ? { clusterQuery } : {}),
    ...(clustersOnly !== undefined ? { clustersOnly } : {}),
  });
  let cursor: KnowledgeHandlePayload | undefined;
  if (input.after !== undefined) {
    try { cursor = unsealKnowledgeHandle(input.after, 'list'); } catch { return refuse('invalid_cursor'); }
    // Bound to this source, this list and this caller: any other continues nothing, and nothing is dialled.
    if (cursor.s !== sourceId || cursor.b !== binding) return refuse('invalid_cursor');
    // The page cap (slice N1, Q4 D): the walk stops at a bound, before anything is dialled.
    if (knowledgeCursorPastCap(cursor)) return refuse('cursor_limit');
  }
  let clusterCursor: KnowledgeHandlePayload | undefined;
  if (input.clusterAfter !== undefined) {
    if (group === undefined) return refuse('invalid_cursor');
    try { clusterCursor = unsealKnowledgeHandle(input.clusterAfter, 'list'); } catch { return refuse('invalid_cursor'); }
    if (clusterCursor.s !== sourceId || clusterCursor.b !== clusterBinding) return refuse('invalid_cursor');
    if (knowledgeCursorPastCap(clusterCursor)) return refuse('cursor_limit');
  }

  // ── 2. THE SOURCE, THE ARMS, THE CURRENT MODE, THE DECLARED READ, THE FILTER, THE DIAL ──
  const hasDrilldownClusterParams = Boolean(
    clustersOnly !== undefined || clusterOrder !== undefined || clusterKind !== undefined || clusterQuery !== undefined,
  );
  const dialWithBody = (includeClusterParams: boolean) => relayKnowledgeNotesList(req, {
    sourceId,
    auditCompartment: compartment ?? '*',
    ...(input.auditRef ? { auditRef: input.auditRef } : {}),
    prepare: (current, descriptorVersion) => {
      if (connectivityFilter !== undefined && current.notes?.connectivityFilter !== true) {
        return { ok: false, refused: 'not_supported' };
      }
      const filter = knowledgeNotesListFilter(current, category);
      if (typeof filter === 'string') return { ok: false, refused: filter };
      // A cursor of an earlier descriptor version or another filter continues nothing.
      if (cursor && (cursor.dv !== descriptorVersion || cursor.fh !== knowledgeFilterHash(filter))) return { ok: false, refused: 'invalid_cursor' };
      if (clusterCursor && (clusterCursor.dv !== descriptorVersion || clusterCursor.fh !== knowledgeFilterHash(filter))) return { ok: false, refused: 'invalid_cursor' };
      return {
        ok: true,
        filter,
        body: {
          ...(compartment !== undefined ? { compartment_id: compartment } : {}),
          ...(type !== undefined ? { note_type: type } : {}),
          ...(group !== undefined ? { group } : {}),
          ...(connectivityFilter !== undefined ? { connectivity: connectivityFilter } : {}),
          order,
          ...(cursor ? { after: cursor.a } : {}),
          ...(includeClusterParams && clustersOnly !== undefined ? { clustersOnly } : {}),
          ...(includeClusterParams && clusterOrder !== undefined ? { clusterOrder } : {}),
          ...(includeClusterParams && clusterKind !== undefined ? { clusterKind } : {}),
          ...(includeClusterParams && clusterQuery !== undefined ? { clusterQuery } : {}),
          ...(includeClusterParams && clusterCursor ? { clusterAfter: clusterCursor.a } : {}),
        },
      };
    },
  }, options);

  let relayed = await dialWithBody(true);
  if (!relayed.ok && relayed.refused === 'source_protocol_error' && hasDrilldownClusterParams && !clusterCursor) {
    // Pre-0036 RelayBrain (`0034` PROD) rejects unknown 0036 cluster-paging keys with HTTP 400:
    // fall back once to legacy `{ compartment_id, note_type, group, order, after }` so Graph tab never breaks.
    relayed = await dialWithBody(false);
  }
  if (!relayed.ok) return refuse(relayed.refused as KnowledgeNotesListRefusal);
  const page = validateNotesListAnswer(relayed.answer, relayed.filter, relayed.declaredCategories, compartment, group, connectivityFilter);
  // A source that hands back the very cursor it was given would loop the caller (slice N1, Q4 D): a protocol error.
  if (
    !page
    || (cursor !== undefined && page.after === cursor.a)
    || (clusterCursor !== undefined && page.clusterAfter !== undefined && page.clusterAfter === clusterCursor.a)
  ) {
    await relayed.audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  // ── 2b. S0a (card 029705b4): THE PROJECT-COVERAGE ALLOW-LIST, after validation and before sealing ──
  // Notes outside a matched Project's compartment are dropped. The overview's clusters, cluster
  // edges and orphan count are aggregates with no placement, so a Project-only caller gets none.
  const aggregates = narrowingAdmitsUnplacedRead(relayed.narrowing);
  const admittedNotes = await admitKnowledgeItems(relayed.narrowing, page.notes, (note) => note.placement);

  // ── 3. SEAL every note (with its id for this reader), and the cursor (with its page counter) ──
  await relayed.audit('ok');
  const address = { v: 2, s: sourceId, dv: relayed.descriptorVersion, c: '', r: '', iat: 0, f: relayed.filter } as KnowledgeHandlePayload;
  const reader = knowledgeNoteIdReader(req);
  return {
    ok: true,
    protocol_version: 2,
    status: 'list',
    sourceId,
    ...(page.clusters !== undefined ? { clusters: aggregates ? page.clusters : [] } : {}),
    ...(page.truncatedClusters !== undefined && aggregates ? { truncatedClusters: page.truncatedClusters } : {}),
    ...(page.totalClusters !== undefined && aggregates ? { totalClusters: page.totalClusters } : {}),
    ...(page.clusterAfter && aggregates ? {
      clusterAfter: sealKnowledgeHandle({
        s: sourceId, dv: relayed.descriptorVersion, c: '', r: '', f: relayed.filter, domain: 'list', a: page.clusterAfter, b: clusterBinding, p: knowledgeNextCursorPage(clusterCursor),
      }),
    } : {}),
    ...(page.orphanCount !== undefined && aggregates ? { orphanCount: page.orphanCount } : {}),
    ...(page.clusterEdges !== undefined ? { clusterEdges: aggregates ? page.clusterEdges : [] } : {}),
    ...(connectivityFilter !== undefined ? { connectivity: connectivityFilter } : {}),
    ...(page.totalCount !== undefined && aggregates ? { totalCount: page.totalCount } : {}),
    ...(page.notesCount !== undefined && aggregates ? { notesCount: page.notesCount } : {}),
    ...(page.documentsCount !== undefined && aggregates ? { documentsCount: page.documentsCount } : {}),
    ...(page.graphPredicateVersion !== undefined ? { graphPredicateVersion: page.graphPredicateVersion } : {}),
    ...(page.reasonBreakdown !== undefined && aggregates ? { reasonBreakdown: page.reasonBreakdown } : {}),
    notes: admittedNotes.map((note) => ({
      ...sealSourceNote(address, note, reader),
      ...(note.snippet !== undefined ? { snippet: note.snippet } : {}),
      ...(connectivityFilter !== undefined ? {
        recordKind: note.recordKind ?? (note.ref.startsWith('doc/') || note.category.startsWith('relaybrain:document') ? 'document' : 'note'),
        ...(note.noteType !== undefined ? { noteType: note.noteType } : {}),
        ...(note.createdAt !== undefined ? { createdAt: note.createdAt } : {}),
      } : {}),
    })),
    truncated: page.truncated,
    ...(page.after ? {
      after: sealKnowledgeHandle({
        s: sourceId, dv: relayed.descriptorVersion, c: '', r: '', f: relayed.filter, domain: 'list', a: page.after, b: binding, p: knowledgeNextCursorPage(cursor),
      }),
    } : {}),
    retrieval: page.retrieval,
  };
}

interface SourceListNote extends SourceNote {
  snippet?: string;
  recordKind?: 'note' | 'document';
  noteType?: string;
  createdAt?: string;
}
interface SourceListPage {
  totalCount?: number;
  notesCount?: number;
  documentsCount?: number;
  graphPredicateVersion?: string;
  reasonBreakdown?: KnowledgeUnlinkedReasonBreakdown;
  clusters?: OverviewCluster[];
  truncatedClusters?: boolean;
  totalClusters?: number;
  clusterAfter?: string;
  orphanCount?: number;
  clusterEdges?: OverviewClusterEdge[];
  notes: SourceListNote[];
  truncated: boolean;
  after?: string;
  retrieval: RetrievalStatus;
}

function validateOptionalBoundedInt(value: unknown, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

/**
 * Validate a single synthetic `OverviewCluster` (design v5 §11, KV-G6, CHECK-v2
 * Note 3). Rejects any extra field (handles, refs, noteIds, counts, degrees,
 * hidden markers), missing/overlong `clusterId` or `label`, path-derived MOC
 * identifiers, and any category or compartment outside the caller's scope.
 */
export function validateOverviewCluster(
  value: unknown,
  group: KnowledgeNotesGroup,
  filter: KnowledgeFilter,
  declaredCategories: readonly string[],
  compartment: string | undefined,
): OverviewCluster | null {
  const raw = value as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (Object.keys(raw).some((key) => !(CLUSTER_KEYS as readonly string[]).includes(key) && !(CLUSTER_EXTRA_KEYS as readonly string[]).includes(key))) return null;
  if (raw.kind !== group || !(KNOWLEDGE_NOTES_GROUPS as readonly string[]).includes(raw.kind as string)) return null;
  if (typeof raw.clusterId !== 'string' || raw.clusterId.length === 0 || raw.clusterId.length > KNOWLEDGE_CLUSTER_ID_MAX) return null;
  const prefix = `cluster:${group}:`;
  if (!raw.clusterId.startsWith(prefix)) return null;
  const suffix = raw.clusterId.slice(prefix.length);
  if (!suffix || suffix.includes('/') || suffix.includes('\\') || suffix.includes('..') || suffix.toLowerCase().endsWith('.md') || suffix.startsWith('nid1_')) {
    return null;
  }
  if (group === 'compartment') {
    if (!OPAQUE_COMPARTMENT_PATTERN.test(suffix)) return null;
    if (compartment !== undefined && suffix !== compartment) return null;
    if (raw.compartment !== undefined && raw.compartment !== null && raw.compartment !== suffix) return null;
  } else if (group === 'category') {
    if (suffix.length > 128 || !CATEGORY_PATTERN.test(suffix)) return null;
    if (!declaredCategories.includes(suffix) || (filter.categories !== undefined && !filter.categories.includes(suffix))) return null;
    if (raw.category !== undefined && raw.category !== null && raw.category !== suffix) return null;
  } else if (!OPAQUE_MOC_CLUSTER_ID_PATTERN.test(suffix)) {
    return null;
  }

  if (typeof raw.label !== 'string' || raw.label.trim().length === 0 || Array.from(raw.label).length > KNOWLEDGE_CLUSTER_LABEL_MAX || /[\x00-\x1f\x7f]/.test(raw.label)) {
    return null;
  }

  let validatedCategory: string | null | undefined;
  if (raw.category === undefined || raw.category === null) {
    validatedCategory = raw.category as null | undefined;
  } else if (
    typeof raw.category === 'string'
    && raw.category.length <= 128
    && CATEGORY_PATTERN.test(raw.category)
    && declaredCategories.includes(raw.category)
    && (filter.categories === undefined || filter.categories.includes(raw.category))
  ) {
    validatedCategory = raw.category;
  } else {
    return null;
  }

  let validatedCompartment: string | null | undefined;
  if (raw.compartment === undefined || raw.compartment === null) {
    validatedCompartment = raw.compartment as null | undefined;
  } else if (
    typeof raw.compartment === 'string'
    && OPAQUE_COMPARTMENT_PATTERN.test(raw.compartment)
    && (compartment === undefined || raw.compartment === compartment)
  ) {
    validatedCompartment = raw.compartment;
  } else {
    return null;
  }

  const noteCount = validateOptionalBoundedInt(raw.noteCount, 1, KNOWLEDGE_NOTES_COUNT_MAX);
  if (noteCount === null) return null;
  const documentCount = validateOptionalBoundedInt(raw.documentCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);
  if (documentCount === null) return null;
  const mocCount = validateOptionalBoundedInt(raw.mocCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);
  if (mocCount === null) return null;

  let compartmentKind: Exclude<KnowledgeClusterKind, 'all'> | undefined;
  if (raw.compartmentKind !== undefined) {
    if (
      typeof raw.compartmentKind !== 'string'
      || raw.compartmentKind === 'all'
      || !(KNOWLEDGE_CLUSTER_KINDS as readonly string[]).includes(raw.compartmentKind)
    ) {
      return null;
    }
    compartmentKind = raw.compartmentKind as Exclude<KnowledgeClusterKind, 'all'>;
  }

  let lastUpdatedAt: string | undefined;
  if (raw.lastUpdatedAt !== undefined) {
    if (typeof raw.lastUpdatedAt !== 'string' || !LAST_UPDATED_AT_PATTERN.test(raw.lastUpdatedAt)) return null;
    lastUpdatedAt = raw.lastUpdatedAt;
  }

  return {
    clusterId: raw.clusterId,
    kind: group,
    label: raw.label,
    ...(validatedCategory !== undefined ? { category: validatedCategory } : {}),
    ...(validatedCompartment !== undefined ? { compartment: validatedCompartment } : {}),
    ...(noteCount !== undefined ? { noteCount } : {}),
    ...(documentCount !== undefined ? { documentCount } : {}),
    ...(mocCount !== undefined ? { mocCount } : {}),
    ...(compartmentKind !== undefined ? { compartmentKind } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
  };
}

/**
 * FIELD-COMPLETE validation of the source's list page, before anything is
 * sealed. Each note a note of ONE ref family (the page's first note decides
 * it), of a kind and category the filter admits and the source declares, in
 * the caller's compartment when it named one, never repeated, with `snippet`
 * (when present) a string of at most 380 characters; at most 24 notes; when
 * `group` is requested, `clusters` of at most 60 unique synthetic overview
 * clusters (never present when `group` is omitted) and optional boolean
 * `truncatedClusters`; `truncated` with an opaque cursor and never a cursor
 * without it; nothing else. The order is the source's and is not re-derived
 * here: the core never sorts a note.
 */
export function validateNotesListAnswer(
  answer: Record<string, unknown>,
  filter: KnowledgeFilter,
  declaredCategories: readonly string[],
  compartment: string | undefined,
  group?: KnowledgeNotesGroup,
  connectivity?: Exclude<KnowledgeNotesConnectivity, 'all'>,
): SourceListPage | null {
  const keys = group === undefined
    ? ['protocol_version', 'status', 'notes', 'truncated', 'retrieval', 'after']
    : ['protocol_version', 'status', 'notes', 'truncated', 'retrieval', 'after', 'clusters', 'truncatedClusters', 'orphanCount', 'clusterEdges'];
  const extraGroupedKeys = group === undefined ? [] : ['totalClusters', 'clusterAfter'];
  const extraConnectivityKeys = connectivity === undefined
    ? []
    : ['totalCount', 'notesCount', 'documentsCount', 'graphPredicateVersion', 'reasonBreakdown'];
  if (Object.keys(answer).some((key) => !keys.includes(key) && !extraGroupedKeys.includes(key) && !extraConnectivityKeys.includes(key))) return null;
  if (answer.protocol_version !== 2 || answer.status !== 'list' || typeof answer.truncated !== 'boolean') return null;
  const retrieval = validateRetrieval(answer.retrieval);
  if (!retrieval) return null;

  let totalCount: number | undefined;
  let notesCount: number | undefined;
  let documentsCount: number | undefined;
  let graphPredicateVersion: string | undefined;
  let reasonBreakdown: KnowledgeUnlinkedReasonBreakdown | undefined;
  if (connectivity !== undefined) {
    const vTotal = validateOptionalBoundedInt(answer.totalCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);
    const vNotes = validateOptionalBoundedInt(answer.notesCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);
    const vDocs = validateOptionalBoundedInt(answer.documentsCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);
    if (vTotal === null || vNotes === null || vDocs === null) return null;
    totalCount = vTotal;
    notesCount = vNotes;
    documentsCount = vDocs;
    if (answer.graphPredicateVersion !== undefined) {
      if (typeof answer.graphPredicateVersion !== 'string' || !GRAPH_PREDICATE_VERSION_PATTERN.test(answer.graphPredicateVersion)) return null;
      graphPredicateVersion = answer.graphPredicateVersion;
    }
    if (answer.reasonBreakdown !== undefined) {
      const rb = answer.reasonBreakdown as Record<string, unknown>;
      if (!rb || typeof rb !== 'object' || Array.isArray(rb)) return null;
      if (Object.keys(rb).some((k) => !(REASON_BREAKDOWN_KEYS as readonly string[]).includes(k))) return null;
      const parsedRb: KnowledgeUnlinkedReasonBreakdown = {};
      for (const k of REASON_BREAKDOWN_KEYS) {
        const val = validateOptionalBoundedInt(rb[k], 0, KNOWLEDGE_NOTES_COUNT_MAX);
        if (val === null) return null;
        if (val !== undefined) parsedRb[k] = val;
      }
      reasonBreakdown = parsedRb;
    }
  }

  let clusters: OverviewCluster[] | undefined;
  let truncatedClusters: boolean | undefined;
  let totalClusters: number | undefined;
  let clusterAfter: string | undefined;
  let orphanCount: number | undefined;
  let clusterEdges: OverviewClusterEdge[] | undefined;
  if (group !== undefined) {
    if (!Array.isArray(answer.clusters) || answer.clusters.length > KNOWLEDGE_NOTES_CLUSTER_CAP) return null;
    if (answer.truncatedClusters !== undefined && typeof answer.truncatedClusters !== 'boolean') return null;
    clusters = [];
    const seenClusters = new Set<string>();
    for (const rawCluster of answer.clusters) {
      const checked = validateOverviewCluster(rawCluster, group, filter, declaredCategories, compartment);
      if (!checked || seenClusters.has(checked.clusterId)) return null;
      seenClusters.add(checked.clusterId);
      clusters.push(checked);
    }
    if (answer.truncatedClusters !== undefined) truncatedClusters = answer.truncatedClusters;
    const validatedTotalClusters = validateOptionalBoundedInt(answer.totalClusters, 0, KNOWLEDGE_NOTES_COUNT_MAX);
    if (validatedTotalClusters === null) return null;
    if (validatedTotalClusters !== undefined) totalClusters = validatedTotalClusters;
    if (answer.clusterAfter !== undefined) {
      if (!truncatedClusters || typeof answer.clusterAfter !== 'string' || !LIST_CURSOR_PATTERN.test(answer.clusterAfter)) {
        return null;
      }
      clusterAfter = answer.clusterAfter;
    }
    const validatedOrphanCount = validateOptionalBoundedInt(answer.orphanCount, 0, KNOWLEDGE_NOTES_COUNT_MAX);
    if (validatedOrphanCount === null) return null;
    if (validatedOrphanCount !== undefined) orphanCount = validatedOrphanCount;
    if (answer.clusterEdges !== undefined) {
      if (!Array.isArray(answer.clusterEdges) || answer.clusterEdges.length > KNOWLEDGE_NOTES_CLUSTER_EDGES_CAP) return null;
      clusterEdges = [];
      const seenEdges = new Set<string>();
      for (const rawEdge of answer.clusterEdges) {
        const edge = rawEdge as Record<string, unknown>;
        if (!edge || typeof edge !== 'object' || Array.isArray(edge)) return null;
        if (Object.keys(edge).some((key) => !(CLUSTER_EDGE_KEYS as readonly string[]).includes(key))) return null;
        if (typeof edge.from !== 'string' || typeof edge.to !== 'string') return null;
        if (!seenClusters.has(edge.from) || !seenClusters.has(edge.to) || !(edge.from < edge.to)) return null;
        const pairKey = `${edge.from}\u0000${edge.to}`;
        if (seenEdges.has(pairKey)) return null;
        const weight = validateOptionalBoundedInt(edge.weight, 1, KNOWLEDGE_NOTES_COUNT_MAX);
        if (weight === undefined || weight === null) return null;
        seenEdges.add(pairKey);
        clusterEdges.push({ from: edge.from, to: edge.to, weight });
      }
    }
  }

  if (!Array.isArray(answer.notes) || answer.notes.length > KNOWLEDGE_NOTES_LIST_PAGE) return null;
  const first = (answer.notes[0] as Record<string, unknown> | undefined)?.ref;
  const family = typeof first === 'string' ? first : '';
  const notes: SourceListNote[] = [];
  const seen = new Set<string>();
  const noteExtraKeys = connectivity === undefined ? ['snippet'] : ['snippet', 'recordKind', 'noteType', 'createdAt'];
  for (const raw of answer.notes) {
    const base = validateSourceNote(raw, noteExtraKeys, family, filter, declaredCategories);
    if (!base || seen.has(base.ref) || (compartment !== undefined && base.compartment.id !== compartment)) return null;
    const rawObj = raw as Record<string, unknown>;
    const snippet = rawObj.snippet;
    if (snippet !== undefined && (typeof snippet !== 'string' || Array.from(snippet).length > KNOWLEDGE_NOTES_SNIPPET_MAX)) return null;
    let recordKind: 'note' | 'document' | undefined;
    let noteType: string | undefined;
    let createdAt: string | undefined;
    if (connectivity !== undefined) {
      if (rawObj.recordKind !== undefined) {
        if (rawObj.recordKind !== 'note' && rawObj.recordKind !== 'document') return null;
        recordKind = rawObj.recordKind;
      }
      if (rawObj.noteType !== undefined) {
        if (typeof rawObj.noteType !== 'string' || !KNOWLEDGE_NOTE_TYPE_PATTERN.test(rawObj.noteType)) return null;
        noteType = rawObj.noteType;
      }
      if (rawObj.createdAt !== undefined) {
        if (typeof rawObj.createdAt !== 'string' || !NOTE_CREATED_AT_PATTERN.test(rawObj.createdAt)) return null;
        createdAt = rawObj.createdAt;
      }
    }
    seen.add(base.ref);
    notes.push({
      ...base,
      ...(snippet !== undefined ? { snippet: snippet as string } : {}),
      ...(recordKind !== undefined ? { recordKind } : {}),
      ...(noteType !== undefined ? { noteType } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    });
  }
  if (answer.truncated) {
    if (typeof answer.after !== 'string' || !LIST_CURSOR_PATTERN.test(answer.after)) return null;
  } else if (answer.after !== undefined) return null;
  return {
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(notesCount !== undefined ? { notesCount } : {}),
    ...(documentsCount !== undefined ? { documentsCount } : {}),
    ...(graphPredicateVersion !== undefined ? { graphPredicateVersion } : {}),
    ...(reasonBreakdown !== undefined ? { reasonBreakdown } : {}),
    ...(clusters !== undefined ? { clusters } : {}),
    ...(truncatedClusters !== undefined ? { truncatedClusters } : {}),
    ...(totalClusters !== undefined ? { totalClusters } : {}),
    ...(clusterAfter !== undefined ? { clusterAfter } : {}),
    ...(orphanCount !== undefined ? { orphanCount } : {}),
    ...(clusterEdges !== undefined ? { clusterEdges } : {}),
    notes,
    truncated: answer.truncated,
    ...(answer.truncated ? { after: answer.after as string } : {}),
    retrieval,
  };
}

/** The REST, MCP and CLI shape: a v2 receipt, refusals presented as the get presents them. */
export async function executeKnowledgeNotesList(
  req: AuthRequest, input: KnowledgeNotesListInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeNotesListResult & { auditRef: string; code?: string }> {
  const auditRef = crypto.randomUUID();
  const outcome = await inner(req, { ...input, auditRef }, options);
  if (!outcome.ok) {
    return { ...outcome, auditRef, code: outcome.refused === 'not_authorized' || outcome.refused === 'source_refused' ? 'refused' : outcome.refused };
  }
  return { ...outcome, auditRef };
}
