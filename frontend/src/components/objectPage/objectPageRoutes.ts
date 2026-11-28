/**
 * THE OBJECT PAGES' SHARED ADDRESS RULES (design SK-S1, section 5.1).
 *
 * An object page lives at `/<prefix>/<id>`, and each of its sections is a
 * child address under that link (`/projects/<id>/charter`,
 * `/skills/<id>/versions/3`). Every section of one object shares one route
 * transition key, so moving between them keeps the page and the data it
 * loaded mounted instead of reloading it.
 *
 * Each object keeps its own route table (`utils/projectRoutes.ts` for the
 * Project page); this file holds only what the pages share.
 */

/** The objects drawn on the shared page shell (owner ruling E988, Q-B A). */
export const OBJECT_PAGE_PREFIXES = ['projects', 'skills'] as const;

export type ObjectPagePrefix = typeof OBJECT_PAGE_PREFIXES[number];

const OBJECT_PAGE_ADDRESS = new RegExp(`^/(${OBJECT_PAGE_PREFIXES.join('|')})/([^/]+)(?:/|$)`, 'i');

/**
 * The key the route transition remounts on: every section of one object page
 * shares it; any other pathname (a list, a create page such as `/skills/new`,
 * another page) is its own key.
 */
const BLUEPRINT_BUILDER_ADDRESS = /^\/blueprints\/([^/]+)\/versions\/([^/]+)\/build(?:\/|$)/i;

export function routeTransitionKey(pathname: string): string {
  const match = OBJECT_PAGE_ADDRESS.exec(pathname);
  if (match) return `/${match[1].toLowerCase()}/${match[2]}`;
  const builderMatch = BLUEPRINT_BUILDER_ADDRESS.exec(pathname);
  if (builderMatch) return `/blueprints/${builderMatch[1]}/versions/${builderMatch[2]}/build`;
  return pathname;
}

/**
 * The answers an object page and its re-reads show as "not found". The API
 * conceals an object the caller may not read as a 404; a refusal (403) or an
 * id the API cannot parse (400) gets the same page, so the dashboard never
 * tells a reader more about an object than the API does.
 */
export const OBJECT_PAGE_CONCEALED_STATUSES: readonly number[] = [400, 403, 404];
