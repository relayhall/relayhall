// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AccessMapPage } from './AccessMapPage';
import { chooseIdentityValue, identityValues } from '../components/principals/identityPickerTestUtils';

const mockUseMyPrincipal = vi.fn();
const mockUsePrincipals = vi.fn();
const mockFetch = vi.fn();

vi.mock('../hooks/usePrincipals', () => ({
  useMyPrincipal: () => mockUseMyPrincipal(),
  usePrincipals: () => mockUsePrincipals(),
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
    mockUsePrincipals.mockReturnValue({ principals: [], byId: new Map(), byHandle: new Map(), loading: false, failed: false });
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
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: grpNode, categories: [], projection: 'root', evaluatedAt: '2026-12-02T04:15:00', semantics: 'Active-only map' }) };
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

  it('AM2-8: allows non-root callers to open Simulate change, refuses S1 failures without Apply, and shows gives mode when authorized', async () => {
    mockUseMyPrincipal.mockReturnValue({
      me: { id: '11111111-1111-4111-8111-111111111111', handle: 'bob', displayName: 'Bob', role: 'user' },
      scopes: ['principals:read'],
      settingsSurfaces: { menus: [] },
      loading: false,
      failed: false,
      reload: vi.fn(),
    });
    let allowSim = false;
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/simulate/summary')) {
        if (!allowSim) {
          return {
            ok: false,
            status: 403,
            json: async () => ({ code: 'ROOT_SESSION_REQUIRED', message: 'Adding a member to a Group requires root' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            change: {
              kind: 'membership',
              group: { groupId: '22222222-2222-4222-8222-222222222222', name: 'Core Eng' },
              tier: 'edit',
              candidate: { principalId: null, label: 'Blank standard Account template', template: 'standard' },
            },
            mode: 'gives',
            canApply: true,
            numbersOnly: false,
            perType: [{ type: 'task', count: 5 }],
            actions: ['read', 'write'],
            semantics: 'Active-only map',
            evaluatedAt: '2026-12-02T09:00:00Z',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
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
      };
    });

    render(
      <MemoryRouter initialEntries={['/admin/access-map?centre=group:22222222-2222-4222-8222-222222222222&view=list']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('[group] Core Eng')).toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: /Simulate change/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }));
    expect(await screen.findByText('Adding a member to a Group requires root')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();

    allowSim = true;
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }));
    expect(await screen.findByTestId('access-map-simulation-banner')).toHaveTextContent('Simulation — nothing has changed');
    expect(screen.getByTestId('access-map-simulation-mode')).toHaveTextContent('What this change gives');
    // Blank template cannot hand off directly to a write route without a concrete candidate UUID
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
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

  it('E1233: shows a timeout as a timeout and an evaluation failure as fail-closed', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 504,
      json: async () => {
        throw new SyntaxError('gateway timeout page is not JSON');
      },
    });
    render(
      <MemoryRouter initialEntries={['/admin/access-map?view=list']}>
        <AccessMapPage />
      </MemoryRouter>,
    );
    const timeoutAlert = await screen.findByRole('alert');
    expect(timeoutAlert).toHaveAttribute('data-failure-kind', 'timeout');
    expect(timeoutAlert).toHaveTextContent(/Timed out: .*not a refusal/);
    expect(timeoutAlert).not.toHaveTextContent(/fails closed/);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({ success: false, code: 'ACCESS_MAP_FAILED', message: 'The access map could not evaluate this read; it fails closed' }),
    });
    // The raw kind:id form sits behind the Filters disclosure.
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open node' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveAttribute('data-failure-kind', 'evaluation');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/^Evaluation failed: .*fails closed\.$/);
  });

  it('E1233 row 2: picks the seed by name from the identity picker and from the access-respecting search', async () => {
    const people = [
      { id: '11111111-1111-4111-8111-111111111111', kind: 'human', handle: 'alice', displayName: 'Alice', status: 'active' },
      { id: '55555555-5555-4555-8555-555555555555', kind: 'service', handle: 'alice-laptop', displayName: 'Alice laptop', status: 'active', parentPrincipalId: '11111111-1111-4111-8111-111111111111' },
      { id: '66666666-6666-4666-8666-666666666666', kind: 'group', handle: 'group:core', displayName: 'Core', status: 'active' },
    ];
    mockUsePrincipals.mockReturnValue({ principals: people, byId: new Map(), byHandle: new Map(), loading: false, failed: false });
    const neighbours = (nodeId: string, kind: string, label: string) => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        node: { id: nodeId, kind, label, status: 'active', attrs: {} },
        nodes: [],
        edges: [],
        nextCursor: null,
        projection: 'root',
        evaluatedAt: '2026-11-30T00:00:00Z',
        semantics: 'Active-only map',
      }),
    });
    const urls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      urls.push(url);
      if (url.includes('/access-map/search?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            truncated: false,
            nodes: [{ id: 'skill:77777777-7777-4777-8777-777777777777', kind: 'skill', label: 'Release notes', status: 'active', attrs: {} }],
          }),
        };
      }
      if (url.includes(encodeURIComponent('connector:55555555-5555-4555-8555-555555555555'))) {
        return neighbours('connector:55555555-5555-4555-8555-555555555555', 'connector', 'Alice laptop');
      }
      if (url.includes(encodeURIComponent('skill:77777777-7777-4777-8777-777777777777'))) {
        return neighbours('skill:77777777-7777-4777-8777-777777777777', 'skill', 'Release notes');
      }
      return neighbours('account:11111111-1111-4111-8111-111111111111', 'account', 'Alice');
    });

    render(
      <MemoryRouter initialEntries={['/admin/access-map?view=list']}>
        <AccessMapPage />
      </MemoryRouter>,
    );
    await screen.findByText('[account] Alice');

    // Principals: the shared identity picker; Groups are not offered there (the search finds them).
    const trigger = screen.getByRole('button', { name: /Centre on/ });
    expect(identityValues(trigger)).toEqual([
      '11111111-1111-4111-8111-111111111111',
      '55555555-5555-4555-8555-555555555555',
    ]);
    chooseIdentityValue(trigger, '55555555-5555-4555-8555-555555555555');
    expect(await screen.findByText('[connector] Alice laptop')).toBeInTheDocument();

    // Everything else: search by name, then pick a result.
    fireEvent.change(screen.getByLabelText('Find group, task or connector'), { target: { value: 'release' } });
    const result = await screen.findByRole('option', { name: /Skill\s*Release notes/i }, { timeout: 2000 });
    expect(result).not.toHaveTextContent('[skill]');
    expect(urls.some((u) => u.includes('/access-map/search?q=release'))).toBe(true);
    fireEvent.click(result);
    expect(await screen.findByText('[skill] Release notes')).toBeInTheDocument();
    expect(urls.some((u) => u.includes(encodeURIComponent('skill:77777777-7777-4777-8777-777777777777')))).toBe(true);
  });


  it('AM2-3: renders left-to-right pipeline columns, Group containers (<=8 chips + N more), category + chips, 500+ confirm, close/reopen cache, 2000 cap & permission-gated links', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} };
    const taskNode = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Ship Map', status: 'todo', attrs: {} };
    const report1 = { id: 'report:55555555-5555-4555-8555-555555555551', kind: 'report', label: 'Audit 1', status: 'active', attrs: {} };

    let reportFetches = 0;
    mockFetch.mockImplementation(async (url: string, _init?: RequestInit) => {
      if (url.includes('/access-map/categories') && url.includes(encodeURIComponent(aliceNode.id))) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"cat-v1"' }),
          json: async () => ({
            success: true,
            node: aliceNode,
            categories: [
              { category: 'report-of', edgeKind: 'report-of', label: 'Reports', nodeKinds: ['report'], count: 650, truncatedCount: false },
              { category: 'member-of', edgeKind: 'member-of', label: 'Groups', nodeKinds: ['group'], count: 3, truncatedCount: false },
            ],
            projection: 'root',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('edges=report-of')) {
        reportFetches += 1;
        const isFirstPage = !url.includes('cursor=');
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"rep-v1"' }),
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: isFirstPage
              ? [report1]
              : [{ id: 'report:55555555-5555-4555-8555-555555555552', kind: 'report', label: 'Audit 2', status: 'active', attrs: {} }],
            edges: isFirstPage
              ? [{ id: `report-of:${aliceNode.id}->${report1.id}`, kind: 'report-of', from: aliceNode.id, to: report1.id, attrs: {} }]
              : [{ id: `report-of:${aliceNode.id}->report:55555555-5555-4555-8555-555555555552`, kind: 'report-of', from: aliceNode.id, to: 'report:55555555-5555-4555-8555-555555555552', attrs: {} }],
            nextCursor: isFirstPage ? 'rep-cursor-2' : null,
            projection: 'root',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"nbr-v1"' }),
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [grpNode, taskNode],
            edges: [
              { id: 'member-of:a->g', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} },
              { id: 'owns:a->t', kind: 'owns', from: aliceNode.id, to: taskNode.id, attrs: {} },
            ],
            nextCursor: null,
            projection: 'root',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ message: 'Unexpected URL' }) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/admin/access-map?view=canvas']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Directional map:/)).toBeInTheDocument();
    expect(await screen.findByText('as of 04:15')).toBeInTheDocument();

    // Directional tile branch shows formatted count and expands first page
    const reportsBranchBtn = await screen.findByRole('button', { name: /Expand Reports \(outgoing, 650\)/ });
    fireEvent.click(reportsBranchBtn);
    expect(await screen.findByRole('link', { name: 'Open report Audit 1' })).toBeInTheDocument();
    expect(reportFetches).toBe(1);

    // Load all above 500 asks for confirmation
    const loadAllBtn = await screen.findByRole('button', { name: /Load all 649/ });
    fireEvent.click(loadAllBtn);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Load 649 Reports? Large loads can make the page slow.');
    expect(within(dialog).getByRole('button', { name: 'Load 10 instead' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Load all' }));
    expect(await screen.findByRole('link', { name: 'Open report Audit 2' })).toBeInTheDocument();
    const fetchesBeforeFold = reportFetches;

    // Fold removes report tiles while keeping branch count; re-expand restores from session cache
    fireEvent.click(screen.getByRole('button', { name: /Fold Reports \(outgoing, 650\)/ }));
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Open report Audit 1' })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Expand Reports \(outgoing, 650\)/ }));
    expect(await screen.findByRole('link', { name: 'Open report Audit 1' })).toBeInTheDocument();
    expect(reportFetches).toBe(fetchesBeforeFold);

    // Verify kind pills pair icon + label (not colour alone) and admin links work
    expect(container.querySelectorAll('.access-map-kind-pill svg').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Open account Alice' })[0]).toHaveAttribute(
      'href',
      '/admin/identities?identity=11111111-1111-4111-8111-111111111111',
    );
    expect(screen.getByRole('link', { name: 'Open task Ship Map' })).toHaveAttribute(
      'href',
      '/tasks/44444444-4444-4444-8444-444444444444',
    );
  });

  it('AM2-3: hides admin links for non-admin viewers and renders MapAggregateCard beyond 2,000 tiles', async () => {
    mockUseMyPrincipal.mockReturnValue({
      me: { id: '11111111-1111-4111-8111-111111111111', handle: 'member', displayName: 'Member', role: 'viewer' },
      scopes: ['tasks:read', 'reports:read'],
      settingsSurfaces: null,
      loading: false,
      failed: false,
      reload: vi.fn(),
    });
    const seedNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Member', status: 'active', attrs: {} };
    const manyTasks = Array.from({ length: 2015 }, (_, idx) => ({
      id: `task:44444444-4444-4444-8444-${String(idx).padStart(12, '0')}`,
      kind: 'task',
      label: `Task ${idx}`,
      status: idx % 5 === 0 ? 'completed' : 'todo',
      attrs: {},
    }));
    const manyEdges = manyTasks.map((t, idx) => ({
      id: `owns:m->t${idx}`,
      kind: 'owns',
      from: seedNode.id,
      to: t.id,
      attrs: {},
    }));

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: seedNode,
            categories: [{ category: 'owns', edgeKind: 'owns', label: 'Owns', nodeKinds: ['task'], count: 2015, truncatedCount: false }],
            projection: 'self',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('edges=owns')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: seedNode,
            nodes: url.includes('cursor=') ? manyTasks.slice(10) : manyTasks.slice(0, 10),
            edges: url.includes('cursor=') ? manyEdges.slice(10) : manyEdges.slice(0, 10),
            nextCursor: url.includes('cursor=') ? null : 'owns-p2',
            projection: 'self',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          node: seedNode,
          nodes: [],
          edges: [],
          nextCursor: null,
          projection: 'self',
          evaluatedAt: '2026-12-02T04:15:00',
          semantics: 'Active-only map',
        }),
      };
    });

    render(
      <MemoryRouter initialEntries={['/admin/access-map?view=canvas']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await screen.findByRole('button', { name: /Expand Owns \(outgoing, 2,015\)/ });
    // Non-admin viewer does NOT get a dead link to /admin/identities
    expect(screen.queryByRole('link', { name: 'Open account Member' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Expand Owns \(outgoing, 2,015\)/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Load all 2,005/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Load all' }));

    const aggCard = await screen.findByTestId('access-map-soft-cap-aggregate');
    expect(aggCard).toHaveTextContent('+16 more tiles');
    expect(screen.getByRole('status')).toHaveTextContent('Showing 2,000 tiles on the canvas');
  });


  it('AM2-3: renders Group containers with at most 8 member chips + N more (R2) and supports hop-by-hop expand & fold', async () => {
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: { ownershipStatus: 'enabled' } };
    const members = Array.from({ length: 10 }, (_, idx) => ({
      id: `account:11111111-1111-4111-8111-${String(idx + 1).padStart(12, '0')}`,
      kind: 'account',
      label: `Dev ${String(idx + 1).padStart(2, '0')}`,
      status: 'active',
      attrs: {},
    }));
    const memberEdges = members.map((m, idx) => ({
      id: `member-of:${m.id}->${grpNode.id}:${idx}`,
      kind: 'member-of',
      from: m.id,
      to: grpNode.id,
      attrs: {},
    }));
    const taskChild = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Child Task', status: 'todo', attrs: {} };

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories') && url.includes(encodeURIComponent(grpNode.id))) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: grpNode,
            categories: [
              { category: 'member-of', edgeKind: 'member-of', label: 'Members', nodeKinds: ['account'], count: 27, truncatedCount: false },
            ],
            projection: 'root',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/categories')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: members[0],
            categories: [],
            projection: 'root',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes(encodeURIComponent(members[0].id))) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: members[0],
            nodes: [taskChild],
            edges: [{ id: `owns:${members[0].id}->${taskChild.id}`, kind: 'owns', from: members[0].id, to: taskChild.id, attrs: {} }],
            nextCursor: null,
            projection: 'root',
            evaluatedAt: '2026-12-02T04:15:00',
            semantics: 'Active-only map',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          node: grpNode,
          nodes: members,
          edges: memberEdges,
          nextCursor: null,
          projection: 'root',
          evaluatedAt: '2026-12-02T04:15:00',
          semantics: 'Active-only map',
        }),
      };
    });

    const { container } = render(
      <MemoryRouter initialEntries={[`/admin/access-map?centre=${grpNode.id}&view=canvas`]}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const groupCard = await screen.findByLabelText('Admitted members of Core Eng');
    const memberChips = groupCard.querySelectorAll('.access-map-member-chip');
    expect(memberChips).toHaveLength(8);
    expect(within(groupCard).getByRole('button', { name: '+ 19 more' })).toBeInTheDocument();

    // Hop-by-hop expand on Dev 01 adds Child Task, then Fold removes it
    fireEvent.click(screen.getByRole('button', { name: 'Expand Dev 01' }));
    expect(await screen.findByRole('link', { name: 'Open task Child Task' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Fold Dev 01' }));
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: 'Open task Child Task' })).not.toBeInTheDocument();
    });
    expect(container.querySelectorAll('[data-node-id="group:22222222-2222-4222-8222-222222222222"]')).toHaveLength(1);
  });

  it('AM2-4: deep link ?node=<kind>:<id> boots map on that node, and non-admin renders Read-only person card ONLY (no attrs/other Groups/grants/roles)', async () => {
    const taskNode = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Ship AM2-4', status: 'todo', attrs: {} };
    const bobNode = {
      id: 'account:22222222-2222-4222-8222-222222222222',
      kind: 'account',
      label: 'Bob Builder',
      status: 'active',
      attrs: { role: 'operator', secretNote: 'never-show-in-readonly-card' },
    };

    mockUseMyPrincipal.mockReturnValue({
      me: { id: '11111111-1111-4111-8111-111111111111', handle: 'alice', displayName: 'Alice', role: 'user' },
      scopes: ['principals:read', 'tasks:read'],
      settingsSurfaces: [],
      loading: false,
      failed: false,
      reload: vi.fn(),
    });

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: taskNode,
            categories: [],
            projection: 'directory',
            evaluatedAt: '2026-12-02T05:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/person-card')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            person: {
              id: bobNode.id,
              kind: 'account',
              label: 'Bob Builder',
              sharedGroups: [{ id: '99999999-9999-4999-8999-999999999999', name: 'Shared Team' }],
              mapPath: `/access-map?node=${encodeURIComponent(bobNode.id)}`,
            },
            evaluatedAt: '2026-12-02T05:00:00Z',
            semantics: 'read_only_person_card',
          }),
        };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: taskNode,
            nodes: [bobNode],
            edges: [{ id: `owns:${bobNode.id}->${taskNode.id}`, kind: 'owns', from: bobNode.id, to: taskNode.id, attrs: {} }],
            nextCursor: null,
            projection: 'directory',
            evaluatedAt: '2026-12-02T05:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(
      <MemoryRouter initialEntries={[`/access-map?node=${encodeURIComponent(taskNode.id)}`]}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const bobBtn = await screen.findByRole('button', { name: 'Bob Builder' });
    fireEvent.click(bobBtn);

    const card = await screen.findByLabelText('Read-only person card');
    expect(within(card).getByText('Bob Builder')).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Shared Team' })).toHaveAttribute(
      'href',
      '/access-map?node=group%3A99999999-9999-4999-8999-999999999999',
    );
    expect(within(card).getByRole('link', { name: 'Open Bob Builder on map' })).toHaveAttribute(
      'href',
      `/access-map?node=${encodeURIComponent(bobNode.id)}`,
    );
    // Raw attributes/roles must NOT render on the non-admin read-only card
    expect(screen.queryByText('never-show-in-readonly-card')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open account/ })).not.toBeInTheDocument();
  });

  it('AM2-6: "Why can I see this?" calls /access-map/path with from=you in access mode inside layout B and omits partial/hint leaks', async () => {
    const taskNode = {
      id: 'task:44444444-4444-4444-8444-444444444444',
      kind: 'task',
      label: 'Ship Path',
      status: 'todo',
      attrs: {},
    };
    const aliceNode = {
      id: 'account:11111111-1111-4111-8111-111111111111',
      kind: 'account',
      label: 'Alice',
      status: 'active',
      attrs: {},
    };
    const groupNode = {
      id: 'group:88888888-8888-4888-8888-888888888888',
      kind: 'group',
      label: 'Editors Group',
      status: 'active',
      attrs: {},
    };
    const grantNode = {
      id: 'grant:77777777-7777-4777-8777-777777777777',
      kind: 'grant',
      label: 'read on task',
      status: 'active',
      attrs: {},
    };

    let pathModeOutcome: 'visible' | 'hidden-only' = 'visible';
    const pathUrls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            categories: [],
            projection: 'self',
            evaluatedAt: '2026-12-02T07:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [taskNode],
            edges: [{ id: `owns:${aliceNode.id}->${taskNode.id}`, kind: 'owns', from: aliceNode.id, to: taskNode.id, attrs: {} }],
            nextCursor: null,
            projection: 'self',
            evaluatedAt: '2026-12-02T07:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/path')) {
        pathUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            from: aliceNode,
            to: taskNode,
            mode: 'access',
            action: null,
            paths: pathModeOutcome === 'visible'
              ? [
                  {
                    nodes: [aliceNode, groupNode, grantNode, taskNode],
                    edges: [
                      { id: `member-of:${aliceNode.id}->${groupNode.id}`, kind: 'member-of', from: aliceNode.id, to: groupNode.id, attrs: {} },
                      { id: `holds-grant:${groupNode.id}->${grantNode.id}`, kind: 'holds-grant', from: groupNode.id, to: grantNode.id, attrs: {} },
                      { id: `holds-grant:${grantNode.id}->${taskNode.id}`, kind: 'holds-grant', from: grantNode.id, to: taskNode.id, attrs: {} },
                    ],
                    length: 3,
                    actions: ['read'],
                  },
                ]
              : [],
            message: pathModeOutcome === 'visible' ? null : 'No connection you can see',
            projection: 'self',
            evaluatedAt: '2026-12-02T07:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const whyBtn = await screen.findByRole('button', { name: 'Why can I see Ship Path?' });
    fireEvent.click(whyBtn);

    expect(await screen.findByText('Editors Group')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open access grants for read on task' })).toBeInTheDocument();
    expect(container.querySelectorAll('path[data-path-active="true"]')).toHaveLength(3);
    expect(screen.getByTestId('access-map-path-status')).toHaveTextContent('Alice → Editors Group → read on task → Ship Path');
    expect(pathUrls[0]).toContain(`from=${encodeURIComponent(aliceNode.id)}`);
    expect(pathUrls[0]).toContain('mode=access');

    fireEvent.click(screen.getAllByRole('button', { name: 'Clear path' })[0]);
    expect(container.querySelectorAll('path[data-path-active="true"]')).toHaveLength(0);

    pathModeOutcome = 'hidden-only';
    fireEvent.click(screen.getByRole('button', { name: 'Why can I see Ship Path?' }));
    expect(await screen.findByTestId('access-map-path-status')).toHaveTextContent('No connection you can see');
    expect(container.querySelectorAll('path[data-path-active="true"]')).toHaveLength(0);
  });

  it('AM2-6: Connect two-picker control highlights Path 1 of 2 / Path 2 of 2 ribbon inside layout B', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const bobNode = { id: 'account:99999999-9999-4999-8999-999999999999', kind: 'account', label: 'Bob', status: 'active', attrs: {} };
    const grpA = { id: 'group:88888888-8888-4888-8888-888888888888', kind: 'group', label: 'Core Group', status: 'active', attrs: {} };
    const grpB = { id: 'group:66666666-6666-4666-8666-666666666666', kind: 'group', label: 'Ops Group', status: 'active', attrs: {} };
    const skillNode = { id: 'skill:55555555-5555-4555-8555-555555555555', kind: 'skill', label: 'deploy-kit', status: 'active', attrs: {} };

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'self', evaluatedAt: '2026-12-02T07:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, nodes: [], edges: [], nextCursor: null, projection: 'self', evaluatedAt: '2026-12-02T07:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/search')) {
        return { ok: true, status: 200, json: async () => ({ success: true, nodes: [skillNode], truncated: false }) };
      }
      if (url.includes('/access-map/path')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            from: aliceNode,
            to: skillNode,
            mode: 'relation',
            action: null,
            paths: [
              {
                nodes: [aliceNode, grpA, skillNode],
                edges: [
                  { id: `member-of:${aliceNode.id}->${grpA.id}`, kind: 'member-of', from: aliceNode.id, to: grpA.id, attrs: {} },
                  { id: `owns:${grpA.id}->${skillNode.id}`, kind: 'owns', from: grpA.id, to: skillNode.id, attrs: {} },
                ],
                length: 2,
              },
              {
                nodes: [aliceNode, grpB, bobNode, skillNode],
                edges: [
                  { id: `member-of:${aliceNode.id}->${grpB.id}`, kind: 'member-of', from: aliceNode.id, to: grpB.id, attrs: {} },
                  { id: `member-of:${bobNode.id}->${grpB.id}`, kind: 'member-of', from: bobNode.id, to: grpB.id, attrs: {} },
                  { id: `owns:${bobNode.id}->${skillNode.id}`, kind: 'owns', from: bobNode.id, to: skillNode.id, attrs: {} },
                ],
                length: 3,
              },
            ],
            message: null,
            projection: 'self',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const traceToggle = await screen.findByRole('button', { name: 'Trace path' });
    fireEvent.click(traceToggle);
    await screen.findByLabelText('From');
    fireEvent.click(screen.getByRole('button', { name: 'You' }));
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'deploy' } });
    const skillBtn = await screen.findByRole('option', { name: /Skill\s*deploy-kit/i });
    fireEvent.click(skillBtn);
    fireEvent.click(screen.getByRole('button', { name: 'Show path' }));

    expect(await screen.findByRole('button', { name: 'Path 1 of 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelectorAll('path[data-path-active="true"]')).toHaveLength(2);
    expect(screen.getByTestId('access-map-path-status')).toHaveTextContent('Alice → Core Group → deploy-kit');

    fireEvent.click(screen.getByRole('button', { name: 'Path 2 of 2' }));
    expect(screen.getByRole('button', { name: 'Path 2 of 2' })).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelectorAll('path[data-path-active="true"]')).toHaveLength(3);
    expect(screen.getByTestId('access-map-path-status')).toHaveTextContent('Alice → Ops Group → Bob → deploy-kit');
    // Switching back to Path 1 leaves Ops Group and Bob on canvas as non-path dimmed tiles
    fireEvent.click(screen.getByRole('button', { name: 'Path 1 of 2' }));
    const activeTiles = container.querySelectorAll('article[data-path-active="true"]');
    const dimmedTiles = container.querySelectorAll('article.access-map-tile--dimmed[data-path-active="false"]');
    expect(activeTiles).toHaveLength(3);
    expect(dimmedTiles.length).toBeGreaterThanOrEqual(2);
  });

  it('AM2-8: renders dotted proposed link, greyed gained category tiles, summary card, browsable ghost items & >500 confirm modal', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Ops Squad', status: 'active', attrs: {} };
    const bobId = '33333333-3333-4333-8333-333333333333';
    const simItemsUrls: string[] = [];

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-02T10:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [grpNode],
            edges: [{ id: `steward-of:${aliceNode.id}->${grpNode.id}`, kind: 'steward-of', from: aliceNode.id, to: grpNode.id, attrs: {} }],
            nextCursor: null,
            projection: 'root',
            evaluatedAt: '2026-12-02T10:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/simulate/summary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            change: {
              kind: 'membership',
              group: { groupId: '22222222-2222-4222-8222-222222222222', name: 'Ops Squad' },
              tier: 'edit',
              candidate: { principalId: bobId, label: 'Bob Candidate', template: 'account' },
            },
            mode: 'delta',
            canApply: true,
            numbersOnly: false,
            perType: [
              { type: 'task', count: 2 },
              { type: 'report', count: 650 },
            ],
            actions: ['read', 'write'],
            semantics: 'Active-only map',
            evaluatedAt: '2026-12-02T10:00:00Z',
          }),
        };
      }
      if (url.includes('/access-map/simulate/items')) {
        simItemsUrls.push(url);
        if (url.includes('type=task')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              change: {},
              mode: 'delta',
              canApply: true,
              type: 'task',
              items: [
                { id: 'task:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', kind: 'task', label: 'Ghost Task 1', status: 'todo', attrs: {} },
                { id: 'task:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', kind: 'task', label: 'Ghost Task 2', status: 'in-progress', attrs: {} },
              ],
              nextCursor: null,
              semantics: 'Active-only map',
              evaluatedAt: '2026-12-02T10:00:00Z',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            change: {},
            mode: 'delta',
            canApply: true,
            type: 'report',
            items: [{ id: 'report:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', kind: 'report', label: 'Ghost Report 1', status: 'active', attrs: {} }],
            nextCursor: 'cursor-100',
            semantics: 'Active-only map',
            evaluatedAt: '2026-12-02T10:00:00Z',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await screen.findByText('Ops Squad');
    fireEvent.click(container.querySelector('article[data-node-id="group:22222222-2222-4222-8222-222222222222"]')!);
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'edit' } });
    fireEvent.change(screen.getByLabelText('Candidate Account UUID (optional)'), { target: { value: bobId } });
    fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }));

    expect(await screen.findByTestId('access-map-simulation-banner')).toHaveTextContent('Simulation — nothing has changed');
    const summaryCard = screen.getByTestId('access-map-simulation-summary');
    expect(summaryCard).toHaveTextContent('would gain: Tasks 2');
    expect(summaryCard).toHaveTextContent('would gain: Reports 650');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeInTheDocument();

    // Dotted proposed link, dotted gain links, candidate tile, and greyed+dotted gained category tiles
    const proposedPath = container.querySelector('path[data-simulation-link="proposed"]');
    expect(proposedPath).not.toBeNull();
    expect(proposedPath?.getAttribute('stroke-dasharray')).toBe('6 4');
    expect(container.querySelector('article[data-simulation-role="candidate"]')).not.toBeNull();
    const catTiles = container.querySelectorAll('article.access-map-tile--simulation-category[data-simulation-role="gained-category"]');
    expect(catTiles).toHaveLength(2);

    // Browse Tasks count -> 10 -> loads 2 ghost tiles
    fireEvent.click(within(summaryCard).getByRole('button', { name: 'would gain: Tasks 2' }));
    const countMenu = screen.getByRole('group', { name: 'Load count for simulated Tasks' });
    fireEvent.click(within(countMenu).getByRole('button', { name: '10' }));

    expect(await screen.findByText('Ghost Task 1')).toBeInTheDocument();
    expect(screen.getByText('Ghost Task 2')).toBeInTheDocument();
    expect(container.querySelectorAll('article.access-map-tile--simulation-ghost[data-simulation-role="ghost"]')).toHaveLength(2);

    // Browse Reports 650 -> All -> triggers >500 confirmation modal -> Load 100 instead
    fireEvent.click(within(summaryCard).getByRole('button', { name: 'would gain: Reports 650' }));
    const repMenu = screen.getByRole('group', { name: 'Load count for simulated Reports' });
    fireEvent.click(within(repMenu).getByRole('button', { name: 'All' }));

    expect(await screen.findByRole('heading', { name: 'Confirm large simulation load' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load 100 instead' }));
    expect(await screen.findByText('Ghost Report 1')).toBeInTheDocument();
    expect(simItemsUrls.some((u) => u.includes('type=report') && u.includes('limit=100'))).toBe(true);
  });

  it('AM2-8: Apply hands off to the real write route with StepUpDialog confirmation and refreshes map on success', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpId = '22222222-2222-4222-8222-222222222222';
    const grpNode = { id: `group:${grpId}`, kind: 'group', label: 'Ops Squad', status: 'active', attrs: {} };
    const bobId = '33333333-3333-4333-8333-333333333333';
    const writes: Array<{ url: string; method?: string; body: any }> = [];

    mockFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-02T10:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [grpNode],
            edges: [{ id: `steward-of:${aliceNode.id}->${grpNode.id}`, kind: 'steward-of', from: aliceNode.id, to: grpNode.id, attrs: {} }],
            nextCursor: null,
            projection: 'root',
            evaluatedAt: '2026-12-02T10:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/simulate/summary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            change: {
              kind: 'membership',
              group: { groupId: grpId, name: 'Ops Squad' },
              tier: 'edit',
              candidate: { principalId: bobId, label: 'Bob Candidate', template: 'account' },
            },
            mode: 'delta',
            canApply: true,
            numbersOnly: false,
            perType: [{ type: 'task', count: 1 }],
            actions: ['read', 'write'],
            semantics: 'Active-only map',
            evaluatedAt: '2026-12-02T10:00:00Z',
          }),
        };
      }
      if (url.endsWith('/auth/step-up/methods')) {
        return { ok: true, status: 200, json: async () => ({ success: true, methods: ['password'], preferred: 'password' }) };
      }
      if (url.endsWith('/auth/step-up')) {
        const body = options?.body ? JSON.parse(String(options.body)) : {};
        writes.push({ url, method: options?.method, body });
        return { ok: true, status: 200, json: async () => ({ success: true, stepUpToken: 'rhsu_sim_apply_1' }) };
      }
      if (url.endsWith(`/groups/${grpId}/managers`)) {
        const body = options?.body ? JSON.parse(String(options.body)) : {};
        writes.push({ url, method: options?.method, body });
        return { ok: true, status: 201, json: async () => ({ success: true, steward: { accountPrincipalId: bobId, role: 'manager' } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await screen.findByText('Ops Squad');
    fireEvent.click(container.querySelector('article[data-node-id="group:22222222-2222-4222-8222-222222222222"]')!);
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'edit' } });
    fireEvent.change(screen.getByLabelText('Candidate Account UUID (optional)'), { target: { value: bobId } });
    fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }));
    expect(await screen.findByRole('heading', { name: 'Appoint Group manager' })).toBeInTheDocument();
    expect(screen.getByText(`POST /api/groups/${grpId}/managers`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm with step-up' }));

    const pwInput = await screen.findByLabelText('Password');
    fireEvent.change(pwInput, { target: { value: 'correct-horse' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByTestId('access-map-sim-applied-notice')).toHaveTextContent('Applied: Appoint Group manager');
    expect(screen.queryByTestId('access-map-simulation-banner')).not.toBeInTheDocument();

    const stepUpCall = writes.find((w) => w.url.endsWith('/auth/step-up'));
    expect(stepUpCall?.body).toEqual({ password: 'correct-horse', action: 'group.manager_appoint', targetId: grpId });
    const managerCall = writes.find((w) => w.url.endsWith(`/groups/${grpId}/managers`));
    expect(managerCall?.body).toEqual({ accountPrincipalId: bobId, stepUpToken: 'rhsu_sim_apply_1' });
  });

  it('AM2-9: What would it take? queries /access-map/requirements and renders options with standing and request link', async () => {
    const UID1 = '11111111-1111-4111-8111-111111111111';
    const UID2 = '22222222-2222-4222-8222-222222222222';
    const projectNode = { id: `project:${UID2}`, kind: 'project', label: 'Project Atlas', status: 'active', attrs: {} };
    const bobId = '33333333-3333-4333-8333-333333333333';
    mockUsePrincipals.mockReturnValue({
      principals: [
        { id: UID1, kind: 'human', handle: 'alice', displayName: 'Alice', role: 'admin', status: 'active' },
        { id: bobId, kind: 'human', handle: 'bob', displayName: 'Bob', role: 'user', status: 'active' },
      ],
      byId: new Map(), byHandle: new Map(), loading: false, failed: false,
    });
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/principals/me/lenses')) {
        return { ok: true, status: 200, json: async () => ({ success: true, lenses: ['member'], admin: false }) };
      }
      if (url.includes('/principals/me')) {
        return { ok: true, status: 200, json: async () => ({ success: true, principal: { id: UID1, kind: 'human', handle: 'alice', displayName: 'Alice' } }) };
      }
      if (url.includes('/principals')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            principals: [
              { id: UID1, kind: 'human', handle: 'alice', displayName: 'Alice', role: 'user', status: 'active' },
              { id: bobId, kind: 'human', handle: 'bob', displayName: 'Bob', role: 'user', status: 'active' },
            ],
          }),
        };
      }
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: projectNode, categories: [], projection: 'self', evaluatedAt: '2026-12-02T07:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: projectNode, nodes: [], edges: [], nextCursor: null, projection: 'self', evaluatedAt: '2026-12-02T07:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/requirements')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            principal: { id: `account:${bobId}`, kind: 'account', label: 'Bob', status: 'active', attrs: {} },
            object: projectNode,
            action: 'read',
            disclosed: false,
            alreadyHolds: null,
            principalRole: null,
            summary: "Showing standard account requirements for 'read' on Project Atlas (target authority not disclosed).",
            projection: 'directory',
            evaluatedAt: '2026-12-02T07:00:00Z',
            semantics: 'Active-only map',
            options: [
              {
                kind: 'direct-grant',
                label: "Grant 'read' on Project Atlas",
                summary: "Allows 'read' directly on project Project Atlas (3 visible items affected).",
                canApply: false,
                requiresApproval: true,
                statusLabel: 'Needs approval from the owner',
                affectedCount: 3,
                requestChangePath: '/approvals',
              },
              {
                kind: 'group-membership',
                label: 'Add to Group Core Maintainers',
                summary: "Group 'Core Maintainers' holds authority reaching this target (4 visible items reached across the board).",
                canApply: true,
                requiresApproval: false,
                statusLabel: 'You can do this',
                affectedCount: 4,
                groupId: UID1,
                groupName: 'Core Maintainers',
                requestChangePath: '/approvals',
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(
      <MemoryRouter initialEntries={[`/access-map?node=project:${UID2}`]}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const panel = await screen.findByTestId('access-map-requirements-panel');
    expect(panel).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Target person, connector or agent'), { target: { value: `account:${bobId}` } });
    fireEvent.click(screen.getByRole('button', { name: `What would it take for ${projectNode.label}?` }));

    const results = await screen.findByTestId('access-map-requirements-results');
    expect(results).toHaveTextContent('target authority not disclosed');
    expect(results).toHaveTextContent('Needs approval from the owner');
    expect(results).toHaveTextContent('You can do this');
    expect(screen.getAllByRole('link', { name: 'Request this change' })[0]).toHaveAttribute('href', '/approvals');
  });


describe('Access Map Item 250-B Acceptance Walkthrough', () => {
  it('boots cleanly on the single centre node with directional ports, lazy limit=10 expansion, cached child categories, shared entity survival, retry & abort', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const reportIn = { id: 'report:33333333-3333-4333-8333-333333333331', kind: 'report', label: 'Inbound Audit', status: 'active', attrs: {} };
    const grpOps = { id: 'group:22222222-2222-4222-8222-222222222221', kind: 'group', label: 'Ops', status: 'active', attrs: {} };
    const grpEng = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Eng', status: 'active', attrs: {} };
    const sharedTask = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Shared Task', status: 'todo', attrs: {} };
    const slowSkill = { id: 'skill:55555555-5555-4555-8555-555555555555', kind: 'skill', label: 'Slow Skill', status: 'active', attrs: {} };

    const catCalls: string[] = [];
    const nbrCalls: string[] = [];
    let failSkillOnce = true;
    let holdAbortSignal: AbortSignal | null | undefined;
    const heldResolvers: Array<(val: unknown) => void> = [];

    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/access-map/categories')) {
        catCalls.push(url);
        if (url.includes(encodeURIComponent(grpOps.id))) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: grpOps,
              categories: [],
              branches: [
                {
                  key: `${grpOps.id}:out:owns:task`,
                  direction: 'out',
                  edgeKind: 'owns',
                  targetKind: 'task',
                  label: 'Owns tasks',
                  description: 'Tasks owned by Ops',
                  count: 1,
                  truncatedCount: false,
                  accessSemantic: 'access',
                },
              ],
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        if (url.includes(encodeURIComponent(grpEng.id))) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: grpEng,
              categories: [],
              branches: [
                {
                  key: `${grpEng.id}:out:owns:task`,
                  direction: 'out',
                  edgeKind: 'owns',
                  targetKind: 'task',
                  label: 'Owns tasks',
                  description: 'Tasks owned by Eng',
                  count: 1,
                  truncatedCount: false,
                  accessSemantic: 'access',
                },
              ],
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        if (!url.includes(encodeURIComponent(aliceNode.id))) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: url.includes(encodeURIComponent(reportIn.id)) ? reportIn : sharedTask,
              categories: [],
              branches: [],
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            categories: [],
            branches: [
              {
                key: `${aliceNode.id}:in:report-of:report`,
                direction: 'in',
                edgeKind: 'report-of',
                targetKind: 'report',
                label: 'Reports mentioning',
                description: 'Context reports',
                count: 1,
                truncatedCount: false,
                accessSemantic: 'context',
              },
              {
                key: `${aliceNode.id}:out:member-of:group`,
                direction: 'out',
                edgeKind: 'member-of',
                targetKind: 'group',
                label: 'Member of',
                description: 'Groups Alice belongs to',
                count: 2,
                truncatedCount: false,
                accessSemantic: 'access',
              },
              {
                key: `${aliceNode.id}:out:owns:skill`,
                direction: 'out',
                edgeKind: 'owns',
                targetKind: 'skill',
                label: 'Owns skills',
                description: 'Skills owned by Alice',
                count: 1,
                truncatedCount: false,
                accessSemantic: 'access',
              },
            ],
            projection: 'root',
            evaluatedAt: '2026-12-04T12:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/neighbours')) {
        nbrCalls.push(url);
        if (url.includes('edges=report-of')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: aliceNode,
              nodes: [reportIn],
              edges: [{ id: `rep:${reportIn.id}->${aliceNode.id}`, kind: 'report-of', from: reportIn.id, to: aliceNode.id, attrs: {} }],
              nextCursor: null,
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        if (url.includes('edges=member-of')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: aliceNode,
              nodes: [grpOps, grpEng],
              edges: [
                { id: `mem:${aliceNode.id}->${grpOps.id}`, kind: 'member-of', from: aliceNode.id, to: grpOps.id, attrs: {} },
                { id: `mem:${aliceNode.id}->${grpEng.id}`, kind: 'member-of', from: aliceNode.id, to: grpEng.id, attrs: {} },
              ],
              nextCursor: null,
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        if (url.includes(encodeURIComponent(grpOps.id))) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: grpOps,
              nodes: [sharedTask],
              edges: [{ id: `owns:${grpOps.id}->${sharedTask.id}`, kind: 'owns', from: grpOps.id, to: sharedTask.id, attrs: {} }],
              nextCursor: null,
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        if (url.includes(encodeURIComponent(grpEng.id))) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: grpEng,
              nodes: [sharedTask],
              edges: [{ id: `owns:${grpEng.id}->${sharedTask.id}`, kind: 'owns', from: grpEng.id, to: sharedTask.id, attrs: {} }],
              nextCursor: null,
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
        if (url.includes('edges=owns') && url.includes('targetKind=skill')) {
          if (failSkillOnce) {
            failSkillOnce = false;
            return { ok: false, status: 503, json: async () => ({ code: 'ACCESS_MAP_FAILED', message: 'Temporary failure' }) };
          }
          if (nbrCalls.filter((u) => u.includes('targetKind=skill')).length === 2) {
            holdAbortSignal = init?.signal;
            return new Promise((resolve) => {
              heldResolvers.push(resolve);
            });
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              node: aliceNode,
              nodes: [slowSkill],
              edges: [{ id: `owns:${aliceNode.id}->${slowSkill.id}`, kind: 'owns', from: aliceNode.id, to: slowSkill.id, attrs: {} }],
              nextCursor: null,
              projection: 'root',
              evaluatedAt: '2026-12-04T12:00:00Z',
              semantics: 'Active-only map',
            }),
          };
        }
      }
      return { ok: true, status: 200, json: async () => ({ success: true, node: sharedTask, categories: [], branches: [], projection: 'root', evaluatedAt: '2026-12-04T12:00:00Z', semantics: 'Active-only map' }) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map?view=canvas']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    // 1. Boots on single centre node without eager neighbour fetch
    expect(await screen.findByText('Centre')).toBeInTheDocument();
    expect(nbrCalls).toHaveLength(0);
    expect(screen.getByText('← Incoming')).toBeInTheDocument();
    expect(screen.getByText('Outgoing →')).toBeInTheDocument();

    // 2. Expand Member of (outgoing) with limit=10 & direction=out & targetKind=group
    const memberBtn = screen.getByRole('button', { name: 'Expand Member of (outgoing, 2)' });
    fireEvent.click(memberBtn);
    expect(await screen.findByText('Ops')).toBeInTheDocument();
    expect(screen.getByText('Eng')).toBeInTheDocument();
    expect(nbrCalls[0]).toContain('direction=out');
    expect(nbrCalls[0]).toContain('targetKind=group');
    expect(nbrCalls[0]).toContain('limit=10');

    // Focus stays on the interacted branch button
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fold Member of (outgoing, 2)' }));

    // Lazy cached /categories fetched for Ops and Eng
    await waitFor(() => {
      expect(catCalls.some((u) => u.includes(encodeURIComponent(grpOps.id)))).toBe(true);
    });

    // 3. Expand incoming branch cleanly while outgoing stays open
    fireEvent.click(screen.getByRole('button', { name: 'Expand Reports mentioning (incoming, 1)' }));
    expect(await screen.findByText('Inbound Audit')).toBeInTheDocument();
    expect(screen.getByText('Ops')).toBeInTheDocument();

    // 4. Shared entity reached from two open branches renders once, survives folding first branch
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Expand Owns tasks (outgoing, 1)' })).toHaveLength(2);
    });
    const allOwnsTaskBtns = screen.getAllByRole('button', { name: 'Expand Owns tasks (outgoing, 1)' });
    fireEvent.click(allOwnsTaskBtns[0]);
    expect(await screen.findByText('Shared Task')).toBeInTheDocument();
    fireEvent.click(allOwnsTaskBtns[1]);
    await waitFor(() => {
      expect(container.querySelectorAll(`article[data-node-id="${sharedTask.id}"]`)).toHaveLength(1);
    });
    const foldTaskBtns = screen.getAllByRole('button', { name: 'Fold Owns tasks (outgoing, 1)' });
    fireEvent.click(foldTaskBtns[0]);
    expect(screen.getByText('Shared Task')).toBeInTheDocument();

    // 5. Failed request shows inline alert + Retry on that branch; mid-flight fold aborts signal cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Expand Owns skills (outgoing, 1)' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary failure');

    // Click Retry -> enters in-flight held promise -> click Fold mid-request -> aborts AbortSignal cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(holdAbortSignal).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Fold Owns skills (outgoing, 1)' }));
    expect(holdAbortSignal?.aborted).toBe(true);
    for (const r of heldResolvers) {
      r({ ok: false, status: 499, json: async () => ({}) });
    }

    // Retry once more -> succeeds cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Expand Owns skills (outgoing, 1)' }));
    expect(await screen.findByText('Slow Skill')).toBeInTheDocument();

    // 6. Fold all resets back to single centre node cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Fold all' }));
    expect(screen.queryByText('Ops')).not.toBeInTheDocument();
    expect(container.querySelectorAll('article.access-map-tile')).toHaveLength(1);
  });

  it('defaults Trace path to Access path, renders hop-by-hop hops[] explanation, and reports No qualifying access path cleanly', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Core Eng', status: 'active', attrs: {} };
    const taskNode = { id: 'task:44444444-4444-4444-8444-444444444444', kind: 'task', label: 'Release', status: 'todo', attrs: {} };
    let emptyPathNext = false;

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/categories')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            categories: [],
            branches: [],
            projection: 'root',
            evaluatedAt: '2026-12-04T12:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/search')) {
        return { ok: true, status: 200, json: async () => ({ success: true, nodes: [taskNode], truncated: false }) };
      }
      if (url.includes('/access-map/path')) {
        expect(url).toContain('mode=access');
        if (emptyPathNext) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              from: aliceNode,
              to: taskNode,
              mode: 'access',
              paths: [],
              message: null,
              projection: 'root',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            from: aliceNode,
            to: taskNode,
            mode: 'access',
            paths: [
              {
                nodes: [aliceNode, grpNode, taskNode],
                edges: [
                  { id: 'e1', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} },
                  { id: 'e2', kind: 'owns', from: grpNode.id, to: taskNode.id, attrs: {} },
                ],
                length: 2,
                actions: ['read', 'write'],
                hops: [
                  {
                    edgeId: 'e1',
                    fromNodeId: aliceNode.id,
                    toNodeId: grpNode.id,
                    edgeKind: 'member-of',
                    accessSemantic: 'access',
                    label: 'Member of',
                    description: 'Alice is an admitted member of Core Eng',
                  },
                  {
                    edgeId: 'e2',
                    fromNodeId: grpNode.id,
                    toNodeId: taskNode.id,
                    edgeKind: 'owns',
                    accessSemantic: 'access',
                    label: 'Owns',
                    description: 'Core Eng owns Release',
                  },
                ],
              },
            ],
            message: null,
            projection: 'root',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(
      <MemoryRouter initialEntries={['/access-map?view=canvas']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Trace path' }));
    expect(screen.getByLabelText('Mode')).toHaveValue('access');
    fireEvent.click(screen.getByRole('button', { name: 'You' }));
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'Rel' } });
    fireEvent.click(await screen.findByRole('option', { name: /Task\s*Release/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Show path' }));

    const hopList = await screen.findByRole('list', { name: 'Hop-by-hop explanation' });
    expect(hopList).toHaveTextContent('Alice is an admitted member of Core Eng');
    expect(hopList).toHaveTextContent('Core Eng owns Release');
    expect(screen.getByTestId('access-map-path-status')).toHaveTextContent('(read, write)');

    emptyPathNext = true;
    fireEvent.click(screen.getByRole('button', { name: 'Show path' }));
    expect(await screen.findByTestId('access-map-path-status')).toHaveTextContent('No qualifying access path');
  });

  it('AM2-A9: supports floating search listbox keyboard/outside dismissal, adaptive port widths, and color-coded port-anchored edges', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: 'group:22222222-2222-4222-8222-222222222222', kind: 'group', label: 'Platform Ops', status: 'active', attrs: {} };
    const reportNode = { id: 'report:33333333-3333-4333-8333-333333333333', kind: 'report', label: 'Weekly Audit', status: 'active', attrs: {} };

    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes('/access-map/search?q=plat')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            nodes: [grpNode, reportNode],
            truncated: false,
          }),
        };
      }
      if (url.includes('/access-map/categories')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"a9-cats"' }),
          json: async () => ({
            success: true,
            node: aliceNode,
            categories: [],
            evaluatedAt: '2026-12-04T00:00:00Z',
            semantics: 'Active-only map',
            branches: [
              {
                key: `in:report-of:report:${aliceNode.id}`,
                direction: 'in',
                edgeKind: 'report-of',
                targetKind: 'report',
                label: 'Reports mentioning',
                description: 'Reports referencing Alice',
                accessSemantic: 'context',
                count: 1,
                truncatedCount: false,
              },
              {
                key: `out:member-of:group:${aliceNode.id}`,
                direction: 'out',
                edgeKind: 'member-of',
                targetKind: 'group',
                label: 'Member of groups',
                description: 'Groups Alice belongs to',
                accessSemantic: 'access',
                count: 1,
                truncatedCount: false,
              },
            ],
            projection: 'root',
          }),
        };
      }
      if (url.includes('/access-map/neighbours') && url.includes('direction=out')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [grpNode],
            edges: [{ id: 'e:a->g', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} }],
            truncated: false,
            evaluatedAt: '2026-12-04T00:00:00Z',
            nextCursor: null,
            projection: 'root',
          }),
        };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [],
            edges: [],
            truncated: false,
            evaluatedAt: '2026-12-04T00:00:00Z',
            nextCursor: null,
            projection: 'root',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map?view=canvas']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    // Centre tile has both incoming + outgoing ports -> wider dual-direction width (468px), no --single class
    await screen.findByRole('button', { name: /Expand Member of groups/ });
    const aliceTile = container.querySelector('article.access-map-tile') as HTMLElement;
    expect(aliceTile.style.width).toBe('468px');
    expect(aliceTile.querySelector('.access-map-ports--single')).toBeNull();
    expect(aliceTile.querySelector('.access-map-port-dot[data-color-group="report"]')).not.toBeNull();
    expect(aliceTile.querySelector('.access-map-port-dot[data-color-group="group"]')).not.toBeNull();

    // Expanding outgoing branch shows edge with semantic color group & colored marker
    fireEvent.click(screen.getByRole('button', { name: /Expand Member of groups/ }));
    await screen.findByText('Platform Ops');
    const coloredEdge = container.querySelector('.access-map-edge[data-color-group="group"]');
    expect(coloredEdge).not.toBeNull();
    expect(coloredEdge?.getAttribute('marker-end')).toBe('url(#access-map-edge-arrow-group)');

    // Search floating listbox: badge + crisp title, Escape & outside pointerdown dismissal, ArrowDown + Enter selection
    const searchInput = screen.getByLabelText('Find group, task or connector');
    fireEvent.change(searchInput, { target: { value: 'plat' } });
    const listbox = await screen.findByRole('listbox', { name: 'Matching nodes' }, { timeout: 2000 });
    expect(listbox.querySelector('.access-map-search-badge[data-color-group="group"]')).toHaveTextContent('Group');
    expect(listbox.querySelector('.access-map-search-title')).toHaveTextContent('Platform Ops');
    expect(listbox).not.toHaveTextContent('[group]');

    // Escape closes listbox without selecting
    fireEvent.keyDown(searchInput, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'Matching nodes' })).toBeNull();

    // Re-focus opens listbox, pointerdown outside closes it
    fireEvent.focus(searchInput);
    expect(screen.getByRole('listbox', { name: 'Matching nodes' })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('listbox', { name: 'Matching nodes' })).toBeNull();

    // Focus again + ArrowDown + Enter picks first option
    fireEvent.focus(searchInput);
    fireEvent.keyDown(searchInput, { key: 'ArrowDown' });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    expect(screen.queryByRole('listbox', { name: 'Matching nodes' })).toBeNull();
  });
});
});

