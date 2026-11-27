// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, test, expect, afterEach, describe } from 'vitest';
import { KnowledgeOverviewTab } from './KnowledgeOverviewTab';
import { selectPreferredOverviewSource } from './knowledgeOverview';
import type { KnowledgeSource } from './knowledgeModel';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const BOARD: KnowledgeSource = { id: '00000000-0000-4000-8000-0000000000b0', name: 'Board', slug: 'board', claimsMode: 'none', inProcess: true };
const OTHER: KnowledgeSource = { id: '22222222-2222-4222-8222-222222222222', name: 'Secondary Notes', slug: 'notes', claimsMode: 'asserted', inProcess: false };
const PROD: KnowledgeSource = { id: '9540495c-426d-4864-8d1c-fe54efa922aa', name: 'RelayBrain PROD', slug: 'relaybrain', claimsMode: 'asserted', inProcess: false };

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

const ESTATE_PAYLOAD = {
  success: true,
  schemaVersion: 'rh.knowledge-source.content-statistics/1',
  sourceId: PROD.id,
  sourceName: PROD.name,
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
  sourceId: PROD.id,
  sourceName: PROD.name,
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

describe('selectPreferredOverviewSource', () => {
  test('prefers RelayBrain PROD over other external sources and board', () => {
    expect(selectPreferredOverviewSource([BOARD, OTHER, PROD])?.id).toBe(PROD.id);
    expect(selectPreferredOverviewSource([BOARD, OTHER])?.id).toBe(OTHER.id);
    expect(selectPreferredOverviewSource([BOARD, OTHER], OTHER.id)?.id).toBe(OTHER.id);
  });
});

describe('KnowledgeOverviewTab', () => {
  test('renders full estate Second Brain panels matching the layout and refreshes on click', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(ok(ESTATE_PAYLOAD));
    render(<KnowledgeOverviewTab sources={[BOARD, OTHER, PROD]} sourcesLoaded={true} />);

    // Defaults to RelayBrain PROD
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledWith(expect.stringContaining(PROD.id)));

    // 6 health pills
    const health = screen.getByRole('region', { name: 'System health' });
    expect(health).toHaveTextContent('Broker OK');
    expect(health).toHaveTextContent('LiveSync OK');
    expect(health).toHaveTextContent('Backup OK');
    expect(health).toHaveTextContent('Restore test OK');
    expect(health).toHaveTextContent('Privacy canary clean');
    expect(health).toHaveTextContent('Git snapshot OK');

    // 6 KPI cards
    const kpis = screen.getByRole('region', { name: 'Key metrics' });
    expect(kpis).toHaveTextContent('10,529');
    expect(kpis).toHaveTextContent('109,303');
    expect(kpis).toHaveTextContent('0.752');
    expect(kpis).toHaveTextContent('0.914');
    expect(kpis).toHaveTextContent('352.5 MB');
    expect(kpis).toHaveTextContent('2.2 GB / 31.5 GB');

    // Notes by source & save tier
    expect(screen.getByText('clawboard')).toBeInTheDocument();
    expect(screen.getByText('nim-archive')).toBeInTheDocument();
    expect(screen.getAllByText('personal (all users)').length).toBeGreaterThanOrEqual(2);

    // Vector collection table
    const vectorTable = screen.getByRole('table', { name: 'Vector index per collection' });
    expect(within(vectorTable).getByText('kf_shared')).toBeInTheDocument();
    expect(within(vectorTable).getByText('kf_public')).toBeInTheDocument();
    expect(within(vectorTable).getByText('kf_groups')).toBeInTheDocument();

    // Ingestion pipelines + digestion counters
    const pipeTable = screen.getByRole('table', { name: 'Ingestion pipelines' });
    expect(within(pipeTable).getByText('ClawBoard connector')).toBeInTheDocument();
    expect(screen.getByText('Paused for Review')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();

    // Vault health & notes over time chart
    expect(screen.getByText('broken links')).toBeInTheDocument();
    expect(screen.getByText(/10,510 notes scanned/)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Notes over time chart/ })).toBeInTheDocument();

    // Source selector switches source & Refresh re-fetches
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: OTHER.id } });
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledWith(expect.stringContaining(OTHER.id)));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(3));
  });

  test('renders scoped own audience cleanly without faking estate metrics', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok(OWN_PAYLOAD));
    render(<KnowledgeOverviewTab sources={[PROD]} sourcesLoaded={true} />);

    expect(await screen.findByText('Your readable view')).toBeInTheDocument();
    const ownKpis = screen.getByRole('region', { name: 'Your readable metrics' });
    expect(ownKpis).toHaveTextContent('420');
    expect(ownKpis).toHaveTextContent('18');
    expect(ownKpis).toHaveTextContent('1,120');
    expect(screen.getByText('personal (yours)')).toBeInTheDocument();
    expect(screen.getByText('Your Document Digestion Status')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'System health' })).toBeNull();
    expect(screen.queryByText('CouchDB vault size')).toBeNull();
  });

  test('degrades cleanly on broker.reachable: false, supported: false, and 503 error without fake zeros', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok({
      ...ESTATE_PAYLOAD,
      broker: { reachable: false, asOf: null },
    }));
    const { rerender } = render(<KnowledgeOverviewTab sources={[PROD]} sourcesLoaded={true} />);
    expect(await screen.findByText('Broker DOWN')).toBeInTheDocument();
    expect(screen.getByText(/broker is currently unreachable/i)).toBeInTheDocument();
    expect(screen.queryByText('Notes in the vault')).toBeNull();
    expect(screen.getByText('Document Digestion Status')).toBeInTheDocument();

    vi.mocked(authenticatedFetch).mockResolvedValueOnce(ok({
      success: true,
      sourceId: BOARD.id,
      sourceName: BOARD.name,
      audience: 'estate',
      supported: false,
    }));
    rerender(<KnowledgeOverviewTab sources={[BOARD]} sourcesLoaded={true} />);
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
});
