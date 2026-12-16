// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React, { useCallback, useRef, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AccessMapCanvas } from './AccessMapCanvas';
import {
  applyBranchBatchToState,
  createEmptyAccessMapState,
  foldBranchByKey,
  type AccessMapBranchDTO,
  type AccessMapPathItem,
  type AccessMapState,
  type MapEdgeDTO,
  type MapNodeDTO,
} from './accessMapModel';

afterEach(cleanup);

function makeNode(id: string, kind: MapNodeDTO['kind'], label: string): MapNodeDTO {
  return { id, kind, label, status: 'active', attrs: {} };
}

function makeEdge(from: string, to: string, kind: MapEdgeDTO['kind'], index: number): MapEdgeDTO {
  return { id: `edge-${from}-${to}-${index}`, from, to, kind, attrs: {} };
}

function readPlaneTransform(container: HTMLElement): { offsetX: number; offsetY: number; scale: number } {
  const plane = container.querySelector<HTMLElement>('.access-map-plane');
  if (!plane) throw new Error('Expected .access-map-plane to exist');
  const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(plane.style.transform);
  if (!m) throw new Error(`Unexpected plane transform: "${plane.style.transform}"`);
  return {
    offsetX: Number(m[1]),
    offsetY: Number(m[2]),
    scale: Number(m[3]),
  };
}

function readTileWorldPos(container: HTMLElement, nodeId: string): { x: number; y: number } {
  const tile = container.querySelector<HTMLElement>(`.access-map-tile[data-node-id="${nodeId}"]`);
  if (!tile) throw new Error(`Expected tile ${nodeId} to exist`);
  return {
    x: Number.parseFloat(tile.style.left),
    y: Number.parseFloat(tile.style.top),
  };
}

function readTileScreenPos(container: HTMLElement, nodeId: string): { x: number; y: number; scale: number } {
  const cam = readPlaneTransform(container);
  const world = readTileWorldPos(container, nodeId);
  return {
    x: cam.offsetX + world.x * cam.scale,
    y: cam.offsetY + world.y * cam.scale,
    scale: cam.scale,
  };
}

const SEED_NODE = makeNode('account:seed-1', 'account', 'Alice Seed');
const OTHER_SEED = makeNode('account:seed-2', 'account', 'Bob Other');

const TASKS_BRANCH: AccessMapBranchDTO = {
  key: 'account:seed-1|out|owns|task',
  direction: 'out',
  edgeKind: 'owns',
  targetKind: 'task',
  label: 'Owned tasks',
  description: 'Tasks owned by Alice Seed',
  count: 25,
  truncatedCount: false,
  accessSemantic: 'access',
};

function makeTaskBatch(start: number, count: number): { nodes: MapNodeDTO[]; edges: MapEdgeDTO[] } {
  const nodes: MapNodeDTO[] = [];
  const edges: MapEdgeDTO[] = [];
  for (let i = 0; i < count; i++) {
    const idx = start + i;
    const node = makeNode(`task:t-${idx}`, 'task', `Task ${idx}`);
    nodes.push(node);
    edges.push(makeEdge(SEED_NODE.id, node.id, 'owns', idx));
  }
  return { nodes, edges };
}

function buildInitialState(initialTaskCount = 0): {
  state: AccessMapState;
  branchEdges: Map<string, Set<string>>;
  openKeys: Set<string>;
  nextCursor: Map<string, string | null>;
  loadedCount: Map<string, number>;
} {
  let state = createEmptyAccessMapState();
  const seedEdges = new Map<string, Set<string>>();
  if (initialTaskCount === 0) {
    const res = applyBranchBatchToState(state, seedEdges, TASKS_BRANCH, SEED_NODE, [], [], false);
    return {
      state: res.state,
      branchEdges: new Map(),
      openKeys: new Set(),
      nextCursor: new Map(),
      loadedCount: new Map(),
    };
  }
  const batch = makeTaskBatch(1, initialTaskCount);
  const res = applyBranchBatchToState(state, seedEdges, TASKS_BRANCH, SEED_NODE, batch.nodes, batch.edges, false);
  return {
    state: res.state,
    branchEdges: res.branchEdges,
    openKeys: new Set([TASKS_BRANCH.key]),
    nextCursor: new Map([[TASKS_BRANCH.key, 'cursor-1']]),
    loadedCount: new Map([[TASKS_BRANCH.key, initialTaskCount]]),
  };
}

interface AnchorHarnessProps {
  initialTaskCount?: number;
  asyncDelayMs?: number;
}

