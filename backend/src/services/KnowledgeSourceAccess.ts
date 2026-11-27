/**
 * KnowledgeSourceAccess.ts — the read behind the Knowledge page's ACCESS tab
 * (F14 Knowledge pages, design ratified as E497, slice F14-3b; design sections
 * 3.0 and 3.2, choice C4: a NEW READ AUTHORITY).
 *
 * `GET /knowledge-source-access/:id` answers, per knowledge source, who may
 * read or write its Project compartments and its shared area, read-only, with
 * the existing paths to change them (a `knowledge.compartment` change request,
 * the shared-writer step-up act). This module builds the answer; the route
 * (routes/knowledgeSourcePages.ts) decides the VIEWER and never lets a request
 * parameter choose it.
 *
 * THREE VIEWERS, and exactly what each receives (section 3.2 [C4]):
 *
 *   administrator  root or an administrator LOGIN SESSION. Every Project the
 *                  live export selection carries (in `all-projects` mode every
 *                  Project) plus every Project that holds a grant row, each
 *                  with its unexpired `knowledge_compartment_grants` rows:
 *                  subject (Account or Group, id and label), operation, who
 *                  added it (`system` or the person, by label), when, expiry,
 *                  the approval that granted it and whether that change reached
 *                  a generation or stalled, and DELIVERED yes / no with the
 *                  reason, computed by the filter the lifecycle exporter
 *                  applies (`createLifecyclePayload`), so the page never claims
 *                  access the source does not enforce. Also the account
 *                  selection (mode and count), the personal-consent COUNT and
 *                  the shared-writer list in its administration view.
 *   owner          a login session on the change-request OWNER tier, EXACTLY
 *                  (`ChangeRequestService.ownedProjectIds`): only the Projects
 *                  it owns, each marked exported or not exported; their grant
 *                  rows with the subject's LABEL, the operation, the expiry, the
 *                  approval id and "added by" as `system` or `person` without
 *                  naming the person; the shared-writer list in its existing
 *                  non-administration view (`accountId`, `label`). NEVER the
 *                  personal-consent count, the account selection, a subject id,
 *                  a "delivered" reason (it would tell the account selection)
 *                  or the approval's export state.
 *   none           any other login session: 200 with EMPTY rows, never a 403,
 *                  so the route is not an oracle over the source registry.
 *
 * THE EXPORT SELECTION lives in process memory (`lifecycleSelectionFor`): the
 * answer says "as of the last signed snapshot" with its `recordedAt`, `stale`
 * when that is older than ACCESS_STALE_AFTER_SECONDS, and `live: false` (no
 * live export) after a restart before the first generation and for every
 * source this core does not export.
 *
 * Every field below is chosen by name; no stored row is spread into the answer.
 * Nothing here writes.
 */
import { pool } from '../db/connection';
import {
  lifecycleSelectionFor, readLifecycleProjectDerivedAccess, readLifecycleProjectGroupStewards,
  type LifecycleSelection,
} from './KnowledgeLifecycleExporter';
import { knowledgeSharedWriterService, SHARED_WRITER_SCOPE } from './KnowledgeSharedWriterService';
import { ROLE_ACT_ISSUER_ROLES } from '../utils/administratorSession';

export const ACCESS_SCHEMA = 'rh.knowledge-source.access/1';
/** The export selection is shown as stale once its snapshot is older than this (section 3.2). */
export const ACCESS_STALE_AFTER_SECONDS = 60;
/** The Projects one answer lists before it says it was cut short. */
export const ACCESS_PROJECT_CAP = 1000;
/** The grant rows one answer reads before it says it was cut short. */
export const ACCESS_GRANT_CAP = 5000;

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** The source as the Access read addresses it: a knowledge-configured, unretired Service. */
export interface AccessSource { id: string; slug: string; name: string; relevantGroups: string[] }

export type AccessViewer =
  | { kind: 'administrator' }
  | { kind: 'owner'; projectIds: string[] }
  | { kind: 'none' };

/** Why a grant row is not delivered to the source, in the exporter's own terms. */
export type NotDeliveredReason =
  | 'no-live-export' | 'project-not-exported' | 'project-inactive'
  | 'subject-not-exported' | 'subject-not-human' | 'subject-inactive' | 'group-not-relevant';

