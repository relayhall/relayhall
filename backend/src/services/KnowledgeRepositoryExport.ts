/**
 * KnowledgeRepositoryExport.ts — the repository section of the signed
 * lifecycle snapshot (repository map design, owner ruling E538, section 4.3;
 * slice RM-1). The exporter (KnowledgeLifecycleExporter.ts) reads the rows in
 * its own REPEATABLE READ transaction and calls `buildRepositorySection`; this
 * module decides, per record, what the Service receives.
 *
 * THE SECTION is added BESIDE, never inside, the existing checks:
 *   - per-record isolation: each element is built and validated alone, with
 *     the shared schema fixture's rules (`validateRepositoryElement`,
 *     docs/contracts/knowledge-v2/lifecycle-repositories-v1.json); a record
 *     that fails is OMITTED with `omitted:<reason>` and the snapshot is still
 *     signed and published;
 *   - filter, never fail: expanded grantees pass the project-grant filter
 *     (exported, active, human Accounts and relevant Groups); an attachment
 *     outside the credential's current audience ceiling contributes nothing;
 *   - own budgets: repository grants count against
 *     LIFECYCLE_REPOSITORY_GRANT_CAP (20,000 by default, configurable, never
 *     above 100,000) and the serialised payload stays within
 *     LIFECYCLE_REPOSITORY_BYTE_BUDGET; neither counts toward the existing
 *     caps; records are added in a deterministic order (least recently
 *     attached first, so the most recently attached are omitted first) and one
 *     that would cross a budget is omitted (`omitted:grant_budget`,
 *     `omitted:byte_budget`), never the snapshot;
 *   - no selection of its own (ruling R15): a Project attachment ships its
 *     filtered grantees whether or not the Project is selected.
 * With no exportable repository the payload carries none of the three keys,
 * so it is byte-for-byte the snapshot of a core without repositories.
 *
 * CodeMap v2, slice RM-1b (design section 4.2, B5; owner ruling E961(b)):
 *   - each element also carries owner_principal_id, registrant, branch_mode,
 *     extra_branches, release_globs, max_tracked_branches and, when the record
 *     names one, project_id; forge_hosts carry provider_type and api_base_url;
 *     forge_credentials carry credential_scope, provider_type, org_name,
 *     usable_by and the audience ceiling (lifecycle-repositories-v1.json);
 *   - STRICT repository-to-group access with 197 parity: an EXPLICIT Project
 *     attachment ships the read-bearing Accounts the lifecycle exporter derives
 *     for that Project (its compartment read rows, readLifecycleProjectDerivedAccess
 *     and the Project's person owner), the same set
 *     KnowledgeRepositoryService.projectReadersCondition reads; a record's own
 *     project_id ships no grant.
 */
// Called at run time only (the exporter imports this module back): the one copy of the Project's read set.
import { readLifecycleProjectDerivedAccess } from './KnowledgeLifecycleExporter';

export const LIFECYCLE_REPOSITORY_GRANT_CAP_DEFAULT = 20000;
export const LIFECYCLE_REPOSITORY_GRANT_CAP_MAX = 100000;
/**
 * The byte budget of the whole serialised payload: the smaller of the core
 * parser limit (8 MiB, parseLifecycleJson) and the Service's raw limit (12 MiB)
 * minus a 1 MiB margin.
 */
export const LIFECYCLE_REPOSITORY_BYTE_BUDGET = Math.min(8, 12) * 1024 * 1024 - 1024 * 1024;

/** LIFECYCLE_REPOSITORY_GRANT_CAP: the deployment's setting, bounded; the default otherwise. */
export function lifecycleRepositoryGrantCap(raw: string | undefined = process.env.LIFECYCLE_REPOSITORY_GRANT_CAP): number {
  const value = Number(raw);
  if (raw === undefined || raw === '' || !Number.isInteger(value) || value < 0) return LIFECYCLE_REPOSITORY_GRANT_CAP_DEFAULT;
  return Math.min(value, LIFECYCLE_REPOSITORY_GRANT_CAP_MAX);
}

