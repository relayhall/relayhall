// @vitest-environment jsdom
/**
 * Each Phase has its own page (owner ruling E797), drawn INSIDE its Project's
 * page at `/projects/<id>/phases/<phaseId>`: the Project heading and section
 * navigation stay, Phases is the current section, and Back returns to the
 * Project's Phases list. The page shows the Phase's goal, its Tasks (the
 * Project Work read narrowed to the Phase) and the shared Phase form, which
 * saves through the same `PATCH /phases/{id}` the list uses. A Phase the
 * reader cannot read, an unknown id and another Project's Phase are all "not
 * found", and nothing of them is drawn.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
// ProjectDetailPage lazy-loads sub-views (PhaseDetailPage, PhasesPage) via React.lazy;
// give Testing Library's findBy*/waitFor 5 s instead of 1 s under loaded CI runners.
configure({ asyncUtilTimeout: 5_000 });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined, connected: false }),
}));

import { authenticatedFetch } from '../utils/auth';
import {
  PROJECT_SECTIONS, phaseIdFromPath, phasePath, projectPath, projectSectionFromPath, routeTransitionKey,
} from '../utils/projectRoutes';
import { projectDetailRoute } from './ProjectDetailPage';

const PROJECT_ID = '3b0c7a52-6f0e-4d4e-9a51-0d2f6c1e8a77';
const OTHER_PROJECT_ID = '9d1e4c2b-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const PROJECT = {
  id: PROJECT_ID, name: 'Lantern survey', description: 'A fixture project', goal: null, status: 'active',
  ownerPrincipalId: null, is_hidden: false, revision: 'rev-1',
  created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-02T00:00:00Z',
};
const PHASE_ID = '5f6e7d8c-1111-4222-8333-944455566677';
const PHASE = {
  id: PHASE_ID, projectId: PROJECT_ID, name: 'Field walk', goal: 'Walk every trail once', description: 'Spring pass',
  status: 'in-progress', position: 2, revision: 'ph-rev-1', defaultVerifierPrincipalId: null,
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-02T00:00:00Z',
};
const FOREIGN_PHASE_ID = '0a0b0c0d-2222-4333-8444-955566677788';
const FOREIGN_PHASE = { ...PHASE, id: FOREIGN_PHASE_ID, projectId: OTHER_PROJECT_ID, name: 'Hidden ridge plan', goal: 'Secret goal' };
const PHASE_TASK = { id: 't-1', title: 'Map the north trail', status: 'todo', priority: 'normal', phaseId: PHASE_ID, tags: [], subtasks: [] };
const OTHER_TASK = { id: 't-2', title: 'Unphased backlog item', status: 'todo', priority: 'normal', phaseId: null, tags: [], subtasks: [] };

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface BoardOptions {
  /** The status `GET /phases/{PHASE_ID}` answers with (200 = the Phase). */
  phaseStatus?: number;
  /** What a PATCH answers with. */
  patchStatus?: number;
}

let phaseNow: typeof PHASE;

function board({ phaseStatus = 200, patchStatus = 200 }: BoardOptions = {}) {
  phaseNow = { ...PHASE };
  vi.mocked(authenticatedFetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith(`/phases/${PHASE_ID}`) && method === 'PATCH') {
      if (patchStatus !== 200) return reply({ success: false, error: 'refused' }, patchStatus);
      const body = JSON.parse(String(init?.body));
      phaseNow = { ...phaseNow, ...body, revision: 'ph-rev-2' };
      return reply({ success: true, phase: phaseNow });
    }
    if (url.endsWith(`/phases/${PHASE_ID}`)) {
      return phaseStatus === 200 ? reply({ success: true, phase: phaseNow }) : reply({ success: false, error: 'Phase not found', message: `Phase ${PHASE.name} hidden` }, phaseStatus);
    }
    if (url.endsWith(`/phases/${FOREIGN_PHASE_ID}`)) return reply({ success: true, phase: FOREIGN_PHASE });
    if (url.includes('/phases/')) return reply({ success: false, error: 'Phase not found' }, 404);
    if (url.endsWith(`/projects/${PROJECT_ID}`)) return reply({ success: true, project: PROJECT });
    if (url.includes(`/projects/${PROJECT_ID}/phases`)) return reply({ success: true, phases: [phaseNow] });
    if (url.includes(`/projects/${PROJECT_ID}/`)) return reply({ success: true, sessions: [], resources: [], skills: [] });
    if (url.includes('/tasks?')) {
      const query = new URLSearchParams(url.split('?')[1]);
      const all = [PHASE_TASK, OTHER_TASK];
      const phaseId = query.get('phaseId');
      return reply({ success: true, tasks: phaseId ? all.filter(task => task.phaseId === phaseId) : all });
    }
    if (url.endsWith('/principals/me')) return reply({ principal: { id: 'p-reader', handle: 'reader', kind: 'human', status: 'active', role: 'user' }, scopes: ['projects:read', 'phases:write'] });
    return reply({ success: true });
  });
}

function HistoryProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="location">{location.pathname}</output>
      <button type="button" onClick={() => navigate(-1)}>Browser back</button>
    </div>
  );
}

