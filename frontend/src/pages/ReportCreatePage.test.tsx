// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import { authenticatedFetch } from '../utils/auth';
import { ReportCreatePage, reportCreateBody } from './ReportCreatePage';
import axe from 'axe-core';

// Whole-page renders with an axe walk; bounded per file (src/testTimeBudgetCensus.test.ts).
vi.setConfig({ testTimeout: 30_000 });

const RULES_JSDOM_CANNOT_JUDGE = { 'color-contrast': { enabled: false } } as const;
async function auditOf(container: HTMLElement): Promise<string> {
  const results = await axe.run(container, { rules: RULES_JSDOM_CANNOT_JUDGE, resultTypes: ['violations'] });
  return results.violations.map(v => `${v.id} (${v.impact}): ${v.help} ${v.nodes.map(n => n.html).join(' | ')}`).join('\n');
}
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.mocked(authenticatedFetch).mockReset();
});

const TASK = '8ede2a98-de8f-4cfb-9e74-5891d545d6d9';
const REPORT = '11111111-2222-4333-8444-555555555555';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function Where() { return <output data-testid="where">{useLocation().pathname}</output>; }

function routeFetch(handlers: Array<[RegExp, string, (init?: RequestInit) => Response]>) {
  vi.mocked(authenticatedFetch).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    for (const [pattern, verb, answer] of handlers) {
      if (verb === method && pattern.test(String(url))) return answer(init);
    }
    return json({ success: false }, 404);
  });
}

function renderPage(entry = '/reports/new') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[entry]}>
    <Routes><Route path="/reports/new" element={<ReportCreatePage />} /><Route path="*" element={<Where />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
}

test('the body mirrors relayhall_report_create: trimmed title, optional fields only when set, private by default', () => {
  expect(reportCreateBody({ title: '  T  ', content: 'C', summary: ' ', tags: 'a, b, ,a', projectId: '', visibility: 'private' }))
    .toEqual({ title: 'T', content: 'C', tags: ['a', 'b'], visibility: 'private' });
  expect(reportCreateBody({ title: 'T', content: 'C', summary: 'S', tags: '', projectId: 'p1', visibility: 'shared' }))
    .toEqual({ title: 'T', content: 'C', summary: 'S', project_id: 'p1', visibility: 'shared' });
});

test('files a PRIVATE Report through POST /reports with an Idempotency-Key, previews through MarkdownHtml, and opens it', async () => {
  const user = userEvent.setup();
  const posts: Array<{ url: string; init?: RequestInit }> = [];
  routeFetch([
    [/\/projects$/, 'GET', () => json({ success: true, projects: [{ id: 'p1', name: 'RelayHall' }] })],
    [/\/reports$/, 'POST', init => { posts.push({ url: '/reports', init }); return json({ success: true, report: { id: REPORT } }, 201); }],
  ]);
  const { container } = renderPage();
  expect(screen.getByLabelText('Visibility')).toHaveValue('private');
  await user.type(screen.getByLabelText('Title'), 'Weekly evidence');
  await user.type(screen.getByLabelText('Body (Markdown)'), '| a | b |\n|---|---|\n| 1 | 2 |');
  await user.click(screen.getByRole('radio', { name: 'Preview' }));
  // The shared renderer frames the table (E1185) — not a forked one.
  expect(container.querySelector('.report-create-preview table')).not.toBeNull();
  expect(screen.getByRole('button', { name: /Expand table/ })).toBeInTheDocument();
  expect(await auditOf(container)).toBe('');
  await user.click(screen.getByRole('button', { name: 'File Report' }));
  expect(await screen.findByTestId('where')).toHaveTextContent(`/reports/${REPORT}`);
  expect(posts).toHaveLength(1);
  const body = JSON.parse(String(posts[0].init?.body));
  expect(body).toEqual({ title: 'Weekly evidence', content: '| a | b |\n|---|---|\n| 1 | 2 |', visibility: 'private' });
  const headers = posts[0].init?.headers as Record<string, string>;
  expect(headers['Idempotency-Key'].length).toBeGreaterThanOrEqual(16);
  expect(headers['X-RelayHall-Origin']).toBe('dashboard');
});

test('a preselected Task is linked through the existing link door after the Report exists', async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  routeFetch([
    [/\/projects$/, 'GET', () => json({ success: true, projects: [] })],
    [new RegExp(`/tasks/${TASK}$`), 'GET', () => json({ success: true, task: { id: TASK, title: 'Ship it' } })],
    [/\/reports$/, 'POST', () => { calls.push('create'); return json({ success: true, report: { id: REPORT } }, 201); }],
    [new RegExp(`/tasks/${TASK}/report-links$`), 'POST', init => { calls.push(`link ${String(init?.body)}`); return json({ success: true, linked: true }, 201); }],
  ]);
  renderPage(`/reports/new?task=${TASK}`);
  expect(await screen.findByRole('link', { name: 'Ship it' })).toHaveAttribute('href', `/tasks/${TASK}`);
  await user.type(screen.getByLabelText('Title'), 'Linked');
  await user.type(screen.getByLabelText('Body (Markdown)'), 'Body');
  await user.click(screen.getByRole('button', { name: 'File Report' }));
  expect(await screen.findByTestId('where')).toHaveTextContent(`/reports/${REPORT}`);
  expect(calls).toEqual(['create', `link ${JSON.stringify({ reportId: REPORT })}`]);
});

test('a refused link says so in plain words and keeps the filed Report reachable', async () => {
  const user = userEvent.setup();
  routeFetch([
    [/\/projects$/, 'GET', () => json({ success: true, projects: [] })],
    [new RegExp(`/tasks/${TASK}$`), 'GET', () => json({ success: true, task: { id: TASK, title: 'Ship it' } })],
    [/\/reports$/, 'POST', () => json({ success: true, report: { id: REPORT } }, 201)],
    [new RegExp(`/tasks/${TASK}/report-links$`), 'POST', () => json({ success: false, code: 'TASK_REPORT_LINK_FORBIDDEN' }, 403)],
  ]);
  renderPage(`/reports/new?task=${TASK}`);
  await screen.findByRole('link', { name: 'Ship it' });
  await user.type(screen.getByLabelText('Title'), 'Linked');
  await user.type(screen.getByLabelText('Body (Markdown)'), 'Body');
  await user.click(screen.getByRole('button', { name: 'File Report' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('not allowed to change this Task’s Report links');
  await user.click(screen.getByRole('button', { name: 'Open the Report' }));
  expect(await screen.findByTestId('where')).toHaveTextContent(`/reports/${REPORT}`);
});

test('title and body are required before anything is sent', async () => {
  const user = userEvent.setup();
  routeFetch([[/\/projects$/, 'GET', () => json({ success: true, projects: [] })]]);
  renderPage();
  await user.click(screen.getByRole('button', { name: 'File Report' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Give the Report a title.');
  expect(vi.mocked(authenticatedFetch).mock.calls.some(call => call[1]?.method === 'POST')).toBe(false);
});
