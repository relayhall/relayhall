import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Filter, Network, Route } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../components/Button';
import { RequestStatus } from '../components/RequestStatus';
import { IdentityPicker } from '../components/principals/IdentityPicker';
import { SearchableSelect } from '../components/ui/SearchableSelect';
import { SegmentedControl, type SegmentedOption } from '../components/ui/SegmentedControl';
import { useMyPrincipal, usePrincipals } from '../hooks/usePrincipals';
import { authenticatedFetch } from '../utils/auth';
import { AccessMapCanvas } from '../components/accessMap/AccessMapCanvas';
import { AccessMapNodePicker, type AccessMapNodePickerSelection } from '../components/accessMap/AccessMapNodePicker';
import { AccessMapSimulationApplyDialog } from '../components/accessMap/AccessMapSimulationApplyDialog';
import { branchColorGroupOf, kindMetaOf } from '../components/accessMap/accessMapKindMeta';
import { accessMapNodePageLink, canOpenIdentitiesSurface, type AccessMapViewerCapability } from '../components/accessMap/accessMapPageLinks';
import {
  ALL_EDGE_KINDS,
  ACCESS_MAP_BRANCH_PAGE_LIMIT,
  ACCESS_MAP_CATEGORY_FETCH_LIMIT,
  ACCESS_MAP_LARGE_CONFIRM_THRESHOLD,
  ACCESS_MAP_MAX_HOPS,
  ACCESS_MAP_SEARCH_MIN_CHARS,
  ACCESS_MAP_V2_STATE_NODE_CAP,
  MAP_FULL_BANNER,
  SIMULATION_ACTIVE_BANNER,
  applyBranchBatchToState,
  applyNeighboursResponse,
  applyPathToState,
  branchOwnerNodeId,
  buildAccessMapSearchParams,
  buildBranchNeighboursQuery,
  buildSimulationOverlayState,
  buildSimulationQueryParams,
  createEmptyAccessMapState,
  defaultViewMode,
  deriveFallbackBranches,
  describeAccessMapFailure,
  edgeSemanticDescription,
  foldBranch,
  foldBranchByKey,
  formatAsOfTime,
  formatLargeCategoryPrompt,
  hasConcreteSimulationSubject,
  inferEdgeSemantic,
  isLoopbackEligibleNodeKind,
  parseAccessMapSearchParams,
  principalIdOfSeed,
  seedNodeIdForPrincipal,
  simulationCategoryHeadline,
  type AccessMapBranchDTO,
  type AccessMapFailure,
  type AccessMapPathMode,
  type AccessMapPathOverlayState,
  type AccessMapPathResponse,
  type AccessMapRequirementsResponse,
  type AccessMapSimulationOverlayState,
  type AccessMapState,
  type AccessMapViewMode,
  type CategoriesApiResponse,
  type CategorySummaryDTO,
  type MapEdgeDTO,
  type MapEdgeKind,
  type AccessMapPersonCardDTO,
  type MapNodeDTO,
  type MapNodeKind,
  type NeighboursApiResponse,
  type SimulateItemsResponse,
  type SimulateSummaryResponse,
  type SimulationChangeKind,
  type SimulationRequestSpec,
} from '../components/accessMap/accessMapModel';
import './AdministrationPages.css';
import './AccessMapPage.css';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

const VIEW_MODE_OPTIONS: Array<SegmentedOption<AccessMapViewMode>> = [
  { value: 'canvas', label: 'Canvas' },
  { value: 'list', label: 'List view' },
];

const WHY_PRINCIPAL_KINDS: readonly MapNodeKind[] = ['account', 'connector', 'agent'];
const WHY_TARGET_KINDS: readonly MapNodeKind[] = [
  'project',
  'task',
  'skill',
  'report',
  'blueprint',
  'group',
  'tool',
  'knowledge-source',
  'personality',
  'service',
  'phase',
];
const WHY_TARGET_KINDS_PARAM = WHY_TARGET_KINDS.join(',');
const SIM_OBJECT_KINDS: readonly MapNodeKind[] = [
  'project',
  'task',
  'report',
  'skill',
  'blueprint',
  'personality',
];
const SIM_OBJECT_KINDS_PARAM = SIM_OBJECT_KINDS.join(',');
const SIM_RESOURCE_KINDS: readonly MapNodeKind[] = [
  'project',
  'task',
  'report',
  'skill',
  'blueprint',
  'personality',
  'service',
  'tool',
];
const SIM_RESOURCE_KINDS_PARAM = SIM_RESOURCE_KINDS.join(',');

interface WhyVerdictDTO {
  action: string;
  allowed: boolean;
  bases: string[];
  nominatedBy: Array<{
    source: string;
    edgeId: string;
    fromNodeId: string;
    toNodeId: string;
    label: string;
  }>;
}

interface WhyApiResponse {
  success: boolean;
  verdicts: WhyVerdictDTO[];
  boardWide: {
    readableByEveryAuthenticatedPrincipal: boolean;
    administratorRoles: string[];
    rootSentinel: string;
  };
  semantics: string;
}



function initialPreferredMode(): AccessMapViewMode {
  const reduced = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const width = typeof window !== 'undefined' ? window.innerWidth : 1280;
  return defaultViewMode(reduced, width);
}


