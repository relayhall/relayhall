// @vitest-environment jsdom
/**
 * Project detail as a full page (owner ruling E792). A Project opens at its own
 * link, `/projects/<id>`, with the section navigation on the left, and every
 * sub-view (Work, Resources, Records, Access & capabilities, Charter, Phases)
 * is an address under that link. So a deep link and a reload land on the same
 * sub-view, Back from the Charter returns to the same Project (never the list),
 * and a Project the reader cannot read is "not found" exactly as the API
 * conceals it. Every old entry point opens the page; no window path is left.
 */
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Whole-page renders (the Project page, its Charter and Phases sub-views and
// the Projects list): bounded per-file budget like the other page suites
// (src/testTimeBudgetCensus.test.ts); a real hang still fails.
vi.setConfig({ testTimeout: 30_000 });
// Cover every lazy sub-view findBy*/waitFor under loaded CI runners (E1225 / 2087269).
configure({ asyncUtilTimeout: 5_000 });

vi.mock('../utils/auth', () => ({ authenticatedFetch: vi.fn() }));
vi.mock('../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ subscribe: () => () => undefined, connected: false }),
}));

import { authenticatedFetch } from '../utils/auth';
import { PROJECT_SECTIONS, projectPath, projectSectionFromPath, routeTransitionKey } from '../utils/projectRoutes';
import { timelineLink, type TimelineItem } from '../components/notifications/timeline';
import { projectDetailRoute } from './ProjectDetailPage';
import { ProjectsPage } from './ProjectsPage';

const PROJECT_ID = '3b0c7a52-6f0e-4d4e-9a51-0d2f6c1e8a77';
const PROJECT = {
  id: PROJECT_ID, name: 'Lantern survey', description: 'A fixture project', goal: null, status: 'active',
  ownerPrincipalId: null, is_hidden: false, revision: 'rev-1',
  created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-02T00:00:00Z',
};
const CHARTER = {
  id: 'c-1', projectId: PROJECT_ID, content: '# Lantern authority index\n\nGoverning documents.', contentHash: 'h',
  version: 2, revision: 'rev-c2', updatedByPrincipalId: null, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-02T00:00:00Z',
};
const PHASE = { id: 'ph-1', projectId: PROJECT_ID, name: 'Field walk', goal: null, status: 'todo', position: 10, restrictedAccess: false };

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The board as this reader sees it: the fixture Project is readable unless `projectStatus` says otherwise. */
function board(projectStatus = 200) {
  vi.mocked(authenticatedFetch).mockImplementation(async (input) => {
    const url = String(input);
    const concealed = projectStatus !== 200 && url.includes(`/projects/${PROJECT_ID}`);
    if (concealed) return reply({ success: false, error: 'Project not found' }, projectStatus);
    if (url.endsWith(`/projects/${PROJECT_ID}`)) return reply({ success: true, project: PROJECT });
    if (url.endsWith(`/projects/${PROJECT_ID}/charter`)) return reply({ success: true, charter: CHARTER });
    if (url.includes(`/projects/${PROJECT_ID}/phases`)) return reply({ success: true, phases: [PHASE] });
    if (url.includes(`/projects/${PROJECT_ID}/sessions`)) return reply({ success: true, sessions: [] });
    if (url.includes(`/projects/${PROJECT_ID}/resources`)) return reply({ success: true, resources: [] });
    if (url.includes(`/projects/${PROJECT_ID}/skills`)) return reply({ success: true, skills: [] });
    if (url.includes('/projects?')) return reply({ success: true, projects: [{ ...PROJECT, stats: { total_tasks: 0, completed_tasks: 0, in_progress_tasks: 0, active_agents: 0, last_activity: null } }] });
    if (url.includes('/tasks')) return reply({ success: true, tasks: [] });
    if (url.includes('/reports')) return reply({ success: true, reports: [] });
    if (url.includes('/skills')) return reply({ success: true, skills: [] });
    if (url.endsWith('/principals/me')) return reply({ principal: { id: 'p-reader', handle: 'reader', kind: 'human', status: 'active', role: 'user' }, scopes: ['projects:read'] });
    return reply({ success: true });
  });
}

/** The page body reads its Project's agent sessions once, when it mounts. */
const sessionReads = () => vi.mocked(authenticatedFetch).mock.calls
  .filter(([url]) => String(url).endsWith(`/projects/${PROJECT_ID}/sessions`));

