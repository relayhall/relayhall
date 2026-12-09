/**
 * LOCAL KNOWLEDGE GRAPH MODEL (slice G5, backlinks and graph design v1 §3.7;
 * knowledge views design v5 §11; stable note id design v2 §§6, 9, 11 N8).
 *
 * No whole-vault render, by construction: the graph is built only from bounded
 * governed reads around a seed handle (`GET /knowledge-contents/neighbourhood`,
 * ≤24 neighbours per page; `POST /knowledge-contents/edges`, ≤25 handles per
 * call). Nodes are keyed in memory by `noteId` (falling back to `handle` only
 * when `noteId` is absent), keep the newest released handle per `noteId` as
 * reads arrive, and never place `noteId` in any URL, link or request body.
 */
import { authenticatedFetch } from '../../utils/auth';
import {
  classifyKnowledgeFailure,
  noteKey,
  unreachableFailure,
  type KnowledgeCompartment,
  type KnowledgeFailure,
  type KnowledgeSource,
} from './knowledgeModel';
import { KEY_RETIRED_TEXT, PAGE_REFUSED_TEXT } from './knowledgeRead';
import { cleanKnowledgeTitle, unwrapKnowledgeSentinels } from './knowledgeSentinels';
import type { NeighbourhoodNode, NeighbourhoodNote, NeighbourhoodReference } from './knowledgeNotes';
import { computeGalaxyOverviewLayout } from './knowledgeGraphLayout';
import type { GraphLayoutInput, GraphLayoutNodePosition } from './knowledgeGraphWorkerProtocol';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export const GRAPH_MAX_NODES = 150;
export const GRAPH_MAX_EDGES = 400;
export const GRAPH_EXPAND_PAGE = 24;
export const GRAPH_MAX_HOPS = 2;
export const GRAPH_EDGES_BATCH_MAX = 25;
export const GRAPH_PAIRWISE_GROUP_SIZE = 12;
export const GRAPH_PAIRWISE_CONCURRENCY = 4;
export const GRAPH_PAIRWISE_COOLDOWN_MS = 5_000;
export const GRAPH_LABEL_MAX_CHARS = 60;
export const GRAPH_SPAWN_RADIUS = 96;

/** Exact §3.7 state and cap strings. */
export const GRAPH_FULL_TEXT = 'The graph is full. Re-centre on a note or collapse a branch.';
export const GRAPH_NOT_AVAILABLE_YET_TEXT = 'The graph is available after the link index update.';
export const GRAPH_SEED_REFUSED_TEXT = PAGE_REFUSED_TEXT;
export const GRAPH_KEY_RETIRED_TEXT = KEY_RETIRED_TEXT;
export const GRAPH_EMPTY_NEIGHBOURS_TEXT = 'No linked notes you can read.';
export const GRAPH_PARTIAL_TEXT = 'Some notes could not be confirmed just now.';
export const GRAPH_EXTEND_FAILED_TEXT = 'The graph could not be extended right now; try again.';
export const GRAPH_WORKER_FALLBACK_TEXT =
  'Graph canvas layout is unavailable in this browser; showing the accessible list view instead.';

/**
 * §3.7: "Open in graph" is shown ONLY when the source's current descriptor
 * declares both `neighbourhood` and `edges`. Ships dark until the source
 * publishes both flags.
 */
export function sourceDeclaresGraph(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.neighbourhood === true && source?.notes?.edges === true;
}

/**
 * KV-G6b+TAB: the top-level `Graph` tab (`?tab=graph`) is shown when a source
 * declares `notes.list` (enabling the 3-level cluster overview and graceful
 * pre-G6a fallback on live v5 sources) OR `sourceDeclaresGraph(source)`. Local
 * G5 "Open in graph" links continue to gate strictly on `sourceDeclaresGraph`.
 */
export function sourceSupportsGraphTab(source: KnowledgeSource | undefined): boolean {
  return source?.notes?.list === true || sourceDeclaresGraph(source);
}

export function graphTabSourcesOf(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  return sources.filter((source) => sourceSupportsGraphTab(source));
}

/**
 * Dashboard route for a seeded local graph: carries only `s` (source id) and
 * `h` (current sealed handle). `noteId` is never placed in any URL or link.
 */
export function knowledgeGraphPath(sourceId: string, handle: string): string {
  return `/knowledge/graph?${new URLSearchParams({ s: sourceId, h: handle }).toString()}`;
}

/** Full href inside the dashboard router's basename, for non-router contexts. */
export function knowledgeGraphHref(sourceId: string, handle: string): string {
  const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
  return `${base}${knowledgeGraphPath(sourceId, handle).slice(1)}`;
}

/**
 * Unwraps any backend/source untrusted-data sentinels (`BEGIN_UNTRUSTED_*` /
 * `END_UNTRUSTED_*`, including truncated prefixes) and decodes literal `\uXXXX`
 * escape sequences in source-returned titles/labels for human web UI display.
 */
export function unescapeGraphDisplayTitle(raw: string): string {
  return cleanKnowledgeTitle(raw);
}

/**
 * Hostile-text truncation (§3.7): canvas labels are cut to 60 characters over
 * Unicode code points; full titles remain plain text in the list view and tooltip.
 */
export function truncateGraphLabel(title: string, maxChars: number = GRAPH_LABEL_MAX_CHARS): string {
  const clean = unescapeGraphDisplayTitle(title);
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  if (maxChars <= 1) return '…';
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export type GraphNodeVisualKind = 'moc' | 'decision' | 'document' | 'note';

/** Q5 A: linked documents appear in the graph as leaf endpoints. */
export function isDocumentGraphNode(entry: { category: string; contentKind: string }): boolean {
  return entry.contentKind === 'document' || /(?:^|[:/-])documents?$/i.test(entry.category);
}

/**
 * §3.7 Never leak: node visual kinds derive ONLY from `category` and `contentKind`,
 * never from compartment, owner, degree or hidden neighbours.
 */
export function graphNodeVisualKind(category: string, contentKind: string): GraphNodeVisualKind {
  if (isDocumentGraphNode({ category, contentKind }) || (contentKind !== 'docs' && contentKind !== 'note')) {
    return 'document';
  }
  if (/(?:^|[:/-])(moc|hub)(?:$|[:/-])/i.test(category)) {
    return 'moc';
  }
  if (/(?:^|[:/-])(decision|architecture)(?:$|[:/-])/i.test(category)) {
    return 'decision';
  }
  return 'note';
}

export function graphNodeVisualLabel(kind: GraphNodeVisualKind): string {
  switch (kind) {
    case 'moc':
      return 'Map or hub';
    case 'decision':
      return 'Decision or architecture';
    case 'document':
      return 'Document (leaf)';
    case 'note':
      return 'Note';
  }
}

export interface GraphReference extends NeighbourhoodReference {
  title?: string;
  status?: string;
  subtaskCount?: number;
  completedSubtaskCount?: number;
}

export interface GraphNeighbourhoodStart extends NeighbourhoodNote {
  references?: GraphReference[];
}

export interface GraphNoteLinkEntry extends NeighbourhoodNote {
  raw?: string;
}

export interface GraphNoteLinksPage {
  sourceId: string;
  start: NeighbourhoodNote;
  links: GraphNoteLinkEntry[];
  truncated: boolean;
  after?: string;
  partial: boolean;
  auditRef?: string;
}

export interface GraphNeighbourhoodPage {
  sourceId: string;
  start: GraphNeighbourhoodStart;
  nodes: NeighbourhoodNode[];
  truncated: boolean;
  after?: string;
  partial: boolean;
  auditRef?: string;
}

export interface GraphEdgePair {
  from: string;
  to: string;
}

export interface GraphEdgesAnswer {
  sourceId: string;
  edges: GraphEdgePair[];
  partial: boolean;
  auditRef?: string;
}

export type GraphReadResult<T> =
  | { ok: true; data: T }
  | { ok: false; failure: KnowledgeFailure; code?: string };

function extractFailureCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.code === 'string') return record.code;
  if (typeof record.refused === 'string') return record.refused;
  return undefined;
}

/**
 * N8: `POST /knowledge-contents/edges` refuses mixed descriptor versions (`dv`)
 * across handles as `invalid_handles`. When handles in the graph span a
 * descriptor publish, the graph reloads cleanly from the seed.
 */
export function isMixedDescriptorRefusal(code: string | undefined): boolean {
  return code === 'invalid_handles' || code === 'mixed_descriptor_versions';
}

const isNeighbourhoodStart = (value: unknown): value is GraphNeighbourhoodStart => {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.handle === 'string' && v.handle.length > 0 && typeof v.title === 'string' && typeof v.category === 'string';
};

const isNeighbourhoodNode = (value: unknown): value is NeighbourhoodNode => {
  if (!isNeighbourhoodStart(value)) return false;
  const v = value as unknown as Record<string, unknown>;
  return typeof v.depth === 'number' && typeof v.linked === 'boolean' && typeof v.backlinked === 'boolean';
};

const isOptionalCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;

