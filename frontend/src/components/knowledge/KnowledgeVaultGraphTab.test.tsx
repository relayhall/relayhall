// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KnowledgeGraphPage } from '../../pages/KnowledgeGraphPage';
import { KnowledgePage } from '../../pages/KnowledgePage';

const HERE = dirname(fileURLToPath(import.meta.url));
const knowledgePageCss = readFileSync(join(HERE, '../../pages/KnowledgePage.css'), 'utf-8');
const graphTabCss = readFileSync(join(HERE, './KnowledgeVaultGraphTab.css'), 'utf-8');
import { computeKnowledgeGraphLayout } from './knowledgeGraphLayout';
import type { MinimalGraphWorker } from './knowledgeGraphWorkerClient';
import type { KnowledgeGraphWorkerRequest } from './knowledgeGraphWorkerProtocol';
import type { KnowledgeSource } from './knowledgeModel';
import {
  GRAPH_LOCAL_PENDING_TEXT,
  GRAPH_NOT_AVAILABLE_YET_TEXT,
  GRAPH_PRE_G6A_BANNER_TEXT,
  GRAPH_TRUNCATED_CLUSTERS_TEXT,
  loadClusterNotes,
  truncateGraphLabel,
} from './knowledgeGraph';
import { GRAPH_MAX_NODES, KnowledgeVaultGraphTab } from './KnowledgeVaultGraphTab';

