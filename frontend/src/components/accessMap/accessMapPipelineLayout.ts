import type { MapAggregateCardFacts } from '../map/MapAggregateCard';
import type { InternalRollup } from '../map/mapGraphModel';
import {
  PIPELINE_COLUMNS,
  branchColorGroupOf,
  kindMetaOf,
  type AccessMapBranchColorGroup,
  type PipelineColumnSpec,
} from './accessMapKindMeta';
import {
  ACCESS_MAP_GROUP_CHIP_LIMIT,
  ACCESS_MAP_SOFT_RENDER_CAP,
  formatCategoryCount,
  simulationCategoryHeadline,
  type AccessMapLoopbackEdge,
  edgeSemanticDescription,
  inferEdgeSemantic,
  type AccessMapBranchDTO,
  type AccessMapBranchSemantic,
  type AccessMapSimulationOverlayState,
  type AccessMapState,
  type CategorySummaryDTO,
  type GraphNodeEntry,
  type MapEdgeDTO,
  type MapNodeDTO,
  type MapNodeKind,
} from './accessMapModel';

export const STANDARD_TILE_W = 214;
export const STANDARD_TILE_H = 108;
export const GROUP_TILE_W = 252;
export const GROUP_BASE_H = 108;
export const GROUP_CHIP_ROW_H = 28;
export const AGGREGATE_TILE_W = 264;
export const AGGREGATE_TILE_H = 152;
export const TILE_GAP_X = 14;
export const TILE_GAP_Y = 14;
export const COLUMN_PAD_X = 14;
export const COLUMN_PAD_TOP = 56;
export const COLUMN_GAP_X = 30;
export const EMPTY_COLUMN_W = 136;
export const CANVAS_MARGIN = 16;

export interface GroupContainerInfo {
  memberChips: MapNodeDTO[];
  admittedTotalCount: number;
  overflowCount: number;
}

export type SimulationTileRole = 'candidate' | 'target' | 'gained-category' | 'ghost';

export interface SimulationCategoryTileInfo {
  type: string;
  label: string;
  count: number;
  headline: string;
  expandedCount: number;
  hasMore: boolean;
  loading?: boolean;
}

export interface PlacedAccessTile {
  entry: GraphNodeEntry;
  x: number;
  y: number;
  w: number;
  h: number;
  columnIndex: 0 | 1 | 2 | 3 | 4;
  groupInfo: GroupContainerInfo | null;
  simulationRole?: SimulationTileRole | null;
  simulationCategory?: SimulationCategoryTileInfo | null;
}

export interface PlacedPipelineColumn {
  spec: PipelineColumnSpec;
  x: number;
  y: number;
  w: number;
  h: number;
  totalNodes: number;
}

export interface PlacedAggregateOverflow {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  columnIndex: 0 | 1 | 2 | 3 | 4;
  overflowCount: number;
  facts: MapAggregateCardFacts;
  internal: InternalRollup;
}

export interface PlacedAccessEdge {
  edge: MapEdgeDTO;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  path: string;
  isLoopback?: boolean;
  simulationEdgeKind?: 'proposed' | 'gain';
  accessSemantic?: AccessMapBranchSemantic;
  colorGroup?: AccessMapBranchColorGroup;
  label?: string;
}

export interface PlacedAccessTreeTile {
  entry: GraphNodeEntry;
  x: number;
  y: number;
  w: number;
  h: number;
  columnOffset: number;
  inBranches: AccessMapBranchDTO[];
  outBranches: AccessMapBranchDTO[];
  groupInfo: GroupContainerInfo | null;
  simulationRole?: SimulationTileRole | null;
  simulationCategory?: SimulationCategoryTileInfo | null;
}

export interface AccessMapTreeLayout {
  tiles: PlacedAccessTreeTile[];
  overflowAggregate: PlacedAggregateOverflow | null;
  edges: PlacedAccessEdge[];
  width: number;
  height: number;
  renderedTileCount: number;
  totalNodeCount: number;
  softCapTriggered: boolean;
}

export interface AccessMapPipelineLayout {
  columns: PlacedPipelineColumn[];
  tiles: PlacedAccessTile[];
  overflowAggregate: PlacedAggregateOverflow | null;
  edges: PlacedAccessEdge[];
  width: number;
  height: number;
  renderedTileCount: number;
  totalNodeCount: number;
  softCapTriggered: boolean;
}

function buildGroupContainerInfo(
  groupNodeId: string,
  state: AccessMapState,
  categories: readonly CategorySummaryDTO[],
): GroupContainerInfo {
  const membersById = new Map<string, MapNodeDTO>();
  for (const edge of state.edges.values()) {
    if (edge.kind !== 'member-of' && edge.kind !== 'steward-of') continue;
    const peerId = edge.from === groupNodeId ? edge.to : edge.to === groupNodeId ? edge.from : null;
    if (!peerId) continue;
    const peerEntry = state.nodes.get(peerId);
    if (!peerEntry) continue;
    if (peerEntry.node.kind === 'account' || peerEntry.node.kind === 'connector' || peerEntry.node.kind === 'agent') {
      if (!membersById.has(peerId)) membersById.set(peerId, peerEntry.node);
    }
  }
  const allMembers = [...membersById.values()].sort((a, b) => a.label.localeCompare(b.label));
  const memberChips = allMembers.slice(0, ACCESS_MAP_GROUP_CHIP_LIMIT);

  // R2: overflow N must use the server-admitted count (from /categories when seed is this Group),
  // never a raw directory memberCount.
  let serverAdmittedTotal = allMembers.length;
  if (state.centreId === groupNodeId) {
    const memberCat = categories.find((c) => c.edgeKind === 'member-of');
    if (memberCat && memberCat.count > serverAdmittedTotal) {
      serverAdmittedTotal = memberCat.count;
    }
  }
  const overflowCount = Math.max(0, serverAdmittedTotal - memberChips.length);
  return {
    memberChips,
    admittedTotalCount: serverAdmittedTotal,
    overflowCount,
  };
}

