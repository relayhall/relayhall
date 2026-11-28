// @vitest-environment jsdom
/**
 * Card f3322b25 (owner ruling E767): link and unlink Reports from the Task
 * detail page. The controls follow the server's caller-scoped
 * `reportLinkAccess`, every act is the same request the CLI and the MCP tools
 * send, unlinking always carries a reason, and the door's refusals are shown
 * in plain words.
 */
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { TaskReportLinksField, reportLinkRefusalMessage, unlinkBasisLabel, type ReportLinkAccess } from './TaskReportLinksField';

vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });

const TASK = 'f3322b25-1111-4111-8111-111111111111';
const LINKED = '11111111-1111-4111-8111-111111111111';
const VERDICT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const LIST_URL = `/api/tasks/${TASK}/report-links?include=unlinked`;

const listing = {
  success: true,
  taskId: TASK,
  links: [
    { reportId: LINKED, title: 'Evidence one', status: 'active', linkedAt: '2026-11-10T09:00:00.000Z', linkedByPrincipalId: 'p-1', linkedByHandle: 'builder', handover: false, serverOwned: false },
    { reportId: VERDICT, title: 'Native verdict', status: 'active', linkedAt: '2026-11-10T10:00:00.000Z', linkedByPrincipalId: null, linkedByHandle: null, handover: false, serverOwned: true },
  ],
  unlinkedCount: 1,
  unlinked: [
    { referenceId: 'ref-1', reportId: OTHER, title: 'Old evidence', linkedAt: '2026-11-01T09:00:00.000Z', unlinkedAt: '2026-11-02T09:00:00.000Z', unlinkedByPrincipalId: 'p-2', unlinkedByHandle: 'shepherd-one', basis: 'shepherd', reason: 'Wrong Task' },
  ],
};

function answer(routes: (url: string, init?: RequestInit) => Response | undefined) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === LIST_URL && !init?.method) return new Response(JSON.stringify(listing));
    return routes(url, init) ?? new Response(JSON.stringify({ success: false, error: 'unexpected' }), { status: 500 });
  });
}

function mount(access: ReportLinkAccess | undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const view = render(<QueryClientProvider client={client}><MemoryRouter>
    <TaskReportLinksField taskId={TASK} access={access} />
  </MemoryRouter></QueryClientProvider>);
  return { ...view, invalidate };
}

const full: ReportLinkAccess = { link: true, unlink: { [LINKED]: true, [VERDICT]: true } };

test('an absent hint renders nothing and asks nothing', () => {
  answer(() => undefined);
  const { container } = mount(undefined);
  expect(container).toBeEmptyDOMElement();
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

test('a refused hint lists the links read-only: no Link a Report, no Unlink', async () => {
  answer(() => undefined);
  mount({ link: false, unlink: { [LINKED]: false } });
  const list = await screen.findByRole('list', { name: 'Linked Reports' });
  expect(within(list).getByRole('link', { name: 'Evidence one' })).toHaveAttribute('href', `/reports/${LINKED}`);
  expect(screen.queryByRole('button', { name: 'Link a Report' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Unlink/ })).not.toBeInTheDocument();
});

test('the controls follow the hint, and a server-owned verdict Report never offers Unlink', async () => {
  answer(() => undefined);
  mount(full);
  await screen.findByRole('list', { name: 'Linked Reports' });
  expect(screen.getByRole('button', { name: 'Link a Report' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Unlink Evidence one…' })).toBeInTheDocument();
  // The hint says yes for the verdict Report too; serverOwned still wins.
  expect(screen.queryByRole('button', { name: 'Unlink Native verdict…' })).not.toBeInTheDocument();
  expect(screen.getByText(/attached by the server/)).toBeInTheDocument();
});

test('unlinking needs a reason: the confirm stays disabled on blank, and the trimmed reason is sent', async () => {
  const sent: Array<{ url: string; body: unknown }> = [];
  answer((url, init) => {
    if (init?.method !== 'POST') return undefined;
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ success: true, unlinked: 1, basis: 'task-writer' }));
  });
  const { invalidate } = mount({ link: false, unlink: { [LINKED]: true } });
  fireEvent.click(await screen.findByRole('button', { name: 'Unlink Evidence one…' }));
  const reason = screen.getByLabelText('Reason for unlinking Evidence one');
  const confirm = screen.getByRole('button', { name: 'Confirm unlink' });
  expect(confirm).toBeDisabled();
  fireEvent.change(reason, { target: { value: '   ' } });
  expect(confirm).toBeDisabled();
  fireEvent.change(reason, { target: { value: '  Linked to the wrong Task  ' } });
  expect(confirm).toBeEnabled();
  fireEvent.click(confirm);
  expect(await screen.findByRole('status')).toHaveTextContent('Unlinked Evidence one from this Task.');
  expect(sent).toEqual([{ url: `/api/tasks/${TASK}/report-links/${LINKED}/unlink`, body: { reason: 'Linked to the wrong Task' } }]);
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['task-report-links', TASK] }));
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['task-reports', TASK] });
});

