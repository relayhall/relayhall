import { useMemo } from 'react';
import type { BlueprintDocument } from '../../types/blueprint';
import { LAYOUT_METRICS, UNPHASED_BAND, layoutHorizontal, type PlacedTile } from '../map/mapGraphModel';
import { blueprintBands, blueprintToMapGraph } from './blueprintToMapGraph';

export interface BlueprintMapThumbnailProps {
  document?: BlueprintDocument | null;
  className?: string;
}

interface ThumbNodeRect {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  isGate: boolean;
}

interface ThumbEdgeLine {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  isImplicit: boolean;
}

/**
 * Compact, static (`aria-hidden="true"`) SVG map preview for Blueprint browse tiles.
 * Computes geometry from `blueprintToMapGraph` and `blueprintBands` without interactive
 * controls or resize listeners.
 */
export function BlueprintMapThumbnail({ document, className }: BlueprintMapThumbnailProps) {
  const scene = useMemo(() => {
    if (!document) return null;
    const graph = blueprintToMapGraph(document);
    if (graph.nodes.length === 0 && (document.phases?.length ?? 0) === 0) {
      return null;
    }

    const bands = blueprintBands(document);
    const base = layoutHorizontal(graph, {});
    const rawTiles = base.elements.filter((el): el is PlacedTile => el.kind === 'tile');
    const tilesByBand = new Map<string, PlacedTile[]>();
    for (const tile of rawTiles) {
      const bandId = tile.node.phaseId ?? UNPHASED_BAND;
      const list = tilesByBand.get(bandId);
      if (list) list.push(tile);
      else tilesByBand.set(bandId, [tile]);
    }

    const pad = 16;
    const headerH = 28;
    const minBandW = 280;
    const minBandH = 88;
    const bandGapY = 14;
    const maxRight = rawTiles.length
      ? Math.max(...rawTiles.map(t => t.x + t.w)) + LAYOUT_METRICS.bandPadX
      : pad + minBandW;
    const minLeft = rawTiles.length
      ? Math.min(...rawTiles.map(t => t.x))
      : pad + LAYOUT_METRICS.bandPadX;
    const bandWidth = Math.max(minBandW, maxRight - pad);

    const bandRects: Array<{ id: string; x: number; y: number; w: number; h: number }> = [];
    const nodeRects: ThumbNodeRect[] = [];
    const byId = new Map<string, ThumbNodeRect>();
    let cursorY = pad;

    for (const band of bands) {
      const bandTiles = tilesByBand.get(band.id) ?? [];
      const minY = bandTiles.length ? Math.min(...bandTiles.map(t => t.y)) : 0;
      const maxY = bandTiles.length ? Math.max(...bandTiles.map(t => t.y + t.h)) : 0;
      const contentH = bandTiles.length ? (maxY - minY) + LAYOUT_METRICS.bandPadY * 2 : 0;
      const bandH = Math.max(minBandH, headerH + contentH);
      const startY = cursorY + headerH + LAYOUT_METRICS.bandPadY;

      bandRects.push({ id: band.id, x: pad, y: cursorY, w: bandWidth, h: bandH });
      for (const tile of bandTiles) {
        const rect: ThumbNodeRect = {
          id: tile.id,
          x: pad + LAYOUT_METRICS.bandPadX + (tile.x - minLeft),
          y: startY + (tile.y - minY),
          w: tile.w,
          h: tile.h,
          isGate: tile.node.nodeKind === 'gate',
        };
        nodeRects.push(rect);
        byId.set(rect.id, rect);
      }
      cursorY += bandH + bandGapY;
    }

    const edges: ThumbEdgeLine[] = [];
    for (const edge of graph.edges) {
      const source = byId.get(edge.to);
      const target = byId.get(edge.from);
      if (!source || !target) continue;
      edges.push({
        key: `${edge.kind}:${edge.from}:${edge.to}`,
        x1: source.x + source.w,
        y1: source.y + source.h / 2,
        x2: target.x,
        y2: target.y + target.h / 2,
        isImplicit: edge.kind === 'implicit-gate',
      });
    }

    return {
      width: Math.max(1, bandWidth + pad * 2),
      height: Math.max(120, cursorY + pad),
      bandRects,
      nodeRects,
      edges,
    };
  }, [document]);

  return (
    <div
      className={`blueprint-tile-thumbnail${scene ? '' : ' blueprint-tile-thumbnail--empty'}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      {scene ? (
        <svg
          className="blueprint-tile-thumbnail-svg"
          viewBox={`0 0 ${scene.width} ${scene.height}`}
          preserveAspectRatio="xMidYMid meet"
          focusable="false"
        >
          {scene.bandRects.map(band => (
            <rect
              key={band.id}
              x={band.x}
              y={band.y}
              width={band.w}
              height={band.h}
              rx={12}
              className="blueprint-tile-thumb-band"
            />
          ))}
          {scene.edges.map(edge => (
            <line
              key={edge.key}
              x1={edge.x1}
              y1={edge.y1}
              x2={edge.x2}
              y2={edge.y2}
              strokeDasharray={edge.isImplicit ? '6 6' : undefined}
              className={`blueprint-tile-thumb-edge${edge.isImplicit ? ' blueprint-tile-thumb-edge--implicit' : ''}`}
            />
          ))}
          {scene.nodeRects.map(node => (
            <rect
              key={node.id}
              x={node.x}
              y={node.y}
              width={node.w}
              height={node.h}
              rx={10}
              className={`blueprint-tile-thumb-node${node.isGate ? ' blueprint-tile-thumb-node--gate' : ''}`}
            />
          ))}
        </svg>
      ) : (
        <svg
          className="blueprint-tile-thumbnail-svg"
          viewBox="0 0 240 88"
          preserveAspectRatio="xMidYMid meet"
          focusable="false"
        >
          <rect x={12} y={12} width={216} height={64} rx={8} className="blueprint-tile-thumb-band" />
          <rect x={28} y={28} width={64} height={32} rx={6} className="blueprint-tile-thumb-node" />
          <line x1={92} y1={44} x2={148} y2={44} className="blueprint-tile-thumb-edge" />
          <rect x={148} y={28} width={64} height={32} rx={6} className="blueprint-tile-thumb-node" />
        </svg>
      )}
    </div>
  );
}