function estimateGroupHeight(info: GroupContainerInfo): number {
  const rows = Math.ceil(info.memberChips.length / 2);
  const footer = info.overflowCount > 0 ? 28 : 0;
  return Math.max(STANDARD_TILE_H, GROUP_BASE_H + rows * GROUP_CHIP_ROW_H + footer);
}

function aggregateOverflowStats(overflowEntries: GraphNodeEntry[]): {
  facts: MapAggregateCardFacts;
  internal: InternalRollup;
} {
  let active = 0;
  let review = 0;
  let completed = 0;
  let archived = 0;
  let stuck = 0;
  let upNext = 0;
  for (const e of overflowEntries) {
    const st = e.node.status.toLowerCase();
    if (st === 'archived') archived += 1;
    else if (st === 'completed' || st === 'done') completed += 1;
    else if (st === 'blocked' || st === 'stuck' || st === 'disabled') stuck += 1;
    else if (st === 'review' || st === 'in-review') review += 1;
    else if (st === 'todo' || st === 'up-next' || st === 'ideas') upNext += 1;
    else active += 1;
  }
  const total = overflowEntries.length;
  return {
    facts: {
      kind: 'project',
      label: `+${formatCategoryCount(total)} more tiles`,
      laneLabel: 'Render cap (2,000)',
      taskCount: total,
      completed,
      archived,
      inFlight: active + review,
      inProgress: active,
      inReview: review,
      stuck,
      upNext,
      progress: total > 0 ? (completed + archived) / total : 0,
      agentsLive: 0,
    },
    internal: { dependency: 0, knowledge: 0 },
  };
}

/**
 * Deterministic left-to-right pipeline layout by role in the authority chain.
 * Zero force layout; zero centre-out radial placement (never layout C).
 * Enforces the 2,000-tile soft render cap by folding overflow into MapAggregateCard.
 */
function simulationCategoryNodeKind(type: string): MapNodeKind {
  if (type === 'builtin-tool') return 'tool';
  return type as MapNodeKind;
}

