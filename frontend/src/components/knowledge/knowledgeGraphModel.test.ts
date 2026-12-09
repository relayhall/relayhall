import { describe, expect, it, vi } from 'vitest';
import {
  GRAPH_EDGES_BATCH_MAX,
  GRAPH_EXPAND_PAGE,
  GRAPH_LABEL_MAX_CHARS,
  GRAPH_MAX_EDGES,
  GRAPH_MAX_NODES,
  GRAPH_PAIRWISE_CONCURRENCY,
  GRAPH_PAIRWISE_GROUP_SIZE,
  applyEdgesToGraph,
  applyLayoutPositions,
  applyNeighbourhoodToGraph,
  buildLayoutInput,
  buildPairwiseEdgeBatches,
  collapseGraphBranch,
  collapsibleLeafIds,
  dedupeHandlesForEdges,
  describeNodeRelations,
  graphNodeVisualKind,
  isDocumentGraphNode,
  isMixedDescriptorRefusal,
  knowledgeGraphHref,
  knowledgeGraphPath,
  nodeExpandAction,
  nodeSetSignature,
  runBoundedConcurrency,
  GRAPH_OVERVIEW_CLUSTER_CAP,
  graphTabSourcesOf,
  isPreG6aOverviewRefusal,
  layoutOverviewClusters,
  sourceDeclaresGraph,
  sourceSupportsGraphTab,
  GRAPH_OVERVIEW_CLUSTER_EDGES_CAP,
  GRAPH_OVERVIEW_COUNT_MAX,
  clusterSatellites,
  fitCameraToBounds,
  formatGraphReferenceSummary,
  galaxyOrphanRing,
  loadGraphNeighbourhood,
  loadGraphOverview,
  loadNoteLinks,
  overviewClusterRadius,
  truncateGraphLabel,
  clientPointToSvgViewBox,
  unescapeGraphDisplayTitle,
  zoomCameraAtCursor,
  computeHubContainmentBubble,
  computeScreenLabelAABB,
  aabbOverlaps,
  cullOverlappingGraphLabels,
  labelPriorityRank,
  resolveGraphNodeLabelTier,
  GRAPH_GALAXY_MAX_NODES,
  GRAPH_LOAD_ALL_MAX_BATCH,
  GRAPH_CLUSTER_BATCH_SIZE,
  GRAPH_CLUSTER_BATCH_MAX_PAGES,
  GRAPH_MAX_CONCURRENT_LIST_FETCHES,
  loadClusterNotes,
  type GraphLabelCandidate,
  type GraphEdgesAnswer,
  type GraphNeighbourhoodPage,
  type GraphState,
  type OverviewClusterItem,
} from './knowledgeGraph';
import {
  computeGalaxyOverviewLayout,
  computeKnowledgeGraphLayout,
  createLiveGalaxyPhysicsSimulation,
  GALAXY_PHYSICS_ALPHA_MIN,
  GRAPH_LAYOUT_MAX_TICKS,
} from './knowledgeGraphLayout';
import {
  createLocalGraphDragSimulation,
  LOCAL_DRAG_ALPHA_MIN,
  LOCAL_DRAG_MAX_FRAMES,
} from './knowledgeGraphLayout';
import {
  KnowledgeGraphWorkerClient,
  type MinimalGraphWorker,
} from './knowledgeGraphWorkerClient';
import type { KnowledgeGraphWorkerRequest } from './knowledgeGraphWorkerProtocol';
import type { KnowledgeSource } from './knowledgeModel';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

vi.setConfig({ testTimeout: 45_000 });

const COMPARTMENT = { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' };

function makeSource(notes?: KnowledgeSource['notes']): KnowledgeSource {
  return {
    id: '00000000-0000-4000-8000-000000000101',
    name: 'Vault',
    claimsMode: 'asserted',
    ...(notes ? { notes } : {}),
  };
}

function makeInProcessWorker(): MinimalGraphWorker {
  const worker: MinimalGraphWorker = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(msg: KnowledgeGraphWorkerRequest) {
      queueMicrotask(() => {
        try {
          const result = computeKnowledgeGraphLayout(msg.input);
          worker.onmessage?.({ data: { seq: msg.seq, ok: true, result } } as MessageEvent);
        } catch (err) {
          worker.onmessage?.({
            data: { seq: msg.seq, ok: false, error: err instanceof Error ? err.message : String(err) },
          } as MessageEvent);
        }
      });
    },
    terminate() {},
  };
  return worker;
}

describe('knowledgeGraph capability gate, routing, labels and visual kinds (§3.7)', () => {
  it('declares graph support ONLY when both neighbourhood and edges are true', () => {
    expect(sourceDeclaresGraph(undefined)).toBe(false);
    expect(sourceDeclaresGraph(makeSource())).toBe(false);
    expect(sourceDeclaresGraph(makeSource({ protocol_version: 1, neighbourhood: true }))).toBe(false);
    expect(sourceDeclaresGraph(makeSource({ protocol_version: 1, edges: true }))).toBe(false);
    expect(
      sourceDeclaresGraph(makeSource({ protocol_version: 1, links: true, list: true, backlinks: true })),
    ).toBe(false);
    expect(
      sourceDeclaresGraph(makeSource({ protocol_version: 1, neighbourhood: true, edges: true })),
    ).toBe(true);
  });

  it('builds graph URLs from source id and sealed handle only, never noteId', () => {
    const path = knowledgeGraphPath('src-1', 'kh.sealed.handle+v1');
    expect(path).toBe('/knowledge/graph?s=src-1&h=kh.sealed.handle%2Bv1');
    expect(path).not.toContain('noteId');
    const href = knowledgeGraphHref('src-1', 'kh.sealed.handle');
    expect(href).toMatch(/\/knowledge\/graph\?s=src-1&h=kh\.sealed\.handle$/);
  });

  it('truncates canvas labels cleanly at 60 Unicode code points', () => {
    const exact60 = 'A'.repeat(60);
    expect(truncateGraphLabel(exact60)).toBe(exact60);
    expect(Array.from(truncateGraphLabel(exact60)).length).toBe(GRAPH_LABEL_MAX_CHARS);

    const over60 = 'B'.repeat(85);
    const cut = truncateGraphLabel(over60);
    expect(Array.from(cut).length).toBe(60);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.slice(0, 59)).toBe('B'.repeat(59));
  });

  it('derives node visual kinds solely from category and contentKind, marking documents as leaves', () => {
    expect(graphNodeVisualKind('relaybrain:note-moc', 'docs')).toBe('moc');
    expect(graphNodeVisualKind('kf:hub-architecture', 'docs')).toBe('moc');
    expect(graphNodeVisualKind('relaybrain:note-decision', 'docs')).toBe('decision');
    expect(graphNodeVisualKind('relaybrain:document', 'docs')).toBe('document');
    expect(graphNodeVisualKind('kf:shared', 'document')).toBe('document');
    expect(graphNodeVisualKind('kf:shared', 'docs')).toBe('note');
    expect(isDocumentGraphNode({ category: 'relaybrain:document', contentKind: 'docs' })).toBe(true);
    expect(isDocumentGraphNode({ category: 'kf:shared', contentKind: 'docs' })).toBe(false);
  });

  it('KV-G6b+TAB: enables Graph tab when notes.list OR (neighbourhood && edges) is declared, keeping sourceDeclaresGraph strict', () => {
    const none = makeSource();
    const listOnly = makeSource({ protocol_version: 1, list: true });
    const neighOnly = makeSource({ protocol_version: 1, neighbourhood: true });
    const fullV6 = makeSource({ protocol_version: 1, list: true, neighbourhood: true, edges: true });
    const localOnly = makeSource({ protocol_version: 1, neighbourhood: true, edges: true });

    expect(sourceSupportsGraphTab(undefined)).toBe(false);
    expect(sourceSupportsGraphTab(none)).toBe(false);
    expect(sourceSupportsGraphTab(neighOnly)).toBe(false);
    expect(sourceSupportsGraphTab(listOnly)).toBe(true);
    expect(sourceSupportsGraphTab(localOnly)).toBe(true);
    expect(sourceSupportsGraphTab(fullV6)).toBe(true);
    expect(sourceDeclaresGraph(listOnly)).toBe(false);
    expect(graphTabSourcesOf([none, neighOnly, listOnly, fullV6])).toEqual([listOnly, fullV6]);

    expect(isPreG6aOverviewRefusal('source_protocol_error')).toBe(true);
    expect(isPreG6aOverviewRefusal('invalid_request')).toBe(true);
    expect(isPreG6aOverviewRefusal('not_available_yet')).toBe(false);
    expect(isPreG6aOverviewRefusal('source_unavailable')).toBe(false);

    const sixtyFive = Array.from({ length: 65 }, (_, i) => ({
      clusterId: `cluster:moc:${String(i).padStart(24, '0')}`,
      kind: 'moc' as const,
      label: `Cluster ${i}`,
    }));
    const points = layoutOverviewClusters(sixtyFive);
    expect(points).toHaveLength(GRAPH_OVERVIEW_CLUSTER_CAP);
    for (const pt of points) {
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
    }
  });
});

