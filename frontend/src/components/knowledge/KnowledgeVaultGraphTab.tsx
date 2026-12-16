import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  Compass,
  ExternalLink,
  Eye,
  GitBranch,
  Maximize2,
  Minimize2,
  Plus,
  RotateCcw,
  Search,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { IconButton } from '../ui/IconButton';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { Select } from '../ui/Select';
import { KnowledgeGraphFiltersPopover } from './KnowledgeGraphFiltersPopover';
import { KnowledgeNodeViewerRelations } from './KnowledgeNodeViewer';
import { KnowledgeReader, type KnowledgeReaderItem } from './KnowledgeReader';
import type { MinimalGraphWorker } from './knowledgeGraphWorkerClient';
import {
  compartmentLabel,
  failureMessage,
  noteKey,
  type KnowledgeCompartment,
  type KnowledgeFailure,
  type KnowledgeSource,
} from './knowledgeModel';
import { referencePath, referenceProvenanceText } from './knowledgeNotes';
import { knowledgeReadPath, loadNoteBacklinks } from './knowledgeRead';
import { cleanKnowledgeTitle, unwrapKnowledgeSentinels } from './knowledgeSentinels';
import {
  GRAPH_CLUSTER_BATCH_MAX_PAGES,
  GRAPH_CLUSTER_BATCH_SIZE,
  GRAPH_GALAXY_MAX_NODES,
  GRAPH_LIST_UNSUPPORTED_TEXT,
  GRAPH_LOAD_ALL_MAX_BATCH,
  GRAPH_LOCAL_PENDING_TEXT,
  GRAPH_MAX_CONCURRENT_LIST_FETCHES,
  GRAPH_MAX_EDGES,
  GRAPH_NOT_AVAILABLE_YET_TEXT,
  GRAPH_OVERVIEW_GROUPS,
  GRAPH_OVERVIEW_NOTES_PAGE,
  GRAPH_PAIRWISE_CONCURRENCY,
  GRAPH_PARTIAL_TEXT,
  GRAPH_PRE_G6A_BANNER_TEXT,
  GRAPH_TRUNCATED_CLUSTERS_TEXT,
  buildClusterEdgeBatches,
  classifyEdgeDirectionForSelection,
  clientPointToSvgViewBox,
  clusterCloudRadius,
  clusterSatellites,
  computeHubContainmentBubble,
  createDefaultMapLayerFilters,
  cullOverlappingGraphLabels,
  edgeMatchesLayerFilter,
  resolveGraphNodeLabelTier,
  fitCameraToBounds,
  formatGraphReferenceSummary,
  graphNodeVisualKind,
  graphNodeVisualLabel,
  knowledgeGraphPath,
  layoutOverviewClusters,
  loadClusterNotes,
  loadGraphEdges,
  loadGraphNeighbourhood,
  loadGraphOverview,
  loadNoteLinks,
  runBoundedConcurrency,
  sourceDeclaresGraph,
  truncateGraphLabel,
  unescapeGraphDisplayTitle,
  zoomCameraAtCursor,
  type ClusterKindFilter,
  type ClusterOrderKind,
  type GraphLabelCandidate,
  type GraphLabelPriorityTier,
  type GraphNodeVisualKind,
  type GraphOverviewPage,
  type GraphReference,
  type MapLayerFilters,
  type OverviewClusterItem,
  type OverviewGroupKind,
  type OverviewNoteItem,
} from './knowledgeGraph';
import {
  createLiveGalaxyPhysicsSimulation,
  type LiveGalaxyPhysicsSimulation,
} from './knowledgeGraphLayout';
import './KnowledgeVaultGraphTab.css';

const KnowledgeGraphPage = lazy(() => import('../../pages/KnowledgeGraphPage'));

export const GRAPH_MAX_NODES = GRAPH_GALAXY_MAX_NODES;

/**
 * Card 5d588330 (E1240): a hovered, focused or selected note shows its whole
 * title (up to the 60-character canvas cap); other shown titles keep 36.
 */
export function overviewNoteLabelText(title: string, whole: boolean): string {
  return whole ? truncateGraphLabel(title) : truncateGraphLabel(title, 36);
}

export type OverviewRepresentation = 'canvas' | 'list';

const GROUP_OPTIONS: Array<SegmentedOption<OverviewGroupKind>> = [
  { value: 'compartment', label: 'Projects & spaces' },
  { value: 'category', label: 'Note types' },
  { value: 'moc', label: 'Topic maps' },
];

const CLUSTER_ORDER_OPTIONS: ReadonlyArray<{ value: ClusterOrderKind; label: string }> = [
  { value: 'count_desc', label: 'Size (most notes)' },
  { value: 'label_asc', label: 'Name (A–Z)' },
];

const CLUSTER_KIND_OPTIONS: ReadonlyArray<{ value: ClusterKindFilter; label: string }> = [
  { value: 'all', label: 'All spaces' },
  { value: 'project', label: 'Projects only' },
  { value: 'group', label: 'Groups' },
  { value: 'repository', label: 'Repositories' },
  { value: 'personal', label: 'Personal' },
  { value: 'shared', label: 'Shared' },
];

function groupHeadingLabel(kind: OverviewGroupKind): string {
  switch (kind) {
    case 'compartment':
      return 'Projects & spaces';
    case 'category':
      return 'Note types';
    case 'moc':
      return 'Topic maps';
  }
}

function compartmentKindDisplayLabel(kind?: string): string | null {
  if (!kind) return null;
  if (kind === 'project') return 'Project';
  if (kind === 'personal') return 'Personal';
  if (kind === 'shared') return 'Shared';
  if (kind === 'group') return 'Group';
  if (kind === 'repository') return 'Repository';
  if (kind === 'base') return 'Shared';
  return kind;
}

const VIEW_OPTIONS: Array<SegmentedOption<OverviewRepresentation>> = [
  { value: 'canvas', label: 'Canvas' },
  { value: 'list', label: 'List view' },
];

const OVERVIEW_WIDTH = 960;
const OVERVIEW_HEIGHT = 560;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 3.5;
const ZOOM_STEP = 1.24;
const PAN_KEY_STEP = 40;
const GLOBAL_SATELLITE_BUDGET = 480;

const TRAILING_COMPARTMENT_UUID_RE =
  /\s*\([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)$/i;

function cleanCompartmentLabel(compartment: KnowledgeCompartment | undefined): string {
  const raw = compartmentLabel(compartment).trim();
  if (!raw) return '';
  const stripped = raw.replace(TRAILING_COMPARTMENT_UUID_RE, '').trim();
  return stripped || raw;
}

function groupBadgeLabel(kind: OverviewGroupKind): string {
  switch (kind) {
    case 'compartment':
      return 'Compartment';
    case 'category':
      return 'Category';
    case 'moc':
      return 'Topic map';
  }
}

export interface KnowledgeVaultGraphTabProps {
  sources: readonly KnowledgeSource[];
  initialSourceId?: string;
  initialGroup?: OverviewGroupKind;
  onSourceChange?: (sourceId: string) => void;
  linkState?: unknown;
  createWorker?: () => MinimalGraphWorker;
  workspaceMaximized?: boolean;
  onToggleWorkspaceMaximized?: () => void;
}

type OverviewLoadState =
  | { status: 'loading' }
  | { status: 'listUnsupported' }
  | { status: 'notYet' }
  | { status: 'preG6a' }
  | { status: 'failed'; failure: KnowledgeFailure }
  | { status: 'ready'; page: GraphOverviewPage; loadingMoreNotes: boolean; loadingMoreClusters?: boolean };

interface ClusterExpansionRecord {
  status: 'loading' | 'ready' | 'notYet' | 'failed';
  failure?: KnowledgeFailure;
  noteIds: string[];
  truncated: boolean;
  evicted?: boolean;
  after?: string;
  partial: boolean;
  loadingMore: boolean;
  mocsLoaded?: boolean;
  serverExhausted?: boolean;
  bufferedNotes?: OverviewNoteItem[];
  mocNote?: OverviewNoteItem;
}

interface CanvasGalaxyNote {
  id: string;
  handle: string;
  noteId?: string;
  title: string;
  contentKind: string;
  category: string;
  compartment: KnowledgeCompartment;
  snippet?: string;
  visualKind: GraphNodeVisualKind;
  clusterIds: string[];
  x: number;
  y: number;
  pinned: boolean;
  linksExpanded: boolean;
  linksTruncated: boolean;
  linksAfter?: string;
  references: GraphReference[];
}

interface CanvasGalaxyEdge {
  key: string;
  fromId: string;
  toId: string;
}

type GalaxySelection =
  | { kind: 'cluster'; clusterId: string }
  | { kind: 'note'; noteId: string }
  | { kind: 'reference'; key: string; ref: GraphReference; parentNoteId: string }
  | null;

type PopForwardTarget =
  | { kind: 'cluster'; clusterId: string }
  | { kind: 'note'; noteId: string }
  | { kind: 'reference'; key: string }
  | null;

function popTargetKey(target: PopForwardTarget): string | null {
  if (!target) return null;
  if (target.kind === 'cluster') return `cluster:${target.clusterId}`;
  if (target.kind === 'note') return `note:${target.noteId}`;
  return `reference:${target.key}`;
}

interface GalaxyContextMenuState {
  target:
    | { kind: 'cluster'; clusterId: string }
    | { kind: 'note'; noteId: string };
  x: number;
  y: number;
}

interface GalaxyFocusState {
  clusterId: string;
  subnodeId?: string;
}

const isOverviewGroup = (v: unknown): v is OverviewGroupKind =>
  typeof v === 'string' && (GRAPH_OVERVIEW_GROUPS as readonly string[]).includes(v);

function mergeGraphReferences(
  existing: readonly GraphReference[],
  incoming: readonly GraphReference[],
): GraphReference[] {
  if (incoming.length === 0) return [...existing];
  const merged = [...existing];
  const indexByKey = new Map<string, number>();
  merged.forEach((r, idx) => indexByKey.set(`${r.kind}:${r.id}:${r.revision}`, idx));
  for (const ref of incoming) {
    const k = `${ref.kind}:${ref.id}:${ref.revision}`;
    const existingIdx = indexByKey.get(k);
    if (existingIdx === undefined) {
      indexByKey.set(k, merged.length);
      merged.push(ref);
    } else {
      merged[existingIdx] = { ...merged[existingIdx], ...ref };
    }
  }
  return merged;
}

const ORBIT_GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

function noteOrbitPosition(
  anchorX: number,
  anchorY: number,
  baseRadius: number,
  index: number,
  total: number,
  isMocSubnode = false,
): { x: number; y: number } {
  if (isMocSubnode) {
    const perRing = Math.max(1, Math.min(8, total));
    const angle = -Math.PI / 2 + (2 * Math.PI * (index % perRing)) / perRing;
    const dist = baseRadius + 34 + Math.floor(index / 8) * 24;
    return {
      x: Math.round((anchorX + Math.cos(angle) * dist) * 10) / 10,
      y: Math.round((anchorY + Math.sin(angle) * dist) * 10) / 10,
    };
  }
  const angle = -Math.PI / 2 + index * ORBIT_GOLDEN_ANGLE;
  const dist = baseRadius + 40 + Math.sqrt(index) * 19;
  return {
    x: Math.round((anchorX + Math.cos(angle) * dist) * 10) / 10,
    y: Math.round((anchorY + Math.sin(angle) * dist) * 10) / 10,
  };
}

/**
 * KV-G6b+TAB, KV-G7b & KV-G8 (Graph 2.0): Interactive Second-Brain zoomable galaxy graph explorer.
 */
function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr !== null && attr.toLowerCase() !== 'false') return true;
  }
  if (typeof el.closest === 'function') {
    const ce = el.closest('[contenteditable]');
    if (ce) {
      const attr = ce.getAttribute('contenteditable');
      if (attr === null || attr.toLowerCase() !== 'false') return true;
    }
  }
  return false;
}

function normalizeMocTitle(raw: string): string {
  return unescapeGraphDisplayTitle(raw).trim().toLowerCase();
}

function stripMocPrefix(normalized: string): string {
  return normalized.replace(/^moc:\s*/i, '').trim();
}

function compartmentIdOf(compartment: KnowledgeCompartment): string {
  return typeof compartment === 'string' ? compartment : compartment.id;
}

const MAX_MOC_LOOKUP_PAGES = 50;

function findMatchingMocNote(
  cluster: OverviewClusterItem,
  candidates: readonly OverviewNoteItem[],
  options?: { requireFullOrMoc?: boolean },
): OverviewNoteItem | null {
  if (candidates.length === 0) return null;
  const targetFull = normalizeMocTitle(cluster.label);
  const targetStripped = stripMocPrefix(targetFull);
  const requireFullOrMoc = Boolean(options?.requireFullOrMoc);
  const score = (note: OverviewNoteItem): number => {
    if (cluster.compartment && compartmentIdOf(note.compartment) !== cluster.compartment) {
      return 0;
    }
    const noteFull = normalizeMocTitle(note.title);
    const noteStripped = stripMocPrefix(noteFull);
    const isMoc = graphNodeVisualKind(note.category, note.contentKind) === 'moc';
    const isMocKind = isMoc ? 1 : 0;
    if (requireFullOrMoc && !isMoc && noteFull !== targetFull) {
      return 0;
    }
    if (noteFull === targetFull) return 80 + isMocKind;
    if (targetStripped && noteStripped === targetStripped) return 40 + isMocKind;
    if (targetStripped.endsWith('…')) {
      const prefix = targetStripped.slice(0, -1).trim();
      if (prefix && noteStripped.startsWith(prefix)) return 12 + isMocKind;
    }
    return 0;
  };
  let best: OverviewNoteItem | null = null;
  let bestScore = 0;
  for (const cand of candidates) {
    const s = score(cand);
    if (s > bestScore) {
      bestScore = s;
      best = cand;
    }
  }
  return best;
}

interface SemaphoreEpoch {
  aborted: boolean;
  active: number;
  queue: Array<{ grant: () => void; cancel: () => void }>;
}

