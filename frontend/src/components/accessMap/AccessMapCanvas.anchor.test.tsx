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

const REPORTS_BRANCH: AccessMapBranchDTO = {
  key: 'account:seed-1|out|owns|report',
  direction: 'out',
  edgeKind: 'owns',
  targetKind: 'report',
  label: 'Owned Reports',
  description: 'Reports owned by Alice Seed',
  count: 12,
  truncatedCount: false,
  accessSemantic: 'access',
};

const PROJECTS_BRANCH: AccessMapBranchDTO = {
  key: 'account:seed-1|out|owns|project',
  direction: 'out',
  edgeKind: 'owns',
  targetKind: 'project',
  label: 'Owned Projects',
  description: 'Projects owned by Alice Seed',
  count: 12,
  truncatedCount: false,
  accessSemantic: 'access',
};

function makeBranchNodes(branch: AccessMapBranchDTO, start: number, count: number): { nodes: MapNodeDTO[]; edges: MapEdgeDTO[] } {
  const nodes: MapNodeDTO[] = [];
  const edges: MapEdgeDTO[] = [];
  const targetKind = branch.targetKind ?? 'task';
  for (let i = 0; i < count; i++) {
    const idx = start + i;
    const node = makeNode(`${targetKind}:n-${targetKind}-${idx}`, targetKind, `${targetKind} ${idx}`);
    nodes.push(node);
    edges.push(makeEdge(SEED_NODE.id, node.id, branch.edgeKind, idx));
  }
  return { nodes, edges };
}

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
  categoryDelayMs?: number;
  extraSeedBranches?: readonly AccessMapBranchDTO[];
}