export const OMITTED = {
  unknownTarget: 'omitted:unknown_target',
  invalidField: 'omitted:invalid_field',
  noReadableGrantee: 'omitted:no_readable_grantee',
  grantBudget: 'omitted:grant_budget',
  byteBudget: 'omitted:byte_budget',
} as const;
export const EXPORTED = 'exported';

export interface RepositoryExportRecord {
  id: string; display_name: string; url: string; branch: string | null; interval_hours: number; quiet_window: string | null;
  credential_ref: string | null; enabled: boolean; state: string;
  // CodeMap v2 RM-1b (migration 202). Optional in the type so a row read before 202 still builds.
  owner_principal_id?: string | null; project_id?: string | null; registrant?: string | null; branch_mode?: string | null;
  extra_branches?: string[] | null; release_globs?: string[] | null; max_tracked_branches?: number | null;
}
export interface RepositoryExportAttachment { id: string; repository_id: string; target_type: string; target_id: string; attached_at: Date | string }
export interface RepositoryExportProjectGrant { project_id: string; subject_type: string; subject_id: string }
export interface RepositoryExportHost {
  id: string; host: string; port: number | null; schemes: string[]; ssh_host_key: string | null;
  allow_private_address: boolean; require_credential: boolean;
  provider_type?: string | null; api_base_url?: string | null;
}
export interface RepositoryExportCredential {
  name: string; host_id: string; allowed_url_prefixes: string[]; audience_ceiling_groups: string[]; audience_ceiling_projects: string[];
  credential_scope?: string | null; provider_type?: string | null; org_name?: string | null; usable_by?: string[] | null;
}
export interface RepositoryExportRows {
  repositories: RepositoryExportRecord[];
  attachments: RepositoryExportAttachment[];
  /** The read rows of knowledge_compartment_grants of this Service, unexpired. */
  projectGrants: RepositoryExportProjectGrant[];
  /** Ids of the Projects and Groups that exist (an attachment to anything else is an unknown target). */
  projectIds: string[];
  groupIds: string[];
  hosts: RepositoryExportHost[];
  credentials: RepositoryExportCredential[];
}

export interface RepositoryGrant { subject_type: 'user' | 'group'; subject_id: string; operation: 'read'; consent_ref: string }
export interface RepositoryElement {
  id: string; label: string; active: boolean; enabled: boolean; url: string; branch: string | null; interval_hours: number;
  quiet_window: string | null; credential_ref: string | null; grants: RepositoryGrant[];
  // CodeMap v2 RM-1b (section 4.2): project_id only when the record names a Project.
  owner_principal_id: string; registrant: string; project_id?: string; branch_mode: 'auto' | 'pinned';
  extra_branches: string[]; release_globs: string[]; max_tracked_branches: number;
}
export interface ForgeHostElement {
  host: string; port: number | null; schemes: string[]; ssh_host_key: string | null; allow_private_address: boolean; require_credential: boolean;
  provider_type: string; api_base_url: string | null;
}
export interface ForgeCredentialElement {
  name: string; host: string; port: number | null; allowed_url_prefixes: string[];
  credential_scope: string; provider_type: string; org_name: string | null; usable_by: string[];
  audience_ceiling_groups: string[]; audience_ceiling_projects: string[];
}

export interface RepositorySection {
  /** The keys to add to the payload; empty when no repository is exported. */
  keys: { repositories?: RepositoryElement[]; forge_hosts?: ForgeHostElement[]; forge_credentials?: ForgeCredentialElement[] };
  /** Per record: `exported` or `omitted:<reason>`. */
  statuses: Map<string, string>;
  grantCount: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUIET_WINDOW = /^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,255}$/;