export interface AdministratorGrant {
  subject: { type: 'account' | 'group'; id: string; label: string | null };
  operation: 'read' | 'write';
  addedBy: { kind: 'system' } | { kind: 'person'; id: string; label: string | null };
  addedAt: string;
  expiresAt: string | null;
  approval: { id: string; export: 'applied' | 'stalled' | 'waiting'; generation: number | null } | null;
  delivered: boolean;
  notDeliveredReason: NotDeliveredReason | null;
}

export interface OwnerGrant {
  subject: { type: 'account' | 'group'; label: string | null };
  operation: 'read' | 'write';
  addedBy: 'system' | 'person';
  expiresAt: string | null;
  approvalId: string | null;
}

export interface AccessProject<G> { id: string; name: string; active: boolean; exported: boolean; grants: G[] }

interface ExportView {
  live: boolean;
  recordedAt: string | null;
  stale: boolean;
  staleAfterSeconds: number;
  projectSelection: 'explicit' | 'all-projects' | null;
}

const iso = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null);
const lower = (value: unknown): string => String(value).toLowerCase();
const labelOf = (displayName: unknown, handle: unknown): string | null => {
  const display = typeof displayName === 'string' ? displayName.trim() : '';
  if (display) return display;
  return typeof handle === 'string' && handle ? handle : null;
};

/**
 * The source the Access read addresses, or null. The filing door's own
 * definition (ChangeRequestService.knowledgeSource): a Service with a query
 * endpoint that is not retired. The board source has no endpoint and so is
 * never addressable here (section 3.0: it has no compartment grants).
 */
export async function accessSourceRow(id: string, queryable: Queryable = pool): Promise<AccessSource | null> {
  const found = await queryable.query(
    `SELECT id, slug, name, knowledge_relevant_groups FROM services
      WHERE id = $1 AND knowledge_query_endpoint IS NOT NULL AND retired_at IS NULL`, [id]);
  const row = found.rows[0];
  if (!row) return null;
  return {
    id: String(row.id), slug: String(row.slug), name: String(row.name ?? row.slug),
    relevantGroups: (row.knowledge_relevant_groups ?? []).map(lower),
  };
}

function exportView(selection: LifecycleSelection | null, now: Date): ExportView {
  if (!selection) return { live: false, recordedAt: null, stale: false, staleAfterSeconds: ACCESS_STALE_AFTER_SECONDS, projectSelection: null };
  const age = (now.getTime() - new Date(selection.recordedAt).getTime()) / 1000;
  return {
    live: true, recordedAt: selection.recordedAt, stale: age > ACCESS_STALE_AFTER_SECONDS,
    staleAfterSeconds: ACCESS_STALE_AFTER_SECONDS, projectSelection: selection.projectSelection,
  };
}

/** Whether the live selection carries this Project (the exporter's own projects filter). */
export function projectExported(selection: LifecycleSelection | null, projectId: string): boolean {
  if (!selection) return false;
  return selection.projectSelection === 'all-projects' || selection.projectIds.has(lower(projectId));
}

/**
 * DELIVERED, by the exporter's filter (`createLifecyclePayload`): the Project is
 * exported and active, and the subject is an exported, active, human Account
 * or a Group the source declares relevant (and that exists). The first failing
 * condition is the reason.
 */
export function deliveryOf(input: {
  selection: LifecycleSelection | null;
  project: { id: string; status: string };
  subject: { type: 'user' | 'group'; id: string };
  operation?: 'read' | 'write';
  account: { kind: string; status: string } | null;
  groupExists: boolean;
  relevantGroups: ReadonlySet<string>;
}): { delivered: boolean; reason: NotDeliveredReason | null } {
  const { selection, project, subject } = input;
  if (!selection) return { delivered: false, reason: 'no-live-export' };
  if (!projectExported(selection, project.id)) return { delivered: false, reason: 'project-not-exported' };
  if (project.status !== 'active' && input.operation === 'write') return { delivered: false, reason: 'project-inactive' };
  if (subject.type === 'user') {
    if (!input.account) return { delivered: false, reason: 'subject-not-exported' };
    if (selection.accountSelection !== 'all-human' && !selection.accountIds.has(lower(subject.id))) {
      return { delivered: false, reason: 'subject-not-exported' };
    }
    if (input.account.kind !== 'human') return { delivered: false, reason: 'subject-not-human' };
    if (input.account.status !== 'active') return { delivered: false, reason: 'subject-inactive' };
    return { delivered: true, reason: null };
  }
  if (!input.groupExists || !input.relevantGroups.has(lower(subject.id))) return { delivered: false, reason: 'group-not-relevant' };
  return { delivered: true, reason: null };
}

