// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { vi, test, expect, afterEach } from 'vitest';
import { KnowledgePage, knowledgeViewSearch } from './KnowledgePage';
import KnowledgeReadPage from './KnowledgeReadPage';
import { KnowledgeGraphPage } from './KnowledgeGraphPage';
import { authenticatedFetch } from '../utils/auth';

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const SOURCE = { id: 'a1111111-1111-4111-8111-111111111111', name: 'Notes', slug: 'notes', categories: ['note'], claimsMode: 'asserted', protocol_version: 2 };
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

function serve() {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [SOURCE] });
    if (url.includes('/knowledge-source-status/')) return ok({ audience: 'own', windowDays: 7, reached: { searches: 2, gets: 0, lastAt: null }, sourceFailure: {}, refusedForCaller: {}, recordedBy: 'As recorded by the core.' });
    throw new Error('unexpected read ' + url);
  });
}
// KV-8: the page writes its view into the address; every test starts from a clean one.
afterEach(() => { cleanup(); vi.clearAllMocks(); sessionStorage.clear(); window.history.replaceState(null, '', '/'); });

test('the page has a Search tab, selected first, and a Sources tab, as one APG tablist with its tabpanel', async () => {
  serve();
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  const tablist = screen.getByRole('tablist', { name: 'Knowledge view' });
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]')).map((t) => t.textContent);
  expect(tabs).toEqual(['Overview', 'Search', 'Sources', 'Repositories']);
  expect(screen.getByRole('tab', { name: 'Search' })).toHaveAttribute('aria-selected', 'true');
  const panel = screen.getByRole('tabpanel');
  expect(panel).toHaveAttribute('aria-labelledby', 'knowledge-tab-search');
  expect(screen.getByRole('tab', { name: 'Search' })).toHaveAttribute('aria-controls', panel.id);
  await screen.findByText(/^Searching /);
  // The Sources tab reads nothing until it is opened.
  expect(vi.mocked(authenticatedFetch).mock.calls.some(([u]) => String(u).includes('/knowledge-source-'))).toBe(false);
});

test('opening Sources lists the source; going back leaves the typed query and the search page as they were', async () => {
  serve();
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  await screen.findByText(/^Searching /);
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'needle' } });
  fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
  // Owner ruling E622: a person who is not an administrator reads "Sources I can use".
  expect(await screen.findByRole('heading', { name: 'Sources I can use' })).toBeInTheDocument();
  expect(await screen.findByRole('heading', { name: 'Notes' })).toBeInTheDocument();
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'knowledge-tab-sources');
  expect(screen.queryByLabelText('Search knowledge')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }));
  await waitFor(() => expect(screen.getByLabelText('Search knowledge')).toHaveValue('needle'));
});

/**
 * F14-3b (section 3.2, C4): the Access tab. `me` carries the role and scopes the
 * page reads; `access` is the core's answer for the first external source.
 */
function serveAccess(me: { role: string; scopes?: string[] }, access: { status: number; body?: unknown }) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active', role: me.role }, scopes: me.scopes });
    if (url.endsWith('/knowledge-source-administration')) return ok({ sources: [{ ...SOURCE, inProcess: false, registrationOrigin: 'by-hand', ownerPlane: null }] });
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [SOURCE] });
    if (url.includes('/knowledge-source-access/')) return { ok: access.status === 200, status: access.status, json: async () => access.body } as Response;
    if (url.includes('/knowledge-shared-writers')) return ok({ success: true, source: { id: SOURCE.id, slug: 'notes', name: 'Notes' }, scope: 'organisation', writers: [] });
    throw new Error('unexpected read ' + url);
  });
}
const ownerAnswer = { success: true, viewer: 'owner', export: null, projects: [{ id: 'e1111111-1111-4111-8111-111111111111', name: 'Owned project', active: true, exported: false, grants: [] }], truncated: false, sharedWriters: { scope: 'organisation', writers: [] } };
const accessReads = () => vi.mocked(authenticatedFetch).mock.calls.filter(([u]) => String(u).includes('/knowledge-source-access/'));

test('a Project owner gets an Access tab once the core says so, and it lists their Project', async () => {
  serveAccess({ role: 'user', scopes: ['projects:read', 'projects:write'] }, { status: 200, body: ownerAnswer });
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  const tab = await screen.findByRole('tab', { name: 'Access' });
  expect(Array.from(screen.getByRole('tablist', { name: 'Knowledge view' }).querySelectorAll('[role="tab"]')).map((t) => t.textContent)).toEqual(['Overview', 'Search', 'Sources', 'Repositories', 'Access']);
  fireEvent.click(tab);
  expect(await screen.findByRole('heading', { name: 'Owned project' })).toBeInTheDocument();
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'knowledge-tab-access');
});