function parseReference(value: unknown): GraphReference | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.kind !== 'report' && v.kind !== 'task') return null;
  if (typeof v.id !== 'string' || !v.id) return null;
  if (typeof v.revision !== 'string' && typeof v.revision !== 'number') return null;
  return {
    kind: v.kind,
    id: v.id,
    revision: String(v.revision),
    ...(typeof v.title === 'string' && v.title.trim().length > 0 ? { title: unescapeGraphDisplayTitle(v.title) } : {}),
    ...(typeof v.status === 'string' && v.status.trim().length > 0 ? { status: v.status } : {}),
    ...(isOptionalCount(v.subtaskCount) ? { subtaskCount: v.subtaskCount } : {}),
    ...(isOptionalCount(v.completedSubtaskCount) ? { completedSubtaskCount: v.completedSubtaskCount } : {}),
  };
}

export function formatGraphReferenceSummary(ref: GraphReference): string {
  const base = ref.title || `${ref.kind === 'task' ? 'Task' : 'Report'} ${ref.id.slice(0, 8)}`;
  const parts: string[] = [base];
  if (ref.status) parts.push(ref.status);
  if (ref.kind === 'task' && ref.subtaskCount !== undefined) {
    parts.push(`${ref.completedSubtaskCount ?? 0}/${ref.subtaskCount} subtasks`);
  }
  return parts.join(' · ');
}

/** Bounded neighbourhood read (`GET /knowledge-contents/neighbourhood`). */
export async function loadGraphNeighbourhood(input: {
  handle: string;
  depth: 1 | 2;
  after?: string;
  signal?: AbortSignal;
}): Promise<GraphReadResult<GraphNeighbourhoodPage>> {
  const params = new URLSearchParams({
    handle: input.handle,
    depth: String(input.depth),
    ...(input.after ? { after: input.after } : {}),
  });
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-contents/neighbourhood?${params.toString()}`, {
      signal: input.signal,
    });
  } catch (caught) {
    if (input.signal?.aborted) throw caught;
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return { ok: false, failure: unreachableFailure() };
  }
  if (!response.ok) {
    const code = extractFailureCode(body);
    return {
      ok: false,
      failure: classifyKnowledgeFailure(response.status, body, 'read'),
      ...(code !== undefined ? { code } : {}),
    };
  }
  const record = body as Record<string, unknown>;
  if (!isNeighbourhoodStart(record.start) || !Array.isArray(record.nodes)) {
    return { ok: false, failure: unreachableFailure() };
  }
  const startRaw = record.start as unknown as Record<string, unknown>;
  const references = Array.isArray(startRaw.references)
    ? startRaw.references.map(parseReference).filter((r): r is GraphReference => r !== null)
    : [];
  const retrieval = record.retrieval as { status?: unknown } | undefined;
  const truncated = record.truncated === true;
  return {
    ok: true,
    data: {
      sourceId: String(record.sourceId ?? ''),
      start: {
        handle: record.start.handle,
        ...(typeof record.start.noteId === 'string' && record.start.noteId.length > 0 ? { noteId: record.start.noteId } : {}),
        title: unescapeGraphDisplayTitle(record.start.title),
        contentKind: typeof record.start.contentKind === 'string' ? record.start.contentKind : 'docs',
        category: record.start.category,
        compartment: record.start.compartment as KnowledgeCompartment,
        references,
      },
      nodes: record.nodes
        .filter(isNeighbourhoodNode)
        .slice(0, GRAPH_EXPAND_PAGE)
        .map((n) => ({ ...n, title: unescapeGraphDisplayTitle(n.title) })),
      truncated,
      ...(truncated && typeof record.after === 'string' && record.after.length > 0 ? { after: record.after } : {}),
      partial: retrieval?.status === 'partial',
      ...(typeof record.auditRef === 'string' ? { auditRef: record.auditRef } : {}),
    },
  };
}

/** Bounded outgoing links read (`GET /knowledge-contents/links` — live on both v5 and v6 sources). */
export async function loadNoteLinks(input: {
  handle: string;
  after?: string;
  signal?: AbortSignal;
}): Promise<GraphReadResult<GraphNoteLinksPage>> {
  const params = new URLSearchParams({
    handle: input.handle,
    ...(input.after ? { after: input.after } : {}),
  });
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-contents/links?${params.toString()}`, {
      signal: input.signal,
    });
  } catch (caught) {
    if (input.signal?.aborted) throw caught;
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return { ok: false, failure: unreachableFailure() };
  }
  if (!response.ok) {
    const code = extractFailureCode(body);
    return {
      ok: false,
      failure: classifyKnowledgeFailure(response.status, body, 'read'),
      ...(code !== undefined ? { code } : {}),
    };
  }
  const record = body as Record<string, unknown>;
  if (!isNeighbourhoodStart(record.start) || !Array.isArray(record.links)) {
    return { ok: false, failure: unreachableFailure() };
  }
  const links: GraphNoteLinkEntry[] = [];
  for (const rawLink of record.links) {
    if (!isNeighbourhoodStart(rawLink)) continue;
    const rawRec = rawLink as unknown as Record<string, unknown>;
    links.push({
      handle: rawLink.handle,
      ...(typeof rawLink.noteId === 'string' && rawLink.noteId.length > 0 ? { noteId: rawLink.noteId } : {}),
      title: unescapeGraphDisplayTitle(rawLink.title),
      contentKind: typeof rawLink.contentKind === 'string' ? rawLink.contentKind : 'docs',
      category: rawLink.category,
      compartment: rawLink.compartment as KnowledgeCompartment,
      ...(typeof rawRec.raw === 'string' && rawRec.raw.length > 0 ? { raw: rawRec.raw } : {}),
    });
    if (links.length >= GRAPH_EXPAND_PAGE) break;
  }
  const retrieval = record.retrieval as { status?: unknown } | undefined;
  const truncated = record.truncated === true;
  return {
    ok: true,
    data: {
      sourceId: String(record.sourceId ?? ''),
      start: {
        handle: record.start.handle,
        ...(typeof record.start.noteId === 'string' && record.start.noteId.length > 0 ? { noteId: record.start.noteId } : {}),
        title: unescapeGraphDisplayTitle(record.start.title),
        contentKind: typeof record.start.contentKind === 'string' ? record.start.contentKind : 'docs',
        category: record.start.category,
        compartment: record.start.compartment as KnowledgeCompartment,
      },
      links,
      truncated,
      ...(truncated && typeof record.after === 'string' && record.after.length > 0 ? { after: record.after } : {}),
      partial: retrieval?.status === 'partial',
      ...(typeof record.auditRef === 'string' ? { auditRef: record.auditRef } : {}),
    },
  };
}