/** The unexpired grant rows of one source, optionally only those of some Projects. */
export async function readAccessGrants(queryable: Queryable, sourceId: string, projectIds: string[] | null): Promise<any[]> {
  const params: unknown[] = [sourceId, ACCESS_GRANT_CAP + 1];
  const narrowed = projectIds !== null ? (params.push(projectIds), ' AND project_id::text = ANY($3::text[])') : '';
  const rows = await queryable.query(
    `SELECT project_id, subject_type, subject_id, operation, approval_id, added_by, added_at, expires_at
       FROM knowledge_compartment_grants
      WHERE source_id = $1 AND (expires_at IS NULL OR expires_at > now())${narrowed}
      ORDER BY project_id, subject_type, subject_id, operation LIMIT $2`, params);
  return rows.rows;
}

async function readProjects(queryable: Queryable, ids: string[] | 'all'): Promise<any[]> {
  if (ids !== 'all' && ids.length === 0) return [];
  const rows = ids === 'all'
    ? await queryable.query('SELECT id, name, status, owner_principal_id FROM projects ORDER BY name, id LIMIT $1', [ACCESS_PROJECT_CAP + 1])
    : await queryable.query('SELECT id, name, status, owner_principal_id FROM projects WHERE id::text = ANY($1::text[]) ORDER BY name, id LIMIT $2',
      [ids, ACCESS_PROJECT_CAP + 1]);
  return rows.rows;
}

async function readAccounts(queryable: Queryable, ids: string[]): Promise<Map<string, any>> {
  if (ids.length === 0) return new Map();
  const rows = await queryable.query(
    'SELECT id, handle, display_name, kind, status, role, parent_principal_id FROM principals WHERE id::text = ANY($1::text[])', [ids]);
  return new Map(rows.rows.map((row) => [lower(row.id), row]));
}

async function readActiveAdministrators(queryable: Queryable): Promise<any[]> {
  const rows = await queryable.query(
    `SELECT id, handle, display_name, kind, status, role, parent_principal_id
       FROM principals
      WHERE kind = 'human' AND role = ANY($1::text[]) AND status = 'active' AND parent_principal_id IS NULL
      ORDER BY id`,
    [ROLE_ACT_ISSUER_ROLES],
  );
  return rows.rows.filter(
    (a) => a.kind === 'human' && a.status === 'active' && !a.parent_principal_id && typeof a.role === 'string' && ROLE_ACT_ISSUER_ROLES.includes(a.role),
  );
}

async function readGroups(queryable: Queryable, ids: string[]): Promise<Map<string, any>> {
  if (ids.length === 0) return new Map();
  const rows = await queryable.query('SELECT id, name FROM groups WHERE id::text = ANY($1::text[])', [ids]);
  return new Map(rows.rows.map((row) => [lower(row.id), row]));
}

async function readApprovals(queryable: Queryable, ids: string[]): Promise<Map<string, any>> {
  if (ids.length === 0) return new Map();
  const rows = await queryable.query('SELECT id, applied_effect FROM approvals WHERE id::text = ANY($1::text[])', [ids]);
  return new Map(rows.rows.map((row) => [lower(row.id), row]));
}

function approvalExport(row: any): { export: 'applied' | 'stalled' | 'waiting'; generation: number | null } {
  const effect = row?.applied_effect ?? {};
  if (effect && effect.generation !== undefined && effect.generation !== null) {
    return { export: 'applied', generation: Number(effect.generation) };
  }
  if (effect && effect.export === 'stalled') return { export: 'stalled', generation: null };
  return { export: 'waiting', generation: null };
}

const unique = (values: string[]): string[] => [...new Set(values.map(lower))];

function subjectLabel(row: any, accounts: Map<string, any>, groups: Map<string, any>): string | null {
  if (row.subject_type === 'group') {
    const group = groups.get(lower(row.subject_id));
    return group ? String(group.name) : null;
  }
  const account = accounts.get(lower(row.subject_id));
  return account ? labelOf(account.display_name, account.handle) : null;
}

