// @vitest-environment jsdom
/**
 * The Knowledge page's Access tab (card 1fd5de08, F14 line 3, slice F14-3b;
 * design section 3.2, choice C4). What it pins, through the real tab, its read
 * model and the dialogs it opens:
 *  - an administrator reads every Project with each grant's delivery, the
 *    export snapshot's age, the account selection and the consent count, and
 *    the shared-writer panel for the chosen source;
 *  - an owner reads its own Projects only, with "added by" as a person or the
 *    system, no delivery reason and no consent count, and the writers by name;
 *  - an exported Project offers Request a change on that source's compartment;
 *    a Project outside the export does not;
 *  - the tab is shown to an administrator, to an owner once the core says so,
 *    and never to anyone else (who is not even asked);
 *  - a source not available answers "not available", a failed read offers Retry.
 */
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, test, expect, afterEach, beforeEach } from 'vitest';
import { KnowledgeAccess } from './KnowledgeAccess';
import { accessTabViewer } from './knowledgeAccess';
import { authenticatedFetch } from '../../utils/auth';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p-me', kind: 'human', handle: 'me', role: 'admin' }, scopes: ['root'], loading: false }),
  usePrincipals: () => ({ principals: [], reload: () => undefined }),
}));

const NOTES = 'a1111111-1111-4111-8111-111111111111';
const DOCS = 'b2222222-2222-4222-8222-222222222222';
const BOARD = 'c3333333-3333-4333-8333-333333333333';
const P_ONE = 'd4444444-4444-4444-8444-444444444444';
const P_TWO = 'e5555555-5555-4555-8555-555555555555';
const APPROVAL = 'f6666666-6666-4666-8666-666666666666';
const SOURCES = [
  { id: BOARD, name: 'Board', slug: 'board', claimsMode: 'none', inProcess: true },
  { id: NOTES, name: 'Team notes', slug: 'notes', claimsMode: 'asserted' },
  { id: DOCS, name: 'Docs', slug: 'docs', claimsMode: 'asserted' },
];
const exported = (extra: Record<string, unknown> = {}) => ({
  live: true, recordedAt: '2026-10-26T10:00:00.000Z', stale: false, staleAfterSeconds: 60, projectSelection: 'explicit', ...extra,
});
const ADMIN_ANSWER = {
  success: true, schemaVersion: 'rh.knowledge-source.access/1', sourceId: NOTES, viewer: 'administrator',
  export: exported({ stale: true, accountSelection: { mode: 'explicit', count: 2 } }),
  projects: [
    { id: P_ONE, name: 'Launch plan', active: true, exported: true, grants: [
      { subject: { type: 'account', id: 'x1', label: 'Reader One' }, operation: 'read',
        addedBy: { kind: 'person', id: 'x2', label: 'Admin Adder' }, addedAt: '2026-10-20T10:00:00.000Z',
        expiresAt: '2026-12-20T10:00:00.000Z', approval: { id: APPROVAL, export: 'applied', generation: 7 },
        delivered: true, notDeliveredReason: null },
      { subject: { type: 'group', id: 'x3', label: 'Design group' }, operation: 'read', addedBy: { kind: 'system' },
        addedAt: '2026-10-01T10:00:00.000Z', expiresAt: null, approval: null, delivered: false, notDeliveredReason: 'group-not-relevant' },
    ] },
    { id: P_TWO, name: 'Archive', active: true, exported: false, grants: [] },
  ],
  truncated: false, personalConsents: { count: 4 },
  sharedWriters: { scope: 'organisation', writers: [] },
};
const OWNER_ANSWER = {
  success: true, schemaVersion: 'rh.knowledge-source.access/1', sourceId: NOTES, viewer: 'owner',
  export: exported(),
  projects: [{ id: P_ONE, name: 'Launch plan', active: true, exported: true, grants: [
    { subject: { type: 'account', label: 'Reader One' }, operation: 'read', addedBy: 'person', expiresAt: null, approvalId: APPROVAL },
  ] }],
  truncated: false, sharedWriters: { scope: 'organisation', writers: [{ accountId: 'w1', label: 'Writer Person' }] },
};
const ADMIN_LIST = { success: true, sources: [
  { id: BOARD, slug: 'board', name: 'Board', inProcess: true, registrationOrigin: 'built-in', ownerPlane: null },
  { id: NOTES, slug: 'notes', name: 'Team notes', inProcess: false, registrationOrigin: 'by-hand', ownerPlane: null },
  { id: DOCS, slug: 'docs', name: 'Docs', inProcess: false, registrationOrigin: 'services', ownerPlane: null },
] };
const WRITER_LIST = { success: true, source: { id: NOTES, slug: 'notes', name: 'Team notes' }, scope: 'organisation', writers: [] };