export function layoutAccessMapPipeline(
  state: AccessMapState,
  categories: readonly CategorySummaryDTO[] = [],
  softCap = ACCESS_MAP_SOFT_RENDER_CAP,
  loopbackEdges: readonly AccessMapLoopbackEdge[] = [],
  simulation: AccessMapSimulationOverlayState | null = null,
): AccessMapPipelineLayout {
  const simRoleById = new Map<string, SimulationTileRole>();
  const simCatById = new Map<string, SimulationCategoryTileInfo>();
  const augmentedNodes = new Map(state.nodes);

  if (simulation) {
    const ensureEntry = (node: MapNodeDTO, hop: number, role: SimulationTileRole) => {
      if (!simRoleById.has(node.id)) simRoleById.set(node.id, role);
      if (!augmentedNodes.has(node.id)) {
        augmentedNodes.set(node.id, {
          node,
          hop,
          parents: new Set(),
          x: 0,
          y: 0,
          expanded: false,
          nextCursor: null,
          labelOnlySubjects: [],
        });
      }
    };
    ensureEntry(simulation.candidateNode, 0, 'candidate');
    ensureEntry(simulation.targetNode, 1, 'target');

    for (const cat of simulation.gainedCategories) {
      if (cat.count <= 0) continue;
      const catNodeId = `sim-cat:${cat.type}`;
      const catKind = simulationCategoryNodeKind(cat.type);
      const headline = simulationCategoryHeadline(cat.label, cat.count, simulation.summary.mode);
      simCatById.set(catNodeId, {
        type: cat.type,
        label: cat.label,
        count: cat.count,
        headline,
        expandedCount: cat.items.length,
        hasMore: Boolean(cat.nextCursor),
        loading: cat.loading,
      });
      ensureEntry(
        { id: catNodeId, kind: catKind, label: headline, status: 'simulated', attrs: { count: cat.count } },
        1,
        'gained-category',
      );
      for (const item of cat.items) {
        if (!augmentedNodes.has(item.id)) {
          ensureEntry(item, 2, 'ghost');
        }
      }
    }
  }

  const allEntries = [...augmentedNodes.values()].sort((a, b) => {
    const aSeed = a.node.id === state.centreId ? 0 : 1;
    const bSeed = b.node.id === state.centreId ? 0 : 1;
    if (aSeed !== bSeed) return aSeed - bSeed;
    return a.hop - b.hop || a.node.label.localeCompare(b.node.label);
  });

  const totalNodeCount = allEntries.length;
  const softCapTriggered = totalNodeCount > softCap;
  const visibleEntries = softCapTriggered ? allEntries.slice(0, softCap) : allEntries;
  const overflowEntries = softCapTriggered ? allEntries.slice(softCap) : [];

  const buckets = new Map<0 | 1 | 2 | 3 | 4, GraphNodeEntry[]>([
    [0, []],
    [1, []],
    [2, []],
    [3, []],
    [4, []],
  ]);

  for (const entry of visibleEntries) {
    const meta = kindMetaOf(entry.node.kind);
    buckets.get(meta.columnIndex)!.push(entry);
  }

  // Determine how many grid sub-columns each pipeline column needs so large sets grid-space cleanly.
  const columns: PlacedPipelineColumn[] = [];
  const tiles: PlacedAccessTile[] = [];
  const tileCenterById = new Map<string, { x: number; y: number; w: number; h: number }>();

  let cursorX = CANVAS_MARGIN;
  let maxBottom = 420;

  for (const spec of PIPELINE_COLUMNS) {
    const entries = buckets.get(spec.index) ?? [];
    const subCols = entries.length > 24 ? 4 : entries.length > 8 ? 2 : 1;
    const tileW = spec.index === 1 ? GROUP_TILE_W : STANDARD_TILE_W;
    const innerGridW = subCols * tileW + Math.max(0, subCols - 1) * TILE_GAP_X;
    const colW = entries.length === 0
      ? EMPTY_COLUMN_W
      : Math.max(tileW + COLUMN_PAD_X * 2, innerGridW + COLUMN_PAD_X * 2);

    const rowBottoms = new Array<number>(Math.ceil(Math.max(1, entries.length) / subCols)).fill(0);
    const colTilesMeta: Array<{ entry: GraphNodeEntry; row: number; col: number; w: number; h: number; groupInfo: GroupContainerInfo | null }> = [];

    entries.forEach((entry, idx) => {
      const row = Math.floor(idx / subCols);
      const col = idx % subCols;
      const groupInfo = entry.node.kind === 'group' ? buildGroupContainerInfo(entry.node.id, state, categories) : null;
      const h = groupInfo ? estimateGroupHeight(groupInfo) : STANDARD_TILE_H;
      rowBottoms[row] = Math.max(rowBottoms[row], h);
      colTilesMeta.push({ entry, row, col, w: tileW, h, groupInfo });
    });

    const rowYOffsets: number[] = [];
    let yAcc = COLUMN_PAD_TOP;
    for (let r = 0; r < rowBottoms.length; r += 1) {
      rowYOffsets.push(yAcc);
      if (entries.length > 0) {
        yAcc += rowBottoms[r] + TILE_GAP_Y;
      }
    }

    for (const item of colTilesMeta) {
      const tx = cursorX + COLUMN_PAD_X + item.col * (item.w + TILE_GAP_X);
      const ty = rowYOffsets[item.row];
      tiles.push({
        entry: item.entry,
        x: tx,
        y: ty,
        w: item.w,
        h: item.h,
        columnIndex: spec.index,
        groupInfo: item.groupInfo,
        simulationRole: simRoleById.get(item.entry.node.id) ?? null,
        simulationCategory: simCatById.get(item.entry.node.id) ?? null,
      });
      tileCenterById.set(item.entry.node.id, { x: tx, y: ty, w: item.w, h: item.h });
    }

    const colBottom = Math.max(360, entries.length > 0 ? yAcc + 12 : 240);
    maxBottom = Math.max(maxBottom, colBottom + CANVAS_MARGIN);
    columns.push({
      spec,
      x: cursorX,
      y: CANVAS_MARGIN,
      w: colW,
      h: colBottom - CANVAS_MARGIN,
      totalNodes: entries.length,
    });
    cursorX += colW + COLUMN_GAP_X;
  }

  let overflowAggregate: PlacedAggregateOverflow | null = null;
  if (overflowEntries.length > 0) {
    const lastCol = columns[columns.length - 1];
    const ax = lastCol.x + COLUMN_PAD_X;
    const ay = lastCol.y + lastCol.h + TILE_GAP_Y;
    const { facts, internal } = aggregateOverflowStats(overflowEntries);
    overflowAggregate = {
      id: 'access-map-soft-cap-aggregate',
      x: ax,
      y: ay,
      w: AGGREGATE_TILE_W,
      h: AGGREGATE_TILE_H,
      columnIndex: 4,
      overflowCount: overflowEntries.length,
      facts,
      internal,
    };
    lastCol.h += AGGREGATE_TILE_H + TILE_GAP_Y * 2;
    lastCol.w = Math.max(lastCol.w, AGGREGATE_TILE_W + COLUMN_PAD_X * 2);
    maxBottom = Math.max(maxBottom, ay + AGGREGATE_TILE_H + CANVAS_MARGIN * 2);
  }

  const edges: PlacedAccessEdge[] = [];
  for (const edge of state.edges.values()) {
    if (!state.activeEdges.has(edge.kind)) continue;
    const fromBox = tileCenterById.get(edge.from);
    const toBox = tileCenterById.get(edge.to);
    if (!fromBox || !toBox) continue;

    // Connect left-to-right cleanly across pipeline columns, or top/side within same column.
    const sameCol = Math.abs(fromBox.x - toBox.x) < 10;
    const fromRight = fromBox.x <= toBox.x;
    const x1 = sameCol ? fromBox.x + fromBox.w : (fromRight ? fromBox.x + fromBox.w : fromBox.x);
    const y1 = fromBox.y + fromBox.h / 2;
    const x2 = sameCol ? toBox.x + toBox.w : (fromRight ? toBox.x : toBox.x + toBox.w);
    const y2 = toBox.y + toBox.h / 2;
    const cx = sameCol ? Math.max(x1, x2) + 42 : (x1 + x2) / 2;
    const path = sameCol
      ? `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
    edges.push({ edge, x1, y1, x2, y2, path });
  }

  // Loop-back dashed back-edges ("Why can I see this?", AM2-5): drawn from target back toward the carrier/source.
  if (simulation) {
    const pushSimEdge = (id: string, fromId: string, toId: string, kind: 'proposed' | 'gain', label?: string) => {
      const fromBox = tileCenterById.get(fromId);
      const toBox = tileCenterById.get(toId);
      if (!fromBox || !toBox) return;
      const sameCol = Math.abs(fromBox.x - toBox.x) < 10;
      const fromLeft = fromBox.x <= toBox.x;
      const x1 = sameCol ? fromBox.x + fromBox.w : (fromLeft ? fromBox.x + fromBox.w : fromBox.x);
      const y1 = fromBox.y + fromBox.h / 2;
      const x2 = sameCol ? toBox.x + toBox.w : (fromLeft ? toBox.x : toBox.x + toBox.w);
      const y2 = toBox.y + toBox.h / 2;
      const cx = sameCol ? Math.max(x1, x2) + 46 : Math.round((x1 + x2) / 2);
      const path = `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
      edges.push({
        edge: { id, kind: 'member-of', from: fromId, to: toId, attrs: {} },
        x1,
        y1,
        x2,
        y2,
        path,
        simulationEdgeKind: kind,
        label,
      });
    };
    pushSimEdge(
      `sim-proposed:${simulation.candidateNode.id}->${simulation.targetNode.id}`,
      simulation.candidateNode.id,
      simulation.targetNode.id,
      'proposed',
      simulation.proposedLinkLabel,
    );
    for (const cat of simulation.gainedCategories) {
      if (cat.count <= 0) continue;
      const catNodeId = `sim-cat:${cat.type}`;
      pushSimEdge(`sim-gain:${simulation.targetNode.id}->${catNodeId}`, simulation.targetNode.id, catNodeId, 'gain');
      for (const item of cat.items) {
        pushSimEdge(`sim-item:${catNodeId}->${item.id}`, catNodeId, item.id, 'gain');
      }
    }
  }

  loopbackEdges.forEach((lb, idx) => {
    const fromBox = tileCenterById.get(lb.fromNodeId);
    const toBox = tileCenterById.get(lb.toNodeId);
    if (!fromBox || !toBox) return;
    const x1 = toBox.x;
    const y1 = toBox.y + toBox.h * 0.25;
    const x2 = fromBox.x + fromBox.w;
    const y2 = fromBox.y + fromBox.h * 0.25;
    const arcLift = 36 + (idx % 4) * 18;
    const midY = Math.min(y1, y2) - arcLift;
    const midX = (x1 + x2) / 2;
    const path = `M ${x1} ${y1} Q ${midX} ${midY} ${x2} ${y2}`;
    edges.push({
      edge: {
        id: `loopback:${lb.edgeId}`,
        kind: 'holds-grant',
        from: lb.toNodeId,
        to: lb.fromNodeId,
        attrs: { loopback: true, source: lb.source },
      },
      x1,
      y1,
      x2,
      y2,
      path,
      isLoopback: true,
      label: lb.label,
    });
  });

  const width = Math.max(960, cursorX - COLUMN_GAP_X + CANVAS_MARGIN);
  return {
    columns,
    tiles,
    overflowAggregate,
    edges,
    width,
    height: maxBottom,
    renderedTileCount: tiles.length,
    totalNodeCount,
    softCapTriggered,
  };
}