function renderAt(entries: string[]) {
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <HistoryProbe />
      <Routes>
        <Route path="/projects" element={<div>projects list</div>} />
        {projectDetailRoute()}
        <Route path="/tasks/:id" element={<div>task page</div>} />
        <Route path="*" element={<h1>Page not found</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

const here = () => screen.getByTestId('location').textContent;
const sectionNav = () => screen.getByRole('navigation', { name: 'Project sections' });
const reads = () => vi.mocked(authenticatedFetch).mock.calls.map(([url, init]) => [String(url), (init?.method ?? 'GET').toUpperCase()] as const);
const phaseTaskReads = () => reads().filter(([url]) => url.includes('/tasks?') && url.includes('phaseId='));

beforeEach(() => {
  vi.mocked(authenticatedFetch).mockReset();
  board();
  document.title = '';
});
afterEach(cleanup);

describe('the Phase page address', () => {
  test('phasePath builds it under the Project\'s Phases address, and the address names the Phases section back', () => {
    const address = phasePath(PROJECT_ID, PHASE_ID);
    expect(address).toBe(`${projectPath(PROJECT_ID, 'phases')}/${PHASE_ID}`);
    expect(phaseIdFromPath(address)).toBe(PHASE_ID);
    expect(projectSectionFromPath(address)).toBe('phases');
    expect(routeTransitionKey(address)).toBe(routeTransitionKey(projectPath(PROJECT_ID)));
    expect(phasePath(PROJECT_ID, 'a/b')).toBe(`${projectPath(PROJECT_ID, 'phases')}/a%2Fb`);
    expect(phaseIdFromPath(phasePath(PROJECT_ID, 'a/b'))).toBe('a/b');
    for (const section of PROJECT_SECTIONS) expect(phaseIdFromPath(projectPath(PROJECT_ID, section.key))).toBeNull();
    expect(phaseIdFromPath(`${phasePath(PROJECT_ID, PHASE_ID)}/more`)).toBeNull();
  });
});

describe('a Phase opens as its own page inside the Project page', () => {
  test('deep link: Project heading and navigation, Phases current, the Phase heading focused, goal, tasks and edit form', async () => {
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    const heading = await screen.findByRole('heading', { level: 2, name: PHASE.name });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('heading', { level: 1, name: PROJECT.name })).toBeInTheDocument();
    const current = within(sectionNav()).getAllByRole('link').filter(link => link.getAttribute('aria-current') === 'page');
    expect(current.map(link => link.getAttribute('href'))).toEqual([projectPath(PROJECT_ID, 'phases')]);
    expect(screen.getByText(PHASE.goal, { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText(PHASE.description)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: PHASE_TASK.title })).toHaveAttribute('href', `/tasks/${PHASE_TASK.id}`);
    expect(screen.queryByText(OTHER_TASK.title)).toBeNull();
    expect(screen.getByRole('heading', { level: 3, name: 'Tasks (1)' })).toBeInTheDocument();
    // The Tasks are the Project's Work read, narrowed to this Phase: no new route.
    expect(phaseTaskReads().map(([url]) => url)).toEqual([
      `/api/tasks?project=${encodeURIComponent(PROJECT.name)}&phaseId=${encodeURIComponent(PHASE_ID)}`,
    ]);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue(PHASE.name);
    expect(screen.getByRole('textbox', { name: 'Phase goal' })).toHaveValue(PHASE.goal);
    expect(document.title).toBe(`${PHASE.name} · Phase · ${PROJECT.name}`);
    expect(here()).toBe(phasePath(PROJECT_ID, PHASE_ID));
  });

  test('a reload of the deep link opens the same Phase page again', async () => {
    const first = renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await screen.findByRole('heading', { level: 2, name: PHASE.name });
    first.unmount();
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    const heading = await screen.findByRole('heading', { level: 2, name: PHASE.name });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(here()).toBe(phasePath(PROJECT_ID, PHASE_ID));
  });

  test('the Phases list links each Phase to its page; Back (link and browser) returns to the Phases section', async () => {
    const user = userEvent.setup();
    renderAt([projectPath(PROJECT_ID, 'phases')]);
    const link = await screen.findByRole('link', { name: PHASE.name });
    expect(link).toHaveAttribute('href', phasePath(PROJECT_ID, PHASE_ID));
    // The list keeps its inline actions.
    const row = within(link.closest('li')!);
    expect(row.getByRole('button', { name: /Edit/ })).toBeInTheDocument();
    expect(row.getByRole('button', { name: /Archive/ })).toBeInTheDocument();
    expect(row.getByRole('button', { name: /Delete/ })).toBeInTheDocument();

    await user.click(link);
    expect(here()).toBe(phasePath(PROJECT_ID, PHASE_ID));
    const heading = await screen.findByRole('heading', { level: 2, name: PHASE.name });
    await waitFor(() => expect(heading).toHaveFocus());

    await user.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(here()).toBe(projectPath(PROJECT_ID, 'phases'));
    expect(await screen.findByRole('link', { name: PHASE.name })).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: PHASE.name }));
    await screen.findByRole('heading', { level: 2, name: PHASE.name });
    const back = screen.getByRole('link', { name: 'Back to Phases' });
    expect(back).toHaveAttribute('href', projectPath(PROJECT_ID, 'phases'));
    await user.click(back);
    expect(here()).toBe(projectPath(PROJECT_ID, 'phases'));
    // Back on the Project page: its heading has focus and the title no longer names the Phase.
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: PROJECT.name })).toHaveFocus());
    expect(document.title).toBe(`${PROJECT.name} · Phases · Project`);
    // The Project page stayed mounted throughout: its own read ran once.
    expect(reads().filter(([url]) => url.endsWith(`/projects/${PROJECT_ID}/sessions`))).toHaveLength(1);
  });
});