/** Bounded induced-subgraph edges read (`POST /knowledge-contents/edges`, 1..25 handles). */
export async function loadGraphEdges(input: {
  handles: readonly string[];
  signal?: AbortSignal;
}): Promise<GraphReadResult<GraphEdgesAnswer>> {
  if (input.handles.length === 0) {
    return { ok: true, data: { sourceId: '', edges: [], partial: false } };
  }
  const boundedHandles = input.handles.slice(0, GRAPH_EDGES_BATCH_MAX);
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-contents/edges`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handles: boundedHandles }),
      signal: input.signal,
    });
  } catch (caught) {
    if (input.signal?.aborted) throw caught;
    return { ok: false, failure: unreachableFailure() };
  }
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return { ok: false, failure: unreachableFailure() };
  }
  if (!response.ok) {
    const code = extractFailureCode(body);
    return {
      ok: false,
      failure: classifyKnowledgeFailure(response.status, body, 'read'),
      ...(code !== undefined ? { code } : {}),
    };
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.edges)) {
    return { ok: false, failure: unreachableFailure() };
  }
  const retrieval = record.retrieval as { status?: unknown } | undefined;
  const edges: GraphEdgePair[] = [];
  for (const rawEdge of record.edges) {
    if (!rawEdge || typeof rawEdge !== 'object') continue;
    const e = rawEdge as Record<string, unknown>;
    if (typeof e.from === 'string' && typeof e.to === 'string') {
      edges.push({ from: e.from, to: e.to });
    }
  }
  return {
    ok: true,
    data: {
      sourceId: String(record.sourceId ?? ''),
      edges,
      partial: retrieval?.status === 'partial',
      ...(typeof record.auditRef === 'string' ? { auditRef: record.auditRef } : {}),
    },
  };
}

export interface GraphNode {
  /** Keyed by `noteId` when released, else `handle` (`noteKey`). Never placed in URLs or inputs. */
  id: string;
  /** Newest sealed handle seen for this note (N8 handle healing). */
  handle: string;
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
  visualKind: GraphNodeVisualKind;
  isDocumentLeaf: boolean;
  hop: 0 | 1 | 2;
  parentId: string | null;
  references: readonly GraphReference[];
  expandedOnce: boolean;
  truncated: boolean;
  after?: string;
  seenCursors: ReadonlySet<string>;
  x: number;
  y: number;
  pinned: boolean;
}

export interface GraphEdge {
  key: string;
  fromId: string;
  toId: string;
}

export interface GraphState {
  sourceId: string;
  seedId: string;
  seedHandle: string;
  nodes: ReadonlyMap<string, GraphNode>;
  edges: ReadonlyMap<string, GraphEdge>;
  partial: boolean;
  capReached: boolean;
  depth2Loaded: boolean;
  depth2Truncated: boolean;
  depth2After?: string;
  depth2SeenCursors: ReadonlySet<string>;
}

export function edgeKey(fromId: string, toId: string): string {
  return `${fromId}\u0000${toId}`;
}

/** Deterministic signature of the currently shown node keys (`E899` A2). */
export function nodeSetSignature(nodes: ReadonlyMap<string, GraphNode>): string {
  return [...nodes.keys()].sort().join('\u0000');
}

/**
 * N8: deduplicates candidate nodes by `node.id` (`noteId` fallback `handle`) so
 * at most ONE handle (the newest stored on the node) per `noteId` is sent to
 * `POST /knowledge-contents/edges`, capped at 25 handles.
 */
export function dedupeHandlesForEdges(
  candidates: readonly GraphNode[],
  allNodes?: ReadonlyMap<string, GraphNode>,
): { handles: string[]; handleToId: Map<string, string> } {
  const seenIds = new Set<string>();
  const handles: string[] = [];
  const handleToId = new Map<string, string>();

  for (const candidate of candidates) {
    const latest = allNodes?.get(candidate.id) ?? candidate;
    if (seenIds.has(latest.id)) continue;
    seenIds.add(latest.id);
    if (!handleToId.has(latest.handle)) {
      handles.push(latest.handle);
      handleToId.set(latest.handle, latest.id);
    }
    if (handles.length >= GRAPH_EDGES_BATCH_MAX) break;
  }
  return { handles, handleToId };
}

function mergeReferences(
  existing: readonly GraphReference[],
  incoming: readonly GraphReference[] | undefined,
): readonly GraphReference[] {
  if (!incoming || incoming.length === 0) return existing;
  const seen = new Set(existing.map((r) => `${r.kind}:${r.id}:${r.revision}`));
  const merged = [...existing];
  for (const ref of incoming) {
    const k = `${ref.kind}:${ref.id}:${ref.revision}`;
    if (!seen.has(k)) {
      seen.add(k);
      merged.push(ref);
    }
  }
  return merged;
}

function spawnPositionBesideParent(
  parent: { x: number; y: number },
  indexInBatch: number,
  batchCount: number,
): { x: number; y: number } {
  const total = Math.max(1, batchCount);
  const angle = (2 * Math.PI * indexInBatch) / total - Math.PI / 2;
  const ring = GRAPH_SPAWN_RADIUS + Math.floor(indexInBatch / 12) * 38;
  return {
    x: Math.round((parent.x + Math.cos(angle) * ring) * 100) / 100,
    y: Math.round((parent.y + Math.sin(angle) * ring) * 100) / 100,
  };
}

function addDirectedEdge(
  edges: Map<string, GraphEdge>,
  nodes: ReadonlyMap<string, GraphNode>,
  fromId: string,
  toId: string,
): void {
  if (fromId === toId) return;
  if (!nodes.has(fromId) || !nodes.has(toId)) return;
  const k = edgeKey(fromId, toId);
  if (edges.has(k)) return;
  if (edges.size >= GRAPH_MAX_EDGES) return;
  edges.set(k, { key: k, fromId, toId });
}

/**
 * Creates a fresh Focus graph state from the seed's first `depth: 1`
 * neighbourhood page, or extends an existing graph state via `expand` / `depth2`.
 */
export function applyNeighbourhoodToGraph(
  current: GraphState | null,
  targetNodeId: string | null,
  page: GraphNeighbourhoodPage,
  mode: 'focus' | 'expand' | 'depth2',
): {
  state: GraphState;
  batchNodes: GraphNode[];
  refusedByCapCount: number;
} {
  const startId = noteKey(page.start);
  const nodes = new Map<string, GraphNode>(mode === 'focus' || !current ? [] : current.nodes);
  const edges = new Map<string, GraphEdge>(mode === 'focus' || !current ? [] : current.edges);

  const existingStart = nodes.get(startId);
  const startVisual = graphNodeVisualKind(page.start.category, page.start.contentKind);
  const startNode: GraphNode = existingStart
    ? {
        ...existingStart,
        // N8: always heal to the newest handle seen for this noteId.
        handle: page.start.handle,
        ...(page.start.noteId ? { noteId: page.start.noteId } : {}),
        title: page.start.title,
        contentKind: page.start.contentKind,
        category: page.start.category,
        compartment: page.start.compartment,
        visualKind: startVisual,
        isDocumentLeaf: existingStart.hop === 0 ? false : isDocumentGraphNode(page.start),
        references: mergeReferences(existingStart.references, page.start.references),
      }
    : {
        id: startId,
        handle: page.start.handle,
        ...(page.start.noteId ? { noteId: page.start.noteId } : {}),
        title: page.start.title,
        contentKind: page.start.contentKind,
        category: page.start.category,
        compartment: page.start.compartment,
        visualKind: startVisual,
        isDocumentLeaf: false,
        hop: 0,
        parentId: null,
        references: page.start.references ?? [],
        expandedOnce: true,
        truncated: false,
        seenCursors: new Set<string>(),
        x: 0,
        y: 0,
        pinned: true,
      };

  const anchorId = targetNodeId && nodes.has(targetNodeId) ? targetNodeId : startId;
  nodes.set(startId, startNode);
  const parentNode = nodes.get(anchorId) ?? startNode;

  // Update paging cursors on the expanded node (or seed depth-2 state).
  let depth2Loaded = mode === 'focus' || !current ? false : current.depth2Loaded;
  let depth2Truncated = mode === 'focus' || !current ? false : current.depth2Truncated;
  let depth2After = mode === 'focus' || !current ? undefined : current.depth2After;
  const depth2Seen = new Set<string>(mode === 'focus' || !current ? [] : current.depth2SeenCursors);

  if (mode === 'depth2') {
    depth2Loaded = true;
    if (page.truncated && page.after && !depth2Seen.has(page.after)) {
      depth2Seen.add(page.after);
      depth2Truncated = true;
      depth2After = page.after;
    } else {
      depth2Truncated = false;
      depth2After = undefined;
    }
  } else {
    const seen = new Set<string>(parentNode.seenCursors);
    let nextTruncated = false;
    let nextAfter: string | undefined;
    if (page.truncated && page.after && !seen.has(page.after)) {
      seen.add(page.after);
      nextTruncated = true;
      nextAfter = page.after;
    }
    nodes.set(parentNode.id, {
      ...parentNode,
      handle: parentNode.id === startId ? page.start.handle : parentNode.handle,
      expandedOnce: true,
      truncated: nextTruncated,
      after: nextAfter,
      seenCursors: seen,
    });
  }

  const newEntriesCount = page.nodes.filter((entry) => !nodes.has(noteKey(entry))).length;
  let spawnIdx = 0;
  let refusedByCapCount = 0;
  const acceptedForBatch: GraphNode[] = [nodes.get(parentNode.id)!];

  for (const entry of page.nodes) {
    const entryId = noteKey(entry);
    const existing = nodes.get(entryId);
    if (existing) {
      // N8: heal handle on re-read; existing node stays frozen where it is and gains the edge (§3.7).
      const healed: GraphNode = {
        ...existing,
        handle: entry.handle,
        ...(entry.noteId ? { noteId: entry.noteId } : {}),
        title: entry.title,
        contentKind: entry.contentKind,
        category: entry.category,
        compartment: entry.compartment,
        visualKind: graphNodeVisualKind(entry.category, entry.contentKind),
      };
      nodes.set(entryId, healed);
      acceptedForBatch.push(healed);
    } else {
      if (nodes.size >= GRAPH_MAX_NODES) {
        refusedByCapCount += 1;
        continue;
      }
      const pos = spawnPositionBesideParent(parentNode, spawnIdx, Math.min(newEntriesCount, GRAPH_MAX_NODES));
      spawnIdx += 1;
      const computedHop: 0 | 1 | 2 =
        mode === 'depth2' && entry.depth >= 2
          ? 2
          : parentNode.hop === 0
            ? 1
            : 2;
      const docLeaf = isDocumentGraphNode(entry);
      const created: GraphNode = {
        id: entryId,
        handle: entry.handle,
        ...(entry.noteId ? { noteId: entry.noteId } : {}),
        title: entry.title,
        contentKind: entry.contentKind,
        category: entry.category,
        compartment: entry.compartment,
        visualKind: graphNodeVisualKind(entry.category, entry.contentKind),
        isDocumentLeaf: docLeaf,
        hop: computedHop,
        parentId: parentNode.id,
        references: [],
        expandedOnce: false,
        truncated: false,
        seenCursors: new Set<string>(),
        x: pos.x,
        y: pos.y,
        pinned: false,
      };
      nodes.set(entryId, created);
      acceptedForBatch.push(created);
    }

    // Every depth-1 neighbour carries its direct link direction with the queried start node.
    if (mode !== 'depth2' || entry.depth === 1) {
      if (entry.linked) addDirectedEdge(edges, nodes, parentNode.id, entryId);
      if (entry.backlinked) addDirectedEdge(edges, nodes, entryId, parentNode.id);
    }
  }

  const seedId = mode === 'focus' || !current ? startId : current.seedId;
  const seedNode = nodes.get(seedId) ?? startNode;
  const capReached = nodes.size >= GRAPH_MAX_NODES || refusedByCapCount > 0;

  return {
    state: {
      sourceId: page.sourceId || current?.sourceId || '',
      seedId,
      seedHandle: seedNode.handle,
      nodes,
      edges,
      partial: (current && mode !== 'focus' ? current.partial : false) || page.partial,
      capReached,
      depth2Loaded,
      depth2Truncated,
      depth2After,
      depth2SeenCursors: depth2Seen,
    },
    batchNodes: acceptedForBatch,
    refusedByCapCount,
  };
}

/**
 * Merges an `edges` answer into the current graph state.
 * §3.7 Never leak: edges are added ONLY when both endpoints are already
 * released nodes in `state.nodes`, and total edges never exceed 400.
 */
export function applyEdgesToGraph(
  state: GraphState,
  answer: GraphEdgesAnswer,
  sentHandleToId?: ReadonlyMap<string, string>,
): GraphState {
  const handleLookup = new Map<string, string>(sentHandleToId ?? []);
  for (const node of state.nodes.values()) {
    handleLookup.set(node.handle, node.id);
  }

  const edges = new Map<string, GraphEdge>(state.edges);
  for (const pair of answer.edges) {
    const fromId = handleLookup.get(pair.from);
    const toId = handleLookup.get(pair.to);
    if (!fromId || !toId) continue;
    addDirectedEdge(edges, state.nodes, fromId, toId);
  }

  return {
    ...state,
    edges,
    partial: state.partial || answer.partial,
  };
}

/** Builds the Worker input from the current graph state. */
export function buildLayoutInput(state: GraphState, ticks?: number): GraphLayoutInput {
  return {
    nodes: [...state.nodes.values()].map((node) => ({
      id: node.id,
      x: node.x,
      y: node.y,
      pinned: node.pinned,
    })),
    edges: [...state.edges.values()].map((edge) => ({
      source: edge.fromId,
      target: edge.toId,
    })),
    ...(ticks !== undefined ? { ticks } : {}),
  };
}

/**
 * Applies settled Worker positions and freezes every laid-out node (`pinned: true`)
 * so subsequent branch expansions never jump existing nodes.
 */
export function applyLayoutPositions(
  state: GraphState,
  positions: readonly GraphLayoutNodePosition[],
): GraphState {
  if (positions.length === 0) return state;
  const posById = new Map(positions.map((p) => [p.id, p]));
  const nodes = new Map<string, GraphNode>();
  for (const [id, node] of state.nodes) {
    const nextPos = posById.get(id);
    if (nextPos) {
      nodes.set(id, { ...node, x: nextPos.x, y: nextPos.y, pinned: true });
    } else {
      nodes.set(id, { ...node, pinned: true });
    }
  }
  return { ...state, nodes };
}

/**
 * §3.7: "Collapse removes a node's leaves that are linked to nothing else on screen."
 * The seed itself is never removed.
 */
export function collapsibleLeafIds(state: GraphState, targetId: string): string[] {
  if (!state.nodes.has(targetId)) return [];
  const otherNeighbours = new Map<string, Set<string>>();
  for (const id of state.nodes.keys()) {
    otherNeighbours.set(id, new Set<string>());
  }
  for (const edge of state.edges.values()) {
    otherNeighbours.get(edge.fromId)?.add(edge.toId);
    otherNeighbours.get(edge.toId)?.add(edge.fromId);
  }

  const removable: string[] = [];
  for (const [id, node] of state.nodes) {
    if (id === state.seedId || id === targetId) continue;
    const connected = otherNeighbours.get(id) ?? new Set<string>();
    const linkedToTarget = connected.has(targetId) || node.parentId === targetId;
    if (!linkedToTarget) continue;
    const hasOtherOnScreenLink = [...connected].some((peerId) => peerId !== targetId);
    if (!hasOtherOnScreenLink) {
      removable.push(id);
    }
  }
  return removable;
}

export function collapseGraphBranch(state: GraphState, targetId: string): GraphState {
  const leafIds = collapsibleLeafIds(state, targetId);
  if (leafIds.length === 0) return state;
  const removed = new Set(leafIds);
  const nodes = new Map<string, GraphNode>();
  for (const [id, node] of state.nodes) {
    if (removed.has(id)) continue;
    if (id === targetId) {
      nodes.set(id, {
        ...node,
        expandedOnce: id === state.seedId ? node.expandedOnce : false,
        truncated: false,
        after: undefined,
        seenCursors: new Set<string>(),
      });
    } else {
      nodes.set(id, node);
    }
  }
  const edges = new Map<string, GraphEdge>();
  for (const [k, edge] of state.edges) {
    if (!removed.has(edge.fromId) && !removed.has(edge.toId)) {
      edges.set(k, edge);
    }
  }
  return {
    ...state,
    nodes,
    edges,
    capReached: nodes.size >= GRAPH_MAX_NODES,
  };
}

/**
 * §3.7 & E899 A2: splits shown nodes into groups of 12 and pairs every two
 * groups into a single `edges` call (≤24 ≤ 25 handles per call; at 150 nodes,
 * ceil(150/12) = 13 groups → C(13, 2) = 78 calls maximum).
 */
export function buildPairwiseEdgeBatches(
  nodes: ReadonlyMap<string, GraphNode>,
): Array<{ handles: string[]; handleToId: Map<string, string> }> {
  const uniqueNodes = [...nodes.values()];
  if (uniqueNodes.length < 2) return [];

  const groups: GraphNode[][] = [];
  for (let i = 0; i < uniqueNodes.length; i += GRAPH_PAIRWISE_GROUP_SIZE) {
    groups.push(uniqueNodes.slice(i, i + GRAPH_PAIRWISE_GROUP_SIZE));
  }

  if (groups.length === 1) {
    return [dedupeHandlesForEdges(groups[0], nodes)];
  }

  const batches: Array<{ handles: string[]; handleToId: Map<string, string> }> = [];
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      batches.push(dedupeHandlesForEdges([...groups[i], ...groups[j]], nodes));
    }
  }
  return batches;
}

/**
 * Chunks an arbitrary list of loaded cluster notes (and discovered connected hubs)
 * into pairwise `POST /knowledge-contents/edges` batches (<= 25 handles per call)
 * with no 25-note or 150-note truncation, prioritizing MOC hubs first.
 */
export function buildClusterEdgeBatches(
  candidates: readonly { id: string; handle: string; visualKind?: GraphNodeVisualKind }[],
): Array<{ handles: string[]; handleToId: Map<string, string> }> {
  const ordered = [...candidates].sort((a, b) => {
    const aRank = a.visualKind === 'moc' ? 0 : a.visualKind === 'decision' ? 1 : 2;
    const bRank = b.visualKind === 'moc' ? 0 : b.visualKind === 'decision' ? 1 : 2;
    return aRank - bRank;
  });

  const seenIds = new Set<string>();
  const seenHandles = new Set<string>();
  const unique: Array<{ id: string; handle: string }> = [];
  for (const item of ordered) {
    if (!item.handle || seenIds.has(item.id) || seenHandles.has(item.handle)) continue;
    seenIds.add(item.id);
    seenHandles.add(item.handle);
    unique.push({ id: item.id, handle: item.handle });
  }
  if (unique.length < 2) return [];

  const makeBatch = (slice: readonly { id: string; handle: string }[]) => {
    const handles: string[] = [];
    const handleToId = new Map<string, string>();
    for (const entry of slice) {
      if (!handleToId.has(entry.handle)) {
        handles.push(entry.handle);
        handleToId.set(entry.handle, entry.id);
      }
      if (handles.length >= GRAPH_EDGES_BATCH_MAX) break;
    }
    return { handles, handleToId };
  };

  if (unique.length <= GRAPH_EDGES_BATCH_MAX) {
    return [makeBatch(unique)];
  }

  const groups: Array<Array<{ id: string; handle: string }>> = [];
  for (let i = 0; i < unique.length; i += GRAPH_PAIRWISE_GROUP_SIZE) {
    groups.push(unique.slice(i, i + GRAPH_PAIRWISE_GROUP_SIZE));
  }
  const batches: Array<{ handles: string[]; handleToId: Map<string, string> }> = [];
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      const batch = makeBatch([...groups[i], ...groups[j]]);
      if (batch.handles.length >= 2) {
        batches.push(batch);
      }
    }
  }
  return batches;
}

/** Bounded-concurrency runner (4 at a time for pairwise edges checks, §3.7). */
export async function runBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<boolean>,
): Promise<{ completed: number; stoppedEarly: boolean }> {
  if (items.length === 0) return { completed: 0, stoppedEarly: false };
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let completed = 0;
  let stop = false;

  async function lane(): Promise<void> {
    while (!stop) {
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex += 1;
      const keepGoing = await worker(items[current], current);
      if (!keepGoing) {
        stop = true;
        return;
      }
      completed += 1;
    }
  }

  await Promise.all(Array.from({ length: limit }, () => lane()));
  return { completed, stoppedEarly: stop };
}

export interface NodeRelationEntry {
  peer: GraphNode;
  direction: 'links to' | 'linked from' | 'links to · linked from';
}

/** Describes all on-screen directional edges incident to `nodeId`. */
export function describeNodeRelations(state: GraphState, nodeId: string): NodeRelationEntry[] {
  const outgoing = new Set<string>();
  const incoming = new Set<string>();
  for (const edge of state.edges.values()) {
    if (edge.fromId === nodeId && edge.toId !== nodeId) outgoing.add(edge.toId);
    if (edge.toId === nodeId && edge.fromId !== nodeId) incoming.add(edge.fromId);
  }
  const peerIds = new Set<string>([...outgoing, ...incoming]);
  const entries: NodeRelationEntry[] = [];
  for (const peerId of peerIds) {
    const peer = state.nodes.get(peerId);
    if (!peer) continue;
    const isOut = outgoing.has(peerId);
    const isIn = incoming.has(peerId);
    entries.push({
      peer,
      direction: isOut && isIn ? 'links to · linked from' : isOut ? 'links to' : 'linked from',
    });
  }
  return entries.sort((a, b) => a.peer.title.localeCompare(b.peer.title));
}

/** Whether a node can request an initial Expand or a subsequent "More neighbours" page. */
export function nodeExpandAction(
  state: GraphState,
  node: GraphNode,
): { kind: 'none' } | { kind: 'expand' | 'more'; label: string; disabled: boolean; reason?: 'cap' | 'hops' } {
  if (node.isDocumentLeaf) return { kind: 'none' };
  const isAtCap = state.nodes.size >= GRAPH_MAX_NODES;
  if (node.hop >= GRAPH_MAX_HOPS && !node.expandedOnce) {
    return {
      kind: 'expand',
      label: 'Expand',
      disabled: true,
      reason: isAtCap ? 'cap' : 'hops',
    };
  }
  if (!node.expandedOnce) {
    return {
      kind: 'expand',
      label: 'Expand',
      disabled: isAtCap,
      ...(isAtCap ? { reason: 'cap' } : {}),
    };
  }
  if (node.truncated && node.after) {
    return {
      kind: 'more',
      label: 'More neighbours',
      disabled: isAtCap,
      ...(isAtCap ? { reason: 'cap' } : {}),
    };
  }
  if (isAtCap) {
    return { kind: 'expand', label: 'Expand', disabled: true, reason: 'cap' };
  }
  return { kind: 'none' };
}
// ── KV-G6b+TAB & KV-G7b: Vault Graph Overview Clusters, Galaxy Sizing & Drill-Down Model ──

export const GRAPH_OVERVIEW_CLUSTER_CAP = 60;
export const GRAPH_OVERVIEW_CLUSTER_EDGES_CAP = 240;
export const GRAPH_OVERVIEW_COUNT_MAX = 1_000_000;
export const GRAPH_OVERVIEW_NOTES_PAGE = 24;
export const GRAPH_OVERVIEW_GROUPS = ['compartment', 'category', 'moc'] as const;
export type OverviewGroupKind = (typeof GRAPH_OVERVIEW_GROUPS)[number];
export const GRAPH_CLUSTER_ORDERS = ['count_desc', 'label_asc'] as const;
export type ClusterOrderKind = (typeof GRAPH_CLUSTER_ORDERS)[number];
export const GRAPH_CLUSTER_KINDS = ['all', 'project', 'group', 'repository', 'personal', 'shared'] as const;
export type ClusterKindFilter = (typeof GRAPH_CLUSTER_KINDS)[number];

/** Exact Amendment v2 §3.1 & CHECK-v2 Note 2 pre-G6a inline fallback copy. */
export const GRAPH_PRE_G6A_BANNER_TEXT =
  'Overview is available after the source update — pick a note from Search or Browse to open its local graph';
export const GRAPH_TRUNCATED_CLUSTERS_TEXT =
  'Showing the first 60 readable clusters — narrow by area or open Browse to inspect further.';
export const GRAPH_LOCAL_PENDING_TEXT =
  'Local note subgraphs unlock once this source enables neighbourhood and edge reads — notes open in the reader meanwhile.';
export const GRAPH_LIST_UNSUPPORTED_TEXT =
  'Cluster overview is unavailable for this source — pick a note from Search or Browse to open its local graph.';

export interface OverviewClusterItem {
  clusterId: string;
  kind: OverviewGroupKind;
  label: string;
  category?: string | null;
  compartment?: string | null;
  noteCount?: number;
  documentCount?: number;
  mocCount?: number;
  compartmentKind?: string;
  lastUpdatedAt?: string;
}

export interface OverviewClusterEdge {
  from: string;
  to: string;
  weight: number;
}

export interface OverviewNoteItem {
  handle: string;
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
  snippet?: string;
}

export interface GraphOverviewPage {
  sourceId: string;
  clusters: OverviewClusterItem[];
  truncatedClusters: boolean;
  totalClusters?: number;
  clusterAfter?: string;
  orphanCount?: number;
  clusterEdges?: OverviewClusterEdge[];
  notes: OverviewNoteItem[];
  truncated: boolean;
  after?: string;
  partial: boolean;
}

export type GraphOverviewOutcome =
  | { ok: true; page: GraphOverviewPage }
  | { ok: false; preG6a: true; code: string; failure: KnowledgeFailure }
  | { ok: false; preG6a: false; code?: string; failure: KnowledgeFailure };

export interface ClusterNotesPage {
  sourceId: string;
  notes: OverviewNoteItem[];
  truncated: boolean;
  after?: string;
  partial: boolean;
}

export type ClusterNotesOutcome =
  | { ok: true; page: ClusterNotesPage }
  | { ok: false; code?: string; failure: KnowledgeFailure };

/**
 * CHECK-v2 Note 2: Pre-G6a RelayBrain rejects `group` with `400 invalid_request`,
 * which Core's `KnowledgeNotesRelay` maps to `source_protocol_error`. Key the
 * inline pre-G6a fallback banner on `source_protocol_error` (and `invalid_request`).
 */
export function isPreG6aOverviewRefusal(code: unknown): code is string {
  return code === 'source_protocol_error' || code === 'invalid_request';
}

function parseBoundedInt(value: unknown, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

function parseOverviewCluster(raw: unknown): OverviewClusterItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if ('handle' in v || 'ref' in v || 'noteId' in v || 'count' in v) return null;
  if (typeof v.clusterId !== 'string' || !v.clusterId.startsWith('cluster:') || v.clusterId.length > 200) return null;
  if (typeof v.kind !== 'string' || !(GRAPH_OVERVIEW_GROUPS as readonly string[]).includes(v.kind)) return null;
  if (typeof v.label !== 'string' || v.label.trim().length === 0) return null;
  const category = v.category === undefined || v.category === null || typeof v.category === 'string' ? (v.category as string | null | undefined) : null;
  const compartment = v.compartment === undefined || v.compartment === null || typeof v.compartment === 'string' ? (v.compartment as string | null | undefined) : null;
  const noteCount = parseBoundedInt(v.noteCount, 1, GRAPH_OVERVIEW_COUNT_MAX);
  if (noteCount === null) return null;
  const documentCount = parseBoundedInt(v.documentCount, 0, GRAPH_OVERVIEW_COUNT_MAX);
  if (documentCount === null) return null;
  const mocCount = parseBoundedInt(v.mocCount, 0, GRAPH_OVERVIEW_COUNT_MAX);
  if (mocCount === null) return null;
  const compartmentKind = typeof v.compartmentKind === 'string' && v.compartmentKind.trim() ? v.compartmentKind : undefined;
  const lastUpdatedAt = typeof v.lastUpdatedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.lastUpdatedAt) ? v.lastUpdatedAt : undefined;
  return {
    clusterId: v.clusterId,
    kind: v.kind as OverviewGroupKind,
    label: unescapeGraphDisplayTitle(v.label),
    ...(category !== undefined ? { category } : {}),
    ...(compartment !== undefined ? { compartment } : {}),
    ...(noteCount !== undefined ? { noteCount } : {}),
    ...(documentCount !== undefined ? { documentCount } : {}),
    ...(mocCount !== undefined ? { mocCount } : {}),
    ...(compartmentKind !== undefined ? { compartmentKind } : {}),
    ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
  };
}

function parseOverviewNote(raw: unknown): OverviewNoteItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const comp = v.compartment as Record<string, unknown> | null;
  if (
    typeof v.handle !== 'string' ||
    !v.handle ||
    typeof v.title !== 'string' ||
    typeof v.contentKind !== 'string' ||
    typeof v.category !== 'string' ||
    !comp ||
    typeof comp !== 'object' ||
    typeof comp.id !== 'string'
  ) {
    return null;
  }
  const cleanSnippet = typeof v.snippet === 'string' ? unwrapKnowledgeSentinels(v.snippet) : '';
  return {
    handle: v.handle,
    ...(typeof v.noteId === 'string' && v.noteId ? { noteId: v.noteId } : {}),
    title: unescapeGraphDisplayTitle(v.title),
    contentKind: v.contentKind,
    category: v.category,
    compartment: {
      id: comp.id,
      ...(typeof comp.label === 'string' ? { label: comp.label } : {}),
    },
    ...(cleanSnippet ? { snippet: cleanSnippet } : {}),
  };
}

function extractOverviewCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const r = body as Record<string, unknown>;
  if (typeof r.code === 'string') return r.code;
  if (typeof r.refused === 'string') return r.refused;
  if (typeof r.error === 'string') return r.error;
  return undefined;
}

export async function loadGraphOverview(input: {
  sourceId: string;
  group: OverviewGroupKind;
  order?: 'title' | 'path';
  after?: string;
  clustersOnly?: boolean;
  clusterOrder?: ClusterOrderKind;
  clusterKind?: ClusterKindFilter;
  clusterQuery?: string;
  clusterAfter?: string;
  signal?: AbortSignal;
}): Promise<GraphOverviewOutcome> {
  const trimmedQuery = input.clusterQuery?.trim();
  const params = new URLSearchParams({
    sourceId: input.sourceId,
    group: input.group,
    order: input.order ?? 'title',
    ...(input.after ? { after: input.after } : {}),
    ...(input.clustersOnly ? { clustersOnly: 'true' } : {}),
    ...(input.clusterOrder ? { clusterOrder: input.clusterOrder } : {}),
    ...(input.clusterKind && input.group === 'compartment' ? { clusterKind: input.clusterKind } : {}),
    ...(trimmedQuery ? { clusterQuery: trimmedQuery } : {}),
    ...(input.clusterAfter ? { clusterAfter: input.clusterAfter } : {}),
  });
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-notes?${params.toString()}`, { signal: input.signal });
  } catch {
    return { ok: false, preG6a: false, failure: unreachableFailure() };
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const code = extractOverviewCode(body);
    const failure = classifyKnowledgeFailure(response.status, body, 'read');
    if (isPreG6aOverviewRefusal(code)) {
      return { ok: false, preG6a: true, code, failure };
    }
    return { ok: false, preG6a: false, ...(code ? { code } : {}), failure };
  }
  if (!body || body.status !== 'list' || !Array.isArray(body.clusters) || !Array.isArray(body.notes)) {
    return {
      ok: false,
      preG6a: true,
      code: 'source_protocol_error',
      failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
    };
  }
  if (body.clusters.length > GRAPH_OVERVIEW_CLUSTER_CAP || body.notes.length > GRAPH_OVERVIEW_NOTES_PAGE) {
    return {
      ok: false,
      preG6a: false,
      code: 'source_protocol_error',
      failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
    };
  }
  const clusters: OverviewClusterItem[] = [];
  const clusterIdSet = new Set<string>();
  for (const item of body.clusters) {
    const parsed = parseOverviewCluster(item);
    if (!parsed || clusterIdSet.has(parsed.clusterId)) {
      return {
        ok: false,
        preG6a: false,
        code: 'source_protocol_error',
        failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
      };
    }
    clusterIdSet.add(parsed.clusterId);
    clusters.push(parsed);
  }
  const orphanCount = parseBoundedInt(body.orphanCount, 0, GRAPH_OVERVIEW_COUNT_MAX);
  if (orphanCount === null) {
    return {
      ok: false,
      preG6a: false,
      code: 'source_protocol_error',
      failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
    };
  }
  let clusterEdges: OverviewClusterEdge[] | undefined;
  if (body.clusterEdges !== undefined) {
    if (!Array.isArray(body.clusterEdges) || body.clusterEdges.length > GRAPH_OVERVIEW_CLUSTER_EDGES_CAP) {
      return {
        ok: false,
        preG6a: false,
        code: 'source_protocol_error',
        failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
      };
    }
    clusterEdges = [];
    const seenEdgePairs = new Set<string>();
    for (const rawEdge of body.clusterEdges) {
      if (!rawEdge || typeof rawEdge !== 'object' || Array.isArray(rawEdge)) {
        return {
          ok: false,
          preG6a: false,
          code: 'source_protocol_error',
          failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
        };
      }
      const e = rawEdge as Record<string, unknown>;
      const weight = parseBoundedInt(e.weight, 1, GRAPH_OVERVIEW_COUNT_MAX);
      if (
        typeof e.from !== 'string' ||
        typeof e.to !== 'string' ||
        !clusterIdSet.has(e.from) ||
        !clusterIdSet.has(e.to) ||
        !(e.from < e.to) ||
        weight === undefined ||
        weight === null
      ) {
        return {
          ok: false,
          preG6a: false,
          code: 'source_protocol_error',
          failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
        };
      }
      const pairKey = `${e.from}\u0000${e.to}`;
      if (seenEdgePairs.has(pairKey)) {
        return {
          ok: false,
          preG6a: false,
          code: 'source_protocol_error',
          failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
        };
      }
      seenEdgePairs.add(pairKey);
      clusterEdges.push({ from: e.from, to: e.to, weight });
    }
  }
  const notes: OverviewNoteItem[] = [];
  for (const item of body.notes) {
    const parsed = parseOverviewNote(item);
    if (!parsed) {
      return {
        ok: false,
        preG6a: false,
        code: 'source_protocol_error',
        failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
      };
    }
    notes.push(parsed);
  }
  const totalClusters = parseBoundedInt(body.totalClusters, 0, GRAPH_OVERVIEW_COUNT_MAX);
  if (totalClusters === null) {
    return {
      ok: false,
      preG6a: false,
      code: 'source_protocol_error',
      failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read'),
    };
  }
  const clusterAfter = body.truncatedClusters === true && typeof body.clusterAfter === 'string' && body.clusterAfter
    ? body.clusterAfter
    : undefined;
  const retrieval = body.retrieval as { status?: unknown } | undefined;
  return {
    ok: true,
    page: {
      sourceId: typeof body.sourceId === 'string' ? body.sourceId : input.sourceId,
      clusters,
      truncatedClusters: body.truncatedClusters === true,
      ...(totalClusters !== undefined ? { totalClusters } : {}),
      ...(clusterAfter !== undefined ? { clusterAfter } : {}),
      ...(orphanCount !== undefined ? { orphanCount } : {}),
      ...(clusterEdges !== undefined ? { clusterEdges } : {}),
      notes,
      truncated: body.truncated === true,
      ...(body.truncated === true && typeof body.after === 'string' ? { after: body.after } : {}),
      partial: retrieval?.status === 'partial',
    },
  };
}