const CREDENTIAL_NAME = /^forge\/[a-z0-9][a-z0-9._-]{0,62}$/;
const ELEMENT_KEYS = ['id', 'label', 'active', 'enabled', 'url', 'branch', 'interval_hours', 'quiet_window', 'credential_ref', 'grants',
  // CodeMap v2 RM-1b (section 4.2).
  'owner_principal_id', 'registrant', 'branch_mode', 'extra_branches', 'release_globs', 'max_tracked_branches'];
/** CodeMap v2 RM-1b: present exactly when the record names a Project. */
const OPTIONAL_ELEMENT_KEYS = ['project_id'];
const GRANT_KEYS = ['subject_type', 'subject_id', 'operation', 'consent_ref'];
const BRANCH_NAME_FORBIDDEN = /(^[/.-]|\.\.|\/\/|\/$|\.lock$|\.$)/;
const RELEASE_GLOB_ALLOWED = [
  /^(release|releases|rel|hotfix)(\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?\/\*$/,
  /^v[0-9]+(\.[0-9xX]+)?\/\*$/,
  /^(prod|production|staging)$/,
];
const RELEASE_GLOB_REFUSED = /(\.\.|\/\/|\.lock|\.$|\/\.)/;

/**
 * The element rules of the shared schema fixture
 * (docs/contracts/knowledge-v2/lifecycle-repositories-v1.json), the ONE
 * validator the exporter runs per record before it emits it. Returns the
 * reason the element is refused, or null.
 */
export function validateRepositoryElement(element: unknown): string | null {
  if (!element || typeof element !== 'object' || Array.isArray(element)) return 'not an object';
  const e = element as Record<string, unknown>;
  const keys = Object.keys(e).filter((key) => !OPTIONAL_ELEMENT_KEYS.includes(key)).sort();
  if (keys.join(',') !== [...ELEMENT_KEYS].sort().join(',')) return 'keys';
  // CodeMap v2 RM-1b (section 4.2): the binding and the branch policy (the grammar migration 202's CHECKs hold).
  for (const key of ['owner_principal_id', 'registrant']) {
    if (typeof e[key] !== 'string' || !UUID.test(e[key] as string)) return key;
  }
  if ('project_id' in e && (typeof e.project_id !== 'string' || !UUID.test(e.project_id))) return 'project_id';
  if (e.branch_mode !== 'auto' && e.branch_mode !== 'pinned') return 'branch_mode';
  if (!Array.isArray(e.extra_branches) || e.extra_branches.length > 10 || new Set(e.extra_branches).size !== e.extra_branches.length
    || !e.extra_branches.every((b) => typeof b === 'string' && BRANCH.test(b) && !BRANCH_NAME_FORBIDDEN.test(b))) return 'extra_branches';
  if (!Array.isArray(e.release_globs) || e.release_globs.length > 5 || new Set(e.release_globs).size !== e.release_globs.length
    || !e.release_globs.every((g) => typeof g === 'string' && !RELEASE_GLOB_REFUSED.test(g) && RELEASE_GLOB_ALLOWED.some((p) => p.test(g)))) return 'release_globs';
  if (!Number.isInteger(e.max_tracked_branches) || (e.max_tracked_branches as number) < 1 || (e.max_tracked_branches as number) > 10) return 'max_tracked_branches';
  if (typeof e.id !== 'string' || !UUID.test(e.id)) return 'id';
  if (typeof e.label !== 'string' || e.label.length < 1 || e.label.length > 256) return 'label';
  if (typeof e.active !== 'boolean' || typeof e.enabled !== 'boolean') return 'active';
  if (typeof e.url !== 'string' || e.url.length < 1 || e.url.length > 2000 || /\s/.test(e.url)
    || !(/^(https|ssh):\/\/[^\s/@]+(@[^\s/]+)?(:[0-9]{1,5})?\/\S*$/.test(e.url) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:\S+$/.test(e.url))) return 'url';
  if (e.branch !== null && (typeof e.branch !== 'string' || !BRANCH.test(e.branch))) return 'branch';
  if (!Number.isInteger(e.interval_hours) || (e.interval_hours as number) < 1 || (e.interval_hours as number) > 168) return 'interval_hours';
  if (e.quiet_window !== null && (typeof e.quiet_window !== 'string' || !QUIET_WINDOW.test(e.quiet_window))) return 'quiet_window';
  if (e.credential_ref !== null && (typeof e.credential_ref !== 'string' || !CREDENTIAL_NAME.test(e.credential_ref))) return 'credential_ref';
  if (!Array.isArray(e.grants) || e.grants.length < 1) return 'grants';
  const seen = new Set<string>();
  for (const g of e.grants as unknown[]) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) return 'grant';
    const grant = g as Record<string, unknown>;
    if (Object.keys(grant).sort().join(',') !== [...GRANT_KEYS].sort().join(',')) return 'grant keys';
    if (grant.subject_type !== 'user' && grant.subject_type !== 'group') return 'grant subject_type';
    if (typeof grant.subject_id !== 'string' || !UUID.test(grant.subject_id)) return 'grant subject_id';
    if (grant.operation !== 'read') return 'grant operation';
    if (typeof grant.consent_ref !== 'string' || grant.consent_ref.length < 1 || grant.consent_ref.length > 256) return 'grant consent_ref';
    const key = `${grant.subject_type}:${grant.subject_id}`;
    if (seen.has(key)) return 'grant duplicate';
    seen.add(key);
  }
  return null;
}

