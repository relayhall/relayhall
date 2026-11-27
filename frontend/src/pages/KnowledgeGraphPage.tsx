import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Compass, ExternalLink, Eye, GitBranch, Loader2, Maximize2, Minimize2, RotateCcw, Search, X, ZoomIn, ZoomOut } from 'lucide-react';
import { Button } from '../components/Button';
import { IconButton } from '../components/ui/IconButton';
import { SegmentedControl, type SegmentedOption } from '../components/ui/SegmentedControl';
import { authenticatedFetch } from '../utils/auth';
import type { KnowledgeSource } from '../components/knowledge/knowledgeModel';
import { KnowledgeReader, type KnowledgeReaderItem } from '../components/knowledge/KnowledgeReader';
import { knowledgeReadPath, originFromState, originState } from '../components/knowledge/knowledgeRead';
import { referencePath, referenceProvenanceText } from '../components/knowledge/knowledgeNotes';
import {
  GRAPH_EMPTY_NEIGHBOURS_TEXT,
  GRAPH_EXTEND_FAILED_TEXT,
  GRAPH_FULL_TEXT,
  GRAPH_KEY_RETIRED_TEXT,
  GRAPH_MAX_NODES,
  GRAPH_NOT_AVAILABLE_YET_TEXT,
  GRAPH_PAIRWISE_CONCURRENCY,
  GRAPH_PAIRWISE_COOLDOWN_MS,
  GRAPH_PARTIAL_TEXT,
  GRAPH_SEED_REFUSED_TEXT,
  GRAPH_WORKER_FALLBACK_TEXT,
  applyEdgesToGraph,
  applyLayoutPositions,
  applyNeighbourhoodToGraph,
  buildLayoutInput,
  buildPairwiseEdgeBatches,
  collapseGraphBranch,
  collapsibleLeafIds,
  dedupeHandlesForEdges,
  describeNodeRelations,
  formatGraphReferenceSummary,
  graphNodeVisualLabel,
  isMixedDescriptorRefusal,
  knowledgeGraphPath,
  loadGraphEdges,
  loadGraphNeighbourhood,
  nodeExpandAction,
  nodeSetSignature,
  runBoundedConcurrency,
  sourceSupportsGraphTab,
  truncateGraphLabel,
  clientPointToSvgViewBox,
  unescapeGraphDisplayTitle,
  zoomCameraAtCursor,
  type GraphNode,
  type GraphNodeVisualKind,
  type GraphState,
} from '../components/knowledge/knowledgeGraph';
import {
  KnowledgeGraphWorkerClient,
  type MinimalGraphWorker,
} from '../components/knowledge/knowledgeGraphWorkerClient';
import './KnowledgeGraphPage.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type GraphViewMode = 'canvas' | 'list';

const VIEW_MODE_OPTIONS: Array<SegmentedOption<GraphViewMode>> = [
  { value: 'canvas', label: 'Canvas' },
  { value: 'list', label: 'List view' },
];

const VIEWPORT_WIDTH = 880;
const VIEWPORT_HEIGHT = 520;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 3.5;
const ZOOM_STEP = 1.22;
const PAN_KEY_STEP = 36;

type PageLoadState =
  | { status: 'loading' }
  | { status: 'notYet' }
  | { status: 'refused'; text: string; auditRef?: string }
  | { status: 'keyRetired'; text: string }
  | { status: 'unavailable'; text: string; retry: boolean }
  | { status: 'ready' };

function shapeClassForKind(kind: GraphNodeVisualKind): string {
  switch (kind) {
    case 'moc':
      return 'knowledge-graph-shape-moc';
    case 'decision':
      return 'knowledge-graph-shape-decision';
    case 'document':
      return 'knowledge-graph-shape-document';
    case 'note':
      return 'knowledge-graph-shape-note';
  }
}

function radiusForKind(kind: GraphNodeVisualKind): number {
  switch (kind) {
    case 'moc':
      return 22;
    case 'decision':
      return 19;
    case 'document':
      return 16;
    case 'note':
      return 18;
  }
}

export interface EmbeddedLocalGraphProps {
  source: KnowledgeSource;
  seedHandle: string;
  linkState?: unknown;
  onRecentre?: (handle: string, title: string) => void;
}

export interface KnowledgeGraphPageProps {
  /** Optional layout worker factory (used by deterministic layout & fallback tests). */
  createWorker?: () => MinimalGraphWorker;
  /** Optional override for pairwise cool-down duration in milliseconds. */
  pairwiseCooldownMs?: number;
  /** KV-G6b+TAB: embedded Level-3 local subgraph inside `<KnowledgeVaultGraphTab />`. */
  embedded?: EmbeddedLocalGraphProps;
}