describe('N8 node identity, handle healing, deduplicated edges and collapse (E918, §3.7)', () => {
  it('keys nodes by noteId, heals to newest handle on re-read, and sends one handle per noteId to edges', () => {
    const focusPage: GraphNeighbourhoodPage = {
      sourceId: 'src-1',
      start: {
        handle: 'kh.seed.v1',
        noteId: 'nid-seed',
        title: 'Seed Note',
        contentKind: 'docs',
        category: 'kf:shared',
        compartment: COMPARTMENT,
      },
      nodes: [
        {
          handle: 'kh.alpha.v1',
          noteId: 'nid-alpha',
          title: 'Alpha',
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: COMPARTMENT,
          depth: 1,
          linked: true,
          backlinked: false,
        },
        {
          handle: 'kh.legacy-no-id',
          title: 'Legacy Without NoteId',
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: COMPARTMENT,
          depth: 1,
          linked: false,
          backlinked: true,
        },
      ],
      truncated: false,
      partial: false,
    };

    const focus = applyNeighbourhoodToGraph(null, null, focusPage, 'focus');
    let state = applyLayoutPositions(focus.state, [
      { id: 'nid-seed', x: 0, y: 0 },
      { id: 'nid-alpha', x: 120, y: -40 },
      { id: 'kh.legacy-no-id', x: -110, y: 55 },
    ]);

    expect(state.nodes.size).toBe(3);
    expect(state.nodes.get('nid-alpha')?.handle).toBe('kh.alpha.v1');
    expect(state.nodes.get('nid-alpha')?.x).toBe(120);
    expect(state.nodes.get('nid-alpha')?.pinned).toBe(true);

    // Expand kh.legacy-no-id; it re-reads nid-alpha with a newer rotated handle kh.alpha.v2!
    const expandPage: GraphNeighbourhoodPage = {
      sourceId: 'src-1',
      start: {
        handle: 'kh.legacy-no-id',
        title: 'Legacy Without NoteId',
        contentKind: 'docs',
        category: 'kf:shared',
        compartment: COMPARTMENT,
      },
      nodes: [
        {
          handle: 'kh.alpha.v2',
          noteId: 'nid-alpha',
          title: 'Alpha',
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: COMPARTMENT,
          depth: 1,
          linked: true,
          backlinked: false,
        },
        {
          handle: 'kh.beta.v2',
          noteId: 'nid-beta',
          title: 'Beta Child',
          contentKind: 'docs',
          category: 'relaybrain:document',
          compartment: COMPARTMENT,
          depth: 1,
          linked: true,
          backlinked: false,
        },
      ],
      truncated: false,
      partial: false,
    };

    const expanded = applyNeighbourhoodToGraph(state, 'kh.legacy-no-id', expandPage, 'expand');
    state = expanded.state;

    // Still 4 unique nodes (nid-alpha was healed in place, not duplicated!).
    expect(state.nodes.size).toBe(4);
    const alpha = state.nodes.get('nid-alpha')!;
    expect(alpha.handle).toBe('kh.alpha.v2');
    // Existing node stayed frozen at its exact coordinates!
    expect(alpha.x).toBe(120);
    expect(alpha.y).toBe(-40);
    expect(alpha.pinned).toBe(true);

    // Document node is marked as a leaf endpoint (cannot expand).
    const beta = state.nodes.get('nid-beta')!;
    expect(beta.isDocumentLeaf).toBe(true);
    expect(nodeExpandAction(state, beta)).toEqual({ kind: 'none' });

    // Deduplicating candidate nodes with duplicate noteIds sends strictly ONE (newest) handle per noteId.
    const { handles } = dedupeHandlesForEdges(
      [{ ...alpha, handle: 'kh.alpha.stale' }, alpha, beta],
      state.nodes,
    );
    expect(handles).toEqual(['kh.alpha.v2', 'kh.beta.v2']);

    // Collapse on kh.legacy-no-id removes nid-beta (only linked to kh.legacy-no-id)
    // while keeping nid-alpha (which is also linked from nid-seed!).
    expect(collapsibleLeafIds(state, 'kh.legacy-no-id')).toEqual(['nid-beta']);
    const collapsed = collapseGraphBranch(state, 'kh.legacy-no-id');
    expect(collapsed.nodes.has('nid-beta')).toBe(false);
    expect(collapsed.nodes.has('nid-alpha')).toBe(true);
    expect(collapsed.nodes.has('nid-seed')).toBe(true);

    // Directional relation descriptions reflect links to / linked from.
    const seedRels = describeNodeRelations(collapsed, 'nid-seed');
    expect(seedRels).toEqual([
      expect.objectContaining({ direction: 'links to' }),
      expect.objectContaining({ direction: 'linked from' }),
    ]);

    expect(isMixedDescriptorRefusal('invalid_handles')).toBe(true);
    expect(isMixedDescriptorRefusal('mixed_descriptor_versions')).toBe(true);
    expect(isMixedDescriptorRefusal('not_available_yet')).toBe(false);
  });

  it('drops edges to unreleased handles and enforces the 400-edge cap', () => {
    const nodes = Array.from({ length: 24 }, (_, idx) => ({
      handle: `kh.n${idx}`,
      noteId: `nid-${idx}`,
      title: `Node ${idx}`,
      contentKind: 'docs',
      category: 'kf:shared',
      compartment: COMPARTMENT,
      depth: 1,
      linked: false,
      backlinked: false,
    }));
    const page: GraphNeighbourhoodPage = {
      sourceId: 'src-1',
      start: {
        handle: 'kh.seed',
        noteId: 'nid-seed',
        title: 'Seed',
        contentKind: 'docs',
        category: 'kf:shared',
        compartment: COMPARTMENT,
      },
      nodes,
      truncated: false,
      partial: false,
    };
    let { state } = applyNeighbourhoodToGraph(null, null, page, 'focus');

    // Attempt to inject an edge to an unreleased handle plus 450 valid directed pairs.
    const candidateEdges: GraphEdgesAnswer['edges'] = [
      { from: 'kh.seed', to: 'kh.UNRELEASED_SECRET' },
      { from: 'kh.UNRELEASED_SECRET', to: 'kh.seed' },
      { from: 'kh.seed', to: 'kh.seed' },
    ];
    const handles = ['kh.seed', ...nodes.map((n) => n.handle)];
    for (let i = 0; i < handles.length; i += 1) {
      for (let j = 0; j < handles.length; j += 1) {
        if (i !== j) candidateEdges.push({ from: handles[i], to: handles[j] });
      }
    }
    expect(candidateEdges.length).toBeGreaterThan(500);

    state = applyEdgesToGraph(state, { sourceId: 'src-1', edges: candidateEdges, partial: false });
    expect(state.edges.size).toBe(GRAPH_MAX_EDGES);
    for (const e of state.edges.values()) {
      expect(state.nodes.has(e.fromId)).toBe(true);
      expect(state.nodes.has(e.toId)).toBe(true);
      expect(e.fromId).not.toBe(e.toId);
    }
  });
});

describe('KnowledgeGraphWorkerClient lifecycle, supersession and fault handling', () => {
  it('computes frozen coordinates inside fixed 300-tick budget while holding pinned nodes steady', async () => {
    const client = new KnowledgeGraphWorkerClient(makeInProcessWorker);
    const res = await client.submit({
      nodes: [
        { id: 'seed', x: 0, y: 0, pinned: true },
        { id: 'frozen-a', x: 140, y: -60, pinned: true },
        { id: 'child-1', x: 150, y: -50, pinned: false },
        { id: 'child-2', x: 145, y: -55, pinned: false },
      ],
      edges: [
        { source: 'seed', target: 'frozen-a' },
        { source: 'frozen-a', target: 'child-1' },
        { source: 'frozen-a', target: 'child-2' },
      ],
    }).result;

    expect(res.ticksRun).toBe(GRAPH_LAYOUT_MAX_TICKS);
    const byId = new Map(res.positions.map((p) => [p.id, p]));
    expect(byId.get('seed')).toEqual({ id: 'seed', x: 0, y: 0 });
    expect(byId.get('frozen-a')).toEqual({ id: 'frozen-a', x: 140, y: -60 });
    expect(Number.isFinite(byId.get('child-1')!.x)).toBe(true);
    expect(Number.isFinite(byId.get('child-2')!.y)).toBe(true);
    client.dispose();
  });

  it('calls onFailure when worker creation throws, worker errors, or coordinates contain NaN', async () => {
    const failures: string[] = [];

    // 1. Worker factory throws (e.g. blocked by browser policy)
    const blockedClient = new KnowledgeGraphWorkerClient(
      () => {
        throw new Error('Blocked by policy');
      },
      (err) => failures.push(err.message),
    );
    await expect(
      blockedClient.submit({ nodes: [{ id: 'n1', x: 0, y: 0, pinned: false }], edges: [] }).result,
    ).rejects.toThrow(/Blocked by policy/);
    expect(failures).toEqual(['Blocked by policy']);

    // 2. Worker returns NaN coordinate
    const corruptClient = new KnowledgeGraphWorkerClient(
      () => {
        const w: MinimalGraphWorker = {
          onmessage: null,
          onerror: null,
          postMessage(msg) {
            queueMicrotask(() => {
              w.onmessage?.({
                data: {
                  seq: msg.seq,
                  ok: true,
                  result: { positions: [{ id: 'n1', x: Number.NaN, y: 0 }], ticksRun: 10, durationMs: 1 },
                },
              } as MessageEvent);
            });
          },
          terminate() {},
        };
        return w;
      },
      (err) => failures.push(err.message),
    );
    await expect(
      corruptClient.submit({ nodes: [{ id: 'n1', x: 0, y: 0, pinned: false }], edges: [] }).result,
    ).rejects.toThrow(/Invalid layout coordinates/);
    expect(failures).toHaveLength(2);
  });
});

