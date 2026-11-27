/**
 * THE SKILL PAGE'S ADDRESSES (design SK-S2, section 3.1): the only place a
 * Skill address is spelled.
 *
 * A Skill opens as a full page at `/skills/<id>` (its Overview); its sections
 * live under that link (`/versions`, `/access`), each Version has its own page
 * at `/skills/<id>/versions/<n>` (addressed by number, owner ruling E988 Q-D A),
 * and the New-draft editor is `/skills/<id>/draft`. Creating a Skill is
 * `/skills/new`, which App.tsx registers before the id matcher.
 *
 * Every builder encodes the id it is given. Every read checks the address
 * first: an id that is not a full UUID, or a Version that is not a positive
 * integer, is shown as not found and never reaches an API path (rules 3-4).
 */

import { OBJECT_PAGE_CONCEALED_STATUSES } from '../components/objectPage/objectPageRoutes';
import { isFullUuid } from './uuid';

export type SkillSectionKey = 'overview' | 'versions' | 'access';

export interface SkillSection {
  key: SkillSectionKey;
  /** The child path under `/skills/<id>`; '' is the index (Overview). */
  path: string;
  label: string;
}

export const SKILL_SECTIONS: readonly SkillSection[] = [
  { key: 'overview', path: '', label: 'Overview' },
  { key: 'versions', path: 'versions', label: 'Versions' },
  { key: 'access', path: 'access', label: 'Access & sharing' },
];

/** The section whose child pages (each Version, the draft editor) keep its navigation entry current. */
export const SKILL_CHILD_PAGE_SECTION: SkillSectionKey = 'versions';

/** The create page; registered before `/skills/:id`. */
export const SKILL_NEW_PATH = '/skills/new';

/** The Skill list. */
export const SKILLS_PATH = '/skills';

/** The address of a Skill's page, or of one of its sections. */
export function skillPath(skillId: string, section: SkillSectionKey = 'overview'): string {
  const entry = SKILL_SECTIONS.find(item => item.key === section);
  const base = `${SKILLS_PATH}/${encodeURIComponent(skillId)}`;
  return entry && entry.path ? `${base}/${entry.path}` : base;
}

/** The address of one Version's page, by its number. */
export function skillVersionPath(skillId: string, versionNumber: number): string {
  return `${skillPath(skillId, 'versions')}/${encodeURIComponent(String(versionNumber))}`;
}

/** The address of the New-draft editor. */
export function skillDraftPath(skillId: string): string {
  return `${skillPath(skillId)}/draft`;
}

/** True only for a full-UUID Skill id (rule 3); a decoded `%2F` arrives as `/` and fails. */
export function isSkillId(value: unknown): value is string {
  return isFullUuid(value);
}

/** skill_versions.version is a PostgreSQL integer (backend routes/skills.ts). */
export const SKILL_VERSION_NUMBER_MAX = 2147483647;

/**
 * A Version number from an address segment, or null (rule 4): `^[1-9][0-9]{0,9}$`
 * up to the column's limit. `0`, `-1`, `1.5`, `01`, `abc` and an empty segment
 * are null, and the page makes no Version request for them.
 */
export function parseVersionNumber(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,9}$/.test(value)) return null;
  const parsed = Number(value);
  return parsed <= SKILL_VERSION_NUMBER_MAX ? parsed : null;
}

/** What a Skill page address names. */
export type SkillPageRoute =
  | { page: 'section'; section: SkillSectionKey }
  | { page: 'version'; section: 'versions'; versionText: string }
  | { page: 'draft'; section: 'versions' };

/**
 * What a router pathname (basename already removed) names under `/skills/<id>`,
 * or null when it is not a Skill page address. The Version segment is returned
 * decoded, the way the router's params decode it, and is checked by the page.
 */
export function skillRouteFromPath(pathname: string): SkillPageRoute | null {
  const match = /^\/skills\/[^/]+(?:\/(.*?))?\/?$/i.exec(pathname);
  if (!match) return null;
  const rest = match[1] ?? '';
  if (rest === '') return { page: 'section', section: 'overview' };
  const parts = rest.split('/');
  const head = parts[0].toLowerCase();
  if (parts.length === 1) {
    if (head === 'draft') return { page: 'draft', section: 'versions' };
    const entry = SKILL_SECTIONS.find(item => item.path === head);
    return entry ? { page: 'section', section: entry.key } : null;
  }
  if (parts.length === 2 && head === 'versions') {
    let versionText = parts[1];
    try { versionText = decodeURIComponent(versionText); } catch { /* the raw text fails the number check */ }
    return { page: 'version', section: 'versions', versionText };
  }
  return null;
}

/**
 * The answers the Skill page and its re-reads show as "Skill not found": the
 * object page shell's set (400, 403, 404), so the dashboard never tells a
 * reader more about a Skill than the API does (section 6.3).
 */
export const SKILL_CONCEALED_STATUSES: readonly number[] = OBJECT_PAGE_CONCEALED_STATUSES;