export function KnowledgeVaultGraphTab({
  sources,
  initialSourceId,
  initialGroup,
  onSourceChange,
  linkState,
  createWorker,
  workspaceMaximized,
  onToggleWorkspaceMaximized,
}: KnowledgeVaultGraphTabProps) {
  const [sourceId, setSourceId] = useState<string>(() => {
    return initialSourceId && sources.some((s) => s.id === initialSourceId)
      ? initialSourceId
      : sources[0]?.id ?? '';
  });
  const [group, setGroup] = useState<OverviewGroupKind>(() =>
    isOverviewGroup(initialGroup) ? initialGroup : 'compartment',
  );
  const [viewMode, setViewMode] = useState<OverviewRepresentation>('canvas');
  const [searchQuery, setSearchQuery] = useState('');
  const [serverClusterQuery, setServerClusterQuery] = useState('');
  const [clusterOrder, setClusterOrder] = useState<ClusterOrderKind>('count_desc');
  const [clusterKind, setClusterKind] = useState<ClusterKindFilter>('all');
  const [drilldownAnnouncement, setDrilldownAnnouncement] = useState('');
  const [layerFilters, setLayerFilters] = useState<MapLayerFilters>(() => createDefaultMapLayerFilters());
  const [overviewAttempt, setOverviewAttempt] = useState(0);

  const [overviewState, setOverviewState] = useState<OverviewLoadState>({ status: 'loading' });
  const [camera, setCamera] = useState<{ x: number; y: number; scale: number }>({
    x: 0,
    y: 0,
    scale: 1,
  });
  const [isDraggingStage, setIsDraggingStage] = useState(false);
  const [internalWorkspaceMaximized, setInternalWorkspaceMaximized] = useState(false);
  const isWorkspaceMaximized = workspaceMaximized ?? internalWorkspaceMaximized;
  const [physicsRunning, setPhysicsRunning] = useState(false);

  const [hubOverrides, setHubOverrides] = useState<Record<string, { x: number; y: number; pinned?: boolean }>>({});
  const [expandedClusters, setExpandedClusters] = useState<Record<string, ClusterExpansionRecord>>({});
  const [canvasNotes, setCanvasNotes] = useState<Map<string, CanvasGalaxyNote>>(() => new Map());
  const [canvasEdges, setCanvasEdges] = useState<Map<string, CanvasGalaxyEdge>>(() => new Map());
  const [selection, setSelection] = useState<GalaxySelection>(null);
  const [hoveredTarget, setHoveredTarget] = useState<PopForwardTarget>(null);
  const [pinnedPopTarget, setPinnedPopTarget] = useState<PopForwardTarget>(null);
  // E1235: keyboard focus shows a node's label like hover does, without opening the pop-forward card.
  const [focusedTarget, setFocusedTarget] = useState<PopForwardTarget>(null);
  // E1235: the overview keeps its computed hub layout until the user first drags a hub;
  // from then on the live force simulation (collision + charge) re-organises that layout.
  const [physicsArmedLayout, setPhysicsArmedLayout] = useState<unknown>(null);
  const [contextMenu, setContextMenu] = useState<GalaxyContextMenuState | null>(null);
  const [focusState, setFocusState] = useState<GalaxyFocusState | null>(null);
  const [listDrillCluster, setListDrillCluster] = useState<OverviewClusterItem | null>(null);
  const [embeddedFocusNote, setEmbeddedFocusNote] = useState<{
    handle: string;
    title: string;
    clusterLabel?: string;
  } | null>(null);
  const [quickPeekItem, setQuickPeekItem] = useState<KnowledgeReaderItem | null>(null);
  const [canvasBanner, setCanvasBanner] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [linkProgressText, setLinkProgressText] = useState<string | null>(null);

  const graphRootRef = useRef<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  /** Keep the graph fitted after Reset or an expansion until the person moves the camera. */
  const autoFitRef = useRef(false);
  const physicsRef = useRef<LiveGalaxyPhysicsSimulation | null>(null);
  const overviewAbortRef = useRef<AbortController | null>(null);
  const moreNotesAbortRef = useRef<AbortController | null>(null);
  const moreClustersAbortRef = useRef<AbortController | null>(null);
  const canvasOpAbortRef = useRef<AbortController | null>(null);
  const edgesAbortRef = useRef<AbortController | null>(null);
  const clusterAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const inFlightModeByClusterRef = useRef<
    Map<string, { mode: 'single' | 'batch'; targetCount: number; loadAll?: boolean }>
  >(new Map());
  const semaphoreRef = useRef<SemaphoreEpoch>({ aborted: false, active: 0, queue: [] });

  const panDragRef = useRef<{
    pointerId: number;
    clientX: number;
    clientY: number;
    camX: number;
    camY: number;
    moved: boolean;
  } | null>(null);
  const nodeDragRef = useRef<{
    kind: 'hub' | 'note';
    id: string;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressClickIdRef = useRef<string | null>(null);

  const expandedClustersRef = useRef(expandedClusters);
  expandedClustersRef.current = expandedClusters;
  const canvasNotesRef = useRef(canvasNotes);
  canvasNotesRef.current = canvasNotes;
  const canvasEdgesRef = useRef(canvasEdges);
  canvasEdgesRef.current = canvasEdges;
  const hubOverridesRef = useRef(hubOverrides);
  hubOverridesRef.current = hubOverrides;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const focusStateRef = useRef(focusState);
  focusStateRef.current = focusState;
  const overviewNotesRef = useRef<readonly OverviewNoteItem[]>([]);
  overviewNotesRef.current = overviewState.status === 'ready' ? overviewState.page.notes : [];
  const mocNotesCacheRef = useRef<Map<string, OverviewNoteItem>>(new Map());
  const mocLookupCursorByCompRef = useRef<
    Map<string, { after?: string; exhausted: boolean }>
  >(new Map());
  const lruSeqRef = useRef(0);
  const noteAccessSeqRef = useRef<Map<string, number>>(new Map());
  const touchNoteIds = useCallback((ids: Iterable<string>) => {
    const seqMap = noteAccessSeqRef.current;
    for (const id of ids) {
      lruSeqRef.current += 1;
      seqMap.set(id, lruSeqRef.current);
    }
  }, []);
  const cacheMocNotes = useCallback(
    (notes: readonly OverviewNoteItem[], fromMocEndpoint = false) => {
      for (const n of notes) {
        if (
          graphNodeVisualKind(n.category, n.contentKind) === 'moc' ||
          (fromMocEndpoint && !n.category)
        ) {
          mocNotesCacheRef.current.set(noteKey(n), n);
        }
      }
    },
    [],
  );

  const source = sources.find((entry) => entry.id === sourceId) ?? sources[0];
  const activeId = source?.id ?? '';
  const supportsList = source?.notes?.list === true;
  const canNeighbourhood = source?.notes?.neighbourhood === true;
  const canLinks = source?.notes?.links === true;
  const canBacklinks = source?.notes?.backlinks === true;
  const canEdges = source?.notes?.edges === true;
  const canLocalGraph = sourceDeclaresGraph(source);

  const rollbackClusterLoading = useCallback((clusterId: string) => {
    setExpandedClusters((prev) => {
      const cur = prev[clusterId];
      if (!cur) return prev;
      if (cur.status !== 'loading' && !cur.loadingMore) return prev;
      const next = { ...prev };
      if (cur.noteIds.length > 0 || (cur.bufferedNotes?.length ?? 0) > 0) {
        next[clusterId] = { ...cur, status: 'ready', loadingMore: false };
      } else {
        delete next[clusterId];
      }
      expandedClustersRef.current = next;
      return next;
    });
  }, []);

  const acquireClusterFetchSlot = useCallback(
    (signal: AbortSignal): Promise<(() => void) | null> => {
      const epoch = semaphoreRef.current;
      if (signal.aborted || epoch.aborted) return Promise.resolve(null);

      const makeRelease = (ep: SemaphoreEpoch) => {
        let released = false;
        return () => {
          if (released || ep.aborted) return;
          released = true;
          while (ep.queue.length > 0) {
            const next = ep.queue.shift()!;
            next.grant();
            return;
          }
          ep.active = Math.max(0, ep.active - 1);
        };
      };

      if (epoch.active < GRAPH_MAX_CONCURRENT_LIST_FETCHES) {
        epoch.active += 1;
        return Promise.resolve(makeRelease(epoch));
      }

      return new Promise<(() => void) | null>((resolve) => {
        const entry = {
          grant: () => {
            signal.removeEventListener('abort', onAbort);
            resolve(makeRelease(epoch));
          },
          cancel: () => {
            signal.removeEventListener('abort', onAbort);
            resolve(null);
          },
        };
        const onAbort = () => {
          const idx = epoch.queue.indexOf(entry);
          if (idx >= 0) epoch.queue.splice(idx, 1);
          resolve(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        epoch.queue.push(entry);
      });
    },
    [],
  );

  const abortAllInFlightRequests = useCallback(() => {
    moreNotesAbortRef.current?.abort();
    moreNotesAbortRef.current = null;
    canvasOpAbortRef.current?.abort();
    canvasOpAbortRef.current = null;
    edgesAbortRef.current?.abort();
    edgesAbortRef.current = null;
    for (const ctrl of clusterAbortMapRef.current.values()) {
      ctrl.abort();
    }
    clusterAbortMapRef.current.clear();
    inFlightModeByClusterRef.current.clear();

    const oldEpoch = semaphoreRef.current;
    oldEpoch.aborted = true;
    const queued = oldEpoch.queue.splice(0, oldEpoch.queue.length);
    for (const q of queued) q.cancel();
    semaphoreRef.current = { aborted: false, active: 0, queue: [] };

    setExpandedClusters((prev) => {
      let changed = false;
      const next: Record<string, ClusterExpansionRecord> = {};
      for (const [cid, rec] of Object.entries(prev)) {
        if (rec.status === 'loading') {
          changed = true;
          if (rec.noteIds.length > 0 || (rec.bufferedNotes?.length ?? 0) > 0) {
            next[cid] = { ...rec, status: 'ready', loadingMore: false };
          }
        } else if (rec.loadingMore) {
          changed = true;
          next[cid] = { ...rec, loadingMore: false };
        } else {
          next[cid] = rec;
        }
      }
      if (changed) {
        expandedClustersRef.current = next;
        return next;
      }
      return prev;
    });
  }, []);

  useEffect(() => {
    if (!sources.some((entry) => entry.id === sourceId) && sources[0]) {
      setSourceId(sources[0].id);
    }
  }, [sources, sourceId]);

  useEffect(() => {
    if (activeId) onSourceChange?.(activeId);
  }, [activeId, onSourceChange]);

  /** Drop every expansion, selection, focus and camera change, back to the bare Stage 1 hubs. */
  const clearGalaxyWorkspace = useCallback(() => {
    abortAllInFlightRequests();
    physicsRef.current?.stop();
    mocNotesCacheRef.current.clear();
    mocLookupCursorByCompRef.current.clear();
    noteAccessSeqRef.current.clear();
    lruSeqRef.current = 0;
    setHubOverrides({});
    setExpandedClusters({});
    const emptyNotes = new Map<string, CanvasGalaxyNote>();
    const emptyEdges = new Map<string, CanvasGalaxyEdge>();
    canvasNotesRef.current = emptyNotes;
    canvasEdgesRef.current = emptyEdges;
    setCanvasNotes(emptyNotes);
    setCanvasEdges(emptyEdges);
    selectionRef.current = null;
    setSelection(null);
    setHoveredTarget(null);
    setPinnedPopTarget(null);
    setContextMenu(null);
    focusStateRef.current = null;
    setFocusState(null);
    setListDrillCluster(null);
    setEmbeddedFocusNote(null);
    setQuickPeekItem(null);
    setCanvasBanner(null);
    setBusyAction(null);
    setDrilldownAnnouncement('');
    setCamera({ x: 0, y: 0, scale: 1 });
  }, [abortAllInFlightRequests]);

  // Reset galaxy state when source or grouping changes.
  useEffect(() => {
    clearGalaxyWorkspace();
  }, [clearGalaxyWorkspace, activeId, group]);

  // RELAYHAL-55: "Reset view" returns to the view the tab opened with: the
  // Stage 1 hub overview on the canvas, default zoom and pan, default sort,
  // space kind, search and layer filters. The source stays as chosen.
  const initialGroupKind: OverviewGroupKind = isOverviewGroup(initialGroup) ? initialGroup : 'compartment';
  const [viewResetAnnouncement, setViewResetAnnouncement] = useState('');
  const viewResetAnnounceTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (viewResetAnnounceTimerRef.current !== null) window.clearTimeout(viewResetAnnounceTimerRef.current);
  }, []);
  const resetToInitialView = useCallback(() => {
    clearGalaxyWorkspace();
    setGroup(initialGroupKind);
    setViewMode('canvas');
    setSearchQuery('');
    setServerClusterQuery('');
    setClusterOrder('count_desc');
    setClusterKind('all');
    setLayerFilters(createDefaultMapLayerFilters());
    setPhysicsArmedLayout(null);
    setFocusedTarget(null);
    // Fit the hubs once the overview settles (zooming out only, never past 100 %).
    autoFitRef.current = true;
    // Clear first so a second Reset in a row is announced again.
    setViewResetAnnouncement('');
    if (viewResetAnnounceTimerRef.current !== null) window.clearTimeout(viewResetAnnounceTimerRef.current);
    viewResetAnnounceTimerRef.current = window.setTimeout(() => {
      viewResetAnnounceTimerRef.current = null;
      setViewResetAnnouncement('Graph view reset to the hub overview with default zoom and filters.');
    }, 60);
  }, [clearGalaxyWorkspace, initialGroupKind]);

  // Debounced server-side Stage 1 hub search when source exceeds 60 clusters or a server filter is active.
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      if (serverClusterQuery !== '') setServerClusterQuery('');
      return undefined;
    }
    const isTruncated = overviewState.status === 'ready' && overviewState.page.truncatedClusters;
    if (!isTruncated && !serverClusterQuery) return undefined;
    const timer = window.setTimeout(() => {
      setServerClusterQuery((prev) => (prev === trimmed ? prev : trimmed));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [overviewState, searchQuery, serverClusterQuery]);

  // Abort in-flight cluster/edge/neighbourhood requests when viewMode switches, and on unmount.
  useEffect(() => {
    return () => {
      abortAllInFlightRequests();
    };
  }, [abortAllInFlightRequests, viewMode]);

  useEffect(() => {
    return () => {
      overviewAbortRef.current?.abort();
      abortAllInFlightRequests();
      physicsRef.current?.stop();
    };
  }, [abortAllInFlightRequests]);

  // Level 1: Load overview clusters (`GET /knowledge-notes?sourceId=...&group=...`).
  useEffect(() => {
    overviewAbortRef.current?.abort();
    overviewAbortRef.current = null;
    moreNotesAbortRef.current?.abort();
    moreNotesAbortRef.current = null;
    moreClustersAbortRef.current?.abort();
    moreClustersAbortRef.current = null;
    if (!activeId) return undefined;
    if (!supportsList) {
      setOverviewState({ status: 'listUnsupported' });
      return undefined;
    }

    const controller = new AbortController();
    overviewAbortRef.current = controller;
    setOverviewState({ status: 'loading' });

    void loadGraphOverview({
      sourceId: activeId,
      group,
      clustersOnly: true,
      clusterOrder,
      ...(group === 'compartment' && clusterKind !== 'all' ? { clusterKind } : {}),
      ...(serverClusterQuery ? { clusterQuery: serverClusterQuery } : {}),
      signal: controller.signal,
    }).then((outcome) => {
      if (controller.signal.aborted) return;
      if (outcome.ok) {
        cacheMocNotes(outcome.page.notes);
        setOverviewState({ status: 'ready', page: outcome.page, loadingMoreNotes: false });
        return;
      }
      if (outcome.preG6a) {
        setOverviewState({ status: 'preG6a' });
        return;
      }
      if (outcome.code === 'not_available_yet') {
        setOverviewState({ status: 'notYet' });
        return;
      }
      setOverviewState({ status: 'failed', failure: outcome.failure });
    });

    return () => {
      controller.abort();
      moreNotesAbortRef.current?.abort();
      moreClustersAbortRef.current?.abort();
    };
  }, [activeId, clusterKind, clusterOrder, group, overviewAttempt, serverClusterQuery, supportsList]);

  const baseLayoutPoints = useMemo(
    () =>
      overviewState.status === 'ready'
        ? layoutOverviewClusters(
            overviewState.page.clusters,
            OVERVIEW_WIDTH,
            OVERVIEW_HEIGHT,
            overviewState.page.clusterEdges ?? [],
          )
        : [],
    [overviewState],
  );

  const layoutPoints = useMemo(
    () =>
      baseLayoutPoints.map((pt) => {
        const override = hubOverrides[pt.cluster.clusterId];
        return override ? { ...pt, x: override.x, y: override.y } : pt;
      }),
    [baseLayoutPoints, hubOverrides],
  );

  const pointByClusterId = useMemo(
    () => new Map(layoutPoints.map((pt) => [pt.cluster.clusterId, pt])),
    [layoutPoints],
  );

  // Initialize live d3-force elastic web simulation.
  useEffect(() => {
    const sim = createLiveGalaxyPhysicsSimulation({
      onUpdate: (snap) => {
        setPhysicsRunning(snap.running);
        if (snap.hubPositions.size > 0) {
          setHubOverrides((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const [id, pos] of snap.hubPositions) {
              const cur = prev[id];
              if (!cur || Math.abs(cur.x - pos.x) > 0.2 || Math.abs(cur.y - pos.y) > 0.2) {
                next[id] = { x: pos.x, y: pos.y, ...(cur?.pinned ? { pinned: true } : {}) };
                changed = true;
              }
            }
            hubOverridesRef.current = changed ? next : prev;
            return changed ? next : prev;
          });
        }
        if (snap.notePositions.size > 0) {
          setCanvasNotes((prev) => {
            let changed = false;
            const next = new Map(prev);
            for (const [id, pos] of snap.notePositions) {
              const cur = prev.get(id);
              if (cur && (Math.abs(cur.x - pos.x) > 0.2 || Math.abs(cur.y - pos.y) > 0.2)) {
                next.set(id, { ...cur, x: pos.x, y: pos.y });
                changed = true;
              }
            }
            if (changed) {
              canvasNotesRef.current = next;
              return next;
            }
            return prev;
          });
        }
      },
    });
    physicsRef.current = sim;
    return () => {
      sim.stop();
      physicsRef.current = null;
    };
  }, []);

  // Sync structural graph topology into live d3-force simulation on cluster/note/edge/focus changes.
  const structuralNoteKey = useMemo(
    () =>
      [...canvasNotes.values()]
        .map((n) => `${n.id}:${n.clusterIds.join(',')}`)
        .sort()
        .join('|'),
    [canvasNotes],
  );
  const structuralEdgeKey = useMemo(
    () => [...canvasEdges.keys()].sort().join('|'),
    [canvasEdges],
  );
  const expandedClusterKey = useMemo(
    () =>
      Object.entries(expandedClusters)
        .map(([k, v]) => `${k}:${v.noteIds.length}`)
        .sort()
        .join('|'),
    [expandedClusters],
  );
  const prevExpandedClusterKeyRef = useRef('');

  useEffect(() => {
    const sim = physicsRef.current;
    if (!sim || overviewState.status !== 'ready' || baseLayoutPoints.length === 0) return;
    // Keep single-Constellation overview positions exact until notes are expanded, Focus View is
    // active, or the user drags a hub in this layout (E1235: dragging re-organises the others).
    if (
      canvasNotesRef.current.size === 0 &&
      !focusState &&
      physicsArmedLayout !== baseLayoutPoints
    ) {
      prevExpandedClusterKeyRef.current = expandedClusterKey;
      sim.stop();
      setPhysicsRunning(false);
      return;
    }
    const expandedChanged = prevExpandedClusterKeyRef.current !== expandedClusterKey;
    prevExpandedClusterKeyRef.current = expandedClusterKey;
    const hubs = baseLayoutPoints.map((pt) => {
      const ov = hubOverridesRef.current[pt.cluster.clusterId];
      const exp = expandedClustersRef.current[pt.cluster.clusterId];
      const hubX = ov?.x ?? pt.x;
      const hubY = ov?.y ?? pt.y;
      const expandedCount = exp?.noteIds.length ?? 0;
      const singleHubChildren = (exp?.noteIds ?? [])
        .map((id) => canvasNotesRef.current.get(id))
        .filter(
          (n): n is CanvasGalaxyNote =>
            n !== undefined &&
            n.clusterIds.filter(
              (cid) => (expandedClustersRef.current[cid]?.noteIds.length ?? 0) > 0,
            ).length <= 1,
        );
      const bubbleRadius =
        expandedCount > 0 && singleHubChildren.length > 0
          ? computeHubContainmentBubble(
              { x: hubX, y: hubY, radius: pt.radius },
              singleHubChildren,
            ).radius
          : undefined;
      return {
        id: pt.cluster.clusterId,
        x: hubX,
        y: hubY,
        radius: pt.radius,
        cloudRadius: clusterCloudRadius(pt.cluster),
        expandedChildCount: expandedCount,
        ...(bubbleRadius !== undefined ? { bubbleRadius } : {}),
        pinned: Boolean(ov?.pinned),
      };
    });
    const notes = [...canvasNotesRef.current.values()].map((n) => ({
      id: n.id,
      x: n.x,
      y: n.y,
      visualKind: n.visualKind,
      clusterIds: n.clusterIds,
      pinned: n.pinned,
    }));
    const noteEdges = [...canvasEdges.values()].map((e) => ({
      fromId: e.fromId,
      toId: e.toId,
    }));
    sim.syncGraph(
      {
        hubs,
        notes,
        hubEdges: overviewState.page.clusterEdges ?? [],
        noteEdges,
        width: OVERVIEW_WIDTH,
        height: OVERVIEW_HEIGHT,
        focusedClusterId: focusState?.clusterId ?? null,
        focusedSubnodeId: focusState?.subnodeId ?? null,
      },
      expandedChanged ? 0.82 : 0.32,
    );
  }, [
    baseLayoutPoints,
    canvasEdges,
    expandedClusterKey,
    focusState,
    overviewState,
    physicsArmedLayout,
    structuralEdgeKey,
    structuralNoteKey,
  ]);

  const satellitesByClusterId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof clusterSatellites>>();
    if (layoutPoints.length === 0) return map;
    const perHubCap = Math.max(4, Math.min(26, Math.floor(GLOBAL_SATELLITE_BUDGET / layoutPoints.length)));
    for (const pt of layoutPoints) {
      map.set(pt.cluster.clusterId, clusterSatellites(pt, perHubCap));
    }
    return map;
  }, [layoutPoints]);

  const addNotesAroundAnchor = useCallback(
    (
      clusterId: string | null,
      anchorX: number,
      anchorY: number,
      anchorRadius: number,
      incoming: readonly OverviewNoteItem[],
      directedFromNoteId?: { sourceId: string; direction: 'out' | 'in' | 'both' },
      protectedNoteIds?: ReadonlySet<string>,
    ): { addedIds: string[]; droppedCount: number } => {
      const addedIds: string[] = [];
      let droppedCount = 0;
      const next = new Map(canvasNotesRef.current);
      // Spread MOC/subcategory sub-bubbles first before leaf notes
      const orderedIncoming = [...incoming].sort((a, b) => {
        const aIsMoc = graphNodeVisualKind(a.category, a.contentKind) === 'moc' ? 0 : 1;
        const bIsMoc = graphNodeVisualKind(b.category, b.contentKind) === 'moc' ? 0 : 1;
        return aIsMoc - bIsMoc;
      });

      const protectedClusters = new Set<string>();
      if (clusterId) protectedClusters.add(clusterId);
      if (focusStateRef.current?.clusterId) protectedClusters.add(focusStateRef.current.clusterId);
      if (directedFromNoteId) {
        const sourceNote = next.get(directedFromNoteId.sourceId);
        if (sourceNote) {
          for (const cid of sourceNote.clusterIds) protectedClusters.add(cid);
        }
      }

      const protectedIds = new Set<string>(protectedNoteIds ?? []);
      if (selectionRef.current?.kind === 'note') protectedIds.add(selectionRef.current.noteId);
      if (focusStateRef.current?.subnodeId) protectedIds.add(focusStateRef.current.subnodeId);
      if (directedFromNoteId) protectedIds.add(directedFromNoteId.sourceId);

      const newIncomingKeys = new Set<string>();
      for (const item of orderedIncoming) {
        const id = noteKey(item);
        if (next.has(id)) {
          protectedIds.add(id);
        } else {
          newIncomingKeys.add(id);
        }
      }

      const activeExpandClusterId = clusterId && !directedFromNoteId ? clusterId : null;
      const evictedIds = new Set<string>();
      const neededToEvict = next.size + newIncomingKeys.size - GRAPH_MAX_NODES;
      if (neededToEvict > 0) {
        const tier1: Array<{ id: string; seq: number; isMoc: number }> = [];
        const tier2: Array<{ id: string; seq: number; isMoc: number }> = [];
        const tier3: Array<{ id: string; seq: number; isMoc: number }> = [];
        for (const [id, node] of next) {
          if (protectedIds.has(id)) continue;
          const inProtectedCluster = node.clusterIds.some((cid) => protectedClusters.has(cid));
          const inActiveExpandCluster =
            activeExpandClusterId !== null && node.clusterIds.includes(activeExpandClusterId);
          const item = {
            id,
            seq: noteAccessSeqRef.current.get(id) ?? 0,
            isMoc: node.visualKind === 'moc' ? 1 : 0,
          };
          if (!inProtectedCluster) {
            tier1.push(item);
          } else if (!inActiveExpandCluster) {
            tier2.push(item);
          } else {
            tier3.push(item);
          }
        }
        const byOldestLeafFirst = (
          a: { id: string; seq: number; isMoc: number },
          b: { id: string; seq: number; isMoc: number },
        ) => a.isMoc - b.isMoc || a.seq - b.seq;
        tier1.sort(byOldestLeafFirst);
        tier2.sort(byOldestLeafFirst);
        tier3.sort(byOldestLeafFirst);
        for (const cand of [...tier1, ...tier2, ...tier3]) {
          if (evictedIds.size >= neededToEvict) break;
          next.delete(cand.id);
          noteAccessSeqRef.current.delete(cand.id);
          evictedIds.add(cand.id);
        }
      }

      if (evictedIds.size > 0) {
        setExpandedClusters((prev) => {
          let changed = false;
          const updated: Record<string, ClusterExpansionRecord> = {};
          for (const [cid, rec] of Object.entries(prev)) {
            const hadEvicted = rec.noteIds.some((id) => evictedIds.has(id));
            if (hadEvicted) {
              changed = true;
              updated[cid] = {
                ...rec,
                noteIds: rec.noteIds.filter((id) => !evictedIds.has(id)),
                truncated: true,
                evicted: true,
              };
            } else {
              updated[cid] = rec;
            }
          }
          if (changed) {
            expandedClustersRef.current = updated;
            return updated;
          }
          return prev;
        });
        setHoveredTarget((cur) =>
          cur?.kind === 'note' && evictedIds.has(cur.noteId) ? null : cur,
        );
        setPinnedPopTarget((cur) =>
          cur?.kind === 'note' && evictedIds.has(cur.noteId) ? null : cur,
        );
      }

      let existingMocCount = 0;
      let existingLeafCount = 0;
      if (clusterId) {
        for (const existingNode of next.values()) {
          if (existingNode.clusterIds.includes(clusterId)) {
            if (existingNode.visualKind === 'moc') {
              existingMocCount += 1;
            } else {
              existingLeafCount += 1;
            }
          }
        }
      }
      const newMocTotal = orderedIncoming.filter(
        (entry) => !next.has(noteKey(entry)) && graphNodeVisualKind(entry.category, entry.contentKind) === 'moc',
      ).length;
      const newLeafTotal = orderedIncoming.filter(
        (entry) => !next.has(noteKey(entry)) && graphNodeVisualKind(entry.category, entry.contentKind) !== 'moc',
      ).length;
      const totalMocForOrbit = Math.max(1, existingMocCount + newMocTotal);
      const totalLeafForOrbit = Math.max(1, existingLeafCount + newLeafTotal);
      let mocSpawnIdx = existingMocCount;
      let leafSpawnIdx = existingLeafCount;
      const seenIncoming = new Set<string>();

      for (const item of orderedIncoming) {
        const id = noteKey(item);
        const isFirstSeen = !seenIncoming.has(id);
        seenIncoming.add(id);
        const cleanTitle = cleanKnowledgeTitle(item.title);
        const cleanSnippet = item.snippet !== undefined ? unwrapKnowledgeSentinels(item.snippet) : undefined;
        const vKind = graphNodeVisualKind(item.category, item.contentKind);
        const existing = next.get(id);
        if (existing) {
          addedIds.push(id);
          touchNoteIds([id]);
          const clusterIds =
            clusterId && !existing.clusterIds.includes(clusterId)
              ? [...existing.clusterIds, clusterId]
              : existing.clusterIds;
          next.set(id, {
            ...existing,
            handle: item.handle,
            ...(item.noteId ? { noteId: item.noteId } : {}),
            title: cleanTitle,
            contentKind: item.contentKind,
            category: item.category,
            compartment: item.compartment,
            ...(cleanSnippet !== undefined ? { snippet: cleanSnippet } : {}),
            visualKind: vKind,
            clusterIds,
          });
        } else if (next.size < GRAPH_MAX_NODES) {
          addedIds.push(id);
          touchNoteIds([id]);
          const isMoc = vKind === 'moc';
          const pos = isMoc
            ? noteOrbitPosition(anchorX, anchorY, anchorRadius, mocSpawnIdx++, totalMocForOrbit, true)
            : noteOrbitPosition(anchorX, anchorY, anchorRadius, leafSpawnIdx++, totalLeafForOrbit, false);
          next.set(id, {
            id,
            handle: item.handle,
            ...(item.noteId ? { noteId: item.noteId } : {}),
            title: cleanTitle,
            contentKind: item.contentKind,
            category: item.category,
            compartment: item.compartment,
            ...(cleanSnippet !== undefined ? { snippet: cleanSnippet } : {}),
            visualKind: vKind,
            clusterIds: clusterId ? [clusterId] : [],
            x: pos.x,
            y: pos.y,
            pinned: false,
            linksExpanded: false,
            linksTruncated: false,
            references: [],
          });
        } else if (isFirstSeen) {
          droppedCount += 1;
        }
      }
      canvasNotesRef.current = next;
      setCanvasNotes(next);

      if (evictedIds.size > 0 || directedFromNoteId) {
        setCanvasEdges((prev) => {
          const nextEdges = new Map(prev);
          if (evictedIds.size > 0) {
            for (const [k, edge] of nextEdges) {
              if (evictedIds.has(edge.fromId) || evictedIds.has(edge.toId)) {
                nextEdges.delete(k);
              }
            }
          }
          if (directedFromNoteId && next.has(directedFromNoteId.sourceId)) {
            for (const item of orderedIncoming) {
              const targetId = noteKey(item);
              if (targetId === directedFromNoteId.sourceId || !next.has(targetId)) continue;
              if (directedFromNoteId.direction === 'out' || directedFromNoteId.direction === 'both') {
                const k = `${directedFromNoteId.sourceId}\u0000${targetId}`;
                if (!nextEdges.has(k) && nextEdges.size < GRAPH_MAX_EDGES) {
                  nextEdges.set(k, { key: k, fromId: directedFromNoteId.sourceId, toId: targetId });
                }
              }
              if (directedFromNoteId.direction === 'in' || directedFromNoteId.direction === 'both') {
                const k = `${targetId}\u0000${directedFromNoteId.sourceId}`;
                if (!nextEdges.has(k) && nextEdges.size < GRAPH_MAX_EDGES) {
                  nextEdges.set(k, { key: k, fromId: targetId, toId: directedFromNoteId.sourceId });
                }
              }
            }
          }
          canvasEdgesRef.current = nextEdges;
          return nextEdges;
        });
      }
      return { addedIds, droppedCount };
    },
    [touchNoteIds],
  );

  const resolveMocHandleForCluster = useCallback(
    async (
      cluster: OverviewClusterItem,
      signal: AbortSignal,
      existingRecord?: ClusterExpansionRecord,
    ): Promise<
      | { ok: true; mocNote: OverviewNoteItem | null; partial: boolean }
      | { ok: false; code?: string; failure: KnowledgeFailure }
    > => {
      if (existingRecord?.mocNote) {
        return { ok: true, mocNote: existingRecord.mocNote, partial: false };
      }
      const verifiedCacheMatch = findMatchingMocNote(cluster, [
        ...mocNotesCacheRef.current.values(),
      ]);
      if (verifiedCacheMatch) {
        return { ok: true, mocNote: verifiedCacheMatch, partial: false };
      }
      const overviewMatch = findMatchingMocNote(cluster, overviewNotesRef.current, {
        requireFullOrMoc: true,
      });
      if (overviewMatch) {
        return { ok: true, mocNote: overviewMatch, partial: false };
      }
      const compKey = cluster.compartment ?? '';
      const cursorState = mocLookupCursorByCompRef.current.get(compKey);
      if (cursorState?.exhausted) {
        return { ok: true, mocNote: null, partial: false };
      }
      let lookupAfter = cursorState?.after;
      let anyPartial = false;
      for (let page = 0; page < MAX_MOC_LOOKUP_PAGES; page += 1) {
        const res = await loadClusterNotes({
          sourceId: activeId,
          cluster,
          ...(lookupAfter ? { after: lookupAfter } : {}),
          noteType: 'moc',
          signal,
        });
        if (signal.aborted) {
          return { ok: true, mocNote: null, partial: anyPartial };
        }
        if (!res.ok) {
          return { ok: false, ...(res.code ? { code: res.code } : {}), failure: res.failure };
        }
        anyPartial = anyPartial || res.page.partial;
        cacheMocNotes(res.page.notes, true);
        const exhausted = !res.page.truncated || !res.page.after;
        mocLookupCursorByCompRef.current.set(compKey, {
          ...(res.page.after ? { after: res.page.after } : {}),
          exhausted,
        });
        const match = findMatchingMocNote(cluster, res.page.notes);
        if (match) {
          return { ok: true, mocNote: match, partial: anyPartial };
        }
        if (exhausted) break;
        lookupAfter = res.page.after;
      }
      const fallbackMatch = findMatchingMocNote(cluster, [...mocNotesCacheRef.current.values()]);
      return { ok: true, mocNote: fallbackMatch, partial: anyPartial };
    },
    [activeId, cacheMocNotes],
  );

  const expandClusterNotes = useCallback(
    async (
      cluster: OverviewClusterItem,
      options?:
        | string
        | { after?: string; batchSize?: number; loadAll?: boolean; reset?: boolean },
    ) => {
      if (!activeId) return;
      const isObj = typeof options === 'object' && options !== null;
      const afterCursor = typeof options === 'string' ? options : options?.after;
      const batchSize = isObj && options.batchSize ? options.batchSize : undefined;
      const isLoadAll = isObj && Boolean(options.loadAll);
      const requestedTarget = isLoadAll ? GRAPH_LOAD_ALL_MAX_BATCH : batchSize;
      const isBatchMode = Boolean(
        isLoadAll || (requestedTarget ?? 0) >= GRAPH_CLUSTER_BATCH_SIZE,
      );
      const reset = isObj && Boolean(options.reset);

      const existing = expandedClustersRef.current[cluster.clusterId];
      const inFlightMode = inFlightModeByClusterRef.current.get(cluster.clusterId);
      const effectiveTarget = isBatchMode
        ? (requestedTarget ?? GRAPH_CLUSTER_BATCH_SIZE)
        : GRAPH_OVERVIEW_NOTES_PAGE;
      const hasBuffered = !reset && (existing?.bufferedNotes?.length ?? 0) > 0;
      const emptyNeedsReload =
        Boolean(existing) &&
        existing.noteIds.length === 0 &&
        (cluster.noteCount === undefined || cluster.noteCount > 0) &&
        existing.status !== 'loading';
      const evictedNeedsReload =
        Boolean(existing?.evicted && (!existing.after || isLoadAll)) &&
        existing?.status !== 'loading';
      const needsReload = emptyNeedsReload || evictedNeedsReload;
      const needsMocs =
        (cluster.mocCount ?? 0) > 0 &&
        cluster.kind !== 'moc' &&
        !existing?.mocsLoaded;

      if (!isBatchMode) {
        if (inFlightMode) return;
        if (!reset && !afterCursor && existing?.status === 'ready' && !hasBuffered && !needsMocs && !needsReload) {
          return;
        }
        if (existing?.loadingMore) return;
      } else {
        // If already running an equal/larger batch on this cluster, do not duplicate;
        // if a single-page fetch or smaller batch is in flight, abort and upgrade cleanly!
        if (
          inFlightMode &&
          inFlightMode.mode === 'batch' &&
          inFlightMode.targetCount >= effectiveTarget &&
          (!isLoadAll || Boolean(inFlightMode.loadAll))
        ) {
          return;
        }
        if (
          !reset &&
          !inFlightMode &&
          existing?.status === 'ready' &&
          !existing.truncated &&
          !hasBuffered &&
          !needsMocs &&
          !needsReload
        ) {
          return;
        }
      }

      if (existing?.noteIds.length) {
        touchNoteIds(existing.noteIds);
      }

      const hubPt = pointByClusterId.get(cluster.clusterId);
      const anchorX = hubPt?.x ?? OVERVIEW_WIDTH / 2;
      const anchorY = hubPt?.y ?? OVERVIEW_HEIGHT / 2;
      const anchorR = hubPt?.radius ?? 24;

      // If single-page mode ("More notes") is invoked when buffered notes exist and no server cursor is needed, flush buffer locally!
      if (!isBatchMode && hasBuffered && !afterCursor && !existing?.after && !needsReload) {
        const buffered = existing?.bufferedNotes ?? [];
        const batchToRender = buffered.slice(0, 24);
        const remainingBuffer = buffered.slice(24);
        const directedFrom =
          cluster.kind === 'moc' && existing?.mocNote
            ? { sourceId: noteKey(existing.mocNote), direction: 'out' as const }
            : undefined;
        const { addedIds, droppedCount } = addNotesAroundAnchor(
          cluster.clusterId,
          anchorX,
          anchorY,
          anchorR,
          batchToRender,
          directedFrom,
        );
        setExpandedClusters((prev) => {
          const curr = prev[cluster.clusterId];
          const prevIds = curr?.noteIds ?? [];
          const mergedIds = [...prevIds];
          for (const id of addedIds) {
            if (!mergedIds.includes(id)) mergedIds.push(id);
          }
          const next = {
            ...prev,
            [cluster.clusterId]: {
              status: 'ready' as const,
              noteIds: mergedIds,
              truncated:
                remainingBuffer.length > 0 ||
                droppedCount > 0 ||
                Boolean(curr?.truncated && curr?.after) ||
                Boolean(curr?.evicted),
              evicted: Boolean(curr?.evicted) || droppedCount > 0,
              ...(curr?.after ? { after: curr.after } : {}),
              partial: curr?.partial ?? false,
              loadingMore: false,
              mocsLoaded: curr?.mocsLoaded ?? false,
              ...(curr?.serverExhausted ? { serverExhausted: true } : {}),
              bufferedNotes: remainingBuffer,
              ...(curr?.mocNote ? { mocNote: curr.mocNote } : {}),
            },
          };
          expandedClustersRef.current = next;
          return next;
        });
        return;
      }

      const prevCtrl = clusterAbortMapRef.current.get(cluster.clusterId);
      prevCtrl?.abort();
      const controller = new AbortController();
      clusterAbortMapRef.current.set(cluster.clusterId, controller);
      inFlightModeByClusterRef.current.set(cluster.clusterId, {
        mode: isBatchMode ? 'batch' : 'single',
        targetCount: effectiveTarget,
        ...(isLoadAll ? { loadAll: true } : {}),
      });

      const shouldReset = reset || (needsReload && !afterCursor);
      const keepExistingOnEvictReset = Boolean(evictedNeedsReload);
      const isContinuation = Boolean(
        !shouldReset &&
          (afterCursor || (existing?.status === 'ready' && existing.noteIds.length > 0)),
      );
      setExpandedClusters((prev) => {
        const next = {
          ...prev,
          [cluster.clusterId]:
            isContinuation && existing
              ? { ...existing, status: 'ready' as const, loadingMore: true }
              : keepExistingOnEvictReset && existing && existing.noteIds.length > 0
                ? {
                    ...existing,
                    status: 'ready' as const,
                    loadingMore: true,
                    evicted: true,
                    mocsLoaded: false,
                    bufferedNotes: [],
                  }
                : {
                    status: 'loading' as const,
                    noteIds:
                      shouldReset && !keepExistingOnEvictReset ? [] : existing?.noteIds ?? [],
                    truncated:
                      shouldReset && !keepExistingOnEvictReset
                        ? false
                        : existing?.truncated ?? false,
                    ...(existing?.evicted && (keepExistingOnEvictReset || !reset)
                      ? { evicted: true }
                      : {}),
                    ...(!shouldReset && existing?.after ? { after: existing.after } : {}),
                    partial: shouldReset ? false : existing?.partial ?? false,
                    loadingMore: false,
                    mocsLoaded: shouldReset ? false : existing?.mocsLoaded ?? false,
                    bufferedNotes: shouldReset ? [] : existing?.bufferedNotes ?? [],
                    ...(existing?.mocNote ? { mocNote: existing.mocNote } : {}),
                  },
        };
        expandedClustersRef.current = next;
        return next;
      });

      const releaseSlot = await acquireClusterFetchSlot(controller.signal);
      if (!releaseSlot) {
        if (clusterAbortMapRef.current.get(cluster.clusterId) === controller) {
          clusterAbortMapRef.current.delete(cluster.clusterId);
          inFlightModeByClusterRef.current.delete(cluster.clusterId);
          rollbackClusterLoading(cluster.clusterId);
        }
        return;
      }

      const setClusterTerminalFailure = (
        code: string | undefined,
        failure: KnowledgeFailure,
        fallbackIds: string[],
        mocNote?: OverviewNoteItem,
      ) => {
        if (code === 'not_available_yet') {
          setExpandedClusters((prev) => {
            const next = {
              ...prev,
              [cluster.clusterId]: {
                status: 'notYet' as const,
                noteIds: fallbackIds,
                truncated: Boolean(existing?.evicted),
                ...(existing?.evicted ? { evicted: true } : {}),
                partial: false,
                loadingMore: false,
                ...(mocNote ? { mocNote } : {}),
              },
            };
            expandedClustersRef.current = next;
            return next;
          });
          return;
        }
        setExpandedClusters((prev) => {
          const next = {
            ...prev,
            [cluster.clusterId]:
              isContinuation && existing
                ? { ...existing, status: 'ready' as const, loadingMore: false }
                : {
                    status: 'failed' as const,
                    failure,
                    noteIds: fallbackIds,
                    truncated: Boolean(existing?.evicted),
                    ...(existing?.evicted ? { evicted: true } : {}),
                    partial: false,
                    loadingMore: false,
                    ...(mocNote ? { mocNote } : {}),
                  },
          };
          expandedClustersRef.current = next;
          return next;
        });
      };

      const toOverviewItem = (entry: {
        handle: string;
        noteId?: string;
        title: string;
        contentKind: string;
        category: string;
        compartment: KnowledgeCompartment;
      }): OverviewNoteItem => ({
        handle: entry.handle,
        ...(entry.noteId ? { noteId: entry.noteId } : {}),
        title: entry.title,
        contentKind: entry.contentKind,
        category: entry.category,
        compartment: entry.compartment,
      });

      let activeMoc: OverviewNoteItem | null =
        cluster.kind === 'moc' ? existing?.mocNote ?? null : null;

      type FetchedClusterPage =
        | {
            ok: true;
            notes: OverviewNoteItem[];
            truncated: boolean;
            after?: string;
            partial: boolean;
          }
        | { ok: false; code?: string; failure: KnowledgeFailure };

      const fetchOneClusterPage = async (
        cursor: string | undefined,
        includeMocSelf: boolean,
      ): Promise<FetchedClusterPage | null> => {
        if (cluster.kind === 'moc') {
          if (!activeMoc) {
            const resolved = await resolveMocHandleForCluster(
              cluster,
              controller.signal,
              expandedClustersRef.current[cluster.clusterId] ?? existing,
            );
            if (controller.signal.aborted) return null;
            if (!resolved.ok) {
              return {
                ok: false,
                ...(resolved.code ? { code: resolved.code } : {}),
                failure: resolved.failure,
              };
            }
            activeMoc = resolved.mocNote;
            if (!activeMoc) {
              return { ok: true, notes: [], truncated: false, partial: resolved.partial };
            }
          }
          if (!canLinks) {
            return {
              ok: true,
              notes: includeMocSelf ? [activeMoc] : [],
              truncated: false,
              partial: false,
            };
          }
          const linksRes = await loadNoteLinks({
            handle: activeMoc.handle,
            ...(cursor ? { after: cursor } : {}),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return null;
          if (!linksRes.ok) {
            if (linksRes.code === 'not_supported') {
              return {
                ok: true,
                notes: includeMocSelf ? [activeMoc] : [],
                truncated: false,
                partial: false,
              };
            }
            return {
              ok: false,
              ...(linksRes.code ? { code: linksRes.code } : {}),
              failure: linksRes.failure,
            };
          }
          activeMoc = toOverviewItem(linksRes.data.start);
          const mocKey = noteKey(activeMoc);
          const linkedItems = linksRes.data.links.map(toOverviewItem);
          const notes = includeMocSelf
            ? [activeMoc, ...linkedItems.filter((n) => noteKey(n) !== mocKey)]
            : linkedItems;
          return {
            ok: true,
            notes,
            truncated: linksRes.data.truncated,
            ...(linksRes.data.after ? { after: linksRes.data.after } : {}),
            partial: linksRes.data.partial,
          };
        }

        const pageRes = await loadClusterNotes({
          sourceId: activeId,
          cluster,
          ...(cursor ? { after: cursor } : {}),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return null;
        if (!pageRes.ok) {
          return {
            ok: false,
            ...(pageRes.code ? { code: pageRes.code } : {}),
            failure: pageRes.failure,
          };
        }
        return {
          ok: true,
          notes: pageRes.page.notes,
          truncated: pageRes.page.truncated,
          ...(pageRes.page.after ? { after: pageRes.page.after } : {}),
          partial: pageRes.page.partial,
        };
      };

      try {
        if (controller.signal.aborted) {
          if (clusterAbortMapRef.current.get(cluster.clusterId) === controller) {
            rollbackClusterLoading(cluster.clusterId);
          }
          return;
        }

        const isMocItem = (item: OverviewNoteItem): boolean =>
          graphNodeVisualKind(item.category, item.contentKind) === 'moc';

        const latestRec = expandedClustersRef.current[cluster.clusterId] ?? existing;
        const targetCount = isBatchMode
          ? (requestedTarget ?? GRAPH_CLUSTER_BATCH_SIZE)
          : GRAPH_OVERVIEW_NOTES_PAGE;
        const maxPages = isBatchMode
          ? Math.max(
              GRAPH_CLUSTER_BATCH_MAX_PAGES,
              Math.ceil(targetCount / GRAPH_OVERVIEW_NOTES_PAGE) + 2,
            )
          : 1;

        const mocCollected: OverviewNoteItem[] = [];
        const leafCollected: OverviewNoteItem[] = [];
        const collectedKeys = new Set<string>(
          shouldReset ? [] : [...(latestRec?.noteIds ?? [])],
        );
        if (!shouldReset && latestRec?.bufferedNotes?.length) {
          for (const buffered of latestRec.bufferedNotes) {
            const k = noteKey(buffered);
            if (collectedKeys.has(k)) continue;
            collectedKeys.add(k);
            if (isMocItem(buffered)) {
              mocCollected.push(buffered);
            } else {
              leafCollected.push(buffered);
            }
          }
        }

        let mocsLoaded =
          cluster.kind === 'moc'
            ? true
            : shouldReset
              ? false
              : latestRec?.mocsLoaded ?? false;
        let nextCursor = shouldReset ? undefined : afterCursor ?? latestRec?.after;
        let hasMorePages =
          !shouldReset && latestRec && latestRec.noteIds.length > 0
            ? Boolean(afterCursor) || (Boolean(latestRec.truncated) && !latestRec.serverExhausted)
            : true;
        let anyPartial = shouldReset ? false : latestRec?.partial ?? false;
        let pagesFetched = 0;

        // Always drain ALL relaybrain:note-moc hub notes in the cluster first before spending slots on leaf notes.
        if (!mocsLoaded && (cluster.mocCount ?? 0) > 0 && cluster.kind !== 'moc') {
          const maxMocPages = Math.max(20, Math.ceil(GRAPH_LOAD_ALL_MAX_BATCH / GRAPH_OVERVIEW_NOTES_PAGE));
          let mocCursor: string | undefined;
          let mocHasMore = true;
          let mocPagesFetched = 0;
          while (mocHasMore && mocPagesFetched < maxMocPages && mocCollected.length < GRAPH_LOAD_ALL_MAX_BATCH) {
            const mocRes = await loadClusterNotes({
              sourceId: activeId,
              cluster,
              ...(mocCursor ? { after: mocCursor } : {}),
              noteType: 'moc',
              signal: controller.signal,
            });
            if (controller.signal.aborted) {
              if (clusterAbortMapRef.current.get(cluster.clusterId) === controller) {
                rollbackClusterLoading(cluster.clusterId);
              }
              return;
            }
            mocPagesFetched += 1;
            if (!mocRes.ok) {
              mocHasMore = false;
              break;
            }
            anyPartial = anyPartial || mocRes.page.partial;
            cacheMocNotes(mocRes.page.notes, true);
            for (const n of mocRes.page.notes) {
              const k = noteKey(n);
              if (collectedKeys.has(k)) continue;
              collectedKeys.add(k);
              if (isMocItem(n)) {
                mocCollected.push(n);
              } else {
                leafCollected.push(n);
              }
            }
            mocHasMore = Boolean(mocRes.page.truncated && mocRes.page.after);
            mocCursor = mocHasMore ? mocRes.page.after : undefined;
          }
          mocsLoaded = true;
        }

        while (
          mocCollected.length + leafCollected.length < targetCount &&
          pagesFetched < maxPages &&
          hasMorePages
        ) {
          const includeMocSelf =
            cluster.kind === 'moc' &&
            nextCursor === undefined &&
            (!isContinuation || shouldReset || (activeMoc ? !collectedKeys.has(noteKey(activeMoc)) : true));
          const pageOutcome = await fetchOneClusterPage(nextCursor, includeMocSelf);
          if (!pageOutcome || controller.signal.aborted) {
            if (clusterAbortMapRef.current.get(cluster.clusterId) === controller) {
              rollbackClusterLoading(cluster.clusterId);
            }
            return;
          }
          pagesFetched += 1;

          if (!pageOutcome.ok) {
            if (
              mocCollected.length + leafCollected.length === 0 &&
              (shouldReset || (latestRec?.noteIds.length ?? 0) === 0)
            ) {
              setClusterTerminalFailure(
                pageOutcome.code,
                pageOutcome.failure,
                shouldReset && !keepExistingOnEvictReset ? [] : latestRec?.noteIds ?? [],
                activeMoc ?? undefined,
              );
              return;
            }
            break;
          }

          anyPartial = anyPartial || pageOutcome.partial;
          for (const n of pageOutcome.notes) {
            const k = noteKey(n);
            if (collectedKeys.has(k)) continue;
            collectedKeys.add(k);
            if (isMocItem(n)) {
              mocCollected.push(n);
            } else {
              leafCollected.push(n);
            }
          }
          hasMorePages = pageOutcome.truncated && Boolean(pageOutcome.after);
          nextCursor = hasMorePages ? pageOutcome.after : undefined;
          if (!hasMorePages) break;
        }

        // Place ALL green MOC hubs first; leaf notes only fill remaining batch slots.
        const remainingLeafSlots = Math.max(0, targetCount - mocCollected.length);
        const batchToRender = [
          ...mocCollected,
          ...leafCollected.slice(0, remainingLeafSlots),
        ];
        const remainingBuffer = leafCollected.slice(remainingLeafSlots);
        const collected = batchToRender;
        const directedFrom = activeMoc
          ? { sourceId: noteKey(activeMoc), direction: 'out' as const }
          : undefined;
        const { addedIds, droppedCount } = addNotesAroundAnchor(
          cluster.clusterId,
          anchorX,
          anchorY,
          anchorR,
          batchToRender,
          directedFrom,
        );
        const serverHasMore = Boolean(hasMorePages && (nextCursor || pagesFetched === 0));
        if (
          isLoadAll &&
          collected.length >= targetCount &&
          (serverHasMore || remainingBuffer.length > 0)
        ) {
          setCanvasBanner(
            'Loaded 1,000 notes (canvas safety limit); use Filter or Enter node to explore further.',
          );
        }

        setExpandedClusters((prev) => {
          const curr = prev[cluster.clusterId];
          const prevIds =
            shouldReset && !keepExistingOnEvictReset
              ? []
              : (curr?.noteIds ?? []).filter((id) => canvasNotesRef.current.has(id));
          const mergedIds = [...prevIds];
          for (const id of addedIds) {
            if (!mergedIds.includes(id)) mergedIds.push(id);
          }
          const stillEvicted = isContinuation
            ? Boolean(curr?.evicted) || droppedCount > 0
            : droppedCount > 0;
          const next = {
            ...prev,
            [cluster.clusterId]: {
              status: 'ready' as const,
              noteIds: mergedIds,
              truncated:
                serverHasMore ||
                remainingBuffer.length > 0 ||
                droppedCount > 0 ||
                (stillEvicted && !serverHasMore),
              evicted: stillEvicted,
              ...(serverHasMore && nextCursor ? { after: nextCursor } : {}),
              serverExhausted: !serverHasMore,
              partial: anyPartial,
              loadingMore: false,
              mocsLoaded,
              bufferedNotes: remainingBuffer,
              ...(activeMoc ? { mocNote: activeMoc } : {}),
            },
          };
          expandedClustersRef.current = next;
          return next;
        });
        if (addedIds.length > 0) autoFitRef.current = true;
      } finally {
        releaseSlot();
        if (clusterAbortMapRef.current.get(cluster.clusterId) === controller) {
          clusterAbortMapRef.current.delete(cluster.clusterId);
          inFlightModeByClusterRef.current.delete(cluster.clusterId);
        }
      }
    },
    [
      acquireClusterFetchSlot,
      activeId,
      addNotesAroundAnchor,
      cacheMocNotes,
      canLinks,
      pointByClusterId,
      resolveMocHandleForCluster,
      rollbackClusterLoading,
      touchNoteIds,
    ],
  );

  const expandNoteConnections = useCallback(
    async (note: CanvasGalaxyNote, useMoreCursor = false) => {
      if (!canNeighbourhood && !canLinks) return;
      if (!useMoreCursor && note.linksExpanded) return;
      if (useMoreCursor && !note.linksAfter) return;
      if (busyAction) return;

      canvasOpAbortRef.current?.abort();
      const controller = new AbortController();
      canvasOpAbortRef.current = controller;
      touchNoteIds([note.id]);
      setBusyAction(`note:${note.id}`);
      setCanvasBanner(null);

      try {
        if (canNeighbourhood) {
          const res = await loadGraphNeighbourhood({
            handle: note.handle,
            depth: 1,
            ...(useMoreCursor && note.linksAfter ? { after: note.linksAfter } : {}),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (!res.ok) {
            setCanvasBanner(
              res.code === 'not_available_yet' ? GRAPH_NOT_AVAILABLE_YET_TEXT : failureMessage(res.failure),
            );
            return;
          }
          const incomingNotes: OverviewNoteItem[] = res.data.nodes.map((n) => ({
            handle: n.handle,
            ...(n.noteId ? { noteId: n.noteId } : {}),
            title: n.title,
            contentKind: n.contentKind,
            category: n.category,
            compartment: n.compartment,
          }));
          const { droppedCount } = addNotesAroundAnchor(
            note.clusterIds[0] ?? null,
            note.x,
            note.y,
            18,
            incomingNotes,
            undefined,
            new Set([note.id]),
          );
          setCanvasNotes((prev) => {
            const next = new Map(prev);
            const cur = next.get(note.id);
            if (cur) {
              const nextHandle =
                noteKey(res.data.start) === note.id ? res.data.start.handle : cur.handle;
              next.set(note.id, {
                ...cur,
                handle: nextHandle,
                linksExpanded: true,
                linksTruncated: res.data.truncated || droppedCount > 0,
                linksAfter: res.data.truncated ? res.data.after : undefined,
                references: mergeGraphReferences(cur.references, res.data.start.references ?? []),
              });
            }
            canvasNotesRef.current = next;
            return next;
          });
          setCanvasEdges((prev) => {
            const next = new Map(prev);
            for (const entry of res.data.nodes) {
              const targetId = noteKey(entry);
              if (!canvasNotesRef.current.has(targetId) || !canvasNotesRef.current.has(note.id)) continue;
              if (entry.linked) {
                const k = `${note.id}\u0000${targetId}`;
                if (!next.has(k) && next.size < GRAPH_MAX_EDGES) {
                  next.set(k, { key: k, fromId: note.id, toId: targetId });
                }
              }
              if (entry.backlinked) {
                const k = `${targetId}\u0000${note.id}`;
                if (!next.has(k) && next.size < GRAPH_MAX_EDGES) {
                  next.set(k, { key: k, fromId: targetId, toId: note.id });
                }
              }
            }
            canvasEdgesRef.current = next;
            return next;
          });
          if (res.data.partial) setCanvasBanner(GRAPH_PARTIAL_TEXT);
        } else if (canLinks) {
          const res = await loadNoteLinks({
            handle: note.handle,
            ...(useMoreCursor && note.linksAfter ? { after: note.linksAfter } : {}),
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (!res.ok) {
            setCanvasBanner(
              res.code === 'not_available_yet' ? GRAPH_NOT_AVAILABLE_YET_TEXT : failureMessage(res.failure),
            );
            return;
          }
          const incomingNotes: OverviewNoteItem[] = res.data.links.map((n) => ({
            handle: n.handle,
            ...(n.noteId ? { noteId: n.noteId } : {}),
            title: n.title,
            contentKind: n.contentKind,
            category: n.category,
            compartment: n.compartment,
          }));
          const { droppedCount } = addNotesAroundAnchor(
            note.clusterIds[0] ?? null,
            note.x,
            note.y,
            18,
            incomingNotes,
            { sourceId: note.id, direction: 'out' },
            new Set([note.id]),
          );
          setCanvasNotes((prev) => {
            const next = new Map(prev);
            const cur = next.get(note.id);
            if (cur) {
              next.set(note.id, {
                ...cur,
                handle: res.data.start.handle,
                linksExpanded: true,
                linksTruncated: res.data.truncated || droppedCount > 0,
                linksAfter: res.data.truncated ? res.data.after : undefined,
              });
            }
            canvasNotesRef.current = next;
            return next;
          });
          if (res.data.partial) setCanvasBanner(GRAPH_PARTIAL_TEXT);
        }
      } finally {
        if (canvasOpAbortRef.current === controller) {
          canvasOpAbortRef.current = null;
          setBusyAction(null);
        }
      }
    },
    [addNotesAroundAnchor, busyAction, canLinks, canNeighbourhood, touchNoteIds],
  );

  const handleDiscoverClusterEdges = useCallback(
    async (noteIds: readonly string[], cluster?: OverviewClusterItem | null) => {
      const canProbeOneHop = canNeighbourhood || canLinks || canBacklinks;
      if ((!canEdges && !canProbeOneHop) || busyAction) return;
      const candidates = noteIds
        .map((id) => canvasNotesRef.current.get(id))
        .filter((n): n is CanvasGalaxyNote => Boolean(n));
      if (candidates.length === 0) return;

      const mocTargets = candidates
        .filter((n) => n.visualKind === 'moc' && !n.linksExpanded)
        .slice(0, 50);
      const mocTargetSet = new Set(mocTargets.map((n) => n.id));
      const degreeById = new Map<string, number>();
      for (const edge of canvasEdgesRef.current.values()) {
        degreeById.set(edge.fromId, (degreeById.get(edge.fromId) ?? 0) + 1);
        degreeById.set(edge.toId, (degreeById.get(edge.toId) ?? 0) + 1);
      }
      const extraHubQuota = mocTargets.length < 12 ? Math.min(6, Math.max(0, 12 - mocTargets.length)) : 0;
      const extraHubTargets =
        extraHubQuota > 0
          ? candidates
              .filter(
                (n) =>
                  !mocTargetSet.has(n.id) &&
                  !n.linksExpanded &&
                  n.visualKind !== 'document',
              )
              .sort((a, b) => {
                const aRank = a.visualKind === 'decision' ? 0 : 1;
                const bRank = b.visualKind === 'decision' ? 0 : 1;
                return (
                  aRank - bRank ||
                  (degreeById.get(b.id) ?? 0) - (degreeById.get(a.id) ?? 0)
                );
              })
              .slice(0, extraHubQuota)
          : [];
      const hubTargets = canProbeOneHop ? [...mocTargets, ...extraHubTargets] : [];

      if (hubTargets.length === 0 && (!canEdges || candidates.length < 2)) return;

      edgesAbortRef.current?.abort();
      const controller = new AbortController();
      edgesAbortRef.current = controller;
      setBusyAction('edges');
      setLinkProgressText(null);
      setCanvasBanner(null);

      const scannedNoteIds = new Set<string>(candidates.map((n) => n.id));
      const knownEdges = new Map<string, CanvasGalaxyEdge>(canvasEdgesRef.current);
      let anyPartial = false;
      let anySuccess = false;
      let firstFailureText: string | null = null;

      const recordEdge = (targetMap: Map<string, CanvasGalaxyEdge>, fromId: string, toId: string) => {
        if (!fromId || !toId || fromId === toId) return;
        const k = `${fromId}\u0000${toId}`;
        if (!targetMap.has(k) && targetMap.size < GRAPH_MAX_EDGES) {
          targetMap.set(k, { key: k, fromId, toId });
        }
      };

      try {
        // Phase 1: automatically fetch 1-hop outgoing + backlinks for loaded green MOCs and bounded top hubs.
        if (hubTargets.length > 0) {
          let hubsDone = 0;
          const totalHubs = hubTargets.length;
          const updateHubProgress = () => {
            const label = `Linking ${hubsDone}/${totalHubs}…`;
            setLinkProgressText(label);
            setCanvasBanner(label);
          };
          updateHubProgress();

          await runBoundedConcurrency(hubTargets, GRAPH_PAIRWISE_CONCURRENCY, async (hubNote) => {
            if (controller.signal.aborted) return false;
            let expandedViaNeighbourhood = false;
            if (canNeighbourhood) {
              const res = await loadGraphNeighbourhood({
                handle: hubNote.handle,
                depth: 1,
                signal: controller.signal,
              });
              if (controller.signal.aborted) return false;
              if (res.ok) {
                expandedViaNeighbourhood = true;
                anySuccess = true;
                if (res.data.partial) anyPartial = true;
                const incomingNotes: OverviewNoteItem[] = res.data.nodes.map((n) => ({
                  handle: n.handle,
                  ...(n.noteId ? { noteId: n.noteId } : {}),
                  title: n.title,
                  contentKind: n.contentKind,
                  category: n.category,
                  compartment: n.compartment,
                }));
                for (const item of incomingNotes) {
                  scannedNoteIds.add(noteKey(item));
                }
                const { droppedCount } = addNotesAroundAnchor(
                  hubNote.clusterIds[0] ?? focusStateRef.current?.clusterId ?? null,
                  hubNote.x,
                  hubNote.y,
                  18,
                  incomingNotes,
                  undefined,
                  new Set([hubNote.id, ...scannedNoteIds]),
                );
                setCanvasNotes((prev) => {
                  const next = new Map(prev);
                  const cur = next.get(hubNote.id);
                  if (cur) {
                    const nextHandle =
                      noteKey(res.data.start) === hubNote.id ? res.data.start.handle : cur.handle;
                    next.set(hubNote.id, {
                      ...cur,
                      handle: nextHandle,
                      linksExpanded: true,
                      linksTruncated: res.data.truncated || droppedCount > 0,
                      linksAfter: res.data.truncated ? res.data.after : undefined,
                      references: mergeGraphReferences(cur.references, res.data.start.references ?? []),
                    });
                  }
                  canvasNotesRef.current = next;
                  return next;
                });
                for (const entry of res.data.nodes) {
                  const targetId = noteKey(entry);
                  if (!canvasNotesRef.current.has(targetId) || !canvasNotesRef.current.has(hubNote.id)) continue;
                  if (entry.linked) recordEdge(knownEdges, hubNote.id, targetId);
                  if (entry.backlinked) recordEdge(knownEdges, targetId, hubNote.id);
                }
                setCanvasEdges((prev) => {
                  const next = new Map(prev);
                  for (const entry of res.data.nodes) {
                    const targetId = noteKey(entry);
                    if (!canvasNotesRef.current.has(targetId) || !canvasNotesRef.current.has(hubNote.id)) continue;
                    if (entry.linked) recordEdge(next, hubNote.id, targetId);
                    if (entry.backlinked) recordEdge(next, targetId, hubNote.id);
                  }
                  canvasEdgesRef.current = next;
                  return next;
                });
              } else if (res.code !== 'not_supported') {
                firstFailureText ??=
                  res.code === 'not_available_yet'
                    ? GRAPH_NOT_AVAILABLE_YET_TEXT
                    : failureMessage(res.failure);
              }
            }

            if (!expandedViaNeighbourhood && (canLinks || canBacklinks)) {
              const anchorCluster = hubNote.clusterIds[0] ?? focusStateRef.current?.clusterId ?? null;
              let anyHopOk = false;
              let latestHandle = hubNote.handle;
              let anyTruncated = false;
              let nextAfter: string | undefined;

              if (canLinks) {
                const linksRes = await loadNoteLinks({
                  handle: hubNote.handle,
                  signal: controller.signal,
                });
                if (controller.signal.aborted) return false;
                if (linksRes.ok) {
                  anyHopOk = true;
                  anySuccess = true;
                  if (linksRes.data.partial) anyPartial = true;
                  if (noteKey(linksRes.data.start) === hubNote.id) {
                    latestHandle = linksRes.data.start.handle;
                  }
                  const outItems: OverviewNoteItem[] = linksRes.data.links.map((n) => ({
                    handle: n.handle,
                    ...(n.noteId ? { noteId: n.noteId } : {}),
                    title: n.title,
                    contentKind: n.contentKind,
                    category: n.category,
                    compartment: n.compartment,
                  }));
                  for (const item of outItems) {
                    const targetId = noteKey(item);
                    scannedNoteIds.add(targetId);
                    if (canvasNotesRef.current.has(hubNote.id) || scannedNoteIds.has(hubNote.id)) {
                      recordEdge(knownEdges, hubNote.id, targetId);
                    }
                  }
                  const { droppedCount } = addNotesAroundAnchor(
                    anchorCluster,
                    hubNote.x,
                    hubNote.y,
                    18,
                    outItems,
                    { sourceId: hubNote.id, direction: 'out' },
                    new Set([hubNote.id, ...scannedNoteIds]),
                  );
                  if (linksRes.data.truncated || droppedCount > 0) anyTruncated = true;
                  if (linksRes.data.truncated && linksRes.data.after) nextAfter = linksRes.data.after;
                } else {
                  firstFailureText ??=
                    linksRes.code === 'not_available_yet'
                      ? GRAPH_NOT_AVAILABLE_YET_TEXT
                      : failureMessage(linksRes.failure);
                }
              }

              if (canBacklinks) {
                const backlinksRes = await loadNoteBacklinks({
                  handle: hubNote.handle,
                  signal: controller.signal,
                });
                if (controller.signal.aborted) return false;
                if (backlinksRes.ok) {
                  anyHopOk = true;
                  anySuccess = true;
                  if (backlinksRes.page.partial) anyPartial = true;
                  const backItems: OverviewNoteItem[] = backlinksRes.page.backlinks.map((n) => ({
                    handle: n.handle,
                    ...(n.noteId ? { noteId: n.noteId } : {}),
                    title: n.title,
                    contentKind: n.contentKind || 'docs',
                    category: n.category,
                    compartment: n.compartment,
                  }));
                  for (const item of backItems) {
                    const targetId = noteKey(item);
                    scannedNoteIds.add(targetId);
                    if (canvasNotesRef.current.has(hubNote.id) || scannedNoteIds.has(hubNote.id)) {
                      recordEdge(knownEdges, targetId, hubNote.id);
                    }
                  }
                  const { droppedCount } = addNotesAroundAnchor(
                    anchorCluster,
                    hubNote.x,
                    hubNote.y,
                    18,
                    backItems,
                    { sourceId: hubNote.id, direction: 'in' },
                    new Set([hubNote.id, ...scannedNoteIds]),
                  );
                  if (backlinksRes.page.truncated || droppedCount > 0) anyTruncated = true;
                } else {
                  firstFailureText ??=
                    backlinksRes.code === 'not_available_yet'
                      ? GRAPH_NOT_AVAILABLE_YET_TEXT
                      : failureMessage(backlinksRes.failure);
                }
              }

              if (anyHopOk) {
                setCanvasNotes((prev) => {
                  const next = new Map(prev);
                  const cur = next.get(hubNote.id);
                  if (cur) {
                    next.set(hubNote.id, {
                      ...cur,
                      handle: latestHandle,
                      linksExpanded: true,
                      linksTruncated: anyTruncated,
                      linksAfter: nextAfter,
                    });
                  }
                  canvasNotesRef.current = next;
                  return next;
                });
              }
            }

            hubsDone += 1;
            updateHubProgress();
            return !controller.signal.aborted;
          });
          if (controller.signal.aborted) return;
        }

        // Phase 2: chunk pairwise POST /knowledge-contents/edges across ALL loaded cluster notes (no 25/150 truncation).
        if (canEdges) {
          const allEdgeCandidates = [...scannedNoteIds]
            .map((id) => canvasNotesRef.current.get(id))
            .filter((n): n is CanvasGalaxyNote => Boolean(n));
          const batches = buildClusterEdgeBatches(allEdgeCandidates);
          if (batches.length > 0) {
            let batchesDone = 0;
            const totalBatches = batches.length;
            const updateBatchProgress = () => {
              const label = `Linking ${batchesDone}/${totalBatches}…`;
              setLinkProgressText(label);
              setCanvasBanner(label);
            };
            updateBatchProgress();

            await runBoundedConcurrency(batches, GRAPH_PAIRWISE_CONCURRENCY, async (batch) => {
              if (controller.signal.aborted) return false;
              const res = await loadGraphEdges({
                handles: batch.handles,
                signal: controller.signal,
              });
              if (controller.signal.aborted) return false;
              if (!res.ok) {
                firstFailureText ??=
                  res.code === 'not_available_yet'
                    ? GRAPH_NOT_AVAILABLE_YET_TEXT
                    : failureMessage(res.failure);
              } else {
                anySuccess = true;
                if (res.data.partial) anyPartial = true;
                const byHandle = new Map(batch.handleToId);
                for (const n of canvasNotesRef.current.values()) byHandle.set(n.handle, n.id);
                for (const edge of res.data.edges) {
                  const fromId = byHandle.get(edge.from);
                  const toId = byHandle.get(edge.to);
                  if (fromId && toId) recordEdge(knownEdges, fromId, toId);
                }
                setCanvasEdges((prev) => {
                  const next = new Map(prev);
                  for (const edge of res.data.edges) {
                    const fromId = byHandle.get(edge.from);
                    const toId = byHandle.get(edge.to);
                    if (fromId && toId) recordEdge(next, fromId, toId);
                  }
                  canvasEdgesRef.current = next;
                  return next;
                });
              }
              batchesDone += 1;
              updateBatchProgress();
              return !controller.signal.aborted;
            });
            if (controller.signal.aborted) return;
          }
        }

        const matchedEdges = [...knownEdges.values()].filter(
          (edge) => scannedNoteIds.has(edge.fromId) && scannedNoteIds.has(edge.toId),
        );
        const clusterComp = cluster?.compartment ?? null;
        const connectedHubIds = new Set<string>();
        for (const edge of matchedEdges) {
          for (const endpointId of [edge.fromId, edge.toId]) {
            const node = canvasNotesRef.current.get(endpointId);
            if (!node) continue;
            const isBridge =
              clusterComp !== null &&
              compartmentIdOf(node.compartment) !== clusterComp;
            if (node.visualKind === 'moc' || isBridge) {
              connectedHubIds.add(endpointId);
            }
          }
        }

        if (matchedEdges.length > 0) {
          const linkWord = matchedEdges.length === 1 ? 'link' : 'links';
          const noteWord = scannedNoteIds.size === 1 ? 'note' : 'notes';
          const hubCount = connectedHubIds.size;
          const hubWord = hubCount === 1 ? 'hub' : 'hubs';
          setCanvasBanner(
            `Found ${matchedEdges.length} ${linkWord} across ${scannedNoteIds.size} ${noteWord} (${hubCount} connected ${hubWord})`,
          );
        } else if (!anySuccess && firstFailureText) {
          setCanvasBanner(firstFailureText);
        } else {
          setCanvasBanner(
            anyPartial
              ? `No links found for the currently loaded notes · ${GRAPH_PARTIAL_TEXT}`
              : 'No links found for the currently loaded notes',
          );
        }
      } finally {
        if (edgesAbortRef.current === controller) {
          edgesAbortRef.current = null;
          setLinkProgressText(null);
          setBusyAction(null);
        }
      }
    },
    [addNotesAroundAnchor, busyAction, canBacklinks, canEdges, canLinks, canNeighbourhood],
  );

  const handleMoreMocNotes = useCallback(() => {
    if (
      overviewState.status !== 'ready' ||
      !overviewState.page.truncated ||
      !overviewState.page.after ||
      overviewState.loadingMoreNotes
    ) {
      return;
    }
    const cursor = overviewState.page.after;
    const current = overviewState;
    moreNotesAbortRef.current?.abort();
    const controller = new AbortController();
    moreNotesAbortRef.current = controller;
    setOverviewState({ ...current, loadingMoreNotes: true });

    void loadGraphOverview({
      sourceId: activeId,
      group,
      after: cursor,
      signal: controller.signal,
    }).then((outcome) => {
      if (controller.signal.aborted) return;
      if (!outcome.ok) {
        setOverviewState({ ...current, loadingMoreNotes: false });
        return;
      }
      cacheMocNotes(outcome.page.notes);
      const seen = new Set(current.page.notes.map((n) => n.handle));
      const mergedNotes = [
        ...current.page.notes,
        ...outcome.page.notes.filter((n) => !seen.has(n.handle)),
      ];
      setOverviewState({
        status: 'ready',
        loadingMoreNotes: false,
        page: {
          ...current.page,
          notes: mergedNotes,
          truncated: outcome.page.truncated,
          after: outcome.page.after,
          partial: current.page.partial || outcome.page.partial,
        },
      });
    });
  }, [activeId, cacheMocNotes, group, overviewState]);

  const handleLoadMoreClusters = useCallback(() => {
    if (
      overviewState.status !== 'ready' ||
      !overviewState.page.truncatedClusters ||
      !overviewState.page.clusterAfter ||
      overviewState.loadingMoreClusters
    ) {
      return;
    }
    const cursor = overviewState.page.clusterAfter;
    const current = overviewState;
    moreClustersAbortRef.current?.abort();
    const controller = new AbortController();
    moreClustersAbortRef.current = controller;
    setOverviewState({ ...current, loadingMoreClusters: true });

    void loadGraphOverview({
      sourceId: activeId,
      group,
      clustersOnly: true,
      clusterOrder,
      ...(group === 'compartment' && clusterKind !== 'all' ? { clusterKind } : {}),
      ...(serverClusterQuery ? { clusterQuery: serverClusterQuery } : {}),
      clusterAfter: cursor,
      signal: controller.signal,
    }).then((outcome) => {
      if (controller.signal.aborted) return;
      if (!outcome.ok) {
        setOverviewState({ ...current, loadingMoreClusters: false });
        return;
      }
      const seenIds = new Set(current.page.clusters.map((c) => c.clusterId));
      const mergedClusters = [
        ...current.page.clusters,
        ...outcome.page.clusters.filter((c) => !seenIds.has(c.clusterId)),
      ];
      const existingEdges = current.page.clusterEdges ?? [];
      const seenEdges = new Set(existingEdges.map((e) => `${e.from}\u0000${e.to}`));
      const mergedEdges = [
        ...existingEdges,
        ...(outcome.page.clusterEdges ?? []).filter((e) => !seenEdges.has(`${e.from}\u0000${e.to}`)),
      ];
      setOverviewState({
        status: 'ready',
        loadingMoreNotes: current.loadingMoreNotes,
        loadingMoreClusters: false,
        page: {
          ...current.page,
          clusters: mergedClusters,
          clusterEdges: mergedEdges,
          truncatedClusters: outcome.page.truncatedClusters,
          totalClusters: outcome.page.totalClusters ?? current.page.totalClusters,
          clusterAfter: outcome.page.clusterAfter,
          partial: current.page.partial || outcome.page.partial,
        },
      });
      setDrilldownAnnouncement(
        `Loaded ${mergedClusters.length}${outcome.page.totalClusters ? ` of ${outcome.page.totalClusters}` : ''} readable hubs.`,
      );
    });
  }, [activeId, clusterKind, clusterOrder, group, overviewState, serverClusterQuery]);

  const zoomBy = useCallback((factor: number) => {
    setCamera((cam) =>
      zoomCameraAtCursor(
        cam,
        factor,
        OVERVIEW_WIDTH / 2,
        OVERVIEW_HEIGHT / 2,
        OVERVIEW_WIDTH,
        OVERVIEW_HEIGHT,
        ZOOM_MIN,
        ZOOM_MAX,
      ),
    );
  }, []);

  // Requirement 2: Native non-passive wheel listener on the canvas stage container.
  useEffect(() => {
    if (viewMode !== 'canvas' || overviewState.status !== 'ready') return undefined;
    if (embeddedFocusNote || listDrillCluster) return undefined;
    const stageEl = stageRef.current;
    if (!stageEl) return undefined;

    const onNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const factor = event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
      const rect = svgRef.current?.getBoundingClientRect();
      const { x: cursorX, y: cursorY } = clientPointToSvgViewBox(
        event.clientX,
        event.clientY,
        rect,
        OVERVIEW_WIDTH,
        OVERVIEW_HEIGHT,
      );
      setCamera((cam) =>
        zoomCameraAtCursor(
          cam,
          factor,
          cursorX,
          cursorY,
          OVERVIEW_WIDTH,
          OVERVIEW_HEIGHT,
          ZOOM_MIN,
          ZOOM_MAX,
        ),
      );
    };

    stageEl.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', onNativeWheel);
    };
  }, [embeddedFocusNote, listDrillCluster, overviewState.status, viewMode]);

  // KV-G9: In-app workspace maximize toggle (keeps RelayHall sidebar visible; zero browser Fullscreen API calls).
  const toggleWorkspaceMaximized = useCallback(() => {
    if (onToggleWorkspaceMaximized) {
      onToggleWorkspaceMaximized();
    }
    if (workspaceMaximized === undefined) {
      setInternalWorkspaceMaximized((prev) => !prev);
    }
  }, [onToggleWorkspaceMaximized, workspaceMaximized]);

  const exitWorkspaceMaximized = useCallback(() => {
    if (!isWorkspaceMaximized) return;
    if (onToggleWorkspaceMaximized) {
      onToggleWorkspaceMaximized();
    }
    if (workspaceMaximized === undefined) {
      setInternalWorkspaceMaximized(false);
    }
  }, [isWorkspaceMaximized, onToggleWorkspaceMaximized, workspaceMaximized]);

  const fitGalaxyToView = useCallback((onlyZoomOut = false) => {
    if (layoutPoints.length === 0) {
      setCamera({ x: 0, y: 0, scale: 1 });
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of layoutPoints) {
      if (focusState && pt.cluster.clusterId !== focusState.clusterId) continue;
      const pad = pt.radius + 48;
      minX = Math.min(minX, pt.x - pad);
      maxX = Math.max(maxX, pt.x + pad);
      minY = Math.min(minY, pt.y - pad);
      maxY = Math.max(maxY, pt.y + pad);
    }
    for (const n of canvasNotesRef.current.values()) {
      if (focusState && !n.clusterIds.includes(focusState.clusterId)) continue;
      minX = Math.min(minX, n.x - 40);
      maxX = Math.max(maxX, n.x + 40);
      minY = Math.min(minY, n.y - 36);
      maxY = Math.max(maxY, n.y + 36);
    }
    if (!Number.isFinite(minX)) {
      setCamera({ x: 0, y: 0, scale: 1 });
      return;
    }
    setCamera((prev) =>
      fitCameraToBounds(
        { minX, maxX, minY, maxY },
        OVERVIEW_WIDTH,
        OVERVIEW_HEIGHT,
        ZOOM_MIN,
        onlyZoomOut ? Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, prev.scale)) : ZOOM_MAX,
      ),
    );
  }, [focusState, layoutPoints]);

  // Card 5d588330 (E1240): after Reset or after a hub's notes land, keep the
  // whole graph in view (zooming out only, never past 100 %) while the layout
  // settles, until the person points, scrolls or types inside the canvas.
  useEffect(() => {
    if (!autoFitRef.current) return;
    fitGalaxyToView(true);
  }, [canvasNotes, fitGalaxyToView]);

  const resetGalaxyView = useCallback(() => {
    setCamera({ x: 0, y: 0, scale: 1 });
    setHubOverrides({});
    focusStateRef.current = null;
    setFocusState(null);
    setContextMenu(null);
    // Reset fits the graph (never past 100 %), so no hub or title is left outside.
    autoFitRef.current = true;
    fitGalaxyToView(true);
  }, [fitGalaxyToView]);

  const focusHubInCamera = useCallback(
    (clusterId: string) => {
      const pt = pointByClusterId.get(clusterId);
      if (!pt) return;
      const targetScale = Math.max(camera.scale, 1.55);
      setCamera({
        x: Math.round((OVERVIEW_WIDTH / 2 - pt.x) * targetScale),
        y: Math.round((OVERVIEW_HEIGHT / 2 - pt.y) * targetScale),
        scale: Math.min(ZOOM_MAX, targetScale),
      });
    },
    [camera.scale, pointByClusterId],
  );

  const focusPointInCamera = useCallback(
    (x: number, y: number, minTargetScale = 1.65) => {
      const targetScale = Math.max(camera.scale, minTargetScale);
      setCamera({
        x: Math.round((OVERVIEW_WIDTH / 2 - x) * targetScale),
        y: Math.round((OVERVIEW_HEIGHT / 2 - y) * targetScale),
        scale: Math.min(ZOOM_MAX, targetScale),
      });
    },
    [camera.scale],
  );

  // Requirement 7: Focus View entry & exit helpers.
  const enterClusterFocus = useCallback(
    (cluster: OverviewClusterItem) => {
      setContextMenu(null);
      setPinnedPopTarget(null);
      const nextFocus: GalaxyFocusState = { clusterId: cluster.clusterId };
      focusStateRef.current = nextFocus;
      setFocusState(nextFocus);
      const nextSel: GalaxySelection = { kind: 'cluster', clusterId: cluster.clusterId };
      selectionRef.current = nextSel;
      setSelection(nextSel);
      focusHubInCamera(cluster.clusterId);
      const existing = expandedClustersRef.current[cluster.clusterId];
      if (existing?.noteIds.length) {
        touchNoteIds(existing.noteIds);
      }
      const emptyNeedsReload = Boolean(
        existing &&
          existing.noteIds.length === 0 &&
          (cluster.noteCount === undefined || cluster.noteCount > 0) &&
          existing.status !== 'loading',
      );
      const evictedNeedsReload = Boolean(
        existing?.evicted && !existing.after && existing.status !== 'loading',
      );
      const needsReset = emptyNeedsReload || evictedNeedsReload;
      if (!existing) {
        void expandClusterNotes(cluster, { batchSize: GRAPH_CLUSTER_BATCH_SIZE });
      } else if (
        existing.status !== 'loading' &&
        (needsReset ||
          existing.truncated ||
          (existing.bufferedNotes?.length ?? 0) > 0 ||
          (!existing.mocsLoaded && (cluster.mocCount ?? 0) > 0 && cluster.kind !== 'moc'))
      ) {
        void expandClusterNotes(cluster, {
          batchSize: GRAPH_CLUSTER_BATCH_SIZE,
          ...(needsReset ? { reset: true } : {}),
        });
      }
      setDrilldownAnnouncement(
        `Opened ${unescapeGraphDisplayTitle(cluster.label)} graph${cluster.noteCount !== undefined ? `: ${cluster.noteCount} notes` : ''}.`,
      );
      physicsRef.current?.reheat(0.45);
    },
    [expandClusterNotes, focusHubInCamera, touchNoteIds],
  );

  const enterSubnodeFocus = useCallback(
    (note: CanvasGalaxyNote) => {
      touchNoteIds([note.id]);
      setContextMenu(null);
      setPinnedPopTarget(null);
      const cid =
        (focusState?.clusterId && note.clusterIds.includes(focusState.clusterId)
          ? focusState.clusterId
          : note.clusterIds[0]) ??
        focusState?.clusterId ??
        layoutPoints[0]?.cluster.clusterId ??
        '';
      const nextFocus: GalaxyFocusState = { clusterId: cid, subnodeId: note.id };
      focusStateRef.current = nextFocus;
      setFocusState(nextFocus);
      const nextSel: GalaxySelection = { kind: 'note', noteId: note.id };
      selectionRef.current = nextSel;
      setSelection(nextSel);
      focusPointInCamera(note.x, note.y, 1.75);
      if (!note.linksExpanded && (canNeighbourhood || canLinks)) {
        void expandNoteConnections(note);
      }
      physicsRef.current?.reheat(0.45);
    },
    [
      canLinks,
      canNeighbourhood,
      expandNoteConnections,
      focusPointInCamera,
      focusState?.clusterId,
      layoutPoints,
      touchNoteIds,
    ],
  );

  const exitFocusView = useCallback(() => {
    focusStateRef.current = null;
    setFocusState(null);
    setContextMenu(null);
    setCamera({ x: 0, y: 0, scale: 1 });
    setDrilldownAnnouncement(`Returned to ${groupHeadingLabel(group)} overview.`);
    physicsRef.current?.reheat(0.32);
  }, [group]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (isEditableEventTarget(event.target)) return;

      if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'f' || event.key === 'F')) {
        if (quickPeekItem) return;
        event.preventDefault();
        toggleWorkspaceMaximized();
        return;
      }

      if (event.key === 'Escape') {
        if (contextMenu) {
          event.preventDefault();
          setContextMenu(null);
          return;
        }
        if (pinnedPopTarget) {
          event.preventDefault();
          setPinnedPopTarget(null);
          return;
        }
        if (quickPeekItem) {
          return;
        }
        if (isWorkspaceMaximized) {
          event.preventDefault();
          exitWorkspaceMaximized();
          return;
        }
        if (focusState) {
          event.preventDefault();
          exitFocusView();
        }
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown);
    };
  }, [
    contextMenu,
    exitFocusView,
    exitWorkspaceMaximized,
    focusState,
    isWorkspaceMaximized,
    pinnedPopTarget,
    quickPeekItem,
    toggleWorkspaceMaximized,
  ]);

  const svgScaleRatio = useCallback(() => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return 1;
    const uniformScale = Math.min(rect.width / OVERVIEW_WIDTH, rect.height / OVERVIEW_HEIGHT);
    return uniformScale > 0 ? 1 / uniformScale : 1;
  }, []);

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      setContextMenu(null);
      if (event.button !== 0) return;
      const target = event.target as Element | null;
      if (
        target?.closest('.knowledge-vault-graph-cluster') ||
        target?.closest('.kv-galaxy-note-node') ||
        target?.closest('.kv-galaxy-ref-node')
      ) {
        return;
      }
      setPinnedPopTarget(null);
      panDragRef.current = {
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        camX: camera.x,
        camY: camera.y,
        moved: false,
      };
    },
    [camera.x, camera.y],
  );

  const startNodeDrag = useCallback(
    (
      kind: 'hub' | 'note',
      id: string,
      origX: number,
      origY: number,
      event: React.PointerEvent<SVGGElement>,
    ) => {
      if (event.pointerType === 'touch') {
        setPinnedPopTarget(kind === 'hub' ? { kind: 'cluster', clusterId: id } : { kind: 'note', noteId: id });
      }
      if (event.button !== 0) return;
      event.stopPropagation();
      setContextMenu(null);
      nodeDragRef.current = {
        kind,
        id,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        origX,
        origY,
        moved: false,
      };
    },
    [],
  );

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      const nodeDrag = nodeDragRef.current;
      const pointerId = event.pointerId ?? 1;
      if (nodeDrag && nodeDrag.pointerId === pointerId) {
        const dxScreen = event.clientX - nodeDrag.startClientX;
        const dyScreen = event.clientY - nodeDrag.startClientY;
        if (!nodeDrag.moved) {
          if (Math.hypot(dxScreen, dyScreen) < 4) return;
          nodeDrag.moved = true;
          physicsRef.current?.dragStart(nodeDrag.kind, nodeDrag.id, nodeDrag.origX, nodeDrag.origY);
          if (nodeDrag.kind === 'hub') setPhysicsArmedLayout(baseLayoutPoints);
          try {
            svgRef.current?.setPointerCapture?.(nodeDrag.pointerId);
          } catch {
            // Ignore synthetic event capture errors.
          }
        }
        const ratio = svgScaleRatio() / camera.scale;
        const nextX = Math.round((nodeDrag.origX + dxScreen * ratio) * 10) / 10;
        const nextY = Math.round((nodeDrag.origY + dyScreen * ratio) * 10) / 10;

        if (nodeDrag.kind === 'hub') {
          const prevHub = pointByClusterId.get(nodeDrag.id);
          const deltaX = nextX - (prevHub?.x ?? nodeDrag.origX);
          const deltaY = nextY - (prevHub?.y ?? nodeDrag.origY);
          const snap = physicsRef.current?.dragMove('hub', nodeDrag.id, nextX, nextY);
          setHubOverrides((prev) => ({
            ...prev,
            [nodeDrag.id]: { x: nextX, y: nextY, pinned: true },
          }));
          // Pull expanded children and connected web along with the dragged hub via containment tether springs
          setCanvasNotes((prev) => {
            if (prev.size === 0) return prev;
            const next = new Map(prev);
            let changed = false;
            const childIds = new Set<string>();
            for (const [nid, n] of prev) {
              if (n.clusterIds.includes(nodeDrag.id)) {
                childIds.add(nid);
                const simPos = snap?.notePositions.get(nid);
                const movedX =
                  simPos && (Math.abs(simPos.x - n.x) > 0.1 || Math.abs(simPos.y - n.y) > 0.1)
                    ? simPos.x
                    : Math.round((n.x + deltaX * 0.75) * 10) / 10;
                const movedY =
                  simPos && (Math.abs(simPos.x - n.x) > 0.1 || Math.abs(simPos.y - n.y) > 0.1)
                    ? simPos.y
                    : Math.round((n.y + deltaY * 0.75) * 10) / 10;
                next.set(nid, { ...n, x: movedX, y: movedY, pinned: false });
                changed = true;
              }
            }
            if (childIds.size > 0) {
              for (const edge of canvasEdges.values()) {
                const peerId = childIds.has(edge.fromId)
                  ? edge.toId
                  : childIds.has(edge.toId)
                    ? edge.fromId
                    : null;
                if (peerId && !childIds.has(peerId)) {
                  const peer = next.get(peerId);
                  if (peer) {
                    const simPos = snap?.notePositions.get(peerId);
                    next.set(peerId, {
                      ...peer,
                      x: simPos?.x ?? Math.round((peer.x + deltaX * 0.45) * 10) / 10,
                      y: simPos?.y ?? Math.round((peer.y + deltaY * 0.45) * 10) / 10,
                      pinned: false,
                    });
                    changed = true;
                  }
                }
              }
            }
            if (changed) {
              canvasNotesRef.current = next;
              return next;
            }
            return prev;
          });
        } else {
          physicsRef.current?.dragMove('note', nodeDrag.id, nextX, nextY);
          setCanvasNotes((prev) => {
            const cur = prev.get(nodeDrag.id);
            if (!cur) return prev;
            const next = new Map(prev);
            next.set(nodeDrag.id, { ...cur, x: nextX, y: nextY, pinned: true });
            canvasNotesRef.current = next;
            return next;
          });
        }
        return;
      }

      const pan = panDragRef.current;
      if (!pan || pan.pointerId !== event.pointerId) return;
      const dxScreen = event.clientX - pan.clientX;
      const dyScreen = event.clientY - pan.clientY;
      if (!pan.moved) {
        if (Math.hypot(dxScreen, dyScreen) < 4) return;
        pan.moved = true;
        setIsDraggingStage(true);
        try {
          svgRef.current?.setPointerCapture?.(pan.pointerId);
        } catch {
          // Synthetic test events may lack an active pointer id.
        }
      }
      const ratio = svgScaleRatio();
      const dx = dxScreen * ratio;
      const dy = dyScreen * ratio;
      setCamera((cam) => ({ ...cam, x: pan.camX + dx, y: pan.camY + dy }));
    },
    [baseLayoutPoints, camera.scale, canvasEdges, pointByClusterId, svgScaleRatio],
  );

  const handleStagePointerEnd = useCallback((event: React.PointerEvent<SVGSVGElement>) => {
    const pointerId = event.pointerId ?? 1;
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && nodeDrag.pointerId === pointerId) {
      if (nodeDrag.moved) {
        physicsRef.current?.dragEnd(nodeDrag.kind, nodeDrag.id);
        try {
          svgRef.current?.releasePointerCapture?.(pointerId);
        } catch {
          // Ignore synthetic event release errors.
        }
        suppressClickIdRef.current = nodeDrag.id;
        setTimeout(() => {
          if (suppressClickIdRef.current === nodeDrag.id) suppressClickIdRef.current = null;
        }, 0);
      }
      nodeDragRef.current = null;
      return;
    }
    const pan = panDragRef.current;
    if (!pan || pan.pointerId !== event.pointerId) return;
    if (pan.moved) {
      try {
        svgRef.current?.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore synthetic event release errors.
      }
    }
    panDragRef.current = null;
    setIsDraggingStage(false);
  }, []);

  const handleStageKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomBy(ZOOM_STEP);
      } else if (event.key === '-') {
        event.preventDefault();
        zoomBy(1 / ZOOM_STEP);
      } else if (event.key === '0') {
        event.preventDefault();
        fitGalaxyToView();
      } else if (event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault();
        setCamera((cam) => ({ ...cam, x: cam.x + PAN_KEY_STEP }));
      } else if (event.altKey && event.key === 'ArrowRight') {
        event.preventDefault();
        setCamera((cam) => ({ ...cam, x: cam.x - PAN_KEY_STEP }));
      } else if (event.altKey && event.key === 'ArrowUp') {
        event.preventDefault();
        setCamera((cam) => ({ ...cam, y: cam.y + PAN_KEY_STEP }));
      } else if (event.altKey && event.key === 'ArrowDown') {
        event.preventDefault();
        setCamera((cam) => ({ ...cam, y: cam.y - PAN_KEY_STEP }));
      }
    },
    [fitGalaxyToView, zoomBy],
  );

  const openQuickPeekFor = useCallback(
    (note: { handle: string; title: string }) => {
      setHoveredTarget(null);
      setPinnedPopTarget(null);
      setContextMenu(null);
      setQuickPeekItem({
        handle: note.handle,
        title: unescapeGraphDisplayTitle(note.title),
        sourceLabel: source?.name ?? 'Knowledge',
        sourceId: activeId,
      });
    },
    [activeId, source?.name],
  );

  // Stage 1: single-clicking a hub selects it in the Hub Inspector without dumping leaf notes onto the macro canvas.
  const handleSelectCluster = useCallback(
    (cluster: OverviewClusterItem) => {
      if (suppressClickIdRef.current === cluster.clusterId) {
        suppressClickIdRef.current = null;
        return;
      }
      const nextSel: GalaxySelection = { kind: 'cluster', clusterId: cluster.clusterId };
      selectionRef.current = nextSel;
      setSelection(nextSel);
      const existing = expandedClustersRef.current[cluster.clusterId];
      if (existing?.noteIds.length) {
        touchNoteIds(existing.noteIds);
      }
    },
    [touchNoteIds],
  );

  // Stage 1 -> Stage 2: double-clicking a hub enters its single-project Focus workspace.
  const handleDoubleClickCluster = useCallback(
    (cluster: OverviewClusterItem) => {
      enterClusterFocus(cluster);
    },
    [enterClusterFocus],
  );

  // Requirement 6: Single-clicking a Note/Document/MOC node on the canvas opens <KnowledgeReader> Quick-Peek directly (and selects it in the inspector).
  const handleSelectNote = useCallback(
    (note: CanvasGalaxyNote, openReaderDirectly = false) => {
      if (suppressClickIdRef.current === note.id) {
        suppressClickIdRef.current = null;
        return;
      }
      touchNoteIds([note.id]);
      const nextSel: GalaxySelection = { kind: 'note', noteId: note.id };
      selectionRef.current = nextSel;
      setSelection(nextSel);
      if (openReaderDirectly) {
        openQuickPeekFor(note);
      }
      if (!note.linksExpanded && (canNeighbourhood || canLinks)) {
        void expandNoteConnections(note);
      }
    },
    [canLinks, canNeighbourhood, expandNoteConnections, openQuickPeekFor, touchNoteIds],
  );

  const openContextMenuAt = useCallback(
    (
      target: { kind: 'cluster'; clusterId: string } | { kind: 'note'; noteId: string },
      clientX: number,
      clientY: number,
    ) => {
      const rect = stageRef.current?.getBoundingClientRect();
      const menuWidth = 236;
      const menuHeight = target.kind === 'cluster' ? 248 : 188;
      let x = 24;
      let y = 56;
      if (rect && rect.width > 0 && rect.height > 0) {
        x = Math.max(12, Math.min(Math.max(12, rect.width - menuWidth), clientX - rect.left));
        y = Math.max(12, Math.min(Math.max(12, rect.height - menuHeight), clientY - rect.top));
      } else if (Number.isFinite(clientX) && Number.isFinite(clientY) && (clientX !== 0 || clientY !== 0)) {
        x = Math.max(12, Math.min(OVERVIEW_WIDTH - menuWidth, clientX));
        y = Math.max(12, Math.min(OVERVIEW_HEIGHT - menuHeight, clientY));
      }
      setContextMenu({ target, x, y });
    },
    [],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const hasSearch = normalizedQuery.length > 0;

  const matchingClusterIds = useMemo(() => {
    const ids = new Set<string>();
    if (!hasSearch || overviewState.status !== 'ready') return ids;
    for (const c of overviewState.page.clusters) {
      const cleanLabel = unescapeGraphDisplayTitle(c.label);
      if (
        cleanLabel.toLowerCase().includes(normalizedQuery) ||
        (c.category && c.category.toLowerCase().includes(normalizedQuery))
      ) {
        ids.add(c.clusterId);
      }
    }
    return ids;
  }, [hasSearch, normalizedQuery, overviewState]);

  const matchingNoteIds = useMemo(() => {
    const ids = new Set<string>();
    if (!hasSearch) return ids;
    for (const n of canvasNotes.values()) {
      if (
        n.title.toLowerCase().includes(normalizedQuery) ||
        n.category.toLowerCase().includes(normalizedQuery) ||
        (n.snippet && n.snippet.toLowerCase().includes(normalizedQuery))
      ) {
        ids.add(n.id);
      }
    }
    return ids;
  }, [canvasNotes, hasSearch, normalizedQuery]);

  const totalMatches = matchingClusterIds.size + matchingNoteIds.size;

  const noteDegrees = useMemo(() => {
    const deg = new Map<string, number>();
    for (const edge of canvasEdges.values()) {
      deg.set(edge.fromId, (deg.get(edge.fromId) ?? 0) + 1);
      deg.set(edge.toId, (deg.get(edge.toId) ?? 0) + 1);
    }
    return deg;
  }, [canvasEdges]);

  const canvasEdgeDirectionSet = useMemo(() => {
    const set = new Set<string>();
    for (const edge of canvasEdges.values()) {
      set.add(`${edge.fromId}->${edge.toId}`);
    }
    return set;
  }, [canvasEdges]);

  const noteReferenceNodes = useMemo(() => {
    if (!layerFilters.kinds.reference) return [];
    const items: Array<{
      key: string;
      ref: GraphReference;
      parentNote: CanvasGalaxyNote;
      x: number;
      y: number;
    }> = [];
    for (const note of canvasNotes.values()) {
      if (note.references.length === 0) continue;
      if (focusState && !note.clusterIds.includes(focusState.clusterId)) continue;
      const anchorHub = note.clusterIds[0] ? pointByClusterId.get(note.clusterIds[0]) : undefined;
      const baseAngle = anchorHub
        ? Math.atan2(note.y - anchorHub.y, note.x - anchorHub.x)
        : -Math.PI / 3;
      const slice = note.references.slice(0, 6);
      slice.forEach((ref, idx) => {
        const spread = slice.length > 1 ? (idx - (slice.length - 1) / 2) * 1.15 : 0;
        const angle = baseAngle + spread;
        const dist = 64 + (idx % 2) * 30;
        items.push({
          key: `${note.id}:${ref.kind}:${ref.id}:${ref.revision}`,
          ref,
          parentNote: note,
          x: Math.round((note.x + Math.cos(angle) * dist) * 10) / 10,
          y: Math.round((note.y + Math.sin(angle) * dist) * 10) / 10,
        });
      });
    }
    return items;
  }, [canvasNotes, focusState, layerFilters.kinds.reference, pointByClusterId]);

  const activePopTarget = pinnedPopTarget ?? hoveredTarget;

  // E1235: direct neighbours of the selected note or reference keep their labels on. A selected
  // hub adds none: expanding a hub selects it, and labelling all its notes would bring the overlap back.
  const selectionNeighbours = useMemo(() => {
    const noteIds = new Set<string>();
    const refKeys = new Set<string>();
    if (selection?.kind === 'note') {
      for (const edge of canvasEdges.values()) {
        if (edge.fromId === selection.noteId) noteIds.add(edge.toId);
        if (edge.toId === selection.noteId) noteIds.add(edge.fromId);
      }
      for (const item of noteReferenceNodes) {
        if (item.parentNote.id === selection.noteId) refKeys.add(item.key);
      }
    } else if (selection?.kind === 'reference') {
      noteIds.add(selection.parentNoteId);
    }
    noteIds.delete(selection?.kind === 'note' ? selection.noteId : '');
    return { noteIds, refKeys };
  }, [canvasEdges, noteReferenceNodes, selection]);

  // E1235: hovered, touch-tapped (pinned) or keyboard-focused nodes show their label highlighted.
  const isActiveLabelTarget = useCallback(
    (target: NonNullable<PopForwardTarget>): boolean => {
      const key = popTargetKey(target);
      return popTargetKey(activePopTarget) === key || popTargetKey(focusedTarget) === key;
    },
    [activePopTarget, focusedTarget],
  );

  // Requirement 5: Screen-space AABB priority label collision culling.
  const labelCullResult = useMemo(() => {
    const candidates: GraphLabelCandidate[] = [];
    const minLabelOffsetForScale = Math.round(24 / Math.max(0.25, camera.scale));

    for (const { cluster, x, y, radius } of layoutPoints) {
      if (focusState && cluster.clusterId !== focusState.clusterId) continue;
      const expCount = expandedClusters[cluster.clusterId]?.noteIds.length ?? 0;
      const remaining =
        cluster.noteCount !== undefined ? Math.max(0, cluster.noteCount - expCount) : undefined;
      if (remaining !== undefined) {
        const countText = expCount > 0 ? `${remaining} inside` : `${remaining}`;
        candidates.push({
          id: `hub-count:${cluster.clusterId}`,
          text: countText,
          worldX: x,
          worldY: y + 4,
          tier: 'hub',
          weight: (cluster.noteCount ?? 1) + 10_000,
        });
      }

      const isHovered = isActiveLabelTarget({ kind: 'cluster', clusterId: cluster.clusterId });
      const isSelected =
        selection?.kind === 'cluster' && selection.clusterId === cluster.clusterId;
      const isMatch = hasSearch && matchingClusterIds.has(cluster.clusterId);
      const tier: GraphLabelPriorityTier = isHovered
        ? 'hovered'
        : isSelected
          ? 'selected'
          : isMatch
            ? 'match'
            : 'hub';
      const labelY = Math.max(radius + 16, minLabelOffsetForScale);
      candidates.push({
        id: `hub:${cluster.clusterId}`,
        text: truncateGraphLabel(cluster.label),
        worldX: x,
        worldY: y + labelY,
        tier,
        weight: cluster.noteCount ?? 1,
      });
    }

    for (const note of canvasNotes.values()) {
      if (focusState && !note.clusterIds.includes(focusState.clusterId)) continue;
      const deg = noteDegrees.get(note.id) ?? 0;
      // E1235: note titles are hidden by default (see resolveGraphNodeLabelTier).
      const tier = resolveGraphNodeLabelTier({
        hovered: isActiveLabelTarget({ kind: 'note', noteId: note.id }),
        selected: selection?.kind === 'note' && selection.noteId === note.id,
        match: hasSearch && matchingNoteIds.has(note.id),
        neighbourOfSelection: selectionNeighbours.noteIds.has(note.id),
      });
      if (tier === null) continue;
      const r = note.visualKind === 'moc' ? 11 : 8.5;
      const labelY = Math.max(r + 13, Math.round(18 / Math.max(0.25, camera.scale)));
      candidates.push({
        id: `note:${note.id}`,
        text: overviewNoteLabelText(note.title, tier === 'hovered' || tier === 'selected'),
        worldX: note.x,
        worldY: note.y + labelY,
        tier,
        weight: deg + note.references.length * 2,
      });
    }

    for (const item of noteReferenceNodes) {
      const refTier = resolveGraphNodeLabelTier({
        hovered: isActiveLabelTarget({ kind: 'reference', key: item.key }),
        selected: selection?.kind === 'reference' && selection.key === item.key,
        neighbourOfSelection: selectionNeighbours.refKeys.has(item.key),
      });
      if (refTier === null) continue;
      const shortLabel =
        item.ref.kind === 'task' && item.ref.subtaskCount !== undefined
          ? `${truncateGraphLabel(item.ref.title || 'Task', 20)} (${item.ref.completedSubtaskCount ?? 0}/${item.ref.subtaskCount})`
          : truncateGraphLabel(
              item.ref.title || (item.ref.kind === 'task' ? 'Task' : 'Report'),
              24,
            );
      const labelY = Math.max(21, Math.round(20 / Math.max(0.25, camera.scale)));
      candidates.push({
        id: `ref:${item.key}`,
        text: shortLabel,
        worldX: item.x,
        worldY: item.y + labelY,
        tier: refTier,
        weight: item.ref.subtaskCount ?? 1,
      });
    }

    return cullOverlappingGraphLabels(candidates, camera, OVERVIEW_WIDTH, OVERVIEW_HEIGHT);
  }, [
    activePopTarget,
    isActiveLabelTarget,
    selectionNeighbours,
    camera,
    canvasNotes,
    expandedClusters,
    focusState,
    hasSearch,
    layoutPoints,
    matchingClusterIds,
    matchingNoteIds,
    noteDegrees,
    noteReferenceNodes,
    selection,
  ]);

  // Containment bubbles for expanded hubs
  const containmentBubbles = useMemo(() => {
    const bubbles: Array<{
      clusterId: string;
      cx: number;
      cy: number;
      radius: number;
      expandedCount: number;
      remainingCount?: number;
    }> = [];
    for (const pt of layoutPoints) {
      const rec = expandedClusters[pt.cluster.clusterId];
      if (!rec || rec.noteIds.length === 0) continue;
      const children = rec.noteIds
        .map((id) => canvasNotes.get(id))
        .filter((n): n is CanvasGalaxyNote => Boolean(n));
      if (children.length === 0) continue;
      const nonBridgedChildren = children.filter(
        (n) =>
          n.clusterIds.filter((cid) => (expandedClusters[cid]?.noteIds.length ?? 0) > 0).length <=
          1,
      );
      const geom = computeHubContainmentBubble(pt, nonBridgedChildren);
      const remainingCount =
        pt.cluster.noteCount !== undefined
          ? Math.max(0, pt.cluster.noteCount - children.length)
          : undefined;
      bubbles.push({
        clusterId: pt.cluster.clusterId,
        cx: geom.cx,
        cy: geom.cy,
        radius: geom.radius,
        expandedCount: children.length,
        ...(remainingCount !== undefined ? { remainingCount } : {}),
      });
    }
    return bubbles;
  }, [canvasNotes, expandedClusters, layoutPoints]);

  const renderQuickPeekModal = () =>
    quickPeekItem ? (
      <KnowledgeReader
        item={quickPeekItem}
        onClose={() => setQuickPeekItem(null)}
        fullPageState={linkState}
      />
    ) : null;

  const renderNoteCard = (note: OverviewNoteItem, clusterLabel?: string) => {
    const cleanTitle = cleanKnowledgeTitle(note.title);
    const cleanSnippet = note.snippet ? unwrapKnowledgeSentinels(note.snippet) : '';
    return (
      <li key={note.handle} className="knowledge-vault-graph-card">
        <div className="knowledge-vault-graph-card-head">
          <p className="knowledge-vault-graph-card-title">{cleanTitle}</p>
          <span className="knowledge-vault-graph-badge">{note.category}</span>
        </div>
        <span className="knowledge-vault-graph-meta">
          {note.contentKind} · {cleanCompartmentLabel(note.compartment)}
        </span>
        {cleanSnippet && <p className="knowledge-vault-graph-snippet">{cleanSnippet}</p>}
        <div className="knowledge-vault-graph-actions">
          <button
            type="button"
            className="kv-galaxy-action-btn"
            onClick={() => openQuickPeekFor(note)}
          >
            <Eye size={16} aria-hidden="true" />
            <span>Quick peek</span>
          </button>
          {canLocalGraph && (
            <>
              <Button
                variant="secondary"
                size="compact"
                icon={<GitBranch size={16} aria-hidden="true" />}
                onClick={() =>
                  setEmbeddedFocusNote({ handle: note.handle, title: cleanTitle, clusterLabel })
                }
              >
                Explore local graph
              </Button>
              <Link
                className="knowledge-vault-graph-link"
                to={knowledgeGraphPath(activeId, note.handle)}
                state={linkState}
                aria-label={`Open in graph: ${cleanTitle}`}
              >
                <GitBranch size={16} aria-hidden="true" />
                <span>Full graph page</span>
              </Link>
            </>
          )}
          <Link
            className="knowledge-vault-graph-link"
            to={knowledgeReadPath(activeId, note.handle)}
            state={linkState}
          >
            <ExternalLink size={16} aria-hidden="true" />
            <span>Open in reader</span>
          </Link>
        </div>
      </li>
    );
  };

  const selectedClusterObj =
    selection?.kind === 'cluster'
      ? pointByClusterId.get(selection.clusterId)?.cluster ?? null
      : null;
  const selectedClusterRecord =
    selectedClusterObj ? expandedClusters[selectedClusterObj.clusterId] : undefined;
  const selectedClusterNotes = selectedClusterRecord
    ? selectedClusterRecord.noteIds
        .map((id) => canvasNotes.get(id))
        .filter((n): n is CanvasGalaxyNote => Boolean(n))
    : [];

  const selectedNoteObj =
    selection?.kind === 'note' ? canvasNotes.get(selection.noteId) ?? null : null;

  const selectedNoteConnections = useMemo(() => {
    if (!selectedNoteObj) return [];
    const out = new Set<string>();
    const inc = new Set<string>();
    for (const edge of canvasEdges.values()) {
      if (edge.fromId === selectedNoteObj.id) out.add(edge.toId);
      if (edge.toId === selectedNoteObj.id) inc.add(edge.fromId);
    }
    const peers = new Set([...out, ...inc]);
    const list: Array<{ peer: CanvasGalaxyNote; dir: string }> = [];
    for (const id of peers) {
      const peer = canvasNotes.get(id);
      if (!peer) continue;
      list.push({
        peer,
        dir:
          out.has(id) && inc.has(id)
            ? 'links to · linked from'
            : out.has(id)
              ? 'links to'
              : 'linked from',
      });
    }
    return list;
  }, [canvasEdges, canvasNotes, selectedNoteObj]);

  const focusedClusterObj = focusState ? pointByClusterId.get(focusState.clusterId)?.cluster ?? null : null;
  const focusedSubnodeObj =
    focusState?.subnodeId ? canvasNotes.get(focusState.subnodeId) ?? null : null;

  const focusedSubnodePeers = useMemo(() => {
    const ids = new Set<string>();
    if (!focusState?.subnodeId) return ids;
    ids.add(focusState.subnodeId);
    for (const edge of canvasEdges.values()) {
      if (edge.fromId === focusState.subnodeId) ids.add(edge.toId);
      if (edge.toId === focusState.subnodeId) ids.add(edge.fromId);
    }
    return ids;
  }, [canvasEdges, focusState?.subnodeId]);

  const focusedConnectedBridgeIds = useMemo(() => {
    const ids = new Set<string>();
    if (!focusState) return ids;
    const nativeIds = new Set<string>();
    for (const note of canvasNotes.values()) {
      if (note.clusterIds.includes(focusState.clusterId)) nativeIds.add(note.id);
    }
    for (const edge of canvasEdges.values()) {
      if (nativeIds.has(edge.fromId) && !nativeIds.has(edge.toId)) ids.add(edge.toId);
      if (nativeIds.has(edge.toId) && !nativeIds.has(edge.fromId)) ids.add(edge.fromId);
    }
    return ids;
  }, [canvasEdges, canvasNotes, focusState]);

  const rootSectionClass = isWorkspaceMaximized
    ? 'knowledge-vault-graph knowledge-vault-graph--maximized'
    : 'knowledge-vault-graph';

  const renderPopForwardCard = () => {
    if (quickPeekItem !== null) return null;
    if (!activePopTarget) return null;
    if (activePopTarget.kind === 'cluster') {
      const pt = pointByClusterId.get(activePopTarget.clusterId);
      if (!pt) return null;
      const { cluster } = pt;
      const cleanLabel = unescapeGraphDisplayTitle(cluster.label);
      const rec = expandedClusters[cluster.clusterId];
      const expandedCount = rec?.noteIds.length ?? 0;
      const remainingCount =
        cluster.noteCount !== undefined
          ? Math.max(0, cluster.noteCount - expandedCount)
          : undefined;
      const firstNote = rec?.noteIds[0] ? canvasNotes.get(rec.noteIds[0]) : undefined;
      return (
        <div
          className="kv-galaxy-pop-card"
          data-testid="kv-galaxy-pop-card"
          role="region"
          aria-label={`Details for ${cleanLabel}`}
          onPointerEnter={() => setHoveredTarget(activePopTarget)}
        >
          <div className="kv-galaxy-pop-card-head">
            <p className="kv-galaxy-pop-card-title">{cleanLabel}</p>
            <div className="kv-galaxy-pop-card-badges">
              <span className="knowledge-vault-graph-badge">{groupBadgeLabel(cluster.kind)}</span>
              {cluster.category && (
                <span className="knowledge-vault-graph-badge">{cluster.category}</span>
              )}
              {remainingCount !== undefined && (
                <span className="knowledge-vault-graph-badge">{remainingCount} inside</span>
              )}
              {cluster.mocCount !== undefined && cluster.mocCount > 0 && (
                <span className="knowledge-vault-graph-badge">{cluster.mocCount} topic maps</span>
              )}
            </div>
          </div>
          <div className="kv-galaxy-pop-card-actions">
            <button
              type="button"
              className="kv-galaxy-action-btn"
              onClick={() => void expandClusterNotes(cluster, { batchSize: GRAPH_CLUSTER_BATCH_SIZE })}
            >
              <Plus size={16} aria-hidden="true" />
              <span>Expand +50</span>
            </button>
            <button
              type="button"
              className="kv-galaxy-action-btn"
              onClick={() => enterClusterFocus(cluster)}
            >
              <Compass size={16} aria-hidden="true" />
              <span>{cluster.kind === 'compartment' ? 'Open project graph' : 'Open hub graph'}</span>
            </button>
            {firstNote && (
              <>
                <button
                  type="button"
                  className="kv-galaxy-action-btn"
                  onClick={() => openQuickPeekFor(firstNote)}
                >
                  <Eye size={16} aria-hidden="true" />
                  <span>Quick peek</span>
                </button>
                <Link
                  className="knowledge-vault-graph-link"
                  to={knowledgeReadPath(activeId, firstNote.handle)}
                  state={linkState}
                >
                  <ExternalLink size={16} aria-hidden="true" />
                  <span>Open full page</span>
                </Link>
              </>
            )}
          </div>
        </div>
      );
    }

    if (activePopTarget.kind === 'note') {
      const note = canvasNotes.get(activePopTarget.noteId);
      if (!note) return null;
      const cleanTitle = unescapeGraphDisplayTitle(note.title);
      const taskRef = note.references.find((r) => r.kind === 'task');
      return (
        <div
          className="kv-galaxy-pop-card"
          data-testid="kv-galaxy-pop-card"
          role="region"
          aria-label={`Details for ${cleanTitle}`}
          onPointerEnter={() => setHoveredTarget(activePopTarget)}
        >
          <div className="kv-galaxy-pop-card-head">
            <p className="kv-galaxy-pop-card-title">{cleanTitle}</p>
            <div className="kv-galaxy-pop-card-badges">
              <span className="knowledge-vault-graph-badge">
                {graphNodeVisualLabel(note.visualKind)}
              </span>
              <span className="knowledge-vault-graph-badge">{note.category}</span>
              <span className="knowledge-vault-graph-badge">
                {cleanCompartmentLabel(note.compartment)}
              </span>
              {taskRef?.status && (
                <span className="knowledge-vault-graph-badge">{taskRef.status}</span>
              )}
              {taskRef?.subtaskCount !== undefined && (
                <span className="knowledge-vault-graph-badge">
                  {taskRef.completedSubtaskCount ?? 0}/{taskRef.subtaskCount} subtasks
                </span>
              )}
            </div>
          </div>
          <div className="kv-galaxy-pop-card-actions">
            <button
              type="button"
              className="kv-galaxy-action-btn"
              onClick={() => openQuickPeekFor(note)}
            >
              <Eye size={16} aria-hidden="true" />
              <span>Quick peek</span>
            </button>
            <Link
              className="knowledge-vault-graph-link"
              to={knowledgeReadPath(activeId, note.handle)}
              state={linkState}
            >
              <ExternalLink size={16} aria-hidden="true" />
              <span>Open full page</span>
            </Link>
            <button
              type="button"
              className="kv-galaxy-action-btn"
              onClick={() => {
                if (note.clusterIds[0]) {
                  const hub = pointByClusterId.get(note.clusterIds[0])?.cluster;
                  if (hub) {
                    void expandClusterNotes(hub, { batchSize: GRAPH_CLUSTER_BATCH_SIZE });
                  }
                }
                if (canNeighbourhood || canLinks) {
                  void expandNoteConnections(note, note.linksExpanded);
                }
              }}
            >
              <Plus size={16} aria-hidden="true" />
              <span>Expand +50</span>
            </button>
            <button
              type="button"
              className="kv-galaxy-action-btn"
              onClick={() => enterSubnodeFocus(note)}
            >
              <Compass size={16} aria-hidden="true" />
              <span>Enter node</span>
            </button>
          </div>
        </div>
      );
    }

    const refItem = noteReferenceNodes.find((item) => item.key === activePopTarget.key);
    if (!refItem) return null;
    const { ref, parentNote } = refItem;
    const refTitle = unescapeGraphDisplayTitle(
      ref.title || (ref.kind === 'task' ? 'Linked task' : 'Linked report'),
    );
    const refUrl = referencePath(ref);
    return (
      <div
        className="kv-galaxy-pop-card"
        data-testid="kv-galaxy-pop-card"
        role="region"
        aria-label={`Details for ${refTitle}`}
        onPointerEnter={() => setHoveredTarget(activePopTarget)}
      >
        <div className="kv-galaxy-pop-card-head">
          <p className="kv-galaxy-pop-card-title">{refTitle}</p>
          <div className="kv-galaxy-pop-card-badges">
            <span className="knowledge-vault-graph-badge">
              {ref.kind === 'task' ? 'Task' : 'Report'}
            </span>
            {ref.status && <span className="knowledge-vault-graph-badge">{ref.status}</span>}
            {ref.kind === 'task' && ref.subtaskCount !== undefined && (
              <span className="knowledge-vault-graph-badge">
                {ref.completedSubtaskCount ?? 0}/{ref.subtaskCount} subtasks
              </span>
            )}
          </div>
        </div>
        <div className="kv-galaxy-pop-card-actions">
          <button
            type="button"
            className="kv-galaxy-action-btn"
            onClick={() => openQuickPeekFor(parentNote)}
          >
            <Eye size={16} aria-hidden="true" />
            <span>Quick peek</span>
          </button>
          {refUrl && (
            <Link className="knowledge-vault-graph-link" to={refUrl}>
              <ExternalLink size={16} aria-hidden="true" />
              <span>Open full page</span>
            </Link>
          )}
        </div>
      </div>
    );
  };

  const renderContextMenu = () => {
    if (quickPeekItem !== null) return null;
    if (!contextMenu) return null;
    if (contextMenu.target.kind === 'cluster') {
      const cluster = pointByClusterId.get(contextMenu.target.clusterId)?.cluster;
      if (!cluster) return null;
      const cleanLabel = unescapeGraphDisplayTitle(cluster.label);
      const rec = expandedClusters[cluster.clusterId];
      const loadedCount = rec?.noteIds.length ?? 0;
      const remainingCount =
        cluster.noteCount !== undefined ? Math.max(0, cluster.noteCount - loadedCount) : undefined;
      const canExpandMore =
        loadedCount === 0 ||
        Boolean(rec?.truncated) ||
        (rec?.bufferedNotes?.length ?? 0) > 0 ||
        (remainingCount !== undefined && remainingCount > 0);
      const loadAllLabel =
        remainingCount !== undefined && remainingCount > 0
          ? remainingCount > GRAPH_LOAD_ALL_MAX_BATCH
            ? `Load all (up to ${GRAPH_LOAD_ALL_MAX_BATCH})`
            : `Load all (+${remainingCount})`
          : 'Load all';
      const triggerClusterBatch = (opts: { batchSize?: number; loadAll?: boolean }) => {
        setContextMenu(null);
        const needsReset = Boolean(
          rec &&
            !rec.after &&
            rec.status !== 'loading' &&
            (rec.evicted ||
              (rec.noteIds.length === 0 &&
                (cluster.noteCount === undefined || cluster.noteCount > 0))),
        );
        void expandClusterNotes(cluster, {
          ...opts,
          ...(needsReset ? { reset: true } : {}),
        });
      };
      return (
        <div
          className="kv-galaxy-context-menu"
          data-testid="kv-galaxy-context-menu"
          role="menu"
          aria-label={`Context actions for ${cleanLabel}`}
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            className="kv-galaxy-context-item"
            onClick={() => enterClusterFocus(cluster)}
          >
            <Compass size={16} aria-hidden="true" />
            <span>Enter node (Focus view)</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="kv-galaxy-context-item"
            disabled={!canExpandMore}
            onClick={() => triggerClusterBatch({ batchSize: 50 })}
          >
            <Plus size={16} aria-hidden="true" />
            <span>Expand +50</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="kv-galaxy-context-item"
            disabled={!canExpandMore}
            onClick={() => triggerClusterBatch({ batchSize: 100 })}
          >
            <Plus size={16} aria-hidden="true" />
            <span>Expand +100</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="kv-galaxy-context-item"
            disabled={!canExpandMore}
            onClick={() => triggerClusterBatch({ batchSize: 200 })}
          >
            <Plus size={16} aria-hidden="true" />
            <span>Expand +200</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="kv-galaxy-context-item"
            disabled={!canExpandMore}
            onClick={() => triggerClusterBatch({ loadAll: true })}
          >
            <Plus size={16} aria-hidden="true" />
            <span>{loadAllLabel}</span>
          </button>
          {focusState && (
            <button
              type="button"
              role="menuitem"
              className="kv-galaxy-context-item"
              onClick={exitFocusView}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <span>Exit focus</span>
            </button>
          )}
        </div>
      );
    }

    const note = canvasNotes.get(contextMenu.target.noteId);
    if (!note) return null;
    const cleanTitle = unescapeGraphDisplayTitle(note.title);
    return (
      <div
        className="kv-galaxy-context-menu"
        data-testid="kv-galaxy-context-menu"
        role="menu"
        aria-label={`Context actions for ${cleanTitle}`}
        style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
      >
        <button
          type="button"
          role="menuitem"
          className="kv-galaxy-context-item"
          onClick={() => enterSubnodeFocus(note)}
        >
          <Compass size={16} aria-hidden="true" />
          <span>Enter node (Focus view)</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="kv-galaxy-context-item"
          onClick={() => {
            setContextMenu(null);
            openQuickPeekFor(note);
          }}
        >
          <Eye size={16} aria-hidden="true" />
          <span>Quick peek</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="kv-galaxy-context-item"
          onClick={() => {
            setContextMenu(null);
            if (canNeighbourhood || canLinks) {
              void expandNoteConnections(note, note.linksExpanded);
            }
          }}
        >
          <Plus size={16} aria-hidden="true" />
          <span>Expand +50</span>
        </button>
        {focusState && (
          <button
            type="button"
            role="menuitem"
            className="kv-galaxy-context-item"
            onClick={exitFocusView}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            <span>Exit focus</span>
          </button>
        )}
      </div>
    );
  };

  // Embedded Local Note Subgraph (when explicitly triggered via "Explore local graph")
  if (embeddedFocusNote && source && canLocalGraph) {
    return (
      <section
        ref={graphRootRef}
        className={rootSectionClass}
        aria-labelledby="knowledge-vault-graph-heading"
      >
        <header className="knowledge-vault-graph-head">
          <div className="knowledge-vault-graph-title-row">
            <h2 id="knowledge-vault-graph-heading" className="knowledge-vault-graph-heading">
              Graph overview
            </h2>
            <p className="knowledge-vault-graph-subtitle">{source.name}</p>
          </div>
        </header>

        <nav className="knowledge-vault-graph-breadcrumb" aria-label="Graph drill-down">
          <div className="knowledge-vault-graph-crumb-trail">
            <button
              type="button"
              className="knowledge-vault-graph-crumb-btn"
              onClick={() => {
                setEmbeddedFocusNote(null);
                setListDrillCluster(null);
                setSelection(null);
              }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <span>All clusters</span>
            </button>
            {embeddedFocusNote.clusterLabel && (
              <>
                <span className="knowledge-vault-graph-crumb-sep" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  className="knowledge-vault-graph-crumb-btn"
                  onClick={() => setEmbeddedFocusNote(null)}
                >
                  <span>{unescapeGraphDisplayTitle(embeddedFocusNote.clusterLabel)}</span>
                </button>
              </>
            )}
            <span className="knowledge-vault-graph-crumb-sep" aria-hidden="true">
              /
            </span>
            <span className="knowledge-vault-graph-crumb-current">
              {unescapeGraphDisplayTitle(embeddedFocusNote.title)}
            </span>
          </div>
          <Link
            className="knowledge-vault-graph-link"
            to={knowledgeGraphPath(activeId, embeddedFocusNote.handle)}
            state={linkState}
          >
            <ExternalLink size={16} aria-hidden="true" />
            <span>Full graph page</span>
          </Link>
        </nav>

        <Suspense fallback={null}>
          <KnowledgeGraphPage
            createWorker={createWorker}
            embedded={{
              source,
              seedHandle: embeddedFocusNote.handle,
              linkState,
              onRecentre: (nextHandle, nextTitle) =>
                setEmbeddedFocusNote((prev) => ({
                  handle: nextHandle,
                  title: unescapeGraphDisplayTitle(nextTitle),
                  ...(prev?.clusterLabel ? { clusterLabel: prev.clusterLabel } : {}),
                })),
            }}
          />
        </Suspense>
        {renderQuickPeekModal()}
      </section>
    );
  }

  // Accessible List View drill-down when a cluster is opened in List view
  if (viewMode === 'list' && listDrillCluster) {
    const record = expandedClusters[listDrillCluster.clusterId];
    const drillNotes = (record?.noteIds ?? [])
      .map((id) => canvasNotes.get(id))
      .filter((n): n is CanvasGalaxyNote => Boolean(n));
    const cleanDrillLabel = unescapeGraphDisplayTitle(listDrillCluster.label);

    return (
      <section
        ref={graphRootRef}
        className={rootSectionClass}
        aria-labelledby="knowledge-vault-graph-heading"
      >
        <header className="knowledge-vault-graph-head">
          <div className="knowledge-vault-graph-title-row">
            <h2 id="knowledge-vault-graph-heading" className="knowledge-vault-graph-heading">
              Graph overview
            </h2>
            <span className="knowledge-vault-graph-badge">
              {groupBadgeLabel(listDrillCluster.kind)}
            </span>
          </div>
          <p className="knowledge-vault-graph-subtitle">
            Notes released to you inside {cleanDrillLabel}.
          </p>
        </header>

        <nav className="knowledge-vault-graph-breadcrumb" aria-label="Graph drill-down">
          <div className="knowledge-vault-graph-crumb-trail">
            <button
              type="button"
              className="knowledge-vault-graph-crumb-btn"
              onClick={() => setListDrillCluster(null)}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <span>All clusters</span>
            </button>
            <span className="knowledge-vault-graph-crumb-sep" aria-hidden="true">
              /
            </span>
            <span className="knowledge-vault-graph-crumb-current">{cleanDrillLabel}</span>
          </div>
        </nav>

        {!canLocalGraph && (
          <p className="knowledge-vault-graph-banner" role="status">
            {GRAPH_LOCAL_PENDING_TEXT}
          </p>
        )}

        {record?.status === 'loading' && (
          <p className="knowledge-vault-graph-banner" role="status">
            Reading cluster notes…
          </p>
        )}

        {record?.status === 'notYet' && (
          <p className="knowledge-vault-graph-banner" role="status">
            {GRAPH_NOT_AVAILABLE_YET_TEXT}
          </p>
        )}

        {record?.status === 'failed' && record.failure && (
          <div className="knowledge-vault-graph-retry-box" role="alert">
            <span>{failureMessage(record.failure)}</span>
            {record.failure.retry && (
              <Button
                variant="secondary"
                size="compact"
                onClick={() => void expandClusterNotes(listDrillCluster)}
              >
                Retry
              </Button>
            )}
          </div>
        )}

        {record?.status === 'ready' && (
          <div className="knowledge-vault-graph-section">
            <h3 className="knowledge-vault-graph-section-heading">
              Notes in {cleanDrillLabel}
            </h3>
            {record.partial && (
              <p className="knowledge-vault-graph-banner" role="status">
                {GRAPH_PARTIAL_TEXT}
              </p>
            )}
            {drillNotes.length === 0 ? (
              <p className="knowledge-vault-graph-banner" role="status">
                No readable notes in this cluster.
              </p>
            ) : (
              <ol
                className="knowledge-vault-graph-grid"
                aria-label={`Notes in ${cleanDrillLabel}`}
              >
                {drillNotes.map((n) => renderNoteCard(n, cleanDrillLabel))}
              </ol>
            )}
            {((record.truncated && record.after) || (record.bufferedNotes?.length ?? 0) > 0) && (
              <div>
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={record.loadingMore}
                  onClick={() => void expandClusterNotes(listDrillCluster, record.after)}
                >
                  {record.loadingMore ? 'Loading…' : 'More notes'}
                </Button>
              </div>
            )}
          </div>
        )}
        {renderQuickPeekModal()}
      </section>
    );
  }

  const listClustersFiltered =
    overviewState.status === 'ready'
      ? overviewState.page.clusters.filter((c) => {
          const cleanLabel = unescapeGraphDisplayTitle(c.label);
          return (
            !hasSearch ||
            cleanLabel.toLowerCase().includes(normalizedQuery) ||
            (c.category && c.category.toLowerCase().includes(normalizedQuery))
          );
        })
      : [];

  return (
    <section
      ref={graphRootRef}
      className={rootSectionClass}
      aria-labelledby="knowledge-vault-graph-heading"
    >
      <header className="knowledge-vault-graph-head">
        <div className="knowledge-vault-graph-title-row">
          <span className="kv-graph-heading-inline">
            <h2 id="knowledge-vault-graph-heading" className="knowledge-vault-graph-heading">
              Graph overview
            </h2>
            <HelpTip
              label="Help: Knowledge relationship map"
              title="Reader-scoped relationship map"
              docPath="/docs/knowledge-search#graph"
            >
              Shows notes, topic maps, and links within your active Compartments. Hidden or unshared notes never appear in paths or counts.
            </HelpTip>
          </span>
          {source && <span className="knowledge-vault-graph-badge">{source.name}</span>}
        </div>
        <p className="knowledge-vault-graph-subtitle">
          Explore your Second Brain across Projects &amp; spaces, Note types, and Topic maps.
          Click any hub to inspect it, double-click to open its scoped graph, or click any note for Quick peek.
        </p>

        <div className="knowledge-vault-graph-controls" role="toolbar" aria-label="Overview controls">
          {sources.length > 1 && (
            <div className="knowledge-vault-graph-field">
              <label className="knowledge-vault-graph-label" htmlFor="knowledge-vault-graph-source">
                Source
              </label>
              <Select
                id="knowledge-vault-graph-source"
                value={activeId}
                onChange={(e) => setSourceId(e.target.value)}
              >
                {sources.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div className="kv-galaxy-grouping-row">
            <SegmentedControl<OverviewGroupKind>
              ariaLabel="Group overview clusters by"
              options={GROUP_OPTIONS}
              value={group}
              onChange={setGroup}
            />
            <HelpTip
              label="Help: Graph grouping"
              title="Projects & spaces vs Note types"
              docPath="/docs/knowledge-search#graph"
            >
              Projects &amp; spaces lists every readable Project, personal space, and shared area. Note types groups notes by front-matter schema label (such as project or decision).
            </HelpTip>
          </div>

          <div className="knowledge-vault-graph-field">
            <label className="knowledge-vault-graph-label" htmlFor="kv-galaxy-cluster-order">
              Sort hubs
            </label>
            <Select
              id="kv-galaxy-cluster-order"
              value={clusterOrder}
              onChange={(e) => setClusterOrder(e.target.value as ClusterOrderKind)}
            >
              {CLUSTER_ORDER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          {group === 'compartment' && (
            <div className="knowledge-vault-graph-field">
              <label className="knowledge-vault-graph-label" htmlFor="kv-galaxy-cluster-kind">
                Space kind
              </label>
              <Select
                id="kv-galaxy-cluster-kind"
                value={clusterKind}
                onChange={(e) => setClusterKind(e.target.value as ClusterKindFilter)}
              >
                {CLUSTER_KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </div>
          )}

          <div className="kv-galaxy-search-wrap">
            <Search size={16} className="kv-galaxy-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="kv-galaxy-search-input"
              aria-label="Filter hubs and notes"
              placeholder="Filter hubs & notes…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {hasSearch && (
              <button
                type="button"
                className="kv-galaxy-search-clear"
                aria-label="Clear filter"
                onClick={() => setSearchQuery('')}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>

          <SegmentedControl<OverviewRepresentation>
            ariaLabel="Overview representation"
            options={VIEW_OPTIONS}
            value={viewMode}
            onChange={setViewMode}
          />

          <KnowledgeGraphFiltersPopover
            filters={layerFilters}
            onChange={setLayerFilters}
            showClusterLayer
          />

          <Button
            variant="secondary"
            size="compact"
            icon={<RotateCcw size={16} aria-hidden="true" />}
            onClick={resetToInitialView}
            dataTestId="kv-galaxy-reset-view"
            ariaDescribedBy="kv-galaxy-reset-view-hint"
          >
            Reset view
          </Button>
          <span id="kv-galaxy-reset-view-hint" className="sr-only">
            Returns to the hub overview with default zoom, pan, sort and filters.
          </span>
        </div>
        <p className="sr-only" aria-live="polite" data-testid="kv-galaxy-reset-view-status">
          {viewResetAnnouncement}
        </p>
      </header>

      {overviewState.status === 'loading' && (
        <p className="knowledge-vault-graph-banner" role="status">
          Loading overview clusters…
        </p>
      )}

      {overviewState.status === 'listUnsupported' && (
        <p className="knowledge-vault-graph-banner" role="status">
          {GRAPH_LIST_UNSUPPORTED_TEXT}
        </p>
      )}

      {overviewState.status === 'notYet' && (
        <p className="knowledge-vault-graph-banner" role="status">
          {GRAPH_NOT_AVAILABLE_YET_TEXT}
        </p>
      )}

      {overviewState.status === 'preG6a' && (
        <p className="knowledge-vault-graph-banner" role="status">
          {GRAPH_PRE_G6A_BANNER_TEXT}
        </p>
      )}

      {overviewState.status === 'failed' && (
        <div className="knowledge-vault-graph-retry-box" role="alert">
          <span>{failureMessage(overviewState.failure)}</span>
          {overviewState.failure.retry && (
            <Button
              variant="secondary"
              size="compact"
              onClick={() => setOverviewAttempt((n) => n + 1)}
            >
              Retry
            </Button>
          )}
        </div>
      )}

      {drilldownAnnouncement && (
        <p className="sr-only" aria-live="polite">
          {drilldownAnnouncement}
        </p>
      )}

      {overviewState.status === 'ready' && (
        <>
          {group === 'compartment' &&
            clusterKind !== 'all' &&
            overviewState.page.clusters.length > 0 &&
            overviewState.page.clusters.every((c) => !c.compartmentKind) && (
              <p className="knowledge-vault-graph-banner" role="status">
                Space kind filtering requires the source update — showing all readable spaces.
              </p>
            )}
          {overviewState.page.truncatedClusters && (
            overviewState.page.clusterAfter ? (
              <div className="kv-galaxy-pagination-bar" role="status">
                <span>
                  Showing {overviewState.page.clusters.length}
                  {overviewState.page.totalClusters !== undefined
                    ? ` of ${overviewState.page.totalClusters}`
                    : ''} readable hubs
                </span>
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={overviewState.loadingMoreClusters}
                  onClick={handleLoadMoreClusters}
                >
                  {overviewState.loadingMoreClusters ? 'Loading…' : 'Load next 60'}
                </Button>
              </div>
            ) : (
              <p className="knowledge-vault-graph-banner" role="status">
                {GRAPH_TRUNCATED_CLUSTERS_TEXT}
              </p>
            )
          )}
          {overviewState.page.partial && (
            <p className="knowledge-vault-graph-banner" role="status">
              {GRAPH_PARTIAL_TEXT}
            </p>
          )}
          {canvasBanner && (
            <p className="knowledge-vault-graph-banner" role="status">
              {canvasBanner}
            </p>
          )}

          {focusState && (
            <nav
              className="knowledge-vault-graph-breadcrumb kv-galaxy-focus-breadcrumb"
              aria-label="Focus view"
              data-testid="kv-galaxy-focus-breadcrumb"
            >
              <div className="knowledge-vault-graph-crumb-trail">
                <button
                  type="button"
                  className="knowledge-vault-graph-crumb-btn"
                  onClick={exitFocusView}
                >
                  <ArrowLeft size={16} aria-hidden="true" />
                  <span>All {groupHeadingLabel(group)}</span>
                </button>
                {focusedClusterObj && (
                  <>
                    <span className="knowledge-vault-graph-crumb-sep" aria-hidden="true">
                      →
                    </span>
                    {focusedSubnodeObj ? (
                      <button
                        type="button"
                        className="knowledge-vault-graph-crumb-btn"
                        onClick={() => enterClusterFocus(focusedClusterObj)}
                      >
                        <span>{unescapeGraphDisplayTitle(focusedClusterObj.label)}</span>
                      </button>
                    ) : (
                      <span className="knowledge-vault-graph-crumb-current">
                        {unescapeGraphDisplayTitle(focusedClusterObj.label)}
                        {focusedClusterObj.noteCount !== undefined
                          ? ` (${focusedClusterObj.noteCount} notes)`
                          : ''}
                      </span>
                    )}
                  </>
                )}
                {focusedSubnodeObj && (
                  <>
                    <span className="knowledge-vault-graph-crumb-sep" aria-hidden="true">
                      →
                    </span>
                    <span className="knowledge-vault-graph-crumb-current">
                      {unescapeGraphDisplayTitle(focusedSubnodeObj.title)}
                    </span>
                  </>
                )}
              </div>
              <div className="kv-galaxy-focus-switcher">
                {overviewState.page.clusters.length > 1 && focusedClusterObj && (
                  <Select
                    aria-label="Switch hub"
                    value={focusedClusterObj.clusterId}
                    onChange={(e) => {
                      const next = overviewState.page.clusters.find((c) => c.clusterId === e.target.value);
                      if (next) enterClusterFocus(next);
                    }}
                  >
                    {overviewState.page.clusters.map((c) => (
                      <option key={c.clusterId} value={c.clusterId}>
                        {unescapeGraphDisplayTitle(c.label)}
                      </option>
                    ))}
                  </Select>
                )}
                <button
                  type="button"
                  className="kv-galaxy-action-btn"
                  onClick={exitFocusView}
                >
                  <X size={16} aria-hidden="true" />
                  <span>Exit focus</span>
                </button>
              </div>
            </nav>
          )}

          {overviewState.page.clusters.length === 0 ? (
            <p className="knowledge-vault-graph-banner" role="status">
              No readable clusters for this grouping.
            </p>
          ) : viewMode === 'canvas' ? (
            <div className="kv-galaxy-workspace">
              <div
                ref={stageRef}
                className="knowledge-vault-graph-stage"
                onKeyDown={handleStageKeyDown}
                onPointerDownCapture={() => {
                  autoFitRef.current = false;
                }}
                onWheelCapture={() => {
                  autoFitRef.current = false;
                }}
                onKeyDownCapture={() => {
                  autoFitRef.current = false;
                }}
                onPointerLeave={() => setHoveredTarget(null)}
              >
                <div className="kv-galaxy-canvas-bar">
                  <ul className="kv-galaxy-legend" aria-label="Galaxy legend">
                    <li className="kv-galaxy-legend-item">
                      <span className="kv-galaxy-swatch kv-galaxy-swatch--hub" aria-hidden="true" />
                      <span>Hub (scaled by √notes)</span>
                    </li>
                    <li className="kv-galaxy-legend-item">
                      <span className="kv-galaxy-swatch kv-galaxy-swatch--note" aria-hidden="true" />
                      <span>Note</span>
                    </li>
                    <li className="kv-galaxy-legend-item">
                      <span className="kv-galaxy-swatch kv-galaxy-swatch--doc" aria-hidden="true" />
                      <span>Document</span>
                    </li>
                    {noteReferenceNodes.length > 0 && (
                      <li className="kv-galaxy-legend-item">
                        <span className="kv-galaxy-swatch kv-galaxy-swatch--task" aria-hidden="true" />
                        <span>Task / Report</span>
                      </li>
                    )}
                    {overviewState.page.orphanCount !== undefined && overviewState.page.orphanCount > 0 && (
                      <li className="kv-galaxy-legend-item">
                        <span>{overviewState.page.orphanCount} unlinked</span>
                      </li>
                    )}
                    {hasSearch && (
                      <li className="kv-galaxy-legend-item">
                        <span className="knowledge-vault-graph-badge">
                          {totalMatches} {totalMatches === 1 ? 'match' : 'matches'}
                        </span>
                      </li>
                    )}
                  </ul>

                  <div className="kv-galaxy-zoom-group" role="group" aria-label="Canvas zoom controls">
                    <IconButton
                      icon={<ZoomOut size={16} aria-hidden="true" />}
                      ariaLabel="Zoom out"
                      onClick={() => zoomBy(1 / ZOOM_STEP)}
                    />
                    <span className="kv-galaxy-zoom-readout" aria-live="polite">
                      {Math.round(camera.scale * 100)}%
                    </span>
                    <IconButton
                      icon={<ZoomIn size={16} aria-hidden="true" />}
                      ariaLabel="Zoom in"
                      onClick={() => zoomBy(ZOOM_STEP)}
                    />
                    <IconButton
                      icon={<Maximize2 size={16} aria-hidden="true" />}
                      ariaLabel="Fit graph in view"
                      onClick={() => fitGalaxyToView()}
                    />
                    <IconButton
                      icon={<RotateCcw size={16} aria-hidden="true" />}
                      ariaLabel="Reset graph view"
                      onClick={resetGalaxyView}
                    />
                    <Button
                      variant="secondary"
                      size="compact"
                      icon={
                        isWorkspaceMaximized ? (
                          <Minimize2 size={16} aria-hidden="true" />
                        ) : (
                          <Maximize2 size={16} aria-hidden="true" />
                        )
                      }
                      ariaLabel={isWorkspaceMaximized ? 'Exit full workspace' : 'Full workspace'}
                      ariaPressed={isWorkspaceMaximized}
                      onClick={toggleWorkspaceMaximized}
                    >
                      {isWorkspaceMaximized ? 'Exit full workspace' : 'Full workspace'}
                    </Button>
                  </div>
                </div>

                <svg
                  ref={svgRef}
                  data-physics-state={physicsRunning ? 'running' : 'idle'}
                  className={
                    isDraggingStage
                      ? 'knowledge-vault-graph-svg knowledge-vault-graph-svg--dragging'
                      : 'knowledge-vault-graph-svg'
                  }
                  viewBox={`0 0 ${OVERVIEW_WIDTH} ${OVERVIEW_HEIGHT}`}
                  aria-label={`Overview clusters grouped by ${group}`}
                  onPointerDown={handleStagePointerDown}
                  onPointerMove={handleStagePointerMove}
                  onPointerUp={handleStagePointerEnd}
                  onPointerCancel={handleStagePointerEnd}
                >
                  <defs>
                    <radialGradient id="kv-galaxy-hub-glow" cx="50%" cy="50%" r="50%">
                      <stop offset="0%" className="kv-galaxy-glow-stop-inner" />
                      <stop offset="55%" className="kv-galaxy-glow-stop-mid" />
                      <stop offset="100%" className="kv-galaxy-glow-stop-outer" />
                    </radialGradient>
                    <marker
                      id="kv-galaxy-arrow"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="5"
                      markerHeight="5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" className="kv-galaxy-arrow" />
                    </marker>
                    <marker
                      id="kv-galaxy-arrow-active"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="5"
                      markerHeight="5"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" className="kv-galaxy-arrow--active" />
                    </marker>
                  </defs>

                  <g
                    className="kv-galaxy-plane"
                    transform={`translate(${OVERVIEW_WIDTH / 2 + camera.x}, ${OVERVIEW_HEIGHT / 2 + camera.y}) scale(${camera.scale}) translate(${-OVERVIEW_WIDTH / 2}, ${-OVERVIEW_HEIGHT / 2})`}
                  >
                    {/* Translucent growing containment bubbles around expanded hubs */}
                    {containmentBubbles.map((bubble) => {
                      const isHiddenByFocus =
                        focusState !== null && bubble.clusterId !== focusState.clusterId;
                      return (
                        <circle
                          key={`bubble:${bubble.clusterId}`}
                          data-testid={`kv-galaxy-bubble-${bubble.clusterId}`}
                          className={
                            isHiddenByFocus
                              ? 'kv-galaxy-containment-bubble kv-galaxy-containment-bubble--hidden'
                              : 'kv-galaxy-containment-bubble'
                          }
                          cx={bubble.cx}
                          cy={bubble.cy}
                          r={bubble.radius}
                          aria-hidden="true"
                        />
                      );
                    })}

                    {/* Inter-hub emerald links from clusterEdges */}
                    {(layerFilters.edges.cluster ? (overviewState.page.clusterEdges ?? []) : []).map((edge) => {
                      const p1 = pointByClusterId.get(edge.from);
                      const p2 = pointByClusterId.get(edge.to);
                      if (!p1 || !p2) return null;
                      const isFocusHidden =
                        focusState !== null &&
                        edge.from !== focusState.clusterId &&
                        edge.to !== focusState.clusterId;
                      const isEndpointSelected =
                        selection?.kind === 'cluster' &&
                        (selection.clusterId === edge.from || selection.clusterId === edge.to);
                      const isEndpointMatched =
                        hasSearch &&
                        (matchingClusterIds.has(edge.from) || matchingClusterIds.has(edge.to));
                      const cls = [
                        'kv-galaxy-hub-edge',
                        isEndpointSelected || isEndpointMatched ? 'kv-galaxy-hub-edge--active' : '',
                        hasSearch && !isEndpointMatched ? 'kv-galaxy-hub-edge--dimmed' : '',
                        isFocusHidden ? 'kv-galaxy-hub-edge--focus-hidden' : '',
                      ]
                        .filter(Boolean)
                        .join(' ');
                      const strokeWidth = Math.min(4.2, Math.max(1.2, 1 + Math.log1p(edge.weight) * 0.75));
                      return (
                        <line
                          key={`${edge.from}--${edge.to}`}
                          className={cls}
                          x1={p1.x}
                          y1={p1.y}
                          x2={p2.x}
                          y2={p2.y}
                          style={{ strokeWidth }}
                        >
                          <title>{`${unescapeGraphDisplayTitle(p1.cluster.label)} ↔ ${unescapeGraphDisplayTitle(p2.cluster.label)} (${edge.weight} links)`}</title>
                        </line>
                      );
                    })}

                    {/* Representative satellite clouds around unexpanded hubs */}
                    {layoutPoints.map((pt) => {
                      const isExpanded = (expandedClusters[pt.cluster.clusterId]?.noteIds.length ?? 0) > 0;
                      if (isExpanded) return null;
                      if (focusState && pt.cluster.clusterId !== focusState.clusterId) return null;
                      const sats = satellitesByClusterId.get(pt.cluster.clusterId) ?? [];
                      const isMatch = !hasSearch || matchingClusterIds.has(pt.cluster.clusterId);
                      return (
                        <g key={`${pt.cluster.clusterId}:cloud`} aria-hidden="true">
                          {sats.map((dot) => {
                            const kindCls =
                              dot.kind === 'document'
                                ? 'kv-galaxy-sat-doc'
                                : dot.kind === 'moc'
                                  ? 'kv-galaxy-sat-moc'
                                  : 'kv-galaxy-sat-note';
                            return (
                              <circle
                                key={dot.key}
                                className={isMatch ? kindCls : `${kindCls} kv-galaxy-sat--dimmed`}
                                cx={dot.x}
                                cy={dot.y}
                                r={dot.r}
                              />
                            );
                          })}
                        </g>
                      );
                    })}

                    {/* Radial tethers from expanded cluster hubs to their real note nodes */}
                    {[...canvasNotes.values()].map((note) =>
                      note.clusterIds.map((cid) => {
                        if (focusState && cid !== focusState.clusterId) return null;
                        const hub = pointByClusterId.get(cid);
                        if (!hub) return null;
                        return (
                          <line
                            key={`tether:${cid}:${note.id}`}
                            className="kv-galaxy-tether"
                            x1={hub.x}
                            y1={hub.y}
                            x2={note.x}
                            y2={note.y}
                          />
                        );
                      }),
                    )}

                    {/* Note-to-note directed links from links/neighbourhood/edges */}
                    {[...canvasEdges.values()].map((edge) => {
                      const from = canvasNotes.get(edge.fromId);
                      const to = canvasNotes.get(edge.toId);
                      if (!from || !to) return null;
                      const focusNodeId =
                        selection?.kind === 'note' ? selection.noteId : focusState?.subnodeId ?? null;
                      const edgeRole = classifyEdgeDirectionForSelection(
                        edge,
                        focusNodeId,
                        canvasEdgeDirectionSet.has(`${edge.toId}->${edge.fromId}`),
                      );
                      if (!edgeMatchesLayerFilter(edgeRole, layerFilters.edges)) return null;
                      const fromSelectedOrFocused =
                        (selection?.kind === 'note' && selection.noteId === from.id) ||
                        focusState?.subnodeId === from.id;
                      const toSelectedOrFocused =
                        (selection?.kind === 'note' && selection.noteId === to.id) ||
                        focusState?.subnodeId === to.id;
                      if (
                        (!fromSelectedOrFocused && !layerFilters.kinds[from.visualKind]) ||
                        (!toSelectedOrFocused && !layerFilters.kinds[to.visualKind])
                      ) {
                        return null;
                      }
                      if (
                        focusState &&
                        !from.clusterIds.includes(focusState.clusterId) &&
                        !to.clusterIds.includes(focusState.clusterId)
                      ) {
                        return null;
                      }
                      const isActive =
                        selection?.kind === 'note' &&
                        (selection.noteId === edge.fromId || selection.noteId === edge.toId);
                      const dx = to.x - from.x;
                      const dy = to.y - from.y;
                      const dist = Math.hypot(dx, dy) || 1;
                      const padFrom = 10;
                      const padTo = 13;
                      const x1 = dist > padFrom + padTo ? from.x + (dx / dist) * padFrom : from.x;
                      const y1 = dist > padFrom + padTo ? from.y + (dy / dist) * padFrom : from.y;
                      const x2 = dist > padFrom + padTo ? to.x - (dx / dist) * padTo : to.x;
                      const y2 = dist > padFrom + padTo ? to.y - (dy / dist) * padTo : to.y;
                      return (
                        <line
                          key={edge.key}
                          className={[
                            'kv-galaxy-note-edge',
                            isActive ? 'kv-galaxy-note-edge--active' : '',
                            edgeRole === 'backlink' ? 'kv-galaxy-note-edge--backlink' : '',
                            edgeRole === 'mutual' ? 'kv-galaxy-note-edge--mutual' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          x1={x1}
                          y1={y1}
                          x2={x2}
                          y2={y2}
                          markerEnd={
                            isActive ? 'url(#kv-galaxy-arrow-active)' : 'url(#kv-galaxy-arrow)'
                          }
                        >
                          <title>{`${from.title} links to ${to.title}`}</title>
                        </line>
                      );
                    })}

                    {/* Task / Report tethers */}
                    {noteReferenceNodes.map((item) => (
                      <line
                        key={`ref-edge:${item.key}`}
                        className="kv-galaxy-task-edge"
                        x1={item.parentNote.x}
                        y1={item.parentNote.y}
                        x2={item.x}
                        y2={item.y}
                      />
                    ))}

                    {/* Cluster Hub Nodes */}
                    {layoutPoints.map(({ cluster, x, y, radius }) => {
                      const cleanLabel = unescapeGraphDisplayTitle(cluster.label);
                      const isSelected =
                        selection?.kind === 'cluster' && selection.clusterId === cluster.clusterId;
                      const isMatch = hasSearch && matchingClusterIds.has(cluster.clusterId);
                      const isDimmed = hasSearch && !isMatch;
                      const isFocusHidden =
                        focusState !== null && cluster.clusterId !== focusState.clusterId;
                      const expCount = expandedClusters[cluster.clusterId]?.noteIds.length ?? 0;
                      const remainingCount =
                        cluster.noteCount !== undefined
                          ? Math.max(0, cluster.noteCount - expCount)
                          : undefined;
                      const isHubActive = isActiveLabelTarget({
                        kind: 'cluster',
                        clusterId: cluster.clusterId,
                      });
                      const hubCls = [
                        'knowledge-vault-graph-cluster',
                        isHubActive ? 'knowledge-vault-graph-cluster--active' : '',
                        isSelected ? 'knowledge-vault-graph-cluster--selected' : '',
                        isMatch ? 'knowledge-vault-graph-cluster--match' : '',
                        isDimmed ? 'knowledge-vault-graph-cluster--dimmed' : '',
                        isFocusHidden ? 'knowledge-vault-graph-cluster--focus-hidden' : '',
                      ]
                        .filter(Boolean)
                        .join(' ');
                      const ariaName =
                        cluster.noteCount !== undefined
                          ? `${cleanLabel} (${groupBadgeLabel(cluster.kind)}, ${cluster.noteCount} notes)`
                          : `${cleanLabel} (${groupBadgeLabel(cluster.kind)})`;
                      const showCountLabel = labelCullResult.visibleIds.has(
                        `hub-count:${cluster.clusterId}`,
                      );
                      const showHubLabel = labelCullResult.visibleIds.has(
                        `hub:${cluster.clusterId}`,
                      );
                      const hubBox = labelCullResult.boxesById.get(`hub:${cluster.clusterId}`);
                      const labelY = Math.max(
                        radius + 16,
                        Math.round(24 / Math.max(0.25, camera.scale)),
                      );

                      return (
                        <g
                          key={cluster.clusterId}
                          className={hubCls}
                          transform={`translate(${x}, ${y})`}
                          role="button"
                          tabIndex={isFocusHidden ? -1 : 0}
                          aria-label={ariaName}
                          aria-pressed={isSelected}
                          onPointerEnter={() =>
                            setHoveredTarget({ kind: 'cluster', clusterId: cluster.clusterId })
                          }
                          onFocus={() =>
                            setFocusedTarget({ kind: 'cluster', clusterId: cluster.clusterId })
                          }
                          onBlur={() => setFocusedTarget(null)}
                          onPointerDown={(e) => startNodeDrag('hub', cluster.clusterId, x, y, e)}
                          onClick={() => handleSelectCluster(cluster)}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            handleDoubleClickCluster(cluster);
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            openContextMenuAt(
                              { kind: 'cluster', clusterId: cluster.clusterId },
                              e.clientX,
                              e.clientY,
                            );
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleSelectCluster(cluster);
                            }
                          }}
                        >
                          <circle
                            className="kv-galaxy-hub-aura"
                            r={Math.round(radius * 1.9)}
                            fill="url(#kv-galaxy-hub-glow)"
                          />
                          <circle className="knowledge-vault-graph-cluster-halo" r={radius + 6} />
                          <circle className="knowledge-vault-graph-cluster-disc" r={radius} />
                          <circle
                            className="kv-galaxy-hub-core"
                            r={Math.max(5, Math.round(radius * 0.62))}
                          />
                          {remainingCount !== undefined && showCountLabel && (
                            <text
                              className="kv-galaxy-hub-count"
                              y={4}
                              data-remaining={remainingCount}
                            >
                              {expCount > 0 ? `${remainingCount} inside` : remainingCount}
                            </text>
                          )}
                          {showHubLabel && (
                            <text
                              className="knowledge-vault-graph-cluster-text"
                              y={labelY}
                              data-priority-tier={hubBox?.tier}
                              data-aabb={
                                hubBox
                                  ? `${hubBox.minX},${hubBox.minY},${hubBox.maxX},${hubBox.maxY}`
                                  : undefined
                              }
                            >
                              {truncateGraphLabel(cleanLabel)}
                            </text>
                          )}
                        </g>
                      );
                    })}

                    {/* Real Interactive Note Nodes + Reference Nodes + Top-Most Label Layer (A11, A12) */}
                    {(() => {
                      const galaxyLabels: Array<{ key: string; priority: number; el: JSX.Element }> = [];
                      const noteElements = [...canvasNotes.values()].map((note) => {
                        const isSelected = selection?.kind === 'note' && selection.noteId === note.id;
                        const isKindHidden =
                          !isSelected &&
                          focusState?.subnodeId !== note.id &&
                          !layerFilters.kinds[note.visualKind];
                        if (isKindHidden) return null;
                        const isMatch = hasSearch && matchingNoteIds.has(note.id);
                        const isFocusHidden =
                          focusState !== null &&
                          !note.clusterIds.includes(focusState.clusterId) &&
                          !focusedConnectedBridgeIds.has(note.id);
                        const isCrossProjectBridge = Boolean(
                          focusState &&
                          focusedClusterObj?.kind === 'compartment' &&
                          focusedClusterObj.compartment &&
                          compartmentIdOf(note.compartment) !== focusedClusterObj.compartment,
                        );
                        const isSubnodeDimmed =
                          focusState?.subnodeId !== undefined && !focusedSubnodePeers.has(note.id);
                        const isDimmed = (hasSearch && !isMatch) || isSubnodeDimmed;
                        const isNoteActive = isActiveLabelTarget({ kind: 'note', noteId: note.id });
                        const noteCls = [
                          'kv-galaxy-note-node',
                          isNoteActive ? 'kv-galaxy-note-node--active' : '',
                          isSelected ? 'kv-galaxy-note-node--selected' : '',
                          isMatch ? 'kv-galaxy-note-node--match' : '',
                          isDimmed ? 'kv-galaxy-note-node--dimmed' : '',
                          isFocusHidden ? 'kv-galaxy-note-node--focus-hidden' : '',
                        ]
                          .filter(Boolean)
                          .join(' ');
                        const discCls =
                          note.visualKind === 'moc'
                            ? 'kv-galaxy-note-disc kv-galaxy-note-disc--moc'
                            : note.visualKind === 'decision'
                              ? 'kv-galaxy-note-disc kv-galaxy-note-disc--decision'
                              : note.visualKind === 'document'
                                ? 'kv-galaxy-note-disc kv-galaxy-note-disc--doc'
                                : 'kv-galaxy-note-disc';
                        const r = note.visualKind === 'moc' ? 11 : 8.5;
                        const showLabel = labelCullResult.visibleIds.has(`note:${note.id}`);
                        const noteBox = labelCullResult.boxesById.get(`note:${note.id}`);
                        const labelY = Math.max(
                          r + 13,
                          Math.round(18 / Math.max(0.25, camera.scale)),
                        );

                        if (showLabel) {
                          const labelCls = [
                            'kv-galaxy-note-label',
                            isNoteActive ? 'kv-galaxy-note-label--active' : '',
                            isSelected ? 'kv-galaxy-note-label--selected' : '',
                            isDimmed ? 'kv-galaxy-note-label--dimmed' : '',
                            isFocusHidden ? 'kv-galaxy-note-label--focus-hidden' : '',
                          ]
                            .filter(Boolean)
                            .join(' ');
                          const priority = isNoteActive ? 3 : isSelected ? 2 : 0;
                          galaxyLabels.push({
                            key: `label:note:${note.id}`,
                            priority,
                            el: (
                              <text
                                key={`label:note:${note.id}`}
                                className={labelCls}
                                data-note-id={note.id}
                                x={note.x}
                                y={note.y + labelY}
                                data-priority-tier={noteBox?.tier}
                                data-aabb={
                                  noteBox
                                    ? `${noteBox.minX},${noteBox.minY},${noteBox.maxX},${noteBox.maxY}`
                                    : undefined
                                }
                              >
                                {overviewNoteLabelText(note.title, isNoteActive || isSelected)}
                              </text>
                            ),
                          });
                        }

                        return (
                          <g
                            key={note.id}
                            className={noteCls}
                            transform={`translate(${note.x}, ${note.y})`}
                            role="button"
                            tabIndex={isFocusHidden ? -1 : 0}
                            aria-label={`${note.title} (${graphNodeVisualLabel(note.visualKind)})`}
                            aria-pressed={isSelected}
                            onPointerEnter={() =>
                              setHoveredTarget({ kind: 'note', noteId: note.id })
                            }
                            onFocus={() => setFocusedTarget({ kind: 'note', noteId: note.id })}
                            onBlur={() => setFocusedTarget(null)}
                            onPointerDown={(e) => startNodeDrag('note', note.id, note.x, note.y, e)}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleSelectNote(note, true);
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              openContextMenuAt(
                                { kind: 'note', noteId: note.id },
                                e.clientX,
                                e.clientY,
                              );
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                e.stopPropagation();
                                handleSelectNote(note, true);
                              }
                            }}
                          >
                            <circle className="kv-galaxy-note-halo" r={r + 4} />
                            {isCrossProjectBridge && (
                              <circle className="kv-galaxy-bridge-ring" r={r + 7} />
                            )}
                            {note.visualKind === 'document' ? (
                              <rect
                                className={discCls}
                                x={-r}
                                y={-r}
                                width={r * 2}
                                height={r * 2}
                                rx={3}
                              />
                            ) : (
                              <circle className={discCls} r={r} />
                            )}
                          </g>
                        );
                      });

                      const refElements = noteReferenceNodes.map((item) => {
                        const isSel = selection?.kind === 'reference' && selection.key === item.key;
                        const isRefActive = isActiveLabelTarget({ kind: 'reference', key: item.key });
                        const refCls = [
                          'kv-galaxy-ref-node',
                          isRefActive ? 'kv-galaxy-ref-node--active' : '',
                          item.ref.kind === 'report' ? 'kv-galaxy-ref-node--report' : '',
                          isSel ? 'kv-galaxy-ref-node--selected' : '',
                        ]
                          .filter(Boolean)
                          .join(' ');
                        const shortLabel =
                          item.ref.kind === 'task' && item.ref.subtaskCount !== undefined
                            ? `${truncateGraphLabel(item.ref.title || 'Task', 20)} (${item.ref.completedSubtaskCount ?? 0}/${item.ref.subtaskCount})`
                            : truncateGraphLabel(
                                item.ref.title || (item.ref.kind === 'task' ? 'Task' : 'Report'),
                                24,
                              );
                        const showRefLabel = labelCullResult.visibleIds.has(`ref:${item.key}`);
                        const refBox = labelCullResult.boxesById.get(`ref:${item.key}`);
                        const labelY = Math.max(
                          21,
                          Math.round(20 / Math.max(0.25, camera.scale)),
                        );

                        if (showRefLabel) {
                          const refLabelCls = [
                            'kv-galaxy-ref-label',
                            isRefActive ? 'kv-galaxy-ref-label--active' : '',
                            isSel ? 'kv-galaxy-ref-label--selected' : '',
                          ]
                            .filter(Boolean)
                            .join(' ');
                          const priority = isRefActive ? 3 : isSel ? 2 : 0;
                          galaxyLabels.push({
                            key: `label:ref:${item.key}`,
                            priority,
                            el: (
                              <text
                                key={`label:ref:${item.key}`}
                                className={refLabelCls}
                                data-ref-key={item.key}
                                x={item.x}
                                y={item.y + labelY}
                                data-priority-tier={refBox?.tier}
                                data-aabb={
                                  refBox
                                    ? `${refBox.minX},${refBox.minY},${refBox.maxX},${refBox.maxY}`
                                    : undefined
                                }
                              >
                                {shortLabel}
                              </text>
                            ),
                          });
                        }

                        return (
                          <g
                            key={item.key}
                            className={refCls}
                            transform={`translate(${item.x}, ${item.y})`}
                            role="button"
                            tabIndex={0}
                            aria-label={formatGraphReferenceSummary(item.ref)}
                            aria-pressed={isSel}
                            onPointerEnter={() =>
                              setHoveredTarget({ kind: 'reference', key: item.key })
                            }
                            onFocus={() => setFocusedTarget({ kind: 'reference', key: item.key })}
                            onBlur={() => setFocusedTarget(null)}
                            onPointerDown={(e) => {
                              if (e.pointerType === 'touch') {
                                setPinnedPopTarget({ kind: 'reference', key: item.key });
                              }
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelection({
                                kind: 'reference',
                                key: item.key,
                                ref: item.ref,
                                parentNoteId: item.parentNote.id,
                              });
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                e.stopPropagation();
                                setSelection({
                                  kind: 'reference',
                                  key: item.key,
                                  ref: item.ref,
                                  parentNoteId: item.parentNote.id,
                                });
                              }
                            }}
                          >
                            <rect className="kv-galaxy-ref-pill" x={-9} y={-9} width={18} height={18} rx={4} />
                          </g>
                        );
                      });

                      galaxyLabels.sort((a, b) => a.priority - b.priority);

                      return (
                        <>
                          {noteElements}
                          {refElements}
                          <g className="kv-galaxy-label-layer" aria-hidden="true">
                            {galaxyLabels.map((item) => item.el)}
                          </g>
                        </>
                      );
                    })()}
                  </g>
                </svg>

                {renderPopForwardCard()}
                {renderContextMenu()}
              </div>

              <aside className="kv-galaxy-inspector" aria-label="Galaxy inspector">
                {!selection && (
                  <>
                    <h3 className="kv-galaxy-inspector-heading">Galaxy overview</h3>
                    <div className="kv-galaxy-stats-row">
                      <span className="knowledge-vault-graph-badge">
                        {overviewState.page.clusters.length}{' '}
                        {overviewState.page.clusters.length === 1 ? 'cluster' : 'clusters'}
                      </span>
                      {overviewState.page.orphanCount !== undefined && (
                        <span className="knowledge-vault-graph-badge">
                          {overviewState.page.orphanCount} unlinked
                        </span>
                      )}
                      {overviewState.page.clusterEdges && overviewState.page.clusterEdges.length > 0 && (
                        <span className="knowledge-vault-graph-badge">
                          {overviewState.page.clusterEdges.length} hub links
                        </span>
                      )}
                    </div>
                    <p className="knowledge-vault-graph-meta">
                      Select a hub in the galaxy or below to load its readable notes on the canvas.
                    </p>
                    <ul className="kv-galaxy-inspector-list" aria-label="Readable clusters">
                      {listClustersFiltered.map((cluster) => (
                        <li key={cluster.clusterId} className="kv-galaxy-inspector-item">
                          <div className="knowledge-vault-graph-card-head">
                            <span className="knowledge-vault-graph-card-title">
                              {unescapeGraphDisplayTitle(cluster.label)}
                            </span>
                            {cluster.noteCount !== undefined && (
                              <span className="knowledge-vault-graph-badge">
                                {cluster.noteCount} notes
                              </span>
                            )}
                          </div>
                          <div className="knowledge-vault-graph-actions">
                            <Button
                              variant="primary"
                              size="compact"
                              onClick={() => enterClusterFocus(cluster)}
                            >
                              {cluster.kind === 'compartment' ? 'Open project graph' : 'Open hub graph'}
                            </Button>
                            <Button
                              variant="secondary"
                              size="compact"
                              onClick={() => handleSelectCluster(cluster)}
                            >
                              Inspect hub
                            </Button>
                            <Button
                              variant="secondary"
                              size="compact"
                              onClick={() =>
                                void expandClusterNotes(cluster, {
                                  batchSize: GRAPH_CLUSTER_BATCH_SIZE,
                                })
                              }
                            >
                              Expand +50
                            </Button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </>
                )}

                {selection?.kind === 'cluster' && selectedClusterObj && (
                  <>
                    <div className="knowledge-vault-graph-card-head">
                      <h3 className="kv-galaxy-inspector-heading">
                        {unescapeGraphDisplayTitle(selectedClusterObj.label)}
                      </h3>
                      <div className="kv-galaxy-stats-row">
                        <span className="knowledge-vault-graph-badge">
                          {groupBadgeLabel(selectedClusterObj.kind)}
                        </span>
                        {compartmentKindDisplayLabel(selectedClusterObj.compartmentKind) && (
                          <span className="knowledge-vault-graph-badge">
                            {compartmentKindDisplayLabel(selectedClusterObj.compartmentKind)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="kv-galaxy-stats-row">
                      {selectedClusterObj.noteCount !== undefined && (
                        <>
                          <span className="knowledge-vault-graph-badge">
                            {selectedClusterObj.noteCount} notes
                          </span>
                          <span className="knowledge-vault-graph-badge">
                            {Math.max(0, selectedClusterObj.noteCount - selectedClusterNotes.length)}{' '}
                            inside
                          </span>
                        </>
                      )}
                      {selectedClusterObj.documentCount !== undefined && (
                        <span className="knowledge-vault-graph-badge">
                          {selectedClusterObj.documentCount} documents
                        </span>
                      )}
                      {selectedClusterObj.mocCount !== undefined && (
                        <span className="knowledge-vault-graph-badge">
                          {selectedClusterObj.mocCount} topic maps
                        </span>
                      )}
                      {selectedClusterObj.lastUpdatedAt && (
                        <span className="knowledge-vault-graph-badge">
                          Updated {selectedClusterObj.lastUpdatedAt}
                        </span>
                      )}
                    </div>

                    <div className="knowledge-vault-graph-actions">
                      <Button
                        variant="primary"
                        size="compact"
                        onClick={() => enterClusterFocus(selectedClusterObj)}
                      >
                        {selectedClusterObj.kind === 'compartment' ? 'Open project graph' : 'Open hub graph'}
                      </Button>
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => focusHubInCamera(selectedClusterObj.clusterId)}
                      >
                        Zoom to hub
                      </Button>
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={
                          selectedClusterRecord?.status === 'loading' ||
                          selectedClusterRecord?.loadingMore ||
                          (selectedClusterRecord?.status === 'ready' &&
                            !selectedClusterRecord.truncated &&
                            (selectedClusterRecord.bufferedNotes?.length ?? 0) === 0)
                        }
                        onClick={() =>
                          void expandClusterNotes(selectedClusterObj, {
                            batchSize: GRAPH_CLUSTER_BATCH_SIZE,
                          })
                        }
                      >
                        {selectedClusterRecord?.status === 'ready'
                          ? 'Load +50 more'
                          : 'Expand +50'}
                      </Button>
                      {selectedClusterNotes.length > 0 &&
                        ((canEdges && selectedClusterNotes.length >= 2) ||
                          ((canNeighbourhood || canLinks || canBacklinks) &&
                            selectedClusterNotes.some((n) => n.visualKind === 'moc'))) && (
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={busyAction !== null}
                          onClick={() =>
                            void handleDiscoverClusterEdges(
                              selectedClusterRecord?.noteIds ?? [],
                              selectedClusterObj,
                            )
                          }
                        >
                          {busyAction === 'edges' ? (linkProgressText || 'Linking…') : 'Find links'}
                        </Button>
                      )}
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => setSelection(null)}
                      >
                        All clusters
                      </Button>
                    </div>

                    {!canLocalGraph && !canLinks && (
                      <p className="knowledge-vault-graph-banner" role="status">
                        {GRAPH_LOCAL_PENDING_TEXT}
                      </p>
                    )}

                    {selectedClusterRecord?.status === 'loading' && (
                      <p className="knowledge-vault-graph-banner" role="status">
                        Reading cluster notes…
                      </p>
                    )}

                    {selectedClusterRecord?.status === 'notYet' && (
                      <p className="knowledge-vault-graph-banner" role="status">
                        {GRAPH_NOT_AVAILABLE_YET_TEXT}
                      </p>
                    )}

                    {selectedClusterRecord?.status === 'failed' && selectedClusterRecord.failure && (
                      <div className="knowledge-vault-graph-retry-box" role="alert">
                        <span>{failureMessage(selectedClusterRecord.failure)}</span>
                        {selectedClusterRecord.failure.retry && (
                          <Button
                            variant="secondary"
                            size="compact"
                            onClick={() => void expandClusterNotes(selectedClusterObj)}
                          >
                            Retry
                          </Button>
                        )}
                      </div>
                    )}

                    {selectedClusterRecord?.status === 'ready' && (
                      <>
                        <p className="kv-galaxy-inspector-subhead">
                          Notes in {unescapeGraphDisplayTitle(selectedClusterObj.label)}
                        </p>
                        {selectedClusterNotes.length === 0 ? (
                          <p className="knowledge-vault-graph-meta">
                            No readable notes in this cluster.
                          </p>
                        ) : (
                          <ul
                            className="kv-galaxy-inspector-list"
                            aria-label={`Notes in ${unescapeGraphDisplayTitle(selectedClusterObj.label)}`}
                          >
                            {selectedClusterNotes.map((n) => (
                              <li key={n.id} className="kv-galaxy-inspector-item">
                                <button
                                  type="button"
                                  className="kv-galaxy-inspector-item-btn"
                                  onClick={() => handleSelectNote(n, false)}
                                >
                                  <span>{cleanKnowledgeTitle(n.title)}</span>
                                  <span className="knowledge-vault-graph-badge">{n.category}</span>
                                </button>
                                <div className="knowledge-vault-graph-actions">
                                  <button
                                    type="button"
                                    className="kv-galaxy-action-btn"
                                    onClick={() => openQuickPeekFor(n)}
                                  >
                                    <Eye size={16} aria-hidden="true" />
                                    <span>Quick peek</span>
                                  </button>
                                  <Link
                                    className="knowledge-vault-graph-link"
                                    to={knowledgeReadPath(activeId, n.handle)}
                                    state={linkState}
                                  >
                                    <ExternalLink size={16} aria-hidden="true" />
                                    <span>Open in reader</span>
                                  </Link>
                                  {canLocalGraph && (
                                    <Button
                                      variant="secondary"
                                      size="compact"
                                      icon={<GitBranch size={16} aria-hidden="true" />}
                                      onClick={() =>
                                        setEmbeddedFocusNote({
                                          handle: n.handle,
                                          title: cleanKnowledgeTitle(n.title),
                                          clusterLabel: cleanKnowledgeTitle(selectedClusterObj.label),
                                        })
                                      }
                                    >
                                      Explore local graph
                                    </Button>
                                  )}
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}
                        {((selectedClusterRecord.truncated && selectedClusterRecord.after) || (selectedClusterRecord.bufferedNotes?.length ?? 0) > 0) && (
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={selectedClusterRecord.loadingMore}
                            onClick={() =>
                              void expandClusterNotes(selectedClusterObj, selectedClusterRecord.after)
                            }
                          >
                            {selectedClusterRecord.loadingMore ? 'Loading…' : 'More notes'}
                          </Button>
                        )}
                      </>
                    )}
                  </>
                )}

                {selection?.kind === 'note' && selectedNoteObj && (
                  <>
                    <h3 className="kv-galaxy-inspector-heading">{cleanKnowledgeTitle(selectedNoteObj.title)}</h3>
                    <p className="knowledge-vault-graph-meta">
                      {graphNodeVisualLabel(selectedNoteObj.visualKind)} · {selectedNoteObj.category} ·{' '}
                      {cleanCompartmentLabel(selectedNoteObj.compartment)}
                    </p>
                    {focusState &&
                      focusedClusterObj?.kind === 'compartment' &&
                      focusedClusterObj.compartment &&
                      compartmentIdOf(selectedNoteObj.compartment) !== focusedClusterObj.compartment && (() => {
                        const targetId = compartmentIdOf(selectedNoteObj.compartment);
                        const targetLabel = cleanCompartmentLabel(selectedNoteObj.compartment);
                        const bridgeCluster = overviewState.status === 'ready'
                          ? overviewState.page.clusters.find(
                              (c) => c.kind === 'compartment' && c.compartment === targetId,
                            )
                          : undefined;
                        return (
                          <div className="kv-galaxy-bridge-card">
                            <span className="kv-galaxy-bridge-kicker">Bridge from another project</span>
                            <span className="kv-galaxy-bridge-title" title={targetLabel}>
                              {targetLabel}
                            </span>
                            {bridgeCluster && (
                              <Button
                                variant="secondary"
                                size="compact"
                                onClick={() => enterClusterFocus(bridgeCluster)}
                              >
                                Open project
                              </Button>
                            )}
                          </div>
                        );
                      })()}
                    {(() => {
                      const cleanSnippet = selectedNoteObj.snippet
                        ? unwrapKnowledgeSentinels(selectedNoteObj.snippet)
                        : '';
                      return cleanSnippet ? (
                        <p className="knowledge-vault-graph-snippet">{cleanSnippet}</p>
                      ) : null;
                    })()}

                    <div className="knowledge-vault-graph-actions">
                      <button
                        type="button"
                        className="kv-galaxy-action-btn"
                        onClick={() => openQuickPeekFor(selectedNoteObj)}
                      >
                        <Eye size={16} aria-hidden="true" />
                        <span>Quick peek</span>
                      </button>
                      <Link
                        className="knowledge-vault-graph-link"
                        to={knowledgeReadPath(activeId, selectedNoteObj.handle)}
                        state={linkState}
                      >
                        <ExternalLink size={16} aria-hidden="true" />
                        <span>Open full page</span>
                      </Link>
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => enterSubnodeFocus(selectedNoteObj)}
                      >
                        Enter node
                      </Button>
                      {canLocalGraph && (
                        <>
                          <Link
                            className="knowledge-vault-graph-link"
                            to={knowledgeGraphPath(activeId, selectedNoteObj.handle)}
                            state={linkState}
                          >
                            <GitBranch size={16} aria-hidden="true" />
                            <span>Full graph page</span>
                          </Link>
                          <Button
                            variant="secondary"
                            size="compact"
                            onClick={() =>
                              setEmbeddedFocusNote({
                                handle: selectedNoteObj.handle,
                                title: cleanKnowledgeTitle(selectedNoteObj.title),
                              })
                            }
                          >
                            Explore local graph
                          </Button>
                        </>
                      )}
                      {(canNeighbourhood || canLinks) &&
                        (!selectedNoteObj.linksExpanded ||
                          (selectedNoteObj.linksTruncated && selectedNoteObj.linksAfter)) && (
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={busyAction !== null}
                            onClick={() =>
                              void expandNoteConnections(selectedNoteObj, selectedNoteObj.linksExpanded)
                            }
                          >
                            {busyAction === `note:${selectedNoteObj.id}`
                              ? 'Loading…'
                              : selectedNoteObj.linksExpanded
                                ? 'More links'
                                : 'Expand links'}
                          </Button>
                        )}
                    </div>

                    <KnowledgeNodeViewerRelations
                      sourceId={activeId}
                      nodeHandle={selectedNoteObj.handle}
                      supportsLinks={canLinks}
                      supportsBacklinks={canBacklinks}
                      references={selectedNoteObj.references}
                      shownConnections={selectedNoteConnections.map((rel) => ({
                        id: rel.peer.id,
                        handle: rel.peer.handle,
                        title: rel.peer.title,
                        direction: rel.dir,
                      }))}
                      shownConnectionsTitle="Connected notes"
                      linkState={linkState}
                      onSelectShownNode={(item) => {
                        const peer = canvasNotes.get(item.id);
                        if (peer) handleSelectNote(peer, false);
                      }}
                      onQuickPeekPeer={(peer) =>
                        setQuickPeekItem({
                          handle: peer.handle,
                          title: peer.title,
                          sourceLabel: source?.name ?? '',
                          sourceId: activeId,
                        })
                      }
                    />
                  </>
                )}

                {selection?.kind === 'reference' && (
                  <>
                    <h3 className="kv-galaxy-inspector-heading">
                      {unescapeGraphDisplayTitle(
                        selection.ref.title ||
                          (selection.ref.kind === 'task' ? 'Linked task' : 'Linked report'),
                      )}
                    </h3>
                    <div className="kv-galaxy-stats-row">
                      <span className="knowledge-vault-graph-badge">
                        {selection.ref.kind === 'task' ? 'Task' : 'Report'}
                      </span>
                      {selection.ref.status && (
                        <span className="knowledge-vault-graph-badge">{selection.ref.status}</span>
                      )}
                      {selection.ref.kind === 'task' && selection.ref.subtaskCount !== undefined && (
                        <span className="knowledge-vault-graph-badge">
                          {selection.ref.completedSubtaskCount ?? 0}/{selection.ref.subtaskCount}{' '}
                          subtasks
                        </span>
                      )}
                    </div>
                    <p className="knowledge-vault-graph-meta">
                      {referenceProvenanceText(selection.ref)}
                    </p>
                    <div className="knowledge-vault-graph-actions">
                      {referencePath(selection.ref) && (
                        <Link
                          className="knowledge-vault-graph-link"
                          to={referencePath(selection.ref)!}
                        >
                          <ExternalLink size={16} aria-hidden="true" />
                          <span>
                            {selection.ref.kind === 'task' ? 'Open task' : 'Open report'}
                          </span>
                        </Link>
                      )}
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() =>
                          setSelection({ kind: 'note', noteId: selection.parentNoteId })
                        }
                      >
                        Back to note
                      </Button>
                    </div>
                  </>
                )}
              </aside>
            </div>
          ) : (
            <ol
              className="knowledge-vault-graph-grid"
              aria-label={`Accessible cluster list grouped by ${group}`}
            >
              {listClustersFiltered.map((cluster) => {
                const cleanLabel = unescapeGraphDisplayTitle(cluster.label);
                return (
                  <li key={cluster.clusterId} className="knowledge-vault-graph-card">
                    <div className="knowledge-vault-graph-card-head">
                      <p className="knowledge-vault-graph-card-title">{cleanLabel}</p>
                      <div className="kv-galaxy-stats-row">
                        <span className="knowledge-vault-graph-badge">
                          {groupBadgeLabel(cluster.kind)}
                        </span>
                        {compartmentKindDisplayLabel(cluster.compartmentKind) && (
                          <span className="knowledge-vault-graph-badge">
                            {compartmentKindDisplayLabel(cluster.compartmentKind)}
                          </span>
                        )}
                        {cluster.noteCount !== undefined && (
                          <span className="knowledge-vault-graph-badge">
                            {cluster.noteCount} notes
                          </span>
                        )}
                        {cluster.documentCount !== undefined && cluster.documentCount > 0 && (
                          <span className="knowledge-vault-graph-badge">
                            {cluster.documentCount} docs
                          </span>
                        )}
                      </div>
                    </div>
                    {cluster.category && (
                      <span className="knowledge-vault-graph-meta">{cluster.category}</span>
                    )}
                    <div className="knowledge-vault-graph-actions">
                      <Button
                        variant="primary"
                        size="compact"
                        onClick={() => {
                          setViewMode('canvas');
                          enterClusterFocus(cluster);
                        }}
                      >
                        {cluster.kind === 'compartment' ? 'Open project graph' : 'Open hub graph'}
                      </Button>
                      <Button
                        variant="secondary"
                        size="compact"
                        onClick={() => {
                          setListDrillCluster(cluster);
                          void expandClusterNotes(cluster);
                        }}
                      >
                        Open cluster notes
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {group === 'moc' && overviewState.page.notes.length > 0 && (
            <div className="knowledge-vault-graph-section">
              <h3 className="knowledge-vault-graph-section-heading">Released topic map notes</h3>
              <ol className="knowledge-vault-graph-grid" aria-label="Released topic map notes">
                {overviewState.page.notes.map((n) => renderNoteCard(n))}
              </ol>
              {overviewState.page.truncated && overviewState.page.after && (
                <div>
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={overviewState.loadingMoreNotes}
                    onClick={handleMoreMocNotes}
                  >
                    {overviewState.loadingMoreNotes ? 'Loading…' : 'More notes'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </>
      )}
      {renderQuickPeekModal()}
    </section>
  );
}

export default KnowledgeVaultGraphTab;