describe('Synthetic 10,000-note responsiveness proof & E899 A2 150-node pairwise benchmark (§3.7, v5 §11)', () => {
  it('scales on 10,000 notes / 40,000 links / 200 MOCs / 1 hub with 1,500 backlinks', async () => {
    // Build synthetic 10,000-note corpus:
    //   - note-0      : central hub with 1,500 backlinks (notes 1..1500 link to note-0)
    //   - notes 1..200: 200 MOCs
    //   - notes 0..9999: 10,000 total notes and 40,000 total directed links
    const TOTAL_NOTES = 10_000;
    const TOTAL_MOCS = 200;
    const HUB_BACKLINKS = 1_500;
    const TARGET_TOTAL_LINKS = 40_000;

    const outgoing = Array.from({ length: TOTAL_NOTES }, () => [] as number[]);
    const incoming = Array.from({ length: TOTAL_NOTES }, () => [] as number[]);
    const edgeSet = new Set<number>();
    const addLink = (u: number, v: number): boolean => {
      if (u === v) return false;
      const key = u * TOTAL_NOTES + v;
      if (edgeSet.has(key)) return false;
      edgeSet.add(key);
      outgoing[u].push(v);
      incoming[v].push(u);
      return true;
    };

    // 1,500 backlinks into hub 0
    for (let i = 1; i <= HUB_BACKLINKS; i += 1) {
      addLink(i, 0);
    }
    // Distribute remaining links deterministically across MOCs and notes to reach exact 40,000 links
    let cursor = 1;
    while (edgeSet.size < TARGET_TOTAL_LINKS) {
      const u = cursor % TOTAL_NOTES;
      const step = Math.floor(cursor / TOTAL_NOTES) + 1;
      const v = (u + step * 37) % TOTAL_NOTES;
      addLink(u, v || 1);
      cursor += 1;
    }

    expect(TOTAL_NOTES).toBe(10_000);
    expect(edgeSet.size).toBe(40_000);
    expect(incoming[0].length).toBe(1_500);

    const categoryOf = (idx: number) => (idx >= 1 && idx <= TOTAL_MOCS ? 'relaybrain:note-moc' : 'kf:shared');
    const handleOf = (idx: number) => `kh.synth.${idx}`;
    const noteIdOf = (idx: number) => `nid-synth-${idx}`;
    const indexFromHandle = (h: string): number => Number(h.slice('kh.synth.'.length));

    let relayedRequests = 0;

    const syntheticNeighbourhood = (handle: string, after?: string): GraphNeighbourhoodPage => {
      relayedRequests += 1;
      const idx = indexFromHandle(handle);
      const startOffset = after ? Number(after) : 0;
      const peers = [...new Set([...outgoing[idx], ...incoming[idx]])];
      const slice = peers.slice(startOffset, startOffset + GRAPH_EXPAND_PAGE);
      const nextOffset = startOffset + slice.length;
      const truncated = nextOffset < peers.length;
      return {
        sourceId: 'src-synth',
        start: {
          handle: handleOf(idx),
          noteId: noteIdOf(idx),
          title: idx === 0 ? 'Central Topic Hub' : `Synthetic Note ${idx}`,
          contentKind: 'docs',
          category: categoryOf(idx),
          compartment: COMPARTMENT,
        },
        nodes: slice.map((peerIdx) => ({
          handle: handleOf(peerIdx),
          noteId: noteIdOf(peerIdx),
          title: `Synthetic Note ${peerIdx}`,
          contentKind: 'docs',
          category: categoryOf(peerIdx),
          compartment: COMPARTMENT,
          depth: 1,
          linked: outgoing[idx].includes(peerIdx),
          backlinked: incoming[idx].includes(peerIdx),
        })),
        truncated,
        ...(truncated ? { after: String(nextOffset) } : {}),
        partial: false,
      };
    };

    const syntheticEdges = async (handles: readonly string[]): Promise<GraphEdgesAnswer> => {
      expect(handles.length).toBeLessThanOrEqual(GRAPH_EDGES_BATCH_MAX);
      relayedRequests += 1;
      // Simulate realistic async IPC turn so concurrency pool exercises all 4 lanes.
      await new Promise((r) => setTimeout(r, 1));
      const indices = handles.map(indexFromHandle);
      const indexSet = new Set(indices);
      const edges: GraphEdgesAnswer['edges'] = [];
      for (const u of indices) {
        for (const v of outgoing[u]) {
          if (indexSet.has(v)) {
            edges.push({ from: handleOf(u), to: handleOf(v) });
          }
        }
      }
      return { sourceId: 'src-synth', edges, partial: false };
    };

    // 1. Focus on the 1,500-backlink hub: exact 2 relayed requests, 1 + 24 = 25 nodes!
    const focusNeigh = syntheticNeighbourhood(handleOf(0));
    expect(focusNeigh.nodes).toHaveLength(24);
    const focusApplied = applyNeighbourhoodToGraph(null, null, focusNeigh, 'focus');
    let state: GraphState = focusApplied.state;
    const focusBatch = dedupeHandlesForEdges(focusApplied.batchNodes, state.nodes);
    expect(focusBatch.handles).toHaveLength(25);
    state = applyEdgesToGraph(state, await syntheticEdges(focusBatch.handles), focusBatch.handleToId);

    expect(relayedRequests).toBe(2);
    expect(state.nodes.size).toBe(25);

    // 2. Expand hub in pages of 24 up to the 150-node cap; verify 151st node is refused!
    const pageCounts: number[] = [25];
    while (!state.capReached) {
      const hubNode = state.nodes.get(state.seedId)!;
      expect(hubNode.truncated).toBe(true);
      expect(hubNode.after).toBeDefined();
      const page = syntheticNeighbourhood(hubNode.handle, hubNode.after);
      expect(page.nodes).toHaveLength(24);
      const applied = applyNeighbourhoodToGraph(state, state.seedId, page, 'expand');
      state = applied.state;
      const batch = dedupeHandlesForEdges(applied.batchNodes, state.nodes);
      expect(batch.handles.length).toBeLessThanOrEqual(25);
      state = applyEdgesToGraph(state, await syntheticEdges(batch.handles), batch.handleToId);
      pageCounts.push(state.nodes.size);
    }

    // Pages progressed by 24 until hitting exact 150 cap and refusing the remaining 19 nodes of page 7 (151st..169th)!
    expect(pageCounts).toEqual([25, 49, 73, 97, 121, 145, 150]);
    expect(state.nodes.size).toBe(GRAPH_MAX_NODES);
    expect(state.capReached).toBe(true);
    expect(nodeExpandAction(state, state.nodes.get(state.seedId)!)).toMatchObject({
      disabled: true,
      reason: 'cap',
    });

    // 3. Measure Worker layout at the 150-node cap (fixed 300 ticks).
    const client = new KnowledgeGraphWorkerClient(makeInProcessWorker);
    const layout150 = await client.submit(buildLayoutInput(state)).result;
    expect(layout150.positions).toHaveLength(150);
    expect(layout150.ticksRun).toBe(300);
    state = applyLayoutPositions(state, layout150.positions);

    // 4. Also measure 1,000-node Worker layout per v5 §11 benchmark line.
    const nodes1000 = Array.from({ length: 1_000 }, (_, i) => ({
      id: `n-${i}`,
      x: (i % 40) * 30,
      y: Math.floor(i / 40) * 30,
      pinned: i === 0,
    }));
    const edges1000 = Array.from({ length: 1_500 }, (_, i) => ({
      source: `n-${i % 1_000}`,
      target: `n-${(i * 13 + 7) % 1_000}`,
    }));
    const layout1000 = await client.submit({ nodes: nodes1000, edges: edges1000 }).result;
    expect(layout1000.positions).toHaveLength(1_000);
    expect(layout1000.ticksRun).toBe(300);
    client.dispose();

    // 5. E899 A2: Measure pairwise "Find links between all shown notes" at 150 nodes.
    const batches = buildPairwiseEdgeBatches(state.nodes);
    expect(GRAPH_PAIRWISE_GROUP_SIZE).toBe(12);
    expect(batches).toHaveLength(78);
    for (const b of batches) {
      expect(b.handles.length).toBeLessThanOrEqual(24);
    }

    let inFlight = 0;
    let maxInFlight = 0;
    let pairwiseCallCount = 0;
    const pairwiseStart = performance.now();
    await runBoundedConcurrency(batches, GRAPH_PAIRWISE_CONCURRENCY, async (batch) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      pairwiseCallCount += 1;
      try {
        const ans = await syntheticEdges(batch.handles);
        state = applyEdgesToGraph(state, ans, batch.handleToId);
        return true;
      } finally {
        inFlight -= 1;
      }
    });
    const pairwiseWallMs = Math.round((performance.now() - pairwiseStart) * 100) / 100;

    expect(pairwiseCallCount).toBe(78);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(state.edges.size).toBeLessThanOrEqual(GRAPH_MAX_EDGES);
    expect(nodeSetSignature(state.nodes).split('\u0000')).toHaveLength(150);

    // Emit recorded measurements for the Builder Report (timings recorded, not gating per §3.7).
    console.info(
      JSON.stringify({
        benchmark: 'kv-g5-synthetic-10k',
        notes: TOTAL_NOTES,
        links: edgeSet.size,
        mocs: TOTAL_MOCS,
        hubBacklinks: HUB_BACKLINKS,
        focusRelayedRequests: 2,
        hubExpandCounts: pageCounts,
        workerLayout150Ms: Math.round(layout150.durationMs * 100) / 100,
        workerLayout1000Ms: Math.round(layout1000.durationMs * 100) / 100,
        pairwise150Calls: pairwiseCallCount,
        pairwiseMaxConcurrency: maxInFlight,
        pairwise150WallMs: pairwiseWallMs,
      }),
    );
  });
});

