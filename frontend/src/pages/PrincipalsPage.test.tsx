// @vitest-environment jsdom
import { render as rtlRender, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

import { authenticatedFetch } from '../utils/auth';
import { PrincipalsPage } from './PrincipalsPage';

/** The intro and the wizard link onward with router links. */
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: MemoryRouter });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../components/PrincipalAvatar', () => ({
  PrincipalAvatar: ({ principal }: { principal: { handle: string } }) => <span>{principal.handle}</span>,
}));

const mockFetch = vi.mocked(authenticatedFetch);

const directory = [
  { id: 'sys-1', kind: 'service', handle: 'system', displayName: 'System', status: 'active', role: 'admin', provenance: 'bootstrap' },
  { id: 'own-1', kind: 'human', handle: 'dashboard_user', displayName: 'Owner', status: 'active', role: 'admin', provenance: 'bootstrap' },
  { id: 'agt-1', kind: 'agent', handle: 'build-agent', displayName: 'Build Agent', status: 'active', role: 'agent', provenance: 'managed' },
];

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

function routeMock({ principals = directory, meId = 'own-1', status = 200 }: { principals?: typeof directory; meId?: string | null; status?: number } = {}) {
  mockFetch.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/principals/me')) {
      const me = principals.find(p => p.id === meId);
      return me ? jsonResponse({ success: true, principal: me }) : jsonResponse({ success: false }, false, 404);
    }
    if (/\/principals(\?[^/]*)?$/.test(String(url))) {
      if (status === 503) return jsonResponse({ success: false }, false, 503);
      if (status !== 200) return jsonResponse({ success: false }, false, status);
      return jsonResponse({ success: true, principals });
    }
    return jsonResponse({ success: false }, false, 404);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(cleanup);

