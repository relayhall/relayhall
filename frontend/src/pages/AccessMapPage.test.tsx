// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AccessMapPage } from './AccessMapPage';

const mockUseMyPrincipal = vi.fn();
const mockFetch = vi.fn();

vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mockUseMyPrincipal(),
}));

vi.mock('../utils/auth', () => ({
  authenticatedFetch: (...args: unknown[]) => mockFetch(...args),
}));

vi.mock('../components/knowledge/knowledgeGraphWorkerClient', () => ({
  KnowledgeGraphWorkerClient: class {
    submit() {
      return { seq: 1, result: Promise.resolve({ positions: [], ticksRun: 0, durationMs: 0 }), cancel: () => {} };
    }
    dispose() {}
  },
}));

describe('AccessMapPage', () => {
  afterEach(() => {
    cleanup();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseMyPrincipal.mockReturnValue({
      me: { id: '11111111-1111-4111-8111-111111111111', handle: 'alice', displayName: 'Alice', role: 'admin' },
      scopes: ['principals:read', 'root'],
      settingsSurfaces: { menus: [] },
      loading: false,
      failed: false,
      reload: vi.fn(),
    });
  });

  it('renders accessible tree list view, compartment label-only chips (no UUID links), +24 paging, Why & root-only Simulate', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} };
    const compId = 'knowledge-compartment:33333333-3333-4333-8333-333333333333';
    const compNode = {
      id: compId,
      kind: 'knowledge-compartment',
      label: 'Compartment: Alpha',
      status: 'active',
      attrs: { tier: 'owner' },
    };

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/neighbours') && url.includes(encodeURIComponent(compId))) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            node: compNode,
            nodes: [],
            edges: [
              {
                id: `knowledge-attached:${compId}->label:sub1`,
                kind: 'knowledge-attached',
                from: compId,
                to: 'label:sub1',
                attrs: {
                  edgeRole: 'compartment-grant',
                  navigable: false,
                  subject: { subjectKindLabel: 'Group', label: 'Secret Squad', operation: 'write', navigable: false },
                },
              },
            ],
            nextCursor: null,
            projection: 'self',
            evaluatedAt: '2026-11-27T00:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [grpNode, compNode],
            edges: [
              { id: 'member-of:a->g', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} },
              { id: 'owns:a->c', kind: 'owns', from: aliceNode.id, to: compId, attrs: {} },
            ],
            nextCursor: 'page2',
            projection: 'root',
            evaluatedAt: '2026-11-27T00:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/why')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            verdicts: [{ action: 'read', allowed: true, bases: ['group-owner'], nominatedBy: [{ source: 'group-owner', edgeId: 'e1', fromNodeId: grpNode.id, toNodeId: 'task:44444444-4444-4444-8444-444444444444', label: 'Owning group' }] }],
            boardWide: { readableByEveryAuthenticatedPrincipal: false, administratorRoles: ['admin'], rootSentinel: 'root' },
            semantics: 'Active-only map',
          }),
        };
      }
      return { ok: false, json: async () => ({ message: 'Unexpected URL' }) };
    });

    render(
      <MemoryRouter initialEntries={['/admin/access-map?view=list']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('[account] Alice')).toBeInTheDocument();
    });
    expect(screen.getByText('[group] Core Eng')).toBeInTheDocument();
    expect(screen.getByText('Load more')).toBeInTheDocument();

    // Expand compartment to verify label-only chip (no navigable UUID link)
    fireEvent.click(screen.getByLabelText('Expand Compartment: Alpha'));
    expect(await screen.findByText('Group: Secret Squad (write)')).toBeInTheDocument();

    // Focused account Alice reveals Why panel right away; test Why explanation
    expect(await screen.findByRole('heading', { name: /Why can this principal reach/i })).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('task:<uuid>'), {
      target: { value: 'task:44444444-4444-4444-8444-444444444444' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Explain why' }));
    expect(await screen.findByText(/group-owner/)).toBeInTheDocument();

    // Selecting Group tile reveals Simulate group membership panel for root login session
    fireEvent.click(screen.getByText('[group] Core Eng'));
    expect(await screen.findByRole('heading', { name: /Simulate new member/i })).toBeInTheDocument();
  });

  it('hides the root-only Simulate panel when caller lacks root scope', async () => {
    mockUseMyPrincipal.mockReturnValue({
      me: { id: '11111111-1111-4111-8111-111111111111', handle: 'bob', displayName: 'Bob', role: 'user' },
      scopes: ['principals:read'],
      settingsSurfaces: { menus: [] },
      loading: false,
      failed: false,
      reload: vi.fn(),
    });
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        node: { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} },
        nodes: [],
        edges: [],
        nextCursor: null,
        projection: 'directory',
        evaluatedAt: '2026-11-27T00:00:00Z',
        semantics: 'Active-only map',
      }),
    });

    render(
      <MemoryRouter initialEntries={['/admin/access-map?centre=group:22222222-2222-4222-8222-222222222222&view=list']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('[group] Core Eng')).toBeInTheDocument();
    });
    expect(screen.queryByRole('heading', { name: /Simulate new member/i })).not.toBeInTheDocument();
  });

  it('hydrates ?centre, ?open, and ?focus from URL search params on initial mount', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} };
    const taskNode = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Hydrated Task', status: 'todo', attrs: {} };

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes(encodeURIComponent(grpNode.id))) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            node: grpNode,
            nodes: [taskNode],
            edges: [{ id: 'owns:g->t', kind: 'owns', from: grpNode.id, to: taskNode.id, attrs: {} }],
            nextCursor: null,
            projection: 'root',
            evaluatedAt: '2026-11-27T00:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          node: aliceNode,
          nodes: [grpNode],
          edges: [{ id: 'member-of:a->g', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} }],
          nextCursor: null,
          projection: 'root',
          evaluatedAt: '2026-11-27T00:00:00Z',
          semantics: 'Active-only map',
        }),
      };
    });

    render(
      <MemoryRouter
        initialEntries={[
          `/admin/access-map?centre=${aliceNode.id}&open=${grpNode.id}&focus=${taskNode.id}&view=list`,
        ]}
      >
        <AccessMapPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Hydrated Task' })).toBeInTheDocument();
  });
});