export function KnowledgeGraphPage({
  createWorker,
  pairwiseCooldownMs = GRAPH_PAIRWISE_COOLDOWN_MS,
  embedded,
}: KnowledgeGraphPageProps = {}) {
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const capNoteId = useId();

  const sourceId = embedded ? embedded.source.id : searchParams.get('s') ?? '';
  const urlHandle = embedded ? embedded.seedHandle : searchParams.get('h') ?? '';
  const origin = originFromState(location.state);
  const backTarget = origin ?? '/knowledge';
  const noteLinkState = embedded?.linkState !== undefined ? embedded.linkState : originState(origin);

  const [source, setSource] = useState<KnowledgeSource | undefined>(embedded?.source);
  const [sourceResolved, setSourceResolved] = useState<boolean>(Boolean(embedded));
  const [pageState, setPageState] = useState<PageLoadState>({ status: 'loading' });
  const [graph, setGraph] = useState<GraphState | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [reloadSeedHandle, setReloadSeedHandle] = useState<string | null>(null);

  const workerSupportedInitially = createWorker !== undefined || typeof Worker !== 'undefined';
  const [workerFailed, setWorkerFailed] = useState(!workerSupportedInitially);
  const [viewMode, setViewMode] = useState<GraphViewMode>(workerSupportedInitially ? 'canvas' : 'list');

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [extendError, setExtendError] = useState<string | null>(null);

  // Pairwise edges check state (E899 A2: one run per shown node-set + cool-down guard).
  const [pairwiseRunning, setPairwiseRunning] = useState(false);
  const [pairwiseProgress, setPairwiseProgress] = useState<{ completed: number; total: number } | null>(null);
  const [pairwiseCompletedSig, setPairwiseCompletedSig] = useState<string | null>(null);
  const [pairwiseCooldownUntil, setPairwiseCooldownUntil] = useState<number>(0);
  const [cooldownNow, setCooldownNow] = useState<number>(() => Date.now());

  // Filter query + Quick peek reader state (KV-G7b).
  const [searchQuery, setSearchQuery] = useState('');
  const [quickPeekItem, setQuickPeekItem] = useState<KnowledgeReaderItem | null>(null);

  // SVG Pan, Zoom & node-drag camera (reusing Tasks Map's pan/zoom plane model).
  const [camera, setCamera] = useState<{ x: number; y: number; scale: number }>({ x: 0, y: 0, scale: 1 });
  const [isDragging, setIsDragging] = useState(false);
  const stageRef = useRef<HTMLElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragStartRef = useRef<{ pointerId: number; clientX: number; clientY: number; camX: number; camY: number } | null>(null);
  const nodeDragRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressClickIdRef = useRef<string | null>(null);

  const workerClientRef = useRef<KnowledgeGraphWorkerClient | null>(null);
  const activeOpAbortRef = useRef<AbortController | null>(null);
  const graphRef = useRef<GraphState | null>(null);
  graphRef.current = graph;

  // Source metadata read (for source display name).
  useEffect(() => {
    if (embedded) {
      setSource(embedded.source);
      setSourceResolved(true);
      return undefined;
    }
    let live = true;
    if (!sourceId) {
      setSource(undefined);
      setSourceResolved(true);
      return () => {
        live = false;
      };
    }
    setSourceResolved(false);
    authenticatedFetch(`${API}/knowledge-sources`)
      .then((res) => res.json())
      .then((body) => {
        if (!live) return;
        const list: KnowledgeSource[] = Array.isArray(body?.sources) ? body.sources : [];
        setSource(list.find((entry) => entry.id === sourceId));
        setSourceResolved(true);
      })
      .catch(() => {
        if (live) {
          setSource(undefined);
          setSourceResolved(true);
        }
      });
    return () => {
      live = false;
    };
  }, [embedded, sourceId]);

  // Cool-down expiry ticker so the pairwise button unlocks cleanly once cool-down passes (if node set changed).
  useEffect(() => {
    if (pairwiseCooldownUntil <= Date.now()) return undefined;
    const delay = Math.max(10, pairwiseCooldownUntil - Date.now() + 10);
    const timer = setTimeout(() => setCooldownNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [pairwiseCooldownUntil]);

  // Manage Web Worker client lifecycle; switch automatically to accessible list view on Worker fault (§3.7).
  useEffect(() => {
    if (!workerSupportedInitially) {
      setWorkerFailed(true);
      setViewMode('list');
      return undefined;
    }
    let live = true;
    const client = new KnowledgeGraphWorkerClient(createWorker, () => {
      if (!live) return;
      setWorkerFailed(true);
      setViewMode('list');
    });
    workerClientRef.current = client;
    return () => {
      live = false;
      client.dispose();
      if (workerClientRef.current === client) {
        workerClientRef.current = null;
      }
    };
  }, [createWorker, workerSupportedInitially]);

  const requestLayout = useCallback((targetState: GraphState) => {
    const client = workerClientRef.current;
    if (!client) return;
    const job = client.submit(buildLayoutInput(targetState));
    job.result
      .then((result) => {
        setGraph((current) => (current ? applyLayoutPositions(current, result.positions) : current));
      })
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setWorkerFailed(true);
        setViewMode('list');
      });
  }, []);

  // N8: clean reload from the seed (e.g. after mixed `dv` refusal on `edges`).
  const triggerSeedReload = useCallback((latestSeedHandle?: string) => {
    activeOpAbortRef.current?.abort();
    activeOpAbortRef.current = null;
    setBusyAction(null);
    setPairwiseRunning(false);
    setPairwiseProgress(null);
    setExtendError(null);
    if (latestSeedHandle) {
      setReloadSeedHandle(latestSeedHandle);
    }
    setReloadVersion((v) => v + 1);
  }, []);

  // Reset reloadSeedHandle whenever URL seed handle changes.
  useEffect(() => {
    setReloadSeedHandle(null);
  }, [urlHandle, sourceId]);

  const effectiveSeedHandle = reloadSeedHandle ?? urlHandle;

  // Focus (start): 1 neighbourhood (depth: 1) + 1 edges call (<= 25 handles).
  useEffect(() => {
    activeOpAbortRef.current?.abort();
    activeOpAbortRef.current = null;
    setBusyAction(null);
    setExtendError(null);
    setPairwiseRunning(false);
    setPairwiseProgress(null);
    setPairwiseCompletedSig(null);
    setCamera({ x: 0, y: 0, scale: 1 });

    if (!sourceId || !effectiveSeedHandle) {
      setGraph(null);
      setSelectedNodeId(null);
      setPageState({ status: 'refused', text: GRAPH_SEED_REFUSED_TEXT });
      return undefined;
    }

    const controller = new AbortController();
    setPageState({ status: 'loading' });

    void (async () => {
      const neighRes = await loadGraphNeighbourhood({
        handle: effectiveSeedHandle,
        depth: 1,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      if (!neighRes.ok) {
        setGraph(null);
        setSelectedNodeId(null);
        if (neighRes.code === 'not_available_yet') {
          setPageState({ status: 'notYet' });
          return;
        }
        if (neighRes.code === 'handle_key_retired') {
          setPageState({ status: 'keyRetired', text: GRAPH_KEY_RETIRED_TEXT });
          return;
        }
        if (neighRes.failure.kind === 'access') {
          setPageState({
            status: 'refused',
            text: GRAPH_SEED_REFUSED_TEXT,
            ...(neighRes.failure.auditRef ? { auditRef: neighRes.failure.auditRef } : {}),
          });
          return;
        }
        setPageState({
          status: 'unavailable',
          text: GRAPH_EXTEND_FAILED_TEXT,
          retry: neighRes.failure.retry,
        });
        return;
      }

      const applied = applyNeighbourhoodToGraph(null, null, neighRes.data, 'focus');
      let nextState = applied.state;

      const { handles, handleToId } = dedupeHandlesForEdges(applied.batchNodes, nextState.nodes);
      if (handles.length >= 2) {
        const edgesRes = await loadGraphEdges({ handles, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (edgesRes.ok) {
          nextState = applyEdgesToGraph(nextState, edgesRes.data, handleToId);
        } else if (edgesRes.code === 'not_available_yet') {
          setGraph(null);
          setPageState({ status: 'notYet' });
          return;
        } else if (isMixedDescriptorRefusal(edgesRes.code)) {
          // N8: descriptor version rotated mid-read; reload once from the healed seed handle.
          if (nextState.seedHandle !== effectiveSeedHandle) {
            triggerSeedReload(nextState.seedHandle);
            return;
          }
        } else {
          setExtendError(GRAPH_EXTEND_FAILED_TEXT);
        }
      }

      setGraph(nextState);
      setSelectedNodeId(nextState.seedId);
      setPageState({ status: 'ready' });
      requestLayout(nextState);
    })().catch(() => undefined);

    return () => {
      controller.abort();
    };
  }, [sourceId, effectiveSeedHandle, reloadVersion, requestLayout, triggerSeedReload]);

  // Expand / More neighbours on a specific node (1 neighbourhood + 1 edges call, <= 25 handles).
  const handleExpandNode = useCallback(
    async (node: GraphNode) => {
      const current = graphRef.current;
      if (!current || busyAction || pairwiseRunning) return;
      const action = nodeExpandAction(current, node);
      if (action.kind === 'none' || action.disabled) return;

      activeOpAbortRef.current?.abort();
      const controller = new AbortController();
      activeOpAbortRef.current = controller;
      setBusyAction(`expand:${node.id}`);
      setExtendError(null);

      try {
        const neighRes = await loadGraphNeighbourhood({
          handle: node.handle,
          depth: 1,
          ...(action.kind === 'more' && node.after ? { after: node.after } : {}),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        if (!neighRes.ok) {
          if (neighRes.code === 'not_available_yet') {
            setPageState({ status: 'notYet' });
            return;
          }
          setExtendError(GRAPH_EXTEND_FAILED_TEXT);
          return;
        }

        const latestGraph = graphRef.current;
        if (!latestGraph) return;
        const applied = applyNeighbourhoodToGraph(latestGraph, node.id, neighRes.data, 'expand');
        let nextState = applied.state;

        const { handles, handleToId } = dedupeHandlesForEdges(applied.batchNodes, nextState.nodes);
        if (handles.length >= 2) {
          const edgesRes = await loadGraphEdges({ handles, signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!edgesRes.ok) {
            if (isMixedDescriptorRefusal(edgesRes.code)) {
              triggerSeedReload(nextState.seedHandle);
              return;
            }
            setGraph(nextState);
            requestLayout(nextState);
            setExtendError(GRAPH_EXTEND_FAILED_TEXT);
            return;
          }
          nextState = applyEdgesToGraph(nextState, edgesRes.data, handleToId);
        }

        setGraph(nextState);
        requestLayout(nextState);
      } catch {
        if (!controller.signal.aborted) {
          setExtendError(GRAPH_EXTEND_FAILED_TEXT);
        }
      } finally {
        if (activeOpAbortRef.current === controller) {
          activeOpAbortRef.current = null;
          setBusyAction(null);
        }
      }
    },
    [busyAction, pairwiseRunning, requestLayout, triggerSeedReload],
  );

  // Depth 2 on request for the seed only (`depth: 2`, paged).
  const handleSeedDepth2 = useCallback(async () => {
    const current = graphRef.current;
    if (!current || busyAction || pairwiseRunning) return;
    if (current.nodes.size >= GRAPH_MAX_NODES) return;
    const seedNode = current.nodes.get(current.seedId);
    if (!seedNode) return;
    if (current.depth2Loaded && (!current.depth2Truncated || !current.depth2After)) return;

    activeOpAbortRef.current?.abort();
    const controller = new AbortController();
    activeOpAbortRef.current = controller;
    setBusyAction('depth2');
    setExtendError(null);

    try {
      const neighRes = await loadGraphNeighbourhood({
        handle: seedNode.handle,
        depth: 2,
        ...(current.depth2Loaded && current.depth2After ? { after: current.depth2After } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!neighRes.ok) {
        if (neighRes.code === 'not_available_yet') {
          setPageState({ status: 'notYet' });
          return;
        }
        setExtendError(GRAPH_EXTEND_FAILED_TEXT);
        return;
      }

      const latestGraph = graphRef.current;
      if (!latestGraph) return;
      const applied = applyNeighbourhoodToGraph(latestGraph, latestGraph.seedId, neighRes.data, 'depth2');
      let nextState = applied.state;

      const { handles, handleToId } = dedupeHandlesForEdges(applied.batchNodes, nextState.nodes);
      if (handles.length >= 2) {
        const edgesRes = await loadGraphEdges({ handles, signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!edgesRes.ok) {
          if (isMixedDescriptorRefusal(edgesRes.code)) {
            triggerSeedReload(nextState.seedHandle);
            return;
          }
          setGraph(nextState);
          requestLayout(nextState);
          setExtendError(GRAPH_EXTEND_FAILED_TEXT);
          return;
        }
        nextState = applyEdgesToGraph(nextState, edgesRes.data, handleToId);
      }

      setGraph(nextState);
      requestLayout(nextState);
    } catch {
      if (!controller.signal.aborted) {
        setExtendError(GRAPH_EXTEND_FAILED_TEXT);
      }
    } finally {
      if (activeOpAbortRef.current === controller) {
        activeOpAbortRef.current = null;
        setBusyAction(null);
      }
    }
  }, [busyAction, pairwiseRunning, requestLayout, triggerSeedReload]);

  // Collapse branch: removes target node's leaves linked to nothing else on screen.
  const handleCollapseNode = useCallback((nodeId: string) => {
    setExtendError(null);
    setGraph((current) => {
      if (!current) return current;
      const next = collapseGraphBranch(current, nodeId);
      setSelectedNodeId((sel) => (sel && next.nodes.has(sel) ? sel : next.seedId));
      return next;
    });
  }, []);

  // Re-centre: any node becomes the seed and resets the view (URL carries sealed handle only, never noteId).
  const handleRecentre = useCallback(
    (node: GraphNode) => {
      const targetSource = sourceId || graphRef.current?.sourceId || '';
      if (!targetSource) return;
      if (node.handle === urlHandle) {
        triggerSeedReload(node.handle);
        return;
      }
      if (embedded?.onRecentre) {
        embedded.onRecentre(node.handle, node.title);
        return;
      }
      navigate(knowledgeGraphPath(targetSource, node.handle), { state: originState(origin) });
    },
    [embedded, navigate, origin, sourceId, triggerSeedReload, urlHandle],
  );

  // Pairwise edges check ("Find links between all shown notes", §3.7 & E899 A2).
  const currentSignature = useMemo(() => (graph ? nodeSetSignature(graph.nodes) : ''), [graph]);
  const isInPairwiseCooldown = cooldownNow < pairwiseCooldownUntil;
  const pairwiseAlreadyRunForState = Boolean(currentSignature) && pairwiseCompletedSig === currentSignature;
  const pairwiseDisabled =
    !graph ||
    graph.nodes.size < 2 ||
    pairwiseRunning ||
    busyAction !== null ||
    pairwiseAlreadyRunForState ||
    isInPairwiseCooldown;

  const handleFindAllLinks = useCallback(async () => {
    const startGraph = graphRef.current;
    if (!startGraph || pairwiseDisabled) return;

    const targetSig = nodeSetSignature(startGraph.nodes);
    const batches = buildPairwiseEdgeBatches(startGraph.nodes);
    if (batches.length === 0) return;

    activeOpAbortRef.current?.abort();
    const controller = new AbortController();
    activeOpAbortRef.current = controller;

    setPairwiseRunning(true);
    setPairwiseProgress({ completed: 0, total: batches.length });
    setExtendError(null);
    const cooldownTarget = Date.now() + pairwiseCooldownMs;
    setPairwiseCooldownUntil(cooldownTarget);
    setCooldownNow(Date.now());

    let mixedDvDetected = false;
    let transientFailed = false;
    let doneCount = 0;

    try {
      await runBoundedConcurrency(batches, GRAPH_PAIRWISE_CONCURRENCY, async (batch) => {
        if (controller.signal.aborted) return false;
        const res = await loadGraphEdges({ handles: batch.handles, signal: controller.signal });
        if (controller.signal.aborted) return false;
        if (!res.ok) {
          if (isMixedDescriptorRefusal(res.code)) {
            mixedDvDetected = true;
          } else {
            transientFailed = true;
          }
          return false;
        }
        doneCount += 1;
        setGraph((curr) => (curr ? applyEdgesToGraph(curr, res.data, batch.handleToId) : curr));
        setPairwiseProgress({ completed: doneCount, total: batches.length });
        return true;
      });

      if (controller.signal.aborted) return;

      if (mixedDvDetected) {
        triggerSeedReload(graphRef.current?.seedHandle);
        return;
      }
      if (transientFailed) {
        setExtendError(GRAPH_EXTEND_FAILED_TEXT);
        return;
      }

      setPairwiseCompletedSig(targetSig);
    } catch {
      if (!controller.signal.aborted) {
        setExtendError(GRAPH_EXTEND_FAILED_TEXT);
      }
    } finally {
      if (activeOpAbortRef.current === controller) {
        activeOpAbortRef.current = null;
      }
      setPairwiseRunning(false);
    }
  }, [pairwiseCooldownMs, pairwiseDisabled, triggerSeedReload]);

  // SVG Pan & Zoom handlers (reusing Tasks Map's pointer + wheel + fit patterns).
  const zoomBy = useCallback((factor: number) => {
    setCamera((cam) => ({
      ...cam,
      scale: Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(cam.scale * factor * 1000) / 1000)),
    }));
  }, []);

  const fitGraphToView = useCallback(() => {
    const current = graphRef.current;
    if (!current || current.nodes.size === 0) {
      setCamera({ x: 0, y: 0, scale: 1 });
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const node of current.nodes.values()) {
      minX = Math.min(minX, node.x - 60);
      maxX = Math.max(maxX, node.x + 60);
      minY = Math.min(minY, node.y - 50);
      maxY = Math.max(maxY, node.y + 50);
    }
    const spanX = Math.max(160, maxX - minX);
    const spanY = Math.max(160, maxY - minY);
    const fitScale = Math.min(
      1.25,
      Math.max(ZOOM_MIN, Math.min((VIEWPORT_WIDTH - 80) / spanX, (VIEWPORT_HEIGHT - 80) / spanY)),
    );
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    setCamera({
      x: Math.round(-midX * fitScale),
      y: Math.round(-midY * fitScale),
      scale: Math.round(fitScale * 1000) / 1000,
    });
  }, []);

  const resetGraphView = useCallback(() => {
    setCamera({ x: 0, y: 0, scale: 1 });
  }, []);

  const handleNodePointerDown = useCallback(
    (event: React.PointerEvent<SVGGElement>, node: GraphNode) => {
      if (event.button !== undefined && event.button !== 0) return;
      event.stopPropagation();
      dragStartRef.current = null;
      const pointerId = event.pointerId ?? 1;
      nodeDragRef.current = {
        id: node.id,
        pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origX: node.x,
        origY: node.y,
        moved: false,
      };
      suppressClickIdRef.current = null;
      setSelectedNodeId(node.id);
      const svg = event.currentTarget.ownerSVGElement;
      if (svg && typeof svg.setPointerCapture === 'function') {
        try {
          svg.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic test events may not hold an active pointer id.
        }
      }
    },
    [],
  );

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      if (event.button !== 0) return;
      const target = event.target as Element | null;
      if (target?.closest('.knowledge-graph-node')) return;
      dragStartRef.current = {
        pointerId: event.pointerId,
        clientX: event.clientX,
        clientY: event.clientY,
        camX: camera.x,
        camY: camera.y,
      };
      setIsDragging(true);
      if (typeof event.currentTarget.setPointerCapture === 'function') {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic test events may not hold an active pointer id.
        }
      }
    },
    [camera.x, camera.y],
  );

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      const nodeDrag = nodeDragRef.current;
      const pointerId = event.pointerId ?? 1;
      if (nodeDrag && nodeDrag.pointerId === pointerId) {
        const dx = event.clientX - nodeDrag.startX;
        const dy = event.clientY - nodeDrag.startY;
        if (!nodeDrag.moved && Math.hypot(dx, dy) > 3) {
          nodeDrag.moved = true;
          suppressClickIdRef.current = nodeDrag.id;
          const draggedId = nodeDrag.id;
          setTimeout(() => { if (suppressClickIdRef.current === draggedId) suppressClickIdRef.current = null; }, 0);
        }
        if (nodeDrag.moved) {
          const worldDx = dx / Math.max(ZOOM_MIN, camera.scale);
          const worldDy = dy / Math.max(ZOOM_MIN, camera.scale);
          const nextX = Math.round((nodeDrag.origX + worldDx) * 100) / 100;
          const nextY = Math.round((nodeDrag.origY + worldDy) * 100) / 100;
          setGraph((prev) => {
            if (!prev) return prev;
            const currentNode = prev.nodes.get(nodeDrag.id);
            if (!currentNode) return prev;
            const nextNodes = new Map(prev.nodes);
            nextNodes.set(nodeDrag.id, { ...currentNode, x: nextX, y: nextY, pinned: true });
            return { ...prev, nodes: nextNodes };
          });
        }
        return;
      }

      const drag = dragStartRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.clientX;
      const dy = event.clientY - drag.clientY;
      setCamera((cam) => ({ ...cam, x: drag.camX + dx, y: drag.camY + dy }));
    },
    [camera.scale],
  );

  const handlePointerEnd = useCallback((event: React.PointerEvent<SVGSVGElement>) => {
    const pointerId = event.pointerId ?? 1;
    const nodeDrag = nodeDragRef.current;
    if (nodeDrag && nodeDrag.pointerId === pointerId) {
      if (!nodeDrag.moved) {
        suppressClickIdRef.current = null;
      }
      nodeDragRef.current = null;
      return;
    }
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragStartRef.current = null;
    setIsDragging(false);
  }, []);

  useEffect(() => {
    if (pageState.status !== 'ready' || viewMode !== 'canvas' || workerFailed) return undefined;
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
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
      );
      setCamera((cam) =>
        zoomCameraAtCursor(
          cam,
          factor,
          cursorX,
          cursorY,
          VIEWPORT_WIDTH,
          VIEWPORT_HEIGHT,
          ZOOM_MIN,
          ZOOM_MAX,
        ),
      );
    };
    stageEl.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', onNativeWheel);
    };
  }, [pageState.status, viewMode, workerFailed]);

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
        fitGraphToView();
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
    [fitGraphToView, zoomBy],
  );

  const sourceLabel = source?.name ?? (sourceId || 'Knowledge');
  const shownNodes = useMemo(() => (graph ? [...graph.nodes.values()] : []), [graph]);
  const shownEdges = useMemo(() => (graph ? [...graph.edges.values()] : []), [graph]);
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const matchingNodeIds = useMemo(() => {
    if (!normalizedSearch) return null;
    const matched = new Set<string>();
    for (const node of shownNodes) {
      const refText = node.references
        .map((r) => `${formatGraphReferenceSummary(r)} ${referenceProvenanceText(r)}`)
        .join(' ')
        .toLowerCase();
      if (
        node.title.toLowerCase().includes(normalizedSearch) ||
        node.category.toLowerCase().includes(normalizedSearch) ||
        node.contentKind.toLowerCase().includes(normalizedSearch) ||
        refText.includes(normalizedSearch)
      ) {
        matched.add(node.id);
      }
    }
    return matched;
  }, [normalizedSearch, shownNodes]);
  const listVisibleNodes = useMemo(
    () => (matchingNodeIds ? shownNodes.filter((n) => matchingNodeIds.has(n.id)) : shownNodes),
    [matchingNodeIds, shownNodes],
  );
  const seedNode = graph ? graph.nodes.get(graph.seedId) : undefined;
  const selectedNode = graph && selectedNodeId ? graph.nodes.get(selectedNodeId) ?? seedNode : seedNode;
  const selectedRelations = useMemo(
    () => (graph && selectedNode ? describeNodeRelations(graph, selectedNode.id) : []),
    [graph, selectedNode],
  );
  const selectedCollapsible = useMemo(
    () => (graph && selectedNode ? collapsibleLeafIds(graph, selectedNode.id) : []),
    [graph, selectedNode],
  );

  const isAtCap = Boolean(graph && (graph.nodes.size >= GRAPH_MAX_NODES || graph.capReached));
  const hasZeroReadableNeighbours = Boolean(graph && graph.nodes.size === 1 && shownEdges.length === 0);

  const canShowDepth2 = Boolean(
    graph &&
      (!graph.depth2Loaded || (graph.depth2Truncated && Boolean(graph.depth2After))),
  );
  const depth2Disabled = !graph || graph.nodes.size >= GRAPH_MAX_NODES || busyAction !== null || pairwiseRunning;

  if (!embedded && sourceId && !urlHandle) {
    if (!sourceResolved) {
      return (
        <div className="knowledge-graph-page">
          <p className="knowledge-graph-state" role="status">
            <Loader2 size={16} className="axm-spin" aria-hidden="true" /> Loading graph overview…
          </p>
        </div>
      );
    }
    if (source && sourceSupportsGraphTab(source)) {
      return <Navigate replace to={`/knowledge?${new URLSearchParams({ tab: 'graph', source: source.id }).toString()}`} />;
    }
  }

  return (
    <div className={embedded ? 'knowledge-graph-page knowledge-graph-embedded' : 'knowledge-graph-page'}>
      {!embedded && (
        <p className="knowledge-graph-back">
          <Link to={backTarget}>
            <ArrowLeft size={16} aria-hidden="true" /> Back to Knowledge
          </Link>
        </p>
      )}

      {pageState.status === 'loading' && (
        <p className="knowledge-graph-state" role="status">
          <Loader2 size={16} className="axm-spin" aria-hidden="true" /> Loading local graph…
        </p>
      )}

      {pageState.status === 'notYet' && (
        <section className="knowledge-graph-refused" role="status" aria-label="Graph not available yet">
          <h1>Knowledge graph</h1>
          <p className="knowledge-graph-state knowledge-graph-pending">{GRAPH_NOT_AVAILABLE_YET_TEXT}</p>
        </section>
      )}

      {pageState.status === 'refused' && (
        <section className="knowledge-graph-refused" role="status" aria-label="Note unavailable">
          <h1>Note unavailable</h1>
          <p>{pageState.text}</p>
          {pageState.auditRef && <p className="knowledge-graph-inspector-meta">Audit reference: {pageState.auditRef}</p>}
        </section>
      )}

      {pageState.status === 'keyRetired' && (
        <section className="knowledge-graph-refused" role="status" aria-label="Note link expired">
          <h1>Note link expired</h1>
          <p>{pageState.text}</p>
        </section>
      )}

      {pageState.status === 'unavailable' && (
        <section className="knowledge-graph-refused" role="alert">
          <h1>Knowledge graph</h1>
          <p>{pageState.text}</p>
          {pageState.retry && (
            <Button variant="secondary" size="compact" onClick={() => triggerSeedReload()}>
              Retry
            </Button>
          )}
        </section>
      )}

      {pageState.status === 'ready' && graph && seedNode && (
        <>
          <header className="knowledge-graph-head">
            <p className="knowledge-graph-eyebrow">Knowledge graph · {sourceLabel}</p>
            <div className="knowledge-graph-title-row">
              <h1>{seedNode.title}</h1>
              <p className="knowledge-graph-counter" aria-live="polite">
                {shownNodes.length} {shownNodes.length === 1 ? 'note' : 'notes'} · {shownEdges.length}{' '}
                {shownEdges.length === 1 ? 'link' : 'links'} shown
              </p>
            </div>

            <div className="knowledge-graph-toolbar" role="toolbar" aria-label="Graph controls">
              <div className="knowledge-graph-toolbar-group">
                <SegmentedControl<GraphViewMode>
                  ariaLabel="Graph representation"
                  options={VIEW_MODE_OPTIONS}
                  value={viewMode}
                  onChange={(mode) => {
                    if (mode === 'canvas' && workerFailed) return;
                    setViewMode(mode);
                  }}
                />
                {canShowDepth2 && (
                  <Button
                    variant="secondary"
                    size="compact"
                    icon={<GitBranch size={16} aria-hidden="true" />}
                    disabled={depth2Disabled}
                    ariaDescribedBy={isAtCap ? capNoteId : undefined}
                    onClick={() => void handleSeedDepth2()}
                  >
                    {busyAction === 'depth2'
                      ? 'Loading…'
                      : graph.depth2Loaded
                        ? 'More depth 2'
                        : 'Depth 2'}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={pairwiseDisabled}
                  onClick={() => void handleFindAllLinks()}
                >
                  Find links between all shown notes
                </Button>
                <div className="knowledge-graph-search-wrap">
                  <Search size={16} className="knowledge-graph-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    className="knowledge-graph-search-input"
                    aria-label="Filter shown notes"
                    placeholder="Filter shown notes…"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                  {searchQuery.length > 0 && (
                    <button
                      type="button"
                      className="knowledge-graph-search-clear"
                      aria-label="Clear filter"
                      onClick={() => setSearchQuery('')}
                    >
                      <X size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {matchingNodeIds && (
                  <span className="knowledge-graph-search-count" role="status">
                    {matchingNodeIds.size} of {shownNodes.length} matching
                  </span>
                )}
              </div>
              {pairwiseRunning && pairwiseProgress && (
                <p className="knowledge-graph-progress" role="status">
                  Checking links ({pairwiseProgress.completed} of {pairwiseProgress.total})…
                </p>
              )}
            </div>

            <div className="knowledge-graph-notices">
              {workerFailed && (
                <p className="knowledge-graph-notice" role="status">
                  {GRAPH_WORKER_FALLBACK_TEXT}
                </p>
              )}
              {hasZeroReadableNeighbours && (
                <p className="knowledge-graph-notice" role="status">
                  {GRAPH_EMPTY_NEIGHBOURS_TEXT}
                </p>
              )}
              {graph.partial && (
                <p className="knowledge-graph-notice" role="status">
                  {GRAPH_PARTIAL_TEXT}
                </p>
              )}
              {extendError && (
                <p className="knowledge-graph-notice" role="alert">
                  {extendError}
                </p>
              )}
              {isAtCap && (
                <p id={capNoteId} className="knowledge-graph-notice" role="status">
                  {GRAPH_FULL_TEXT}
                </p>
              )}
            </div>
          </header>

          <div className="knowledge-graph-workspace">
            {viewMode === 'canvas' && !workerFailed ? (
              <section
                ref={stageRef}
                className="knowledge-graph-stage"
                aria-label="Graph canvas"
                onKeyDown={handleStageKeyDown}
              >
                <div className="knowledge-graph-canvas-controls">
                  <ul className="knowledge-graph-legend" aria-label="Node kinds by category and content kind">
                    <li className="knowledge-graph-legend-item">
                      <span className="knowledge-graph-swatch knowledge-graph-swatch-note" aria-hidden="true" />
                      <span>Note</span>
                    </li>
                    <li className="knowledge-graph-legend-item">
                      <span className="knowledge-graph-swatch knowledge-graph-swatch-moc" aria-hidden="true" />
                      <span>Map or hub</span>
                    </li>
                    <li className="knowledge-graph-legend-item">
                      <span className="knowledge-graph-swatch knowledge-graph-swatch-decision" aria-hidden="true" />
                      <span>Decision or architecture</span>
                    </li>
                    <li className="knowledge-graph-legend-item">
                      <span className="knowledge-graph-swatch knowledge-graph-swatch-document" aria-hidden="true" />
                      <span>Document (leaf)</span>
                    </li>
                  </ul>
                  <div className="knowledge-graph-zoom-group" role="group" aria-label="Canvas zoom controls">
                    <span className="knowledge-graph-zoom-readout" aria-live="polite">
                      {Math.round(camera.scale * 100)}%
                    </span>
                    <IconButton
                      icon={<ZoomIn size={16} aria-hidden="true" />}
                      ariaLabel="Zoom in"
                      onClick={() => zoomBy(ZOOM_STEP)}
                    />
                    <IconButton
                      icon={<ZoomOut size={16} aria-hidden="true" />}
                      ariaLabel="Zoom out"
                      onClick={() => zoomBy(1 / ZOOM_STEP)}
                    />
                    <IconButton
                      icon={camera.scale !== 1 ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
                      ariaLabel="Fit graph in view"
                      onClick={fitGraphToView}
                    />
                    <IconButton
                      icon={<RotateCcw size={16} aria-hidden="true" />}
                      ariaLabel="Reset graph view"
                      onClick={resetGraphView}
                    />
                  </div>
                </div>

                <svg
                  ref={svgRef}
                  className={
                    isDragging
                      ? 'knowledge-graph-svg knowledge-graph-svg-dragging'
                      : 'knowledge-graph-svg'
                  }
                  viewBox={`0 0 ${VIEWPORT_WIDTH} ${VIEWPORT_HEIGHT}`}
                  aria-label={`Local graph centred on ${unescapeGraphDisplayTitle(seedNode.title)}`}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerEnd}
                  onPointerCancel={handlePointerEnd}
                >
                  <defs>
                    <marker
                      id="knowledge-graph-arrow"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" className="knowledge-graph-arrow" />
                    </marker>
                    <marker
                      id="knowledge-graph-arrow-active"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 10 5 L 0 9 z" className="knowledge-graph-arrow-active" />
                    </marker>
                  </defs>

                  <g
                    className="knowledge-graph-plane"
                    transform={`translate(${VIEWPORT_WIDTH / 2 + camera.x}, ${VIEWPORT_HEIGHT / 2 + camera.y}) scale(${camera.scale})`}
                  >
                    {shownEdges.map((edge) => {
                      const from = graph.nodes.get(edge.fromId);
                      const to = graph.nodes.get(edge.toId);
                      if (!from || !to) return null;
                      const dx = to.x - from.x;
                      const dy = to.y - from.y;
                      const dist = Math.hypot(dx, dy) || 1;
                      const rFrom = radiusForKind(from.visualKind) + 2;
                      const rTo = radiusForKind(to.visualKind) + 5;
                      const x1 = dist > rFrom + rTo ? from.x + (dx / dist) * rFrom : from.x;
                      const y1 = dist > rFrom + rTo ? from.y + (dy / dist) * rFrom : from.y;
                      const x2 = dist > rFrom + rTo ? to.x - (dx / dist) * rTo : to.x;
                      const y2 = dist > rFrom + rTo ? to.y - (dy / dist) * rTo : to.y;
                      const isActive =
                        selectedNode?.id === edge.fromId || selectedNode?.id === edge.toId;
                      const isEdgeDimmed =
                        matchingNodeIds !== null &&
                        !matchingNodeIds.has(edge.fromId) &&
                        !matchingNodeIds.has(edge.toId);
                      return (
                        <line
                          key={edge.key}
                          className={[
                            'knowledge-graph-edge',
                            isActive ? 'knowledge-graph-edge-active' : '',
                            isEdgeDimmed ? 'knowledge-graph-edge-dimmed' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          x1={x1}
                          y1={y1}
                          x2={x2}
                          y2={y2}
                          markerEnd={
                            isActive
                              ? 'url(#knowledge-graph-arrow-active)'
                              : 'url(#knowledge-graph-arrow)'
                          }
                        >
                          <title>{`${from.title} links to ${to.title}`}</title>
                        </line>
                      );
                    })}

                    {shownNodes
                      .filter((node) => node.references.length > 0 && (selectedNode?.id === node.id || node.id === graph.seedId))
                      .flatMap((node) =>
                        node.references.slice(0, 6).map((ref, idx, arr) => {
                          const angle = (-Math.PI / 2) + (idx / Math.max(1, arr.length)) * Math.PI * 1.4 - Math.PI * 0.2;
                          const dist = radiusForKind(node.visualKind) + 46;
                          const rx = Math.round((node.x + Math.cos(angle) * dist) * 100) / 100;
                          const ry = Math.round((node.y + Math.sin(angle) * dist) * 100) / 100;
                          const pillText = truncateGraphLabel(
                            ref.kind === 'task' && ref.subtaskCount !== undefined
                              ? `${ref.title ?? 'Task'} (${ref.completedSubtaskCount ?? 0}/${ref.subtaskCount})`
                              : formatGraphReferenceSummary(ref),
                            22,
                          );
                          return (
                            <g key={`ref:${node.id}:${ref.kind}:${ref.id}:${ref.revision}`}>
                              <line
                                className="knowledge-graph-ref-edge"
                                x1={node.x}
                                y1={node.y}
                                x2={rx}
                                y2={ry}
                              />
                              <g className="knowledge-graph-ref-node" transform={`translate(${rx}, ${ry})`}>
                                <title>{`${formatGraphReferenceSummary(ref)} (${referenceProvenanceText(ref)})`}</title>
                                <rect
                                  className="knowledge-graph-ref-pill"
                                  x={-52}
                                  y={-10}
                                  width={104}
                                  height={20}
                                  rx={10}
                                />
                                <text className="knowledge-graph-ref-label" y={4}>
                                  {pillText}
                                </text>
                              </g>
                            </g>
                          );
                        }),
                      )}

                    {shownNodes.map((node) => {
                      const isSelected = selectedNode?.id === node.id;
                      const isSeed = node.id === graph.seedId;
                      const isMatch = matchingNodeIds !== null && matchingNodeIds.has(node.id);
                      const isDimmed = matchingNodeIds !== null && !isMatch;
                      const r = radiusForKind(node.visualKind);
                      return (
                        <g
                          key={node.id}
                          className={[
                            'knowledge-graph-node',
                            isSelected ? 'knowledge-graph-node-selected' : '',
                            isMatch ? 'knowledge-graph-node-match' : '',
                            isDimmed ? 'knowledge-graph-node-dimmed' : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                          transform={`translate(${node.x}, ${node.y})`}
                          role="button"
                          tabIndex={0}
                          aria-label={`${node.title} (${graphNodeVisualLabel(node.visualKind)})`}
                          aria-pressed={isSelected}
                          onPointerDown={(e) => handleNodePointerDown(e, node)}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (suppressClickIdRef.current === node.id) {
                              suppressClickIdRef.current = null;
                              return;
                            }
                            setSelectedNodeId(node.id);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              e.stopPropagation();
                              setSelectedNodeId(node.id);
                            }
                          }}
                        >
                          <title>{node.title}</title>
                          <circle className="knowledge-graph-focus-halo" r={r + 6} />
                          {isSeed && <circle className="knowledge-graph-seed-ring" r={r + 3} />}
                          {node.visualKind === 'document' ? (
                            <rect
                              className={shapeClassForKind(node.visualKind)}
                              x={-r}
                              y={-r}
                              width={r * 2}
                              height={r * 2}
                              rx={4}
                            />
                          ) : (
                            <circle className={shapeClassForKind(node.visualKind)} r={r} />
                          )}
                          <text className="knowledge-graph-node-label" y={r + 15}>
                            {truncateGraphLabel(node.title)}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                </svg>
              </section>
            ) : (
              <section className="knowledge-graph-list-view" aria-label="Accessible graph list view">
                {listVisibleNodes.length === 0 ? (
                  <p className="knowledge-graph-state">No notes match that filter.</p>
                ) : (
                <ol className="knowledge-graph-list">
                  {listVisibleNodes.map((node) => {
                    const relations = describeNodeRelations(graph, node.id);
                    const expandAct = nodeExpandAction(graph, node);
                    const leaves = collapsibleLeafIds(graph, node.id);
                    const isSeed = node.id === graph.seedId;
                    return (
                      <li key={node.id} className="knowledge-graph-list-card">
                        <div className="knowledge-graph-list-head">
                          <h2 className="knowledge-graph-list-title">{node.title}</h2>
                          <div className="knowledge-graph-list-badges">
                            {isSeed && <span className="knowledge-graph-badge">Seed</span>}
                            <span className="knowledge-graph-badge">{graphNodeVisualLabel(node.visualKind)}</span>
                            <span className="knowledge-graph-badge">{node.category}</span>
                            <span className="knowledge-graph-badge">{node.contentKind}</span>
                          </div>
                        </div>

                        {relations.length > 0 && (
                          <ul className="knowledge-graph-list-links" aria-label={`Links for ${node.title}`}>
                            {relations.map((rel) => (
                              <li key={rel.peer.id}>
                                <span>{rel.direction}: </span>
                                <span>{rel.peer.title}</span>
                              </li>
                            ))}
                          </ul>
                        )}

                        {node.references.length > 0 && (
                          <ul className="knowledge-graph-chips" aria-label={`Referenced tasks and reports for ${node.title}`}>
                            {node.references.map((ref) => {
                              const path = referencePath(ref);
                              const label = referenceProvenanceText(ref);
                              const hasEnriched = Boolean(ref.title || ref.status || ref.subtaskCount !== undefined);
                              const content = hasEnriched ? (
                                <>
                                  <span className="knowledge-graph-chip-title">{formatGraphReferenceSummary(ref)}</span>
                                  <span className="knowledge-graph-chip-meta">{label}</span>
                                </>
                              ) : (
                                label
                              );
                              return (
                                <li key={`${ref.kind}:${ref.id}:${ref.revision}`}>
                                  {path ? (
                                    <Link className="knowledge-graph-chip" to={path}>
                                      {content}
                                    </Link>
                                  ) : (
                                    <span className="knowledge-graph-chip">{content}</span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        <div className="knowledge-graph-list-actions">
                          <Button
                            variant="secondary"
                            size="compact"
                            icon={<Eye size={16} aria-hidden="true" />}
                            ariaLabel={`Quick peek: ${node.title}`}
                            onClick={() =>
                              setQuickPeekItem({
                                handle: node.handle,
                                title: node.title,
                                sourceLabel,
                                sourceId: sourceId || graph.sourceId,
                              })
                            }
                          >
                            Quick peek
                          </Button>
                          <Link
                            className="knowledge-graph-open-note"
                            to={knowledgeReadPath(sourceId || graph.sourceId, node.handle)}
                            state={noteLinkState}
                          >
                            <ExternalLink size={16} aria-hidden="true" />
                            <span>Open note</span>
                          </Link>
                          {expandAct.kind !== 'none' && (
                            <Button
                              variant="secondary"
                              size="compact"
                              disabled={expandAct.disabled || busyAction !== null || pairwiseRunning}
                              ariaLabel={`${expandAct.label}: ${node.title}`}
                              ariaDescribedBy={expandAct.reason === 'cap' ? capNoteId : undefined}
                              onClick={() => void handleExpandNode(node)}
                            >
                              {busyAction === `expand:${node.id}` ? 'Loading…' : expandAct.label}
                            </Button>
                          )}
                          {leaves.length > 0 && (
                            <Button
                              variant="secondary"
                              size="compact"
                              disabled={busyAction !== null || pairwiseRunning}
                              ariaLabel={`Collapse branch: ${node.title}`}
                              onClick={() => handleCollapseNode(node.id)}
                            >
                              Collapse branch
                            </Button>
                          )}
                          {!isSeed && (
                            <Button
                              variant="secondary"
                              size="compact"
                              icon={<Compass size={16} aria-hidden="true" />}
                              disabled={busyAction !== null || pairwiseRunning}
                              ariaLabel={`Re-centre on ${node.title}`}
                              onClick={() => handleRecentre(node)}
                            >
                              Re-centre
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
                )}
              </section>
            )}

            {selectedNode && (
              <aside className="knowledge-graph-inspector" aria-label="Selected note details">
                <h2>{selectedNode.title}</h2>
                <p className="knowledge-graph-inspector-meta">
                  {graphNodeVisualLabel(selectedNode.visualKind)} · {selectedNode.category} · {selectedNode.contentKind}
                </p>

                <div className="knowledge-graph-inspector-actions">
                  <button
                    type="button"
                    className="knowledge-graph-quick-peek"
                    onClick={() =>
                      setQuickPeekItem({
                        handle: selectedNode.handle,
                        title: selectedNode.title,
                        sourceLabel,
                        sourceId: sourceId || graph.sourceId,
                      })
                    }
                  >
                    <Eye size={16} aria-hidden="true" />
                    <span>Quick peek</span>
                  </button>
                  <Link
                    className="knowledge-graph-open-note"
                    to={knowledgeReadPath(sourceId || graph.sourceId, selectedNode.handle)}
                    state={noteLinkState}
                  >
                    <ExternalLink size={16} aria-hidden="true" />
                    <span>Open in reader</span>
                  </Link>

                  {(() => {
                    const act = nodeExpandAction(graph, selectedNode);
                    if (act.kind === 'none') return null;
                    return (
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={act.disabled || busyAction !== null || pairwiseRunning}
                        ariaDescribedBy={act.reason === 'cap' ? capNoteId : undefined}
                        onClick={() => void handleExpandNode(selectedNode)}
                      >
                        {busyAction === `expand:${selectedNode.id}` ? 'Loading…' : act.label}
                      </Button>
                    );
                  })()}

                  {selectedCollapsible.length > 0 && (
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={busyAction !== null || pairwiseRunning}
                      onClick={() => handleCollapseNode(selectedNode.id)}
                    >
                      Collapse branch
                    </Button>
                  )}

                  {selectedNode.id !== graph.seedId && (
                    <Button
                      variant="secondary"
                      size="compact"
                      icon={<Compass size={16} aria-hidden="true" />}
                      disabled={busyAction !== null || pairwiseRunning}
                      onClick={() => handleRecentre(selectedNode)}
                    >
                      Re-centre
                    </Button>
                  )}
                </div>

                {selectedNode.references.length > 0 && (
                  <>
                    <h3>Tasks and reports</h3>
                    <ul className="knowledge-graph-chips">
                      {selectedNode.references.map((ref) => {
                        const path = referencePath(ref);
                        const label = referenceProvenanceText(ref);
                        const hasEnriched = Boolean(ref.title || ref.status || ref.subtaskCount !== undefined);
                        const content = hasEnriched ? (
                          <>
                            <span className="knowledge-graph-chip-title">{formatGraphReferenceSummary(ref)}</span>
                            <span className="knowledge-graph-chip-meta">{label}</span>
                          </>
                        ) : (
                          label
                        );
                        return (
                          <li key={`${ref.kind}:${ref.id}:${ref.revision}`}>
                            {path ? (
                              <Link className="knowledge-graph-chip" to={path}>
                                {content}
                              </Link>
                            ) : (
                              <span className="knowledge-graph-chip">{content}</span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}

                {selectedRelations.length > 0 && (
                  <>
                    <h3>Shown links</h3>
                    <ul className="knowledge-graph-relations">
                      {selectedRelations.map((rel) => (
                        <li key={rel.peer.id} className="knowledge-graph-relation-item">
                          <span className="knowledge-graph-relation-dir">{rel.direction}</span>
                          <button
                            type="button"
                            className="knowledge-graph-relation-btn"
                            onClick={() => setSelectedNodeId(rel.peer.id)}
                          >
                            {rel.peer.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </aside>
            )}
          </div>
        </>
      )}

      {quickPeekItem && (
        <KnowledgeReader
          item={quickPeekItem}
          fullPageState={noteLinkState}
          onClose={() => setQuickPeekItem(null)}
        />
      )}
    </div>
  );
}

export default KnowledgeGraphPage;