describe('PrincipalsPage', () => {
  test('queries each kind independently on All (limit=50) and pages per-kind with the full-width Load more bar', async () => {
    const extraAgent = { id: 'agt-2', kind: 'agent', handle: 'zulu-agent', displayName: 'Zulu Agent', status: 'active', role: 'agent', provenance: 'managed' };
    const urls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      const target = String(url);
      urls.push(target);
      if (target.endsWith('/principals/me')) return jsonResponse({ success: true, principal: directory.find(p => p.id === 'own-1') });
      if (target.includes('kind=human')) {
        return jsonResponse({ success: true, principals: [directory[1]], pagination: {
          limit: 50, offset: 0, sort: 'handle', returned: 1, total: 1, hasMore: false, nextCursor: null,
        } });
      }
      if (target.includes('kind=service')) {
        return jsonResponse({ success: true, principals: [directory[0]], pagination: {
          limit: 50, offset: 0, sort: 'handle', returned: 1, total: 1, hasMore: false, nextCursor: null,
        } });
      }
      if (target.includes('kind=agent') && target.includes('offset=1')) {
        return jsonResponse({ success: true, principals: [extraAgent], pagination: {
          limit: 50, offset: 1, sort: 'handle', returned: 1, total: 2, hasMore: false, nextCursor: null,
        } });
      }
      if (target.includes('kind=agent')) {
        return jsonResponse({ success: true, principals: [directory[2]], pagination: {
          limit: 50, offset: 0, sort: 'handle', returned: 1, total: 2, hasMore: true, nextCursor: null,
        } });
      }
      return jsonResponse({ success: false }, false, 404);
    });
    render(<PrincipalsPage />);
    expect(await screen.findByText('dashboard_user', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('system', { selector: 'span' })).toBeInTheDocument();
    expect(screen.getByText('build-agent', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByText('zulu-agent')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 3 of 4 identities')).toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 2')).toBeInTheDocument();
    const loadMoreBtn = screen.getByRole('button', { name: 'Load more agent identities (showing 1 of 2 — 1 remaining)' });
    expect(loadMoreBtn.className).toContain('btn-full');
    await userEvent.click(loadMoreBtn);
    expect(await screen.findByText('zulu-agent')).toBeInTheDocument();
    expect(screen.getByText('Showing 4 of 4 identities')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load more/ })).not.toBeInTheDocument();
    const listReads = urls.filter(u => /\/principals\?/.test(u));
    expect(listReads.map(u => u.replace(/^.*\/principals/, '/principals'))).toEqual([
      '/principals?limit=50&kind=human&sort=handle',
      '/principals?limit=50&kind=service&sort=handle',
      '/principals?limit=50&kind=agent&sort=handle',
      '/principals?limit=50&kind=agent&sort=handle&offset=1',
    ]);
    expect(urls.some(u => u.endsWith('/principals'))).toBe(false);
    expect(document.querySelector('.principals-count')?.textContent).toBe('4');
  });

  test('renders all 4 humans and 2 services on Page 1 alongside 60 agent-* rows, and keeps humans uncrowded on Roles & passwords', async () => {
    const humans = ['admin', 'dithus', 'wadera', 'walter'].map((handle, i) => ({
      id: `hum-${i + 1}`,
      kind: 'human' as const,
      handle,
      displayName: `Person ${handle}`,
      status: 'active' as const,
      role: handle === 'admin' ? 'admin' : 'user',
      provenance: 'bootstrap' as const,
    }));
    const services = ['system', 'ci-connector'].map((handle, i) => ({
      id: `svc-${i + 1}`,
      kind: 'service' as const,
      handle,
      displayName: `Svc ${handle}`,
      status: 'active' as const,
      role: 'service',
      provenance: 'bootstrap' as const,
    }));
    const agents = Array.from({ length: 60 }, (_, i) => ({
      id: `agt-${i + 1}`,
      kind: 'agent' as const,
      handle: `agent-${String(i + 1).padStart(3, '0')}`,
      displayName: `Agent ${i + 1}`,
      status: 'active' as const,
      role: 'agent',
      provenance: 'managed' as const,
    }));
    const allRows = [...humans, ...services, ...agents];

    const pageUrls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      const target = String(url);
      if (target.endsWith('/principals/me')) {
        return jsonResponse({ success: true, principal: humans[0] });
      }
      if (target.endsWith('/principals/roles')) {
        return jsonResponse({ success: true, roles: [{ name: 'user', description: 'User' }] });
      }
      if (/\/principals\?/.test(target)) {
        pageUrls.push(target);
        const parsed = new URL(target, 'http://localhost');
        const kind = parsed.searchParams.get('kind');
        const limit = Number(parsed.searchParams.get('limit') || '50');
        const offset = Number(parsed.searchParams.get('offset') || '0');
        const filtered = kind ? allRows.filter(r => r.kind === kind) : allRows;
        const slice = filtered.slice(offset, offset + limit);
        return jsonResponse({
          success: true,
          principals: slice,
          pagination: {
            limit,
            offset,
            returned: slice.length,
            total: filtered.length,
            hasMore: offset + slice.length < filtered.length,
            nextCursor: null,
          },
        });
      }
      return jsonResponse({ success: false }, false, 404);
    });

    render(<PrincipalsPage />);
    for (const handle of ['admin', 'dithus', 'wadera', 'walter', 'system', 'ci-connector']) {
      expect(await screen.findByRole('link', { name: `Open ${handle}` })).toBeInTheDocument();
    }
    expect(screen.getByRole('link', { name: 'Open agent-001' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open agent-050' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open agent-051' })).not.toBeInTheDocument();
    expect(document.querySelector('.principals-count')?.textContent).toBe('66');
    expect(screen.getByText('Showing 50 of 60')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more agent identities (showing 50 of 60 — 10 remaining)' })).toBeInTheDocument();

    // Selecting a single kind pill disables the other kinds and queries ONLY that kind on filter changes.
    pageUrls.length = 0;
    await userEvent.click(screen.getByRole('button', { name: 'human' }));
    expect(document.querySelector('.principals-count')?.textContent).toBe('4');
    await userEvent.type(screen.getByLabelText('Search principals'), 'wad');
    await waitFor(() => expect(pageUrls.some(u => u.includes('kind=human') && u.includes('q=wad'))).toBe(true));
    expect(pageUrls.some(u => u.includes('kind=service'))).toBe(false);
    expect(pageUrls.some(u => u.includes('kind=agent'))).toBe(false);

    // Roles & passwords queries per kind so agent-* never crowds out humans in RolePanel or SetPasswordPanel.
    pageUrls.length = 0;
    await userEvent.click(screen.getByRole('tab', { name: 'Roles & passwords' }));
    await screen.findByRole('heading', { name: /Passwords/ });
    await waitFor(() => expect(pageUrls.some(u => u.includes('kind=human'))).toBe(true));
    const pwTrigger = document.getElementById('axm-password-principal') as HTMLButtonElement;
    await userEvent.click(pwTrigger);
    expect(await screen.findByText(/dithus/)).toBeInTheDocument();
    expect(screen.getByText(/wadera/)).toBeInTheDocument();
    expect(screen.getByText(/walter/)).toBeInTheDocument();
  });

  test('passes server-side q, kind, status, and sort parameters to GET /principals', async () => {
    const urls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      const target = String(url);
      urls.push(target);
      if (target.endsWith('/principals/me')) {
        return jsonResponse({ success: true, principal: directory.find(p => p.id === 'own-1') });
      }
      return jsonResponse({
        success: true,
        principals: directory,
        pagination: { limit: 50, offset: 0, sort: 'kind', returned: directory.length, total: directory.length, hasMore: false, nextCursor: null },
      });
    });
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    await userEvent.type(screen.getByLabelText('Search principals'), 'build');
    await waitFor(() => expect(urls.some(u => u.includes('q=build'))).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: 'agent' }));
    await waitFor(() => expect(urls.some(u => u.includes('kind=agent'))).toBe(true));
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'active');
    await waitFor(() => expect(urls.some(u => u.includes('status=active'))).toBe(true));
    await userEvent.selectOptions(screen.getByLabelText('Sort'), 'kind');
    await waitFor(() => expect(urls.some(u => u.includes('sort=kind'))).toBe(true));
  });

  test('switches between Identities and Roles & passwords tabs cleanly', async () => {
    routeMock();
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    expect(screen.getByRole('tab', { name: 'Identities' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('heading', { name: /^Roles$/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Roles & passwords' }));
    expect(await screen.findByRole('heading', { name: /^Roles$/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Passwords/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('Search principals')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: 'Identities' }));
    expect(await screen.findByText('build-agent')).toBeInTheDocument();
  });

  test('renders the directory grouped by kind', async () => {
    routeMock();
    render(<PrincipalsPage />);
    expect(await screen.findByText('build-agent')).toBeInTheDocument();
    expect(screen.getByText('system', { selector: 'span' })).toBeInTheDocument();
  });

  test('protected principals show a disabled toggle with an explanation', async () => {
    routeMock();
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    const buttons = screen.getAllByRole('button', { name: 'Disable' });
    const protectedButton = buttons.find(b => b.hasAttribute('title') && b.title.includes('system principal'));
    expect(protectedButton).toBeTruthy();
    expect(protectedButton).toBeDisabled();
    // The owner's own row (me) has no toggle at all.
    const ownerRow = screen.getByText('dashboard_user').closest('[role="row"]');
    expect(ownerRow?.querySelector('button')).toBeNull();
  });

  test('a regular principal keeps a live toggle that busies while in flight', async () => {
    routeMock();
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    const agentRow = screen.getByText('build-agent').closest('[role="row"]') as HTMLElement;
    const toggle = agentRow.querySelector('button.principals-toggle') as HTMLButtonElement;
    expect(toggle).not.toBeDisabled();

    let resolvePatch: (value: Response) => void = () => {};
    const base = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return new Promise<Response>(resolve => { resolvePatch = resolve; });
      return base(url);
    });
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
    resolvePatch(jsonResponse({ success: true }));
    await waitFor(() => expect(toggle).not.toBeDisabled());
  });

  test('filters that match nothing render a no-match state with a clear action', async () => {
    routeMock();
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    await userEvent.type(screen.getByLabelText('Search principals'), 'zzz-nobody');
    expect(screen.getByText(/No principals match the current filters/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('build-agent')).toBeInTheDocument();
  });

  /*
   * The four-field "New principal" form is gone (card `5592baf6`). It could
   * not complete two of the three kinds it offered — Service answered 422
   * PURPOSE_REQUIRED because it never asked for a purpose (defect
   * `43fcd071`), and Agent, its own default, answered 422 AGENT_MINT_ONLY —
   * so what this page owes is the one flow, opened. The flow itself is
   * measured in `components/identity/CreateIdentityWizard.test.tsx`.
   */
  test('Create identity opens the one wizard, with all three kinds', async () => {
    routeMock();
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    expect(screen.queryByRole('button', { name: /New principal/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Create identity/ }));
    expect(await screen.findByRole('heading', { name: /Create identity/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Human/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Service/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Agent/ })).toBeInTheDocument();
  });

  test('503 renders the benign not-migrated state, not an error', async () => {
    routeMock({ status: 503 });
    render(<PrincipalsPage />);
    expect(await screen.findByText(/identity substrate is not migrated/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('a failed lookup renders an error with retry, never an empty directory', async () => {
    routeMock({ status: 500 });
    render(<PrincipalsPage />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load principals');
    expect(screen.queryByText('No principals found.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  // Card ff410dc4 (SQ-4): the owner's directory listed dozens of terminated
  // archive rows interleaved with live ones. Non-active rows fold per kind,
  // with a count, and stay readable; status and sort are controls.
  const folding = [
    ...directory,
    { id: 'agt-2', kind: 'agent', handle: 'archive-agent-1', displayName: null, status: 'terminated', role: 'agent', provenance: 'managed', lastSeenAt: '2026-10-01T10:00:00.000Z' },
    { id: 'agt-3', kind: 'agent', handle: 'archive-agent-2', displayName: null, status: 'disabled', role: 'agent', provenance: 'managed', lastSeenAt: '2026-10-19T10:00:00.000Z' },
    { id: 'agt-4', kind: 'agent', handle: 'agent-zulu', displayName: null, status: 'active', role: 'agent', provenance: 'managed', lastSeenAt: '2026-10-20T10:00:00.000Z' },
  ] as unknown as typeof directory;

  test('non-active identities fold per kind into one collapsed section with a count (ff410dc4)', async () => {
    routeMock({ principals: folding });
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    const live = screen.getAllByRole('table', { name: 'Accounts' });
    expect(live.some(t => t.textContent?.includes('archive-agent-1'))).toBe(false);
    const folded = screen.getByRole('table', { name: 'Non-active agent identities' });
    expect(folded.closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText('Non-active agent identities (2)')).toBeInTheDocument();
    expect(folded).toHaveTextContent('archive-agent-1');
    expect(folded).toHaveTextContent('archive-agent-2');
    expect(folded).not.toHaveTextContent('build-agent');
    // The other kinds have nothing non-active, so nothing folds there.
    expect(screen.queryByText(/Non-active human identities/)).not.toBeInTheDocument();
  });

  test('the Status filter shows only active or only non-active rows, opened (ff410dc4)', async () => {
    routeMock({ principals: folding });
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'active');
    expect(screen.queryByText('archive-agent-1')).not.toBeInTheDocument();
    expect(screen.getByText('agent-zulu')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'non-active');
    expect(screen.queryByText('build-agent')).not.toBeInTheDocument();
    const folded = screen.getByRole('table', { name: 'Non-active agent identities' });
    expect(folded.closest('details')).toHaveAttribute('open');
  });

  test('Sort by last seen orders each section newest first; the default is by handle (ff410dc4)', async () => {
    routeMock({ principals: folding });
    render(<PrincipalsPage />);
    await screen.findByText('build-agent');
    const handles = (name: string) => Array.from(screen.getByRole('table', { name }).querySelectorAll('[role="row"]'))
      .slice(1).map(r => r.querySelector('.principals-open')?.textContent);
    expect(handles('Non-active agent identities')).toEqual(['archive-agent-1', 'archive-agent-2']);
    await userEvent.selectOptions(screen.getByLabelText('Sort'), 'last-seen');
    expect(handles('Non-active agent identities')).toEqual(['archive-agent-2', 'archive-agent-1']);
  });

  test('renders active humans immediately at the top and shows loading state + preserves focus while Load more runs', async () => {
    let resolvePage2!: (res: Response) => void;
    const page2Promise = new Promise<Response>((resolve) => {
      resolvePage2 = resolve;
    });
    const activeHumans = [
      { id: 'hum-wad', kind: 'human' as const, handle: 'wadera', displayName: 'Wadera', status: 'active' as const, role: 'user', provenance: 'managed' as const },
      { id: 'hum-wal', kind: 'human' as const, handle: 'walter', displayName: 'Walter', status: 'active' as const, role: 'admin', provenance: 'managed' as const },
    ];
    const disabledBatch = Array.from({ length: 48 }, (_, i) => ({
      id: `hum-dis-${i + 1}`,
      kind: 'human' as const,
      handle: `c3-test-${String(i + 1).padStart(3, '0')}`,
      displayName: null,
      status: 'disabled' as const,
      role: 'user',
      provenance: 'managed' as const,
    }));
    const page2Rows = [
      { id: 'hum-dis-49', kind: 'human' as const, handle: 'c3-test-049', displayName: null, status: 'disabled' as const, role: 'user', provenance: 'managed' as const },
    ];
    const requestedUrls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.endsWith('/principals/me')) return jsonResponse({ success: true, principal: activeHumans[1] });
      if (target.endsWith('/principals/roles')) return jsonResponse({ success: true, roles: [{ name: 'user', description: 'User' }] });
      if (target.includes('kind=human') && target.includes('cursor=pc1.page1')) {
        return page2Promise;
      }
      if (target.includes('kind=human')) {
        return jsonResponse({
          success: true,
          principals: [...activeHumans, ...disabledBatch],
          pagination: { limit: 50, offset: 0, sort: 'handle', returned: 50, total: 109, hasMore: true, nextCursor: 'pc1.page1' },
        });
      }
      return jsonResponse({
        success: true,
        principals: [],
        pagination: { limit: 50, offset: 0, sort: 'handle', returned: 0, total: 0, hasMore: false, nextCursor: null },
      });
    });

    render(<PrincipalsPage />);
    expect(await screen.findByRole('link', { name: 'Open wadera' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open walter' })).toBeInTheDocument();
    const accountsTable = screen.getByRole('table', { name: 'Accounts' });
    expect(accountsTable).toHaveTextContent('wadera');
    expect(accountsTable).toHaveTextContent('walter');
    expect(accountsTable).not.toHaveTextContent('c3-test-001');

    const loadBtn = screen.getByRole('button', { name: 'Load more human identities (showing 50 of 109 — 59 remaining)' });
    expect(loadBtn.className).toContain('btn-full');
    loadBtn.focus();
    expect(loadBtn).toHaveFocus();

    await userEvent.click(loadBtn);
    const loadingBtn = await screen.findByRole('button', { name: 'Loading more human identities…' });
    expect(loadingBtn).toHaveAttribute('aria-disabled', 'true');
    expect(loadingBtn).toHaveFocus();
    // Clicking again while in-flight is ignored.
    await userEvent.click(loadingBtn);
    expect(requestedUrls.filter((u) => u.includes('cursor=pc1.page1'))).toHaveLength(1);

    resolvePage2(jsonResponse({
      success: true,
      principals: page2Rows,
      pagination: { limit: 50, offset: 50, sort: 'handle', returned: 1, total: 51, hasMore: false, nextCursor: null },
    }));
    expect(await screen.findByText('c3-test-049')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load more human identities/ })).not.toBeInTheDocument();
  });

  test('sorts Identity, Role, Harness, Status, and Last seen on column header clicks with aria-sort and direction toggles', async () => {
    const alice = {
      id: 'human-alice',
      kind: 'human',
      handle: 'alice',
      displayName: 'Alice',
      role: 'member',
      harness: 'codex',
      status: 'active',
      provenance: 'bootstrap',
      lastSeenAt: '2026-12-10T10:00:00.000Z',
    };
    const bob = {
      id: 'human-bob',
      kind: 'human',
      handle: 'bob',
      displayName: 'Bob',
      role: 'admin',
      harness: null,
      status: 'active',
      provenance: 'bootstrap',
      lastSeenAt: null,
    };
    const carol = {
      id: 'human-carol',
      kind: 'human',
      handle: 'carol',
      displayName: 'Carol',
      role: 'viewer',
      harness: 'claude',
      status: 'active',
      provenance: 'bootstrap',
      lastSeenAt: '2026-12-12T10:00:00.000Z',
    };

    const requestedUrls: string[] = [];
    mockFetch.mockImplementation(async (url: string) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.endsWith('/principals/me')) return jsonResponse({ success: true, principal: directory[1], scopes: ['root'], delegationEligible: false });
      if (target.includes('kind=human')) {
        return jsonResponse({
          success: true,
          principals: [alice, bob, carol],
          pagination: { limit: 50, offset: 0, sort: 'handle', sortDir: 'asc', returned: 3, total: 3, hasMore: false, nextCursor: null },
        });
      }
      return jsonResponse({
        success: true,
        principals: [],
        pagination: { limit: 50, offset: 0, sort: 'handle', sortDir: 'asc', returned: 0, total: 0, hasMore: false, nextCursor: null },
      });
    });

    render(<PrincipalsPage />);
    expect(await screen.findByRole('link', { name: 'Open alice' })).toBeInTheDocument();

    const rowHandles = () => screen.getAllByRole('link', { name: /^Open / }).map((el) => el.textContent?.trim());

    expect(screen.getByRole('columnheader', { name: 'Identity' })).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.getByRole('columnheader', { name: 'Role' })).toHaveAttribute('aria-sort', 'none');
    expect(rowHandles()).toEqual(['alice', 'bob', 'carol']);

    // Re-click Identity -> toggles to descending
    await userEvent.click(screen.getByRole('button', { name: 'Identity' }));
    expect(screen.getByRole('columnheader', { name: 'Identity' })).toHaveAttribute('aria-sort', 'descending');
    expect(rowHandles()).toEqual(['carol', 'bob', 'alice']);
    expect(requestedUrls.some((u) => u.includes('sort=handle&sortDir=desc'))).toBe(true);

    // Click Role -> ascending (admin, member, viewer)
    await userEvent.click(screen.getByRole('button', { name: 'Role' }));
    expect(screen.getByRole('columnheader', { name: 'Role' })).toHaveAttribute('aria-sort', 'ascending');
    expect(rowHandles()).toEqual(['bob', 'alice', 'carol']);
    expect(requestedUrls.some((u) => u.includes('sort=role&sortDir=asc'))).toBe(true);

    // Re-click Role -> descending (viewer, member, admin)
    await userEvent.click(screen.getByRole('button', { name: 'Role' }));
    expect(screen.getByRole('columnheader', { name: 'Role' })).toHaveAttribute('aria-sort', 'descending');
    expect(rowHandles()).toEqual(['carol', 'alice', 'bob']);
    expect(requestedUrls.some((u) => u.includes('sort=role&sortDir=desc'))).toBe(true);

    // Click Harness -> ascending, nulls always last (claude, codex, null bob)
    await userEvent.click(screen.getByRole('button', { name: 'Harness' }));
    expect(screen.getByRole('columnheader', { name: 'Harness' })).toHaveAttribute('aria-sort', 'ascending');
    expect(rowHandles()).toEqual(['carol', 'alice', 'bob']);
    expect(requestedUrls.some((u) => u.includes('sort=harness&sortDir=asc'))).toBe(true);

    // Click Status -> sends sort=status&sortDir=asc, re-click sends desc
    await userEvent.click(screen.getByRole('button', { name: 'Status' }));
    expect(screen.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'ascending');
    expect(requestedUrls.some((u) => u.includes('sort=status&sortDir=asc'))).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Status' }));
    expect(screen.getByRole('columnheader', { name: 'Status' })).toHaveAttribute('aria-sort', 'descending');
    expect(requestedUrls.some((u) => u.includes('sort=status&sortDir=desc'))).toBe(true);

    // Click Last seen -> defaults to descending (newest first, never-seen last), re-click toggles ascending (oldest first, never-seen still last)
    await userEvent.click(screen.getByRole('button', { name: 'Last seen' }));
    expect(screen.getByRole('columnheader', { name: 'Last seen' })).toHaveAttribute('aria-sort', 'descending');
    expect(rowHandles()).toEqual(['carol', 'alice', 'bob']);
    expect(requestedUrls.some((u) => u.includes('sort=last-seen&sortDir=desc'))).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: 'Last seen' }));
    expect(screen.getByRole('columnheader', { name: 'Last seen' })).toHaveAttribute('aria-sort', 'ascending');
    expect(rowHandles()).toEqual(['alice', 'carol', 'bob']);
    expect(requestedUrls.some((u) => u.includes('sort=last-seen&sortDir=asc'))).toBe(true);
  });
});
