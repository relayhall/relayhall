/**
 * Permission Map v1.4 (ratified E1084; design packet PERMISSION-MAP-DESIGN-DRAFT-v1.4-2026-11-27.md).
 *
 * Interactive, active-only, read-only relationship and authority map:
 *   - GET /access-map/neighbours  (1-hop expansion, limit <= 24, activeOnly=true, zero verdict() calls)
 *   - GET /access-map/why         (sqlCondition(..., { includeSources: true }) + visibleNominatingEdges, why <= map)
 *   - GET /access-map/simulate    (root login session ONLY, READ ONLY tx + pg_try_advisory_xact_lock, 24-obj cap)
 *
 * ── EXPLICIT RULE PRECEDENCE FOR `knowledge-writer` / `knowledge-attached` EDGES (E1084 Condition 5) ──
 *
 *   1. Tier 1 (`isRootLoginSession(viewer)` = loginSession && root):
 *      WINS for full view — sees all `knowledge_compartment_grants` (with full navigable subject UUIDs),
 *      all `knowledge_shared_writers` & `knowledge_public_group_writers` (with provenance: addedBy, approvalId, reason),
 *      and all active `group_knowledge_writers` (with provenance: grantedBy, reason).
 *   2. Tier 2 (Non-root Project `owner` login session / active Group member or live steward):
 *      - `knowledge-compartment` (requires `services:read` + loginSession): sees ONLY compartments on Projects
 *        owned by `viewer` (`changeRequestService.ownedProjectIds`), with subjects strictly serialized as
 *        non-navigable label-only chips (`{ subjectKindLabel: 'Account' | 'Group', label, operation, navigable: false }`,
 *        zero principal/group UUIDs, handles, emails, addedBy, approvalId, or personalConsents; Condition 5).
 *      - `knowledge-source` shared writers (requires `services:read` + `sourceReadable` + `ownerMayAddress` + >= 1 owned Project):
 *        sees active shared writers WITHOUT admin provenance (`addedBy`, `approvalId`, `reason` omitted).
 *      - `group_knowledge_writers` on a Group: active Group members (including `rh_` bearers resolving to an active
 *        human member via `knowledgeAccountPrincipalId`) or live stewards on a login session see active writers
 *        WITHOUT provenance (`grantedBy`, `reason` omitted; `provenance: null`).
 *   3. Tier 3 (Non-root `admin`/`operator` without Project ownership or Group membership/stewardship, and all other bearers):
 *      CONCEALED — `knowledge-source` & `knowledge-compartment` return `404 ACCESS_MAP_NODE_NOT_FOUND` on direct seed
 *      and emit zero compartment/source edges; non-member/non-steward Groups emit zero `group_knowledge_writers` edges.
 *      (`GET /knowledge-source-access/:id` retains its separate `E497` rule; `/access-map/*` enforces `isRootLoginSession`.)
 *
 * ── DEFERRED BY DESIGN (v1.2 §7 carried forward) ──
 *   - Share dialog manual "Why?" (`ObjectRoleService.ts`) stays separate on `a4ee4a62`.
 *   - Per-arm witness DB row-coordinate queries in `/why`.
 *   - Owner/group selectors on edit forms (`E45(1)`) and Group SSO linking (`E45(2)`).
 *   - Folding inactive rows on `/admin/identities`.
 *   - Merging `accessMapModel.ts` and `knowledgeGraph.ts`.
 *   - Non-root steward access to `/simulate`.
 */
import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { RequestFaultError } from '../utils/httpErrors';
import { scopesSatisfy } from '../utils/scopeMap';
import { scopesForRole } from '../utils/identityScopes';
import { groupOwnerCondition } from '../utils/groupOwnerCondition';
import { liveStewardRows, type AssumedGroupMembership } from '../utils/liveStewardCondition';
import {
  EXPLORER_OBJECT_TYPES,
  OBJECT_PAGE_READ_SCOPE,
  canReadObjectForPage,
  hasObjectPageReadScope,
  type ExplorerObjectType,
} from '../utils/objectPageScope';
import {
  ADMINISTRATOR_ROLES,
  AUTHORIZATION_ACTIONS,
  authorizationService,
  type AuthorizationAction,
  type AuthorizationActor,
} from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import { type GrantResourceType } from './GrantService';
import {
  accessExplorerService,
  explorerViewer,
  type ActionVerdict,
  type DirectoryRecord,
  type ExplorerType,
  type ExplorerViewer,
} from './AccessExplorerService';
import { principalService } from './PrincipalService';
import { credentialLifecycleService } from './CredentialLifecycleService';
import { directoryCarriageService, type CatalogScope } from './DirectoryCarriageService';
import { accessSourceRow } from './KnowledgeSourceAccess';
import { knowledgeSourceService } from './KnowledgeSourceService';
import { knowledgeAccountPrincipalId } from './KnowledgeArmEvaluator';
import { changeRequestService } from './ChangeRequestService';
import { listQueryableSources } from '../routes/knowledge';
import { toApiPrincipal } from '../routes/principals';

export { EXPLORER_OBJECT_TYPES, OBJECT_PAGE_READ_SCOPE, hasObjectPageReadScope, canReadObjectForPage };

export const ACCESS_MAP_PAGE_LIMIT = 24;
export const SIMULATE_PAGE_LIMIT = 24;
export const MAX_HOPS = 6;
export const MAX_NODES = 150;
export const MAX_EDGES = 400;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLANK_SIMULATION_CANDIDATE_ID = '00000000-0000-4000-8000-000000000000';
const HOLDS_NOTHING_ACTOR: AuthorizationActor = {
  principalId: null,
  handle: '',
  role: 'viewer',
  scopes: [],
  authenticated: true,
};

export const NODE_KINDS = [
  'account',
  'connector',
  'agent',
  'grant',
  'warrant',
  'group',
  'access-profile',
  'class',
  'project',
  'phase',
  'task',
  'report',
  'skill',
  'blueprint',
  'personality',
  'service',
  'knowledge-source',
  'knowledge-compartment',
  'directory-group-ref',
  'identity-provider',
] as const;

export type MapNodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  'parent',
  'holds-grant',
  'minted-under',
  'member-of',
  'steward-of',
  'owns',
  'object-role',
  'profile-assignee',
  'linked-to',
  'home-group',
  'board-wide',
  'contains',
  'report-of',
  'skill-attached',
  'knowledge-attached',
  'inherits',
] as const;

export type MapEdgeKind = (typeof EDGE_KINDS)[number];

export const KNOWLEDGE_WRITER_RULE_PRECEDENCE = [
  '1:root-login-session:full',
  '2:owner-login-session:compartment-label-only-no-provenance',
  '2b:group-member-or-steward:group-writers-no-provenance',
  '3:non-root-admin-or-bearer-without-ownership-or-membership:concealed',
] as const;

export const ACCESS_MAP_SEMANTICS =
  'Active-only, read-only permission map derived from the live authorization predicate. '
  + 'Every object node and edge enforces its own page read scope (OBJECT_PAGE_READ_SCOPE) plus authorizePoint. '
  + 'Root-only views require a root login session; owner-tier compartment subjects are non-navigable labels only.';

export interface LabelOnlySubjectDTO {
  subjectKindLabel: 'Account' | 'Group';
  label: string;
  operation: 'read' | 'write';
  navigable: false;
}

export interface MapNodeDTO {
  id: string;
  kind: MapNodeKind;
  label: string;
  status: string;
  attrs: Record<string, unknown>;
}

export interface MapEdgeDTO {
  id: string;
  kind: MapEdgeKind;
  from: string;
  to: string;
  attrs: Record<string, unknown>;
  bases?: string[];
}

export interface WhyNominatingEdge {
  source: string;
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  label: string;
}

export interface MapViewerContext {
  viewer: ExplorerViewer;
  req: AuthRequest;
  directoryRecord: DirectoryRecord;
}

export class AccessMapError extends RequestFaultError {}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export function isRootLoginSession(viewer: ExplorerViewer): boolean {
  return viewer.loginSession === true && viewer.root === true;
}

export async function mayDiscloseMapAuthority(viewer: ExplorerViewer, principalId: string): Promise<boolean> {
  if (isRootLoginSession(viewer)) return true;
  const self = viewer.actor.principalId;
  if (!self) return false;
  if (self === principalId) return true;
  return viewer.loginSession && credentialLifecycleService.isDescendant(self, principalId);
}

function parseNodeId(raw: unknown): { kind: MapNodeKind; rawId: string; nodeId: string } {
  if (typeof raw !== 'string') {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'node must be <kind>:<id>');
  }
  const idx = raw.indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'node must be <kind>:<id>');
  }
  const kind = raw.slice(0, idx) as MapNodeKind;
  const idPart = raw.slice(idx + 1);
  if (!(NODE_KINDS as readonly string[]).includes(kind)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unsupported node kind: ${kind}`);
  }
  if (kind === 'class') {
    if (!['root', 'admin', 'authenticated'].includes(idPart)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'class id must be root, admin, or authenticated');
    }
    return { kind, rawId: idPart, nodeId: `class:${idPart}` };
  }
  if (!UUID.test(idPart)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `${kind} id must be a full UUID`);
  }
  const norm = idPart.toLowerCase();
  return { kind, rawId: norm, nodeId: `${kind}:${norm}` };
}

function parseLimit(raw: unknown, max: number): number {
  if (raw === undefined) return max;
  const str = typeof raw === 'number' ? String(raw) : raw;
  if (typeof str !== 'string' || !/^[0-9]+$/.test(str)) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `limit must be an integer between 1 and ${max}`);
  }
  const n = Number(str);
  if (n < 1 || n > max) {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `limit must be between 1 and ${max}`);
  }
  return n;
}

function parseEdgesFilter(raw: unknown): Set<MapEdgeKind> | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'edges must be a comma-separated list of edge kinds');
  }
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (!(EDGE_KINDS as readonly string[]).includes(part)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unsupported edge kind: ${part}`);
    }
  }
  return new Set(parts as MapEdgeKind[]);
}

function encodeCursor(key: string): string {
  return Buffer.from(JSON.stringify({ after: key }), 'utf8').toString('base64url');
}

function decodeCursor(raw: unknown): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'cursor must be a string');
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.after !== 'string' || parsed.after.length === 0) {
      throw new Error('bad cursor');
    }
    return parsed.after;
  } catch {
    throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'Invalid cursor');
  }
}