test('a person the core gives no standing sees no Access tab', async () => {
  serveAccess({ role: 'user', scopes: ['projects:write'] }, { status: 200, body: { ...ownerAnswer, viewer: 'none', projects: [] } });
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  await waitFor(() => expect(accessReads()).toHaveLength(1));
  await screen.findByText(/^Searching /);
  expect(screen.queryByRole('tab', { name: 'Access' })).toBeNull();
});

test('a person without the owner scope is not even asked', async () => {
  serveAccess({ role: 'viewer', scopes: ['projects:read'] }, { status: 200, body: ownerAnswer });
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  await screen.findByText(/^Searching /);
  await waitFor(() => expect(vi.mocked(authenticatedFetch).mock.calls.some(([u]) => String(u).endsWith('/principals/me'))).toBe(true));
  expect(screen.queryByRole('tab', { name: 'Access' })).toBeNull();
  expect(accessReads()).toHaveLength(0);
});

test('an administrator gets the Access tab without the page asking for it first', async () => {
  serveAccess({ role: 'admin', scopes: ['root'] }, { status: 200, body: { ...ownerAnswer, viewer: 'administrator' } });
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  expect(await screen.findByRole('tab', { name: 'Access' })).toBeInTheDocument();
  expect(accessReads()).toHaveLength(0);
});

test('ArrowRight moves from Search to Sources, as a tablist does', async () => {
  serve();
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  const search = screen.getByRole('tab', { name: 'Search' });
  search.focus();
  fireEvent.keyDown(search, { key: 'ArrowRight' });
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Sources' })).toHaveAttribute('aria-selected', 'true'));
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Sources' }));
});

test('the Notes tab appears only when a queryable source declares notes support, reads nothing until opened, and shares the reader (F14 ?3.6, notes design ?6 N9, D-5)', async () => {
  const noteSource = {
    ...SOURCE,
    categories: ['relaybrain:note-moc', 'relaybrain:note-session'],
    notes: { protocol_version: 1 as const, neighbourhood: true as const },
  };
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [noteSource] });
    if (url.endsWith('/knowledge-queries')) {
      return ok({
        success: true,
        coverage: { consulted: [noteSource.id], answered: [noteSource.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] },
        groups: [{ sourceId: noteSource.id, sourceSlug: 'notes', results: [{ handle: 'kh.moc.1', title: 'Project MOC', snippet: 'Index', contentKind: 'docs', category: 'relaybrain:note-moc', compartment: { id: 'c1', label: 'Project' } }] }],
        auditRef: 'ka_' + '1'.repeat(32),
      });
    }
    if (url.includes('/knowledge-contents?')) {
      return ok({
        success: true,
        protocol_version: 2,
        status: 'content',
        content_base64: btoa('# Project MOC body'),
        sha256: 'a'.repeat(64),
        offset: 0,
        byteLength: 18,
        totalBytes: 18,
        truncated: false,
        provenance: { sourceId: noteSource.id, compartment: { id: 'c1', label: 'Project' }, contentKind: 'docs', category: 'relaybrain:note-moc' },
        retrieval: { status: 'complete', reasons: [] },
        auditRef: '33333333-3333-4333-8333-333333333333',
      });
    }
    throw new Error('unexpected read ' + url);
  });

  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  const notesTab = await screen.findByRole('tab', { name: 'Notes' });
  expect(Array.from(screen.getByRole('tablist', { name: 'Knowledge view' }).querySelectorAll('[role="tab"]')).map((t) => t.textContent))
    .toEqual(['Overview', 'Search', 'Sources', 'Repositories', 'Notes']);
  // The Notes tab queries nothing until it is opened.
  expect(vi.mocked(authenticatedFetch).mock.calls.some(([u]) => String(u).endsWith('/knowledge-queries'))).toBe(false);

  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'keep-me' } });
  fireEvent.click(notesTab);
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'knowledge-tab-notes');
  const mocButton = await screen.findByRole('button', { name: 'Project MOC' });

  // Clicking a note in the Notes tab opens the shared KnowledgeReader dialog.
  fireEvent.click(mocButton);
  expect(await screen.findByRole('dialog', { name: 'Project MOC' })).toBeInTheDocument();
  expect(await screen.findByText('# Project MOC body')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close the reader' }));

  // Switching back to Search leaves the typed search query intact.
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }));
  await waitFor(() => expect(screen.getByLabelText('Search knowledge')).toHaveValue('keep-me'));
});

/**
 * KV-8 (card 4efb6f86): the view is addressable. `?tab=` opens a tab the viewer is shown (else Search, as before),
 * the page writes its view back in place, and a note opened from Browse carries the view so the reader's back
 * arrow returns to it.
 */