export const TREE_TILE_W_SINGLE = 328;
export const TREE_TILE_W_BOTH = 468;
export const TREE_TILE_W = TREE_TILE_W_SINGLE;
export const TREE_COL_GAP_X = 112;
export const TREE_DX = TREE_TILE_W_SINGLE + TREE_COL_GAP_X;
export const TREE_ROW_GAP_Y = 24;
export const TREE_CANVAS_MARGIN = 28;
export const TREE_PORT_ROW_H = 28;
export const TREE_PORT_ROW_GAP = 4;
export const TREE_PORT_EXTRA_H = 26;

function estimateBranchColumnHeight(
  branches: readonly AccessMapBranchDTO[],
  openBranchKeys: ReadonlySet<string>,
  branchErrors: ReadonlyMap<string, unknown>,
  branchNextCursor: ReadonlyMap<string, string | null>,
): number {
  if (branches.length === 0) return 0;
  let total = 22; // heading (18px) + 4px gap
  branches.forEach((b, idx) => {
    if (idx > 0) total += TREE_PORT_ROW_GAP;
    total += TREE_PORT_ROW_H;
    const hasBatch = openBranchKeys.has(b.key) && Boolean(branchNextCursor.get(b.key));
    const hasErr = branchErrors.has(b.key);
    if (hasBatch || hasErr) total += TREE_PORT_EXTRA_H;
  });
  return total;
}