const AnchorHarness: React.FC<AnchorHarnessProps> = ({ initialTaskCount = 0, asyncDelayMs = 0 }) => {
  const init = useRef(buildInitialState(initialTaskCount));
  const [mapState, setMapState] = useState<AccessMapState>(() => init.current.state);
  const branchEdgesRef = useRef<Map<string, Set<string>>>(init.current.branchEdges);
  const [openBranchKeys, setOpenBranchKeys] = useState<Set<string>>(() => init.current.openKeys);
  const [branchNextCursor, setBranchNextCursor] = useState<Map<string, string | null>>(
    () => init.current.nextCursor,
  );
  const [branchLoadedCount, setBranchLoadedCount] = useState<Map<string, number>>(
    () => init.current.loadedCount,
  );
  const [branchLoading, setBranchLoading] = useState<Map<string, boolean>>(() => new Map());
  const [activePath, setActivePath] = useState<AccessMapPathItem | null>(null);

  const branchesByNode = new Map<string, readonly AccessMapBranchDTO[]>([
    [SEED_NODE.id, [TASKS_BRANCH]],
  ]);

  const applyTasks = useCallback((start: number, count: number, nextCur: string | null, append: boolean) => {
    const batch = makeTaskBatch(start, count);
    setMapState((prev) => {
      const applied = applyBranchBatchToState(
        prev,
        branchEdgesRef.current,
        TASKS_BRANCH,
        SEED_NODE,
        batch.nodes,
        batch.edges,
        append,
      );
      branchEdgesRef.current = applied.branchEdges;
      setBranchLoadedCount((cPrev) => new Map(cPrev).set(TASKS_BRANCH.key, applied.loadedCount));
      return applied.state;
    });
    setOpenBranchKeys((prev) => new Set(prev).add(TASKS_BRANCH.key));
    setBranchNextCursor((prev) => new Map(prev).set(TASKS_BRANCH.key, nextCur));
    setBranchLoading((prev) => {
      const next = new Map(prev);
      next.delete(TASKS_BRANCH.key);
      return next;
    });
  }, []);

  const handleToggleBranch = useCallback((branch: AccessMapBranchDTO) => {
    if (openBranchKeys.has(branch.key)) {
      setMapState((prev) => {
        const folded = foldBranchByKey(prev, branchEdgesRef.current, branch.key);
        branchEdgesRef.current = folded.branchEdges;
        return folded.state;
      });
      setOpenBranchKeys((prev) => {
        const next = new Set(prev);
        next.delete(branch.key);
        return next;
      });
      return;
    }
    setBranchLoading((prev) => new Map(prev).set(branch.key, true));
    setOpenBranchKeys((prev) => new Set(prev).add(branch.key));
    window.setTimeout(() => applyTasks(1, 6, 'cursor-1', false), asyncDelayMs);
  }, [applyTasks, asyncDelayMs, openBranchKeys]);

  const handleLoadMoreBranch = useCallback((branch: AccessMapBranchDTO) => {
    setBranchLoading((prev) => new Map(prev).set(branch.key, true));
    const current = branchLoadedCount.get(branch.key) ?? 0;
    window.setTimeout(() => applyTasks(current + 1, 6, 'cursor-2', true), asyncDelayMs);
  }, [applyTasks, asyncDelayMs, branchLoadedCount]);

  const handleLoadAllBranch = useCallback((branch: AccessMapBranchDTO) => {
    setBranchLoading((prev) => new Map(prev).set(branch.key, true));
    const current = branchLoadedCount.get(branch.key) ?? 0;
    window.setTimeout(() => applyTasks(current + 1, 6, null, true), asyncDelayMs);
  }, [applyTasks, asyncDelayMs, branchLoadedCount]);

  const switchCentre = () => {
    const res = applyBranchBatchToState(
      createEmptyAccessMapState(),
      new Map(),
      TASKS_BRANCH,
      OTHER_SEED,
      [],
      [],
      false,
    );
    setMapState(res.state);
  };

  const triggerPath = () => {
    const targetTask = mapState.nodes.get('task:t-1')?.node ?? makeNode('task:t-1', 'task', 'Task 1');
    setActivePath({
      length: 1,
      nodes: [SEED_NODE, targetTask],
      edges: [{ id: 'edge-path-1', from: SEED_NODE.id, to: targetTask.id, kind: 'owns', attrs: {} }],
    });
  };

  return (
    <div>
      <button type="button" onClick={switchCentre}>Switch centre</button>
      <button type="button" onClick={triggerPath}>Trace path</button>
      <MemoryRouter>
        <AccessMapCanvas
          mapState={mapState}
          categories={[]}
          viewer={{ role: 'admin', scopes: ['root'] }}
          busy={false}
          branchesByNode={branchesByNode}
          openBranchKeys={openBranchKeys}
          branchNextCursor={branchNextCursor}
          branchLoadedCount={branchLoadedCount}
          branchLoading={branchLoading}
          activePath={activePath}
          onFocusNode={() => {}}
          onExpandNode={() => {}}
          onFoldNode={() => {}}
          onToggleBranch={handleToggleBranch}
          onLoadMoreBranch={handleLoadMoreBranch}
          onLoadAllBranch={handleLoadAllBranch}
          onNavigatePath={() => {}}
        />
      </MemoryRouter>
    </div>
  );
};