const VAULT = { ...SOURCE, name: 'Vault', categories: ['kf:shared'], notes: { protocol_version: 1 as const, list: true as const } };
const listPage = { success: true, protocol_version: 2, status: 'list', sourceId: VAULT.id, truncated: false, retrieval: { status: 'complete', reasons: [] }, auditRef: 'a',
  notes: [{ handle: 'kh.a', title: 'Note a', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c1', label: 'Shared' }, snippet: 'About a' }] };
const noteContent = { success: true, protocol_version: 2, status: 'content', content_base64: btoa('# Note a\n\ntext\n'), sha256: 'a'.repeat(64), offset: 0, byteLength: 16, totalBytes: 16,
  truncated: false, provenance: { sourceId: VAULT.id, compartment: { id: 'c1', label: 'Shared' }, contentKind: 'docs', category: 'kf:shared' }, retrieval: { status: 'complete', reasons: [] },
  auditRef: '33333333-3333-4333-8333-333333333333' };
function serveVault(sources: unknown[] = [VAULT]) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources });
    if (url.includes('/knowledge-notes?')) return ok(listPage);
    if (url.includes('/knowledge-contents?')) return ok(noteContent);
    throw new Error('unexpected read ' + url);
  });
}
function Where() { const location = useLocation(); return <p data-testid="where">{location.pathname + location.search}</p>; }
function openKnowledge(at: string) {
  window.history.replaceState(null, '', at);
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/knowledge" element={<KnowledgePage />} />
        <Route path="/knowledge/read" element={<KnowledgeReadPage />} />
        <Route path="/knowledge/graph" element={<KnowledgeGraphPage />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

test('?tab=notes opens the Notes tab for a viewer who has it; a note opened from Browse comes back to that view', async () => {
  serveVault();
  openKnowledge('/knowledge?tab=notes&show=all');
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true'));
  const link = await screen.findByRole('link', { name: 'Note a' });
  // Browse took its choice from the address, and the page wrote its whole view back in place.
  expect((screen.getByLabelText('Show') as HTMLSelectElement).value).toBe('all');
  const view = `?tab=notes&source=${VAULT.id}&show=all`;
  await waitFor(() => expect(window.location.search).toBe(view));
  fireEvent.click(link);
  const back = await screen.findByRole('link', { name: 'Knowledge' });
  expect(back.getAttribute('href')).toBe(`/knowledge${view}`);
  fireEvent.click(back);
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/knowledge${view}`));
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Notes' })).toHaveAttribute('aria-selected', 'true'));
  expect((await screen.findByLabelText('Show') as HTMLSelectElement).value).toBe('all');
});

test('?tab=notes falls back to Search, as before, for a viewer without notes; the address follows', async () => {
  serve();
  openKnowledge('/knowledge?tab=notes');
  await screen.findByText(/^Searching /);
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Search' })).toHaveAttribute('aria-selected', 'true'));
  expect(screen.queryByRole('tab', { name: 'Notes' })).toBeNull();
  await waitFor(() => expect(window.location.search).toBe(''));
});

test('choosing a tab replaces the address, never adds a history entry', async () => {
  serve();
  openKnowledge('/knowledge');
  await screen.findByText(/^Searching /);
  const entries = window.history.length;
  fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
  await waitFor(() => expect(window.location.search).toBe('?tab=sources'));
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }));
  await waitFor(() => expect(window.location.search).toBe(''));
  expect(window.history.length).toBe(entries);
});

test('?tab=access still opens Access once the core says the tab is shown', async () => {
  serveAccess({ role: 'admin', scopes: ['root'] }, { status: 200, body: { ...ownerAnswer, viewer: 'administrator' } });
  openKnowledge('/knowledge?tab=access');
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Access' })).toHaveAttribute('aria-selected', 'true'));
  await waitFor(() => expect(window.location.search).toBe('?tab=access'));
});

test('the view search leaves defaults out and carries Browse choices only on the Browse view', () => {
  expect(knowledgeViewSearch('search', 'browse', { sourceId: 'x' })).toBe('');
  expect(knowledgeViewSearch('search', 'browse', {}, { q: 'dns', sources: ['s1'], kinds: ['docs'], categories: ['kf:shared'], archive: true, superseded: true })).toBe('?q=dns&sources=s1&kinds=docs&categories=kf%3Ashared&archive=1&superseded=1');
  expect(knowledgeViewSearch('sources', 'browse', {})).toBe('?tab=sources');
  expect(knowledgeViewSearch('notes', 'browse', { sourceId: 's', show: 'moc', area: '', order: 'title' })).toBe('?tab=notes&source=s');
  expect(knowledgeViewSearch('notes', 'browse', { show: 'hub', area: 'a b', order: 'path' })).toBe('?tab=notes&show=hub&area=a+b&order=path');
  expect(knowledgeViewSearch('notes', 'explore', { sourceId: 's', show: 'hub' })).toBe('?tab=notes&view=explore');
});
test('an address that is not the Knowledge page own is never rewritten', async () => {
  serve();
  window.history.replaceState(null, '', '/elsewhere?keep=1');
  render(<MemoryRouter><KnowledgePage /></MemoryRouter>);
  await screen.findByText(/^Searching /);
  fireEvent.click(screen.getByRole('tab', { name: 'Sources' }));
  await screen.findByRole('heading', { name: 'Sources I can use' });
  expect(window.location.pathname + window.location.search).toBe('/elsewhere?keep=1');
});
// Review round 1, N3 and N5.
test('forged Browse choices in the address make no read for those values', async () => {
  serveVault();
  openKnowledge('/knowledge?tab=notes&source=forged-source&show=bogus&area=nope&order=updated');
  await screen.findByRole('link', { name: 'Note a' });
  const reads = vi.mocked(authenticatedFetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/knowledge-notes?'));
  expect(reads.length).toBeGreaterThan(0);
  for (const read of reads) {
    const params = new URL(read, 'http://board.invalid').searchParams;
    expect(Object.fromEntries(params)).toEqual({ sourceId: VAULT.id, type: 'moc', order: 'title' });
  }
  await waitFor(() => expect(window.location.search).toBe(`?tab=notes&source=${VAULT.id}`));
});

test('"Open full page" from the Knowledge page carries the view it was opened from', async () => {
  const explorer = { ...SOURCE, categories: ['relaybrain:note-moc'], notes: { protocol_version: 1 as const, neighbourhood: true as const } };
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [explorer] });
    if (url.endsWith('/knowledge-queries')) {
      return ok({ success: true, coverage: { consulted: [explorer.id], answered: [explorer.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] },
        groups: [{ sourceId: explorer.id, sourceSlug: 'notes', results: [{ handle: 'kh.a', title: 'Project MOC', snippet: 'Index', contentKind: 'docs', category: 'relaybrain:note-moc', compartment: { id: 'c1', label: 'Project' } }] }],
        auditRef: 'ka_' + '1'.repeat(32) });
    }
    if (url.includes('/knowledge-contents?')) return ok({ ...noteContent, provenance: { ...noteContent.provenance, sourceId: explorer.id } });
    throw new Error('unexpected read ' + url);
  });
  openKnowledge('/knowledge?tab=notes');
  fireEvent.click(await screen.findByRole('button', { name: 'Project MOC' }));
  const dialog = await screen.findByRole('dialog', { name: 'Project MOC' });
  fireEvent.click(await within(dialog).findByRole('link', { name: 'Open full page' }));
  const back = await screen.findByRole('link', { name: 'Knowledge' });
  expect(back.getAttribute('href')).toBe('/knowledge?tab=notes&view=explore');
});

test('while a ?tab=access link waits for the core, the address is left as it came', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return new Promise<Response>(() => undefined);
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [SOURCE] });
    throw new Error('unexpected read ' + url);
  });
  openKnowledge('/knowledge?tab=access');
  await screen.findByText(/^Searching /);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByRole('tab', { name: 'Search' })).toHaveAttribute('aria-selected', 'true');
  expect(window.location.search).toBe('?tab=access');
});

test('after a ?tab=access link for a viewer who never gets Access, Notes then Search leaves no tab in the address', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active', role: 'viewer' }, scopes: ['projects:read'] });
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [VAULT] });
    if (url.includes('/knowledge-notes?')) return ok(listPage);
    throw new Error('unexpected read ' + url);
  });
  openKnowledge('/knowledge?tab=access');
  fireEvent.click(await screen.findByRole('tab', { name: 'Notes' }));
  await screen.findByRole('link', { name: 'Note a' });
  await waitFor(() => expect(window.location.search).toBe(`?tab=notes&source=${VAULT.id}`));
  fireEvent.click(screen.getByRole('tab', { name: 'Search' }));
  await waitFor(() => expect(window.location.search).toBe(''));
  expect(screen.queryByRole('tab', { name: 'Access' })).toBeNull();
});

// KV-UX2: URL-synced Search/Browse state, bounded per-principal sessionStorage back-cache, and Opened indicator.
test('KV-UX2 (a): Search & Browse restore from per-principal sessionStorage on Back to Knowledge without re-fetching, restore scrollY after DOM commit, show Opened badge, and Refresh re-runs', async () => {
  const scrollCalls: Array<{ y: number; hasNoteInDom: boolean }> = [];
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation((...args: unknown[]) => {
    const y = typeof args[1] === 'number' ? args[1] : 0;
    scrollCalls.push({ y, hasNoteInDom: Boolean(document.body.textContent?.includes('Note a')) });
  });
  let searchCalls = 0;
  let browseCalls = 0;
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [VAULT] });
    if (url.endsWith('/knowledge-queries')) {
      searchCalls += 1;
      return ok({
        success: true,
        coverage: { consulted: [VAULT.id], answered: [VAULT.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] },
        groups: [{ sourceId: VAULT.id, sourceSlug: 'notes', results: [{ handle: 'kh.a', title: 'Note a', snippet: 'DNS runbook', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c1', label: 'Shared' } }] }],
        auditRef: 'ka_' + '1'.repeat(32),
      });
    }
    if (url.includes('/knowledge-notes?')) {
      browseCalls += 1;
      return ok(listPage);
    }
    if (url.includes('/knowledge-contents?')) return ok(noteContent);
    throw new Error('unexpected read ' + url);
  });

  // Part 1: Search -> Quick Peek -> Open full page -> Back to Knowledge restores cached search without POST /knowledge-queries.
  const firstRender = openKnowledge('/knowledge');
  await screen.findByText(/^Searching /);
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'dns' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  const hitBtn = await screen.findByRole('button', { name: 'Note a' });
  expect(searchCalls).toBe(1);
  await waitFor(() => expect(window.location.search).toBe('?q=dns'));

  Object.defineProperty(window, 'scrollY', { configurable: true, value: 240 });
  fireEvent.click(hitBtn);
  const dialog = await screen.findByRole('dialog', { name: 'Note a' });
  // Opening in Quick Peek marks the handle as Opened.
  expect(screen.getByText('Opened')).toBeInTheDocument();
  fireEvent.click(await within(dialog).findByRole('link', { name: 'Open full page' }));
  const backFromSearch = await screen.findByRole('link', { name: 'Knowledge' });
  expect(backFromSearch.getAttribute('href')).toBe('/knowledge?q=dns');

  fireEvent.click(backFromSearch);
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/knowledge?q=dns'));
  expect(await screen.findByRole('button', { name: 'Note a' })).toBeInTheDocument();
  expect(screen.getByText(/Restored from \d{2}:\d{2}:\d{2} — Re-run search to refresh/)).toBeInTheDocument();
  expect(screen.getByText('Opened')).toBeInTheDocument();
  expect(searchCalls).toBe(1);
  await waitFor(() => expect(scrollCalls).toContainEqual({ y: 240, hasNoteInDom: true }));

  // Clicking Refresh clears the restored banner and re-issues POST /knowledge-queries.
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(searchCalls).toBe(2));
  expect(screen.queryByText(/Restored from/)).toBeNull();
  firstRender.unmount();
  cleanup();

  // Part 2: Browse -> Note link -> Back to Knowledge restores cached browse list without GET /knowledge-notes.
  openKnowledge('/knowledge?tab=notes&show=all');
  const noteLink = await screen.findByRole('link', { name: 'Note a' });
  expect(browseCalls).toBe(1);
  // Note a was already opened in this principal's session, so Browse shows Opened badge too.
  expect(screen.getByText('Opened')).toBeInTheDocument();
  const browseView = `?tab=notes&source=${VAULT.id}&show=all`;
  await waitFor(() => expect(window.location.search).toBe(browseView));

  Object.defineProperty(window, 'scrollY', { configurable: true, value: 380 });
  fireEvent.click(noteLink);
  const backFromBrowse = await screen.findByRole('link', { name: 'Knowledge' });
  expect(backFromBrowse.getAttribute('href')).toBe(`/knowledge${browseView}`);
  fireEvent.click(backFromBrowse);
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/knowledge${browseView}`));
  expect(await screen.findByRole('link', { name: 'Note a' })).toBeInTheDocument();
  expect(screen.getByText(/Restored from \d{2}:\d{2}:\d{2} — Re-run search to refresh/)).toBeInTheDocument();
  expect(browseCalls).toBe(1);
  await waitFor(() => expect(scrollCalls).toContainEqual({ y: 380, hasNoteInDom: true }));

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(browseCalls).toBe(2));
  scrollTo.mockRestore();
});