function estimateTreeTileDimensions(
  entry: GraphNodeEntry,
  inBranches: readonly AccessMapBranchDTO[],
  outBranches: readonly AccessMapBranchDTO[],
  openBranchKeys: ReadonlySet<string>,
  branchErrors: ReadonlyMap<string, unknown>,
  branchNextCursor: ReadonlyMap<string, string | null>,
  groupInfo: GroupContainerInfo | null,
  simRole: SimulationTileRole | null,
): { w: number; h: number; portsTopOffset: number } {
  const hasBoth = inBranches.length > 0 && outBranches.length > 0;
  const w = hasBoth ? TREE_TILE_W_BOTH : TREE_TILE_W_SINGLE;
  const groupH = groupInfo
    ? (groupInfo.memberChips.length > 0
      ? Math.ceil(groupInfo.memberChips.length / (hasBoth ? 3 : 2)) * 26 + (groupInfo.overflowCount > 0 ? 48 : 20)
      : (groupInfo.admittedTotalCount === 0 ? 28 : 0))
    : 0;
  const subjH = entry.labelOnlySubjects.length > 0 ? 34 : 0;
  const simH = simRole === 'gained-category' ? 34 : 0;
  // Top border(1) + pad(8) + header(22) + gap(8) + title(22) + gap(8) + optional blocks + ports border/pad(9) + heading(22)
  const prePortsH = 69 + (groupH > 0 ? groupH + 8 : 0) + (subjH > 0 ? subjH + 8 : 0);
  const portsTopOffset = prePortsH + 9 + 22;
  const inH = estimateBranchColumnHeight(inBranches, openBranchKeys, branchErrors, branchNextCursor);
  const outH = estimateBranchColumnHeight(outBranches, openBranchKeys, branchErrors, branchNextCursor);
  const portsContentH = Math.max(inH, outH);
  const portsBlockH = portsContentH > 0 ? 9 + portsContentH : 0;
  const actionsH = simRole === 'gained-category' || simRole === 'ghost' ? simH : 36;
  const h = 69 + (groupH > 0 ? groupH + 8 : 0) + (subjH > 0 ? subjH + 8 : 0) + (portsBlockH > 0 ? portsBlockH + 8 : 0) + actionsH + 10;
  return { w, h, portsTopOffset };
}

/**
 * Dynamic directional left/right tree layout centered on `state.centreId`:
 * incoming branches expand left (col < 0), outgoing expand right (col > 0), shared entities
 * render once, cycle back-edges never drift infinitely, and edges anchor to exact port dots.
 */
