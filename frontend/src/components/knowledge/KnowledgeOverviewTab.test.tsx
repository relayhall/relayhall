// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, test, expect, afterEach, describe } from 'vitest';
import axe from 'axe-core';
import { KnowledgeOverviewTab } from './KnowledgeOverviewTab';

vi.setConfig({ testTimeout: 30_000 });
import {
  detectImportEvents,
  formatBytesParts,
  selectPreferredOverviewSource,
} from './knowledgeOverview';
import type { KnowledgeSource } from './knowledgeModel';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const BOARD: KnowledgeSource = { id: '00000000-0000-4000-8000-0000000000b0', name: 'Board', slug: 'board', claimsMode: 'none', inProcess: true };
const OTHER: KnowledgeSource = { id: '22222222-2222-4222-8222-222222222222', name: 'Secondary Notes', slug: 'notes', claimsMode: 'asserted', inProcess: false };
const RELAYBRAIN: KnowledgeSource = { id: '00000000-0000-4000-8000-0000000000c1', name: 'RelayBrain Primary', slug: 'relaybrain', claimsMode: 'asserted', inProcess: false };

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function renderWithRouter(ui: React.ReactElement) {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

const ESTATE_PAYLOAD = {
  success: true,
  schemaVersion: 'rh.knowledge-source.content-statistics/1',
  sourceId: RELAYBRAIN.id,
  sourceName: RELAYBRAIN.name,
  audience: 'estate',
  supported: true,
  broker: {
    reachable: true,
    asOf: '2026-11-16T16:00:00Z',
    vaultNotes: {
      total: 10529,
      bySource: { clawboard: 5107, relayhall: 3800, 'nim-archive': 181, 'content-engine': 104, documents: 6 },
      byTier: { shared: 398, public: 12, groups: 25, projects: 14, personal: 919 },
    },
    vectors: {
      ledgerNotes: 9671,
      ledgerChunks: 109303,
      livePoints: 112276,
      byTier: {
        kf_shared: { notes: 398, chunks: 1042, livePoints: 1042 },
        kf_public: { notes: 12, chunks: 36, livePoints: 36 },
        kf_groups: { notes: 25, chunks: 80, livePoints: 80 },
        kf_projects: { notes: 14, chunks: 52, livePoints: 52 },
        kf_sources: { notes: 9340, chunks: 105406, livePoints: 105406 },
        users_total: { notes: 917, chunks: 2803, livePoints: 5776 },
      },
    },
    retrievalEval: { hybridMrr: 0.752, recallAt5: 0.914, evalDate: '2026-07-21' },
    storage: { usedBytes: 2362232012, totalBytes: 33822867456, usedPercent: 7 },
    sync: { ok: true, couchdbUp: true, daemonUp: true, couchdbVaultSizeBytes: 369623040 },
    gitSnapshot: { ok: true, ageSeconds: 420, lastAt: '2026-11-16T15:53:00Z' },
    backup: { ok: true, ageSeconds: 39600, lastAt: '2026-11-16T05:00:00Z' },
    restoreTest: { ok: true, ageSeconds: 115200, lastAt: '2026-11-15T08:00:00Z' },
    privacyCanary: { clean: true, ageSeconds: 10800, lastAt: '2026-11-16T13:00:00Z' },
    pipelines: [
      { id: 'clawboard', label: 'ClawBoard connector', ageSeconds: 420, lastRunAt: '2026-11-16T15:53:00Z', items: 3811, status: 'ok' },
      { id: 'content_engine', label: 'Content Engine', ageSeconds: 1641600, lastRunAt: null, items: 99, status: 'ok' },
      { id: 'documents', label: 'Documents', ageSeconds: 960, lastRunAt: null, items: 4, status: 'ok' },
      { id: 'rag_indexer', label: 'RAG indexer', ageSeconds: 1500, lastRunAt: null, items: 2, status: 'ok' },
    ],
    vaultHealth: {
      brokenLinks: 806,
      missingFrontmatter: 187,
      staleNotes: 2057,
      duplicates: 4,
      notesScanned: 10510,
      orphans: 584,
      wikilinkEdges: 21291,
    },
    notesOverTime: [
      { date: '2026-10-19', notes: 8700, orphans: 540 },
      { date: '2026-11-16', notes: 10529, orphans: 584 },
    ],
  },
  digestion: { available: true, digested: 42, working: 2, reviewPaused: 1, failed: 0 },
};

const OWN_PAYLOAD = {
  success: true,
  schemaVersion: 'rh.knowledge-source.content-statistics/1',
  sourceId: RELAYBRAIN.id,
  sourceName: RELAYBRAIN.name,
  audience: 'own',
  supported: true,
  indexComplete: true,
  indexUpdatedAt: '2026-11-16T15:55:00Z',
  readable: {
    notes: 420,
    mocs: 18,
    documents: 7,
    wikilinkEdges: 1120,
    orphans: 14,
    byTier: { shared: 300, public: 10, groups: 20, projects: 12, personal: 5, sources: 73 },
  },
  digestion: { available: true, digested: 5, working: 1, reviewPaused: 0, failed: 1 },
};

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('selectPreferredOverviewSource & helpers', () => {
  test('prefers RelayBrain Primary over other external sources and board', () => {
    expect(selectPreferredOverviewSource([BOARD, OTHER, RELAYBRAIN])?.id).toBe(RELAYBRAIN.id);
    expect(selectPreferredOverviewSource([BOARD, OTHER])?.id).toBe(OTHER.id);
    expect(selectPreferredOverviewSource([BOARD, OTHER], OTHER.id)?.id).toBe(OTHER.id);
  });

  test('formatBytesParts separates value and unit cleanly without wrapping', () => {
    expect(formatBytesParts(119432806)).toEqual({ value: '113.9', unit: 'MB' });
    expect(formatBytesParts(1048576)).toEqual({ value: '1.0', unit: 'MB' });
    expect(formatBytesParts(null)).toEqual({ value: '—' });
  });

  test('detectImportEvents flags anomalous bulk-import cliffs instead of ignoring them', () => {
    const events = detectImportEvents([
      { bucketStart: '2026-11-10', newNotes: 4, newDocuments: 0, newTotal: 4, cumulativeNotes: 10, cumulativeDocuments: 0, cumulativeTotal: 10 },
      { bucketStart: '2026-11-26', newNotes: 11200, newDocuments: 1, newTotal: 11201, cumulativeNotes: 11210, cumulativeDocuments: 1, cumulativeTotal: 11211 },
      { bucketStart: '2026-12-03', newNotes: 18, newDocuments: 0, newTotal: 18, cumulativeNotes: 11228, cumulativeDocuments: 1, cumulativeTotal: 11229 },
    ], 6);
    expect(events).toEqual([{ index: 1, bucketStart: '2026-11-26', added: 11201 }]);
  });
});

describe('KnowledgeOverviewTab', () => {
  test('renders full estate Second Brain 3-card bottom layout, KPIs, and refreshes on click', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(ok(ESTATE_PAYLOAD));
    renderWithRouter(<KnowledgeOverviewTab sources={[BOARD, OTHER, RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);

    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledWith(expect.stringContaining(RELAYBRAIN.id)));

    const health = screen.getByRole('region', { name: 'System health' });
    expect(health).toHaveTextContent('Broker OK');
    expect(health).toHaveTextContent('LiveSync OK');
    expect(health).toHaveTextContent('Backup OK');
    expect(health).toHaveTextContent('Restore test OK');
    expect(health).toHaveTextContent('Privacy canary clean');
    expect(health).toHaveTextContent('Git snapshot OK');

    const kpis = screen.getByRole('region', { name: 'Key metrics' });
    expect(kpis).toHaveTextContent('10,529');
    expect(kpis).toHaveTextContent('109,303');
    expect(kpis).toHaveTextContent('0.752');
    expect(kpis).toHaveTextContent('0.914');
    expect(kpis).toHaveTextContent('352.5 MB');
    expect(kpis).toHaveTextContent('2.2 GB');
    expect(kpis).toHaveTextContent('of 31.5 GB (7%)');

    // Separate Notes & documents breakdown card is removed (E1549)
    expect(screen.queryByText('Notes & documents breakdown')).toBeNull();
    expect(screen.queryByText('Notes by source & save tier')).toBeNull();

    const vectorTable = screen.getByRole('table', { name: 'Vector index per collection' });
    expect(within(vectorTable).getByText('kf_shared')).toBeInTheDocument();
    expect(within(vectorTable).getByText('kf_public')).toBeInTheDocument();

    const pipeTable = screen.getByRole('table', { name: 'Ingestion pipelines' });
    expect(within(pipeTable).getByText('ClawBoard connector')).toBeInTheDocument();
    expect(screen.getByText('Paused for Review')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();

    expect(screen.getByText('Broken links')).toBeInTheDocument();
    expect(screen.getByText(/10,510 scanned/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Source'), { target: { value: OTHER.id } });
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledWith(expect.stringContaining(OTHER.id)));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(3));
  });

  test('renders scoped own audience cleanly without faking estate metrics', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok(OWN_PAYLOAD));
    renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);

    expect(await screen.findByText('Your readable view')).toBeInTheDocument();
    const ownKpis = screen.getByRole('region', { name: 'Your readable metrics' });
    expect(ownKpis).toHaveTextContent('420');
    expect(ownKpis).toHaveTextContent('18');
    expect(ownKpis).toHaveTextContent('1,120');
    expect(screen.getByText('Digestion status')).toBeInTheDocument();
    expect(screen.getByText('Readable index health')).toBeInTheDocument();
    expect(screen.queryByText('Notes & documents breakdown')).toBeNull();
    expect(screen.queryByRole('region', { name: 'System health' })).toBeNull();
    expect(screen.queryByText('CouchDB vault size')).toBeNull();
  });

  test('degrades cleanly on broker.reachable: false, supported: false, and 503 error without fake zeros', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok({
      ...ESTATE_PAYLOAD,
      broker: { reachable: false, asOf: null },
    }));
    const { rerender } = renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);
    expect(await screen.findByText('Broker DOWN')).toBeInTheDocument();
    expect(screen.getByText(/broker is currently unreachable/i)).toBeInTheDocument();
    expect(screen.queryByText('Notes in vault')).toBeNull();
    expect(screen.getByText('Digestion status')).toBeInTheDocument();

    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok({
      success: true,
      sourceId: OTHER.id,
      sourceName: OTHER.name,
      audience: 'estate',
      supported: false,
    }));
    rerender(<MemoryRouter><KnowledgeOverviewTab sources={[OTHER]} sourcesLoaded={true} initialSourceId={OTHER.id} /></MemoryRouter>);
    expect(await screen.findByText('Content statistics not available')).toBeInTheDocument();

    vi.mocked(authenticatedFetch).mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({ message: 'Knowledge source content statistics are currently unavailable' }),
    } as Response);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('currently unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  test('renders standalone native RelayBrain metrics with separated unit and object detail line', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok({
      success: true,
      schemaVersion: 'rh.knowledge-source.content-statistics/1',
      sourceId: RELAYBRAIN.id,
      sourceName: 'RelayBrain',
      audience: 'estate',
      supported: true,
      broker: { reachable: false, asOf: null },
      native: {
        available: true,
        notes: {
          total: 24,
          mocs: 3,
          documents: 5,
          links: 19,
          orphans: 2,
          byTier: { shared: 12, public: 2, groups: 4, projects: 3, personal: 3 },
        },
        vectors: {
          available: true,
          activeGeneration: 'gen-20261128',
          modelId: 'bge-m3',
          dimensions: 1024,
          indexedItems: 24,
          chunks: 88,
          projections: 24,
        },
        storage: {
          casObjects: 11655,
          casBytes: 119432806,
        },
      },
      digestion: { available: true, digested: 5, working: 0, reviewPaused: 0, failed: 0 },
    }));
    renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);

    const health = await screen.findByRole('region', { name: 'System health' });
    expect(health).toHaveTextContent('RelayBrain OK');
    expect(health).toHaveTextContent('Vector search OK');
    expect(health).toHaveTextContent('Digestion OK');
    expect(screen.queryByText('Broker DOWN')).toBeNull();

    const kpis = screen.getByRole('region', { name: 'Key metrics' });
    expect(kpis).toHaveTextContent('24');
    expect(kpis).toHaveTextContent('113.9 MB');
    expect(kpis).toHaveTextContent('CAS storage');
    expect(kpis).toHaveTextContent('11,655 objects');

    const vecTable = screen.getByRole('table', { name: 'Native vector index' });
    expect(within(vecTable).getByText('bge-m3')).toBeInTheDocument();
    expect(within(vecTable).getByText('1,024')).toBeInTheDocument();
    expect(within(vecTable).getByText('88')).toBeInTheDocument();
  });

  test('E1126: renders the adapted RelayBrain stats_version 2 estate answer with unreported fields as dashes', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok({
      success: true,
      schemaVersion: 'rh.knowledge-source.content-statistics/1',
      sourceId: RELAYBRAIN.id,
      sourceName: 'RelayBrain',
      audience: 'estate',
      supported: true,
      broker: { reachable: false, asOf: null },
      native: {
        available: true,
        asOf: '2026-11-29T03:20:41Z',
        notes: { total: 7, mocs: 1, documents: 2, links: 3, orphans: null, byTier: null, compartments: 3 },
        vectors: {
          available: false, activeGeneration: null, modelId: null, dimensions: null,
          indexedItems: null, chunks: null, projections: 0, metric: null, coverageRatio: 0,
        },
      },
      digestion: { available: true, digested: 0, working: 0, reviewPaused: 0, failed: 0 },
    }));
    renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);

    const health = await screen.findByRole('region', { name: 'System health' });
    expect(health).toHaveTextContent('RelayBrain OK');
    expect(health).toHaveTextContent('Vector search Keyword only');
    const kpis = screen.getByRole('region', { name: 'Key metrics' });
    expect(kpis).toHaveTextContent('Notes in RelayBrain');
    expect(kpis).toHaveTextContent('7');
    expect(kpis).toHaveTextContent('—');
    expect(screen.getByText(/keyword search active/i)).toBeInTheDocument();
  });

  test('E1549 Slice 1: renders full-width growth chart, top-8 + Other (N) + Show all table, column header sorting, import marker, separate documents badge, 3 bottom cards, and clickable Orphan notes modal', async () => {
    const manyProjects = Array.from({ length: 64 }, (_, idx) => ({
      key: `11111111-1111-4111-8111-${String(idx + 1).padStart(12, '0')}`,
      label: idx === 0 ? 'RelayHall Core' : `Project ${String(idx + 1).padStart(2, '0')}`,
      kind: 'project',
      count: 1000 - idx * 12,
      windowNewCount: idx === 0 ? 48 : Math.max(0, 12 - (idx % 10)),
    }));
    const manyTypes = Array.from({ length: 23 }, (_, idx) => ({
      key: idx === 0 ? 'note' : idx === 1 ? 'document' : `type-${idx + 1}`,
      label: idx === 0 ? 'note' : idx === 1 ? 'document' : `type-${idx + 1}`,
      count: idx === 0 ? 11655 : idx === 1 ? 1 : 40 - idx,
    }));

    const prodFixturePayload = {
      success: true,
      schemaVersion: 'rh.knowledge-source.content-statistics/1',
      sourceId: RELAYBRAIN.id,
      sourceName: 'RelayBrain Native PG',
      audience: 'estate',
      supported: true,
      broker: { reachable: false, asOf: null },
      native: {
        available: true,
        asOf: '2026-12-09T10:00:00Z',
        notes: {
          total: 11655,
          mocs: 142,
          documents: 1,
          links: 24910,
          orphans: 47,
          compartments: 64,
        },
        vectors: {
          available: true,
          activeGeneration: 'gen #4',
          modelId: 'BAAI/bge-m3',
          dimensions: 1024,
          indexedItems: 11655,
          chunks: 48210,
          projections: 11655,
          metric: 'cosine',
          coverageRatio: 0.985,
        },
        storage: { casObjects: 11655, casBytes: 119432806 },
        growth: {
          granularity: 'week',
          windowDays: 90,
          priorBaselineTotal: 120,
          buckets: [
            { bucketStart: '2026-10-25', newNotes: 24, newDocuments: 0, newTotal: 24, cumulativeNotes: 144, cumulativeDocuments: 0, cumulativeTotal: 144 },
            { bucketStart: '2026-11-26', newNotes: 11200, newDocuments: 1, newTotal: 11201, cumulativeNotes: 11344, cumulativeDocuments: 1, cumulativeTotal: 11345 },
            { bucketStart: '2026-12-08', newNotes: 310, newDocuments: 0, newTotal: 310, cumulativeNotes: 11654, cumulativeDocuments: 1, cumulativeTotal: 11655 },
          ],
          facets: {
            compartments: manyProjects,
            noteTypes: manyTypes,
            authors: [
              { key: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', label: 'alice', count: 6000, windowNewCount: 40 },
            ],
          },
        },
      },
      digestion: { available: true, digested: 1, working: 0, reviewPaused: 0, failed: 0 },
    };

    const orphanNotesResp = {
      ok: true,
      notes: [
        { handle: 'h-orphan-1', title: 'Unlinked Architecture Note', category: 'note', compartment: { label: 'RelayHall Core' }, snippet: 'Stand-alone architecture note.' },
      ],
      truncated: false,
    };

    vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/knowledge-notes')) return ok(orphanNotesResp);
      return ok(prodFixturePayload);
    });

    const onOpenBrowseNotes = vi.fn();
    const { container } = renderWithRouter(
      <KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} onOpenBrowseNotes={onOpenBrowseNotes} />,
    );

    // Wait for Estate view
    const health = await screen.findByRole('region', { name: 'System health' });
    expect(health).toHaveTextContent('Vector search OK (98.5%)');
    expect(health).toHaveTextContent('Compartments · 64 active');
    expect(screen.getByRole('heading', { name: 'Vector index' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Digestion status' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Health' })).toBeInTheDocument();

    // Removed separate breakdown card and 3 dropdowns + sort dropdown
    expect(screen.queryByText('Notes & documents breakdown')).toBeNull();
    expect(screen.queryByLabelText('Filter by note type')).toBeNull();
    expect(screen.queryByLabelText('Filter by project or space')).toBeNull();
    expect(screen.queryByLabelText('Filter by author')).toBeNull();
    expect(screen.queryByLabelText('Sort breakdown table')).toBeNull();

    // Documents badge separated instead of flat-lined on 11,655 axis
    expect(screen.getByText(/Documents: 1/)).toBeInTheDocument();

    // Import event marker pill present on SVG chart
    expect(screen.getByText(/Import \(\+11,201\)/)).toBeInTheDocument();

    // Top 8 + Other (56) + Show all (64)
    const breakdownTable = screen.getByRole('table', { name: /Knowledge growth project breakdown/i });
    expect(within(breakdownTable).getByText('Other (56)')).toBeInTheDocument();
    expect(within(breakdownTable).getAllByRole('row')).toHaveLength(10); // 1 header + 8 top + 1 Other

    fireEvent.click(within(breakdownTable).getByRole('button', { name: 'Show all (64)' }));
    expect(within(breakdownTable).getAllByRole('row')).toHaveLength(65); // 1 header + 64 projects inside scroll container
    expect(screen.getByRole('button', { name: 'Show top 8' })).toBeInTheDocument();

    // Column header sorting works
    const projectHeaderBtn = within(breakdownTable).getByRole('button', { name: 'Project' });
    fireEvent.click(projectHeaderBtn);
    expect(projectHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending');

    // Clicking a row filters chart cleanly
    fireEvent.click(within(breakdownTable).getByRole('button', { name: /RelayHall Core/i }));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenLastCalledWith(
      expect.stringContaining('compartment=11111111-1111-4111-8111-000000000001'),
    ));

    // Single Break down by switch drives table: switching to Type (which lacks windowNewCount) omits +90d column
    fireEvent.click(screen.getByRole('radio', { name: 'Type' }));
    const typeTable = screen.getByRole('table', { name: /Knowledge growth type breakdown/i });
    expect(within(typeTable).queryByText('+90d')).toBeNull();
    expect(within(typeTable).getByText('Other (15)')).toBeInTheDocument();

    // Window 30d automatically sets granularity=day
    fireEvent.click(screen.getByRole('radio', { name: '30d' }));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenLastCalledWith(
      expect.stringMatching(/windowDays=30.*granularity=day|granularity=day.*windowDays=30/),
    ));

    // Clicking Unlinked items KPI tile opens Unlinked items dialog (never using type=orphan)
    fireEvent.click(screen.getByRole('button', { name: /Unlinked items: 47/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Unlinked items (47 estate)')).toBeInTheDocument();
    expect(await within(dialog).findByText('Unlinked Architecture Note')).toBeInTheDocument();
    const notesCalls = vi.mocked(authenticatedFetch).mock.calls
      .map((c) => String(c[0]))
      .filter((u) => u.includes('/knowledge-notes'));
    expect(notesCalls.some((u) => u.includes('connectivity=unlinked'))).toBe(true);
    expect(notesCalls.some((u) => u.includes('type=orphan'))).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Browse notes' }));
    expect(onOpenBrowseNotes).toHaveBeenCalledWith(RELAYBRAIN.id);

    const axeResults = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false } },
      resultTypes: ['violations'],
    });
    expect(axeResults.violations).toEqual([]);
  });

  test('renders wire parity own v3 payload cleanly and omits +90d when windowNewCount absent', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(ok({
      success: true,
      schemaVersion: 'rh.knowledge-source.content-statistics/1',
      sourceId: RELAYBRAIN.id,
      sourceName: 'RelayBrain Primary',
      audience: 'own',
      supported: true,
      indexComplete: true,
      indexUpdatedAt: '2026-12-09T03:45:00Z',
      readable: {
        notes: 11715,
        mocs: 210,
        documents: 640,
        wikilinkEdges: 9420,
        orphans: 12,
        compartments: 14,
        byTier: { shared: 3034, public: 0, groups: 0, projects: 7699, personal: 922, sources: 0, repositories: 18, other: 42 },
        byNoteType: { 'document-import': 220, 'relayhall-report-snapshot': 120 },
        growth: {
          granularity: 'day',
          windowDays: 90,
          priorBaselineTotal: 11660,
          buckets: [
            {
              bucketDate: '2026-12-08',
              newNotes: 41,
              newDocuments: 14,
              newTotal: 55,
              cumulativeNotes: 11075,
              cumulativeDocuments: 640,
              cumulativeTotal: 11715,
            },
          ],
          facets: {
            compartments: [
              { id: '66666666-6666-4666-8666-666666666666', label: 'Ops Team', kind: 'group', count: 42 },
              { id: '77777777-4777-4777-8777-777777777777', label: 'RelayHall Repo', kind: 'repository', count: 18 },
            ],
            noteTypes: [
              { key: 'relayhall-report-snapshot', label: 'Report snapshot', category: 'report', count: 120 },
            ],
            authors: [
              { key: 'cccccccc-3333-4333-8333-cccccccccccc', displayName: 'Paulina', count: 100 },
            ],
          },
        },
      },
      digestion: { available: true, digested: 635, working: 3, reviewPaused: 1, failed: 1 },
    }));

    const { container } = renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);

    await screen.findByText('Ops Team');
    expect(screen.getByText('group')).toBeInTheDocument();
    expect(screen.getByText('RelayHall Repo')).toBeInTheDocument();
    expect(screen.getByText('repository')).toBeInTheDocument();

    // +90d column removed when live BE omits windowNewCount
    const projectTable = screen.getByRole('table', { name: /Knowledge growth project breakdown/i });
    expect(within(projectTable).queryByText('+90d')).toBeNull();

    // Clicking row issues ?compartment=<id>
    fireEvent.click(screen.getByRole('button', { name: /RelayHall Repo/i }));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenLastCalledWith(
      expect.stringContaining('compartment=77777777-4777-4777-8777-777777777777'),
    ));

    // Switch Break down by to Author and verify author row appears
    fireEvent.click(screen.getByRole('radio', { name: 'Author' }));
    expect(screen.getByText('Paulina')).toBeInTheDocument();

    // Q8: strictly no estate-only System health, Vector index, or CAS storage
    expect(screen.queryByRole('region', { name: 'System health' })).toBeNull();
    expect(screen.queryByText(/Native vector index/i)).toBeNull();
    expect(screen.queryByText(/CAS storage/i)).toBeNull();

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
  });
});