test('KV-UX2 (b): unresolved or null principal never reads or writes sessionStorage', async () => {
  let resolveMe: (res: Response) => void = () => undefined;
  const meGate = new Promise<Response>((resolve) => { resolveMe = resolve; });
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return meGate;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [VAULT] });
    if (url.endsWith('/knowledge-queries')) {
      return ok({
        success: true,
        coverage: { consulted: [VAULT.id], answered: [VAULT.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] },
        groups: [{ sourceId: VAULT.id, sourceSlug: 'notes', results: [{ handle: 'kh.a', title: 'Note a', snippet: 'Body', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c1', label: 'Shared' } }] }],
        auditRef: 'ka_' + '1'.repeat(32),
      });
    }
    if (url.includes('/knowledge-notes?')) return ok(listPage);
    throw new Error('unexpected read ' + url);
  });

  const origGet = Storage.prototype.getItem;
  const origSet = Storage.prototype.setItem;
  const origRemove = Storage.prototype.removeItem;
  const origKey = Storage.prototype.key;
  const recorded: string[] = [];
  const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, k: string) {
    if (this === window.sessionStorage) recorded.push(`get:${k}`);
    return origGet.call(this, k);
  });
  const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    if (this === window.sessionStorage) recorded.push(`set:${k}`);
    return origSet.call(this, k, v);
  });
  const removeSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
    if (this === window.sessionStorage) recorded.push(`remove:${k}`);
    return origRemove.call(this, k);
  });
  const keySpy = vi.spyOn(Storage.prototype, 'key').mockImplementation(function (this: Storage, idx: number) {
    if (this === window.sessionStorage) recorded.push(`key:${idx}`);
    return origKey.call(this, idx);
  });
  const sessionCalls = () => recorded;

  openKnowledge('/knowledge');
  await screen.findByText(/^Searching /);
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'while-unresolved' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByRole('button', { name: 'Note a' });
  fireEvent.click(screen.getByRole('tab', { name: 'Notes' }));
  await screen.findByRole('link', { name: 'Note a' });

  // Zero sessionStorage interactions while /principals/me is unresolved.
  expect(sessionCalls()).toHaveLength(0);

  // Resolve /principals/me with 404 (principal: null) and verify still zero sessionStorage interactions.
  resolveMe({ ok: false, status: 404, json: async () => ({}) } as Response);
  await new Promise((r) => setTimeout(r, 30));
  expect(sessionCalls()).toHaveLength(0);

  getSpy.mockRestore();
  setSpy.mockRestore();
  removeSpy.mockRestore();
  keySpy.mockRestore();
});