describe('the edit form saves through the existing Phase update', () => {
  test('Save sends PATCH /phases/{id} with the revision and the same fields, then shows the saved Phase', async () => {
    const user = userEvent.setup();
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await screen.findByRole('heading', { level: 2, name: PHASE.name });
    const name = screen.getByRole('textbox', { name: 'Name' });
    await user.clear(name);
    await user.type(name, '  Field walk two  ');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Field walk two' })).toBeInTheDocument();
    const patches = vi.mocked(authenticatedFetch).mock.calls.filter(([, init]) => init?.method === 'PATCH');
    expect(patches.map(([url]) => String(url))).toEqual([`/api/phases/${PHASE_ID}`]);
    expect(JSON.parse(String(patches[0][1]?.body))).toEqual({
      name: 'Field walk two', goal: PHASE.goal, status: PHASE.status, position: PHASE.position, revision: PHASE.revision,
    });
    expect(screen.getByText('Phase saved.')).toHaveAttribute('role', 'status');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Field walk two'));
  });

  test('the same validation: a bad position never reaches the server', async () => {
    const user = userEvent.setup();
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await screen.findByRole('heading', { level: 2, name: PHASE.name });
    const position = screen.getByRole('textbox', { name: 'Position' });
    await user.clear(position);
    await user.type(position, '-1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Position must be a whole number of 0 or more.')).toBeInTheDocument();
    expect(vi.mocked(authenticatedFetch).mock.calls.filter(([, init]) => init?.method === 'PATCH')).toEqual([]);
  });

  test('the same refusal handling: a 403 reads back the phases:write message and changes nothing', async () => {
    board({ patchStatus: 403 });
    const user = userEvent.setup();
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await screen.findByRole('heading', { level: 2, name: PHASE.name });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('This credential cannot write phases (phases:write is required).')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: PHASE.name })).toBeInTheDocument();
  });

  test('the goal offers the same change request as the list form', async () => {
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await screen.findByRole('heading', { level: 2, name: PHASE.name });
    expect(screen.getByRole('button', { name: 'Request a change' })).toBeInTheDocument();
  });
});

describe('a Phase the reader cannot read is not found, and nothing of it is drawn', () => {
  const expectConcealed = async () => {
    const heading = await screen.findByRole('heading', { level: 2, name: 'Phase not found' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.queryByText(new RegExp(PHASE.name))).toBeNull();
    expect(screen.queryByText(new RegExp(FOREIGN_PHASE.name))).toBeNull();
    expect(screen.queryByText(new RegExp(FOREIGN_PHASE.goal))).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(document.title).toBe(`Phase not found · ${PROJECT.name}`);
    expect(screen.getByRole('link', { name: 'Back to Phases' })).toHaveAttribute('href', projectPath(PROJECT_ID, 'phases'));
    // Still inside the Project page, with Phases the current section.
    expect(screen.getByRole('heading', { level: 1, name: PROJECT.name })).toBeInTheDocument();
    expect(within(sectionNav()).getByRole('link', { name: 'Phases' })).toHaveAttribute('aria-current', 'page');
    // No Task read for a Phase the page does not draw.
    expect(phaseTaskReads()).toEqual([]);
  };

  test.each([400, 403, 404])('API %i on the deep link and after a reload', async (status) => {
    board({ phaseStatus: status });
    const first = renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await expectConcealed();
    first.unmount();
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    await expectConcealed();
  });

  test('an unknown Phase id', async () => {
    renderAt([phasePath(PROJECT_ID, 'no-such-phase')]);
    await expectConcealed();
  });

  test('a readable Phase of ANOTHER Project, on the deep link and after a reload', async () => {
    const first = renderAt([phasePath(PROJECT_ID, FOREIGN_PHASE_ID)]);
    await expectConcealed();
    first.unmount();
    renderAt([phasePath(PROJECT_ID, FOREIGN_PHASE_ID)]);
    await expectConcealed();
  });

  test('a server failure is "could not be loaded", never the Phase or the server\'s message', async () => {
    board({ phaseStatus: 500 });
    renderAt([phasePath(PROJECT_ID, PHASE_ID)]);
    const heading = await screen.findByRole('heading', { level: 2, name: 'Phase could not be loaded' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.queryByText(new RegExp(PHASE.name))).toBeNull();
    expect(document.title).not.toContain(PHASE.name);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