test('the picker searches readable Reports, skips linked ones and POSTs to the door', async () => {
  const sent: Array<{ url: string; body: unknown }> = [];
  answer((url, init) => {
    if (url.startsWith('/api/reports?')) return new Response(JSON.stringify({ success: true, reports: [{ id: LINKED, title: 'Evidence one' }, { id: OTHER, title: 'Fresh evidence' }] }));
    if (init?.method === 'POST') { sent.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ success: true, alreadyLinked: false }), { status: 201 }); }
    return undefined;
  });
  mount(full);
  fireEvent.click(await screen.findByRole('button', { name: 'Link a Report' }));
  fireEvent.change(screen.getByLabelText('Find a Report to link'), { target: { value: 'evidence' } });
  const results = await screen.findByRole('list', { name: 'Matching Reports' });
  const search = new URL(String(vi.mocked(authenticatedFetch).mock.calls.find(call => String(call[0]).startsWith('/api/reports?'))![0]), 'http://x');
  expect(search.searchParams.get('q')).toBe('evidence');
  expect(within(results).getAllByRole('listitem')).toHaveLength(1);
  fireEvent.click(within(results).getByRole('button', { name: 'Link Fresh evidence' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Linked Fresh evidence to this Task.');
  expect(sent).toEqual([{ url: `/api/tasks/${TASK}/report-links`, body: { reportId: OTHER } }]);
});

test.each([
  [404, 'REPORT_NOT_FOUND', 'The Report was not found, or you cannot read it.'],
  [403, 'TASK_REPORT_LINK_FORBIDDEN', 'You are not allowed to change this Task’s Report links.'],
  [409, 'TASK_ARCHIVED', 'This Task is archived; its Report links do not change.'],
  [409, 'TASK_REVIEW_EVIDENCE_BUSY', 'A review is using this Task’s evidence right now. Try again in a moment.'],
  [409, 'FLAT_REVIEW_EVIDENCE_BUSY', 'A review is using this Report right now. Try again in a moment.'],
  [400, 'INVALID_REPORT_ID', 'That is not a valid Report.'],
])('a %s %s link refusal is shown in plain words and nothing is refreshed', async (status, code, shown) => {
  answer((url, init) => {
    if (url.startsWith('/api/reports?')) return new Response(JSON.stringify({ success: true, reports: [{ id: OTHER, title: 'Fresh evidence' }] }));
    if (init?.method === 'POST') return new Response(JSON.stringify({ success: false, code, error: 'raw', message: 'principal 0000 refused' }), { status });
    return undefined;
  });
  const { invalidate } = mount(full);
  fireEvent.click(await screen.findByRole('button', { name: 'Link a Report' }));
  fireEvent.change(screen.getByLabelText('Find a Report to link'), { target: { value: 'fresh' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Link Fresh evidence' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(shown);
  expect(alert).not.toHaveTextContent('principal');
  expect(invalidate).not.toHaveBeenCalled();
});

test.each([
  ['TASK_REPORT_UNLINK_REASON_REQUIRED', 400],
  ['TASK_REPORT_UNLINK_PROTECTED', 403],
  ['TASK_REPORT_LINK_FORBIDDEN', 403],
  ['REPORT_NOT_FOUND', 404],
  ['TASK_REPORT_LINK_NOT_FOUND', 404],
  ['TASK_REPORT_LINK_SERVER_OWNED', 409],
  ['TASK_ARCHIVED', 409],
  ['TASK_REVIEW_EVIDENCE_BUSY', 409],
  ['FLAT_REVIEW_EVIDENCE_BUSY', 409],
])('an unlink refusal %s is shown in plain words and the form stays open', async (code, status) => {
  answer((_url, init) => init?.method === 'POST'
    ? new Response(JSON.stringify({ success: false, code, error: 'raw', message: 'raw message' }), { status }) : undefined);
  mount({ link: false, unlink: { [LINKED]: true } });
  fireEvent.click(await screen.findByRole('button', { name: 'Unlink Evidence one…' }));
  fireEvent.change(screen.getByLabelText('Reason for unlinking Evidence one'), { target: { value: 'because' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(reportLinkRefusalMessage(status, { code }));
  expect(alert).not.toHaveTextContent('raw');
  expect(screen.getByLabelText('Reason for unlinking Evidence one')).toHaveValue('because');
});

test('the Unlinked group is collapsed and says who unlinked, when, on which basis and why', async () => {
  answer(() => undefined);
  mount({ link: false, unlink: {} });
  const summary = await screen.findByText('Unlinked (1)');
  const details = summary.closest('details')!;
  expect(details).not.toHaveAttribute('open');
  const row = within(details).getByRole('list', { name: 'Unlinked Reports', hidden: true });
  expect(row).toHaveTextContent('Old evidence');
  expect(row).toHaveTextContent('unlinked by shepherd-one');
  expect(row).toHaveTextContent('as the Task’s Shepherd');
  expect(row).toHaveTextContent('reason: Wrong Task');
  expect(row).not.toHaveTextContent('p-2');
});

test('unknown codes and bases fall back to fixed words', () => {
  expect(reportLinkRefusalMessage(500, { code: 'SOMETHING_ELSE' })).toBe('The Report link was not changed.');
  expect(reportLinkRefusalMessage(403, {})).toBe('You are not allowed to change this Task’s Report links.');
  expect(unlinkBasisLabel('mystery')).toBe('not recorded');
});
