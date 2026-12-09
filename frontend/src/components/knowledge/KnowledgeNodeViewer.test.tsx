// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import {
  classifyEdgeDirectionForSelection,
  createDefaultMapLayerFilters,
  edgeMatchesLayerFilter,
} from './knowledgeGraph';
import { KnowledgeGraphFiltersPopover } from './KnowledgeGraphFiltersPopover';
import { KnowledgeNodeViewerRelations } from './KnowledgeNodeViewer';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SRC = '00000000-0000-4000-8000-00000000f146';

function respond(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('F14 Line 6: KnowledgeNodeViewerRelations + KnowledgeGraphFiltersPopover', () => {
  it('renders Shown tab immediately, lazily loads paginated Outgoing & Backlinks via protocol-2, and passes axe', async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/knowledge-contents/links') && !url.includes('after=')) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'links',
          sourceId: SRC,
          start: {
            handle: 'kh.seed',
            title: 'Architecture',
            contentKind: 'docs',
            category: 'relaybrain:note-architecture',
            compartment: { id: 'c1', label: 'Core' },
          },
          links: [
            {
              handle: 'kh.out.1',
              noteId: 'nid_out_1',
              title: 'Native PG 0029',
              raw: '0029_native_notes',
              contentKind: 'docs',
              category: 'relaybrain:note-architecture',
              compartment: { id: 'c1', label: 'Core' },
            },
          ],
          truncated: true,
          after: 'cur.out.1',
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.includes('/knowledge-contents/links') && url.includes('after=cur.out.1')) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'links',
          sourceId: SRC,
          start: {
            handle: 'kh.seed',
            title: 'Architecture',
            contentKind: 'docs',
            category: 'relaybrain:note-architecture',
            compartment: { id: 'c1', label: 'Core' },
          },
          links: [
            {
              handle: 'kh.out.2',
              noteId: 'nid_out_2',
              title: 'Sealed Handles',
              contentKind: 'docs',
              category: 'relaybrain:note-note',
              compartment: { id: 'c1', label: 'Core' },
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      if (url.includes('/knowledge-contents/backlinks')) {
        return respond(200, {
          success: true,
          protocol_version: 2,
          status: 'backlinks',
          sourceId: SRC,
          backlinks: [
            {
              handle: 'kh.back.1',
              noteId: 'nid_back_1',
              title: 'Cutover Runbook',
              contentKind: 'docs',
              category: 'relaybrain:note-howto',
              compartment: { id: 'c1', label: 'Core' },
            },
          ],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const onSelectShownNode = vi.fn();
    const onQuickPeekPeer = vi.fn();

    const { container } = render(
      <MemoryRouter>
        <KnowledgeNodeViewerRelations
          sourceId={SRC}
          nodeHandle="kh.seed"
          supportsLinks
          supportsBacklinks
          references={[
            {
              kind: 'task',
              id: '1fd5de08-3a17-4e98-84bb-745191aede52',
              revision: 'abc1234',
              title: 'F14 Knowledge Views',
              status: 'in-progress',
              subtaskCount: 7,
              completedSubtaskCount: 5,
            },
          ]}
          shownConnections={[
            {
              id: 'n-back-1',
              handle: 'kh.back.1',
              title: 'Cutover Runbook',
              direction: 'links here',
            },
          ]}
          shownConnectionsTitle="Shown links"
          onSelectShownNode={onSelectShownNode}
          onQuickPeekPeer={onQuickPeekPeer}
        />
      </MemoryRouter>,
    );

    // Zero network requests before switching to Outgoing or Backlinks
    expect(authenticatedFetch).not.toHaveBeenCalled();
    expect(screen.getByText(/F14 Knowledge Views/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cutover Runbook' })).toBeInTheDocument();

    // Switch to Outgoing -> fetches first page
    fireEvent.click(screen.getByRole('tab', { name: 'Outgoing' }));
    await waitFor(() => expect(screen.getByText('Native PG 0029')).toBeInTheDocument());
    expect(screen.getByText('via [[0029_native_notes]]')).toBeInTheDocument();

    // Paginate Outgoing
    fireEvent.click(screen.getByRole('button', { name: 'Show more outgoing' }));
    await waitFor(() => expect(screen.getByText('Sealed Handles')).toBeInTheDocument());

    // Quick peek peer from Outgoing
    fireEvent.click(screen.getByRole('button', { name: 'Quick peek: Native PG 0029' }));
    expect(onQuickPeekPeer).toHaveBeenCalledWith({
      handle: 'kh.out.1',
      title: 'Native PG 0029',
    });

    // Switch to Backlinks -> fetches incoming citations + Locate on map
    fireEvent.click(screen.getByRole('tab', { name: 'Backlinks' }));
    await waitFor(() => expect(screen.getByText('Cutover Runbook')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Locate on map' }));
    expect(onSelectShownNode).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'n-back-1', handle: 'kh.back.1' }),
    );

    const a11yResults = await axe.run(container);
    expect(a11yResults.violations).toEqual([]);
  });

  it('toggles node-kind and edge-direction filters and resets cleanly', () => {
    const onChange = vi.fn();
    render(
      <KnowledgeGraphFiltersPopover
        filters={createDefaultMapLayerFilters()}
        onChange={onChange}
        showClusterLayer
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Filters: all layers/i }));
    fireEvent.click(screen.getByLabelText('Incoming backlinks'));

    expect(onChange).toHaveBeenCalledTimes(1);
    const updated = onChange.mock.calls[0][0];
    expect(updated.edges.backlink).toBe(false);
    expect(edgeMatchesLayerFilter('backlink', updated.edges)).toBe(false);
    expect(edgeMatchesLayerFilter('outgoing', updated.edges)).toBe(true);

    expect(classifyEdgeDirectionForSelection({ fromId: 'a', toId: 'b' }, 'b', false)).toBe(
      'backlink',
    );
    expect(classifyEdgeDirectionForSelection({ fromId: 'b', toId: 'a' }, 'b', true)).toBe(
      'mutual',
    );
    expect(classifyEdgeDirectionForSelection({ fromId: 'b', toId: 'a' }, 'b', false)).toBe(
      'outgoing',
    );
  });
});