test('KV-UX2 (c): cross-principal isolation prevents Principal B from reading Principal A cached Search, Browse, or Opened state', async () => {
  let activePrincipal = 'd1111111-1111-4111-8111-111111111111';
  let searchCalls = 0;
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: activePrincipal, kind: 'human', handle: 'user', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [VAULT] });
    if (url.endsWith('/knowledge-queries')) {
      searchCalls += 1;
      const title = activePrincipal.startsWith('d111') ? 'Secret A note' : 'Public B note';
      return ok({
        success: true,
        coverage: { consulted: [VAULT.id], answered: [VAULT.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] },
        groups: [{ sourceId: VAULT.id, sourceSlug: 'notes', results: [{ handle: 'kh.shared', title, snippet: 'Snippet', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c1', label: 'Shared' } }] }],
        auditRef: 'ka_' + '1'.repeat(32),
      });
    }
    if (url.includes('/knowledge-contents?')) return ok(noteContent);
    throw new Error('unexpected read ' + url);
  });

  // Principal A searches and opens the note.
  const viewA = openKnowledge('/knowledge');
  await screen.findByText(/^Searching /);
  fireEvent.change(screen.getByLabelText('Search knowledge'), { target: { value: 'shared-query' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Secret A note' }));
  await screen.findByRole('dialog', { name: 'Secret A note' });
  expect(screen.getByText('Opened')).toBeInTheDocument();
  expect(searchCalls).toBe(1);
  viewA.unmount();
  cleanup();

  // Principal B opens the exact same URL (/knowledge?q=shared-query): must NOT see Secret A note or Opened badge, and must fetch live.
  activePrincipal = 'd2222222-2222-4222-8222-222222222222';
  openKnowledge('/knowledge?q=shared-query');
  expect(await screen.findByRole('button', { name: 'Public B note' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Secret A note' })).toBeNull();
  expect(screen.queryByText(/Restored from/)).toBeNull();
  expect(screen.queryByText('Opened')).toBeNull();
  expect(searchCalls).toBe(2);
});

test('KV-UX2 (e): 15-min TTL expiry triggers fresh fetch, LRU caps at 10 entries per principal, and >256 KiB entries are skipped', async () => {
  const {
    KNOWLEDGE_CACHE_MAX_BYTES, KNOWLEDGE_CACHE_MAX_ENTRIES, KNOWLEDGE_CACHE_TTL_MS,
    readKnowledgeSessionCache, writeKnowledgeSessionCache,
  } = await import('../components/knowledge/knowledgeSessionCache');
  const pid = 'd1111111-1111-4111-8111-111111111111';
  const baseAnswer = {
    success: true,
    coverage: { consulted: [VAULT.id], answered: [VAULT.id], timedOut: [], unavailable: [], refusedBySource: [], refusedByPolicy: [], skipped: [], truncatedResults: [], invalidResults: [] },
    groups: [{ sourceId: VAULT.id, sourceSlug: 'notes', results: [{ handle: 'kh.1', title: 'Cached hit', snippet: 's', contentKind: 'docs', category: 'kf:shared', compartment: { id: 'c1', label: 'Shared' } }] }],
    auditRef: 'ka_' + '1'.repeat(32),
  };
  const makePayload = (q: string) => ({
    kind: 'search' as const, scrollY: 0, query: q, askedQuery: q, answer: baseAnswer,
    selected: [], allSources: true, kinds: ['code', 'docs', 'data'], categories: [], allCategories: true,
    includeArchive: false, includeSuperseded: false,
  });

  // 1. >256 KiB payload is rejected and never stored.
  const hugeQuery = 'x'.repeat(KNOWLEDGE_CACHE_MAX_BYTES + 1024);
  expect(writeKnowledgeSessionCache(pid, '?q=huge', makePayload(hugeQuery), 1000)).toBe(false);
  expect(readKnowledgeSessionCache(pid, '?q=huge', 1000)).toBeNull();

  // 2. LRU cap at 10 entries per principal: writing 12 entries keeps only the 10 most recently accessed.
  for (let i = 1; i <= 10; i += 1) {
    expect(writeKnowledgeSessionCache(pid, `?q=item-${i}`, makePayload(`item-${i}`), 1000 + i)).toBe(true);
  }
  // Touch item-1 at t=2000 so item-2 becomes the oldest LRU entry.
  expect(readKnowledgeSessionCache(pid, '?q=item-1', 2000)).not.toBeNull();
  expect(writeKnowledgeSessionCache(pid, '?q=item-11', makePayload('item-11'), 2001)).toBe(true);
  expect(readKnowledgeSessionCache(pid, '?q=item-2', 2002)).toBeNull();
  expect(readKnowledgeSessionCache(pid, '?q=item-1', 2002)).not.toBeNull();
  const storedForPid = Array.from({ length: sessionStorage.length }, (_, idx) => sessionStorage.key(idx)!)
    .filter((k) => k.startsWith(`rh_kn_cache_v1:${pid}:`));
  expect(storedForPid).toHaveLength(KNOWLEDGE_CACHE_MAX_ENTRIES);

  // 3. TTL expiry (> 15 min): an entry older than KNOWLEDGE_CACHE_TTL_MS is evicted and triggers a fresh network fetch.
  sessionStorage.clear();
  const expiredAt = Date.now() - KNOWLEDGE_CACHE_TTL_MS - 5000;
  writeKnowledgeSessionCache(pid, '?q=expired', makePayload('expired'), expiredAt);
  let liveQueries = 0;
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: pid, kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [VAULT] });
    if (url.endsWith('/knowledge-queries')) {
      liveQueries += 1;
      return ok(baseAnswer);
    }
    throw new Error('unexpected read ' + url);
  });
  openKnowledge('/knowledge?q=expired');
  expect(await screen.findByRole('button', { name: 'Cached hit' })).toBeInTheDocument();
  expect(liveQueries).toBe(1);
  expect(screen.queryByText(/Restored from/)).toBeNull();
});

// KV-G6b+TAB: 5th top-level Graph tab (`?tab=graph`), v5/v6 gating, pre-G6a fallback, and cold-entry redirect.
test('KV-G6b+TAB: Graph tab appears when s.notes?.list === true or sourceDeclaresGraph(s), reads nothing until opened, and degrades cleanly on pre-G6a source_protocol_error', async () => {
  let noteListCalls = 0;
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [VAULT] });
    if (url.includes('/knowledge-notes?')) {
      noteListCalls += 1;
      return { ok: false, status: 403, json: async () => ({ success: false, code: 'source_protocol_error' }) } as Response;
    }
    throw new Error('unexpected read ' + url);
  });

  openKnowledge('/knowledge');
  const graphTab = await screen.findByRole('tab', { name: 'Graph' });
  expect(Array.from(screen.getByRole('tablist', { name: 'Knowledge view' }).querySelectorAll('[role="tab"]')).map((t) => t.textContent))
    .toEqual(['Overview', 'Search', 'Sources', 'Repositories', 'Notes', 'Graph']);
  expect(noteListCalls).toBe(0);

  fireEvent.click(graphTab);
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', 'knowledge-tab-graph');
  await waitFor(() => expect(window.location.search).toBe(`?tab=graph&source=${VAULT.id}`));
  expect(await screen.findByText('Overview is available after the source update — pick a note from Search or Browse to open its local graph')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('KV-G6b+TAB: ?tab=graph drills from Overview Clusters to Cluster Notes, preserves origin on Open note, ignores forged source, and redirects cold /knowledge/graph?s=<id>', async () => {
  const SHARED_COMP = '11111111-1111-4111-8111-111111111111';
  const V6_VAULT = {
    ...VAULT,
    notes: { protocol_version: 1 as const, list: true as const, neighbourhood: true as const, edges: true as const },
  };
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [V6_VAULT] });
    if (url.includes('/knowledge-notes?')) {
      const params = new URL(url, 'http://board.invalid').searchParams;
      expect(params.get('sourceId')).toBe(V6_VAULT.id);
      if (params.get('group')) {
        return ok({
          success: true,
          protocol_version: 2,
          status: 'list',
          sourceId: V6_VAULT.id,
          clusters: [{ clusterId: `cluster:compartment:${SHARED_COMP}`, kind: 'compartment', label: 'Shared vault', category: null, compartment: SHARED_COMP }],
          truncatedClusters: false,
          notes: [],
          truncated: false,
          retrieval: { status: 'complete', reasons: [] },
          auditRef: 'a',
        });
      }
      return ok(listPage);
    }
    if (url.includes('/knowledge-contents?')) return ok(noteContent);
    throw new Error('unexpected read ' + url);
  });

  // Cold entry /knowledge/graph?s=<id> redirects to /knowledge?tab=graph&source=<id>
  const first = openKnowledge(`/knowledge/graph?s=${V6_VAULT.id}`);
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/knowledge?tab=graph&source=${V6_VAULT.id}`));
  expect(await screen.findByRole('tab', { name: 'Graph' })).toHaveAttribute('aria-selected', 'true');
  const clusterBtn = await screen.findByRole('button', { name: /Shared vault/i });
  fireEvent.click(clusterBtn);
  fireEvent.click(screen.getByRole('button', { name: 'Open project graph' }));

  // Level 2: Cluster Notes -> Open note -> Back to Knowledge returns to ?tab=graph&source=<id>
  const openNoteLink = await screen.findByRole('link', { name: /Open in reader/i });
  fireEvent.click(openNoteLink);
  const backLink = await screen.findByRole('link', { name: 'Knowledge' });
  expect(backLink.getAttribute('href')).toBe(`/knowledge?tab=graph&source=${V6_VAULT.id}`);
  fireEvent.click(backLink);
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/knowledge?tab=graph&source=${V6_VAULT.id}`));
  first.unmount();
  cleanup();

  // Forged source id in ?tab=graph&source=forged never queries forged-source and rewrites in place
  openKnowledge('/knowledge?tab=graph&source=forged-source');
  await screen.findByRole('button', { name: /Shared vault/i });
  await waitFor(() => expect(window.location.search).toBe(`?tab=graph&source=${V6_VAULT.id}`));
});