describe('KV-G7b galaxy overview, link pass-through, and layout scaling', () => {
  it('passes through validated noteCount/documentCount/mocCount, orphanCount, and clusterEdges while rejecting invalid bounds', async () => {
    const SRC = '00000000-0000-4000-8000-000000000771';
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            {
              clusterId: 'cluster:compartment:a',
              kind: 'compartment',
              label: 'Alpha Hub',
              category: null,
              compartment: 'a',
              noteCount: 16,
              documentCount: 4,
              mocCount: 2,
            },
            {
              clusterId: 'cluster:compartment:b',
              kind: 'compartment',
              label: 'Beta Hub',
              category: null,
              compartment: 'b',
              noteCount: 4,
              documentCount: 1,
              mocCount: 0,
            },
          ],
          clusterEdges: [
            { from: 'cluster:compartment:a', to: 'cluster:compartment:b', weight: 5 },
          ],
          orphanCount: 12,
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const ok = await loadGraphOverview({ sourceId: SRC, group: 'compartment' });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.page.orphanCount).toBe(12);
      expect(ok.page.clusters[0].noteCount).toBe(16);
      expect(ok.page.clusterEdges).toEqual([
        { from: 'cluster:compartment:a', to: 'cluster:compartment:b', weight: 5 },
      ]);
    }

    // Invalid cluster edge ordering (from >= to) fails closed cleanly
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            { clusterId: 'cluster:compartment:a', kind: 'compartment', label: 'A', category: null, compartment: 'a' },
            { clusterId: 'cluster:compartment:b', kind: 'compartment', label: 'B', category: null, compartment: 'b' },
          ],
          clusterEdges: [{ from: 'cluster:compartment:b', to: 'cluster:compartment:a', weight: 1 }],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const bad = await loadGraphOverview({ sourceId: SRC, group: 'compartment' });
    expect(bad.ok).toBe(false);

    // loadNoteLinks decodes valid v5 /knowledge-contents/links responses cleanly
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sourceId: SRC,
          start: { handle: 'kh.src', title: 'Source Note', contentKind: 'docs', category: 'kf:shared', compartment: COMPARTMENT },
          links: [{ handle: 'kh.target', title: 'Linked Target', contentKind: 'docs', category: 'kf:shared', compartment: COMPARTMENT }],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const linksRes = await loadNoteLinks({ handle: 'kh.src' });
    expect(linksRes.ok).toBe(true);
    if (linksRes.ok) {
      expect(linksRes.data.start.title).toBe('Source Note');
      expect(linksRes.data.links[0].title).toBe('Linked Target');
    }

    // loadGraphNeighbourhood accepts numeric revisions + enriched task subtask metadata on start.references
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sourceId: SRC,
          start: {
            handle: 'kh.src',
            title: 'Source Note',
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: COMPARTMENT,
            references: [
              { kind: 'task', id: 'task-1', revision: 7, title: 'Board Sprint Task', status: 'active', subtaskCount: 4, completedSubtaskCount: 3 },
            ],
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const neighRes = await loadGraphNeighbourhood({ handle: 'kh.src', depth: 1 });
    expect(neighRes.ok).toBe(true);
    if (neighRes.ok) {
      expect(neighRes.data.start.references?.[0]).toMatchObject({
        kind: 'task',
        revision: '7',
        title: 'Board Sprint Task',
        subtaskCount: 4,
        completedSubtaskCount: 3,
      });
    }
  });

  it('scales hub radius proportionally to sqrt(noteCount) and generates deterministic satellites & orphan rings', () => {
    const small: OverviewClusterItem = {
      clusterId: 'c:1',
      kind: 'compartment',
      label: 'Small',
      category: null,
      compartment: 'c1',
      noteCount: 4,
      documentCount: 1,
      mocCount: 0,
    };
    const large: OverviewClusterItem = {
      clusterId: 'c:2',
      kind: 'compartment',
      label: 'Large',
      category: null,
      compartment: 'c2',
      noteCount: 64,
      documentCount: 12,
      mocCount: 3,
    };
    expect(overviewClusterRadius(large)).toBeGreaterThan(overviewClusterRadius(small));

    const points = layoutOverviewClusters(
      [small, large],
      960,
      560,
      [{ from: 'c:1', to: 'c:2', weight: 4 }],
    );
    expect(points).toHaveLength(2);
    expect(points[1].radius).toBe(overviewClusterRadius(large));
    expect(Number.isFinite(points[0].x)).toBe(true);
    expect(Number.isFinite(points[1].x)).toBe(true);

    const sats = clusterSatellites(points[1]);
    expect(sats.some((s) => s.kind === 'document')).toBe(true);
    expect(sats.some((s) => s.kind === 'moc')).toBe(true);
    expect(sats.some((s) => s.kind === 'note')).toBe(true);

    const orphans = galaxyOrphanRing(points, 100, 480, 280);
    expect(orphans).not.toBeNull();
    expect(orphans!.dots.length).toBeGreaterThan(0);
    expect(orphans!.ringRadius).toBeGreaterThan(0);

    const fitted = fitCameraToBounds(
      { minX: -120, maxX: 240, minY: -80, maxY: 180 },
      960,
      560,
      0.25,
      3.5,
    );
    expect(fitted.scale).toBeGreaterThanOrEqual(0.25);
    expect(fitted.scale).toBeLessThanOrEqual(3.5);
  });

  it('computes deterministic force-directed galaxy positions respecting weighted clusterEdges', () => {
    const out1 = computeGalaxyOverviewLayout({
      nodes: [
        { id: 'c:1', radius: 42, cloudRadius: 24 },
        { id: 'c:2', radius: 58, cloudRadius: 32 },
        { id: 'c:3', radius: 34, cloudRadius: 18 },
      ],
      edges: [{ from: 'c:1', to: 'c:2', weight: 8 }],
      width: 960,
      height: 560,
    });
    const out2 = computeGalaxyOverviewLayout({
      nodes: [
        { id: 'c:1', radius: 42, cloudRadius: 24 },
        { id: 'c:2', radius: 58, cloudRadius: 32 },
        { id: 'c:3', radius: 34, cloudRadius: 18 },
      ],
      edges: [{ from: 'c:1', to: 'c:2', weight: 8 }],
      width: 960,
      height: 560,
    });
    expect(out1).toEqual(out2);
    expect(out1.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  it('formats enriched Board Task reference summaries with status and subtask progress', () => {
    expect(
      formatGraphReferenceSummary({
        kind: 'task',
        id: 't-1',
        revision: '4',
        title: 'Ship Galaxy Graph',
        status: 'active',
        subtaskCount: 5,
        completedSubtaskCount: 3,
      }),
    ).toBe('Ship Galaxy Graph · active · 3/5 subtasks');
    expect(GRAPH_OVERVIEW_CLUSTER_EDGES_CAP).toBe(240);
    expect(GRAPH_OVERVIEW_COUNT_MAX).toBe(1_000_000);
  });
});


describe('KV-G8 Graph 2.0 model: unescapeGraphDisplayTitle, cursor-zoom, AABB label culling, containment bubble & live d3-force physics', () => {
  it('unescapes literal \\uXXXX sequences (e.g. \\u2014 -> —) while leaving control chars, surrogates, and malformed sequences untouched', () => {
    expect(unescapeGraphDisplayTitle('Vault \\u2014 Second Brain \\u2013 Overview \\u2026')).toBe(
      'Vault — Second Brain – Overview …',
    );
    expect(unescapeGraphDisplayTitle('Control \\u0000 \\u001f \\u007f \\u009f and surrogate \\ud800 \\udfff')).toBe(
      'Control \\u0000 \\u001f \\u007f \\u009f and surrogate \\ud800 \\udfff',
    );
    expect(unescapeGraphDisplayTitle('Malformed \\u12G4 plain text')).toBe(
      'Malformed \\u12G4 plain text',
    );
    expect(truncateGraphLabel('Topic \\u2014 Map', 60)).toBe('Topic — Map');
    expect(GRAPH_GALAXY_MAX_NODES).toBe(1000);
    expect(GRAPH_LOAD_ALL_MAX_BATCH).toBe(1000);
    expect(GRAPH_CLUSTER_BATCH_SIZE).toBe(50);
    expect(GRAPH_CLUSTER_BATCH_MAX_PAGES).toBe(3);
    expect(GRAPH_MAX_CONCURRENT_LIST_FETCHES).toBe(2);
  });

  it('supports noteType=moc in loadClusterNotes and unescapes cluster/note titles', async () => {
    const urls: string[] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          status: 'list',
          sourceId: 'src-1',
          notes: [
            {
              handle: 'kh.moc.1',
              title: 'Architecture \\u2014 MOC',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: COMPARTMENT,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const cluster: OverviewClusterItem = {
      clusterId: 'cluster:compartment:shared',
      kind: 'compartment',
      label: 'Shared \\u2014 Hub',
      compartment: COMPARTMENT.id,
      noteCount: 120,
      mocCount: 4,
    };
    const res = await loadClusterNotes({
      sourceId: 'src-1',
      cluster,
      noteType: 'moc',
    });
    expect(res.ok).toBe(true);
    expect(urls[0]).toContain('type=moc');
    if (res.ok) {
      expect(res.page.notes[0].title).toBe('Architecture — MOC');
    }
  });

  it('zooms smoothly around cursor (cursorScreenX, cursorScreenY) keeping the world point under the cursor stationary', () => {
    const cam0 = { x: 0, y: 0, scale: 1 };
    const cursorX = 720;
    const cursorY = 160;
    const worldXBefore = 480 + (cursorX - 480 - cam0.x) / cam0.scale;
    const worldYBefore = 280 + (cursorY - 280 - cam0.y) / cam0.scale;

    const cam1 = zoomCameraAtCursor(cam0, 1.24, cursorX, cursorY, 960, 560, 0.25, 3.5);
    expect(cam1.scale).toBeCloseTo(1.24, 3);
    expect(cam1.x).not.toBe(0);
    expect(cam1.y).not.toBe(0);

    const screenXAfter = 480 + cam1.x + (worldXBefore - 480) * cam1.scale;
    const screenYAfter = 280 + cam1.y + (worldYBefore - 280) * cam1.scale;
    expect(screenXAfter).toBeCloseTo(cursorX, 1);
    expect(screenYAfter).toBeCloseTo(cursorY, 1);

    // Zoom back out around the same cursor restores (0, 0, 1)
    const cam2 = zoomCameraAtCursor(cam1, 1 / 1.24, cursorX, cursorY, 960, 560, 0.25, 3.5);
    expect(cam2.scale).toBeCloseTo(1, 2);
    expect(cam2.x).toBeCloseTo(0, 1);
    expect(cam2.y).toBeCloseTo(0, 1);
  });

  it('culls overlapping labels in screen space strictly by priority (hovered > selected > match > hub > moc > highDegree > leaf)', () => {
    expect(labelPriorityRank('hovered')).toBeGreaterThan(labelPriorityRank('selected'));
    expect(labelPriorityRank('selected')).toBeGreaterThan(labelPriorityRank('match'));
    expect(labelPriorityRank('match')).toBeGreaterThan(labelPriorityRank('hub'));
    expect(labelPriorityRank('hub')).toBeGreaterThan(labelPriorityRank('moc'));
    expect(labelPriorityRank('moc')).toBeGreaterThan(labelPriorityRank('highDegree'));
    expect(labelPriorityRank('highDegree')).toBeGreaterThan(labelPriorityRank('leaf'));

    // Place 7 candidates at the exact same coordinates so only the highest priority wins
    const stacked: GraphLabelCandidate[] = [
      { id: 'leaf-1', text: 'Leaf Note Label', worldX: 400, worldY: 300, tier: 'leaf' },
      { id: 'deg-1', text: 'High Degree Label', worldX: 400, worldY: 300, tier: 'highDegree' },
      { id: 'moc-1', text: 'MOC Subnode Label', worldX: 400, worldY: 300, tier: 'moc' },
      { id: 'hub-1', text: 'Hub Cluster Label', worldX: 400, worldY: 300, tier: 'hub' },
      { id: 'match-1', text: 'Search Match Label', worldX: 400, worldY: 300, tier: 'match' },
      { id: 'sel-1', text: 'Selected Node Label', worldX: 400, worldY: 300, tier: 'selected' },
      { id: 'hov-1', text: 'Hovered Node Label', worldX: 400, worldY: 300, tier: 'hovered' },
    ];
    const box0 = computeScreenLabelAABB(stacked[0], { x: 0, y: 0, scale: 1 });
    expect(box0.maxX).toBeGreaterThan(box0.minX);
    const res1 = cullOverlappingGraphLabels(stacked, { x: 0, y: 0, scale: 1 });
    expect([...res1.visibleIds]).toEqual(['hov-1']);

    // Without hovered/selected/match, hub wins over moc/highDegree/leaf
    const res2 = cullOverlappingGraphLabels(stacked.slice(0, 4), { x: 0, y: 0, scale: 1 });
    expect([...res2.visibleIds]).toEqual(['hub-1']);

    // Across 40 dense candidates and zoom levels 0.25x..3.5x, zero accepted AABBs ever overlap
    const dense: GraphLabelCandidate[] = Array.from({ length: 40 }, (_, i) => ({
      id: `node-${i}`,
      text: `Knowledge Galaxy Node Title ${i}`,
      worldX: 300 + (i % 8) * 28,
      worldY: 200 + Math.floor(i / 8) * 18,
      tier: i === 0 ? 'hovered' : i === 1 ? 'selected' : i < 5 ? 'hub' : i < 12 ? 'moc' : 'leaf',
      weight: 40 - i,
    }));

    for (const scale of [0.25, 0.5, 1.0, 1.8, 3.5]) {
      const { acceptedBoxes } = cullOverlappingGraphLabels(dense, { x: 0, y: 0, scale });
      for (let i = 0; i < acceptedBoxes.length; i += 1) {
        for (let j = i + 1; j < acceptedBoxes.length; j += 1) {
          expect(aabbOverlaps(acceptedBoxes[i], acceptedBoxes[j], 0)).toBe(false);
        }
      }
    }
  });

  it('grows the hub containment bubble radius monotonically as child batches are added', () => {
    const hub = { x: 480, y: 280, radius: 36 };
    const b0 = computeHubContainmentBubble(hub, []);
    const b1 = computeHubContainmentBubble(
      hub,
      Array.from({ length: 10 }, (_, i) => ({ x: 480 + (i + 1) * 8, y: 280 + (i + 1) * 6 })),
    );
    const b2 = computeHubContainmentBubble(
      hub,
      Array.from({ length: 50 }, (_, i) => ({ x: 480 + (i + 1) * 4, y: 280 + (i + 1) * 3 })),
    );
    expect(b1.radius).toBeGreaterThan(b0.radius);
    expect(b2.radius).toBeGreaterThan(b1.radius);
  });

  it('runs live d3-force elastic web simulation, pulls child notes & connected web when dragging a hub, and auto-pauses below alpha < 0.005', () => {
    const queuedFrames: FrameRequestCallback[] = [];
    const sim = createLiveGalaxyPhysicsSimulation({
      prefersReducedMotion: false,
      requestFrame: (cb) => {
        queuedFrames.push(cb);
        return queuedFrames.length;
      },
      cancelFrame: () => {},
    });

    sim.syncGraph({
      hubs: [
        { id: 'cluster:1', x: 300, y: 280, radius: 32, cloudRadius: 20, expandedChildCount: 2 },
        { id: 'cluster:2', x: 660, y: 280, radius: 28, cloudRadius: 18, expandedChildCount: 0 },
      ],
      notes: [
        { id: 'n-moc', x: 340, y: 280, visualKind: 'moc', clusterIds: ['cluster:1'] },
        { id: 'n-leaf', x: 360, y: 310, visualKind: 'note', clusterIds: ['cluster:1'] },
        { id: 'n-web', x: 410, y: 320, visualKind: 'note', clusterIds: [] },
      ],
      hubEdges: [{ from: 'cluster:1', to: 'cluster:2', weight: 6 }],
      noteEdges: [{ fromId: 'n-leaf', toId: 'n-web' }],
      width: 960,
      height: 560,
    });

    expect(sim.isRunning()).toBe(true);
    const beforeMoc = sim.getSnapshot().notePositions.get('n-moc')!;
    const beforeLeaf = sim.getSnapshot().notePositions.get('n-leaf')!;
    const beforeWeb = sim.getSnapshot().notePositions.get('n-web')!;

    // Drag hub cluster:1 by (+180, +120)
    sim.dragStart('hub', 'cluster:1', 300, 280);
    const dragSnap = sim.dragMove('hub', 'cluster:1', 480, 400);
    sim.dragEnd('hub', 'cluster:1');

    const afterMoc = dragSnap.notePositions.get('n-moc')!;
    const afterLeaf = dragSnap.notePositions.get('n-leaf')!;
    const afterWeb = dragSnap.notePositions.get('n-web')!;
    expect(afterMoc.x).toBeGreaterThan(beforeMoc.x + 40);
    expect(afterMoc.y).toBeGreaterThan(beforeMoc.y + 30);
    expect(afterLeaf.x).toBeGreaterThan(beforeLeaf.x + 40);
    expect(afterLeaf.y).toBeGreaterThan(beforeLeaf.y + 30);
    expect(afterWeb.x).toBeGreaterThan(beforeWeb.x + 20);

    // Advance animation frames until simulation auto-pauses cleanly at alpha < 0.005 (0% CPU)
    let safety = 0;
    while (sim.isRunning() && safety < 200) {
      const nextCb = queuedFrames.shift();
      if (!nextCb) break;
      nextCb(safety * 16);
      safety += 1;
    }
    expect(sim.getAlpha()).toBeLessThan(GALAXY_PHYSICS_ALPHA_MIN);
    expect(sim.isRunning()).toBe(false);

    // Under prefers-reduced-motion, settles immediately with 0 animation frames queued
    let reducedFrames = 0;
    const reducedSim = createLiveGalaxyPhysicsSimulation({
      prefersReducedMotion: true,
      requestFrame: () => {
        reducedFrames += 1;
        return reducedFrames;
      },
    });
    const settled = reducedSim.syncGraph({
      hubs: [{ id: 'cluster:1', x: 480, y: 280, radius: 30, cloudRadius: 18 }],
      notes: [{ id: 'n-1', x: 520, y: 280, visualKind: 'note', clusterIds: ['cluster:1'] }],
      hubEdges: [],
      noteEdges: [],
      width: 960,
      height: 560,
    });
    expect(reducedFrames).toBe(0);
    expect(settled.running).toBe(false);
    expect(reducedSim.isRunning()).toBe(false);
  });
  it('maps letterboxed client coordinates accurately under preserveAspectRatio="xMidYMid meet" and grows settled d3-force bubble radii across +50 batches', () => {
    // Letterboxed wide box: 1920x560 for 960x560 viewBox -> uniform scale = 1, horizontal offsetX = 480
    const ptWide = clientPointToSvgViewBox(
      480 + 240,
      140,
      { left: 0, top: 0, width: 1920, height: 560 },
      960,
      560,
    );
    expect(ptWide).toEqual({ x: 240, y: 140 });

    // Letterboxed tall box: 960x1120 for 960x560 viewBox -> uniform scale = 1, vertical offsetY = 280
    const ptTall = clientPointToSvgViewBox(
      300,
      280 + 100,
      { left: 0, top: 0, width: 960, height: 1120 },
      960,
      560,
    );
    expect(ptTall).toEqual({ x: 300, y: 100 });

    // Verify settled live d3-force positions preserve growing containment bubble radius from Batch 1 (50 notes) to Batch 2 (100 notes)
    const sim = createLiveGalaxyPhysicsSimulation({ prefersReducedMotion: true });
    const hub = { id: 'cluster:grow', x: 480, y: 280, radius: 36, cloudRadius: 24 };
    const batch1Notes = Array.from({ length: 50 }, (_, i) => ({
      id: `n-${i}`,
      x: 480 + Math.cos(i) * (60 + Math.floor(i / 10) * 44),
      y: 280 + Math.sin(i) * (60 + Math.floor(i / 10) * 44),
      visualKind: (i < 2 ? 'moc' : 'note') as 'moc' | 'note',
      clusterIds: ['cluster:grow'],
    }));
    const snap1 = sim.syncGraph({
      hubs: [{ ...hub, expandedChildCount: 50 }],
      notes: batch1Notes,
      hubEdges: [],
      noteEdges: [],
      width: 960,
      height: 560,
    });
    const bubble1 = computeHubContainmentBubble(hub, [...snap1.notePositions.values()]);

    const batch2Notes = Array.from({ length: 100 }, (_, i) => ({
      id: `n-${i}`,
      x: snap1.notePositions.get(`n-${i}`)?.x ?? 480 + Math.cos(i) * (60 + Math.floor(i / 10) * 44),
      y: snap1.notePositions.get(`n-${i}`)?.y ?? 280 + Math.sin(i) * (60 + Math.floor(i / 10) * 44),
      visualKind: (i < 2 ? 'moc' : 'note') as 'moc' | 'note',
      clusterIds: ['cluster:grow'],
    }));
    const snap2 = sim.syncGraph({
      hubs: [{ ...hub, expandedChildCount: 100 }],
      notes: batch2Notes,
      hubEdges: [],
      noteEdges: [],
      width: 960,
      height: 560,
    });
    const bubble2 = computeHubContainmentBubble(hub, [...snap2.notePositions.values()]);
    expect(bubble2.radius).toBeGreaterThan(bubble1.radius + 40);
  });

});

describe('KV-G10: membership-aware expanded-bubble boundary push-out physics & non-overlapping containment circles', () => {
  it('packs own children compactly around core disc (no hollow ring) while pushing unexpanded hubs and non-member notes strictly outside bubble.radius', () => {
    const sim = createLiveGalaxyPhysicsSimulation({ prefersReducedMotion: true });
    const h1 = { id: 'cluster:h1', x: 480, y: 280, radius: 36, cloudRadius: 24, expandedChildCount: 50 };
    // Unrelated hubs starting right inside H1 (including exact centroid stack dist=0)
    const uStacked = { id: 'cluster:u-stacked', x: 480, y: 280, radius: 28, cloudRadius: 18, expandedChildCount: 0 };
    const uClose = { id: 'cluster:u-close', x: 540, y: 295, radius: 30, cloudRadius: 20, expandedChildCount: 0 };

    const ownNotes = Array.from({ length: 50 }, (_, i) => ({
      id: `own-${i}`,
      x: 480 + Math.cos(i * 2.39996) * (76 + Math.sqrt(i) * 19),
      y: 280 + Math.sin(i * 2.39996) * (76 + Math.sqrt(i) * 19),
      visualKind: (i < 3 ? 'moc' : 'note') as 'moc' | 'note',
      clusterIds: ['cluster:h1'],
    }));
    const outsiderNote = {
      id: 'outsider-1',
      x: 510,
      y: 285,
      visualKind: 'note' as const,
      clusterIds: ['cluster:u-close'],
    };
    const orphanNote = {
      id: 'outsider-orphan',
      x: 480,
      y: 280,
      visualKind: 'document' as const,
      clusterIds: [],
    };

    const snap = sim.syncGraph(
      {
        hubs: [h1, uStacked, uClose],
        notes: [...ownNotes, outsiderNote, orphanNote],
        hubEdges: [{ from: 'cluster:h1', to: 'cluster:u-close', weight: 10 }],
        noteEdges: [],
        width: 960,
        height: 560,
      },
      0.82,
    );

    const h1Pos = snap.hubPositions.get('cluster:h1')!;
    const ownChildPositions = ownNotes.map((n) => snap.notePositions.get(n.id)!);
    const bubble = computeHubContainmentBubble(
      { x: h1Pos.x, y: h1Pos.y, radius: h1.radius },
      ownChildPositions,
    );

    // 1. Own children pack compactly starting near core disc (never blasted out into an empty ring by hub.collideRadius)
    const ownDists = ownChildPositions.map((p) => Math.hypot(p.x - h1Pos.x, p.y - h1Pos.y));
    const minOwnDist = Math.min(...ownDists);
    const maxOwnDist = Math.max(...ownDists);
    expect(minOwnDist).toBeLessThan(h1.radius + 85);
    expect(maxOwnDist).toBeLessThanOrEqual(bubble.radius - 16);

    // 2. Unrelated hubs & non-member notes are pushed strictly outside bubble.radius with clearance
    for (const u of [uStacked, uClose]) {
      const uPos = snap.hubPositions.get(u.id)!;
      const dist = Math.hypot(uPos.x - bubble.cx, uPos.y - bubble.cy);
      expect(dist).toBeGreaterThan(bubble.radius + u.radius + u.cloudRadius);
    }
    for (const outId of ['outsider-1', 'outsider-orphan']) {
      const outPos = snap.notePositions.get(outId)!;
      const dist = Math.hypot(outPos.x - bubble.cx, outPos.y - bubble.cy);
      expect(dist).toBeGreaterThan(bubble.radius + 15);
    }
  });

  it('respects userPinned anchors during push-out and keeps two nearby expanded bubbles strictly non-overlapping across RAF frames', () => {
    const queued: FrameRequestCallback[] = [];
    const sim = createLiveGalaxyPhysicsSimulation({
      prefersReducedMotion: false,
      requestFrame: (cb) => {
        queued.push(cb);
        return queued.length;
      },
      cancelFrame: () => {},
    });

    const h1 = { id: 'cluster:a', x: 460, y: 280, radius: 34, cloudRadius: 22, expandedChildCount: 40 };
    const h2 = { id: 'cluster:b', x: 500, y: 280, radius: 34, cloudRadius: 22, expandedChildCount: 40 };
    const uMid = { id: 'cluster:u-mid', x: 480, y: 285, radius: 26, cloudRadius: 16, expandedChildCount: 0 };
    const uPinned = {
      id: 'cluster:u-pinned',
      x: 430,
      y: 280,
      radius: 26,
      cloudRadius: 16,
      expandedChildCount: 0,
      pinned: true,
    };

    const notesA = Array.from({ length: 40 }, (_, i) => ({
      id: `a-${i}`,
      x: 460 + Math.cos(i * 2.39996) * (74 + Math.sqrt(i) * 19),
      y: 280 + Math.sin(i * 2.39996) * (74 + Math.sqrt(i) * 19),
      visualKind: (i < 2 ? 'moc' : 'note') as 'moc' | 'note',
      clusterIds: ['cluster:a'],
    }));
    const notesB = Array.from({ length: 40 }, (_, i) => ({
      id: `b-${i}`,
      x: 500 + Math.cos(i * 2.39996) * (74 + Math.sqrt(i) * 19),
      y: 280 + Math.sin(i * 2.39996) * (74 + Math.sqrt(i) * 19),
      visualKind: (i < 2 ? 'moc' : 'note') as 'moc' | 'note',
      clusterIds: ['cluster:b'],
    }));

    sim.syncGraph(
      {
        hubs: [h1, h2, uMid, uPinned],
        notes: [...notesA, ...notesB],
        hubEdges: [{ from: 'cluster:a', to: 'cluster:b', weight: 15 }],
        noteEdges: [],
        width: 960,
        height: 560,
      },
      0.82,
    );

    let guard = 0;
    while (sim.isRunning() && guard < 200) {
      const fn = queued.shift();
      if (!fn) break;
      fn(guard * 16);
      guard += 1;
    }
    const settled = sim.getSnapshot();
    const posA = settled.hubPositions.get('cluster:a')!;
    const posB = settled.hubPositions.get('cluster:b')!;
    const posUMid = settled.hubPositions.get('cluster:u-mid')!;
    const posUPinned = settled.hubPositions.get('cluster:u-pinned')!;

    // Pinned unrelated hub stayed fixed while expanded bubbles shifted away from it
    expect(posUPinned).toEqual({ x: 430, y: 280 });

    const childrenA = notesA.map((n) => settled.notePositions.get(n.id)!);
    const childrenB = notesB.map((n) => settled.notePositions.get(n.id)!);
    const b1 = computeHubContainmentBubble({ x: posA.x, y: posA.y, radius: h1.radius }, childrenA);
    const b2 = computeHubContainmentBubble({ x: posB.x, y: posB.y, radius: h2.radius }, childrenB);

    // Zero overlap between the two expanded containment circles
    const bubbleDist = Math.hypot(b2.cx - b1.cx, b2.cy - b1.cy);
    expect(bubbleDist).toBeGreaterThanOrEqual(b1.radius + b2.radius + 20);

    // Unrelated hubs are strictly outside BOTH expanded bubbles
    expect(Math.hypot(posUMid.x - b1.cx, posUMid.y - b1.cy)).toBeGreaterThan(b1.radius + uMid.radius);
    expect(Math.hypot(posUMid.x - b2.cx, posUMid.y - b2.cy)).toBeGreaterThan(b2.radius + uMid.radius);
    expect(Math.hypot(posUPinned.x - b1.cx, posUPinned.y - b1.cy)).toBeGreaterThan(b1.radius + uPinned.radius);
    expect(Math.hypot(posUPinned.x - b2.cx, posUPinned.y - b2.cy)).toBeGreaterThan(b2.radius + uPinned.radius);

    // Every child of A is strictly outside B's bubble, and every child of B is strictly outside A's bubble
    for (const ca of childrenA) {
      expect(Math.hypot(ca.x - b2.cx, ca.y - b2.cy)).toBeGreaterThan(b2.radius);
    }
    for (const cb of childrenB) {
      expect(Math.hypot(cb.x - b1.cx, cb.y - b1.cy)).toBeGreaterThan(b1.radius);
    }

    // Even with 100 notes per hub (b1.r + b2.r > 580px charge distanceMax) and ZERO hubEdges, bubbles never overlap
    const reducedSim = createLiveGalaxyPhysicsSimulation({ prefersReducedMotion: true });
    const bigA = { id: 'big:a', x: 440, y: 280, radius: 36, cloudRadius: 24, expandedChildCount: 100, pinned: true };
    const bigB = { id: 'big:b', x: 520, y: 280, radius: 36, cloudRadius: 24, expandedChildCount: 100 };
    const bigNotesA = Array.from({ length: 100 }, (_, i) => ({
      id: `ba-${i}`,
      x: 440 + Math.cos(i * 2.39996) * (76 + Math.sqrt(i) * 19),
      y: 280 + Math.sin(i * 2.39996) * (76 + Math.sqrt(i) * 19),
      visualKind: 'note' as const,
      clusterIds: ['big:a'],
    }));
    const bigNotesB = Array.from({ length: 100 }, (_, i) => ({
      id: `bb-${i}`,
      x: 520 + Math.cos(i * 2.39996) * (76 + Math.sqrt(i) * 19),
      y: 280 + Math.sin(i * 2.39996) * (76 + Math.sqrt(i) * 19),
      visualKind: 'note' as const,
      clusterIds: ['big:b'],
    }));
    const bigSnap = reducedSim.syncGraph(
      {
        hubs: [bigA, bigB],
        notes: [...bigNotesA, ...bigNotesB],
        hubEdges: [],
        noteEdges: [],
        width: 960,
        height: 560,
      },
      0.82,
    );
    const bigPosA = bigSnap.hubPositions.get('big:a')!;
    const bigPosB = bigSnap.hubPositions.get('big:b')!;
    const bigBubbleA = computeHubContainmentBubble(
      { x: bigPosA.x, y: bigPosA.y, radius: bigA.radius },
      bigNotesA.map((n) => bigSnap.notePositions.get(n.id)!),
    );
    const bigBubbleB = computeHubContainmentBubble(
      { x: bigPosB.x, y: bigPosB.y, radius: bigB.radius },
      bigNotesB.map((n) => bigSnap.notePositions.get(n.id)!),
    );
    expect(Math.hypot(bigBubbleB.cx - bigBubbleA.cx, bigBubbleB.cy - bigBubbleA.cy)).toBeGreaterThanOrEqual(
      bigBubbleA.radius + bigBubbleB.radius + 20,
    );
  });

  it('unwraps BEGIN_UNTRUSTED_* and truncated END_UNTR sentinels in overview, neighbourhood, and links parsers', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        return new Response(
          JSON.stringify({
            status: 'list',
            sourceId: 'src-1',
            clusters: [
              {
                clusterId: 'cluster:compartment:c1',
                kind: 'compartment',
                label: 'BEGIN_UNTRUSTED_rb_11223344 Shared \u2014 Cluster END_UNTRUSTED_rb_11223344',
                category: null,
                compartment: 'c1',
                noteCount: 1,
              },
            ],
            notes: [
              {
                handle: 'kh.ov.1',
                title: 'BEGIN_UNTRUSTED_DATA_aabbccdd Note \u2014 Alpha END_UNTR',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: COMPARTMENT,
                snippet: 'BEGIN_UNTRUSTED_rb_deadbeef\n<img src=x onerror=alert(1)> Clean snippet\nEND_UNTRUSTED_rb_deadbeef',
              },
            ],
            truncated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return new Response(
          JSON.stringify({
            sourceId: 'src-1',
            start: {
              handle: 'kh.seed.1',
              title: 'BEGIN_UNTRUSTED_rb_01234567 Seed Title END_UNTRUSTED_rb_01234567',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: COMPARTMENT,
              references: [
                {
                  kind: 'task',
                  id: 'task-1',
                  revision: 1,
                  title: 'BEGIN_UNTRUSTED_DATA_89abcdef Ref Task END_UNTR',
                },
              ],
            },
            nodes: [
              {
                handle: 'kh.nbr.1',
                title: 'BEGIN_UNTRUSTED_rb_fedcba98 Neighbour Title END_UNTR',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: COMPARTMENT,
                depth: 1,
                linked: true,
                backlinked: false,
              },
            ],
            truncated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname.endsWith('/knowledge-contents/links')) {
        return new Response(
          JSON.stringify({
            sourceId: 'src-1',
            start: {
              handle: 'kh.seed.1',
              title: 'BEGIN_UNTRUSTED_rb_01234567 Seed Title END_UNTRUSTED_rb_01234567',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: COMPARTMENT,
            },
            links: [
              {
                handle: 'kh.lnk.1',
                title: 'BEGIN_UNTRUSTED_DATA_55667788 Linked Note END_UNTRUSTED_DATA_55667788',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: COMPARTMENT,
              },
            ],
            truncated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    });

    const ov = await loadGraphOverview({ sourceId: 'src-1', group: 'compartment' });
    expect(ov.ok).toBe(true);
    if (ov.ok) {
      expect(ov.page.clusters[0].label).toBe('Shared — Cluster');
      expect(ov.page.notes[0].title).toBe('Note — Alpha');
      expect(ov.page.notes[0].snippet).toBe('<img src=x onerror=alert(1)> Clean snippet');
    }

    const nb = await loadGraphNeighbourhood({ handle: 'kh.seed.1', depth: 1 });
    expect(nb.ok).toBe(true);
    if (nb.ok) {
      expect(nb.data.start.title).toBe('Seed Title');
      expect(nb.data.start.references?.[0].title).toBe('Ref Task');
      expect(nb.data.nodes[0].title).toBe('Neighbour Title');
    }

    const lk = await loadNoteLinks({ handle: 'kh.seed.1' });
    expect(lk.ok).toBe(true);
    if (lk.ok) {
      expect(lk.data.start.title).toBe('Seed Title');
      expect(lk.data.links[0].title).toBe('Linked Note');
    }
  });
});

describe('E1235 graph view: labels hidden by default, drag re-organises, reduced motion settles statically', () => {
  it('hides a note label by default and shows it on hover/tap/focus, selection, search match or as a neighbour of the selection', () => {
    expect(resolveGraphNodeLabelTier({})).toBeNull();
    expect(
      resolveGraphNodeLabelTier({ hovered: false, focused: false, selected: false, match: false, neighbourOfSelection: false }),
    ).toBeNull();
    expect(resolveGraphNodeLabelTier({ hovered: true })).toBe('hovered');
    expect(resolveGraphNodeLabelTier({ focused: true })).toBe('hovered');
    expect(resolveGraphNodeLabelTier({ selected: true })).toBe('selected');
    expect(resolveGraphNodeLabelTier({ match: true })).toBe('match');
    expect(resolveGraphNodeLabelTier({ neighbourOfSelection: true })).toBe('neighbour');
    // Hover/focus outranks selection, selection outranks being a neighbour
    expect(resolveGraphNodeLabelTier({ hovered: true, selected: true })).toBe('hovered');
    expect(resolveGraphNodeLabelTier({ selected: true, neighbourOfSelection: true })).toBe('selected');

    expect(labelPriorityRank('match')).toBeGreaterThan(labelPriorityRank('neighbour'));
    expect(labelPriorityRank('neighbour')).toBeGreaterThan(labelPriorityRank('hub'));

    // A neighbour label never displaces the selected label at the same spot
    const res = cullOverlappingGraphLabels(
      [
        { id: 'nb', text: 'Neighbour Label', worldX: 400, worldY: 300, tier: 'neighbour' },
        { id: 'sel', text: 'Selected Label', worldX: 400, worldY: 300, tier: 'selected' },
      ],
      { x: 0, y: 0, scale: 0.5 },
    );
    expect([...res.visibleIds]).toEqual(['sel']);
  });

  const hubs = [
    { id: 'cluster:a', x: 470, y: 280, radius: 24, cloudRadius: 12 },
    { id: 'cluster:b', x: 520, y: 280, radius: 24, cloudRadius: 12 },
    { id: 'cluster:c', x: 600, y: 330, radius: 24, cloudRadius: 12 },
  ];

  it('dragging a hub onto another pushes the other away (collision) and the layout settles to rest', () => {
    const sim = createLiveGalaxyPhysicsSimulation({ prefersReducedMotion: true });
    sim.syncGraph({ hubs, notes: [], hubEdges: [], noteEdges: [], width: 960, height: 560 });
    const before = sim.getSnapshot().hubPositions.get('cluster:b')!;

    const a0 = sim.getSnapshot().hubPositions.get('cluster:a')!;
    sim.dragStart('hub', 'cluster:a', a0.x, a0.y);
    const during = sim.dragMove('hub', 'cluster:a', before.x, before.y);
    const pushed = during.hubPositions.get('cluster:b')!;
    // The dragged hub sits where B was; B has been pushed clear of it
    expect(Math.hypot(pushed.x - before.x, pushed.y - before.y)).toBeGreaterThan(20);
    const dragged = during.hubPositions.get('cluster:a')!;
    expect(dragged.x).toBeCloseTo(before.x, 1);
    expect(dragged.y).toBeCloseTo(before.y, 1);

    const rest = sim.dragEnd('hub', 'cluster:a');
    expect(rest.running).toBe(false);
    expect(sim.getAlpha()).toBeLessThan(GALAXY_PHYSICS_ALPHA_MIN);
  });

  it('under prefers-reduced-motion a drag re-organises with a static settle and never schedules an animation frame', () => {
    let frames = 0;
    const sim = createLiveGalaxyPhysicsSimulation({
      prefersReducedMotion: true,
      requestFrame: () => {
        frames += 1;
        return frames;
      },
    });
    sim.syncGraph({ hubs, notes: [], hubEdges: [], noteEdges: [], width: 960, height: 560 });
    const b = sim.getSnapshot().hubPositions.get('cluster:b')!;
    sim.dragStart('hub', 'cluster:a', 470, 280);
    const moved = sim.dragMove('hub', 'cluster:a', b.x, b.y);
    expect(moved.running).toBe(false);
    expect(moved.alpha).toBe(0);
    sim.dragEnd('hub', 'cluster:a');
    expect(frames).toBe(0);
    expect(sim.isRunning()).toBe(false);
  });

  it('with motion allowed a drag re-heats briefly and the animation stops on its own within a short budget', () => {
    const queued: FrameRequestCallback[] = [];
    const sim = createLiveGalaxyPhysicsSimulation({
      prefersReducedMotion: false,
      requestFrame: (cb) => {
        queued.push(cb);
        return queued.length;
      },
      cancelFrame: () => {},
    });
    sim.syncGraph({ hubs, notes: [], hubEdges: [], noteEdges: [], width: 960, height: 560 });
    sim.dragStart('hub', 'cluster:a', 470, 280);
    sim.dragMove('hub', 'cluster:a', 515, 285);
    sim.dragEnd('hub', 'cluster:a');
    expect(sim.isRunning()).toBe(true);
    let frames = 0;
    while (queued.length > 0 && frames < 500) {
      queued.shift()!(frames * 16);
      frames += 1;
    }
    expect(sim.isRunning()).toBe(false);
    // Settles in well under ~1.5 s of 60 fps frames
    expect(frames).toBeLessThan(90);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Card 5d588330 (E1235 / E1240): the per-note layout on a graph of her size,
// and the drag simulation that makes the Canvas repel and re-organise.
// ─────────────────────────────────────────────────────────────────────────────
describe('E1240 per-note layout and drag repel', () => {
  function hubFixture() {
    const nodes = [{ id: 'seed', x: 0, y: 0, pinned: true }];
    for (let i = 0; i < 48; i += 1) {
      const a = (2 * Math.PI * i) / 48 - Math.PI / 2;
      const r = 96 + Math.floor(i / 12) * 38;
      nodes.push({ id: `n${i}`, x: Math.cos(a) * r, y: Math.sin(a) * r, pinned: false });
    }
    const edges = Array.from({ length: 48 }, (_, i) => ({ source: 'seed', target: `n${i}` }));
    for (let i = 0; i < 47; i += 1) edges.push({ source: `n${i}`, target: `n${(i * 7 + 3) % 48}` });
    return { nodes, edges };
  }

  it('spreads a 49-note, 95-link neighbourhood (wider gap and a wider-than-tall cloud than the base)', () => {
    const { positions } = computeKnowledgeGraphLayout(hubFixture());
    const nearest = positions.map((p) =>
      Math.min(...positions.filter((q) => q.id !== p.id).map((q) => Math.hypot(p.x - q.x, p.y - q.y))),
    );
    const xs = positions.map((p) => p.x);
    const ys = positions.map((p) => p.y);
    // Measured on this fixture: base 446fb70f gives a nearest gap of 91.6 and a
    // 644 x 637 cloud; this change gives 99.7 and 741 x 650.
    expect(Math.min(...nearest)).toBeGreaterThan(96);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(1.08 * (Math.max(...ys) - Math.min(...ys)));
  });

  it('dragging one note pushes its neighbours away and re-organises the graph (same forces as the layout)', () => {
    const { positions } = computeKnowledgeGraphLayout(hubFixture());
    const settled = new Map(positions.map((p) => [p.id, p]));
    const edges = hubFixture().edges;
    const target = settled.get('n5')!;
    const sim = createLocalGraphDragSimulation({ nodes: positions, edges, draggedId: 'seed' });
    // Drag the seed onto n5's spot.
    sim.moveDragged(target.x, target.y);
    const after = new Map(sim.settle().map((p) => [p.id, p]));
    expect(after.get('seed')).toMatchObject({ x: target.x, y: target.y });
    // n5 is pushed out of the dragged note's way, and the graph moves as a whole.
    expect(Math.hypot(after.get('n5')!.x - target.x, after.get('n5')!.y - target.y)).toBeGreaterThan(40);
    const moved = positions.filter((p) => p.id !== 'seed' && Math.hypot(after.get(p.id)!.x - p.x, after.get(p.id)!.y - p.y) > 5);
    expect(moved.length).toBeGreaterThan(24);
    // It cools within the hard frame cap.
    const sim2 = createLocalGraphDragSimulation({ nodes: positions, edges, draggedId: 'n1' });
    sim2.moveDragged(0, 0);
    let frames = 0;
    while (sim2.alpha() >= LOCAL_DRAG_ALPHA_MIN && frames < LOCAL_DRAG_MAX_FRAMES) {
      sim2.tick(1);
      frames += 1;
    }
    expect(frames).toBeLessThan(LOCAL_DRAG_MAX_FRAMES);

    // Charge and collide forces repel an unlinked neighbour even with zero links.
    const unlinkedSim = createLocalGraphDragSimulation({
      nodes: [
        { id: 'a', x: 0, y: 0 },
        { id: 'b', x: 180, y: 0 },
      ],
      edges: [],
      draggedId: 'a',
    });
    unlinkedSim.moveDragged(170, 0);
    const repelled = new Map(unlinkedSim.settle().map((p) => [p.id, p]));
    expect(repelled.get('a')).toMatchObject({ x: 170, y: 0 });
    expect(repelled.get('b')!.x).toBeGreaterThan(200);
  });
});