function implicitProjectUserGrants(
  project: any,
  admins: any[],
  accounts: Map<string, any>,
  stewardsByGroup: Map<string, string[]>,
): Array<{ account: any; operation: 'read' | 'write' }> {
  const isActiveProject = project.status === 'active';
  const ops: Array<'read' | 'write'> = isActiveProject ? ['read', 'write'] : ['read'];
  const out: Array<{ account: any; operation: 'read' | 'write' }> = [];
  const addAccountOps = (account: any | undefined | null) => {
    if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id) return;
    for (const operation of ops) {
      out.push({ account, operation });
    }
  };
  for (const admin of admins) {
    addAccountOps(accounts.get(lower(admin.id)) ?? admin);
  }
  const rawOwner = project.owner_principal_id;
  const ownerId = typeof rawOwner === 'string' && rawOwner.length > 0 ? lower(rawOwner) : null;
  if (ownerId) {
    addAccountOps(accounts.get(ownerId));
    for (const stewardId of stewardsByGroup.get(ownerId) ?? []) {
      addAccountOps(accounts.get(lower(stewardId)));
    }
  }
  return out;
}

async function resolveProjectImplicitContext(queryable: Queryable, projects: any[]): Promise<{
  admins: any[];
  projectOwnerIds: string[];
  stewardAccountIds: string[];
  stewardsByGroup: Map<string, string[]>;
}> {
  if (projects.length === 0) {
    return { admins: [], projectOwnerIds: [], stewardAccountIds: [], stewardsByGroup: new Map() };
  }
  const projectOwnerIds = unique(
    projects
      .map((p) => (typeof p.owner_principal_id === 'string' && p.owner_principal_id ? String(p.owner_principal_id) : ''))
      .filter(Boolean),
  );
  const groupStewardRows = await readLifecycleProjectGroupStewards(queryable, projectOwnerIds);
  const stewardsByGroup = new Map<string, string[]>();
  for (const sRow of groupStewardRows) {
    const gid = lower(sRow.group_id);
    const aid = lower(sRow.account_id);
    const list = stewardsByGroup.get(gid) ?? [];
    if (!list.includes(aid)) list.push(aid);
    stewardsByGroup.set(gid, list);
  }
  const stewardAccountIds = unique(projectOwnerIds.flatMap((gid) => stewardsByGroup.get(lower(gid)) ?? []));
  const admins = await readActiveAdministrators(queryable);
  return { admins, projectOwnerIds, stewardAccountIds, stewardsByGroup };
}