const lower = (value: string) => value.toLowerCase();
const time = (value: Date | string) => new Date(value).getTime();

/**
 * Build the section. `exported` is what the rest of the payload already
 * carries: the active human Account ids and the relevant Group ids (the
 * project-grant filter). `baseBytes` is the byte length of the payload without
 * the section.
 */
export function buildRepositorySection(rows: RepositoryExportRows, exported: { accountIds: ReadonlySet<string>; groupIds: ReadonlySet<string> },
  budget: { baseBytes: number; grantCap?: number; byteBudget?: number }): RepositorySection {
  const grantCap = budget.grantCap ?? lifecycleRepositoryGrantCap();
  const byteBudget = budget.byteBudget ?? LIFECYCLE_REPOSITORY_BYTE_BUDGET;
  const statuses = new Map<string, string>();
  const projects = new Set(rows.projectIds.map(lower));
  const groups = new Set(rows.groupIds.map(lower));
  const hostById = new Map(rows.hosts.map((h) => [String(h.id), h]));
  const credentialByName = new Map(rows.credentials.map((c) => [c.name, c]));
  const grantsByProject = new Map<string, RepositoryExportProjectGrant[]>();
  for (const g of rows.projectGrants) {
    const list = grantsByProject.get(lower(g.project_id)) ?? [];
    list.push(g);
    grantsByProject.set(lower(g.project_id), list);
  }
  const attachmentsOf = new Map<string, RepositoryExportAttachment[]>();
  for (const a of rows.attachments) {
    const list = attachmentsOf.get(lower(a.repository_id)) ?? [];
    list.push(a);
    attachmentsOf.set(lower(a.repository_id), list);
  }
  // Deterministic order: least recently attached first (by the latest attachment), then id.
  const candidates = rows.repositories.filter((r) => r.state !== 'unregistered').map((record) => {
    const attachments = (attachmentsOf.get(lower(record.id)) ?? []).slice().sort((a, b) => time(a.attached_at) - time(b.attached_at) || a.id.localeCompare(b.id));
    const latest = attachments.length ? time(attachments[attachments.length - 1].attached_at) : 0;
    return { record, attachments, latest };
  }).sort((a, b) => a.latest - b.latest || a.record.id.localeCompare(b.record.id));

  const hostElements: ForgeHostElement[] = rows.hosts.map((h) => ({
    host: h.host, port: h.port, schemes: [...h.schemes].sort(), ssh_host_key: h.ssh_host_key,
    allow_private_address: h.allow_private_address, require_credential: h.require_credential,
    provider_type: h.provider_type ?? 'git', api_base_url: h.api_base_url ?? null,
  })).sort((a, b) => `${a.host}:${a.port ?? ''}`.localeCompare(`${b.host}:${b.port ?? ''}`));
  const credentialElements: ForgeCredentialElement[] = rows.credentials.flatMap((c) => {
    const host = hostById.get(String(c.host_id));
    return host ? [{
      name: c.name, host: host.host, port: host.port, allowed_url_prefixes: [...c.allowed_url_prefixes],
      credential_scope: c.credential_scope ?? 'repo', provider_type: c.provider_type ?? 'git', org_name: c.org_name ?? null,
      usable_by: (c.usable_by ?? []).map((v) => lower(String(v))).sort(),
      audience_ceiling_groups: c.audience_ceiling_groups.map((v) => lower(String(v))).sort(),
      audience_ceiling_projects: c.audience_ceiling_projects.map((v) => lower(String(v))).sort(),
    }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
  // The fixed bytes the section adds once anything is emitted: the three keys and the declarations.
  const fixedBytes = Buffer.byteLength(`,"repositories":[],"forge_hosts":${JSON.stringify(hostElements)},"forge_credentials":${JSON.stringify(credentialElements)}`);

  const elements: RepositoryElement[] = [];
  let grantCount = 0;
  let bytes = budget.baseBytes + fixedBytes;
  for (const { record, attachments } of candidates) {
    const id = lower(record.id);
    if (attachments.some((a) => (a.target_type === 'project' ? !projects.has(lower(a.target_id)) : a.target_type === 'group' ? !groups.has(lower(a.target_id)) : true))) {
      statuses.set(id, OMITTED.unknownTarget);
      continue;
    }
    // A credential (and its host) still declared; the record's URL host still declared for it.
    const credential = record.credential_ref ? credentialByName.get(record.credential_ref) : null;
    if (record.credential_ref && (!credential || !hostById.has(String(credential.host_id)))) {
      statuses.set(id, OMITTED.invalidField);
      continue;
    }
    const grants = new Map<string, RepositoryGrant>();
    for (const a of attachments) {
      const target = { type: a.target_type, id: lower(a.target_id) };
      if (credential) {
        const ceiling = (target.type === 'group' ? credential.audience_ceiling_groups : credential.audience_ceiling_projects).map((v) => lower(String(v)));
        if (!ceiling.includes(target.id)) continue; // filter, never fail: outside the current ceiling
      }
      const consentRef = `attachment:${lower(a.id)}`;
      const add = (subjectType: 'user' | 'group', subjectId: string) => {
        const key = `${subjectType}:${lower(subjectId)}`;
        if (!grants.has(key)) grants.set(key, { subject_type: subjectType, subject_id: lower(subjectId), operation: 'read', consent_ref: consentRef });
      };
      if (target.type === 'group') {
        if (exported.groupIds.has(target.id)) add('group', target.id);
      } else {
        for (const g of grantsByProject.get(target.id) ?? []) {
          if (g.subject_type === 'user' && exported.accountIds.has(lower(g.subject_id))) add('user', g.subject_id);
          if (g.subject_type === 'group' && exported.groupIds.has(lower(g.subject_id))) add('group', g.subject_id);
        }
      }
    }
    if (grants.size === 0) {
      statuses.set(id, OMITTED.noReadableGrantee);
      continue;
    }
    const element: RepositoryElement = {
      id, label: record.display_name, active: true, enabled: Boolean(record.enabled), url: record.url, branch: record.branch,
      interval_hours: record.interval_hours, quiet_window: record.quiet_window, credential_ref: record.credential_ref,
      grants: [...grants.values()].sort((a, b) => `${a.subject_type}:${a.subject_id}`.localeCompare(`${b.subject_type}:${b.subject_id}`)),
      // CodeMap v2 RM-1b (section 4.2). A row without them fails the element check and is omitted, never the snapshot.
      owner_principal_id: lower(String(record.owner_principal_id ?? '')), registrant: lower(String(record.registrant ?? '')),
      ...(record.project_id ? { project_id: lower(String(record.project_id)) } : {}),
      branch_mode: (record.branch_mode ?? 'auto') as 'auto' | 'pinned', extra_branches: [...(record.extra_branches ?? [])],
      release_globs: [...(record.release_globs ?? [])], max_tracked_branches: record.max_tracked_branches ?? 3,
    };
    if (validateRepositoryElement(element) !== null) {
      statuses.set(id, OMITTED.invalidField);
      continue;
    }
    if (grantCount + element.grants.length > grantCap) {
      statuses.set(id, OMITTED.grantBudget);
      continue;
    }
    const elementBytes = Buffer.byteLength(JSON.stringify(element)) + (elements.length > 0 ? 1 : 0);
    if (bytes + elementBytes > byteBudget) {
      statuses.set(id, OMITTED.byteBudget);
      continue;
    }
    elements.push(element);
    grantCount += element.grants.length;
    bytes += elementBytes;
    statuses.set(id, EXPORTED);
  }
  if (elements.length === 0) return { keys: {}, statuses, grantCount: 0 };
  return { keys: { repositories: elements, forge_hosts: hostElements, forge_credentials: credentialElements }, statuses, grantCount };
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** The rows of the section, read inside the exporter's REPEATABLE READ snapshot. */
export async function readRepositoryExportRows(q: Queryable, sourceId: string): Promise<RepositoryExportRows> {
  const repositories = (await q.query(
    `SELECT id, display_name, url, branch, interval_hours, quiet_window, credential_ref, enabled, state,
            owner_principal_id, project_id, registrant, branch_mode, extra_branches, release_globs, max_tracked_branches
       FROM knowledge_repositories WHERE service_id = $1 AND state <> 'unregistered' ORDER BY id LIMIT 4001`, [sourceId])).rows;
  const ids = repositories.map((r: any) => String(r.id));
  const attachments = ids.length === 0 ? [] : (await q.query(
    `SELECT id, repository_id, target_type, target_id, attached_at FROM knowledge_repository_attachments
      WHERE repository_id = ANY($1::uuid[]) ORDER BY repository_id, attached_at, id`, [ids])).rows;
  const projectTargets = [...new Set(attachments.filter((a: any) => a.target_type === 'project').map((a: any) => String(a.target_id)))];
  const groupTargets = [...new Set(attachments.filter((a: any) => a.target_type === 'group').map((a: any) => String(a.target_id)))];
  const projectGrants = projectTargets.length === 0 ? [] : (await q.query(
    `SELECT project_id, subject_type, subject_id FROM knowledge_compartment_grants
      WHERE source_id = $1 AND project_id = ANY($2::uuid[]) AND operation = 'read' AND (expires_at IS NULL OR expires_at > now())
      ORDER BY project_id, subject_type, subject_id LIMIT ${LIFECYCLE_REPOSITORY_GRANT_CAP_MAX * 2}`, [sourceId, projectTargets])).rows;
  // CodeMap v2 RM-1b (section 4.2, B5): the same read-bearing Accounts the lifecycle exporter derives for an
  // explicitly attached Project (197 roles, exact grants, the members of an owning Group), plus its person owner.
  const derived = projectTargets.length === 0 ? [] : (await readLifecycleProjectDerivedAccess(q, projectTargets))
    .filter((g) => g.operation === 'read');
  const personOwners = projectTargets.length === 0 ? [] : (await q.query(
    `SELECT pr.id::text AS project_id, ap.id::text AS subject_id FROM projects pr
       JOIN principals ap ON ap.id = pr.owner_principal_id AND ap.kind = 'human' AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL AND NOT ap.legacy_identity
      WHERE pr.id = ANY($1::uuid[])`, [projectTargets])).rows;
  const projectIds = projectTargets.length === 0 ? [] : (await q.query('SELECT id FROM projects WHERE id = ANY($1::uuid[])', [projectTargets])).rows;
  const groupIds = groupTargets.length === 0 ? [] : (await q.query('SELECT id FROM groups WHERE id = ANY($1::uuid[])', [groupTargets])).rows;
  const hosts = ids.length === 0 ? [] : (await q.query('SELECT * FROM knowledge_forge_hosts ORDER BY host, port NULLS FIRST, id')).rows;
  const credentials = ids.length === 0 ? [] : (await q.query(
    `SELECT name, host_id, allowed_url_prefixes, audience_ceiling_groups, audience_ceiling_projects,
            credential_scope, provider_type, org_name, usable_by
       FROM knowledge_forge_credentials ORDER BY name`)).rows;
  const s = (row: any) => ({
    ...row, id: row.id === undefined ? row.id : String(row.id),
    ...(row.owner_principal_id ? { owner_principal_id: String(row.owner_principal_id) } : {}),
    ...(row.project_id ? { project_id: String(row.project_id) } : {}),
    ...(row.registrant ? { registrant: String(row.registrant) } : {}),
  });
  const grantKey = new Set<string>();
  const allProjectGrants: RepositoryExportProjectGrant[] = [];
  for (const g of [
    ...projectGrants.map((row: any) => ({ project_id: String(row.project_id), subject_type: String(row.subject_type), subject_id: String(row.subject_id) })),
    ...derived.map((row) => ({ project_id: String(row.project_id), subject_type: 'user', subject_id: String(row.subject_id) })),
    ...personOwners.map((row: any) => ({ project_id: String(row.project_id), subject_type: 'user', subject_id: String(row.subject_id) })),
  ]) {
    const key = `${lower(g.project_id)}:${g.subject_type}:${lower(g.subject_id)}`;
    if (grantKey.has(key)) continue;
    grantKey.add(key);
    allProjectGrants.push(g);
  }
  return {
    repositories: repositories.map(s),
    attachments: attachments.map((a: any) => ({ ...a, id: String(a.id), repository_id: String(a.repository_id), target_id: String(a.target_id) })),
    projectGrants: allProjectGrants,
    projectIds: projectIds.map((r: any) => String(r.id)),
    groupIds: groupIds.map((r: any) => String(r.id)),
    hosts: hosts.map((h: any) => ({ ...h, id: String(h.id), schemes: (h.schemes ?? []).map(String) })),
    credentials: credentials.map((c: any) => ({
      name: String(c.name), host_id: String(c.host_id), allowed_url_prefixes: (c.allowed_url_prefixes ?? []).map(String),
      audience_ceiling_groups: (c.audience_ceiling_groups ?? []).map(String), audience_ceiling_projects: (c.audience_ceiling_projects ?? []).map(String),
      credential_scope: c.credential_scope ?? 'repo', provider_type: c.provider_type ?? 'git', org_name: c.org_name ?? null,
      usable_by: (c.usable_by ?? []).map(String),
    })),
  };
}

/** The audit action of a record's export status change (the status page and the audit event of design section 4.3). */
export const REPOSITORY_EXPORT_AUDIT_ACTION = 'knowledge.repository.export';

/**
 * After the snapshot is durably written: record each record's export status
 * when it CHANGED (the status page reads it), with one audit row per change.
 */
export async function commitRepositoryStatuses(q: Queryable, statuses: Map<string, string>, generation: number,
  record: (input: { recordId: string; exportStatus: string; generation: number }) => Promise<void>): Promise<string[]> {
  const changed: string[] = [];
  for (const [id, status] of [...statuses.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const updated = await q.query(
      `UPDATE knowledge_repositories SET export_status = $2, export_status_at = now()
        WHERE id = $1 AND state <> 'unregistered' AND export_status IS DISTINCT FROM $2 RETURNING id`, [id, status]);
    if (updated.rows.length > 0) {
      changed.push(id);
      await record({ recordId: id, exportStatus: status, generation });
    }
  }
  return changed;
}
