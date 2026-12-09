import { Suspense, lazy, type ReactElement } from 'react';
import { Outlet, Route, useLocation, useParams } from 'react-router-dom';
import {
  PHASE_PAGE_CHILD_PATH, PHASE_PAGE_SECTION, PROJECT_SECTIONS, phaseIdFromPath, projectSectionFromPath,
  type ProjectSectionKey,
} from '../utils/projectRoutes';
import { ObjectPageState } from '../components/objectPage/ObjectPageShell';
import { useObjectPageLoader } from '../components/objectPage/useObjectPageLoader';
import type { Project } from '../types/project';

/*
 * ROUTE CHUNKS (E1191, S-PERF-EDGE). App.tsx builds the Project routes from
 * `projectDetailRoute()` below, so this module is in the main chunk. What it
 * draws is not: the view, the Charter (Markdown and step-up), Phases and a
 * Phase's page load on first visit, each behind a Suspense of its own so the
 * project frame stays on screen while a sub-view loads.
 */
const ProjectDetailView = lazy(async () => ({ default: (await import('../components/projects/ProjectDetailView')).ProjectDetailView }));
const CharterPage = lazy(async () => ({ default: (await import('./CharterPage')).CharterPage }));
const PhasesPage = lazy(async () => ({ default: (await import('./PhasesPage')).PhasesPage }));
const PhaseDetailPage = lazy(async () => ({ default: (await import('./PhaseDetailPage')).PhaseDetailPage }));

const loadingProject = (
  <div className="page-loading" role="status">
    <span>Loading project...</span>
  </div>
);

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api';

/** The Project from a `GET /projects/:id` answer, or null when it holds none. */
const parseProject = (data: unknown): Project | null => {
  const body = data as { success?: boolean; project?: Project } | null;
  return body?.success && body.project ? body.project : null;
};

/**
 * PROJECT DETAIL AS A FULL PAGE (E792). `/projects/:id` is the Project's own
 * link and every sub-view (Work, Resources, Records, Access & capabilities,
 * Charter, Phases) is a child address under it, so a deep link, a reload and
 * Back/Forward all land on the same Project. This page reads the Project with
 * the same `GET /projects/:id` the old window re-read with, through the shared
 * object page loader (design SK-S1), and draws nothing of a Project the caller
 * cannot read.
 */
export function ProjectDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const location = useLocation();
  const section = projectSectionFromPath(location.pathname) ?? 'overview';
  // A Phase's own page (E797) owns the focus and the document title while it is open.
  const childPage = phaseIdFromPath(location.pathname) !== null;
  const { state, reload, markUnavailable } = useObjectPageLoader<Project>(
    `${API_BASE_URL}/projects/${encodeURIComponent(id)}`,
    { noun: 'Project', parse: parseProject },
  );

  if (state.kind === 'loading') return loadingProject;

  if (state.kind === 'not-found' || state.kind === 'error') {
    return (
      <ObjectPageState
        kind={state.kind}
        noun="Project"
        classPrefix="project-detail"
        message={state.kind === 'error' ? state.message : undefined}
        onRetry={() => { void reload(); }}
        backTo="/projects"
        backLabel="Back to Projects"
      />
    );
  }

  return (
    <Suspense fallback={loadingProject}>
      <ProjectDetailView key={state.value.id} project={state.value} section={section} childPage={childPage} onUnavailable={markUnavailable}>
        {/* The routed sub-views read the Project the page already read. */}
        <Suspense fallback={<div className="page-loading" role="status"><span>Loading...</span></div>}>
          <Outlet context={state.value} />
        </Suspense>
      </ProjectDetailView>
    </Suspense>
  );
}

/** The routed sub-views drawn inside the page; the others are drawn by ProjectDetailView. */
const ROUTED_SECTION_PAGES: Partial<Record<ProjectSectionKey, ReactElement>> = {
  charter: <CharterPage />,
  phases: <PhasesPage />,
};

/**
 * The Project page's routes, generated from PROJECT_SECTIONS: the page at
 * `/projects/:id`, one child per sub-view, and each Phase's own page under the
 * Phases sub-view (E797). An address under a Project that names no sub-view
 * matches nothing here and falls to the app's not-found route.
 */
export function projectDetailRoute(): ReactElement {
  return (
    <Route path="/projects/:id" element={<ProjectDetailPage />}>
      {PROJECT_SECTIONS.map(section => section.path === ''
        ? <Route key={section.key} index element={null} />
        : <Route key={section.key} path={section.path} element={ROUTED_SECTION_PAGES[section.key] ?? null} />)}
      {PROJECT_SECTIONS.filter(section => section.key === PHASE_PAGE_SECTION).map(section => (
        <Route key={`${section.key}-page`} path={`${section.path}/${PHASE_PAGE_CHILD_PATH}`} element={<PhaseDetailPage />} />
      ))}
    </Route>
  );
}

export default ProjectDetailPage;