/** The answer of `GET /knowledge-source-access/:id` for a viewer the route has decided. */
export async function readSourceAccess(source: AccessSource, viewer: AccessViewer, viewerAccountId: string,
  now: Date = new Date(), queryable: Queryable = pool): Promise<Record<string, unknown>> {
  const base = { schemaVersion: ACCESS_SCHEMA, sourceId: source.id, viewer: viewer.kind };
  if (viewer.kind === 'none') {
    return { ...base, export: null, projects: [], truncated: false, sharedWriters: { scope: SHARED_WRITER_SCOPE, writers: [] } };
  }
  const selection = lifecycleSelectionFor(source.id);
  const listed = await knowledgeSharedWriterService.list({ id: source.id, slug: source.slug, name: source.name }, viewerAccountId, queryable);

  if (viewer.kind === 'owner') {
    const owned = unique(viewer.projectIds);
    const projects = await readProjects(queryable, owned);
    const grants = owned.length ? await readAccessGrants(queryable, source.id, owned) : [];
    const { admins, projectOwnerIds, stewardAccountIds, stewardsByGroup } = await resolveProjectImplicitContext(queryable, projects);
    const derivedProjectGrants = await readLifecycleProjectDerivedAccess(queryable, projects.map((p) => String(p.id)));
    const accounts = await readAccounts(queryable, unique([
      ...grants.filter((g) => g.subject_type === 'user').map((g) => String(g.subject_id)),
      ...projectOwnerIds,
      ...stewardAccountIds,
      ...derivedProjectGrants.map((d) => d.subject_id),
    ]));
    for (const admin of admins) {
      if (!accounts.has(lower(admin.id))) accounts.set(lower(admin.id), admin);
    }
    const groups = await readGroups(queryable, unique(grants.filter((g) => g.subject_type === 'group').map((g) => String(g.subject_id))));
    const truncated = projects.length > ACCESS_PROJECT_CAP || grants.length > ACCESS_GRANT_CAP;
    const rows: Array<AccessProject<OwnerGrant>> = projects.slice(0, ACCESS_PROJECT_CAP).map((project) => {
      const explicitRows = grants.slice(0, ACCESS_GRANT_CAP).filter((g) => lower(g.project_id) === lower(project.id));
      const seen = new Set<string>();
      const projectGrants: OwnerGrant[] = explicitRows.map((g) => {
        const subjectType = g.subject_type === 'group' ? 'group' : 'user';
        const operation: 'read' | 'write' = g.operation === 'write' ? 'write' : 'read';
        seen.add(`${subjectType}:${lower(g.subject_id)}:${operation}`);
        return {
          subject: { type: subjectType === 'group' ? 'group' : 'account', label: subjectLabel(g, accounts, groups) },
          operation,
          addedBy: g.added_by === 'system' ? 'system' : 'person',
          expiresAt: iso(g.expires_at),
          approvalId: g.approval_id ? String(g.approval_id) : null,
        };
      });
      for (const implicit of implicitProjectUserGrants(project, admins, accounts, stewardsByGroup)) {
        const key = `user:${lower(implicit.account.id)}:${implicit.operation}`;
        if (seen.has(key)) continue;
        seen.add(key);
        projectGrants.push({
          subject: { type: 'account', label: labelOf(implicit.account.display_name, implicit.account.handle) },
          operation: implicit.operation,
          addedBy: 'system',
          expiresAt: null,
          approvalId: null,
        });
      }
      for (const derived of derivedProjectGrants.filter((d) => lower(d.project_id) === lower(project.id))) {
        const account = accounts.get(lower(derived.subject_id));
        if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id) continue;
        const key = `user:${lower(derived.subject_id)}:${derived.operation}`;
        if (seen.has(key)) continue;
        seen.add(key);
        projectGrants.push({
          subject: { type: 'account', label: labelOf(account.display_name, account.handle) },
          operation: derived.operation,
          addedBy: 'system',
          expiresAt: null,
          approvalId: null,
        });
      }
      return {
        id: String(project.id), name: String(project.name), active: project.status === 'active',
        exported: projectExported(selection, String(project.id)),
        grants: projectGrants,
      };
    });
    const view = exportView(selection, now);
    return {
      ...base,
      export: { live: view.live, recordedAt: view.recordedAt, stale: view.stale, staleAfterSeconds: view.staleAfterSeconds, projectSelection: view.projectSelection },
      projects: rows, truncated,
      sharedWriters: { scope: SHARED_WRITER_SCOPE, writers: listed.writers.map(({ accountId, label }) => ({ accountId, label })) },
    };
  }

  // The administrator view.
  const grants = await readAccessGrants(queryable, source.id, null);
  const projectIds = selection?.projectSelection === 'all-projects'
    ? 'all' as const
    : unique([...(selection ? [...selection.projectIds] : []), ...grants.map((g) => String(g.project_id))]);
  let projects = await readProjects(queryable, projectIds);
  if (projectIds === 'all') {
    // Every Project with a grant row is listed even past the cap of the all-Projects read.
    const seen = new Set(projects.map((p) => lower(p.id)));
    const missing = unique(grants.map((g) => String(g.project_id))).filter((id) => !seen.has(id));
    if (missing.length) projects = [...projects, ...(await readProjects(queryable, missing))];
  }
  const { admins, projectOwnerIds, stewardAccountIds, stewardsByGroup } = await resolveProjectImplicitContext(queryable, projects);
  const derivedProjectGrants = await readLifecycleProjectDerivedAccess(queryable, projects.map((p) => String(p.id)));
  const accounts = await readAccounts(queryable, unique([
    ...grants.filter((g) => g.subject_type === 'user').map((g) => String(g.subject_id)),
    ...grants.filter((g) => g.added_by && g.added_by !== 'system').map((g) => String(g.added_by)),
    ...projectOwnerIds,
    ...stewardAccountIds,
    ...derivedProjectGrants.map((d) => d.subject_id),
  ]));
  for (const admin of admins) {
    if (!accounts.has(lower(admin.id))) accounts.set(lower(admin.id), admin);
  }
  const groups = await readGroups(queryable, unique(grants.filter((g) => g.subject_type === 'group').map((g) => String(g.subject_id))));
  const approvals = await readApprovals(queryable, unique(grants.filter((g) => g.approval_id).map((g) => String(g.approval_id))));
  const consents = await queryable.query('SELECT count(*)::int AS count FROM knowledge_personal_consents WHERE source_id = $1', [source.id]);
  const relevant = new Set(source.relevantGroups);
  const truncated = projects.length > ACCESS_PROJECT_CAP || grants.length > ACCESS_GRANT_CAP;
  const implicitAddedAt = selection?.recordedAt ?? now.toISOString();
  const rows: Array<AccessProject<AdministratorGrant>> = projects.slice(0, ACCESS_PROJECT_CAP).map((project) => {
    const explicitRows = grants.slice(0, ACCESS_GRANT_CAP).filter((g) => lower(g.project_id) === lower(project.id));
    const seen = new Set<string>();
    const projectGrants: AdministratorGrant[] = explicitRows.map((g) => {
      const subjectType: 'user' | 'group' = g.subject_type === 'group' ? 'group' : 'user';
      const operation: 'read' | 'write' = g.operation === 'write' ? 'write' : 'read';
      seen.add(`${subjectType}:${lower(g.subject_id)}:${operation}`);
      const account = subjectType === 'user' ? accounts.get(lower(g.subject_id)) ?? null : null;
      const delivery = deliveryOf({
        selection, project: { id: String(project.id), status: String(project.status) },
        subject: { type: subjectType, id: String(g.subject_id) },
        operation,
        account: account ? { kind: String(account.kind), status: String(account.status) } : null,
        groupExists: subjectType === 'group' && groups.has(lower(g.subject_id)), relevantGroups: relevant,
      });
      const adder = g.added_by && g.added_by !== 'system' ? accounts.get(lower(g.added_by)) : null;
      const approval = g.approval_id ? approvals.get(lower(g.approval_id)) : null;
      return {
        subject: { type: subjectType === 'group' ? 'group' : 'account', id: String(g.subject_id), label: subjectLabel(g, accounts, groups) },
        operation,
        addedBy: g.added_by === 'system' ? { kind: 'system' }
          : { kind: 'person', id: String(g.added_by), label: adder ? labelOf(adder.display_name, adder.handle) : null },
        addedAt: iso(g.added_at) as string,
        expiresAt: iso(g.expires_at),
        approval: g.approval_id ? { id: String(g.approval_id), ...approvalExport(approval) } : null,
        delivered: delivery.delivered,
        notDeliveredReason: delivery.reason,
      };
    });
    for (const implicit of implicitProjectUserGrants(project, admins, accounts, stewardsByGroup)) {
      const accountId = String(implicit.account.id);
      const key = `user:${lower(accountId)}:${implicit.operation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const delivery = deliveryOf({
        selection, project: { id: String(project.id), status: String(project.status) },
        subject: { type: 'user', id: accountId },
        operation: implicit.operation,
        account: { kind: String(implicit.account.kind), status: String(implicit.account.status) },
        groupExists: false, relevantGroups: relevant,
      });
      projectGrants.push({
        subject: { type: 'account', id: accountId, label: labelOf(implicit.account.display_name, implicit.account.handle) },
        operation: implicit.operation,
        addedBy: { kind: 'system' },
        addedAt: implicitAddedAt,
        expiresAt: null,
        approval: null,
        delivered: delivery.delivered,
        notDeliveredReason: delivery.reason,
      });
    }
    for (const derived of derivedProjectGrants.filter((d) => lower(d.project_id) === lower(project.id))) {
      const account = accounts.get(lower(derived.subject_id));
      if (!account || account.kind !== 'human' || account.status !== 'active' || account.parent_principal_id) continue;
      const accountId = lower(derived.subject_id);
      const key = `user:${accountId}:${derived.operation}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const delivery = deliveryOf({
        selection, project: { id: String(project.id), status: String(project.status) },
        subject: { type: 'user', id: accountId },
        operation: derived.operation,
        account: { kind: String(account.kind), status: String(account.status) },
        groupExists: false, relevantGroups: relevant,
      });
      projectGrants.push({
        subject: { type: 'account', id: accountId, label: labelOf(account.display_name, account.handle) },
        operation: derived.operation,
        addedBy: { kind: 'system' },
        addedAt: implicitAddedAt,
        expiresAt: null,
        approval: null,
        delivered: delivery.delivered,
        notDeliveredReason: delivery.reason,
      });
    }
    return {
      id: String(project.id), name: String(project.name), active: project.status === 'active',
      exported: projectExported(selection, String(project.id)),
      grants: projectGrants,
    };
  });
  return {
    ...base,
    export: {
      ...exportView(selection, now),
      accountSelection: selection
        ? { mode: selection.accountSelection, count: selection.accountSelection === 'all-human' ? null : selection.accountIds.size }
        : null,
    },
    projects: rows, truncated,
    personalConsents: { count: Number(consents.rows[0]?.count ?? 0) },
    sharedWriters: { scope: SHARED_WRITER_SCOPE, writers: listed.writers },
  };
}