type Answer = { status: number; body?: unknown };
let access: (id: string) => Answer;
const reply = (a: Answer) => ({ ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => a.body }) as Response;
beforeEach(() => {
  access = () => ({ status: 200, body: ADMIN_ANSWER });
  vi.mocked(authenticatedFetch).mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const m = url.match(/\/knowledge-source-access\/([^/?]+)$/);
    if (m) return reply(access(decodeURIComponent(m[1])));
    if (url.endsWith('/knowledge-source-administration')) return reply({ status: 200, body: ADMIN_LIST });
    if (url.includes('/knowledge-shared-writers')) return reply({ status: 200, body: WRITER_LIST });
    if (url.endsWith('/knowledge-sources')) return reply({ status: 200, body: { sources: SOURCES } });
    if (url.includes('/approvals/requests/preview')) return reply({ status: 200, body: { requestable: [], refused: [] } });
    if (url.endsWith('/projects')) return reply({ status: 200, body: { projects: [] } });
    throw new Error('unexpected read ' + url);
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const accessReads = () => vi.mocked(authenticatedFetch).mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/knowledge-source-access/'));
const renderTab = (viewer: 'administrator' | 'owner') => render(<MemoryRouter><KnowledgeAccess viewer={viewer} sources={SOURCES} /></MemoryRouter>);

test("an administrator reads each grant's delivery, the snapshot's age, the account selection, the consent count and the writer panel", async () => {
  renderTab('administrator');
  expect(await screen.findByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
  expect(screen.getByText('Delivered: yes')).toBeInTheDocument();
  expect(screen.getByText('Delivered: no, the source does not use this Group')).toBeInTheDocument();
  expect(screen.getByText(/Stale: the snapshot is more than 60 seconds old/)).toBeInTheDocument();
  expect(screen.getByText('2 Accounts are exported.')).toBeInTheDocument();
  expect(screen.getByText('Personal consents: 4, carried over; not editable.')).toBeInTheDocument();
  expect(screen.getByText(/Added by Admin Adder/)).toBeInTheDocument();
  expect(screen.getByText(/Approval f6666666: reached the source/)).toBeInTheDocument();
  expect(await screen.findByRole('heading', { name: /Shared-area writers/ })).toBeInTheDocument();
  // The board's own source is never addressed: the first external source is read.
  expect(accessReads()).toEqual([expect.stringContaining(NOTES)]);
});

test('an owner reads its own Projects with "a person", no delivery and no consent count, and the writers by name', async () => {
  access = () => ({ status: 200, body: OWNER_ANSWER });
  renderTab('owner');
  expect(await screen.findByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
  expect(screen.getByText(/Added by a person/)).toBeInTheDocument();
  expect(screen.queryByText(/Delivered:/)).toBeNull();
  expect(screen.queryByText(/Personal consents/)).toBeNull();
  expect(screen.queryByText(/Accounts? (is|are) exported/)).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Shared-area writers' })).getByText('Writer Person')).toBeInTheDocument();
  expect(vi.mocked(authenticatedFetch).mock.calls.some(([u]) => String(u).includes('/knowledge-shared-writers'))).toBe(false);
});

test('an exported Project offers Request a change; a Project outside the export does not', async () => {
  renderTab('administrator');
  const launch = (await screen.findByRole('heading', { name: 'Launch plan' })).closest('li')!;
  const archive = screen.getByRole('heading', { name: 'Archive' }).closest('li')!;
  expect(within(archive).queryByRole('button', { name: 'Request a change' })).toBeNull();
  expect(within(archive).getByText(/a request for its compartment would be refused/)).toBeInTheDocument();
  expect(within(launch).getByRole('button', { name: 'Request a change' })).toBeInTheDocument();
});

test("Request a change opens on that source's knowledge compartment", async () => {
  renderTab('administrator');
  const launch = (await screen.findByRole('heading', { name: 'Launch plan' })).closest('li')!;
  fireEvent.click(within(launch).getByRole('button', { name: 'Request a change' }));
  const dialog = await screen.findByRole('dialog', { name: 'Request a change' });
  expect(within(dialog).getByLabelText('What to request on Launch plan')).toHaveValue('knowledge');
  await waitFor(() => expect(vi.mocked(authenticatedFetch).mock.calls.some(([u]) => String(u).includes(`/approvals/requests/preview?objectType=project&targetId=${P_ONE}&sourceId=${NOTES}`))).toBe(true));
});

test('choosing another source reads that source', async () => {
  renderTab('administrator');
  await screen.findByRole('heading', { name: 'Launch plan' });
  fireEvent.change(screen.getByLabelText('Knowledge source'), { target: { value: DOCS } });
  await waitFor(() => expect(accessReads()).toEqual([expect.stringContaining(NOTES), expect.stringContaining(DOCS)]));
});

test('no live export says so; a source not available says so; a failed read offers Retry', async () => {
  access = () => ({ status: 200, body: { ...ADMIN_ANSWER, export: { live: false, recordedAt: null, stale: false, staleAfterSeconds: 60, projectSelection: null, accountSelection: null } } });
  const first = renderTab('administrator');
  expect(await screen.findByText(/No live export/)).toBeInTheDocument();
  first.unmount();
  access = () => ({ status: 404, body: { code: 'KNOWLEDGE_SOURCE_NOT_FOUND' } });
  const second = renderTab('owner');
  expect(await screen.findByText('Access to Team notes is not available to you.')).toBeInTheDocument();
  second.unmount();
  let calls = 0;
  access = () => { calls += 1; return calls === 1 ? { status: 500 } : { status: 200, body: OWNER_ANSWER }; };
  renderTab('owner');
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
});

test('the tab is shown to an administrator without asking, and a session without the owner scope is never asked', async () => {
  expect(await accessTabViewer({ role: 'operator', scopes: [], sources: SOURCES })).toBe('administrator');
  expect(await accessTabViewer({ role: 'user', scopes: ['root'], sources: SOURCES })).toBe('administrator');
  expect(accessReads()).toEqual([]);
  // A session that cannot hold the owner tier's scope is never asked, whatever the core would answer.
  access = () => ({ status: 200, body: OWNER_ANSWER });
  expect(await accessTabViewer({ role: 'viewer', scopes: ['projects:read'], sources: SOURCES })).toBeNull();
  expect(await accessTabViewer({ role: 'user', scopes: undefined, sources: SOURCES })).toBeNull();
  expect(accessReads()).toEqual([]);
});

test('the tab is shown to an owner once the core says so, and to nobody the core gives no standing', async () => {
  access = () => ({ status: 200, body: OWNER_ANSWER });
  expect(await accessTabViewer({ role: 'user', scopes: ['projects:write'], sources: SOURCES })).toBe('owner');
  expect(accessReads()).toEqual([expect.stringContaining(NOTES)]);
  access = () => ({ status: 200, body: { ...OWNER_ANSWER, viewer: 'none', projects: [] } });
  expect(await accessTabViewer({ role: 'user', scopes: ['projects:write'], sources: SOURCES })).toBeNull();
  expect(await accessTabViewer({ role: 'user', scopes: ['projects:write'], sources: [SOURCES[0]] })).toBeNull();
});