describe('F2 c07f9402 Access Explorer selector & UUID hygiene', () => {
  beforeEach(() => {
    cleanup();
  });
  afterEach(() => {
    cleanup();
  });
  it('Trace path From/To support combobox ARIA, keyboard ArrowDown/Enter picking, and empty match state', async () => {
    const aliceNode = { id: 'account:11111111-1111-4111-8111-111111111111', kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const bobNode = { id: 'account:22222222-2222-4222-8222-222222222222', kind: 'account', label: 'Bob Maintainer', status: 'active', attrs: {} };

    mockUsePrincipals.mockReturnValue({
      principals: [
        { id: '11111111-1111-4111-8111-111111111111', kind: 'human', handle: 'alice', displayName: 'Alice', role: 'admin', status: 'active' },
        { id: '22222222-2222-4222-8222-222222222222', kind: 'human', handle: 'bob', displayName: 'Bob Maintainer', role: 'user', status: 'active' },
      ],
      byId: new Map(), byHandle: new Map(), loading: false, failed: false,
    });
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-08T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, nodes: [bobNode], edges: [], nextCursor: null, projection: 'root', evaluatedAt: '2026-12-08T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/search')) {
        return { ok: true, status: 200, json: async () => ({ success: true, nodes: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Trace path' }));
    const fromInput = screen.getByRole('combobox', { name: 'From' });
    const toInput = screen.getByRole('combobox', { name: 'To' });
    expect(fromInput).toHaveAttribute('aria-controls', 'access-map-connect-from-results');
    expect(toInput).toHaveAttribute('aria-controls', 'access-map-connect-to-results');
    expect(toInput).toHaveAttribute('aria-expanded', 'false');

    fireEvent.change(toInput, { target: { value: 'bo' } });
    const toList = await screen.findByRole('listbox', { name: 'To suggestions' });
    expect(toList).toHaveTextContent('Bob Maintainer');
    expect(toInput).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(toInput, { key: 'ArrowDown' });
    expect(toInput).toHaveAttribute('aria-activedescendant', 'access-map-connect-to-opt-0');
    fireEvent.keyDown(toInput, { key: 'Enter' });
    expect(screen.getByTestId('connect-to-selected')).toHaveTextContent('Selected: Bob Maintainer');
    expect(toInput).toHaveAttribute('aria-expanded', 'false');

    fireEvent.change(fromInput, { target: { value: 'zzzzz' } });
    expect(await screen.findByText('No readable nodes match.')).toBeInTheDocument();
  });

  it('Why can I see this? shows friendly labels instead of raw UUID node IDs, and Simulate change Pick candidate Account populates #sim-candidate', async () => {
    const ALICE_ID = '11111111-1111-4111-8111-111111111111';
    const BOB_ID = '33333333-3333-4333-8333-333333333333';
    const GRP_ID = '22222222-2222-4222-8222-222222222222';
    const TASK_ID = '44444444-4444-4444-8444-444444444444';
    const aliceNode = { id: `account:${ALICE_ID}`, kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: `group:${GRP_ID}`, kind: 'group', label: 'Core Security', status: 'active', attrs: {} };
    const taskNode = { id: `task:${TASK_ID}`, kind: 'task', label: 'Audit Runbook', status: 'todo', attrs: {} };

    mockUsePrincipals.mockReturnValue({
      principals: [
        { id: ALICE_ID, kind: 'human', handle: 'alice', displayName: 'Alice', role: 'admin', status: 'active' },
        { id: BOB_ID, kind: 'human', handle: 'bob', displayName: 'Bob Candidate', role: 'user', status: 'active' },
      ],
      byId: new Map(), byHandle: new Map(), loading: false, failed: false,
    });
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-08T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            node: aliceNode,
            nodes: [grpNode, taskNode],
            edges: [
              { id: 'e1', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} },
              { id: 'e2', kind: 'owns', from: aliceNode.id, to: taskNode.id, attrs: {} },
            ],
            nextCursor: null,
            projection: 'root',
            evaluatedAt: '2026-12-08T00:00:00Z',
            semantics: 'Active-only map',
          }),
        };
      }
      if (url.includes('/access-map/path')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            paths: [{
              nodes: [aliceNode, grpNode, taskNode],
              edges: [
                { id: 'e1', kind: 'member-of', from: aliceNode.id, to: grpNode.id, attrs: {} },
                { id: 'e2', kind: 'grant', from: grpNode.id, to: taskNode.id, attrs: {} },
              ],
            }],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    await screen.findByText('Audit Runbook');
    fireEvent.click(container.querySelector(`article[data-node-id="task:${TASK_ID}"]`)!);

    const inspector = container.querySelector('aside.access-map-details-panel') as HTMLElement;
    expect(inspector).not.toBeNull();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Why can I see this?' }));

    const results = await within(inspector).findByText(/Alice → Core Security/);
    expect(results).toBeInTheDocument();
    const loopbackList = results.closest('ul') as HTMLElement;
    expect(within(loopbackList).queryByText(new RegExp(ALICE_ID))).not.toBeInTheDocument();
    expect(within(loopbackList).queryByText(new RegExp(TASK_ID))).not.toBeInTheDocument();

    // Friendly Simulate change candidate picker populates #sim-candidate
    fireEvent.change(within(inspector).getByLabelText('Change kind'), { target: { value: 'membership' } });
    const candPicker = within(inspector).getByRole('button', { name: /Pick candidate Account/ });
    fireEvent.click(candPicker);
    fireEvent.click(await screen.findByRole('treeitem', { name: /Bob Candidate/ }));
    expect(within(inspector).getByLabelText('Candidate Account UUID (optional)')).toHaveValue(BOB_ID);
  });

  it('Why panel searches Principal and Target by name with collapsed Advanced raw ID fallback', async () => {
    const ALICE_ID = '11111111-1111-4111-8111-111111111111';
    const BOB_ID = '22222222-2222-4222-8222-222222222222';
    const TASK_ID = '44444444-4444-4444-8444-444444444444';
    const aliceNode = { id: `account:${ALICE_ID}`, kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const taskNode = { id: `task:${TASK_ID}`, kind: 'task', label: 'Audit Runbook', status: 'todo', attrs: {} };
    const whyCalls: string[] = [];

    mockUsePrincipals.mockReturnValue({
      principals: [
        { id: ALICE_ID, kind: 'human', handle: 'alice', displayName: 'Alice', role: 'admin', status: 'active' },
        { id: BOB_ID, kind: 'human', handle: 'bob', displayName: 'Bob Maintainer', role: 'user', status: 'active' },
      ],
      byId: new Map(), byHandle: new Map(), loading: false, failed: false,
    });
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-15T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, nodes: [], edges: [], nextCursor: null, projection: 'root', evaluatedAt: '2026-12-15T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/search')) {
        if (url.includes('q=audit')) {
          return { ok: true, status: 200, json: async () => ({ success: true, nodes: [taskNode] }) };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, nodes: [] }) };
      }
      if (url.includes('/access-map/why')) {
        whyCalls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            verdicts: [{ action: 'read', allowed: true, bases: ['direct-owner'], nominatedBy: [] }],
            boardWide: { readableByEveryAuthenticatedPrincipal: false, administratorRoles: ['admin'], rootSentinel: 'root' },
            semantics: 'Active-only map',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const inspector = container.querySelector('aside.access-map-details-panel') as HTMLElement;
    await within(inspector).findByRole('heading', { name: /Why can this principal reach/i });

    // Pre-filled with focused principal
    expect(within(inspector).getByTestId('why-principal-selected')).toHaveTextContent('Selected: Alice');

    // Advanced raw ID starts collapsed
    const rawSummary = within(inspector).getByText('Advanced (raw ID)');
    expect(rawSummary.closest('details')).not.toHaveAttribute('open');

    // Search & pick another Principal by name
    const principalInput = within(inspector).getByRole('combobox', { name: 'Principal' });
    fireEvent.change(principalInput, { target: { value: 'bo' } });
    fireEvent.click(await within(inspector).findByRole('option', { name: /Bob Maintainer/ }));
    expect(within(inspector).getByTestId('why-principal-selected')).toHaveTextContent('Selected: Bob Maintainer');

    // Search & pick Target by name
    const targetInput = within(inspector).getByRole('combobox', { name: 'Target' });
    fireEvent.change(targetInput, { target: { value: 'audit' } });
    fireEvent.click(await within(inspector).findByRole('option', { name: /Audit Runbook/ }));
    expect(within(inspector).getByTestId('why-target-selected')).toHaveTextContent('Selected: Audit Runbook');

    fireEvent.click(within(inspector).getByRole('button', { name: 'Explain why' }));
    expect(await within(inspector).findByText(/direct-owner/)).toBeInTheDocument();
    expect(whyCalls).toHaveLength(1);
    const qs = new URLSearchParams(whyCalls[0].split('?')[1]);
    expect(qs.get('principal')).toBe(BOB_ID);
    expect(qs.get('object')).toBe(`task:${TASK_ID}`);

    // You shortcut resets Principal back to Alice
    fireEvent.click(within(inspector).getByRole('button', { name: 'Use signed-in principal as Why principal' }));
    expect(within(inspector).getByTestId('why-principal-selected')).toHaveTextContent('Selected: Alice');
  });

  it('Simulate change searches Group, Candidate, Object, Phase, Subject, and Resource by name across all 5 modes with collapsed Advanced UUID fallback', async () => {
    const ALICE_ID = '11111111-1111-4111-8111-111111111111';
    const BOB_ID = '22222222-2222-4222-8222-222222222222';
    const GRP_ID = '33333333-3333-4333-8333-333333333333';
    const PROJ_ID = '44444444-4444-4444-8444-444444444444';
    const PHASE_ID = '55555555-5555-4555-8555-555555555555';
    const TOOL_ID = '66666666-6666-4666-8666-666666666666';

    const aliceNode = { id: `account:${ALICE_ID}`, kind: 'account', label: 'Alice', status: 'active', attrs: {} };
    const grpNode = { id: `group:${GRP_ID}`, kind: 'group', label: 'Platform Security', status: 'active', attrs: {} };
    const projNode = { id: `project:${PROJ_ID}`, kind: 'project', label: 'Apollo Launch', status: 'active', attrs: {} };
    const phaseNode = { id: `phase:${PHASE_ID}`, kind: 'phase', label: 'Secret Phase', status: 'active', attrs: {} };
    const toolNode = { id: `tool:${TOOL_ID}`, kind: 'tool', label: 'Deploy Runner', status: 'active', attrs: {} };
    const simCalls: URLSearchParams[] = [];

    mockUsePrincipals.mockReturnValue({
      principals: [
        { id: ALICE_ID, kind: 'human', handle: 'alice', displayName: 'Alice', role: 'admin', status: 'active' },
        { id: BOB_ID, kind: 'human', handle: 'bob', displayName: 'Bob Candidate', role: 'user', status: 'active' },
      ],
      byId: new Map(), byHandle: new Map(), loading: false, failed: false,
    });
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access-map/categories')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, categories: [], projection: 'root', evaluatedAt: '2026-12-15T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/neighbours')) {
        return { ok: true, status: 200, json: async () => ({ success: true, node: aliceNode, nodes: [], edges: [], nextCursor: null, projection: 'root', evaluatedAt: '2026-12-15T00:00:00Z', semantics: 'Active-only map' }) };
      }
      if (url.includes('/access-map/search')) {
        if (url.includes('q=plat')) return { ok: true, status: 200, json: async () => ({ success: true, nodes: [grpNode] }) };
        if (url.includes('q=apol')) return { ok: true, status: 200, json: async () => ({ success: true, nodes: [projNode] }) };
        if (url.includes('q=secr')) return { ok: true, status: 200, json: async () => ({ success: true, nodes: [phaseNode] }) };
        if (url.includes('q=depl')) return { ok: true, status: 200, json: async () => ({ success: true, nodes: [toolNode] }) };
        return { ok: true, status: 200, json: async () => ({ success: true, nodes: [] }) };
      }
      if (url.includes('/access-map/simulate/summary')) {
        simCalls.push(new URLSearchParams(url.split('?')[1]));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            change: { kind: 'membership', group: { groupId: GRP_ID, name: 'Platform Security' }, tier: 'use' },
            mode: 'delta',
            canApply: false,
            numbersOnly: false,
            perType: [],
            actions: [],
            semantics: 'Active-only map',
            evaluatedAt: '2026-12-15T00:00:00Z',
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/access-map']}>
        <AccessMapPage />
      </MemoryRouter>,
    );

    const inspector = container.querySelector('aside.access-map-details-panel') as HTMLElement;
    const simPanel = await within(inspector).findByTestId('access-map-simulate-panel');

    // Advanced (UUID) starts collapsed
    expect(within(simPanel).getByText('Advanced (UUID)').closest('details')).not.toHaveAttribute('open');

    // 1. membership: pick Group and Candidate by name
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Group' }), { target: { value: 'plat' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Platform Security/ }));
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Candidate principal (optional)' }), { target: { value: 'bob' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Bob Candidate/ }));
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Run simulation' }));
    await waitFor(() => expect(simCalls).toHaveLength(1));
    expect(simCalls[0].get('changeKind')).toBe('membership');
    expect(simCalls[0].get('groupId')).toBe(GRP_ID);
    expect(simCalls[0].get('candidateId')).toBe(BOB_ID);

    // 2. objectRole: pick Object and Subject group by name
    fireEvent.change(within(simPanel).getByLabelText('Change kind'), { target: { value: 'objectRole' } });
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Object' }), { target: { value: 'apol' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Apollo Launch/ }));
    expect(within(simPanel).getByLabelText('Object type')).toHaveValue('project');
    fireEvent.change(within(simPanel).getByLabelText('Subject kind'), { target: { value: 'group' } });
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Subject group (optional)' }), { target: { value: 'plat' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Platform Security/ }));
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Run simulation' }));
    await waitFor(() => expect(simCalls).toHaveLength(2));
    expect(simCalls[1].get('changeKind')).toBe('objectRole');
    expect(simCalls[1].get('objectType')).toBe('project');
    expect(simCalls[1].get('objectId')).toBe(PROJ_ID);
    expect(simCalls[1].get('subjectType')).toBe('group');
    expect(simCalls[1].get('subjectId')).toBe(GRP_ID);

    // 3. phaseRole: pick Phase and Subject account by name
    fireEvent.change(within(simPanel).getByLabelText('Change kind'), { target: { value: 'phaseRole' } });
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Phase' }), { target: { value: 'secr' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Secret Phase/ }));
    fireEvent.change(within(simPanel).getByLabelText('Subject kind'), { target: { value: 'account' } });
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Subject account (optional)' }), { target: { value: 'bob' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Bob Candidate/ }));
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Run simulation' }));
    await waitFor(() => expect(simCalls).toHaveLength(3));
    expect(simCalls[2].get('changeKind')).toBe('phaseRole');
    expect(simCalls[2].get('phaseId')).toBe(PHASE_ID);
    expect(simCalls[2].get('subjectType')).toBe('account');
    expect(simCalls[2].get('subjectId')).toBe(BOB_ID);

    // 4. grant: pick Principal grantee + Resource by name, then clear back to wildcard
    fireEvent.change(within(simPanel).getByLabelText('Change kind'), { target: { value: 'grant' } });
    fireEvent.change(within(simPanel).getByLabelText('Grantee type'), { target: { value: 'principal' } });
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Candidate principal' }), { target: { value: 'bob' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Bob Candidate/ }));
    fireEvent.change(within(simPanel).getByRole('combobox', { name: 'Resource (optional wildcard)' }), { target: { value: 'depl' } });
    fireEvent.click(await within(simPanel).findByRole('option', { name: /Deploy Runner/ }));
    expect(within(simPanel).getByLabelText('Resource type')).toHaveValue('tool');
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Run simulation' }));
    await waitFor(() => expect(simCalls).toHaveLength(4));
    expect(simCalls[3].get('changeKind')).toBe('grant');
    expect(simCalls[3].get('granteeType')).toBe('principal');
    expect(simCalls[3].get('candidateId')).toBe(BOB_ID);
    expect(simCalls[3].get('resourceType')).toBe('tool');
    expect(simCalls[3].get('resourceId')).toBe(TOOL_ID);

    // Clear back to wildcard
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Use typed wildcard for Resource' }));
    expect(within(simPanel).queryByTestId('sim-resource-selected')).not.toBeInTheDocument();

    // 5. toolAudience: You shortcut populates Subject account
    fireEvent.change(within(simPanel).getByLabelText('Change kind'), { target: { value: 'toolAudience' } });
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Use signed-in principal as Subject' }));
    fireEvent.click(within(simPanel).getByRole('button', { name: 'Run simulation' }));
    await waitFor(() => expect(simCalls).toHaveLength(5));
    expect(simCalls[4].get('changeKind')).toBe('toolAudience');
    expect(simCalls[4].get('area')).toBe('tasks');
    expect(simCalls[4].get('subjectType')).toBe('account');
    expect(simCalls[4].get('subjectId')).toBe(ALICE_ID);
  });
});