vi.setConfig({ testTimeout: 45_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SRC = '00000000-0000-4000-8000-00000000c601';
const SHARED_ID = '11111111-1111-4111-8111-111111111111';
const SHARED = { id: SHARED_ID, label: 'Shared' };

const V5_LIST_SOURCE: KnowledgeSource = {
  id: SRC,
  name: 'Vault',
  claimsMode: 'asserted',
  categories: ['kf:shared', 'relaybrain:note-moc'],
  notes: { protocol_version: 1, links: true, list: true },
};

const V6_GRAPH_SOURCE: KnowledgeSource = {
  ...V5_LIST_SOURCE,
  notes: {
    protocol_version: 1,
    links: true,
    list: true,
    backlinks: true,
    neighbourhood: true,
    edges: true,
  },
};

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function makeTestWorker(): MinimalGraphWorker {
  const worker: MinimalGraphWorker = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(msg: KnowledgeGraphWorkerRequest) {
      queueMicrotask(() => {
        const result = computeKnowledgeGraphLayout(msg.input);
        worker.onmessage?.({ data: { seq: msg.seq, ok: true, result } } as MessageEvent);
      });
    },
    terminate() {},
  };
  return worker;
}

function dispatchPointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  opts: { pointerId: number; clientX: number; clientY: number },
) {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: opts.clientX,
    clientY: opts.clientY,
  });
  Object.defineProperty(ev, 'pointerId', { value: opts.pointerId });
  fireEvent(target, ev);
}

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="router-location">{`${loc.pathname}${loc.search}`}</output>;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('KnowledgeVaultGraphTab (KV-G6b+TAB, CHECK-v2 Note 2 & 3-level drill-down)', () => {
  it.each(['source_protocol_error', 'invalid_request'] as const)(
    'CHECK-v2 Note 2: degrades cleanly on pre-G6a `%s` to the exact inline fallback banner (never an alert)',
    async (refusalCode) => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        respond(403, {
          success: false,
          protocol_version: 2,
          status: 'refused',
          refused: refusalCode,
          code: refusalCode,
        }),
      );

      render(
        <MemoryRouter>
          <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} />
        </MemoryRouter>,
      );

      const banner = await screen.findByText(GRAPH_PRE_G6A_BANNER_TEXT);
      expect(banner).toHaveAttribute('role', 'status');
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  it('shows link-index pending status on `not_available_yet`', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      respond(403, {
        success: false,
        protocol_version: 2,
        status: 'refused',
        refused: 'not_available_yet',
        code: 'not_available_yet',
      }),
    );

    render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} />
      </MemoryRouter>,
    );

    expect(await screen.findByText(GRAPH_NOT_AVAILABLE_YET_TEXT)).toBeInTheDocument();
  });

  it('completes the full 3-level drill-down (Overview Clusters -> Cluster Notes -> Local Note Subgraph) with pagination, zero noteId/clusterId URL leakage, and 0 axe violations', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const comp = url.searchParams.get('compartment');
        const after = url.searchParams.get('after');

        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'Shared Knowledge',
                category: null,
                compartment: SHARED_ID,
              },
            ],
            truncatedClusters: true,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (!grp && comp === SHARED_ID && !after) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.alpha.1',
                noteId: 'nid1_SECRET_NEVER_IN_HREF_1',
                title: 'Alpha Design Note',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
                snippet: 'Overview of Alpha.',
              },
            ],
            truncated: true,
            after: 'cur.page2',
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (!grp && comp === SHARED_ID && after === 'cur.page2') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.beta.2',
                noteId: 'nid1_SECRET_NEVER_IN_HREF_2',
                title: 'Beta Architecture Note',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }

      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.alpha.1',
            noteId: 'nid1_SECRET_NEVER_IN_HREF_1',
            title: 'Alpha Design Note',
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: SHARED,
          },
          nodes: [
            {
              handle: 'kh.beta.2',
              noteId: 'nid1_SECRET_NEVER_IN_HREF_2',
              title: 'Beta Architecture Note',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
              depth: 1,
              linked: true,
              backlinked: false,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: SRC,
          edges: [{ from: 'kh.alpha.1', to: 'kh.beta.2' }],
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab
          sources={[V6_GRAPH_SOURCE]}
          linkState={{ from: '/knowledge?tab=graph' }}
          createWorker={makeTestWorker}
        />
      </MemoryRouter>,
    );

    // Level 1: Overview Clusters
    expect(await screen.findByText(GRAPH_TRUNCATED_CLUSTERS_TEXT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Shared Knowledge (Compartment)' })).toBeInTheDocument();
    const l1Axe = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(l1Axe.violations).toEqual([]);

    // Drill into Level 2: single-page List view expansion verifies "More notes" pagination, then return via All clusters
    fireEvent.click(screen.getByRole('radio', { name: 'List view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open cluster notes' }));
    expect(await screen.findByText('Alpha Design Note')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More notes' }));
    expect(await screen.findByText('Beta Architecture Note')).toBeInTheDocument();
    const inspector = document.body as unknown as HTMLElement;
    expect(container.querySelector('a[href*="nid1_"]')).toBeNull();

    // Verify zero noteId or clusterId in any link href
    const links = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
    for (const href of links) {
      expect(href).not.toContain('nid1_');
      expect(href).not.toContain('cluster:');
    }

    const l2Axe = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(l2Axe.violations).toEqual([]);

    // Drill into Level 3: Local Note Subgraph
    const alphaCard = within(inspector).getByText('Alpha Design Note').closest('li')!;
    fireEvent.click(within(alphaCard).getByRole('button', { name: 'Explore local graph' }));

    expect(await screen.findByText('2 notes · 1 link shown')).toBeInTheDocument();
    const breadcrumb = screen.getByRole('navigation', { name: 'Graph drill-down' });
    expect(within(breadcrumb).getByRole('button', { name: 'All clusters' })).toBeInTheDocument();
    expect(within(breadcrumb).getByRole('button', { name: 'Shared Knowledge' })).toBeInTheDocument();

    const l3Axe = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(l3Axe.violations).toEqual([]);

    // Navigate back up breadcrumb: Level 3 -> Level 2 -> Level 1
    fireEvent.click(within(breadcrumb).getByRole('button', { name: 'Shared Knowledge' }));
    expect(await screen.findByText('Notes in Shared Knowledge')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All clusters' }));
    expect(await screen.findByText('Shared Knowledge')).toBeInTheDocument();
  });

  it('supports v5 list-only sources (shows reader links and local-pending hint) and renders hostile cluster labels strictly as plain SVG <text>', async () => {
    const hostileLabel =
      '<script>window.__xss=1</script><foreignObject><img src=x onerror=alert(1)></foreignObject>TopicMapBeyondSixtyCharacters1234567890';
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      if (grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            {
              clusterId: `cluster:compartment:${SHARED_ID}`,
              kind: 'compartment',
              label: hostileLabel,
              category: null,
              compartment: SHARED_ID,
            },
          ],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      return respond(200, {
        success: true,
        protocol_version: 2,
        status: 'list',
        sourceId: SRC,
        notes: [
          {
            handle: 'kh.v5.note',
            title: 'V5 Note',
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: SHARED,
          },
        ],
        truncated: false,
        retrieval: { status: 'complete', reasons: [] },
      });
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} />
      </MemoryRouter>,
    );

    const svg = await waitFor(() => {
      const el = container.querySelector('svg.knowledge-vault-graph-svg');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(svg.querySelector('foreignObject')).toBeNull();
    expect(svg.querySelector('script')).toBeNull();
    expect(svg.querySelector('img')).toBeNull();
    expect(svg.querySelector('text.knowledge-vault-graph-cluster-text')?.textContent).toBe(
      truncateGraphLabel(hostileLabel, 60),
    );

    // Switch to List view: full hostile label shown strictly as React text
    fireEvent.click(screen.getByRole('radio', { name: 'List view' }));
    expect(await screen.findByText(hostileLabel)).toBeInTheDocument();

    // Open cluster notes on v5 source: reader link present, local graph buttons absent, calm hint shown
    fireEvent.click(screen.getByRole('button', { name: 'Open cluster notes' }));
    expect(await screen.findByText(GRAPH_LOCAL_PENDING_TEXT)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in reader' })).toHaveAttribute(
      'href',
      `/knowledge/read?s=${SRC}&h=kh.v5.note`,
    );
    expect(screen.queryByRole('button', { name: 'Explore local graph' })).toBeNull();
  });

  it('redirects cold-entry `/knowledge/graph?s=<sourceId>` (without handle) to `/knowledge?tab=graph&source=<sourceId>`', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(respond(200, { sources: [V5_LIST_SOURCE] }));

    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}`]}>
        <LocationProbe />
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage />} />
          <Route path="/knowledge" element={<div>Knowledge tabs root</div>} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('Knowledge tabs root');
    expect(screen.getByTestId('router-location').textContent).toBe(`/knowledge?tab=graph&source=${SRC}`);
  });


  it('renders Obsidian-style KV-G7b galaxy: proportional sqrt(noteCount) hubs, satellites, clusterEdges, orphan ring, search, zoom/drag, v5/v6 multi-hop links, Task subtasks, and Quick peek', async () => {
    const V5_WITH_LINKS: KnowledgeSource = {
      ...V5_LIST_SOURCE,
      notes: {
        protocol_version: 1,
        list: true,
        links: true,
        backlinks: true,
      },
    };
    const BIG_COMP_ID = '55555555-5555-4555-8555-555555555555';
    const BIG_COMP = { id: BIG_COMP_ID, label: 'Research Vault' };

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const comp = url.searchParams.get('compartment');
        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'Tiny Hub',
                category: null,
                compartment: SHARED_ID,
                noteCount: 4,
                documentCount: 1,
                mocCount: 0,
              },
              {
                clusterId: `cluster:compartment:${BIG_COMP_ID}`,
                kind: 'compartment',
                label: 'Research Vault',
                category: null,
                compartment: BIG_COMP_ID,
                noteCount: 100,
                documentCount: 25,
                mocCount: 6,
              },
            ],
            clusterEdges: [
              {
                from: `cluster:compartment:${SHARED_ID}`,
                to: `cluster:compartment:${BIG_COMP_ID}`,
                weight: 9,
              },
            ],
            orphanCount: 18,
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (comp === BIG_COMP_ID) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [],
            truncatedClusters: false,
            notes: [
              {
                handle: 'kh.research.seed',
                title: 'Galaxy Architecture',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: BIG_COMP,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }
      if (url.pathname.endsWith('/knowledge-contents/links')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.research.seed',
            title: 'Galaxy Architecture',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: BIG_COMP,
          },
          links: [
            {
              handle: 'kh.linked.child',
              title: 'Linked Constellation',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: BIG_COMP,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.v6.seed',
            title: 'V6 Hub Note',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
            references: [
              {
                kind: 'task',
                id: 'task-galaxy-1',
                revision: '2',
                title: 'Implement Zoom Controls',
                status: 'active',
                subtaskCount: 5,
                completedSubtaskCount: 4,
              },
            ],
          },
          nodes: [
            {
              handle: 'kh.v6.peer',
              title: 'V6 Connected Peer',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
              depth: 1,
              linked: true,
              backlinked: false,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Galaxy Architecture',
          category: 'relaybrain:note-moc',
          contentKind: 'docs',
          compartment: BIG_COMP,
          chunkIndex: 0,
          chunkCount: 1,
          content: '# Galaxy Architecture\nZoomable galaxy notes.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_WITH_LINKS]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const bigHub = await screen.findByRole('button', { name: 'Research Vault (Compartment, 100 notes)' });
    const tinyHub = screen.getByRole('button', { name: 'Tiny Hub (Compartment, 4 notes)' });
    const bigDisc = bigHub.querySelector('circle.knowledge-vault-graph-cluster-disc')!;
    const tinyDisc = tinyHub.querySelector('circle.knowledge-vault-graph-cluster-disc')!;
    expect(Number(bigDisc.getAttribute('r'))).toBeGreaterThan(Number(tinyDisc.getAttribute('r')));

    // clusterEdges and honest unlinked count badge are rendered with 0 decorative orphanRing SVG elements
    expect(container.querySelectorAll('line.kv-galaxy-hub-edge')).toHaveLength(1);
    expect(
      container.querySelectorAll('circle.kv-galaxy-orphan-dot, circle.kv-galaxy-orphan-guide'),
    ).toHaveLength(0);
    expect(screen.getAllByText('18 unlinked').length).toBeGreaterThanOrEqual(1);

    // Zoom toolbar + wheel zoom + Fit + Reset
    expect(screen.getByText('100%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.queryByText('100%')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reset graph view' }));
    expect(screen.getByText('100%')).toBeInTheDocument();

    // Live filter dims non-matching hub & highlights match, then clear restores
    const filterInput = screen.getByRole('searchbox', { name: 'Filter hubs and notes' });
    fireEvent.change(filterInput, { target: { value: 'Research' } });
    expect(bigHub).toHaveClass('knowledge-vault-graph-cluster--match');
    expect(tinyHub).toHaveClass('knowledge-vault-graph-cluster--dimmed');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(tinyHub).not.toHaveClass('knowledge-vault-graph-cluster--dimmed');

    // Drag hub node updates transform cleanly without breaking canvas
    const beforeTransform = tinyHub.getAttribute('transform');
    dispatchPointer(tinyHub, 'pointerdown', { pointerId: 11, clientX: 100, clientY: 100 });
    const svg = container.querySelector('svg.knowledge-vault-graph-svg')!;
    dispatchPointer(svg, 'pointermove', { pointerId: 11, clientX: 150, clientY: 130 });
    dispatchPointer(svg, 'pointerup', { pointerId: 11, clientX: 150, clientY: 130 });
    expect(tinyHub.getAttribute('transform')).not.toBe(beforeTransform);

    // Click Research Vault hub -> Stage 1 Inspector, then Expand +50 loads notes onto the canvas!
    fireEvent.click(bigHub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    const noteNode = await screen.findByRole('button', { name: 'Galaxy Architecture (Map or hub)' });
    fireEvent.click(noteNode);

    // Selecting the note automatically expands multi-hop links via v5 /knowledge-contents/links fallback
    expect(await screen.findByRole('button', { name: 'Linked Constellation (Note)' })).toBeInTheDocument();

    // Quick peek opens <KnowledgeReader /> without leaving the galaxy
    const inspector = screen.getByLabelText('Galaxy inspector');
    fireEvent.click(within(inspector).getByRole('button', { name: 'Quick peek' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close the reader' }));

    const galaxyAxe = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(galaxyAxe.violations).toEqual([]);
  });


  it('renders Board Task nodes with subtask counts in-canvas on v6 sources via neighbourhood enrichment', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'Shared V6 Hub',
                category: null,
                compartment: SHARED_ID,
                noteCount: 9,
              },
            ],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [],
          truncatedClusters: false,
          notes: [
            {
              handle: 'kh.v6.seed',
              title: 'V6 Hub Note',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.v6.seed',
            title: 'V6 Hub Note',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
            references: [
              {
                kind: 'task',
                id: 'task-galaxy-1',
                revision: 2,
                title: 'Implement Zoom Controls',
                status: 'active',
                subtaskCount: 5,
                completedSubtaskCount: 4,
              },
            ],
          },
          nodes: [
            {
              handle: 'kh.v6.peer',
              title: 'V6 Connected Peer',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
              depth: 1,
              linked: true,
              backlinked: false,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'V6 Hub Note',
          category: 'relaybrain:note-moc',
          contentKind: 'docs',
          compartment: SHARED,
          chunkIndex: 0,
          chunkCount: 1,
          content: '# V6 Hub Note',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub = await screen.findByRole('button', { name: 'Shared V6 Hub (Compartment, 9 notes)' });
    fireEvent.click(hub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    const noteNode = await screen.findByRole('button', { name: 'V6 Hub Note (Map or hub)' });
    fireEvent.click(noteNode);

    // Selecting V6 note automatically loads neighbourhood + enriched Task subtask node
    expect(await screen.findByRole('button', { name: 'V6 Connected Peer (Note)' })).toBeInTheDocument();
    const taskNode = await screen.findByRole('button', { name: /Implement Zoom Controls.*4\/5 subtasks/i });
    fireEvent.click(taskNode);
    const inspector = screen.getByLabelText('Galaxy inspector');
    expect(within(inspector).getByText('4/5 subtasks')).toBeInTheDocument();
  });
  it('KV-G8 Req 1 & 2: stops pan/zoom request stampede, enforces max-2 concurrent list-fetch semaphore + abort on switch, and uses native non-passive wheel cursor-zoom', async () => {
    let activeListFetches = 0;
    let maxObservedConcurrent = 0;
    let totalClusterListCalls = 0;
    const abortedSignals: boolean[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      if (url.pathname.endsWith('/knowledge-notes') && grp) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [1, 2, 3, 4].map((n) => ({
            clusterId: `cluster:compartment:c${n}`,
            kind: 'compartment',
            label: `Hub ${n} \\u2014 Area`,
            category: null,
            compartment: `c${n}`,
            noteCount: 50 * n,
          })),
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-notes') && !grp) {
        totalClusterListCalls += 1;
        activeListFetches += 1;
        if (activeListFetches > maxObservedConcurrent) {
          maxObservedConcurrent = activeListFetches;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 35);
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedSignals.push(true);
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        activeListFetches = Math.max(0, activeListFetches - 1);
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [
            {
              handle: `kh.note.${totalClusterListCalls}`,
              title: `Note ${totalClusterListCalls}`,
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} />
      </MemoryRouter>,
    );

    // Unescaped '\u2014' -> '—' in hub button accessible name
    expect(await screen.findByRole('button', { name: 'Hub 1 — Area (Compartment, 50 notes)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hub 2 — Area (Compartment, 100 notes)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hub 3 — Area (Compartment, 150 notes)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hub 4 — Area (Compartment, 200 notes)' })).toBeInTheDocument();

    // Native non-passive wheel zoom around off-center cursor (740, 120) calls preventDefault() & never auto-expands hubs!
    const stage = container.querySelector('.knowledge-vault-graph-stage')!;
    const plane = container.querySelector('g.kv-galaxy-plane')!;
    const beforePlaneTransform = plane.getAttribute('transform');

    for (let i = 0; i < 5; i += 1) {
      const wheelEv = new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaY: -120,
        clientX: 740,
        clientY: 120,
      });
      fireEvent(stage, wheelEv);
      expect(wheelEv.defaultPrevented).toBe(true);
    }
    expect(plane.getAttribute('transform')).not.toBe(beforePlaneTransform);
    // Even after zooming well past 1.55x (> 240%), ZERO cluster list fetches were triggered by pan/zoom!
    expect(totalClusterListCalls).toBe(0);

    // Trigger 4 cluster expansions simultaneously via Stage 1 Inspector Expand +50: semaphore strictly limits concurrency to <= 2
    const expandButtons = within(screen.getByLabelText('Galaxy inspector')).getAllByRole('button', { name: 'Expand +50' });
    fireEvent.click(expandButtons[0]);
    fireEvent.click(expandButtons[1]);
    fireEvent.click(expandButtons[2]);
    fireEvent.click(expandButtons[3]);

    await waitFor(() => expect(totalClusterListCalls).toBe(4));
    expect(maxObservedConcurrent).toBeLessThanOrEqual(2);

    // Switching grouping while requests are in flight aborts them cleanly
    fireEvent.click(screen.getByRole('radio', { name: 'Note types' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('KV-G8 Req 3, 5, 6 & 7: supports +50 hierarchical bubble expansion with decrementing counter (916 -> 866 -> 816 inside), hub drag pulling children, zero AABB label overlap, hover/tap Pop-Forward card, direct click Quick-Peek, right-click Context Menu Focus View, and Full workspace mode', async () => {
    const HUB_ID = `cluster:compartment:${SHARED_ID}`;
    let listRequests: string[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      const typeParam = url.searchParams.get('type');
      const afterParam = url.searchParams.get('after');

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            {
              clusterId: HUB_ID,
              kind: 'compartment',
              label: 'Primary Vault \\u2014 Hub',
              category: null,
              compartment: SHARED_ID,
              noteCount: 916,
              documentCount: 12,
              mocCount: 2,
            },
            {
              clusterId: 'cluster:compartment:secondary',
              kind: 'compartment',
              label: 'Secondary Hub',
              category: null,
              compartment: 'secondary',
              noteCount: 40,
            },
          ],
          clusterEdges: [
            { from: HUB_ID, to: 'cluster:compartment:secondary', weight: 5 },
          ],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && !grp) {
        listRequests.push(`${typeParam ?? 'all'}:${afterParam ?? 'start'}`);
        if (typeParam === 'moc') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.moc.sub1',
                noteId: 'nid-moc-1',
                title: 'Core Architecture \\u2014 MOC',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: SHARED,
              },
              {
                handle: 'kh.moc.sub2',
                noteId: 'nid-moc-2',
                title: 'Operations \\u2014 MOC',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        const pageIndex = afterParam ? Number(afterParam.replace('cur.', '')) : 0;
        const startNum = pageIndex * 24 + 1;
        const pageNotes = Array.from({ length: 24 }, (_, idx) => {
          const n = startNum + idx;
          return {
            handle: `kh.leaf.${n}`,
            noteId: `nid-leaf-${n}`,
            title: `Leaf Note ${n}`,
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: SHARED,
          };
        });
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: pageNotes,
          truncated: true,
          after: `cur.${pageIndex + 1}`,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.moc.sub1',
            noteId: 'nid-moc-1',
            title: 'Core Architecture — MOC',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
            references: [
              {
                kind: 'task',
                id: 'task-g8-1',
                revision: 1,
                title: 'Graph 2.0 Physics',
                status: 'in-progress',
                subtaskCount: 7,
                completedSubtaskCount: 5,
              },
            ],
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Core Architecture — MOC',
          category: 'relaybrain:note-moc',
          contentKind: 'docs',
          compartment: SHARED,
          chunkIndex: 0,
          chunkCount: 1,
          content: '# Core Architecture — MOC\nBody content.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const primaryHub = await screen.findByRole('button', {
      name: 'Primary Vault — Hub (Compartment, 916 notes)',
    });
    const secondaryHub = screen.getByRole('button', {
      name: 'Secondary Hub (Compartment, 40 notes)',
    });
    expect(primaryHub.querySelector('.kv-galaxy-hub-count')?.textContent).toBe('916');

    // Select Primary Hub in Stage 1 Inspector & click Expand +50 -> fetches MOCs first (type=moc), then pages leaf notes up to 50 items total!
    fireEvent.click(primaryHub);
    const inspector = screen.getByLabelText('Galaxy inspector');
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await waitFor(() =>
      expect(primaryHub.querySelector('.kv-galaxy-hub-count')?.textContent).toBe('866 inside'),
    );
    expect(listRequests[0]).toBe('moc:start');

    // Growing translucent containment bubble is rendered around the expanded hub
    const bubble = container.querySelector('circle.kv-galaxy-containment-bubble')!;
    expect(bubble).not.toBeNull();
    const radiusAfterFirst50 = Number(bubble.getAttribute('r'));
    expect(radiusAfterFirst50).toBeGreaterThan(40);

    // Second +50 batch via "Load +50 more" decrements counter 866 -> 816 inside and grows bubble radius!
    fireEvent.click(within(inspector).getByRole('button', { name: 'Load +50 more' }));
    await waitFor(() =>
      expect(primaryHub.querySelector('.kv-galaxy-hub-count')?.textContent).toBe('816 inside'),
    );
    const radiusAfterSecond50 = Number(bubble.getAttribute('r'));
    expect(radiusAfterSecond50).toBeGreaterThan(radiusAfterFirst50);

    // Requirement 5: Verify zero pairwise AABB overlap across all rendered SVG <text> labels
    const svg = container.querySelector('svg.knowledge-vault-graph-svg')!;
    const renderedBoxes = Array.from(svg.querySelectorAll('text[data-aabb]')).map((el) => {
      const [minX, minY, maxX, maxY] = (el.getAttribute('data-aabb') ?? '0,0,0,0')
        .split(',')
        .map(Number);
      return { minX, minY, maxX, maxY, text: el.textContent };
    });
    expect(renderedBoxes.length).toBeGreaterThan(1);
    for (let i = 0; i < renderedBoxes.length; i += 1) {
      for (let j = i + 1; j < renderedBoxes.length; j += 1) {
        const a = renderedBoxes[i];
        const b = renderedBoxes[j];
        const overlaps = !(
          a.maxX <= b.minX ||
          b.maxX <= a.minX ||
          a.maxY <= b.minY ||
          b.maxY <= a.minY
        );
        expect(overlaps).toBe(false);
      }
    }

    // Requirement 3: Dragging the expanded hub pulls its expanded child notes along with it!
    const mocSubnode = screen.getByRole('button', { name: 'Core Architecture — MOC (Map or hub)' });
    const childBeforeTransform = mocSubnode.getAttribute('transform');
    dispatchPointer(primaryHub, 'pointerdown', { pointerId: 21, clientX: 200, clientY: 200 });
    dispatchPointer(svg, 'pointermove', { pointerId: 21, clientX: 340, clientY: 290 });
    dispatchPointer(svg, 'pointerup', { pointerId: 21, clientX: 340, clientY: 290 });
    expect(mocSubnode.getAttribute('transform')).not.toBe(childBeforeTransform);

    // Requirement 5: Hovering or touch-tapping a node renders the top-layer Pop-Forward Card inside .knowledge-vault-graph
    fireEvent.pointerEnter(mocSubnode);
    const popCard = await screen.findByTestId('kv-galaxy-pop-card');
    expect(within(popCard).getByText('Core Architecture — MOC')).toBeInTheDocument();
    expect(within(popCard).getByText('Map or hub')).toBeInTheDocument();
    expect(within(popCard).getByRole('button', { name: 'Quick peek' })).toBeInTheDocument();
    expect(within(popCard).getByRole('link', { name: 'Open full page' })).toBeInTheDocument();
    expect(within(popCard).getByRole('button', { name: 'Expand +50' })).toBeInTheDocument();
    expect(within(popCard).getByRole('button', { name: 'Enter node' })).toBeInTheDocument();

    // Requirement 6: Single-clicking a Note/MOC node on the canvas opens <KnowledgeReader> Quick-Peek directly!
    fireEvent.click(mocSubnode);
    const readerDialog = await screen.findByRole('dialog');
    const graphRoot = container.querySelector('section.knowledge-vault-graph')!;
    expect(graphRoot.contains(readerDialog)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close the reader' }));

    // Requirement 7: Right-clicking opens Context Menu inside .knowledge-vault-graph & "Enter node (Focus view)" enters Focus View with breadcrumb
    fireEvent.contextMenu(primaryHub, { clientX: 260, clientY: 180 });
    const ctxMenu = await screen.findByTestId('kv-galaxy-context-menu');
    expect(graphRoot.contains(ctxMenu)).toBe(true);
    fireEvent.click(within(ctxMenu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));

    const focusBreadcrumb = await screen.findByTestId('kv-galaxy-focus-breadcrumb');
    expect(within(focusBreadcrumb).getByRole('button', { name: 'All Projects & spaces' })).toBeInTheDocument();
    expect(within(focusBreadcrumb).getByText('Primary Vault — Hub (916 notes)')).toBeInTheDocument();
    expect(secondaryHub).toHaveClass('knowledge-vault-graph-cluster--focus-hidden');

    // Enter subnode in Focus View -> breadcrumb updates to All Galaxy -> Hub -> Subnode [Exit focus]
    fireEvent.contextMenu(mocSubnode, { clientX: 280, clientY: 200 });
    const subCtxMenu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(subCtxMenu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));
    expect(within(focusBreadcrumb).getByRole('button', { name: 'Primary Vault — Hub' })).toBeInTheDocument();
    expect(within(focusBreadcrumb).getByText('Core Architecture — MOC')).toBeInTheDocument();

    fireEvent.click(within(focusBreadcrumb).getByRole('button', { name: 'Exit focus' }));
    expect(screen.queryByTestId('kv-galaxy-focus-breadcrumb')).toBeNull();
    expect(secondaryHub).not.toHaveClass('knowledge-vault-graph-cluster--focus-hidden');

    // Requirement 4: Full workspace toggle button + 'f' and 'Escape' keyboard shortcuts
    const fsBtn = screen.getByRole('button', { name: 'Full workspace' });
    fireEvent.click(fsBtn);
    expect(graphRoot).toHaveClass('knowledge-vault-graph--maximized');
    expect(screen.getByRole('button', { name: 'Exit full workspace' })).toBeInTheDocument();

    // Pressing Escape exits full workspace cleanly
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(graphRoot).not.toHaveClass('knowledge-vault-graph--maximized');

    // Pressing 'f' enters full workspace, and modals/cards remain inside .knowledge-vault-graph
    fireEvent.keyDown(window, { key: 'f' });
    expect(graphRoot).toHaveClass('knowledge-vault-graph--maximized');
    fireEvent.pointerEnter(mocSubnode);
    const maximizedPopCard = await screen.findByTestId('kv-galaxy-pop-card');
    expect(graphRoot.contains(maximizedPopCard)).toBe(true);

    const axeRes = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(axeRes.violations).toEqual([]);
  });

  it('KV-G8 Regressions (review 332): upgrades click->dblclick to +50 MOC-first, flushes bufferedNotes without ?after=buffered, isolates semaphore epochs & view-mode switches, rebinds wheel after Explore local graph, and ignores f/Escape inside [contenteditable]', async () => {
    const HUB_1 = `cluster:compartment:${SHARED_ID}`;
    const HUB_2 = 'cluster:compartment:second';
    const observedUrls: string[] = [];
    let activeCategoryFetches = 0;
    let maxCategoryConcurrent = 0;
    let hub2Calls = 0;

    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      observedUrls.push(`${url.pathname}${url.search}`);
      const grp = url.searchParams.get('group');
      const comp = url.searchParams.get('compartment');
      const cat = url.searchParams.get('category');
      const typeParam = url.searchParams.get('type');
      const afterParam = url.searchParams.get('after');

      // Never allow sentinel ?after=buffered to reach the backend
      if (afterParam === 'buffered') {
        throw new Error('Sentinel after=buffered leaked to backend');
      }

      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [V6_GRAPH_SOURCE] });
      }

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            {
              clusterId: HUB_1,
              kind: 'compartment',
              label: 'Hub One',
              compartment: SHARED_ID,
              noteCount: 60,
              mocCount: 2,
            },
            {
              clusterId: HUB_2,
              kind: 'compartment',
              label: 'Hub Two',
              compartment: 'second',
              noteCount: 20,
            },
          ],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'category') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [1, 2, 3].map((i) => ({
            clusterId: `cluster:category:cat-${i}`,
            kind: 'category',
            label: `Cat Hub ${i}`,
            category: `cat-${i}`,
            noteCount: 15,
          })),
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === SHARED_ID) {
        await new Promise((r) => setTimeout(r, 15));
        if (typeParam === 'moc') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.moc.a',
                noteId: 'nid-moc-a',
                title: 'MOC Alpha',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: SHARED,
              },
              {
                handle: 'kh.moc.b',
                noteId: 'nid-moc-b',
                title: 'MOC Beta',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (!afterParam) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: Array.from({ length: 33 }, (_, i) => ({
              handle: `kh.p1.${i + 1}`,
              noteId: `nid-p1-${i + 1}`,
              title: `Page1 Note ${i + 1}`,
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            })),
            truncated: true,
            after: 'cur.p2',
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: Array.from({ length: 25 }, (_, i) => ({
            handle: `kh.p2.${i + 1}`,
            noteId: `nid-p2-${i + 1}`,
            title: `Page2 Note ${i + 1}`,
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: SHARED,
          })),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === 'second') {
        hub2Calls += 1;
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 40);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [
            {
              handle: 'kh.h2.1',
              noteId: 'nid-h2-1',
              title: 'Hub Two Child',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && cat) {
        activeCategoryFetches += 1;
        if (activeCategoryFetches > maxCategoryConcurrent) {
          maxCategoryConcurrent = activeCategoryFetches;
        }
        await new Promise((r) => setTimeout(r, 30));
        activeCategoryFetches = Math.max(0, activeCategoryFetches - 1);
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [
            {
              handle: `kh.${cat}.1`,
              title: `Note for ${cat}`,
              contentKind: 'docs',
              category: cat,
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.moc.a',
            noteId: 'nid-moc-a',
            title: 'MOC Alpha',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: SRC,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub1 = await screen.findByRole('button', { name: 'Hub One (Compartment, 60 notes)' });
    const hub2 = screen.getByRole('button', { name: 'Hub Two (Compartment, 20 notes)' });

    // 1. Expanding Hub 1 via Stage 1 Inspector Expand +50 loads +50 MOC-first batch (50 notes total, 10 buffered) without leaking semaphore slots!
    fireEvent.click(hub1);
    const inspector = screen.getByLabelText('Galaxy inspector');
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));

    await waitFor(() =>
      expect(hub1.querySelector('.kv-galaxy-hub-count')?.textContent).toBe('10 inside'),
    );
    expect(observedUrls.some((u) => u.includes('type=moc'))).toBe(true);

    // 2. Clicking "Load +50 more" flushes the 10 buffered notes locally (60 -> 0 inside) with ZERO ?after=buffered requests!
    fireEvent.click(within(inspector).getByRole('button', { name: 'Load +50 more' }));
    await waitFor(() =>
      expect(hub1.querySelector('.kv-galaxy-hub-count')?.textContent).toBe('0 inside'),
    );
    expect(observedUrls.some((u) => u.includes('after=buffered'))).toBe(false);

    // 3. View-mode switch while Hub 2 is loading rolls back loading status so Hub 2 remains clickable upon returning to Canvas!
    fireEvent.click(hub2);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await waitFor(() => expect(hub2Calls).toBe(1));
    fireEvent.click(screen.getByRole('radio', { name: 'List view' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Canvas' }));
    const hub2AfterReturn = await screen.findByRole('button', {
      name: 'Hub Two (Compartment, 20 notes)',
    });
    fireEvent.click(hub2AfterReturn);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    await waitFor(() => expect(hub2Calls).toBe(2));
    expect(await screen.findByRole('button', { name: 'Hub Two Child (Note)' })).toBeInTheDocument();

    // 4. Native wheel cursor-zoom still works after opening "Explore local graph" and returning via "All clusters"!
    fireEvent.click(screen.getByRole('button', { name: 'Hub One (Compartment, 60 notes)' }));
    const mocAlphaItem = within(screen.getByLabelText('Galaxy inspector'))
      .getByText('MOC Alpha')
      .closest('li')!;
    fireEvent.click(within(mocAlphaItem).getByRole('button', { name: 'Explore local graph' }));
    expect(await screen.findByText('1 note · 0 links shown')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All clusters' }));
    await screen.findByRole('button', { name: 'Hub One (Compartment, 60 notes)' });
    const stageAfterLocal = container.querySelector('.knowledge-vault-graph-stage')!;
    const wheelAfterLocal = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -120,
      clientX: 520,
      clientY: 240,
    });
    fireEvent(stageAfterLocal, wheelAfterLocal);
    expect(wheelAfterLocal.defaultPrevented).toBe(true);

    // 5. Keydown 'f' and 'Escape' inside [contenteditable] (even without .isContentEditable in JSDOM) are ignored, while Escape outside exits Focus View and resets camera to 100%!
    const hub1Rebound = screen.getByRole('button', { name: 'Hub One (Compartment, 60 notes)' });
    fireEvent.contextMenu(hub1Rebound, { clientX: 200, clientY: 200 });
    const menu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));
    expect(await screen.findByTestId('kv-galaxy-focus-breadcrumb')).toBeInTheDocument();

    const editableDiv = document.createElement('div');
    editableDiv.setAttribute('contenteditable', 'true');
    const innerSpan = document.createElement('span');
    editableDiv.appendChild(innerSpan);
    container.appendChild(editableDiv);

    const graphRoot = container.querySelector('section.knowledge-vault-graph')!;
    fireEvent.keyDown(innerSpan, { key: 'f', bubbles: true });
    expect(graphRoot).not.toHaveClass('knowledge-vault-graph--maximized');
    fireEvent.keyDown(innerSpan, { key: 'Escape', bubbles: true });
    expect(screen.getByTestId('kv-galaxy-focus-breadcrumb')).toBeInTheDocument();
    container.removeChild(editableDiv);

    // Pressing Escape on window exits Focus View AND resets camera zoom to 100%!
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('kv-galaxy-focus-breadcrumb')).toBeNull();
    expect(screen.getByText('100%')).toBeInTheDocument();

    // 6. Cross-epoch semaphore isolation: switching to Note types while fetches are in flight keeps Note types concurrency <= 2!
    fireEvent.click(screen.getByRole('radio', { name: 'Note types' }));
    await screen.findByRole('button', { name: 'Cat Hub 1 (Category, 15 notes)' });
    expect(screen.getByRole('button', { name: 'Cat Hub 2 (Category, 15 notes)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cat Hub 3 (Category, 15 notes)' })).toBeInTheDocument();
    const catExpandBtns = within(screen.getByLabelText('Galaxy inspector')).getAllByRole('button', { name: 'Expand +50' });
    fireEvent.click(catExpandBtns[0]);
    fireEvent.click(catExpandBtns[1]);
    fireEvent.click(catExpandBtns[2]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Note for cat-3 (Note)' })).toBeInTheDocument(),
    );
    expect(maxCategoryConcurrent).toBeLessThanOrEqual(2);
  });

  it('KV-G8 Quick-Peek modal stacking & suppression (review 343): opening KnowledgeReader hides hovered/touch-pinned .kv-galaxy-pop-card and .kv-galaxy-context-menu immediately and blocks f/F full-workspace toggle while open', async () => {
    const HUB_ID = `cluster:compartment:${SHARED_ID}`;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            {
              clusterId: HUB_ID,
              kind: 'compartment',
              label: 'Stacking Hub',
              compartment: SHARED_ID,
              noteCount: 2,
              mocCount: 1,
            },
          ],
          clusterEdges: [],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && !grp) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [
            {
              handle: 'kh.moc.stack',
              noteId: 'nid-moc-stack',
              title: 'Stacking Map',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
            {
              handle: 'kh.leaf.stack',
              noteId: 'nid-leaf-stack',
              title: 'Stacking Leaf',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.moc.stack',
            noteId: 'nid-moc-stack',
            title: 'Stacking Map',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: SRC,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/links')) {
        return respond(200, {
          sourceId: SRC,
          handle: 'kh.moc.stack',
          outgoing: [],
          backlinks: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Stacking Map',
          category: 'relaybrain:note-moc',
          contentKind: 'docs',
          compartment: SHARED,
          chunkIndex: 0,
          chunkCount: 1,
          content: 'Stacking Map reader body.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub = await screen.findByRole('button', { name: 'Stacking Hub (Compartment, 2 notes)' });
    fireEvent.click(hub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    const mocNode = await screen.findByRole('button', { name: 'Stacking Map (Map or hub)' });
    const stage = container.querySelector('.knowledge-vault-graph-stage')!;
    const graphRoot = container.querySelector('section.knowledge-vault-graph')!;

    // 1. Hover node to show .kv-galaxy-pop-card AND open .kv-galaxy-context-menu, then click Quick peek
    fireEvent.pointerEnter(mocNode);
    const hoveredPopCard = await screen.findByTestId('kv-galaxy-pop-card');
    fireEvent.contextMenu(hub, { clientX: 210, clientY: 160 });
    expect(await screen.findByTestId('kv-galaxy-context-menu')).toBeInTheDocument();

    fireEvent.click(within(hoveredPopCard).getByRole('button', { name: 'Quick peek' }));
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('kv-galaxy-pop-card')).toBeNull();
    expect(screen.queryByTestId('kv-galaxy-context-menu')).toBeNull();

    // Pressing 'f' or 'F' while <KnowledgeReader> Quick-Peek is open does NOT toggle full workspace
    fireEvent.keyDown(window, { key: 'f' });
    expect(graphRoot).not.toHaveClass('knowledge-vault-graph--maximized');
    fireEvent.keyDown(window, { key: 'F' });
    expect(graphRoot).not.toHaveClass('knowledge-vault-graph--maximized');

    // Close Quick-Peek -> pop card & context menu stay dismissed; 'f' resumes working
    fireEvent.click(screen.getByRole('button', { name: 'Close the reader' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('kv-galaxy-pop-card')).toBeNull();
    expect(screen.queryByTestId('kv-galaxy-context-menu')).toBeNull();

    fireEvent.keyDown(window, { key: 'f' });
    expect(graphRoot).toHaveClass('knowledge-vault-graph--maximized');

    // 2. Touch-tap node to pin .kv-galaxy-pop-card + open .kv-galaxy-context-menu, then single-click node for Quick-Peek
    const touchDown = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 240,
      clientY: 200,
    });
    Object.defineProperty(touchDown, 'pointerId', { value: 41 });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    fireEvent(mocNode, touchDown);

    const touchUp = new MouseEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 240,
      clientY: 200,
    });
    Object.defineProperty(touchUp, 'pointerId', { value: 41 });
    Object.defineProperty(touchUp, 'pointerType', { value: 'touch' });
    fireEvent(mocNode, touchUp);

    fireEvent.pointerLeave(stage);
    expect(await screen.findByTestId('kv-galaxy-pop-card')).toBeInTheDocument();
    fireEvent.contextMenu(mocNode, { clientX: 250, clientY: 210 });
    expect(await screen.findByTestId('kv-galaxy-context-menu')).toBeInTheDocument();

    fireEvent.click(mocNode);
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('kv-galaxy-pop-card')).toBeNull();
    expect(screen.queryByTestId('kv-galaxy-context-menu')).toBeNull();

    // Pressing 'f' while Quick-Peek is open in full-workspace mode also does NOT exit full workspace
    fireEvent.keyDown(window, { key: 'f' });
    expect(graphRoot).toHaveClass('knowledge-vault-graph--maximized');

    fireEvent.click(screen.getByRole('button', { name: 'Close the reader' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('kv-galaxy-pop-card')).toBeNull();
    expect(screen.queryByTestId('kv-galaxy-context-menu')).toBeNull();

    // Once Quick-Peek closes, 'f' exits full workspace again
    fireEvent.keyDown(window, { key: 'f' });
    expect(graphRoot).not.toHaveClass('knowledge-vault-graph--maximized');
  });


  it('W3C Pointer Events click preservation: 0px and sub-4px pointer movements never call setPointerCapture on cluster or note nodes (preserving click Quick-Peek and dblclick +50 expand), while >=4px drag captures once, moves node, suppresses post-drag click, and releases on pointerup/pointercancel', async () => {
    const HUB_ID = 'cluster:compartment:' + SHARED_ID;
    let sawMocBatchFetch = false;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      const cat = url.searchParams.get('type');

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            {
              clusterId: HUB_ID,
              kind: 'compartment',
              label: 'Pointer Capture Hub',
              compartment: SHARED_ID,
              noteCount: 55,
              mocCount: 1,
            },
          ],
          clusterEdges: [],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && !grp) {
        if (cat === 'moc') {
          sawMocBatchFetch = true;
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [
            {
              handle: 'kh.moc.ptr',
              noteId: 'nid-moc-ptr',
              title: 'Pointer Capture Note',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.moc.ptr',
            noteId: 'nid-moc-ptr',
            title: 'Pointer Capture Note',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: SRC,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/links')) {
        return respond(200, {
          sourceId: SRC,
          handle: 'kh.moc.ptr',
          outgoing: [],
          backlinks: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Pointer Capture Note',
          category: 'relaybrain:note-moc',
          contentKind: 'docs',
          compartment: SHARED,
          chunkIndex: 0,
          chunkCount: 1,
          content: 'Pointer Capture Note reader body.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error('Unexpected URL: ' + url.pathname + url.search);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub = await screen.findByRole('button', { name: 'Pointer Capture Hub (Compartment, 55 notes)' });
    expect(hub).toHaveClass('knowledge-vault-graph-cluster');
    const svg = container.querySelector('svg.knowledge-vault-graph-svg')!;

    if (typeof svg.setPointerCapture !== 'function') {
      Object.defineProperty(svg, 'setPointerCapture', {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    }
    if (typeof svg.releasePointerCapture !== 'function') {
      Object.defineProperty(svg, 'releasePointerCapture', {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    }
    const setCaptureSpy = vi.spyOn(svg, 'setPointerCapture');
    const releaseCaptureSpy = vi.spyOn(svg, 'releasePointerCapture');

    // 1. Cluster hub: 0px pointerdown + pointerup and sub-threshold (+2px, +2px) pointermove call setPointerCapture 0 times
    dispatchPointer(hub, 'pointerdown', { pointerId: 61, clientX: 200, clientY: 200 });
    dispatchPointer(hub, 'pointerup', { pointerId: 61, clientX: 200, clientY: 200 });
    dispatchPointer(hub, 'pointerdown', { pointerId: 62, clientX: 200, clientY: 200 });
    dispatchPointer(svg, 'pointermove', { pointerId: 62, clientX: 202, clientY: 202 });
    dispatchPointer(hub, 'pointerup', { pointerId: 62, clientX: 202, clientY: 202 });
    expect(setCaptureSpy).toHaveBeenCalledTimes(0);
    expect(releaseCaptureSpy).toHaveBeenCalledTimes(0);

    // Native dblclick on cluster hub triggers +50 progressive expansion without being swallowed
    fireEvent.doubleClick(hub);
    const noteNode = await screen.findByRole('button', { name: 'Pointer Capture Note (Map or hub)' });
    expect(noteNode).toHaveClass('kv-galaxy-note-node');
    expect(sawMocBatchFetch).toBe(true);

    // 2. Note node: 0px pointerdown + pointerup and sub-threshold (+2px, +2px) pointermove call setPointerCapture 0 times
    dispatchPointer(noteNode, 'pointerdown', { pointerId: 63, clientX: 260, clientY: 220 });
    dispatchPointer(noteNode, 'pointerup', { pointerId: 63, clientX: 260, clientY: 220 });
    dispatchPointer(noteNode, 'pointerdown', { pointerId: 64, clientX: 260, clientY: 220 });
    dispatchPointer(svg, 'pointermove', { pointerId: 64, clientX: 262, clientY: 222 });
    dispatchPointer(noteNode, 'pointerup', { pointerId: 64, clientX: 262, clientY: 222 });
    expect(setCaptureSpy).toHaveBeenCalledTimes(0);
    expect(releaseCaptureSpy).toHaveBeenCalledTimes(0);

    // Native click on note node opens Quick-Peek KnowledgeReader dialog cleanly
    fireEvent.click(noteNode);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Close the reader' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // 3. Note node drag >= 4px (+16px, +12px): calls setPointerCapture(pointerId) once, moves node, suppresses post-drag click, and calls releasePointerCapture(pointerId) on pointerup
    const noteBeforeTransform = noteNode.getAttribute('transform');
    dispatchPointer(noteNode, 'pointerdown', { pointerId: 65, clientX: 260, clientY: 220 });
    expect(setCaptureSpy).toHaveBeenCalledTimes(0);
    dispatchPointer(svg, 'pointermove', { pointerId: 65, clientX: 276, clientY: 232 });
    dispatchPointer(svg, 'pointermove', { pointerId: 65, clientX: 284, clientY: 238 });
    expect(setCaptureSpy).toHaveBeenCalledTimes(1);
    expect(setCaptureSpy).toHaveBeenCalledWith(65);
    expect(noteNode.getAttribute('transform')).not.toBe(noteBeforeTransform);

    dispatchPointer(svg, 'pointerup', { pointerId: 65, clientX: 284, clientY: 238 });
    expect(releaseCaptureSpy).toHaveBeenCalledTimes(1);
    expect(releaseCaptureSpy).toHaveBeenCalledWith(65);

    // Post-drag click is suppressed and does NOT open Quick-Peek
    fireEvent.click(noteNode);
    expect(screen.queryByRole('dialog')).toBeNull();

    // 4. Cluster hub drag >= 4px (+16px, +12px) + pointercancel cleanup
    setCaptureSpy.mockClear();
    releaseCaptureSpy.mockClear();
    const hubBeforeTransform = hub.getAttribute('transform');
    dispatchPointer(hub, 'pointerdown', { pointerId: 66, clientX: 200, clientY: 200 });
    expect(setCaptureSpy).toHaveBeenCalledTimes(0);
    dispatchPointer(svg, 'pointermove', { pointerId: 66, clientX: 216, clientY: 212 });
    expect(setCaptureSpy).toHaveBeenCalledTimes(1);
    expect(setCaptureSpy).toHaveBeenCalledWith(66);
    const hubDuringDragTransform = hub.getAttribute('transform');
    expect(hubDuringDragTransform).not.toBe(hubBeforeTransform);

    dispatchPointer(svg, 'pointercancel', { pointerId: 66, clientX: 216, clientY: 212 });
    expect(releaseCaptureSpy).toHaveBeenCalledTimes(1);
    expect(releaseCaptureSpy).toHaveBeenCalledWith(66);

    // Further pointermove after pointercancel is ignored because drag state was cleared
    dispatchPointer(svg, 'pointermove', { pointerId: 66, clientX: 310, clientY: 290 });
    expect(hub.getAttribute('transform')).toBe(hubDuringDragTransform);
  });

  it('KV-G9 Fix 1 & 2: uses in-app Full workspace toggle (zero Fullscreen API calls), applies .knowledge-page--wide/--maximized and resets on tab switch, and defines dynamic stage/inspector height CSS', async () => {
    const reqFsSpy = vi.fn(async () => {});
    const exitFsSpy = vi.fn(async () => {});
    const origReqFs = HTMLElement.prototype.requestFullscreen;
    const origExitFs = document.exitFullscreen;
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
      configurable: true,
      writable: true,
      value: reqFsSpy,
    });
    Object.defineProperty(document, 'exitFullscreen', {
      configurable: true,
      writable: true,
      value: exitFsSpy,
    });

    try {
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = new URL(String(input), 'http://board.invalid');
        if (url.pathname.endsWith('/principals/me')) {
          return respond(200, {
            principal: { id: '22222222-2222-4222-8222-222222222222', kind: 'human', handle: 'holder', status: 'active' },
          });
        }
        if (url.pathname.endsWith('/knowledge-source-administration')) {
          return respond(403, {});
        }
        if (url.pathname.endsWith('/knowledge-sources')) {
          return respond(200, { sources: [V5_LIST_SOURCE] });
        }
        if (url.pathname.endsWith('/knowledge-source-content-statistics/' + SRC)) {
          return respond(200, {
            supported: true,
            brokerReachable: true,
            own: { ok: true, notes: 10, mocs: 2, documents: 1, wikilinkEdges: 5, orphans: 2 },
          });
        }
        if (url.pathname.endsWith('/knowledge-notes')) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'Workspace Hub',
                compartment: SHARED_ID,
                noteCount: 4,
              },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
      });

      window.history.replaceState(null, '', '/knowledge?tab=overview');
      const { container } = render(
        <MemoryRouter initialEntries={['/knowledge?tab=overview']}>
          <KnowledgePage />
        </MemoryRouter>,
      );

      const main = container.querySelector('main.knowledge-page')!;
      expect(main).toHaveClass('knowledge-page--wide');
      expect(main).not.toHaveClass('knowledge-page--maximized');

      const graphTab = await screen.findByRole('tab', { name: 'Graph' });
      fireEvent.click(graphTab);
      await screen.findByRole('button', { name: 'Workspace Hub (Compartment, 4 notes)' });
      expect(main).toHaveClass('knowledge-page--wide');
      expect(main).not.toHaveClass('knowledge-page--maximized');

      // Clicking "Full workspace" maximizes inside RelayHall without calling browser Fullscreen API
      const fullBtn = screen.getByRole('button', { name: 'Full workspace' });
      fireEvent.click(fullBtn);
      expect(main).toHaveClass('knowledge-page--wide');
      expect(main).toHaveClass('knowledge-page--maximized');
      const graphRoot = container.querySelector('section.knowledge-vault-graph')!;
      expect(graphRoot).toHaveClass('knowledge-vault-graph--maximized');
      expect(screen.getByRole('button', { name: 'Exit full workspace' })).toBeInTheDocument();
      expect(reqFsSpy).not.toHaveBeenCalled();

      // Leaving Graph tab resets workspaceMaximized to false
      fireEvent.click(screen.getByRole('tab', { name: 'Search' }));
      expect(main).not.toHaveClass('knowledge-page--wide');
      expect(main).not.toHaveClass('knowledge-page--maximized');

      fireEvent.click(screen.getByRole('tab', { name: 'Graph' }));
      await screen.findByRole('button', { name: 'Workspace Hub (Compartment, 4 notes)' });
      expect(main).toHaveClass('knowledge-page--wide');
      expect(main).not.toHaveClass('knowledge-page--maximized');
      expect(screen.getByRole('button', { name: 'Full workspace' })).toBeInTheDocument();

      // 'f' enters and Escape exits cleanly in layered order
      fireEvent.keyDown(window, { key: 'f' });
      expect(main).toHaveClass('knowledge-page--maximized');
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(main).not.toHaveClass('knowledge-page--maximized');
      expect(exitFsSpy).not.toHaveBeenCalled();

      // Verify CSS contracts for dynamic full-height stage & inspector sidebar (no dead space)
      expect(knowledgePageCss).toContain('.knowledge-page--wide');
      expect(knowledgePageCss).toContain('.knowledge-page--maximized');
      expect(graphTabCss).toContain('--kv-stage-height: clamp(540px, calc(100dvh - 285px), 1200px)');
      expect(graphTabCss).toContain('--kv-stage-height: clamp(580px, calc(100dvh - 145px), 1400px)');
      expect(graphTabCss).toContain('align-items: stretch;');
      expect(graphTabCss).toContain('height: var(--kv-stage-height);');
      expect(graphTabCss).toContain('max-height: var(--kv-stage-height);');
      expect(graphTabCss).toContain('overflow-y: auto;');
      expect(graphTabCss).toContain('@media (max-width: 1023px)');
      expect(graphTabCss).not.toContain(':fullscreen');
      expect(graphTabCss).not.toContain('knowledge-vault-graph--fullscreen');
    } finally {
      Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
        configurable: true,
        writable: true,
        value: origReqFs,
      });
      Object.defineProperty(document, 'exitFullscreen', {
        configurable: true,
        writable: true,
        value: origExitFs,
      });
    }
  });

  it('KV-G9 Fix 3: evicts oldest background clusters at GRAPH_MAX_NODES (350), marks evicted clusters truncated=true, protects selected/focused nodes, and auto-reloads empty expansions on selectCluster & enterClusterFocus', async () => {
    const COMP_CINK = '11111111-1111-4111-8111-11111111c001';
    const COMP_CINK_FOCUS = '11111111-1111-4111-8111-11111111c005';
    const COMP_ALPHA = '11111111-1111-4111-8111-11111111c002';
    const COMP_BETA = '11111111-1111-4111-8111-11111111c003';
    const COMP_GAMMA = '11111111-1111-4111-8111-11111111c004';
    const CLUSTER_CINK = `cluster:compartment:${COMP_CINK}`;
    const CLUSTER_CINK_FOCUS = `cluster:compartment:${COMP_CINK_FOCUS}`;
    const CLUSTER_ALPHA = `cluster:compartment:${COMP_ALPHA}`;
    const CLUSTER_BETA = `cluster:compartment:${COMP_BETA}`;
    const CLUSTER_GAMMA = `cluster:compartment:${COMP_GAMMA}`;

    const makeNotes = (prefix: string, compId: string, start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const n = start + idx;
        return {
          handle: `kh.${prefix}.${n}`,
          noteId: `nid-${prefix}-${n}`,
          title: `${prefix} Note ${n}`,
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: { id: compId, label: prefix },
        };
      });

    let cinkFetchCount = 0;
    let cinkFocusFetchCount = 0;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      const comp = url.searchParams.get('compartment');
      const after = url.searchParams.get('after');

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            { clusterId: CLUSTER_CINK, kind: 'compartment', label: 'cink.uk', compartment: COMP_CINK, noteCount: 20 },
            { clusterId: CLUSTER_CINK_FOCUS, kind: 'compartment', label: 'cink-focus.uk', compartment: COMP_CINK_FOCUS, noteCount: 20 },
            { clusterId: CLUSTER_ALPHA, kind: 'compartment', label: 'Alpha Hub', compartment: COMP_ALPHA, noteCount: 475 },
            { clusterId: CLUSTER_BETA, kind: 'compartment', label: 'Beta Hub', compartment: COMP_BETA, noteCount: 475 },
            { clusterId: CLUSTER_GAMMA, kind: 'compartment', label: 'Gamma Hub', compartment: COMP_GAMMA, noteCount: 50 },
          ],
          clusterEdges: [],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_CINK) {
        cinkFetchCount += 1;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Cink', COMP_CINK, 0, 20),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_CINK_FOCUS) {
        cinkFocusFetchCount += 1;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('CinkFocus', COMP_CINK_FOCUS, 0, 20),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && (comp === COMP_ALPHA || comp === COMP_BETA)) {
        const prefix = comp === COMP_ALPHA ? 'Alpha' : 'Beta';
        const pageIdx = after && after.startsWith('p') ? Number(after.slice(1)) - 1 : 0;
        const start = pageIdx * 50;
        const count = Math.min(50, Math.max(0, 475 - start));
        const hasNext = start + count < 475;
        const nextCursor = hasNext ? `p${pageIdx + 2}` : undefined;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes(prefix, comp, start, count),
          truncated: Boolean(nextCursor),
          ...(nextCursor ? { after: nextCursor } : {}),
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_GAMMA) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Gamma', COMP_GAMMA, 0, 50),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/links')) {
        const h = url.searchParams.get('handle') ?? 'kh.Gamma.0';
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: h,
            noteId: 'nid-Gamma-0',
            title: 'Gamma Note 0',
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: { id: COMP_GAMMA, label: 'Gamma' },
          },
          links: [
            {
              handle: 'kh.Gamma.extra',
              noteId: 'nid-Gamma-extra',
              title: 'Gamma Linked Extra',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: { id: COMP_GAMMA, label: 'Gamma' },
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Gamma Note 0',
          category: 'kf:shared',
          contentKind: 'docs',
          compartment: { id: COMP_GAMMA, label: 'Gamma' },
          chunkIndex: 0,
          chunkCount: 1,
          content: 'Gamma Note 0 body.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const cinkHub = await screen.findByRole('button', { name: 'cink.uk (Compartment, 20 notes)' });
    const cinkFocusHub = screen.getByRole('button', { name: 'cink-focus.uk (Compartment, 20 notes)' });
    const alphaHub = screen.getByRole('button', { name: 'Alpha Hub (Compartment, 475 notes)' });
    const betaHub = screen.getByRole('button', { name: 'Beta Hub (Compartment, 475 notes)' });
    const gammaHub = screen.getByRole('button', { name: 'Gamma Hub (Compartment, 50 notes)' });
    const inspector = screen.getByLabelText('Galaxy inspector');

    // 1. Expand cink.uk (20) and cink-focus.uk (20) first (oldest 40 notes in LRU) via Stage 1 Inspector Expand +50
    fireEvent.click(cinkHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await screen.findByRole('button', { name: 'Cink Note 0 (Note)' });
    fireEvent.click(cinkFocusHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await screen.findByRole('button', { name: 'CinkFocus Note 0 (Note)' });
    expect(cinkFetchCount).toBe(1);
    expect(cinkFocusFetchCount).toBe(1);

    // 2. Expand Alpha (475), Beta (475), Gamma (50) -> total 1040 > GRAPH_MAX_NODES (1000), evicting all 40 oldest Cink/CinkFocus notes!
    fireEvent.contextMenu(alphaHub, { clientX: 180, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Load all (+475)' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(515),
    );
    fireEvent.contextMenu(betaHub, { clientX: 180, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Load all (+475)' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(990),
    );
    fireEvent.click(gammaHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES),
    );
    expect(container.querySelector('[aria-label="Cink Note 0 (Note)"]')).toBeNull();
    expect(container.querySelector('[aria-label="CinkFocus Note 0 (Note)"]')).toBeNull();

    // 3. Expanding a note's neighbors via expandNoteConnections at GRAPH_MAX_NODES evicts oldest background node and protects selectedNodeId!
    const gammaZero = container.querySelector('[aria-label="Gamma Note 0 (Note)"]')!;
    fireEvent.click(gammaZero);
    await waitFor(() =>
      expect(container.querySelector('[aria-label="Gamma Linked Extra (Note)"]')).not.toBeNull(),
    );
    expect(container.querySelector('[aria-label="Gamma Note 0 (Note)"]')).not.toBeNull();
    expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES);
    const closeBtn = container.querySelector('[aria-label="Close the reader"]');
    if (closeBtn) fireEvent.click(closeBtn);

    // 4. Expanding evicted-to-zero cink.uk auto-reloads { reset: true } (cink.uk NEVER stays blank!)
    fireEvent.click(cinkHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Load +50 more' }));
    await waitFor(() =>
      expect(container.querySelector('[aria-label="Cink Note 0 (Note)"]')).not.toBeNull(),
    );
    expect(cinkFetchCount).toBe(2);
    expect(within(inspector).getAllByRole('listitem').length).toBe(20);
    expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES);

    // 5. enterClusterFocus on evicted-to-zero cink-focus.uk auto-reloads { reset: true } cleanly!
    fireEvent.contextMenu(cinkFocusHub, { clientX: 180, clientY: 160 });
    const ctxMenu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(ctxMenu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));
    await waitFor(() =>
      expect(container.querySelector('[aria-label="CinkFocus Note 0 (Note)"]')).not.toBeNull(),
    );
    expect(cinkFocusFetchCount).toBe(2);
    expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES);
    const focusNav = await screen.findByTestId('kv-galaxy-focus-breadcrumb');
    fireEvent.click(within(focusNav).getByRole('button', { name: 'Exit focus' }));

    // 6. Partially evicted Alpha cluster stays marked truncated: true ("Load +50 more" remains enabled and reloads evicted notes cleanly)
    fireEvent.click(alphaHub);
    const loadMoreBtn = within(inspector).getByRole('button', { name: 'Load +50 more' });
    await waitFor(() => expect(loadMoreBtn).not.toBeDisabled());
    fireEvent.click(loadMoreBtn);
    await waitFor(() =>
      expect(container.querySelector('[aria-label="Alpha Note 0 (Note)"]')).not.toBeNull(),
    );
  });

  it('KV-G9 Fix 4: loadClusterNotes omits category= for compartment/moc clusters, and Topic maps hubs expand their MOC handle + governed outgoing links into the bubble', async () => {
    const observedListUrls: string[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        observedListUrls.push(`${url.pathname}${url.search}`);
        const grp = url.searchParams.get('group');
        const typeParam = url.searchParams.get('type');
        const cat = url.searchParams.get('category');

        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'Shared Hub',
                category: 'kf:shared',
                compartment: SHARED_ID,
                noteCount: 1,
              },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (grp === 'moc') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: 'cluster:moc:1111222233334444',
                kind: 'moc',
                label: 'MOC: cink.uk — 2026-10',
                category: 'kf:shared',
                compartment: SHARED_ID,
                noteCount: 2,
              },
              {
                clusterId: 'cluster:moc:5555666677778888',
                kind: 'moc',
                label: 'MOC: Uncached Map',
                category: 'kf:shared',
                compartment: SHARED_ID,
                noteCount: 2,
              },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [
              {
                handle: 'kh.moc.cink',
                noteId: 'nid-moc-cink',
                title: 'MOC: cink.uk — 2026-10',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (typeParam === 'moc') {
          // Prove category= was NEVER sent for moc lookups!
          expect(cat).toBeNull();
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.moc.uncached',
                noteId: 'nid-moc-uncached',
                title: 'MOC: Uncached Map',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/links')) {
        const handle = url.searchParams.get('handle');
        if (handle === 'kh.moc.cink') {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.moc.cink',
              noteId: 'nid-moc-cink',
              title: 'MOC: cink.uk — 2026-10',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
            links: [
              {
                handle: 'kh.cink.child1',
                noteId: 'nid-cink-child1',
                title: 'Cink Linked Entry 1',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (handle === 'kh.moc.uncached') {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.moc.uncached',
              noteId: 'nid-moc-uncached',
              title: 'MOC: Uncached Map',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
            links: [
              {
                handle: 'kh.uncached.child1',
                noteId: 'nid-uncached-child1',
                title: 'Uncached Linked Note',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    // 1. Direct contract checks on loadClusterNotes
    await loadClusterNotes({
      sourceId: SRC,
      cluster: {
        clusterId: `cluster:compartment:${SHARED_ID}`,
        kind: 'compartment',
        label: 'Shared',
        category: 'kf:shared',
        compartment: SHARED_ID,
      },
    });
    await loadClusterNotes({
      sourceId: SRC,
      cluster: {
        clusterId: 'cluster:moc:1111222233334444',
        kind: 'moc',
        label: 'MOC: cink.uk — 2026-10',
        category: 'kf:shared',
        compartment: SHARED_ID,
      },
    });
    await loadClusterNotes({
      sourceId: SRC,
      cluster: {
        clusterId: 'cluster:category:kf:shared',
        kind: 'category',
        label: 'Shared Knowledge',
        category: 'kf:shared',
      },
    });

    expect(observedListUrls[0]).toContain(`compartment=${SHARED_ID}`);
    expect(observedListUrls[0]).not.toContain('category=');
    expect(observedListUrls[1]).toContain('type=moc');
    expect(observedListUrls[1]).not.toContain('category=');
    expect(observedListUrls[2]).toContain('category=kf%3Ashared');

    // 2. Render KnowledgeVaultGraphTab and expand both cached & uncached Topic maps hubs
    render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: 'Shared Hub (Compartment, 1 notes)' });
    fireEvent.click(screen.getByRole('radio', { name: 'Topic maps' }));

    const cinkMocHub = await screen.findByRole('button', {
      name: 'MOC: cink.uk — 2026-10 (Topic map, 2 notes)',
    });
    const uncachedMocHub = screen.getByRole('button', {
      name: 'MOC: Uncached Map (Topic map, 2 notes)',
    });

    // Cached MOC expands via Stage 1 Inspector Expand +50 using initialNotes handle -> loadNoteLinks (MOC note itself + linked notes)
    fireEvent.click(cinkMocHub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    expect(await screen.findByRole('button', { name: 'MOC: cink.uk — 2026-10 (Map or hub)' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Cink Linked Entry 1 (Note)' })).toBeInTheDocument();

    // Uncached MOC falls back to unfiltered type=moc lookup -> loadNoteLinks
    fireEvent.doubleClick(uncachedMocHub);
    expect(await screen.findByRole('button', { name: 'MOC: Uncached Map (Map or hub)' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Uncached Linked Note (Note)' })).toBeInTheDocument();
  });

  it('KV-G9 Fix 4b: resolves Topic map handles past 5 pages (135 MOCs across 7 pages with cursor resume) and rejects non-MOC / cross-compartment false matches', async () => {
    const OTHER_COMP = 'compartment:0000000000000000:vault:other';
    const MOC_COUNT = 135;
    const PAGE_SIZE = 20;
    const allMocs = Array.from({ length: MOC_COUNT }, (_, idx) => {
      const n = idx + 1;
      return {
        handle: `kh.moc.topic.${n}`,
        noteId: `nid-moc-topic-${n}`,
        title: `MOC: Topic ${n}`,
        contentKind: 'docs',
        category: 'relaybrain:note-moc',
        compartment: SHARED,
      };
    });
    const observedMocCursors: string[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const typeParam = url.searchParams.get('type');
        const after = url.searchParams.get('after') ?? '';

        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'Shared Hub',
                category: 'kf:shared',
                compartment: SHARED_ID,
                noteCount: 1,
              },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (grp === 'moc') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: 'cluster:moc:topic105',
                kind: 'moc',
                label: 'MOC: Topic 105',
                category: 'kf:shared',
                compartment: SHARED_ID,
                noteCount: 2,
              },
              {
                clusterId: 'cluster:moc:topic135',
                kind: 'moc',
                label: 'MOC: Topic 135',
                category: 'kf:shared',
                compartment: SHARED_ID,
                noteCount: 2,
              },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [
              // Non-MOC note in same compartment whose stripped title matches MOC: Topic 105
              {
                handle: 'kh.regular.notmoc105',
                noteId: 'nid-reg-105',
                title: 'Topic 105',
                contentKind: 'docs',
                category: 'kf:notes',
                compartment: SHARED,
              },
              // Wrong compartment MOC whose full title matches MOC: Topic 135
              {
                handle: 'kh.wrongcomp.moc135',
                noteId: 'nid-wrong-135',
                title: 'MOC: Topic 135',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: { id: OTHER_COMP, label: 'Other Vault' },
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }

        if (typeParam === 'moc') {
          observedMocCursors.push(after);
          const pageIdx = after.startsWith('moc-p') ? Number(after.slice('moc-p'.length)) : 0;
          const start = pageIdx * PAGE_SIZE;
          const slice = allMocs.slice(start, start + PAGE_SIZE);
          const hasNext = start + PAGE_SIZE < allMocs.length;
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: slice,
            truncated: hasNext,
            ...(hasNext ? { after: `moc-p${pageIdx + 1}` } : {}),
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }

      if (url.pathname.endsWith('/knowledge-contents/links')) {
        const handle = url.searchParams.get('handle') ?? '';
        const match = /^kh\.moc\.topic\.(\d+)$/.exec(handle);
        if (match) {
          const n = match[1];
          return respond(200, {
            sourceId: SRC,
            start: {
              handle,
              noteId: `nid-moc-topic-${n}`,
              title: `MOC: Topic ${n}`,
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
            links: [
              {
                handle: `kh.topic.${n}.child`,
                noteId: `nid-topic-${n}-child`,
                title: `Topic ${n} Linked Child`,
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: 'Shared Hub (Compartment, 1 notes)' });
    fireEvent.click(screen.getByRole('radio', { name: 'Topic maps' }));

    const hub105 = await screen.findByRole('button', {
      name: 'MOC: Topic 105 (Topic map, 2 notes)',
    });
    const hub135 = screen.getByRole('button', {
      name: 'MOC: Topic 135 (Topic map, 2 notes)',
    });

    // Rejects non-MOC overview note 'Topic 105' and pages 1..6 via type=moc
    fireEvent.click(hub105);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    expect(await screen.findByRole('button', { name: 'Topic 105 Linked Child (Note)' })).toBeInTheDocument();
    expect(observedMocCursors).toEqual(['', 'moc-p1', 'moc-p2', 'moc-p3', 'moc-p4', 'moc-p5']);

    // Resumes from saved compartment cursor 'moc-p6' (page 7) without re-fetching pages 1..6, rejecting cross-compartment MOC!
    fireEvent.click(hub135);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    expect(await screen.findByRole('button', { name: 'Topic 135 Linked Child (Note)' })).toBeInTheDocument();
    expect(observedMocCursors).toEqual([
      '',
      'moc-p1',
      'moc-p2',
      'moc-p3',
      'moc-p4',
      'moc-p5',
      'moc-p6',
    ]);
  });

  it('KV-G9 Fix 3b: partially-evicted 1-page clusters reload all missing notes on click and Focus View', async () => {
    const COMP_CINK = 'compartment:1111111111111111:vault:cink';
    const COMP_CINK_FOCUS = 'compartment:2222222222222222:vault:cinkfocus';
    const COMP_GAMMA = 'compartment:3333333333333333:vault:gamma';
    const COMP_DELTA = 'compartment:4444444444444444:vault:delta';
    const CLUSTER_CINK = `cluster:compartment:${COMP_CINK}`;
    const CLUSTER_CINK_FOCUS = `cluster:compartment:${COMP_CINK_FOCUS}`;
    const CLUSTER_GAMMA = `cluster:compartment:${COMP_GAMMA}`;
    const CLUSTER_DELTA = `cluster:compartment:${COMP_DELTA}`;

    const makeNotes = (prefix: string, compId: string, start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const n = start + idx;
        return {
          handle: `kh.${prefix}.${n}`,
          noteId: `nid-${prefix}-${n}`,
          title: `${prefix} Note ${n}`,
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: { id: compId, label: prefix },
        };
      });

    let cinkFetchCount = 0;
    let cinkFocusFetchCount = 0;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const comp = url.searchParams.get('compartment');
      const after = url.searchParams.get('after') ?? '';

      if (url.pathname.endsWith('/knowledge-notes') && !comp && !after) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            { clusterId: CLUSTER_CINK, kind: 'compartment', label: 'cink.uk', compartment: COMP_CINK, noteCount: 20 },
            { clusterId: CLUSTER_CINK_FOCUS, kind: 'compartment', label: 'cink-focus.uk', compartment: COMP_CINK_FOCUS, noteCount: 20 },
            { clusterId: CLUSTER_GAMMA, kind: 'compartment', label: 'Gamma Hub', compartment: COMP_GAMMA, noteCount: 950 },
            { clusterId: CLUSTER_DELTA, kind: 'compartment', label: 'Delta Hub', compartment: COMP_DELTA, noteCount: 15 },
          ],
          clusterEdges: [],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_CINK) {
        cinkFetchCount += 1;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Cink', COMP_CINK, 0, 20),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_CINK_FOCUS) {
        cinkFocusFetchCount += 1;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('CinkFocus', COMP_CINK_FOCUS, 0, 20),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_DELTA) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Delta', COMP_DELTA, 0, 15),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_GAMMA) {
        const pageIdx = after.startsWith('g-p') ? Number(after.slice('g-p'.length)) : 0;
        const start = pageIdx * 50;
        const hasNext = start + 50 < 950;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Gamma', COMP_GAMMA, start, 50),
          truncated: hasNext,
          ...(hasNext ? { after: `g-p${pageIdx + 1}` } : {}),
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const cinkHub = await screen.findByRole('button', { name: 'cink.uk (Compartment, 20 notes)' });
    const cinkFocusHub = screen.getByRole('button', { name: 'cink-focus.uk (Compartment, 20 notes)' });
    const gammaHub = screen.getByRole('button', { name: 'Gamma Hub (Compartment, 950 notes)' });
    const deltaHub = screen.getByRole('button', { name: 'Delta Hub (Compartment, 15 notes)' });
    const inspector = screen.getByLabelText('Galaxy inspector');

    // Expand cink (20), cink-focus (20), Gamma (950) = 990, then Delta (15) -> 1005 evicts 5 oldest Cink notes (0..4)
    fireEvent.click(cinkHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await screen.findByRole('button', { name: 'Cink Note 0 (Note)' });
    fireEvent.click(cinkFocusHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await screen.findByRole('button', { name: 'CinkFocus Note 0 (Note)' });
    fireEvent.contextMenu(gammaHub, { clientX: 180, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Load all (+950)' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(990),
    );
    fireEvent.click(deltaHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES),
    );
    expect(container.querySelector('[aria-label="Cink Note 0 (Note)"]')).toBeNull();
    expect(container.querySelector('[aria-label="Cink Note 19 (Note)"]')).not.toBeNull();

    // Expanding partially-evicted 1-page cink.uk reloads all 20 notes (and LRU-evicts 5 CinkFocus notes)
    fireEvent.click(cinkHub);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Load +50 more' }));
    await waitFor(() =>
      expect(container.querySelector('[aria-label="Cink Note 0 (Note)"]')).not.toBeNull(),
    );
    expect(cinkFetchCount).toBe(2);
    expect(within(inspector).getAllByRole('listitem').length).toBe(20);
    expect(container.querySelector('[aria-label="CinkFocus Note 0 (Note)"]')).toBeNull();
    expect(container.querySelector('[aria-label="CinkFocus Note 19 (Note)"]')).not.toBeNull();

    // Entering Focus View on partially-evicted 1-page cink-focus.uk also reloads all 20 notes!
    fireEvent.contextMenu(cinkFocusHub, { clientX: 180, clientY: 160 });
    const ctxMenu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(ctxMenu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));
    await waitFor(() =>
      expect(container.querySelector('[aria-label="CinkFocus Note 0 (Note)"]')).not.toBeNull(),
    );
    expect(cinkFocusFetchCount).toBe(2);
    expect(within(inspector).getAllByRole('listitem').length).toBe(20);
  });

  it('KV-G9 Fix 3c: single-cluster 350-node saturation allows neighbor expansion (Tier 3) and Focus-View cluster switch (Tier 2)', async () => {
    const COMP_SOURCES = 'compartment:5555555555555555:vault:sources';
    const COMP_CINK = 'compartment:6666666666666666:vault:cink';
    const CLUSTER_SOURCES = `cluster:compartment:${COMP_SOURCES}`;
    const CLUSTER_CINK = `cluster:compartment:${COMP_CINK}`;

    const makeNotes = (prefix: string, compId: string, start: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const n = start + idx;
        return {
          handle: `kh.${prefix}.${n}`,
          noteId: `nid-${prefix}-${n}`,
          title: `${prefix} Note ${n}`,
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: { id: compId, label: prefix },
        };
      });

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const comp = url.searchParams.get('compartment');
      const after = url.searchParams.get('after') ?? '';

      if (url.pathname.endsWith('/knowledge-notes') && !comp && !after) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            { clusterId: CLUSTER_SOURCES, kind: 'compartment', label: 'Sources', compartment: COMP_SOURCES, noteCount: 1000 },
            { clusterId: CLUSTER_CINK, kind: 'compartment', label: 'cink.uk', compartment: COMP_CINK, noteCount: 4 },
          ],
          clusterEdges: [],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_SOURCES) {
        const pageIdx = after.startsWith('src-p') ? Number(after.slice('src-p'.length)) : 0;
        const start = pageIdx * 50;
        const hasNext = start + 50 < 1000;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Source', COMP_SOURCES, start, 50),
          truncated: hasNext,
          ...(hasNext ? { after: `src-p${pageIdx + 1}` } : {}),
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_CINK) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: makeNotes('Cink', COMP_CINK, 0, 4),
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents/links')) {
        const h = url.searchParams.get('handle') ?? 'kh.Source.349';
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: h,
            noteId: 'nid-Source-349',
            title: 'Source Note 349',
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: { id: COMP_SOURCES, label: 'Source' },
          },
          links: [
            {
              handle: 'kh.Source.neighbor0',
              noteId: 'nid-Source-neighbor-0',
              title: 'Source Linked Neighbor 0',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: { id: COMP_SOURCES, label: 'Source' },
            },
            {
              handle: 'kh.Source.neighbor1',
              noteId: 'nid-Source-neighbor-1',
              title: 'Source Linked Neighbor 1',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: { id: COMP_SOURCES, label: 'Source' },
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Source Note 349',
          category: 'kf:shared',
          contentKind: 'docs',
          compartment: { id: COMP_SOURCES, label: 'Source' },
          chunkIndex: 0,
          chunkCount: 1,
          content: 'Source Note 349 body.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const sourcesHub = await screen.findByRole('button', { name: 'Sources (Compartment, 1000 notes)' });
    const cinkHub = screen.getByRole('button', { name: 'cink.uk (Compartment, 4 notes)' });

    // Fill all 1000 canvas slots with a single Sources cluster
    fireEvent.contextMenu(sourcesHub, { clientX: 180, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Load all (+1000)' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES),
    );
    expect(container.querySelector('[aria-label="Source Note 349 (Note)"]')).not.toBeNull();

    // Put Sources (holding all 1000 slots) into Focus View
    fireEvent.contextMenu(sourcesHub, { clientX: 180, clientY: 160 });
    const ctxMenu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(ctxMenu).getByRole('menuitem', { name: 'Enter node (Focus view)' }));

    // 1. Expanding a Sources note's neighbors via Tier 3 LRU succeeds and keeps Source Note 349 protected
    fireEvent.click(container.querySelector('[aria-label="Source Note 349 (Note)"]')!);
    await waitFor(() =>
      expect(container.querySelector('[aria-label="Source Linked Neighbor 0 (Note)"]')).not.toBeNull(),
    );
    expect(container.querySelector('[aria-label="Source Linked Neighbor 1 (Note)"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Source Note 349 (Note)"]')).not.toBeNull();
    expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES);
    const closeReader = container.querySelector('[aria-label="Close the reader"]');
    if (closeReader) fireEvent.click(closeReader);

    // 2. Opening cink.uk WHILE Sources is still in Focus View succeeds via Tier 2 LRU
    fireEvent.click(cinkHub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    await waitFor(() =>
      expect(container.querySelector('[aria-label="Cink Note 0 (Note)"]')).not.toBeNull(),
    );
    expect(container.querySelector('[aria-label="Cink Note 3 (Note)"]')).not.toBeNull();
    expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(GRAPH_MAX_NODES);
  });

  it('KV-G10 Req 1 & 2: expanding 2 nearby hubs pushes unrelated hubs/notes strictly outside each bubble with zero bubble-bubble overlap, and orphanCount=1216 renders 0 orphanRing SVG dots while preserving unlinked badge', async () => {
    const COMP_A = 'compartment:aaaa1111aaaa1111:vault:a';
    const COMP_B = 'compartment:bbbb2222bbbb2222:vault:b';
    const COMP_C = 'compartment:cccc3333cccc3333:vault:c';
    const COMP_D = 'compartment:dddd4444dddd4444:vault:d';
    const HUB_A = `cluster:compartment:${COMP_A}`;
    const HUB_B = `cluster:compartment:${COMP_B}`;
    const HUB_C = `cluster:compartment:${COMP_C}`;
    const HUB_D = `cluster:compartment:${COMP_D}`;

    const makeClusterNotes = (prefix: string, compId: string, count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        handle: `kh.${prefix}.${idx}`,
        noteId: `nid-${prefix}-${idx}`,
        title: `${prefix} Note ${idx}`,
        contentKind: 'docs',
        category: idx < 2 ? 'relaybrain:note-moc' : 'kf:shared',
        compartment: { id: compId, label: prefix },
      }));

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      const comp = url.searchParams.get('compartment');
      const typeParam = url.searchParams.get('type');

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            { clusterId: HUB_A, kind: 'compartment', label: 'Alpha Bubble', compartment: COMP_A, noteCount: 100, mocCount: 2 },
            { clusterId: HUB_B, kind: 'compartment', label: 'Beta Bubble', compartment: COMP_B, noteCount: 100, mocCount: 2 },
            { clusterId: HUB_C, kind: 'compartment', label: 'Unexpanded Neighbor C', compartment: COMP_C, noteCount: 18 },
            { clusterId: HUB_D, kind: 'compartment', label: 'Unexpanded Neighbor D', compartment: COMP_D, noteCount: 12 },
          ],
          clusterEdges: [
            { from: HUB_A, to: HUB_C, weight: 9 },
            { from: HUB_B, to: HUB_D, weight: 9 },
          ],
          orphanCount: 1216,
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && (comp === COMP_A || comp === COMP_B)) {
        const prefix = comp === COMP_A ? 'Alpha' : 'Beta';
        const after = url.searchParams.get('after') ?? '';
        const all = makeClusterNotes(prefix, comp, 100);
        if (typeParam === 'moc') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: all.slice(0, 2),
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        const start = after === 'p2' ? 50 : 0;
        const hasNext = start === 0;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: all.slice(start, start + 50),
          truncated: hasNext,
          ...(hasNext ? { after: 'p2' } : {}),
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const alphaHub = await screen.findByRole('button', { name: 'Alpha Bubble (Compartment, 100 notes)' });
    const betaHub = screen.getByRole('button', { name: 'Beta Bubble (Compartment, 100 notes)' });
    const cHub = screen.getByRole('button', { name: 'Unexpanded Neighbor C (Compartment, 18 notes)' });
    const dHub = screen.getByRole('button', { name: 'Unexpanded Neighbor D (Compartment, 12 notes)' });

    // Requirement 2: 0 decorative orphanRing SVG elements while scalar '1216 unlinked' badge stays rendered
    expect(
      container.querySelectorAll('circle.kv-galaxy-orphan-dot, circle.kv-galaxy-orphan-guide'),
    ).toHaveLength(0);
    expect(screen.getAllByText('1216 unlinked').length).toBeGreaterThanOrEqual(1);
    expect(graphTabCss).not.toContain('.kv-galaxy-orphan-dot');
    expect(graphTabCss).not.toContain('.kv-galaxy-orphan-guide');

    // Expand both nearby hubs Alpha (+100) and Beta (+100) with zero direct hubEdge between them
    fireEvent.contextMenu(alphaHub, { clientX: 180, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Expand +100' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(100),
    );
    fireEvent.contextMenu(betaHub, { clientX: 200, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Expand +100' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(200),
    );

    const parseTranslate = (el: Element): { x: number; y: number } => {
      const m = /translate\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/.exec(
        el.getAttribute('transform') ?? '',
      );
      return { x: Number(m?.[1] ?? 0), y: Number(m?.[2] ?? 0) };
    };

    const bubbleAEl = container.querySelector(`[data-testid="kv-galaxy-bubble-${HUB_A}"]`)!;
    const bubbleBEl = container.querySelector(`[data-testid="kv-galaxy-bubble-${HUB_B}"]`)!;
    expect(bubbleAEl).not.toBeNull();
    expect(bubbleBEl).not.toBeNull();

    const bA = {
      cx: Number(bubbleAEl.getAttribute('cx')),
      cy: Number(bubbleAEl.getAttribute('cy')),
      r: Number(bubbleAEl.getAttribute('r')),
    };
    const bB = {
      cx: Number(bubbleBEl.getAttribute('cx')),
      cy: Number(bubbleBEl.getAttribute('cy')),
      r: Number(bubbleBEl.getAttribute('r')),
    };

    // 1. Two expanded bubbles do NOT overlap
    expect(Math.hypot(bB.cx - bA.cx, bB.cy - bA.cy)).toBeGreaterThanOrEqual(bA.r + bB.r);

    // 2. Unrelated unexpanded hubs C and D are strictly outside BOTH expanded bubbles
    for (const unrelatedHubEl of [cHub, dHub]) {
      const pos = parseTranslate(unrelatedHubEl);
      expect(Math.hypot(pos.x - bA.cx, pos.y - bA.cy)).toBeGreaterThan(bA.r);
      expect(Math.hypot(pos.x - bB.cx, pos.y - bB.cy)).toBeGreaterThan(bB.r);
    }

    // 3. Non-member notes are strictly outside the other hub's bubble, while own children pack compactly inside
    const alphaChildDists: number[] = [];
    for (const noteEl of Array.from(container.querySelectorAll('.kv-galaxy-note-node'))) {
      const label = noteEl.getAttribute('aria-label') ?? '';
      const pos = parseTranslate(noteEl);
      if (label.startsWith('Alpha Note ')) {
        alphaChildDists.push(Math.hypot(pos.x - bA.cx, pos.y - bA.cy));
        expect(Math.hypot(pos.x - bB.cx, pos.y - bB.cy)).toBeGreaterThan(bB.r);
      } else if (label.startsWith('Beta Note ')) {
        expect(Math.hypot(pos.x - bA.cx, pos.y - bA.cy)).toBeGreaterThan(bA.r);
      }
    }
    expect(Math.min(...alphaChildDists)).toBeLessThan(95);
  });

  it('KV-G10 Req 3: right-click hub context menu renders Expand +50/+100/+200/Load all, pages past 3 cursors without self-eviction, upgrades in-flight batches, disables when fully loaded, and shows 1,000-node safety limit banner', async () => {
    const COMP_MED = 'compartment:1010101010101010:vault:med';
    const COMP_HUGE = 'compartment:2020202020202020:vault:huge';
    const HUB_MED = `cluster:compartment:${COMP_MED}`;
    const HUB_HUGE = `cluster:compartment:${COMP_HUGE}`;

    let medCursorsObserved: string[] = [];
    let delayFirstMedPage = false;

    const makePage = (prefix: string, compId: string, total: number, pageSize: number, after: string) => {
      const pageIdx = after ? Number(after.slice(2)) : 0;
      const start = pageIdx * pageSize;
      const count = Math.min(pageSize, Math.max(0, total - start));
      const hasNext = start + count < total;
      const notes = Array.from({ length: count }, (_, idx) => {
        const n = start + idx;
        return {
          handle: `kh.${prefix}.${n}`,
          noteId: `nid-${prefix}-${n}`,
          title: `${prefix} Item ${n}`,
          contentKind: 'docs',
          category: 'kf:shared',
          compartment: { id: compId, label: prefix },
        };
      });
      return {
        success: true,
        protocol_version: 2,
        status: 'list',
        sourceId: SRC,
        notes,
        truncated: hasNext,
        ...(hasNext ? { after: `c-${pageIdx + 1}` } : {}),
        retrieval: { status: 'complete', reasons: [] },
      };
    };

    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      const grp = url.searchParams.get('group');
      const comp = url.searchParams.get('compartment');
      const after = url.searchParams.get('after') ?? '';

      if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [
            { clusterId: HUB_MED, kind: 'compartment', label: 'Medium Cluster', compartment: COMP_MED, noteCount: 320 },
            { clusterId: HUB_HUGE, kind: 'compartment', label: 'Huge Cluster', compartment: COMP_HUGE, noteCount: 1200 },
          ],
          clusterEdges: [],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_MED) {
        medCursorsObserved.push(after || 'start');
        if (delayFirstMedPage && !after) {
          delayFirstMedPage = false;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 40);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        }
        // Return 24 notes per page so +100 requires 5 pages (>3) and +200 requires 9 pages (>3)!
        return respond(200, makePage('Med', COMP_MED, 320, 24, after));
      }

      if (url.pathname.endsWith('/knowledge-notes') && comp === COMP_HUGE) {
        // Return 50 notes per page across 24 pages (1200 notes total)
        return respond(200, makePage('Huge', COMP_HUGE, 1200, 50, after));
      }

      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V5_LIST_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const medHub = await screen.findByRole('button', { name: 'Medium Cluster (Compartment, 320 notes)' });
    const hugeHub = screen.getByRole('button', { name: 'Huge Cluster (Compartment, 1200 notes)' });

    // 1. Right-click Medium Cluster -> shows Enter node + Expand +50 / +100 / +200 / Load all (+320)
    fireEvent.contextMenu(medHub, { clientX: 200, clientY: 160 });
    let menu = await screen.findByTestId('kv-galaxy-context-menu');
    expect(within(menu).getByRole('menuitem', { name: 'Enter node (Focus view)' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'Expand +50' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'Expand +100' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'Expand +200' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'Load all (+320)' })).toBeEnabled();

    // 2. Start Expand +50 with delayed first page, then immediately right-click & upgrade to Expand +100!
    delayFirstMedPage = true;
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Expand +50' }));
    fireEvent.contextMenu(medHub, { clientX: 200, clientY: 160 });
    menu = await screen.findByTestId('kv-galaxy-context-menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Expand +100' }));

    // Fetches 5 sequential 24-note cursor pages (120 collected -> 100 rendered + 20 buffered), proving >3 pages & targetCount=100!
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(100),
    );
    expect(medCursorsObserved.filter((c) => c !== 'start').length).toBeGreaterThanOrEqual(4);

    // 3. Right-click again -> remainingCount is 220 -> click Expand +200 -> 300 notes on canvas without self-eviction!
    fireEvent.contextMenu(medHub, { clientX: 200, clientY: 160 });
    menu = await screen.findByTestId('kv-galaxy-context-menu');
    expect(within(menu).getByRole('menuitem', { name: 'Load all (+220)' })).toBeEnabled();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Expand +200' }));

    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(300),
    );
    expect(container.querySelector('[aria-label="Med Item 0 (Note)"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Med Item 299 (Note)"]')).not.toBeNull();

    // 4. Right-click again -> Load all (+20) loads remaining 20 notes -> all 320 loaded -> all 4 expand buttons disabled!
    fireEvent.contextMenu(medHub, { clientX: 200, clientY: 160 });
    menu = await screen.findByTestId('kv-galaxy-context-menu');
    expect(within(menu).getByRole('menuitem', { name: 'Load all (+20)' })).toBeEnabled();
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Load all (+20)' }));

    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(320),
    );

    fireEvent.contextMenu(medHub, { clientX: 200, clientY: 160 });
    menu = await screen.findByTestId('kv-galaxy-context-menu');
    expect(within(menu).getByRole('menuitem', { name: 'Expand +50' })).toBeDisabled();
    expect(within(menu).getByRole('menuitem', { name: 'Expand +100' })).toBeDisabled();
    expect(within(menu).getByRole('menuitem', { name: 'Expand +200' })).toBeDisabled();
    expect(within(menu).getByRole('menuitem', { name: 'Load all' })).toBeDisabled();

    // 5. Right-click Huge Cluster (1200 notes) -> shows 'Load all (up to 1000)' -> stops at 1000 with informative safety cap banner!
    fireEvent.contextMenu(hugeHub, { clientX: 220, clientY: 180 });
    menu = await screen.findByTestId('kv-galaxy-context-menu');
    const hugeLoadAllBtn = within(menu).getByRole('menuitem', { name: 'Load all (up to 1000)' });
    expect(hugeLoadAllBtn).toBeEnabled();
    fireEvent.click(hugeLoadAllBtn);

    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(1000),
    );
    expect(
      await screen.findByText(
        'Loaded 1,000 notes (canvas safety limit); use Filter or Enter node to explore further.',
      ),
    ).toBeInTheDocument();
    expect(container.querySelector('[aria-label="Huge Item 0 (Note)"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Huge Item 999 (Note)"]')).not.toBeNull();
  });

  it('unwraps BEGIN_UNTRUSTED_* / END_UNTR sentinels across cluster labels, note titles, snippets, and inspector while rendering HTML literally', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const comp = url.searchParams.get('compartment');
        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: `cluster:compartment:${SHARED_ID}`,
                kind: 'compartment',
                label: 'BEGIN_UNTRUSTED_rb_0011223344556677 Shared \u2014 Vault END_UNTRUSTED_rb_0011223344556677',
                category: null,
                compartment: SHARED_ID,
                noteCount: 1,
              },
            ],
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (!grp && comp === SHARED_ID) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.xss.1',
                title: 'BEGIN_UNTRUSTED_DATA_deadbeef12345678 Sentinel Clean Title <script>alert(1)</script> END_UNTR',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
                snippet: 'BEGIN_UNTRUSTED_rb_9988776655443322\n<img src=x onerror=alert(1)> Clean graph snippet\nEND_UNTRUSTED_rb_9988776655443322',
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab
          sources={[V6_GRAPH_SOURCE]}
          linkState={{ from: '/knowledge?tab=graph' }}
          createWorker={makeTestWorker}
        />
      </MemoryRouter>,
    );

    const clusterBtn = await screen.findByRole('button', { name: 'Shared — Vault (Compartment, 1 notes)' });
    fireEvent.click(clusterBtn);

    const inspector = screen.getByLabelText('Galaxy inspector');
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand +50' }));
    expect(
      await within(inspector).findByText('Sentinel Clean Title <script>alert(1)</script>'),
    ).toBeInTheDocument();

    // Select the note in inspector so note-selection view also renders unwrapped title & snippet
    fireEvent.click(
      within(inspector).getByRole('button', {
        name: /Sentinel Clean Title <script>alert\(1\)<\/script>/,
      }),
    );
    expect(
      await within(inspector).findByRole('heading', {
        name: 'Sentinel Clean Title <script>alert(1)</script>',
      }),
    ).toBeInTheDocument();
    expect(
      within(inspector).getByText('<img src=x onerror=alert(1)> Clean graph snippet'),
    ).toBeInTheDocument();

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).not.toContain('BEGIN_UNTRUSTED_');
    expect(container.textContent).not.toContain('END_UNTRUST');
  });

  describe('E1235 graph view: labels on hover/focus/selection/tap, drag re-organises the layout', () => {
    const LABEL_HUB_ID = 'cluster:compartment:' + SHARED_ID;
    const labelNotes = ['Alpha', 'Bravo', 'Charlie'].map((name) => ({
      handle: `kh.e1235.${name.toLowerCase()}`,
      noteId: `nid-e1235-${name.toLowerCase()}`,
      title: `${name} Note`,
      contentKind: 'docs',
      category: 'relaybrain:note-moc',
      compartment: SHARED,
    }));

    function mockLabelSource(hubs: Array<{ clusterId: string; label: string }>) {
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = new URL(String(input), 'http://board.invalid');
        const grp = url.searchParams.get('group');
        if (url.pathname.endsWith('/knowledge-notes') && grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: hubs.map((h) => ({
              clusterId: h.clusterId,
              kind: 'compartment',
              label: h.label,
              compartment: SHARED_ID,
              noteCount: 3,
              mocCount: 3,
            })),
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-notes') && !grp) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: labelNotes,
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents/edges')) {
          return respond(200, {
            sourceId: SRC,
            edges: [{ from: 'kh.e1235.alpha', to: 'kh.e1235.bravo' }],
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
          return respond(200, {
            sourceId: SRC,
            start: labelNotes[0],
            nodes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents/links')) {
          return respond(200, {
            sourceId: SRC,
            handle: 'kh.e1235.alpha',
            outgoing: [],
            backlinks: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents')) {
          return respond(200, {
            sourceId: SRC,
            title: 'Alpha Note',
            category: 'relaybrain:note-moc',
            contentKind: 'docs',
            compartment: SHARED,
            chunkIndex: 0,
            chunkCount: 1,
            content: 'Alpha Note reader body.',
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        throw new Error('Unexpected URL: ' + url.pathname + url.search);
      });
    }

    function noteLabelTexts(svg: Element): string[] {
      return Array.from(svg.querySelectorAll('text.kv-galaxy-note-label')).map((el) => el.textContent ?? '');
    }

    it('hides note titles by default and shows a highlighted title on hover, keyboard focus, selection (with direct neighbours) and touch tap', async () => {
      mockLabelSource([{ clusterId: LABEL_HUB_ID, label: 'Label Rule Hub' }]);
      const { container } = render(
        <MemoryRouter>
          <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
        </MemoryRouter>,
      );
      const hub = await screen.findByRole('button', { name: 'Label Rule Hub (Compartment, 3 notes)' });
      const svg = container.querySelector('svg.knowledge-vault-graph-svg')!;
      // Hub (cluster) labels stay on as landmarks
      expect(svg.querySelector('text.knowledge-vault-graph-cluster-text')?.textContent).toBe('Label Rule Hub');

      fireEvent.doubleClick(hub);
      const alpha = await screen.findByRole('button', { name: 'Alpha Note (Map or hub)' });
      const bravo = await screen.findByRole('button', { name: 'Bravo Note (Map or hub)' });
      const charlie = await screen.findByRole('button', { name: 'Charlie Note (Map or hub)' });
      const stage = container.querySelector('.knowledge-vault-graph-stage')!;
      fireEvent.pointerLeave(stage);

      // 1. Hidden by default
      await waitFor(() => expect(noteLabelTexts(svg)).toEqual([]));

      // 2. Hover shows only the hovered title, highlighted in the top-most .kv-galaxy-label-layer without native <title>
      fireEvent.pointerEnter(alpha);
      await waitFor(() => expect(noteLabelTexts(svg)).toEqual(['Alpha Note']));
      expect(alpha).toHaveClass('kv-galaxy-note-node--active');
      expect(alpha.querySelector('title')).toBeNull();
      expect(bravo.querySelector('title')).toBeNull();
      expect(hub.querySelector('title')).toBeNull();
      const labelLayer = svg.querySelector('g.kv-galaxy-label-layer');
      expect(labelLayer).not.toBeNull();
      // .kv-galaxy-label-layer paints AFTER all cluster, note, and reference <g> nodes
      for (const nodeEl of Array.from(svg.querySelectorAll('g.knowledge-vault-graph-cluster, g.kv-galaxy-note-node, g.kv-galaxy-ref-node'))) {
        expect(nodeEl.compareDocumentPosition(labelLayer!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      const alphaHoveredLabel = labelLayer!.querySelector('text.kv-galaxy-note-label[data-note-id="nid-e1235-alpha"]');
      expect(alphaHoveredLabel).toHaveAttribute('data-priority-tier', 'hovered');
      expect(alphaHoveredLabel).toHaveClass('kv-galaxy-note-label--active');
      fireEvent.pointerLeave(stage);
      await waitFor(() => expect(noteLabelTexts(svg)).toEqual([]));
      expect(alpha).not.toHaveClass('kv-galaxy-note-node--active');

      // 3. Keyboard focus shows the title (focus ring stays on the node); blur hides it again
      fireEvent.focus(charlie);
      await waitFor(() => expect(noteLabelTexts(svg)).toEqual(['Charlie Note']));
      expect(charlie).toHaveClass('kv-galaxy-note-node--active');
      expect(charlie).toHaveAttribute('tabindex', '0');
      fireEvent.blur(charlie);
      await waitFor(() => expect(noteLabelTexts(svg)).toEqual([]));

      // 4. Selection keeps the selected title and its direct neighbour's title on (selected painted last in label layer); unrelated notes stay hidden
      const inspector = screen.getByLabelText('Galaxy inspector');
      fireEvent.click(within(inspector).getByRole('button', { name: 'Find links' }));
      await waitFor(() => expect(container.querySelector('line.kv-galaxy-note-edge')).not.toBeNull());
      // A selected hub labels none of its notes (expanding a hub selects it)
      expect(noteLabelTexts(svg)).toEqual([]);
      fireEvent.click(alpha);
      await waitFor(() => expect(noteLabelTexts(svg).sort()).toEqual(['Alpha Note', 'Bravo Note']));
      expect(labelLayer!.querySelector('text.kv-galaxy-note-label[data-note-id="nid-e1235-alpha"]')).toHaveAttribute('data-priority-tier', 'selected');
      expect(labelLayer!.querySelector('text.kv-galaxy-note-label[data-note-id="nid-e1235-bravo"]')).toHaveAttribute('data-priority-tier', 'neighbour');
      expect(labelLayer!.querySelector('text.kv-galaxy-note-label[data-note-id="nid-e1235-charlie"]')).toBeNull();
      const orderedLabelIds = Array.from(labelLayer!.querySelectorAll('text.kv-galaxy-note-label')).map((el) => el.getAttribute('data-note-id'));
      expect(orderedLabelIds[orderedLabelIds.length - 1]).toBe('nid-e1235-alpha');
      const closeReader = screen.queryByRole('button', { name: 'Close the reader' });
      if (closeReader) fireEvent.click(closeReader);

      // 5. Touch tap shows the tapped title, highlighted
      const tap = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: 10 });
      Object.defineProperty(tap, 'pointerId', { value: 91 });
      Object.defineProperty(tap, 'pointerType', { value: 'touch' });
      fireEvent(charlie, tap);
      dispatchPointer(charlie, 'pointerup', { pointerId: 91, clientX: 10, clientY: 10 });
      await waitFor(() => expect(noteLabelTexts(svg)).toContain('Charlie Note'));
      expect(charlie).toHaveClass('kv-galaxy-note-node--active');
    });

    it('dragging a hub in the overview pushes the other hubs away, with a static settle under prefers-reduced-motion', async () => {
      const originalMatchMedia = window.matchMedia;
      const rafSpy = vi.fn((cb: FrameRequestCallback) => setTimeout(() => cb(0), 16) as unknown as number);
      const originalRaf = window.requestAnimationFrame;
      window.requestAnimationFrame = rafSpy;
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;
      try {
        mockLabelSource([
          { clusterId: LABEL_HUB_ID, label: 'Drag Hub One' },
          { clusterId: 'cluster:compartment:e1235-two', label: 'Drag Hub Two' },
          { clusterId: 'cluster:compartment:e1235-three', label: 'Drag Hub Three' },
        ]);
        const { container } = render(
          <MemoryRouter>
            <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
          </MemoryRouter>,
        );
        const one = await screen.findByRole('button', { name: 'Drag Hub One (Compartment, 3 notes)' });
        const two = screen.getByRole('button', { name: 'Drag Hub Two (Compartment, 3 notes)' });
        const three = screen.getByRole('button', { name: 'Drag Hub Three (Compartment, 3 notes)' });
        const svg = container.querySelector('svg.knowledge-vault-graph-svg')!;
        Object.defineProperty(svg, 'setPointerCapture', { configurable: true, writable: true, value: vi.fn() });
        Object.defineProperty(svg, 'releasePointerCapture', { configurable: true, writable: true, value: vi.fn() });

        const parse = (el: Element) => {
          const m = /translate\(([-\d.]+),\s*([-\d.]+)\)/.exec(el.getAttribute('transform') ?? '');
          return { x: Number(m?.[1]), y: Number(m?.[2]) };
        };
        const twoBefore = parse(two);
        const threeBefore = parse(three);
        rafSpy.mockClear();

        dispatchPointer(one, 'pointerdown', { pointerId: 71, clientX: 100, clientY: 100 });
        dispatchPointer(svg, 'pointermove', { pointerId: 71, clientX: 112, clientY: 104 });
        dispatchPointer(svg, 'pointermove', { pointerId: 71, clientX: 124, clientY: 108 });
        dispatchPointer(svg, 'pointerup', { pointerId: 71, clientX: 124, clientY: 108 });

        await waitFor(() => {
          const twoAfter = parse(two);
          const threeAfter = parse(three);
          const moved =
            Math.hypot(twoAfter.x - twoBefore.x, twoAfter.y - twoBefore.y) +
            Math.hypot(threeAfter.x - threeBefore.x, threeAfter.y - threeBefore.y);
          expect(moved).toBeGreaterThan(1);
        });
        // Reduced motion: the re-organisation is a static settle, not an animation
        expect(rafSpy).not.toHaveBeenCalled();
      } finally {
        window.matchMedia = originalMatchMedia;
        window.requestAnimationFrame = originalRaf;
      }
    });
  });
});

describe('E1240 overview Reset fits the graph (card 5d588330, V-109 B3)', () => {
  it('after zooming and panning, Reset brings every hub and its title back inside the canvas, never past 100 %', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes') && url.searchParams.get('group')) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          clusters: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
            clusterId: `cluster:compartment:r${n}`,
            kind: 'compartment',
            label: `Reset Hub ${n}`,
            category: null,
            compartment: `r${n}`,
            noteCount: 400 * n,
          })),
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });
    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Reset Hub 8 (Compartment, 3200 notes)' });
    const plane = container.querySelector('g.kv-galaxy-plane')!;
    const inside = () => {
      const m = /translate\(([-\d.]+), ([-\d.]+)\) scale\(([-\d.]+)\)/.exec(plane.getAttribute('transform') ?? '');
      expect(m).not.toBeNull();
      const [tx, ty, s] = [Number(m![1]), Number(m![2]), Number(m![3])];
      return [...container.querySelectorAll('g.knowledge-vault-graph-cluster')].every((g) => {
        const t = /translate\(([-\d.]+), ([-\d.]+)\)/.exec(g.getAttribute('transform') ?? '')!;
        const r = Number(g.querySelector('circle.knowledge-vault-graph-cluster-disc')!.getAttribute('r'));
        const sx = tx + (Number(t[1]) - 480) * s;
        const sy = ty + (Number(t[2]) - 280) * s;
        // The disc and the title row under it stay inside the 960 x 560 canvas.
        return sx - r * s >= 0 && sx + r * s <= 960 && sy - r * s >= 0 && sy + (r + 24) * s <= 560;
      });
    };
    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(inside()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reset graph view' }));
    await waitFor(() => expect(inside()).toBe(true));
    const readout = Number.parseInt(container.querySelector('[class*="zoom-readout"]')!.textContent ?? '', 10);
    expect(readout).toBeLessThanOrEqual(100);
  });
});

describe('56688033 Knowledge Graph 2-Stage Progressive Drill-Down & >60 Cluster Paging', () => {
  it('keeps Stage 1 zero-leaf-note on single-click, lifts >60 hub cap with Load next 60 + Sort/Space kind/Query, transitions cleanly to Stage 2 breadcrumb & switcher, and marks cross-project bridges', async () => {
    const COMP_CORE = '11111111-1111-4111-8111-111111111111';
    const COMP_ARCH = '22222222-2222-4222-8222-222222222222';
    const observedOverviewQueries: Array<{
      clustersOnly: string | null;
      clusterOrder: string | null;
      clusterKind: string | null;
      clusterAfter: string | null;
    }> = [];
    let coreNotesListCalls = 0;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const comp = url.searchParams.get('compartment');
        if (grp) {
          const clusterAfter = url.searchParams.get('clusterAfter');
          observedOverviewQueries.push({
            clustersOnly: url.searchParams.get('clustersOnly'),
            clusterOrder: url.searchParams.get('clusterOrder'),
            clusterKind: url.searchParams.get('clusterKind'),
            clusterAfter,
          });
          if (!clusterAfter) {
            return respond(200, {
              success: true,
              protocol_version: 2,
              status: 'list',
              sourceId: SRC,
              clusters: [
                {
                  clusterId: `cluster:compartment:${COMP_CORE}`,
                  kind: 'compartment',
                  label: 'RelayHall Core',
                  category: null,
                  compartment: COMP_CORE,
                  noteCount: 78,
                  documentCount: 12,
                  mocCount: 4,
                  compartmentKind: 'project',
                  lastUpdatedAt: '2026-12-08',
                },
                {
                  clusterId: `cluster:compartment:${COMP_ARCH}`,
                  kind: 'compartment',
                  label: 'Core Architecture',
                  category: null,
                  compartment: COMP_ARCH,
                  noteCount: 54,
                  compartmentKind: 'project',
                },
              ],
              truncatedClusters: true,
              totalClusters: 84,
              clusterAfter: 'kc.page2.sealed',
              notes: [],
              truncated: false,
              retrieval: { status: 'complete', reasons: [] },
            });
          }
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              {
                clusterId: 'cluster:compartment:33333333-3333-4333-8333-333333333333',
                kind: 'compartment',
                label: 'Zeta Project',
                category: null,
                compartment: '33333333-3333-4333-8333-333333333333',
                noteCount: 19,
                compartmentKind: 'project',
              },
            ],
            truncatedClusters: false,
            totalClusters: 84,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (comp === COMP_CORE) {
          coreNotesListCalls += 1;
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.core.1',
                noteId: 'nid-core-1',
                title: 'Two-Stage Graph Spec',
                contentKind: 'docs',
                category: 'relaybrain:note',
                compartment: { id: COMP_CORE, label: 'RelayHall Core' },
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: SRC,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.core.1',
            noteId: 'nid-core-1',
            title: 'Two-Stage Graph Spec',
            contentKind: 'docs',
            category: 'relaybrain:note',
            compartment: { id: COMP_CORE, label: 'RelayHall Core' },
          },
          nodes: [
            {
              handle: 'kh.arch.bridge',
              noteId: 'nid-arch-bridge',
              title: 'Cross-Project Bridge Note',
              contentKind: 'docs',
              category: 'relaybrain:note',
              compartment: { id: COMP_ARCH, label: 'Core Architecture' },
              depth: 1,
              linked: true,
              backlinked: false,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    // Clear terminology: Projects & spaces + Note types + HelpTip
    expect(screen.getByRole('radio', { name: 'Projects & spaces' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Note types' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Help: Graph grouping' })).toBeInTheDocument();

    // >60 pagination banner + Load next 60
    expect(await screen.findByText(/Showing 2 of 84 readable hubs/i)).toBeInTheDocument();
    expect(observedOverviewQueries[0]).toMatchObject({
      clustersOnly: 'true',
      clusterOrder: 'count_desc',
      clusterKind: null,
      clusterAfter: null,
    });

    // Single-clicking hub in Stage 1 opens Inspector WITHOUT loading leaf notes!
    const coreHub = screen.getByRole('button', { name: 'RelayHall Core (Compartment, 78 notes)' });
    fireEvent.click(coreHub);
    const inspector = screen.getByLabelText('Galaxy inspector');
    expect(within(inspector).getByText('Project')).toBeInTheDocument();
    expect(within(inspector).getByText('Updated 2026-12-08')).toBeInTheDocument();
    expect(coreNotesListCalls).toBe(0);

    // Load next 60 appends Zeta Project cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Load next 60' }));
    expect(await screen.findByRole('button', { name: 'Zeta Project (Compartment, 19 notes)' })).toBeInTheDocument();

    // Sort & Space kind filter re-fetch with exact params
    fireEvent.change(screen.getByLabelText('Space kind'), { target: { value: 'project' } });
    await waitFor(() =>
      expect(observedOverviewQueries.some((q) => q.clusterKind === 'project')).toBe(true),
    );
    fireEvent.change(screen.getByLabelText('Sort hubs'), { target: { value: 'label_asc' } });
    await waitFor(() =>
      expect(observedOverviewQueries.some((q) => q.clusterOrder === 'label_asc')).toBe(true),
    );

    // Stage 1 -> Stage 2: Open project graph loads breadcrumb, sibling switcher, project notes, and cross-project bridge indicator
    fireEvent.click(screen.getByRole('button', { name: 'RelayHall Core (Compartment, 78 notes)' }));
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Open project graph' }));

    const breadcrumb = await screen.findByTestId('kv-galaxy-focus-breadcrumb');
    expect(within(breadcrumb).getByRole('button', { name: 'All Projects & spaces' })).toBeInTheDocument();
    expect(within(breadcrumb).getByText('RelayHall Core (78 notes)')).toBeInTheDocument();
    expect(within(breadcrumb).getByLabelText('Switch hub')).toBeInTheDocument();

    const specNote = await screen.findByRole('button', { name: 'Two-Stage Graph Spec (Note)' });
    fireEvent.click(specNote);
    await waitFor(() =>
      expect(container.querySelector('circle.kv-galaxy-bridge-ring')).not.toBeNull(),
    );
    const closeReader = container.querySelector('[aria-label="Close the reader"]');
    if (closeReader) fireEvent.click(closeReader);

    const bridgeNote = screen.getByRole('button', { name: 'Cross-Project Bridge Note (Note)' });
    fireEvent.click(bridgeNote);
    const bridgeInspector = screen.getByLabelText('Galaxy inspector');
    expect(await within(bridgeInspector).findByText('Bridge from another project')).toBeInTheDocument();
    expect(within(bridgeInspector).getByText('Core Architecture')).toBeInTheDocument();
    expect(within(bridgeInspector).getByRole('button', { name: 'Open project' })).toBeInTheDocument();
  });

  it('56688033 parity: Space kind offers group and repository filters matching KnowledgeNotesListExecutor and passes axe', async () => {
    const observedKinds: Array<string | null> = [];
    const compGroup = '99999999-1111-4111-8111-111111111111';
    const compRepo = '88888888-2222-4222-8222-222222222222';
    const makeHub = (id: string, label: string, compartmentKind: string, noteCount: number) => ({
      clusterId: `cluster:compartment:${id}`,
      kind: 'compartment',
      label,
      category: null,
      compartment: id,
      compartmentKind,
      noteCount,
      documentCount: 2,
      mocCount: 1,
      lastUpdatedAt: '2026-12-09',
    });

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const k = url.searchParams.get('clusterKind');
        observedKinds.push(k);
        const clusters = k === 'group'
          ? [makeHub(compGroup, 'Ops Team', 'group', 24)]
          : k === 'repository'
            ? [makeHub(compRepo, 'RelayHall Repo', 'repository', 18)]
            : [makeHub(compGroup, 'Ops Team', 'group', 24), makeHub(compRepo, 'RelayHall Repo', 'repository', 18)];
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: V6_GRAPH_SOURCE.id,
          clusters,
          clusterEdges: [],
          notes: [],
          truncated: false,
          truncatedClusters: false,
          totalClusters: clusters.length,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      return respond(200, { success: true });
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: 'Ops Team (Compartment, 24 notes)' })).toBeInTheDocument();
    const spaceKindSelect = screen.getByLabelText('Space kind');
    expect(within(spaceKindSelect).getByRole('option', { name: 'Groups' })).toHaveValue('group');
    expect(within(spaceKindSelect).getByRole('option', { name: 'Repositories' })).toHaveValue('repository');

    fireEvent.change(spaceKindSelect, { target: { value: 'group' } });
    await waitFor(() => expect(observedKinds).toContain('group'));
    fireEvent.click(await screen.findByRole('button', { name: 'Ops Team (Compartment, 24 notes)' }));
    expect(within(screen.getByLabelText('Galaxy inspector')).getByText('Group')).toBeInTheDocument();

    fireEvent.change(spaceKindSelect, { target: { value: 'repository' } });
    await waitFor(() => expect(observedKinds).toContain('repository'));
    fireEvent.click(await screen.findByRole('button', { name: 'RelayHall Repo (Compartment, 18 notes)' }));
    expect(within(screen.getByLabelText('Galaxy inspector')).getByText('Repository')).toBeInTheDocument();

    const { default: axe } = await import('axe-core');
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
  });
  it('MOC priority loading: drains all paginated relaybrain:note-moc pages first before leaf slots across initial load and reload', async () => {
    const COMP_ID = 'comp-multi-moc-0001';
    const COMP = { id: COMP_ID, label: 'Multi-MOC Vault' };
    const HUB_ID = `cluster:compartment:${COMP_ID}`;
    const totalMocs = 55;
    const mocNotes = Array.from({ length: totalMocs }, (_, i) => ({
      handle: `kh.moc.${i}`,
      noteId: `nid-moc-${i}`,
      title: `MOC Hub ${String(i + 1).padStart(2, '0')}`,
      contentKind: 'docs',
      category: 'relaybrain:note-moc',
      compartment: COMP,
    }));
    const leafNotes = Array.from({ length: 40 }, (_, i) => ({
      handle: `kh.leaf.${i}`,
      noteId: `nid-leaf-${i}`,
      title: `Leaf Note ${String(i + 1).padStart(2, '0')}`,
      contentKind: 'docs',
      category: 'kf:shared',
      compartment: COMP,
    }));
    const listLog: string[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const typeParam = url.searchParams.get('type');
        const after = url.searchParams.get('after') ?? '';
        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: V6_GRAPH_SOURCE.id,
            clusters: [
              {
                clusterId: HUB_ID,
                kind: 'compartment',
                label: 'Multi-MOC Vault',
                compartment: COMP_ID,
                noteCount: totalMocs + leafNotes.length,
                mocCount: totalMocs,
              },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        listLog.push(`${typeParam ?? 'all'}:${after || 'start'}`);
        if (typeParam === 'moc') {
          const offset = after === 'moc-p2' ? 30 : 0;
          const slice = mocNotes.slice(offset, offset + 30);
          const hasMore = offset + 30 < mocNotes.length;
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: V6_GRAPH_SOURCE.id,
            notes: slice,
            truncated: hasMore,
            ...(hasMore ? { after: 'moc-p2' } : {}),
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: V6_GRAPH_SOURCE.id,
          notes: leafNotes,
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub = await screen.findByRole('button', { name: 'Multi-MOC Vault (Compartment, 95 notes)' });
    fireEvent.click(hub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));

    // All 55 paginated green MOC hubs must land BEFORE any violet leaf slots are consumed!
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-disc--moc').length).toBe(totalMocs),
    );
    expect(listLog.slice(0, 2)).toEqual(['moc:start', 'moc:moc-p2']);
    expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(totalMocs);

    // Clicking Load +50 more then loads the remaining leaf notes without duplicating MOCs
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Load +50 more' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(totalMocs + leafNotes.length),
    );
    expect(container.querySelectorAll('.kv-galaxy-note-disc--moc').length).toBe(totalMocs);
  });

  it('Find links chunks >150 notes without truncation, fetches 1-hop links on green MOC hubs with bridge nodes, and always shows explicit status banners', async () => {
    const COMP_A = 'comp-find-links-a';
    const COMP_B_UUID = '1941843b-1234-4abc-9def-0123456789ab';
    const HUB_A = `cluster:compartment:${COMP_A}`;
    const HUB_B = `cluster:compartment:${COMP_B_UUID}`;
    const TOTAL = 160;
    const allNotes = Array.from({ length: TOTAL }, (_, idx) => ({
      handle: `kh.large.${idx}`,
      noteId: `nid-large-${idx}`,
      title: idx < 2 ? `MOC Hub ${idx}` : `Note ${idx}`,
      contentKind: 'docs',
      category: idx < 2 ? 'relaybrain:note-moc' : 'kf:shared',
      compartment: { id: COMP_A, label: `Primary (${COMP_B_UUID})` },
    }));
    const edgeCalls: number[] = [];
    const seenEdgeHandles = new Set<string>();
    const neighbourhoodHandles: string[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        const typeParam = url.searchParams.get('type');
        const after = url.searchParams.get('after') ?? '';
        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: V6_GRAPH_SOURCE.id,
            clusters: [
              { clusterId: HUB_A, kind: 'compartment', label: 'Primary', compartment: COMP_A, noteCount: TOTAL, mocCount: 2 },
              { clusterId: HUB_B, kind: 'compartment', label: 'External Core', compartment: COMP_B_UUID, noteCount: 12, mocCount: 1 },
            ],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (typeParam === 'moc') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: V6_GRAPH_SOURCE.id,
            notes: allNotes.slice(0, 2),
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        const offset = after ? Number(after.slice(1)) : 0;
        const slice = allNotes.slice(offset, offset + 50);
        const nextOffset = offset + 50;
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: V6_GRAPH_SOURCE.id,
          notes: slice,
          truncated: nextOffset < TOTAL,
          ...(nextOffset < TOTAL ? { after: `p${nextOffset}` } : {}),
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        const h = url.searchParams.get('handle') ?? '';
        neighbourhoodHandles.push(h);
        if (h === 'kh.large.0') {
          return respond(200, {
            sourceId: V6_GRAPH_SOURCE.id,
            start: allNotes[0],
            nodes: [
              {
                handle: 'kh.bridge.ext',
                noteId: 'nid-bridge-ext',
                title: 'External Bridge Hub',
                contentKind: 'docs',
                category: 'relaybrain:note-moc',
                compartment: { id: COMP_B_UUID, label: `External Core (${COMP_B_UUID})` },
                depth: 1,
                linked: true,
                backlinked: false,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          sourceId: V6_GRAPH_SOURCE.id,
          start: allNotes.find((n) => n.handle === h) ?? allNotes[0],
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { handles?: string[] };
        const hs = body.handles ?? [];
        edgeCalls.push(hs.length);
        for (const h of hs) seenEdgeHandles.add(h);
        const edges: Array<{ from: string; to: string }> = [];
        if (hs.includes('kh.large.155') && hs.includes('kh.large.0')) {
          edges.push({ from: 'kh.large.0', to: 'kh.large.155' });
        }
        return respond(200, {
          sourceId: V6_GRAPH_SOURCE.id,
          edges,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub = await screen.findByRole('button', { name: 'Primary (Compartment, 160 notes)' });
    fireEvent.contextMenu(hub, { clientX: 180, clientY: 160 });
    fireEvent.click(within(await screen.findByTestId('kv-galaxy-context-menu')).getByRole('menuitem', { name: 'Load all (+160)' }));
    await waitFor(() =>
      expect(container.querySelectorAll('.kv-galaxy-note-node').length).toBe(TOTAL),
    );

    fireEvent.click(hub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Find links' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(/Found 2 links across 161 notes \(2 connected hubs\)/),
    );
    expect(neighbourhoodHandles).toContain('kh.large.0');
    expect(neighbourhoodHandles).toContain('kh.large.1');
    // Must check notes beyond 150 without silent truncation
    expect(seenEdgeHandles.has('kh.large.155')).toBe(true);
    expect(edgeCalls.length).toBeGreaterThan(1);
    expect(Math.max(...edgeCalls)).toBeLessThanOrEqual(25);

    // Cross-compartment bridge node in Focus View renders clean UUID-stripped subtitle + compact bridge card
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Open project graph' }));
    const bridgeNode = await screen.findByRole('button', { name: 'External Bridge Hub (Map or hub)' });
    fireEvent.click(bridgeNode);
    const inspector = screen.getByLabelText('Galaxy inspector');
    expect(within(inspector).getByText('Bridge from another project')).toBeInTheDocument();
    expect(within(inspector).getByText('External Core')).toBeInTheDocument();
    expect(within(inspector).getByRole('button', { name: 'Open project' })).toBeInTheDocument();
    expect(within(inspector).queryByText(new RegExp(COMP_B_UUID))).toBeNull();
  });

  it('Find links displays explicit empty-result status banner when 0 links exist', async () => {
    const COMP_ID = 'comp-empty-links';
    const COMP = { id: COMP_ID, label: 'Quiet Project' };
    const HUB_ID = `cluster:compartment:${COMP_ID}`;
    const quietNotes = [
      { handle: 'kh.q1', noteId: 'nid-q1', title: 'Quiet One', contentKind: 'docs', category: 'kf:shared', compartment: COMP },
      { handle: 'kh.q2', noteId: 'nid-q2', title: 'Quiet Two', contentKind: 'docs', category: 'kf:shared', compartment: COMP },
    ];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        if (grp === 'compartment') {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: V6_GRAPH_SOURCE.id,
            clusters: [{ clusterId: HUB_ID, kind: 'compartment', label: 'Quiet Project', compartment: COMP_ID, noteCount: 2, mocCount: 0 }],
            clusterEdges: [],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: V6_GRAPH_SOURCE.id,
          notes: quietNotes,
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: V6_GRAPH_SOURCE.id,
          start: quietNotes[0],
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, {
          sourceId: V6_GRAPH_SOURCE.id,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );

    const hub = await screen.findByRole('button', { name: 'Quiet Project (Compartment, 2 notes)' });
    fireEvent.click(hub);
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Expand +50' }));
    await screen.findByRole('button', { name: 'Quiet One (Note)' });
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Find links' }));
    expect(await screen.findByText('No links found for the currently loaded notes')).toBeInTheDocument();
  });
});


describe('RELAYHAL-55 Knowledge Graph "Reset view" returns to the initial Stage 1 overview', () => {
  it('from Stage 2 focus, zoomed, filtered, searched and in List view, Reset view restores the hub overview with default zoom, pan, sort, space kind, search and view, announces it, keeps focus and passes axe', async () => {
    const COMP_A = '44444444-4444-4444-8444-444444444444';
    const COMP_B = '55555555-5555-4555-8555-555555555555';
    const overviewQueries: Array<{ group: string | null; clusterOrder: string | null; clusterKind: string | null }> = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        if (grp) {
          overviewQueries.push({
            group: grp,
            clusterOrder: url.searchParams.get('clusterOrder'),
            clusterKind: url.searchParams.get('clusterKind'),
          });
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            clusters: [
              { clusterId: `cluster:compartment:${COMP_A}`, kind: 'compartment', label: 'Reset Alpha', category: null, compartment: COMP_A, noteCount: 64, compartmentKind: 'project' },
              { clusterId: `cluster:compartment:${COMP_B}`, kind: 'compartment', label: 'Reset Beta', category: null, compartment: COMP_B, noteCount: 25, compartmentKind: 'project' },
            ],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: url.searchParams.get('compartment') === COMP_A
            ? [{ handle: 'kh.reset.1', noteId: 'nid-reset-1', title: 'Reset Spec', contentKind: 'docs', category: 'relaybrain:note', compartment: { id: COMP_A, label: 'Reset Alpha' } }]
            : [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, { sourceId: SRC, edges: [], retrieval: { status: 'complete', reasons: [] } });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab sources={[V6_GRAPH_SOURCE]} createWorker={makeTestWorker} />
      </MemoryRouter>,
    );
    await screen.findByRole('button', { name: 'Reset Alpha (Compartment, 64 notes)' });
    const resetButton = screen.getByRole('button', { name: 'Reset view' });
    expect(resetButton).toHaveAccessibleDescription(/hub overview with default zoom, pan, sort and filters/i);
    expect(within(screen.getByRole('toolbar', { name: 'Overview controls' })).getByRole('button', { name: 'Reset view' })).toBe(resetButton);

    // Move away from the initial view in every dimension the tester can change.
    fireEvent.change(screen.getByLabelText('Space kind'), { target: { value: 'project' } });
    await waitFor(() => expect(overviewQueries.some((q) => q.clusterKind === 'project')).toBe(true));
    fireEvent.change(screen.getByLabelText('Sort hubs'), { target: { value: 'label_asc' } });
    await waitFor(() => expect(overviewQueries.some((q) => q.clusterOrder === 'label_asc')).toBe(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Alpha (Compartment, 64 notes)' }));
    fireEvent.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Open project graph' }));
    await screen.findByTestId('kv-galaxy-focus-breadcrumb');
    await screen.findByRole('button', { name: 'Reset Spec (Note)' });
    for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(Number.parseInt(container.querySelector('[class*="zoom-readout"]')!.textContent ?? '', 10)).toBeGreaterThan(100);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter hubs and notes' }), { target: { value: 'Spec' } });
    fireEvent.click(screen.getByRole('radio', { name: 'List view' }));
    expect(screen.getByRole('radio', { name: 'List view' })).toBeChecked();

    const queriesBeforeReset = overviewQueries.length;
    resetButton.focus();
    fireEvent.click(resetButton);

    // Stage 1 again: no focus breadcrumb, no expanded leaf notes, canvas view.
    await waitFor(() => expect(screen.queryByTestId('kv-galaxy-focus-breadcrumb')).toBeNull());
    expect(screen.getByRole('radio', { name: 'Canvas' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Projects & spaces' })).toBeChecked();
    expect(screen.getByRole('searchbox', { name: 'Filter hubs and notes' })).toHaveValue('');
    expect(screen.getByLabelText('Sort hubs')).toHaveValue('count_desc');
    expect(screen.getByLabelText('Space kind')).toHaveValue('all');
    await screen.findByRole('button', { name: 'Reset Beta (Compartment, 25 notes)' });
    expect(screen.queryByRole('button', { name: 'Reset Spec (Note)' })).toBeNull();
    // The overview is fetched again with the default sort and no space-kind filter.
    await waitFor(() => {
      const latest = overviewQueries.slice(queriesBeforeReset).at(-1);
      expect(latest).toMatchObject({ group: 'compartment', clusterOrder: 'count_desc', clusterKind: null });
    });
    // Default zoom: fitted, never past 100 %.
    await waitFor(() =>
      expect(Number.parseInt(container.querySelector('[class*="zoom-readout"]')!.textContent ?? '', 10)).toBeLessThanOrEqual(100),
    );
    // Announced politely, and keyboard focus stays on the control the person used.
    await waitFor(() =>
      expect(screen.getByTestId('kv-galaxy-reset-view-status')).toHaveTextContent(
        'Graph view reset to the hub overview with default zoom and filters.',
      ),
    );
    expect(screen.getByTestId('kv-galaxy-reset-view-status')).toHaveAttribute('aria-live', 'polite');
    expect(document.activeElement).toBe(resetButton);

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it.each([
    { label: 'Enter', key: '{Enter}' },
    { label: 'Space', key: ' ' },
  ])('supports keyboard activation ($label) from Stage 2 drill-down, resetting layer filters, pan, selection while keeping chosen source & reader visibility', async ({ key }) => {
    const user = userEvent.setup();
    const SRC_ALT = '00000000-0000-4000-8000-00000000c602';
    const COMP_A = '44444444-4444-4444-8444-444444444444';
    const COMP_B = '55555555-5555-4555-8555-555555555555';
    const ALT_SOURCE: KnowledgeSource = { ...V6_GRAPH_SOURCE, id: SRC_ALT, name: 'Vault Secondary' };
    const overviewSourcesSeen: string[] = [];

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      const requestedSource = url.searchParams.get('sourceId') ?? '';
      if (url.pathname.endsWith('/knowledge-notes')) {
        const grp = url.searchParams.get('group');
        if (grp) {
          overviewSourcesSeen.push(requestedSource);
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: requestedSource,
            clusters: requestedSource === SRC_ALT
              ? [
                  { clusterId: `cluster:compartment:${COMP_A}`, kind: 'compartment', label: 'Secondary Alpha', category: null, compartment: COMP_A, noteCount: 18, compartmentKind: 'project' },
                  { clusterId: `cluster:compartment:${COMP_B}`, kind: 'compartment', label: 'Secondary Beta', category: null, compartment: COMP_B, noteCount: 9, compartmentKind: 'project' },
                ]
              : [{ clusterId: `cluster:compartment:${COMP_A}`, kind: 'compartment', label: 'Primary Alpha', category: null, compartment: COMP_A, noteCount: 12, compartmentKind: 'project' }],
            truncatedClusters: false,
            notes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: requestedSource,
          notes: [{ handle: 'kh.kbd.1', noteId: 'nid-kbd-1', title: 'Keyboard Note', contentKind: 'docs', category: 'relaybrain:note', compartment: { id: COMP_A, label: 'Secondary Alpha' } }],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, { sourceId: requestedSource, edges: [], retrieval: { status: 'complete', reasons: [] } });
      }
      throw new Error(`Unexpected URL: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter>
        <KnowledgeVaultGraphTab
          sources={[V6_GRAPH_SOURCE, ALT_SOURCE]}
          initialSourceId={SRC_ALT}
          createWorker={makeTestWorker}
        />
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: 'Secondary Alpha (Compartment, 18 notes)' });

    // Drill into Stage 2, select note, toggle a layer filter, pan and zoom the SVG stage.
    await user.click(screen.getByRole('button', { name: 'Secondary Alpha (Compartment, 18 notes)' }));
    await user.click(within(screen.getByLabelText('Galaxy inspector')).getByRole('button', { name: 'Open project graph' }));
    await screen.findByTestId('kv-galaxy-focus-breadcrumb');
    await user.click(await screen.findByRole('button', { name: 'Keyboard Note (Note)' }));
    expect(within(screen.getByLabelText('Galaxy inspector')).getByRole('heading', { name: 'Keyboard Note' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Filters: all layers/i }));
    await user.click(screen.getByLabelText('Documents'));
    expect(screen.getByRole('button', { name: /Filters: 8 of 9/i })).toBeInTheDocument();

    const svg = container.querySelector('svg.knowledge-vault-graph-svg')!;
    const cameraGroup = svg.querySelector('g[transform]')!;
    const initialTransform = cameraGroup.getAttribute('transform');
    dispatchPointer(svg, 'pointerdown', { pointerId: 11, clientX: 200, clientY: 200 });
    dispatchPointer(svg, 'pointermove', { pointerId: 11, clientX: 290, clientY: 260 });
    dispatchPointer(svg, 'pointerup', { pointerId: 11, clientX: 290, clientY: 260 });
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(cameraGroup.getAttribute('transform')).not.toBe(initialTransform);

    // Keyboard activation (Enter or Space) on Reset view restores Stage 1 overview.
    const resetButton = screen.getByRole('button', { name: 'Reset view' });
    resetButton.focus();
    expect(document.activeElement).toBe(resetButton);
    await user.keyboard(key);

    await waitFor(() => expect(screen.queryByTestId('kv-galaxy-focus-breadcrumb')).toBeNull());
    // Selection cleared back to Galaxy overview inspector; layer filters & camera reset.
    expect(within(screen.getByLabelText('Galaxy inspector')).getByRole('heading', { name: 'Galaxy overview' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Filters: all layers/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Keyboard Note (Note)' })).toBeNull();
    // Chosen Knowledge Source & reader compartment boundary stay preserved (never leaks primary source or hidden hubs).
    expect(screen.getByLabelText('Source')).toHaveValue(SRC_ALT);
    expect(overviewSourcesSeen.every((id) => id === SRC_ALT)).toBe(true);
    await screen.findByRole('button', { name: 'Secondary Beta (Compartment, 9 notes)' });
    expect(screen.queryByRole('button', { name: 'Primary Alpha (Compartment, 12 notes)' })).toBeNull();
    expect(document.activeElement).toBe(resetButton);
    await waitFor(() =>
      expect(screen.getByTestId('kv-galaxy-reset-view-status')).toHaveTextContent(
        'Graph view reset to the hub overview with default zoom and filters.',
      ),
    );
  });
});