export function layoutAccessMapTree(
  state: AccessMapState,
  branchesByNode: ReadonlyMap<string, readonly AccessMapBranchDTO[]>,
  openBranchKeys: ReadonlySet<string>,
  branchErrors: ReadonlyMap<string, unknown>,
  categories: readonly CategorySummaryDTO[] = [],
  softCap = ACCESS_MAP_SOFT_RENDER_CAP,
  loopbackEdges: readonly AccessMapLoopbackEdge[] = [],
  simulation: AccessMapSimulationOverlayState | null = null,
  branchNextCursor: ReadonlyMap<string, string | null> = new Map(),
): AccessMapTreeLayout {
  const simEntries: Array<{
    entry: GraphNodeEntry;
    role: SimulationTileRole;
    category?: SimulationCategoryTileInfo | null;
  }> = [];
  if (simulation) {
    if (!state.nodes.has(simulation.candidateNode.id)) {
      simEntries.push({
        entry: {
          node: simulation.candidateNode,
          hop: 0,
          parents: new Set(),
          x: 0,
          y: 0,
          expanded: false,
          nextCursor: null,
          labelOnlySubjects: [],
        },
        role: 'candidate',
      });
    }
    for (const cat of simulation.gainedCategories) {
      if (cat.count <= 0) continue;
      const catNodeId = `sim-cat:${cat.type}`;
      simEntries.push({
        entry: {
          node: {
            id: catNodeId,
            kind: (cat.type === 'tool-area' || cat.type === 'tool' || cat.type === 'project' || cat.type === 'phase'
              || cat.type === 'task' || cat.type === 'report' || cat.type === 'skill' || cat.type === 'blueprint'
              || cat.type === 'personality' || cat.type === 'service') ? cat.type : 'task',
            label: cat.label,
            status: 'simulated',
            attrs: { synthetic: true },
          },
          hop: 1,
          parents: new Set([simulation.targetNode.id]),
          x: 0,
          y: 0,
          expanded: cat.items.length > 0,
          nextCursor: cat.nextCursor,
          labelOnlySubjects: [],
        },
        role: 'gained-category',
        category: {
          type: cat.type,
          label: cat.label,
          count: cat.count,
          headline: simulationCategoryHeadline(cat.label, cat.count, simulation.summary.mode),
          expandedCount: cat.items.length,
          hasMore: cat.nextCursor !== null || (cat.items.length > 0 && cat.items.length < cat.count),
          loading: cat.loading,
        },
      });
      for (const item of cat.items) {
        if (!state.nodes.has(item.id)) {
          simEntries.push({
            entry: {
              node: item,
              hop: 2,
              parents: new Set([catNodeId]),
              x: 0,
              y: 0,
              expanded: false,
              nextCursor: null,
              labelOnlySubjects: [],
            },
            role: 'ghost',
          });
        }
      }
    }
  }

  const realEntries = [...state.nodes.values()];
  const orderedEntries = [...realEntries];
  const simRoleById = new Map<string, SimulationTileRole>();
  const simCatById = new Map<string, SimulationCategoryTileInfo>();
  if (simulation) simRoleById.set(simulation.targetNode.id, 'target');
  for (const se of simEntries) {
    orderedEntries.push(se.entry);
    simRoleById.set(se.entry.node.id, se.role);
    if (se.category) simCatById.set(se.entry.node.id, se.category);
  }

  const totalNodeCount = orderedEntries.length;
  const softCapTriggered = totalNodeCount > softCap;
  const renderedEntries = softCapTriggered ? orderedEntries.slice(0, softCap) : orderedEntries;
  const overflowEntries = softCapTriggered ? orderedEntries.slice(softCap) : [];
  const renderedById = new Map(renderedEntries.map((e) => [e.node.id, e]));

  const visibleEdges: MapEdgeDTO[] = [];
  for (const edge of state.edges.values()) {
    if (!state.activeEdges.has(edge.kind)) continue;
    if (renderedById.has(edge.from) && renderedById.has(edge.to)) {
      visibleEdges.push(edge);
    }
  }

  // BFS column assignment centered on centreId
  const levels = new Map<string, number>();
  const ancestors = new Map<string, Set<string>>();
  const centreId = state.centreId && renderedById.has(state.centreId)
    ? state.centreId
    : (renderedEntries[0]?.node.id ?? null);

  if (centreId) {
    levels.set(centreId, 0);
    ancestors.set(centreId, new Set([centreId]));
    const queue = [centreId];
    for (let i = 0; i < queue.length; i += 1) {
      const cur = queue[i];
      const curLevel = levels.get(cur) ?? 0;
      const curAnc = ancestors.get(cur) ?? new Set([cur]);
      for (const edge of visibleEdges) {
        if (edge.from === cur && !levels.has(edge.to)) {
          levels.set(edge.to, curLevel + 1);
          const nextAnc = new Set(curAnc);
          nextAnc.add(edge.to);
          ancestors.set(edge.to, nextAnc);
          queue.push(edge.to);
        } else if (edge.to === cur && !levels.has(edge.from)) {
          levels.set(edge.from, curLevel - 1);
          const nextAnc = new Set(curAnc);
          nextAnc.add(edge.from);
          ancestors.set(edge.from, nextAnc);
          queue.push(edge.from);
        }
      }
    }
  }

  // Place any unvisited simulation/loopback carrier entries cleanly
  for (const entry of renderedEntries) {
    const id = entry.node.id;
    if (levels.has(id)) continue;
    const role = simRoleById.get(id);
    if (role === 'candidate') levels.set(id, -1);
    else if (role === 'gained-category') levels.set(id, (levels.get(simulation?.targetNode.id ?? '') ?? 0) + 1);
    else if (role === 'ghost') levels.set(id, (levels.get(simulation?.targetNode.id ?? '') ?? 0) + 2);
    else levels.set(id, entry.hop);
  }

  // Cycle-safe downstream consistency pass for non-cycle visible edges
  for (let pass = 0; pass < levels.size; pass += 1) {
    let moved = false;
    for (const edge of visibleEdges) {
      const fromLvl = levels.get(edge.from);
      const toLvl = levels.get(edge.to);
      if (fromLvl === undefined || toLvl === undefined) continue;
      if (ancestors.get(edge.from)?.has(edge.to)) continue;
      if (toLvl <= fromLvl) {
        levels.set(edge.to, fromLvl + 1);
        moved = true;
      }
    }
    if (!moved) break;
  }

  const cols = new Map<number, GraphNodeEntry[]>();
  for (const entry of renderedEntries) {
    const col = levels.get(entry.node.id) ?? 0;
    if (!cols.has(col)) cols.set(col, []);
    cols.get(col)!.push(entry);
  }

  // Sort within each column: centre first, then by label for stability
  for (const list of cols.values()) {
    list.sort((a, b) => {
      if (a.node.id === centreId) return -1;
      if (b.node.id === centreId) return 1;
      return a.hop - b.hop || a.node.label.localeCompare(b.node.label);
    });
  }

  const tiles: PlacedAccessTreeTile[] = [];
  const boxById = new Map<string, { x: number; y: number; w: number; h: number }>();
  const portAnchors = new Map<string, { x: number; y: number; colorGroup: AccessMapBranchColorGroup }>();
  const openOutByNode = new Map<string, AccessMapBranchDTO[]>();
  const openInByNode = new Map<string, AccessMapBranchDTO[]>();

  let minY = 0;
  let maxY = 0;
  let cursorX = TREE_CANVAS_MARGIN;
  const colPositions: Array<{
    entry: GraphNodeEntry;
    colOffset: number;
    x: number;
    y: number;
    w: number;
    h: number;
    portsTopOffset: number;
    inBranches: AccessMapBranchDTO[];
    outBranches: AccessMapBranchDTO[];
    groupInfo: GroupContainerInfo | null;
    simRole: SimulationTileRole | null;
    simCat: SimulationCategoryTileInfo | null;
  }> = [];

  for (const [colOffset, entries] of [...cols.entries()].sort((a, b) => a[0] - b[0])) {
    const metas = entries.map((entry) => {
      const simRole = simRoleById.get(entry.node.id) ?? null;
      const simCat = simCatById.get(entry.node.id) ?? null;
      const nodeBranches = simRole ? [] : (branchesByNode.get(entry.node.id) ?? []);
      const inBranches = nodeBranches.filter((b) => b.direction === 'in');
      const outBranches = nodeBranches.filter((b) => b.direction === 'out');
      const groupInfo = entry.node.kind === 'group' ? buildGroupContainerInfo(entry.node.id, state, categories) : null;
      const dims = estimateTreeTileDimensions(
        entry,
        inBranches,
        outBranches,
        openBranchKeys,
        branchErrors,
        branchNextCursor,
        groupInfo,
        simRole,
      );
      return { entry, inBranches, outBranches, groupInfo, simRole, simCat, ...dims };
    });
    const colWidth = metas.reduce((acc, m) => Math.max(acc, m.w), TREE_TILE_W_SINGLE);
    const totalH = metas.reduce((acc, m) => acc + m.h, 0) + Math.max(0, metas.length - 1) * TREE_ROW_GAP_Y;
    let y = -totalH / 2;
    metas.forEach((m) => {
      const tileX = cursorX + Math.round((colWidth - m.w) / 2);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y + m.h);
      colPositions.push({
        entry: m.entry,
        colOffset,
        x: tileX,
        y,
        w: m.w,
        h: m.h,
        portsTopOffset: m.portsTopOffset,
        inBranches: m.inBranches,
        outBranches: m.outBranches,
        groupInfo: m.groupInfo,
        simRole: m.simRole,
        simCat: m.simCat,
      });
      y += m.h + TREE_ROW_GAP_Y;
    });
    cursorX += colWidth + TREE_COL_GAP_X;
  }

  const shiftY = -minY + TREE_CANVAS_MARGIN;
  for (const item of colPositions) {
    const ty = item.y + shiftY;
    tiles.push({
      entry: item.entry,
      x: item.x,
      y: ty,
      w: item.w,
      h: item.h,
      columnOffset: item.colOffset,
      inBranches: item.inBranches,
      outBranches: item.outBranches,
      groupInfo: item.groupInfo,
      simulationRole: item.simRole,
      simulationCategory: item.simCat,
    });
    boxById.set(item.entry.node.id, { x: item.x, y: ty, w: item.w, h: item.h });

    // Record exact (x, y) port dot coordinates for every branch button on this tile
    const recordPorts = (branches: readonly AccessMapBranchDTO[], xPos: number, isOpenStore: Map<string, AccessMapBranchDTO[]>) => {
      let accY = 0;
      const openList: AccessMapBranchDTO[] = [];
      branches.forEach((b, idx) => {
        if (idx > 0) accY += TREE_PORT_ROW_GAP;
        const colorGroup = branchColorGroupOf(b.targetKind, b.edgeKind);
        portAnchors.set(b.key, {
          x: xPos,
          y: ty + item.portsTopOffset + accY + TREE_PORT_ROW_H / 2,
          colorGroup,
        });
        if (openBranchKeys.has(b.key)) openList.push(b);
        accY += TREE_PORT_ROW_H;
        const hasBatch = openBranchKeys.has(b.key) && Boolean(branchNextCursor.get(b.key));
        const hasErr = branchErrors.has(b.key);
        if (hasBatch || hasErr) accY += TREE_PORT_EXTRA_H;
      });
      if (openList.length > 0) isOpenStore.set(item.entry.node.id, openList);
    };
    if (item.inBranches.length > 0) recordPorts(item.inBranches, item.x, openInByNode);
    if (item.outBranches.length > 0) recordPorts(item.outBranches, item.x + item.w, openOutByNode);
  }

  let overflowAggregate: PlacedAggregateOverflow | null = null;
  let maxBottom = Math.max(420, (maxY - minY) + TREE_CANVAS_MARGIN * 2);
  let maxRight = Math.max(760, cursorX - TREE_COL_GAP_X + TREE_CANVAS_MARGIN);

  if (overflowEntries.length > 0) {
    const { facts, internal } = aggregateOverflowStats(overflowEntries);
    const ax = maxRight - AGGREGATE_TILE_W;
    const ay = maxBottom;
    overflowAggregate = {
      id: 'access-map-soft-cap-aggregate',
      x: ax,
      y: ay,
      w: AGGREGATE_TILE_W,
      h: AGGREGATE_TILE_H,
      columnIndex: 4,
      overflowCount: overflowEntries.length,
      facts,
      internal,
    };
    maxRight = Math.max(maxRight, ax + AGGREGATE_TILE_W + TREE_CANVAS_MARGIN);
    maxBottom = ay + AGGREGATE_TILE_H + TREE_CANVAS_MARGIN;
  }

  const findOpenBranch = (
    list: readonly AccessMapBranchDTO[] | undefined,
    edge: MapEdgeDTO,
    peerKind: MapNodeKind | undefined,
  ) => {
    if (!list) return undefined;
    return list.find((b) => b.edgeKind === edge.kind && (!b.targetKind || !peerKind || b.targetKind === peerKind));
  };

  const edges: PlacedAccessEdge[] = [];
  for (const edge of visibleEdges) {
    const fromBox = boxById.get(edge.from);
    const toBox = boxById.get(edge.to);
    if (!fromBox || !toBox) continue;
    const fromEntry = renderedById.get(edge.from);
    const toEntry = renderedById.get(edge.to);
    const outBranch = findOpenBranch(openOutByNode.get(edge.from), edge, toEntry?.node.kind);
    const inBranch = findOpenBranch(openInByNode.get(edge.to), edge, fromEntry?.node.kind);
    const outAnchor = outBranch ? portAnchors.get(outBranch.key) : undefined;
    const inAnchor = inBranch ? portAnchors.get(inBranch.key) : undefined;

    const forward = fromBox.x < toBox.x;
    const x1 = outAnchor ? outAnchor.x : (forward ? fromBox.x + fromBox.w : fromBox.x + fromBox.w / 2);
    const y1 = outAnchor ? outAnchor.y : (forward ? fromBox.y + Math.min(44, fromBox.h / 2) : fromBox.y);
    const x2 = inAnchor ? inAnchor.x : (forward ? toBox.x : toBox.x + toBox.w / 2);
    const y2 = inAnchor ? inAnchor.y : (forward ? toBox.y + Math.min(44, toBox.h / 2) : toBox.y);
    const path = forward
      ? (() => {
          const mid = (x1 + x2) / 2;
          return `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
        })()
      : (() => {
          const lift = Math.min(y1, y2) - 42;
          const mid = (x1 + x2) / 2;
          return `M ${x1} ${y1} Q ${mid} ${lift} ${x2} ${y2}`;
        })();
    const fromLabel = fromEntry?.node.label ?? edge.from;
    const toLabel = toEntry?.node.label ?? edge.to;
    const colorGroup = outAnchor?.colorGroup
      ?? inAnchor?.colorGroup
      ?? branchColorGroupOf(toEntry?.node.kind ?? null, edge.kind);
    edges.push({
      edge,
      x1,
      y1,
      x2,
      y2,
      path,
      accessSemantic: inferEdgeSemantic(edge),
      colorGroup,
      label: `${fromLabel} ${edgeSemanticDescription(edge)} ${toLabel}`,
    });
  }

  if (simulation) {
    const pushSimEdge = (id: string, fromId: string, toId: string, kind: 'proposed' | 'gain', label?: string) => {
      const fromBox = boxById.get(fromId);
      const toBox = boxById.get(toId);
      if (!fromBox || !toBox) return;
      const forward = fromBox.x <= toBox.x;
      const x1 = forward ? fromBox.x + fromBox.w : fromBox.x;
      const y1 = fromBox.y + fromBox.h / 2;
      const x2 = forward ? toBox.x : toBox.x + toBox.w;
      const y2 = toBox.y + toBox.h / 2;
      const mid = (x1 + x2) / 2;
      edges.push({
        edge: { id, kind: 'member-of', from: fromId, to: toId, attrs: {} },
        x1,
        y1,
        x2,
        y2,
        path: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`,
        simulationEdgeKind: kind,
        label,
      });
    };
    pushSimEdge(
      `sim-proposed:${simulation.candidateNode.id}->${simulation.targetNode.id}`,
      simulation.candidateNode.id,
      simulation.targetNode.id,
      'proposed',
      simulation.proposedLinkLabel,
    );
    for (const cat of simulation.gainedCategories) {
      if (cat.count <= 0) continue;
      const catNodeId = `sim-cat:${cat.type}`;
      pushSimEdge(`sim-gain:${simulation.targetNode.id}->${catNodeId}`, simulation.targetNode.id, catNodeId, 'gain');
      for (const item of cat.items) {
        pushSimEdge(`sim-item:${catNodeId}->${item.id}`, catNodeId, item.id, 'gain');
      }
    }
  }

  loopbackEdges.forEach((lb, idx) => {
    const fromBox = boxById.get(lb.fromNodeId);
    const toBox = boxById.get(lb.toNodeId);
    if (!fromBox || !toBox) return;
    const x1 = toBox.x;
    const y1 = toBox.y + toBox.h * 0.25;
    const x2 = fromBox.x + fromBox.w;
    const y2 = fromBox.y + fromBox.h * 0.25;
    const arcLift = 36 + (idx % 4) * 18;
    const midY = Math.min(y1, y2) - arcLift;
    const midX = (x1 + x2) / 2;
    edges.push({
      edge: {
        id: `loopback:${lb.edgeId}`,
        kind: 'holds-grant',
        from: lb.toNodeId,
        to: lb.fromNodeId,
        attrs: { loopback: true, source: lb.source },
      },
      x1,
      y1,
      x2,
      y2,
      path: `M ${x1} ${y1} Q ${midX} ${midY} ${x2} ${y2}`,
      isLoopback: true,
      label: lb.label,
    });
  });

  return {
    tiles,
    overflowAggregate,
    edges,
    width: maxRight,
    height: maxBottom,
    renderedTileCount: tiles.length,
    totalNodeCount,
    softCapTriggered,
  };
}
