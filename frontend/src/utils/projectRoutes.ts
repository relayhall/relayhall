/**
 * THE PROJECT DETAIL PAGE'S ADDRESSES: ONE TABLE FOR THE ROUTES, THE IN-PAGE
 * NAVIGATION AND EVERY LINK THAT OPENS A PROJECT.
 *
 * A Project opens as a full page at `/projects/<id>` (its Overview), and each
 * sub-view lives under that link: `/projects/<id>/work`, `/resources`,
 * `/records`, `/access`, `/charter` and `/phases`. Back and Forward move
 * between the sub-views of the same Project, and a deep link survives a
 * reload because the address alone names the Project and the sub-view.
 *
 * Each Phase has its own page under the Phases sub-view (E797):
 * `/projects/<id>/phases/<phaseId>`, drawn inside the same Project page, so
 * Back from a Phase returns to the Project's Phases list.
 *
 * `App.tsx` generates the nested routes from `PROJECT_SECTIONS`, the page's
 * section navigation draws the same list, and `projectPath` (with `phasePath`
 * for a Phase's page) is the only way a link elsewhere spells a Project's address.
 */

import { OBJECT_PAGE_CONCEALED_STATUSES } from '../components/objectPage/objectPageRoutes';

export type ProjectSectionKey =
  | 'overview'
  | 'work'
  | 'resources'
  | 'records'
  | 'access'
  | 'capabilities'
  | 'charter'
  | 'phases';

export interface ProjectSection {
  key: ProjectSectionKey;
  /** The child path under `/projects/<id>`; '' is the index (Overview). */
  path: string;
  label: string;
}

export const PROJECT_SECTIONS: readonly ProjectSection[] = [
  { key: 'overview', path: '', label: 'Overview' },
  { key: 'work', path: 'work', label: 'Work' },
  { key: 'resources', path: 'resources', label: 'Resources' },
  { key: 'records', path: 'records', label: 'Records' },
  { key: 'access', path: 'access', label: 'Access & sharing' },
  { key: 'capabilities', path: 'capabilities', label: 'Capabilities' },
  { key: 'charter', path: 'charter', label: 'Charter' },
  { key: 'phases', path: 'phases', label: 'Phases' },
];

/** The address of a Project's page, or of one of its sub-views. */
export function projectPath(projectId: string, section: ProjectSectionKey = 'overview'): string {
  const entry = PROJECT_SECTIONS.find(item => item.key === section);
  const base = `/projects/${encodeURIComponent(projectId)}`;
  return entry && entry.path ? `${base}/${entry.path}` : base;
}

/** The child route (under the Phases sub-view) of one Phase's page. */
export const PHASE_PAGE_CHILD_PATH = ':phaseId';

/** The section whose child pages are each Phase's page; its nav link stays current on them. */
export const PHASE_PAGE_SECTION: ProjectSectionKey = 'phases';

/** The address of one Phase's page inside its Project's page (E797). */
export function phasePath(projectId: string, phaseId: string): string {
  return `${projectPath(projectId, PHASE_PAGE_SECTION)}/${encodeURIComponent(phaseId)}`;
}

/**
 * The Phase id a router pathname names when it is a Phase's page address, or
 * null otherwise (decoded, the way the router's params decode it).
 */
export function phaseIdFromPath(pathname: string): string | null {
  const section = PROJECT_SECTIONS.find(item => item.key === PHASE_PAGE_SECTION)!;
  const match = new RegExp(`^/projects/[^/]+/${section.path}/([^/]+)/?$`, 'i').exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Which sub-view a router pathname (basename already removed) names, or null
 * when it is not a Project page address. A Phase's page belongs to the Phases
 * sub-view.
 */
export function projectSectionFromPath(pathname: string): ProjectSectionKey | null {
  if (phaseIdFromPath(pathname) !== null) return PHASE_PAGE_SECTION;
  const match = /^\/projects\/[^/]+(?:\/([^/]*))?\/?$/i.exec(pathname);
  if (!match) return null;
  const child = (match[1] ?? '').toLowerCase();
  return PROJECT_SECTIONS.find(item => item.path === child)?.key ?? null;
}

/**
 * The key the route transition remounts on: every sub-view of one Project
 * shares it, so moving between them keeps the page and the data it loaded
 * mounted instead of reloading it; any other pathname is its own key. The one
 * function serves every object page (components/objectPage/objectPageRoutes).
 */
export { routeTransitionKey } from '../components/objectPage/objectPageRoutes';

/**
 * The answers the Project page and its re-reads show as "not found". The API
 * conceals a Project the caller may not read as a 404; a refusal (403) or an id
 * the API cannot parse (400) gets the same page, so the dashboard never tells a
 * reader more about a Project than the API does. The set is the object page
 * shell's (components/objectPage/objectPageRoutes).
 */
export const CONCEALED_STATUSES: readonly number[] = OBJECT_PAGE_CONCEALED_STATUSES;
