import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, Maximize2, RotateCcw, Users, ZoomIn, ZoomOut } from 'lucide-react';
import { Button } from '../Button';
import { MapAggregateCard } from '../map/MapAggregateCard';
import { useMapCanvasControls } from '../map/useMapCanvasControls';
import { SCALE_MAX, SCALE_MIN, clampScale, planeFitScale } from '../map/useMapViewState';
import { openInPlace, useRouteHref } from '../../utils/openInPlace';
import { ACCESS_MAP_BRANCH_COLOR_GROUPS, branchColorGroupOf, kindMetaOf } from './accessMapKindMeta';
import { accessMapNodePageLink, type AccessMapViewerCapability } from './accessMapPageLinks';
import {
  ACCESS_MAP_BRANCH_PAGE_LIMIT,
  ACCESS_MAP_MAX_HOPS,
  ACCESS_MAP_SOFT_RENDER_CAP,
  MAP_SOFT_CAP_BANNER,
  formatCategoryCount,
  isLoopbackEligibleNodeKind,
  type AccessMapBranchDTO,
  type AccessMapLoopbackState,
  type AccessMapPathItem,
  type AccessMapSimulationOverlayState,
  type AccessMapState,
  type CategorySummaryDTO,
} from './accessMapModel';
import { layoutAccessMapTree } from './accessMapPipelineLayout';
import '../map/MapView.css';

interface CameraState {
  scale: number;
  offsetX: number;
  offsetY: number;
}

const EMPTY_BRANCH_MAP: ReadonlyMap<string, readonly AccessMapBranchDTO[]> = new Map();
const EMPTY_OPEN_SET: ReadonlySet<string> = new Set();
const EMPTY_CURSOR_MAP: ReadonlyMap<string, string | null> = new Map();
const EMPTY_COUNT_MAP: ReadonlyMap<string, number> = new Map();
const EMPTY_LOADING_MAP: ReadonlyMap<string, boolean> = new Map();
const EMPTY_ERROR_MAP: ReadonlyMap<string, string> = new Map();

export interface AccessMapCanvasProps {
  mapState: AccessMapState;
  categories: readonly CategorySummaryDTO[];
  viewer: AccessMapViewerCapability;
  busy: boolean;
  branchesByNode?: ReadonlyMap<string, readonly AccessMapBranchDTO[]>;
  openBranchKeys?: ReadonlySet<string>;
  branchNextCursor?: ReadonlyMap<string, string | null>;
  branchLoadedCount?: ReadonlyMap<string, number>;
  branchLoading?: ReadonlyMap<string, boolean>;
  branchErrors?: ReadonlyMap<string, string>;
  loopback?: AccessMapLoopbackState | null;
  activePath?: AccessMapPathItem | null;
  activePathTargetId?: string | null;
  canRunLoopback?: boolean;
  simulation?: AccessMapSimulationOverlayState | null;
  onExpandSimulationCategory?: (categoryType: string, choice: 10 | 100 | 'all') => void;
  onMoreSimulationItems?: (categoryType: string, cursor: string) => void;
  onFocusNode: (nodeId: string) => void;
  onExpandNode: (nodeId: string, cursor?: string | null) => void;
  onFoldNode: (nodeId: string) => void;
  onToggleBranch?: (branch: AccessMapBranchDTO) => void;
  onLoadMoreBranch?: (branch: AccessMapBranchDTO) => void;
  onLoadAllBranch?: (branch: AccessMapBranchDTO) => void;
  onFoldAll?: () => void;
  onNavigatePath: (path: string) => void;
  onExpandGroupMembers?: (groupNodeId: string) => void;
  onLoopback?: (nodeId: string) => void;
  onClearLoopback?: () => void;
  activeRequirementsTargetId?: string | null;
  onRequirements?: (nodeId: string) => void;
}

