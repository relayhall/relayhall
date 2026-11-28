// @vitest-environment jsdom
/**
 * SEEDED LOCAL KNOWLEDGE GRAPH & ENTRY POINTS (slice G5, backlinks and graph
 * design v1 §3.7; review E899 A2; stable note id design v2 §§6, 9, 11 N8 E918).
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeBrowse } from '../components/knowledge/KnowledgeBrowse';
import {
  GRAPH_EMPTY_NEIGHBOURS_TEXT,
  GRAPH_EXTEND_FAILED_TEXT,
  GRAPH_FULL_TEXT,
  GRAPH_NOT_AVAILABLE_YET_TEXT,
  GRAPH_PARTIAL_TEXT,
  GRAPH_SEED_REFUSED_TEXT,
  GRAPH_WORKER_FALLBACK_TEXT,
  truncateGraphLabel,
} from '../components/knowledge/knowledgeGraph';
import { computeKnowledgeGraphLayout } from '../components/knowledge/knowledgeGraphLayout';
import type { MinimalGraphWorker } from '../components/knowledge/knowledgeGraphWorkerClient';
import type { KnowledgeGraphWorkerRequest } from '../components/knowledge/knowledgeGraphWorkerProtocol';
import type { KnowledgeSource } from '../components/knowledge/knowledgeModel';
import { authenticatedFetch } from '../utils/auth';
import { KnowledgeGraphPage } from './KnowledgeGraphPage';
import { KnowledgePage } from './KnowledgePage';
import KnowledgeReadPage from './KnowledgeReadPage';

vi.setConfig({ testTimeout: 45_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SRC = '00000000-0000-4000-8000-00000000b501';
const PRINCIPAL = 'd1111111-1111-4111-8111-111111111111';
const SHARED = { id: '44444444-4444-4444-8444-444444444444', label: 'Shared' };

function dispatchPointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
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

function makeGraphSource(notes: KnowledgeSource['notes']): KnowledgeSource {
  return {
    id: SRC,
    name: 'Vault',
    claimsMode: 'asserted',
    categories: ['kf:shared', 'relaybrain:note-moc'],
    ...(notes ? { notes } : {}),
  };
}

const GRAPH_CAPABLE_SOURCE = makeGraphSource({
  protocol_version: 1,
  links: true,
  list: true,
  backlinks: true,
  neighbourhood: true,
  edges: true,
});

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

function LocationProbe() {
  const loc = useLocation();
  return <output data-testid="router-location">{`${loc.pathname}${loc.search}`}</output>;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('G5 entry points: "Open in graph" shown ONLY when neighbourhood AND edges are declared (§3.7)', () => {
  const nonGraphDescriptors: Array<[string, KnowledgeSource['notes']]> = [
    ['no notes block', undefined],
    ['neighbourhood without edges', { protocol_version: 1, neighbourhood: true, links: true, list: true }],
    ['edges without neighbourhood', { protocol_version: 1, edges: true, links: true, list: true, backlinks: true }],
    ['links + list + backlinks only', { protocol_version: 1, links: true, list: true, backlinks: true }],
  ];

  it.each(nonGraphDescriptors)(
    'hides "Open in graph" on Note Reader, Search hits, and Browse rows when descriptor has %s',
    async (_label, notesCap) => {
      const src = makeGraphSource(notesCap);
      vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
        const url = new URL(String(input), 'http://board.invalid');
        if (url.pathname.endsWith('/principals/me')) {
          return respond(200, { principal: { id: PRINCIPAL, kind: 'human', handle: 'holder', status: 'active' } });
        }
        if (url.pathname.endsWith('/knowledge-sources')) {
          return respond(200, { sources: [src] });
        }
        if (url.pathname.endsWith('/knowledge-contents')) {
          return respond(200, {
            handle: 'kh.note.1',
            noteId: 'secret-nid-1',
            title: 'Architecture Note',
            content: '# Architecture Note\nBody text.',
            offset: 0,
            totalBytes: 30,
            provenance: { sourceId: SRC, compartment: SHARED },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents/links')) {
          return respond(200, {
            sourceId: SRC,
            start: { handle: 'kh.note.1', title: 'Architecture Note', contentKind: 'docs', category: 'kf:shared', compartment: SHARED },
            links: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents/backlinks')) {
          return respond(200, {
            sourceId: SRC,
            backlinks: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
          return respond(200, {
            sourceId: SRC,
            start: { handle: 'kh.note.1', title: 'Architecture Note', contentKind: 'docs', category: 'kf:shared', compartment: SHARED },
            nodes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (url.pathname.endsWith('/knowledge-queries')) {
          return respond(200, {
            coverage: {
              consulted: [SRC],
              answered: [SRC],
              timedOut: [],
              unavailable: [],
              refusedBySource: [],
              refusedByPolicy: [],
              skipped: [],
              truncatedResults: [],
              invalidResults: [],
              searchedCategories: [{ id: SRC, categories: ['kf:shared'] }],
            },
            groups: [
              {
                sourceId: SRC,
                sourceSlug: 'vault',
                results: [
                  {
                    handle: 'kh.hit.1',
                    noteId: 'secret-nid-hit',
                    title: 'Search Hit Note',
                    snippet: 'Found text',
                    score: 0.9,
                    contentKind: 'docs',
                    category: 'kf:shared',
                    compartment: SHARED,
                  },
                ],
              },
            ],
            auditRef: 'aud-1',
          });
        }
        if (url.pathname.endsWith('/knowledge-notes')) {
          return respond(200, {
            success: true,
            protocol_version: 2,
            status: 'list',
            sourceId: SRC,
            notes: [
              {
                handle: 'kh.browse.1',
                noteId: 'secret-nid-browse',
                title: 'Browse Row Note',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
            auditRef: 'aud-2',
          });
        }
        throw new Error(`Unexpected URL: ${url.pathname}`);
      });

      // 1. Reader
      render(
        <MemoryRouter initialEntries={[`/knowledge/read?s=${SRC}&h=kh.note.1`]}>
          <Routes>
            <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
          </Routes>
        </MemoryRouter>,
      );
      await screen.findByRole('button', { name: 'Copy link' });
      expect(screen.queryByRole('link', { name: /open in graph/i })).toBeNull();
      cleanup();

      // 2. Search hits
      render(<KnowledgePage />);
      await screen.findByText(/^Searching /);
      fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'architecture' } });
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      await screen.findByText('Search Hit Note');
      expect(screen.queryByRole('link', { name: /open in graph/i })).toBeNull();
      cleanup();

      // 3. Browse rows
      if (notesCap?.list) {
        render(
          <MemoryRouter>
            <KnowledgeBrowse sources={[src]} />
          </MemoryRouter>,
        );
        await screen.findByText('Browse Row Note');
        expect(screen.queryByRole('link', { name: /open in graph/i })).toBeNull();
        cleanup();
      }
    },
  );

  it('shows "Open in graph" on Note Reader, Search hits, and Browse rows ONLY when both flags are true, without noteId in hrefs', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/principals/me')) {
        return respond(200, { principal: { id: PRINCIPAL, kind: 'human', handle: 'holder', status: 'active' } });
      }
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          handle: 'kh.note.1',
          noteId: 'NEVER_IN_URL_READER',
          title: 'Reader Note',
          content: '# Reader Note\nBody.',
          offset: 0,
          totalBytes: 19,
          provenance: { sourceId: SRC, compartment: SHARED },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/links')) {
        return respond(200, {
          sourceId: SRC,
          start: { handle: 'kh.note.1', title: 'Reader Note', contentKind: 'docs', category: 'kf:shared', compartment: SHARED },
          links: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/backlinks')) {
        return respond(200, {
          sourceId: SRC,
          backlinks: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: { handle: 'kh.note.1', title: 'Reader Note', contentKind: 'docs', category: 'kf:shared', compartment: SHARED },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-queries')) {
        return respond(200, {
          coverage: {
            consulted: [SRC],
            answered: [SRC],
            timedOut: [],
            unavailable: [],
            refusedBySource: [],
            refusedByPolicy: [],
            skipped: [],
            truncatedResults: [],
            invalidResults: [],
            searchedCategories: [{ id: SRC, categories: ['kf:shared'] }],
          },
          groups: [
            {
              sourceId: SRC,
              sourceSlug: 'vault',
              results: [
                {
                  handle: 'kh.hit.1',
                  noteId: 'NEVER_IN_URL_HIT',
                  title: 'Search Hit Note',
                  snippet: 'Snippet',
                  score: 0.88,
                  contentKind: 'docs',
                  category: 'kf:shared',
                  compartment: SHARED,
                },
              ],
            },
          ],
          auditRef: 'aud-hit',
        });
      }
      if (url.pathname.endsWith('/knowledge-notes')) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: SRC,
          notes: [
            {
              handle: 'kh.browse.1',
              noteId: 'NEVER_IN_URL_BROWSE',
              title: 'Browse Row Note',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
          auditRef: 'aud-browse',
        });
      }
      throw new Error(`Unexpected URL: ${url.pathname}`);
    });

    // 1. Reader entry point
    render(
      <MemoryRouter initialEntries={[`/knowledge/read?s=${SRC}&h=kh.note.1`]}>
        <Routes>
          <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const readerLink = await screen.findByRole('link', { name: 'Open in graph' });
    expect(readerLink.getAttribute('href')).toBe(`/knowledge/graph?s=${SRC}&h=kh.note.1`);
    expect(readerLink.getAttribute('href')).not.toContain('NEVER_IN_URL');
    cleanup();

    // 2. Search hit entry point
    render(<KnowledgePage />);
    await screen.findByText(/^Searching /);
    fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'query' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const hitLink = await screen.findByRole('link', { name: 'Open in graph: Search Hit Note' });
    expect(hitLink.getAttribute('href')).toContain(`/knowledge/graph?s=${SRC}&h=kh.hit.1`);
    expect(hitLink.getAttribute('href')).not.toContain('NEVER_IN_URL');
    cleanup();

    // 3. Browse row entry point
    render(
      <MemoryRouter>
        <KnowledgeBrowse sources={[GRAPH_CAPABLE_SOURCE]} />
      </MemoryRouter>,
    );
    const browseLink = await screen.findByRole('link', { name: 'Open in graph: Browse Row Note' });
    expect(browseLink.getAttribute('href')).toBe(`/knowledge/graph?s=${SRC}&h=kh.browse.1`);
    expect(browseLink.getAttribute('href')).not.toContain('NEVER_IN_URL');
  });
});

describe('KnowledgeGraphPage levels, caps, N8 healing/reload, E899 A2 pairwise, hostile text and states', () => {
  it('renders Focus, freezes existing nodes on Expand, collapses leaf branches, runs Depth 2, and re-centres cleanly', async () => {
    const edgesBodies: string[][] = [];
    vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        const h = url.searchParams.get('handle');
        const depth = url.searchParams.get('depth');
        if (h === 'kh.seed' && depth === '1') {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.seed',
              noteId: 'nid-seed',
              title: 'Seed Hub',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
              references: [{ kind: 'task', id: '11111111-1111-4111-8111-111111111111', revision: 3 }],
            },
            nodes: [
              {
                handle: 'kh.n1',
                noteId: 'nid-1',
                title: 'First Neighbour',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
                depth: 1,
                linked: true,
                backlinked: false,
              },
              {
                handle: 'kh.n2',
                noteId: 'nid-2',
                title: 'Second Neighbour',
                contentKind: 'docs',
                category: 'relaybrain:note-decision',
                compartment: SHARED,
                depth: 1,
                linked: false,
                backlinked: true,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (h === 'kh.n1' && depth === '1') {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.n1',
              noteId: 'nid-1',
              title: 'First Neighbour',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
            nodes: [
              {
                handle: 'kh.leaf',
                noteId: 'nid-leaf',
                title: 'Exclusive Leaf',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
                depth: 1,
                linked: true,
                backlinked: false,
              },
              {
                handle: 'kh.n2.newer',
                noteId: 'nid-2',
                title: 'Second Neighbour',
                contentKind: 'docs',
                category: 'relaybrain:note-decision',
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
        if (h === 'kh.seed' && depth === '2') {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.seed',
              noteId: 'nid-seed',
              title: 'Seed Hub',
              contentKind: 'docs',
              category: 'relaybrain:note-moc',
              compartment: SHARED,
            },
            nodes: [
              {
                handle: 'kh.hop2',
                noteId: 'nid-hop2',
                title: 'Two Hop Note',
                contentKind: 'docs',
                category: 'kf:shared',
                compartment: SHARED,
                depth: 2,
                linked: true,
                backlinked: false,
              },
            ],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
        if (h === 'kh.n2.newer' && depth === '1') {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.n2.newer',
              noteId: 'nid-2',
              title: 'Second Neighbour',
              contentKind: 'docs',
              category: 'relaybrain:note-decision',
              compartment: SHARED,
            },
            nodes: [],
            truncated: false,
            retrieval: { status: 'complete', reasons: [] },
          });
        }
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { handles: string[] };
        edgesBodies.push(parsed.handles);
        return respond(200, {
          sourceId: SRC,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.seed`]}>
        <LocationProbe />
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('3 notes · 2 links shown');
    expect(edgesBodies).toEqual([['kh.seed', 'kh.n1', 'kh.n2']]);

    // Task reference chip rendered on the seed inspector
    expect(screen.getByRole('link', { name: /Task .*cited stream entry 3/i })).toBeInTheDocument();

    // Directional markers shown in inspector ("links to" and "linked from")
    const inspector = screen.getByLabelText('Selected note details');
    expect(within(inspector).getByText('links to')).toBeInTheDocument();
    expect(within(inspector).getByText('linked from')).toBeInTheDocument();

    // Wait for initial Worker layout to settle & pin First Neighbour
    const n1Button = screen.getByRole('button', { name: 'First Neighbour (Note)' });
    await waitFor(() => {
      const t = n1Button.getAttribute('transform') ?? '';
      expect(t).toMatch(/^translate\(-?\d+(\.\d+)?, -?\d+(\.\d+)?\)$/);
    });
    const settledTransformBeforeExpand = n1Button.getAttribute('transform');

    // Select First Neighbour and Expand it
    fireEvent.click(n1Button);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand' }));

    await screen.findByText('4 notes · 4 links shown');
    // Existing node stayed frozen at its exact settled transform!
    expect(screen.getByRole('button', { name: 'First Neighbour (Note)' }).getAttribute('transform')).toBe(
      settledTransformBeforeExpand,
    );
    // N8 handle healing: Second Neighbour's handle healed from kh.n2 to kh.n2.newer, and 1 handle per noteId sent!
    expect(edgesBodies[1]).toEqual(['kh.n1', 'kh.leaf', 'kh.n2.newer']);

    // Collapse branch on First Neighbour removes Exclusive Leaf (linked only to First Neighbour)
    // while keeping Second Neighbour (which is also linked to Seed Hub)!
    fireEvent.click(within(inspector).getByRole('button', { name: 'Collapse branch' }));
    await screen.findByText('3 notes · 3 links shown');
    expect(screen.queryByRole('button', { name: 'Exclusive Leaf (Note)' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Second Neighbour (Decision or architecture)' })).toBeInTheDocument();

    // Depth 2 button loads 2-hop neighbour for seed
    fireEvent.click(screen.getByRole('button', { name: 'Depth 2' }));
    await screen.findByText('4 notes · 3 links shown');
    expect(screen.getByRole('button', { name: 'Two Hop Note (Note)' })).toBeInTheDocument();

    // Accessibility check on SVG canvas view
    const canvasAxe = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(canvasAxe.violations).toEqual([]);

    // Switch 1-tab to Accessible List View and run axe check there too!
    fireEvent.click(screen.getByRole('radio', { name: 'List view' }));
    await screen.findByLabelText('Accessible graph list view');
    const listAxe = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(listAxe.violations).toEqual([]);

    // Re-centre on Second Neighbour uses its healed handle kh.n2.newer (never noteId!)
    fireEvent.click(screen.getByRole('button', { name: 'Re-centre on Second Neighbour' }));
    await screen.findByText(GRAPH_EMPTY_NEIGHBOURS_TEXT);
    expect(screen.getByTestId('router-location').textContent).toBe(
      `/knowledge/graph?s=${SRC}&h=kh.n2.newer`,
    );
    expect(screen.getByTestId('router-location').textContent).not.toContain('nid-');
  });

  it('reloads cleanly from the seed when POST /knowledge-contents/edges refuses mixed descriptor versions (N8)', async () => {
    let seedReads = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        const h = url.searchParams.get('handle');
        if (h === 'kh.seed.dv1' || h === 'kh.seed.dv2') {
          seedReads += 1;
          const dv = seedReads === 1 ? 'dv1' : 'dv2';
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: `kh.seed.${dv}`,
              noteId: 'nid-seed',
              title: 'Seed Note',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
            nodes: [
              {
                handle: `kh.child.${dv}`,
                noteId: 'nid-child',
                title: 'Child Note',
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
        if (h === 'kh.child.dv1') {
          // Descriptor republished: returns dv2 handle while seed still held dv1!
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.child.dv2',
              noteId: 'nid-child',
              title: 'Child Note',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
            nodes: [
              {
                handle: 'kh.grand.dv2',
                noteId: 'nid-grand',
                title: 'Grandchild Note',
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
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        // First Focus edges succeeds; Expand edges fails with mixed dv (`invalid_handles`); Reload Focus edges succeeds!
        if (seedReads === 1 && hHasGrand(initBody(input))) {
          return respond(403, {
            success: false,
            status: 'refused',
            code: 'invalid_handles',
            refused: 'invalid_handles',
          });
        }
        return respond(200, {
          sourceId: SRC,
          edges: [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    });

    function initBody(_req: unknown): string {
      const lastCall = vi.mocked(authenticatedFetch).mock.calls.at(-1);
      return String(lastCall?.[1]?.body ?? '');
    }
    function hHasGrand(body: string): boolean {
      return body.includes('kh.grand.dv2');
    }

    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.seed.dv1`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('2 notes · 1 link shown');
    expect(seedReads).toBe(1);

    // Select Child Note and Expand -> triggers mixed-dv refusal on edges -> reloads cleanly from seed!
    fireEvent.click(screen.getByRole('button', { name: 'Child Note (Note)' }));
    const inspector = screen.getByLabelText('Selected note details');
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand' }));

    await waitFor(() => expect(seedReads).toBe(2));
    await screen.findByText('2 notes · 1 link shown');
    expect(screen.queryByText(GRAPH_EXTEND_FAILED_TEXT)).toBeNull();
  });

  it('enforces E899 A2 one-run-per-graph-state and cool-down on "Find links between all shown notes", and enforces the 150-node cap', async () => {
    let edgesCalls = 0;
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        const after = Number(url.searchParams.get('after') ?? '0');
        const batch = Array.from({ length: 24 }, (_, idx) => {
          const idNum = after + idx + 1;
          return {
            handle: `kh.m.${idNum}`,
            noteId: `nid-m-${idNum}`,
            title: `Member ${idNum}`,
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: SHARED,
            depth: 1,
            linked: false,
            backlinked: true,
          };
        });
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.hub',
            noteId: 'nid-hub',
            title: 'Cap Hub',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
          },
          nodes: batch,
          truncated: true,
          after: String(after + 24),
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        edgesCalls += 1;
        return respond(200, {
          sourceId: SRC,
          edges: edgesCalls === 2 ? [{ from: 'kh.m.1', to: 'kh.m.15' }] : [],
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    });

    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.hub`]}>
        <Routes>
          <Route
            path="/knowledge/graph"
            element={<KnowledgeGraphPage createWorker={makeTestWorker} pairwiseCooldownMs={30} />}
          />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('25 notes · 24 links shown');
    // Pairwise check is NEVER automatic: only 1 edges call ran on Focus.
    expect(edgesCalls).toBe(1);

    const pairwiseBtn = screen.getByRole('button', { name: 'Find links between all shown notes' });
    expect(pairwiseBtn).not.toBeDisabled();
    fireEvent.click(pairwiseBtn);

    // 25 nodes -> 3 groups of 12 (12, 12, 1) -> C(3, 2) = 3 pairwise edges calls!
    await screen.findByText('25 notes · 25 links shown');
    expect(edgesCalls).toBe(1 + 3);

    // Wait past the 30ms cool-down: button MUST STILL stay disabled because the shown node set has not changed!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(pairwiseBtn).toBeDisabled();

    // Expand hub 6 more times to reach the 150-node cap (25 -> 49 -> 73 -> 97 -> 121 -> 145 -> 150)
    const inspector = screen.getByLabelText('Selected note details');
    for (const expectedCount of [49, 73, 97, 121, 145, 150]) {
      // Once node set changes on first expand, pairwise button unlocks!
      fireEvent.click(within(inspector).getByRole('button', { name: 'More neighbours' }));
      await screen.findByText(new RegExp(`^${expectedCount} notes · `));
    }

    // At 150 nodes, 151st..169th were refused; exact GRAPH_FULL_TEXT is shown and More neighbours is disabled!
    expect(screen.getByText(GRAPH_FULL_TEXT)).toBeInTheDocument();
    expect(within(inspector).getByRole('button', { name: 'More neighbours' })).toBeDisabled();
    // Pairwise button is re-enabled because the shown node set changed since the 25-node run!
    expect(pairwiseBtn).not.toBeDisabled();
  });

  it('renders hostile titles strictly as truncated SVG <text> without HTML/foreignObject, and falls back to list view when Worker fails', async () => {
    const hostileTitle =
      '<script>window.__xss=1</script><img src="https://evil.invalid/p.png" onerror="alert(1)"><foreignObject><style>body{opacity:0}</style></foreignObject>TrailingCharactersBeyondSixtyLimit12345';
    expect(Array.from(hostileTitle).length).toBeGreaterThan(120);

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.hostile',
            noteId: 'nid-hostile',
            title: hostileTitle,
            contentKind: 'docs',
            category: 'kf:shared',
            compartment: SHARED,
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'partial', reasons: ['stale_re_read'] },
        });
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.hostile`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText(GRAPH_EMPTY_NEIGHBOURS_TEXT);
    expect(screen.getByText(GRAPH_PARTIAL_TEXT)).toBeInTheDocument();

    const svg = container.querySelector('svg.knowledge-graph-svg')!;
    expect(svg).not.toBeNull();
    expect(svg.querySelector('foreignObject')).toBeNull();
    expect(svg.querySelector('script')).toBeNull();
    expect(svg.querySelector('img')).toBeNull();
    expect(svg.querySelector('image')).toBeNull();
    expect(svg.querySelector('style')).toBeNull();
    expect(svg.querySelector('a')).toBeNull();

    const textEl = svg.querySelector('text.knowledge-graph-node-label')!;
    expect(textEl.textContent).toBe(truncateGraphLabel(hostileTitle, 60));
    expect(Array.from(textEl.textContent ?? '').length).toBe(60);

    // Full untruncated title in SVG <title> tooltip
    const tooltipEl = svg.querySelector('g.knowledge-graph-node > title')!;
    expect(tooltipEl.textContent).toBe(hostileTitle);
    // Zero leakage: no "hidden" count anywhere
    expect(container.textContent?.toLowerCase()).not.toContain('hidden');

    cleanup();

    // Now simulate a failing / blocked Worker -> automatically opens accessible list view with note & full plain-text title!
    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.hostile`]}>
        <Routes>
          <Route
            path="/knowledge/graph"
            element={
              <KnowledgeGraphPage
                createWorker={() => {
                  throw new Error('Worker blocked by browser');
                }}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText(GRAPH_WORKER_FALLBACK_TEXT);
    const listRegion = screen.getByLabelText('Accessible graph list view');
    expect(within(listRegion).getByText(hostileTitle)).toBeInTheDocument();
  });

  it('presents exact §3.7 copy for not_available_yet, seed refused, and extend failure keeping the current picture', async () => {
    let mode: 'notYet' | 'refused' | 'extendFail' = 'notYet';
    let neighCount = 0;

    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        if (mode === 'notYet') {
          return respond(403, { success: false, status: 'refused', code: 'not_available_yet' });
        }
        if (mode === 'refused') {
          return respond(403, { success: false, status: 'refused', code: 'refused', auditRef: 'aud-refused' });
        }
        neighCount += 1;
        if (neighCount === 1) {
          return respond(200, {
            sourceId: SRC,
            start: {
              handle: 'kh.s',
              title: 'Resilient Seed',
              contentKind: 'docs',
              category: 'kf:shared',
              compartment: SHARED,
            },
            nodes: [
              {
                handle: 'kh.c1',
                title: 'Kept Child',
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
        return respond(503, { success: false, status: 'refused', code: 'source_timed_out' });
      }
      if (url.pathname.endsWith('/knowledge-contents/edges')) {
        return respond(200, { sourceId: SRC, edges: [], retrieval: { status: 'complete', reasons: [] } });
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    });

    // 1. not_available_yet
    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.s`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText(GRAPH_NOT_AVAILABLE_YET_TEXT);
    cleanup();

    // 2. Seed refused
    mode = 'refused';
    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.s`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText(GRAPH_SEED_REFUSED_TEXT);
    expect(screen.getByText(/Not available to you, or no longer exists/)).toBeInTheDocument();
    cleanup();

    // 3. Extend timeout/unavailable keeps current picture + shows GRAPH_EXTEND_FAILED_TEXT
    mode = 'extendFail';
    render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.s`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText('2 notes · 1 link shown');
    fireEvent.click(screen.getByRole('button', { name: 'Kept Child (Note)' }));
    const inspector = screen.getByLabelText('Selected note details');
    fireEvent.click(within(inspector).getByRole('button', { name: 'Expand' }));

    await screen.findByText(GRAPH_EXTEND_FAILED_TEXT);
    // Current picture is preserved!
    expect(screen.getByText('2 notes · 1 link shown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kept Child (Note)' })).toBeInTheDocument();
  });


  it('supports KV-G7b zoom up to 350%, Reset view, node drag pinning, filter highlighting, Quick peek reader, and Task subtask counts', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.seed',
            noteId: 'nid-seed',
            title: 'Seed Strategy',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
            references: [
              {
                kind: 'task',
                id: 'task-sub-1',
                revision: 4,
                title: 'Wire Subtask Counts',
                status: 'active',
                subtaskCount: 3,
                completedSubtaskCount: 2,
              },
            ],
          },
          nodes: [
            {
              handle: 'kh.child',
              noteId: 'nid-child',
              title: 'Leaf Blueprint',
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
        return respond(200, { sourceId: SRC, edges: [], retrieval: { status: 'complete', reasons: [] } });
      }
      if (url.pathname.endsWith('/knowledge-contents')) {
        return respond(200, {
          sourceId: SRC,
          title: 'Seed Strategy',
          category: 'relaybrain:note-moc',
          contentKind: 'docs',
          compartment: SHARED,
          chunkIndex: 0,
          chunkCount: 1,
          content: '# Seed Strategy\nQuick peek works inline.',
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.seed`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('2 notes · 1 link shown');

    // Enriched Board Task chip shows title, status, and subtask count
    const inspector = screen.getByLabelText('Selected note details');
    expect(within(inspector).getByText(/Wire Subtask Counts · active · 2\/3 subtasks/)).toBeInTheDocument();

    // Zoom beyond old 2.75x cap toward 3.5x + Reset view restores 100%
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    for (let i = 0; i < 8; i += 1) {
      fireEvent.click(zoomIn);
    }
    expect(screen.getByText('350%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset graph view' }));
    expect(screen.getByText('100%')).toBeInTheDocument();

    // Filter shown notes highlights matches & dims others
    const filterBox = screen.getByRole('searchbox', { name: 'Filter shown notes' });
    fireEvent.change(filterBox, { target: { value: 'Blueprint' } });
    const leafBtn = screen.getByRole('button', { name: 'Leaf Blueprint (Note)' });
    const seedBtn = screen.getByRole('button', { name: 'Seed Strategy (Map or hub)' });
    expect(leafBtn).toHaveClass('knowledge-graph-node-match');
    expect(seedBtn).toHaveClass('knowledge-graph-node-dimmed');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));

    // Drag node updates position and pins cleanly
    const before = leafBtn.getAttribute('transform');
    dispatchPointer(leafBtn, 'pointerdown', { pointerId: 7, clientX: 80, clientY: 80 });
    const svg = container.querySelector('svg.knowledge-graph-svg')!;
    dispatchPointer(svg, 'pointermove', { pointerId: 7, clientX: 120, clientY: 110 });
    dispatchPointer(svg, 'pointerup', { pointerId: 7, clientX: 120, clientY: 110 });
    expect(leafBtn.getAttribute('transform')).not.toBe(before);

    // Quick peek opens <KnowledgeReader /> inline
    fireEvent.click(within(inspector).getByRole('button', { name: 'Quick peek' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
  it('supports native non-passive wheel cursor-zoom with preventDefault() and unescapes \\u2014 in node titles', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://board.invalid');
      if (url.pathname.endsWith('/knowledge-sources')) {
        return respond(200, { sources: [GRAPH_CAPABLE_SOURCE] });
      }
      if (url.pathname.endsWith('/knowledge-contents/neighbourhood')) {
        return respond(200, {
          sourceId: SRC,
          start: {
            handle: 'kh.seed.esc',
            title: 'Seed \\u2014 Note',
            contentKind: 'docs',
            category: 'relaybrain:note-moc',
            compartment: SHARED,
          },
          nodes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/knowledge/graph?s=${SRC}&h=kh.seed.esc`]}>
        <Routes>
          <Route path="/knowledge/graph" element={<KnowledgeGraphPage createWorker={makeTestWorker} />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Seed — Note', level: 1 })).toBeInTheDocument();
    const stage = container.querySelector('.knowledge-graph-stage')!;
    const wheelEv = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -120,
      clientX: 640,
      clientY: 180,
    });
    fireEvent(stage, wheelEv);
    expect(wheelEv.defaultPrevented).toBe(true);
    expect(screen.getByText('122%')).toBeInTheDocument();
  });

});