function headerOf(res: { headers?: { get?: (name: string) => string | null } }, name: string): string | null {
  try {
    return res.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

function friendlyMapNodeLabel(
  nodeId: string,
  pathNodes: readonly MapNodeDTO[] | undefined,
  mapNodes: ReadonlyMap<string, { node: MapNodeDTO }>,
): string {
  const fromPath = pathNodes?.find((n) => n.id === nodeId)?.label;
  if (fromPath) return fromPath;
  const fromGraph = mapNodes.get(nodeId)?.node.label;
  if (fromGraph) return fromGraph;
  const colon = nodeId.indexOf(':');
  if (colon <= 0) return nodeId;
  const kind = nodeId.slice(0, colon);
  const raw = nodeId.slice(colon + 1);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return `${kind}:${raw.slice(0, 8)}`;
  }
  return nodeId;
}

export const AccessMapPage: React.FC = () => {
  const navigate = useNavigate();
  const { me, scopes, settingsSurfaces, loading, failed, reload } = useMyPrincipal();
  const [searchParams, setSearchParams] = useSearchParams();
  const parsedParams = useMemo(() => parseAccessMapSearchParams(searchParams.toString()), [searchParams]);

  const [viewMode, setViewMode] = useState<AccessMapViewMode>(() => parsedParams.view ?? initialPreferredMode());
  const [seedInput, setSeedInput] = useState<string>(() => parsedParams.centre ?? (me?.id ? `account:${me.id}` : ''));
  const [mapState, setMapState] = useState<AccessMapState>(() =>
    createEmptyAccessMapState(parsedParams.edges ?? ALL_EDGE_KINDS),
  );
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<AccessMapFailure | null>(null);

  // Directional branch state & in-session cache
  const [categories, setCategories] = useState<CategorySummaryDTO[]>([]);
  const [categoriesEvaluatedAt, setCategoriesEvaluatedAt] = useState<string | null>(null);
  const [branchesByNode, setBranchesByNode] = useState<Map<string, readonly AccessMapBranchDTO[]>>(() => new Map());
  const [openBranchKeys, setOpenBranchKeys] = useState<Set<string>>(() => new Set());
  const [branchNextCursor, setBranchNextCursor] = useState<Map<string, string | null>>(() => new Map());
  const [branchLoadedCount, setBranchLoadedCount] = useState<Map<string, number>>(() => new Map());
  const [branchLoading, setBranchLoading] = useState<Map<string, boolean>>(() => new Map());
  const [branchErrors, setBranchErrors] = useState<Map<string, string>>(() => new Map());
  const [pendingLargeBranchLoad, setPendingLargeBranchLoad] = useState<AccessMapBranchDTO | null>(null);
  const [showTracePanel, setShowTracePanel] = useState(false);
  const [showFiltersPanel, setShowFiltersPanel] = useState(false);

  const branchEdgesRef = useRef<Map<string, Set<string>>>(new Map());
  const branchAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const branchSessionCacheRef = useRef<Map<string, {
    seedNode: MapNodeDTO;
    nodes: MapNodeDTO[];
    edges: MapEdgeDTO[];
    nextCursor: string | null;
    etag: string | null;
    evaluatedAt: string | null;
  }>>(new Map());
  const categorySummaryCacheRef = useRef<Map<string, {
    node: MapNodeDTO | null;
    categories: CategorySummaryDTO[];
    branches: AccessMapBranchDTO[];
    hasServerBranches: boolean;
    evaluatedAt: string | null;
    etag: string | null;
  }>>(new Map());

  const viewerCapability = useMemo<AccessMapViewerCapability>(() => ({
    role: me?.role ?? null,
    scopes: scopes ?? null,
    surfaces: settingsSurfaces ?? null,
  }), [me?.role, scopes, settingsSurfaces]);

  // E1233 row 2: pick the seed by name. Principals come from the shared identity picker over the
  // directory this session may list; every other kind from GET /access-map/search, whose results
  // pass the map's own admission. Raw <kind>:<id> stays available as an advanced option.
  const { principals } = usePrincipals();
  const identityCandidates = useMemo(
    () => principals.filter((p) => seedNodeIdForPrincipal(p) !== null),
    [principals],
  );
  const [seedSearch, setSeedSearch] = useState('');
  const [seedResults, setSeedResults] = useState<MapNodeDTO[] | null>(null);
  const [seedSearchError, setSeedSearchError] = useState<string | null>(null);
  const [seedSearchOpen, setSeedSearchOpen] = useState(false);
  const [seedActiveIndex, setSeedActiveIndex] = useState(-1);
  const seedSearchContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (seedSearchContainerRef.current && !seedSearchContainerRef.current.contains(target)) {
        setSeedSearchOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, []);

  // Why panel state
  const [whyPrincipalChoice, setWhyPrincipalChoice] = useState<'focused' | 'cleared' | AccessMapNodePickerSelection>('focused');
  const [whyTargetNode, setWhyTargetNode] = useState<AccessMapNodePickerSelection | null>(null);
  const [whyTarget, setWhyTarget] = useState('');
  const [whyResult, setWhyResult] = useState<WhyApiResponse | null>(null);
  const [whyError, setWhyError] = useState<string | null>(null);
  const [pathOverlayState, setPathOverlayState] = useState<AccessMapPathOverlayState | null>(null);
  const [reqPrincipalId, setReqPrincipalId] = useState<string>('');
  const [reqAction, setReqAction] = useState<string>('read');
  const [reqState, setReqState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    targetNodeId: string | null;
    data: AccessMapRequirementsResponse | null;
    error: string | null;
  }>({ status: 'idle', targetNodeId: null, data: null, error: null });
  const [connectFromNode, setConnectFromNode] = useState<{ id: string; label: string } | null>(null);
  const [connectToNode, setConnectToNode] = useState<{ id: string; label: string } | null>(null);
  const [connectMode, setConnectMode] = useState<AccessMapPathMode>('access');
  const [pickedNodeLabels, setPickedNodeLabels] = useState<Record<string, string>>({});

  // AM2-8 Simulation canvas state (Part II §B.2: all 5 change kinds, S1/S1b/S2/S3)
  const [simKind, setSimKind] = useState<SimulationChangeKind>('membership');
  const [simGroupId, setSimGroupId] = useState('');
  const [simTier, setSimTier] = useState<'use' | 'edit'>('use');
  const [simCandidate, setSimCandidate] = useState('');
  const [simObjectType, setSimObjectType] = useState('project');
  const [simObjectId, setSimObjectId] = useState('');
  const [simPhaseId, setSimPhaseId] = useState('');
  const [simRole, setSimRole] = useState<'user' | 'manager' | 'admin'>('user');
  const [simGranteeType, setSimGranteeType] = useState<'principal' | 'group'>('group');
  const [simResourceType, setSimResourceType] = useState('project');
  const [simResourceId, setSimResourceId] = useState('');
  const [simVerb, setSimVerb] = useState<'read' | 'write' | 'use' | 'invoke' | 'admin'>('read');
  const [simArea, setSimArea] = useState('tasks');
  const [simSubjectType, setSimSubjectType] = useState<'account' | 'group'>('account');
  const [simSubjectId, setSimSubjectId] = useState('');
  const [simOverlay, setSimOverlay] = useState<AccessMapSimulationOverlayState | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  const [simAppliedNotice, setSimAppliedNotice] = useState<string | null>(null);
  const [simApplyOpen, setSimApplyOpen] = useState(false);
  const [openSimCategoryMenu, setOpenSimCategoryMenu] = useState<string | null>(null);
  const [pendingLargeSimLoad, setPendingLargeSimLoad] = useState<{ type: string; label: string; count: number } | null>(null);
  const [personCardState, setPersonCardState] = useState<{
    nodeId: string | null;
    status: 'idle' | 'loading' | 'ready' | 'unavailable';
    card: AccessMapPersonCardDTO | null;
  }>({ nodeId: null, status: 'idle', card: null });

  const isRootLoginSession = !loading && !failed && Boolean(scopes?.includes('root'));

  useEffect(() => {
    if (!seedInput && me?.id) {
      setSeedInput(`account:${me.id}`);
    }
  }, [me?.id, seedInput]);

  const searchStrRef = useRef(searchParams.toString());
  searchStrRef.current = searchParams.toString();
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;

  const syncUrl = useCallback(
    (nextState: AccessMapState, nextView: AccessMapViewMode) => {
      const open = [...nextState.nodes.values()]
        .filter((e) => e.expanded && e.node.id !== nextState.centreId)
        .map((e) => e.node.id);
      const nextSp = buildAccessMapSearchParams({
        centre: nextState.centreId,
        open,
        focus: nextState.focusId,
        edges: nextState.activeEdges,
        view: nextView,
      });
      if (nextSp.toString() !== searchStrRef.current) {
        setSearchParamsRef.current(nextSp, { replace: true });
      }
    },
    [],
  );

  const resetAllBranches = useCallback(() => {
    for (const ctrl of branchAbortsRef.current.values()) {
      ctrl.abort();
    }
    branchAbortsRef.current.clear();
    branchEdgesRef.current.clear();
    branchSessionCacheRef.current.clear();
    setOpenBranchKeys(new Set());
    setBranchNextCursor(new Map());
    setBranchLoadedCount(new Map());
    setBranchLoading(new Map());
    setBranchErrors(new Map());
    setPendingLargeBranchLoad(null);
  }, []);

  const fetchCategories = useCallback(async (
    nodeId: string,
    isRootSeed = true,
  ): Promise<{
    ok: boolean;
    fatalError: boolean;
    node: MapNodeDTO | null;
    hasServerBranches: boolean;
    branches: AccessMapBranchDTO[];
  }> => {
    const cachedSummary = categorySummaryCacheRef.current.get(nodeId);
    if (!isRootSeed && cachedSummary) {
      setBranchesByNode((prev) => {
        const next = new Map(prev);
        next.set(nodeId, cachedSummary.branches);
        return next;
      });
      return {
        ok: true,
        fatalError: false,
        node: cachedSummary.node,
        hasServerBranches: cachedSummary.hasServerBranches,
        branches: cachedSummary.branches,
      };
    }

    const headers: Record<string, string> = {};
    if (cachedSummary?.etag) {
      headers['If-None-Match'] = cachedSummary.etag;
    }
    try {
      const res = await authenticatedFetch(
        `${API}/access-map/categories?${new URLSearchParams({ node: nodeId }).toString()}`,
        Object.keys(headers).length > 0 ? { headers } : undefined,
      );
      if (res.status === 304 && cachedSummary) {
        if (isRootSeed) {
          setCategories(cachedSummary.categories);
          setCategoriesEvaluatedAt(cachedSummary.evaluatedAt);
        }
        setBranchesByNode((prev) => new Map(prev).set(nodeId, cachedSummary.branches));
        return {
          ok: true,
          fatalError: false,
          node: cachedSummary.node,
          hasServerBranches: cachedSummary.hasServerBranches,
          branches: cachedSummary.branches,
        };
      }
      const data = (await res.json().catch(() => null)) as
        (CategoriesApiResponse & { error?: string; message?: string; code?: string }) | null;
      if (!res.ok || !data?.success) {
        if (res.status === undefined || data?.message === 'Unexpected URL') {
          if (isRootSeed) {
            setCategories([]);
            setCategoriesEvaluatedAt(null);
          }
          return { ok: false, fatalError: false, node: null, hasServerBranches: false, branches: [] };
        }
        if (isRootSeed) {
          setErrorMsg(describeAccessMapFailure(res.status, data, 'Could not load map categories'));
        }
        return { ok: false, fatalError: res.status !== 404, node: null, hasServerBranches: false, branches: [] };
      }
      const nextCats = Array.isArray(data.categories) ? data.categories : [];
      const hasServerBranches = Array.isArray(data.branches);
      const nextBranches = hasServerBranches
        ? data.branches!
        : deriveFallbackBranches(nodeId, nextCats);
      const nextEval = typeof data.evaluatedAt === 'string' ? data.evaluatedAt : null;
      const nextEtag = headerOf(res, 'ETag');
      const resolvedNode = data.node ?? null;
      categorySummaryCacheRef.current.set(nodeId, {
        node: resolvedNode,
        categories: nextCats,
        branches: nextBranches,
        hasServerBranches,
        evaluatedAt: nextEval,
        etag: nextEtag,
      });
      if (isRootSeed) {
        setCategories(nextCats);
        setCategoriesEvaluatedAt(nextEval);
      }
      if (hasServerBranches || nextBranches.length > 0) {
        setBranchesByNode((prev) => new Map(prev).set(nodeId, nextBranches));
      }
      return {
        ok: true,
        fatalError: false,
        node: resolvedNode,
        hasServerBranches,
        branches: nextBranches,
      };
    } catch {
      return { ok: false, fatalError: false, node: null, hasServerBranches: false, branches: [] };
    }
  }, []);

  const lazyLoadNodeCategories = useCallback((nodeIds: readonly string[]) => {
    for (const id of nodeIds) {
      if (!categorySummaryCacheRef.current.has(id)) {
        void fetchCategories(id, false);
      }
    }
  }, [fetchCategories]);

  const fetchNeighbours = useCallback(
    async (nodeId: string, cursor?: string | null, reset = false): Promise<boolean> => {
      setBusy(true);
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({ node: nodeId, limit: '24', activeOnly: 'true' });
        if (mapState.activeEdges.size > 0 && mapState.activeEdges.size < ALL_EDGE_KINDS.length) {
          qs.set('edges', [...mapState.activeEdges].join(','));
        }
        if (cursor) qs.set('cursor', cursor);
        const res = await authenticatedFetch(`${API}/access-map/neighbours?${qs.toString()}`);
        const data = (await res.json().catch(() => null)) as
          (NeighboursApiResponse & { error?: string; message?: string; code?: string }) | null;
        if (!res.ok || !data?.success) {
          setErrorMsg(describeAccessMapFailure(res.status, data, 'Could not load map neighbours'));
          return false;
        }
        setMapState((prev) => {
          const base = reset ? createEmptyAccessMapState(prev.activeEdges) : prev;
          return applyNeighboursResponse(base, data, Boolean(cursor));
        });
        lazyLoadNodeCategories(data.nodes.map((n) => n.id));
        return true;
      } catch {
        setErrorMsg({ kind: 'request', message: 'Failed to reach the Access Map service' });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [lazyLoadNodeCategories, mapState.activeEdges],
  );

  const fetchBranchBatch = useCallback(async (
    branch: AccessMapBranchDTO,
    mode: 'first' | 'more' | 'all',
  ) => {
    const ownerId = branchOwnerNodeId(branch.key);
    if (!ownerId) return;

    if (mode === 'first') {
      const cached = branchSessionCacheRef.current.get(branch.key);
      if (cached) {
        const newIds: string[] = [];
        setMapState((prev) => {
          const res = applyBranchBatchToState(
            prev,
            branchEdgesRef.current,
            branch,
            cached.seedNode,
            cached.nodes,
            cached.edges,
            false,
          );
          branchEdgesRef.current = res.branchEdges;
          newIds.push(...res.newlyRevealedIds);
          return res.state;
        });
        setOpenBranchKeys((prev) => new Set(prev).add(branch.key));
        setBranchNextCursor((prev) => new Map(prev).set(branch.key, cached.nextCursor));
        setBranchLoadedCount((prev) => new Map(prev).set(branch.key, cached.nodes.length));
        setBranchErrors((prev) => {
          if (!prev.has(branch.key)) return prev;
          const next = new Map(prev);
          next.delete(branch.key);
          return next;
        });
        lazyLoadNodeCategories(newIds);
        return;
      }
    }

    const prevCtrl = branchAbortsRef.current.get(branch.key);
    if (prevCtrl) prevCtrl.abort();
    const controller = new AbortController();
    branchAbortsRef.current.set(branch.key, controller);

    setPendingLargeBranchLoad(null);
    setBranchLoading((prev) => new Map(prev).set(branch.key, true));
    setBranchErrors((prev) => {
      if (!prev.has(branch.key)) return prev;
      const next = new Map(prev);
      next.delete(branch.key);
      return next;
    });
    // Mark open immediately so clicking "-" during loading aborts and folds cleanly.
    setOpenBranchKeys((prev) => new Set(prev).add(branch.key));

    try {
      const startCursor = mode === 'more' || mode === 'all'
        ? (branchNextCursor.get(branch.key) ?? null)
        : null;

      const appendMode = mode === 'more' || (mode === 'all' && startCursor !== null);

      let cursor: string | null = startCursor;
      let seedNode: MapNodeDTO | null = mapState.nodes.get(ownerId)?.node ?? null;
      const batchNodes = new Map<string, MapNodeDTO>();
      const batchEdges = new Map<string, MapEdgeDTO>();
      let finalCursor: string | null = null;
      let latestEtag: string | null = null;
      let latestEval: string | null = null;
      const maxPages = mode === 'all' ? 50 : 1;

      for (let page = 0; page < maxPages; page++) {
        if (controller.signal.aborted) return;
        const limit = mode === 'all' ? ACCESS_MAP_BRANCH_PAGE_LIMIT * 10 : ACCESS_MAP_BRANCH_PAGE_LIMIT;
        const qs = buildBranchNeighboursQuery(ownerId, branch, limit, cursor);
        const res = await authenticatedFetch(`${API}/access-map/neighbours?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const data = (await res.json().catch(() => null)) as
          (NeighboursApiResponse & { error?: string; message?: string; code?: string }) | null;
        if (!res.ok || !data?.success) {
          if (controller.signal.aborted) return;
          const failure = describeAccessMapFailure(res.status, data, 'Could not load branch');
          setBranchErrors((prev) => new Map(prev).set(branch.key, failure.message));
          if (mode === 'first') {
            setOpenBranchKeys((prev) => {
              const next = new Set(prev);
              next.delete(branch.key);
              return next;
            });
          }
          return;
        }
        seedNode = data.node ?? seedNode;
        for (const n of data.nodes) batchNodes.set(n.id, n);
        for (const e of data.edges) batchEdges.set(e.id, e);
        latestEtag = headerOf(res, 'ETag') ?? latestEtag;
        latestEval = typeof data.evaluatedAt === 'string' ? data.evaluatedAt : latestEval;
        finalCursor = data.nextCursor ?? null;
        if (!finalCursor || mode !== 'all') break;
        if (batchNodes.size >= ACCESS_MAP_V2_STATE_NODE_CAP) break;
        cursor = finalCursor;
      }

      if (controller.signal.aborted || !seedNode) return;

      const resolvedNodes = [...batchNodes.values()];
      const resolvedEdges = [...batchEdges.values()];
      const newlyAdded: string[] = [];
      let loadedTotal = resolvedNodes.length;

      setMapState((prev) => {
        const applied = applyBranchBatchToState(
          prev,
          branchEdgesRef.current,
          branch,
          seedNode!,
          resolvedNodes,
          resolvedEdges,
          appendMode,
        );
        branchEdgesRef.current = applied.branchEdges;
        loadedTotal = applied.loadedCount;
        newlyAdded.push(...applied.newlyRevealedIds);
        return applied.state;
      });
      setOpenBranchKeys((prev) => new Set(prev).add(branch.key));
      setBranchNextCursor((prev) => new Map(prev).set(branch.key, finalCursor));
      setBranchLoadedCount((prev) => new Map(prev).set(branch.key, loadedTotal));

      if (!appendMode) {
        branchSessionCacheRef.current.set(branch.key, {
          seedNode,
          nodes: resolvedNodes,
          edges: resolvedEdges,
          nextCursor: finalCursor,
          etag: latestEtag,
          evaluatedAt: latestEval,
        });
      } else {
        const prevCache = branchSessionCacheRef.current.get(branch.key);
        if (prevCache) {
          const mergedNodes = new Map(prevCache.nodes.map((n) => [n.id, n]));
          for (const n of resolvedNodes) mergedNodes.set(n.id, n);
          const mergedEdges = new Map(prevCache.edges.map((e) => [e.id, e]));
          for (const e of resolvedEdges) mergedEdges.set(e.id, e);
          branchSessionCacheRef.current.set(branch.key, {
            seedNode,
            nodes: [...mergedNodes.values()],
            edges: [...mergedEdges.values()],
            nextCursor: finalCursor,
            etag: latestEtag ?? prevCache.etag,
            evaluatedAt: latestEval ?? prevCache.evaluatedAt,
          });
        }
      }

      lazyLoadNodeCategories(newlyAdded.length > 0 ? newlyAdded : resolvedNodes.map((n) => n.id));
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      setBranchErrors((prev) => new Map(prev).set(branch.key, 'Failed to reach the Access Map service'));
      if (mode === 'first') {
        setOpenBranchKeys((prev) => {
          const next = new Set(prev);
          next.delete(branch.key);
          return next;
        });
      }
    } finally {
      if (branchAbortsRef.current.get(branch.key) === controller) {
        branchAbortsRef.current.delete(branch.key);
        setBranchLoading((prev) => {
          const next = new Map(prev);
          next.delete(branch.key);
          return next;
        });
      }
    }
  }, [branchNextCursor, lazyLoadNodeCategories, mapState.nodes]);

  const handleToggleBranch = useCallback((branch: AccessMapBranchDTO) => {
    const isCurrentlyOpen = openBranchKeys.has(branch.key);
    const isCurrentlyLoading = branchLoading.get(branch.key) === true;
    if (isCurrentlyOpen || isCurrentlyLoading) {
      const ctrl = branchAbortsRef.current.get(branch.key);
      if (ctrl) {
        ctrl.abort();
        branchAbortsRef.current.delete(branch.key);
      }
      setBranchLoading((prev) => {
        if (!prev.has(branch.key)) return prev;
        const next = new Map(prev);
        next.delete(branch.key);
        return next;
      });
      setBranchErrors((prev) => {
        if (!prev.has(branch.key)) return prev;
        const next = new Map(prev);
        next.delete(branch.key);
        return next;
      });
      let survivingNodeIds: ReadonlySet<string> | null = null;
      setMapState((prev) => {
        const folded = foldBranchByKey(prev, branchEdgesRef.current, branch.key);
        branchEdgesRef.current = folded.branchEdges;
        survivingNodeIds = new Set(folded.state.nodes.keys());
        return folded.state;
      });
      setOpenBranchKeys((prev) => {
        const next = new Set(prev);
        next.delete(branch.key);
        if (survivingNodeIds) {
          for (const key of next) {
            if (!survivingNodeIds.has(branchOwnerNodeId(key))) {
              next.delete(key);
              branchEdgesRef.current.delete(key);
            }
          }
        }
        return next;
      });
      return;
    }

    void fetchBranchBatch(branch, 'first');
  }, [branchLoading, fetchBranchBatch, openBranchKeys]);

  const handleLoadMoreBranch = useCallback((branch: AccessMapBranchDTO) => {
    void fetchBranchBatch(branch, 'more');
  }, [fetchBranchBatch]);

  const handleLoadAllBranch = useCallback((branch: AccessMapBranchDTO) => {
    const loaded = branchLoadedCount.get(branch.key) ?? 0;
    const remaining = Math.max(0, branch.count - loaded);
    if (remaining > ACCESS_MAP_LARGE_CONFIRM_THRESHOLD || branch.truncatedCount) {
      setPendingLargeBranchLoad(branch);
      return;
    }
    void fetchBranchBatch(branch, 'all');
  }, [branchLoadedCount, fetchBranchBatch]);

  const handleFoldAll = useCallback(() => {
    for (const ctrl of branchAbortsRef.current.values()) {
      ctrl.abort();
    }
    branchAbortsRef.current.clear();
    branchEdgesRef.current.clear();
    setOpenBranchKeys(new Set());
    setBranchNextCursor(new Map());
    setBranchLoadedCount(new Map());
    setBranchLoading(new Map());
    setBranchErrors(new Map());
    setPendingLargeBranchLoad(null);
    setMapState((prev) => {
      if (!prev.centreId) return prev;
      const centreEntry = prev.nodes.get(prev.centreId);
      const next = createEmptyAccessMapState(prev.activeEdges);
      next.centreId = prev.centreId;
      next.focusId = prev.centreId;
      if (centreEntry) {
        next.nodes.set(prev.centreId, {
          ...centreEntry,
          hop: 0,
          expanded: true,
          nextCursor: null,
        });
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!mapState.centreId) return;
    syncUrl(mapState, viewMode);
  }, [mapState, syncUrl, viewMode]);

  // Auto-load ?node=... / ?centre=... (or viewer's own Account) plus ?open=... and ?focus=...
  const bootLoadedRef = useRef<string | null>(null);
  useEffect(() => {
    if (loading || failed) return;
    const initialSeed = parsedParams.centre ?? (me?.id ? `account:${me.id}` : null);
    if (!initialSeed) return;
    if (bootLoadedRef.current === initialSeed) return;
    bootLoadedRef.current = initialSeed;
    setSeedInput(initialSeed);
    const openToHydrate = parsedParams.open.filter((id) => id !== initialSeed);
    const focusToHydrate = parsedParams.focus;
    void (async () => {
      resetAllBranches();
      const catRes = await fetchCategories(initialSeed, true);
      if (catRes.hasServerBranches && catRes.node) {
        setMapState((prev) => {
          const next = createEmptyAccessMapState(prev.activeEdges);
          next.centreId = initialSeed;
          next.focusId = initialSeed;
          next.nodes.set(initialSeed, {
            node: catRes.node!,
            hop: 0,
            parents: new Set(),
            x: 0,
            y: 0,
            expanded: true,
            nextCursor: null,
            labelOnlySubjects: [],
          });
          return next;
        });
        for (const openId of openToHydrate) {
          await fetchNeighbours(openId, null, false);
        }
      } else if (!catRes.fatalError) {
        const ok = await fetchNeighbours(initialSeed, null, true);
        if (!ok) return;
        for (const openId of openToHydrate) {
          await fetchNeighbours(openId, null, false);
        }
      }
      if (focusToHydrate) {
        setMapState((prev) => (prev.nodes.has(focusToHydrate) ? { ...prev, focusId: focusToHydrate } : prev));
      }
    })();
  }, [failed, fetchCategories, fetchNeighbours, loading, me?.id, parsedParams.centre, parsedParams.focus, parsedParams.open, resetAllBranches]);

  useEffect(() => {
    const q = seedSearch.trim();
    if (q.length < ACCESS_MAP_SEARCH_MIN_CHARS) {
      setSeedResults(null);
      setSeedSearchError(null);
      setSeedSearchOpen(false);
      setSeedActiveIndex(-1);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await authenticatedFetch(`${API}/access-map/search?${new URLSearchParams({ q }).toString()}`);
          const data = (await res.json().catch(() => null)) as
            { success?: boolean; nodes?: MapNodeDTO[]; message?: string; error?: string; code?: string } | null;
          if (cancelled) return;
          if (!res.ok || !data?.success) {
            setSeedResults(null);
            setSeedSearchError(describeAccessMapFailure(res.status, data, 'Search failed').message);
            setSeedSearchOpen(true);
            setSeedActiveIndex(-1);
            return;
          }
          const nextNodes = Array.isArray(data.nodes) ? data.nodes : [];
          setSeedSearchError(null);
          setSeedResults(nextNodes);
          setSeedSearchOpen(true);
          setSeedActiveIndex(nextNodes.length > 0 ? 0 : -1);
        } catch {
          if (!cancelled) {
            setSeedSearchError('Failed to reach the Access Map service');
            setSeedSearchOpen(true);
            setSeedActiveIndex(-1);
          }
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [seedSearch]);

  const openSeed = useCallback(async (nodeId: string) => {
    setSeedInput(nodeId);
    setWhyResult(null);
    setWhyError(null);
    setPathOverlayState(null);
    setSimOverlay(null);
    setCategories([]);
    setCategoriesEvaluatedAt(null);
    resetAllBranches();
    const catRes = await fetchCategories(nodeId, true);
    if (catRes.hasServerBranches && catRes.node) {
      setMapState((prev) => {
        const next = createEmptyAccessMapState(prev.activeEdges);
        next.centreId = nodeId;
        next.focusId = nodeId;
        next.nodes.set(nodeId, {
          node: catRes.node!,
          hop: 0,
          parents: new Set(),
          x: 0,
          y: 0,
          expanded: true,
          nextCursor: null,
          labelOnlySubjects: [],
        });
        return next;
      });
      return;
    }
    if (!catRes.fatalError) {
      await fetchNeighbours(nodeId, null, true);
    }
  }, [fetchCategories, fetchNeighbours, resetAllBranches]);

  const handleIdentityPick = (principalId: string) => {
    const principal = identityCandidates.find((p) => p.id === principalId);
    const nodeId = principal ? seedNodeIdForPrincipal(principal) : null;
    if (nodeId) void openSeed(nodeId);
  };

  const handleSearchPick = (nodeId: string) => {
    setSeedSearch('');
    setSeedResults(null);
    setSeedSearchOpen(false);
    setSeedActiveIndex(-1);
    void openSeed(nodeId);
  };

  const handleSeedSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = seedInput.trim();
    if (!trimmed) return;
    void openSeed(trimmed);
  };

  const handleToggleEdgeFilter = (kind: MapEdgeKind) => {
    setMapState((prev) => {
      const nextEdges = new Set(prev.activeEdges);
      if (nextEdges.has(kind)) {
        if (nextEdges.size > 1) nextEdges.delete(kind);
      } else {
        nextEdges.add(kind);
      }
      return { ...prev, activeEdges: nextEdges };
    });
  };

  const handleViewChange = (next: AccessMapViewMode) => {
    setViewMode(next);
  };

  const handleFold = (nodeId: string) => {
    setMapState((prev) => foldBranch(prev, nodeId));
  };

  useEffect(() => {
    setWhyPrincipalChoice('focused');
  }, [mapState.focusId]);

  const handleFocus = (nodeId: string) => {
    setWhyResult(null);
    setWhyError(null);
    setSimError(null);
    setMapState((prev) => ({ ...prev, focusId: nodeId }));
  };

  const handleExpandGroupMembers = (groupNodeId: string) => {
    const nodeBranches = branchesByNode.get(groupNodeId) ?? [];
    const memberBranch = nodeBranches.find((b) => b.edgeKind === 'member-of' && b.direction === 'in')
      ?? nodeBranches.find((b) => b.edgeKind === 'member-of');
    if (memberBranch) {
      if (!openBranchKeys.has(memberBranch.key)) {
        void fetchBranchBatch(memberBranch, 'first');
      } else if (branchNextCursor.get(memberBranch.key)) {
        void fetchBranchBatch(memberBranch, 'more');
      }
      return;
    }
    void fetchNeighbours(groupNodeId);
  };

  const runWhy = async (principalId: string, objectId: string) => {
    setWhyError(null);
    try {
      const qs = new URLSearchParams({ principal: principalId, object: objectId });
      const res = await authenticatedFetch(`${API}/access-map/why?${qs.toString()}`);
      const data = (await res.json().catch(() => null)) as
        (WhyApiResponse & { message?: string; error?: string; code?: string }) | null;
      if (!res.ok || !data?.success) {
        setWhyError(describeAccessMapFailure(res.status, data, 'Could not evaluate why').message);
        setWhyResult(null);
        return;
      }
      setWhyResult(data);
    } catch {
      setWhyError('Why request failed');
    }
  };

  const rememberNodeLabel = useCallback((node: { id: string; label: string }) => {
    setPickedNodeLabels((prev) => (prev[node.id] === node.label ? prev : { ...prev, [node.id]: node.label }));
  }, []);

  const resolveSelectedNode = useCallback((nodeId: string | null | undefined): AccessMapNodePickerSelection | null => {
    if (!nodeId) return null;
    if (pickedNodeLabels[nodeId]) return { id: nodeId, label: pickedNodeLabels[nodeId] };
    const onMap = mapState.nodes.get(nodeId)?.node;
    if (onMap) return { id: onMap.id, label: onMap.label };
    const rawId = nodeId.includes(':') ? nodeId.split(':').slice(1).join(':') : nodeId;
    const matchedPrincipal = identityCandidates.find((p) => seedNodeIdForPrincipal(p) === nodeId || p.id === rawId);
    if (matchedPrincipal) return { id: nodeId, label: matchedPrincipal.displayName || matchedPrincipal.handle };
    return { id: nodeId, label: rawId };
  }, [identityCandidates, mapState.nodes, pickedNodeLabels]);

  const resolvePrincipalNode = useCallback((rawId: string | null | undefined): AccessMapNodePickerSelection | null => {
    const trimmed = (rawId ?? '').trim();
    if (!trimmed) return null;
    for (const prefix of WHY_PRINCIPAL_KINDS) {
      const candidateNodeId = `${prefix}:${trimmed}`;
      if (pickedNodeLabels[candidateNodeId]) {
        return { id: candidateNodeId, label: pickedNodeLabels[candidateNodeId] };
      }
      const onMap = mapState.nodes.get(candidateNodeId)?.node;
      if (onMap) return { id: onMap.id, label: onMap.label };
    }
    const matchedPrincipal = identityCandidates.find((p) => p.id === trimmed);
    if (matchedPrincipal) {
      const seedId = seedNodeIdForPrincipal(matchedPrincipal) ?? `account:${trimmed}`;
      return { id: seedId, label: matchedPrincipal.displayName || matchedPrincipal.handle };
    }
    return { id: `account:${trimmed}`, label: trimmed };
  }, [identityCandidates, mapState.nodes, pickedNodeLabels]);

  const runPathSearch = useCallback(async (
    fromNodeId: string,
    toNodeId: string,
    mode: AccessMapPathMode,
    origin: 'connect' | 'loopback',
  ) => {
    setErrorMsg(null);
    setBusy(true);
    try {
      const qs = new URLSearchParams({ from: fromNodeId, to: toNodeId, mode, limit: '3' });
      const res = await authenticatedFetch(`${API}/access-map/path?${qs.toString()}`);
      const data = (await res.json().catch(() => null)) as
        (AccessMapPathResponse & { error?: string; code?: string }) | null;
      if (!res.ok || !data?.success) {
        setErrorMsg(describeAccessMapFailure(res.status, data, 'Could not connect elements'));
        setPathOverlayState(null);
        return;
      }
      const paths = Array.isArray(data.paths) ? data.paths : [];
      if (paths.length === 0) {
        setPathOverlayState({
          origin,
          fromNodeId,
          toNodeId,
          mode,
          paths: [],
          activeIndex: 0,
          emptyMessage: data.message
            ? (mode === 'access' && !data.message.toLowerCase().includes('qualifying access path')
              ? `No qualifying access path — ${data.message}`
              : data.message)
            : (mode === 'access' ? 'No qualifying access path' : 'No connection you can see'),
        });
        return;
      }
      setMapState((prev) => applyPathToState(prev, paths[0]));
      setPathOverlayState({
        origin,
        fromNodeId,
        toNodeId,
        mode,
        paths,
        activeIndex: 0,
        emptyMessage: null,
      });
    } catch {
      setErrorMsg({ kind: 'request', message: 'Path search request failed' });
      setPathOverlayState(null);
    } finally {
      setBusy(false);
    }
  }, []);

  const runRequirements = useCallback(async (
    objectNodeId: string,
    principalOverride?: string,
    actionOverride?: string,
  ) => {
    const selectedPrincipal = (principalOverride ?? reqPrincipalId)
      || (mapState.centreId && (mapState.centreId.startsWith('account:') || mapState.centreId.startsWith('connector:') || mapState.centreId.startsWith('agent:'))
        ? mapState.centreId
        : (me?.id ? `account:${me.id}` : ''));
    if (!selectedPrincipal) return;
    const defaultAct = (objectNodeId.startsWith('tool:') || objectNodeId.startsWith('tool-area:')) ? 'use' : 'read';
    const act = actionOverride ?? reqAction ?? defaultAct;
    setReqState({ status: 'loading', targetNodeId: objectNodeId, data: null, error: null });
    try {
      const qs = new URLSearchParams({
        principal: selectedPrincipal,
        object: objectNodeId,
        action: act,
      });
      const res = await authenticatedFetch(`${API}/access-map/requirements?${qs.toString()}`);
      const payload = await res.json().catch(() => ({})) as AccessMapRequirementsResponse & { error?: string; message?: string };
      if (!res.ok) {
        setReqState({
          status: 'error',
          targetNodeId: objectNodeId,
          data: null,
          error: payload.message || payload.error || 'Could not compute access requirements',
        });
        return;
      }
      setReqState({ status: 'ready', targetNodeId: objectNodeId, data: payload, error: null });
    } catch {
      setReqState({
        status: 'error',
        targetNodeId: objectNodeId,
        data: null,
        error: 'Could not reach access requirements endpoint',
      });
    }
  }, [reqPrincipalId, reqAction, mapState.centreId, me]);

  const runLoopback = useCallback(async (objectNodeId: string) => {
    if (!me?.id) return;
    const selfId = seedNodeIdForPrincipal(me) ?? `account:${me.id}`;
    await runPathSearch(selfId, objectNodeId, 'access', 'loopback');
  }, [me, runPathSearch]);

  const selectPathIndex = useCallback((idx: number) => {
    setPathOverlayState((prev) => {
      if (!prev || idx < 0 || idx >= prev.paths.length) return prev;
      setMapState((mPrev) => applyPathToState(mPrev, prev.paths[idx]));
      return { ...prev, activeIndex: idx };
    });
  }, []);

  const buildCurrentSimulationSpec = (): SimulationRequestSpec => {
    const focusedGroupId = focusedNode?.kind === 'group' ? focusedNode.id.replace('group:', '') : '';
    const effectiveGroupId = simGroupId.trim() || focusedGroupId;
    if (simKind === 'membership') {
      return {
        changeKind: 'membership',
        groupId: effectiveGroupId,
        tier: simTier,
        candidateId: simCandidate.trim() || undefined,
      };
    }
    if (simKind === 'objectRole') {
      return {
        changeKind: 'objectRole',
        objectType: simObjectType,
        objectId: simObjectId.trim(),
        role: simRole,
        subjectType: simSubjectType,
        subjectId: simSubjectId.trim() || undefined,
        candidateId: simCandidate.trim() || undefined,
      };
    }
    if (simKind === 'phaseRole') {
      return {
        changeKind: 'phaseRole',
        phaseId: simPhaseId.trim(),
        role: simRole,
        subjectType: simSubjectType,
        subjectId: simSubjectId.trim() || undefined,
        candidateId: simCandidate.trim() || undefined,
      };
    }
    if (simKind === 'grant') {
      return {
        changeKind: 'grant',
        granteeType: simGranteeType,
        groupId: simGranteeType === 'group' ? effectiveGroupId : undefined,
        granteeId: simGranteeType === 'group' ? effectiveGroupId : (simCandidate.trim() || undefined),
        resourceType: simResourceType,
        resourceId: simResourceId.trim() || null,
        verb: simVerb,
        candidateId: simCandidate.trim() || undefined,
      };
    }
    return {
      changeKind: 'toolAudience',
      area: simArea.trim() || 'tasks',
      subjectType: simSubjectType,
      subjectId: simSubjectId.trim() || undefined,
      candidateId: simCandidate.trim() || undefined,
    };
  };

  const runSimulation = async (specOverride?: SimulationRequestSpec) => {
    const spec = specOverride ?? buildCurrentSimulationSpec();
    setSimError(null);
    setSimAppliedNotice(null);
    setOpenSimCategoryMenu(null);
    setBusy(true);
    try {
      const qs = buildSimulationQueryParams(spec);
      const res = await authenticatedFetch(`${API}/access-map/simulate/summary?${qs.toString()}`);
      const data = (await res.json().catch(() => null)) as
        (SimulateSummaryResponse & { message?: string; error?: string; code?: string }) | null;
      if (!res.ok || !data?.success) {
        setSimOverlay(null);
        setSimError(describeAccessMapFailure(res.status, data, 'Simulation refused or failed').message);
        return;
      }
      setSimOverlay(buildSimulationOverlayState(spec, data, mapState.nodes));
    } catch {
      setSimOverlay(null);
      setSimError('Simulation request failed');
    } finally {
      setBusy(false);
    }
  };

  const loadSimulationItems = async (
    categoryType: string,
    choice: 10 | 100 | 'all',
    cursorOverride?: string | null,
    bypassConfirm = false,
  ) => {
    if (!simOverlay || simOverlay.summary.numbersOnly) return;
    const cat = simOverlay.gainedCategories.find((c) => c.type === categoryType);
    if (!cat) return;
    if (choice === 'all' && !cursorOverride && !bypassConfirm && cat.count > ACCESS_MAP_LARGE_CONFIRM_THRESHOLD) {
      setOpenSimCategoryMenu(null);
      setPendingLargeSimLoad({ type: cat.type, label: cat.label, count: cat.count });
      return;
    }
    setOpenSimCategoryMenu(null);
    setPendingLargeSimLoad(null);
    setSimError(null);
    setSimOverlay((prev) => (prev
      ? {
          ...prev,
          gainedCategories: prev.gainedCategories.map((c) => (c.type === categoryType ? { ...c, loading: true } : c)),
        }
      : null));
    try {
      const pageLimit = choice === 10 ? 10 : ACCESS_MAP_CATEGORY_FETCH_LIMIT;
      let nextCursor: string | null = cursorOverride ?? null;
      const fetched: MapNodeDTO[] = cursorOverride ? [...cat.items] : [];
      const seen = new Set(fetched.map((item) => item.id));
      let hasMore: string | null = null;
      for (let page = 0; page < 50; page += 1) {
        const qs = buildSimulationQueryParams(simOverlay.spec, {
          type: categoryType,
          limit: pageLimit,
          cursor: nextCursor,
        });
        const res = await authenticatedFetch(`${API}/access-map/simulate/items?${qs.toString()}`);
        const data = (await res.json().catch(() => null)) as
          (SimulateItemsResponse & { message?: string; error?: string; code?: string }) | null;
        if (!res.ok || !data?.success) {
          setSimError(describeAccessMapFailure(res.status, data, 'Could not load simulated items').message);
          break;
        }
        for (const item of Array.isArray(data.items) ? data.items : []) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            fetched.push(item);
          }
        }
        hasMore = data.nextCursor ?? null;
        if (!hasMore || choice !== 'all') break;
        nextCursor = hasMore;
      }
      setSimOverlay((prev) => (prev
        ? {
            ...prev,
            gainedCategories: prev.gainedCategories.map((c) => (
              c.type === categoryType
                ? { ...c, items: fetched, nextCursor: hasMore, loading: false }
                : c
            )),
          }
        : null));
    } catch {
      setSimError('Failed to load simulated items');
      setSimOverlay((prev) => (prev
        ? {
            ...prev,
            gainedCategories: prev.gainedCategories.map((c) => (c.type === categoryType ? { ...c, loading: false } : c)),
          }
        : null));
    }
  };

  if (!loading && failed) {
    return (
      <RequestStatus
        loading={false}
        label="Checking authority…"
        error="Access map could not be loaded. Please try again."
        onRetry={reload}
      />
    );
  }

  const focusedEntry = mapState.focusId ? mapState.nodes.get(mapState.focusId) ?? null : null;
  const focusedNode = focusedEntry?.node ?? null;

  useEffect(() => {
    if (!focusedNode) return;
    const rawId = focusedNode.id.includes(':') ? focusedNode.id.slice(focusedNode.id.indexOf(':') + 1) : focusedNode.id;
    if (focusedNode.kind === 'group') {
      setSimGroupId(rawId);
      setSimKind((prev) => (prev === 'grant' ? 'grant' : 'membership'));
    } else if (focusedNode.kind === 'phase') {
      setSimPhaseId(rawId);
      setSimKind('phaseRole');
    } else if (['project', 'task', 'report', 'skill', 'blueprint', 'personality'].includes(focusedNode.kind)) {
      setSimObjectType(focusedNode.kind);
      setSimObjectId(rawId);
      if (['project', 'task', 'skill', 'service', 'tool'].includes(focusedNode.kind)) {
        setSimResourceType(focusedNode.kind);
        setSimResourceId(rawId);
      }
      setSimKind((prev) => (prev === 'grant' ? 'grant' : 'objectRole'));
    } else if (focusedNode.kind === 'tool-area') {
      setSimArea(rawId);
      setSimKind('toolAudience');
    } else if (focusedNode.kind === 'account') {
      setSimCandidate(rawId);
      setSimSubjectType('account');
      setSimSubjectId(rawId);
    }
  }, [focusedNode]);
  const focusedLink = focusedNode ? accessMapNodePageLink(focusedNode, viewerCapability) : null;
  const isPersonTile = Boolean(
    focusedNode && (focusedNode.kind === 'account' || focusedNode.kind === 'connector' || focusedNode.kind === 'agent'),
  );
  const canOpenIdentities = canOpenIdentitiesSurface(viewerCapability);
  const showReadOnlyPersonCard = isPersonTile && !canOpenIdentities;

  useEffect(() => {
    if (!showReadOnlyPersonCard || !focusedNode) {
      setPersonCardState({ nodeId: null, status: 'idle', card: null });
      return;
    }
    let cancelled = false;
    setPersonCardState({ nodeId: focusedNode.id, status: 'loading', card: null });
    void (async () => {
      try {
        const res = await authenticatedFetch(
          `${API}/access-map/person-card?${new URLSearchParams({ node: focusedNode.id }).toString()}`,
        );
        if (cancelled) return;
        if (!res.ok) {
          setPersonCardState({ nodeId: focusedNode.id, status: 'unavailable', card: null });
          return;
        }
        const data = await res.json();
        if (cancelled) return;
        if (data?.person) {
          setPersonCardState({ nodeId: focusedNode.id, status: 'ready', card: data.person as AccessMapPersonCardDTO });
        } else {
          setPersonCardState({ nodeId: focusedNode.id, status: 'unavailable', card: null });
        }
      } catch {
        if (!cancelled) {
          setPersonCardState({ nodeId: focusedNode.id, status: 'unavailable', card: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [focusedNode, showReadOnlyPersonCard]);
  const visibleEdges = [...mapState.edges.values()].filter((e) => mapState.activeEdges.has(e.kind));
  const sortedNodes = [...mapState.nodes.values()].sort((a, b) => a.hop - b.hop || a.node.label.localeCompare(b.node.label));
  const asOfText = formatAsOfTime(categoriesEvaluatedAt);
  const currentSeedId = mapState.centreId;

  return (
    <div className="admin-page access-map-page">
      <header className="admin-page-header">
        <Network size={24} aria-hidden="true" />
        <h1>Access map</h1>
      </header>
      <p className="admin-page-intro">
        Active-only, read-only map of principals, groups, grants, compartments, and object authority.
      </p>

      <div className="access-map-toolbar">
        <div className="access-map-toolbar-top">
          <div className="access-map-seed-form" role="group" aria-label="Centre node">
            <div className="access-map-field">
              <label id="access-map-seed-identity-label">Centre on</label>
              <IdentityPicker
                aria-labelledby="access-map-seed-identity-label"
                value={principalIdOfSeed(mapState.centreId)}
                candidates={identityCandidates}
                onChange={handleIdentityPick}
                disabled={busy}
              />
            </div>
            <div className="access-map-field access-map-seed-search-field" ref={seedSearchContainerRef}>
              <label htmlFor="access-map-seed-search">Find group, task or connector</label>
              <input
                id="access-map-seed-search"
                type="search"
                role="combobox"
                aria-expanded={seedSearchOpen && Boolean(seedSearchError || seedResults)}
                aria-controls="access-map-seed-search-results"
                aria-activedescendant={
                  seedSearchOpen && seedActiveIndex >= 0 && seedResults?.[seedActiveIndex]
                    ? `access-map-seed-opt-${seedActiveIndex}`
                    : undefined
                }
                value={seedSearch}
                onChange={(e) => setSeedSearch(e.target.value)}
                onFocus={() => {
                  if (seedSearchError || seedResults) setSeedSearchOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setSeedSearchOpen(false);
                    setSeedActiveIndex(-1);
                    return;
                  }
                  if (!seedResults || seedResults.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSeedSearchOpen(true);
                    setSeedActiveIndex((prev) => (prev + 1) % seedResults.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSeedSearchOpen(true);
                    setSeedActiveIndex((prev) => (prev <= 0 ? seedResults.length - 1 : prev - 1));
                  } else if (e.key === 'Enter' && seedSearchOpen && seedActiveIndex >= 0 && seedResults[seedActiveIndex]) {
                    e.preventDefault();
                    handleSearchPick(seedResults[seedActiveIndex].id);
                  }
                }}
                placeholder="Search by name"
                autoComplete="off"
              />
              {seedSearchOpen && (seedSearchError || seedResults) && (
                <div
                  id="access-map-seed-search-results"
                  className="access-map-seed-results"
                  aria-live="polite"
                >
                  {seedSearchError && <p className="access-map-search-status" role="alert">{seedSearchError}</p>}
                  {seedResults && seedResults.length === 0 && (
                    <p className="access-map-search-status">No readable nodes match.</p>
                  )}
                  {seedResults && seedResults.length > 0 && (
                    <ul role="listbox" aria-label="Matching nodes">
                      {seedResults.map((node, idx) => {
                        const meta = kindMetaOf(node.kind);
                        const colorGroup = branchColorGroupOf(node.kind);
                        const isActive = idx === seedActiveIndex;
                        return (
                          <li key={node.id} role="presentation">
                            <button
                              id={`access-map-seed-opt-${idx}`}
                              type="button"
                              role="option"
                              aria-selected={isActive}
                              className={`access-map-search-option${isActive ? ' access-map-search-option--active' : ''}`}
                              onMouseEnter={() => setSeedActiveIndex(idx)}
                              onClick={() => handleSearchPick(node.id)}
                            >
                              <span
                                className="access-map-search-badge"
                                data-kind-family={meta.tone}
                                data-color-group={colorGroup}
                              >
                                {meta.label}
                              </span>
                              <span className="access-map-search-title">{node.label}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="access-map-toolbar-actions">
            {asOfText && <span className="access-map-as-of">{asOfText}</span>}
            <Button
              type="button"
              variant={showTracePanel || pathOverlayState ? 'primary' : 'secondary'}
              size="compact"
              aria-expanded={showTracePanel}
              aria-controls="access-map-trace-panel"
              onClick={() => setShowTracePanel((v) => !v)}
            >
              <Route size={16} aria-hidden="true" />
              <span>Trace path</span>
            </Button>
            <Button
              type="button"
              variant={showFiltersPanel ? 'primary' : 'secondary'}
              size="compact"
              aria-expanded={showFiltersPanel}
              aria-controls="access-map-filters-panel"
              onClick={() => setShowFiltersPanel((v) => !v)}
            >
              <Filter size={16} aria-hidden="true" />
              <span>Filters</span>
            </Button>
            <SegmentedControl
              ariaLabel="View mode"
              options={VIEW_MODE_OPTIONS}
              value={viewMode}
              onChange={(next) => handleViewChange(next as AccessMapViewMode)}
            />
          </div>
        </div>

        {(showTracePanel || pathOverlayState) && (
          <section
            id="access-map-trace-panel"
            className="access-map-audit-bar"
            aria-label="Trace access path"
          >
            <div className="access-map-connect-header">
              <h2 className="access-map-connect-title">Trace path</h2>
              <p className="access-map-connect-hint">
                Verify an access or structural relation path between two visible elements.
              </p>
            </div>
            <div className="access-map-connect-fields">
              <AccessMapNodePicker
                id="access-map-connect-from"
                resultsId="access-map-connect-from-results"
                label="From"
                listboxLabel="From suggestions"
                placeholder="Search person, group, task or node…"
                selectedNode={connectFromNode}
                selectedTestId="connect-from-selected"
                onSelect={(node) => setConnectFromNode({ id: node.id, label: node.label })}
                onClear={() => setConnectFromNode(null)}
                identityCandidates={identityCandidates}
                mapNodes={mapState.nodes}
                apiBase={API}
                fetcher={(url) => authenticatedFetch(url)}
                quickBtn={me?.id ? {
                  text: 'You',
                  onPick: () => {
                    const selfId = seedNodeIdForPrincipal(me) ?? `account:${me.id}`;
                    const label = me.displayName || me.handle || 'You';
                    setConnectFromNode({ id: selfId, label });
                  },
                } : null}
              />
              <AccessMapNodePicker
                id="access-map-connect-to"
                resultsId="access-map-connect-to-results"
                label="To"
                listboxLabel="To suggestions"
                placeholder="Search target person, group, skill or task…"
                selectedNode={connectToNode}
                selectedTestId="connect-to-selected"
                onSelect={(node) => setConnectToNode({ id: node.id, label: node.label })}
                onClear={() => setConnectToNode(null)}
                identityCandidates={identityCandidates}
                mapNodes={mapState.nodes}
                apiBase={API}
                fetcher={(url) => authenticatedFetch(url)}
                quickBtn={focusedNode ? {
                  text: 'Focused',
                  onPick: () => setConnectToNode({ id: focusedNode.id, label: focusedNode.label }),
                } : null}
              />
              <div className="access-map-field access-map-connect-mode">
                <div className="access-map-connect-label-row">
                  <label htmlFor="access-map-connect-mode">Mode</label>
                </div>
                <select
                  id="access-map-connect-mode"
                  value={connectMode}
                  onChange={(e) => setConnectMode(e.target.value as AccessMapPathMode)}
                >
                  <option value="access">Access path</option>
                  <option value="relation">Any relation</option>
                </select>
              </div>
              <div className="access-map-connect-actions">
                <Button
                  type="button"
                  disabled={busy || !connectFromNode || !connectToNode}
                  onClick={() => {
                    if (connectFromNode && connectToNode) {
                      void runPathSearch(connectFromNode.id, connectToNode.id, connectMode, 'connect');
                    }
                  }}
                >
                  Show path
                </Button>
                {pathOverlayState && (
                  <Button type="button" variant="secondary" onClick={() => setPathOverlayState(null)}>
                    Clear path
                  </Button>
                )}
              </div>
            </div>
          </section>
        )}

        {showFiltersPanel && (
          <div id="access-map-filters-panel" className="access-map-filters-panel">
            <div className="access-map-edge-filters" role="group" aria-label="Edge filters">
              {ALL_EDGE_KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className="access-map-edge-chip"
                  aria-pressed={mapState.activeEdges.has(kind)}
                  onClick={() => handleToggleEdgeFilter(kind)}
                >
                  {kind}
                </button>
              ))}
            </div>
            <form className="access-map-seed-form access-map-seed-advanced-form" onSubmit={handleSeedSubmit}>
              <div className="access-map-field">
                <label htmlFor="access-map-seed">Open by kind and id (&lt;kind&gt;:&lt;id&gt;)</label>
                <input
                  id="access-map-seed"
                  type="text"
                  value={seedInput}
                  onChange={(e) => setSeedInput(e.target.value)}
                  placeholder="account:<uuid>, group:<uuid>, tool:<uuid>, tool-area:tasks"
                />
              </div>
              <Button type="submit" disabled={busy}>
                {busy ? 'Loading…' : 'Open node'}
              </Button>
            </form>
          </div>
        )}
      </div>

      {pendingLargeBranchLoad && (
        <div className="access-map-modal-backdrop" role="presentation">
          <div
            className="access-map-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="access-map-large-load-title"
          >
            <h2 id="access-map-large-load-title">Confirm large branch load</h2>
            <p>
              {formatLargeCategoryPrompt(
                Math.max(0, pendingLargeBranchLoad.count - (branchLoadedCount.get(pendingLargeBranchLoad.key) ?? 0)),
                pendingLargeBranchLoad.truncatedCount,
                pendingLargeBranchLoad.label,
              )}
            </p>
            <div className="access-map-modal-actions">
              <Button
                type="button"
                onClick={() => void fetchBranchBatch(pendingLargeBranchLoad, 'all')}
              >
                Load all
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  const b = pendingLargeBranchLoad;
                  setPendingLargeBranchLoad(null);
                  void fetchBranchBatch(b, branchNextCursor.get(b.key) ? 'more' : 'first');
                }}
              >
                Load {ACCESS_MAP_BRANCH_PAGE_LIMIT} instead
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setPendingLargeBranchLoad(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

      {simAppliedNotice && (
        <div className="access-map-banner" role="status" data-testid="access-map-sim-applied-notice">
          {simAppliedNotice}
        </div>
      )}

      {simOverlay && (
        <>
          <div className="access-map-sim-banner" role="status" data-testid="access-map-simulation-banner">
            <div className="access-map-sim-banner-body">
              <strong>{SIMULATION_ACTIVE_BANNER}</strong>
              <span>
                {simOverlay.candidateNode.label} → {simOverlay.targetNode.label} ({simOverlay.proposedLinkLabel})
              </span>
            </div>
            <div className="access-map-sim-banner-actions">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setSimOverlay(null);
                  setOpenSimCategoryMenu(null);
                  setPendingLargeSimLoad(null);
                }}
              >
                Clear simulation
              </Button>
            </div>
          </div>

          <section className="access-map-sim-summary-card" aria-label="Simulation summary" data-testid="access-map-simulation-summary">
            <div className="access-map-sim-summary-header">
              <div>
                <h2 className="access-map-sim-summary-title">Simulation summary</h2>
                <p className="access-map-sim-meta">
                  Actions evaluated: {simOverlay.summary.actions.length > 0 ? simOverlay.summary.actions.join(', ') : 'none'}
                  {simOverlay.summary.numbersOnly ? ' · Numbers only (login session required for item lists)' : ''}
                </p>
              </div>
              <div className="access-map-sim-banner-actions">
                <span className="access-map-sim-mode-pill" data-testid="access-map-simulation-mode">
                  {simOverlay.summary.mode === 'delta' ? 'New vs already held' : 'What this change gives'}
                </span>
                {simOverlay.summary.canApply && hasConcreteSimulationSubject(simOverlay.spec) && (
                  <Button type="button" onClick={() => setSimApplyOpen(true)}>
                    Apply
                  </Button>
                )}
              </div>
            </div>

            <div className="access-map-sim-counts" role="group" aria-label="Simulated category counts">
              {simOverlay.gainedCategories.length === 0 ? (
                <p className="access-map-sim-meta">No additional visible objects would change under your view.</p>
              ) : (
                simOverlay.gainedCategories.map((cat) => {
                  const headline = simulationCategoryHeadline(cat.label, cat.count, simOverlay.summary.mode);
                  const menuOpen = openSimCategoryMenu === cat.type;
                  return (
                    <div key={cat.type} className="access-map-sim-count-group">
                      <button
                        type="button"
                        className="access-map-sim-count-btn"
                        disabled={simOverlay.summary.numbersOnly}
                        aria-expanded={!simOverlay.summary.numbersOnly ? menuOpen : undefined}
                        onClick={() => {
                          if (!simOverlay.summary.numbersOnly) {
                            setOpenSimCategoryMenu((prev) => (prev === cat.type ? null : cat.type));
                          }
                        }}
                      >
                        {headline}
                      </button>
                      {menuOpen && !simOverlay.summary.numbersOnly && (
                        <div className="access-map-category-menu" role="group" aria-label={`Load count for simulated ${cat.label}`}>
                          <button
                            type="button"
                            className="access-map-category-option"
                            disabled={cat.loading}
                            onClick={() => void loadSimulationItems(cat.type, 10)}
                          >
                            10
                          </button>
                          <button
                            type="button"
                            className="access-map-category-option"
                            disabled={cat.loading}
                            onClick={() => void loadSimulationItems(cat.type, 100)}
                          >
                            100
                          </button>
                          <button
                            type="button"
                            className="access-map-category-option"
                            disabled={cat.loading}
                            onClick={() => void loadSimulationItems(cat.type, 'all')}
                          >
                            All
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </>
      )}

      {pendingLargeSimLoad && (
        <div className="access-map-modal-backdrop" role="presentation">
          <div
            className="access-map-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="access-map-sim-large-load-title"
          >
            <h2 id="access-map-sim-large-load-title">Confirm large simulation load</h2>
            <p>{formatLargeCategoryPrompt(pendingLargeSimLoad.count, false, pendingLargeSimLoad.label)}</p>
            <div className="access-map-modal-actions">
              <Button
                type="button"
                onClick={() => void loadSimulationItems(pendingLargeSimLoad.type, 'all', null, true)}
              >
                Load
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => void loadSimulationItems(pendingLargeSimLoad.type, 100)}
              >
                Load 100 instead
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setPendingLargeSimLoad(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

      {pathOverlayState && (() => {
        const currentPath = pathOverlayState.paths[pathOverlayState.activeIndex] ?? null;
        const nodeLabelById = new Map((currentPath?.nodes ?? []).map((n) => [n.id, n.label]));
        const hops = currentPath?.hops && currentPath.hops.length > 0
          ? currentPath.hops
          : (currentPath?.edges ?? []).map((edge) => ({
              edgeId: edge.id,
              fromNodeId: edge.from,
              toNodeId: edge.to,
              edgeKind: edge.kind,
              accessSemantic: inferEdgeSemantic(edge),
              label: edge.kind,
              description: edgeSemanticDescription(edge),
            }));
        return (
          <div className="access-map-path-banner" role="status" data-testid="access-map-path-status">
            <div className="access-map-path-banner-body">
              <div>
                <strong>{pathOverlayState.origin === 'loopback' ? 'Why can I see this?' : 'Path trace'}</strong>{' '}
                {pathOverlayState.emptyMessage ?? (
                  <span>
                    {currentPath?.nodes.map((n) => n.label).join(' → ')}
                  </span>
                )}
                {currentPath?.actions && currentPath.actions.length > 0 && (
                  <span className="access-map-path-actions-summary">
                    {' '}({currentPath.actions.join(', ')})
                  </span>
                )}
              </div>
              {hops.length > 0 && (
                <ol className="access-map-path-hops" aria-label="Hop-by-hop explanation">
                  {hops.map((hop) => (
                    <li key={hop.edgeId} className="access-map-path-hop-item" data-semantic={hop.accessSemantic}>
                      <span className={`access-map-hop-semantic access-map-hop-semantic--${hop.accessSemantic}`}>
                        {hop.accessSemantic === 'access' ? 'Access' : 'Context'}
                      </span>
                      <span>
                        {nodeLabelById.get(hop.fromNodeId) ?? hop.fromNodeId} → {nodeLabelById.get(hop.toNodeId) ?? hop.toNodeId}:{' '}
                        {hop.description}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {pathOverlayState.paths.length > 0 && (
                <div className="access-map-path-tabs" role="group" aria-label="Discovered paths">
                  {pathOverlayState.paths.map((_p, idx) => (
                    <button
                      key={`path-tab-${idx}`}
                      type="button"
                      className="access-map-edge-chip"
                      aria-pressed={idx === pathOverlayState.activeIndex}
                      onClick={() => selectPathIndex(idx)}
                    >
                      {`Path ${idx + 1} of ${pathOverlayState.paths.length}`}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <Button type="button" variant="secondary" onClick={() => setPathOverlayState(null)}>
              Clear path
            </Button>
          </div>
        );
      })()}

      {mapState.fullReached && (
        <div className="access-map-banner" role="status">
          {MAP_FULL_BANNER}
        </div>
      )}
      {errorMsg && (
        <div className="admin-page-error" role="alert" data-failure-kind={errorMsg.kind}>
          {errorMsg.message}
        </div>
      )}

      <div className="access-map-workspace">
        {viewMode === 'canvas' ? (
          <AccessMapCanvas
            mapState={mapState}
            categories={categories}
            viewer={viewerCapability}
            busy={busy}
            branchesByNode={branchesByNode}
            openBranchKeys={openBranchKeys}
            branchNextCursor={branchNextCursor}
            branchLoadedCount={branchLoadedCount}
            branchLoading={branchLoading}
            branchErrors={branchErrors}
            activePath={pathOverlayState ? (pathOverlayState.paths[pathOverlayState.activeIndex] ?? null) : null}
            activePathTargetId={pathOverlayState?.origin === 'loopback' ? pathOverlayState.toNodeId : null}
            canRunLoopback={Boolean(me?.id)}
            simulation={simOverlay}
            onExpandSimulationCategory={(categoryType, choice) => void loadSimulationItems(categoryType, choice)}
            onMoreSimulationItems={(categoryType, cursor) => void loadSimulationItems(categoryType, 100, cursor)}
            onFocusNode={handleFocus}
            onExpandNode={(nodeId, cursor) => void fetchNeighbours(nodeId, cursor)}
            onFoldNode={handleFold}
            onToggleBranch={handleToggleBranch}
            onLoadMoreBranch={handleLoadMoreBranch}
            onLoadAllBranch={handleLoadAllBranch}
            onFoldAll={handleFoldAll}
            onNavigatePath={(path) => navigate(path)}
            onExpandGroupMembers={handleExpandGroupMembers}
            onLoopback={(nodeId) => void runLoopback(nodeId)}
            onClearLoopback={() => setPathOverlayState(null)}
            activeRequirementsTargetId={reqState.targetNodeId}
            onRequirements={(nodeId) => {
              handleFocus(nodeId);
              const defAct = (nodeId.startsWith('tool:') || nodeId.startsWith('tool-area:')) ? 'use' : reqAction;
              void runRequirements(nodeId, undefined, defAct);
            }}
          />
        ) : (
          <section className="access-map-tree-panel" aria-label="Accessible tree list view">
            {sortedNodes.length === 0 ? (
              <p>Enter a seed node above to explore active relationships.</p>
            ) : (
              <ul className="access-map-tree" role="tree" aria-label="Permission map nodes">
                {sortedNodes.map((entry) => {
                  const nodeEdges = visibleEdges.filter((e) => e.from === entry.node.id || e.to === entry.node.id);
                  const meta = kindMetaOf(entry.node.kind);
                  const KindIcon = meta.icon;
                  return (
                    <li
                      key={entry.node.id}
                      role="treeitem"
                      aria-expanded={entry.expanded}
                      aria-selected={entry.node.id === mapState.focusId}
                      data-focused={entry.node.id === mapState.focusId ? 'true' : 'false'}
                      data-kind-family={meta.tone}
                      className="access-map-tree-item"
                    >
                      <div className="access-map-tree-row">
                        <button
                          type="button"
                          className="access-map-tree-node-btn"
                          onClick={() => handleFocus(entry.node.id)}
                        >
                          <KindIcon size={16} aria-hidden="true" />
                          <strong>[{entry.node.kind}] {entry.node.label}</strong>
                          <span className="access-map-tree-hop">hop {entry.hop}</span>
                        </button>
                        <div className="access-map-tree-actions">
                          {entry.hop < ACCESS_MAP_MAX_HOPS && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy}
                              aria-label={`Expand ${entry.node.label}`}
                              onClick={() => void fetchNeighbours(entry.node.id)}
                            >
                              +
                            </button>
                          )}
                          {entry.nextCursor && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy}
                              onClick={() => void fetchNeighbours(entry.node.id, entry.nextCursor)}
                            >
                              Load more
                            </button>
                          )}
                          {entry.expanded && entry.node.id !== mapState.centreId && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              aria-label={`Fold ${entry.node.label}`}
                              onClick={() => handleFold(entry.node.id)}
                            >
                              -
                            </button>
                          )}
                          {isLoopbackEligibleNodeKind(entry.node.kind) && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              disabled={busy || !me?.id}
                              aria-label={`Why can I see ${entry.node.label}?`}
                              aria-pressed={pathOverlayState?.origin === 'loopback' && pathOverlayState.toNodeId === entry.node.id}
                              onClick={() => (
                                pathOverlayState?.origin === 'loopback' && pathOverlayState.toNodeId === entry.node.id
                                  ? setPathOverlayState(null)
                                  : void runLoopback(entry.node.id)
                              )}
                            >
                              Why can I see this?
                            </button>
                          )}
                        </div>
                      </div>
                      {nodeEdges.length > 0 && (
                        <ul className="access-map-tree-edges">
                          {nodeEdges.map((edge) => (
                            <li key={edge.id}>
                              <code>{edge.kind}</code>: {friendlyMapNodeLabel(edge.from, undefined, mapState.nodes)} → {friendlyMapNodeLabel(edge.to, undefined, mapState.nodes)}
                              {edge.bases && edge.bases.length > 0 ? ` (${edge.bases.join(', ')})` : ''}
                            </li>
                          ))}
                        </ul>
                      )}
                      {entry.labelOnlySubjects.length > 0 && (
                        <div className="access-map-label-chips" aria-label="Compartment subjects (label only)">
                          {entry.labelOnlySubjects.map((subj, idx) => (
                            <span key={`${entry.node.id}-subj-${idx}`} className="access-map-label-chip">
                              {subj.subjectKindLabel}: {subj.label} ({subj.operation})
                            </span>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        <aside className="access-map-details-panel" aria-label="Node details">
          {!focusedNode ? (
            <p>Select a node to inspect full details, explain access (`why`), or simulate group membership.</p>
          ) : (
            <>
              <h2>{focusedNode.label}</h2>
              {showReadOnlyPersonCard ? (
                <div className="access-map-person-card" aria-label="Read-only person card">
                  <dl className="access-map-kv">
                    <dt>Name</dt>
                    <dd>{personCardState.card?.label ?? focusedNode.label}</dd>
                    <dt>Kind</dt>
                    <dd>{personCardState.card?.kind ?? focusedNode.kind}</dd>
                  </dl>
                  <div className="access-map-person-groups">
                    <h3>Groups you share</h3>
                    {personCardState.status === 'loading' && <p className="access-map-person-note">Loading shared groups…</p>}
                    {personCardState.status === 'unavailable' && (
                      <p className="access-map-person-note">Shared groups unavailable for this card.</p>
                    )}
                    {personCardState.status === 'ready' && personCardState.card && (
                      personCardState.card.sharedGroups.length === 0 ? (
                        <p className="access-map-person-note">No shared Groups.</p>
                      ) : (
                        <ul className="access-map-person-group-list">
                          {personCardState.card.sharedGroups.map((g) => (
                            <li key={g.id}>
                              <Link to={`/access-map?node=${encodeURIComponent(`group:${g.id}`)}`}>{g.name}</Link>
                            </li>
                          ))}
                        </ul>
                      )
                    )}
                  </div>
                  <p className="access-map-details-link">
                    <Link to={personCardState.card?.mapPath ?? `/access-map?node=${encodeURIComponent(focusedNode.id)}`}>
                      Open {personCardState.card?.label ?? focusedNode.label} on map
                    </Link>
                  </p>
                </div>
              ) : (
                <>
                  {focusedLink && (
                    <p className="access-map-details-link">
                      <Link to={focusedLink.path}>{focusedLink.accessibleName}</Link>
                    </p>
                  )}
                  <dl className="access-map-kv">
                    <dt>ID</dt>
                    <dd>{focusedNode.id}</dd>
                    <dt>Kind</dt>
                    <dd>{focusedNode.kind}</dd>
                    <dt>Status</dt>
                    <dd>{focusedNode.status}</dd>
                    {Object.entries(focusedNode.attrs).map(([k, v]) => (
                      <React.Fragment key={k}>
                        <dt>{k}</dt>
                        <dd>{typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}</dd>
                      </React.Fragment>
                    ))}
                  </dl>
                </>
              )}

              {focusedEntry && focusedEntry.labelOnlySubjects.length > 0 && (
                <div className="access-map-subpanel">
                  <h3>Compartment subjects</h3>
                  <div className="access-map-label-chips">
                    {focusedEntry.labelOnlySubjects.map((subj, idx) => (
                      <span key={`detail-subj-${idx}`} className="access-map-label-chip">
                        {subj.subjectKindLabel}: {subj.label} ({subj.operation})
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {isLoopbackEligibleNodeKind(focusedNode.kind) && (
                <div className="access-map-subpanel">
                  <h3>Why can I see this?</h3>
                  <div className="access-map-subpanel-actions">
                    <Button
                      type="button"
                      disabled={busy || !me?.id}
                      onClick={() => void runLoopback(focusedNode.id)}
                    >
                      Why can I see this?
                    </Button>
                    {pathOverlayState?.origin === 'loopback' && pathOverlayState.toNodeId === focusedNode.id && (
                      <Button type="button" variant="secondary" onClick={() => setPathOverlayState(null)}>
                        Clear path
                      </Button>
                    )}
                  </div>
                  {pathOverlayState?.origin === 'loopback' && pathOverlayState.toNodeId === focusedNode.id && (
                    <div className="access-map-subpanel-results">
                      {pathOverlayState.emptyMessage ? (
                        <p>{pathOverlayState.emptyMessage}</p>
                      ) : (
                        <ul>
                          {(() => {
                            const activePath = pathOverlayState.paths[pathOverlayState.activeIndex];
                            const pathNodes = activePath?.nodes;
                            return (activePath?.edges ?? []).map((edge) => (
                              <li key={edge.id}>
                                <strong>{edge.kind}</strong> ({friendlyMapNodeLabel(edge.from, pathNodes, mapState.nodes)} → {friendlyMapNodeLabel(edge.to, pathNodes, mapState.nodes)})
                              </li>
                            ));
                          })()}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {isLoopbackEligibleNodeKind(focusedNode.kind) && (
                <div className="access-map-subpanel" data-testid="access-map-requirements-panel">
                  <h3>What would it take?</h3>
                  <div className="access-map-field">
                    <label htmlFor="access-map-req-principal">Target person, connector or agent</label>
                    <select
                      id="access-map-req-principal"
                      value={
                        reqPrincipalId
                        || (mapState.centreId && (mapState.centreId.startsWith('account:') || mapState.centreId.startsWith('connector:') || mapState.centreId.startsWith('agent:'))
                          ? mapState.centreId
                          : (me?.id ? `account:${me.id}` : ''))
                      }
                      onChange={(e) => setReqPrincipalId(e.target.value)}
                    >
                      {me?.id && (
                        <option value={`account:${me.id}`}>
                          You ({me.displayName || me.handle})
                        </option>
                      )}
                      {principals
                        .filter((p) => p.status === 'active' && p.id !== me?.id)
                        .map((p) => {
                          const pKind = p.kind === 'service' ? 'connector' : p.kind === 'agent' ? 'agent' : 'account';
                          return (
                            <option key={p.id} value={`${pKind}:${p.id}`}>
                              {p.displayName || p.handle} ({pKind})
                            </option>
                          );
                        })}
                    </select>
                  </div>
                  <div className="access-map-field">
                    <label htmlFor="access-map-req-action">Action</label>
                    <select
                      id="access-map-req-action"
                      value={reqAction}
                      onChange={(e) => setReqAction(e.target.value)}
                    >
                      {['read', 'write', 'admin', 'use', 'claim', 'finish', 'verify', 'shepherd', 'release'].map((act) => (
                        <option key={act} value={act}>{act}</option>
                      ))}
                    </select>
                  </div>
                  <div className="access-map-subpanel-actions">
                    <Button
                      type="button"
                      disabled={busy || reqState.status === 'loading'}
                      onClick={() => void runRequirements(focusedNode.id)}
                    >
                      {reqState.status === 'loading' ? 'Checking…' : 'What would it take?'}
                    </Button>
                  </div>
                  {reqState.status === 'error' && reqState.error && (
                    <p role="alert">{reqState.error}</p>
                  )}
                  {reqState.status === 'ready' && reqState.data && reqState.targetNodeId === focusedNode.id && (
                    <div className="access-map-subpanel-results" data-testid="access-map-requirements-results">
                      <p className="access-map-req-summary">{reqState.data.summary}</p>
                      {(reqState.data.options ?? []).length === 0 ? (
                        <p className="access-map-req-empty">No eligible options are visible for this action.</p>
                      ) : (
                        <ul className="access-map-req-list">
                          {(reqState.data.options ?? []).map((opt, idx) => (
                            <li key={`${opt.kind}-${opt.groupId || opt.targetNodeId || idx}`} className="access-map-req-option">
                              <div className="access-map-req-meta">
                                <strong>{opt.label}</strong>
                                <span
                                  className={`access-map-req-status${opt.canApply ? ' access-map-req-status--can-apply' : ''}`}
                                >
                                  {opt.statusLabel}
                                </span>
                              </div>
                              <p className="access-map-req-detail">{opt.summary}</p>
                              <Link className="access-map-req-link" to={opt.requestChangePath}>
                                Request this change
                              </Link>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {(focusedNode.kind === 'account' || focusedNode.kind === 'connector' || focusedNode.kind === 'agent') && (() => {
                const effectiveWhyPrincipal: AccessMapNodePickerSelection | null =
                  whyPrincipalChoice === 'focused'
                    ? { id: focusedNode.id, label: focusedNode.label }
                    : whyPrincipalChoice === 'cleared'
                      ? null
                      : whyPrincipalChoice;
                return (
                <div className="access-map-subpanel">
                  <h3>Why can this principal reach…?</h3>
                  <AccessMapNodePicker
                    id="why-principal-picker"
                    resultsId="why-principal-results"
                    label="Principal"
                    listboxLabel="Principal suggestions"
                    placeholder="Search person, connector or agent…"
                    selectedNode={effectiveWhyPrincipal}
                    selectedTestId="why-principal-selected"
                    allowedKinds={WHY_PRINCIPAL_KINDS}
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Clear"
                    clearAriaLabel="Clear Why principal"
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setWhyPrincipalChoice({ id: node.id, label: node.label });
                    }}
                    onClear={() => setWhyPrincipalChoice('cleared')}
                    quickBtn={me?.id ? {
                      text: 'You',
                      ariaLabel: 'Use signed-in principal as Why principal',
                      onPick: () => {
                        const selfId = seedNodeIdForPrincipal(me) ?? `account:${me.id}`;
                        const selfLabel = me.displayName || me.handle || 'You';
                        rememberNodeLabel({ id: selfId, label: selfLabel });
                        setWhyPrincipalChoice({ id: selfId, label: selfLabel });
                      },
                    } : null}
                  />
                  <AccessMapNodePicker
                    id="why-target-picker"
                    resultsId="why-target-results"
                    label="Target"
                    listboxLabel="Target suggestions"
                    placeholder="Search project, task, skill, report, blueprint, group or tool…"
                    selectedNode={whyTargetNode}
                    selectedTestId="why-target-selected"
                    allowedKinds={WHY_TARGET_KINDS}
                    searchKindsParam={WHY_TARGET_KINDS_PARAM}
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Clear"
                    clearAriaLabel="Clear Why target"
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setWhyTargetNode({ id: node.id, label: node.label });
                      setWhyTarget(node.id);
                    }}
                    onClear={() => {
                      setWhyTargetNode(null);
                      setWhyTarget('');
                    }}
                  />
                  <details className="access-map-advanced-details">
                    <summary>Advanced (raw ID)</summary>
                    <div className="access-map-field">
                      <label htmlFor="why-object-input">Object (&lt;type&gt;:&lt;uuid&gt;)</label>
                      <input
                        id="why-object-input"
                        type="text"
                        value={whyTarget}
                        onChange={(e) => {
                          setWhyTarget(e.target.value);
                          setWhyTargetNode(null);
                        }}
                        placeholder="task:<uuid>"
                      />
                    </div>
                  </details>
                  <div className="access-map-subpanel-actions">
                    <Button
                      type="button"
                      onClick={() => {
                        const effectivePrincipalId = effectiveWhyPrincipal?.id.includes(':')
                          ? effectiveWhyPrincipal.id.split(':').slice(1).join(':')
                          : '';
                        if (!effectivePrincipalId) {
                          setWhyError('Select a principal to evaluate.');
                          return;
                        }
                        void runWhy(effectivePrincipalId, whyTarget.trim());
                      }}
                    >
                      Explain why
                    </Button>
                  </div>
                  {whyError && <p role="alert">{whyError}</p>}
                  {whyResult && (
                    <div className="access-map-subpanel-results">
                      {whyResult.verdicts.length === 0 ? (
                        <p>No permitted actions.</p>
                      ) : (
                        <ul>
                          {whyResult.verdicts.map((v) => (
                            <li key={v.action}>
                              <strong>{v.action}</strong>: {v.bases.join(', ')}
                              {v.nominatedBy.length > 0 && (
                                <ul>
                                  {v.nominatedBy.map((n) => (
                                    <li key={n.edgeId}>nominated by: {n.label} ({n.edgeId})</li>
                                  ))}
                                </ul>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
                );
              })()}

            </>
          )}

          {me?.id && (
            <div className="access-map-subpanel" data-testid="access-map-simulate-panel">
              <h3>{isRootLoginSession && focusedNode?.kind === 'group' ? 'Simulate new member' : 'Simulate change'}</h3>
              <div className="access-map-field">
                <label htmlFor="sim-kind">Change kind</label>
                <select
                  id="sim-kind"
                  value={simKind}
                  onChange={(e) => setSimKind(e.target.value as SimulationChangeKind)}
                >
                  <option value="membership">Add member / manager to Group</option>
                  <option value="objectRole">Share object or Project role</option>
                  <option value="phaseRole">Share confidential Phase role</option>
                  <option value="grant">Grant access</option>
                  <option value="toolAudience">Allow built-in tool area</option>
                </select>
              </div>

              {simKind === 'grant' && (
                <div className="access-map-field">
                  <label htmlFor="sim-grantee-type">Grantee type</label>
                  <select id="sim-grantee-type" value={simGranteeType} onChange={(e) => setSimGranteeType(e.target.value as 'principal' | 'group')}>
                    <option value="group">Group</option>
                    <option value="principal">Principal (Account)</option>
                  </select>
                </div>
              )}

              {(simKind === 'membership' || (simKind === 'grant' && simGranteeType === 'group')) && (
                <>
                  <AccessMapNodePicker
                    id="sim-group-search"
                    resultsId="sim-group-search-results"
                    label="Group"
                    listboxLabel="Group suggestions"
                    placeholder={focusedNode?.kind === 'group' ? `Focused: ${focusedNode.label} (or search another Group…)` : 'Search Group by name…'}
                    selectedNode={simGroupId ? resolveSelectedNode(`group:${simGroupId}`) : null}
                    selectedTestId="sim-group-selected"
                    allowedKinds={['group']}
                    searchKindsParam="group"
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Clear"
                    clearAriaLabel="Clear Group"
                    quickBtn={focusedNode?.kind === 'group' ? {
                      text: 'Focused',
                      ariaLabel: 'Use focused Group',
                      onPick: () => {
                        rememberNodeLabel(focusedNode);
                        setSimGroupId(focusedNode.id.replace(/^group:/, ''));
                      },
                    } : null}
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setSimGroupId(node.id.replace(/^group:/, ''));
                    }}
                    onClear={() => setSimGroupId('')}
                  />
                  {(() => {
                    const visibleGroups = Array.from(mapState.nodes.values())
                      .map((entry) => entry.node)
                      .filter((n) => n.kind === 'group');
                    if (visibleGroups.length === 0) return null;
                    return (
                      <div className="access-map-field">
                        <label htmlFor="sim-group-select">Pick visible Group</label>
                        <SearchableSelect
                          id="sim-group-select"
                          size="compact"
                          value={simGroupId}
                          searchPlaceholder="Search visible Groups…"
                          options={[
                            { value: '', label: 'Choose a visible Group…' },
                            ...visibleGroups.map((g) => ({
                              value: g.id.replace(/^group:/, ''),
                              label: g.label,
                            })),
                          ]}
                          onChange={setSimGroupId}
                        />
                      </div>
                    );
                  })()}
                </>
              )}

              {simKind === 'membership' && (
                <div className="access-map-field">
                  <label htmlFor="sim-tier">Tier</label>
                  <select id="sim-tier" value={simTier} onChange={(e) => setSimTier(e.target.value as 'use' | 'edit')}>
                    <option value="use">use (member)</option>
                    <option value="edit">edit (manager)</option>
                  </select>
                </div>
              )}

              {(simKind === 'membership' || (simKind === 'grant' && simGranteeType === 'principal')) && (
                <>
                  <AccessMapNodePicker
                    id="sim-candidate-search"
                    resultsId="sim-candidate-search-results"
                    label={simKind === 'membership' ? 'Candidate principal (optional)' : 'Candidate principal'}
                    listboxLabel="Candidate principal suggestions"
                    placeholder="Search account, connector or agent…"
                    selectedNode={resolvePrincipalNode(simCandidate)}
                    selectedTestId="sim-candidate-selected"
                    allowedKinds={WHY_PRINCIPAL_KINDS}
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Clear"
                    clearAriaLabel="Clear candidate principal"
                    quickBtn={me?.id ? {
                      text: 'You',
                      ariaLabel: 'Use signed-in principal as candidate',
                      onPick: () => {
                        const selfId = seedNodeIdForPrincipal(me) ?? `account:${me.id}`;
                        rememberNodeLabel({ id: selfId, label: me.displayName || me.handle || 'You' });
                        setSimCandidate(me.id);
                      },
                    } : null}
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setSimCandidate(node.id.includes(':') ? node.id.split(':').slice(1).join(':') : node.id);
                    }}
                    onClear={() => setSimCandidate('')}
                  />
                  {identityCandidates.length > 0 && (
                    <div className="access-map-field">
                      <label htmlFor="sim-candidate-picker">Pick candidate Account</label>
                      <IdentityPicker
                        id="sim-candidate-picker"
                        size="compact"
                        value={simCandidate}
                        candidates={identityCandidates}
                        leadingOptions={[{ value: '', label: simKind === 'membership' ? 'Blank standard template' : 'Choose an Account…' }]}
                        onChange={setSimCandidate}
                      />
                    </div>
                  )}
                </>
              )}

              {simKind === 'objectRole' && (
                <>
                  <AccessMapNodePicker
                    id="sim-object-search"
                    resultsId="sim-object-search-results"
                    label="Object"
                    listboxLabel="Object suggestions"
                    placeholder="Search project, task, report, skill, blueprint or personality…"
                    selectedNode={simObjectId ? resolveSelectedNode(`${simObjectType}:${simObjectId}`) : null}
                    selectedTestId="sim-object-selected"
                    allowedKinds={SIM_OBJECT_KINDS}
                    searchKindsParam={SIM_OBJECT_KINDS_PARAM}
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Clear"
                    clearAriaLabel="Clear Object"
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setSimObjectType(node.kind);
                      setSimObjectId(node.id.includes(':') ? node.id.split(':').slice(1).join(':') : node.id);
                    }}
                    onClear={() => setSimObjectId('')}
                  />
                  <div className="access-map-field">
                    <label htmlFor="sim-object-type">Object type</label>
                    <select id="sim-object-type" value={simObjectType} onChange={(e) => setSimObjectType(e.target.value)}>
                      <option value="project">project</option>
                      <option value="task">task</option>
                      <option value="report">report</option>
                      <option value="skill">skill</option>
                      <option value="blueprint">blueprint</option>
                      <option value="personality">personality</option>
                    </select>
                  </div>
                </>
              )}

              {simKind === 'phaseRole' && (
                <AccessMapNodePicker
                  id="sim-phase-search"
                  resultsId="sim-phase-search-results"
                  label="Phase"
                  listboxLabel="Phase suggestions"
                  placeholder="Search Phase by name…"
                  selectedNode={simPhaseId ? resolveSelectedNode(`phase:${simPhaseId}`) : null}
                  selectedTestId="sim-phase-selected"
                  allowedKinds={['phase']}
                  searchKindsParam="phase"
                  identityCandidates={identityCandidates}
                  mapNodes={mapState.nodes}
                  apiBase={API}
                  fetcher={(url) => authenticatedFetch(url)}
                  clearLabel="Clear"
                  clearAriaLabel="Clear Phase"
                  onSelect={(node) => {
                    rememberNodeLabel(node);
                    setSimPhaseId(node.id.replace(/^phase:/, ''));
                  }}
                  onClear={() => setSimPhaseId('')}
                />
              )}

              {(simKind === 'objectRole' || simKind === 'phaseRole') && (
                <div className="access-map-field">
                  <label htmlFor="sim-role">Role</label>
                  <select id="sim-role" value={simRole} onChange={(e) => setSimRole(e.target.value as 'user' | 'manager' | 'admin')}>
                    <option value="user">user</option>
                    <option value="manager">manager</option>
                    <option value="admin">admin (step-up)</option>
                  </select>
                </div>
              )}

              {simKind === 'grant' && (
                <>
                  <AccessMapNodePicker
                    id="sim-resource-search"
                    resultsId="sim-resource-search-results"
                    label="Resource (optional wildcard)"
                    listboxLabel="Resource suggestions"
                    placeholder="Search project, task, skill, report, service or tool…"
                    selectedNode={simResourceId ? resolveSelectedNode(`${simResourceType}:${simResourceId}`) : null}
                    selectedTestId="sim-resource-selected"
                    allowedKinds={SIM_RESOURCE_KINDS}
                    searchKindsParam={SIM_RESOURCE_KINDS_PARAM}
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Wildcard"
                    clearAriaLabel="Use typed wildcard for Resource"
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setSimResourceType(node.kind);
                      setSimResourceId(node.id.includes(':') ? node.id.split(':').slice(1).join(':') : node.id);
                    }}
                    onClear={() => setSimResourceId('')}
                  />
                  <div className="access-map-field">
                    <label htmlFor="sim-resource-type">Resource type</label>
                    <select id="sim-resource-type" value={simResourceType} onChange={(e) => setSimResourceType(e.target.value)}>
                      <option value="project">project</option>
                      <option value="task">task</option>
                      <option value="report">report</option>
                      <option value="skill">skill</option>
                      <option value="blueprint">blueprint</option>
                      <option value="personality">personality</option>
                      <option value="service">service</option>
                      <option value="tool">tool</option>
                    </select>
                  </div>
                  <div className="access-map-field">
                    <label htmlFor="sim-verb">Verb</label>
                    <select id="sim-verb" value={simVerb} onChange={(e) => setSimVerb(e.target.value as 'read' | 'write' | 'use' | 'invoke' | 'admin')}>
                      <option value="read">read</option>
                      <option value="write">write</option>
                      <option value="use">use</option>
                      <option value="invoke">invoke</option>
                      <option value="admin">admin</option>
                    </select>
                  </div>
                </>
              )}

              {simKind === 'toolAudience' && (
                <div className="access-map-field">
                  <label htmlFor="sim-area">Tool area</label>
                  <input
                    id="sim-area"
                    type="text"
                    value={simArea}
                    onChange={(e) => setSimArea(e.target.value)}
                    placeholder="tasks"
                  />
                </div>
              )}

              {(simKind === 'objectRole' || simKind === 'phaseRole' || simKind === 'toolAudience') && (
                <>
                  <div className="access-map-field">
                    <label htmlFor="sim-subject-type">Subject kind</label>
                    <select
                      id="sim-subject-type"
                      value={simSubjectType}
                      onChange={(e) => {
                        setSimSubjectType(e.target.value as 'account' | 'group');
                        setSimSubjectId('');
                      }}
                    >
                      <option value="account">Account</option>
                      <option value="group">Group</option>
                    </select>
                  </div>
                  <AccessMapNodePicker
                    id="sim-subject-search"
                    resultsId="sim-subject-search-results"
                    label={simSubjectType === 'group' ? 'Subject group (optional)' : 'Subject account (optional)'}
                    listboxLabel="Subject suggestions"
                    placeholder={simSubjectType === 'group' ? 'Search Group (blank = standard template)…' : 'Search Account (blank = standard template)…'}
                    selectedNode={simSubjectType === 'group'
                      ? (simSubjectId ? resolveSelectedNode(`group:${simSubjectId}`) : null)
                      : resolvePrincipalNode(simSubjectId)}
                    selectedTestId="sim-subject-selected"
                    allowedKinds={simSubjectType === 'group' ? ['group'] : WHY_PRINCIPAL_KINDS}
                    searchKindsParam={simSubjectType === 'group' ? 'group' : undefined}
                    identityCandidates={identityCandidates}
                    mapNodes={mapState.nodes}
                    apiBase={API}
                    fetcher={(url) => authenticatedFetch(url)}
                    clearLabel="Clear"
                    clearAriaLabel="Clear Subject"
                    quickBtn={simSubjectType === 'account' && me?.id ? {
                      text: 'You',
                      ariaLabel: 'Use signed-in principal as Subject',
                      onPick: () => {
                        const selfId = seedNodeIdForPrincipal(me) ?? `account:${me.id}`;
                        rememberNodeLabel({ id: selfId, label: me.displayName || me.handle || 'You' });
                        setSimSubjectId(me.id);
                      },
                    } : null}
                    onSelect={(node) => {
                      rememberNodeLabel(node);
                      setSimSubjectId(node.id.includes(':') ? node.id.split(':').slice(1).join(':') : node.id);
                    }}
                    onClear={() => setSimSubjectId('')}
                  />
                </>
              )}

              <details className="access-map-advanced-details">
                <summary>Advanced (UUID)</summary>
                {(simKind === 'membership' || (simKind === 'grant' && simGranteeType === 'group')) && (
                  <div className="access-map-field">
                    <label htmlFor="sim-group">Group UUID</label>
                    <input
                      id="sim-group"
                      type="text"
                      value={simGroupId}
                      onChange={(e) => setSimGroupId(e.target.value)}
                      placeholder="group UUID"
                    />
                  </div>
                )}
                {(simKind === 'membership' || (simKind === 'grant' && simGranteeType === 'principal')) && (
                  <div className="access-map-field">
                    <label htmlFor="sim-candidate">
                      {simKind === 'membership' ? 'Candidate Account UUID (optional)' : 'Candidate Account UUID'}
                    </label>
                    <input
                      id="sim-candidate"
                      type="text"
                      value={simCandidate}
                      onChange={(e) => setSimCandidate(e.target.value)}
                      placeholder={simKind === 'membership' ? 'Blank standard template if omitted' : 'principal UUID'}
                    />
                  </div>
                )}
                {simKind === 'objectRole' && (
                  <div className="access-map-field">
                    <label htmlFor="sim-object-id">Object UUID</label>
                    <input
                      id="sim-object-id"
                      type="text"
                      value={simObjectId}
                      onChange={(e) => setSimObjectId(e.target.value)}
                      placeholder="object UUID"
                    />
                  </div>
                )}
                {simKind === 'phaseRole' && (
                  <div className="access-map-field">
                    <label htmlFor="sim-phase-id">Phase UUID</label>
                    <input
                      id="sim-phase-id"
                      type="text"
                      value={simPhaseId}
                      onChange={(e) => setSimPhaseId(e.target.value)}
                      placeholder="phase UUID"
                    />
                  </div>
                )}
                {simKind === 'grant' && (
                  <div className="access-map-field">
                    <label htmlFor="sim-resource-id">Resource UUID (optional wildcard)</label>
                    <input
                      id="sim-resource-id"
                      type="text"
                      value={simResourceId}
                      onChange={(e) => setSimResourceId(e.target.value)}
                      placeholder="Leave empty for typed wildcard"
                    />
                  </div>
                )}
                {(simKind === 'objectRole' || simKind === 'phaseRole' || simKind === 'toolAudience') && (
                  <div className="access-map-field">
                    <label htmlFor="sim-subject-id">Subject UUID (optional)</label>
                    <input
                      id="sim-subject-id"
                      type="text"
                      value={simSubjectId}
                      onChange={(e) => setSimSubjectId(e.target.value)}
                      placeholder="Blank standard template if omitted"
                    />
                  </div>
                )}
              </details>

              <div className="access-map-subpanel-actions">
                <Button type="button" disabled={busy} onClick={() => void runSimulation()}>
                  Run simulation
                </Button>
              </div>
              {simError && <p role="alert" className="admin-page-error">{simError}</p>}
            </div>
          )}
        </aside>
      </div>

      {simApplyOpen && simOverlay && (
        <AccessMapSimulationApplyDialog
          simulation={simOverlay}
          isRootSession={isRootLoginSession}
          onClose={() => setSimApplyOpen(false)}
          onApplied={async (notice) => {
            setSimApplyOpen(false);
            setSimOverlay(null);
            setSimAppliedNotice(notice);
            if (currentSeedId) {
              categorySummaryCacheRef.current.delete(currentSeedId);
              await openSeed(currentSeedId);
            }
          }}
        />
      )}
    </div>
  );
};

export default AccessMapPage;