describe('KnowledgeOverviewTab — E1549 Slice 2 All sources & RelayHall Board', () => {
  const ALL_SOURCES_PAYLOAD = {
    success: true,
    schemaVersion: 'rh.knowledge-source.content-statistics/1',
    mode: 'all',
    audience: 'estate',
    sources: [
      {
        sourceId: BOARD.id,
        sourceName: BOARD.name,
        inProcess: true,
        status: 'ok',
        summaryCount: 184,
        indexedShare: 1,
        searchEngine: 'pg_trgm',
        latestTotal: 180,
        windowAddedTotal: 22,
      },
      {
        sourceId: RELAYBRAIN.id,
        sourceName: RELAYBRAIN.name,
        inProcess: false,
        status: 'ok',
        summaryCount: 10529,
        notesCount: 10300,
        documentsCount: 229,
        indexedShare: 0.99,
        latestTotal: 10529,
        windowAddedTotal: 140,
      },
      {
        sourceId: OTHER.id,
        sourceName: OTHER.name,
        inProcess: false,
        status: 'unavailable',
        errorCode: 'SOURCE_UNAVAILABLE',
        errorMessage: 'External source unreachable',
        summaryCount: null,
        notesCount: null,
        documentsCount: null,
        indexedShare: null,
        latestTotal: null,
        windowAddedTotal: null,
      },
    ],
    combined: {
      sourcesTotal: 3,
      sourcesOnline: 2,
      sourcesUnsupported: 0,
      sourcesUnavailable: 1,
      externalSourcesTotal: 2,
      externalSourcesOnline: 1,
      externalSourcesUnavailable: 1,
      searchableObjects: 10700,
      boardReports: 42,
      boardReportsPinned: 8,
      boardReportsArchived: 4,
      boardTasks: 96,
      boardTasksOpen: 36,
      boardTasksCompleted: 60,
      boardProjects: 14,
      boardProjectsArchived: 2,
      boardSkills: 32,
      externalNotes: 10300,
      externalDocuments: 229,
      boardSearchCoverage: {
        engine: 'pg_trgm',
        extensionInstalled: true,
        readableIndexed: 170,
        overallCoverageRatio: 1,
      },
    },
    growth: {
      granularity: 'week',
      windowDays: 90,
      bucketDates: ['2026-11-23', '2026-11-30', '2026-12-07'],
      series: [
        {
          sourceId: BOARD.id,
          sourceName: BOARD.name,
          inProcess: true,
          status: 'ok',
          available: true,
          latestTotal: 180,
          windowAddedTotal: 22,
          buckets: [
            { bucketDate: '2026-11-23', newTotal: 5, cumulativeTotal: 163 },
            { bucketDate: '2026-11-30', newTotal: 7, cumulativeTotal: 170 },
            { bucketDate: '2026-12-07', newTotal: 10, cumulativeTotal: 180 },
          ],
        },
        {
          sourceId: RELAYBRAIN.id,
          sourceName: RELAYBRAIN.name,
          inProcess: false,
          status: 'ok',
          available: true,
          latestTotal: 10529,
          windowAddedTotal: 140,
          buckets: [
            { bucketDate: '2026-11-23', newTotal: 40, cumulativeTotal: 10429 },
            { bucketDate: '2026-11-30', newTotal: 50, cumulativeTotal: 10479 },
            { bucketDate: '2026-12-07', newTotal: 50, cumulativeTotal: 10529 },
          ],
        },
        {
          sourceId: OTHER.id,
          sourceName: OTHER.name,
          inProcess: false,
          status: 'unavailable',
          available: false,
          latestTotal: 0,
          windowAddedTotal: 0,
          buckets: [
            { bucketDate: '2026-11-23', newTotal: 0, cumulativeTotal: 0 },
            { bucketDate: '2026-11-30', newTotal: 0, cumulativeTotal: 0 },
            { bucketDate: '2026-12-07', newTotal: 0, cumulativeTotal: 0 },
          ],
        },
      ],
    },
  };

  const BOARD_PAYLOAD_ESTATE = {
    success: true,
    schemaVersion: 'rh.knowledge-source.content-statistics/1',
    sourceId: BOARD.id,
    sourceName: BOARD.name,
    inProcess: true,
    audience: 'estate',
    supported: true,
    board: {
      available: true,
      kpis: {
        reports: { active: 42, archived: 4, pinned: 8 },
        tasks: { active: 96, todo: 20, inProgress: 10, review: 4, completed: 60, stuck: 2 },
        projects: { active: 14, archived: 2 },
        skills: { total: 32 },
      },
      searchCoverage: {
        engine: 'pg_trgm',
        extensionInstalled: true,
        compartments: [
          { compartment: 'reports', readableCount: 40, indexedCount: 40, totalActiveCount: 40, coverageRatio: 1 },
          { compartment: 'tasks', readableCount: 96, indexedCount: 96, totalActiveCount: 96, coverageRatio: 1 },
          { compartment: 'skills', readableCount: 32, indexedCount: 32, totalActiveCount: 32, coverageRatio: 1 },
        ],
        indexes: [
          { name: 'idx_reports_title_trgm', table: 'reports', valid: true },
          { name: 'idx_tasks_title_trgm', table: 'tasks', valid: true },
        ],
        overallCoverageRatio: 1,
      },
      growth: {
        granularity: 'week',
        windowDays: 90,
        priorBaselineTotal: 158,
        buckets: [
          { bucketDate: '2026-11-23', newNotes: 6, newDocuments: 0, newTotal: 6, cumulativeNotes: 164, cumulativeDocuments: 0, cumulativeTotal: 164 },
          { bucketDate: '2026-12-07', newNotes: 16, newDocuments: 0, newTotal: 16, cumulativeNotes: 180, cumulativeDocuments: 0, cumulativeTotal: 180 },
        ],
        facets: {
          compartments: [{ id: '11111111-1111-4111-8111-111111111111', key: '11111111-1111-4111-8111-111111111111', label: 'Platform Ops', kind: 'base', count: 30, windowNewCount: 4 }],
          noteTypes: [{ key: 'task', label: 'Task', count: 96, windowNewCount: 12 }],
          authors: [{ key: 'paul', label: 'Paulina', displayName: 'Paulina', count: 44, windowNewCount: 7 }],
        },
      },
    },
  };

  test('defaults to All sources, renders 1 KPI row, multi-line growth chart, unavailable badge, and switches to Board overview', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/knowledge-source-content-statistics/all')) return ok(ALL_SOURCES_PAYLOAD);
      if (url.includes(`/knowledge-source-content-statistics/${BOARD.id}`)) return ok(BOARD_PAYLOAD_ESTATE);
      throw new Error('Unexpected fetch ' + url);
    });

    const onSourceChange = vi.fn();
    const { container } = renderWithRouter(
      <KnowledgeOverviewTab sources={[RELAYBRAIN, BOARD, OTHER]} sourcesLoaded={true} onSourceChange={onSourceChange} />,
    );

    expect(await screen.findByRole('heading', { name: 'Knowledge overview — All sources' })).toBeInTheDocument();
    expect(screen.getByLabelText('Source')).toHaveValue('all');
    const selectOptions = Array.from((screen.getByLabelText('Source') as HTMLSelectElement).options).map((o) => o.textContent);
    expect(selectOptions).toEqual(['All sources', 'Board (Board)', 'RelayBrain Primary', 'Secondary Notes']);

    const kpiRegion = screen.getByRole('region', { name: 'All sources summary metrics' });
    expect(kpiRegion).toHaveTextContent('10,700');
    expect(kpiRegion).toHaveTextContent('42');
    expect(kpiRegion).toHaveTextContent('96');
    expect(kpiRegion).toHaveTextContent('14');
    expect(kpiRegion).toHaveTextContent('10,529');
    expect(kpiRegion).toHaveTextContent('100%');

    // Growth chart has 1 line per available source + honest Unavailable pill
    const toggleGroup = screen.getByRole('group', { name: 'Toggle sources in growth chart' });
    expect(within(toggleGroup).getByRole('button', { name: /Board/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByText('Unavailable', { selector: '.knowledge-overview-status-chip' })).toHaveLength(2);

    // Open Board overview button switches cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Open Board overview' }));
    expect(await screen.findByRole('heading', { name: 'Board (Board)' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'RelayHall board metrics' })).toHaveTextContent('42');
    expect(screen.getByText('idx_reports_title_trgm')).toBeInTheDocument();
    expect(screen.getByText('Kind & status summary')).toBeInTheDocument();

    const axeResults = await axe.run(container);
    expect(axeResults.violations).toEqual([]);
  });

  test('keeps the growth readout in place before any hover and counts mirrored board items on RelayBrain', async () => {
    const payload = structuredClone(ALL_SOURCES_PAYLOAD);
    (payload.sources[1] as Record<string, unknown>).mirroredCount = 15;
    payload.sources[1].summaryCount = 10544;
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      if (String(input).includes('/knowledge-source-content-statistics/all')) return ok(payload);
      throw new Error('Unexpected fetch ' + String(input));
    });
    renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN, BOARD, OTHER]} sourcesLoaded={true} />);
    await screen.findByRole('heading', { name: 'Knowledge overview — All sources' });

    // The readout line exists before the pointer touches the chart, showing the latest bucket.
    const readout = document.querySelector('.knowledge-overview-growth-readout');
    expect(readout).not.toBeNull();
    expect(readout).toHaveTextContent(/^Latest \(/);
    expect(readout).toHaveTextContent('RelayBrain Primary 10,529 (+50)');

    const kpiRegion = screen.getByRole('region', { name: 'All sources summary metrics' });
    expect(kpiRegion).toHaveTextContent('10,700');
    expect(kpiRegion).toHaveTextContent('10,529');
    expect(kpiRegion).toHaveTextContent('10,300 notes · 1 unavailable');
    expect(screen.getByText(/10,300 notes · 229 docs · 15 board items · \+140 in 90d/)).toBeInTheDocument();
  });

  test('omits pg_index details and estate totals for own Board view (Q8)', async () => {
    const ownBoardPayload = {
      ...BOARD_PAYLOAD_ESTATE,
      audience: 'own',
      board: {
        ...BOARD_PAYLOAD_ESTATE.board,
        kpis: {
          ...BOARD_PAYLOAD_ESTATE.board.kpis,
          reports: { active: 4, pinned: 1 },
          projects: { active: 2 },
        },
        searchCoverage: {
          engine: 'pg_trgm',
          extensionInstalled: true,
          compartments: [
            { compartment: 'reports', readableCount: 4, indexedCount: 4 },
            { compartment: 'tasks', readableCount: 6, indexedCount: 6 },
            { compartment: 'skills', readableCount: 1, indexedCount: 1 },
          ],
        },
      },
    };
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok(ownBoardPayload));

    renderWithRouter(<KnowledgeOverviewTab sources={[BOARD]} sourcesLoaded={true} initialSourceId={BOARD.id} />);
    expect(await screen.findByText('Your readable view')).toBeInTheDocument();
    expect(screen.queryByText('idx_reports_title_trgm')).toBeNull();
    expect(screen.queryByText(/Estate active/)).toBeNull();
    expect(screen.getByText(/Live SQL search covers 11 readable objects/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Board-to-RelayBrain publication' })).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
  });
});