function rejectUnknownParams(query: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(query)) {
    if (!allowedSet.has(key)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Unknown query parameter: ${key}`);
    }
  }
}

function isExplorerObjectKind(kind: MapNodeKind): kind is ExplorerObjectType {
  return (EXPLORER_OBJECT_TYPES as readonly string[]).includes(kind);
}

function principalKindToMapKind(dbKind: string): MapNodeKind {
  if (dbKind === 'human') return 'account';
  if (dbKind === 'service') return 'connector';
  if (dbKind === 'agent') return 'agent';
  return 'group';
}

export class AccessMapService {
  private projectionScopeOf(viewer: ExplorerViewer): CatalogScope {
    return {
      rootSession: isRootLoginSession(viewer),
      stewardSessionPrincipalId: viewer.loginSession ? viewer.actor.principalId ?? null : null,
    };
  }

  private async warrantHolderVisible(viewer: ExplorerViewer, holderPrincipalId: string): Promise<boolean> {
    const self = viewer.actor.principalId;
    if (!viewer.loginSession || !self) return false;
    return !(await credentialLifecycleService.holderConcealedFrom(
      { principalId: self, isRoot: isRootLoginSession(viewer) },
      holderPrincipalId,
    ));
  }

  private async holdsEditTier(groupId: string, accountId: string, queryable: Queryable = pool): Promise<boolean> {
    const res = await queryable.query(
      `SELECT ${groupOwnerCondition({ owner: '$1::uuid', account: '$2', tier: 'edit' })} AS edit_tier`,
      [groupId, accountId],
    );
    return res.rows[0]?.edit_tier === true;
  }

  private async canSeeGroupAuthority(viewer: ExplorerViewer, groupId: string, queryable: Queryable = pool): Promise<boolean> {
    if (isRootLoginSession(viewer)) return true;
    const self = viewer.actor.principalId;
    if (!viewer.loginSession || !self || viewer.actor.delegation) return false;
    return this.holdsEditTier(groupId, self, queryable);
  }

  private async canSeeGroupKnowledgeWriters(
    ctx: MapViewerContext,
    groupId: string,
    queryable: Queryable = pool,
  ): Promise<{ admitted: boolean; showProvenance: boolean }> {
    if (isRootLoginSession(ctx.viewer)) {
      return { admitted: true, showProvenance: true };
    }
    const accountId = knowledgeAccountPrincipalId(ctx.req) ?? ctx.viewer.actor.principalId;
    if (!accountId) return { admitted: false, showProvenance: false };
    const isMember = (await queryable.query(
      `SELECT 1 FROM group_members gm
        JOIN principals mp ON mp.id = gm.account_principal_id AND mp.kind = 'human' AND mp.status = 'active' AND mp.parent_principal_id IS NULL
        JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
       WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid LIMIT 1`,
      [groupId, accountId],
    )).rows.length > 0;
    if (isMember) return { admitted: true, showProvenance: false };
    if (ctx.viewer.loginSession && !ctx.viewer.actor.delegation) {
      const isSteward = (await queryable.query(
        `SELECT 1 FROM (${liveStewardRows({
          group: '$1::uuid',
          account: '$2::uuid',
          roles: "ARRAY['owner', 'manager']::text[]",
        })}) s LIMIT 1`,
        [groupId, accountId],
      )).rows.length > 0;
      if (isSteward) return { admitted: true, showProvenance: false };
    }
    return { admitted: false, showProvenance: false };
  }

  private async resolveKnowledgeSourceStanding(
    ctx: MapViewerContext,
    sourceId: string,
  ): Promise<{ tier: 'root' | 'owner'; ownedProjectIds: string[] } | null> {
    const { viewer, req } = ctx;
    if (!viewer.loginSession) return null;
    if (!scopesSatisfy(viewer.actor.scopes, 'services:read')) return null;
    const source = await accessSourceRow(sourceId);
    if (!source) return null;
    if (!(await canReadObjectForPage(viewer.actor, 'service', sourceId))) return null;

    if (isRootLoginSession(viewer)) {
      const capable = await knowledgeSourceService.listKnowledgeCapableSources();
      if (!capable.some((c) => !c.inProcess && c.id.toLowerCase() === sourceId)) return null;
      return { tier: 'root', ownedProjectIds: [] };
    }

    const owned = await changeRequestService.ownedProjectIds(viewer.actor);
    if (owned.length === 0) return null;
    const queryable = await listQueryableSources(req);
    if (!queryable.some((c) => !c.inProcess && c.id.toLowerCase() === sourceId)) return null;
    return { tier: 'owner', ownedProjectIds: owned.map((id) => id.toLowerCase()) };
  }

  /**
   * Non-verdict batched `board-wide` class edges (§2.4, E1056 #4).
   * NEVER calls AccessExplorerService.verdict().
   */
  private async boardWideAuthenticatedReadableIds(
    objects: Array<{ type: ExplorerObjectType; id: string }>,
    queryable: Queryable = pool,
  ): Promise<Set<string>> {
    const readable = new Set<string>();
    const byType = new Map<ExplorerObjectType, string[]>();
    for (const obj of objects) {
      byType.set(obj.type, [...(byType.get(obj.type) ?? []), obj.id]);
    }
    const reportsProjectAccess = authorizationService.isReportsProjectAccessEnabled('sqlCondition');
    for (const [type, ids] of byType.entries()) {
      const { from, resource } = authorizationRepository.sqlResource(type as GrantResourceType, { reportsProjectAccess });
      const decision = authorizationService.sqlCondition(HOLDS_NOTHING_ACTOR, 'read', resource, 2, { reportsProjectAccess });
      if (decision.sql === 'FALSE') continue;
      if (decision.sql === 'TRUE') {
        for (const id of ids) readable.add(`${type}:${id}`);
        continue;
      }
      const res = await queryable.query(
        `SELECT DISTINCT ${resource.id}::text AS id
           FROM ${from}
          WHERE ${resource.id} = ANY($1::uuid[])
            AND (${decision.sql})`,
        [ids, ...decision.params],
      );
      for (const row of res.rows) {
        readable.add(`${type}:${String(row.id)}`);
      }
    }
    return readable;
  }

  /**
   * Direct-seed entry gate (§3.3) and NodeDTO loader.
   * Returns `null` when concealed or absent (callers emit identical 404 ACCESS_MAP_NODE_NOT_FOUND).
   */
  async loadAdmittedNode(
    ctx: MapViewerContext,
    kind: MapNodeKind,
    rawId: string,
    queryable: Queryable = pool,
  ): Promise<MapNodeDTO | null> {
    const { viewer } = ctx;

    if (kind === 'class') {
      if (!['root', 'admin', 'authenticated'].includes(rawId)) return null;
      const labels: Record<string, string> = {
        root: 'Root scope',
        admin: 'Administrators',
        authenticated: 'All authenticated callers',
      };
      return {
        id: `class:${rawId}`,
        kind: 'class',
        label: labels[rawId],
        status: 'active',
        attrs: {
          classKey: rawId,
          ...(rawId === 'admin' ? { roles: [...ADMINISTRATOR_ROLES].sort() } : {}),
        },
      };
    }

    if (kind === 'account' || kind === 'connector' || kind === 'agent') {
      const listed = await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: [rawId] });
      if (listed.length !== 1) return null;
      const p = listed[0];
      if (p.status !== 'active') return null;
      const expectedDbKind = kind === 'account' ? 'human' : kind === 'connector' ? 'service' : 'agent';
      if (p.kind !== expectedDbKind) return null;
      if (kind === 'account' && p.parentPrincipalId) return null;
      const disclose = await mayDiscloseMapAuthority(viewer, p.id);
      const showBoundTask = Boolean(
        disclose
        && p.boundTaskId
        && (await canReadObjectForPage(viewer.actor, 'task', p.boundTaskId, queryable)),
      );
      const warrantRow = (await queryable.query(
        'SELECT minted_under_warrant_id::text AS wid FROM principals WHERE id = $1::uuid LIMIT 1',
        [p.id],
      )).rows[0];
      const rawWarrantId = warrantRow?.wid ? String(warrantRow.wid) : null;
      const showWarrant = Boolean(
        rawWarrantId
        && (await this.warrantHolderVisible(viewer, p.id)),
      );
      const api = toApiPrincipal(p);
      return {
        id: `${kind}:${p.id}`,
        kind,
        label: p.displayName || p.handle,
        status: p.status,
        attrs: {
          ...api,
          boundTaskId: showBoundTask ? p.boundTaskId : null,
          mintedUnderWarrantId: showWarrant ? rawWarrantId : null,
          authorityDisclosed: disclose,
        },
      };
    }

    if (kind === 'group') {
      const res = await queryable.query(
        `SELECT g.id::text AS id, g.name, g.featured, g.identity_provider_id::text AS identity_provider_id,
                g.external_group_ref, gp.status
           FROM groups g
           JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active'
          WHERE g.id = $1::uuid LIMIT 1`,
        [rawId],
      );
      const row = res.rows[0];
      if (!row) return null;
      const rootSession = isRootLoginSession(viewer);
      return {
        id: `group:${row.id}`,
        kind: 'group',
        label: String(row.name),
        status: String(row.status),
        attrs: {
          name: String(row.name),
          featured: row.featured === true,
          ownershipStatus: 'enabled',
          ...(rootSession ? {
            identityProviderId: row.identity_provider_id ?? null,
            externalGroupRef: row.external_group_ref ?? null,
          } : {}),
        },
      };
    }

    if (isExplorerObjectKind(kind)) {
      const row = await this.loadActiveObjectRow(kind, rawId, queryable);
      if (!row) return null;
      if (!(await canReadObjectForPage(viewer.actor, kind, rawId, queryable))) return null;
      const attrs = { ...row.attrs, requiredReadScope: OBJECT_PAGE_READ_SCOPE[kind] } as Record<string, unknown>;
      if (kind === 'task' && typeof attrs.phaseId === 'string') {
        const phRes = await queryable.query(`SELECT restricted_access FROM phases WHERE id = $1::uuid LIMIT 1`, [attrs.phaseId]);
        if (phRes.rows[0]?.restricted_access === true && !(await canReadObjectForPage(viewer.actor, 'phase', attrs.phaseId, queryable))) {
          attrs.phaseId = null;
        }
      }
      return {
        id: `${kind}:${rawId}`,
        kind,
        label: row.label,
        status: row.status,
        attrs,
      };
    }

    if (kind === 'grant') {
      const res = await queryable.query(
        `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id,
                g.resource_type, g.resource_id::text AS resource_id, g.verb, g.expires_at, g.origin
           FROM grants g
          WHERE g.id = $1::uuid
            AND (g.expires_at IS NULL OR g.expires_at > NOW())
          LIMIT 1`,
        [rawId],
      );
      const g = res.rows[0];
      if (!g) return null;
      const granteeOk = g.grantee_type === 'principal'
        ? await mayDiscloseMapAuthority(viewer, g.grantee_id)
        : (g.grantee_type === 'group' ? await this.canSeeGroupAuthority(viewer, g.grantee_id, queryable) : false);
      if (!granteeOk) return null;
      const rType = String(g.resource_type);
      if (isExplorerObjectKind(rType as MapNodeKind) && !hasObjectPageReadScope(viewer.actor, rType as ExplorerObjectType)) {
        return null;
      }
      if (g.resource_id) {
        if (!isExplorerObjectKind(rType as MapNodeKind)) return null;
        if (!(await canReadObjectForPage(viewer.actor, rType as ExplorerObjectType, g.resource_id, queryable))) {
          return null;
        }
      }
      return {
        id: `grant:${g.id}`,
        kind: 'grant',
        label: `${g.verb} on ${g.resource_type}${g.resource_id ? '' : ' (all)'}`,
        status: 'active',
        attrs: {
          granteeType: g.grantee_type,
          granteeId: g.grantee_id,
          resourceType: g.resource_type,
          resourceId: g.resource_id ?? null,
          verb: g.verb,
          expiresAt: g.expires_at ? new Date(g.expires_at).toISOString() : null,
          origin: g.origin ?? 'manual',
        },
      };
    }

    if (kind === 'warrant') {
      const res = await queryable.query(
        `SELECT w.id::text AS id, w.name, w.status, w.holder_principal_id::text AS holder_principal_id, w.expires_at
           FROM warrants w
          WHERE w.id = $1::uuid
            AND w.status = 'active'
            AND (w.expires_at IS NULL OR w.expires_at > NOW())
          LIMIT 1`,
        [rawId],
      );
      const w = res.rows[0];
      if (!w) return null;
      if (!(await this.warrantHolderVisible(viewer, w.holder_principal_id))) return null;
      return {
        id: `warrant:${w.id}`,
        kind: 'warrant',
        label: String(w.name),
        status: 'active',
        attrs: {
          holderPrincipalId: w.holder_principal_id,
          expiresAt: w.expires_at ? new Date(w.expires_at).toISOString() : null,
        },
      };
    }

    if (kind === 'access-profile') {
      const res = await queryable.query(
        `SELECT ap.id::text AS id, ap.name, ap.published_version_id::text AS published_version_id
           FROM access_profiles ap
          WHERE ap.id = $1::uuid AND ap.published_version_id IS NOT NULL LIMIT 1`,
        [rawId],
      );
      const ap = res.rows[0];
      if (!ap) return null;
      if (!isRootLoginSession(viewer)) {
        const assigns = await queryable.query(
          `SELECT assignee_type, assignee_id::text AS assignee_id FROM access_profile_assignments WHERE profile_id = $1::uuid`,
          [rawId],
        );
        let anyVisible = false;
        for (const row of assigns.rows) {
          if (row.assignee_type === 'principal' && (await mayDiscloseMapAuthority(viewer, row.assignee_id))) {
            anyVisible = true;
            break;
          }
          if (row.assignee_type === 'group' && (await this.canSeeGroupAuthority(viewer, row.assignee_id, queryable))) {
            anyVisible = true;
            break;
          }
        }
        if (!anyVisible) return null;
      }
      return {
        id: `access-profile:${ap.id}`,
        kind: 'access-profile',
        label: String(ap.name),
        status: 'active',
        attrs: { publishedVersionId: ap.published_version_id },
      };
    }

    if (kind === 'knowledge-source') {
      const standing = await this.resolveKnowledgeSourceStanding(ctx, rawId);
      if (!standing) return null;
      const source = await accessSourceRow(rawId, queryable);
      if (!source) return null;
      return {
        id: `knowledge-source:${source.id}`,
        kind: 'knowledge-source',
        label: source.name,
        status: 'active',
        attrs: { slug: source.slug, viewerTier: standing.tier },
      };
    }

    if (kind === 'knowledge-compartment') {
      if (!viewer.loginSession) return null;
      if (!scopesSatisfy(viewer.actor.scopes, 'services:read')) return null;
      const proj = await queryable.query(
        `SELECT p.id::text AS id, p.name, p.status FROM projects p WHERE p.id = $1::uuid AND p.status = 'active' LIMIT 1`,
        [rawId],
      );
      const pRow = proj.rows[0];
      if (!pRow) return null;
      const hasCompartment = (await queryable.query(
        `SELECT 1 FROM knowledge_compartment_grants kcg WHERE kcg.project_id = $1::uuid AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW()) LIMIT 1`,
        [rawId],
      )).rows.length > 0;
      if (!hasCompartment) return null;
      const rootSession = isRootLoginSession(viewer);
      if (!rootSession) {
        const owned = await changeRequestService.ownedProjectIds(viewer.actor);
        if (!owned.some((id) => id.toLowerCase() === rawId)) return null;
      }
      return {
        id: `knowledge-compartment:${rawId}`,
        kind: 'knowledge-compartment',
        label: `Compartment: ${pRow.name}`,
        status: 'active',
        attrs: {
          projectId: rawId,
          projectName: String(pRow.name),
          tier: rootSession ? 'root' : 'owner',
        },
      };
    }

    if (kind === 'directory-group-ref') {
      const ref = await directoryCarriageService.getReference(rawId, this.projectionScopeOf(viewer));
      if (!ref) return null;
      const rootSession = isRootLoginSession(viewer);
      return {
        id: `directory-group-ref:${ref.id}`,
        kind: 'directory-group-ref',
        label: ref.displayName || ref.externalGroupRef,
        status: 'active',
        attrs: {
          externalGroupRef: ref.externalGroupRef,
          displayName: ref.displayName,
          memberCount: ref.memberCount,
          sources: ref.sources,
          boundGroupId: ref.boundGroupId,
          ...(rootSession ? { identityProviderId: ref.identityProviderId } : {}),
        },
      };
    }

    if (kind === 'identity-provider') {
      if (!isRootLoginSession(viewer)) return null;
      const res = await queryable.query(
        `SELECT id::text AS id, name, issuer, status FROM identity_providers WHERE id = $1::uuid LIMIT 1`,
        [rawId],
      );
      const idp = res.rows[0];
      if (!idp) return null;
      return {
        id: `identity-provider:${idp.id}`,
        kind: 'identity-provider',
        label: String(idp.name),
        status: String(idp.status ?? 'active'),
        attrs: { issuer: String(idp.issuer), status: String(idp.status ?? 'active') },
      };
    }

    return null;
  }

  private async loadActiveObjectRow(
    type: ExplorerObjectType,
    id: string,
    queryable: Queryable = pool,
  ): Promise<{ label: string; status: string; attrs: Record<string, unknown> } | null> {
    switch (type) {
      case 'project': {
        const r = (await queryable.query(
          `SELECT id::text, name, status, visibility, owner_principal_id::text AS owner_id FROM projects WHERE id = $1::uuid AND status = 'active' LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.name), status: String(r.status), attrs: { visibility: r.visibility, ownerId: r.owner_id ?? null } } : null;
      }
      case 'phase': {
        const r = (await queryable.query(
          `SELECT ph.id::text, ph.name, ph.status, ph.project_id::text AS project_id, ph.restricted_access
             FROM phases ph JOIN projects p ON p.id = ph.project_id
            WHERE ph.id = $1::uuid AND ph.status <> 'archived' AND p.status = 'active' LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.name), status: String(r.status), attrs: { projectId: r.project_id, restrictedAccess: r.restricted_access === true } } : null;
      }
      case 'task': {
        const r = (await queryable.query(
          `SELECT id::text, title, status, visibility, project_id::text AS project_id, phase_id::text AS phase_id, restricted_access
             FROM tasks WHERE id = $1::uuid AND status <> 'archived' LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.title), status: String(r.status), attrs: { visibility: r.visibility, projectId: r.project_id ?? null, phaseId: r.phase_id ?? null, restrictedAccess: r.restricted_access === true } } : null;
      }
      case 'report': {
        const r = (await queryable.query(
          `SELECT id::text, title, status, visibility, project_id::text AS project_id
             FROM reports WHERE id = $1::uuid AND deleted_at IS NULL AND status <> 'archived' LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.title), status: String(r.status), attrs: { visibility: r.visibility, projectId: r.project_id ?? null } } : null;
      }
      case 'skill': {
        const r = (await queryable.query(
          `SELECT id::text, name, owner_principal_id::text AS owner_id, published_version_id::text AS published_version_id
             FROM skills WHERE id = $1::uuid LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.name), status: 'active', attrs: { ownerId: r.owner_id ?? null, publishedVersionId: r.published_version_id ?? null } } : null;
      }
      case 'blueprint': {
        const r = (await queryable.query(
          `SELECT id::text, key, owner_principal_id::text AS owner_id, published_version_id::text AS published_version_id
             FROM blueprints WHERE id = $1::uuid LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.key), status: 'active', attrs: { key: r.key, ownerId: r.owner_id ?? null, publishedVersionId: r.published_version_id ?? null } } : null;
      }
      case 'personality': {
        const r = (await queryable.query(
          `SELECT id::text, name, slug FROM personalities WHERE id = $1::uuid AND retired_at IS NULL LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.name), status: 'active', attrs: { slug: r.slug } } : null;
      }
      case 'service': {
        const r = (await queryable.query(
          `SELECT id::text, name, slug, status, kind FROM services WHERE id = $1::uuid AND status <> 'retired' AND retired_at IS NULL LIMIT 1`,
          [id],
        )).rows[0];
        return r ? { label: String(r.name), status: String(r.status), attrs: { slug: r.slug, serviceKind: r.kind } } : null;
      }
    }
  }

  /**
   * GET /access-map/neighbours — bounded 1-hop outward/inward expansion.
   * ZERO calls to verdict(). Cursor counted strictly AFTER concealment & page-scope filtering.
   */
  async neighbours(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    node: MapNodeDTO;
    nodes: MapNodeDTO[];
    edges: MapEdgeDTO[];
    nextCursor: string | null;
    projection: 'root' | 'self' | 'directory';
    evaluatedAt: string;
    semantics: string;
  }> {
    rejectUnknownParams(rawQuery, ['node', 'edges', 'cursor', 'limit', 'activeOnly']);
    if (rawQuery.activeOnly !== undefined && rawQuery.activeOnly !== 'true' && rawQuery.activeOnly !== true) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'activeOnly must be true (inactive rows are deferred)');
    }
    const seed = parseNodeId(rawQuery.node);
    const limit = parseLimit(rawQuery.limit, ACCESS_MAP_PAGE_LIMIT);
    const edgeFilter = parseEdgesFilter(rawQuery.edges);
    const afterKey = decodeCursor(rawQuery.cursor);

    const seedNode = await this.loadAdmittedNode(ctx, seed.kind, seed.rawId);
    if (!seedNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }

    const candidates: Array<{ edge: MapEdgeDTO; peer: MapNodeDTO | null }> = [];
    const want = (kind: MapEdgeKind): boolean => !edgeFilter || edgeFilter.has(kind);

    const pushEdgeWithEndpoint = async (
      edge: MapEdgeDTO,
      peerKind: MapNodeKind,
      peerRawId: string,
    ): Promise<void> => {
      if (!want(edge.kind)) return;
      const peer = await this.loadAdmittedNode(ctx, peerKind, peerRawId);
      if (!peer) return;
      candidates.push({ edge, peer });
    };

    const pushStandaloneEdge = (edge: MapEdgeDTO, peer: MapNodeDTO | null = null): void => {
      if (!want(edge.kind)) return;
      candidates.push({ edge, peer });
    };

    await this.collectNeighbours(ctx, seed, seedNode, want, pushEdgeWithEndpoint, pushStandaloneEdge);

    // Deterministic sort BEFORE cursor slicing (cursor counted AFTER hiding!)
    const seenEdgeIds = new Set<string>();
    const visibleUnique = candidates.filter((entry) => {
      if (seenEdgeIds.has(entry.edge.id)) return false;
      seenEdgeIds.add(entry.edge.id);
      return true;
    });
    visibleUnique.sort((a, b) => {
      const ka = `${a.edge.kind}|${a.edge.from}|${a.edge.to}|${a.edge.id}`;
      const kb = `${b.edge.kind}|${b.edge.from}|${b.edge.to}|${b.edge.id}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    const afterFiltered = afterKey
      ? visibleUnique.filter((entry) => `${entry.edge.kind}|${entry.edge.from}|${entry.edge.to}|${entry.edge.id}` > afterKey)
      : visibleUnique;

    const hasMore = afterFiltered.length > limit;
    const page = afterFiltered.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? encodeCursor(`${last.edge.kind}|${last.edge.from}|${last.edge.to}|${last.edge.id}`)
      : null;

    const nodeMap = new Map<string, MapNodeDTO>();
    for (const item of page) {
      if (item.peer && item.peer.id !== seedNode.id) {
        nodeMap.set(item.peer.id, item.peer);
      }
    }

    const projection: 'root' | 'self' | 'directory' = isRootLoginSession(ctx.viewer)
      ? 'root'
      : ((seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent')
          && (await mayDiscloseMapAuthority(ctx.viewer, seed.rawId)))
        ? 'self'
        : 'directory';

    return {
      node: seedNode,
      nodes: [...nodeMap.values()],
      edges: page.map((item) => item.edge),
      nextCursor,
      projection,
      evaluatedAt: new Date().toISOString(),
      semantics: ACCESS_MAP_SEMANTICS,
    };
  }

  private async collectNeighbours(
    ctx: MapViewerContext,
    seed: { kind: MapNodeKind; rawId: string; nodeId: string },
    seedNode: MapNodeDTO,
    want: (k: MapEdgeKind) => boolean,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string) => Promise<void>,
    pushStandalone: (edge: MapEdgeDTO, peer?: MapNodeDTO | null) => void,
  ): Promise<void> {
    const { viewer } = ctx;

    // 1. Principal seeds: account | connector | agent
    if (seed.kind === 'account' || seed.kind === 'connector' || seed.kind === 'agent') {
      const pid = seed.rawId;
      const disclose = await mayDiscloseMapAuthority(viewer, pid);

      if (want('parent')) {
        const children = await principalService.listPrincipals(viewer.manage === true, undefined, { parentPrincipalId: pid });
        for (const child of children) {
          if (child.status !== 'active') continue;
          const childKind = principalKindToMapKind(child.kind);
          await pushWithEndpoint(
            { id: `parent:${seed.nodeId}->${childKind}:${child.id}`, kind: 'parent', from: seed.nodeId, to: `${childKind}:${child.id}`, attrs: {} },
            childKind,
            child.id,
          );
        }
        const parentId = typeof seedNode.attrs.parentPrincipalId === 'string' ? seedNode.attrs.parentPrincipalId : null;
        if (parentId) {
          const parentRows = await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: [parentId] });
          if (parentRows[0] && parentRows[0].status === 'active') {
            const pKind = principalKindToMapKind(parentRows[0].kind);
            await pushWithEndpoint(
              { id: `parent:${pKind}:${parentId}->${seed.nodeId}`, kind: 'parent', from: `${pKind}:${parentId}`, to: seed.nodeId, attrs: {} },
              pKind,
              parentId,
            );
          }
        }
      }

      if (want('holds-grant') && disclose) {
        const grants = await pool.query(
          `SELECT id::text AS id, resource_type, resource_id::text AS resource_id, verb
             FROM grants
            WHERE grantee_type = 'principal' AND grantee_id = $1::uuid
              AND (expires_at IS NULL OR expires_at > NOW())`,
          [pid],
        );
        for (const g of grants.rows) {
          await pushWithEndpoint(
            {
              id: `holds-grant:${seed.nodeId}->grant:${g.id}`,
              kind: 'holds-grant',
              from: seed.nodeId,
              to: `grant:${g.id}`,
              attrs: { resourceType: g.resource_type, resourceId: g.resource_id ?? null, verb: g.verb },
            },
            'grant',
            String(g.id),
          );
        }
      }

      if (want('minted-under') && (await this.warrantHolderVisible(viewer, pid))) {
        if (seed.kind === 'agent' && typeof seedNode.attrs.mintedUnderWarrantId === 'string') {
          const wid = seedNode.attrs.mintedUnderWarrantId;
          await pushWithEndpoint(
            { id: `minted-under:${seed.nodeId}->warrant:${wid}`, kind: 'minted-under', from: seed.nodeId, to: `warrant:${wid}`, attrs: {} },
            'warrant',
            wid,
          );
        }
        const heldWarrants = await pool.query(
          `SELECT id::text AS id FROM warrants
            WHERE holder_principal_id = $1::uuid AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW())`,
          [pid],
        );
        for (const w of heldWarrants.rows) {
          await pushWithEndpoint(
            { id: `minted-under:${seed.nodeId}->warrant:${w.id}`, kind: 'minted-under', from: seed.nodeId, to: `warrant:${w.id}`, attrs: { role: 'holder' } },
            'warrant',
            String(w.id),
          );
        }
      }

      if (seed.kind === 'account') {
        if (want('member-of')) {
          const mems = await pool.query(
            `SELECT gm.group_id::text AS group_id, gm.source
               FROM group_members gm
               JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
              WHERE gm.account_principal_id = $1::uuid`,
            [pid],
          );
          for (const m of mems.rows) {
            await pushWithEndpoint(
              { id: `member-of:${seed.nodeId}->group:${m.group_id}`, kind: 'member-of', from: seed.nodeId, to: `group:${m.group_id}`, attrs: { source: m.source } },
              'group',
              String(m.group_id),
            );
          }
        }
        if (want('steward-of')) {
          const stews = await pool.query(
            `SELECT s.group_id::text AS group_id, s.role
               FROM (${liveStewardRows({ group: null, account: '$1::uuid', roles: "ARRAY['owner', 'manager']::text[]" })}) s
               JOIN principals gp ON gp.id = s.group_id AND gp.kind = 'group' AND gp.status = 'active'`,
            [pid],
          );
          for (const s of stews.rows) {
            await pushWithEndpoint(
              { id: `steward-of:${seed.nodeId}->group:${s.group_id}`, kind: 'steward-of', from: seed.nodeId, to: `group:${s.group_id}`, attrs: { role: s.role } },
              'group',
              String(s.group_id),
            );
          }
        }
        if (want('home-group')) {
          const hg = await pool.query(
            `SELECT ahg.group_id::text AS home_group_id
               FROM account_home_groups ahg
               JOIN principals gp ON gp.id = ahg.group_id AND gp.kind = 'group' AND gp.status = 'active'
              WHERE ahg.account_principal_id = $1::uuid`,
            [pid],
          );
          if (hg.rows[0]?.home_group_id) {
            const gid = String(hg.rows[0].home_group_id);
            await pushWithEndpoint(
              { id: `home-group:${seed.nodeId}->group:${gid}`, kind: 'home-group', from: seed.nodeId, to: `group:${gid}`, attrs: {} },
              'group',
              gid,
            );
          }
        }
        if (want('owns')) {
          await this.collectOwnedObjects(seed.nodeId, pid, pushWithEndpoint);
        }
        if (want('object-role') && disclose) {
          const roles = await pool.query(
            `SELECT id::text AS id, object_type, object_id::text AS object_id, role
               FROM object_role_grants
              WHERE subject_type = 'account' AND subject_id = $1::uuid
                AND (expires_at IS NULL OR expires_at > NOW())`,
            [pid],
          );
          for (const r of roles.rows) {
            const oType = String(r.object_type) as ExplorerObjectType;
            await pushWithEndpoint(
              { id: `object-role:${seed.nodeId}->${oType}:${r.object_id}:${r.id}`, kind: 'object-role', from: seed.nodeId, to: `${oType}:${r.object_id}`, attrs: { role: r.role }, bases: ['object-role'] },
              oType,
              String(r.object_id),
            );
          }
        }
        if (want('knowledge-attached')) {
          // Group knowledge writers where viewer is root session or active member/live steward of that Group
          const gkw = await pool.query(
            `SELECT gkw.group_id::text AS group_id, gkw.granted_by::text AS granted_by, gkw.reason
               FROM group_knowledge_writers gkw
               JOIN principals gp ON gp.id = gkw.group_id AND gp.kind = 'group' AND gp.status = 'active'
              WHERE gkw.account_id = $1::uuid AND (gkw.expires_at IS NULL OR gkw.expires_at > NOW())`,
            [pid],
          );
          for (const row of gkw.rows) {
            const access = await this.canSeeGroupKnowledgeWriters(ctx, String(row.group_id));
            if (!access.admitted) continue;
            await pushWithEndpoint(
              {
                id: `knowledge-attached:group-writer:${seed.nodeId}->group:${row.group_id}`,
                kind: 'knowledge-attached',
                from: seed.nodeId,
                to: `group:${row.group_id}`,
                attrs: {
                  edgeRole: 'knowledge-writer',
                  ...(access.showProvenance ? { grantedBy: row.granted_by ?? null, reason: row.reason } : {}),
                },
              },
              'group',
              String(row.group_id),
            );
          }
        }
      }

      if (seed.kind === 'agent' && want('inherits') && typeof seedNode.attrs.boundTaskId === 'string') {
        const boundTaskId = seedNode.attrs.boundTaskId;
        if (hasObjectPageReadScope(viewer.actor, 'task')) {
          await pushWithEndpoint(
            { id: `inherits:${seed.nodeId}->task:${boundTaskId}`, kind: 'inherits', from: seed.nodeId, to: `task:${boundTaskId}`, attrs: { role: 'bound-task-context' }, bases: ['bound-task-context'] },
            'task',
            boundTaskId,
          );
        }
      }

      if (want('profile-assignee') && disclose) {
        const assigns = await pool.query(
          `SELECT apa.id::text AS assignment_id, ap.id::text AS profile_id
             FROM access_profile_assignments apa
             JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
            WHERE apa.assignee_type = 'principal' AND apa.assignee_id = $1::uuid`,
          [pid],
        );
        for (const a of assigns.rows) {
          await pushWithEndpoint(
            { id: `profile-assignee:${seed.nodeId}->access-profile:${a.profile_id}`, kind: 'profile-assignee', from: seed.nodeId, to: `access-profile:${a.profile_id}`, attrs: { assignmentId: a.assignment_id } },
            'access-profile',
            String(a.profile_id),
          );
        }
      }
      return;
    }

    // 2. Group seed
    if (seed.kind === 'group') {
      const gid = seed.rawId;
      const canAuth = await this.canSeeGroupAuthority(viewer, gid);

      if (want('member-of')) {
        const members = await pool.query(
          `SELECT gm.account_principal_id::text AS account_id, gm.source
             FROM group_members gm
             JOIN principals p ON p.id = gm.account_principal_id AND p.status = 'active'
            WHERE gm.group_id = $1::uuid`,
          [gid],
        );
        const ids = members.rows.map((r) => String(r.account_id));
        if (ids.length > 0) {
          const visiblePrincipals = await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: ids });
          const visibleSet = new Set(visiblePrincipals.map((p) => p.id));
          for (const m of members.rows) {
            if (!visibleSet.has(String(m.account_id))) continue;
            await pushWithEndpoint(
              { id: `member-of:account:${m.account_id}->${seed.nodeId}`, kind: 'member-of', from: `account:${m.account_id}`, to: seed.nodeId, attrs: { source: m.source } },
              'account',
              String(m.account_id),
            );
          }
        }
      }

      if (want('steward-of')) {
        const stews = await pool.query(
          `SELECT gm.account_principal_id::text AS account_id, sr.role
             FROM group_members gm
             JOIN principals p ON p.id = gm.account_principal_id AND p.status = 'active'
             JOIN LATERAL (${liveStewardRows({ group: '$1::uuid', account: 'p.id', roles: "ARRAY['owner', 'manager']::text[]" })}) sr ON TRUE
            WHERE gm.group_id = $1::uuid`,
          [gid],
        );
        const ids = stews.rows.map((r) => String(r.account_id));
        if (ids.length > 0) {
          const visibleSet = new Set((await principalService.listPrincipals(viewer.manage === true, undefined, { principalIds: ids })).map((p) => p.id));
          for (const s of stews.rows) {
            if (!visibleSet.has(String(s.account_id))) continue;
            await pushWithEndpoint(
              { id: `steward-of:account:${s.account_id}->${seed.nodeId}`, kind: 'steward-of', from: `account:${s.account_id}`, to: seed.nodeId, attrs: { role: s.role } },
              'account',
              String(s.account_id),
            );
          }
        }
      }

      if (want('owns')) {
        await this.collectOwnedObjects(seed.nodeId, gid, pushWithEndpoint);
      }

      if (want('holds-grant') && canAuth) {
        const grants = await pool.query(
          `SELECT id::text AS id, resource_type, resource_id::text AS resource_id, verb
             FROM grants
            WHERE grantee_type = 'group' AND grantee_id = $1::uuid
              AND (expires_at IS NULL OR expires_at > NOW())`,
          [gid],
        );
        for (const g of grants.rows) {
          await pushWithEndpoint(
            { id: `holds-grant:${seed.nodeId}->grant:${g.id}`, kind: 'holds-grant', from: seed.nodeId, to: `grant:${g.id}`, attrs: { resourceType: g.resource_type, resourceId: g.resource_id ?? null, verb: g.verb } },
            'grant',
            String(g.id),
          );
        }
      }

      if (want('object-role') && canAuth) {
        const roles = await pool.query(
          `SELECT id::text AS id, object_type, object_id::text AS object_id, role
             FROM object_role_grants
            WHERE subject_type = 'group' AND subject_id = $1::uuid
              AND (expires_at IS NULL OR expires_at > NOW())`,
          [gid],
        );
        for (const r of roles.rows) {
          const oType = String(r.object_type) as ExplorerObjectType;
          await pushWithEndpoint(
            { id: `object-role:${seed.nodeId}->${oType}:${r.object_id}:${r.id}`, kind: 'object-role', from: seed.nodeId, to: `${oType}:${r.object_id}`, attrs: { role: r.role }, bases: ['object-role'] },
            oType,
            String(r.object_id),
          );
        }
      }

      if (want('profile-assignee') && canAuth) {
        const assigns = await pool.query(
          `SELECT apa.id::text AS assignment_id, ap.id::text AS profile_id
             FROM access_profile_assignments apa
             JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
            WHERE apa.assignee_type = 'group' AND apa.assignee_id = $1::uuid`,
          [gid],
        );
        for (const a of assigns.rows) {
          await pushWithEndpoint(
            { id: `profile-assignee:${seed.nodeId}->access-profile:${a.profile_id}`, kind: 'profile-assignee', from: seed.nodeId, to: `access-profile:${a.profile_id}`, attrs: { assignmentId: a.assignment_id } },
            'access-profile',
            String(a.profile_id),
          );
        }
      }

      if (want('linked-to')) {
        // Mirror directory-group-references rule strictly through DirectoryCarriageService
        const refs = await directoryCarriageService.listReferences(this.projectionScopeOf(viewer));
        for (const ref of refs) {
          if (ref.boundGroupId?.toLowerCase() === gid) {
            await pushWithEndpoint(
              { id: `linked-to:${seed.nodeId}->directory-group-ref:${ref.id}`, kind: 'linked-to', from: seed.nodeId, to: `directory-group-ref:${ref.id}`, attrs: {} },
              'directory-group-ref',
              ref.id,
            );
          }
        }
        // identity-provider strictly isRootLoginSession ONLY
        if (isRootLoginSession(viewer) && typeof seedNode.attrs.identityProviderId === 'string') {
          const idpId = seedNode.attrs.identityProviderId;
          await pushWithEndpoint(
            { id: `linked-to:${seed.nodeId}->identity-provider:${idpId}`, kind: 'linked-to', from: seed.nodeId, to: `identity-provider:${idpId}`, attrs: { externalGroupRef: seedNode.attrs.externalGroupRef ?? null } },
            'identity-provider',
            idpId,
          );
        }
      }

      if (want('knowledge-attached')) {
        // group_knowledge_writers
        const kwAccess = await this.canSeeGroupKnowledgeWriters(ctx, gid);
        if (kwAccess.admitted) {
          const writers = await pool.query(
            `SELECT gkw.account_id::text AS account_id, gkw.granted_by::text AS granted_by, gkw.reason
               FROM group_knowledge_writers gkw
               JOIN group_members gm ON gm.group_id = gkw.group_id AND gm.account_principal_id = gkw.account_id
               JOIN principals p ON p.id = gkw.account_id AND p.kind = 'human' AND p.status = 'active' AND p.parent_principal_id IS NULL
              WHERE gkw.group_id = $1::uuid AND (gkw.expires_at IS NULL OR gkw.expires_at > NOW())`,
            [gid],
          );
          for (const w of writers.rows) {
            await pushWithEndpoint(
              {
                id: `knowledge-attached:group-writer:account:${w.account_id}->${seed.nodeId}`,
                kind: 'knowledge-attached',
                from: `account:${w.account_id}`,
                to: seed.nodeId,
                attrs: {
                  edgeRole: 'knowledge-writer',
                  ...(kwAccess.showProvenance ? { grantedBy: w.granted_by ?? null, reason: w.reason } : {}),
                },
              },
              'account',
              String(w.account_id),
            );
          }
        }
        // knowledge_public_group_writers -> knowledge-source
        const pubSources = await pool.query(
          `SELECT gw.source_id::text AS source_id, gw.added_by::text AS added_by, gw.approval_id::text AS approval_id, gw.reason
             FROM knowledge_public_group_writers gw
            WHERE gw.group_id = $1::uuid AND (gw.expires_at IS NULL OR gw.expires_at > NOW())`,
          [gid],
        );
        for (const s of pubSources.rows) {
          const standing = await this.resolveKnowledgeSourceStanding(ctx, String(s.source_id));
          if (!standing) continue;
          await pushWithEndpoint(
            {
              id: `knowledge-attached:public-group-writer:${seed.nodeId}->knowledge-source:${s.source_id}`,
              kind: 'knowledge-attached',
              from: seed.nodeId,
              to: `knowledge-source:${s.source_id}`,
              attrs: {
                edgeRole: 'knowledge-writer',
                ...(standing.tier === 'root' ? { addedBy: s.added_by ?? null, approvalId: s.approval_id ?? null, reason: s.reason } : {}),
              },
            },
            'knowledge-source',
            String(s.source_id),
          );
        }
      }
      return;
    }

    // 3. Grant seed
    if (seed.kind === 'grant') {
      const gRes = await pool.query(
        `SELECT id::text AS id, grantee_type, grantee_id::text AS grantee_id, resource_type, resource_id::text AS resource_id, verb
           FROM grants WHERE id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
        [seed.rawId],
      );
      const g = gRes.rows[0];
      if (!g) return;
      if (want('holds-grant')) {
        if (g.grantee_type === 'group') {
          await pushWithEndpoint(
            { id: `holds-grant:group:${g.grantee_id}->${seed.nodeId}`, kind: 'holds-grant', from: `group:${g.grantee_id}`, to: seed.nodeId, attrs: { verb: g.verb } },
            'group',
            String(g.grantee_id),
          );
        } else if (g.grantee_type === 'principal') {
          const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [g.grantee_id])).rows[0];
          if (pRow) {
            const pKind = principalKindToMapKind(String(pRow.kind));
            await pushWithEndpoint(
              { id: `holds-grant:${pKind}:${g.grantee_id}->${seed.nodeId}`, kind: 'holds-grant', from: `${pKind}:${g.grantee_id}`, to: seed.nodeId, attrs: { verb: g.verb } },
              pKind,
              String(g.grantee_id),
            );
          }
        }
        if (g.resource_id && isExplorerObjectKind(String(g.resource_type) as MapNodeKind)) {
          const rType = String(g.resource_type) as ExplorerObjectType;
          await pushWithEndpoint(
            { id: `holds-grant:${seed.nodeId}->${rType}:${g.resource_id}`, kind: 'holds-grant', from: seed.nodeId, to: `${rType}:${g.resource_id}`, attrs: { verb: g.verb } },
            rType,
            String(g.resource_id),
          );
        }
      }
      return;
    }

    // 4. Warrant seed
    if (seed.kind === 'warrant') {
      const wRes = await pool.query(
        `SELECT id::text AS id, holder_principal_id::text AS holder_id FROM warrants WHERE id = $1::uuid AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1`,
        [seed.rawId],
      );
      const w = wRes.rows[0];
      if (!w) return;
      if (want('minted-under')) {
        const holderRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [w.holder_id])).rows[0];
        if (holderRow) {
          const hKind = principalKindToMapKind(String(holderRow.kind));
          await pushWithEndpoint(
            { id: `minted-under:${hKind}:${w.holder_id}->${seed.nodeId}`, kind: 'minted-under', from: `${hKind}:${w.holder_id}`, to: seed.nodeId, attrs: { role: 'holder' } },
            hKind,
            String(w.holder_id),
          );
        }
        const agents = await pool.query(
          `SELECT id::text AS id FROM principals WHERE minted_under_warrant_id = $1::uuid AND status = 'active'`,
          [seed.rawId],
        );
        for (const a of agents.rows) {
          await pushWithEndpoint(
            { id: `minted-under:agent:${a.id}->${seed.nodeId}`, kind: 'minted-under', from: `agent:${a.id}`, to: seed.nodeId, attrs: { role: 'minted' } },
            'agent',
            String(a.id),
          );
        }
        const anchors = await pool.query(
          `SELECT anchor_type, anchor_id::text AS anchor_id FROM warrant_anchors WHERE warrant_id = $1::uuid`,
          [seed.rawId],
        );
        for (const anc of anchors.rows) {
          const aType = String(anc.anchor_type) as ExplorerObjectType;
          await pushWithEndpoint(
            { id: `minted-under:${seed.nodeId}->${aType}:${anc.anchor_id}`, kind: 'minted-under', from: seed.nodeId, to: `${aType}:${anc.anchor_id}`, attrs: { role: 'anchor' } },
            aType,
            String(anc.anchor_id),
          );
        }
      }
      return;
    }

    // 5. Access-Profile seed
    if (seed.kind === 'access-profile') {
      if (want('profile-assignee')) {
        const assigns = await pool.query(
          `SELECT apa.id::text AS assignment_id, apa.assignee_type, apa.assignee_id::text AS assignee_id
             FROM access_profile_assignments apa WHERE apa.profile_id = $1::uuid`,
          [seed.rawId],
        );
        for (const a of assigns.rows) {
          if (a.assignee_type === 'group') {
            if (!(await this.canSeeGroupAuthority(viewer, String(a.assignee_id)))) continue;
            await pushWithEndpoint(
              { id: `profile-assignee:group:${a.assignee_id}->${seed.nodeId}`, kind: 'profile-assignee', from: `group:${a.assignee_id}`, to: seed.nodeId, attrs: { assignmentId: a.assignment_id } },
              'group',
              String(a.assignee_id),
            );
          } else {
            if (!(await mayDiscloseMapAuthority(viewer, String(a.assignee_id)))) continue;
            const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [a.assignee_id])).rows[0];
            if (!pRow) continue;
            const pKind = principalKindToMapKind(String(pRow.kind));
            await pushWithEndpoint(
              { id: `profile-assignee:${pKind}:${a.assignee_id}->${seed.nodeId}`, kind: 'profile-assignee', from: `${pKind}:${a.assignee_id}`, to: seed.nodeId, attrs: { assignmentId: a.assignment_id } },
              pKind,
              String(a.assignee_id),
            );
          }
        }
        const rules = await pool.query(
          `SELECT apr.resource_type, apr.selector_form, apr.selector_ids, apr.verbs
             FROM access_profiles ap
             JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
            WHERE ap.id = $1::uuid AND ap.published_version_id IS NOT NULL`,
          [seed.rawId],
        );
        for (const rule of rules.rows) {
          const rType = String(rule.resource_type);
          const ids: string[] = Array.isArray(rule.selector_ids) ? rule.selector_ids.map(String) : [];
          if (rule.selector_form === 'exact' && isExplorerObjectKind(rType as MapNodeKind)) {
            for (const tid of ids) {
              await pushWithEndpoint(
                { id: `profile-assignee:${seed.nodeId}->${rType}:${tid}`, kind: 'profile-assignee', from: seed.nodeId, to: `${rType}:${tid}`, attrs: { selectorForm: 'exact', verbs: rule.verbs } },
                rType as ExplorerObjectType,
                tid,
              );
            }
          } else if (rule.selector_form === 'all-in-project') {
            if (isExplorerObjectKind(rType as MapNodeKind) && !hasObjectPageReadScope(viewer.actor, rType as ExplorerObjectType)) {
              continue;
            }
            for (const pid of ids) {
              await pushWithEndpoint(
                { id: `profile-assignee:${seed.nodeId}->project:${pid}`, kind: 'profile-assignee', from: seed.nodeId, to: `project:${pid}`, attrs: { selectorForm: 'all-in-project', targetResourceType: rType, verbs: rule.verbs } },
                'project',
                pid,
              );
            }
          }
        }
      }
      return;
    }

    // 6. directory-group-ref seed
    if (seed.kind === 'directory-group-ref') {
      if (want('linked-to')) {
        if (typeof seedNode.attrs.boundGroupId === 'string') {
          const gid = seedNode.attrs.boundGroupId;
          await pushWithEndpoint(
            { id: `linked-to:group:${gid}->${seed.nodeId}`, kind: 'linked-to', from: `group:${gid}`, to: seed.nodeId, attrs: {} },
            'group',
            gid,
          );
        }
        if (isRootLoginSession(viewer) && typeof seedNode.attrs.identityProviderId === 'string') {
          const idpId = seedNode.attrs.identityProviderId;
          await pushWithEndpoint(
            { id: `linked-to:${seed.nodeId}->identity-provider:${idpId}`, kind: 'linked-to', from: seed.nodeId, to: `identity-provider:${idpId}`, attrs: {} },
            'identity-provider',
            idpId,
          );
        }
      }
      return;
    }

    // 7. identity-provider seed (isRootLoginSession ONLY)
    if (seed.kind === 'identity-provider') {
      if (!isRootLoginSession(viewer)) return;
      if (want('linked-to')) {
        const refs = await directoryCarriageService.listReferences(this.projectionScopeOf(viewer));
        for (const ref of refs) {
          if (ref.identityProviderId.toLowerCase() === seed.rawId) {
            await pushWithEndpoint(
              { id: `linked-to:directory-group-ref:${ref.id}->${seed.nodeId}`, kind: 'linked-to', from: `directory-group-ref:${ref.id}`, to: seed.nodeId, attrs: {} },
              'directory-group-ref',
              ref.id,
            );
          }
        }
        const boundGroups = await pool.query(
          `SELECT g.id::text AS id, g.external_group_ref FROM groups g JOIN principals gp ON gp.id = g.id AND gp.status = 'active'
            WHERE g.identity_provider_id = $1::uuid`,
          [seed.rawId],
        );
        for (const bg of boundGroups.rows) {
          await pushWithEndpoint(
            { id: `linked-to:group:${bg.id}->${seed.nodeId}`, kind: 'linked-to', from: `group:${bg.id}`, to: seed.nodeId, attrs: { externalGroupRef: bg.external_group_ref ?? null } },
            'group',
            String(bg.id),
          );
        }
      }
      return;
    }

    // 8. knowledge-source seed
    if (seed.kind === 'knowledge-source') {
      const standing = await this.resolveKnowledgeSourceStanding(ctx, seed.rawId);
      if (!standing) return;
      if (want('knowledge-attached')) {
        const compSql = standing.tier === 'root'
          ? `SELECT DISTINCT kcg.project_id::text AS project_id FROM knowledge_compartment_grants kcg WHERE kcg.source_id = $1::uuid AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW())`
          : `SELECT DISTINCT kcg.project_id::text AS project_id FROM knowledge_compartment_grants kcg WHERE kcg.source_id = $1::uuid AND kcg.project_id = ANY($2::uuid[]) AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW())`;
        const compParams = standing.tier === 'root' ? [seed.rawId] : [seed.rawId, standing.ownedProjectIds];
        const comps = await pool.query(compSql, compParams);
        for (const c of comps.rows) {
          await pushWithEndpoint(
            { id: `knowledge-attached:${seed.nodeId}->knowledge-compartment:${c.project_id}`, kind: 'knowledge-attached', from: seed.nodeId, to: `knowledge-compartment:${c.project_id}`, attrs: { edgeRole: 'compartment' } },
            'knowledge-compartment',
            String(c.project_id),
          );
        }
        // Public group writers & shared writers (provenance restricted to root login session)
        const groupWriters = await pool.query(
          `SELECT gw.group_id::text AS group_id, gw.added_by::text AS added_by, gw.approval_id::text AS approval_id, gw.reason
             FROM knowledge_public_group_writers gw
            WHERE gw.source_id = $1::uuid AND (gw.expires_at IS NULL OR gw.expires_at > NOW())`,
          [seed.rawId],
        );
        for (const gw of groupWriters.rows) {
          await pushWithEndpoint(
            {
              id: `knowledge-attached:public-group-writer:group:${gw.group_id}->${seed.nodeId}`,
              kind: 'knowledge-attached',
              from: `group:${gw.group_id}`,
              to: seed.nodeId,
              attrs: {
                edgeRole: 'knowledge-writer',
                ...(standing.tier === 'root' ? { addedBy: gw.added_by ?? null, approvalId: gw.approval_id ?? null, reason: gw.reason } : {}),
              },
            },
            'group',
            String(gw.group_id),
          );
        }
        const sharedWriters = await pool.query(
          `SELECT w.account_id::text AS account_id, w.added_by::text AS added_by, w.approval_id::text AS approval_id, w.reason
             FROM knowledge_shared_writers w
            WHERE w.source_id = $1::uuid AND (w.expires_at IS NULL OR w.expires_at > NOW())`,
          [seed.rawId],
        );
        for (const sw of sharedWriters.rows) {
          await pushWithEndpoint(
            {
              id: `knowledge-attached:shared-writer:account:${sw.account_id}->${seed.nodeId}`,
              kind: 'knowledge-attached',
              from: `account:${sw.account_id}`,
              to: seed.nodeId,
              attrs: {
                edgeRole: 'knowledge-writer',
                ...(standing.tier === 'root' ? { addedBy: sw.added_by ?? null, approvalId: sw.approval_id ?? null, reason: sw.reason } : {}),
              },
            },
            'account',
            String(sw.account_id),
          );
        }
      }
      return;
    }

    // 9. knowledge-compartment seed (Condition 5: label-only subjects for owner)
    if (seed.kind === 'knowledge-compartment') {
      const rootSession = isRootLoginSession(viewer);
      const pid = seed.rawId;
      if (want('knowledge-attached')) {
        const grants = await pool.query(
          `SELECT kcg.id::text AS id, kcg.source_id::text AS source_id, kcg.subject_type, kcg.subject_id::text AS subject_id,
                  kcg.operation, kcg.added_by, kcg.approval_id::text AS approval_id,
                  p.display_name AS user_display_name, p.handle AS user_handle, g.name AS group_name
             FROM knowledge_compartment_grants kcg
             LEFT JOIN principals p ON kcg.subject_type = 'user' AND p.id = kcg.subject_id
             LEFT JOIN groups g ON kcg.subject_type = 'group' AND g.id = kcg.subject_id
            WHERE kcg.project_id = $1::uuid AND (kcg.expires_at IS NULL OR kcg.expires_at > NOW())`,
          [pid],
        );
        const seenSources = new Set<string>();
        for (const row of grants.rows) {
          const sid = String(row.source_id);
          if (!seenSources.has(sid)) {
            seenSources.add(sid);
            await pushWithEndpoint(
              { id: `knowledge-attached:knowledge-source:${sid}->${seed.nodeId}`, kind: 'knowledge-attached', from: `knowledge-source:${sid}`, to: seed.nodeId, attrs: { edgeRole: 'compartment' } },
              'knowledge-source',
              sid,
            );
          }
          const op: 'read' | 'write' = row.operation === 'write' ? 'write' : 'read';
          if (rootSession) {
            const subKind: MapNodeKind = row.subject_type === 'group' ? 'group' : 'account';
            await pushWithEndpoint(
              {
                id: `knowledge-attached:${seed.nodeId}->${subKind}:${row.subject_id}:${op}`,
                kind: 'knowledge-attached',
                from: seed.nodeId,
                to: `${subKind}:${row.subject_id}`,
                attrs: { edgeRole: 'compartment-grant', operation: op, navigable: true, addedBy: row.added_by, approvalId: row.approval_id ?? null },
              },
              subKind,
              String(row.subject_id),
            );
          } else {
            // Condition 5: non-navigable label-only entry — ZERO principalId, groupId, handle, email, addedBy, approvalId, personalConsents
            const subjectKindLabel: 'Account' | 'Group' = row.subject_type === 'group' ? 'Group' : 'Account';
            const label = row.subject_type === 'group'
              ? String(row.group_name ?? 'Group')
              : String(row.user_display_name ?? row.user_handle ?? 'Account');
            const labelOnly: LabelOnlySubjectDTO = {
              subjectKindLabel,
              label,
              operation: op,
              navigable: false,
            };
            pushStandalone({
              id: `knowledge-attached:${seed.nodeId}->label:${row.id}`,
              kind: 'knowledge-attached',
              from: seed.nodeId,
              to: `label:${row.id}`,
              attrs: {
                edgeRole: 'compartment-grant',
                navigable: false,
                subject: labelOnly,
              },
            });
          }
        }
      }
      return;
    }

    // 10. class:<root|admin|authenticated> seed (non-verdict batched board-wide §2.4)
    if (seed.kind === 'class') {
      if (want('board-wide')) {
        const readableObjs = await this.collectSampleReadableObjectsForClass(ctx, seed.rawId as 'root' | 'admin' | 'authenticated');
        for (const obj of readableObjs) {
          pushStandalone(
            {
              id: `board-wide:${seed.nodeId}->${obj.id}`,
              kind: 'board-wide',
              from: seed.nodeId,
              to: obj.id,
              attrs: { classKey: seed.rawId },
              bases: [seed.rawId === 'authenticated' ? 'visibility' : seed.rawId === 'admin' ? 'administrator' : 'root'],
            },
            obj,
          );
        }
      }
      return;
    }

    // 11. Explorer object seeds: project | phase | task | report | skill | blueprint | personality | service
    if (isExplorerObjectKind(seed.kind)) {
      await this.collectObjectNeighbours(ctx, seed.kind, seed.rawId, seed.nodeId, want, pushWithEndpoint, pushStandalone);
    }
  }

  private async collectOwnedObjects(
    ownerNodeId: string,
    ownerId: string,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string) => Promise<void>,
  ): Promise<void> {
    const owned = await pool.query(
      `(SELECT 'project'::text AS type, id::text AS id FROM projects WHERE owner_principal_id = $1::uuid AND status = 'active')
       UNION ALL (SELECT 'task', id::text FROM tasks WHERE account_owner_principal_id = $1::uuid AND status <> 'archived')
       UNION ALL (SELECT 'report', id::text FROM reports WHERE account_owner_principal_id = $1::uuid AND deleted_at IS NULL AND status <> 'archived')
       UNION ALL (SELECT 'skill', id::text FROM skills WHERE owner_principal_id = $1::uuid)
       UNION ALL (SELECT 'blueprint', id::text FROM blueprints WHERE owner_principal_id = $1::uuid)`,
      [ownerId],
    );
    for (const r of owned.rows) {
      const oType = String(r.type) as ExplorerObjectType;
      await pushWithEndpoint(
        { id: `owns:${ownerNodeId}->${oType}:${r.id}`, kind: 'owns', from: ownerNodeId, to: `${oType}:${r.id}`, attrs: {}, bases: ['owner'] },
        oType,
        String(r.id),
      );
    }
  }

  private async collectSampleReadableObjectsForClass(
    ctx: MapViewerContext,
    classKey: 'root' | 'admin' | 'authenticated',
  ): Promise<MapNodeDTO[]> {
    const collected: Array<{ type: ExplorerObjectType; id: string; node: MapNodeDTO }> = [];
    for (const type of EXPLORER_OBJECT_TYPES) {
      if (!hasObjectPageReadScope(ctx.viewer.actor, type)) continue;
      const rows = await this.listCandidateObjectIds(type, ACCESS_MAP_PAGE_LIMIT * 2);
      for (const id of rows) {
        const node = await this.loadAdmittedNode(ctx, type, id);
        if (node) collected.push({ type, id, node });
        if (collected.length >= ACCESS_MAP_PAGE_LIMIT * 2) break;
      }
      if (collected.length >= ACCESS_MAP_PAGE_LIMIT * 2) break;
    }
    if (classKey === 'authenticated') {
      const authSet = await this.boardWideAuthenticatedReadableIds(collected.map((c) => ({ type: c.type, id: c.id })));
      return collected.filter((c) => authSet.has(`${c.type}:${c.id}`)).map((c) => c.node);
    }
    return collected.map((c) => c.node);
  }

  private async listCandidateObjectIds(type: ExplorerObjectType, limit: number): Promise<string[]> {
    switch (type) {
      case 'project':
        return (await pool.query(`SELECT id::text AS id FROM projects WHERE status = 'active' ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'phase':
        return (await pool.query(`SELECT ph.id::text AS id FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE ph.status <> 'archived' AND p.status = 'active' ORDER BY ph.id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'task':
        return (await pool.query(`SELECT id::text AS id FROM tasks WHERE status <> 'archived' ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'report':
        return (await pool.query(`SELECT id::text AS id FROM reports WHERE deleted_at IS NULL AND status <> 'archived' ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'skill':
        return (await pool.query(`SELECT id::text AS id FROM skills ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'blueprint':
        return (await pool.query(`SELECT id::text AS id FROM blueprints ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'personality':
        return (await pool.query(`SELECT id::text AS id FROM personalities WHERE retired_at IS NULL ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'service':
        return (await pool.query(`SELECT id::text AS id FROM services WHERE status <> 'retired' AND retired_at IS NULL ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
    }
  }

  private async collectObjectNeighbours(
    ctx: MapViewerContext,
    type: ExplorerObjectType,
    objectId: string,
    nodeId: string,
    want: (k: MapEdgeKind) => boolean,
    pushWithEndpoint: (edge: MapEdgeDTO, peerKind: MapNodeKind, peerRawId: string) => Promise<void>,
    pushStandalone: (edge: MapEdgeDTO, peer?: MapNodeDTO | null) => void,
  ): Promise<void> {
    const { viewer } = ctx;

    if (want('board-wide')) {
      const authReadable = await this.boardWideAuthenticatedReadableIds([{ type, id: objectId }]);
      const classRoot = (await this.loadAdmittedNode(ctx, 'class', 'root'))!;
      const classAdmin = (await this.loadAdmittedNode(ctx, 'class', 'admin'))!;
      pushStandalone(
        { id: `board-wide:class:root->${nodeId}`, kind: 'board-wide', from: 'class:root', to: nodeId, attrs: { classKey: 'root' }, bases: ['root'] },
        classRoot,
      );
      pushStandalone(
        { id: `board-wide:class:admin->${nodeId}`, kind: 'board-wide', from: 'class:admin', to: nodeId, attrs: { classKey: 'admin', roles: [...ADMINISTRATOR_ROLES].sort() }, bases: ['administrator'] },
        classAdmin,
      );
      if (authReadable.has(`${type}:${objectId}`)) {
        const classAuth = (await this.loadAdmittedNode(ctx, 'class', 'authenticated'))!;
        pushStandalone(
          { id: `board-wide:class:authenticated->${nodeId}`, kind: 'board-wide', from: 'class:authenticated', to: nodeId, attrs: { classKey: 'authenticated' }, bases: ['visibility'] },
          classAuth,
        );
      }
    }

    if (want('owns')) {
      const ownerSql = type === 'project'
        ? `SELECT owner_principal_id::text AS owner_id FROM projects WHERE id = $1::uuid AND owner_principal_id IS NOT NULL`
        : type === 'task'
          ? `SELECT account_owner_principal_id::text AS owner_id FROM tasks WHERE id = $1::uuid AND account_owner_principal_id IS NOT NULL`
          : type === 'report'
            ? `SELECT account_owner_principal_id::text AS owner_id FROM reports WHERE id = $1::uuid AND account_owner_principal_id IS NOT NULL`
            : type === 'skill'
              ? `SELECT owner_principal_id::text AS owner_id FROM skills WHERE id = $1::uuid AND owner_principal_id IS NOT NULL`
              : type === 'blueprint'
                ? `SELECT owner_principal_id::text AS owner_id FROM blueprints WHERE id = $1::uuid AND owner_principal_id IS NOT NULL`
                : null;
      if (ownerSql) {
        const oRow = (await pool.query(ownerSql, [objectId])).rows[0];
        if (oRow?.owner_id) {
          const pRow = (await pool.query(`SELECT kind FROM principals WHERE id = $1::uuid`, [oRow.owner_id])).rows[0];
          if (pRow) {
            const oKind = principalKindToMapKind(String(pRow.kind));
            await pushWithEndpoint(
              { id: `owns:${oKind}:${oRow.owner_id}->${nodeId}`, kind: 'owns', from: `${oKind}:${oRow.owner_id}`, to: nodeId, attrs: {}, bases: ['owner'] },
              oKind,
              String(oRow.owner_id),
            );
          }
        }
      }
    }

    if (want('holds-grant')) {
      const grants = await pool.query(
        `SELECT id::text AS id, grantee_type, grantee_id::text AS grantee_id, verb
           FROM grants
          WHERE resource_type = $1 AND resource_id = $2::uuid
            AND (expires_at IS NULL OR expires_at > NOW())`,
        [type, objectId],
      );
      for (const g of grants.rows) {
        await pushWithEndpoint(
          { id: `holds-grant:grant:${g.id}->${nodeId}`, kind: 'holds-grant', from: `grant:${g.id}`, to: nodeId, attrs: { verb: g.verb } },
          'grant',
          String(g.id),
        );
      }
    }

    if (want('object-role') && ['project', 'phase', 'task', 'report', 'skill', 'blueprint'].includes(type)) {
      const roles = await pool.query(
        `SELECT id::text AS id, subject_type, subject_id::text AS subject_id, role
           FROM object_role_grants
          WHERE object_type = $1 AND object_id = $2::uuid
            AND (expires_at IS NULL OR expires_at > NOW())`,
        [type, objectId],
      );
      for (const r of roles.rows) {
        if (r.subject_type === 'group') {
          if (!(await this.canSeeGroupAuthority(viewer, String(r.subject_id)))) continue;
          await pushWithEndpoint(
            { id: `object-role:group:${r.subject_id}->${nodeId}:${r.id}`, kind: 'object-role', from: `group:${r.subject_id}`, to: nodeId, attrs: { role: r.role }, bases: ['object-role'] },
            'group',
            String(r.subject_id),
          );
        } else {
          if (!(await mayDiscloseMapAuthority(viewer, String(r.subject_id)))) continue;
          await pushWithEndpoint(
            { id: `object-role:account:${r.subject_id}->${nodeId}:${r.id}`, kind: 'object-role', from: `account:${r.subject_id}`, to: nodeId, attrs: { role: r.role }, bases: ['object-role'] },
            'account',
            String(r.subject_id),
          );
        }
      }
    }

    if (want('profile-assignee')) {
      const profiles = await pool.query(
        `SELECT DISTINCT ap.id::text AS profile_id, apr.selector_form, apr.verbs
           FROM access_profiles ap
           JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
          WHERE ap.published_version_id IS NOT NULL
            AND ((apr.resource_type = $1 AND apr.selector_form = 'exact' AND $2::uuid = ANY(apr.selector_ids))
              OR (apr.selector_form = 'all-in-project' AND $1 = 'project' AND $2::uuid = ANY(apr.selector_ids)))`,
        [type, objectId],
      );
      for (const p of profiles.rows) {
        await pushWithEndpoint(
          { id: `profile-assignee:access-profile:${p.profile_id}->${nodeId}`, kind: 'profile-assignee', from: `access-profile:${p.profile_id}`, to: nodeId, attrs: { selectorForm: p.selector_form, verbs: p.verbs } },
          'access-profile',
          String(p.profile_id),
        );
      }
    }

    if (want('minted-under') && ['project', 'phase', 'task'].includes(type)) {
      const anchors = await pool.query(
        `SELECT w.id::text AS warrant_id
           FROM warrant_anchors wa
           JOIN warrants w ON w.id = wa.warrant_id
          WHERE wa.anchor_type = $1 AND wa.anchor_id = $2::uuid
            AND w.status = 'active' AND (w.expires_at IS NULL OR w.expires_at > NOW())`,
        [type, objectId],
      );
      for (const a of anchors.rows) {
        await pushWithEndpoint(
          { id: `minted-under:warrant:${a.warrant_id}->${nodeId}`, kind: 'minted-under', from: `warrant:${a.warrant_id}`, to: nodeId, attrs: { role: 'anchor' } },
          'warrant',
          String(a.warrant_id),
        );
      }
    }

    // Containment & inheritance
    if (type === 'project') {
      if (want('contains')) {
        const phases = await pool.query(
          `SELECT id::text AS id FROM phases WHERE project_id = $1::uuid AND status <> 'archived'`,
          [objectId],
        );
        for (const ph of phases.rows) {
          await pushWithEndpoint(
            { id: `contains:${nodeId}->phase:${ph.id}`, kind: 'contains', from: nodeId, to: `phase:${ph.id}`, attrs: {} },
            'phase',
            String(ph.id),
          );
        }
        const tasks = await pool.query(
          `SELECT id::text AS id FROM tasks WHERE project_id = $1::uuid AND status <> 'archived'`,
          [objectId],
        );
        for (const t of tasks.rows) {
          await pushWithEndpoint(
            { id: `contains:${nodeId}->task:${t.id}`, kind: 'contains', from: nodeId, to: `task:${t.id}`, attrs: {} },
            'task',
            String(t.id),
          );
        }
      }
      if (want('report-of')) {
        const rpts = await pool.query(
          `SELECT id::text AS id FROM reports WHERE project_id = $1::uuid AND deleted_at IS NULL AND status <> 'archived'`,
          [objectId],
        );
        for (const r of rpts.rows) {
          await pushWithEndpoint(
            { id: `report-of:${nodeId}->report:${r.id}`, kind: 'report-of', from: nodeId, to: `report:${r.id}`, attrs: {} },
            'report',
            String(r.id),
          );
        }
      }
      if (want('skill-attached')) {
        const skills = await pool.query(`SELECT skill_id::text AS skill_id FROM project_skills WHERE project_id = $1::uuid`, [objectId]);
        for (const s of skills.rows) {
          await pushWithEndpoint(
            { id: `skill-attached:${nodeId}->skill:${s.skill_id}`, kind: 'skill-attached', from: nodeId, to: `skill:${s.skill_id}`, attrs: {} },
            'skill',
            String(s.skill_id),
          );
        }
      }
    } else if (type === 'phase') {
      const phRow = (await pool.query(`SELECT project_id::text AS project_id, restricted_access FROM phases WHERE id = $1::uuid`, [objectId])).rows[0];
      if (want('contains')) {
        if (phRow?.project_id) {
          await pushWithEndpoint(
            { id: `contains:project:${phRow.project_id}->${nodeId}`, kind: 'contains', from: `project:${phRow.project_id}`, to: nodeId, attrs: {} },
            'project',
            String(phRow.project_id),
          );
        }
        const tasks = await pool.query(`SELECT id::text AS id FROM tasks WHERE phase_id = $1::uuid AND status <> 'archived'`, [objectId]);
        for (const t of tasks.rows) {
          await pushWithEndpoint(
            { id: `contains:${nodeId}->task:${t.id}`, kind: 'contains', from: nodeId, to: `task:${t.id}`, attrs: {} },
            'task',
            String(t.id),
          );
        }
      }
      if (want('inherits') && phRow?.project_id && phRow.restricted_access !== true) {
        await pushWithEndpoint(
          { id: `inherits:project:${phRow.project_id}->${nodeId}`, kind: 'inherits', from: `project:${phRow.project_id}`, to: nodeId, attrs: {} },
          'project',
          String(phRow.project_id),
        );
      }
    } else if (type === 'task') {
      const tRow = (await pool.query(
        `SELECT t.project_id::text AS project_id, t.phase_id::text AS phase_id, t.restricted_access,
                COALESCE(ph.restricted_access, FALSE) AS phase_restricted
           FROM tasks t LEFT JOIN phases ph ON ph.id = t.phase_id WHERE t.id = $1::uuid`,
        [objectId],
      )).rows[0];
      if (tRow) {
        if (want('contains')) {
          if (tRow.phase_id) {
            // E338: pushWithEndpoint gates phase via canReadObjectForPage -> omitted if viewer cannot read restricted phase!
            await pushWithEndpoint(
              { id: `contains:phase:${tRow.phase_id}->${nodeId}`, kind: 'contains', from: `phase:${tRow.phase_id}`, to: nodeId, attrs: {} },
              'phase',
              String(tRow.phase_id),
            );
          }
          if (tRow.project_id) {
            await pushWithEndpoint(
              { id: `contains:project:${tRow.project_id}->${nodeId}`, kind: 'contains', from: `project:${tRow.project_id}`, to: nodeId, attrs: {} },
              'project',
              String(tRow.project_id),
            );
          }
        }
        if (want('inherits') && tRow.restricted_access !== true) {
          if (tRow.project_id && tRow.phase_restricted !== true) {
            await pushWithEndpoint(
              { id: `inherits:project:${tRow.project_id}->${nodeId}`, kind: 'inherits', from: `project:${tRow.project_id}`, to: nodeId, attrs: {} },
              'project',
              String(tRow.project_id),
            );
          }
          if (tRow.phase_id && tRow.phase_restricted === true) {
            // Only visible if viewer can read the restricted phase (E338)
            await pushWithEndpoint(
              { id: `inherits:phase:${tRow.phase_id}->${nodeId}`, kind: 'inherits', from: `phase:${tRow.phase_id}`, to: nodeId, attrs: {} },
              'phase',
              String(tRow.phase_id),
            );
          }
        }
      }
      if (want('inherits') && hasObjectPageReadScope(viewer.actor, 'task')) {
        const boundAgents = await pool.query(
          `SELECT id::text AS id FROM principals
            WHERE kind = 'agent' AND status = 'active' AND legacy_identity = FALSE AND bound_task_id = $1::uuid`,
          [objectId],
        );
        for (const ba of boundAgents.rows) {
          if (!(await mayDiscloseMapAuthority(viewer, String(ba.id)))) continue;
          await pushWithEndpoint(
            { id: `inherits:agent:${ba.id}->${nodeId}`, kind: 'inherits', from: `agent:${ba.id}`, to: nodeId, attrs: { role: 'bound-task-context' }, bases: ['bound-task-context'] },
            'agent',
            String(ba.id),
          );
        }
      }

      if (want('report-of')) {
        const rpts = await pool.query(
          `SELECT DISTINCT r.id::text AS id
             FROM reports r
            WHERE r.deleted_at IS NULL AND r.status <> 'archived'
              AND (r.source_task_id = $1::uuid
                   OR $1::uuid = ANY(COALESCE(r.task_ids, ARRAY[]::uuid[]))
                   OR EXISTS (SELECT 1 FROM task_references tr WHERE tr.task_id = $1::uuid AND tr.kind = 'report' AND tr.target_id = r.id AND tr.unlinked_at IS NULL))`,
          [objectId],
        );
        for (const r of rpts.rows) {
          await pushWithEndpoint(
            { id: `report-of:${nodeId}->report:${r.id}`, kind: 'report-of', from: nodeId, to: `report:${r.id}`, attrs: {} },
            'report',
            String(r.id),
          );
        }
      }
    } else if (type === 'report') {
      if (want('report-of')) {
        const rRow = (await pool.query(
          `SELECT project_id::text AS project_id, source_task_id::text AS source_task_id, task_ids FROM reports WHERE id = $1::uuid`,
          [objectId],
        )).rows[0];
        if (rRow?.project_id) {
          await pushWithEndpoint(
            { id: `report-of:project:${rRow.project_id}->${nodeId}`, kind: 'report-of', from: `project:${rRow.project_id}`, to: nodeId, attrs: {} },
            'project',
            String(rRow.project_id),
          );
        }
        const refTasks = await pool.query(
          `SELECT task_id::text AS task_id FROM task_references WHERE kind = 'report' AND target_id = $1::uuid AND unlinked_at IS NULL`,
          [objectId],
        );
        const taskIds = new Set<string>([
          ...(rRow?.source_task_id ? [String(rRow.source_task_id)] : []),
          ...(Array.isArray(rRow?.task_ids) ? rRow.task_ids.map(String) : []),
          ...refTasks.rows.map((row) => String(row.task_id)),
        ]);
        for (const tid of taskIds) {
          await pushWithEndpoint(
            { id: `report-of:task:${tid}->${nodeId}`, kind: 'report-of', from: `task:${tid}`, to: nodeId, attrs: {} },
            'task',
            tid,
          );
        }
      }
    } else if (type === 'skill') {
      if (want('skill-attached')) {
        const projs = await pool.query(`SELECT project_id::text AS project_id FROM project_skills WHERE skill_id = $1::uuid`, [objectId]);
        for (const pr of projs.rows) {
          await pushWithEndpoint(
            { id: `skill-attached:project:${pr.project_id}->${nodeId}`, kind: 'skill-attached', from: `project:${pr.project_id}`, to: nodeId, attrs: {} },
            'project',
            String(pr.project_id),
          );
        }
      }
    }
  }

  /**
   * GET /access-map/why — live `sqlCondition(..., { includeSources: true })` explanation
   * with `visibleNominatingEdges` strict parity (`why <= map`, Condition 1, E1056 #2).
   */
  async why(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    principal: MapNodeDTO;
    object: MapNodeDTO;
    verdicts: Array<{
      action: AuthorizationAction;
      allowed: boolean;
      bases: string[];
      nominatedBy: WhyNominatingEdge[];
    }>;
    boardWide: {
      readableByEveryAuthenticatedPrincipal: boolean;
      administratorRoles: string[];
      rootSentinel: string;
    };
    semantics: string;
    evaluatedAt: string;
  }> {
    rejectUnknownParams(rawQuery, ['principal', 'object', 'action']);
    const principalRaw = rawQuery.principal;
    if (typeof principalRaw !== 'string' || !UUID.test(principalRaw)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'principal must be a full UUID');
    }
    const principalId = principalRaw.toLowerCase();
    const objParsed = parseNodeId(rawQuery.object);
    if (!isExplorerObjectKind(objParsed.kind)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'object must be an explorer object <type>:<uuid>');
    }
    const actionFilter = rawQuery.action !== undefined ? String(rawQuery.action) : null;
    if (actionFilter !== null && !(AUTHORIZATION_ACTIONS as readonly string[]).includes(actionFilter)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', `Invalid action: ${actionFilter}`);
    }

    const { viewer } = ctx;
    if (!(await mayDiscloseMapAuthority(viewer, principalId))) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }
    const principalNode = await this.loadAdmittedNode(ctx, 'account', principalId)
      ?? await this.loadAdmittedNode(ctx, 'connector', principalId)
      ?? await this.loadAdmittedNode(ctx, 'agent', principalId);
    const objectNode = await this.loadAdmittedNode(ctx, objParsed.kind, objParsed.rawId);
    if (!principalNode || !objectNode) {
      throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Node not found');
    }

    const actor = principalId === viewer.actor.principalId
      ? viewer.actor
      : await accessExplorerService.actorFor(principalId);
    const rawVerdicts: ActionVerdict[] = actor
      ? await accessExplorerService.verdict(actor, objParsed.kind as ExplorerType, objParsed.rawId)
      : [];

    const nominating = await this.visibleNominatingEdges(ctx, principalNode, objParsed.kind, objParsed.rawId);
    const authWide = await this.boardWideAuthenticatedReadableIds([{ type: objParsed.kind, id: objParsed.rawId }]);

    const selected = actionFilter
      ? rawVerdicts.filter((v) => v.action === actionFilter)
      : rawVerdicts;

    const verdicts = selected.map((v) => ({
      action: v.action,
      allowed: true,
      bases: v.sources,
      nominatedBy: nominating.filter((edge) => v.sources.some((basis) => edge.matchesBasis(basis))).map((e) => e.edge),
    }));

    return {
      principal: principalNode,
      object: objectNode,
      verdicts,
      boardWide: {
        readableByEveryAuthenticatedPrincipal: authWide.has(`${objParsed.kind}:${objParsed.rawId}`),
        administratorRoles: [...ADMINISTRATOR_ROLES].sort(),
        rootSentinel: 'every action',
      },
      semantics: ACCESS_MAP_SEMANTICS,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * Filters nominating edges strictly through the caller's `/access-map/neighbours`
   * visibility (`why <= map`, Condition 1): concealed restricted Phases (`E338`),
   * non-steward Group edges, bearer-concealed Warrants, and out-of-scope endpoints
   * are NEVER disclosed.
   */
  private async visibleNominatingEdges(
    ctx: MapViewerContext,
    principalNode: MapNodeDTO,
    objectType: ExplorerObjectType,
    objectId: string,
  ): Promise<Array<{ edge: WhyNominatingEdge; matchesBasis: (basis: string) => boolean }>> {
    const out: Array<{ edge: WhyNominatingEdge; matchesBasis: (basis: string) => boolean }> = [];
    const objNodeId = `${objectType}:${objectId}`;
    const pId = principalNode.id.split(':')[1];
    const { viewer } = ctx;

    // 1. Direct grants on object or Project
    const grants = await pool.query(
      `SELECT g.id::text AS id, g.grantee_type, g.grantee_id::text AS grantee_id, g.resource_type, g.resource_id::text AS resource_id, g.verb
         FROM grants g
        WHERE (g.expires_at IS NULL OR g.expires_at > NOW())
          AND ((g.resource_type = $1 AND (g.resource_id = $2::uuid OR g.resource_id IS NULL))
               ${objectType === 'task' ? `OR (g.resource_type = 'project' AND g.resource_id = (SELECT t.project_id FROM tasks t WHERE t.id = $2::uuid))` : ''})`,
      [objectType, objectId],
    );
    for (const g of grants.rows) {
      if (g.grantee_type === 'principal' && String(g.grantee_id) === pId) {
        const gNode = await this.loadAdmittedNode(ctx, 'grant', String(g.id));
        if (gNode) {
          out.push({
            edge: { source: g.resource_type !== objectType ? 'inherited-project-grant' : 'grant', edgeId: `holds-grant:grant:${g.id}->${objNodeId}`, fromNodeId: `grant:${g.id}`, toNodeId: objNodeId, label: gNode.label },
            matchesBasis: (b) => b === 'grant' || b === 'inherited-project-grant',
          });
        }
      } else if (g.grantee_type === 'group') {
        const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [g.grantee_id, pId])).rows.length > 0;
        if (!isMem) continue;
        if (!(await this.canSeeGroupAuthority(viewer, String(g.grantee_id)))) continue;
        const gNode = await this.loadAdmittedNode(ctx, 'grant', String(g.id));
        if (gNode) {
          out.push({
            edge: { source: 'group-grant', edgeId: `holds-grant:group:${g.grantee_id}->grant:${g.id}`, fromNodeId: `group:${g.grantee_id}`, toNodeId: `grant:${g.id}`, label: gNode.label },
            matchesBasis: (b) => b === 'grant' || b === 'inherited-project-grant',
          });
        }
      }
    }

    // 2. Object-role grants (direct & inherited — E338 phase concealment enforced!)
    if (['project', 'phase', 'task', 'report', 'skill', 'blueprint'].includes(objectType)) {
      const roles = await pool.query(
        `SELECT org.id::text AS id, org.subject_type, org.subject_id::text AS subject_id, org.object_type, org.object_id::text AS object_id, org.role
           FROM object_role_grants org
          WHERE (org.expires_at IS NULL OR org.expires_at > NOW())
            AND ((org.object_type = $1 AND org.object_id = $2::uuid)
                 ${objectType === 'phase' ? `OR (org.object_type = 'project' AND org.object_id = (SELECT ph.project_id FROM phases ph WHERE ph.id = $2::uuid AND NOT ph.restricted_access))` : ''}
                 ${objectType === 'task' ? `OR (org.object_type = 'project' AND org.object_id = (SELECT t.project_id FROM tasks t LEFT JOIN phases ph ON ph.id = t.phase_id WHERE t.id = $2::uuid AND NOT (t.restricted_access OR COALESCE(ph.restricted_access, FALSE)))) OR (org.object_type = 'phase' AND org.object_id = (SELECT t.phase_id FROM tasks t JOIN phases ph ON ph.id = t.phase_id WHERE t.id = $2::uuid AND ph.restricted_access AND NOT t.restricted_access))` : ''})`,
        [objectType, objectId],
      );
      for (const r of roles.rows) {
        const targetType = String(r.object_type) as ExplorerObjectType;
        const targetId = String(r.object_id);
        // E338: endpoint must be readable on map (so concealed restricted Phase is omitted!)
        if (!hasObjectPageReadScope(viewer.actor, targetType) || !(await canReadObjectForPage(viewer.actor, targetType, targetId))) continue;
        if (r.subject_type === 'account' && String(r.subject_id) === pId) {
          out.push({
            edge: { source: targetType === objectType ? 'object-role' : `inherited-${targetType}-role`, edgeId: `object-role:${principalNode.id}->${targetType}:${targetId}:${r.id}`, fromNodeId: principalNode.id, toNodeId: `${targetType}:${targetId}`, label: `${r.role} on ${targetType}` },
            matchesBasis: (b) => b === 'object-role' || b === `inherited-${targetType}-role`,
          });
        } else if (r.subject_type === 'group') {
          const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [r.subject_id, pId])).rows.length > 0;
          if (!isMem || !(await this.canSeeGroupAuthority(viewer, String(r.subject_id)))) continue;
          out.push({
            edge: { source: targetType === objectType ? 'object-role' : `inherited-${targetType}-role`, edgeId: `object-role:group:${r.subject_id}->${targetType}:${targetId}:${r.id}`, fromNodeId: `group:${r.subject_id}`, toNodeId: `${targetType}:${targetId}`, label: `${r.role} via group` },
            matchesBasis: (b) => b === 'object-role' || b === `inherited-${targetType}-role`,
          });
        }
      }
    }

    // 3. Owning Group or Account owner
    const ownerRow = (await pool.query(
      objectType === 'project'
        ? `SELECT owner_principal_id::text AS owner_id FROM projects WHERE id = $1::uuid`
        : objectType === 'task'
          ? `SELECT t.account_owner_principal_id::text AS owner_id, t.project_id::text AS project_id, p.owner_principal_id::text AS project_owner_id FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = $1::uuid`
          : objectType === 'report'
            ? `SELECT account_owner_principal_id::text AS owner_id FROM reports WHERE id = $1::uuid`
            : objectType === 'skill'
              ? `SELECT owner_principal_id::text AS owner_id FROM skills WHERE id = $1::uuid`
              : objectType === 'blueprint'
                ? `SELECT owner_principal_id::text AS owner_id FROM blueprints WHERE id = $1::uuid`
                : `SELECT NULL::text AS owner_id`,
      [objectId],
    )).rows[0];
    if (ownerRow?.owner_id) {
      if (String(ownerRow.owner_id) === pId) {
        out.push({
          edge: { source: 'owner', edgeId: `owns:${principalNode.id}->${objNodeId}`, fromNodeId: principalNode.id, toNodeId: objNodeId, label: 'Direct owner' },
          matchesBasis: (b) => b === 'owner' || b === 'account-owner',
        });
      } else {
        const isGroupMem = (await pool.query(`SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid`, [ownerRow.owner_id, pId])).rows.length > 0;
        if (isGroupMem) {
          out.push({
            edge: { source: 'group-owner', edgeId: `owns:group:${ownerRow.owner_id}->${objNodeId}`, fromNodeId: `group:${ownerRow.owner_id}`, toNodeId: objNodeId, label: 'Owning group' },
            matchesBasis: (b) => b === 'group-owner' || b === 'account-group-owner',
          });
        }
      }
    }
    if (ownerRow?.project_owner_id && ownerRow?.project_id
        && hasObjectPageReadScope(viewer.actor, 'project')
        && (await canReadObjectForPage(viewer.actor, 'project', String(ownerRow.project_id)))) {
      const isProjMem = (await pool.query(`SELECT 1 FROM group_members gm JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active' WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid`, [ownerRow.project_owner_id, pId])).rows.length > 0;
      if (isProjMem) {
        out.push({
          edge: { source: 'group-project-owner', edgeId: `owns:group:${ownerRow.project_owner_id}->project:${ownerRow.project_id}`, fromNodeId: `group:${ownerRow.project_owner_id}`, toNodeId: `project:${ownerRow.project_id}`, label: 'Project owning group' },
          matchesBasis: (b) => b === 'group-project-owner' || b === 'account-group-project-owner',
        });
      }
    }

    // 4. Published Access Profiles (profile) — Condition 3 page-scope checked
    if (hasObjectPageReadScope(viewer.actor, objectType)) {
      const profs = await pool.query(
        `SELECT ap.id::text AS profile_id, ap.name, apa.assignee_type, apa.assignee_id::text AS assignee_id,
                apr.selector_form, apr.selector_ids
           FROM access_profile_assignments apa
           JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
           JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
          WHERE apr.resource_type = $1`,
        [objectType],
      );
      const objProjId = typeof (await this.loadActiveObjectRow(objectType, objectId))?.attrs?.projectId === 'string'
        ? String((await this.loadActiveObjectRow(objectType, objectId))?.attrs?.projectId)
        : (objectType === 'project' ? objectId : null);
      for (const p of profs.rows) {
        const ids: string[] = Array.isArray(p.selector_ids) ? p.selector_ids.map(String) : [];
        let targetsObject = false;
        let edgeTargetId = objNodeId;
        if (p.selector_form === 'exact' && ids.includes(objectId)) {
          targetsObject = true;
        } else if (p.selector_form === 'all-in-project' && objProjId && ids.includes(objProjId)) {
          if (hasObjectPageReadScope(viewer.actor, 'project') && (await canReadObjectForPage(viewer.actor, 'project', objProjId))) {
            targetsObject = true;
            edgeTargetId = `project:${objProjId}`;
          }
        } else if (p.selector_form === 'all-of-type' || (p.selector_form === 'all-except' && !ids.includes(objectId))) {
          targetsObject = true;
        }
        if (!targetsObject) continue;
        if (p.assignee_type === 'principal' && String(p.assignee_id) === pId) {
          out.push({
            edge: { source: 'profile', edgeId: `profile-assignee:${principalNode.id}->access-profile:${p.profile_id}`, fromNodeId: principalNode.id, toNodeId: `access-profile:${p.profile_id}`, label: String(p.name) },
            matchesBasis: (b) => b === 'profile',
          });
        } else if (p.assignee_type === 'group') {
          const isMem = (await pool.query(`SELECT 1 FROM group_members WHERE group_id = $1::uuid AND account_principal_id = $2::uuid`, [p.assignee_id, pId])).rows.length > 0;
          if (!isMem || !(await this.canSeeGroupAuthority(viewer, String(p.assignee_id)))) continue;
          out.push({
            edge: { source: 'profile', edgeId: `profile-assignee:group:${p.assignee_id}->access-profile:${p.profile_id}`, fromNodeId: `group:${p.assignee_id}`, toNodeId: `access-profile:${p.profile_id}`, label: `${p.name} (${edgeTargetId})` },
            matchesBasis: (b) => b === 'profile',
          });
        }
      }
    }

    // 5. Bound-task-context (agent bound_task_id -> task)
    if (principalNode.kind === 'agent' && typeof principalNode.attrs.boundTaskId === 'string') {
      const boundTaskId = principalNode.attrs.boundTaskId;
      if (hasObjectPageReadScope(viewer.actor, 'task') && (await canReadObjectForPage(viewer.actor, 'task', boundTaskId))) {
        out.push({
          edge: { source: 'bound-task-context', edgeId: `inherits:${principalNode.id}->task:${boundTaskId}`, fromNodeId: principalNode.id, toNodeId: `task:${boundTaskId}`, label: 'Bound task context' },
          matchesBasis: (b) => b === 'bound-task-context',
        });
      }
    }

    return out;
  }

  /**
   * GET /access-map/simulate — root login session ONLY.
   * Executes inside `BEGIN TRANSACTION READ ONLY` with `pg_try_advisory_xact_lock`
   * atomic 1-concurrent-run-per-caller cap and `SIMULATE_PAGE_LIMIT = 24`.
   * ONLY function in AccessMapService calling `verdictWithAssumedMembership`.
   */
  async simulate(
    ctx: MapViewerContext,
    rawQuery: Record<string, unknown>,
  ): Promise<{
    group: { groupId: string; name: string };
    tier: 'use' | 'edit';
    candidate: { principalId: string | null; label: string; template: 'account' | 'standard' };
    deltas: Array<{
      object: { type: ExplorerObjectType; id: string };
      action: AuthorizationAction;
      before: boolean;
      after: boolean;
      outcome: 'new' | 'already_held' | 'none';
      basesAfter: string[];
    }>;
    nextCursor: string | null;
    semantics: string;
    evaluatedAt: string;
  }> {
    const { viewer } = ctx;
    if (!viewer.loginSession) {
      throw new AccessMapError(403, 'LOGIN_SESSION_REQUIRED', 'Permission simulation requires a login session');
    }
    if (!viewer.root) {
      throw new AccessMapError(403, 'ROOT_SESSION_REQUIRED', 'Permission simulation requires a root login session');
    }

    rejectUnknownParams(rawQuery, ['groupId', 'tier', 'candidateId', 'object', 'cursor', 'limit']);

    const groupIdRaw = rawQuery.groupId;
    if (typeof groupIdRaw !== 'string' || !UUID.test(groupIdRaw)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'groupId must be a full UUID');
    }
    const groupId = groupIdRaw.toLowerCase();

    const tierRaw = rawQuery.tier ?? 'use';
    if (tierRaw !== 'use' && tierRaw !== 'edit') {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'tier must be use or edit');
    }
    const tier: 'use' | 'edit' = tierRaw;

    let candidateId: string | undefined;
    if (rawQuery.candidateId !== undefined && rawQuery.candidateId !== '') {
      if (typeof rawQuery.candidateId !== 'string' || !UUID.test(rawQuery.candidateId)) {
        throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId must be a full UUID');
      }
      candidateId = rawQuery.candidateId.toLowerCase();
    }

    const explicitObject = rawQuery.object !== undefined && rawQuery.object !== ''
      ? parseNodeId(rawQuery.object)
      : null;
    if (explicitObject && !isExplorerObjectKind(explicitObject.kind)) {
      throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'object must be an explorer object <type>:<uuid>');
    }

    const limit = parseLimit(rawQuery.limit, SIMULATE_PAGE_LIMIT);
    const afterKey = decodeCursor(rawQuery.cursor);
    const callerId = viewer.actor.principalId ?? viewer.actor.handle;

    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      const lockRes = await client.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended('access_map_simulate:' || $1, 0)) AS acquired`,
        [callerId],
      );
      if (lockRes.rows[0]?.acquired !== true) {
        await client.query('ROLLBACK');
        throw new AccessMapError(429, 'ACCESS_MAP_SIMULATE_CONCURRENT_LIMIT', 'Only one permission simulation may run at a time per caller');
      }

      const grpRes = await client.query(
        `SELECT g.id::text AS id, g.name FROM groups g JOIN principals gp ON gp.id = g.id AND gp.kind = 'group' AND gp.status = 'active' WHERE g.id = $1::uuid LIMIT 1`,
        [groupId],
      );
      if (!grpRes.rows[0]) {
        throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Group not found');
      }
      const groupName = String(grpRes.rows[0].name);

      let candidateActor: AuthorizationActor;
      let candidateMeta: { principalId: string | null; label: string; template: 'account' | 'standard' };
      if (candidateId) {
        const cRow = (await client.query(
          `SELECT id::text AS id, handle, display_name, kind, status, parent_principal_id, legacy_identity
             FROM principals WHERE id = $1::uuid LIMIT 1`,
          [candidateId],
        )).rows[0];
        if (!cRow) throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Candidate account not found');
        if (cRow.kind !== 'human' || cRow.status !== 'active' || cRow.parent_principal_id !== null || cRow.legacy_identity === true) {
          throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId must be an active parentless non-legacy human Account');
        }
        const actor = await accessExplorerService.actorFor(candidateId, client);
        if (!actor) throw new AccessMapError(400, 'INVALID_ACCESS_MAP_QUERY', 'candidateId could not resolve actor');
        candidateActor = actor;
        candidateMeta = {
          principalId: candidateId,
          label: String(cRow.display_name ?? cRow.handle),
          template: 'account',
        };
      } else {
        candidateActor = {
          principalId: BLANK_SIMULATION_CANDIDATE_ID,
          handle: '__simulate_standard_template__',
          role: 'user',
          scopes: scopesForRole('user'),
          authenticated: true,
          delegation: null,
        };
        candidateMeta = {
          principalId: null,
          label: 'Blank standard Account template',
          template: 'standard',
        };
      }

      let candidateTargets: Array<{ type: ExplorerObjectType; id: string }> = [];
      if (explicitObject) {
        const eType = explicitObject.kind as ExplorerObjectType;
        if (!(await canReadObjectForPage(viewer.actor, eType, explicitObject.rawId, client))) {
          throw new AccessMapError(404, 'ACCESS_MAP_NODE_NOT_FOUND', 'Object not found');
        }
        candidateTargets = [{ type: eType, id: explicitObject.rawId }];
      } else {
        candidateTargets = await this.nominateGroupSimulationTargets(groupId, client);
      }

      // Deterministic (type, id) order; cursor & page cap evaluated AFTER page-scope + read gate
      const sorted = [...candidateTargets].sort((a, b) => {
        const ka = `${a.type}:${a.id}`;
        const kb = `${b.type}:${b.id}`;
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      const afterFiltered = afterKey
        ? sorted.filter((t) => `${t.type}:${t.id}` > afterKey)
        : sorted;

      const visiblePage: Array<{ type: ExplorerObjectType; id: string }> = [];
      let hasMore = false;
      for (const target of afterFiltered) {
        const ok = explicitObject ? true : await canReadObjectForPage(viewer.actor, target.type, target.id, client);
        if (!ok) continue;
        if (visiblePage.length === limit) {
          hasMore = true;
          break;
        }
        visiblePage.push(target);
      }
      const nextCursor = hasMore && visiblePage.length > 0
        ? encodeCursor(`${visiblePage[visiblePage.length - 1].type}:${visiblePage[visiblePage.length - 1].id}`)
        : null;

      const assumeMembership: AssumedGroupMembership = {
        groupId,
        tier,
        candidatePrincipalId: candidateActor.principalId!,
        syntheticBlank: !candidateId,
      };

      const deltas: Array<{
        object: { type: ExplorerObjectType; id: string };
        action: AuthorizationAction;
        before: boolean;
        after: boolean;
        outcome: 'new' | 'already_held' | 'none';
        basesAfter: string[];
      }> = [];

      for (const target of visiblePage) {
        const beforeVerdicts = candidateId
          ? await accessExplorerService.verdict(candidateActor, target.type, target.id, client)
          : await accessExplorerService.verdict(candidateActor, target.type, target.id, client);
        const afterVerdicts = await accessExplorerService.verdictWithAssumedMembership(
          candidateActor,
          target.type,
          target.id,
          assumeMembership,
          client,
        );
        const beforeSet = new Set(beforeVerdicts.map((v) => v.action));
        const afterMap = new Map(afterVerdicts.map((v) => [v.action, v.sources]));
        for (const action of AUTHORIZATION_ACTIONS) {
          const before = beforeSet.has(action);
          const basesAfter = afterMap.get(action) ?? [];
          const after = afterMap.has(action);
          const outcome: 'new' | 'already_held' | 'none' = after
            ? (before ? 'already_held' : 'new')
            : 'none';
          deltas.push({ object: target, action, before, after, outcome, basesAfter });
        }
      }

      await client.query('COMMIT');
      return {
        group: { groupId, name: groupName },
        tier,
        candidate: candidateMeta,
        deltas,
        nextCursor,
        semantics: ACCESS_MAP_SEMANTICS,
        evaluatedAt: new Date().toISOString(),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async nominateGroupSimulationTargets(
    groupId: string,
    client: Queryable,
  ): Promise<Array<{ type: ExplorerObjectType; id: string }>> {
    const seen = new Map<string, { type: ExplorerObjectType; id: string }>();
    const add = (type: string, id: string | null | undefined) => {
      if (!id || !isExplorerObjectKind(type as MapNodeKind)) return;
      const t = type as ExplorerObjectType;
      const norm = id.toLowerCase();
      seen.set(`${t}:${norm}`, { type: t, id: norm });
    };

    // 1. Direct Group grants (exact & project-inherited tasks)
    const grants = await client.query(
      `SELECT resource_type, resource_id::text AS resource_id FROM grants
        WHERE grantee_type = 'group' AND grantee_id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW())`,
      [groupId],
    );
    for (const g of grants.rows) {
      if (g.resource_id) {
        add(String(g.resource_type), String(g.resource_id));
        if (g.resource_type === 'project') {
          const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE project_id = $1::uuid AND status <> 'archived'`, [g.resource_id]);
          for (const t of tasks.rows) add('task', String(t.id));
        }
      } else if (isExplorerObjectKind(String(g.resource_type) as MapNodeKind)) {
        const ids = await this.listCandidateObjectIdsForTx(String(g.resource_type) as ExplorerObjectType, SIMULATE_PAGE_LIMIT * 2, client);
        for (const id of ids) add(String(g.resource_type), id);
      }
    }

    // 2. Published profile assignments on Group
    const profs = await client.query(
      `SELECT apr.resource_type, apr.selector_form, apr.selector_ids
         FROM access_profile_assignments apa
         JOIN access_profiles ap ON ap.id = apa.profile_id AND ap.published_version_id IS NOT NULL
         JOIN access_profile_rules apr ON apr.version_id = ap.published_version_id
        WHERE apa.assignee_type = 'group' AND apa.assignee_id = $1::uuid`,
      [groupId],
    );
    for (const r of profs.rows) {
      const rType = String(r.resource_type);
      const ids: string[] = Array.isArray(r.selector_ids) ? r.selector_ids.map(String) : [];
      if (r.selector_form === 'exact') {
        for (const id of ids) add(rType, id);
      } else if (r.selector_form === 'all-in-project' && rType === 'task' && ids.length > 0) {
        const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE project_id = ANY($1::uuid[]) AND status <> 'archived'`, [ids]);
        for (const t of tasks.rows) add('task', String(t.id));
      } else if (isExplorerObjectKind(rType as MapNodeKind)) {
        const cIds = await this.listCandidateObjectIdsForTx(rType as ExplorerObjectType, SIMULATE_PAGE_LIMIT * 2, client);
        for (const id of cIds) add(rType, id);
      }
    }

    // 3. Object-role grants on Group
    const orgs = await client.query(
      `SELECT object_type, object_id::text AS object_id FROM object_role_grants
        WHERE subject_type = 'group' AND subject_id = $1::uuid AND (expires_at IS NULL OR expires_at > NOW())`,
      [groupId],
    );
    for (const o of orgs.rows) {
      add(String(o.object_type), String(o.object_id));
      if (o.object_type === 'project') {
        const phases = await client.query(`SELECT id::text AS id FROM phases WHERE project_id = $1::uuid AND status <> 'archived' AND NOT restricted_access`, [o.object_id]);
        for (const ph of phases.rows) add('phase', String(ph.id));
        const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE project_id = $1::uuid AND status <> 'archived'`, [o.object_id]);
        for (const t of tasks.rows) add('task', String(t.id));
      } else if (o.object_type === 'phase') {
        const tasks = await client.query(`SELECT id::text AS id FROM tasks WHERE phase_id = $1::uuid AND status <> 'archived'`, [o.object_id]);
        for (const t of tasks.rows) add('task', String(t.id));
      }
    }

    // 4. Objects owned by Group
    const owned = await client.query(
      `(SELECT 'project'::text AS type, id::text AS id FROM projects WHERE owner_principal_id = $1::uuid AND status = 'active')
       UNION ALL (SELECT 'phase', ph.id::text FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE p.owner_principal_id = $1::uuid AND p.status = 'active' AND ph.status <> 'archived')
       UNION ALL (SELECT 'task', t.id::text FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE (t.account_owner_principal_id = $1::uuid OR p.owner_principal_id = $1::uuid) AND t.status <> 'archived')
       UNION ALL (SELECT 'report', id::text FROM reports WHERE account_owner_principal_id = $1::uuid AND deleted_at IS NULL AND status <> 'archived')
       UNION ALL (SELECT 'skill', id::text FROM skills WHERE owner_principal_id = $1::uuid)
       UNION ALL (SELECT 'blueprint', id::text FROM blueprints WHERE owner_principal_id = $1::uuid)`,
      [groupId],
    );
    for (const row of owned.rows) add(String(row.type), String(row.id));

    return [...seen.values()];
  }

  private async listCandidateObjectIdsForTx(type: ExplorerObjectType, limit: number, client: Queryable): Promise<string[]> {
    switch (type) {
      case 'project':
        return (await client.query(`SELECT id::text AS id FROM projects WHERE status = 'active' ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'phase':
        return (await client.query(`SELECT ph.id::text AS id FROM phases ph JOIN projects p ON p.id = ph.project_id WHERE ph.status <> 'archived' AND p.status = 'active' ORDER BY ph.id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'task':
        return (await client.query(`SELECT id::text AS id FROM tasks WHERE status <> 'archived' ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'report':
        return (await client.query(`SELECT id::text AS id FROM reports WHERE deleted_at IS NULL AND status <> 'archived' ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'skill':
        return (await client.query(`SELECT id::text AS id FROM skills ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'blueprint':
        return (await client.query(`SELECT id::text AS id FROM blueprints ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'personality':
        return (await client.query(`SELECT id::text AS id FROM personalities WHERE retired_at IS NULL ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
      case 'service':
        return (await client.query(`SELECT id::text AS id FROM services WHERE status <> 'retired' AND retired_at IS NULL ORDER BY id LIMIT $1`, [limit])).rows.map((r) => String(r.id));
    }
  }
}

export const accessMapService = new AccessMapService();

export function mapViewerContext(req: AuthRequest): MapViewerContext {
  return {
    viewer: explorerViewer(req),
    req,
    directoryRecord: toApiPrincipal,
  };
}
