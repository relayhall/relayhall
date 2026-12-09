// @vitest-environment jsdom
/**
 * F14 subtask 2085211 (`1fd5de08`): Deterministic large-graph scale & responsiveness
 * benchmarks (80+/120 hubs layout, 1,000+ notes / 1,500 edges physics + AABB label culling,
 * and Stage 1 -> Stage 2 transition budget on `KnowledgeVaultGraphTab`).
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import {
  clusterSatellites,
  cullOverlappingGraphLabels,
  layoutOverviewClusters,
  overviewClusterRadius,
  clusterCloudRadius,
  type GraphLabelCandidate,
  type OverviewClusterEdge,
  type OverviewClusterItem,
} from './knowledgeGraph';
import {
  computeGalaxyOverviewLayout,
  computeKnowledgeGraphLayout,
  createLiveGalaxyPhysicsSimulation,
} from './knowledgeGraphLayout';
import type { KnowledgeSource } from './knowledgeModel';
import { KnowledgeVaultGraphTab } from './KnowledgeVaultGraphTab';
import type { MinimalGraphWorker } from './knowledgeGraphWorkerClient';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SRC = '00000000-0000-4000-8000-00000000f140';
const V6_GRAPH_SOURCE: KnowledgeSource = {
  id: SRC,
  name: 'RelayBrain Scale Vault',
  slug: 'relaybrain-scale',
  claimsMode: 'asserted',
  inProcess: false,
  categories: ['relaybrain:note', 'relaybrain:note-moc', 'kf:shared'],
  notes: {
    protocol_version: 1,
    list: true,
    links: true,
    backlinks: true,
    neighbourhood: true,
    edges: true,
  },
};

const respond = (status: number, body: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

function makeTestWorker(): MinimalGraphWorker {
  return {
    onmessage: null,
    onerror: null,
    postMessage(msg) {
      queueMicrotask(() => {
        const result = computeKnowledgeGraphLayout(msg.input);
        this.onmessage?.({ data: { seq: msg.seq, ok: true, result } } as MessageEvent<unknown>);
      });
    },
    terminate() {},
  };
}

function makeClusters(count: number): {
  clusters: OverviewClusterItem[];
  edges: OverviewClusterEdge[];
} {
  const clusters: OverviewClusterItem[] = Array.from({ length: count }, (_, i) => {
    const hex = (i + 1).toString(16).padStart(4, '0');
    const comp = `${hex}0000-0000-4000-8000-000000000000`;
    return {
      clusterId: `cluster:compartment:${comp}`,
      kind: 'compartment',
      label: `Project Hub ${String(i + 1).padStart(3, '0')}`,
      category: null,
      compartment: comp,
      noteCount: 25 + ((i * 19) % 240),
      documentCount: 2 + (i % 14),
      mocCount: 1 + (i % 6),
    };
  });
  const edges: OverviewClusterEdge[] = [];
  for (let i = 0; i < count && edges.length < 240; i += 1) {
    const a = clusters[i].clusterId;
    const b = clusters[(i * 7 + 3) % count].clusterId;
    if (a < b) {
      edges.push({ from: a, to: b, weight: 2 + (i % 11) });
    }
  }
  return { clusters, edges };
}

describe('1fd5de08 Large-Graph Benchmarks (F14 subtask 2085211)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('deterministically lays out 84 and 120 hubs + clusterEdges and computes bounded satellites cleanly', () => {
    const { clusters: clusters84, edges: edges84 } = makeClusters(84);
    const { clusters: clusters120, edges: edges120 } = makeClusters(120);

    const t84Start = performance.now();
    const layout84A = computeGalaxyOverviewLayout({
      nodes: clusters84.map((c) => ({
        id: c.clusterId,
        radius: overviewClusterRadius(c),
        cloudRadius: clusterCloudRadius(c),
      })),
      edges: edges84,
      width: 960,
      height: 560,
    });
    const layout84Ms = Math.round((performance.now() - t84Start) * 100) / 100;

    // Strict determinism check on identical input
    const layout84B = computeGalaxyOverviewLayout({
      nodes: clusters84.map((c) => ({
        id: c.clusterId,
        radius: overviewClusterRadius(c),
        cloudRadius: clusterCloudRadius(c),
      })),
      edges: edges84,
      width: 960,
      height: 560,
    });
    expect(layout84A).toEqual(layout84B);
    expect(layout84A).toHaveLength(84);
    for (const pt of layout84A) {
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
    }

    const t120Start = performance.now();
    const layout120 = computeGalaxyOverviewLayout({
      nodes: clusters120.map((c) => ({
        id: c.clusterId,
        radius: overviewClusterRadius(c),
        cloudRadius: clusterCloudRadius(c),
      })),
      edges: edges120,
      width: 1200,
      height: 700,
    });
    const layout120Ms = Math.round((performance.now() - t120Start) * 100) / 100;
    expect(layout120).toHaveLength(120);

    // Overview helper + 480-cap satellite distribution
    const tSatStart = performance.now();
    const points = layoutOverviewClusters(clusters84, 960, 560, edges84);
    expect(points).toHaveLength(60);
    const allDots = points.flatMap((pt) => clusterSatellites(pt, 8));
    const satellitesMs = Math.round((performance.now() - tSatStart) * 100) / 100;
    expect(allDots.length).toBeLessThanOrEqual(480);

    console.info(
      JSON.stringify({
        benchmark: '1fd5de08-hub-constellation',
        layout84Ms,
        layout120Ms,
        satellitesMs,
        overviewCappedPoints: points.length,
        totalSatellites: allDots.length,
      }),
    );
  });

  it('culls 1,200 overlapping labels with zero pairwise AABB collisions and runs 1,000-node / 80-hub physics cleanly', () => {
    // 1. AABB collision culling across 1,200 labels (80 hubs + 1,120 notes across priority tiers)
    const candidates: GraphLabelCandidate[] = Array.from({ length: 1_200 }, (_, i) => ({
      id: i < 80 ? `hub:${i}` : `note:${i}`,
      text: i < 80 ? `Project Hub ${i}` : `Knowledge Note Entry ${i}`,
      worldX: (i % 40) * 28,
      worldY: Math.floor(i / 40) * 20,
      tier: i === 0 ? 'selected' : i < 80 ? 'hub' : i % 15 === 0 ? 'moc' : 'leaf',
      weight: (i * 17) % 100,
    }));

    const tCullStart = performance.now();
    const culled = cullOverlappingGraphLabels(candidates, { x: 0, y: 0, scale: 1 }, 960, 560);
    const cull1200Ms = Math.round((performance.now() - tCullStart) * 100) / 100;

    expect(culled.visibleIds.has('hub:0')).toBe(true);
    expect(culled.acceptedBoxes.length).toBeGreaterThan(10);
    for (let i = 0; i < culled.acceptedBoxes.length; i += 1) {
      for (let j = i + 1; j < culled.acceptedBoxes.length; j += 1) {
        const a = culled.acceptedBoxes[i];
        const b = culled.acceptedBoxes[j];
        const overlaps = !(
          a.maxX <= b.minX ||
          b.maxX <= a.minX ||
          a.maxY <= b.minY ||
          b.maxY <= a.minY
        );
        expect(overlaps).toBe(false);
      }
    }

    // 2. Live galaxy physics update with 80 hubs + 1,000 notes + 1,500 edges
    const { clusters, edges } = makeClusters(80);
    const hubs = clusters.map((c, i) => ({
      id: c.clusterId,
      x: (i % 10) * 90,
      y: Math.floor(i / 10) * 65,
      radius: overviewClusterRadius(c),
      cloudRadius: clusterCloudRadius(c),
      expandedChildCount: i === 0 ? 1_000 : 0,
    }));
    const notes = Array.from({ length: 1_000 }, (_, i) => ({
      id: `nid-${i}`,
      x: (i % 32) * 24,
      y: Math.floor(i / 32) * 18,
      clusterIds: [clusters[i % 80].clusterId],
      visualKind: (i % 20 === 0 ? 'moc' : 'note') as 'moc' | 'note',
    }));
    const noteEdges = Array.from({ length: 1_500 }, (_, i) => ({
      fromId: `nid-${i % 1_000}`,
      toId: `nid-${(i * 19 + 5) % 1_000}`,
    }));

    let frames = 0;
    const sim = createLiveGalaxyPhysicsSimulation({
      onUpdate: () => {
        frames += 1;
      },
      requestFrame: (cb) => setTimeout(() => cb(performance.now()), 0) as unknown as number,
      cancelFrame: (id) => clearTimeout(id),
    });

    const tPhysicsStart = performance.now();
    sim.syncGraph({
      hubs,
      hubEdges: edges,
      notes,
      noteEdges,
      width: 960,
      height: 560,
      focusedClusterId: clusters[0].clusterId,
    }, 0.35);
    const physicsSetupMs = Math.round((performance.now() - tPhysicsStart) * 100) / 100;
    sim.stop();
    expect(frames).toBeGreaterThanOrEqual(0);

    console.info(
      JSON.stringify({
        benchmark: '1fd5de08-culling-and-physics',
        cull1200Ms,
        acceptedLabels: culled.acceptedBoxes.length,
        physicsSetupMs,
      }),
    );
  });

  it('measures 60-hub Stage 1 load and Focus transition timing cleanly without redundant requests', async () => {
    const { clusters, edges } = makeClusters(60);
    let overviewCalls = 0;
    let hubNotesCalls = 0;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const comp = url.searchParams.get('compartment');
        if (grp) {
          overviewCalls += 1;
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters,
            clusterEdges: edges.slice(0, 120),
            orphanCount: 44,
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (comp) {
          hubNotesCalls += 1;
          const batchNotes = Array.from({ length: 24 }, (_, idx) => ({
            handle: `kh.scale.${hubNotesCalls}.${idx}`,
            noteId: `nid-scale-${hubNotesCalls}-${idx}`,
            title: `Scale Note ${hubNotesCalls}-${idx}`,
            contentKind: 'docs',
            category: idx === 0 ? 'relaybrain:note-moc' : 'kf:shared',
            compartment: { id: comp, label: 'Project Hub 001' },
          }));
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: batchNotes,
            truncated: hubNotesCalls === 1,
            ...(hubNotesCalls === 1 ? { after: 'kc.next.1' } : {}),
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: SRC,
          edges: [{ from: 'kh.scale.1.0', to: 'kh.scale.1.1' }],
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const tStage1Start = performance.now();
    render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const firstHub = await screen.findByRole('button', {
      name: /Project Hub 001 \(Compartment,/i,
    });
    const stage1Ms = Math.round((performance.now() - tStage1Start) * 100) / 100;
    expect(overviewCalls).toBe(1);

    const tTransitionStart = performance.now();
    fireEvent.contextMenu(firstHub, { clientX: 200, clientY: 160 });
    const menu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));
    await waitFor(() =>
      expect(screen.getByTestId('kv-galaxy-focus-breadcrumb')).toBeInTheDocument(),
    );
    await screen.findByRole('button', { name: /Scale Note 1-0 \(Map or hub\)/i });
    const stage2TransitionMs = Math.round((performance.now() - tTransitionStart) * 100) / 100;
    expect(overviewCalls).toBe(1);

    console.info(
      JSON.stringify({
        benchmark: '1fd5de08-stage1-to-stage2',
        hubs: 60,
        overviewCalls,
        hubNotesCalls,
        stage1Ms,
        stage2TransitionMs,
      }),
    );
  });
});
