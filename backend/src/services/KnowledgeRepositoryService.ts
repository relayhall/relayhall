/**
 * KnowledgeRepositoryService.ts — the core record of the repository map
 * (repository map design, ratified by owner ruling E538; slice RM-1).
 *
 * A KNOWLEDGE REPOSITORY is one registered git repository, owned by the
 * knowledge Service (RelayBrain) that maps it (design section 3.1). The core
 * keeps the record, its ATTACHMENTS to Groups and Projects (which decide who
 * reads its map, section 4.1) and two administrator DECLARATIONS: the forge
 * hosts a record may name and the forge credential REFERENCES (names and
 * policy, never a value) a private record may use (section 3.3). It runs
 * nothing: the record reaches the Service as data in the signed lifecycle
 * snapshot (KnowledgeRepositoryExport.ts).
 *
 * AUTHORITY (sections 3.2-3.5):
 *   - read: `knowledge-repositories:read`, and only records whose map the
 *     caller's Account can read (a member of an attached Group, or a read
 *     grantee of an attached Project's compartment on the same Service), the
 *     records it registered, or every record for `knowledge-repositories:admin`;
 *     anything else answers 404, exactly as an unknown id (N6);
 *   - register: `:write`, on a declared host, with a credential only when the
 *     caller's Account is in that credential's usableBy; a new record has no
 *     attachment and is not pulled;
 *   - update: `:write` + the registrant or `:admin`; url, branch and
 *     credentialRef are immutable once attached or requested (REPOSITORY_LOCKED);
 *   - attach: TWO authorities, (R) over the record (registrant or `:admin`)
 *     and (T) over the target (a Project's owner, `projects:admin` or a Project
 *     administrator; a live Group owner row, or an administrator login
 *     session), plus the credential's audience ceiling, never waived. A login
 *     session holding both attaches directly with a step-up; otherwise the
 *     attach is a change request (`knowledge.repository_attach`,
 *     KnowledgeRepositoryChangeTargets.ts);
 *   - detach: either authority, directly (always narrowing); W142 (E995): a
 *     Steward of an attached Group detaches only its own Group's attachment;
 *   - unregister: the registrant or `:admin`, a login session with a step-up,
 *     or a change request (`knowledge.repository_unregister`);
 *   - declare a forge host or credential, or change one: `:admin` on an
 *     administrator login session with a step-up.
 * Every act is audited (`knowledge.repository.*`, `knowledge.forge.*`).
 *
 * CODEMAP v2, slice RM-1b (CodeMap design v2 sections 2.4, 3.1 and 4.1-4.3,
 * owner ruling E961(b); migration 202):
 *   - register binds an Owner (an active person Account), a Project and 1..32
 *     Groups in one transaction: one Group attachment per Group, each inside
 *     the credential's audience ceiling (an empty ceiling admits nothing). The
 *     registering session is an administrator, or a live owner of every Group
 *     who also holds the Project (its owner, a live owner of its owning Group,
 *     or a 197 `admin`/`manager` role on it);
 *   - the branch policy (CQ2): branchMode, extraBranches, releaseGlobs from a
 *     closed allowlist, maxTrackedBranches (1..3 for a record authority,
 *     4..10 for an administrator only);
 *   - record authority (R): the owner, the registrant, a live owner of an
 *     attached Group, a 197 `admin`/`manager` on the record's Project, or
 *     `:admin`; target authority (T) on a Project adds the 197 roles;
 *   - readers (STRICT repository-to-group access): the record's project_id
 *     reads nothing on its own. An EXPLICIT Project attachment expands to the
 *     read-bearing Accounts the lifecycle exporter derives for that Project
 *     (compartment read grants, 197 roles, exact grants, its person owner, the
 *     members of its owning Group);
 *   - a credential's allowedUrlPrefixes match on a path-segment boundary;
 *   - `rebuild`: a login session with record authority and a step-up bound to
 *     (`knowledge.repository.rebuild`, id); a Connector or Agent files
 *     `knowledge.repository_rebuild`;
 *   - `discover` on an org credential: its usableBy or an administrator login
 *     session; the listing itself runs in the CodeMap extension (sealed forge
 *     credentials), so the core answers CODEMAP_EXTENSION_NOT_ENABLED until
 *     that wire exists (slice RM-5).
 */
import type { PoolClient } from 'pg';
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { ROOT_SCOPE, scopesSatisfy } from '../utils/scopeMap';
import { liveStewardRows } from '../utils/liveStewardCondition';
import { stepUpService } from './StepUpService';
import { ResourceContractError, validateGitUrl } from './ProjectResourceService';
import { isObjectRoleSharingEnabled } from '../utils/objectRoleCondition';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The audit actions of the family (design section 3.2), each named once. */
export const KNOWLEDGE_REPOSITORY_AUDIT = {
  register: 'knowledge.repository.register',
  update: 'knowledge.repository.update',
  attachRequest: 'knowledge.repository.attach.request',
  attachDecide: 'knowledge.repository.attach.decide',
  detach: 'knowledge.repository.detach',
  unregister: 'knowledge.repository.unregister',
  hostDeclare: 'knowledge.forge.host.declare',
  hostChange: 'knowledge.forge.host.change',
  credentialDeclare: 'knowledge.forge.credential.declare',
  credentialChange: 'knowledge.forge.credential.change',
  // CodeMap v2 RM-1b (section 4.3): Rebuild now, and the org connector's repository listing.
  rebuild: 'knowledge.repository.rebuild',
  credentialDiscover: 'knowledge.forge.credential.discover',
  // RM-4 (Q4=A): the signed repository erasure order, recorded as note and document erase record theirs.
  eraseOrder: 'knowledge.repository.erasure.order',
} as const;
export const KNOWLEDGE_REPOSITORY_RESOURCE_TYPE = 'knowledge_repository';
export const KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE = 'knowledge_forge_host';
export const KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE = 'knowledge_forge_credential';

/** The single-use step-up actions, each bound to the object it changes. */
export const KNOWLEDGE_REPOSITORY_STEP_UP = {
  attach: 'knowledge.repository.attach',
  unregister: 'knowledge.repository.unregister',
  hostDeclare: 'knowledge.forge.host.declare',
  hostChange: 'knowledge.forge.host.change',
  credentialDeclare: 'knowledge.forge.credential.declare',
  credentialChange: 'knowledge.forge.credential.change',
  // CodeMap v2 RM-1b (CS-1..5, section 4.3): the action a CLI hand-off and the dashboard bind for Rebuild now.
  rebuild: 'knowledge.repository.rebuild',
} as const;

/** CodeMap v2 section 3.1 (CQ2): the branch policy bounds. */
export const BRANCH_MODES = ['auto', 'pinned'] as const;
export const EXTRA_BRANCHES_MAX = 10;
export const RELEASE_GLOBS_MAX = 5;
export const MAX_TRACKED_BRANCHES_DEFAULT = 3;
/** A record authority sets 1..3; 4..10 is an administrator's (FORBIDDEN_CAP_ESCALATION otherwise). */
export const MAX_TRACKED_BRANCHES_OWNER_CEILING = 3;
export const MAX_TRACKED_BRANCHES_HARD_CEILING = 10;
/** CodeMap v2 section 4.2: a registration binds 1..32 Groups. */
export const REGISTRATION_GROUPS_MAX = 32;
/** CodeMap v2 section 5.5 (N7): one queued or running rebuild per repository, six manual rebuilds per UTC day. */
export const REBUILD_DAILY_LIMIT = 6;

/** Records per Service: the default ceiling (design section 13.1) and the hard maximum (section 4.3). */
export const KNOWLEDGE_REPOSITORY_DEFAULT_LIMIT = 200;
export const KNOWLEDGE_REPOSITORY_HARD_LIMIT = 1000;

export const REPOSITORY_STATES = ['registered', 'active', 'disabled', 'unregistered'] as const;
export type RepositoryState = (typeof REPOSITORY_STATES)[number];

export const REGISTER_FIELDS = ['serviceId', 'displayName', 'url', 'branch', 'intervalHours', 'quietWindow',
  'credentialRef', 'enabled', 'sourceResourceId',
  // CodeMap v2 RM-1b (sections 3.1 and 4.2): Owner + Project + Group(s), and the branch policy.
  'ownerPrincipalId', 'projectId', 'groupIds', 'branchMode', 'extraBranches', 'releaseGlobs', 'maxTrackedBranches'] as const;
export const UPDATE_FIELDS = ['displayName', 'intervalHours', 'quietWindow', 'enabled', 'url', 'branch', 'credentialRef',
  'branchMode', 'extraBranches', 'releaseGlobs', 'maxTrackedBranches'] as const;
/** The fields design section 3.5 (and CodeMap v2 section 4.1) freezes once a record is attached or has a pending attach request. */
export const LOCKED_FIELDS = ['url', 'branch', 'credentialRef', 'branchMode'] as const;
export const HOST_FIELDS = ['host', 'port', 'schemes', 'sshHostKey', 'allowPrivateAddress', 'requireCredential',
  'providerType', 'apiBaseUrl'] as const;
export const CREDENTIAL_FIELDS = ['name', 'host', 'allowedUrlPrefixes', 'usableBy', 'audienceCeiling',
  'credentialScope', 'providerType', 'orgName'] as const;
/** CodeMap v2 section 4.1: the forge provider kinds a host or credential names. */
export const FORGE_PROVIDER_TYPES = ['gitea', 'forgejo', 'github', 'gitlab', 'git'] as const;
export const CREDENTIAL_SCOPES = ['org', 'repo'] as const;

export class KnowledgeRepositoryError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'KnowledgeRepositoryError';
  }
}

const fail = (status: number, code: string, message: string, field?: string, details?: Record<string, unknown>) =>
  new KnowledgeRepositoryError(status, code, message, field, details);

/** The answer for an unknown id and for a record the caller cannot read: the same, byte for byte. */
export function repositoryNotFound(): KnowledgeRepositoryError {
  return fail(404, 'REPOSITORY_NOT_FOUND', 'No such knowledge repository');
}

/** Who acts: server-derived facts only. */
export interface RepositoryActor {
  /** The presenting principal (a person, a Connector or an Agent). */
  principalId: string;
  /** Its owning Account (itself for a person): the registrant of what it registers. */
  accountId: string;
  scopes: string[] | null;
  /** A login session (not a bearer credential). */
  loginSession: boolean;
  /** An administrator login session (root, admin, operator or orchestrator role). */
  administratorSession: boolean;
  authorization: AuthorizationActor;
  audit: AuditActor;
}

export interface RepositoryRow {
  id: string; service_id: string; display_name: string; url: string; branch: string | null; interval_hours: number;
  quiet_window: string | null; credential_ref: string | null; enabled: boolean; registrant: string;
  source_resource_id: string | null; state: RepositoryState; export_status: string | null; export_status_at: Date | null;
  created_at: Date; updated_at: Date; unregistered_at: Date | null;
  // Migration 202 (CodeMap v2 RM-1b).
  owner_principal_id: string; project_id: string | null; branch_mode: 'auto' | 'pinned';
  extra_branches: string[]; release_globs: string[]; max_tracked_branches: number;
}

/** The sync projection the CodeMap service writes (migration 202, knowledge_repository_sync_state). */
export interface SyncStateRow {
  repository_id: string; default_branch_resolved: string | null; tracked_branches: unknown; pruned_branches: unknown;
  sync_state: string; last_rebuild_at: Date | null; last_commit_sha: string | null; zero_node_file_count: number;
  prescan_redacted_count: number; branch_truncation_reason: string | null; last_error_code: string | null;
  last_error_redacted: string | null; updated_at: Date;
}

export interface AttachmentRow {
  id: string; repository_id: string; target_type: 'group' | 'project'; target_id: string; approval_id: string | null;
  attached_by: string; attached_at: Date;
}

export interface ForgeHostRow {
  id: string; host: string; port: number | null; schemes: string[]; ssh_host_key: string | null;
  allow_private_address: boolean; require_credential: boolean; declared_at: Date; updated_at: Date;
  provider_type?: string; api_base_url?: string | null;
}

export interface ForgeCredentialRow {
  id: string; name: string; host_id: string; allowed_url_prefixes: string[]; usable_by: string[];
  audience_ceiling_groups: string[]; audience_ceiling_projects: string[]; declared_at: Date; updated_at: Date;
  credential_scope?: string; provider_type?: string; org_name?: string | null;
}

export type AttachTarget = { type: 'group' | 'project'; id: string };

const lower = (value: string) => value.toLowerCase();
const isoOrNull = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

// ═══════════════════════════════ shapes ═══════════════════════════════

function onlyFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key)).sort();
  if (unknown.length > 0) {
    throw fail(400, 'UNKNOWN_FIELD', `Unknown field(s): ${unknown.join(', ')}; this request carries ${allowed.join(', ')}`,
      undefined, { fields: unknown.slice(0, 16) });
  }
}

function text(raw: unknown, field: string, max: number): string {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > max) {
    throw fail(422, 'REPOSITORY_FIELD_INVALID', `${field} must be a non-empty string of at most ${max} characters`, field);
  }
  return raw.trim();
}

export function checkedUuid(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !UUID.test(raw)) throw fail(422, 'REPOSITORY_FIELD_INVALID', `${field} must be a UUID`, field);
  return lower(raw);
}

export function checkedIntervalHours(raw: unknown): number {
  if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > 168) {
    throw fail(422, 'REPOSITORY_FIELD_INVALID', 'intervalHours is a whole number of hours from 1 to 168', 'intervalHours');
  }
  return raw as number;
}

const QUIET_WINDOW = /^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$/;
export function checkedQuietWindow(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string' || !QUIET_WINDOW.test(raw)) {
    throw fail(422, 'REPOSITORY_FIELD_INVALID', "quietWindow is a UTC window 'HH:MM-HH:MM', or null", 'quietWindow');
  }
  return raw;
}

const BRANCH = /^[A-Za-z0-9._/-]+$/;
const BRANCH_FORBIDDEN = /(^[/.-]|\.\.|\/\/|\/$|\.lock$|\.$)/;
export function checkedBranch(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 255 || !BRANCH.test(raw) || BRANCH_FORBIDDEN.test(raw)) {
    throw fail(422, 'REPOSITORY_FIELD_INVALID', 'branch is a git branch name, or null for the forge default', 'branch');
  }
  return raw;
}

export function checkedUrl(raw: unknown): string {
  try {
    return validateGitUrl(raw, 'url');
  } catch (e) {
    if (e instanceof ResourceContractError) throw fail(422, e.code, e.message, 'url');
    throw e;
  }
}

export interface ParsedGitUrl { scheme: 'https' | 'ssh'; host: string; port: number | null }

/** The scheme, host and explicit port of a URL `validateGitUrl` admitted (SCP-like syntax is ssh on the default port). */
export function parseGitUrl(url: string): ParsedGitUrl {
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):[^\s]+$/.exec(url);
  if (scp && !url.includes('://')) return { scheme: 'ssh', host: lower(scp[1]), port: null };
  const parsed = new URL(url);
  const scheme = parsed.protocol === 'https:' ? 'https' : 'ssh';
  return { scheme, host: lower(parsed.hostname), port: parsed.port ? Number(parsed.port) : null };
}