export const GRAPH_GALAXY_MAX_NODES = 1000;
export const GRAPH_LOAD_ALL_MAX_BATCH = 1000;
export const GRAPH_CLUSTER_BATCH_SIZE = 50;
export const GRAPH_CLUSTER_BATCH_MAX_PAGES = 3;
export const GRAPH_MAX_CONCURRENT_LIST_FETCHES = 2;

export async function loadClusterNotes(input: {
  sourceId: string;
  cluster: OverviewClusterItem;
  after?: string;
  noteType?: 'moc';
  signal?: AbortSignal;
}): Promise<ClusterNotesOutcome> {
  const params = new URLSearchParams({ sourceId: input.sourceId, order: 'title' });
  if (input.cluster.kind === 'compartment') {
    const comp =
      input.cluster.compartment ??
      (input.cluster.clusterId.startsWith('cluster:compartment:')
        ? input.cluster.clusterId.slice('cluster:compartment:'.length)
        : '');
    if (comp) params.set('compartment', comp);
    if (input.noteType === 'moc') params.set('type', 'moc');
  } else if (input.cluster.kind === 'category') {
    const cat =
      input.cluster.category ??
      (input.cluster.category === undefined && input.cluster.clusterId.startsWith('cluster:category:')
        ? input.cluster.clusterId.slice('cluster:category:'.length)
        : '');
    if (cat) params.set('category', cat);
    if (input.noteType === 'moc') params.set('type', 'moc');
  } else {
    params.set('type', 'moc');
    if (input.cluster.compartment) params.set('compartment', input.cluster.compartment);
  }
  if (input.after) params.set('after', input.after);

  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/knowledge-notes?${params.toString()}`, { signal: input.signal });
  } catch {
    return { ok: false, failure: unreachableFailure() };
  }
  let body: Record<string, unknown> | null = null;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const code = extractOverviewCode(body);
    return { ok: false, ...(code ? { code } : {}), failure: classifyKnowledgeFailure(response.status, body, 'read') };
  }
  if (!body || body.status !== 'list' || !Array.isArray(body.notes) || body.notes.length > GRAPH_CLUSTER_BATCH_SIZE) {
    return { ok: false, code: 'source_protocol_error', failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read') };
  }
  const notes: OverviewNoteItem[] = [];
  for (const item of body.notes) {
    const parsed = parseOverviewNote(item);
    if (!parsed) {
      return { ok: false, code: 'source_protocol_error', failure: classifyKnowledgeFailure(502, { code: 'source_protocol_error' }, 'read') };
    }
    notes.push(parsed);
  }
  const retrieval = body.retrieval as { status?: unknown } | undefined;
  return {
    ok: true,
    page: {
      sourceId: typeof body.sourceId === 'string' ? body.sourceId : input.sourceId,
      notes,
      truncated: body.truncated === true,
      ...(body.truncated === true && typeof body.after === 'string' ? { after: body.after } : {}),
      partial: retrieval?.status === 'partial',
    },
  };
}

export interface OverviewClusterLayoutPoint {
  cluster: OverviewClusterItem;
  x: number;
  y: number;
  radius: number;
}

export interface GalaxySatelliteDot {
  key: string;
  kind: 'note' | 'document' | 'moc';
  x: number;
  y: number;
  r: number;
}

export interface GalaxyOrphanRing {
  ringRadius: number;
  totalOrphans: number;
  dots: Array<{ key: string; x: number; y: number; r: number }>;
}

const GALAXY_GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

function stableHashOffset(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 628) / 100;
}

/**
 * Scales hub disc radius proportionally by `Math.sqrt(noteCount)` so larger
 * saves/topic maps stand out visually at a glance; falls back cleanly to 22
 * when `noteCount` is absent (pre-G7a sources).
 */
export function overviewClusterRadius(cluster: Pick<OverviewClusterItem, 'noteCount'>): number {
  if (cluster.noteCount === undefined) return 22;
  return Math.round((16 + Math.min(36, Math.sqrt(Math.max(1, cluster.noteCount)) * 2.2)) * 10) / 10;
}

/** Outer orbital satellite spread radius around a cluster hub. */
export function clusterCloudRadius(cluster: Pick<OverviewClusterItem, 'noteCount'>): number {
  if (cluster.noteCount === undefined) return 16;
  return Math.round((12 + Math.min(34, Math.sqrt(Math.max(1, cluster.noteCount)) * 2.4)) * 10) / 10;
}

/**
 * Deterministic galaxy overview layout for 1..60 reader-visible clusters.
 * Scales node collision bounds by `Math.sqrt(noteCount)` and pulls linked
 * hubs together via `clusterEdges`.
 */
export function layoutOverviewClusters(
  clusters: readonly OverviewClusterItem[],
  width = 960,
  height = 560,
  clusterEdges: readonly OverviewClusterEdge[] = [],
): OverviewClusterLayoutPoint[] {
  const capped = clusters.slice(0, GRAPH_OVERVIEW_CLUSTER_CAP);
  if (capped.length === 0) return [];
  const positions = computeGalaxyOverviewLayout({
    nodes: capped.map((cluster) => ({
      id: cluster.clusterId,
      radius: overviewClusterRadius(cluster),
      cloudRadius: clusterCloudRadius(cluster),
    })),
    edges: clusterEdges,
    width,
    height,
  });
  const byId = new Map(positions.map((pos) => [pos.id, pos]));
  return capped.map((cluster) => {
    const pos = byId.get(cluster.clusterId);
    return {
      cluster,
      x: pos?.x ?? width / 2,
      y: pos?.y ?? height / 2,
      radius: overviewClusterRadius(cluster),
    };
  });
}

/**
 * Representative orbital satellite dots (violet notes, cyan documents, emerald MOCs)
 * clustered around a hub proportionally to its readable counts, bounded for smooth DOM perf.
 */
export function clusterSatellites(
  point: OverviewClusterLayoutPoint,
  maxPerHub = 26,
): GalaxySatelliteDot[] {
  const { cluster, x, y, radius } = point;
  const noteCount = cluster.noteCount;
  const total =
    noteCount === undefined
      ? 5
      : Math.min(maxPerHub, Math.max(3, Math.round(Math.sqrt(noteCount) * 2.2)));
  const docTotal = Math.max(0, cluster.documentCount ?? 0);
  const mocTotal = Math.max(0, cluster.mocCount ?? 0);
  const denom = Math.max(1, noteCount ?? total);
  const docDots = noteCount !== undefined && docTotal > 0 ? Math.min(total, Math.max(1, Math.round((docTotal / denom) * total))) : 0;
  const remainingAfterDoc = Math.max(0, total - docDots);
  const mocDots = noteCount !== undefined && mocTotal > 0 ? Math.min(remainingAfterDoc, Math.max(1, Math.round((mocTotal / denom) * total))) : 0;

  const phase = stableHashOffset(cluster.clusterId);
  const dots: GalaxySatelliteDot[] = [];
  for (let i = 0; i < total; i += 1) {
    const kind: GalaxySatelliteDot['kind'] = i < docDots ? 'document' : i < docDots + mocDots ? 'moc' : 'note';
    const dist = radius + 9 + Math.sqrt(i + 1) * 5.2;
    const angle = phase + i * GALAXY_GOLDEN_ANGLE;
    dots.push({
      key: `${cluster.clusterId}:sat:${i}`,
      kind,
      x: Math.round((x + Math.cos(angle) * dist) * 10) / 10,
      y: Math.round((y + Math.sin(angle) * dist) * 10) / 10,
      r: kind === 'moc' ? 3.2 : kind === 'document' ? 2.8 : 2.3,
    });
  }
  return dots;
}

/**
 * Outer concentric ring of unlinked/orphan note dots surrounding the cluster galaxy
 * when `orphanCount > 0`.
 */
export function galaxyOrphanRing(
  points: readonly OverviewClusterLayoutPoint[],
  orphanCount: number | undefined,
  cx: number,
  cy: number,
): GalaxyOrphanRing | null {
  if (!orphanCount || orphanCount <= 0) return null;
  let maxExtent = 160;
  for (const pt of points) {
    const extent = Math.hypot(pt.x - cx, pt.y - cy) + pt.radius + clusterCloudRadius(pt.cluster) + 26;
    if (extent > maxExtent) maxExtent = extent;
  }
  const ringRadius = Math.round(Math.max(210, maxExtent + 44));
  const dotCount = Math.min(160, orphanCount);
  const dots: Array<{ key: string; x: number; y: number; r: number }> = [];
  for (let i = 0; i < dotCount; i += 1) {
    const angle = (2 * Math.PI * i) / dotCount - Math.PI / 2;
    const jitter = ((i * 37) % 13) - 6;
    const r = ringRadius + jitter;
    dots.push({
      key: `orphan:${i}`,
      x: Math.round((cx + Math.cos(angle) * r) * 10) / 10,
      y: Math.round((cy + Math.sin(angle) * r) * 10) / 10,
      r: i % 5 === 0 ? 2.6 : 2.0,
    });
  }
  return { ringRadius, totalOrphans: orphanCount, dots };
}

/** Computes a centered SVG plane camera transform fitting `bounds` inside the viewport. */
export function fitCameraToBounds(
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
  viewportWidth: number,
  viewportHeight: number,
  minScale = 0.25,
  maxScale = 3.5,
): { x: number; y: number; scale: number } {
  const spanX = Math.max(160, bounds.maxX - bounds.minX);
  const spanY = Math.max(160, bounds.maxY - bounds.minY);
  const fitScale = Math.min(
    Math.min(1.45, maxScale),
    Math.max(minScale, Math.min((viewportWidth - 72) / spanX, (viewportHeight - 72) / spanY)),
  );
  const midX = (bounds.minX + bounds.maxX) / 2 - viewportWidth / 2;
  const midY = (bounds.minY + bounds.maxY) / 2 - viewportHeight / 2;
  return {
    x: Math.round(-midX * fitScale),
    y: Math.round(-midY * fitScale),
    scale: Math.round(fitScale * 1000) / 1000,
  };
}

// ── KV-G8: Cursor-Centered Wheel Zoom, Containment Bubble & Screen-Space AABB Label Culling ──

/**
 * Computes the next `{ x, y, scale }` camera state when zooming by `factor`
 * around `(cursorScreenX, cursorScreenY)` in viewBox coordinates so the world
 * point under the cursor remains stationary.
 */
/**
 * Maps a DOM `(clientX, clientY)` point into `<svg viewBox="0 0 W H">` coordinates,
 * accounting for `preserveAspectRatio="xMidYMid meet"` uniform scaling and letterboxing.
 */
export function clientPointToSvgViewBox(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number } | null | undefined,
  viewBoxWidth: number,
  viewBoxHeight: number,
): { x: number; y: number } {
  if (rect && rect.width > 0 && rect.height > 0) {
    const scale = Math.min(rect.width / viewBoxWidth, rect.height / viewBoxHeight);
    if (scale > 0 && Number.isFinite(scale)) {
      const renderedWidth = viewBoxWidth * scale;
      const renderedHeight = viewBoxHeight * scale;
      const offsetX = (rect.width - renderedWidth) / 2;
      const offsetY = (rect.height - renderedHeight) / 2;
      const x = (clientX - rect.left - offsetX) / scale;
      const y = (clientY - rect.top - offsetY) / scale;
      return {
        x: Math.max(0, Math.min(viewBoxWidth, Math.round(x * 100) / 100)),
        y: Math.max(0, Math.min(viewBoxHeight, Math.round(y * 100) / 100)),
      };
    }
  }
  if (
    Number.isFinite(clientX) &&
    Number.isFinite(clientY) &&
    (clientX !== 0 || clientY !== 0)
  ) {
    return { x: clientX, y: clientY };
  }
  return { x: viewBoxWidth / 2, y: viewBoxHeight / 2 };
}

export function zoomCameraAtCursor(
  camera: { x: number; y: number; scale: number },
  factor: number,
  cursorScreenX: number,
  cursorScreenY: number,
  viewportWidth = 960,
  viewportHeight = 560,
  minScale = 0.25,
  maxScale = 3.5,
): { x: number; y: number; scale: number } {
  const nextScale = Math.min(
    maxScale,
    Math.max(minScale, Math.round(camera.scale * factor * 1000) / 1000),
  );
  if (nextScale === camera.scale) return camera;
  const cx = viewportWidth / 2;
  const cy = viewportHeight / 2;
  const ratio = nextScale / camera.scale;
  const nextX =
    Math.round(((cursorScreenX - cx) - (cursorScreenX - cx - camera.x) * ratio) * 100) / 100;
  const nextY =
    Math.round(((cursorScreenY - cy) - (cursorScreenY - cy - camera.y) * ratio) * 100) / 100;
  return { x: nextX, y: nextY, scale: nextScale };
}

/**
 * Computes the translucent containment bubble radius enclosing an expanded hub
 * and all of its currently expanded child notes on the canvas.
 */
export function computeHubContainmentBubble(
  hub: { x: number; y: number; radius: number },
  children: readonly { x: number; y: number }[],
): { cx: number; cy: number; radius: number } {
  if (children.length === 0) {
    return { cx: hub.x, cy: hub.y, radius: hub.radius + 20 };
  }
  let maxDist = hub.radius + 36;
  for (const child of children) {
    const dist = Math.hypot(child.x - hub.x, child.y - hub.y) + 24;
    if (dist > maxDist) maxDist = dist;
  }
  const countGrowth = Math.sqrt(children.length) * 12;
  const radius = Math.round(Math.max(maxDist, hub.radius + 32 + countGrowth) * 10) / 10;
  return { cx: hub.x, cy: hub.y, radius };
}

export type GraphLabelPriorityTier =
  | 'hovered'
  | 'selected'
  | 'match'
  | 'neighbour'
  | 'hub'
  | 'moc'
  | 'highDegree'
  | 'leaf';

export interface GraphLabelCandidate {
  id: string;
  text: string;
  worldX: number;
  worldY: number;
  tier: GraphLabelPriorityTier;
  weight?: number;
  fontSizePx?: number;
}

export interface GraphLabelAABB {
  id: string;
  tier: GraphLabelPriorityTier;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Priority rank matching KV-G8 specification:
 * `hovered/tapped/focused > selected > search match > selection neighbours > hubs > MOCs/subnodes > high-degree/task notes > leaf notes`.
 */
export function labelPriorityRank(tier: GraphLabelPriorityTier): number {
  switch (tier) {
    case 'hovered':
      return 70;
    case 'selected':
      return 60;
    case 'match':
      return 50;
    case 'neighbour':
      return 45;
    case 'hub':
      return 40;
    case 'moc':
      return 30;
    case 'highDegree':
      return 20;
    case 'leaf':
      return 10;
  }
}

/**
 * E1235 label rule for note and reference nodes: titles are hidden by default.
 * A title is shown only while its node is hovered, touch-tapped or keyboard
 * focused (`hovered`), selected (`selected`), a search match (`match`), or a
 * direct neighbour of the selected node (`neighbour`). Returns null when the
 * label stays hidden. Hub (cluster) labels are not governed by this rule.
 *
 * Neighbours of the selection were chosen over a zoom threshold: zooming in on
 * a dense area brings the overlap back, while the selection's neighbourhood is
 * bounded, meaningful and still runs through the AABB collision cull.
 */
export function resolveGraphNodeLabelTier(state: {
  hovered?: boolean;
  focused?: boolean;
  selected?: boolean;
  match?: boolean;
  neighbourOfSelection?: boolean;
}): GraphLabelPriorityTier | null {
  if (state.hovered || state.focused) return 'hovered';
  if (state.selected) return 'selected';
  if (state.match) return 'match';
  if (state.neighbourOfSelection) return 'neighbour';
  return null;
}

export function computeScreenLabelAABB(
  candidate: GraphLabelCandidate,
  camera: { x: number; y: number; scale: number },
  viewportWidth = 960,
  viewportHeight = 560,
): GraphLabelAABB {
  const cx = viewportWidth / 2;
  const cy = viewportHeight / 2;
  const sx = cx + camera.x + (candidate.worldX - cx) * camera.scale;
  const sy = cy + camera.y + (candidate.worldY - cy) * camera.scale;
  const charCount = Math.max(1, Array.from(candidate.text).length);
  const fontPx = candidate.fontSizePx ?? 12;
  const charWidth = fontPx * 0.62;
  const scaleFactor = Math.max(1, Math.min(2.2, camera.scale * 0.85));
  const halfW = ((charCount * charWidth + 14) * scaleFactor) / 2;
  const halfH = ((fontPx + 6) * scaleFactor) / 2;
  return {
    id: candidate.id,
    tier: candidate.tier,
    minX: Math.round((sx - halfW) * 10) / 10,
    minY: Math.round((sy - halfH) * 10) / 10,
    maxX: Math.round((sx + halfW) * 10) / 10,
    maxY: Math.round((sy + halfH) * 10) / 10,
  };
}

export function aabbOverlaps(a: GraphLabelAABB, b: GraphLabelAABB, margin = 2): boolean {
  return !(
    a.maxX + margin <= b.minX ||
    b.maxX + margin <= a.minX ||
    a.maxY + margin <= b.minY ||
    b.maxY + margin <= a.minY
  );
}

/**
 * Deterministically culls overlapping SVG `<text>` labels in screen space
 * strictly following the priority order:
 * `hovered/tapped/focused > selected > search match > selection neighbours > hubs > MOCs/subnodes > high-degree/task notes > leaf notes`.
 */
export function cullOverlappingGraphLabels(
  candidates: readonly GraphLabelCandidate[],
  camera: { x: number; y: number; scale: number },
  viewportWidth = 960,
  viewportHeight = 560,
): {
  visibleIds: Set<string>;
  acceptedBoxes: GraphLabelAABB[];
  boxesById: Map<string, GraphLabelAABB>;
} {
  const sorted = [...candidates].sort((a, b) => {
    const rankDiff = labelPriorityRank(b.tier) - labelPriorityRank(a.tier);
    if (rankDiff !== 0) return rankDiff;
    const weightDiff = (b.weight ?? 0) - (a.weight ?? 0);
    if (weightDiff !== 0) return weightDiff;
    return a.id.localeCompare(b.id);
  });

  const visibleIds = new Set<string>();
  const acceptedBoxes: GraphLabelAABB[] = [];
  const boxesById = new Map<string, GraphLabelAABB>();

  for (const candidate of sorted) {
    if (!candidate.text || candidate.text.trim().length === 0) continue;
    // Leaf notes hide below 0.7x zoom unless elevated to higher priority tier (hovered/selected/match)
    if (candidate.tier === 'leaf' && camera.scale < 0.7) continue;
    const box = computeScreenLabelAABB(candidate, camera, viewportWidth, viewportHeight);
    const collides = acceptedBoxes.some((existing) => aabbOverlaps(box, existing));
    if (!collides) {
      visibleIds.add(candidate.id);
      acceptedBoxes.push(box);
      boxesById.set(candidate.id, box);
    }
  }

  return { visibleIds, acceptedBoxes, boxesById };
}

/**
 * F14 Line 6 (`1fd5de08` / `2085210`): client-side node-kind & edge-layer filters
 * applied over already reader-scoped graph data (never triggers extra fetches).
 */
export type MapNodeKindFilter = Record<GraphNodeVisualKind, boolean> & {
  reference: boolean;
};

export interface MapEdgeLayerFilter {
  outgoing: boolean;
  backlink: boolean;
  mutual: boolean;
  cluster: boolean;
}

export interface MapLayerFilters {
  kinds: MapNodeKindFilter;
  edges: MapEdgeLayerFilter;
}

export const DEFAULT_MAP_LAYER_FILTERS: MapLayerFilters = {
  kinds: {
    moc: true,
    decision: true,
    note: true,
    document: true,
    reference: true,
  },
  edges: {
    outgoing: true,
    backlink: true,
    mutual: true,
    cluster: true,
  },
};

export function createDefaultMapLayerFilters(): MapLayerFilters {
  return {
    kinds: { ...DEFAULT_MAP_LAYER_FILTERS.kinds },
    edges: { ...DEFAULT_MAP_LAYER_FILTERS.edges },
  };
}

export function countActiveMapLayerFilters(
  filters: MapLayerFilters,
  includeClusterLayer = false,
): { active: number; total: number } {
  const kindVals = Object.values(filters.kinds);
  const edgeVals = includeClusterLayer
    ? [filters.edges.outgoing, filters.edges.backlink, filters.edges.mutual, filters.edges.cluster]
    : [filters.edges.outgoing, filters.edges.backlink, filters.edges.mutual];
  const all = [...kindVals, ...edgeVals];
  return {
    active: all.filter(Boolean).length,
    total: all.length,
  };
}

export function isDefaultMapLayerFilters(
  filters: MapLayerFilters,
  includeClusterLayer = false,
): boolean {
  const { active, total } = countActiveMapLayerFilters(filters, includeClusterLayer);
  return active === total;
}

export type DirectedEdgeRole = 'outgoing' | 'backlink' | 'mutual';

/**
 * Classify a directed graph edge (`fromId -> toId`) relative to `focusNodeId`
 * (using mutual edges when `reverseExists` is true). When `focusNodeId` is
 * absent or neither endpoint is focused, outbound direction defaults to `'outgoing'`.
 */
export function classifyEdgeDirectionForSelection(
  edge: { fromId: string; toId: string },
  focusNodeId: string | null | undefined,
  hasReverseEdge: boolean,
): DirectedEdgeRole {
  if (hasReverseEdge) return 'mutual';
  if (focusNodeId && edge.toId === focusNodeId && edge.fromId !== focusNodeId) {
    return 'backlink';
  }
  return 'outgoing';
}

export function edgeMatchesLayerFilter(
  role: DirectedEdgeRole,
  edgesFilter: MapEdgeLayerFilter,
): boolean {
  switch (role) {
    case 'mutual':
      return edgesFilter.mutual;
    case 'backlink':
      return edgesFilter.backlink;
    case 'outgoing':
      return edgesFilter.outgoing;
  }
}