/** Where the router is, and Back/Forward, the way the browser's buttons drive them. */
function HistoryProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="location">{location.pathname}{location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>Browser back</button>
      <button type="button" onClick={() => navigate(1)}>Browser forward</button>
    </div>
  );
}

/** The app's real Project routes (App.tsx renders the same `projectDetailRoute()`), the list, and the catch-all. */
function renderAt(entries: string[], index = entries.length - 1) {
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={index}>
      <HistoryProbe />
      <Routes>
        <Route path="/" element={<div>dashboard home</div>} />
        <Route path="/projects" element={<ProjectsPage />} />
        {projectDetailRoute()}
        <Route path="/tasks" element={<div>tasks board</div>} />
        <Route path="*" element={<h1>Page not found</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

const here = () => screen.getByTestId('location').textContent;
const pageHeading = () => screen.findByRole('heading', { level: 1, name: PROJECT.name }, { timeout: 5000 });
const sectionNav = () => screen.getByRole('navigation', { name: 'Project sections' });

beforeEach(() => {
  vi.mocked(authenticatedFetch).mockReset();
  board();
});
afterEach(cleanup);

describe('the address table', () => {
  test('every sub-view has its own address under the Project link, and the address names it back', () => {
    const paths = PROJECT_SECTIONS.map(section => projectPath(PROJECT_ID, section.key));
    expect(new Set(paths).size).toBe(PROJECT_SECTIONS.length);
    for (const section of PROJECT_SECTIONS) {
      const address = projectPath(PROJECT_ID, section.key);
      expect(address.startsWith(`/projects/${PROJECT_ID}`)).toBe(true);
      expect(projectSectionFromPath(address)).toBe(section.key);
    }
    expect(projectPath(PROJECT_ID)).toBe(`/projects/${PROJECT_ID}`);
    expect(projectPath('a/b', 'charter')).toBe('/projects/a%2Fb/charter');
    expect(projectSectionFromPath(`/projects/${PROJECT_ID}/not-a-section`)).toBeNull();
    expect(projectSectionFromPath('/projects')).toBeNull();
  });

  test('moving between the sub-views of one Project keeps the page mounted; another page remounts', () => {
    const keys = PROJECT_SECTIONS.map(section => routeTransitionKey(projectPath(PROJECT_ID, section.key)));
    expect(new Set(keys)).toEqual(new Set([`/projects/${PROJECT_ID}`]));
    expect(routeTransitionKey('/projects/another-id/charter')).not.toBe(keys[0]);
    expect(routeTransitionKey('/projects')).toBe('/projects');
    expect(routeTransitionKey('/tasks/abc')).toBe('/tasks/abc');
  });
});

describe('a Project opens as a full page at its own link', () => {
  test('the page has the Project heading, the section navigation on the left and the Overview', async () => {
    renderAt([projectPath(PROJECT_ID)]);
    const heading = await pageHeading();
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.queryByRole('dialog')).toBeNull();
    const links = within(sectionNav()).getAllByRole('link');
    expect(links.map(link => link.textContent)).toEqual(PROJECT_SECTIONS.map(section => section.key === 'work' ? `${section.label} (0)` : section.label));
    expect(within(sectionNav()).getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(within(sectionNav()).getByRole('link', { name: 'Charter' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('region', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Projects/ })).toHaveAttribute('href', '/projects');
  });

  test.each(PROJECT_SECTIONS.map(section => [section.key, section.label] as const))(
    'the %s sub-view deep link (as after a hard reload) opens that sub-view of the same Project', async (key, label) => {
      renderAt([projectPath(PROJECT_ID, key)]);
      await pageHeading();
      const current = within(sectionNav()).getAllByRole('link').filter(link => link.getAttribute('aria-current') === 'page');
      expect(current).toHaveLength(1);
      expect(current[0]).toHaveAttribute('href', projectPath(PROJECT_ID, key));
      expect(screen.getByRole('region', { name: label })).toBeInTheDocument();
      if (key === 'charter') expect(await screen.findByRole('heading', { name: 'Lantern authority index' })).toBeInTheDocument();
      if (key === 'phases') expect(await screen.findByText('Field walk')).toBeInTheDocument();
      if (key === 'access') expect(await screen.findByRole('heading', { name: 'Access & sharing', level: 3 })).toBeInTheDocument();
      if (key === 'capabilities') expect(await screen.findByRole('heading', { name: 'Capabilities', level: 3 })).toBeInTheDocument();
      expect(here()).toBe(projectPath(PROJECT_ID, key));
    });

  test('an address under a Project that names no sub-view is the app\'s not-found page', async () => {
    renderAt([`/projects/${PROJECT_ID}/settings`]);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});

describe('in-page navigation and Back/Forward stay inside the Project', () => {
  test('Overview -> Charter -> Phases, then Back twice returns to the same Project, and Forward again', async () => {
    const user = userEvent.setup();
    renderAt(['/projects', projectPath(PROJECT_ID)]);
    await pageHeading();

    await user.click(within(sectionNav()).getByRole('link', { name: 'Charter' }));
    expect(here()).toBe(projectPath(PROJECT_ID, 'charter'));
    expect(await screen.findByRole('heading', { name: 'Lantern authority index' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: PROJECT.name })).toHaveFocus());

    await user.click(within(sectionNav()).getByRole('link', { name: 'Phases' }));
    expect(here()).toBe(projectPath(PROJECT_ID, 'phases'));
    expect(await screen.findByText('Field walk')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(here()).toBe(projectPath(PROJECT_ID, 'charter'));
    expect(screen.getByRole('heading', { level: 1, name: PROJECT.name })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Lantern authority index' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(here()).toBe(projectPath(PROJECT_ID));
    expect(screen.getByRole('region', { name: 'Overview' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Browser forward' }));
    expect(here()).toBe(projectPath(PROJECT_ID, 'charter'));

    // The page itself stayed mounted across every sub-view: its mount-time reads ran once.
    expect(sessionReads()).toHaveLength(1);
  });

  test('the Overview\'s Charter and Phases links open the sub-views under this Project\'s link', async () => {
    const user = userEvent.setup();
    renderAt([projectPath(PROJECT_ID)]);
    await pageHeading();
    await user.click(screen.getByRole('link', { name: /Charter — the project's authority index/ }));
    expect(here()).toBe(projectPath(PROJECT_ID, 'charter'));
    await user.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(here()).toBe(projectPath(PROJECT_ID));
  });
});

describe('a Project the reader cannot read is not found, as the API conceals it', () => {
  test.each([400, 403, 404])('API %i: the page and every sub-view show not found and draw nothing of the Project', async (status) => {
    board(status);
    for (const section of PROJECT_SECTIONS) {
      const view = renderAt([projectPath(PROJECT_ID, section.key)]);
      const heading = await screen.findByRole('heading', { level: 1, name: 'Project not found' });
      await waitFor(() => expect(heading).toHaveFocus());
      expect(screen.queryByRole('navigation', { name: 'Project sections' })).toBeNull();
      expect(screen.queryByText(PROJECT.name)).toBeNull();
      expect(screen.getByRole('link', { name: 'Back to Projects' })).toHaveAttribute('href', '/projects');
      view.unmount();
    }
    // Nothing behind the concealed read was asked for: no Charter, Phases, Tasks or Records.
    const reads = vi.mocked(authenticatedFetch).mock.calls.map(([url]) => String(url));
    expect(reads.filter(url => !url.endsWith(`/projects/${PROJECT_ID}`))).toEqual([]);
  });

  test('the way out of the not-found page is drawn with the in-page back link text tokens, never the browser default', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/components/projects/ProjectDetailView.css'), 'utf8');
    const colourOf = (selector: string) => {
      const escaped = selector.split('').map(ch => (ch === '.' || ch === ':' ? `[${ch}]` : ch)).join('');
      const rule = new RegExp(String.raw`(?:^|\n)${escaped}\s*\{([^}]*)\}`).exec(css);
      return rule ? /(?:^|[;\s])color:\s*([^;]+);/.exec(rule[1])?.[1].trim() : undefined;
    };
    const rest = colourOf('.project-detail-back');
    const hover = colourOf('.project-detail-back:hover');
    expect(rest).toMatch(/^var\(--text-[a-z-]+\)$/);
    expect(hover).toMatch(/^var\(--text-[a-z-]+\)$/);
    expect(colourOf('.project-detail-state a')).toBe(rest);
    expect(colourOf('.project-detail-state a:hover')).toBe(hover);
    expect(colourOf('.project-detail-state a:focus-visible')).toBe(hover);

    // Item A7: header & nav take frame radius less border so square corners never poke past --radius-xl
    const shellCss = fs.readFileSync(path.join(process.cwd(), 'src/components/objectPage/ObjectPageShell.css'), 'utf8');
    expect(css).toContain('border-start-start-radius: calc(var(--radius-xl) - 1px);');
    expect(css).toContain('border-end-start-radius: calc(var(--radius-xl) - 1px);');
    expect(shellCss).toContain('border-start-start-radius: calc(var(--radius-xl) - 1px);');
    expect(shellCss).toContain('border-end-start-radius: calc(var(--radius-xl) - 1px);');
  });

  test('a reload of a concealed deep link stays not found', async () => {
    board(404);
    const first = renderAt([projectPath(PROJECT_ID, 'charter')]);
    await screen.findByRole('heading', { level: 1, name: 'Project not found' });
    first.unmount();
    renderAt([projectPath(PROJECT_ID, 'charter')]);
    expect(await screen.findByRole('heading', { level: 1, name: 'Project not found' })).toBeInTheDocument();
  });
});

describe('every old entry point opens the page', () => {
  test('a Projects list card opens the Project page, and Back returns to the list', async () => {
    const user = userEvent.setup();
    renderAt(['/projects']);
    const name = await screen.findByRole('link', { name: PROJECT.name });
    expect(name).toHaveAttribute('href', projectPath(PROJECT_ID));
    await user.click(name);
    expect(here()).toBe(projectPath(PROJECT_ID));
    await pageHeading();
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(here()).toBe('/projects');
  });

  test.each([
    ['the id', PROJECT_ID],
    ['the name (a link that only knows the name)', PROJECT.name],
  ])('the retired /projects?open= address with %s redirects to the page, replacing the list entry', async (_what, value) => {
    const user = userEvent.setup();
    renderAt(['/tasks', `/projects?open=${encodeURIComponent(value)}`]);
    await pageHeading();
    expect(here()).toBe(projectPath(PROJECT_ID));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(here()).toBe('/tasks');
  });

  test('an /projects?open= value that names no readable Project leaves the list, opening nothing', async () => {
    renderAt([`/projects?open=${encodeURIComponent('Someone else\'s project')}`]);
    await waitFor(() => expect(here()).toBe('/projects'));
    expect(screen.queryByRole('heading', { level: 1, name: 'Project not found' })).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: /Projects/ })).toBeInTheDocument();
  });

  test('the timeline opens a Project and a Phase on the Project page', () => {
    const item = (type: 'project' | 'phase') => ({
      object: { type, id: type === 'project' ? PROJECT_ID : PHASE.id },
      project: { id: PROJECT_ID, name: PROJECT.name },
    }) as unknown as TimelineItem;
    expect(timelineLink(item('project'))).toBe(projectPath(PROJECT_ID));
    expect(timelineLink(item('phase'))).toBe(projectPath(PROJECT_ID, 'phases'));
  });

  test('census: no source opens a Project window, and only name-only links use the redirect', () => {
    const SRC = path.join(process.cwd(), 'src');
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
    });
    const files = walk(SRC).map(file => ({ file: path.relative(SRC, file).split(path.sep).join('/'), text: fs.readFileSync(file, 'utf8') }));
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(({ text }) => /ProjectDetailModal|setSelectedProject/.test(text)).map(({ file }) => file)).toEqual([]);
    // `/projects?open=` is a redirect now; a link spells it only where all it has is a Project NAME.
    const redirects = files.filter(({ text }) => text.includes('/projects?open=')).map(({ file }) => file).sort();
    expect(redirects).toEqual(['components/tasks/TaskCard.tsx', 'pages/ReportDetailPage.tsx', 'pages/ReportsPage.tsx']);
    for (const file of ['pages/ReportDetailPage.tsx', 'pages/ReportsPage.tsx']) {
      expect(files.find(entry => entry.file === file)!.text).toContain('report.project_id ? projectPath(report.project_id)');
    }
    // Every page-addressed Project link elsewhere is spelled by projectPath, never by hand.
    const handSpelled = files
      .filter(({ file }) => file !== 'utils/projectRoutes.ts')
      .filter(({ text }) => /to=\{`\/projects\/\$\{/.test(text) || /navigate\(`\/projects\/\$\{/.test(text))
      .map(({ file }) => file);
    expect(handSpelled).toEqual([]);
  });
});
