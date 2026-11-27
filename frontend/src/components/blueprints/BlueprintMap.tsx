import { useCallback, useMemo, useState } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { computeMapRoutes } from '../map/computeMapRoutes';
import {
  LAYOUT_METRICS,
  UNPHASED_BAND,
  layoutHorizontal,
  type Box,
  type MapEdge,
  type PlacedTile,
} from '../map/mapGraphModel';
import { useMapCanvasControls } from '../map/useMapCanvasControls';
import { useMapMeasurements } from '../map/useMapMeasurements';
import { clampScale, SCALE_MIN } from '../map/useMapViewState';
import type { BlueprintDocument } from '../../types/blueprint';
import {
  blueprintBands,
  blueprintToMapGraph,
  type BlueprintBandMeta,
} from './blueprintToMapGraph';
import type { BlueprintTileResolvedOverlay } from './blueprintUseModel';
import { BlueprintTaskTile } from './BlueprintTaskTile';
import './BlueprintMap.css';

export interface BlueprintMapProps {
  document: BlueprintDocument;
  selectedKey: string | null;
  readOnly?: boolean;
  highlightedNodeKeys?: ReadonlySet<string>;
  nodeErrors?: ReadonlyMap<string, string>;
  mustFillCounts?: ReadonlyMap<string, number>;
  resolvedOverlays?: ReadonlyMap<string, BlueprintTileResolvedOverlay>;
  resolvedTitles?: ReadonlyMap<string, string>;
  cycleError?: string | null;
  onClearCycleError?: () => void;
  onSelectNode: (key: string) => void;
  onAddTask?: (phaseKey: string | null) => void;
  onAddGate?: (phaseKey: string | null) => void;
  pickingArm?: { gateKey: string; armKey: string; tasks: ReadonlyArray<string> } | null;
  onToggleArmTask?: (taskKey: string) => void;
  onCancelArmPicking?: () => void;
  onAddAfter?: (afterKey: string) => void;
  onAddDependency?: (taskKey: string, dependsOnKey: string) => void;
  onRemoveDependency?: (taskKey: string, dependsOnKey: string) => void;
  onMoveNodeToPhase?: (nodeKey: string, phaseKey: string | null) => void;
  onAddPhase?: () => void;
  onRenamePhase?: (phaseKey: string, name: string) => void;
  onReorderPhase?: (phaseKey: string, direction: 'up' | 'down') => void;
  onDeletePhase?: (phaseKey: string) => void;
}

interface PlacedBlueprintBand {
  band: BlueprintBandMeta;
  box: Box;
  tiles: PlacedTile[];
}

const BAND_HEADER_H = 52;
const BAND_MIN_H = 152;
const BAND_MIN_W = 520;
const BAND_GAP_Y = 20;
const CANVAS_PAD = 24;