export const AccessMapCanvas: React.FC<AccessMapCanvasProps> = ({
  mapState,
  categories,
  viewer,
  busy,
  branchesByNode = EMPTY_BRANCH_MAP,
  openBranchKeys = EMPTY_OPEN_SET,
  branchNextCursor = EMPTY_CURSOR_MAP,
  branchLoadedCount = EMPTY_COUNT_MAP,
  branchLoading = EMPTY_LOADING_MAP,
  branchErrors = EMPTY_ERROR_MAP,
  loopback = null,
  activePath = null,
  activePathTargetId = null,
  canRunLoopback = false,
  simulation = null,
  onExpandSimulationCategory,
  onMoreSimulationItems,
  onFocusNode,
  onExpandNode,
  onFoldNode,
  onToggleBranch,
  onLoadMoreBranch,
  onLoadAllBranch,
  onFoldAll,
  onNavigatePath,
  onExpandGroupMembers,
  onLoopback,
  onClearLoopback,
  activeRequirementsTargetId = null,
  onRequirements,
}) => {
  const routeHref = useRouteHref();
  const layout = useMemo(
    () =>
      layoutAccessMapTree(
        mapState,
        branchesByNode,
        openBranchKeys,
        branchErrors,
        categories,
        ACCESS_MAP_SOFT_RENDER_CAP,
        loopback?.edges ?? [],
        simulation,
        branchNextCursor,
      ),
    [mapState, branchesByNode, openBranchKeys, branchErrors, categories, loopback, simulation, branchNextCursor],
  );

  const loopbackEndpointIds = useMemo(() => {
    const ids = new Set<string>();
    if (!loopback) return ids;
    ids.add(loopback.targetNodeId);
    for (const edge of loopback.edges) {
      ids.add(edge.fromNodeId);
      ids.add(edge.toNodeId);
    }
    return ids;
  }, [loopback]);

  const pathNodeIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activePath) return ids;
    for (const n of activePath.nodes) ids.add(n.id);
    return ids;
  }, [activePath]);

  const pathEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    if (!activePath) return ids;
    for (const e of activePath.edges) ids.add(e.id);
    return ids;
  }, [activePath]);

  const activePathKey = useMemo(() => {
    if (!activePath || activePath.nodes.length === 0) return null;
    return `${activePath.nodes.map((n) => n.id).join('>')}:${activePath.edges.map((e) => e.id).join(',')}`;
  }, [activePath]);

  const [camera, setCamera] = useState<CameraState>({ scale: 0.9, offsetX: 16, offsetY: 16 });
  const fittedCentreRef = useRef<string | null>(null);
  const fittedPathRef = useRef<string | null>(null);
  const lastInteractedBranchKeyRef = useRef<string | null>(null);
  const prevTileCoordsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const activeAnchorNodeIdRef = useRef<string | null>(null);

  const anchorTileNode = useCallback((nodeId: string) => {
    activeAnchorNodeIdRef.current = nodeId;
  }, []);

  const resetToActualSize = useCallback(() => {
    activeAnchorNodeIdRef.current = mapState.centreId ?? null;
    setCamera({ scale: 1, offsetX: 16, offsetY: 16 });
  }, [mapState.centreId]);

  const zoomBy = useCallback((factor: number, anchor: { x: number; y: number }) => {
    setCamera((prev) => {
      const nextScale = clampScale(prev.scale * factor, SCALE_MIN);
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        offsetX: anchor.x - (anchor.x - prev.offsetX) * ratio,
        offsetY: anchor.y - (anchor.y - prev.offsetY) * ratio,
      };
    });
  }, []);

  const panBy = useCallback((dx: number, dy: number) => {
    setCamera((prev) => ({
      ...prev,
      offsetX: prev.offsetX + dx,
      offsetY: prev.offsetY + dy,
    }));
  }, []);

  const {
    hoveredId,
    setHoveredId,
    canvasRef,
    canvas,
    viewport,
    isPanning,
    onZoomCentre,
  } = useMapCanvasControls({ zoomBy, panBy });

  const fitCanvas = useCallback(() => {
    activeAnchorNodeIdRef.current = mapState.centreId ?? null;
    if (canvas) {
      canvas.scrollLeft = 0;
      canvas.scrollTop = 0;
    }
    if (viewport.width <= 0 || viewport.height <= 0) {
      setCamera({ scale: 0.85, offsetX: 16, offsetY: 16 });
      return;
    }
    const rawFit = planeFitScale({ width: layout.width, height: layout.height }, viewport);
    const scale = Math.min(1, Math.max(SCALE_MIN, Math.min(SCALE_MAX, rawFit)));
    const offsetX = Math.max(8, Math.round((viewport.width - layout.width * scale) / 2));
    const offsetY = Math.max(12, Math.round((viewport.height - layout.height * scale) / 2));
    setCamera({ scale, offsetX, offsetY });
  }, [canvas, layout.height, layout.width, mapState.centreId, viewport]);

  // Preserve the anchored tile's viewport position whenever layout recalculates
  // (including sequential branch expansions, modal-confirmed Load all, and async
  // child category/branch arrivals) while staying on the same centre and path.
  useLayoutEffect(() => {
    const nextCoords = new Map<string, { x: number; y: number }>();
    for (const t of layout.tiles) {
      nextCoords.set(t.entry.node.id, { x: t.x, y: t.y });
    }

    const fittingCentre = layout.tiles.length > 0 && mapState.centreId !== fittedCentreRef.current;
    const fittingPath = Boolean(activePathKey) && activePathKey !== fittedPathRef.current;

    if (layout.tiles.length === 0 || fittingCentre || fittingPath) {
      prevTileCoordsRef.current = nextCoords;
      activeAnchorNodeIdRef.current = mapState.centreId ?? null;
      return;
    }

    let targetId = activeAnchorNodeIdRef.current;
    if (targetId && !nextCoords.has(targetId)) {
      targetId = mapState.centreId && nextCoords.has(mapState.centreId) ? mapState.centreId : null;
      activeAnchorNodeIdRef.current = targetId;
    }

    if (targetId) {
      const prevPos = prevTileCoordsRef.current.get(targetId);
      const nextPos = nextCoords.get(targetId);
      if (prevPos && nextPos) {
        const dx = nextPos.x - prevPos.x;
        const dy = nextPos.y - prevPos.y;
        if (dx !== 0 || dy !== 0) {
          setCamera((prev) => ({
            ...prev,
            offsetX: prev.offsetX - dx * prev.scale,
            offsetY: prev.offsetY - dy * prev.scale,
          }));
        }
      }
    }

    prevTileCoordsRef.current = nextCoords;
  }, [activePathKey, layout, mapState.centreId]);

  // Fit only when the centre node changes or a new traced path appears.
  // Expanding, folding, or paging branches preserves the user's current camera/viewport.
  useEffect(() => {
    if (layout.tiles.length === 0) return;
    if (mapState.centreId !== fittedCentreRef.current) {
      fittedCentreRef.current = mapState.centreId;
      fitCanvas();
      return;
    }
    if (activePathKey && activePathKey !== fittedPathRef.current) {
      fittedPathRef.current = activePathKey;
      fitCanvas();
      return;
    }
    if (!activePathKey) {
      fittedPathRef.current = null;
    }
  }, [activePathKey, fitCanvas, layout.tiles.length, mapState.centreId]);

  // Keep focus on the toggled/retried branch button if layout updates moved DOM nodes.
  useEffect(() => {
    const key = lastInteractedBranchKeyRef.current;
    if (!key || !canvas) return;
    const isStillLoading = branchLoading.get(key) === true;
    const buttons = Array.from(
      canvas.querySelectorAll<HTMLButtonElement>('button[data-branch-key]'),
    );
    const match = buttons.find((btn) => btn.dataset.branchKey === key);
    if (match && document.activeElement !== match) {
      match.focus({ preventScroll: true });
    }
    if (!isStillLoading) {
      lastInteractedBranchKeyRef.current = null;
    }
  }, [branchErrors, branchLoading, canvas, layout.tiles, openBranchKeys]);

  const zoomLabel = `${Math.round(camera.scale * 100)}%`;
  const hasExpandedState = openBranchKeys.size > 0 || mapState.nodes.size > 1;

  const handleStageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return;
    if (event.key === 'f' || event.key === 'F') {
      event.preventDefault();
      fitCanvas();
    } else if (event.key === '0') {
      event.preventDefault();
      resetToActualSize();
    }
  };

  const renderBranchControl = (
    branch: AccessMapBranchDTO,
    ownerNodeId: string,
  ) => {
    const isOpen = openBranchKeys.has(branch.key);
    const isLoading = branchLoading.get(branch.key) === true;
    const errMsg = branchErrors.get(branch.key) ?? null;
    const nextCursor = branchNextCursor.get(branch.key) ?? null;
    const loaded = branchLoadedCount.get(branch.key) ?? 0;
    const remaining = Math.max(0, branch.count - loaded);
    const nextBatch = Math.min(
      ACCESS_MAP_BRANCH_PAGE_LIMIT,
      remaining > 0 ? remaining : ACCESS_MAP_BRANCH_PAGE_LIMIT,
    );
    const dirWord = branch.direction === 'in' ? 'incoming' : 'outgoing';
    const countLabel = `${formatCategoryCount(branch.count)}${branch.truncatedCount ? '+' : ''}`;
    const showBatchControls = isOpen && !errMsg && Boolean(nextCursor);
    const showLoadAll = remaining > ACCESS_MAP_BRANCH_PAGE_LIMIT || branch.truncatedCount;
    const colorGroup = branchColorGroupOf(branch.targetKind, branch.edgeKind);
    const portDot = <span className="access-map-port-dot" data-color-group={colorGroup} aria-hidden="true" />;
    const triggerBranchAction = (
      event: React.MouseEvent<HTMLButtonElement>,
      handler?: (b: AccessMapBranchDTO) => void,
    ) => {
      event.stopPropagation();
      lastInteractedBranchKeyRef.current = branch.key;
      anchorTileNode(ownerNodeId);
      handler?.(branch);
    };

    return (
      <div key={branch.key} className="access-map-branch-item">
        <button
          type="button"
          className={[
            'access-map-branch-btn',
            isOpen ? 'access-map-branch-btn--open' : '',
            branch.accessSemantic === 'context'
              ? 'access-map-branch-btn--context'
              : 'access-map-branch-btn--access',
          ].filter(Boolean).join(' ')}
          data-branch-key={branch.key}
          data-direction={branch.direction}
          data-edge-kind={branch.edgeKind}
          data-semantic={branch.accessSemantic}
          data-color-group={colorGroup}
          aria-expanded={isOpen}
          aria-label={`${isOpen ? 'Fold' : 'Expand'} ${branch.label} (${dirWord}, ${countLabel})`}
          title={branch.description}
          onClick={(event) => triggerBranchAction(event, onToggleBranch)}
        >
          {branch.direction === 'in' && portDot}
          <span className="access-map-branch-glyph" aria-hidden="true">
            {isLoading ? '…' : isOpen ? '−' : '+'}
          </span>
          <span className="access-map-branch-label">{branch.label}</span>
          <span className="access-map-branch-count">{countLabel}</span>
          {branch.direction === 'out' && portDot}
        </button>

        {showBatchControls && (
          <div className="access-map-branch-batch">
            {onLoadMoreBranch && (
              <button
                type="button"
                className="access-map-branch-batch-btn"
                disabled={isLoading}
                onClick={(event) => triggerBranchAction(event, onLoadMoreBranch)}
              >
                +{nextBatch} more
              </button>
            )}
            {showLoadAll && onLoadAllBranch && (
              <button
                type="button"
                className="access-map-branch-batch-btn"
                disabled={isLoading}
                onClick={(event) => triggerBranchAction(event, onLoadAllBranch)}
              >
                Load all{remaining > 0 ? ` ${formatCategoryCount(remaining)}` : ''}
              </button>
            )}
          </div>
        )}

        {errMsg && (
          <div className="access-map-branch-error" role="alert">
            <span className="access-map-branch-error-text">{errMsg}</span>
            <button
              type="button"
              className="access-map-branch-retry"
              onClick={(event) => triggerBranchAction(event, onToggleBranch)}
            >
              Retry
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="access-map-canvas-panel" aria-label="Permission map canvas">
      <div className="access-map-canvas-controls">
        <div className="access-map-canvas-summary-row">
          <span className="access-map-canvas-summary">
            Directional map: {formatCategoryCount(layout.renderedTileCount)}
            {layout.softCapTriggered ? ` of ${formatCategoryCount(layout.totalNodeCount)}` : ''} tiles ·{' '}
            {formatCategoryCount(openBranchKeys.size)} open
          </span>
          <span className="access-map-edge-legend" aria-hidden="true">
            <span className="access-map-legend-item access-map-legend-item--access">Access</span>
            <span className="access-map-legend-item access-map-legend-item--context">Context</span>
          </span>
        </div>

        <div className="access-map-canvas-buttons">
          {onFoldAll && (
            <Button
              type="button"
              variant="secondary"
              size="compact"
              disabled={!hasExpandedState}
              onClick={() => {
                fittedCentreRef.current = null;
                activeAnchorNodeIdRef.current = null;
                onFoldAll();
              }}
            >
              <GitBranch size={16} aria-hidden="true" />
              <span>Fold all</span>
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="compact"
            ariaLabel="Zoom out"
            onClick={() => onZoomCentre(1 / 1.2)}
          >
            <ZoomOut size={16} aria-hidden="true" />
          </Button>
          <span className="access-map-zoom-readout" aria-live="polite">{zoomLabel}</span>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            ariaLabel="Zoom in"
            onClick={() => onZoomCentre(1.2)}
          >
            <ZoomIn size={16} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            ariaLabel="Fit map to view"
            onClick={fitCanvas}
          >
            <Maximize2 size={16} aria-hidden="true" />
            <span>Fit</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            ariaLabel="Reset zoom to 100%"
            onClick={resetToActualSize}
          >
            <RotateCcw size={16} aria-hidden="true" />
            <span>100%</span>
          </Button>
        </div>
      </div>

      {layout.softCapTriggered && (
        <div className="access-map-banner" role="status">
          {MAP_SOFT_CAP_BANNER}
        </div>
      )}

      <div
        ref={canvasRef}
        className={`access-map-stage${isPanning ? ' access-map-stage--panning' : ''}`}
        role="region"
        aria-label="Directional permission map canvas"
        tabIndex={0}
        onKeyDown={handleStageKeyDown}
        onScroll={(event) => {
          if (event.currentTarget.scrollLeft !== 0 || event.currentTarget.scrollTop !== 0) {
            event.currentTarget.scrollLeft = 0;
            event.currentTarget.scrollTop = 0;
          }
        }}
      >
        {layout.tiles.length === 0 ? (
          <div className="access-map-empty">
            Pick a person, connector, agent, group or object above to start exploring its incoming and outgoing connections.
          </div>
        ) : (
          <div
            className="access-map-plane"
            data-world-width={layout.width}
            data-world-height={layout.height}
            style={{
              width: `${layout.width}px`,
              height: `${layout.height}px`,
              transform: `translate(${camera.offsetX}px, ${camera.offsetY}px) scale(${camera.scale})`,
            }}
          >
            <svg
              className="access-map-edges"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              <defs>
                {ACCESS_MAP_BRANCH_COLOR_GROUPS.map((group) => (
                  <marker
                    key={group}
                    id={`access-map-edge-arrow-${group}`}
                    viewBox="0 0 10 10"
                    refX="8"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto"
                  >
                    <path d="M 0 1 L 10 5 L 0 9 z" className="access-map-edge-arrow-head" data-color-group={group} />
                  </marker>
                ))}
                <marker
                  id="access-map-loopback-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" className="access-map-loopback-arrow-head" />
                </marker>
                <marker
                  id="access-map-path-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" className="access-map-path-arrow-head" />
                </marker>
                <marker
                  id="access-map-sim-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" className="access-map-sim-arrow-head" />
                </marker>
              </defs>
              {layout.edges.map((edge) => {
                if (edge.isLoopback) {
                  return (
                    <path
                      key={edge.edge.id}
                      d={edge.path}
                      className="access-map-edge access-map-edge--loopback"
                      data-loopback="true"
                      data-edge-from={edge.edge.from}
                      data-edge-to={edge.edge.to}
                      markerEnd="url(#access-map-loopback-arrow)"
                    />
                  );
                }
                if (edge.simulationEdgeKind) {
                  const simEdgeClass = edge.simulationEdgeKind === 'proposed'
                    ? 'access-map-edge access-map-edge--simulation-proposed'
                    : 'access-map-edge access-map-edge--simulation-gain';
                  return (
                    <path
                      key={edge.edge.id}
                      d={edge.path}
                      className={simEdgeClass}
                      strokeDasharray={edge.simulationEdgeKind === 'proposed' ? '6 4' : '4 4'}
                      data-simulation-link={edge.simulationEdgeKind}
                      data-edge-from={edge.edge.from}
                      data-edge-to={edge.edge.to}
                      markerEnd={edge.simulationEdgeKind === 'proposed' ? 'url(#access-map-sim-arrow)' : undefined}
                    />
                  );
                }
                const isPathRibbon = pathEdgeIds.has(edge.edge.id);
                const isContext = edge.accessSemantic === 'context';
                const touchesFocus = mapState.focusId !== null
                  && (edge.edge.from === mapState.focusId || edge.edge.to === mapState.focusId);
                const touchesHover = hoveredId !== null
                  && (edge.edge.from === hoveredId || edge.edge.to === hoveredId);
                const edgeClass = isPathRibbon
                  ? 'access-map-edge access-map-edge--path-ribbon'
                  : [
                      'access-map-edge',
                      isContext ? 'access-map-edge--context' : 'access-map-edge--access',
                      touchesFocus || touchesHover ? 'access-map-edge--lit' : '',
                      pathEdgeIds.size > 0 ? 'access-map-edge--dimmed' : '',
                    ].filter(Boolean).join(' ');
                return (
                  <path
                    key={edge.edge.id}
                    d={edge.path}
                    className={edgeClass}
                    strokeDasharray={isContext && !isPathRibbon ? '5 4' : undefined}
                    data-path-active={isPathRibbon ? 'true' : 'false'}
                    data-semantic={edge.accessSemantic ?? 'access'}
                    data-color-group={edge.colorGroup ?? 'work'}
                    data-edge-from={edge.edge.from}
                    data-edge-to={edge.edge.to}
                    markerEnd={isPathRibbon ? 'url(#access-map-path-arrow)' : `url(#access-map-edge-arrow-${edge.colorGroup ?? 'work'})`}
                  >
                    {edge.label ? <title>{edge.label}</title> : null}
                  </path>
                );
              })}
            </svg>

            {layout.tiles.map((tile) => {
              const { entry, x, y, w, h, groupInfo, inBranches, outBranches } = tile;
              const node = entry.node;
              const meta = kindMetaOf(node.kind);
              const KindIcon = meta.icon;
              const isSeed = node.id === mapState.centreId;
              const isFocused = node.id === mapState.focusId;
              const isLoopbackMember = loopbackEndpointIds.has(node.id);
              const isLoopbackTarget = loopback?.targetNodeId === node.id || activePathTargetId === node.id;
              const isPathActiveTile = pathNodeIds.has(node.id);
              const simRole = tile.simulationRole ?? null;
              const simCat = tile.simulationCategory ?? null;
              const pageLink = simRole === 'gained-category' || Boolean(node.attrs?.synthetic)
                ? null
                : accessMapNodePageLink(node, viewer);
              const isGroup = groupInfo !== null;
              const hasPorts = simRole !== 'gained-category' && simRole !== 'ghost'
                && (inBranches.length > 0 || outBranches.length > 0);

              return (
                <article
                  key={node.id}
                  data-node-id={node.id}
                  data-node-kind={node.kind}
                  data-kind-family={meta.tone}
                  data-seed={isSeed ? 'true' : 'false'}
                  data-focused={isFocused ? 'true' : 'false'}
                  data-loopback={isLoopbackMember ? 'true' : 'false'}
                  data-path-active={isPathActiveTile ? 'true' : 'false'}
                  data-column-offset={tile.columnOffset}
                  data-simulation-role={simRole ?? undefined}
                  data-simulation-category-type={simCat?.type}
                  className={[
                    'access-map-tile',
                    isGroup ? 'access-map-group-container' : '',
                    isSeed ? 'access-map-tile--seed' : '',
                    isFocused ? 'access-map-tile--focused' : '',
                    isLoopbackMember ? 'access-map-tile--loopback' : '',
                    isPathActiveTile ? 'access-map-tile--path-active' : '',
                    pathNodeIds.size > 0 && !isPathActiveTile ? 'access-map-tile--dimmed' : '',
                    simRole === 'candidate' ? 'access-map-tile--simulation-candidate' : '',
                    simRole === 'gained-category' ? 'access-map-tile--simulation-category' : '',
                    simRole === 'ghost' ? 'access-map-tile--simulation-ghost' : '',
                  ].filter(Boolean).join(' ')}
                  style={{ left: `${x}px`, top: `${y}px`, width: `${w}px`, minHeight: `${h}px` }}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => setHoveredId((prev) => (prev === node.id ? null : prev))}
                  onClick={(event) => {
                    const target = event.target as HTMLElement | null;
                    if (target?.closest('a, button')) return;
                    onFocusNode(node.id);
                  }}
                >
                  <div className="access-map-tile-header">
                    <span className="access-map-kind-pill" data-kind-family={meta.tone}>
                      <KindIcon size={16} aria-hidden="true" />
                      <span>{meta.label}</span>
                    </span>
                    <div className="access-map-tile-badges">
                      {isSeed && <span className="access-map-seed-badge">Centre</span>}
                      {simRole === 'candidate' && <span className="access-map-sim-badge">Candidate</span>}
                      {simRole === 'gained-category' && <span className="access-map-sim-badge">Simulated</span>}
                      {simRole === 'ghost' && <span className="access-map-sim-badge">Ghost</span>}
                      {entry.hop > 0 && <span className="access-map-hop-badge">hop {entry.hop}</span>}
                    </div>
                  </div>

                  <div className="access-map-tile-title-row">
                    {pageLink ? (
                      <a
                        className="access-map-tile-link"
                        href={routeHref(pageLink.path)}
                        aria-label={pageLink.accessibleName}
                        draggable={false}
                        onFocus={() => onFocusNode(node.id)}
                        onClick={(event) => openInPlace(event, () => onNavigatePath(pageLink.path))}
                      >
                        {node.label}
                      </a>
                    ) : (
                      <button
                        type="button"
                        className="access-map-tile-select"
                        onClick={() => onFocusNode(node.id)}
                      >
                        {node.label}
                      </button>
                    )}
                  </div>

                  {isGroup && groupInfo && (
                    <div className="access-map-group-members" aria-label={`Admitted members of ${node.label}`}>
                      {groupInfo.memberChips.length === 0 ? (
                        <span className="access-map-group-empty">
                          {groupInfo.admittedTotalCount === 0 ? 'No visible members' : ''}
                        </span>
                      ) : (
                        <div className="access-map-group-chip-list">
                          {groupInfo.memberChips.map((member) => {
                            const mMeta = kindMetaOf(member.kind);
                            const MemberIcon = mMeta.icon;
                            return (
                              <button
                                key={member.id}
                                type="button"
                                className="access-map-member-chip"
                                data-kind-family={mMeta.tone}
                                onClick={() => onFocusNode(member.id)}
                              >
                                <MemberIcon size={16} aria-hidden="true" />
                                <span className="access-map-member-name">{member.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                      {groupInfo.overflowCount > 0 && (
                        <button
                          type="button"
                          className="access-map-group-more"
                          onClick={() => {
                            anchorTileNode(node.id);
                            if (onExpandGroupMembers) onExpandGroupMembers(node.id);
                            else onExpandNode(node.id);
                          }}
                        >
                          <Users size={16} aria-hidden="true" />
                          <span>+ {formatCategoryCount(groupInfo.overflowCount)} more</span>
                        </button>
                      )}
                    </div>
                  )}

                  {entry.labelOnlySubjects.length > 0 && (
                    <div className="access-map-label-chips" aria-label="Compartment subjects (label only)">
                      {entry.labelOnlySubjects.map((subj, idx) => (
                        <span key={`${node.id}-subj-${idx}`} className="access-map-label-chip">
                          {subj.subjectKindLabel}: {subj.label} ({subj.operation})
                        </span>
                      ))}
                    </div>
                  )}

                  {simCat && !simulation?.summary.numbersOnly && onExpandSimulationCategory && (
                    <div className="access-map-sim-cat-controls" role="group" aria-label={`Expand ${simCat.label}`}>
                      <button
                        type="button"
                        className="access-map-tile-action-btn"
                        disabled={busy || simCat.loading}
                        onClick={() => onExpandSimulationCategory(simCat.type, 10)}
                      >
                        10
                      </button>
                      <button
                        type="button"
                        className="access-map-tile-action-btn"
                        disabled={busy || simCat.loading}
                        onClick={() => onExpandSimulationCategory(simCat.type, 100)}
                      >
                        100
                      </button>
                      <button
                        type="button"
                        className="access-map-tile-action-btn"
                        disabled={busy || simCat.loading}
                        onClick={() => onExpandSimulationCategory(simCat.type, 'all')}
                      >
                        All
                      </button>
                      {simCat.hasMore && onMoreSimulationItems && (() => {
                        const catObj = simulation?.gainedCategories.find((c) => c.type === simCat.type);
                        const cursor = catObj?.nextCursor;
                        return cursor ? (
                          <button
                            type="button"
                            className="access-map-tile-action-btn"
                            disabled={busy || simCat.loading}
                            onClick={() => onMoreSimulationItems(simCat.type, cursor)}
                          >
                            + More
                          </button>
                        ) : null;
                      })()}
                    </div>
                  )}

                  {hasPorts && (
                    <div
                      className={`access-map-ports${inBranches.length === 0 || outBranches.length === 0 ? ' access-map-ports--single' : ''}`}
                      aria-label={`Branches for ${node.label}`}
                    >
                      {inBranches.length > 0 && (
                        <div className="access-map-port-col access-map-port-col--in">
                          <div className="access-map-port-heading">← Incoming</div>
                          {inBranches.map((branch) => renderBranchControl(branch, node.id))}
                        </div>
                      )}
                      {outBranches.length > 0 && (
                        <div className="access-map-port-col access-map-port-col--out">
                          <div className="access-map-port-heading">Outgoing →</div>
                          {outBranches.map((branch) => renderBranchControl(branch, node.id))}
                        </div>
                      )}
                    </div>
                  )}

                  {simRole !== 'gained-category' && simRole !== 'ghost' && (
                    <div className="access-map-tile-actions">
                      <button
                        type="button"
                        className="access-map-tile-action-btn"
                        onClick={() => onFocusNode(node.id)}
                      >
                        Inspect
                      </button>
                      {(!onToggleBranch || !branchesByNode.has(node.id)) && entry.hop < ACCESS_MAP_MAX_HOPS && (
                        <button
                          type="button"
                          className="access-map-tile-action-btn"
                          disabled={busy}
                          aria-label={`Expand ${node.label}`}
                          onClick={() => {
                            anchorTileNode(node.id);
                            onExpandNode(node.id);
                          }}
                        >
                          Expand
                        </button>
                      )}
                      {(!onToggleBranch || !branchesByNode.has(node.id)) && entry.expanded && !isSeed && (
                        <button
                          type="button"
                          className="access-map-tile-action-btn"
                          aria-label={`Fold ${node.label}`}
                          onClick={() => {
                            anchorTileNode(node.id);
                            onFoldNode(node.id);
                          }}
                        >
                          Fold
                        </button>
                      )}
                      {isLoopbackEligibleNodeKind(node.kind) && onLoopback && (
                        <button
                          type="button"
                          className="access-map-tile-action-btn"
                          disabled={busy || !canRunLoopback}
                          aria-label={`Why can I see ${node.label}?`}
                          aria-pressed={isLoopbackTarget}
                          onClick={() => (isLoopbackTarget && onClearLoopback ? onClearLoopback() : onLoopback(node.id))}
                        >
                          Why can I see this?
                        </button>
                      )}
                      {isLoopbackEligibleNodeKind(node.kind) && onRequirements && (
                        <button
                          type="button"
                          className="access-map-tile-action-btn"
                          disabled={busy}
                          aria-label={`What would it take for ${node.label}?`}
                          aria-pressed={activeRequirementsTargetId === node.id}
                          onClick={() => onRequirements(node.id)}
                        >
                          What would it take?
                        </button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}

            {layout.overflowAggregate && (
              <div
                className="map-aggregate map-aggregate--project access-map-aggregate-tile"
                data-testid="access-map-soft-cap-aggregate"
                style={{
                  left: `${layout.overflowAggregate.x}px`,
                  top: `${layout.overflowAggregate.y}px`,
                  width: `${layout.overflowAggregate.w}px`,
                  height: `${layout.overflowAggregate.h}px`,
                }}
              >
                <MapAggregateCard
                  facts={layout.overflowAggregate.facts}
                  internal={layout.overflowAggregate.internal}
                  selected={false}
                  onSelect={() => onFocusNode(mapState.centreId ?? '')}
                  passive
                />
              </div>
            )}
          </div>
        )}
      </div>

      <div className="access-map-canvas-footer">
        Drag to pan · Scroll or pinch to zoom · Arrows / + / - / F · Select a title for details
      </div>
    </section>
  );
};
