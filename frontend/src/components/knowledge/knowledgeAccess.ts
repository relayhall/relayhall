/**
 * THE ACCESS TAB'S READ MODEL (card 1fd5de08, F14 line 3, slice F14-3b; design
 * ratified as E497, section 3.2, choice C4).
 *
 * One read from the core, `GET /knowledge-source-access/:id`, whose VIEWER the
 * core decides: `administrator` (root or an administrator session: every row),
 * `owner` (a session on the change-request owner tier: its own Projects with
 * limited fields), or `none` (empty rows). The page never decides authority:
 * it only chooses whether to SHOW the tab, and a tab shown by mistake can read
 * nothing the core refuses.
 *
 * WHO SEES THE TAB (section 3.2: "an ordinary user does not see the tab"):
 * an administrator session, told by the same display predicate the Access
 * manager uses (`mayChangeRoles`); otherwise a session whose scopes carry
 * `projects:write` (the owner tier's scope half) asks the core once, for its
 * first external source, and sees the tab when the core answers `owner`.
 * Nobody else is asked anything.
 */
import { authenticatedFetch } from '../../utils/auth';
import { mayChangeRoles } from '../../utils/administratorSession';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type AccessViewer = 'administrator' | 'owner' | 'none';

export type NotDeliveredReason =
  | 'no-live-export' | 'project-not-exported' | 'project-inactive'
  | 'subject-not-exported' | 'subject-not-human' | 'subject-inactive' | 'group-not-relevant';

export interface AccessGrant {
  subject: { type: 'account' | 'group'; id?: string; label: string | null };
  operation: 'read' | 'write';
  /** An administrator sees who; an owner sees only whether a person or the system added the row. */
  addedBy: { kind: 'system' } | { kind: 'person'; label: string | null } | 'system' | 'person';
  addedAt?: string;
  expiresAt: string | null;
  approval?: { id: string; export: 'applied' | 'stalled' | 'waiting'; generation: number | null } | null;
  approvalId?: string | null;
  delivered?: boolean;
  notDeliveredReason?: NotDeliveredReason | null;
}

export interface AccessProject { id: string; name: string; active: boolean; exported: boolean; grants: AccessGrant[] }

export interface AccessExport {
  live: boolean;
  recordedAt: string | null;
  stale: boolean;
  staleAfterSeconds: number;
  projectSelection: 'explicit' | 'all-projects' | null;
  accountSelection?: { mode: 'explicit' | 'all-human'; count: number | null } | null;
}

export interface AccessWriter { accountId: string; label: string }

export interface SourceAccess {
  viewer: AccessViewer;
  export: AccessExport | null;
  projects: AccessProject[];
  truncated: boolean;
  writers: AccessWriter[];
  /** Administrators only: a count, never names (carried over; not editable). */
  personalConsents: number | null;
}

export type AccessResult = { ok: true; access: SourceAccess } | { ok: false; reason: 'not-found' | 'failed' };

async function readJson(response: Response): Promise<any> {
  try { return await response.json(); } catch { return null; }
}

/** One source's Access read. A 404 is "not available to you"; anything else that is not 200 is a failed read. */
export async function loadSourceAccess(id: string): Promise<AccessResult> {
  let response: Response;
  try { response = await authenticatedFetch(`${API}/knowledge-source-access/${encodeURIComponent(id)}`); } catch { return { ok: false, reason: 'failed' }; }
  if (response.status === 404) return { ok: false, reason: 'not-found' };
  if (!response.ok) return { ok: false, reason: 'failed' };
  const body = await readJson(response);
  if (!body || typeof body !== 'object' || !Array.isArray(body.projects)) return { ok: false, reason: 'failed' };
  const viewer: AccessViewer = body.viewer === 'administrator' || body.viewer === 'owner' ? body.viewer : 'none';
  return {
    ok: true,
    access: {
      viewer,
      export: body.export && typeof body.export === 'object' ? body.export as AccessExport : null,
      projects: body.projects as AccessProject[],
      truncated: body.truncated === true,
      writers: Array.isArray(body.sharedWriters?.writers)
        ? body.sharedWriters.writers.map((w: any) => ({ accountId: String(w?.accountId ?? ''), label: String(w?.label ?? '') })) : [],
      personalConsents: typeof body.personalConsents?.count === 'number' ? body.personalConsents.count : null,
    },
  };
}

/** The sources the Access tab addresses: never the board's own source (it has no compartment grants). */
export function externalSources<T extends { id: string; inProcess?: boolean; slug?: string }>(sources: readonly T[]): T[] {
  return sources.filter((source) => source.inProcess !== true && source.slug !== 'board');
}

/**
 * Whether to show the Access tab, and to whom. An administrator is told by the
 * display predicate alone; a session that cannot hold the owner tier's scope is
 * never asked; anyone else is shown the tab only when the core answers `owner`
 * for its first external source.
 */
export async function accessTabViewer(input: {
  role: string | null | undefined;
  scopes: string[] | null | undefined;
  sources: ReadonlyArray<{ id: string; inProcess?: boolean; slug?: string }>;
}): Promise<'administrator' | 'owner' | null> {
  if (mayChangeRoles(input.role, input.scopes)) return 'administrator';
  if (!Array.isArray(input.scopes) || !input.scopes.includes('projects:write')) return null;
  const first = externalSources(input.sources)[0];
  if (!first) return null;
  const result = await loadSourceAccess(first.id);
  return result.ok && result.access.viewer === 'owner' ? 'owner' : null;
}

export const NOT_DELIVERED_TEXT: Record<NotDeliveredReason, string> = {
  'no-live-export': 'no live export reaches this source',
  'project-not-exported': 'the Project is not exported',
  'project-inactive': 'the Project is not active',
  'subject-not-exported': 'the Account is not exported',
  'subject-not-human': "the Account is not a person's",
  'subject-inactive': 'the Account is not active',
  'group-not-relevant': 'the source does not use this Group',
};

export const APPROVAL_EXPORT_TEXT: Record<'applied' | 'stalled' | 'waiting', string> = {
  applied: 'reached the source',
  stalled: 'stalled before it reached the source',
  waiting: 'waiting for the next snapshot',
};

/** "Added by" in words: an owner is told only whether a person or the system added the row. */
export function addedByText(addedBy: AccessGrant['addedBy']): string {
  if (addedBy === 'system' || (typeof addedBy === 'object' && addedBy.kind === 'system')) return 'the system (carried over)';
  if (addedBy === 'person') return 'a person';
  return addedBy.label ?? 'a person who no longer has an Account';
}
