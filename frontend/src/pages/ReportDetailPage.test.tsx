// @vitest-environment jsdom
/**
 * Stored-XSS pins for the report detail page (task da1209f5; same
 * safety-floor class as review a2b2f742 F2). Report content is stored
 * agent-writable data (reports:write), so it must render through the shared
 * sanitizer — benign Markdown intact, active HTML stripped.
 */
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import axe from 'axe-core';
import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { authenticatedFetch } from '../utils/auth';
import { ReportDetailPage } from './ReportDetailPage';
import { ReportsPage } from './ReportsPage';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));

const mockFetch = vi.mocked(authenticatedFetch);

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as Response;
}

function reportResponse(content: string, handover: unknown = null) {
  return jsonResponse({
    success: true,
    report: {
      id: 'r1', title: 'Fixture report', content, summary: null, tags: [],
      project_id: null, task_ids: [], author: 'owner', pinned: false,
      handover,
      created_at: '2026-08-09T00:00:00Z', updated_at: '2026-08-09T00:00:00Z',
    },
  });
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/reports/r1']}>
      <Routes>
        <Route path="/reports/:id" element={<ReportDetailPage />} />
        <Route path="/reports" element={<div>reports list</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(cleanup);

describe('ReportDetailPage sanitization', () => {
  test('stored report content cannot execute active HTML', async () => {
    mockFetch.mockResolvedValue(reportResponse(
      '# Safe Heading\n\n<img src=x onerror="alert(1)">\n\n<script>alert(2)</script>\n\n[bad](javascript:alert(3))\n\n**benign bold**',
    ));
    const { container } = renderPage();
    await screen.findByRole('heading', { name: 'Safe Heading' });
    expect(screen.getByText('benign bold')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View context' }).closest('.report-detail-actions')).not.toBeNull();
    const html = container.innerHTML;
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('javascript:');
  });

  test('benign markdown renders normally (tables, code, links)', async () => {
    mockFetch.mockResolvedValue(reportResponse(
      '## Section\n\n`code span`\n\n[link](https://example.test/doc)\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    ));
    renderPage();
    await screen.findByRole('heading', { name: 'Section' });
    expect(screen.getByText('code span')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'link' });
    expect(link).toHaveAttribute('href', 'https://example.test/doc');
    expect(screen.getByRole('table')).toBeInTheDocument();
  });
});

describe('ReportDetailPage structured handover', () => {
  const handover = {
    schema_version: 1,
    decisions: ['Use the Report object.'],
    assumptions: ['The task stays project-bound.'],
    alternatives_rejected: ['A YAML footer.'],
    unresolved_questions: ['Who verifies it?'],
  };

  test('renders all four machine-readable categories as ordinary text', async () => {
    mockFetch.mockResolvedValue(reportResponse('Body', handover));
    renderPage();
    await screen.findByRole('heading', { name: 'Structured handover' });
    expect(screen.getByText('Use the Report object.')).toBeInTheDocument();
    expect(screen.getByText('The task stays project-bound.')).toBeInTheDocument();
    expect(screen.getByText('A YAML footer.')).toBeInTheDocument();
    expect(screen.getByText('Who verifies it?')).toBeInTheDocument();
  });

  test('edits one-item-per-line fields and sends the normalized wire shape', async () => {
    mockFetch
      .mockResolvedValueOnce(reportResponse('Body', handover))
      .mockResolvedValueOnce(reportResponse('Body', handover));
    renderPage();
    await screen.findByRole('heading', { name: 'Structured handover' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Decisions'), { target: { value: 'First\nSecond' } });
    fireEvent.change(screen.getByLabelText('Unresolved questions'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    const request = mockFetch.mock.calls[1][1] as RequestInit;
    const body = JSON.parse(String(request.body));
    expect(body.handover).toEqual({
      schema_version: 1,
      decisions: ['First', 'Second'],
      assumptions: ['The task stays project-bound.'],
      alternatives_rejected: ['A YAML footer.'],
      unresolved_questions: [],
    });
  });
});


test('task-bound report uses its canonical task editor, not generic PATCH', async () => {
  const response = await reportResponse('Task evidence').json();
  response.report.origin = 'task-report';
  response.report.source_task_id = 'source-task';
  response.report.task_ids = ['unrelated-association'];
  mockFetch.mockResolvedValue(jsonResponse(response));
  renderPage();
  await screen.findByRole('heading', {name:'Fixture report'});
  expect(screen.queryByRole('button', {name:'Edit'})).not.toBeInTheDocument();
  expect(screen.getByRole('link', {name:'Open task report'}))
    .toHaveAttribute('href','/tasks/source-task?report=r1#task-detail-reports-heading');
  expect(mockFetch.mock.calls.some(([,init]) => init?.method === 'PATCH')).toBe(false);
});

test('association metadata alone does not turn a standalone report into a task report', async () => {
  const response = await reportResponse('Standalone evidence').json();
  response.report.origin = 'api';
  response.report.task_ids = ['associated-task'];
  mockFetch.mockResolvedValue(jsonResponse(response));
  renderPage();
  await screen.findByRole('heading', {name:'Fixture report'});
  fireEvent.click(screen.getByRole('button',{name:'Edit'}));
  expect(screen.getByRole('heading',{name:'Edit Report'})).toBeInTheDocument();
  expect(screen.queryByRole('link',{name:'Open task report'})).not.toBeInTheDocument();
});


function ReportRouteSwitch(){const navigate=useNavigate();return <button onClick={()=>navigate("/reports/r2")}>Switch Report route</button>;}
function renderSwitchingReports(){return render(<MemoryRouter initialEntries={["/reports/r1"]}><Routes><Route path="/reports/:id" element={<><ReportDetailPage/><ReportRouteSwitch/></>}/></Routes></MemoryRouter>);}
test("late GET from a previous Report route cannot replace the canonical current Report",async()=>{
  let finish!:(response:Response)=>void;
  const second=await reportResponse("Second canonical evidence").json();second.report.id="r2";second.report.title="Second canonical report";second.report.origin="task-report";second.report.source_task_id="second-task";
  mockFetch.mockImplementation(async input=>String(input).endsWith("/r1")?new Promise<Response>(resolve=>{finish=resolve;}):jsonResponse(second));
  renderSwitchingReports();await waitFor(()=>expect(finish).toBeDefined());
  fireEvent.click(screen.getByRole("button",{name:"Switch Report route"}));await screen.findByRole("heading",{name:"Second canonical report"});
  await act(async()=>finish(reportResponse("Stale first evidence")));
  expect(screen.getByRole("heading",{name:"Second canonical report"})).toBeInTheDocument();
  expect(screen.getByRole("link",{name:"Open task report"})).toHaveAttribute("href","/tasks/second-task?report=r2#task-detail-reports-heading");
  expect(screen.queryByRole("button",{name:"Edit"})).not.toBeInTheDocument();
});
test("late PATCH result cannot reopen standalone editing on a new task-bound Report route",async()=>{
  let finish!:(response:Response)=>void;
  const second=await reportResponse("Second canonical evidence").json();second.report.id="r2";second.report.title="Second canonical report";second.report.origin="task-report";second.report.source_task_id="second-task";
  mockFetch.mockImplementation(async(input,init)=>init?.method==="PATCH"?new Promise<Response>(resolve=>{finish=resolve;}):String(input).endsWith("/r2")?jsonResponse(second):reportResponse("First evidence"));
  renderSwitchingReports();await screen.findByRole("heading",{name:"Fixture report"});
  fireEvent.click(screen.getByRole("button",{name:"Edit"}));fireEvent.click(screen.getByRole("button",{name:"Save Changes"}));await waitFor(()=>expect(finish).toBeDefined());
  fireEvent.click(screen.getByRole("button",{name:"Switch Report route"}));await screen.findByRole("heading",{name:"Second canonical report"});
  await act(async()=>finish(reportResponse("Stale patch evidence")));
  expect(screen.getByRole("heading",{name:"Second canonical report"})).toBeInTheDocument();
  expect(screen.queryByRole("button",{name:"Edit"})).not.toBeInTheDocument();expect(screen.queryByRole("heading",{name:"Edit Report"})).not.toBeInTheDocument();
});

describe('E1375: deleted Report restore flow on Dashboard', () => {
  test('fetches ?include_deleted=true, shows deleted banner, restores via POST /reports/:id/restore, and lists readers', async () => {
    const deleted = await reportResponse('Deleted body').json();
    deleted.report.deleted_at = '2026-12-01T21:00:00Z';
    const restored = await reportResponse('Deleted body').json();
    restored.report.deleted_at = null;
    restored.readers = [
      { principalId: 'p1', kind: 'human', handle: 'owner', displayName: 'Owner', role: 'user', retainedAccessWhileDeleted: true },
      { principalId: 'p2', kind: 'human', handle: 'reader', displayName: null, role: 'user', retainedAccessWhileDeleted: false },
    ];
    restored.readAccess = { visibility: 'private', projectId: null, totalCount: 2, regainedCount: 1 };

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/reports/r1?include_deleted=true') && !init?.method) {
        return jsonResponse(deleted);
      }
      if (url.endsWith('/reports/r1/restore') && init?.method === 'POST') {
        return jsonResponse(restored);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <MemoryRouter initialEntries={['/reports/r1?include_deleted=true']}>
        <Routes>
          <Route path="/reports/:id" element={<ReportDetailPage />} />
          <Route path="/reports" element={<div>reports list</div>} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('Deleted report');
    fireEvent.click(screen.getByRole('button', { name: 'Restore report' }));
    await screen.findByText('Report restored');
    expect(screen.getByText('2 principals can read this report (1 regained access)')).toBeInTheDocument();
    expect(screen.getByText('Owner (@owner)')).toBeInTheDocument();
    expect(screen.getByText('Retained while deleted')).toBeInTheDocument();
    expect(screen.getByText('@reader')).toBeInTheDocument();
    expect(screen.getByText('Regains access')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restore report' })).not.toBeInTheDocument();
  });

  test('refused restore shows visible error alert without clearing the report', async () => {
    const deleted = await reportResponse('Deleted body').json();
    deleted.report.deleted_at = '2026-12-01T21:00:00Z';
    mockFetch
      .mockResolvedValueOnce(jsonResponse(deleted))
      .mockResolvedValueOnce(jsonResponse({ success: false, error: 'Only the Report owner or an administrator may restore a deleted Report' }, false, 403));

    render(
      <MemoryRouter initialEntries={['/reports/r1?include_deleted=true']}>
        <Routes>
          <Route path="/reports/:id" element={<ReportDetailPage />} />
          <Route path="/reports" element={<div>reports list</div>} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('Deleted report');
    fireEvent.click(screen.getByRole('button', { name: 'Restore report' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Only the Report owner or an administrator may restore a deleted Report');
    expect(screen.getByRole('button', { name: 'Restore report' })).toBeEnabled();
  });

  test('ReportsPage includes deleted filter toggle, Deleted badge, and links deleted items with ?include_deleted=true', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/projects?includeArchived=true')) {
        return jsonResponse({ success: true, projects: [] });
      }
      if (url.includes('include_deleted=true')) {
        return jsonResponse({
          success: true,
          reports: [{
            id: 'r-del', title: 'Tombstoned index report', summary: 'Was deleted',
            tags: [], project_id: null, task_ids: [], author: 'owner', author_actor_name: 'Owner',
            handover: null, pinned: false, deleted_at: '2026-12-01T21:00:00Z',
            created_at: '2026-12-01T20:00:00Z', updated_at: '2026-12-01T20:00:00Z',
          }],
          total: 1,
          hasMore: false,
        });
      }
      return jsonResponse({ success: true, reports: [], total: 0, hasMore: false });
    });

    render(
      <MemoryRouter initialEntries={['/reports']}>
        <Routes>
          <Route path="/reports" element={<ReportsPage />} />
          <Route path="/reports/:id" element={<div>detail</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const checkbox = await screen.findByRole('checkbox', { name: 'Include deleted' });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    const link = await screen.findByRole('link', { name: 'Tombstoned index report' });
    expect(link).toHaveAttribute('href', '/reports/r-del?include_deleted=true');
    expect(screen.getByText('Deleted')).toBeInTheDocument();
  });

  test('ReportsPage renders Private, Project, Team, and Shared visibility badges', async () => {
    mockFetch.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/projects?includeArchived=true')) {
        return jsonResponse({ success: true, projects: [] });
      }
      return jsonResponse({
        success: true,
        reports: [
          {
            id: 'r-priv', title: 'Private note', summary: null, tags: [], visibility: 'private',
            project_id: null, task_ids: [], author: null, author_actor_name: 'Paulina',
            handover: null, pinned: false, created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z',
          },
          {
            id: 'r-proj', title: 'Project report', summary: null, tags: [], visibility: 'default',
            project_id: 'p1', project_name: 'RelayHall', task_ids: [], author: null, author_actor_name: 'Paulina',
            handover: null, pinned: false, created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z',
          },
          {
            id: 'r-team', title: 'Team report', summary: null, tags: [], visibility: 'team',
            project_id: null, task_ids: [], author: null, author_actor_name: 'Paulina',
            handover: null, pinned: false, created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z',
          },
          {
            id: 'r-shared', title: 'Shared report', summary: null, tags: [], visibility: 'shared',
            project_id: null, task_ids: [], author: null, author_actor_name: 'Paulina',
            handover: null, pinned: false, created_at: '2026-12-02T10:00:00Z', updated_at: '2026-12-02T10:00:00Z',
          },
        ],
        total: 4,
        hasMore: false,
      });
    });

    render(
      <MemoryRouter initialEntries={['/reports']}>
        <Routes>
          <Route path="/reports" element={<ReportsPage />} />
          <Route path="/reports/:id" element={<div>detail</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText('Private')).toBeInTheDocument();
    expect(screen.getByText('Project')).toBeInTheDocument();
    expect(screen.getByText('Team')).toBeInTheDocument();
    expect(screen.getByText('Shared')).toBeInTheDocument();
  });

  test('ReportDetailPage renders Private and Project visibility badges in header metadata', async () => {
    const priv = await reportResponse('Private body').json();
    priv.report.visibility = 'private';
    mockFetch.mockResolvedValueOnce(jsonResponse(priv));

    renderPage();
    expect(await screen.findByText('Private')).toBeInTheDocument();
    cleanup();

    const proj = await reportResponse('Project body').json();
    proj.report.visibility = 'default';
    proj.report.project_id = 'p1';
    proj.report.project_name = 'RelayHall';
    mockFetch.mockResolvedValueOnce(jsonResponse(proj));

    renderPage();
    expect(await screen.findByText('Project')).toBeInTheDocument();
  });
});

describe('RELAYHAL-16: ReportDetailPage delete and restore lifecycle', () => {
  test('shows Delete report only when active and canDelete is true', async () => {
    const denied = await reportResponse('Restricted body').json();
    denied.report.canDelete = false;
    mockFetch.mockResolvedValueOnce(jsonResponse(denied));

    renderPage();
    await screen.findByText('Restricted body');
    expect(screen.queryByRole('button', { name: 'Delete report' })).not.toBeInTheDocument();
    cleanup();

    const deleted = await reportResponse('Deleted body').json();
    deleted.report.deleted_at = '2026-12-03T09:00:00Z';
    deleted.report.canDelete = true;
    mockFetch.mockResolvedValueOnce(jsonResponse(deleted));

    renderPage();
    await screen.findByText('Deleted body');
    expect(screen.queryByRole('button', { name: 'Delete report' })).not.toBeInTheDocument();
  });

  test('confirms soft delete, transitions smoothly to Deleted banner, and supports Restore end-to-end', async () => {
    const active = await reportResponse('Report ready to delete').json();
    active.report.canDelete = true;
    const restored = await reportResponse('Report ready to delete').json();
    restored.report.deleted_at = null;
    restored.report.canDelete = true;
    restored.readers = [
      { principalId: 'p1', kind: 'human', handle: 'owner', displayName: 'Owner', role: 'admin', retainedAccessWhileDeleted: true },
    ];
    restored.readAccess = { visibility: 'default', projectId: null, totalCount: 1, regainedCount: 0 };

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/reports/r1') && !init?.method) return jsonResponse(active);
      if (url.endsWith('/reports/r1') && init?.method === 'DELETE') {
        return jsonResponse({ success: true, mode: 'soft' });
      }
      if (url.endsWith('/reports/r1/restore') && init?.method === 'POST') {
        return jsonResponse(restored);
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    });

    renderPage();
    const deleteBtn = await screen.findByRole('button', { name: 'Delete report' });
    fireEvent.click(deleteBtn);

    const dialog = await screen.findByRole('alertdialog', { name: 'Delete report?' });
    expect(within(dialog).getByText(/Soft-delete “Fixture report”\?/)).toBeInTheDocument();

    // Escape closes without posting and returns focus to Delete report trigger.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete report' }));
    expect(mockFetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

    // Re-open and confirm delete.
    fireEvent.click(screen.getByRole('button', { name: 'Delete report' }));
    const confirmDialog = await screen.findByRole('alertdialog', { name: 'Delete report?' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Confirm delete' }));

    await screen.findByText('Deleted report');
    expect(screen.getByText(/Report soft-deleted/)).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('button', { name: 'Delete report' })).not.toBeInTheDocument();

    // Now restore smoothly from the banner.
    fireEvent.click(screen.getByRole('button', { name: 'Restore report' }));
    await screen.findByText('Report restored');
    expect(screen.queryByText('Deleted report')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete report' })).toBeInTheDocument();
  });

  test('surfaces server delete refusal inside the modal without clearing the report', async () => {
    const active = await reportResponse('Evidence body').json();
    active.report.canDelete = true;

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/reports/r1') && !init?.method) return jsonResponse(active);
      if (url.endsWith('/reports/r1') && init?.method === 'DELETE') {
        return jsonResponse({ success: false, code: 'REPORT_IS_TASK_EVIDENCE', error: 'Unlink from the Task first' }, false, 409);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete report' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete report?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm delete' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('Unlink from the Task first');
    expect(screen.queryByText('Deleted report')).not.toBeInTheDocument();
  });

  test.each(['relay-dark', 'relay-light', 'high-contrast'])('axe finds no violation with delete button and confirmation dialog (%s)', async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      const active = await reportResponse('Theme check').json();
      active.report.canDelete = true;
      mockFetch.mockResolvedValue(jsonResponse(active));
      const { container } = renderPage();
      const btn = await screen.findByRole('button', { name: 'Delete report' });
      const run = async () => (await axe.run(container, {
        rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'],
      })).violations.map(({ id }) => id);
      expect(await run()).toEqual([]);
      fireEvent.click(btn);
      await screen.findByRole('alertdialog', { name: 'Delete report?' });
      expect(await run()).toEqual([]);
    } finally {
      document.documentElement.removeAttribute('data-theme');
    }
  });
});

describe('ReportDetailPage reading-column alignment (da3419ee PR 889)', () => {
  test('ReportsPage.css constrains .report-detail-page to a 72ch reading column matching KnowledgeReadPage and wraps long text', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, 'ReportsPage.css'), 'utf8');
    expect(css).toMatch(/\.report-detail-page\s*\{[^}]*max-width:\s*72ch;/s);
    expect(css).toMatch(/\.report-detail-title\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
    expect(css).toMatch(/\.report-markdown\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
  });

  test('title, deleted notice, summary, and body align cleanly inside .report-detail-page with zero axe violations', async () => {
    const payload = await reportResponse('Shared reading column title https://example.test/very/long/unbroken/path/segment').json();
    payload.report.summary = 'Executive summary aligned to the shared 72ch measure.';
    payload.report.deleted_at = '2026-12-08T00:00:00.000Z';
    payload.report.canRestore = true;
    mockFetch.mockResolvedValue(jsonResponse(payload));

    const { container } = renderPage();
    expect(await screen.findByText(/Shared reading column title/)).toBeInTheDocument();
    const page = container.querySelector('.report-detail-page') as HTMLElement;
    expect(page).not.toBeNull();
    expect(page.querySelector('.report-deleted-banner')).not.toBeNull();
    expect(page.querySelector('.report-detail-header')).not.toBeNull();
    expect(page.querySelector('.report-detail-summary')).not.toBeNull();
    expect(page.querySelector('.report-detail-content')).not.toBeNull();

    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] });
    expect(results.violations).toEqual([]);
  });
});