describe('Task 72ed3810 — Unlinked items predicate, scope pairing, pagination & pipeline separation', () => {
  test('pairs reader-scoped count with paginated mixed note/doc list on Estate overview, separates estate aggregate, and filters by project', async () => {
    const estatePayload = {
      success: true,
      schemaVersion: 'rh.knowledge-source.content-statistics/1',
      sourceId: RELAYBRAIN.id,
      sourceName: RELAYBRAIN.name,
      audience: 'estate',
      supported: true,
      broker: { reachable: false, asOf: null },
      native: {
        available: true,
        asOf: '2026-12-12T23:14:51Z',
        notes: {
          total: 11660,
          mocs: 140,
          documents: 5,
          links: 15345,
          orphans: 1233,
          compartments: 102,
          byNoteType: { note: 11520, moc: 140, document: 5 },
        },
        vectors: { available: true, activeGeneration: 'gen-1', modelId: 'bge-m3', dimensions: 1024, indexedItems: 11659, chunks: 48000, projections: 11659, metric: 'cosine', coverageRatio: 0.9993 },
        storage: { casObjects: 11665, casBytes: 120000000 },
        graphPredicateVersion: 'v3',
        growth: {
          granularity: 'day',
          windowDays: 30,
          priorBaselineTotal: 511,
          buckets: [
            { bucketDate: '2026-12-07', newNotes: 11150, newDocuments: 4, newTotal: 11154, cumulativeNotes: 11660, cumulativeDocuments: 5, cumulativeTotal: 11665 },
          ],
          facets: {
            compartments: [
              { id: '11111111-1111-4111-8111-000000000001', label: 'Project Alpha', kind: 'project', count: 400 },
            ],
            noteTypes: [
              { key: 'note', label: 'Note', count: 11520 },
              { key: 'document', label: 'Document', count: 5 },
            ],
            authors: [],
          },
        },
      },
      digestion: { available: true, digested: 3, working: 0, reviewPaused: 0, failed: 2 },
    };

    const ownPayload = {
      success: true,
      schemaVersion: 'rh.knowledge-source.content-statistics/1',
      sourceId: RELAYBRAIN.id,
      sourceName: RELAYBRAIN.name,
      audience: 'own',
      supported: true,
      indexComplete: true,
      indexUpdatedAt: '2026-12-12T23:14:51Z',
      readable: {
        notes: 42,
        mocs: 2,
        documents: 1,
        wikilinkEdges: 30,
        orphans: 3,
        compartments: 2,
        byTier: null,
        byNoteType: { note: 41, document: 1 },
      },
      digestion: { available: true, digested: 1, working: 0, reviewPaused: 0, failed: 0 },
    };

    const page1 = {
      ok: true,
      protocol_version: 2,
      status: 'list',
      sourceId: RELAYBRAIN.id,
      connectivity: 'unlinked',
      totalCount: 3,
      notesCount: 2,
      documentsCount: 1,
      graphPredicateVersion: 'v3',
      reasonBreakdown: { standalone: 1, unresolvedReferences: 1, unavailableTargets: 0, unlinkedImports: 1 },
      notes: [
        { handle: 'h-1', title: 'Standalone Note A', contentKind: 'docs', category: 'relaybrain:note-note', recordKind: 'note', noteType: 'note', compartment: { id: '11111111-1111-4111-8111-000000000001', label: 'Project Alpha' }, snippet: 'Stand-alone.' },
        { handle: 'h-2', title: 'Uploaded Spec PDF', contentKind: 'docs', category: 'relaybrain:document', recordKind: 'document', noteType: 'document', compartment: { id: '11111111-1111-4111-8111-000000000001', label: 'Project Alpha' } },
      ],
      truncated: true,
      after: 'sealed-cursor-page-1',
      retrieval: { status: 'complete', reasons: [] },
    };

    const page2 = {
      ok: true,
      protocol_version: 2,
      status: 'list',
      sourceId: RELAYBRAIN.id,
      connectivity: 'unlinked',
      totalCount: 3,
      notesCount: 2,
      documentsCount: 1,
      graphPredicateVersion: 'v3',
      notes: [
        { handle: 'h-3', title: 'Imported Note C', contentKind: 'docs', category: 'relaybrain:note-note', recordKind: 'note', noteType: 'note', compartment: { id: '11111111-1111-4111-8111-000000000001', label: 'Project Alpha' } },
      ],
      truncated: false,
      retrieval: { status: 'complete', reasons: [] },
    };

    vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/knowledge-source-content-statistics/') && u.includes('audience=own')) return ok(ownPayload);
      if (u.includes('/knowledge-source-content-statistics/')) return ok(estatePayload);
      if (u.includes('/knowledge-notes') && u.includes('after=sealed-cursor-page-1')) return ok(page2);
      if (u.includes('/knowledge-notes')) return ok(page1);
      throw new Error('Unexpected URL ' + u);
    });

    const onOpenBrowseNotes = vi.fn();
    const { container } = renderWithRouter(
      <KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} onOpenBrowseNotes={onOpenBrowseNotes} />,
    );

    const pipelineCard = await screen.findByRole('heading', { name: /Indexing, publication, digestion & graph connectivity/i });
    expect(pipelineCard).toBeInTheDocument();
    expect(screen.getByText('Board-to-RelayBrain publication')).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Inspect unlinked items & reasons/i }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('3 readable')).toBeInTheDocument();
    expect(within(dialog).getByText('1,233 unlinked')).toBeInTheDocument();
    expect(within(dialog).getByText(/11,660 notes \+ 5 documents = 11,665 live records/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Never infer that a smaller readable list/)).toBeInTheDocument();
    expect(within(dialog).getByText('Standalone Note A')).toBeInTheDocument();
    expect(within(dialog).getByText('Uploaded Spec PDF')).toBeInTheDocument();

    // Load more unlinked items via sealed cursor
    fireEvent.click(within(dialog).getByRole('button', { name: /Load more unlinked items/i }));
    expect(await within(dialog).findByText('Imported Note C')).toBeInTheDocument();

    // Filter by Project breakdown chip
    fireEvent.click(within(dialog).getByRole('button', { name: /Project Alpha/i }));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledWith(
      expect.stringContaining('compartment=11111111-1111-4111-8111-000000000001'),
    ));

    // Switch breakdown tabs and guided MOC review
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Import date' }));
    expect(within(dialog).getByText(/2026-12-07/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: /Guided MOC review/i }));
    expect(onOpenBrowseNotes).toHaveBeenCalledWith(RELAYBRAIN.id, 'moc');

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
  });

  test('handles unsupported connectivity list cleanly (never fakes 0 from type=orphan)', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/knowledge-notes')) {
        return {
          ok: false,
          status: 403,
          json: async () => ({ success: false, refused: 'not_supported', code: 'not_supported' }),
        } as Response;
      }
      return ok(OWN_PAYLOAD);
    });

    renderWithRouter(<KnowledgeOverviewTab sources={[RELAYBRAIN]} sourcesLoaded={true} initialSourceId={RELAYBRAIN.id} />);
    fireEvent.click(await screen.findByRole('button', { name: /Readable unlinked items: 14/i }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/connectivity=unlinked.*not declared by this source version yet/i)).toBeInTheDocument();
    expect(within(dialog).getByText('14 readable')).toBeInTheDocument();
  });
});
