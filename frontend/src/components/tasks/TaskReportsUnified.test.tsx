// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import axe from 'axe-core';
import { afterEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../../utils/auth';
import { TaskReportsUnified, taskReportLabels, type TaskReportCardData } from './TaskReportLinksField';

// Renders with an axe walk; bounded per file (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });
vi.mock('../../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.mocked(authenticatedFetch).mockReset(); });

const TASK = '8ede2a98-de8f-4cfb-9e74-5891d545d6d9';
const PROGRESS = '11111111-1111-4111-8111-111111111111';
const EVIDENCE = '22222222-2222-4222-8222-222222222222';
const VERDICT = '33333333-3333-4333-8333-333333333333';
const OLD = '44444444-4444-4444-8444-444444444444';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const reports: TaskReportCardData[] = [
  { id: PROGRESS, title: 'Progress one', origin: 'task-report', author_actor_name: 'worker', updated_at: '2026-11-30T10:00:00.000Z', summary: 'Halfway' },
  { id: EVIDENCE, title: 'Evidence one', origin: 'api', author_actor_name: 'tester', pinned: true, handover: { decisions: ['x'] } },
  { id: OLD, title: 'Old evidence', origin: 'api', author_actor_name: 'tester' },
];

function serve(linkAnswer: Response = json({
  success: true,
  links: [
    { reportId: EVIDENCE, title: 'Evidence one', linkedAt: '2026-11-29T09:00:00.000Z', linkedByHandle: 'paula', handover: true },
    { reportId: VERDICT, title: 'Native verdict', linkedAt: '2026-11-29T09:30:00.000Z', serverOwned: true },
    { reportId: OLD, title: 'Old evidence', linkedAt: '2026-11-28T09:00:00.000Z', linkedByHandle: 'agent-7' },
  ],
  unlinked: [], unlinkedCount: 0,
})) {
  vi.mocked(authenticatedFetch).mockImplementation(async (url: RequestInfo | URL) => {
    const path = String(url);
    if (path.endsWith('/report-links?include=unlinked')) return linkAnswer.clone();
    if (path.endsWith('/references')) return json({ success: true, references: [
      { kind: 'report', target_id: EVIDENCE, unlinked_at: null, metadata: { supersedesReportId: OLD } },
    ] });
    return json({ success: false }, 404);
  });
}

function renderSection(access: { link: boolean; unlink: Record<string, boolean> } | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><main>
    <TaskReportsUnified
      taskId={TASK}
      access={access}
      reports={reports}
      loading={false}
      error={null}
      onRetry={vi.fn()}
      renderDetails={report => report.summary ? <p>{report.summary}</p> : null}
      empty={<p>No Reports or handovers</p>}
    />
  </main></MemoryRouter></QueryClientProvider>);
}

test('labels are plain words in a fixed order', () => {
  expect(taskReportLabels({ report: reports[0], link: null, superseded: false })).toEqual(['Progress Report']);
  expect(taskReportLabels({ report: reports[1], link: { reportId: EVIDENCE, title: 'Evidence one', handover: true }, superseded: false }))
    .toEqual(['Linked evidence', 'Handover', 'Pinned']);
  expect(taskReportLabels({ report: null, link: { reportId: VERDICT, title: 'v', serverOwned: true }, superseded: true }))
    .toEqual(['Verdict Report', 'Superseded']);
});

test('one list holds progress Reports, linked evidence, the verdict Report and superseded evidence, each labelled with who linked it', async () => {
  serve();
  const { container } = renderSection({ link: true, unlink: { [EVIDENCE]: true, [OLD]: false, [VERDICT]: true } });
  const list = await screen.findByRole('list', { name: 'Reports of this Task' });
  await within(list).findByText(/Linked by paula/);
  const cards = within(list).getAllByRole('heading', { level: 3 }).map(heading => heading.textContent);
  expect(cards).toEqual(['Progress one', 'Evidence one', 'Old evidence', 'Native verdict']);
  const labels = (title: string) => within(screen.getByRole('list', { name: `About ${title}` })).getAllByRole('listitem').map(item => item.textContent);
  expect(labels('Progress one')).toEqual(['Progress Report']);
  expect(labels('Evidence one')).toEqual(['Linked evidence', 'Handover', 'Pinned']);
  expect(await screen.findByRole('list', { name: 'About Old evidence' })).toHaveTextContent('Superseded');
  expect(labels('Native verdict')).toEqual(['Verdict Report']);
  expect(within(list).getByText(/Attached by the server/)).toBeInTheDocument();
  expect(within(list).getByText(/Linked by agent-7/)).toBeInTheDocument();
  expect(within(list).getByText('Halfway')).toBeInTheDocument();
  // Unlink follows the server hint and never offers a server-owned verdict.
  expect(screen.getByRole('button', { name: 'Unlink Evidence one…' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Unlink Old evidence…' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Unlink Native verdict…' })).toBeNull();
  // The attach controls: Link a Report and Write a Report (prefilled Task).
  expect(screen.getByRole('button', { name: 'Link a Report' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Write a Report' })).toHaveAttribute('href', `/reports/new?task=${TASK}`);
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
  expect(results.violations.map(v => `${v.id}: ${v.nodes.map(n => n.html).join(' | ')}`)).toEqual([]);
});

test('unlink sends the existing door request with its reason', async () => {
  const user = userEvent.setup();
  serve();
  renderSection({ link: true, unlink: { [EVIDENCE]: true } });
  await user.click(await screen.findByRole('button', { name: 'Unlink Evidence one…' }));
  vi.mocked(authenticatedFetch).mockImplementationOnce(async () => json({ success: true }));
  await user.type(screen.getByLabelText('Reason for unlinking Evidence one'), 'Wrong Task');
  await user.click(screen.getByRole('button', { name: 'Confirm unlink' }));
  const call = vi.mocked(authenticatedFetch).mock.calls.find(([, init]) => init?.method === "POST");
  expect(String(call?.[0])).toMatch(new RegExp(`/tasks/${TASK}/report-links/${EVIDENCE}/unlink$`));
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ reason: 'Wrong Task' });
});

test('with no link hint nothing about links is read or offered; the readable Reports still show', async () => {
  serve();
  renderSection(null);
  expect(await screen.findByRole('heading', { name: 'Progress one' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Link a Report' })).toBeNull();
  expect(screen.queryByText(/Linked by/)).toBeNull();
  expect(vi.mocked(authenticatedFetch).mock.calls.some(([url]) => String(url).includes('/report-links'))).toBe(false);
});