const DEFAULT_PORT: Record<'https' | 'ssh', number> = { https: 443, ssh: 22 };

/** Whether a URL's scheme, host and port fall under one forge host declaration. */
export function hostAdmits(host: Pick<ForgeHostRow, 'host' | 'port' | 'schemes'>, url: ParsedGitUrl): boolean {
  if (host.host !== url.host || !host.schemes.includes(url.scheme)) return false;
  const urlPort = url.port ?? DEFAULT_PORT[url.scheme];
  const hostPort = host.port ?? DEFAULT_PORT[url.scheme];
  return urlPort === hostPort;
}

/**
 * A git location as the prefix boundary compares it (CodeMap v2 section 2.4,
 * B3), or null when it is refused: a traversal (`..`, `%2e`), a backslash, a
 * query or fragment marker, white space, or a scheme that is neither https://,
 * ssh:// nor the SCP-like `user@host:path`. One trailing `.git` is stripped.
 */
export function canonicalGitLocation(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (/[\s\\?#]/.test(raw) || raw.includes('..') || /%2e/i.test(raw)) return null;
  const scp = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:/.test(raw) && !raw.includes('://');
  if (!scp && !/^(https|ssh):\/\/[^/]/.test(raw)) return null;
  return raw.endsWith('.git') ? raw.slice(0, -'.git'.length) : raw;
}

/**
 * Whether a URL lies inside one of a credential's allowed URL prefixes, on a
 * path-segment BOUNDARY (CodeMap v2 section 2.4, B3): after the prefix comes
 * `/`, `:` or the end of the URL (or the prefix itself ends with `/` or `:`),
 * so the prefix `https://forge/org` never admits `https://forge/org-evil/x.git`.
 * A refused URL or prefix (canonicalGitLocation) admits nothing.
 */
export function prefixAdmits(prefixes: readonly string[], url: string): boolean {
  const location = canonicalGitLocation(url);
  if (location === null) return false;
  return prefixes.some((raw) => {
    const prefix = canonicalGitLocation(raw);
    if (prefix === null || !location.startsWith(prefix)) return false;
    if (prefix.endsWith('/') || prefix.endsWith(':')) return true;
    const next = location.charAt(prefix.length);
    return next === '' || next === '/' || next === ':';
  });
}

// ── the branch policy (CodeMap v2 section 3.1, CQ2) ─────────────────────────
// The same grammar migration 202's CHECKs hold (knowledge_repository_branch_names_ok,
// knowledge_repository_release_globs_ok): the service answers by name first.
const RELEASE_GLOB_ALLOWED = [
  /^(release|releases|rel|hotfix)(\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?\/\*$/,
  /^v[0-9]+(\.[0-9xX]+)?\/\*$/,
  /^(prod|production|staging)$/,
] as const;
const RELEASE_GLOB_REFUSED = /(\.\.|\/\/|\.lock|\.$|\/\.)/;

/** Whether one release glob is on the closed positive allowlist (and none of its refused shapes). */
export function releaseGlobAdmitted(glob: unknown): boolean {
  return typeof glob === 'string' && !RELEASE_GLOB_REFUSED.test(glob) && RELEASE_GLOB_ALLOWED.some((pattern) => pattern.test(glob));
}

export function checkedBranchMode(raw: unknown): 'auto' | 'pinned' {
  if (raw !== 'auto' && raw !== 'pinned') {
    throw fail(422, 'INVALID_BRANCH_POLICY', "branchMode is 'auto' (the forge default branch) or 'pinned' (the named branch)", 'branchMode');
  }
  return raw;
}

export function checkedExtraBranches(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > EXTRA_BRANCHES_MAX) {
    throw fail(422, 'INVALID_BRANCH_POLICY', `extraBranches is a list of at most ${EXTRA_BRANCHES_MAX} branch names`, 'extraBranches');
  }
  for (const name of raw) {
    if (typeof name !== 'string' || name.length < 1 || name.length > 255 || !BRANCH.test(name) || BRANCH_FORBIDDEN.test(name)) {
      throw fail(422, 'INVALID_BRANCH_NAME', 'every extra branch is an exact git branch name (no wildcard, no "..", no ".lock")', 'extraBranches');
    }
  }
  if (new Set(raw).size !== raw.length) throw fail(422, 'INVALID_BRANCH_NAME', 'extraBranches names each branch once', 'extraBranches');
  return [...raw] as string[];
}

export function checkedReleaseGlobs(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > RELEASE_GLOBS_MAX) {
    throw fail(422, 'INVALID_BRANCH_POLICY', `releaseGlobs is a list of at most ${RELEASE_GLOBS_MAX} patterns`, 'releaseGlobs');
  }
  for (const glob of raw) {
    if (!releaseGlobAdmitted(glob)) {
      throw fail(422, 'UNBOUNDED_BRANCH_GLOB_FORBIDDEN',
        "a release glob is release/*, releases/*, rel/*, hotfix/* (optionally with one namespace segment), v<N>/* or v<N>.<x>/*, or exactly prod, production or staging",
        'releaseGlobs');
    }
  }
  if (new Set(raw).size !== raw.length) throw fail(422, 'INVALID_BRANCH_POLICY', 'releaseGlobs names each pattern once', 'releaseGlobs');
  return [...raw] as string[];
}

/** 1..10; above 3 only for an administrator (`allowEscalation`). */
export function checkedMaxTrackedBranches(raw: unknown, allowEscalation: boolean): number {
  if (!Number.isInteger(raw) || (raw as number) < 1 || (raw as number) > MAX_TRACKED_BRANCHES_HARD_CEILING) {
    throw fail(422, 'BRANCH_CAP_EXCEEDED', `maxTrackedBranches is a whole number from 1 to ${MAX_TRACKED_BRANCHES_HARD_CEILING}`, 'maxTrackedBranches');
  }
  if ((raw as number) > MAX_TRACKED_BRANCHES_OWNER_CEILING && !allowEscalation) {
    throw fail(403, 'FORBIDDEN_CAP_ESCALATION',
      `raising maxTrackedBranches above ${MAX_TRACKED_BRANCHES_OWNER_CEILING} is an administrator's act`, 'maxTrackedBranches');
  }
  return raw as number;
}

/** branchMode and branch together: 'pinned' names a branch; 'auto' names none (the forge default). */
export function checkedBranchPair(mode: 'auto' | 'pinned', branch: string | null): void {
  if (mode === 'pinned' && branch === null) {
    throw fail(422, 'INVALID_BRANCH_POLICY', "branchMode 'pinned' names the branch it pins", 'branch');
  }
  if (mode === 'auto' && branch !== null) {
    throw fail(422, 'INVALID_BRANCH_POLICY', "branchMode 'auto' tracks the forge default branch and names no branch: use 'pinned'", 'branchMode');
  }
}

/** Whether a target lies inside a credential's audience ceiling (design section 3.4). */
export function ceilingAdmits(credential: Pick<ForgeCredentialRow, 'audience_ceiling_groups' | 'audience_ceiling_projects'>,
  target: AttachTarget): boolean {
  const list = target.type === 'group' ? credential.audience_ceiling_groups : credential.audience_ceiling_projects;
  return list.map((id) => lower(String(id))).includes(lower(target.id));
}

/** A change's target `{group}` or `{project}`: exactly one key, a UUID. */
export function parseAttachTarget(body: Record<string, unknown>, extra: readonly string[] = []): AttachTarget {
  const keys = Object.keys(body).filter((key) => !extra.includes(key));
  const unknown = keys.filter((key) => key !== 'group' && key !== 'project').sort();
  if (unknown.length > 0) {
    throw fail(400, 'UNKNOWN_FIELD', `An attachment names {group} or {project} only (got ${unknown.join(', ')})`, undefined, { fields: unknown });
  }
  const named = keys.filter((key) => key === 'group' || key === 'project');
  if (named.length !== 1) throw fail(422, 'REPOSITORY_TARGET_INVALID', 'An attachment names exactly one Group or one Project', 'target');
  const type = named[0] as 'group' | 'project';
  return { type, id: checkedUuid(body[type], type) };
}

// ═══════════════════════════════ views ═══════════════════════════════

/**
 * The sync status a reader sees (CodeMap v2 section 4.1 item 4, N3): the
 * granular state and error code for a repository administrator; a uniform
 * `ready` / `stale` / `deferred_ci_load` / `unavailable` (or `pending`)
 * otherwise, never a network or fetch code.
 */
export function syncView(sync: SyncStateRow | null | undefined, opts: { administrator: boolean }): Record<string, unknown> {
  if (!sync) return { state: 'pending' };
  const uniform = sync.sync_state === 'error' ? 'unavailable' : sync.sync_state === 'syncing' ? 'pending' : sync.sync_state;
  return {
    state: opts.administrator ? sync.sync_state : uniform,
    defaultBranchResolved: sync.default_branch_resolved,
    trackedBranches: sync.tracked_branches ?? [],
    prunedBranches: sync.pruned_branches ?? [],
    lastRebuildAt: isoOrNull(sync.last_rebuild_at),
    lastCommitSha: sync.last_commit_sha,
    zeroNodeFileCount: sync.zero_node_file_count,
    branchTruncationReason: sync.branch_truncation_reason,
    ...(opts.administrator ? {
      prescanRedactedCount: sync.prescan_redacted_count, lastErrorCode: sync.last_error_code, lastErrorRedacted: sync.last_error_redacted,
    } : {}),
    updatedAt: isoOrNull(sync.updated_at),
  };
}

/** The record as the plane returns it. `exportStatus` is shown to its record authorities and administrators only. */
export function repositoryView(row: RepositoryRow, attachments: AttachmentRow[], opts: { full: boolean; administrator?: boolean; sync?: SyncStateRow | null }): Record<string, unknown> {
  return {
    id: row.id, serviceId: row.service_id, displayName: row.display_name, url: row.url, branch: row.branch,
    intervalHours: row.interval_hours, quietWindow: row.quiet_window, credentialRef: row.credential_ref,
    enabled: row.enabled, registrant: row.registrant, sourceResourceId: row.source_resource_id, state: row.state,
    // CodeMap v2 RM-1b (sections 3.1 and 4.2).
    ownerPrincipalId: row.owner_principal_id ?? null, projectId: row.project_id ?? null,
    branchMode: row.branch_mode ?? 'auto', extraBranches: row.extra_branches ?? [], releaseGlobs: row.release_globs ?? [],
    maxTrackedBranches: row.max_tracked_branches ?? MAX_TRACKED_BRANCHES_DEFAULT,
    attachments: attachments.map((a) => ({
      id: a.id, targetType: a.target_type, targetId: a.target_id, approvalId: a.approval_id, attachedAt: isoOrNull(a.attached_at),
    })),
    locked: attachments.length > 0,
    sync: syncView(opts.sync, { administrator: Boolean(opts.administrator) }),
    ...(opts.full ? { exportStatus: row.export_status, exportStatusAt: isoOrNull(row.export_status_at) } : {}),
    createdAt: isoOrNull(row.created_at), updatedAt: isoOrNull(row.updated_at), unregisteredAt: isoOrNull(row.unregistered_at),
  };
}

export function forgeHostView(row: ForgeHostRow): Record<string, unknown> {
  return {
    id: row.id, host: row.host, port: row.port, schemes: row.schemes, sshHostKey: row.ssh_host_key,
    allowPrivateAddress: row.allow_private_address, requireCredential: row.require_credential,
    providerType: row.provider_type ?? 'git', apiBaseUrl: row.api_base_url ?? null,
    declaredAt: isoOrNull(row.declared_at), updatedAt: isoOrNull(row.updated_at),
  };
}

export function forgeCredentialView(row: ForgeCredentialRow & { host?: string }): Record<string, unknown> {
  return {
    id: row.id, name: row.name, hostId: row.host_id, ...(row.host ? { host: row.host } : {}),
    allowedUrlPrefixes: row.allowed_url_prefixes, usableBy: row.usable_by.map(String),
    audienceCeiling: { groups: row.audience_ceiling_groups.map(String), projects: row.audience_ceiling_projects.map(String) },
    credentialScope: row.credential_scope ?? 'repo', providerType: row.provider_type ?? 'git', orgName: row.org_name ?? null,
    declaredAt: isoOrNull(row.declared_at), updatedAt: isoOrNull(row.updated_at),
  };
}

// ═══════════════════════════════ authority ═══════════════════════════════

export function isRepositoryAdministrator(actor: Pick<RepositoryActor, 'scopes'>): boolean {
  return scopesSatisfy(actor.scopes, 'knowledge-repositories:admin');
}

/**
 * (R), the part read from the record itself: its owner, its registrant, or
 * `knowledge-repositories:admin` (design section 3.4; CodeMap v2 section 4.2).
 * The Steward and 197 arms need the store: `recordAuthorityOf`.
 */
export function holdsRecordAuthority(actor: Pick<RepositoryActor, 'scopes' | 'accountId'>,
  record: Pick<RepositoryRow, 'registrant'> & { owner_principal_id?: string | null }): boolean {
  const account = lower(actor.accountId);
  return lower(String(record.registrant)) === account
    || (record.owner_principal_id ? lower(String(record.owner_principal_id)) === account : false)
    || isRepositoryAdministrator(actor);
}

/**
 * The 197 arm (CodeMap v2 section 4.2, B5): an `object_role_grants` row on a
 * Project with a role in `roles`, held by the Account directly or through a
 * Group it is a member of, unexpired. Empty while object-role sharing is off.
 * Parameter `$n` is the Account; `projectExpr` is SQL for the Project id.
 */
export function projectRoleCondition(accountParam: string, projectExpr: string, roles: readonly ('admin' | 'manager' | 'user')[]): string {
  if (!isObjectRoleSharingEnabled()) return 'FALSE';
  const list = roles.map((role) => `'${role}'`).join(', ');
  return `EXISTS (SELECT 1 FROM object_role_grants org
      WHERE org.object_type = 'project' AND org.object_id = ${projectExpr} AND org.role IN (${list})
        AND (org.expires_at IS NULL OR org.expires_at > now())
        AND ((org.subject_type = 'account' AND org.subject_id = ${accountParam}::uuid)
          OR (org.subject_type = 'group' AND EXISTS (SELECT 1 FROM group_members gmr
                JOIN principals grp ON grp.id = gmr.group_id AND grp.kind = 'group' AND grp.status = 'active'
               WHERE gmr.group_id = org.subject_id AND gmr.account_principal_id = ${accountParam}::uuid))))`;
}

/**
 * (R) over a record, as SQL over alias `r`: the owner, the registrant, a LIVE
 * owner of a Group the record is attached to (a Group Steward, LENSES-c), or a
 * 197 `admin`/`manager` on the record's Project. `$n` is the Account; the
 * `:admin` arm is the caller's scopes.
 */
export function recordAuthorityCondition(accountParam: string): string {
  const live = liveStewardRows({ group: null, account: `${accountParam}::uuid`, roles: "ARRAY['owner']::text[]" });
  return `(${detachRecordAuthorityCondition(accountParam)}
     OR EXISTS (SELECT 1 FROM knowledge_repository_attachments rsa JOIN (${live}) live_row ON live_row.group_id = rsa.target_id
                 WHERE rsa.repository_id = r.id AND rsa.target_type = 'group'))`;
}

/**
 * (R) for a DETACH (W142, owner ruling E995: N4 narrow): the record authority
 * WITHOUT the "Steward of any attached Group" arm, as SQL over alias `r`: the
 * owner, the registrant, or a 197 `admin`/`manager` on the record's Project.
 * A Steward detaches only its own Group's attachment, and that is the TARGET
 * authority (holdsTargetAuthority). `recordAuthorityCondition` is this plus the
 * Steward arm, so the two never drift.
 */
export function detachRecordAuthorityCondition(accountParam: string): string {
  return `(r.owner_principal_id = ${accountParam}::uuid OR r.registrant = ${accountParam}::uuid
     OR (r.project_id IS NOT NULL AND ${projectRoleCondition(accountParam, 'r.project_id', ['admin', 'manager'])}))`;
}

/** (R) for an Account, read live (the decide path and the hub hold no request scopes). */
export async function accountHoldsRecordAuthority(q: Queryable, accountId: string | null, record: Pick<RepositoryRow, 'id'>): Promise<boolean> {
  if (!accountId) return false;
  const row = (await q.query(
    `SELECT ${recordAuthorityCondition('$2')} AS ok FROM knowledge_repositories r WHERE r.id = $1`, [record.id, accountId])).rows[0];
  return Boolean(row?.ok);
}

/** (R) for a live caller: the record's own arms, `:admin`, then the Steward and 197 arms. */
export async function recordAuthorityOf(q: Queryable, actor: Pick<RepositoryActor, 'scopes' | 'accountId'>,
  record: Pick<RepositoryRow, 'id' | 'registrant'> & { owner_principal_id?: string | null }): Promise<boolean> {
  if (holdsRecordAuthority(actor, record)) return true;
  return accountHoldsRecordAuthority(q, actor.accountId, record);
}

/** (R) for a DETACH, for an Account, read live (W142/E995): no Steward-of-an-attached-Group arm. */
export async function accountHoldsDetachRecordAuthority(q: Queryable, accountId: string | null, record: Pick<RepositoryRow, 'id'>): Promise<boolean> {
  if (!accountId) return false;
  const row = (await q.query(
    `SELECT ${detachRecordAuthorityCondition('$2')} AS ok FROM knowledge_repositories r WHERE r.id = $1`, [record.id, accountId])).rows[0];
  return Boolean(row?.ok);
}

/** (R) for a DETACH, for a live caller (W142/E995): the owner, the registrant, `:admin`, then the 197 arm; never the Steward arm. */
export async function detachRecordAuthorityOf(q: Queryable, actor: Pick<RepositoryActor, 'scopes' | 'accountId'>,
  record: Pick<RepositoryRow, 'id' | 'registrant'> & { owner_principal_id?: string | null }): Promise<boolean> {
  if (holdsRecordAuthority(actor, record)) return true;
  return accountHoldsDetachRecordAuthority(q, actor.accountId, record);
}

/**
 * (T) as the store reads it, for an Account (the decide path and the hub,
 * which hold no request scopes): a Project whose owner is the Account, or a
 * Group-owned Project or a Group in which the Account holds a LIVE owner row,
 * or (CodeMap v2 section 4.2) a 197 `admin`/`manager` role on the Project.
 * The administrator arm is the caller's (an administrator login session).
 */
export async function accountHoldsTargetAuthority(q: Queryable, accountId: string, target: AttachTarget): Promise<boolean> {
  const live = liveStewardRows({ group: null, account: '$1::uuid', roles: "ARRAY['owner']::text[]" });
  if (target.type === 'group') {
    const row = (await q.query(
      `SELECT EXISTS (SELECT 1 FROM (${live}) live_row WHERE live_row.group_id = $2::uuid) AS owner
         FROM principals me WHERE me.id = $1::uuid AND me.kind = 'human' AND me.status = 'active' AND me.parent_principal_id IS NULL`,
      [accountId, target.id])).rows[0];
    return Boolean(row?.owner);
  }
  const row = (await q.query(
    `SELECT (p.owner_principal_id = $1::uuid
             OR EXISTS (SELECT 1 FROM (${live}) live_row WHERE live_row.group_id = p.owner_principal_id)
             OR ${projectRoleCondition('$1', 'p.id', ['admin', 'manager'])}) AS owner
       FROM projects p WHERE p.id = $2::uuid`, [accountId, target.id])).rows[0];
  return Boolean(row?.owner);
}

/** (T) for a live caller: the Account arm above, `projects:admin` or a Project administrator, or an administrator login session. */
export async function holdsTargetAuthority(q: Queryable, actor: RepositoryActor, target: AttachTarget): Promise<boolean> {
  if (actor.administratorSession) return true;
  if (target.type === 'project') {
    if (scopesSatisfy(actor.scopes, 'projects:admin')) return true;
    if ((await authorizationRepository.authorizedIds(actor.authorization, 'project', [target.id], 'admin')).has(target.id)) return true;
  }
  return accountHoldsTargetAuthority(q, actor.accountId, target);
}

/**
 * The records whose map an Account can read, as SQL over alias `r` (design
 * section 4.1 / N6): a member of an active relevant attached Group, or a read
 * grantee (an Account row, or a Group row it is a member of) of an attached
 * Project's compartment on the record's own Service, ONLY while the attachment
 * stays inside the record's credential audience ceiling (dormant attachments
 * confer no map read, matching KnowledgeRepositoryExport). Parameter `$n` is
 * the Account.
 */
export function readableMapCondition(accountParam: string): string {
  const ceilingActive = `(r.credential_ref IS NULL OR EXISTS (
    SELECT 1 FROM knowledge_forge_credentials fc
     WHERE fc.name = r.credential_ref
       AND ((ra.target_type = 'group' AND ra.target_id = ANY(fc.audience_ceiling_groups))
         OR (ra.target_type = 'project' AND ra.target_id = ANY(fc.audience_ceiling_projects)))))`;
  const groupRelevantAndActive = `EXISTS (
    SELECT 1 FROM services sv
     WHERE sv.id = r.service_id
       AND lower(ra.target_id::text) IN (SELECT lower(g) FROM unnest(COALESCE(sv.knowledge_relevant_groups, '{}'::text[])) g))
    AND EXISTS (SELECT 1 FROM groups g JOIN principals gp ON gp.id = g.id WHERE g.id = ra.target_id AND gp.status = 'active')`;
  return `EXISTS (SELECT 1 FROM knowledge_repository_attachments ra WHERE ra.repository_id = r.id
      AND ${ceilingActive}
      AND (
        (ra.target_type = 'group' AND ${groupRelevantAndActive}
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = ra.target_id AND gm.account_principal_id = ${accountParam}::uuid))
        OR (ra.target_type = 'project' AND (${projectReadersCondition(accountParam, 'ra.target_id', 'r.service_id')}))))`;
}

/**
 * The read-bearing Accounts of ONE explicitly attached Project (CodeMap v2
 * section 4.2, B5: STRICT repository-to-group access with 197 parity), as SQL:
 * the read rows of the Project's compartment on the record's own Service (an
 * Account row, or a Group row it is a member of), and the Accounts the
 * lifecycle exporter derives for the Project (readLifecycleProjectDerivedAccess):
 * a 197 `admin`/`manager`/`user` role, an exact `read`/`write`/`admin` grant on
 * the Project (to the Account or a Group it is in), the Project's person owner,
 * and the members of its owning Group. KnowledgeRepositoryExport.ts expands the
 * same set for the snapshot. A record's own project_id never reaches here.
 */
export function projectReadersCondition(accountParam: string, projectExpr: string, serviceExpr: string): string {
  const memberOf = (groupExpr: string) => `EXISTS (SELECT 1 FROM group_members gmp JOIN principals gpp ON gpp.id = gmp.group_id
      AND gpp.kind = 'group' AND gpp.status = 'active' WHERE gmp.group_id = ${groupExpr} AND gmp.account_principal_id = ${accountParam}::uuid)`;
  return `EXISTS (SELECT 1 FROM knowledge_compartment_grants kg
            WHERE kg.source_id = ${serviceExpr} AND kg.project_id = ${projectExpr} AND kg.operation = 'read'
              AND (kg.expires_at IS NULL OR kg.expires_at > now())
              AND ((kg.subject_type = 'user' AND kg.subject_id = ${accountParam}::uuid)
                OR (kg.subject_type = 'group' AND EXISTS (SELECT 1 FROM group_members gm2
                      WHERE gm2.group_id = kg.subject_id AND gm2.account_principal_id = ${accountParam}::uuid))))
    OR ${projectRoleCondition(accountParam, projectExpr, ['admin', 'manager', 'user'])}
    OR EXISTS (SELECT 1 FROM grants pg WHERE pg.resource_type = 'project' AND pg.resource_id = ${projectExpr}
                 AND pg.verb IN ('read', 'write', 'admin') AND (pg.expires_at IS NULL OR pg.expires_at > now())
                 AND ((pg.grantee_type = 'principal' AND pg.grantee_id = ${accountParam}::uuid)
                   OR (pg.grantee_type = 'group' AND ${memberOf('pg.grantee_id')})))
    OR EXISTS (SELECT 1 FROM projects pp WHERE pp.id = ${projectExpr}
                 AND (pp.owner_principal_id = ${accountParam}::uuid OR ${memberOf('pp.owner_principal_id')}))`;
}

// ═══════════════════════════════ the service ═══════════════════════════════

export class KnowledgeRepositoryService {
  /** The record limit per Service (design section 13.1: 200 by default, 1,000 at most). */
  recordLimit(): number {
    const raw = Number(process.env.RELAYHALL_KNOWLEDGE_REPOSITORY_LIMIT ?? KNOWLEDGE_REPOSITORY_DEFAULT_LIMIT);
    return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, KNOWLEDGE_REPOSITORY_HARD_LIMIT) : KNOWLEDGE_REPOSITORY_DEFAULT_LIMIT;
  }

  async attachmentsOf(q: Queryable, repositoryIds: string[]): Promise<Map<string, AttachmentRow[]>> {
    const out = new Map<string, AttachmentRow[]>();
    if (repositoryIds.length === 0) return out;
    const rows = (await q.query(
      `SELECT * FROM knowledge_repository_attachments WHERE repository_id = ANY($1::uuid[]) ORDER BY attached_at, id`,
      [repositoryIds])).rows as AttachmentRow[];
    for (const row of rows) {
      const list = out.get(String(row.repository_id)) ?? [];
      list.push({ ...row, id: String(row.id), repository_id: String(row.repository_id), target_id: String(row.target_id) });
      out.set(String(row.repository_id), list);
    }
    return out;
  }

  async syncStatesOf(q: Queryable, repositoryIds: string[]): Promise<Map<string, SyncStateRow>> {
    const out = new Map<string, SyncStateRow>();
    if (repositoryIds.length === 0) return out;
    for (const row of (await q.query(
      'SELECT * FROM knowledge_repository_sync_state WHERE repository_id = ANY($1::uuid[])', [repositoryIds])).rows as SyncStateRow[]) {
      out.set(String(row.repository_id), row);
    }
    return out;
  }

  /**
   * The records this actor may read (N6), newest first, optionally of one
   * Service: every record for `:admin`; otherwise the records it holds (R)
   * over, and the registered records whose map it reads.
   */
  async list(actor: RepositoryActor, filter: { serviceId?: string | null } = {}): Promise<Record<string, unknown>[]> {
    const page = await this.listPaged(actor, { serviceId: filter.serviceId, limit: KNOWLEDGE_REPOSITORY_HARD_LIMIT * 4, offset: 0 });
    return page.repositories;
  }

  /** Paginated repository list (mirrors `list` visibility & projection with explicit `total`/`hasMore`/`nextOffset`). */
  async listPaged(
    actor: RepositoryActor,
    filter: { serviceId?: string | null; limit: number; offset: number },
  ): Promise<{ repositories: Record<string, unknown>[]; total: number; hasMore: boolean; nextOffset: number | null }> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (filter.serviceId) { params.push(filter.serviceId); where.push(`r.service_id = $${params.length}::uuid`); }
    params.push(actor.accountId);
    const account = `$${params.length}`;
    if (!isRepositoryAdministrator(actor)) {
      where.push(`(${recordAuthorityCondition(account)} OR (r.state <> 'unregistered' AND ${readableMapCondition(account)}))`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;
    const rows = (await pool.query(
      `SELECT r.*, ${recordAuthorityCondition(account)} AS record_authority, COUNT(*) OVER()::int AS total_count
         FROM knowledge_repositories r ${whereSql}
        ORDER BY r.created_at DESC, r.id LIMIT ${limitParam} OFFSET ${offsetParam}`,
      [...params, filter.limit, filter.offset],
    )).rows as Array<RepositoryRow & { record_authority: boolean; total_count: number }>;
    const total = rows.length > 0
      ? Number(rows[0].total_count)
      : Number((await pool.query(`SELECT count(*)::int AS total FROM knowledge_repositories r ${whereSql}`, params)).rows[0]?.total ?? 0);
    const ids = rows.map((row) => String(row.id));
    const attachments = await this.attachmentsOf(pool, ids);
    const syncs = await this.syncStatesOf(pool, ids);
    const administrator = isRepositoryAdministrator(actor);
    const repositories = rows.map(({ record_authority: recordAuthority, total_count: _total, ...row }) =>
      repositoryView(row as RepositoryRow, attachments.get(String(row.id)) ?? [], {
        full: administrator || recordAuthority || holdsRecordAuthority(actor, row as RepositoryRow),
        administrator,
        sync: syncs.get(String(row.id)),
      }),
    );
    const nextOffset = filter.offset + repositories.length < total ? filter.offset + repositories.length : null;
    return { repositories, total, hasMore: nextOffset !== null, nextOffset };
  }

  /** One record this actor may read, else REPOSITORY_NOT_FOUND (an unknown id answers the same). */
  async readable(q: Queryable, actor: RepositoryActor, rawId: unknown, lock = false): Promise<RepositoryRow> {
    if (typeof rawId !== 'string' || !UUID.test(rawId)) throw repositoryNotFound();
    const id = lower(rawId);
    const row = (await q.query(`SELECT * FROM knowledge_repositories WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0] as RepositoryRow | undefined;
    if (!row) throw repositoryNotFound();
    if (await recordAuthorityOf(q, actor, row)) return row;
    if (row.state === 'unregistered') throw repositoryNotFound();
    const readable = (await q.query(`SELECT ${readableMapCondition('$2')} AS ok FROM knowledge_repositories r WHERE r.id = $1`, [id, actor.accountId])).rows[0];
    if (!readable?.ok) throw repositoryNotFound();
    return row;
  }

  /**
   * One record whose MAP this actor reads, else REPOSITORY_NOT_FOUND (CodeMap v2
   * section 4.2, B5 and I-6). Record authority over the record (its owner, a
   * Steward of an attached Group, a 197 admin or manager on its own project_id)
   * opens the record, never the map: a map is read only through an attachment
   * (readableMapCondition), the same set the lifecycle exporter ships as
   * grantees, so a record's project_id grants no map read on its own. Every
   * refusal answers exactly as an unknown id.
   */
  async mapReadable(q: Queryable, actor: RepositoryActor, rawId: unknown): Promise<RepositoryRow> {
    const row = await this.readable(q, actor, rawId);
    const reader = (await q.query(
      `SELECT ${readableMapCondition('$2')} AS ok FROM knowledge_repositories r WHERE r.id = $1 AND r.state <> 'unregistered'`,
      [row.id, actor.accountId])).rows[0];
    if (!reader?.ok) throw repositoryNotFound();
    return row;
  }

  async get(actor: RepositoryActor, rawId: unknown): Promise<Record<string, unknown>> {
    const row = await this.readable(pool, actor, rawId);
    const attachments = await this.attachmentsOf(pool, [row.id]);
    const sync = (await this.syncStatesOf(pool, [row.id])).get(String(row.id));
    return repositoryView(row, attachments.get(String(row.id)) ?? [], {
      full: await recordAuthorityOf(pool, actor, row), administrator: isRepositoryAdministrator(actor), sync,
    });
  }

  /** A knowledge Service the actor reads, else REPOSITORY_SERVICE_NOT_FOUND. */
  async knowledgeService(q: Queryable, actor: RepositoryActor, raw: unknown): Promise<{ id: string; relevantGroups: string[] }> {
    const id = typeof raw === 'string' && UUID.test(raw) ? lower(raw) : null;
    const row = id ? (await q.query(
      `SELECT id, knowledge_relevant_groups FROM services
        WHERE id = $1 AND knowledge_query_endpoint IS NOT NULL AND retired_at IS NULL`, [id])).rows[0] : null;
    if (!row || !(await authorizationRepository.authorizedIds(actor.authorization, 'service', [String(row.id)], 'read')).has(String(row.id))) {
      throw fail(404, 'REPOSITORY_SERVICE_NOT_FOUND', 'serviceId names no knowledge Service you can read', 'serviceId');
    }
    return { id: String(row.id), relevantGroups: (row.knowledge_relevant_groups ?? []).map((g: unknown) => lower(String(g))) };
  }

  async forgeHosts(q: Queryable): Promise<ForgeHostRow[]> {
    return (await q.query('SELECT * FROM knowledge_forge_hosts ORDER BY host, port NULLS FIRST, id')).rows
      .map((row: any) => ({ ...row, id: String(row.id), schemes: (row.schemes ?? []).map(String) }));
  }

  async forgeCredentials(q: Queryable): Promise<Array<ForgeCredentialRow & { host: string }>> {
    return (await q.query(
      `SELECT c.*, h.host FROM knowledge_forge_credentials c JOIN knowledge_forge_hosts h ON h.id = c.host_id ORDER BY c.name, c.id LIMIT 1000`)).rows
      .map((row: any) => normaliseCredential(row));
  }

  /**
   * The URL's declared host and, when named, its declared credential, checked
   * as design sections 3.3 and 7.1 bind them: the host is declared for the
   * URL's scheme and port; a credential is declared on that host, the URL lies
   * inside its prefixes and (at register and update) the actor's Account is in
   * its usableBy; no credential is named on a host that requires one.
   */
  async checkedForgeBinding(q: Queryable, input: { url: string; credentialRef: string | null; accountId: string | null }):
    Promise<{ host: ForgeHostRow; credential: (ForgeCredentialRow & { host: string }) | null }> {
    const parsed = parseGitUrl(input.url);
    const host = (await this.forgeHosts(q)).find((candidate) => hostAdmits(candidate, parsed));
    if (!host) {
      throw fail(422, 'REPOSITORY_HOST_NOT_DECLARED',
        'The URL\'s host, scheme and port are not a declared forge host: an administrator declares the host first', 'url');
    }
    if (input.credentialRef === null) {
      if (host.require_credential) {
        throw fail(422, 'REPOSITORY_CREDENTIAL_REQUIRED', 'This forge host requires a declared credential (credentialRef)', 'credentialRef');
      }
      return { host, credential: null };
    }
    const credential = (await q.query(
      `SELECT c.*, h.host FROM knowledge_forge_credentials c JOIN knowledge_forge_hosts h ON h.id = c.host_id WHERE c.name = $1`,
      [input.credentialRef])).rows.map((row: any) => normaliseCredential(row))[0];
    if (!credential || credential.host_id !== host.id || !prefixAdmits(credential.allowed_url_prefixes, input.url)) {
      throw fail(422, 'REPOSITORY_CREDENTIAL_SCOPE', 'credentialRef names no declared credential for this host whose URL prefixes admit the URL', 'credentialRef');
    }
    if (input.accountId !== null) {
      const member = (await q.query(
        'SELECT 1 FROM group_members WHERE group_id = ANY($1::uuid[]) AND account_principal_id = $2 LIMIT 1',
        [credential.usable_by, input.accountId])).rows.length > 0;
      if (!member) {
        throw fail(403, 'REPOSITORY_CREDENTIAL_NOT_USABLE', 'Your Account is not in a Group this credential is usable by', 'credentialRef');
      }
    }
    return { host, credential };
  }

  // ── register ────────────────────────────────────────────────────────────
  /**
   * The shape of a registration and everything about it the store can answer
   * before the act (CodeMap v2 section 4.2): the Owner is an active person
   * Account, the Project exists, 1..32 distinct active Groups each relevant to
   * the Service and inside the credential's audience ceiling (an empty ceiling
   * admits nothing), the branch policy. The registering STANDING is the act's
   * (`assertRegistrationStanding`), so a change request is filed by anyone the
   * door admits and decided by a holder of it.
   */
  async prepareRegister(q: Queryable, actor: RepositoryActor, raw: unknown, opts: { lockService?: boolean } = {}): Promise<{
    serviceId: string; displayName: string; url: string; branch: string | null; intervalHours: number;
    quietWindow: string | null; credentialRef: string | null; enabled: boolean; sourceResourceId: string | null;
    ownerPrincipalId: string; projectId: string; groupIds: string[]; branchMode: 'auto' | 'pinned';
    extraBranches: string[]; releaseGlobs: string[]; maxTrackedBranches: number;
  }> {
    const body = objectBody(raw);
    onlyFields(body, REGISTER_FIELDS);
    const displayName = text(body.displayName, 'displayName', 256);
    const url = checkedUrl(body.url);
    const branch = body.branch === undefined ? null : checkedBranch(body.branch);
    const intervalHours = body.intervalHours === undefined ? 24 : checkedIntervalHours(body.intervalHours);
    const quietWindow = body.quietWindow === undefined ? null : checkedQuietWindow(body.quietWindow);
    const credentialRef = body.credentialRef === undefined || body.credentialRef === null ? null : text(body.credentialRef, 'credentialRef', 70);
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') throw fail(422, 'REPOSITORY_FIELD_INVALID', 'enabled is a boolean', 'enabled');
    const enabled = body.enabled === undefined ? true : body.enabled as boolean;
    const sourceResourceId = body.sourceResourceId === undefined || body.sourceResourceId === null ? null : text(body.sourceResourceId, 'sourceResourceId', 200);
    // CodeMap v2 section 3.1: a named branch is pinned unless the mode says otherwise.
    const branchMode = body.branchMode === undefined ? (branch === null ? 'auto' : 'pinned') : checkedBranchMode(body.branchMode);
    checkedBranchPair(branchMode, branch);
    const extraBranches = body.extraBranches === undefined ? [] : checkedExtraBranches(body.extraBranches);
    const releaseGlobs = body.releaseGlobs === undefined ? [] : checkedReleaseGlobs(body.releaseGlobs);
    // The escalation above 3 is judged with the act's standing (assertRegistrationStanding); the bound here.
    const maxTrackedBranches = body.maxTrackedBranches === undefined ? MAX_TRACKED_BRANCHES_DEFAULT
      : checkedMaxTrackedBranches(body.maxTrackedBranches, true);
    // Owner + Project + Group(s) (section 4.2 item 1), each by name.
    if (body.ownerPrincipalId === undefined || body.projectId === undefined || body.groupIds === undefined) {
      throw fail(422, 'REPOSITORY_BINDING_REQUIRED',
        'A registration binds an Owner, a Project and at least one Group: ownerPrincipalId, projectId and groupIds',
        body.ownerPrincipalId === undefined ? 'ownerPrincipalId' : body.projectId === undefined ? 'projectId' : 'groupIds');
    }
    const ownerPrincipalId = checkedUuid(body.ownerPrincipalId, 'ownerPrincipalId');
    const projectId = checkedUuid(body.projectId, 'projectId');
    if (!Array.isArray(body.groupIds) || body.groupIds.length < 1 || body.groupIds.length > REGISTRATION_GROUPS_MAX) {
      throw fail(422, 'REPOSITORY_BINDING_REQUIRED', `groupIds names 1 to ${REGISTRATION_GROUPS_MAX} Groups`, 'groupIds');
    }
    const groupIds = (body.groupIds as unknown[]).map((g) => checkedUuid(g, 'groupIds'));
    if (new Set(groupIds).size !== groupIds.length) throw fail(422, 'REPOSITORY_FIELD_INVALID', 'groupIds names each Group once', 'groupIds');
    const owner = (await q.query(
      `SELECT 1 FROM principals WHERE id = $1 AND kind = 'human' AND status = 'active' AND parent_principal_id IS NULL AND NOT legacy_identity`,
      [ownerPrincipalId])).rows.length > 0;
    if (!owner) throw fail(422, 'REPOSITORY_OWNER_INVALID', 'ownerPrincipalId names no active person Account', 'ownerPrincipalId');
    if ((await q.query('SELECT 1 FROM projects WHERE id = $1', [projectId])).rows.length === 0) {
      throw fail(404, 'REPOSITORY_TARGET_NOT_FOUND', 'No such Project', 'projectId');
    }
    const service = await this.knowledgeService(q, actor, body.serviceId);
    if (opts.lockService) {
      await q.query("SELECT pg_advisory_xact_lock(hashtextextended('knowledge-repository:' || $1, 0))", [service.id]);
    }
    const binding = await this.checkedForgeBinding(q, { url, credentialRef, accountId: actor.accountId });
    for (const groupId of groupIds) {
      const active = (await q.query(
        `SELECT 1 FROM groups g JOIN principals p ON p.id = g.id WHERE g.id = $1 AND p.status = 'active'`, [groupId])).rows.length > 0;
      if (!active) throw fail(404, 'REPOSITORY_TARGET_NOT_FOUND', 'No such Group', 'groupIds');
      if (!service.relevantGroups.includes(groupId)) {
        throw fail(422, 'REPOSITORY_GROUP_NOT_RELEVANT',
          "A Group attachment needs a Group relevant to this knowledge Service: an administrator adds it to the Service's relevant Groups first", 'groupIds');
      }
      // Section 2.4 / 4.2 (B3): the ceiling is never waived, and an empty one admits no Group.
      if (binding.credential && !ceilingAdmits(binding.credential, { type: 'group', id: groupId })) {
        throw fail(422, 'REPOSITORY_CEILING',
          `The Group lies outside the audience ceiling of ${binding.credential.name}: widening a ceiling is a separate administrator declaration`, 'groupIds');
      }
    }
    const count = Number((await q.query(
      `SELECT count(*)::int AS n FROM knowledge_repositories WHERE service_id = $1 AND state <> 'unregistered'`, [service.id])).rows[0].n);
    const limit = this.recordLimit();
    if (count >= limit) {
      throw fail(409, 'REPOSITORY_LIMIT', `This knowledge Service already maps ${count} repositories, its limit`, 'serviceId', { limit });
    }
    return {
      serviceId: service.id, displayName, url, branch, intervalHours, quietWindow, credentialRef, enabled, sourceResourceId,
      ownerPrincipalId, projectId, groupIds, branchMode, extraBranches, releaseGlobs, maxTrackedBranches,
    };
  }

  /**
   * Whether an actor may register with this binding (CodeMap v2 section 4.2
   * item 1): an administrator session, or a live owner row in EVERY bound Group
   * together with authority over the Project (its person owner, a live owner of
   * its owning Group, or a 197 `admin`/`manager` role). Raising
   * maxTrackedBranches above 3 is an administrator's (FORBIDDEN_CAP_ESCALATION).
   */
  async assertRegistrationStanding(q: Queryable, actor: RepositoryActor,
    binding: { projectId: string; groupIds: string[]; maxTrackedBranches: number }): Promise<void> {
    const administrator = actor.administratorSession || Boolean(actor.scopes?.includes(ROOT_SCOPE));
    checkedMaxTrackedBranches(binding.maxTrackedBranches, administrator);
    if (administrator) return;
    for (const groupId of binding.groupIds) {
      if (!(await accountHoldsTargetAuthority(q, actor.accountId, { type: 'group', id: groupId }))) {
        throw fail(403, 'REPOSITORY_REGISTRATION_STANDING',
          'Registering a repository needs a live owner row in every bound Group and authority over the Project, or an administrator', 'groupIds');
      }
    }
    if (!(await accountHoldsTargetAuthority(q, actor.accountId, { type: 'project', id: binding.projectId }))) {
      throw fail(403, 'REPOSITORY_REGISTRATION_STANDING',
        'Registering a repository needs authority over the Project (its owner, a live owner of its owning Group, or a Project admin or manager), or an administrator',
        'projectId');
    }
  }

  async writeRegister(
    client: Queryable,
    actor: RepositoryActor,
    raw: unknown,
    options: { approvalId?: string | null; evidence?: Record<string, unknown> } = {},
  ): Promise<{ row: RepositoryRow; view: Record<string, unknown> }> {
    const prepared = await this.prepareRegister(client, actor, raw, { lockService: true });
    await this.assertRegistrationStanding(client, actor, prepared);
    const inserted = (await client.query(
      `INSERT INTO knowledge_repositories
         (service_id, display_name, url, branch, interval_hours, quiet_window, credential_ref, enabled, registrant, source_resource_id, state,
          owner_principal_id, project_id, branch_mode, extra_branches, release_globs, max_tracked_branches)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
      [prepared.serviceId, prepared.displayName, prepared.url, prepared.branch, prepared.intervalHours, prepared.quietWindow,
        prepared.credentialRef, prepared.enabled, actor.accountId, prepared.sourceResourceId,
        prepared.enabled ? 'registered' : 'disabled', prepared.ownerPrincipalId, prepared.projectId, prepared.branchMode,
        prepared.extraBranches, prepared.releaseGlobs, prepared.maxTrackedBranches])).rows[0] as RepositoryRow;
    await client.query(
      'INSERT INTO knowledge_repository_sync_state (repository_id) VALUES ($1) ON CONFLICT (repository_id) DO NOTHING', [inserted.id]);
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.register, actor: actor.audit, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: inserted.id,
      metadata: {
        serviceId: prepared.serviceId, credentialRef: prepared.credentialRef, registrant: actor.accountId,
        enabled: prepared.enabled, intervalHours: prepared.intervalHours, sourceResourceId: prepared.sourceResourceId,
        ownerPrincipalId: prepared.ownerPrincipalId, projectId: prepared.projectId, groupIds: prepared.groupIds,
        branchMode: prepared.branchMode, extraBranches: prepared.extraBranches, releaseGlobs: prepared.releaseGlobs,
        maxTrackedBranches: prepared.maxTrackedBranches,
        ...(options.approvalId ? { approvalId: options.approvalId } : {}),
        ...(options.evidence ?? {}),
      },
    }, client as any);
    // Section 4.2 item 1: one Group attachment per bound Group, in the same transaction (the store's ceiling trigger is the backstop).
    const attachments: AttachmentRow[] = [];
    for (const groupId of prepared.groupIds) {
      attachments.push(await this.writeAttachment(client, inserted, { type: 'group', id: groupId }, {
        attachedBy: actor.accountId, approvalId: options.approvalId ?? null, actor: actor.audit, direct: !options.approvalId,
        evidence: { atRegistration: true, ...(options.evidence ?? {}) },
      }));
    }
    const row = (await client.query('SELECT * FROM knowledge_repositories WHERE id = $1', [inserted.id])).rows[0] as RepositoryRow;
    const sync = (await this.syncStatesOf(client, [row.id])).get(String(row.id));
    return { row, view: repositoryView(row, attachments, { full: true, administrator: isRepositoryAdministrator(actor), sync }) };
  }

  async register(actor: RepositoryActor, raw: unknown): Promise<Record<string, unknown>> {
    if (!actor.loginSession) {
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      throw fail(403, 'BEARER_ACT_REQUIRES_SESSION',
        'Registering a knowledge repository requires a browser session or a knowledge.repository_register change request',
        undefined, { ...(typeof body.serviceId === 'string' ? { targetId: body.serviceId } : {}), change: body });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { view } = await this.writeRegister(client, actor, raw);
      await client.query('COMMIT');
      return view;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  // ── update ──────────────────────────────────────────────────────────────
  async writeUpdate(
    client: Queryable,
    actor: RepositoryActor,
    rawId: unknown,
    raw: unknown,
    options: { approvalId?: string | null; evidence?: Record<string, unknown>; checkSession?: boolean; dryRun?: boolean } = {},
  ): Promise<{ row: RepositoryRow; updated: RepositoryRow; view: Record<string, unknown>; next: Record<string, unknown> }> {
    const body = objectBody(raw);
    onlyFields(body, UPDATE_FIELDS);
    if (Object.keys(body).length === 0) throw fail(422, 'REPOSITORY_FIELD_INVALID', `An update names at least one of ${UPDATE_FIELDS.join(', ')}`);
    if (true) {
      const row = await this.readable(client, actor, rawId, !options.dryRun);
      if (!(await recordAuthorityOf(client, actor, row))) {
        throw fail(403, 'REPOSITORY_NOT_REGISTRANT',
          'Only the owner, the registrant, a Steward of an attached Group, a Project admin or manager, or a knowledge-repositories administrator changes this record');
      }
      if (options.checkSession && !actor.loginSession) {
        throw fail(403, 'BEARER_ACT_REQUIRES_SESSION',
          'Updating a knowledge repository requires a browser session or a knowledge.repository_update change request',
          undefined, { targetId: row.id, change: body });
      }
      if (row.state === 'unregistered') throw fail(409, 'REPOSITORY_UNREGISTERED', 'This knowledge repository is unregistered');
      const next = {
        display_name: body.displayName === undefined ? row.display_name : text(body.displayName, 'displayName', 256),
        interval_hours: body.intervalHours === undefined ? row.interval_hours : checkedIntervalHours(body.intervalHours),
        quiet_window: body.quietWindow === undefined ? row.quiet_window : checkedQuietWindow(body.quietWindow),
        enabled: row.enabled,
        url: body.url === undefined ? row.url : checkedUrl(body.url),
        branch: body.branch === undefined ? row.branch : checkedBranch(body.branch),
        credential_ref: body.credentialRef === undefined ? row.credential_ref
          : body.credentialRef === null ? null : text(body.credentialRef, 'credentialRef', 70),
        // CodeMap v2 section 3.1 (CQ2): the branch policy. branchMode locks with url/branch once attached;
        // the three others stay governable (section 4.1 item 3).
        // A branch named without a mode pins it (as at registration); clearing it returns to the forge default.
        branch_mode: body.branchMode !== undefined ? checkedBranchMode(body.branchMode)
          : body.branch !== undefined ? (body.branch === null ? 'auto' as const : 'pinned' as const) : (row.branch_mode ?? 'auto'),
        extra_branches: body.extraBranches === undefined ? (row.extra_branches ?? []) : checkedExtraBranches(body.extraBranches),
        release_globs: body.releaseGlobs === undefined ? (row.release_globs ?? []) : checkedReleaseGlobs(body.releaseGlobs),
        max_tracked_branches: body.maxTrackedBranches === undefined ? (row.max_tracked_branches ?? MAX_TRACKED_BRANCHES_DEFAULT)
          : checkedMaxTrackedBranches(body.maxTrackedBranches, actor.administratorSession || isRepositoryAdministrator(actor)),
      };
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') throw fail(422, 'REPOSITORY_FIELD_INVALID', 'enabled is a boolean', 'enabled');
        next.enabled = body.enabled;
      }
      if (body.branch !== undefined || body.branchMode !== undefined) checkedBranchPair(next.branch_mode, next.branch);
      const lockedChanged = (next.url !== row.url || next.branch !== row.branch || next.credential_ref !== row.credential_ref
        || next.branch_mode !== (row.branch_mode ?? 'auto'));
      if (lockedChanged) {
        if (await this.isLocked(client, row.id)) {
          throw fail(422, 'REPOSITORY_LOCKED',
            'url, branch, credentialRef and branchMode are immutable once the record is attached or has a pending attach request: detach it from every target, or register a new record',
            LOCKED_FIELDS.find((field) => (field === 'credentialRef' ? next.credential_ref !== row.credential_ref
              : field === 'url' ? next.url !== row.url : field === 'branch' ? next.branch !== row.branch
                : next.branch_mode !== (row.branch_mode ?? 'auto'))));
        }
        await this.checkedForgeBinding(client, { url: next.url, credentialRef: next.credential_ref, accountId: actor.accountId });
      }
      if (options.dryRun) {
        return { row, updated: row, view: {}, next };
      }
      const attached = (await this.attachmentsOf(client, [row.id])).get(row.id) ?? [];
      const state: RepositoryState = !next.enabled ? 'disabled' : attached.length > 0 ? 'active' : 'registered';
      const updated = (await client.query(
        `UPDATE knowledge_repositories
            SET display_name = $2, interval_hours = $3, quiet_window = $4, enabled = $5, url = $6, branch = $7,
                credential_ref = $8, state = $9, branch_mode = $10, extra_branches = $11, release_globs = $12,
                max_tracked_branches = $13, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [row.id, next.display_name, next.interval_hours, next.quiet_window, next.enabled, next.url, next.branch, next.credential_ref, state,
          next.branch_mode, next.extra_branches, next.release_globs, next.max_tracked_branches])).rows[0] as RepositoryRow;
      const changed = Object.keys(body).filter((key) => {
        const column = ({ displayName: 'display_name', intervalHours: 'interval_hours', quietWindow: 'quiet_window', enabled: 'enabled',
          url: 'url', branch: 'branch', credentialRef: 'credential_ref', branchMode: 'branch_mode', extraBranches: 'extra_branches',
          releaseGlobs: 'release_globs', maxTrackedBranches: 'max_tracked_branches' } as Record<string, keyof RepositoryRow>)[key];
        return JSON.stringify((row as any)[column]) !== JSON.stringify((updated as any)[column]);
      }).sort();
      await auditService.record({
        action: KNOWLEDGE_REPOSITORY_AUDIT.update, actor: actor.audit, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: row.id,
        metadata: {
          fields: changed, state, enabled: next.enabled,
          ...(options.approvalId ? { approvalId: options.approvalId } : {}),
          ...(options.evidence ?? {}),
        },
      }, client as any);
      const sync = (await this.syncStatesOf(client, [row.id])).get(String(row.id));
      return { row, updated, view: repositoryView(updated, attached, { full: true, administrator: isRepositoryAdministrator(actor), sync }), next };
    }
  }

  async update(actor: RepositoryActor, rawId: unknown, raw: unknown): Promise<Record<string, unknown>> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { view } = await this.writeUpdate(client, actor, rawId, raw, { checkSession: true });
      await client.query('COMMIT');
      return view;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** Design section 3.5: an attachment, or a pending attach request, freezes url, branch and credentialRef. */
  async isLocked(q: Queryable, repositoryId: string): Promise<boolean> {
    const row = (await q.query(
      `SELECT EXISTS (SELECT 1 FROM knowledge_repository_attachments WHERE repository_id = $1)
           OR EXISTS (SELECT 1 FROM approval_change_objects WHERE target_type = 'knowledge.repository_attach' AND pending
                        AND split_part(object_id, ':', 1) = $1::text) AS locked`, [repositoryId])).rows[0];
    return Boolean(row?.locked);
  }

  // ── attach ──────────────────────────────────────────────────────────────

  /**
   * The checks every attach runs, at a direct attach, at filing and again at
   * decide (design sections 3.4 and 4.3): the record is not unregistered and
   * not already attached there; the target exists; a Group is relevant to the
   * record's Service; a private record's target lies inside its credential's
   * audience ceiling; a credential-less record's host does not require one.
   * Returns the refusal, or null.
   */
  async attachProblem(q: Queryable, record: RepositoryRow, target: AttachTarget): Promise<KnowledgeRepositoryError | null> {
    if (record.state === 'unregistered') return fail(409, 'REPOSITORY_UNREGISTERED', 'This knowledge repository is unregistered');
    const exists = (await q.query(
      target.type === 'group'
        ? `SELECT 1 FROM groups g JOIN principals p ON p.id = g.id WHERE g.id = $1 AND p.status = 'active'`
        : 'SELECT 1 FROM projects WHERE id = $1', [target.id])).rows.length > 0;
    if (!exists) return fail(404, 'REPOSITORY_TARGET_NOT_FOUND', `No such ${target.type === 'group' ? 'Group' : 'Project'}`, target.type);
    const already = (await q.query(
      'SELECT 1 FROM knowledge_repository_attachments WHERE repository_id = $1 AND target_type = $2 AND target_id = $3',
      [record.id, target.type, target.id])).rows.length > 0;
    if (already) return fail(409, 'REPOSITORY_ALREADY_ATTACHED', `This repository is already attached to that ${target.type === 'group' ? 'Group' : 'Project'}`, target.type);
    if (target.type === 'group') {
      const relevant = (await q.query(
        `SELECT 1 FROM services WHERE id = $1 AND $2::text IN (SELECT lower(g) FROM unnest(COALESCE(knowledge_relevant_groups, '{}'::text[])) g)`,
        [record.service_id, target.id])).rows.length > 0;
      if (!relevant) {
        return fail(422, 'REPOSITORY_GROUP_NOT_RELEVANT',
          "A Group attachment needs a Group relevant to this knowledge Service: an administrator adds it to the Service's relevant Groups first", 'group');
      }
    }
    try {
      const binding = await this.checkedForgeBinding(q, { url: record.url, credentialRef: record.credential_ref, accountId: null });
      if (binding.credential && !ceilingAdmits(binding.credential, target)) {
        return fail(422, 'REPOSITORY_CEILING',
          `The target lies outside the audience ceiling of ${binding.credential.name}: widening a ceiling is a separate administrator declaration`, target.type);
      }
    } catch (e) {
      if (e instanceof KnowledgeRepositoryError) return e;
      throw e;
    }
    return null;
  }

  /** Write one attachment, in the caller's transaction, after every check passed. */
  async writeAttachment(client: Queryable, record: RepositoryRow, target: AttachTarget, input: {
    attachedBy: string; approvalId: string | null; actor: AuditActor; direct: boolean; evidence?: Record<string, unknown>;
  }): Promise<AttachmentRow> {
    const attachment = (await client.query(
      `INSERT INTO knowledge_repository_attachments (repository_id, target_type, target_id, approval_id, attached_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [record.id, target.type, target.id, input.approvalId, input.attachedBy])).rows[0] as AttachmentRow;
    if (record.enabled && record.state !== 'active') {
      await client.query(`UPDATE knowledge_repositories SET state = 'active', updated_at = now() WHERE id = $1`, [record.id]);
    }
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.attachDecide, actor: input.actor, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: record.id,
      metadata: {
        decision: 'approve', direct: input.direct, attachmentId: String(attachment.id), targetType: target.type, targetId: target.id,
        approvalId: input.approvalId, credentialRef: record.credential_ref, ...(input.evidence ?? {}),
      },
    }, client as any);
    return { ...attachment, id: String(attachment.id) };
  }

  /** A login session holding BOTH authorities attaches directly, with a step-up bound to the record. */
  async attachDirect(actor: RepositoryActor, rawId: unknown, raw: unknown): Promise<Record<string, unknown>> {
    const body = objectBody(raw);
    const target = parseAttachTarget(body, ['stepUpToken']);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const record = await this.readable(client, actor, rawId, true);
      if (!actor.loginSession) {
        throw fail(403, 'REPOSITORY_ATTACH_REQUIRES_SESSION',
          'A direct attach is a login-session act; a Connector or Agent files a knowledge.repository_attach change request');
      }
      const record_ = await recordAuthorityOf(client, actor, record);
      const target_ = await holdsTargetAuthority(client, actor, target);
      if (!record_ || !target_) {
        throw fail(403, 'REPOSITORY_ATTACH_NEEDS_BOTH_AUTHORITIES',
          'An attach needs the authority over the record (its owner, registrant, a Steward of an attached Group, a Project admin or manager, or an administrator) AND over the target; file a knowledge.repository_attach change request for the other side to decide',
          undefined, { recordAuthority: record_, targetAuthority: target_ });
      }
      const problem = await this.attachProblem(client, record, target);
      if (problem) throw problem;
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.attach, targetId: record.id,
      });
      const attachment = await this.writeAttachment(client, record, target, {
        attachedBy: actor.accountId, approvalId: null, actor: actor.audit, direct: true,
        evidence: { stepUp: { tokenId: stepUp.tokenId, method: stepUp.method } },
      });
      await client.query('COMMIT');
      return { attachment: { id: attachment.id, targetType: target.type, targetId: target.id, attachedAt: isoOrNull(attachment.attached_at) } };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  // ── detach ──────────────────────────────────────────────────────────────
  async writeDetach(
    client: Queryable,
    actor: RepositoryActor,
    rawId: unknown,
    rawAttachmentId: unknown,
    options: { approvalId?: string | null; evidence?: Record<string, unknown>; checkSession?: boolean } = {},
  ): Promise<{ detached: { id: string; targetType: 'group' | 'project'; targetId: string }; remaining: number }> {
    if (true) {
      // Design section 3.4: either authority detaches, directly. The target's
      // authority holder may not read the map (a Project owner is not a
      // compartment grantee by ownership), so that authority is read on the
      // attachment itself; anyone else meets the record's own concealment.
      // W142 (owner ruling E995, N4 narrow): for a detach the record authority
      // has no Steward-of-an-attached-Group arm, so a Steward of Group A detaches
      // A's own attachment (the target authority) and never Group B's.
      const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
      const attachmentId = typeof rawAttachmentId === 'string' && UUID.test(rawAttachmentId) ? lower(rawAttachmentId) : null;
      const attachment = id && attachmentId ? (await client.query(
        'SELECT * FROM knowledge_repository_attachments WHERE id = $1 AND repository_id = $2 FOR UPDATE', [attachmentId, id])).rows[0] as AttachmentRow | undefined : undefined;
      const target: AttachTarget | null = attachment ? { type: attachment.target_type, id: String(attachment.target_id) } : null;
      const viaTarget = target ? await holdsTargetAuthority(client, actor, target) : false;
      const record = viaTarget
        ? (await client.query('SELECT * FROM knowledge_repositories WHERE id = $1 FOR UPDATE', [id])).rows[0] as RepositoryRow
        : await this.readable(client, actor, rawId, true);
      if (!attachment || !target) throw fail(404, 'REPOSITORY_ATTACHMENT_NOT_FOUND', 'No such attachment of this repository');
      if (!viaTarget && !(await detachRecordAuthorityOf(client, actor, record))) {
        throw fail(403, 'REPOSITORY_DETACH_NEEDS_AUTHORITY',
          "A detach needs the authority over that Group or Project, or the repository's owner, registrant, a Project admin or manager, or an administrator");
      }
      if (options.checkSession && !actor.loginSession) {
        throw fail(403, 'BEARER_ACT_REQUIRES_SESSION',
          'Detaching a knowledge repository requires a browser session or a knowledge.repository_detach change request',
          undefined, { targetId: record.id, change: { attachmentId: String(attachment.id), [target.type]: target.id } });
      }
      await client.query('DELETE FROM knowledge_repository_attachments WHERE id = $1', [attachment.id]);
      const remaining = Number((await client.query(
        'SELECT count(*)::int AS n FROM knowledge_repository_attachments WHERE repository_id = $1', [record.id])).rows[0].n);
      if (remaining === 0 && record.state === 'active') {
        await client.query(`UPDATE knowledge_repositories SET state = 'registered', updated_at = now() WHERE id = $1`, [record.id]);
      }
      await auditService.record({
        action: KNOWLEDGE_REPOSITORY_AUDIT.detach, actor: actor.audit, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: record.id,
        metadata: {
          attachmentId: String(attachment.id), targetType: target.type, targetId: target.id, remaining,
          ...(options.approvalId ? { approvalId: options.approvalId } : {}),
          ...(options.evidence ?? {}),
        },
      }, client as any);
      return { detached: { id: String(attachment.id), targetType: target.type, targetId: target.id }, remaining };
    }
  }

  async detach(actor: RepositoryActor, rawId: unknown, rawAttachmentId: unknown): Promise<Record<string, unknown>> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.writeDetach(client, actor, rawId, rawAttachmentId, { checkSession: true });
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  // ── unregister ──────────────────────────────────────────────────────────

  /** Unregister in the caller's transaction: the record becomes terminal and its attachments go (the map leaves the snapshot). */
  async writeUnregister(client: Queryable, record: RepositoryRow, input: { actor: AuditActor; approvalId: string | null; evidence?: Record<string, unknown> }):
    Promise<{ detached: number }> {
    const detached = (await client.query('DELETE FROM knowledge_repository_attachments WHERE repository_id = $1 RETURNING id', [record.id])).rows.length;
    await client.query(
      `UPDATE knowledge_repositories SET state = 'unregistered', unregistered_at = now(), updated_at = now() WHERE id = $1`, [record.id]);
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.unregister, actor: input.actor, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: record.id,
      metadata: { serviceId: record.service_id, detached, approvalId: input.approvalId, ...(input.evidence ?? {}) },
    }, client as any);
    return { detached };
  }

  async unregisterDirect(actor: RepositoryActor, rawId: unknown, raw: unknown): Promise<Record<string, unknown>> {
    const body = objectBody(raw);
    onlyFields(body, ['stepUpToken']);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const record = await this.readable(client, actor, rawId, true);
      if (!actor.loginSession) {
        throw fail(403, 'REPOSITORY_UNREGISTER_REQUIRES_SESSION',
          'Unregistering is a login-session act with a step-up; a Connector or Agent files a knowledge.repository_unregister change request');
      }
      if (!(await recordAuthorityOf(client, actor, record))) {
        throw fail(403, 'REPOSITORY_NOT_REGISTRANT',
          'Only the owner, the registrant, a Steward of an attached Group, a Project admin or manager, or a knowledge-repositories administrator unregisters this record');
      }
      if (record.state === 'unregistered') throw fail(409, 'REPOSITORY_UNREGISTERED', 'This knowledge repository is already unregistered');
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.unregister, targetId: record.id,
      });
      const result = await this.writeUnregister(client, record, {
        actor: actor.audit, approvalId: null, evidence: { stepUp: { tokenId: stepUp.tokenId, method: stepUp.method } },
      });
      await client.query('COMMIT');
      return { id: record.id, state: 'unregistered', detached: result.detached };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  // ── Rebuild now (CodeMap v2 sections 4.3 and 5.5, CQ4) ───────────────────

  /**
   * The refusal a rebuild meets before any step-up is spent, or null: the
   * record is registered and enabled, nothing is queued for it yet (one queued
   * or running rebuild per repository, 409 REBUILD_ALREADY_QUEUED), and fewer
   * than REBUILD_DAILY_LIMIT manual rebuilds ran today, UTC (429
   * REBUILD_DAILY_LIMIT_EXCEEDED). The queue is read from the record's own
   * audit rows and its sync projection: a rebuild is queued from its request
   * until the CodeMap service reports a rebuild at or after it.
   */
  async rebuildProblem(q: Queryable, record: RepositoryRow): Promise<KnowledgeRepositoryError | null> {
    if (record.state === 'unregistered') return fail(409, 'REPOSITORY_UNREGISTERED', 'This knowledge repository is unregistered');
    if (!record.enabled || record.state === 'disabled') return fail(409, 'REPOSITORY_DISABLED', 'This knowledge repository is disabled: enable it first');
    const row = (await q.query(
      `SELECT (SELECT max(occurred_at) FROM audit_events
                WHERE action = $2 AND resource_type = $3 AND resource_id = $1::text AND outcome = 'success') AS last_request,
              (SELECT count(*)::int FROM audit_events
                WHERE action = $2 AND resource_type = $3 AND resource_id = $1::text AND outcome = 'success'
                  AND occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS today,
              s.sync_state, s.last_rebuild_at
         FROM (SELECT 1) one LEFT JOIN knowledge_repository_sync_state s ON s.repository_id = $1::uuid`,
      [record.id, KNOWLEDGE_REPOSITORY_AUDIT.rebuild, KNOWLEDGE_REPOSITORY_RESOURCE_TYPE])).rows[0] ?? {};
    if (row.last_request && ['pending', 'syncing', 'deferred_ci_load'].includes(String(row.sync_state ?? 'pending'))
      && (!row.last_rebuild_at || new Date(row.last_rebuild_at).getTime() < new Date(row.last_request).getTime())) {
      return fail(409, 'REBUILD_ALREADY_QUEUED', 'A rebuild of this repository is already queued or running');
    }
    if (Number(row.today ?? 0) >= REBUILD_DAILY_LIMIT) {
      return fail(429, 'REBUILD_DAILY_LIMIT_EXCEEDED', `This repository was rebuilt by hand ${REBUILD_DAILY_LIMIT} times today (UTC)`, undefined,
        { limit: REBUILD_DAILY_LIMIT });
    }
    return null;
  }

  /**
   * Queue the rebuild in the caller's transaction: the sync projection goes to
   * `pending` (the CodeMap service picks it up and reports back), and the act
   * is audited. The core runs nothing (it holds no mirror and no forge secret).
   */
  async writeRebuild(client: Queryable, record: RepositoryRow, input: { actor: AuditActor; approvalId: string | null; evidence?: Record<string, unknown> }):
    Promise<{ repositoryId: string; syncState: 'pending'; requestedAt: string }> {
    const synced = (await client.query(
      `INSERT INTO knowledge_repository_sync_state (repository_id, sync_state) VALUES ($1, 'pending')
       ON CONFLICT (repository_id) DO UPDATE SET sync_state = 'pending', updated_at = now()
       RETURNING updated_at`, [record.id])).rows[0];
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.rebuild, actor: input.actor, resourceType: KNOWLEDGE_REPOSITORY_RESOURCE_TYPE, resourceId: record.id,
      metadata: { serviceId: record.service_id, approvalId: input.approvalId, ...(input.evidence ?? {}) },
    }, client as any);
    return { repositoryId: record.id, syncState: 'pending', requestedAt: new Date(synced.updated_at).toISOString() };
  }

  /**
   * POST /knowledge-repositories/:id/rebuild: a login session holding (R) over
   * the record, with a step-up bound to (`knowledge.repository.rebuild`, id) —
   * the CS-1..5 hand-off binds the same pair. A Connector or Agent files a
   * `knowledge.repository_rebuild` change request instead (E700, Q2 A).
   */
  async rebuildDirect(actor: RepositoryActor, rawId: unknown, raw: unknown): Promise<Record<string, unknown>> {
    const body = objectBody(raw ?? {});
    onlyFields(body, ['stepUpToken']);
    return this.inTransaction(async (client) => {
      const record = await this.readable(client, actor, rawId, true);
      if (!actor.loginSession) {
        throw fail(403, 'REPOSITORY_REBUILD_REQUIRES_SESSION',
          'Rebuild now is a login-session act with a step-up; a Connector or Agent files a knowledge.repository_rebuild change request',
          undefined, { targetId: record.id, change: {} });
      }
      if (!(await recordAuthorityOf(client, actor, record))) {
        throw fail(403, 'REPOSITORY_REBUILD_NEEDS_AUTHORITY',
          'Only the owner, the registrant, a Steward of an attached Group, a Project admin or manager, or an administrator rebuilds this map');
      }
      const problem = await this.rebuildProblem(client, record);
      if (problem) throw problem;
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.rebuild, targetId: record.id,
      });
      const rebuild = await this.writeRebuild(client, record, {
        actor: actor.audit, approvalId: null, evidence: { stepUp: { tokenId: stepUp.tokenId, method: stepUp.method } },
      });
      return { rebuild, _serviceId: record.service_id };
    }).then(({ rebuild, _serviceId }) => {
      import('./CodeMapRelayService').then(({ codeMapRelayService }) => {
        codeMapRelayService.triggerRebuild(_serviceId, rebuild.repositoryId).catch(() => {});
      }).catch(() => {});
      return { rebuild };
    });
  }

  // ── org connector discovery (CodeMap v2 section 4.2, B5) ─────────────────

  /**
   * POST /knowledge-repositories/forge-credentials/:id/discover: list an org
   * connector's repositories. Only a caller whose Account is in the
   * credential's usableBy (an empty usableBy admits nobody) or an administrator
   * login session holding `:admin`; only an `org` credential whose host
   * declares an https API base. The listing itself runs inside the CodeMap
   * extension, the one place the sealed forge credential lives, behind the
   * host's SSRF pinning (no redirects): until that wire exists (slice RM-5)
   * the core answers 503 CODEMAP_EXTENSION_NOT_ENABLED after every check.
   */
  async discover(actor: RepositoryActor, rawId: unknown, rawBody?: unknown): Promise<Record<string, unknown>> {
    const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
    const credentialRow = id ? (await pool.query(
      `SELECT c.*, h.host, h.port, h.schemes, h.ssh_host_key, h.allow_private_address, h.provider_type AS host_provider_type,
              h.api_base_url AS host_api_base_url
       FROM knowledge_forge_credentials c
       JOIN knowledge_forge_hosts h ON h.id = c.host_id WHERE c.id = $1`, [id])).rows[0] : undefined;
    if (!credentialRow) throw fail(404, 'FORGE_CREDENTIAL_NOT_FOUND', 'No such forge credential declaration');
    const credential = normaliseCredential(credentialRow);
    const administrator = actor.loginSession && actor.administratorSession && isRepositoryAdministrator(actor);
    const usable = credential.usable_by.length > 0 && (await pool.query(
      'SELECT 1 FROM group_members WHERE group_id = ANY($1::uuid[]) AND account_principal_id = $2 LIMIT 1',
      [credential.usable_by, actor.accountId])).rows.length > 0;
    if (!administrator && !usable) {
      throw fail(403, 'FORGE_DISCOVER_NOT_USABLE', 'Your Account is not in a Group this credential is usable by');
    }
    if (credential.credential_scope !== 'org') {
      throw fail(422, 'FORGE_DISCOVER_REQUIRES_ORG_CREDENTIAL', 'Discovery lists an organisation: this credential is declared for one repository');
    }
    if (!credentialRow.host_api_base_url) {
      throw fail(422, 'FORGE_DISCOVER_NO_API_BASE', "The credential's forge host declares no API base URL");
    }
    const bodyObj = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : {};
    const serviceId = typeof bodyObj.serviceId === 'string' && UUID.test(bodyObj.serviceId) ? lower(bodyObj.serviceId) : null;
    const { codeMapRelayService } = await import('./CodeMapRelayService');
    return codeMapRelayService.discover(serviceId, {
      credentialName: String(credentialRow.credential_name),
      orgName: String(credentialRow.org_name ?? ''),
      providerType: String(credentialRow.provider_type || credentialRow.host_provider_type || 'gitea'),
      forgeHost: {
        host: credentialRow.host,
        port: credentialRow.port,
        schemes: credentialRow.schemes,
        sshHostKey: credentialRow.ssh_host_key,
        allowPrivateAddress: Boolean(credentialRow.allow_private_address),
        apiBaseUrl: credentialRow.host_api_base_url,
      },
    });
  }

  // ── declarations (design section 3.3) ─────────────────────────────────

  private assertDeclarer(actor: RepositoryActor): void {
    if (!actor.loginSession || !actor.administratorSession || !isRepositoryAdministrator(actor)) {
      throw fail(403, 'FORGE_DECLARATION_REQUIRES_ADMINISTRATOR',
        'Declaring a forge host or credential is an administrator login-session act with a step-up; bearers never perform it');
    }
  }

  async declareHost(actor: RepositoryActor, raw: unknown): Promise<Record<string, unknown>> {
    this.assertDeclarer(actor);
    const body = objectBody(raw);
    onlyFields(body, [...HOST_FIELDS, 'stepUpToken']);
    const host = checkedHostFields(body, null);
    return this.inTransaction(async (client) => {
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.hostDeclare, targetId: host.host,
      });
      let row: ForgeHostRow;
      try {
        row = (await client.query(
          `INSERT INTO knowledge_forge_hosts (host, port, schemes, ssh_host_key, allow_private_address, require_credential, declared_by,
                                             provider_type, api_base_url)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
          [host.host, host.port, host.schemes, host.sshHostKey, host.allowPrivateAddress, host.requireCredential, actor.accountId,
            host.providerType, host.apiBaseUrl])).rows[0];
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw fail(409, 'FORGE_HOST_DECLARED', 'This host and port are already declared', 'host');
        throw e;
      }
      await auditService.record({
        action: KNOWLEDGE_REPOSITORY_AUDIT.hostDeclare, actor: actor.audit, resourceType: KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE, resourceId: String(row.id),
        metadata: { ...forgeHostView(row), stepUp: { tokenId: stepUp.tokenId, method: stepUp.method } },
      }, client);
      return forgeHostView(row);
    });
  }

  async changeHost(actor: RepositoryActor, rawId: unknown, raw: unknown): Promise<Record<string, unknown>> {
    this.assertDeclarer(actor);
    const body = objectBody(raw);
    onlyFields(body, [...HOST_FIELDS.filter((field) => field !== 'host' && field !== 'port'), 'stepUpToken']);
    return this.inTransaction(async (client) => {
      const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
      const before = id ? (await client.query('SELECT * FROM knowledge_forge_hosts WHERE id = $1 FOR UPDATE', [id])).rows[0] as ForgeHostRow | undefined : undefined;
      if (!before) throw fail(404, 'FORGE_HOST_NOT_FOUND', 'No such forge host declaration');
      const next = checkedHostFields(body, before);
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.hostChange, targetId: String(before.id),
      });
      const row = (await client.query(
        `UPDATE knowledge_forge_hosts SET schemes = $2, ssh_host_key = $3, allow_private_address = $4, require_credential = $5,
                provider_type = $6, api_base_url = $7, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [before.id, next.schemes, next.sshHostKey, next.allowPrivateAddress, next.requireCredential, next.providerType, next.apiBaseUrl])).rows[0] as ForgeHostRow;
      await auditService.record({
        action: KNOWLEDGE_REPOSITORY_AUDIT.hostChange, actor: actor.audit, resourceType: KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE, resourceId: String(row.id),
        metadata: { before: forgeHostView(before), after: forgeHostView(row), stepUp: { tokenId: stepUp.tokenId, method: stepUp.method } },
      }, client);
      return forgeHostView(row);
    });
  }

  async declareCredential(actor: RepositoryActor, raw: unknown): Promise<Record<string, unknown>> {
    this.assertDeclarer(actor);
    const body = objectBody(raw);
    onlyFields(body, [...CREDENTIAL_FIELDS, 'stepUpToken']);
    const name = checkedCredentialName(body.name);
    return this.inTransaction(async (client) => {
      const fields = await checkedCredentialFields(client, body, null);
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.credentialDeclare, targetId: name,
      });
      let row: any;
      try {
        row = (await client.query(
          `INSERT INTO knowledge_forge_credentials (name, host_id, allowed_url_prefixes, usable_by, audience_ceiling_groups, audience_ceiling_projects, declared_by,
                                                   credential_scope, provider_type, org_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
          [name, fields.hostId, fields.allowedUrlPrefixes, fields.usableBy, fields.ceilingGroups, fields.ceilingProjects, actor.accountId,
            fields.credentialScope, fields.providerType, fields.orgName])).rows[0];
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw fail(409, 'FORGE_CREDENTIAL_DECLARED', 'A credential reference with this name is already declared', 'name');
        throw e;
      }
      const view = forgeCredentialView(normaliseCredential({ ...row, host: fields.host }));
      await auditService.record({
        action: KNOWLEDGE_REPOSITORY_AUDIT.credentialDeclare, actor: actor.audit, resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE, resourceId: String(row.id),
        metadata: { ...view, stepUp: { tokenId: stepUp.tokenId, method: stepUp.method } },
      }, client);
      return view;
    });
  }

  /**
   * Change a credential reference (design section 3.4: "Widening a ceiling is a
   * separate administrator declaration with step-up and its own audit event,
   * never part of an attach"). The name never changes, and while a record
   * names it the host and URL prefixes stay as they are (those records' URLs
   * are bound to them).
   */
  async changeCredential(actor: RepositoryActor, rawId: unknown, raw: unknown): Promise<Record<string, unknown>> {
    this.assertDeclarer(actor);
    const body = objectBody(raw);
    onlyFields(body, [...CREDENTIAL_FIELDS.filter((field) => field !== 'name'), 'stepUpToken']);
    return this.inTransaction(async (client) => {
      const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
      const beforeRow = id ? (await client.query(
        `SELECT c.*, h.host FROM knowledge_forge_credentials c JOIN knowledge_forge_hosts h ON h.id = c.host_id WHERE c.id = $1 FOR UPDATE OF c`, [id])).rows[0] : undefined;
      if (!beforeRow) throw fail(404, 'FORGE_CREDENTIAL_NOT_FOUND', 'No such forge credential declaration');
      const before = normaliseCredential(beforeRow);
      const fields = await checkedCredentialFields(client, body, before);
      if (fields.hostId !== before.host_id || fields.allowedUrlPrefixes.join('\n') !== before.allowed_url_prefixes.join('\n')) {
        const named = (await client.query(
          `SELECT url FROM knowledge_repositories WHERE credential_ref = $1 AND state <> 'unregistered'`, [before.name])).rows.map((row: any) => String(row.url));
        const orphaned = fields.hostId !== before.host_id ? named : named.filter((url) => !prefixAdmits(fields.allowedUrlPrefixes, url));
        if (orphaned.length > 0) {
          throw fail(409, 'FORGE_CREDENTIAL_IN_USE', `${orphaned.length} registered repositories name this credential under its current host and prefixes`, 'allowedUrlPrefixes', { records: orphaned.length });
        }
      }
      const stepUp = await stepUpService.consume(client, {
        token: typeof body.stepUpToken === 'string' ? body.stepUpToken : '', principalId: actor.principalId,
        action: KNOWLEDGE_REPOSITORY_STEP_UP.credentialChange, targetId: before.id,
      });
      const row = (await client.query(
        `UPDATE knowledge_forge_credentials SET host_id = $2, allowed_url_prefixes = $3, usable_by = $4, audience_ceiling_groups = $5,
                audience_ceiling_projects = $6, credential_scope = $7, provider_type = $8, org_name = $9, updated_at = now() WHERE id = $1 RETURNING *`,
        [before.id, fields.hostId, fields.allowedUrlPrefixes, fields.usableBy, fields.ceilingGroups, fields.ceilingProjects,
          fields.credentialScope, fields.providerType, fields.orgName])).rows[0];
      const after = normaliseCredential({ ...row, host: fields.host });
      const widened = {
        groups: after.audience_ceiling_groups.filter((g) => !before.audience_ceiling_groups.includes(g)),
        projects: after.audience_ceiling_projects.filter((p) => !before.audience_ceiling_projects.includes(p)),
      };
      await auditService.record({
        action: KNOWLEDGE_REPOSITORY_AUDIT.credentialChange, actor: actor.audit, resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE, resourceId: before.id,
        metadata: {
          before: forgeCredentialView(before), after: forgeCredentialView(after),
          ceilingWidened: widened.groups.length > 0 || widened.projects.length > 0, widened,
          stepUp: { tokenId: stepUp.tokenId, method: stepUp.method },
        },
      }, client);
      return forgeCredentialView(after);
    });
  }

  // ── F2-MAIN T2b: forge declaration prepare/write seams for change requests ──

  async prepareDeclareHost(q: Queryable, raw: Record<string, unknown>): Promise<{
    host: string; port: number | null; schemes: string[]; sshHostKey: string | null;
    allowPrivateAddress: boolean; requireCredential: boolean;
    providerType: string; apiBaseUrl: string | null;
  }> {
    const fields = checkedHostFields(raw, null);
    const existing = (await q.query(
      'SELECT id FROM knowledge_forge_hosts WHERE host = $1 AND COALESCE(port, -1) = COALESCE($2::int, -1)',
      [fields.host, fields.port],
    )).rows[0];
    if (existing) {
      throw fail(409, 'FORGE_HOST_DECLARED', 'This host and port are already declared', 'host');
    }
    return fields;
  }

  async writeDeclareHost(
    client: Queryable,
    raw: Record<string, unknown>,
    options: {
      accountId: string;
      audit: AuditActor;
      stepUp: { tokenId: string; method: string };
      decisionLedger?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    const host = checkedHostFields(raw, null);
    let row: ForgeHostRow;
    try {
      row = (await client.query(
        `INSERT INTO knowledge_forge_hosts (host, port, schemes, ssh_host_key, allow_private_address, require_credential, declared_by,
                                           provider_type, api_base_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [host.host, host.port, host.schemes, host.sshHostKey, host.allowPrivateAddress, host.requireCredential, options.accountId,
          host.providerType, host.apiBaseUrl],
      )).rows[0] as ForgeHostRow;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        throw fail(409, 'FORGE_HOST_DECLARED', 'This host and port are already declared', 'host');
      }
      throw e;
    }
    const view = forgeHostView(row);
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.hostDeclare,
      actor: options.audit,
      resourceType: KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE,
      resourceId: String(row.id),
      metadata: {
        ...view,
        stepUp: { tokenId: options.stepUp.tokenId, method: options.stepUp.method },
        ...(options.decisionLedger ? { ...options.decisionLedger, decisionLedger: options.decisionLedger } : {}),
      },
    }, client as any);
    return view;
  }

  async prepareChangeHost(
    q: Queryable,
    rawId: unknown,
    raw: Record<string, unknown>,
  ): Promise<{
    before: ForgeHostRow;
    next: {
      host: string; port: number | null; schemes: string[]; sshHostKey: string | null;
      allowPrivateAddress: boolean; requireCredential: boolean;
      providerType: string; apiBaseUrl: string | null;
    };
  }> {
    const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
    const before = id
      ? ((await q.query('SELECT * FROM knowledge_forge_hosts WHERE id = $1', [id])).rows[0] as ForgeHostRow | undefined)
      : undefined;
    if (!before) throw fail(404, 'FORGE_HOST_NOT_FOUND', 'No such forge host declaration');
    const next = checkedHostFields(raw, before);
    return { before, next };
  }

  async writeChangeHost(
    client: Queryable,
    rawId: unknown,
    raw: Record<string, unknown>,
    options: {
      audit: AuditActor;
      stepUp: { tokenId: string; method: string };
      decisionLedger?: Record<string, unknown>;
    },
  ): Promise<{ before: Record<string, unknown>; after: Record<string, unknown> }> {
    const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
    const before = id
      ? ((await client.query('SELECT * FROM knowledge_forge_hosts WHERE id = $1 FOR UPDATE', [id])).rows[0] as ForgeHostRow | undefined)
      : undefined;
    if (!before) throw fail(404, 'FORGE_HOST_NOT_FOUND', 'No such forge host declaration');
    const next = checkedHostFields(raw, before);
    const row = (await client.query(
      `UPDATE knowledge_forge_hosts SET schemes = $2, ssh_host_key = $3, allow_private_address = $4, require_credential = $5,
              provider_type = $6, api_base_url = $7, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [before.id, next.schemes, next.sshHostKey, next.allowPrivateAddress, next.requireCredential, next.providerType, next.apiBaseUrl],
    )).rows[0] as ForgeHostRow;
    const beforeView = forgeHostView(before);
    const afterView = forgeHostView(row);
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.hostChange,
      actor: options.audit,
      resourceType: KNOWLEDGE_FORGE_HOST_RESOURCE_TYPE,
      resourceId: String(row.id),
      metadata: {
        before: beforeView,
        after: afterView,
        stepUp: { tokenId: options.stepUp.tokenId, method: options.stepUp.method },
        ...(options.decisionLedger ? { ...options.decisionLedger, decisionLedger: options.decisionLedger } : {}),
      },
    }, client as any);
    return { before: beforeView, after: afterView };
  }

  async prepareDeclareCredential(
    q: Queryable,
    raw: Record<string, unknown>,
  ): Promise<{
    name: string;
    fields: {
      hostId: string; host: string; allowedUrlPrefixes: string[]; usableBy: string[];
      ceilingGroups: string[]; ceilingProjects: string[];
      credentialScope: string; providerType: string; orgName: string | null;
    };
  }> {
    const name = checkedCredentialName(raw.name);
    const fields = await checkedCredentialFields(q, raw, null);
    const existing = (await q.query('SELECT id FROM knowledge_forge_credentials WHERE name = $1', [name])).rows[0];
    if (existing) {
      throw fail(409, 'FORGE_CREDENTIAL_DECLARED', 'A credential reference with this name is already declared', 'name');
    }
    return { name, fields };
  }

  async writeDeclareCredential(
    client: Queryable,
    raw: Record<string, unknown>,
    options: {
      accountId: string;
      audit: AuditActor;
      stepUp: { tokenId: string; method: string };
      decisionLedger?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    const name = checkedCredentialName(raw.name);
    const fields = await checkedCredentialFields(client, raw, null);
    let row: any;
    try {
      row = (await client.query(
        `INSERT INTO knowledge_forge_credentials (name, host_id, allowed_url_prefixes, usable_by, audience_ceiling_groups, audience_ceiling_projects, declared_by,
                                                 credential_scope, provider_type, org_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [name, fields.hostId, fields.allowedUrlPrefixes, fields.usableBy, fields.ceilingGroups, fields.ceilingProjects, options.accountId,
          fields.credentialScope, fields.providerType, fields.orgName],
      )).rows[0];
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        throw fail(409, 'FORGE_CREDENTIAL_DECLARED', 'A credential reference with this name is already declared', 'name');
      }
      throw e;
    }
    const view = forgeCredentialView(normaliseCredential({ ...row, host: fields.host }));
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.credentialDeclare,
      actor: options.audit,
      resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE,
      resourceId: String(row.id),
      metadata: {
        ...view,
        stepUp: { tokenId: options.stepUp.tokenId, method: options.stepUp.method },
        ...(options.decisionLedger ? { ...options.decisionLedger, decisionLedger: options.decisionLedger } : {}),
      },
    }, client as any);
    return view;
  }

  async prepareChangeCredential(
    q: Queryable,
    rawId: unknown,
    raw: Record<string, unknown>,
  ): Promise<{
    before: ForgeCredentialRow & { host: string };
    fields: {
      hostId: string; host: string; allowedUrlPrefixes: string[]; usableBy: string[];
      ceilingGroups: string[]; ceilingProjects: string[];
      credentialScope: string; providerType: string; orgName: string | null;
    };
  }> {
    const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
    const beforeRow = id
      ? (await q.query(
          `SELECT c.*, h.host FROM knowledge_forge_credentials c JOIN knowledge_forge_hosts h ON h.id = c.host_id WHERE c.id = $1`,
          [id],
        )).rows[0]
      : undefined;
    if (!beforeRow) throw fail(404, 'FORGE_CREDENTIAL_NOT_FOUND', 'No such forge credential declaration');
    const before = normaliseCredential(beforeRow);
    const fields = await checkedCredentialFields(q, raw, before);
    if (fields.hostId !== before.host_id || fields.allowedUrlPrefixes.join('\n') !== before.allowed_url_prefixes.join('\n')) {
      const named = (await q.query(
        `SELECT url FROM knowledge_repositories WHERE credential_ref = $1 AND state <> 'unregistered'`,
        [before.name],
      )).rows.map((row: any) => String(row.url));
      const orphaned = fields.hostId !== before.host_id ? named : named.filter((url) => !prefixAdmits(fields.allowedUrlPrefixes, url));
      if (orphaned.length > 0) {
        throw fail(
          409,
          'FORGE_CREDENTIAL_IN_USE',
          `${orphaned.length} registered repositories name this credential under its current host and prefixes`,
          'allowedUrlPrefixes',
          { records: orphaned.length },
        );
      }
    }
    return { before, fields };
  }

  async writeChangeCredential(
    client: Queryable,
    rawId: unknown,
    raw: Record<string, unknown>,
    options: {
      audit: AuditActor;
      stepUp: { tokenId: string; method: string };
      decisionLedger?: Record<string, unknown>;
    },
  ): Promise<{ before: Record<string, unknown>; after: Record<string, unknown> }> {
    const id = typeof rawId === 'string' && UUID.test(rawId) ? lower(rawId) : null;
    const beforeRow = id
      ? (await client.query(
          `SELECT c.*, h.host FROM knowledge_forge_credentials c JOIN knowledge_forge_hosts h ON h.id = c.host_id WHERE c.id = $1 FOR UPDATE OF c`,
          [id],
        )).rows[0]
      : undefined;
    if (!beforeRow) throw fail(404, 'FORGE_CREDENTIAL_NOT_FOUND', 'No such forge credential declaration');
    const before = normaliseCredential(beforeRow);
    const fields = await checkedCredentialFields(client, raw, before);
    if (fields.hostId !== before.host_id || fields.allowedUrlPrefixes.join('\n') !== before.allowed_url_prefixes.join('\n')) {
      const named = (await client.query(
        `SELECT url FROM knowledge_repositories WHERE credential_ref = $1 AND state <> 'unregistered'`,
        [before.name],
      )).rows.map((row: any) => String(row.url));
      const orphaned = fields.hostId !== before.host_id ? named : named.filter((url) => !prefixAdmits(fields.allowedUrlPrefixes, url));
      if (orphaned.length > 0) {
        throw fail(
          409,
          'FORGE_CREDENTIAL_IN_USE',
          `${orphaned.length} registered repositories name this credential under its current host and prefixes`,
          'allowedUrlPrefixes',
          { records: orphaned.length },
        );
      }
    }
    const row = (await client.query(
      `UPDATE knowledge_forge_credentials SET host_id = $2, allowed_url_prefixes = $3, usable_by = $4, audience_ceiling_groups = $5,
              audience_ceiling_projects = $6, credential_scope = $7, provider_type = $8, org_name = $9, updated_at = now() WHERE id = $1 RETURNING *`,
      [before.id, fields.hostId, fields.allowedUrlPrefixes, fields.usableBy, fields.ceilingGroups, fields.ceilingProjects,
        fields.credentialScope, fields.providerType, fields.orgName],
    )).rows[0];
    const after = normaliseCredential({ ...row, host: fields.host });
    const widened = {
      groups: after.audience_ceiling_groups.filter((g) => !before.audience_ceiling_groups.includes(g)),
      projects: after.audience_ceiling_projects.filter((p) => !before.audience_ceiling_projects.includes(p)),
    };
    const beforeView = forgeCredentialView(before);
    const afterView = forgeCredentialView(after);
    await auditService.record({
      action: KNOWLEDGE_REPOSITORY_AUDIT.credentialChange,
      actor: options.audit,
      resourceType: KNOWLEDGE_FORGE_CREDENTIAL_RESOURCE_TYPE,
      resourceId: before.id,
      metadata: {
        before: beforeView,
        after: afterView,
        ceilingWidened: widened.groups.length > 0 || widened.projects.length > 0,
        widened,
        stepUp: { tokenId: options.stepUp.tokenId, method: options.stepUp.method },
        ...(options.decisionLedger ? { ...options.decisionLedger, decisionLedger: options.decisionLedger } : {}),
      },
    }, client as any);
    return { before: beforeView, after: afterView };
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

function objectBody(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail(400, 'REPOSITORY_FIELD_INVALID', 'The request body is a JSON object');
  return raw as Record<string, unknown>;
}

export function normaliseCredential(row: any): ForgeCredentialRow & { host: string } {
  return {
    ...row, id: String(row.id), host_id: String(row.host_id), host: String(row.host ?? ''),
    allowed_url_prefixes: (row.allowed_url_prefixes ?? []).map(String),
    usable_by: (row.usable_by ?? []).map((v: unknown) => lower(String(v))),
    audience_ceiling_groups: (row.audience_ceiling_groups ?? []).map((v: unknown) => lower(String(v))),
    audience_ceiling_projects: (row.audience_ceiling_projects ?? []).map((v: unknown) => lower(String(v))),
  };
}

const HOST_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const SSH_HOST_KEY = /^SHA256:[A-Za-z0-9+/]{43}=?$/;

const API_BASE_URL = /^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?(\/.*)?$/;

/** CodeMap v2 section 4.1 items 1-2: a forge provider kind, the current value when absent. */
function checkedProviderType(raw: unknown, current: string, error: string): string {
  if (raw === undefined) return current;
  if (typeof raw !== 'string' || !(FORGE_PROVIDER_TYPES as readonly string[]).includes(raw)) {
    throw fail(422, error, `providerType is one of ${FORGE_PROVIDER_TYPES.join(', ')}`, 'providerType');
  }
  return raw;
}

function checkedHostFields(body: Record<string, unknown>, before: ForgeHostRow | null): {
  host: string; port: number | null; schemes: string[]; sshHostKey: string | null; allowPrivateAddress: boolean; requireCredential: boolean;
  providerType: string; apiBaseUrl: string | null;
} {
  const extra = checkedHostCodemapFields(body, before);
  return { ...checkedHostBaseFields(body, before), ...extra };
}

function checkedHostCodemapFields(body: Record<string, unknown>, before: ForgeHostRow | null): { providerType: string; apiBaseUrl: string | null } {
  const providerType = checkedProviderType(body.providerType, before?.provider_type ?? 'git', 'FORGE_HOST_INVALID');
  const apiBaseUrl = body.apiBaseUrl === undefined ? (before?.api_base_url ?? null) : body.apiBaseUrl;
  if (apiBaseUrl !== null && (typeof apiBaseUrl !== 'string' || apiBaseUrl.length > 2000 || !API_BASE_URL.test(apiBaseUrl)
    || apiBaseUrl.includes('..') || /[\s\\?#]/.test(apiBaseUrl))) {
    throw fail(422, 'FORGE_HOST_INVALID', 'apiBaseUrl is an https URL on a lower-case host, or null', 'apiBaseUrl');
  }
  return { providerType, apiBaseUrl: apiBaseUrl as string | null };
}

function checkedHostBaseFields(body: Record<string, unknown>, before: ForgeHostRow | null): {
  host: string; port: number | null; schemes: string[]; sshHostKey: string | null; allowPrivateAddress: boolean; requireCredential: boolean;
} {
  const host = before ? before.host : body.host;
  if (typeof host !== 'string' || host.length > 253 || !HOST_NAME.test(host)) {
    throw fail(422, 'FORGE_HOST_INVALID', 'host is a lower-case DNS host name', 'host');
  }
  const port = before ? before.port : body.port === undefined || body.port === null ? null : body.port;
  if (port !== null && (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) {
    throw fail(422, 'FORGE_HOST_INVALID', 'port is a TCP port from 1 to 65535, or null for the scheme default', 'port');
  }
  const schemes = body.schemes === undefined && before ? before.schemes : body.schemes;
  if (!Array.isArray(schemes) || schemes.length < 1 || schemes.length > 2 || new Set(schemes).size !== schemes.length
    || !schemes.every((s) => s === 'https' || s === 'ssh')) {
    throw fail(422, 'FORGE_HOST_INVALID', "schemes is 'https', 'ssh' or both", 'schemes');
  }
  const sshHostKey = body.sshHostKey === undefined ? (before ? before.ssh_host_key : null) : body.sshHostKey;
  if (sshHostKey !== null && (typeof sshHostKey !== 'string' || !SSH_HOST_KEY.test(sshHostKey))) {
    throw fail(422, 'FORGE_HOST_INVALID', "sshHostKey is a pinned 'SHA256:...' fingerprint, or null", 'sshHostKey');
  }
  const flag = (name: 'allowPrivateAddress' | 'requireCredential', current: boolean): boolean => {
    const value = body[name];
    if (value === undefined) return current;
    if (typeof value !== 'boolean') throw fail(422, 'FORGE_HOST_INVALID', `${name} is a boolean`, name);
    return value;
  };
  return {
    host, port: port as number | null, schemes: [...schemes].sort() as string[], sshHostKey: sshHostKey as string | null,
    allowPrivateAddress: flag('allowPrivateAddress', before ? before.allow_private_address : false),
    requireCredential: flag('requireCredential', before ? before.require_credential : false),
  };
}

const CREDENTIAL_NAME = /^forge\/[a-z0-9][a-z0-9._-]{0,62}$/;
function checkedCredentialName(raw: unknown): string {
  if (typeof raw !== 'string' || !CREDENTIAL_NAME.test(raw)) {
    throw fail(422, 'FORGE_CREDENTIAL_INVALID', "name is 'forge/<name>': lower-case letters, digits, '.', '_' and '-'", 'name');
  }
  return raw;
}

function uuidList(raw: unknown, field: string, max = 200): string[] {
  if (!Array.isArray(raw) || raw.length > max || !raw.every((v) => typeof v === 'string' && UUID.test(v))) {
    throw fail(422, 'FORGE_CREDENTIAL_INVALID', `${field} is a list of at most ${max} ids`, field);
  }
  return [...new Set(raw.map((v) => lower(v as string)))].sort();
}

async function checkedCredentialFields(q: Queryable, body: Record<string, unknown>, before: (ForgeCredentialRow & { host: string }) | null): Promise<{
  hostId: string; host: string; allowedUrlPrefixes: string[]; usableBy: string[]; ceilingGroups: string[]; ceilingProjects: string[];
  credentialScope: string; providerType: string; orgName: string | null;
}> {
  const base = await checkedCredentialBaseFields(q, body, before);
  // CodeMap v2 section 2.4 (B3): a prefix the segment-boundary match would refuse is refused at declaration.
  for (const prefix of base.allowedUrlPrefixes) {
    if (canonicalGitLocation(prefix) === null) {
      throw fail(422, 'FORGE_CREDENTIAL_INVALID',
        "an allowed URL prefix is an https://, ssh:// or user@host: location with no '..', '%2e', '\\', '?', '#' or white space", 'allowedUrlPrefixes');
    }
  }
  // CodeMap v2 section 4.1 item 2: org or repo scope, the provider kind, and an org credential's organisation.
  const credentialScope = body.credentialScope === undefined ? (before?.credential_scope ?? 'repo') : body.credentialScope;
  if (typeof credentialScope !== 'string' || !(CREDENTIAL_SCOPES as readonly string[]).includes(credentialScope)) {
    throw fail(422, 'FORGE_CREDENTIAL_INVALID', "credentialScope is 'org' or 'repo'", 'credentialScope');
  }
  const providerType = checkedProviderType(body.providerType, before?.provider_type ?? 'git', 'FORGE_CREDENTIAL_INVALID');
  const orgName = body.orgName === undefined ? (before?.org_name ?? null) : body.orgName;
  if (orgName !== null && (typeof orgName !== 'string' || orgName.length < 1 || orgName.length > 128)) {
    throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'orgName is 1 to 128 characters, or null', 'orgName');
  }
  if (credentialScope === 'org' && orgName === null) {
    throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'an org credential names its organisation (orgName)', 'orgName');
  }
  return { ...base, credentialScope, providerType, orgName: orgName as string | null };
}

async function checkedCredentialBaseFields(q: Queryable, body: Record<string, unknown>, before: (ForgeCredentialRow & { host: string }) | null): Promise<{
  hostId: string; host: string; allowedUrlPrefixes: string[]; usableBy: string[]; ceilingGroups: string[]; ceilingProjects: string[];
}> {
  let hostId = before?.host_id ?? '';
  let host = before?.host ?? '';
  if (body.host !== undefined || !before) {
    const id = typeof body.host === 'string' && UUID.test(body.host) ? lower(body.host) : null;
    const row = id ? (await q.query('SELECT id, host FROM knowledge_forge_hosts WHERE id = $1', [id])).rows[0] : null;
    if (!row) throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'host names a declared forge host by its id', 'host');
    hostId = String(row.id); host = String(row.host);
  }
  const prefixes = body.allowedUrlPrefixes === undefined && before ? before.allowed_url_prefixes : body.allowedUrlPrefixes;
  if (!Array.isArray(prefixes) || prefixes.length < 1 || prefixes.length > 50
    || !prefixes.every((p) => typeof p === 'string' && p.length >= 8 && p.length <= 2000)) {
    throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'allowedUrlPrefixes is a list of 1 to 50 URL prefixes', 'allowedUrlPrefixes');
  }
  for (const prefix of prefixes as string[]) {
    let parsed: ParsedGitUrl | null = null;
    try { parsed = parseGitUrl(prefix.endsWith('/') || prefix.endsWith(':') ? `${prefix}x` : prefix); } catch { parsed = null; }
    if (!parsed || parsed.host !== host) {
      throw fail(422, 'FORGE_CREDENTIAL_INVALID', "every allowed URL prefix lies on the credential's host", 'allowedUrlPrefixes');
    }
  }
  const usableBy = body.usableBy !== undefined ? uuidList(body.usableBy, 'usableBy') : (before ? before.usable_by : []);
  let ceilingGroups = before?.audience_ceiling_groups ?? [];
  let ceilingProjects = before?.audience_ceiling_projects ?? [];
  if (body.audienceCeiling !== undefined || !before) {
    const ceiling = body.audienceCeiling;
    if (!ceiling || typeof ceiling !== 'object' || Array.isArray(ceiling)
      || Object.keys(ceiling).some((key) => key !== 'groups' && key !== 'projects')) {
      throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'audienceCeiling is {groups: [...], projects: [...]}', 'audienceCeiling');
    }
    const ceilingObj = ceiling as Record<string, unknown>;
    ceilingGroups = ceilingObj.groups === undefined ? [] : uuidList(ceilingObj.groups, 'audienceCeiling.groups');
    ceilingProjects = ceilingObj.projects === undefined ? [] : uuidList(ceilingObj.projects, 'audienceCeiling.projects');
  }
  const groupIds = [...new Set([...usableBy, ...ceilingGroups])];
  if (groupIds.length > 0) {
    const found = new Set((await q.query(
      `SELECT g.id::text FROM groups g JOIN principals gp ON gp.id = g.id WHERE g.id = ANY($1::uuid[]) AND gp.status = 'active'`,
      [groupIds],
    )).rows.map((r: any) => lower(String(r.id))));
    const missingUsable = usableBy.filter((id) => !found.has(id));
    if (missingUsable.length > 0) {
      throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'usableBy and audienceCeiling.groups name active Groups', 'usableBy', { missing: missingUsable.length });
    }
    const missingCeiling = ceilingGroups.filter((id) => !found.has(id));
    if (missingCeiling.length > 0) {
      throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'usableBy and audienceCeiling.groups name active Groups', 'audienceCeiling', { missing: missingCeiling.length });
    }
  }
  if (ceilingProjects.length > 0) {
    const found = new Set((await q.query('SELECT id::text FROM projects WHERE id = ANY($1::uuid[])', [ceilingProjects])).rows.map((r: any) => lower(String(r.id))));
    const missing = ceilingProjects.filter((id) => !found.has(id));
    if (missing.length > 0) throw fail(422, 'FORGE_CREDENTIAL_INVALID', 'audienceCeiling.projects names Projects', 'audienceCeiling', { missing: missing.length });
  }
  return { hostId, host, allowedUrlPrefixes: [...(prefixes as string[])], usableBy, ceilingGroups, ceilingProjects };
}

export const knowledgeRepositoryService = new KnowledgeRepositoryService();