const AnchorHarness: React.FC<AnchorHarnessProps> = ({
  initialTaskCount = 0,
  asyncDelayMs = 0,
  categoryDelayMs = 0,
  extraSeedBranches = [],
}) => {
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
  const [branchesByNode, setBranchesByNode] = useState<Map<string, readonly AccessMapBranchDTO[]>>(
    () => new Map([[SEED_NODE.id, [TASKS_BRANCH, ...extraSeedBranches]]]),
  );
  const [activePath, setActivePath] = useState<AccessMapPathItem | null>(null);
  const [pendingConfirmBranch, setPendingConfirmBranch] = useState<AccessMapBranchDTO | null>(null);

  const applyBranchNodes = useCallback((
    branch: AccessMapBranchDTO,
    start: number,
    count: number,
    nextCur: string | null,
    append: boolean,
  ) => {
    const batch = branch.key === TASKS_BRANCH.key
      ? makeTaskBatch(start, count)
      : makeBranchNodes(branch, start, count);
    setMapState((prev) => {
      const applied = applyBranchBatchToState(
        prev,
        branchEdgesRef.current,
        branch,
        SEED_NODE,
        batch.nodes,
        batch.edges,
        append,
      );
      branchEdgesRef.current = applied.branchEdges;
      setBranchLoadedCount((cPrev) => new Map(cPrev).set(branch.key, applied.loadedCount));
      return applied.state;
    });
    setOpenBranchKeys((prev) => new Set(prev).add(branch.key));
    setBranchNextCursor((prev) => new Map(prev).set(branch.key, nextCur));
    setBranchLoading((prev) => {
      const next = new Map(prev);
      next.delete(branch.key);
      return next;
    });
    if (categoryDelayMs > 0) {
      // Simulate AccessMapPage.lazyLoadNodeCategories arriving asynchronously after branchLoading clears.
      window.setTimeout(() => {
        setBranchesByNode((prev) => {
          const next = new Map(prev);
          for (const node of batch.nodes) {
            next.set(node.id, [
              {
                key: `${node.id}|in|owns|account`,
                direction: 'in',
                edgeKind: 'owns',
                targetKind: 'account',
                label: 'Owners',
                description: 'Owners',
                count: 1,
                truncatedCount: false,
                accessSemantic: 'context',
              },
              {
                key: `${node.id}|out|holds-grant|group`,
                direction: 'out',
                edgeKind: 'holds-grant',
                targetKind: 'group',
                label: 'Shared groups',
                description: 'Shared groups',
                count: 2,
                truncatedCount: false,
                accessSemantic: 'access',
              },
            ]);
          }
          return next;
        });
      }, categoryDelayMs);
    }
  }, [categoryDelayMs]);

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
    window.setTimeout(() => applyBranchNodes(branch, 1, 8, 'cursor-1', false), asyncDelayMs);
  }, [applyBranchNodes, asyncDelayMs, openBranchKeys]);

  const handleLoadMoreBranch = useCallback((branch: AccessMapBranchDTO) => {
    setBranchLoading((prev) => new Map(prev).set(branch.key, true));
    const current = branchLoadedCount.get(branch.key) ?? 0;
    window.setTimeout(() => applyBranchNodes(branch, current + 1, 6, 'cursor-2', true), asyncDelayMs);
  }, [applyBranchNodes, asyncDelayMs, branchLoadedCount]);

  const handleLoadAllBranch = useCallback((branch: AccessMapBranchDTO) => {
    if (branch.count >= 500) {
      setPendingConfirmBranch(branch);
      return;
    }
    setBranchLoading((prev) => new Map(prev).set(branch.key, true));
    const current = branchLoadedCount.get(branch.key) ?? 0;
    window.setTimeout(() => applyBranchNodes(branch, current + 1, 6, null, true), asyncDelayMs);
  }, [applyBranchNodes, asyncDelayMs, branchLoadedCount]);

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
      {pendingConfirmBranch && (
        <button
          type="button"
          onClick={() => {
            const b = pendingConfirmBranch;
            setPendingConfirmBranch(null);
            setBranchLoading((prev) => new Map(prev).set(b.key, true));
            const current = branchLoadedCount.get(b.key) ?? 0;
            window.setTimeout(() => applyBranchNodes(b, current + 1, 8, null, true), asyncDelayMs);
          }}
        >
          Confirm large branch load
        </button>
      )}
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

  it('keeps the clicked tile anchored across sequential multi-branch expands and late child category updates (RELAYHAL-103)', async () => {
    const { container } = render(
      <AnchorHarness
        initialTaskCount={0}
        asyncDelayMs={10}
        categoryDelayMs={20}
        extraSeedBranches={[REPORTS_BRANCH, PROJECTS_BRANCH]}
      />,
    );

    // Simulate user zooming/panning before expanding branches.
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    const stage = container.querySelector<HTMLElement>('.access-map-stage')!;
    fireEvent.keyDown(stage, { key: 'ArrowRight' });
    fireEvent.keyDown(stage, { key: 'ArrowDown' });

    const baselineScreen = readTileScreenPos(container, SEED_NODE.id);
    const baselineWorld = readTileWorldPos(container, SEED_NODE.id);

    // 1. Expand + Owned Reports and wait for both neighbour batch + late lazyLoadNodeCategories.
    fireEvent.click(screen.getByRole('button', { name: /Expand Owned Reports/i }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const afterReportsWorld = readTileWorldPos(container, SEED_NODE.id);
    const afterReportsScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterReportsWorld.y).not.toBe(baselineWorld.y);
    expect(afterReportsScreen.scale).toBeCloseTo(baselineScreen.scale, 6);
    expect(afterReportsScreen.x).toBeCloseTo(baselineScreen.x, 4);
    expect(afterReportsScreen.y).toBeCloseTo(baselineScreen.y, 4);

    // 2. Sequentially expand + Owned Projects on the same tile and wait for neighbour batch + late child categories.
    fireEvent.click(screen.getByRole('button', { name: /Expand Owned Projects/i }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const afterProjectsWorld = readTileWorldPos(container, SEED_NODE.id);
    const afterProjectsScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterProjectsWorld.y).not.toBe(afterReportsWorld.y);
    expect(afterProjectsScreen.scale).toBeCloseTo(baselineScreen.scale, 6);
    expect(afterProjectsScreen.x).toBeCloseTo(baselineScreen.x, 4);
    expect(afterProjectsScreen.y).toBeCloseTo(baselineScreen.y, 4);
  });

  it('keeps the clicked tile anchored when Load all is confirmed via modal', async () => {
    const largeBranch: AccessMapBranchDTO = {
      ...REPORTS_BRANCH,
      key: 'account:seed-1|out|owns|grant',
      targetKind: 'grant',
      label: 'Large grants',
      count: 600,
    };
    const { container } = render(
      <AnchorHarness
        initialTaskCount={2}
        asyncDelayMs={10}
        categoryDelayMs={15}
        extraSeedBranches={[largeBranch]}
      />,
    );

    const beforeModalScreen = readTileScreenPos(container, SEED_NODE.id);
    fireEvent.click(screen.getByRole('button', { name: /Expand Large grants/i }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 45));
    });
    const afterFirstScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterFirstScreen.x).toBeCloseTo(beforeModalScreen.x, 4);
    expect(afterFirstScreen.y).toBeCloseTo(beforeModalScreen.y, 4);

    // Clicking Load all opens a confirmation modal first (intervening render before fetch starts).
    const loadAllButtons = screen.getAllByRole('button', { name: /Load all/i });
    fireEvent.click(loadAllButtons[loadAllButtons.length - 1]);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm large branch load' }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 45));
    });

    const afterConfirmScreen = readTileScreenPos(container, SEED_NODE.id);
    expect(afterConfirmScreen.x).toBeCloseTo(beforeModalScreen.x, 4);
    expect(afterConfirmScreen.y).toBeCloseTo(beforeModalScreen.y, 4);
  });
});