test('KV-G6b+TAB: ?tab=graph falls back to Search for a viewer without graph-capable sources', async () => {
  serve();
  openKnowledge('/knowledge?tab=graph');
  await screen.findByText(/^Searching /);
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Search' })).toHaveAttribute('aria-selected', 'true'));
  expect(screen.queryByRole('tab', { name: 'Graph' })).toBeNull();
  await waitFor(() => expect(window.location.search).toBe(''));
});

test('CodeMap RM-5: Repositories tab renders CodeMap explorer output in scrollable codemap-explorer-output container', async () => {
  const repoId = 'f1111111-1111-4111-8111-111111111111';
  const repo = {
    id: repoId,
    slug: 'relayhall/very-long-repository-slug-for-narrow-mobile-wrapping-check',
    url: 'https://git.example.test/relayhall/very-long-repository-slug-for-narrow-mobile-wrapping-check.git',
    defaultBranch: 'main',
    state: 'ready',
    syncState: 'synced',
    serviceId: SOURCE.id,
    extraBranches: [],
    releaseGlobs: [],
    maxTrackedBranches: 3,
    attachments: [],
  };
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/principals/me')) return ok({ principal: { id: 'd1111111-1111-4111-8111-111111111111', kind: 'human', handle: 'holder', status: 'active' } });
    if (url.endsWith('/knowledge-source-administration')) return { ok: false, status: 403, json: async () => ({}) } as Response;
    if (url.endsWith('/knowledge-sources')) return ok({ sources: [SOURCE] });
    if (url.includes(`/knowledge-repositories/${repoId}`)) return ok({ success: true, repository: repo });
    if (url.includes('/knowledge-repositories')) return ok({ success: true, repositories: [repo] });
    if (url.includes(`/code-map/repos/${repoId}/status`)) {
      return ok({ success: true, state: 'ready', longToken: 'X'.repeat(180) });
    }
    throw new Error('unexpected read ' + url);
  });

  openKnowledge('/knowledge?tab=repositories');
  const openBtn = await screen.findByRole('button', { name: 'Inspect' });
  fireEvent.click(openBtn);
  const statusBtn = await screen.findByRole('button', { name: 'Status' });
  fireEvent.click(statusBtn);
  const pre = await screen.findByText(/longToken/);
  expect(pre.tagName).toBe('PRE');
  expect(pre).toHaveClass('codemap-explorer-output');
});