export function BlueprintMap({
  document,
  selectedKey,
  readOnly = false,
  highlightedNodeKeys,
  nodeErrors,
  mustFillCounts,
  resolvedOverlays,
  resolvedTitles,
  cycleError = null,
  onClearCycleError,
  onSelectNode,
  onAddTask,
  onAddGate,
  pickingArm = null,
  onToggleArmTask,
  onCancelArmPicking,
  onAddAfter,
  onAddDependency,
  onRemoveDependency,
  onMoveNodeToPhase,
  onAddPhase,
  onRenamePhase,
  onReorderPhase,
  onDeletePhase,
}: BlueprintMapProps) {
  const [view, setView] = useState({ scale: 1, offsetX: 0, offsetY: 0 });
  const [connectingFrom, setConnectingFrom] = useState<string | null>(null);
  const [draggingNodeKey, setDraggingNodeKey] = useState<string | null>(null);
  const [editingPhaseKey, setEditingPhaseKey] = useState<string | null>(null);
  const [phaseDraftName, setPhaseDraftName] = useState('');

  const zoomBy = useCallback((factor: number, anchor: { x: number; y: number }) => {
    setView(prev => {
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
    setView(prev => ({
      ...prev,
      offsetX: prev.offsetX + dx,
      offsetY: prev.offsetY + dy,
    }));
  }, []);

  const { sizes, measure } = useMapMeasurements();
  const {
    hoveredId,
    setHoveredId,
    canvasRef,
    viewport,
    isPanning,
    onZoomCentre,
  } = useMapCanvasControls({ zoomBy, panBy });

  const graph = useMemo(() => blueprintToMapGraph(document), [document]);
  const gateInfoByKey = useMemo(() => {
    const map = new Map<string, { decider: string; armCount: number }>();
    for (const gate of document.humanGates ?? []) {
      const key = String(gate.key ?? '');
      if (!key) continue;
      map.set(key, {
        decider: typeof gate.decider === 'string' ? gate.decider : '',
        armCount: Array.isArray(gate.arms) ? gate.arms.length : 0,
      });
    }
    return map;
  }, [document.humanGates]);
  const bands = useMemo(() => blueprintBands(document), [document]);
  const baseLayout = useMemo(() => layoutHorizontal(graph, sizes), [graph, sizes]);

  const { placedBands, placedTiles, tileById, canvasWidth, canvasHeight } = useMemo(() => {
    const rawTiles = baseLayout.elements.filter((el): el is PlacedTile => el.kind === 'tile');
    const tilesByBandId = new Map<string, PlacedTile[]>();
    for (const tile of rawTiles) {
      const bandId = tile.node.phaseId ?? UNPHASED_BAND;
      const list = tilesByBandId.get(bandId);
      if (list) list.push(tile);
      else tilesByBandId.set(bandId, [tile]);
    }

    const maxTileRight = rawTiles.length
      ? Math.max(...rawTiles.map(t => t.x + t.w)) + LAYOUT_METRICS.bandPadX
      : CANVAS_PAD + BAND_MIN_W;
    const minTileLeft = rawTiles.length
      ? Math.min(...rawTiles.map(t => t.x))
      : CANVAS_PAD + LAYOUT_METRICS.bandPadX;
    const bandWidth = Math.max(BAND_MIN_W, maxTileRight - CANVAS_PAD);

    const outBands: PlacedBlueprintBand[] = [];
    const outTiles: PlacedTile[] = [];
    const byId = new Map<string, PlacedTile>();
    let cursorY = CANVAS_PAD;

    for (const band of bands) {
      const bandTiles = tilesByBandId.get(band.id) ?? [];
      const minY = bandTiles.length ? Math.min(...bandTiles.map(t => t.y)) : 0;
      const maxY = bandTiles.length ? Math.max(...bandTiles.map(t => t.y + t.h)) : 0;
      const contentH = bandTiles.length ? (maxY - minY) + LAYOUT_METRICS.bandPadY * 2 : 0;
      const bandH = Math.max(BAND_MIN_H, BAND_HEADER_H + contentH);
      const targetStartY = cursorY + BAND_HEADER_H + LAYOUT_METRICS.bandPadY;

      const shiftedTiles: PlacedTile[] = bandTiles.map(tile => {
        const shifted: PlacedTile = {
          ...tile,
          x: CANVAS_PAD + LAYOUT_METRICS.bandPadX + (tile.x - minTileLeft),
          y: targetStartY + (tile.y - minY),
        };
        outTiles.push(shifted);
        byId.set(shifted.id, shifted);
        return shifted;
      });

      outBands.push({
        band,
        box: { x: CANVAS_PAD, y: cursorY, w: bandWidth, h: bandH },
        tiles: shiftedTiles,
      });
      cursorY += bandH + BAND_GAP_Y;
    }

    return {
      placedBands: outBands,
      placedTiles: outTiles,
      tileById: byId,
      canvasWidth: bandWidth + CANVAS_PAD * 2,
      canvasHeight: Math.max(360, cursorY + CANVAS_PAD),
    };
  }, [baseLayout, bands]);

  const edgeRoutes = useMemo(() => {
    const requests = graph.edges
      .map(edge => {
        const source = tileById.get(edge.to);
        const target = tileById.get(edge.from);
        if (!source || !target) return null;
        return {
          key: JSON.stringify([edge.kind, edge.from, edge.to]),
          source,
          target,
          mode: 'flow' as const,
        };
      })
      .filter((req): req is NonNullable<typeof req> => req !== null);

    if (!requests.length) return new Map<string, { d: string; clipped: boolean }>();
    const results = computeMapRoutes({
      requests,
      obstacles: placedTiles,
      envelope: { x: 0, y: 0, w: canvasWidth, h: canvasHeight },
      organization: 'horizontal',
      scale: view.scale,
    });
    return new Map(results.map(item => [item.key, item.route]));
  }, [graph.edges, tileById, placedTiles, canvasWidth, canvasHeight, view.scale]);

  const fitView = useCallback(() => {
    if (!viewport.width || !viewport.height) {
      setView({ scale: 1, offsetX: 0, offsetY: 0 });
      return;
    }
    const nextScale = clampScale(
      Math.min(
        (viewport.width * 0.9) / Math.max(1, canvasWidth),
        (viewport.height * 0.9) / Math.max(1, canvasHeight),
      ),
      SCALE_MIN,
    );
    setView({
      scale: nextScale,
      offsetX: Math.max(0, (viewport.width - canvasWidth * nextScale) / 2),
      offsetY: Math.max(0, (viewport.height - canvasHeight * nextScale) / 2),
    });
  }, [viewport, canvasWidth, canvasHeight]);

  const completeConnection = useCallback((targetKey: string) => {
    if (!connectingFrom || connectingFrom === targetKey) {
      setConnectingFrom(null);
      return;
    }
    onAddDependency?.(targetKey, connectingFrom);
    setConnectingFrom(null);
  }, [connectingFrom, onAddDependency]);

  const declaredPhasesCount = document.phases?.length ?? 0;

  const describeEdge = (edge: MapEdge) => {
    if (edge.kind === 'implicit-gate') {
      return `Implicit gate link: ${edge.from} waits on gate ${edge.to} (read-only)`;
    }
    return `Remove dependency: ${edge.from} depends on ${edge.to}`;
  };

  return (
    <section className="blueprint-map" aria-label="Blueprint map">
      <div className="blueprint-map-toolbar">
        <div className="blueprint-map-toolbar-group">
          <IconButton
            icon={<Minus size={16} />}
            ariaLabel="Zoom out"
            onClick={() => onZoomCentre(0.8)}
          />
          <IconButton
            icon={<Plus size={16} />}
            ariaLabel="Zoom in"
            onClick={() => onZoomCentre(1.25)}
          />
          <IconButton
            icon={<Maximize2 size={16} />}
            ariaLabel="Fit view"
            onClick={fitView}
          />
        </div>
        {!readOnly && (
          <div className="blueprint-map-toolbar-group">
            <Button variant="primary" size="compact" onClick={() => onAddTask?.(null)}>
              + Task
            </Button>
            {onAddGate ? (
              <Button variant="secondary" size="compact" onClick={() => onAddGate(null)}>
                + Gate
              </Button>
            ) : null}
            <Button variant="secondary" size="compact" onClick={() => onAddPhase?.()}>
              + Phase
            </Button>
          </div>
        )}
        {connectingFrom ? (
          <div className="blueprint-map-connect-banner" role="status">
            <span>Linking from <strong>{connectingFrom}</strong> — choose a downstream task</span>
            <Button variant="secondary" size="compact" onClick={() => setConnectingFrom(null)}>
              Cancel link
            </Button>
          </div>
        ) : null}
        {pickingArm ? (
          <div className="blueprint-map-connect-banner" role="status">
            <span>
              Picking tasks for <strong>{pickingArm.gateKey}</strong> arm{' '}
              <strong>{pickingArm.armKey}</strong> — click a task tile
            </span>
            <Button variant="secondary" size="compact" onClick={() => onCancelArmPicking?.()}>
              Done picking
            </Button>
          </div>
        ) : null}
      </div>

      {cycleError ? (
        <div className="blueprint-map-alert" role="alert">
          <span>{cycleError}</span>
          {onClearCycleError ? (
            <Button variant="secondary" size="compact" onClick={onClearCycleError}>
              Dismiss
            </Button>
          ) : null}
        </div>
      ) : null}

      <div
        ref={canvasRef}
        className={`blueprint-map-canvas${isPanning ? ' blueprint-map-canvas--panning' : ''}`}
        tabIndex={0}
        role="region"
        aria-label="Blueprint workflow canvas"
      >
        <div
          className="blueprint-map-plane"
          style={{
            width: canvasWidth,
            height: canvasHeight,
            transform: `translate(${view.offsetX}px, ${view.offsetY}px) scale(${view.scale})`,
            transformOrigin: '0 0',
          }}
        >
          {placedBands.map(({ band, box }) => {
            const declaredIndex = band.key
              ? (document.phases ?? []).findIndex(p => String(p.key) === band.key)
              : -1;
            const isRenaming = band.key !== null && editingPhaseKey === band.key;

            return (
              <section
                key={band.id}
                className={`blueprint-map-band${band.isUnphased ? ' blueprint-map-band--unphased' : ''}`}
                data-phase-band={band.key ?? UNPHASED_BAND}
                aria-label={band.name}
                style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
                onDragOver={event => {
                  if (!readOnly) event.preventDefault();
                }}
                onDrop={event => {
                  if (readOnly) return;
                  const droppedNode =
                    event.dataTransfer?.getData('application/x-blueprint-node') || draggingNodeKey;
                  if (droppedNode) {
                    event.preventDefault();
                    onMoveNodeToPhase?.(droppedNode, band.key);
                    setDraggingNodeKey(null);
                  }
                }}
              >
                <header className="blueprint-map-band-header">
                  <div className="blueprint-map-band-title">
                    {isRenaming ? (
                      <form
                        className="blueprint-map-rename-form"
                        onSubmit={event => {
                          event.preventDefault();
                          if (band.key) onRenamePhase?.(band.key, phaseDraftName);
                          setEditingPhaseKey(null);
                        }}
                      >
                        <input
                          aria-label={`Phase name for ${band.name}`}
                          value={phaseDraftName}
                          onChange={event => setPhaseDraftName(event.target.value)}
                        />
                        <Button type="submit" variant="primary" size="compact">
                          Save
                        </Button>
                        <Button
                          variant="secondary"
                          size="compact"
                          onClick={() => setEditingPhaseKey(null)}
                        >
                          Cancel
                        </Button>
                      </form>
                    ) : (
                      <>
                        <h2>{band.name}</h2>
                        {band.bindingLabel ? (
                          <span className="blueprint-map-binding-badge">{band.bindingLabel}</span>
                        ) : null}
                      </>
                    )}
                  </div>
                  {!readOnly && (
                    <div className="blueprint-map-band-controls">
                      <Button
                        variant="secondary"
                        size="compact"
                        ariaLabel={`Add task to ${band.name}`}
                        onClick={() => onAddTask?.(band.key)}
                      >
                        + Task
                      </Button>
                      {onAddGate ? (
                        <Button
                          variant="secondary"
                          size="compact"
                          ariaLabel={`Add gate to ${band.name}`}
                          onClick={() => onAddGate(band.key)}
                        >
                          + Gate
                        </Button>
                      ) : null}
                      {!band.isUnphased && band.key ? (
                        <>
                          <Button
                            variant="secondary"
                            size="compact"
                            ariaLabel={`Rename phase ${band.name}`}
                            onClick={() => {
                              setEditingPhaseKey(band.key);
                              setPhaseDraftName(band.name);
                            }}
                          >
                            Rename
                          </Button>
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={declaredIndex <= 0}
                            ariaLabel={`Move phase ${band.name} up`}
                            onClick={() => onReorderPhase?.(band.key!, 'up')}
                          >
                            Up
                          </Button>
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={declaredIndex < 0 || declaredIndex >= declaredPhasesCount - 1}
                            ariaLabel={`Move phase ${band.name} down`}
                            onClick={() => onReorderPhase?.(band.key!, 'down')}
                          >
                            Down
                          </Button>
                          <Button
                            variant="danger"
                            size="compact"
                            ariaLabel={`Delete phase ${band.name}`}
                            onClick={() => onDeletePhase?.(band.key!)}
                          >
                            Delete phase
                          </Button>
                        </>
                      ) : null}
                    </div>
                  )}
                </header>
                {band.isUnphased && placedTiles.filter(t => t.node.phaseId === null).length === 0 ? (
                  <p className="blueprint-map-band-empty">
                    {band.bindingLabel
                      ? `${band.bindingLabel} — drop or add Tasks here.`
                      : 'Drop or add unphased Tasks here.'}
                  </p>
                ) : null}
              </section>
            );
          })}

          <svg
            className="blueprint-map-edges"
            width={canvasWidth}
            height={canvasHeight}
            aria-hidden="true"
          >
            {graph.edges.map(edge => {
              const route = edgeRoutes.get(JSON.stringify([edge.kind, edge.from, edge.to]));
              if (!route) return null;
              const isImplicit = edge.kind === 'implicit-gate';
              const hovered = hoveredId === edge.from || hoveredId === edge.to;
              return (
                <g key={`${edge.kind}:${edge.from}:${edge.to}`}>
                  <path
                    d={route.d}
                    className={`blueprint-map-edge blueprint-map-edge--${edge.kind}${hovered ? ' blueprint-map-edge--hovered' : ''}`}
                    data-edge-kind={edge.kind}
                    data-edge-from={edge.from}
                    data-edge-to={edge.to}
                    strokeDasharray={isImplicit ? '4 4' : undefined}
                    fill="none"
                  >
                    <title>{describeEdge(edge)}</title>
                  </path>
                  {!readOnly && !isImplicit && (
                    <path
                      d={route.d}
                      className="blueprint-map-edge-hit"
                      data-remove-edge={`${edge.from}->${edge.to}`}
                      fill="none"
                      onClick={() => onRemoveDependency?.(edge.from, edge.to)}
                    >
                      <title>{describeEdge(edge)}</title>
                    </path>
                  )}
                </g>
              );
            })}
          </svg>

          {placedTiles.map(tile => (
            <div
              key={tile.id}
              ref={el => measure(tile.id, el, true)}
              className="blueprint-map-tile-slot"
              style={{ left: tile.x, top: tile.y }}
            >
              <BlueprintTaskTile
                node={
                  resolvedTitles?.get(tile.id)
                    ? { ...tile.node, title: resolvedTitles.get(tile.id)! }
                    : tile.node
                }
                selected={selectedKey === tile.id}
                connectingFrom={connectingFrom}
                readOnly={readOnly}
                highlighted={Boolean(highlightedNodeKeys?.has(tile.id))}
                validationError={nodeErrors?.get(tile.id) ?? null}
                mustFillCount={mustFillCounts?.get(tile.id) ?? 0}
                resolvedOverlay={resolvedOverlays?.get(tile.id) ?? null}
                gateInfo={gateInfoByKey.get(tile.id) ?? null}
                pickingArm={pickingArm}
                onToggleArmTask={onToggleArmTask}
                onSelect={onSelectNode}
                onAddAfter={onAddAfter}
                onStartConnect={key => {
                  onClearCycleError?.();
                  setConnectingFrom(key);
                }}
                onCompleteConnect={completeConnection}
                onCancelConnect={() => setConnectingFrom(null)}
                onHover={setHoveredId}
                onDragStartNode={setDraggingNodeKey}
              />
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
