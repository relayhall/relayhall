// @vitest-environment jsdom
/**
 * My requests on `GET /approvals?view=mine` (cards aa3f2a58 / 86bdd138, slice S3;
 * design v0.2 sections 2, 3.1 and 5). The list is the page: every request filed by
 * the viewer, the viewer's Connectors and their Agents, with filters the server
 * reads; the role form sits behind a button; a row never carries decision controls.
 */
import '@testing-library/jest-dom/vitest';
import axe from 'axe-core';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const calls: Array<{ url: string; method: string }> = [];
let pages: Array<{ match: (url: string) => boolean; body: unknown; status?: number }> = [];
let postHandler: ((url: string) => Promise<Response>) | null = null;
vi.mock('../../utils/auth', () => ({
  authenticatedFetch: vi.fn(async (input: string, init?: { method?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (method === 'POST') return postHandler ? await postHandler(url) : new Response(JSON.stringify({ success: true }), { status: 200 });
    const page = pages.find((candidate) => candidate.match(url));
    return new Response(JSON.stringify(page?.body ?? { success: true, view: 'mine', approvals: [], limit: 50, nextCursor: null }), { status: page?.status ?? 200 });
  }),
}));
vi.mock('../../hooks/usePrincipals', () => ({
  useMyPrincipal: () => ({ me: { id: 'p-paula', role: 'admin', handle: 'paula' }, loading: false }),
  usePrincipals: () => ({ principals: [] }),
}));

import { MyRequests } from './MyRequests';

const SOON = new Date(Date.now() + 20 * 3600000).toISOString();
const LATER = new Date(Date.now() + 48 * 3600000).toISOString();
const connector = { principalId: 'p-rr', handle: 'review-runner', layer: 'connector' };

function row(id: string, patch: Record<string, unknown> = {}) {
  return {
    id, kind: 'change', targetType: null, summary: `Request ${id}`, filedBy: connector, forWhom: null,
    status: 'pending', statusReason: null, reason: null, requestedAt: new Date().toISOString(), lapsesAt: LATER, decidedAt: null,
    deciders: { rule: 'An administrator, with step-up.' }, decidableByYou: false, needsSomeoneElse: true, collect: null,
    refs: { task: null, phase: null, project: null }, fieldDiff: [], withdrawable: false, openIn: null, ...patch,
  };
}
const list = (approvals: unknown[], nextCursor: string | null = null) => ({ success: true, view: 'mine', approvals, limit: 50, nextCursor });
const gets = () => calls.filter((call) => call.method === 'GET' && call.url.includes('/approvals?'));
const lastQuery = () => new URL(gets().at(-1)!.url, 'http://x').searchParams;

beforeEach(() => { calls.length = 0; pages = []; });
afterEach(cleanup);

describe('My requests reads view=mine (S3)', () => {
  test("an administrator sees her Connector's credential row with its collect deadline and its warrant.create row", async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([
      row('cred-1', { kind: 'credential', status: 'approved', needsSomeoneElse: false, summary: 'A new credential with tasks:write (transport mcp)',
        forWhom: { principalId: 'p-rr', handle: 'review-runner' }, collect: { required: true, expiresAt: SOON, collectedAt: null }, lapsesAt: null }),
      row('warr-1', { kind: 'change', targetType: 'warrant.create', summary: 'A new Warrant for release-bot', decidableByYou: true, needsSomeoneElse: false, openIn: '/approvals/warr-1' }),
    ]) }];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    expect(await screen.findByText('A new credential with tasks:write (transport mcp)')).toBeInTheDocument();
    expect(screen.getByText('A new Warrant for release-bot')).toBeInTheDocument();
    expect(screen.getByText('approved · awaiting collect')).toBeInTheDocument();
    expect(screen.getAllByText(/^Collect by/).length).toBeGreaterThan(0);
    const query = lastQuery();
    expect(query.get('view')).toBe('mine');
    expect(query.get('status')).toBe('open');
    expect(query.get('needs')).toBeNull();
  });

  test('the state, kind and filed-by filters send what the server reads', async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([]) }];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText(/no open requests/i);
    await userEvent.selectOptions(screen.getByLabelText('State'), 'all');
    await waitFor(() => expect(lastQuery().get('status')).toBe('all'));
    await userEvent.selectOptions(screen.getByLabelText('Kind'), 'credential');
    await waitFor(() => expect(lastQuery().get('kind')).toBe('credential'));
    await userEvent.selectOptions(screen.getByLabelText('Filed by'), 'connectors');
    await waitFor(() => expect(lastQuery().get('filedBy')).toBe('connectors'));
    expect(lastQuery().get('status')).toBe('all');
    expect(lastQuery().get('view')).toBe('mine');
    expect(await screen.findByText('No requests match these filters.')).toBeInTheDocument();
  });

  test('the role form is closed by default and opens in a drawer from its button', async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([]) }];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText(/no open requests/i);
    expect(screen.queryByLabelText('Role')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Ask for a different role' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Role')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Ask for this role' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('button', { name: /^Close/ }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('"Needs someone else" sends needs=someone-else and shows only the rows the server returns', async () => {
    pages = [
      { match: (url) => url.includes('needs=someone-else'), body: list([row('wait-1', { summary: 'Waiting on another administrator' })]) },
      { match: (url) => url.includes('view=mine'), body: list([row('mine-1', { summary: 'One of mine', decidableByYou: true, needsSomeoneElse: false }), row('wait-1', { summary: 'Waiting on another administrator' })]) },
    ];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    expect(await screen.findByText('One of mine')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Needs someone else' }));
    await waitFor(() => expect(screen.queryByText('One of mine')).not.toBeInTheDocument());
    expect(screen.getByText('Waiting on another administrator')).toBeInTheDocument();
    expect(lastQuery().get('needs')).toBe('someone-else');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  test('Withdraw is offered only where the row is withdrawable, and reloads after it', async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([
      row('own-1', { summary: 'My own role request', withdrawable: true, filedBy: { principalId: 'p-paula', handle: 'paula', layer: 'account' } }),
      row('conn-1', { summary: 'A Connector filing' }),
    ]) }];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText('My own role request');
    const withdraws = screen.getAllByRole('button', { name: /^Withdraw/ });
    expect(withdraws).toHaveLength(1);
    const before = gets().length;
    await userEvent.click(withdraws[0]);
    await waitFor(() => expect(calls.some((call) => call.method === 'POST' && call.url.endsWith('/approvals/own-1/withdraw'))).toBe(true));
    await waitFor(() => expect(gets().length).toBeGreaterThan(before));
  });

  test('Open task only where the title is readable; "You can decide this" only where openIn is set; never approve or deny', async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([
      row('t-read', { summary: 'Readable task', refs: { task: { id: 'task-a', title: 'Ship the notes' }, phase: null, project: null }, decidableByYou: true, needsSomeoneElse: false, openIn: '/approvals/t-read' }),
      row('t-hidden', { summary: 'Hidden task', refs: { task: { id: 'task-b', title: null }, phase: null, project: null } }),
    ]) }];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText('Readable task');
    const links = screen.getAllByRole('link', { name: /Open task/ });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '/tasks/task-a');
    const decide = screen.getAllByRole('link', { name: /You can decide this/ });
    expect(decide).toHaveLength(1);
    expect(decide[0].getAttribute('href')).toBe('/action-center?tab=approvals&approval=t-read');
    expect(screen.queryByRole('button', { name: /approve|deny/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /select/i })).not.toBeInTheDocument();
  });

  test("the filer's reason renders as plain text", async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([row('r-1', { reason: '<img src=x onerror=alert(1)> please' })]) }];
    const { container } = render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText('Request r-1');
    expect(screen.getByText('<img src=x onerror=alert(1)> please')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  test('Show more asks for the next page with nextCursor and appends it', async () => {
    pages = [
      { match: (url) => url.includes('cursor=page-2'), body: list([row('second', { summary: 'From page two' })]) },
      { match: (url) => url.includes('view=mine'), body: list([row('first', { summary: 'From page one' })], 'page-2') },
    ];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText('From page one');
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('From page two')).toBeInTheDocument();
    expect(screen.getByText('From page one')).toBeInTheDocument();
    expect(lastQuery().get('cursor')).toBe('page-2');
    expect(lastQuery().get('status')).toBe('open');
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  test('2087645: Open distinguishes a pending request from an approved agent mint awaiting collect and makes Pending decision only obvious', async () => {
    const hermesAgent = { principalId: 'p-hermes', handle: 'connector-hermes', layer: 'agent', viaConnector: connector };
    const hermesMint = row('mint-1', {
      kind: 'agent-mint',
      status: 'approved',
      filedBy: connector,
      forWhom: hermesAgent,
      needsSomeoneElse: false,
      summary: 'Mint Agent connector-hermes with tasks:read',
      collect: { required: true, expiresAt: SOON, collectedAt: null },
      lapsesAt: null,
      decidedAt: new Date().toISOString(),
    });
    const pendingGrant = row('grant-1', {
      kind: 'grant',
      status: 'pending',
      summary: 'Write access to project Billing',
      decidableByYou: false,
      needsSomeoneElse: true,
    });
    pages = [
      { match: (url) => url.includes('status=pending'), body: list([pendingGrant]) },
      { match: (url) => url.includes('status=approved'), body: list([hermesMint]) },
      { match: (url) => url.includes('view=mine'), body: list([hermesMint, pendingGrant]) },
    ];
    const { container } = render(<MemoryRouter><main><MyRequests /></main></MemoryRouter>);
    expect(await screen.findByText('Mint Agent connector-hermes with tasks:read')).toBeInTheDocument();
    expect(screen.getByText('Write access to project Billing')).toBeInTheDocument();
    expect(screen.getByText('approved · awaiting collect')).toBeInTheDocument();
    expect(screen.getByText(/Approved items awaiting collection do not appear in an empty admin Pending queue/i)).toBeInTheDocument();
    expect(screen.getByText(/Next step: Already approved — waiting on connector-hermes to collect this credential/i)).toBeInTheDocument();
    expect(screen.getByText(/Next step: Waiting on an approver to decide/i)).toBeInTheDocument();

    const auditOpen = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(auditOpen.violations).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Help: My requests state filter' }));
    const tip = screen.getByRole('dialog', { name: 'Open vs Pending decision only' });
    expect(within(tip).getByText(/approved · awaiting collect/i)).toBeInTheDocument();
    await userEvent.click(within(tip).getByRole('button', { name: 'Close help' }));

    await userEvent.click(screen.getByRole('button', { name: 'Pending decision only' }));
    await waitFor(() => expect(lastQuery().get('status')).toBe('pending'));
    expect(screen.queryByText('Mint Agent connector-hermes with tasks:read')).not.toBeInTheDocument();
    expect(screen.getByText('Write access to project Billing')).toBeInTheDocument();
    expect(screen.getByText(/Approved items awaiting collection are excluded/i)).toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('State'), 'approved');
    await waitFor(() => expect(lastQuery().get('status')).toBe('approved'));
    expect(await screen.findByText('Mint Agent connector-hermes with tasks:read')).toBeInTheDocument();
    expect(screen.getByText(/Uncollected credentials show "approved · awaiting collect"/i)).toBeInTheDocument();
  });

  test('2087645: Needs someone else syncs cleanly with non-open states to avoid 400 APPROVAL_FILTER_INVALID', async () => {
    pages = [{ match: (url) => url.includes('view=mine'), body: list([]) }];
    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText(/no open requests/i);

    await userEvent.selectOptions(screen.getByLabelText('State'), 'approved');
    await waitFor(() => expect(lastQuery().get('status')).toBe('approved'));
    const checkbox = screen.getByRole('checkbox', { name: 'Needs someone else' });
    await userEvent.click(checkbox);
    await waitFor(() => expect(lastQuery().get('status')).toBe('pending'));
    expect(lastQuery().get('needs')).toBe('someone-else');

    await userEvent.selectOptions(screen.getByLabelText('State'), 'denied');
    await waitFor(() => expect(lastQuery().get('status')).toBe('denied'));
    expect(lastQuery().get('needs')).toBeNull();
    expect(checkbox).not.toBeChecked();
  });

  test('disambiguates Approvals deep links per row, exposes Needs someone else HelpTip, and retains focus via aria-disabled during submit', async () => {
    const d1 = row('app-1', { kind: 'grant', openIn: 'approvals', summary: 'Grant A', requestedAt: '2026-12-01T10:00:00.000Z' });
    const d2 = row('app-2', { kind: 'role', openIn: 'approvals', summary: 'Role B', requestedAt: '2026-12-02T10:00:00.000Z' });
    pages = [{ match: (url) => url.includes('view=mine'), body: list([d1, d2]) }];

    let releaseRolePost: ((res: Response) => void) | null = null;
    postHandler = async (target: string) => {
      if (target.endsWith('/approvals/requests')) {
        return await new Promise<Response>((resolve) => { releaseRolePost = resolve; });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    render(<MemoryRouter><MyRequests /></MemoryRouter>);
    await screen.findByText('Grant A');
    const decideLinks = screen.getAllByRole('link', { name: /You can decide this/ });
    expect(decideLinks).toHaveLength(2);
    expect(decideLinks[0].getAttribute('aria-label')).not.toBe(decideLinks[1].getAttribute('aria-label'));

    await userEvent.click(screen.getByRole('button', { name: 'Help: Needs someone else filter' }));
    expect(screen.getByRole('dialog', { name: 'Needs someone else' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close help' }));

    await userEvent.click(screen.getByRole('button', { name: 'Ask for a different role' }));
    const drawer = screen.getByRole('dialog', { name: 'Ask for a different role' });
    await userEvent.type(within(drawer).getByLabelText(/^Reason/), 'I need editor access to maintain project records.');
    const submitBtn = within(drawer).getByRole('button', { name: 'Ask for this role' });
    submitBtn.focus();
    await userEvent.click(submitBtn);
    expect(within(drawer).getByRole('button', { name: 'Working…' })).toHaveAttribute('aria-disabled', 'true');
    expect(within(drawer).getByRole('button', { name: 'Working…' })).not.toBeDisabled();
    releaseRolePost!(new Response(JSON.stringify({ success: true, approval: { id: 'r-1' } }), { status: 202 }));
    expect(await within(drawer).findByText(/Filed\. It is listed in My requests/i)).toBeInTheDocument();
    postHandler = null;
  });
});