describe('AccessMapCanvas branch viewport anchoring', () => {
  it('preserves the clicked tile screen position across async unfold and sync fold', async () => {
    const { container } = render(<AnchorHarness initialTaskCount={0} asyncDelayMs={10} />);

    // Zoom in so scale differs from initial 0.85, verifying scale-aware camera shift.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    const beforeUnfoldScreen = readTileScreenPos(container, SEED_NODE.id);
    const beforeUnfoldWorld = readTileWorldPos(container, SEED_NODE.id);

    // Unfold asynchronously via branch toggle.
    fireEvent.click(screen.getByRole('button', { name: /Expand Owned tasks/i }));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });

    const afterUnfoldWorld = readTileWorldPos(container, SEED_NODE.id);
    const afterUnfoldScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterUnfoldWorld.y).not.toBe(beforeUnfoldWorld.y);
    expect(afterUnfoldScreen.scale).toBeCloseTo(beforeUnfoldScreen.scale, 6);
    expect(afterUnfoldScreen.x).toBeCloseTo(beforeUnfoldScreen.x, 4);
    expect(afterUnfoldScreen.y).toBeCloseTo(beforeUnfoldScreen.y, 4);

    // Now fold synchronously and verify the tile stays anchored at the same screen coordinates.
    fireEvent.click(screen.getByRole('button', { name: /Fold Owned tasks/i }));

    const afterFoldWorld = readTileWorldPos(container, SEED_NODE.id);
    const afterFoldScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterFoldWorld.y).toBe(beforeUnfoldWorld.y);
    expect(afterFoldScreen.scale).toBeCloseTo(beforeUnfoldScreen.scale, 6);
    expect(afterFoldScreen.x).toBeCloseTo(beforeUnfoldScreen.x, 4);
    expect(afterFoldScreen.y).toBeCloseTo(beforeUnfoldScreen.y, 4);
  });

  it('preserves the clicked tile screen position on + more and Load all without resetting zoom', async () => {
    const { container } = render(<AnchorHarness initialTaskCount={2} asyncDelayMs={10} />);

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    const beforeMoreScreen = readTileScreenPos(container, SEED_NODE.id);
    const beforeMoreWorld = readTileWorldPos(container, SEED_NODE.id);

    fireEvent.click(screen.getByRole('button', { name: /\+10 more/i }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });

    const afterMoreWorld = readTileWorldPos(container, SEED_NODE.id);
    const afterMoreScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterMoreWorld.y).not.toBe(beforeMoreWorld.y);
    expect(afterMoreScreen.scale).toBeCloseTo(beforeMoreScreen.scale, 6);
    expect(afterMoreScreen.x).toBeCloseTo(beforeMoreScreen.x, 4);
    expect(afterMoreScreen.y).toBeCloseTo(beforeMoreScreen.y, 4);

    fireEvent.click(screen.getByRole('button', { name: /Load all/i }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });

    const afterAllWorld = readTileWorldPos(container, SEED_NODE.id);
    const afterAllScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterAllWorld.y).not.toBe(afterMoreWorld.y);
    expect(afterAllScreen.scale).toBeCloseTo(beforeMoreScreen.scale, 6);
    expect(afterAllScreen.x).toBeCloseTo(beforeMoreScreen.x, 4);
    expect(afterAllScreen.y).toBeCloseTo(beforeMoreScreen.y, 4);
  });

  it('keeps Fit, 100%, centreId change, and activePath fitting working after branch interactions', async () => {
    const { container } = render(<AnchorHarness initialTaskCount={2} asyncDelayMs={10} />);

    // Zoom in and reset to 100%.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(readPlaneTransform(container).scale).not.toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom to 100%' }));
    expect(readPlaneTransform(container)).toEqual({ offsetX: 16, offsetY: 16, scale: 1 });

    // Fit returns camera to fitted scale (0.85 when test stage has 0x0 viewport in jsdom).
    fireEvent.click(screen.getByRole('button', { name: 'Fit map to view' }));
    expect(readPlaneTransform(container)).toEqual({ offsetX: 16, offsetY: 16, scale: 0.85 });

    // Zoom in, then trigger a traced path -> activePath fitting resets camera cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(readPlaneTransform(container).scale).not.toBe(0.85);
    fireEvent.click(screen.getByRole('button', { name: 'Trace path' }));
    expect(readPlaneTransform(container)).toEqual({ offsetX: 16, offsetY: 16, scale: 0.85 });

    // Zoom in again, then switch centreId -> new centre fits cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch centre' }));
    expect(readPlaneTransform(container)).toEqual({ offsetX: 16, offsetY: 16, scale: 0.85 });
    expect(container.querySelector(`.access-map-tile[data-node-id="${OTHER_SEED.id}"]`)).toBeInTheDocument();
  });
});
